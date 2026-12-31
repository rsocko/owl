from __future__ import annotations

import json
from types import SimpleNamespace

import httpx
import pytest

from doc_intelligence_hub.api.routers import document_views
from doc_intelligence_hub.core.paperless import PaperlessClient


@pytest.fixture
def paperless_transport(monkeypatch):
    requests = []
    responses = {}

    def handle(request):
        requests.append(request)
        page = int(request.url.params.get("page", 1))
        value = responses.get(
            (request.url.path, page, request.url.params.get("id__in")),
            responses.get(
                (request.method, request.url.path, page),
                responses.get((request.url.path, page)),
            ),
        )
        if value is None:
            return httpx.Response(404, json={"detail": "not found"})
        status, body = value
        return httpx.Response(status, json=body)

    def make_client(*args, **kwargs):
        paperless = PaperlessClient("https://paperless.test", "token")
        paperless._client = httpx.AsyncClient(
            base_url=paperless.base_url, transport=httpx.MockTransport(handle)
        )
        return paperless

    monkeypatch.setattr(document_views, "make_paperless_client", make_client)
    return responses, requests


def _page(results, *, count=None, next=None):
    return {"results": results, "count": len(results) if count is None else count, "next": next}


@pytest.mark.parametrize(
    ("method", "value", "parameter"),
    [
        ("set_correspondent", 3, "correspondent"),
        ("set_document_type", None, "document_type"),
        ("set_storage_path", 8, "storage_path"),
        ("add_tag", 4, "tag"),
        ("remove_tag", 4, "tag"),
    ],
)
def test_bulk_metadata_edit_submits_exact_paperless_operation(
    client, paperless_transport, method, value, parameter
):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["POST", "/api/documents/bulk_edit/", 1] = (200, {"result": "OK", "task_id": "task-1"})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42, 43],
            "method": method,
            "value": value,
        },
    )
    assert result.status_code == 202
    assert result.json() == {"task_id": "task-1"}
    assert json.loads(requests[0].content) == {
        "documents": [42, 43],
        "method": method,
        "parameters": {parameter: value},
    }


def test_bulk_edit_rejects_unsafe_requests_and_respects_write_setting(client, paperless_transport):
    _, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = False
    body = {"document_ids": [42], "method": "add_tag", "value": 4}
    assert client.post("/api/document-views/browse/bulk-edit", json=body).status_code == 403
    client.app.state.hub_settings.write_to_paperless = True
    for bad_body in (
        {**body, "method": "delete"},
        {**body, "document_ids": [42, 42]},
        {**body, "document_ids": []},
        {**body, "value": None},
    ):
        assert client.post("/api/document-views/browse/bulk-edit", json=bad_body).status_code == 422
    assert not requests


@pytest.mark.parametrize(
    "status,payload", [(400, {}), (500, {}), (200, {"result": "OK", "task_id": ""})]
)
def test_bulk_edit_reports_unconfirmed_upstream_result(
    client, paperless_transport, status, payload
):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["POST", "/api/documents/bulk_edit/", 1] = (status, payload)
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42],
            "method": "add_tag",
            "value": 4,
        },
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "paperless_write_unconfirmed"
    assert len(requests) == 1


def test_bulk_edit_accepts_synchronous_paperless_success(client, paperless_transport):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["POST", "/api/documents/bulk_edit/", 1] = (200, {"result": "OK"})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={"document_ids": [42], "method": "add_tag", "value": 4},
    )
    assert result.status_code == 202
    assert result.json() == {"status": "completed"}
    assert len(requests) == 1


def test_bulk_edit_task_requires_the_requested_task_id(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/tasks/", 1] = (200, _page([{"task_id": "other", "status": "success"}]))
    result = client.get("/api/document-views/browse/bulk-edit/task", params={"task_id": "task-1"})
    assert result.json() == {"status": "pending"}
    responses["/api/tasks/", 1] = (200, _page([{"task_id": "task-1", "status": "success"}]))
    result = client.get("/api/document-views/browse/bulk-edit/task", params={"task_id": "task-1"})
    assert result.json() == {"status": "success"}


def test_bulk_edit_storage_paths_are_loaded_from_paperless(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/storage_paths/", 1] = (200, _page([{"id": 8, "name": "Household"}]))
    result = client.get("/api/document-views/browse/storage-paths")
    assert result.status_code == 200
    assert result.json() == [{"id": 8, "name": "Household"}]


def test_bulk_custom_field_catalog_exposes_types_and_read_only_fields(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 9, "name": "Account Identifier", "data_type": "string"},
                {"id": 10, "name": "Action Status", "data_type": "string"},
                {
                    "id": 11,
                    "name": "Priority",
                    "data_type": "select",
                    "extra_data": {
                        "select_options": [
                            {"id": 7, "label": "High"},
                            {"id": "low", "label": "Low"},
                        ]
                    },
                },
                {"id": 12, "name": "Links", "data_type": "documentlink"},
            ]
        ),
    )
    result = client.get("/api/document-views/browse/bulk-custom-fields")
    assert result.status_code == 200
    fields = result.json()["custom_fields"]
    assert fields[0]["editable"] and fields[0]["is_account_identifier"]
    assert fields[1]["editable"] is False
    assert fields[2]["options"] == [{"id": 7, "label": "High"}, {"id": "low", "label": "Low"}]
    assert fields[3]["editable"] is False


@pytest.mark.parametrize(
    ("field", "custom_value", "expected"),
    [
        ({"id": 3, "name": "Note", "data_type": "string"}, "Reviewed", "Reviewed"),
        (
            {"id": 3, "name": "Detailed note", "data_type": "longtext"},
            "Line one\nLine two",
            "Line one\nLine two",
        ),
        ({"id": 3, "name": "Count", "data_type": "integer"}, 0, 0),
        ({"id": 3, "name": "Approved", "data_type": "boolean"}, False, False),
        ({"id": 3, "name": "Amount", "data_type": "monetary"}, "12.35", "12.35"),
        ({"id": 3, "name": "Amount", "data_type": "monetary"}, "USD-12.35", "USD-12.35"),
        (
            {"id": 3, "name": "Website", "data_type": "url"},
            "https://example.com",
            "https://example.com",
        ),
        (
            {
                "id": 3,
                "name": "Priority",
                "data_type": "select",
                "extra_data": {"select_options": [{"id": 7, "label": "High"}]},
            },
            7,
            7,
        ),
    ],
)
def test_bulk_custom_field_set_validates_and_submits_value(
    client, paperless_transport, field, custom_value, expected
):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (200, _page([field]))
    responses["POST", "/api/documents/bulk_edit/", 1] = (200, {"result": "OK", "task_id": "task-1"})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42, 43],
            "method": "set_custom_field",
            "value": 3,
            "custom_value": custom_value,
        },
    )
    assert result.status_code == 202
    assert json.loads(requests[-1].content) == {
        "documents": [42, 43],
        "method": "modify_custom_fields",
        "parameters": {"add_custom_fields": {"3": expected}, "remove_custom_fields": []},
    }


