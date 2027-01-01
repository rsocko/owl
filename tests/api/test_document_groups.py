import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from doc_intelligence_hub.api.routers import document_groups, document_sources
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase


@pytest.mark.asyncio
async def test_group_catalog_database_reads_do_not_block_event_loop(monkeypatch):
    event_loop_thread = threading.get_ident()

    def connect():
        assert threading.get_ident() != event_loop_thread
        return SimpleNamespace(
            execute=lambda *args: SimpleNamespace(fetchall=lambda: [], fetchone=lambda: None)
        )

    database = SimpleNamespace(connect=connect, deployment_id="test", close=lambda: None)
    client = SimpleNamespace(list_tags=AsyncMock(return_value=[]), aclose=AsyncMock())
    monkeypatch.setattr(document_sources, "_database", lambda request: database)
    monkeypatch.setattr(document_sources, "make_paperless_client", lambda *args, **kwargs: client)
    assert await document_groups.list_groups(
        None, correspondent_id=None, exclude_document_id=None
    ) == {
        "groups": [],
        "tags": [],
        "root_tag_id": None,
    }


@pytest.fixture
def group_catalog(monkeypatch, tmp_path, mock_paperless):
    monkeypatch.setattr(
        document_sources,
        "_database",
        lambda request: SourceDatabase(tmp_path / "groups.db", "test"),
    )
    mock_paperless.list_tags.return_value = [
        {"id": 1, "name": "Groups", "parent": None},
        {"id": 2, "name": "Property", "parent": 1},
        {"id": 3, "name": "Kitchen", "parent": 2},
        {"id": 4, "name": "Cabinetry", "parent": 3},
    ]
    mock_paperless.list_documents.return_value = [
        {"id": 10, "title": "Contract", "correspondent": 7, "tags": [3]},
        {"id": 11, "title": "Receipt", "correspondent": 7, "tags": [4]},
    ]
    mock_paperless.list_documents_by_tag_ids.return_value = [
        {"id": 10, "title": "Contract", "correspondent": 7, "tags": [3]},
        {"id": 11, "title": "Receipt", "correspondent": 8, "tags": [3, 4]},
    ]
    return mock_paperless


def test_registration_and_membership_rollup(client, group_catalog):
    assert client.post("/api/document-groups", json={"tag_id": 3}).status_code == 201
    response = client.get("/api/document-groups")
    assert [group["tag_id"] for group in response.json()["groups"]] == [3]
    assert response.json()["groups"][0]["path"] == ["Groups", "Property", "Kitchen"]
    assert client.post("/api/document-groups", json={"tag_id": 99}).status_code == 404

    source = client.get("/api/document-groups?correspondent_id=7").json()
    assert source["groups"][0]["local_count"] == 2
    assert source["groups"][0]["total_count"] == 2
    detail = client.get("/api/document-groups/3").json()
    assert len(detail["documents"]) == 2
    assert {doc["id"] for doc in detail["documents"]} == {10, 11}
    assert detail["subgroups"] == []
    group_catalog.list_documents_by_tag_ids.assert_awaited_with([3, 4])


def test_correspondent_group_evidence_excludes_current_document(client, group_catalog):
    client.post("/api/document-groups", json={"tag_id": 3})
    result = client.get("/api/document-groups?correspondent_id=7&exclude_document_id=10").json()
    assert result["groups"][0]["local_count"] == 1
    assert result["groups"][0]["preview_document_id"] == 11
    group_catalog.list_documents.return_value = [group_catalog.list_documents.return_value[0]]
    result = client.get("/api/document-groups?correspondent_id=7&exclude_document_id=10").json()
    assert result["groups"] == []


def test_close_selected_subgroups_atomically_and_reopen_parent_only(client, group_catalog):
    for tag in (3, 4):
        assert client.post("/api/document-groups", json={"tag_id": tag}).status_code == 201
    stale = client.put(
        "/api/document-groups/3/status",
        json={"status": "closed", "revision": 1, "subgroups": [{"tag_id": 4, "revision": 9}]},
    )
    assert stale.status_code == 409
    assert client.get("/api/document-groups/3").json()["status"] == "open"

    closed = client.put(
        "/api/document-groups/3/status",
        json={"status": "closed", "revision": 1, "subgroups": [{"tag_id": 4, "revision": 1}]},
    )
    assert closed.status_code == 200
    detail = client.get("/api/document-groups/3").json()
    assert detail["status"] == "closed"
    assert detail["subgroups"][0]["status"] == "closed"
    assert (
        client.put(
            "/api/document-groups/3/status", json={"status": "open", "revision": 2}
        ).status_code
        == 200
    )
    detail = client.get("/api/document-groups/3").json()
    assert detail["status"] == "open"
    assert detail["subgroups"][0]["status"] == "closed"
    group_catalog.update_document.assert_not_awaited()


