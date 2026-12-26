import asyncio

import httpx
import pytest

from doc_intelligence_hub.api.routers.series_tag_projection import projection_worker
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.document_sources.series_tag_projection import process_once
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)


class Paperless:
    def __init__(self):
        self.base_url = "http://paperless.test"
        self.documents = {1: {8}, 2: {8}}
        self.tasks = {}
        self.submissions = []
        self.failure = None

    async def get_document(self, document_id):
        return {"id": document_id, "tags": sorted(self.documents[document_id])}

    async def list_tags(self):
        return [{"id": 17, "name": "In a series"}, {"id": 8, "name": "Unrelated"}]

    async def list_documents_with_tag_id(self, tag_id):
        return [
            {"id": document_id, "tags": sorted(tags)}
            for document_id, tags in self.documents.items()
            if tag_id in tags
        ]

    async def submit_document_tag_edit(self, document_id, tag_id, *, remove=False):
        self.submissions.append((document_id, tag_id, remove))
        if self.failure:
            raise self.failure
        task_id = f"task-{len(self.submissions)}"
        self.tasks[task_id] = {"task_id": task_id, "status": "pending"}
        return httpx.Response(200, json={"result": "OK", "task_id": task_id})

    async def get_task(self, task_id):
        return self.tasks[task_id]

    async def aclose(self):
        pass


@pytest.fixture
def projection(tmp_path, monkeypatch, app):
    path = tmp_path / "projection.db"
    deployment = paperless_deployment_identity("http://paperless.test")
    db = SourceDatabase(path, deployment)
    conn = db.connect()
    conn.execute(
        """INSERT INTO document_sources
           (deployment_id, correspondent_id, current_name, review_state, created_at, updated_at)
           VALUES (?, 1, 'Synthetic', 'needs_review', 'now', 'now')""",
        (deployment,),
    )
    for series_id in ("a", "b"):
        conn.execute(
            """INSERT INTO document_series_v2
               (id, deployment_id, source_correspondent_id, name, kind, created_at, updated_at)
               VALUES (?, ?, 1, 'Synthetic', 'statement', 'now', 'now')""",
            (series_id, deployment),
        )
    conn.commit()
    paperless = Paperless()
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.series_tag_projection._database",
        lambda request: SourceDatabase(path, deployment),
    )
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.series_tag_projection.make_paperless_client",
        lambda request: paperless,
    )
    app.state.hub_settings.write_to_paperless = True
    yield db, paperless
    db.close()


def insert_member(db, document_id, series_id="a"):
    with db.connect():
        db.connect().execute(
            """INSERT INTO document_series_members_v2 (series_id, document_id, created_at)
               VALUES (?, ?, 'now')""",
            (series_id, document_id),
        )


def run_worker(db, paperless, *, write_enabled=True):
    asyncio.run(process_once(db, paperless, write_enabled=lambda: write_enabled))


def config(client, enabled=True):
    response = client.put("/api/series-tag-projection", json={"enabled": enabled, "tag_id": 17})
    assert response.status_code == 200, response.text


def items(client):
    response = client.get("/api/series-tag-projection")
    assert response.status_code == 200, response.text
    return response.json()["items"]


def decision(item, action):
    return {
        "generation": item["generation"],
        "observed_member": item["observed_member"],
        "observed_tagged": item["observed_tagged"],
        "action": action,
    }


def test_future_membership_waits_for_exact_task_and_verified_document(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "pending" and item["task_id"] == "task-1"
    assert paperless.submissions == [(1, 17, False)]
    paperless.tasks["task-1"] = {"task_id": "different", "status": "success"}
    paperless.documents[1].add(17)
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "pending"
    paperless.tasks["task-1"] = {"task_id": "task-1", "status": "success"}
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "synced"
    assert paperless.documents[1] == {8, 17}


def test_preexisting_tag_and_removal_require_explicit_review(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "conflict" and item["can_leave_unchanged"]
    assert paperless.submissions == []
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review",
            json=decision(item, "leave_unchanged"),
        ).status_code
        == 204
    )
    with db.connect():
        db.connect().execute("DELETE FROM document_series_members_v2 WHERE document_id = 1")
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "conflict" and item["can_remove_tag"]
    assert paperless.documents[1] == {8, 17}
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review",
            json=decision(item, "remove_tag"),
        ).status_code
        == 204
    )
    run_worker(db, paperless)
    assert paperless.submissions == [(1, 17, True)]
    assert items(client)[0]["status"] == "pending"
    paperless.documents[1].remove(17)
    paperless.tasks["task-1"]["status"] = "success"
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "synced"
    assert paperless.documents[1] == {8}


