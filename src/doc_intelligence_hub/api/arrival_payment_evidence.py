"""Search Tyrion for payment evidence after a document's arrival analysis.

Proposal evidence is separate from accepted-action and document checks. None
records or confirms a payment or creates or completes an action.
"""

from __future__ import annotations

import logging
import re
import uuid
from datetime import date, timedelta
from decimal import Decimal

from fastapi import HTTPException, Request
from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.payment_reconciliation import (
    _check_payment,
    _effective_bill_matching_credentials,
    check_document_payment,
)
from doc_intelligence_hub.modules.action_queue.analyzer import (
    is_non_actionable_receipt,
    received_check_classification_result,
)
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    Obligation,
    ObligationDocument,
    PaymentCheckRun,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.obligations import ensure_obligation
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    DocumentPaymentCheckRequest,
    PaymentCheckRequest,
    PaymentReconciliationService,
    _utcnow,
)
from doc_intelligence_hub.modules.triage.database import get_triage_setting
from doc_intelligence_hub.modules.triage.relationship_discovery import normalize_paperless_document
from doc_intelligence_hub.modules.triage.relationships import classify_document_role

logger = logging.getLogger(__name__)

_OPEN_STATUSES = ("pending", "acknowledged", "snoozed")
_STATEMENT = re.compile(r"\bstatement\b", re.IGNORECASE)
_NON_PAYABLE_STATEMENT = re.compile(r"\b(bank|brokerage|investment)\b", re.IGNORECASE)
_AMOUNT = re.compile(r"([A-Z]{3})?\$?(\d+(?:\.\d{1,2})?)")


def prepare_review_payment_checks(db: Session, actions: list[Action]) -> list[int]:
    """Attach independent payment scopes as part of the operator's approval."""
    ids = []
    for action in actions:
        if (
            action.action_ready
            and (action.origin != "analysis_proposal" or action.human_reviewed)
            and (action.action_type or "").upper() == "PAY"
            and action.status in _OPEN_STATUSES
            and action.superseded_by_action_id is None
        ):
            if action.origin == "analysis_proposal":
                action.origin = "inferred"
            ensure_obligation(db, action)
            ids.append(action.id)
    from doc_intelligence_hub.api.automatic_payment_work import queue_review_payment_work

    queue_review_payment_work(db, ids)
    return ids


async def check_payment_evidence_after_review(request: Request, action_ids: list[int]) -> None:
    from doc_intelligence_hub.api.automatic_payment_work import (
        drain_payment_work,
        queue_review_payment_work,
    )

    init_db()
    db = get_session()
    try:
        work_ids = queue_review_payment_work(db, action_ids)
        db.commit()
    finally:
        db.close()
    # Claim one at a time so every lease has its full execution window.
    for work_id in work_ids:
        await drain_payment_work(request, [work_id])


async def _run_after_review(request: Request, action_ids: list[int]) -> bool:
    """Check only the approved actions, without falling back to a document total."""
    try:
        if not _effective_bill_matching_credentials(request)["url"]:
            return False
        init_db()
        db = get_session()
        try:
            targets = _action_targets(db, set(action_ids))
            unfinished = _unfinished_actions(db, set(action_ids))
        finally:
            db.close()
        complete = await _check_targets(request, targets)
        return complete and not (unfinished - {action_id for action_id, _ in targets})
    except Exception:
        logger.exception("Post-review payment evidence failed for actions %s", action_ids)
        return False


def _unfinished_actions(db: Session, action_ids: set[int]) -> set[int]:
    return {
        action.id
        for action in db.query(Action)
        .join(Obligation, Action.obligation_id == Obligation.id)
        .filter(
            Action.id.in_(action_ids),
            Obligation.status.in_(("open", "payment_detected")),
            or_(
                Obligation.primary_action_id == Action.id,
                Obligation.primary_action_id.is_(None) & Action.is_primary.is_(True),
            ),
        )
        if action.action_ready
        and (action.action_type or "").upper() == "PAY"
        and action.superseded_by_action_id is None
        and action.origin != "analysis_proposal"
        and action.status in _OPEN_STATUSES
        and action.obligation_id
        and _criteria(
            payee=action.payee_or_owner or action.correspondent,
            amount=action.amount,
            bill_date=action.document_date,
            due_date=action.due_date,
        )
        and not db.query(PaymentCheckRun.id)
        .filter_by(obligation_id=action.obligation_id, status="completed")
        .first()
    }