def test_bulk_custom_field_remove_only_removes_chosen_field(client, paperless_transport):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (
        200,
        _page([{"id": 3, "name": "Note", "data_type": "string"}]),
    )
    responses["POST", "/api/documents/bulk_edit/", 1] = (200, {"result": "OK", "task_id": "task-1"})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42],
            "method": "remove_custom_field",
            "value": 3,
        },
    )
    assert result.status_code == 202
    assert json.loads(requests[-1].content)["parameters"] == {
        "add_custom_fields": {},
        "remove_custom_fields": [3],
    }


@pytest.mark.parametrize(
    ("field", "value", "code"),
    [
        (
            {"id": 3, "name": "Action Status", "data_type": "string"},
            "done",
            "custom_field_not_editable",
        ),
        ({"id": 3, "name": "Count", "data_type": "integer"}, True, "invalid_custom_field_value"),
        (
            {"id": 3, "name": "Links", "data_type": "documentlink"},
            [99],
            "custom_field_not_editable",
        ),
        ({"id": 3, "name": "Note", "data_type": "string"}, "a" * 129, "invalid_custom_field_value"),
        ({"id": 3, "name": "Count", "data_type": "integer"}, 2**31, "invalid_custom_field_value"),
        (
            {"id": 3, "name": "Count", "data_type": "integer"},
            -(2**31) - 1,
            "invalid_custom_field_value",
        ),
        (
            {"id": 3, "name": "Website", "data_type": "url"},
            "not a url",
            "invalid_custom_field_value",
        ),
        (
            {"id": 3, "name": "Amount", "data_type": "monetary"},
            "12.345",
            "invalid_custom_field_value",
        ),
        (
            {"id": 3, "name": "Amount", "data_type": "monetary"},
            "1234567890123",
            "invalid_custom_field_value",
        ),
        (
            {"id": 3, "name": "Amount", "data_type": "monetary"},
            "USD" + "9" * 64 + ".00",
            "invalid_custom_field_value",
        ),
        ({"id": 3, "name": "Amount", "data_type": "float"}, "1e9999", "invalid_custom_field_value"),
        (
            {"id": 3, "name": "Account Identifier", "data_type": "string"},
            "DEMO1234",
            "account_identifier_class_required",
        ),
        (
            {
                "id": 3,
                "name": "Priority",
                "data_type": "select",
                "extra_data": {"select_options": [{"id": 7, "label": "High"}]},
            },
            "7",
            "invalid_custom_field_value",
        ),
    ],
)
def test_bulk_custom_field_rejects_protected_or_invalid_values(
    client, paperless_transport, field, value, code
):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (200, _page([field]))
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42, 43],
            "method": "set_custom_field",
            "value": 3,
            "custom_value": value,
        },
    )
    assert result.status_code == 422
    assert result.json()["error"]["code"] == code
    assert all(request.method != "POST" for request in requests)


def test_bulk_custom_field_rejects_removing_document_links(client, paperless_transport):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 3, "name": "Links", "data_type": "documentlink"},
            ]
        ),
    )
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42],
            "method": "remove_custom_field",
            "value": 3,
        },
    )
    assert result.status_code == 422
    assert result.json()["error"]["code"] == "custom_field_not_editable"
    assert all(request.method != "POST" for request in requests)


def test_bulk_account_identifier_uses_existing_identifier_validation(client, paperless_transport):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {
                    "id": 3,
                    "name": "Account Identifier",
                    "data_type": "string",
                }
            ]
        ),
    )
    responses["POST", "/api/documents/bulk_edit/", 1] = (200, {"result": "OK", "task_id": "task-1"})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42],
            "method": "set_custom_field",
            "value": 3,
            "custom_value": "ACCT-2025-8675309",
            "identifier_class": "service_account",
        },
    )
    assert result.status_code == 202
    assert json.loads(requests[-1].content)["parameters"]["add_custom_fields"] == {
        "3": "ACCT-2025-8675309",
    }


def test_bulk_custom_field_catalog_failure_does_not_submit(client, paperless_transport):
    responses, requests = paperless_transport
    client.app.state.hub_settings.write_to_paperless = True
    responses["/api/custom_fields/", 1] = (503, {})
    result = client.post(
        "/api/document-views/browse/bulk-edit",
        json={
            "document_ids": [42],
            "method": "remove_custom_field",
            "value": 3,
        },
    )
    assert result.status_code == 503
    assert result.json()["error"]["code"] == "custom_field_catalog_unavailable"
    assert all(request.method != "POST" for request in requests)


def test_catalog_fetches_all_pages_independent_of_launcher(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/", 1] = (
        200,
        _page(
            [{"id": 1, "name": "First", "show_on_dashboard": True, "show_in_sidebar": False}],
            count=2,
            next="https://paperless.test/api/saved_views/?page=2",
        ),
    )
    responses["/api/saved_views/", 2] = (
        200,
        _page(
            [{"id": 2, "name": "Second", "show_on_dashboard": False, "show_in_sidebar": True}],
            count=2,
        ),
    )
    for path in ("correspondents", "document_types", "tags"):
        responses[f"/api/{path}/", 1] = (200, _page([{"id": 9, "name": path, "extra": 1}]))
    responses["/api/tags/", 1] = (200, _page([{"id": 9, "name": "tags", "colour": "#127722"}]))
    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert result.json()["paperless_browser_url"] == "https://paperless.browser.test"
    assert [v["id"] for v in result.json()["views"]] == [1, 2]
    assert result.json()["tags"] == [{"id": 9, "name": "tags", "colour": "#127722", "color": None}]
    assert [r.url.params["page"] for r in requests if r.url.path == "/api/saved_views/"] == [
        "1",
        "2",
    ]


