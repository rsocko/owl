from datetime import UTC, datetime, timedelta
from unittest.mock import patch

import httpx
import pytest


def task(id, *, duplicate=None, acknowledged=False, status="failure"):
    return {
        "id": id,
        "task_id": f"celery-{id}",
        "task_type": "consume_file",
        "status": status,
        "acknowledged": acknowledged,
        "date_created": f"2026-01-{id:02d}T12:00:00Z",
        "trigger_source": "mail",
        "input_data": {"filename": f"{id}.pdf"},
        "result_data": {"duplicate_of": duplicate} if duplicate else {"error_message": "Failed"},
    }


@pytest.fixture
def paperless(mock_paperless):
    mock_paperless.list_import_tasks.return_value = []
    mock_paperless.list_trash.return_value = []
    mock_paperless.get_trash_delay.return_value = 30

    async def acknowledge(ids):
        for record in mock_paperless.list_import_tasks.return_value:
            if record["id"] in ids:
                record["acknowledged"] = True

    mock_paperless.acknowledge_import_tasks.side_effect = acknowledge
    with patch(
        "doc_intelligence_hub.api.routers.imports.make_paperless_client",
        return_value=mock_paperless,
    ):
        yield mock_paperless


def test_sync_grouping_history_triage_and_acknowledgement(client, paperless):
    paperless.list_import_tasks.return_value = [
        task(1, duplicate=42),
        task(2, duplicate=42),
        task(3, acknowledged=True),
        task(4, status="revoked"),
    ]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    assert client.post("/api/imports/sync").status_code == 200
    result = client.get("/api/imports", params={"limit": 1}).json()
    assert result["total"] == 3
    item = result["items"][0]
    assert item["task_count"] == 2 and item["document_state"] == "trash"
    assert client.get("/api/imports", params={"status": "resolved"}).json()["total"] == 1
    queue = client.get("/api/triage/queue?type=paperless_import").json()
    assert queue["total"] == 2
    assert (
        client.get("/api/triage/stats").json()["by_type_status"]["paperless_import"]["pending"] == 2
    )
    assert client.post(f"/api/triage/queue/{item['id']}/dismiss").status_code == 200
    paperless.acknowledge_import_tasks.assert_awaited_once_with([1, 2])
    assert client.get(f"/api/imports/{item['id']}").json()["paperless_acknowledged"] is True
    assert client.post(f"/api/imports/{item['id']}/reopen").status_code == 409
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "resolved"


def test_import_detail_links_to_configured_paperless_trash(client, paperless, app):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    app.state.hub_settings.paperless_browser_url = "https://paperless.example/paperless/"
    assert client.get(f"/api/imports/{item['id']}").json()["trash_url"] == (
        "https://paperless.example/paperless/trash"
    )
    app.state.hub_settings.paperless_browser_url = "javascript:alert(1)"
    assert client.get(f"/api/imports/{item['id']}").json()["trash_url"] is None


def test_failed_sync_and_acknowledgement_preserve_open_items(client, paperless):
    paperless.list_import_tasks.return_value = [task(1)]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.side_effect = RuntimeError("secret upstream message")
    response = client.post("/api/imports/sync")
    assert response.status_code == 502 and "secret" not in response.text
    cached = client.get("/api/imports").json()
    assert cached["available"] is False and cached["total"] == 1 and cached["last_synced_at"]
    paperless.acknowledge_import_tasks.side_effect = RuntimeError("secret")
    response = client.post(f"/api/imports/{item['id']}/dismiss")
    assert response.status_code == 502 and "secret" not in response.text
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"


def test_dismiss_acknowledges_without_a_full_sync(client, paperless):
    paperless.list_import_tasks.return_value = [task(1)]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.reset_mock()
    assert client.post(f"/api/imports/{item['id']}/dismiss").status_code == 200
    paperless.list_import_tasks.assert_not_awaited()
    paperless.acknowledge_import_tasks.assert_awaited_once_with([1])


