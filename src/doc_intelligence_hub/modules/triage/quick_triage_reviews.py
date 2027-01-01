"""Derive independent Needs Review decisions from saved quick-triage answers."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    IntakeQuickTriage,
    IntakeQuickTriageReview,
    get_session,
    init_db,
)

DECISIONS: dict[str, tuple[str, set[str]]] = {
    "actions": (
        "Review actions",
        {"pay", "respond", "sign", "schedule", "renew_cancel", "review", "bill_invoice", "statement", "money_owed"},
    ),
    "series": ("Review series", {"series", "statement"}),
    "payment": (
        "Review payment evidence",
        {"pay", "bill_invoice", "statement", "proof_of_payment", "payment_notice"},
    ),
    "related": (
        "Review related documents",
        {"related_document", "eob_claim", "proof_of_payment", "payment_notice"},
    ),
    "group": ("Review group or project", {"group"}),
    "tax": ("Review tax details", {"tax_record"}),
    "other": ("Review note", {"other"}),
}


def decision_signatures(answers: list[str]) -> dict[str, str]:
    if not isinstance(answers, list) or not all(isinstance(answer, str) for answer in answers):
        raise ValueError("Saved quick-triage answers are malformed.")
    selected = set(answers)
    return {
        decision: json.dumps(sorted(selected & triggers), separators=(",", ":"))
        for decision, (_label, triggers) in DECISIONS.items()
        if selected & triggers
    }


def invalidate_changed_reviews(
    db: Session, document_id: int, old_answers: list[str], new_answers: list[str]
) -> None:
    old, new = decision_signatures(old_answers), decision_signatures(new_answers)
    changed = [decision for decision in old.keys() | new.keys() if old.get(decision) != new.get(decision)]
    if changed:
        db.execute(
            delete(IntakeQuickTriageReview).where(
                IntakeQuickTriageReview.document_id == document_id,
                IntakeQuickTriageReview.decision.in_(changed),
            )
        )


def list_quick_triage_reviews(
    status: str | None = None, document_id: int | None = None
) -> list[dict[str, Any]]:
    init_db()
    with get_session() as db:
        review_query = db.query(IntakeQuickTriageReview)
        triage_query = db.query(IntakeQuickTriage)
        if document_id is not None:
            review_query = review_query.filter(IntakeQuickTriageReview.document_id == document_id)
            triage_query = triage_query.filter(IntakeQuickTriage.document_id == document_id)
        reviews = {
            (row.document_id, row.decision): row
            for row in review_query.all()
        }
        items = []
        for triage in triage_query.all():
            for decision, signature in decision_signatures(triage.answers).items():
                review = reviews.get((triage.document_id, decision))
                reviewed = review is not None and review.answer_signature == signature
                item_status = "resolved" if reviewed else "pending"
                if status is not None and status != item_status:
                    continue
                label = DECISIONS[decision][0]
                items.append(
                    {
                        "id": f"quick:{triage.document_id}:{decision}",
                        "item_type": "quick_triage",
                        "priority": 0,
                        "status": item_status,
                        "source": "quick_triage",
                        "target_type": "document",
                        "target_id": str(triage.document_id),
                        "reason": label,
                        "metadata": {
                            "document_id": triage.document_id,
                            "decision": decision,
                            "triage_revision": triage.revision,
                        },
                        "deferred_until": None,
                        "resolved_at": review.reviewed_at.isoformat() if reviewed else None,
                        "resolved_action": "reviewed" if reviewed else None,
                        "created_at": triage.updated_at.isoformat() if triage.updated_at else None,
                    }
                )
        return items


def mark_quick_triage_reviewed(
    db: Session, triage: IntakeQuickTriage, decision: str
) -> None:
    signature = decision_signatures(triage.answers).get(decision)
    if signature is None:
        raise ValueError("This decision no longer applies to the saved answers.")
    review = db.get(IntakeQuickTriageReview, (triage.document_id, decision))
    if review is None:
        review = IntakeQuickTriageReview(document_id=triage.document_id, decision=decision)
        db.add(review)
    review.answer_signature = signature
    review.reviewed_at = datetime.now(UTC).replace(tzinfo=None)


def group_quick_triage_by_document(items: list[dict[str, Any]]) -> list[dict[str, Any]]:
    grouped: dict[str, dict[str, Any]] = {}
    for item in items:
        document_id = item["target_id"]
        if document_id not in grouped:
            grouped[document_id] = {
                **item,
                "id": f"quick:{document_id}",
                "reason": "Quick-triage decisions",
                "metadata": {
                    "document_id": item["metadata"]["document_id"],
                    "decisions": [],
                },
            }
        grouped[document_id]["metadata"]["decisions"].append(
            {
                "decision": item["metadata"]["decision"],
                "label": item["reason"],
                "triage_revision": item["metadata"]["triage_revision"],
            }
        )
    return list(grouped.values())
