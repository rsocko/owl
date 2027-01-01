"""Read-only Tyrion searches scoped to individual, unaccepted PAY proposals."""

from __future__ import annotations

import hashlib
import json
import logging
import uuid
from datetime import timedelta

import httpx
from fastapi import Request
from sqlalchemy import or_
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from doc_intelligence_hub.api.automatic_payment_work import queue_arrival_payment_work
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    AutomaticPaymentWork,
    DocumentPaymentEvidenceLink,
    ProposalPaymentCheck,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.match_policy import apply_match_policy, hidden_notice
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    PaymentReconciliationService,
    TyrionBillCheckRequestV2,
    TyrionBillMatchingClient,
    TyrionInvalidResponseError,
    _request_preferences,
    _utcnow,
)

logger = logging.getLogger(__name__)
STALE_AFTER = timedelta(minutes=15)


def held_payment(action: Action) -> bool:
    return (
        (action.action_type or "").upper() == "PAY"
        and (
            not action.action_ready
            or (action.origin == "analysis_proposal" and not action.human_reviewed)
        )
        and action.status in {"pending", "acknowledged", "snoozed"}
        and action.superseded_by_action_id is None
    )


def proposal_inputs(action: Action) -> tuple[str, dict | None, str | None]:
    from doc_intelligence_hub.api.arrival_payment_evidence import _criteria

    criteria = _criteria(
        payee=action.payee_or_owner or action.correspondent,
        amount=action.amount,
        bill_date=action.document_date,
        due_date=action.due_date,
    )
    if criteria and action.reference:
        criteria["reference"] = action.reference[:160]
    digest = hashlib.sha256(
        json.dumps(
            [
                action.amount,
                action.payee_or_owner,
                action.correspondent,
                str(action.document_date),
                str(action.due_date),
                action.reference,
            ],
            sort_keys=True,
        ).encode()
    ).hexdigest()
    reason = (
        None
        if criteria
        else ("missing_amount" if action.amount is None else "missing_payment_criteria")
    )
    return digest, criteria, reason


def _reset(check: ProposalPaymentCheck, digest: str, error_code: str | None) -> None:
    check.input_digest = digest
    check.status = "unchecked"
    check.error_code = error_code
    check.request_payload = None
    check.response_payload = None
    check.checked_at = None
    check.updated_at = _utcnow()


def queue_changed_proposals() -> None:
    """Queue a new search for held proposals whose search inputs were corrected."""
    init_db()
    db = get_session()
    try:
        document_ids = set()
        rows = db.query(ProposalPaymentCheck, Action).join(
            Action, Action.id == ProposalPaymentCheck.action_id
        )
        for check, action in rows:
            if not held_payment(action):
                continue
            digest, criteria, reason = proposal_inputs(action)
            if check.input_digest == digest:
                continue
            _reset(check, digest, reason or "proposal_changed")
            if criteria:
                document_ids.add(action.document_id)
        # Queue first: a crash before the reset commits only repeats this detection.
        for document_id in document_ids:
            queue_arrival_payment_work(document_id)
        db.commit()
    finally:
        db.close()


def request_proposal_search(document_id: int, action_id: int) -> str | None:
    """Discard one proposal's saved result and queue a fresh read-only search.

    Returns the queued work id, or None when that proposal is already being searched.
    """
    init_db()
    db = get_session()
    try:
        action = db.get(Action, action_id)
        if action is None or action.document_id != document_id:
            raise KeyError("Suggested payment was not found for this document.")
        if not held_payment(action):
            raise ValueError("This payment is no longer awaiting review.")
        digest, criteria, _ = proposal_inputs(action)
        if criteria is None:
            raise ValueError("Add the amount, payee and a date before searching.")
        check = db.get(ProposalPaymentCheck, action_id)
        if check is None:
            check = ProposalPaymentCheck(action_id=action_id, document_id=document_id)
            db.add(check)
        elif check.status == "checking" and check.updated_at >= _utcnow() - STALE_AFTER:
            if check.input_digest == digest:
                return None
        _reset(check, digest, None)
        db.commit()
    finally:
        db.close()
    return queue_arrival_payment_work(document_id)