def test_missing_tag_is_not_treated_as_an_empty_group(client, group_catalog):
    client.post("/api/document-groups", json={"tag_id": 3})
    group_catalog.list_tags.return_value = []
    detail = client.get("/api/document-groups/3").json()
    assert detail["tag_available"] is False
    assert detail["documents"] is None


def test_parent_setting_does_not_register_categories(client, group_catalog):
    assert client.put("/api/document-groups/settings", json={"root_tag_id": 1}).status_code == 200
    assert client.post("/api/document-groups", json={"tag_id": 3}).status_code == 201
    catalog = client.get("/api/document-groups").json()
    assert catalog["root_tag_id"] == 1
    assert [group["tag_id"] for group in catalog["groups"]] == [3]
    assert client.put("/api/document-groups/settings", json={"root_tag_id": 99}).status_code == 404


def test_create_and_unconfirmed_creation(client, app, group_catalog):
    app.state.hub_settings.write_to_paperless = True
    group_catalog.create_group_tag.return_value = {"id": 5, "name": "Roof", "parent": 2}
    response = client.post("/api/document-groups/create", json={"name": " Roof ", "parent_id": 2})
    assert response.status_code == 201
    assert response.json()["tag_id"] == 5
    group_catalog.create_group_tag.assert_awaited_once_with("Roof", 2)

    group_catalog.create_group_tag.reset_mock()
    group_catalog.create_group_tag.side_effect = httpx.ReadTimeout("timeout")
    response = client.post("/api/document-groups/create", json={"name": "Deck"})
    assert response.status_code == 502
    assert "Check Paperless" in response.json()["error"]["message"]
    group_catalog.create_group_tag.assert_awaited_once()


def test_matching_requires_closed_group_and_expected_current_value(client, app, group_catalog):
    app.state.hub_settings.write_to_paperless = True
    group_catalog.list_tags.return_value[2]["matching_algorithm"] = 6
    client.post("/api/document-groups", json={"tag_id": 3})
    assert (
        client.put("/api/document-groups/3/matching", json={"expected_algorithm": 6}).status_code
        == 409
    )
    client.put("/api/document-groups/3/status", json={"status": "closed", "revision": 1})
    assert (
        client.put("/api/document-groups/3/matching", json={"expected_algorithm": 2}).status_code
        == 409
    )
    group_catalog.update_tag_matching.assert_not_awaited()
    group_catalog.update_tag_matching.return_value = {"matching_algorithm": 0}
    assert (
        client.put("/api/document-groups/3/matching", json={"expected_algorithm": 6}).status_code
        == 200
    )
    group_catalog.update_tag_matching.assert_awaited_once_with(3, 0)


def test_detail_queries_large_tag_trees_in_chunks(client, group_catalog):
    group_catalog.list_tags.return_value = [
        {"id": 3, "name": "Group", "parent": None},
        *[{"id": ident, "name": str(ident), "parent": 3} for ident in range(4, 105)],
    ]
    client.post("/api/document-groups", json={"tag_id": 3})
    assert client.get("/api/document-groups/3").status_code == 200
    assert [
        len(call.args[0]) for call in group_catalog.list_documents_by_tag_ids.await_args_list
    ] == [100, 2]


def test_invalid_ids_and_conflicts_have_actionable_errors(client, group_catalog):
    assert client.get("/api/document-groups/0").status_code == 422
    assert (
        client.get("/api/document-groups/9").json()["error"]["message"]
        == "Document group not found."
    )
    client.post("/api/document-groups", json={"tag_id": 3})
    conflict = client.put(
        "/api/document-groups/3/status", json={"status": "closed", "revision": 99}
    )
    assert conflict.status_code == 409
    assert "Refresh" in conflict.json()["error"]["message"]