def test_catalog_omits_paperless_browser_url_when_unconfigured(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/saved_views/", 1] = (200, _page([]))
    for path in ("correspondents", "document_types", "tags"):
        responses[f"/api/{path}/", 1] = (200, _page([]))
    client.app.state.hub_settings.paperless_browser_url = None

    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert result.json()["paperless_browser_url"] is None


def test_catalog_uses_new_paperless_user_visibility(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/saved_views/", 1] = (200, _page([{"id": 7, "name": "All"}]))
    for path in ("correspondents", "document_types", "tags"):
        responses[f"/api/{path}/", 1] = (200, _page([]))
    responses["/api/ui_settings/", 1] = (
        200,
        {
            "settings": {
                "general-settings:saved-views:dashboard-views-visible-ids": [7],
                "general-settings:saved-views:sidebar-views-visible-ids": [],
            }
        },
    )
    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert result.json()["views"][0]["show_on_dashboard"] is True
    assert result.json()["views"][0]["show_in_sidebar"] is False


@pytest.mark.parametrize("status,body", [(403, {}), (404, {}), (200, {"settings": None})])
def test_catalog_survives_unavailable_ui_settings(client, paperless_transport, status, body):
    responses, _ = paperless_transport
    responses["/api/saved_views/", 1] = (
        200,
        _page(
            [
                {"id": 7, "name": "All"},
                {"id": 8, "name": "Pinned", "show_on_dashboard": True, "show_in_sidebar": False},
            ]
        ),
    )
    for path in ("correspondents", "document_types", "tags"):
        responses[f"/api/{path}/", 1] = (200, _page([]))
    responses["/api/ui_settings/", 1] = (status, body)
    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert result.json()["views"] == [
        {"id": 7, "name": "All", "show_on_dashboard": None, "show_in_sidebar": None},
        {"id": 8, "name": "Pinned", "show_on_dashboard": True, "show_in_sidebar": False},
    ]


def test_catalog_marks_invalid_visibility_setting_unknown(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/saved_views/", 1] = (200, _page([{"id": 7, "name": "All"}]))
    for path in ("correspondents", "document_types", "tags"):
        responses[f"/api/{path}/", 1] = (200, _page([]))
    responses["/api/ui_settings/", 1] = (
        200,
        {
            "settings": {
                "general-settings:saved-views:dashboard-views-visible-ids": ["7"],
                "general-settings:saved-views:sidebar-views-visible-ids": [7],
            }
        },
    )
    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert result.json()["views"][0]["show_on_dashboard"] is None
    assert result.json()["views"][0]["show_in_sidebar"] is True


def test_browse_server_side_filters_and_pagination(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/documents/", 2] = (
        200,
        _page(
            [{"id": 3, "title": "Invoice", "content": "private OCR", "custom": "private"}],
            count=4,
            next="https://paperless.test/next",
        ),
    )
    result = client.get(
        "/api/document-views/browse/documents",
        params={
            "search": "invoice",
            "correspondent": 2,
            "document_type": 3,
            "tag": 4,
            "ordering": "-added",
            "page": 2,
            "page_size": 1,
        },
    )
    assert result.status_code == 200
    assert result.json() == {
        "results": [{"id": 3, "title": "Invoice"}],
        "count": 4,
        "next_page": 3,
        "custom_fields_available": False,
    }
    assert dict(requests[0].url.params) == {
        "page": "2",
        "page_size": "1",
        "fields": "id,title,created,added,correspondent,document_type,tags,custom_fields",
        "query": "invoice",
        "correspondent__id": "2",
        "document_type__id": "3",
        "tags__id__all": "4",
        "ordering": "-added",
    }


def test_series_browse_filters_before_pagination_and_keeps_paperless_order(
    client, paperless_transport, monkeypatch
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104, 201], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    for page, ids in [(1, [3]), (2, [104, 201])]:
        responses["/api/documents/", page] = (
            200,
            _page(
                [{"id": item, "title": f"Document {item:03}"} for item in ids],
                count=3,
                next="next" if page == 1 else None,
            ),
        )
    result = client.get(
        "/api/document-views/browse/documents",
        params={
            "series": "s1",
            "correspondent": 2,
            "search": "invoice",
            "ordering": "title",
            "page": 2,
            "page_size": 1,
            "include_custom_fields": "false",
        },
    )
    assert result.status_code == 200
    assert result.json() == {
        "results": [{"id": 104, "title": "Document 104"}],
        "count": 3,
        "next_page": 3,
        "custom_fields_available": None,
        "series_membership": {"total": 3, "matching": 3, "unavailable": None, "revision": 4},
    }
    assert len(requests) == 2
    assert all(request.url.params["id__in"] == "3,104,201" for request in requests)
    assert all("correspondent__id" not in request.url.params for request in requests)
    assert all(request.url.params["query"] == "invoice" for request in requests)
    assert all(request.url.params["ordering"] == "title,id" for request in requests)


def test_series_browse_includes_unavailable_members_in_pagination(
    client, paperless_transport, monkeypatch
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104, 201], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (
        200,
        _page([{"id": 3, "correspondent": 99}, {"id": 104, "correspondent": 2}]),
    )
    result = client.get(
        "/api/document-views/browse/documents",
        params={"series": "s1", "page": 2, "page_size": 2, "include_custom_fields": "false"},
    )
    assert result.status_code == 200
    assert result.json()["results"] == [{"id": 201, "series_member_unavailable": True}]
    assert result.json()["count"] == 3
    assert result.json()["series_membership"] == {
        "total": 3,
        "matching": 3,
        "unavailable": 1,
        "revision": 4,
    }
    assert requests[0].url.params["id__in"] == "3,104,201"


def test_series_browse_rejects_a_server_ignoring_the_id_filter(
    client, paperless_transport, monkeypatch
):
    responses, _ = paperless_transport
    series = SimpleNamespace(source_correspondent_id=2, document_ids=[3], membership_revision=4)
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (200, _page([{"id": 99}]))
    result = client.get("/api/document-views/browse/documents", params={"series": "s1"})
    assert result.status_code == 409
    assert result.json()["error"]["code"] == "series_filter_unavailable"


def test_id_filtered_series_browse_preserves_order_across_paperless_pages(
    client, paperless_transport, monkeypatch
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104, 201, 999], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (200, _page([{"id": 104}, {"id": 201}], count=3, next="next"))
    responses["/api/documents/", 2] = (200, _page([{"id": 3}], count=3))
    result = client.get(
        "/api/document-views/browse/documents",
        params={"series": "s1", "page": 2, "page_size": 2, "ordering": "title"},
    )
    assert result.status_code == 200
    assert result.json()["results"] == [{"id": 3}, {"id": 999, "series_member_unavailable": True}]
    assert result.json()["count"] == 4
    assert all(request.url.params["id__in"] == "3,104,201,999" for request in requests)
    assert all(request.url.params["ordering"] == "title,id" for request in requests)


def test_large_series_browse_uses_bounded_id_queries_without_deployment_scans(
    client, paperless_transport, monkeypatch
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=list(range(1, 202)), membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (200, _page([]))
    result = client.get("/api/document-views/browse/documents", params={"series": "s1"})
    assert result.status_code == 200
    assert result.json()["series_membership"]["total"] == 201
    document_requests = [request for request in requests if request.url.path == "/api/documents/"]
    assert len(document_requests) == 2
    assert document_requests[0].url.params["id__in"] == ",".join(map(str, range(1, 201)))
    assert document_requests[1].url.params["id__in"] == "201"


def test_large_series_orders_documents_across_member_id_batches(
    client,
    paperless_transport,
    monkeypatch,
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=list(range(1, 202)), membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(
            get_series=lambda _: series,
            close=lambda: None,
        ),
    )
    first_batch = ",".join(map(str, range(1, 201)))
    for page, ids in [(1, range(200, 100, -1)), (2, range(100, 0, -1))]:
        responses["/api/documents/", page, first_batch] = (
            200,
            _page(
                [{"id": item, "created": "2025-01-01"} for item in ids],
                count=200,
                next="next" if page == 1 else None,
            ),
        )
    responses["/api/documents/", 1, "201"] = (200, _page([{"id": 201, "created": "2026-01-01"}]))
    result = client.get(
        "/api/document-views/browse/documents",
        params={
            "series": "s1",
            "ordering": "-created",
            "page_size": 1,
            "include_custom_fields": "false",
        },
    )
    assert result.status_code == 200
    assert result.json()["results"] == [{"id": 201, "created": "2026-01-01"}]
    assert result.json()["count"] == 201
    assert len(requests) == 3


@pytest.mark.parametrize("failure", [httpx.ConnectError, httpx.ReadTimeout])
def test_wrapped_transport_failures_keep_series_browsing_available(client, monkeypatch, failure):
    from unittest.mock import AsyncMock

    from doc_intelligence_hub.core.resilience import PaperlessError

    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(
            get_series=lambda _: series,
            close=lambda: None,
        ),
    )
    error = PaperlessError("Paperless retries exhausted")
    error.__cause__ = failure("offline")
    monkeypatch.setattr(
        document_views,
        "make_paperless_client",
        lambda *args, **kwargs: SimpleNamespace(
            browse_documents=AsyncMock(side_effect=error),
            aclose=AsyncMock(),
        ),
    )
    result = client.get("/api/document-views/browse/documents", params={"series": "s1"})
    assert result.status_code == 200
    assert [item["id"] for item in result.json()["results"]] == [3, 104]
    assert result.json()["series_metadata_unavailable"] is True
    assert result.json()["series_membership"]["unavailable"] is None
    assert (
        client.get(
            "/api/document-views/browse/documents",
            params={
                "series": "s1",
                "search": "invoice",
            },
        ).status_code
        == 502
    )


def test_series_page_filters_are_scoped_and_preserve_full_membership_total(
    client,
    paperless_transport,
    monkeypatch,
):
    responses, requests = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104, 201], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(
            get_series=lambda _: series,
            close=lambda: None,
        ),
    )
    responses["/api/documents/", 1] = (200, _page([{"id": 104}]))
    url = "/api/document-views/browse/documents?series=s1&page_size=25"
    result = client.post(
        url,
        json={"document_ids": [104, 201], "membership_revision": 4, "availability": "unavailable"},
    )
    assert result.status_code == 200
    assert result.json()["results"] == [{"id": 201, "series_member_unavailable": True}]
    assert result.json()["series_membership"] == {
        "total": 3,
        "matching": 1,
        "unavailable": 1,
        "revision": 4,
    }
    assert requests[0].url.params["id__in"] == "104,201"
    assert (
        client.post(url, json={"document_ids": [999], "membership_revision": 4}).status_code == 409
    )
    assert client.post(url, json={"membership_revision": 3}).status_code == 409


def test_series_browse_remains_manageable_when_paperless_is_unreachable(
    client, paperless_transport, monkeypatch
):
    responses, _ = paperless_transport
    series = SimpleNamespace(
        source_correspondent_id=2, document_ids=[3, 104, 201], membership_revision=4
    )
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (503, {"detail": "offline"})
    result = client.get(
        "/api/document-views/browse/documents",
        params={"series": "s1", "page": 2, "page_size": 2},
    )
    assert result.status_code == 200
    assert result.json()["results"] == [{"id": 201, "series_member_unavailable": True}]
    assert result.json()["series_metadata_unavailable"] is True
    assert result.json()["series_metadata_error"] == {
        "code": "paperless_unavailable",
        "message": "Paperless metadata is temporarily unavailable. Retry loading the series.",
        "retryable": True,
    }
    assert result.json()["series_membership"] == {
        "total": 3,
        "matching": 3,
        "unavailable": None,
        "revision": 4,
    }
    filtered = client.get(
        "/api/document-views/browse/documents", params={"series": "s1", "search": "invoice"}
    )
    assert filtered.status_code != 200


@pytest.mark.parametrize("status", [401, 403])
def test_series_browse_does_not_mask_paperless_access_errors(
    client, paperless_transport, monkeypatch, status
):
    responses, _ = paperless_transport
    series = SimpleNamespace(source_correspondent_id=2, document_ids=[3], membership_revision=4)
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    responses["/api/documents/", 1] = (status, {"detail": "denied"})
    assert (
        client.get("/api/document-views/browse/documents", params={"series": "s1"}).status_code
        != 200
    )


def test_series_browse_rejects_mismatched_correspondent_and_changed_results(
    client, paperless_transport, monkeypatch
):
    responses, requests = paperless_transport
    series = SimpleNamespace(source_correspondent_id=2, document_ids=[1], membership_revision=4)
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(get_series=lambda _: series, close=lambda: None),
    )
    mismatch = client.get(
        "/api/document-views/browse/documents", params={"series": "s1", "correspondent": 3}
    )
    assert mismatch.status_code == 409
    assert not requests
    responses["/api/documents/", 1] = (200, _page([{"id": 1}], count=2, next="next"))
    responses["/api/documents/", 2] = (200, _page([{"id": 1}], count=2))
    changed = client.get("/api/document-views/browse/documents", params={"series": "s1"})
    assert changed.status_code == 409
    assert changed.json()["error"]["code"] == "series_filter_unavailable"


