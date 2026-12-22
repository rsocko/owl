from datetime import datetime, timedelta
from unittest.mock import AsyncMock

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.completion_notes import drain_completion_notes
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    Base,
    CompletionNoteProjection,
)
from doc_intelligence_hub.modules.action_queue.lifecycle import transition_action_status


@pytest.fixture
def db():
    engine = create_engine("sqlite://")
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        action = Action(
            document_id=42,
            document_title="Bill",
            action_type="REVIEW",
            title="Call the provider",
            status="pending",
            version=1,
        )
        session.add(action)
        session.commit()
        yield session


def test_completion_intent_is_transactional_and_each_transition_is_independent(db):
    action = db.query(Action).one()
    transition_action_status(action, "completed")
    db.rollback()
    assert db.query(CompletionNoteProjection).count() == 0
    assert action.status == "pending"

    transition_action_status(action, "completed")
    action.version += 1
    db.commit()
    transition_action_status(action, "completed")
    db.commit()
    assert db.query(CompletionNoteProjection).count() == 1

    transition_action_status(action, "pending")
    action.version += 1
    transition_action_status(action, "completed")
    action.version += 1
    db.commit()
    assert db.query(CompletionNoteProjection).count() == 2


@pytest.mark.asyncio
async def test_uncertain_write_is_reconciled_without_reposting(db):
    action = db.query(Action).one()
    transition_action_status(action, "completed")
    db.commit()
    item = db.query(CompletionNoteProjection).one()
    client = AsyncMock()
    client.get_document_notes.return_value = []
    client.create_document_note.side_effect = TimeoutError("response lost")

    await drain_completion_notes(db, client)
    assert item.state == "uncertain"
    await drain_completion_notes(db, client)
    assert item.state == "uncertain"
    assert client.create_document_note.await_count == 1

    client.get_document_notes.return_value = [{"note": f"OWL completion reference: {item.id}"}]
    await drain_completion_notes(db, client)
    assert item.state == "delivered"
    assert client.create_document_note.await_count == 1


@pytest.mark.asyncio
async def test_read_failure_retries_and_interrupted_post_only_reconciles(db):
    action = db.query(Action).one()
    transition_action_status(action, "completed")
    db.commit()
    item = db.query(CompletionNoteProjection).one()
    client = AsyncMock()
    client.get_document_notes.side_effect = RuntimeError("unavailable")
    await drain_completion_notes(db, client)
    assert item.state == "pending"
    client.create_document_note.assert_not_awaited()

    item.state = "posting"
    item.updated_at = datetime.utcnow() - timedelta(minutes=6)
    db.commit()
    client.get_document_notes.side_effect = None
    client.get_document_notes.return_value = []
    await drain_completion_notes(db, client)
    assert item.state == "uncertain"
    client.create_document_note.assert_not_awaited()
