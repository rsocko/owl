"""Paperless PAID tags are advisory evidence, never lifecycle transitions."""

from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError

from .database import (
    Action,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
    PaymentTagDismissal,
    PaymentTagEvidence,
)

ACTIVE_STATUSES = ("pending", "acknowledged", "snoozed")
FRESH_FOR = timedelta(minutes=30)


def _evidence_row(db: Session, document_id: int) -> PaymentTagEvidence:
    evidence = db.get(PaymentTagEvidence, document_id)
    if evidence is not None:
        return evidence
    try:
        with db.begin_nested():
            evidence = PaymentTagEvidence(document_id=document_id)
            db.add(evidence)
            db.flush()
    except IntegrityError:
        evidence = db.get(PaymentTagEvidence, document_id)
        if evidence is None:
            raise
    return evidence


def payment_tag_status(
    db: Session,
    action: Action,
    *,
    evidence_by_document: dict[int, PaymentTagEvidence] | None = None,
    dismissals_by_action: dict[int, PaymentTagDismissal] | None = None,
) -> dict[str, Any] | None:
    if (action.action_type or "").upper() != "PAY" or action.status not in ACTIVE_STATUSES:
        return None
    evidence = (
        db.get(PaymentTagEvidence, action.document_id)
        if evidence_by_document is None
        else evidence_by_document.get(action.document_id)
    )
    if evidence is None:
        return {"state": "unchecked", "suggested": False, "dismissed": False, "checked_at": None}
    dismissal = (
        db.get(PaymentTagDismissal, action.id)
        if dismissals_by_action is None
        else dismissals_by_action.get(action.id)
    )
    dismissed = bool(
        dismissal
        and dismissal.document_id == action.document_id
        and dismissal.paid_since == evidence.paid_since
    )
    stale = (
        not evidence.checked_at
        or datetime.now(UTC).replace(tzinfo=None) - evidence.checked_at > FRESH_FOR
    )
    state = "unavailable" if evidence.refresh_failed else "stale" if stale else "fresh"
    return {
        "state": state,
        "suggested": bool(evidence.paid and not dismissed),
        "dismissed": dismissed,
        "checked_at": evidence.checked_at.isoformat() + "Z" if evidence.checked_at else None,
    }


def duplicate_document_ids(
    document_id: int, relationships: list[dict[str, Any]] | None = None
) -> list[int]:
    """Return directly confirmed possible-duplicate links, not inferred neighbors."""
    from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

    if relationships is None:
        relationships = list_document_relationships(document_id)
    return sorted(
        {
            relationship["target_document_id"]
            if relationship["source_document_id"] == document_id
            else relationship["source_document_id"]
            for relationship in relationships
            if relationship["relationship_type"] == "possible_duplicate"
        }
    )


def related_document_ids(document_id: int) -> list[int]:
    """Return directly linked documents, irrespective of relationship type."""
    from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

    return sorted(
        {
            relationship["target_document_id"]
            if relationship["source_document_id"] == document_id
            else relationship["source_document_id"]
            for relationship in list_document_relationships(document_id)
        }
    )


