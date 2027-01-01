"""Search Tyrion for payment evidence after a document's arrival analysis.

This only starts the existing action-level and document-level checks. It never
records or confirms a payment and never creates or completes an action.
"""

from __future__ import annotations

import logging
import re
import uuid
from datetime import date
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
    return ids


async def check_payment_evidence_after_review(request: Request, action_ids: list[int]) -> None:
    """Check only the approved actions, without falling back to a document total."""
    try:
        if not _effective_bill_matching_credentials(request)["url"]:
            return
        init_db()
        db = get_session()
        try:
            targets = _action_targets(db, set(action_ids))
        finally:
            db.close()
        await _check_targets(request, targets)
    except Exception:
        logger.exception("Post-review payment evidence failed for actions %s", action_ids)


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


async def _check_targets(request: Request, targets: list[tuple[int, str]]) -> None:
    for action_id, revision in targets:
        try:
            await _check_payment(
                request,
                action_id,
                PaymentCheckRequest(
                    revision=revision,
                    idempotency_key=f"arrival:{uuid.uuid4().hex}",
                ),
                background=True,
            )
        except HTTPException as exc:
            logger.warning("Automatic payment check not run for action %s: %s", action_id, exc)
        except Exception:
            logger.exception("Automatic payment check failed for action %s", action_id)


async def check_payment_evidence_on_arrival(request: Request, document_id: int) -> None:
    """Best effort: a failure leaves the payment state unchecked, never 'no match'."""
    try:
        if not _effective_bill_matching_credentials(request)["url"]:
            return
        targets, check_document, criteria = _plan(document_id)
        await _check_targets(request, targets)
        if check_document:
            await _check_document(request, document_id, criteria)
    except Exception:
        logger.exception("Arrival payment evidence failed for document %s", document_id)


def _plan(document_id: int) -> tuple[list[tuple[int, str]], bool, dict | None]:
    """Choose unchecked PAY actions, or else whether to check the document itself.

    Returns action targets, whether to check the document, and criteria taken from
    a PAY action still awaiting review (None means use Paperless metadata).
    """
    init_db()
    db = get_session()
    try:
        linked = select(ObligationDocument.obligation_id).where(
            ObligationDocument.document_id == document_id,
            ObligationDocument.excluded.is_(False),
        )
        actions = (
            db.query(Action)
            .filter(
                func.upper(Action.action_type) == "PAY",
                or_(Action.document_id == document_id, Action.obligation_id.in_(linked)),
            )
            .all()
        )
        obligation_ids = {action.obligation_id for action in actions if action.obligation_id}
        # Each obligation (for example, each loan on one document) is checked on its own.
        targets = _action_targets(
            db,
            {
                sibling.id
                for sibling in db.query(Action).filter(Action.obligation_id.in_(obligation_ids))
            },
        )

        # Actions held for review have no obligation yet, so only the document can be searched.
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
        # A document has one check, so it cannot represent several separate payments.
        if handled or len(unready) > 1:
            return targets, False, None
        if not unready:
            return targets, True, None
        action = unready[0]
        criteria = _criteria(
            payee=action.payee_or_owner or action.correspondent,
            amount=action.amount,
            bill_date=action.document_date,
            due_date=action.due_date,
        )
        if criteria and action.reference:
            criteria["reference"] = action.reference[:160]
        return targets, criteria is not None, criteria
    finally:
        db.close()


async def _check_document(request: Request, document_id: int, criteria: dict | None) -> None:
    init_db()
    db = get_session()
    try:
        check = db.get(DocumentPaymentCheck, document_id)
        if check and (check.status in {"checking", "completed"} or check.response_payload):
            return
        revision = check.revision if check else 1
    finally:
        db.close()
    criteria = criteria or await _paperless_criteria(request, document_id)
    if criteria:
        await check_document_payment(
            request,
            document_id,
            DocumentPaymentCheckRequest(
                revision=revision,
                idempotency_key=f"arrival:{uuid.uuid4().hex}",
                **criteria,
            ),
        )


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