def test_uncertain_submission_is_persistent_and_never_blindly_retried(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    paperless.failure = httpx.ReadTimeout("synthetic timeout")
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "unknown"
    assert not item["can_retry"] and not item["can_leave_unchanged"]
    assert client.post("/api/series-tag-projection/items/1/retry").status_code == 409
    run_worker(db, paperless)
    assert len(paperless.submissions) == 1


def test_failed_task_rechecks_before_retry_and_external_edits_are_conflicts(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.tasks["task-1"]["status"] = "failure"
    run_worker(db, paperless)
    assert items(client)[0]["can_retry"]
    paperless.documents[1].add(17)
    assert client.post("/api/series-tag-projection/items/1/retry").status_code == 204
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert len(paperless.submissions) == 1


def test_membership_change_during_task_never_silently_removes_tag(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    with db.connect():
        db.connect().execute("DELETE FROM document_series_members_v2 WHERE document_id = 1")
    paperless.documents[1].add(17)
    paperless.tasks["task-1"]["status"] = "success"
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert paperless.submissions == [(1, 17, False)]


def test_backfill_is_separate_and_preview_stale_on_tag_or_membership_changes(client, projection):
    db, paperless = projection
    insert_member(db, 1)
    config(client)
    assert items(client) == []
    result = client.post("/api/series-tag-projection/backfill/preview")
    assert result.status_code == 200, result.text
    preview = result.json()
    assert preview["documents"] == [{"document_id": 1, "action": "would_add"}]
    paperless.documents[1].add(17)
    assert (
        client.post(
            "/api/series-tag-projection/backfill/apply",
            json={"preview_id": preview["preview_id"]},
        ).status_code
        == 409
    )
    preview = client.post("/api/series-tag-projection/backfill/preview").json()
    insert_member(db, 2)
    assert (
        client.post(
            "/api/series-tag-projection/backfill/apply",
            json={"preview_id": preview["preview_id"]},
        ).status_code
        == 409
    )
    assert paperless.submissions == []


def test_backfill_rechecks_after_confirmation_before_writing(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    insert_member(db, 1)
    config(client)
    preview = client.post("/api/series-tag-projection/backfill/preview").json()
    assert preview["documents"][0]["action"] == "already_tagged"
    result = client.post(
        "/api/series-tag-projection/backfill/apply",
        json={"preview_id": preview["preview_id"]},
    )
    assert result.status_code == 200, result.text
    paperless.documents[1].remove(17)
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert paperless.submissions == []


def test_backfill_surfaces_tagged_documents_outside_any_series(client, projection):
    db, paperless = projection
    paperless.documents[2].add(17)
    insert_member(db, 1)
    config(client)
    preview = client.post("/api/series-tag-projection/backfill/preview").json()
    assert preview["documents"] == [
        {"document_id": 1, "action": "would_add"},
        {"document_id": 2, "action": "outside_series"},
    ]
    assert (
        client.post(
            "/api/series-tag-projection/backfill/apply",
            json={"preview_id": preview["preview_id"]},
        ).status_code
        == 200
    )
    run_worker(db, paperless)
    outside = next(item for item in items(client) if item["document_id"] == 2)
    assert outside["status"] == "conflict" and outside["can_remove_tag"]
    assert (2, 17, True) not in paperless.submissions


def test_stale_review_refreshes_evidence_without_changing_paperless(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    item = items(client)[0]
    paperless.documents[1].remove(17)
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review",
            json=decision(item, "leave_unchanged"),
        ).status_code
        == 409
    )
    assert client.post("/api/series-tag-projection/items/1/refresh").status_code == 204
    updated = items(client)[0]
    assert updated["observed_member"] and not updated["observed_tagged"]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review",
            json=decision(updated, "leave_unchanged"),
        ).status_code
        == 204
    )
    assert paperless.submissions == []


def test_reviewed_removal_is_cancelled_if_membership_reappears(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    with db.connect():
        db.connect().execute("DELETE FROM document_series_members_v2 WHERE document_id = 1")
    run_worker(db, paperless)
    item = items(client)[0]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review",
            json=decision(item, "remove_tag"),
        ).status_code
        == 204
    )
    insert_member(db, 1)
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert paperless.submissions == []


def test_audit_surfaces_external_tag_changes_after_success(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.documents[1].add(17)
    paperless.tasks["task-1"]["status"] = "success"
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "synced"
    paperless.documents[1].remove(17)
    with db.connect():
        db.connect().execute("UPDATE series_tag_projection_state SET last_checked_at = NULL")
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "conflict"
    assert item["observed_member"] and not item["observed_tagged"]
    assert len(paperless.submissions) == 1


def test_missing_tag_can_be_explicitly_added_after_review(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.documents[1].add(17)
    paperless.tasks["task-1"]["status"] = "success"
    run_worker(db, paperless)
    paperless.documents[1].remove(17)
    with db.connect():
        db.connect().execute("UPDATE series_tag_projection_state SET last_checked_at = NULL")
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["can_add_tag"]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review", json=decision(item, "add_tag")
        ).status_code
        == 204
    )
    run_worker(db, paperless)
    assert paperless.submissions == [(1, 17, False), (1, 17, False)]
    assert items(client)[0]["status"] == "pending"


def test_approved_addition_is_cancelled_if_tag_appears_before_dispatch(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.documents[1].remove(17)
    assert client.post("/api/series-tag-projection/items/1/refresh").status_code == 204
    item = items(client)[0]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review", json=decision(item, "add_tag")
        ).status_code
        == 204
    )
    paperless.documents[1].add(17)
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert paperless.submissions == []