def test_series_browse_rejects_membership_change(client, paperless_transport, monkeypatch):
    responses, _ = paperless_transport
    revisions = iter([1, 2])
    monkeypatch.setattr(
        document_views,
        "source_database",
        lambda _: SimpleNamespace(
            get_series=lambda _: SimpleNamespace(
                source_correspondent_id=2, document_ids=[1], membership_revision=next(revisions)
            ),
            close=lambda: None,
        ),
    )
    responses["/api/documents/", 1] = (200, _page([{"id": 1}]))
    result = client.get("/api/document-views/browse/documents", params={"series": "s1"})
    assert result.status_code == 409
    assert result.json()["error"]["code"] == "series_membership_changed"


def test_browse_indicators_include_only_ready_open_actions(client):
    from doc_intelligence_hub.modules.action_queue.database import Action, get_session

    db = get_session()
    try:
        db.add_all(
            [
                Action(
                    document_id=201,
                    document_title="A",
                    action_type="REVIEW",
                    title="Review",
                    status="pending",
                    action_ready=True,
                ),
                Action(
                    document_id=202,
                    document_title="B",
                    action_type="REVIEW",
                    title="Review",
                    status="completed",
                    action_ready=True,
                ),
                Action(
                    document_id=203,
                    document_title="C",
                    action_type="REVIEW",
                    title="Review",
                    status="pending",
                    action_ready=False,
                ),
                Action(
                    document_id=204,
                    document_title="D",
                    action_type="REVIEW",
                    title="Review",
                    status="snoozed",
                    action_ready=True,
                ),
            ]
        )
        db.commit()
    finally:
        db.close()
    response = client.post(
        "/api/document-views/browse/indicators", json={"document_ids": [201, 202, 203, 204]}
    )
    assert response.status_code == 200
    assert response.json() == {"needs_attention": [201]}