def _action_targets(db: Session, action_ids: set[int]) -> list[tuple[int, str]]:
    service = PaymentReconciliationService(db)
    targets = []
    for action_id in sorted(action_ids):
        for action, obligation in service.background_check_candidates(
            now=_utcnow(), limit=1, action_id=action_id
        ):
            if action.origin == "analysis_proposal":
                continue
            if (
                not db.query(PaymentCheckRun.id)
                .filter_by(obligation_id=obligation.id, status="completed")
                .first()
            ):
                targets.append((action.id, service._action_revision(action, obligation)))
    return targets


async def _check_targets(request: Request, targets: list[tuple[int, str]]) -> bool:
    complete = True
    for action_id, revision in targets:
        try:
            result = await _check_payment(
                request,
                action_id,
                PaymentCheckRequest(
                    revision=revision,
                    idempotency_key=f"arrival:{uuid.uuid4().hex}",
                ),
                background=True,
            )
            complete = complete and result.get("status") == "completed"
        except HTTPException as exc:
            logger.warning("Automatic payment check not run for action %s: %s", action_id, exc)
            complete = False
        except Exception:
            logger.exception("Automatic payment check failed for action %s", action_id)
            complete = False
    return complete


async def check_payment_evidence_on_arrival(
    request: Request, document_id: int, work_id: str | None = None
) -> None:
    from doc_intelligence_hub.api.automatic_payment_work import (
        drain_payment_work,
        queue_arrival_payment_work,
    )

    work_id = work_id or queue_arrival_payment_work(document_id)
    await drain_payment_work(request, [work_id])


async def _run_arrival(request: Request, document_id: int) -> bool:
    """Best effort: a failure leaves the payment state unchecked, never 'no match'."""
    try:
        from doc_intelligence_hub.api.proposal_payment_evidence import check_proposal, held_payment

        init_db()
        db = get_session()
        try:
            actions = _document_payment_actions(db, document_id)
            proposal_ids = [
                action.id
                for action in actions
                if action.document_id == document_id and held_payment(action)
            ]
            action_ids = {action.id for action in actions}
            unfinished = _unfinished_actions(db, action_ids)
        finally:
            db.close()
        complete = True
        for action_id in proposal_ids:
            checked = await check_proposal(request, action_id)
            complete = checked and complete
        if not _effective_bill_matching_credentials(request)["url"]:
            return False
        targets, check_document = _plan(document_id)
        checked = await _check_targets(request, targets)
        complete = (
            checked and complete and not (unfinished - {action_id for action_id, _ in targets})
        )
        if check_document:
            checked = await _check_document(request, document_id)
            complete = checked and complete
        return complete
    except Exception:
        logger.exception("Arrival payment evidence failed for document %s", document_id)
        return False


def _document_payment_actions(db: Session, document_id: int) -> list[Action]:
    linked = select(ObligationDocument.obligation_id).where(
        ObligationDocument.document_id == document_id,
        ObligationDocument.excluded.is_(False),
    )
    return (
        db.query(Action)
        .filter(
            func.upper(Action.action_type) == "PAY",
            or_(Action.document_id == document_id, Action.obligation_id.in_(linked)),
        )
        .all()
    )


