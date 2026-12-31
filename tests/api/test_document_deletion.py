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
    response = client.delete("/api/documents/101?origin=comparison_left")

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
    assert events[0]["payload"]["origin"] == "comparison_left"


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


def test_delete_is_logged_before_paperless_and_restores_only_that_document(
    client, mock_paperless, source_database, series
):
    async def delete(document_id):
        events = list_correction_events(event_type="document_deleted")
        assert events[0]["target_id"] == str(document_id)
        assert events[0]["payload"]["status"] == "started"
        return True

    mock_paperless.get_document = AsyncMock(return_value={"id": 101, "title": "Paystub"})
    mock_paperless.delete_document = AsyncMock(side_effect=delete)
    mock_paperless.restore_document = AsyncMock()
    response = client.delete("/api/documents/101")
    assert response.status_code == 200, response.text
    event_id = response.json()["deletion_event_id"]
    event = list_correction_events(event_type="document_deleted")[0]
    assert event["payload"]["status"] == "completed"
    assert event["payload"]["title"] == "Paystub"
    assert event["payload"]["series"] == ["Checking"]
    assert "paperless_deleted_at" in event["payload"]
    assert client.post(f"/api/triage/corrections/{event_id}/undo").status_code == 409

    restored = client.post(f"/api/documents/deletion-history/{event_id}/restore")
    assert restored.status_code == 200, restored.text
    mock_paperless.restore_document.assert_awaited_once_with(101)
    assert source_database.get_series(series.id).document_ids == [102]
    assert (
        list_correction_events(event_type="document_deleted")[0]["payload"]["status"] == "restored"
    )
    assert client.post(f"/api/documents/deletion-history/{event_id}/restore").status_code == 409


def test_uncertain_delete_and_cleanup_failure_remain_in_history(
    client, mock_paperless, source_database, series, monkeypatch
):
    mock_paperless.delete_document = AsyncMock(side_effect=httpx.ConnectError("unavailable"))
    assert client.delete("/api/documents/101").status_code == 502
    assert (
        list_correction_events(event_type="document_deleted")[0]["payload"]["status"]
        == "delete_unconfirmed"
    )
    assert source_database.get_series(series.id).document_ids == [101, 102]

    mock_paperless.delete_document = AsyncMock(return_value=True)
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.document_deletion._clean_up",
        lambda *args: (_ for _ in ()).throw(RuntimeError("cleanup failed")),
    )
    assert client.delete("/api/documents/101").status_code == 500
    event = list_correction_events(event_type="document_deleted")[0]
    assert event["payload"]["status"] == "cleanup_failed"
    assert "paperless_deleted_at" in event["payload"]
    mock_paperless.restore_document = AsyncMock()
    mock_paperless.get_document = AsyncMock(return_value={"id": 101})
    assert client.post(f"/api/documents/deletion-history/{event['id']}/restore").status_code == 200


def test_restore_failure_is_not_reported_as_success(
    client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock(return_value=True)
    mock_paperless.restore_document = AsyncMock(side_effect=httpx.ConnectError("unavailable"))
    event_id = client.delete("/api/documents/101").json()["deletion_event_id"]
    assert client.post(f"/api/documents/deletion-history/{event_id}/restore").status_code == 502
    assert (
        list_correction_events(event_type="document_deleted")[0]["payload"]["status"]
        == "restore_unconfirmed"
    )


def test_already_missing_is_not_offered_for_automatic_restore(
    client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock(return_value=False)
    response = client.delete("/api/documents/101")
    assert response.status_code == 200
    assert response.json()["status"] == "already_missing"
    assert (
        client.post(
            f"/api/documents/deletion-history/{response.json()['deletion_event_id']}/restore"
        ).status_code
        == 409
    )


def test_stale_deletion_cannot_restore_a_later_attempt(
    client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock(return_value=True)
    first = client.delete("/api/documents/101").json()["deletion_event_id"]
    second = client.delete("/api/documents/101").json()["deletion_event_id"]
    mock_paperless.restore_document = AsyncMock()
    assert first != second
    assert client.post(f"/api/documents/deletion-history/{first}/restore").status_code == 409
    mock_paperless.restore_document.assert_not_awaited()


def test_cleanup_retry_does_not_hide_the_original_restorable_deletion(
    client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock(side_effect=[True, False])
    mock_paperless.restore_document = AsyncMock()
    mock_paperless.get_document = AsyncMock(return_value={"id": 101})
    first = client.delete("/api/documents/101").json()["deletion_event_id"]
    assert client.delete("/api/documents/101").json()["status"] == "already_missing"
    assert client.post(f"/api/documents/deletion-history/{first}/restore").status_code == 200
    mock_paperless.restore_document.assert_awaited_once_with(101)


def test_restore_refuses_a_different_paperless_deployment(
    app, client, mock_paperless, source_database, series
):
    mock_paperless.delete_document = AsyncMock(return_value=True)
    event_id = client.delete("/api/documents/101").json()["deletion_event_id"]
    history = client.get("/api/triage/corrections?event_type=document_deleted").json()
    assert history["items"][0]["id"] == event_id
    app.state.hub_settings.paperless_url = "https://different-paperless.example"
    mock_paperless.restore_document = AsyncMock()
    assert client.post(f"/api/documents/deletion-history/{event_id}/restore").status_code == 409
    mock_paperless.restore_document.assert_not_awaited()