def test_browse_grouping_values_use_obligations_and_review_state(client):
    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        Obligation,
        ObligationDocument,
        get_session,
    )

    db = get_session()
    try:
        needs_review = Action(
            document_id=301,
            document_title="Electric bill",
            action_type="PAY",
            title="Pay electric bill",
            review_state="needs_review",
            obligation_id="obligation-1",
        )
        ready = Action(
            document_id=302,
            document_title="Lease",
            action_type="REVIEW",
            title="Review lease",
            review_state="ready",
        )
        db.add_all([needs_review, ready])
        db.flush()
        db.add(
            Obligation(
                id="obligation-1",
                primary_action_id=needs_review.id,
            )
        )
        db.add(
            ObligationDocument(
                obligation_id="obligation-1",
                document_id=301,
                title="Electric bill",
            )
        )
        db.commit()
    finally:
        db.close()

    obligation_response = client.post(
        "/api/document-views/browse/grouping-values",
        json={"document_ids": [301, 302, 303], "group_by": "obligation"},
    )
    assert obligation_response.status_code == 200
    assert obligation_response.json() == {
        "values": {
            "301": {"key": "obligation-1", "label": "Pay electric bill"},
            "302": {"key": "none", "label": "No linked obligation"},
            "303": {"key": "none", "label": "No linked obligation"},
        }
    }

    review_response = client.post(
        "/api/document-views/browse/grouping-values",
        json={"document_ids": [301, 302, 303], "group_by": "review_state"},
    )
    assert review_response.status_code == 200
    assert review_response.json() == {
        "values": {
            "301": {"key": "needs_review", "label": "Needs review"},
            "302": {"key": "ready", "label": "Ready"},
            "303": {"key": "none", "label": "No OWL action"},
        }
    }


def test_browse_obligations_returns_distinct_linked_and_direct_statuses(client):
    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        Obligation,
        ObligationDocument,
        get_session,
    )

    db = get_session()
    try:
        db.add_all(
            [
                Obligation(id="settled", status="settled"),
                Obligation(id="detected", status="payment_detected"),
                Obligation(id="excluded", status="open"),
                Obligation(id="superseded", status="open"),
                ObligationDocument(obligation_id="settled", document_id=301),
                ObligationDocument(obligation_id="settled", document_id=302),
                ObligationDocument(obligation_id="excluded", document_id=301, excluded=True),
                Action(
                    document_id=301,
                    document_title="Bill",
                    action_type="PAY",
                    title="Pay",
                    obligation_id="settled",
                ),
                Action(
                    document_id=301,
                    document_title="Bill",
                    action_type="PAY",
                    title="Pay another",
                    obligation_id="detected",
                ),
                Action(
                    document_id=301,
                    document_title="Bill",
                    action_type="PAY",
                    title="Old",
                    obligation_id="superseded",
                    superseded_by_action_id=1,
                ),
            ]
        )
        db.commit()
    finally:
        db.close()
    response = client.post(
        "/api/document-views/browse/obligations", json={"document_ids": [301, 302, 303]}
    )
    assert response.status_code == 200
    assert response.json() == {
        "obligations": {
            "301": {"settled": "settled", "detected": "payment_detected"},
            "302": {"settled": "settled"},
        }
    }
    assert client.post(
        "/api/document-views/browse/obligations", json={"document_ids": []}
    ).json() == {"obligations": {}}
    assert (
        client.post(
            "/api/document-views/browse/obligations", json={"document_ids": list(range(1, 102))}
        ).status_code
        == 422
    )


def test_browse_displays_only_supported_custom_fields(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/documents/", 1] = (
        200,
        _page(
            [
                {
                    "id": 3,
                    "title": "Invoice",
                    "custom_fields": [
                        {"field": 1, "value": "25.50"},
                        {"field": 2, "value": "2026-03-01"},
                        {"field": 3, "value": "private"},
                        {"field": 4, "value": 2},
                        {"field": 5, "value": "99.00"},
                    ],
                }
            ]
        ),
    )
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 1, "name": "Document Amount"},
                {"id": 2, "name": "Document Due Date"},
                {"id": 3, "name": "Account Identifier"},
                {
                    "id": 4,
                    "name": "Currency",
                    "data_type": "select",
                    "extra_data": {"select_options": [{"id": 2, "label": "EUR"}]},
                },
                {"id": 5, "name": "Action Amount"},
            ]
        ),
    )
    result = client.get("/api/document-views/browse/documents")
    assert result.status_code == 200
    assert result.json()["custom_fields_available"] is True
    assert result.json()["results"][0]["currency"] == "EUR"
    assert result.json()["results"][0]["display_fields"] == [
        {"label": "Amount", "value": "25.50"},
        {"label": "Due date", "value": "2026-03-01"},
    ]
    assert "private" not in result.text


def test_positive_order_prefix_is_translated(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/documents/", 1] = (200, _page([]))
    result = client.get("/api/document-views/browse/documents", params={"ordering": "+title"})
    assert result.status_code == 200
    assert requests[0].url.params["ordering"] == "title"


def test_saved_view_rules_and_sort_are_preserved(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "filter_rules": [{"rule_type": 3, "value": "4"}, {"rule_type": 6, "value": "2,3"}],
            "sort_field": "title",
            "sort_reverse": True,
        },
    )
    responses["/api/documents/", 1] = (200, _page([]))
    result = client.get("/api/document-views/browse/documents?saved_view=7")
    assert result.status_code == 200
    assert result.json()["next_page"] is None
    assert dict(requests[-1].url.params) == {
        "page": "1",
        "page_size": "25",
        "fields": "id,title,created,added,correspondent,document_type,tags,custom_fields",
        "correspondent__id": "4",
        "tags__id__all": "2,3",
        "ordering": "-title",
    }


def test_empty_saved_view_is_unfiltered_with_its_sort(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "filter_rules": [],
            "sort_field": "created",
            "sort_reverse": False,
        },
    )
    responses["/api/documents/", 1] = (200, _page([{"id": 1}]))
    result = client.get("/api/document-views/browse/documents?saved_view=7")
    assert result.status_code == 200
    assert dict(requests[-1].url.params) == {
        "page": "1",
        "page_size": "25",
        "ordering": "created",
        "fields": "id,title,created,added,correspondent,document_type,tags,custom_fields",
    }


@pytest.mark.parametrize(
    "view",
    [
        {
            "filter_rules": [{"rule_type": 999, "value": "1"}],
            "sort_field": "created",
            "sort_reverse": True,
        },
        {"filter_rules": [], "sort_field": "score", "sort_reverse": True},
        {"filter_rules": [], "sort_field": "title", "sort_reverse": None},
    ],
)
def test_unsupported_saved_view_rejected(client, paperless_transport, view):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (200, {"id": 7, **view})
    result = client.get("/api/document-views/browse/documents?saved_view=7")
    assert result.status_code == 422
    assert result.json()["error"]["code"] == "saved_view_unsupported"
    assert result.json()["error"]["message"]
    assert all(r.url.path != "/api/documents/" for r in requests)


def test_saved_view_refinements_preserve_rules_and_override_sort(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "filter_rules": [
                {"rule_type": 26, "value": "4,5"},
                {"rule_type": 6, "value": "2,3"},
                {"rule_type": 17, "value": "8"},
            ],
            "sort_field": "created",
            "sort_reverse": True,
        },
    )
    responses["/api/documents/", 2] = (200, _page([]))
    result = client.get(
        "/api/document-views/browse/documents",
        params={
            "saved_view": 7,
            "search": "invoice",
            "correspondent": 4,
            "document_type": 9,
            "tag": 5,
            "ordering": "-title",
            "page": 2,
        },
    )
    assert result.status_code == 200
    assert dict(requests[-1].url.params) == {
        "page": "2",
        "page_size": "25",
        "fields": "id,title,created,added,correspondent,document_type,tags,custom_fields",
        "correspondent__id__in": "4,5",
        "correspondent__id": "4",
        "document_type__id": "9",
        "tags__id__all": "2,3,5",
        "tags__id__none": "8",
        "query": "invoice",
        "ordering": "-title",
    }


