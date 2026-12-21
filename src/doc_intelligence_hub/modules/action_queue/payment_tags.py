"""Paperless PAID tags are advisory evidence, never lifecycle transitions."""

from datetime import UTC, datetime, timedelta
from typing import Any

import httpx
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError

from .database import Action, PaymentTagDismissal, PaymentTagEvidence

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


def payment_tag_status(db: Session, action: Action) -> dict[str, Any] | None:
    if (action.action_type or "").upper() != "PAY" or action.status not in ACTIVE_STATUSES:
        return None
    evidence = db.get(PaymentTagEvidence, action.document_id)
    if evidence is None:
        return {"state": "unchecked", "suggested": False, "dismissed": False, "checked_at": None}
    dismissal = db.get(PaymentTagDismissal, action.id)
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