def proposal_projection(db: Session, action: Action) -> dict:
    digest, criteria, reason = proposal_inputs(action)
    check = db.get(ProposalPaymentCheck, action.id)
    current = check is not None and check.input_digest == digest
    response = check.response_payload if current and check.response_payload else {}
    scheduled = (
        db.query(AutomaticPaymentWork.id)
        .filter(
            AutomaticPaymentWork.document_id == action.document_id,
            AutomaticPaymentWork.status.in_(("pending", "running")),
        )
        .first()
        is not None
    ) or bool(check and not current and criteria)  # the worker queues corrected inputs
    rejected_refs = {
        row.transaction_ref
        for row in db.query(DocumentPaymentEvidenceLink).filter_by(
            document_id=action.document_id, state="rejected"
        )
    }
    if action.obligation_id:
        rejected_refs.update(
            PaymentReconciliationService(db).dismissed_transaction_refs(action.obligation_id)
        )
    state = "unchecked"
    if current and check.status == "checking":
        state = "checking"
    elif current and check.status == "source_unavailable":
        state = "source_unavailable"
    elif current and check.status == "completed":
        state = {
            "noMatch": "no_match",
            "ambiguous": "multiple_matches",
        }.get(response.get("matchStatus"), "unchecked")
        selected = next(
            (
                raw
                for raw in response.get("candidates", [])
                if raw["transactionRef"] == response.get("selectedTransactionRef")
            ),
            None,
        )
        if selected and state == "unchecked":
            state = "posted_match" if selected["transactionState"] == "posted" else "pending_match"
    candidates = [
        {
            "id": raw["transactionRef"],
            "payee": raw["payee"],
            "amount": raw["amountMinor"] / 100,
            "currency": raw["currency"],
            "transaction_date": raw["transactionDate"],
            "status": raw["transactionState"],
            "account_display_name": raw["accountDisplayName"],
            "account_last_four": raw.get("accountLastFour"),
            "confidence": raw["confidence"],
            "score": raw["scoreBasisPoints"] / 100,
            "rank": raw["rank"],
            "recorded": False,
            "rejected": raw["transactionRef"] in rejected_refs,
            "can_confirm": False,
            "can_reject": False,
            "match_reasons": [
                f"{signal['kind']}_{signal['strength']}".lower() for signal in raw["signals"]
            ],
            "score_gap_basis_points": raw.get("scoreGapBasisPoints"),
        }
        for raw in response.get("candidates", [])
    ]
    return {
        "action_id": action.id,
        "title": action.title,
        "scope": "proposal",
        "state": state,
        "needs_review": any(not item["rejected"] for item in candidates),
        "search_scheduled": scheduled,
        "criteria": json.loads(json.dumps(criteria, default=str)) if criteria else None,
        "reason": (
            check.error_code
            if current and check.error_code
            else reason or ("proposal_changed" if check and not current else None)
        ),
        "checked_at": check.checked_at.isoformat() if current and check.checked_at else None,
        "candidates": candidates,
        "search_context": response.get("searchContext"),
        **({"notice": response["owlNotice"]} if response.get("owlNotice") else {}),
    }