@pytest.mark.parametrize(
    "rule,params",
    [
        ({"rule_type": 3, "value": "4"}, {"correspondent": 5}),
        ({"rule_type": 3, "value": None}, {"correspondent": 4}),
        ({"rule_type": 26, "value": "2,3"}, {"correspondent": 4}),
        ({"rule_type": 4, "value": "4"}, {"document_type": 5}),
        ({"rule_type": 4, "value": None}, {"document_type": 5}),
        ({"rule_type": 17, "value": "4,5"}, {"tag": 4}),
        ({"rule_type": 7, "value": "false"}, {"tag": 4}),
        ({"rule_type": 20, "value": "invoice"}, {"search": "other"}),
    ],
)
def test_saved_view_conflicting_refinements_fail(client, paperless_transport, rule, params):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "filter_rules": [rule],
            "sort_field": "title",
            "sort_reverse": False,
        },
    )
    result = client.get("/api/document-views/browse/documents", params={"saved_view": 7, **params})
    assert result.status_code == 422
    assert result.json()["error"]["code"] == "saved_view_unsupported"
    assert result.json()["error"]["message"]
    assert all(r.url.path != "/api/documents/" for r in requests)


def test_saved_view_identical_refinements_are_not_duplicated(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "filter_rules": [
                {"rule_type": 3, "value": "4"},
                {"rule_type": 6, "value": "2,3"},
                {"rule_type": 20, "value": "invoice"},
            ],
            "sort_field": "title",
            "sort_reverse": True,
        },
    )
    responses["/api/documents/", 1] = (200, _page([]))
    result = client.get(
        "/api/document-views/browse/documents",
        params={
            "saved_view": 7,
            "correspondent": 4,
            "tag": 3,
            "search": "invoice",
        },
    )
    assert result.status_code == 200
    assert requests[-1].url.params["tags__id__all"] == "2,3"
    assert requests[-1].url.params["query"] == "invoice"
    assert requests[-1].url.params["ordering"] == "-title"


def test_override_allows_unsupported_saved_sort_but_not_unsupported_rules(
    client, paperless_transport
):
    responses, requests = paperless_transport
    view = {"id": 7, "filter_rules": [], "sort_field": "score", "sort_reverse": True}
    responses["/api/saved_views/7/", 1] = (200, view)
    responses["/api/documents/", 1] = (200, _page([]))
    params = {"saved_view": 7, "ordering": "+added"}
    assert client.get("/api/document-views/browse/documents", params=params).status_code == 200
    assert requests[-1].url.params["ordering"] == "added"
    view["filter_rules"] = [{"rule_type": 999, "value": "1"}]
    assert client.get("/api/document-views/browse/documents", params=params).status_code == 422


def test_saved_view_missing_rules_is_not_treated_as_empty(client, paperless_transport):
    responses, requests = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {
            "id": 7,
            "sort_field": "title",
            "sort_reverse": False,
        },
    )
    assert client.get("/api/document-views/browse/documents?saved_view=7").status_code == 422
    assert all(r.url.path != "/api/documents/" for r in requests)


def test_groups_persist_and_validate(client):
    path = "/api/document-views/browse/groups"
    body = {"groups": [{"id": "review", "name": "Review", "view_ids": [7, 42]}]}
    assert client.get(path).json() == {"groups": []}
    assert client.put(path, json=body).json() == body
    assert client.get(path).json() == body
    assert (
        client.put(path, json={"groups": [body["groups"][0], body["groups"][0]]}).status_code == 422
    )
    assert client.get(path).json() == body
    assert client.put(path, json={"groups": []}).json() == {"groups": []}


def test_display_field_settings_persist_and_validate(client):
    path = "/api/document-views/browse/field-settings"
    body = {
        "document_types": [{"subject_id": 11, "field_ids": [3, 4]}],
        "saved_views": [{"subject_id": 7, "field_ids": [4]}],
        "detail_default": [
            {"id": "financial", "name": "Financial", "field_ids": [3], "visible": True}
        ],
        "detail_default_configured": True,
        "detail_document_types": [
            {
                "subject_id": 11,
                "groups": [
                    {"id": "account", "name": "Account", "field_ids": [4], "visible": False}
                ],
            }
        ],
    }
    empty = {
        "document_types": [],
        "saved_views": [],
        "detail_default": [],
        "detail_default_configured": False,
        "detail_document_types": [],
    }
    assert client.get(path).json() == empty
    assert client.put(path, json=body).json() == body
    assert client.get(path).json() == body
    duplicate_view = {**body, "saved_views": [body["saved_views"][0], body["saved_views"][0]]}
    assert client.put(path, json=duplicate_view).status_code == 422
    duplicate_detail_field = {
        **body,
        "detail_document_types": [
            {
                "subject_id": 11,
                "groups": [
                    {"id": "one", "name": "One", "field_ids": [3], "visible": True},
                    {"id": "two", "name": "Two", "field_ids": [3], "visible": True},
                ],
            }
        ],
    }
    assert client.put(path, json=duplicate_detail_field).status_code == 422
    assert client.get(path).json() == body


def test_custom_field_catalog_exposes_existing_field_definitions_read_only(
    client, paperless_transport
):
    responses, _ = paperless_transport
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 3, "name": "Account number", "data_type": "string"},
                {"id": 4, "name": "   ", "data_type": "string"},
                {"id": 5, "name": "Ignored", "data_type": "string"},
            ]
        ),
    )
    result = client.get("/api/document-views/browse/custom-fields")
    assert result.status_code == 200
    assert result.json() == {
        "custom_fields": [
            {"id": 3, "name": "Account number", "data_type": "string"},
            {"id": 5, "name": "Ignored", "data_type": "string"},
        ]
    }


def test_saved_view_display_fields_override_document_type_defaults(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/saved_views/7/", 1] = (
        200,
        {"id": 7, "filter_rules": [], "sort_field": "title", "sort_reverse": False},
    )
    responses["/api/documents/", 1] = (
        200,
        _page(
            [
                {
                    "id": 8,
                    "title": "Invoice",
                    "document_type": 11,
                    "custom_fields": [
                        {"field": 3, "value": "type default"},
                        {"field": 4, "value": "second type default"},
                        {"field": 5, "value": "saved view"},
                        {"field": 6, "value": "2026-03-01"},
                        {"field": 7, "value": True},
                    ],
                }
            ]
        ),
    )
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 3, "name": "Type default"},
                {"id": 4, "name": "Second type default"},
                {"id": 5, "name": "Saved-view field"},
                {"id": 6, "name": "Document Due Date"},
                {"id": 7, "name": "Paid", "data_type": "boolean"},
            ]
        ),
    )
    settings = {
        "document_types": [{"subject_id": 11, "field_ids": [4, 3, 6]}],
        "saved_views": [{"subject_id": 7, "field_ids": [6, 5]}],
    }
    assert client.put("/api/document-views/browse/field-settings", json=settings).status_code == 200

    viewed = client.get("/api/document-views/browse/documents?saved_view=7")
    assert viewed.status_code == 200
    assert viewed.json()["results"][0]["display_fields"] == [
        {"label": "Due date", "value": "2026-03-01"},
        {"label": "Saved-view field", "value": "saved view"},
    ]

    typed = client.get("/api/document-views/browse/documents")
    assert typed.status_code == 200
    assert typed.json()["results"][0]["display_fields"] == [
        {"label": "Second type default", "value": "second type default"},
        {"label": "Type default", "value": "type default"},
        {"label": "Due date", "value": "2026-03-01"},
    ]


