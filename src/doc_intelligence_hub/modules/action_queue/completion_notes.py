"""Transactional Paperless completion-note projection.

An ambiguous POST is never repeated automatically. Paperless has no
idempotency key for notes, so a marker permits read-back reconciliation but
cannot guarantee exactly-once delivery.
"""

import logging
from datetime import datetime, timedelta

from sqlalchemy import update
from sqlalchemy.orm import Session

from .database import CompletionNoteProjection

logger = logging.getLogger(__name__)


def _marker(projection: CompletionNoteProjection) -> str:
    return f"OWL completion reference: {projection.id}"


def _finish(
    db: Session,
    projection_id: str,
    expected_state: str,
    expected_updated_at: datetime,
    state: str,
    error: str | None,
) -> bool:
    changed = (
        db.execute(
            update(CompletionNoteProjection)
            .where(
                CompletionNoteProjection.id == projection_id,
                CompletionNoteProjection.state == expected_state,
                CompletionNoteProjection.updated_at == expected_updated_at,
            )
            .values(state=state, last_error=error, updated_at=datetime.utcnow())
        ).rowcount
        == 1
    )
    db.commit()
    return changed


async def drain_completion_notes(db: Session, client, *, limit: int = 50) -> dict:
    """Claim pending work and reconcile uncertain writes without replaying them."""
    cutoff = datetime.utcnow() - timedelta(minutes=5)
    candidates = (
        db.query(CompletionNoteProjection.id)
        .filter(
            (CompletionNoteProjection.state.in_(["pending", "uncertain"]))
            | (
                (CompletionNoteProjection.state == "posting")
                & (CompletionNoteProjection.updated_at < cutoff)
            )
        )
        .order_by(CompletionNoteProjection.updated_at, CompletionNoteProjection.id)
        .limit(limit)
        .all()
    )
    delivered = 0
    for (projection_id,) in candidates:
        claimed = (
            db.execute(
                update(CompletionNoteProjection)
                .where(
                    CompletionNoteProjection.id == projection_id,
                    CompletionNoteProjection.state == "pending",
                )
                .values(state="posting", updated_at=datetime.utcnow())
            ).rowcount
            == 1
        )
        db.commit()
        item = db.get(CompletionNoteProjection, projection_id)
        if not item or (not claimed and item.state not in {"posting", "uncertain"}):
            continue
        if not claimed and item.state == "posting" and item.updated_at >= cutoff:
            continue
        expected_state = item.state
        expected_updated_at = item.updated_at

        try:
            notes = await client.get_document_notes(item.document_id)
        except Exception as exc:
            _finish(
                db,
                projection_id,
                expected_state,
                expected_updated_at,
                "pending" if claimed else "uncertain",
                str(exc),
            )
            logger.warning("Completion note %s could not be reconciled: %s", item.id, exc)
            continue
        db.refresh(item)
        if item.state != expected_state or item.updated_at != expected_updated_at:
            continue
        if any(_marker(item) in str(note.get("note", "")) for note in notes):
            delivered += int(
                _finish(db, projection_id, expected_state, expected_updated_at, "delivered", None)
            )
        elif claimed:
            try:
                await client.create_document_note(
                    item.document_id,
                    f"Action completed: {item.action_title}\n"
                    f"Completed at: {item.completed_at.isoformat()} UTC\n{_marker(item)}",
                )
            except Exception as exc:
                _finish(
                    db, projection_id, expected_state, expected_updated_at, "uncertain", str(exc)
                )
                logger.warning("Completion note %s has an uncertain outcome: %s", item.id, exc)
            else:
                delivered += int(
                    _finish(
                        db, projection_id, expected_state, expected_updated_at, "delivered", None
                    )
                )
        else:
            _finish(
                db,
                projection_id,
                expected_state,
                expected_updated_at,
                "uncertain",
                "Paperless did not return the note; check it before retrying.",
            )
    return {"examined": len(candidates), "delivered": delivered}
