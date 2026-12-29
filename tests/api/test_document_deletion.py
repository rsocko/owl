"""Deleting a document moves it to the Paperless trash and cleans up OWL."""

from __future__ import annotations

from unittest.mock import AsyncMock

import httpx
import pytest

from doc_intelligence_hub.modules.action_queue.database import Action
from doc_intelligence_hub.modules.action_queue.database import get_session as get_aq_session
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.document_sources.models import DocumentSeriesCreate
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.triage.database import (
    create_action_classification_review,
    create_duplicate_pair,
    find_existing_duplicate_pair,
    get_queue_item,
    list_correction_events,
)


@pytest.fixture()
def source_database(app, tmp_path):
    database_path = tmp_path / "document-sources.db"
    config_path = tmp_path / "statements.yaml"
    config_path.write_text(f"runtime:\n  database_path: '{database_path}'\n")
    app.state.statement_tracker_config = str(config_path)
    app.state.statement_tracker_config_loaded = None
    database = SourceDatabase(
        str(database_path), paperless_deployment_identity("http://paperless.test")
    )
    database.sync_sources([{"id": 42, "name": "Example Bank"}])
    yield database
    database.close()


@pytest.fixture()
def series(source_database):
    return source_database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42,
            name="Checking",
            kind="statement",
            document_ids=[101, 102],
        )
    )


def _paperless_error(status: int) -> httpx.HTTPStatusError:
    request = httpx.Request("GET", "http://paperless.test/api/documents/101/")
    return httpx.HTTPStatusError(
        "error", request=request, response=httpx.Response(status, request=request)
    )


def test_delete_removes_document_from_paperless_and_owl(
    client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock()
    create_duplicate_pair(doc_a_id=101, doc_b_id=102, similarity_score=0.9)
    db = get_aq_session()
    db.add(
        Action(
            document_id=101,
            document_title="Statement",
            action_type="PAY",
            title="Pay",
            status="pending",
        )
    )
    db.commit()
    action_id = db.query(Action.id).filter(Action.document_id == 101).scalar()
    db.close()
    review = create_action_classification_review(
        action_id=action_id, document_id=101, confidence=50, reason="Unsure", metadata={}
    )

    impact = client.get("/api/documents/101/deletion-impact").json()
    response = client.delete("/api/documents/101")

    assert impact["series"] == ["Checking"]
    assert response.status_code == 200, response.text
    mock_paperless.delete_document.assert_awaited_once_with(101)
    assert source_database.get_series(series.id).document_ids == [102]
    assert find_existing_duplicate_pair(101, 102) is None
    assert get_queue_item(review["id"])["status"] == "dismissed"
    db = get_aq_session()
    assert db.query(Action).filter(Action.document_id == 101).one().status != "pending"
    db.close()
    events = list_correction_events(event_type="document_deleted")
    assert "101" in str(events)


def test_failed_paperless_delete_changes_nothing(client, mock_paperless, source_database, series):
    mock_paperless.delete_document = AsyncMock(side_effect=_paperless_error(403))

    response = client.delete("/api/documents/101")

    assert response.status_code == 502
    assert source_database.get_series(series.id).document_ids == [101, 102]


def test_delete_requires_paperless_writes(app, client, mock_paperless, source_database, series):
    mock_paperless.delete_document = AsyncMock()
    app.state.hub_settings.write_to_paperless = False

    response = client.delete("/api/documents/101")

    assert response.status_code == 409
    mock_paperless.delete_document.assert_not_awaited()


def test_cleanup_only_runs_when_paperless_no_longer_has_the_document(
    client, mock_paperless, source_database, series
):
    mock_paperless.get_document = AsyncMock(return_value={"id": 101})
    assert client.post("/api/documents/101/deleted-cleanup").status_code == 409
    assert source_database.get_series(series.id).document_ids == [101, 102]

    mock_paperless.get_document = AsyncMock(side_effect=_paperless_error(404))
    assert client.post("/api/documents/101/deleted-cleanup").status_code == 200
    assert source_database.get_series(series.id).document_ids == [102]