def test_detail_field_groups_apply_by_document_type_and_preserve_other_fields(
    client, paperless_transport
):
    responses, _ = paperless_transport
    long_text = "Review note " + "x" * 240
    responses["/api/documents/", 1] = (
        200,
        _page(
            [
                {
                    "id": 8,
                    "title": "Invoice",
                    "document_type": 11,
                    "custom_fields": [
                        {"field": 3, "value": "Account 123"},
                        {"field": 4, "value": "2026-03-01"},
                        {"field": 5, "value": "Hidden"},
                        {"field": 6, "value": "New field"},
                        {"field": 7, "value": 2},
                        {"field": 8, "value": [42, 43]},
                        {"field": 9, "value": long_text},
                    ],
                }
            ]
        ),
    )
    responses["/api/custom_fields/", 1] = (
        200,
        _page(
            [
                {"id": 3, "name": "Account number"},
                {"id": 4, "name": "Document Due Date"},
                {"id": 5, "name": "Private note"},
                {"id": 6, "name": "New field"},
                {
                    "id": 7,
                    "name": "Service plan",
                    "data_type": "select",
                    "extra_data": {"select_options": [{"id": 2, "label": "Annual"}]},
                },
                {"id": 8, "name": "Related documents", "data_type": "documentlink"},
                {"id": 9, "name": "Notes", "data_type": "longtext"},
            ]
        ),
    )
    settings = {
        "document_types": [],
        "saved_views": [],
        "detail_default": [],
        "detail_default_configured": False,
        "detail_document_types": [
            {
                "subject_id": 11,
                "groups": [
                    {
                        "id": "payment",
                        "name": "Payment",
                        "field_ids": [4, 3],
                        "visible": True,
                    },
                    {
                        "id": "private",
                        "name": "Private",
                        "field_ids": [5],
                        "visible": False,
                    },
                ],
            }
        ],
    }
    assert client.put("/api/document-views/browse/field-settings", json=settings).status_code == 200

    viewed = client.get("/api/document-views/browse/documents")
    assert viewed.status_code == 200
    document = viewed.json()["results"][0]
    assert document["detail_fields_configured"] is True
    assert document["detail_fields"] == [
        {
            "field_id": 4,
            "label": "Due date",
            "value": "2026-03-01",
            "group_id": "payment",
            "group_name": "Payment",
        },
        {
            "field_id": 3,
            "label": "Account number",
            "value": "Account 123",
            "group_id": "payment",
            "group_name": "Payment",
        },
        {
            "field_id": 6,
            "label": "New field",
            "value": "New field",
            "group_id": "other",
            "group_name": "Other fields",
        },
        {
            "field_id": 7,
            "label": "Service plan",
            "value": "Annual",
            "group_id": "other",
            "group_name": "Other fields",
        },
        {
            "field_id": 8,
            "label": "Related documents",
            "value": "Document #42, Document #43",
            "group_id": "other",
            "group_name": "Other fields",
        },
        {
            "field_id": 9,
            "label": "Notes",
            "value": long_text,
            "group_id": "other",
            "group_name": "Other fields",
        },
    ]


def test_paperless_failure_and_malformed_response_are_not_empty_success(
    client, paperless_transport
):
    responses, _ = paperless_transport
    responses["/api/documents/", 1] = (200, {"results": [], "next": None})
    assert client.get("/api/document-views/browse/documents").status_code == 502
    responses["/api/documents/", 1] = (403, {})
    denied = client.get("/api/document-views/browse/documents")
    assert denied.status_code == 403
    assert denied.json()["error"]["message"]
    invalid = client.get("/api/document-views/browse/documents?ordering=due")
    assert invalid.status_code == 422
    assert invalid.json()["error"]["message"]


def test_catalog_failure_and_incomplete_page_are_errors(client, paperless_transport):
    responses, _ = paperless_transport
    responses["/api/saved_views/", 1] = (200, _page([], count=2))
    assert client.get("/api/document-views/browse/catalog").status_code == 502
    responses["/api/saved_views/", 1] = (403, {})
    assert client.get("/api/document-views/browse/catalog").status_code == 403


def _saved_view_for_write():
    return {
        "id": 7,
        "name": "Original",
        "user_can_change": True,
        "filter_rules": [
            {"rule_type": 6, "value": "2,3"},
            {"rule_type": 42, "value": '["Amount","gte",5]'},
        ],
        "sort_field": "created",
        "sort_reverse": True,
        "owner": 11,
        "display_fields": ["title"],
    }


def test_preview_and_update_saved_view_preserve_rules(client, paperless_transport):
    responses, requests = paperless_transport
    view = _saved_view_for_write()
    responses["/api/saved_views/7/", 1] = (200, view)
    refinement = {"saved_view": 7, "tag": 4, "search": "invoice", "ordering": "+title"}
    preview = client.post("/api/document-views/browse/views/preview", json=refinement)
    assert preview.status_code == 200
    data = preview.json()
    assert data["source_id"] == 7
    assert data["can_update"] is True
    assert data["filter_rules"] == view["filter_rules"] + [
        {"rule_type": 6, "value": "4"},
        {"rule_type": 20, "value": "invoice"},
    ]
    assert (data["sort_field"], data["sort_reverse"]) == ("title", False)
    result_view = {
        **view,
        "filter_rules": data["filter_rules"],
        "sort_field": "title",
        "sort_reverse": False,
    }
    responses["PATCH", "/api/saved_views/7/", 1] = (200, result_view)
    result = client.put(
        "/api/document-views/browse/views/7",
        json={
            "expected_revision": data["revision"],
            "tag": 4,
            "search": "invoice",
            "ordering": "title",
        },
    )
    assert result.status_code == 200
    import json

    payload = json.loads(requests[-1].content)
    assert requests[-1].method == "PATCH"
    assert payload == {
        "filter_rules": data["filter_rules"],
        "sort_field": "title",
        "sort_reverse": False,
    }
    assert result.json()["id"] == 7


