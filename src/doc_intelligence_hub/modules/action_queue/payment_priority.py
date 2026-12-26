"""Conservative evidence classification for the payment-priority ordering."""

from __future__ import annotations

import json
import logging
from datetime import UTC, datetime, timedelta

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from .database import (
    Action,
    DocumentPaymentCheck,
    DocumentPaymentEvidenceLink,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentCheckRun,
    PaymentEvidence,
    PaymentReconciliationCase,
    PaymentTagEvidence,
)

logger = logging.getLogger(__name__)


def _fresh_timestamp(value: object, now: datetime) -> bool:
    if not isinstance(value, str):
        return False
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    if parsed.tzinfo is None:
        return False
    return now - timedelta(hours=24) <= parsed.astimezone(UTC) <= now + timedelta(minutes=5)


def payment_priority_states(db: Session, triage: Session, action_ids: list[int]) -> dict[int, str]:
    """Classify without treating missing, incomplete or hidden evidence as absence."""
    from doc_intelligence_hub.modules.triage.database import (
        DocumentRelationship,
        RelationshipSuggestionSnapshot,
    )

    actions = db.query(Action).filter(Action.id.in_(action_ids)).all()
    obligation_ids = {action.obligation_id for action in actions if action.obligation_id}
    obligations = {
        row.id: row for row in db.query(Obligation).filter(Obligation.id.in_(obligation_ids)).all()
    }
    document_ids = {action.document_id for action in actions if action.document_id}
    runs = (
        db.query(PaymentCheckRun)
        .filter(PaymentCheckRun.obligation_id.in_(obligation_ids))
        .order_by(
            PaymentCheckRun.updated_at.desc(),
            PaymentCheckRun.created_at.desc(),
            PaymentCheckRun.id.desc(),
        )
        .all()
    )
    latest = {}
    for run in runs:
        latest.setdefault(run.obligation_id, run)
    evidence_obligations = {
        edge.obligation_id
        for edge, evidence in (
            db.query(ObligationPaymentEdge, PaymentEvidence)
            .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
            .filter(
                ObligationPaymentEdge.obligation_id.in_(obligation_ids),
                ObligationPaymentEdge.state.in_(("active", "proposed")),
                PaymentEvidence.active.is_(True),
            )
            .all()
        )
        if edge.state == "active" or evidence.transaction_ref or evidence.kind == "receipt"
    }
    dismissed_obligations = {
        edge.obligation_id
        for edge in (
            db.query(ObligationPaymentEdge)
            .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
            .filter(
                ObligationPaymentEdge.obligation_id.in_(obligation_ids),
                ObligationPaymentEdge.state == "rejected",
                PaymentEvidence.transaction_ref.isnot(None),
            )
            .all()
        )
    }
    receipt_obligations = {
        row.obligation_id
        for row in (
            db.query(ObligationDocument)
            .filter(
                ObligationDocument.obligation_id.in_(obligation_ids),
                ObligationDocument.excluded.is_(False),
                func.lower(ObligationDocument.role) == "receipt",
            )
            .all()
        )
    }
    unresolved_obligations = {
        row.obligation_id
        for row in db.query(PaymentReconciliationCase)
        .filter(
            PaymentReconciliationCase.obligation_id.in_(obligation_ids),
            PaymentReconciliationCase.active.is_(True),
            PaymentReconciliationCase.state.in_(("open", "deferred")),
        )
        .all()
    }
    tags = {
        row.document_id: row
        for row in db.query(PaymentTagEvidence)
        .filter(PaymentTagEvidence.document_id.in_(document_ids))
        .all()
    }
    document_checks = {
        row.document_id: row
        for row in db.query(DocumentPaymentCheck)
        .filter(DocumentPaymentCheck.document_id.in_(document_ids))
        .all()
    }
    linked_payment_documents = {
        row.document_id
        for row in db.query(DocumentPaymentEvidenceLink)
        .filter(DocumentPaymentEvidenceLink.document_id.in_(document_ids))
        .all()
    }
    relationships = (
        triage.query(DocumentRelationship)
        .filter(
            DocumentRelationship.removed_at.is_(None),
            or_(
                DocumentRelationship.source_document_id.in_(document_ids),
                DocumentRelationship.target_document_id.in_(document_ids),
            ),
        )
        .all()
    )
    linked_documents = {
        doc_id
        for row in relationships
        for doc_id in (row.source_document_id, row.target_document_id)
        if doc_id in document_ids
    }
    snapshots = {
        (row.document_id, row.stage): row
        for row in triage.query(RelationshipSuggestionSnapshot)
        .filter(
            RelationshipSuggestionSnapshot.document_id.in_(document_ids),
            RelationshipSuggestionSnapshot.stage.in_(("quick", "references")),
        )
        .all()
    }
    now = datetime.now(UTC)
    results: dict[int, str] = {}
    for action in actions:
        state = "unknown"
        tag = tags.get(action.document_id)
        document_check = document_checks.get(action.document_id)
        if (
            action.obligation_id in evidence_obligations
            or action.obligation_id in receipt_obligations
            or (tag and tag.paid)
            or action.document_id in linked_payment_documents
            or (document_check and (document_check.response_payload or {}).get("candidates"))
        ):
            state = "evidence"
        elif (
            (action.action_type or "").upper() == "PAY"
            and action.status in ("pending", "acknowledged")
            and action.obligation_id
            and action.obligation_id not in dismissed_obligations
            and action.obligation_id not in unresolved_obligations
            and action.document_id not in linked_documents
            and tag
            and not tag.refresh_failed
            and tag.checked_at
            and now.replace(tzinfo=None) - timedelta(minutes=30) <= tag.checked_at
            and tag.checked_at <= now.replace(tzinfo=None) + timedelta(minutes=5)
        ):
            run = latest.get(action.obligation_id)
            response = run.response_payload or {} if run else {}
            context = response.get("searchContext") or {}
            request_payload = run.request_payload or {} if run else {}
            search = request_payload.get("search") or {}
            obligation = obligations.get(action.obligation_id)
            criteria_match = bool(
                run
                and run.action_id == action.id
                and obligation
                and action.amount is not None
                and 0 < action.amount <= 1_000_000_000
                and request_payload.get("billRef") == f"paperless:{action.document_id}"
                and request_payload.get("payee") == (action.payee_or_owner or action.correspondent)
                and request_payload.get("expectedAmountMinor") == round(action.amount * 100)
                and request_payload.get("currency") == (obligation.currency or "USD")
                and request_payload.get("billDate")
                == (action.document_date.isoformat() if action.document_date else None)
                and request_payload.get("dueDate")
                == (action.due_date.isoformat() if action.due_date else None)
                and request_payload.get("reference") == action.reference
            )
            complete = bool(
                run
                and run.status == "completed"
                and criteria_match
                and response.get("contractVersion") == "3.0"
                and response.get("disposition") == "noCandidates"
                and not response.get("candidates")
                and context.get("resultsTruncated") is False
                and (context.get("eligibleAccountCount") or 0) > 0
                and not search.get("excludedTransactionRefs")
                and search.get("mode") == "check"
                and not any(
                    search.get(field) is not None
                    for field in ("startDate", "endDate", "amountMinor", "amountToleranceMinor")
                )
                and _fresh_timestamp(context.get("sourceAsOf"), now)
                and _fresh_timestamp(context.get("searchedAt"), now)
            )
            receipt_complete = True
            for stage in ("quick", "references"):
                snapshot = snapshots.get((action.document_id, stage))
                if (
                    not snapshot
                    or not snapshot.fetched_at
                    or snapshot.fetched_at < now.replace(tzinfo=None) - timedelta(hours=24)
                    or snapshot.fetched_at > now.replace(tzinfo=None) + timedelta(minutes=5)
                ):
                    receipt_complete = False
                    break
                try:
                    data = json.loads(snapshot.response_json)
                    if not isinstance(data, dict) or not isinstance(data.get("candidates"), list):
                        raise ValueError("invalid suggestion snapshot")
                except (TypeError, ValueError):
                    logger.warning(
                        "Invalid receipt suggestion snapshot for document %s", action.document_id
                    )
                    receipt_complete = False
                    break
                if (
                    data.get("scan_truncated") is not False
                    or data.get("results_truncated") is not False
                ):
                    receipt_complete = False
                    break
                if any(
                    isinstance(candidate, dict)
                    and candidate.get("payment_evidence_rank") is not None
                    for candidate in data["candidates"]
                ):
                    state = "evidence"
                    receipt_complete = False
                    break
            if complete and receipt_complete:
                state = "no_known_evidence"
        results[action.id] = state
    return results