def _plan(document_id: int) -> tuple[list[tuple[int, str]], bool]:
    """Choose accepted-action targets and independent document-metadata fallback."""
    init_db()
    db = get_session()
    try:
        actions = _document_payment_actions(db, document_id)
        obligation_ids = {action.obligation_id for action in actions if action.obligation_id}
        # Each obligation (for example, each loan on one document) is checked on its own.
        targets = _action_targets(
            db,
            {
                sibling.id
                for sibling in db.query(Action).filter(Action.obligation_id.in_(obligation_ids))
            },
        )

        # Held proposals have separate checks; document criteria never borrow their amounts.
        unready = [
            action
            for action in actions
            if not action.obligation_id
            and action.status in _OPEN_STATUSES
            and action.superseded_by_action_id is None
        ]
        handled = any(
            action.status != "not_an_action" and action not in unready for action in actions
        )
        if handled and not unready:
            return targets, False
        return targets, True
    finally:
        db.close()


async def _check_document(request: Request, document_id: int) -> bool:
    init_db()
    db = get_session()
    try:
        check = db.get(DocumentPaymentCheck, document_id)
        if check and check.status == "checking":
            if check.updated_at >= _utcnow() - timedelta(minutes=15):
                return False
            from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
                DocumentPaymentReconciliationService,
            )

            DocumentPaymentReconciliationService(db).fail_check(
                document_id, check.run_id, "document_payment_check_interrupted"
            )
            db.refresh(check)
        if check and (check.status == "completed" or check.response_payload):
            return True
        revision = check.revision if check else 1
    finally:
        db.close()
    criteria = await _paperless_criteria(request, document_id)
    if criteria:
        result = await check_document_payment(
            request,
            document_id,
            DocumentPaymentCheckRequest(
                revision=revision,
                idempotency_key=f"arrival:{uuid.uuid4().hex}",
                **criteria,
            ),
        )
        return result["document_payment_check"]["state"] not in {"checking", "source_unavailable"}
    return True


async def _paperless_criteria(request: Request, document_id: int) -> dict | None:
    """Criteria for a bill, statement, or proof of payment; None when any part is unknown."""
    client = make_paperless_client(request)
    try:
        document = await client.get_document(document_id)
        correspondents, tags, document_types = await client.fetch_all_metadata()
        fields = await client.list_custom_fields()
    finally:
        await client.aclose()
    normalized = normalize_paperless_document(
        document,
        correspondents=correspondents,
        document_types=document_types,
        field_names={field["id"]: field["name"] for field in fields},
    )
    if normalized is None:
        return None
    type_name = str(normalized.get("document_type_name") or "")
    described = {
        **document,
        "document_type_name": type_name,
        "tag_names": [tags.get(tag, "") for tag in document.get("tags") or []],
    }
    role = classify_document_role(normalized)
    if role == "received_check" or received_check_classification_result(described):
        return None
    label = f"{normalized.get('title') or ''} {type_name}"
    if not (
        role in {"invoice", "receipt"}
        or is_non_actionable_receipt(described)
        or (_STATEMENT.search(label) and not _NON_PAYABLE_STATEMENT.search(label))
    ):
        return None
    return _criteria(
        payee=normalized.get("correspondent"),
        amount=normalized.get("amount"),
        bill_date=normalized.get("document_date"),
        due_date=normalized.get("document_due_date"),
    )


def _criteria(*, payee, amount, bill_date, due_date) -> dict | None:
    # Paperless monetary fields carry a currency prefix, for example "USD12.50".
    match = _AMOUNT.fullmatch(str(amount).replace(",", "").strip())
    if not match or not isinstance(payee, str) or not 0 < len(payee.strip()) <= 120:
        return None
    amount_minor = int(Decimal(match[2]) * 100)
    anchors = {}
    for name, value in (("bill_date", bill_date), ("due_date", due_date)):
        try:
            anchors[name] = date.fromisoformat(str(value)[:10])
        except ValueError:
            continue
    if not anchors or not 1 <= amount_minor <= 100_000_000_000:
        return None
    return {
        "payee": payee.strip(),
        "amount_minor": amount_minor,
        "currency": match[1] or get_triage_setting("default_currency", "USD") or "USD",
        **anchors,
    }