def related_payment_evidence(
    db: Session, action: Action, relationships: list[dict[str, Any]] | None = None
) -> list[dict[str, Any]]:
    """Return advisory payment signals on directly linked documents."""
    if action.status not in ACTIVE_STATUSES or (action.action_type or "").upper() != "PAY":
        return []
    from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

    if relationships is None:
        relationships = list_document_relationships(action.document_id)
    document_ids = sorted(
        {
            relationship["target_document_id"]
            if relationship["source_document_id"] == action.document_id
            else relationship["source_document_id"]
            for relationship in relationships
            if relationship["provenance"] != "automatic"
        }
    )
    if not document_ids:
        return []

    actions = (
        db.query(Action)
        .filter(Action.document_id.in_(document_ids), func.upper(Action.action_type) == "PAY")
        .order_by(Action.id)
        .all()
    )
    documents = (
        db.query(ObligationDocument)
        .filter(
            ObligationDocument.document_id.in_(document_ids), ObligationDocument.excluded.is_(False)
        )
        .order_by(ObligationDocument.id)
        .all()
    )
    obligation_ids = {
        obligation_id
        for obligation_id in [
            *(item.obligation_id for item in actions),
            *(item.obligation_id for item in documents),
        ]
        if obligation_id and obligation_id != action.obligation_id
    }
    obligations = (
        db.query(Obligation).filter(Obligation.id.in_(obligation_ids)).all()
        if obligation_ids
        else []
    )
    settled_ids = {item.id for item in obligations if item.status == "settled"}
    recorded = (
        db.query(ObligationPaymentEdge, PaymentEvidence)
        .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
        .filter(
            ObligationPaymentEdge.obligation_id.in_(obligation_ids),
            ObligationPaymentEdge.state == "active",
            ObligationPaymentEdge.removed_at.is_(None),
            PaymentEvidence.active.is_(True),
            PaymentEvidence.source_system != "legacy_receipt",
            PaymentEvidence.match_state == "matched",
            PaymentEvidence.payment_status.in_(("paid", "pending")),
        )
        .all()
        if obligation_ids
        else []
    )
    now = datetime.now(UTC).replace(tzinfo=None)
    results = []
    for document_id in document_ids:
        doc_actions = [item for item in actions if item.document_id == document_id]
        doc_records = [item for item in documents if item.document_id == document_id]
        doc_obligations = {
            obligation_id
            for obligation_id in [
                *(item.obligation_id for item in doc_actions),
                *(item.obligation_id for item in doc_records),
            ]
            if obligation_id and obligation_id != action.obligation_id
        }
        completed = [item for item in doc_actions if item.status == "completed"]
        tag = db.get(PaymentTagEvidence, document_id)
        tag_state = (
            "unchecked"
            if tag is None
            else "unavailable"
            if tag.refresh_failed
            else "stale"
            if not tag.checked_at or now - tag.checked_at > FRESH_FOR
            else "fresh"
        )
        payments = [
            {
                "status": evidence.payment_status,
                "date": evidence.evidence_date.isoformat() if evidence.evidence_date else None,
            }
            for edge, evidence in recorded
            if edge.obligation_id in doc_obligations
        ]
        settled = bool(doc_obligations & settled_ids)
        paid = bool(tag and tag.paid)
        if not (completed or paid or settled or payments):
            continue
        source = completed[0] if completed else next(iter(doc_actions), None)
        record = next(iter(doc_records), None)
        results.append(
            {
                "document_id": document_id,
                "title": source.document_title if source else record.title if record else None,
                "amount": source.amount
                if source and source.amount is not None
                else record.amount
                if record
                else None,
                "completed_actions": [
                    {
                        "id": item.id,
                        "title": item.title,
                        "amount": item.amount,
                        "completed_at": item.completed_at.isoformat() + "Z"
                        if item.completed_at
                        else None,
                    }
                    for item in completed
                ],
                "open_action": any(item.status in ACTIVE_STATUSES for item in doc_actions),
                "paid": paid,
                "tag_state": tag_state,
                "checked_at": tag.checked_at.isoformat() + "Z" if tag and tag.checked_at else None,
                "obligation_settled": settled,
                "recorded_payments": payments,
            }
        )
    return results


def related_duplicate_evidence(
    db: Session, action: Action, relationships: list[dict[str, Any]] | None = None
) -> list[dict[str, Any]]:
    if action.status not in ACTIVE_STATUSES:
        return []
    document_ids = duplicate_document_ids(action.document_id, relationships)
    if not document_ids:
        return []
    actions = (
        db.query(Action)
        .filter(Action.document_id.in_(document_ids), Action.status == "completed")
        .all()
    )
    completed = {
        document_id: [
            {"id": item.id, "title": item.title, "action_type": item.action_type}
            for item in actions
            if item.document_id == document_id
            and (item.action_type or "").upper() == (action.action_type or "").upper()
        ]
        for document_id in document_ids
    }
    results = []
    now = datetime.now(UTC).replace(tzinfo=None)
    for document_id in document_ids:
        evidence = db.get(PaymentTagEvidence, document_id)
        tag_state = (
            "unchecked"
            if evidence is None
            else "unavailable"
            if evidence.refresh_failed
            else "stale"
            if not evidence.checked_at or now - evidence.checked_at > FRESH_FOR
            else "fresh"
        )
        results.append(
            {
                "document_id": document_id,
                "completed_actions": completed[document_id],
                "paid": bool(evidence and evidence.paid)
                if action.action_type.upper() == "PAY"
                else False,
                "tag_state": tag_state,
                "checked_at": evidence.checked_at.isoformat() + "Z"
                if evidence and evidence.checked_at
                else None,
            }
        )
    return results


async def refresh_payment_tag(db: Session, client: Any, document_id: int) -> None:
    """Refresh only native document tags, retaining prior evidence on failure."""
    started_at = datetime.now(UTC).replace(tzinfo=None)
    try:
        document = await client.get_document(document_id)
        tags = await client.list_tags()
        names = {int(tag["id"]): str(tag["name"]) for tag in tags}
        raw_tags = document["tags"]
        if not isinstance(raw_tags, list):
            raise ValueError("Paperless document tags are not a list")
        tag_names = [names[int(tag)] for tag in raw_tags]
        paid = any(name.strip().casefold() == "paid" for name in tag_names)
    except (httpx.HTTPError, PaperlessError, CircuitOpenError, KeyError, TypeError, ValueError):
        evidence = _evidence_row(db, document_id)
        if not evidence.attempted_at or evidence.attempted_at <= started_at:
            evidence.attempted_at = started_at
            evidence.refresh_failed = True
            db.commit()
        raise

    now = datetime.now(UTC).replace(tzinfo=None)
    evidence = _evidence_row(db, document_id)
    if evidence.attempted_at and evidence.attempted_at > started_at:
        return
    if paid and not evidence.paid:
        evidence.paid_since = now
    elif not paid:
        evidence.paid_since = None
    evidence.paid = paid
    evidence.checked_at = now
    evidence.attempted_at = started_at
    evidence.refresh_failed = False
    db.commit()