def test_restore_ack_failure_and_recovered_live_state(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.acknowledge_import_tasks.side_effect = RuntimeError("ack failed")
    assert client.post(f"/api/imports/{item['id']}/restore").status_code == 502
    paperless.restore_trash_document.assert_awaited_once_with(42)
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"
    paperless.list_trash.return_value = []
    paperless.get_document.return_value = {"id": 42, "title": "Restored"}
    client.post("/api/imports/sync")
    assert client.get(f"/api/imports/{item['id']}").json()["document_state"] == "live"


def test_external_acknowledgement_new_attempt_and_purged_state(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.return_value = [task(1, duplicate=42, acknowledged=True)]
    paperless.list_trash.return_value = []
    paperless.get_document.side_effect = httpx.HTTPStatusError(
        "not found",
        request=httpx.Request("GET", "http://paperless.test/documents/42"),
        response=httpx.Response(404),
    )
    client.post("/api/imports/sync")
    current = client.get(f"/api/imports/{item['id']}").json()
    assert current["paperless_acknowledged"] is True and current["status"] == "resolved"
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 0
    assert current["document_state"] == "unknown"
    assert client.post(f"/api/imports/{item['id']}/restore").status_code == 409
    paperless.list_import_tasks.return_value.append(task(2, duplicate=42))
    client.post("/api/imports/sync")
    assert client.get("/api/imports", params={"status": "open"}).json()["total"] == 1
    assert client.post(f"/api/imports/{item['id']}/reopen").status_code == 409


def test_group_stays_open_until_all_tasks_are_acknowledged(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42), task(2, duplicate=42)]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.return_value[0]["acknowledged"] = True
    client.post("/api/imports/sync")
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 1
    assert client.post(f"/api/imports/{item['id']}/dismiss").status_code == 200
    paperless.acknowledge_import_tasks.assert_awaited_once_with([2])
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 0


def test_new_duplicate_is_separate_when_previous_task_clears_during_same_sync(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    client.post("/api/imports/sync")
    previous = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.return_value = [
        task(1, duplicate=42, acknowledged=True),
        task(2, duplicate=42),
    ]
    client.post("/api/imports/sync")
    results = client.get("/api/imports").json()["items"]
    assert len(results) == 2
    assert next(item for item in results if item["id"] == previous["id"])["status"] == "resolved"
    assert next(item for item in results if item["id"] != previous["id"])["status"] == "open"


def test_missing_task_keeps_last_known_state_and_cannot_be_falsely_acknowledged(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.return_value = []
    client.post("/api/imports/sync")
    current = client.get(f"/api/imports/{item['id']}").json()
    assert current["available"] is True
    assert current["unavailable_task_count"] == 1
    assert current["paperless_acknowledged"] is False
    assert client.post(f"/api/imports/{item['id']}/dismiss").status_code == 409
    assert client.post(f"/api/imports/{item['id']}/restore").status_code == 409
    paperless.acknowledge_import_tasks.assert_not_awaited()
    paperless.restore_trash_document.assert_not_awaited()
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"


def test_restore_remains_available_for_cleared_task_no_longer_returned(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42, acknowledged=True)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.return_value = []
    assert client.post(f"/api/imports/{item['id']}/restore").status_code == 200
    paperless.restore_trash_document.assert_awaited_once_with(42)
    paperless.acknowledge_import_tasks.assert_not_awaited()
    current = client.get(f"/api/imports/{item['id']}").json()
    assert current["unavailable_task_count"] == 1
    assert current["status"] == "resolved"


def test_non_import_attention_and_newly_observed_acknowledged_tasks(client, paperless):
    mail = {
        **task(1),
        "task_type": "mail_fetch",
        "task_type_display": "Mail Fetch",
        "input_data": {},
        "result_data": {"error_message": "Mailbox unavailable"},
    }
    system = {**task(2, status="revoked"), "task_type": "sanity_check", "input_data": {}}
    paperless.list_import_tasks.return_value = [mail, system]
    assert client.post("/api/imports/sync").status_code == 200
    items = client.get("/api/imports").json()["items"]
    assert len(items) == 2
    assert {item["tasks"][0]["task_type"] for item in items} == {"mail_fetch", "sanity_check"}
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 2
    assert client.post(f"/api/imports/{items[0]['id']}/dismiss").status_code == 200
    paperless.list_import_tasks.return_value.append(
        {**task(3, acknowledged=True), "task_type": "index_optimize"}
    )
    client.post("/api/imports/sync")
    assert client.get("/api/imports?status=open").json()["total"] == 1
    assert client.get("/api/imports?status=resolved").json()["total"] == 2


def test_existing_snoozes_are_removed_even_when_paperless_is_offline(client, paperless):
    from doc_intelligence_hub.modules.triage.database import TriageQueueItem, get_session

    paperless.list_import_tasks.return_value = [task(1), task(2, acknowledged=True)]
    client.post("/api/imports/sync")
    items = client.get("/api/imports").json()["items"]
    with get_session() as db:
        for item in items:
            stored = db.get(TriageQueueItem, item["id"])
            stored.status = "deferred"
            stored.deferred_until = datetime.now(UTC) + timedelta(days=1)
        db.commit()
    paperless.list_import_tasks.side_effect = RuntimeError("offline")
    assert client.post("/api/imports/sync").status_code == 502
    assert client.get("/api/triage/stats").json()["by_type_status"]["paperless_import"] == {
        "pending": 1,
        "resolved": 1,
    }
    assert (
        client.get(f"/api/imports/{items[0]['id']}").json()["history"][-1]["action"]
        == "snooze_removed"
    )


def test_trash_retention_is_taken_from_paperless(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [
        {"id": 42, "title": "Original", "deleted_at": "2026-01-01T12:00:00Z"}
    ]
    paperless.get_trash_delay.return_value = 14
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    assert item["deleted_at"] == "2026-01-01T12:00:00Z"
    assert item["trash_delay"] == 14
    paperless.get_trash_delay.side_effect = RuntimeError("settings unavailable")
    assert client.post("/api/imports/sync").status_code == 200
    assert client.get(f"/api/imports/{item['id']}").json()["trash_delay"] is None


def test_bulk_dismiss_reports_failures_without_closing_failed_items(client, paperless):
    paperless.list_import_tasks.return_value = [task(1), task(2)]
    client.post("/api/imports/sync")
    items = client.get("/api/imports").json()["items"]

    async def acknowledge(ids):
        if ids == [2]:
            raise RuntimeError("unavailable")
        for record in paperless.list_import_tasks.return_value:
            if record["id"] in ids:
                record["acknowledged"] = True

    paperless.acknowledge_import_tasks.side_effect = acknowledge
    response = client.post(
        "/api/triage/queue/bulk",
        json={"action": "dismiss", "item_ids": [item["id"] for item in items]},
    )
    assert response.status_code == 200
    assert response.json()["affected"] == 1
    assert len(response.json()["errors"]) == 1
    assert client.get("/api/imports?status=open").json()["total"] == 1
    assert client.get("/api/imports?status=resolved").json()["total"] == 1


def test_routine_bulk_dismiss_rechecks_document_state(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.get_document.return_value = {"id": 42, "title": "Original"}
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    assert item["document_state"] == "live"
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    response = client.post(
        "/api/triage/queue/bulk",
        json={"action": "dismiss", "item_ids": [item["id"]], "payload": {"routine_only": True}},
    )
    assert response.status_code == 200
    assert response.json()["affected"] == 0
    assert len(response.json()["errors"]) == 1
    paperless.acknowledge_import_tasks.assert_not_awaited()
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"


def test_restore_cleared_item_does_not_reacknowledge_or_reopen(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42, acknowledged=True)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports?status=resolved").json()["items"][0]
    response = client.post(f"/api/imports/{item['id']}/restore")
    paperless.restore_trash_document.assert_awaited_once_with(42)
    paperless.acknowledge_import_tasks.assert_not_awaited()
    assert response.status_code == 200
    assert response.json()["status"] == "resolved"
    stored = client.get(f"/api/imports/{item['id']}").json()
    assert stored["status"] == "resolved"
    assert stored["resolved_at"] == item["resolved_at"]
    assert stored["document_state"] == "live"
    assert stored["history"][-1]["action"] == "restore"


def test_restore_sync_failure_reports_no_restore_attempt(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.list_import_tasks.side_effect = RuntimeError("offline")

    response = client.post(f"/api/imports/{item['id']}/restore")
    assert response.status_code == 502
    assert response.json()["error"]["details"] == {
        "document_id": 42,
        "restore_attempted": False,
        "restore_confirmed": False,
        "acknowledgement_attempted": False,
        "acknowledgement_confirmed": False,
    }
    paperless.restore_trash_document.assert_not_awaited()
    paperless.acknowledge_import_tasks.assert_not_awaited()
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"


def test_unconfirmed_restore_does_not_attempt_acknowledgement(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    paperless.restore_trash_document.side_effect = RuntimeError("timeout")

    response = client.post(f"/api/imports/{item['id']}/restore")
    assert response.status_code == 502
    details = response.json()["error"]["details"]
    assert details["restore_attempted"] is True
    assert details["restore_confirmed"] is False
    assert details["acknowledgement_attempted"] is False
    paperless.acknowledge_import_tasks.assert_not_awaited()
    assert client.get(f"/api/imports/{item['id']}").json()["status"] == "open"


def test_paperless_tasks_cannot_be_deferred_or_reopened(client, paperless):
    paperless.list_import_tasks.return_value = [task(1, duplicate=42)]
    client.post("/api/imports/sync")
    item = client.get("/api/imports").json()["items"][0]
    assert client.post(f"/api/triage/queue/{item['id']}/defer").status_code == 422
    assert (
        client.post(
            "/api/triage/queue/bulk", json={"action": "defer", "item_ids": [item["id"]]}
        ).status_code
        == 422
    )
    assert client.post(f"/api/triage/queue/{item['id']}/undo").status_code == 422
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 1
    assert client.get("/api/imports?status=pending").json()["total"] == 1
    assert client.get("/api/imports?status=deferred").json()["total"] == 0
    assert client.post(f"/api/imports/{item['id']}/reopen").status_code == 409


def test_status_filters_follow_paperless_not_stale_owl_status(client, paperless):
    from doc_intelligence_hub.modules.triage.database import TriageQueueItem, get_session

    paperless.list_import_tasks.return_value = [
        task(1),
        task(2),
        task(3, acknowledged=True),
        task(4, acknowledged=True),
    ]
    client.post("/api/imports/sync")
    items = client.get("/api/imports").json()["items"]
    with get_session() as db:
        for item, status in zip(
            items, ("pending", "deferred", "resolved", "dismissed"), strict=True
        ):
            db.get(TriageQueueItem, item["id"]).status = status
        db.commit()
    for status, acknowledged in (("pending", False), ("resolved", True)):
        page = client.get("/api/imports", params={"status": status, "limit": 1}).json()
        assert page["total"] == 2
        assert page["items"][0]["paperless_acknowledged"] is acknowledged
    assert client.get("/api/imports?status=open").json()["total"] == 2
    assert client.get("/api/imports?status=deferred").json()["total"] == 0
    client.post("/api/imports/sync")
    assert client.get("/api/triage/queue?type=paperless_import").json()["total"] == 2


def test_sources_and_disjoint_outcomes_are_filtered_before_pagination(client, paperless, app):
    tasks = [
        task(1, duplicate=42),
        task(2, duplicate=43),
        task(3),
        task(4, status="revoked"),
    ]
    tasks[0]["trigger_source"] = "mail"
    tasks[1]["trigger_source"] = "api"
    tasks[2]["trigger_source"] = "scanner"
    tasks[3]["trigger_source"] = "mail"
    paperless.list_import_tasks.return_value = tasks
    paperless.list_trash.return_value = [{"id": 42, "title": "Trashed"}]
    paperless.get_document.return_value = {"id": 43, "title": "Live"}
    client.post("/api/imports/sync")

    result = client.get("/api/imports?kind=trashed&limit=1").json()
    assert result["total"] == 1
    assert result["items"][0]["duplicate_of"] == 42
    assert result["items"][0]["kind"] == "duplicate"
    assert result["sources"] == ["api", "mail", "scanner"]
    result = client.get("/api/imports?kind=duplicate&limit=1").json()
    assert result["total"] == 1 and result["items"][0]["duplicate_of"] == 43
    assert client.get("/api/imports?kind=duplicate&offset=1").json()["items"] == []
    assert client.get("/api/imports?source=mail&limit=1").json()["total"] == 2
    assert client.get("/api/imports?search=not-found").json()["sources"] == [
        "api",
        "mail",
        "scanner",
    ]

    app.state.hub_settings.paperless_url = "http://other-paperless.test"
    assert client.get("/api/imports").json()["sources"] == []


def test_sort_uses_latest_attempt_and_prioritizes_open_items_before_pagination(client, paperless):
    old_failures = [
        {**task(i, acknowledged=True), "date_created": "2026-01-01T00:00:00Z"} for i in range(1, 52)
    ]
    duplicate = {**task(52, duplicate=42), "date_created": "2026-02-01T00:00:00Z"}
    later_attempt = {**task(53, duplicate=42), "date_created": "2026-04-01T00:00:00Z"}
    trashed = {**task(54, duplicate=43), "date_created": "2026-03-01T00:00:00Z"}
    undated = {**task(55), "date_created": None}
    paperless.list_import_tasks.return_value = old_failures + [
        duplicate,
        later_attempt,
        trashed,
        undated,
    ]
    paperless.list_trash.return_value = [{"id": 43, "title": "Trashed"}]
    client.post("/api/imports/sync")

    recent = client.get("/api/imports?sort=recent&limit=1").json()
    assert recent["total"] == 54
    assert recent["items"][0]["duplicate_of"] == 42
    assert recent["items"][0]["task_count"] == 2
    assert (
        client.get("/api/imports?sort=recent&offset=1&limit=1").json()["items"][0]["duplicate_of"]
        == 43
    )
    assert (
        client.get("/api/imports?sort=recent&offset=53").json()["items"][0]["tasks"][0]["id"] == 55
    )

    priority = client.get("/api/imports?sort=priority&limit=3").json()["items"]
    assert [item["tasks"][0]["id"] for item in priority] == [54, 55, 52]
    assert all(item["status"] == "open" for item in priority)
    assert client.get("/api/imports?sort=invalid").status_code == 422


def test_triage_metadata_tracks_latest_attempt_and_live_state(client, paperless):
    duplicate = task(1, duplicate=42)
    failure = task(2)
    failure["result_data"]["error_message"] = "Could not read the file"
    paperless.list_import_tasks.return_value = [duplicate, failure]
    paperless.list_trash.return_value = [{"id": 42, "title": "Original"}]
    client.post("/api/imports/sync")

    queue = client.get("/api/triage/queue?type=paperless_import").json()["items"]
    duplicate_item = next(item for item in queue if item["metadata"]["kind"] == "duplicate")
    failure_item = next(item for item in queue if item["metadata"]["kind"] == "failure")
    assert duplicate_item["metadata"]["latest_filename"] == "1.pdf"
    assert duplicate_item["metadata"]["document_state"] == "trash"
    assert duplicate_item["reason"] == "1.pdf — Duplicate of Original (in Trash)"
    assert failure_item["reason"] == "2.pdf — Could not read the file"
    assert failure_item["metadata"]["outcome"] == "failure"

    paperless.list_import_tasks.return_value.append(task(3, duplicate=42))
    paperless.list_trash.return_value = []
    paperless.get_document.return_value = {"id": 42, "title": "Restored"}
    client.post("/api/imports/sync")
    current = client.get(f"/api/triage/queue/{duplicate_item['id']}").json()
    assert current["metadata"]["latest_filename"] == "3.pdf"
    assert current["metadata"]["latest_task_id"] == 3
    assert current["metadata"]["task_count"] == 2
    assert current["metadata"]["document_state"] == "live"
    assert current["reason"] == "3.pdf — Duplicate of Restored"