def test_create_from_view_requires_revision_and_does_not_copy_permissions(
    client, paperless_transport
):
    responses, requests = paperless_transport
    view = _saved_view_for_write()
    view["user_can_change"] = False
    responses["/api/saved_views/7/", 1] = (200, view)
    preview = client.post("/api/document-views/browse/views/preview", json={"saved_view": 7})
    assert preview.status_code == 200
    assert preview.json()["can_update"] is False
    assert (
        client.post(
            "/api/document-views/browse/views",
            json={
                "name": "Copy",
                "saved_view": 7,
            },
        ).status_code
        == 422
    )
    responses["POST", "/api/saved_views/", 1] = (
        201,
        {
            **view,
            "id": 8,
            "name": "Copy",
            "user_can_change": True,
        },
    )
    result = client.post(
        "/api/document-views/browse/views",
        json={
            "name": "Copy",
            "saved_view": 7,
            "expected_revision": preview.json()["revision"],
        },
    )
    assert result.status_code == 201
    assert result.json()["id"] == 8
    import json

    payload = json.loads(requests[-1].content)
    assert payload == {
        "name": "Copy",
        "filter_rules": view["filter_rules"],
        "sort_field": "created",
        "sort_reverse": True,
    }


@pytest.mark.parametrize("permission", [False, None])
def test_update_requires_explicit_paperless_permission(client, paperless_transport, permission):
    responses, requests = paperless_transport
    view = _saved_view_for_write()
    if permission is None:
        del view["user_can_change"]
    else:
        view["user_can_change"] = permission
    responses["/api/saved_views/7/", 1] = (200, view)
    preview = client.post("/api/document-views/browse/views/preview", json={"saved_view": 7})
    result = client.put(
        "/api/document-views/browse/views/7",
        json={
            "expected_revision": preview.json()["revision"],
        },
    )
    assert result.status_code == 403
    assert result.json()["error"]["code"] == "saved_view_forbidden"
    assert all(r.method != "PATCH" for r in requests)


def test_write_rejects_stale_preview_and_disabled_write(client, app, paperless_transport):
    responses, requests = paperless_transport
    view = _saved_view_for_write()
    responses["/api/saved_views/7/", 1] = (200, view)
    preview = client.post("/api/document-views/browse/views/preview", json={"saved_view": 7})
    body = {"expected_revision": preview.json()["revision"]}
    view["name"] = "Changed externally"
    assert client.put("/api/document-views/browse/views/7", json=body).status_code == 409
    copied = client.post(
        "/api/document-views/browse/views",
        json={"name": "Copy", "saved_view": 7, **body},
    )
    assert copied.status_code == 409
    assert all(r.method != "PATCH" for r in requests)
    app.state.hub_settings.write_to_paperless = False
    requests.clear()
    assert client.put("/api/document-views/browse/views/7", json=body).status_code == 403
    assert (
        client.post(
            "/api/document-views/browse/views",
            json={
                "name": "New",
                "ordering": "title",
            },
        ).status_code
        == 403
    )
    assert requests == []
    preview = client.post("/api/document-views/browse/views/preview", json={"saved_view": 7})
    assert preview.status_code == 200
    assert preview.json()["writes_enabled"] is False


def test_preview_rejects_conflicts_unknown_rules_and_long_search(client, paperless_transport):
    responses, requests = paperless_transport
    view = _saved_view_for_write()
    view["filter_rules"] = [{"rule_type": 3, "value": "1"}]
    responses["/api/saved_views/7/", 1] = (200, view)
    assert (
        client.post(
            "/api/document-views/browse/views/preview",
            json={
                "saved_view": 7,
                "correspondent": 2,
            },
        ).status_code
        == 422
    )
    view["filter_rules"] = [{"rule_type": 999, "value": "x"}]
    assert (
        client.post(
            "/api/document-views/browse/views/preview",
            json={
                "saved_view": 7,
                "ordering": "title",
            },
        ).status_code
        == 422
    )
    view["filter_rules"] = [{"rule_type": 3, "value": "1", "unknown": "x"}]
    assert (
        client.post(
            "/api/document-views/browse/views/preview",
            json={
                "saved_view": 7,
            },
        ).status_code
        == 422
    )
    assert (
        client.post(
            "/api/document-views/browse/views/preview",
            json={
                "ordering": "title",
                "search": "x" * 256,
            },
        ).status_code
        == 422
    )
    assert all(r.method == "GET" for r in requests)


def test_paperless_denial_on_save_is_forwarded(client, paperless_transport):
    responses, _ = paperless_transport
    responses["POST", "/api/saved_views/", 1] = (403, {})
    result = client.post(
        "/api/document-views/browse/views",
        json={
            "name": "New",
            "ordering": "title",
        },
    )
    assert result.status_code == 403
    assert result.json()["error"]["message"]


def test_create_new_from_refinements_without_source(client, paperless_transport):
    responses, requests = paperless_transport
    expected_rules = [
        {"rule_type": 3, "value": "4"},
        {"rule_type": 4, "value": "5"},
        {"rule_type": 6, "value": "6"},
        {"rule_type": 20, "value": "invoice"},
    ]
    responses["POST", "/api/saved_views/", 1] = (
        201,
        {
            "id": 8,
            "name": "Invoices",
            "user_can_change": True,
            "filter_rules": expected_rules,
            "sort_field": "added",
            "sort_reverse": True,
        },
    )
    refinements = {
        "search": "invoice",
        "correspondent": 4,
        "document_type": 5,
        "tag": 6,
        "ordering": "-added",
    }
    preview = client.post("/api/document-views/browse/views/preview", json=refinements)
    assert preview.status_code == 200
    assert preview.json()["revision"] is None
    assert preview.json()["writes_enabled"] is True
    assert preview.json()["filter_rules"] == expected_rules
    result = client.post(
        "/api/document-views/browse/views",
        json={
            "name": "Invoices",
            **refinements,
        },
    )
    assert result.status_code == 201
    assert [r.method for r in requests] == ["POST"]
    assert client.post("/api/document-views/browse/views/preview", json={}).status_code == 422


def test_write_unknown_outcome_is_not_retried(client, paperless_transport):
    responses, requests = paperless_transport
    responses["POST", "/api/saved_views/", 1] = (503, {})
    result = client.post(
        "/api/document-views/browse/views",
        json={
            "name": "New",
            "ordering": "title",
        },
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "paperless_write_unconfirmed"
    assert "before retrying" in result.json()["error"]["message"]
    assert len(requests) == 1


def test_write_unexpected_response_is_unconfirmed(client, paperless_transport):
    responses, _ = paperless_transport
    responses["POST", "/api/saved_views/", 1] = (
        201,
        {
            "id": 8,
            "name": "New",
            "filter_rules": [],
            "sort_field": "created",
            "sort_reverse": False,
        },
    )
    result = client.post(
        "/api/document-views/browse/views",
        json={
            "name": "New",
            "ordering": "title",
        },
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "paperless_write_unconfirmed"


def test_saved_view_malformed_sort_is_rejected(client, paperless_transport):
    responses, _ = paperless_transport
    view = _saved_view_for_write()
    view["sort_field"] = ["created"]
    responses["/api/saved_views/7/", 1] = (200, view)
    assert (
        client.post(
            "/api/document-views/browse/views/preview",
            json={
                "saved_view": 7,
            },
        ).status_code
        == 422
    )
    assert client.get("/api/document-views/browse/documents?saved_view=7").status_code == 422


def test_due_sort_returns_explicit_capability_error(client):
    response = client.get("/api/document-views/browse/documents", params={"ordering": "-due"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "due_ordering_unavailable"
