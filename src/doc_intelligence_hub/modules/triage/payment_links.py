"""Reviewed links from proof of payment, or a payment notice, to an invoice.

A link is a ``supports`` relationship from the payment document to the invoice. Its
reason codes carry the status: only posted payments are ever counted; pending and
scheduled notices are expected payments.
"""

from __future__ import annotations

import json
import re
from typing import Any

from sqlalchemy import func
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
)
from doc_intelligence_hub.modules.triage.database import (
    CorrectionEvent,
    DocumentRelationship,
    get_session,
)

EXPECTED_STATUSES = ("pending", "scheduled")
NOTICE_CODE = "payment_notice"
_POSTED_CODES = {
    "payment_evidence",
    "possible_payment_receipt",
    "possible_paid_check",
    "check_number_match",
}
_STATUS_CODES = {NOTICE_CODE, "payment_pending", "payment_scheduled", "payment_evidence"}
_SCHEDULED = re.compile(
    r"(?<!next )\b(scheduled payment|payment (?:is |has been |was )?scheduled|"
    r"will be (?:processed|debited|charged|withdrawn) on)\b",
    re.I,
)
_PENDING = re.compile(
    r"\b(pending payment|payment (?:is |has been |was )?(?:pending|processing|being processed))\b",
    re.I,
)


def detect_evidence_status(*texts: Any) -> str:
    """Suggest a status from document wording; the operator's choice always wins."""
    text = " ".join(str(value or "") for value in texts)
    if _SCHEDULED.search(text):
        return "scheduled"
    return "pending" if _PENDING.search(text) else "posted"


def evidence_status(reason_codes: list[str]) -> str | None:
    """Return the status of a payment link, or ``None`` for any other relationship."""
    if NOTICE_CODE in reason_codes:
        return "scheduled" if "payment_scheduled" in reason_codes else "pending"
    return "posted" if _POSTED_CODES & set(reason_codes) else None


def set_payment_link(payment_id: int, invoice_id: int, status: str) -> None:
    """Record a reviewed status on the ``supports`` link from payment to invoice.

    A ``supports`` link in the other direction means something else and is left alone.
    """
    with get_session() as session:
        row = (
            session.query(DocumentRelationship)
            .filter(
                DocumentRelationship.removed_at.is_(None),
                DocumentRelationship.relationship_type == "supports",
                DocumentRelationship.source_document_id == payment_id,
                DocumentRelationship.target_document_id == invoice_id,
            )
            .first()
        )
        if row is None:
            return
        previous = json.loads(row.reason_codes_json or "[]")
        codes = [code for code in previous if code not in _STATUS_CODES]
        codes += (
            [NOTICE_CODE, f"payment_{status}"]
            if status in EXPECTED_STATUSES
            else ["payment_evidence"]
        )
        if set(codes) == set(previous) and row.provenance == "user":
            return
        row.provenance = "user"
        row.reason_codes_json = json.dumps(codes)
        row.paperless_synced = 0
        session.add(
            CorrectionEvent(
                event_type="payment_link_reviewed",
                target_type="document_relationship",
                target_id=row.id,
                payload_json=json.dumps({"previous_reason_codes": previous, "reason_codes": codes}),
            )
        )
        session.commit()


def pay_actions_by_document(db: Session, document_ids: set[int]) -> dict[int, list[Action]]:
    """Distinct payables a payment could belong to, keyed by invoice document ID."""
    if not document_ids:
        return {}
    live = (
        func.upper(Action.action_type) == "PAY",
        Action.status.notin_(("source_deleted", "dismissed", "not_an_action")),
        Action.action_ready.is_(True),
        Action.origin != "analysis_proposal",
        Action.superseded_by_action_id.is_(None),
    )
    grouped: dict[int, list[Action]] = {}
    for action in db.query(Action).filter(Action.document_id.in_(document_ids), *live):
        grouped.setdefault(action.document_id, []).append(action)
    # A document without its own action can belong to another document's obligation.
    linked = (
        db.query(ObligationDocument.document_id, Action)
        .join(Action, Action.obligation_id == ObligationDocument.obligation_id)
        .filter(
            ObligationDocument.document_id.in_(document_ids - set(grouped)),
            ObligationDocument.excluded.is_(False),
            ObligationDocument.role != "receipt",
            *live,
        )
    )
    for document_id, action in linked:
        grouped.setdefault(document_id, []).append(action)
    result = {}
    for document_id, actions in grouped.items():
        # Actions merged into one obligation are one payable.
        payables: dict[Any, Action] = {}
        for action in sorted(
            actions,
            key=lambda item: (
                item.superseded_by_action_id is not None,
                not item.is_primary,
                item.id,
            ),
        ):
            payables.setdefault(action.obligation_id or action.id, action)
        result[document_id] = list(payables.values())
    return result


def pay_action_summary(action: Action) -> dict[str, Any]:
    return {
        "id": action.id,
        "title": action.title,
        "status": action.status,
        "amount": action.amount,
        "currency": action.currency,
        "due_date": action.due_date.isoformat() if action.due_date else None,
    }


def counted_obligations(db: Session, payment_id: int) -> set[str]:
    """Obligations that already count this document as payment evidence."""
    rows = (
        db.query(ObligationPaymentEdge.obligation_id)
        .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
        .filter(
            PaymentEvidence.source_system == "legacy_receipt",
            PaymentEvidence.evidence_ref == f"legacy-receipt-{payment_id}",
            PaymentEvidence.active.is_(True),
            ObligationPaymentEdge.state == "active",
        )
    )
    return {row[0] for row in rows}


def other_payment_proofs(db: Session, obligation_id: str, payment_id: int) -> list[int | None]:
    """Other proof already on an obligation; ``None`` stands for non-document evidence."""
    own_ref = f"legacy-receipt-{payment_id}"
    proofs: set[int | None] = {
        row[0]
        for row in db.query(ObligationDocument.document_id).filter(
            ObligationDocument.obligation_id == obligation_id,
            ObligationDocument.role == "receipt",
            ObligationDocument.excluded.is_(False),
            ObligationDocument.document_id != payment_id,
        )
    }
    edges = (
        db.query(PaymentEvidence.source_system, PaymentEvidence.evidence_ref)
        .join(ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id)
        .filter(
            ObligationPaymentEdge.obligation_id == obligation_id,
            ObligationPaymentEdge.state == "active",
            PaymentEvidence.active.is_(True),
        )
    )
    for source_system, ref in edges:
        if source_system != "legacy_receipt":
            proofs.add(None)
        elif ref != own_ref:
            proofs.add(int(ref.removeprefix("legacy-receipt-")))
    return sorted(proofs, key=lambda item: (item is None, item or 0))


def distinct_payment_detail(
    action_id: int, proofs: list[int | None], *, counted_elsewhere: bool = False
) -> dict[str, Any]:
    """409 detail asking the operator to confirm a proof is not a duplicate."""
    return {
        "code": "distinct_payment_confirmation_required",
        "message": (
            "This payment already has other proof. Confirm that this is "
            "a separate payment before counting it."
        ),
        "action_id": action_id,
        "existing_payment_document_ids": [item for item in proofs if item is not None],
        "has_other_evidence": None in proofs,
        "counted_on_other_action": counted_elsewhere,
    }
