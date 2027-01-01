"""Derive independent Needs Review decisions from saved answers and AI suggestions."""

from __future__ import annotations

import hashlib
import json
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    IntakeQuickTriage,
    IntakeQuickTriageFreshnessCursor,
    IntakeQuickTriageReview,
    IntakeQuickTriageSuggestionReview,
    get_session,
    init_db,
)

AI_SUGGESTIONS_DECISION = "suggestions"
AI_ACTION_ANSWERS: dict[str, str] = {
    "PAY": "pay",
    "RESPOND": "respond",
    "SIGN": "sign",
    "SCHEDULE": "schedule",
    "CANCEL": "renew_cancel",
    "RENEW": "renew_cancel",
    "REVIEW": "review",
}
AI_ANSWER_LABELS = {
    "pay": "Pay",
    "respond": "Respond",
    "sign": "Sign",
    "schedule": "Schedule",
    "renew_cancel": "Renew or cancel",
    "review": "Review",
}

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


def _action_suggestion_signature(actions: list[Action]) -> str:
    source = [
        {
            "id": action.id,
            "identity": action.analysis_identity,
            "action_type": action.action_type,
            "title": action.title,
            "confidence": action.confidence,
            "amount": action.amount,
            "due_date": action.due_date.isoformat() if action.due_date else None,
        }
        for action in sorted(actions, key=lambda row: row.id)
    ]
    encoded = json.dumps(source, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


def _ai_suggestion(
    actions: list[Action], triage: IntakeQuickTriage | None
) -> tuple[list[str], list[Action], str] | None:
    if triage and "nothing" in (triage.answers or []):
        return None
    grouped: dict[str, list[Action]] = {}
    for action in actions:
        answer = AI_ACTION_ANSWERS.get((action.action_type or "").upper())
        if answer:
            grouped.setdefault(answer, []).append(action)

    operator_answers = set(triage.answers or []) if triage else set()
    if triage:
        operator_answers.update(triage.touched_answers or [])
    remaining = {
        answer: rows for answer, rows in grouped.items() if answer not in operator_answers
    }
    if not remaining:
        return None
    suggested = sorted(remaining)
    sources = [action for rows in remaining.values() for action in rows]
    return suggested, sources, _action_suggestion_signature(sources)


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


def list_ai_suggestion_document_ids(
    document_id: int | None = None, status: str | None = None
) -> list[int]:
    """Documents whose suggestion would be listed, ignoring analysis freshness."""
    candidates = _candidate_action_document_ids(document_id)
    return sorted(
        {
            item["metadata"]["document_id"]
            for item in list_quick_triage_reviews(status, document_id, candidates)
            if item["metadata"]["decision"] == AI_SUGGESTIONS_DECISION
        }
    )


def _candidate_action_document_ids(document_id: int | None) -> set[int]:
    init_db()
    with get_session() as db:
        query = db.query(Action.document_id).filter(
            Action.origin == "inferred",
            Action.status == "pending",
            Action.confidence >= 70,
            Action.superseded_by_action_id.is_(None),
            Action.action_type.in_(AI_ACTION_ANSWERS),
        )
        if document_id is not None:
            query = query.filter(Action.document_id == document_id)
        return {row[0] for row in query.distinct().all()}


def get_freshness_cursor(scope: str) -> int | None:
    init_db()
    with get_session() as db:
        row = db.get(IntakeQuickTriageFreshnessCursor, scope)
        return row.document_id if row else None


def advance_freshness_cursor(scope: str, previous: int | None, document_id: int) -> None:
    """Move the cursor only if no other request or worker moved it first."""
    init_db()
    with get_session() as db:
        if previous is None:
            statement = (
                sqlite_insert(IntakeQuickTriageFreshnessCursor)
                .values(scope=scope, document_id=document_id)
                .on_conflict_do_nothing(index_elements=["scope"])
            )
        else:
            statement = (
                update(IntakeQuickTriageFreshnessCursor)
                .where(
                    IntakeQuickTriageFreshnessCursor.scope == scope,
                    IntakeQuickTriageFreshnessCursor.document_id == previous,
                )
                .values(document_id=document_id)
            )
        db.execute(statement)
        db.commit()


def list_quick_triage_reviews(
    status: str | None = None,
    document_id: int | None = None,
    fresh_document_ids: set[int] | None = None,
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
        suggestion_reviews = {
            row.document_id: row
            for row in db.query(IntakeQuickTriageSuggestionReview).all()
            if document_id is None or row.document_id == document_id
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
        fresh_ids = fresh_document_ids or set()
        action_rows = (
            db.query(Action).filter(
                Action.origin == "inferred",
                Action.status == "pending",
                Action.confidence >= 70,
                Action.superseded_by_action_id.is_(None),
                Action.action_type.in_(AI_ACTION_ANSWERS),
                Action.document_id.in_(fresh_ids),
            )
            if fresh_ids
            else None
        )
        actions_by_document: dict[int, list[Action]] = {}
        if action_rows is not None:
            if document_id is not None:
                action_rows = action_rows.filter(Action.document_id == document_id)
            for action in action_rows.all():
                actions_by_document.setdefault(action.document_id, []).append(action)
        triage_rows = db.query(IntakeQuickTriage).filter(
            IntakeQuickTriage.document_id.in_(actions_by_document)
        ).all() if actions_by_document else []
        triage_by_document = {row.document_id: row for row in triage_rows}
        for current_document_id, actions in sorted(actions_by_document.items()):
            suggestion = _ai_suggestion(actions, triage_by_document.get(current_document_id))
            if suggestion is None:
                continue
            answers, _actions, signature = suggestion
            review = suggestion_reviews.get(current_document_id)
            reviewed = review is not None and review.suggestion_signature == signature
            item_status = "resolved" if reviewed else "pending"
            if status is not None and status != item_status:
                continue
            triage = triage_by_document.get(current_document_id)
            updated_at = max(
                (action.updated_at for action in _actions if action.updated_at is not None),
                default=None,
            )
            items.append(
                {
                    "id": f"quick:{current_document_id}:suggestions",
                    "item_type": "quick_triage",
                    "priority": 0,
                    "status": item_status,
                    "source": "quick_triage",
                    "target_type": "document",
                    "target_id": str(current_document_id),
                    "reason": "Review AI suggestions",
                    "metadata": {
                        "document_id": current_document_id,
                        "decision": AI_SUGGESTIONS_DECISION,
                        "triage_revision": triage.revision if triage else 0,
                        "suggestion_signature": signature,
                        "suggested_answers": answers,
                        "suggested_labels": [AI_ANSWER_LABELS[answer] for answer in answers],
                    },
                    "deferred_until": None,
                    "resolved_at": review.reviewed_at.isoformat() if reviewed else None,
                    "resolved_action": "reviewed" if reviewed else None,
                    "created_at": updated_at.isoformat() if updated_at else None,
                }
            )
        return items


def mark_ai_suggestions_reviewed(
    db: Session,
    document_id: int,
    expected_signature: str,
    *,
    analysis_is_fresh: bool,
) -> None:
    if not analysis_is_fresh:
        raise ValueError(
            "Action analysis is no longer fresh. Reload this review before continuing."
        )
    actions = (
        db.query(Action)
        .filter(
            Action.document_id == document_id,
            Action.origin == "inferred",
            Action.status == "pending",
            Action.confidence >= 70,
            Action.superseded_by_action_id.is_(None),
            Action.action_type.in_(AI_ACTION_ANSWERS),
        )
        .all()
    )
    suggestion = _ai_suggestion(actions, db.get(IntakeQuickTriage, document_id))
    if suggestion is None or suggestion[2] != expected_signature:
        raise ValueError("AI suggestions changed. Reload this review before continuing.")
    reviewed_at = datetime.now(UTC).replace(tzinfo=None)
    db.execute(
        sqlite_insert(IntakeQuickTriageSuggestionReview)
        .values(
            document_id=document_id,
            suggestion_signature=expected_signature,
            reviewed_at=reviewed_at,
        )
        .on_conflict_do_update(
            index_elements=["document_id"],
            set_={"suggestion_signature": expected_signature, "reviewed_at": reviewed_at},
        )
    )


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
        for field in ("suggestion_signature", "suggested_answers", "suggested_labels"):
            if field in item["metadata"]:
                grouped[document_id]["metadata"]["decisions"][-1][field] = item["metadata"][field]
    return list(grouped.values())
