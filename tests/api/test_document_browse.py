from __future__ import annotations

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
        value = responses.get((request.url.path, int(request.url.params.get("page", 1))))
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
    result = client.get("/api/document-views/browse/catalog")
    assert result.status_code == 200
    assert [v["id"] for v in result.json()["views"]] == [1, 2]
    assert result.json()["tags"] == [{"id": 9, "name": "tags"}]
    assert [r.url.params["page"] for r in requests if r.url.path == "/api/saved_views/"] == [
        "1",
        "2",
    ]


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
    assert result.json() == {"results": [{"id": 3, "title": "Invoice"}], "count": 4, "next_page": 3}
    assert dict(requests[0].url.params) == {
        "page": "2",
        "page_size": "1",
        "fields": "id,title,created,added,correspondent,document_type,tags",
        "query": "invoice",
        "correspondent__id": "2",
        "document_type__id": "3",
        "tags__id__all": "4",
        "ordering": "-added",
    }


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
        "fields": "id,title,created,added,correspondent,document_type,tags",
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
        "fields": "id,title,created,added,correspondent,document_type,tags",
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
        "fields": "id,title,created,added,correspondent,document_type,tags",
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