async def check_proposal(request: Request, action_id: int) -> bool:
    from doc_intelligence_hub.api.routers.payment_reconciliation import (
        _effective_bill_matching_credentials,
        _load_match_context,
        _match_preferences,
    )

    db = get_session()
    run_id = uuid.uuid4().hex
    try:
        action = db.get(Action, action_id)
        if action is None or not held_payment(action):
            return True
        digest, criteria, reason = proposal_inputs(action)
        existing = db.get(ProposalPaymentCheck, action_id)
        if existing and existing.input_digest == digest and existing.status == "completed":
            return True
        now = _utcnow()
        db.execute(
            insert(ProposalPaymentCheck)
            .values(
                action_id=action.id,
                document_id=action.document_id,
                input_digest=digest,
                status="unchecked",
                updated_at=now,
            )
            .on_conflict_do_nothing(index_elements=["action_id"])
        )
        if criteria is None:
            db.query(ProposalPaymentCheck).filter_by(action_id=action_id).update(
                {
                    "input_digest": digest,
                    "status": "unchecked",
                    "error_code": reason,
                    "request_payload": None,
                    "response_payload": None,
                    "checked_at": None,
                    "updated_at": now,
                }
            )
            db.commit()
            return True
        claimed = (
            db.query(ProposalPaymentCheck)
            .filter(
                ProposalPaymentCheck.action_id == action_id,
                or_(
                    ProposalPaymentCheck.status != "checking",
                    ProposalPaymentCheck.updated_at < now - STALE_AFTER,
                ),
            )
            .update(
                {
                    "input_digest": digest,
                    "status": "checking",
                    "run_id": run_id,
                    "response_payload": None,
                    "checked_at": None,
                    "error_code": None,
                    "updated_at": now,
                }
            )
        )
        db.commit()
        if not claimed:
            return False
        credentials = _effective_bill_matching_credentials(request)
        if not credentials["url"]:
            status, error, response = "unchecked", "tyrion_not_configured", None
        else:
            query = TyrionBillCheckRequestV2(
                requestRef=run_id,
                billRef=f"paperless:{action.document_id}:proposal:{action.id}",
                payee=criteria["payee"],
                expectedAmountMinor=criteria["amount_minor"],
                currency=criteria["currency"],
                billDate=criteria.get("bill_date"),
                dueDate=criteria.get("due_date"),
                reference=criteria.get("reference"),
            )
            db.query(ProposalPaymentCheck).filter_by(action_id=action_id, run_id=run_id).update(
                {"request_payload": query.model_dump(by_alias=True, mode="json")}
            )
            db.commit()
            client = TyrionBillMatchingClient(
                url=credentials["url"],
                api_token=credentials["api_token"],
                verify_ssl=credentials["verify_ssl"],
                timeout_seconds=credentials["timeout_seconds"],
            )
            try:
                result = await client.check(query)
                if result.request_ref != run_id or result.bill_ref != query.bill_ref:
                    raise TyrionInvalidResponseError("tyrion_response_scope_mismatch")
                context = await _load_match_context(request, action.document_id)
                preferences = await _match_preferences(
                    db,
                    context,
                    document_id=action.document_id,
                    correspondent=action.correspondent,
                    credentials=credentials,
                    connector_ref=request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
                    transaction_refs=[item.transaction_ref for item in result.candidates],
                    payee_refs=[],
                    payee_hints=[],
                )
                result, hidden = apply_match_policy(
                    result,
                    _request_preferences(
                        preferences, query.model_dump(by_alias=True, mode="json"), set()
                    ),
                    limit=10,
                )
                response = result.model_dump(by_alias=True, mode="json")
                if hidden:
                    response["owlNotice"] = hidden_notice(hidden)
                status, error = "completed", None
            except (httpx.HTTPError, TyrionInvalidResponseError) as exc:
                logger.warning(
                    "Proposal payment source unavailable for action %s: %s", action_id, exc
                )
                status, error, response = "source_unavailable", "tyrion_source_unavailable", None
        db.query(ProposalPaymentCheck).filter_by(
            action_id=action_id, run_id=run_id, input_digest=digest
        ).update(
            {
                "status": status,
                "error_code": error,
                "response_payload": response,
                "checked_at": _utcnow() if status == "completed" else None,
                "updated_at": _utcnow(),
            }
        )
        db.commit()
        return status == "completed"
    except Exception:
        db.rollback()
        db.query(ProposalPaymentCheck).filter_by(action_id=action_id, run_id=run_id).update(
            {
                "status": "source_unavailable",
                "error_code": "proposal_check_failed",
                "updated_at": _utcnow(),
            }
        )
        db.commit()
        logger.exception("Proposal payment search failed for action %s", action_id)
        return False
    finally:
        db.close()