def test_approval_is_invalidated_by_membership_change_even_if_membership_returns(
    client, projection
):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.documents[1].remove(17)
    assert client.post("/api/series-tag-projection/items/1/refresh").status_code == 204
    item = items(client)[0]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review", json=decision(item, "add_tag")
        ).status_code
        == 204
    )
    with db.connect():
        db.connect().execute("DELETE FROM document_series_members_v2 WHERE document_id = 1")
    insert_member(db, 1)
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "conflict"
    assert item["observed_member"] is None
    assert paperless.submissions == []


def test_backfill_preview_is_single_use_and_no_pending_task_on_read_only(client, projection, app):
    db, paperless = projection
    insert_member(db, 1)
    config(client)
    preview = client.post("/api/series-tag-projection/backfill/preview").json()
    body = {"preview_id": preview["preview_id"]}
    assert client.post("/api/series-tag-projection/backfill/apply", json=body).status_code == 200
    assert client.post("/api/series-tag-projection/backfill/apply", json=body).status_code == 409
    app.state.hub_settings.write_to_paperless = False
    run_worker(db, paperless, write_enabled=False)
    assert paperless.submissions == []


def test_read_only_and_tag_change_protect_prior_history(client, projection, app):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    app.state.hub_settings.write_to_paperless = False
    run_worker(db, paperless, write_enabled=False)
    assert paperless.submissions == []
    preview = client.post("/api/series-tag-projection/backfill/preview").json()
    assert (
        client.post(
            "/api/series-tag-projection/backfill/apply", json={"preview_id": preview["preview_id"]}
        ).status_code
        == 409
    )
    result = client.put("/api/series-tag-projection", json={"enabled": True, "tag_id": 8})
    assert result.status_code == 409


def test_writeback_disabled_during_read_prevents_submission(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    writable = [True]
    original = paperless.get_document

    async def disable_before_return(document_id):
        result = await original(document_id)
        writable[0] = False
        return result

    paperless.get_document = disable_before_return
    asyncio.run(process_once(db, paperless, write_enabled=lambda: writable[0]))
    assert paperless.submissions == []
    assert items(client)[0]["status"] == "retryable"


def test_failed_removal_retry_retains_approval_but_rechecks_membership(client, projection):
    db, paperless = projection
    paperless.documents[1].add(17)
    config(client)
    insert_member(db, 1)
    with db.connect():
        db.connect().execute("DELETE FROM document_series_members_v2 WHERE document_id = 1")
    run_worker(db, paperless)
    item = items(client)[0]
    assert (
        client.post(
            "/api/series-tag-projection/items/1/review", json=decision(item, "remove_tag")
        ).status_code
        == 204
    )
    run_worker(db, paperless)
    paperless.tasks["task-1"]["status"] = "failure"
    run_worker(db, paperless)
    assert client.post("/api/series-tag-projection/items/1/retry").status_code == 204
    insert_member(db, 1)
    run_worker(db, paperless)
    assert items(client)[0]["status"] == "conflict"
    assert paperless.submissions == [(1, 17, True)]


def test_concurrent_workers_claim_one_submission(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)

    async def exercise():
        other = SourceDatabase(db.path, db.deployment_id)
        other.connect()
        original = paperless.get_document
        entered = asyncio.Event()
        proceed = asyncio.Event()

        async def slow_read(document_id):
            entered.set()
            await proceed.wait()
            return await original(document_id)

        paperless.get_document = slow_read
        first = asyncio.create_task(process_once(db, paperless, write_enabled=lambda: True))
        await entered.wait()
        second = asyncio.create_task(process_once(other, paperless, write_enabled=lambda: True))
        await second
        proceed.set()
        await first
        other.close()

    asyncio.run(exercise())
    assert paperless.submissions == [(1, 17, False)]


def test_confirmed_task_must_match_final_paperless_state(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    run_worker(db, paperless)
    paperless.tasks["task-1"]["status"] = "success"
    run_worker(db, paperless)
    item = items(client)[0]
    assert item["status"] == "conflict"
    assert item["observed_member"] and not item["observed_tagged"]
    assert len(paperless.submissions) == 1


def test_background_worker_processes_opted_in_changes(client, projection, app, monkeypatch):
    db, paperless = projection
    config(client)
    insert_member(db, 1)

    async def stop_after_pass(_seconds):
        raise asyncio.CancelledError

    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.series_tag_projection.asyncio.sleep", stop_after_pass
    )
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(projection_worker(app))
    assert paperless.submissions == [(1, 17, False)]
    assert items(client)[0]["status"] == "pending"


def test_deployment_mismatch_blocks_configuration_and_writes(client, projection):
    db, paperless = projection
    config(client)
    insert_member(db, 1)
    paperless.base_url = "http://different-paperless.test"
    response = client.post("/api/series-tag-projection/backfill/preview")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "paperless_deployment_mismatch"
    assert paperless.submissions == []
