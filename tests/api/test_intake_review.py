"""Tests for the unified Intake Review API."""

from __future__ import annotations

import asyncio
import json
import time
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from doc_intelligence_hub.api.routers import intake_review
from doc_intelligence_hub.core.paperless.client import (
    PaperlessPage,
    PaperlessRevisionConflict,
)
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    IntakeSuggestionSnapshot,
    Obligation,
    ObligationPaymentEdge,
    PaymentEvidence,
    PaymentTagEvidence,
)
from doc_intelligence_hub.modules.action_queue.database import get_session as get_action_session
from doc_intelligence_hub.modules.triage.database import (
    DocumentRelationship,
    RelationshipSuggestionSnapshot,
)
from doc_intelligence_hub.modules.triage.database import get_session as get_triage_session
from doc_intelligence_hub.modules.triage.reference_discovery import (
    ExplicitReference,
    ResolvedReference,
)


def _document(**overrides):
    return {
        "id": 42,
        "title": "Utility bill",
        "correspondent": 1,
        "document_type": 2,
        "storage_path": 1,
        "tags": [1, 2],
        "created": "2026-10-14",
        "added": "2026-10-15",
        "modified": "2026-10-16T12:00:00Z",
        "archive_checksum": "document-checksum",
        "custom_fields": [{"field": 9, "value": "A-123"}],
        **overrides,
    }


def test_quick_triage_saves_answers_with_revision_and_no_paperless_writes(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    url = "/api/intake/documents/42/quick-triage"
    assert client.get(url).json() == {
        "answers": [],
        "touched_answers": [],
        "note": "",
        "revision": 0,
    }
    payload = {
        "answers": ["pay", "statement", "series", "other"],
        "touched_answers": ["pay", "respond"],
        "note": "Check account",
        "expected_revision": 0,
    }
    saved = client.put(url, json=payload)
    assert saved.status_code == 200
    assert saved.json() == {
        "answers": payload["answers"],
        "touched_answers": payload["touched_answers"],
        "note": payload["note"],
        "revision": 1,
    }
    assert client.get(url).json() == saved.json()
    assert client.put(url, json=payload).status_code == 409
    updated = client.put(url, json={**payload, "answers": ["statement"], "expected_revision": 1})
    assert updated.json() == {
        "answers": ["statement"],
        "touched_answers": payload["touched_answers"],
        "note": payload["note"],
        "revision": 2,
    }
    old_client = client.put(
        url, json={"answers": ["statement"], "note": "Edited", "expected_revision": 2}
    )
    assert old_client.json()["touched_answers"] == ["pay", "respond"]
    assert client.get("/api/intake/documents/43/quick-triage").json()["answers"] == []
    mock_paperless.update_document.assert_not_awaited()


@pytest.mark.parametrize("answers", [["nothing", "pay"], ["pay", "pay"], ["unrecognized"]])
def test_quick_triage_rejects_invalid_answers(client, mock_paperless, answers):
    mock_paperless.get_document.return_value = _document()
    response = client.put(
        "/api/intake/documents/42/quick-triage",
        json={"answers": answers, "note": "", "expected_revision": 0},
    )
    assert response.status_code == 422


def test_quick_triage_requires_document_access(client, mock_paperless):
    request = httpx.Request("GET", "http://paperless/api/documents/42/")
    mock_paperless.get_document.side_effect = httpx.HTTPStatusError(
        "Forbidden", request=request, response=httpx.Response(403, request=request)
    )
    assert client.get("/api/intake/documents/42/quick-triage").status_code == 403
    assert (
        client.put(
            "/api/intake/documents/42/quick-triage",
            json={"answers": ["pay"], "note": "", "expected_revision": 0},
        ).status_code
        == 403
    )


def test_suggestion_dismissals_persist_per_document_and_do_not_change_metadata(
    client, mock_paperless
):
    mock_paperless.get_document.return_value = _document()
    url = "/api/intake/documents/42/suggestion-dismissals"
    first = '["title","Suggested title"]'
    second = '["tags",5]'
    response = client.post(url, json={"add": [first, second, first]})
    assert response.status_code == 200
    assert set(response.json()["dismissed_suggestions"]) == {first, second}
    assert set(response.json()["added_suggestions"]) == {first, second}
    assert client.post(url, json={"add": [first]}).json()["added_suggestions"] == []
    assert set(
        client.get("/api/intake/documents/42/suggestions").json()["dismissed_suggestions"]
    ) == {first, second}
    assert client.get("/api/intake/documents/43/suggestions").json()["dismissed_suggestions"] == []
    assert client.post(url, json={"remove": [first]}).json()["dismissed_suggestions"] == [second]
    assert client.post(url, json={"clear": True}).json()["dismissed_suggestions"] == []
    mock_paperless.update_document.assert_not_awaited()


def test_suggestion_dismissal_requires_document_access(client, mock_paperless):
    request = httpx.Request("GET", "http://paperless/api/documents/42/")
    mock_paperless.get_document.side_effect = httpx.HTTPStatusError(
        "Forbidden", request=request, response=httpx.Response(403, request=request)
    )
    response = client.post("/api/intake/documents/42/suggestion-dismissals", json={"add": ["key"]})
    assert response.status_code == 403


def test_correspondent_common_tags_cache_and_rank_by_draft_type(client, mock_paperless):
    mock_paperless.list_documents.return_value = [
        _document(id=42, document_type=2, tags=[9]),
        _document(id=43, document_type=2, tags=[2, 3]),
        _document(id=44, document_type=2, tags=[2]),
        _document(id=45, document_type=3, tags=[3, 4]),
    ]
    first = client.get("/api/intake/correspondents/1/common-tags?document_id=42&document_type_id=2")
    assert first.status_code == 200
    assert first.json()["tags"] == [
        {"id": 2, "same_type_count": 2, "count": 2},
        {"id": 3, "same_type_count": 1, "count": 2},
        {"id": 4, "same_type_count": 0, "count": 1},
    ]
    second = client.get(
        "/api/intake/correspondents/1/common-tags?document_id=43&document_type_id=3"
    )
    assert second.status_code == 200
    assert second.json()["tags"][0] == {"id": 3, "same_type_count": 1, "count": 1}
    mock_paperless.list_documents.assert_awaited_once_with(
        correspondent_id=1, ordering="-added", limit=200
    )
    client.app.state.correspondent_tag_cache[1] = (
        time.monotonic() - intake_review._CORRESPONDENT_TAG_CACHE_SECONDS,
        [],
    )
    assert client.get("/api/intake/correspondents/1/common-tags?document_id=42").status_code == 200
    assert mock_paperless.list_documents.await_count == 2


@pytest.mark.parametrize(
    ("tags", "expected"),
    [([1], True), ([2], False), ([], False), ([99], None), ([1, 99], True), (None, None)],
)
def test_related_document_inbox_status_uses_paperless_tags(tags, expected):
    payload = intake_review._relationship_document_payload(
        _document(tags=tags),
        {
            "correspondents": [],
            "document_types": [],
            "tags": [{"id": 1, "name": " INBOX "}, {"id": 2, "name": "Filed"}],
        },
    )
    assert payload["in_inbox"] is expected


@pytest.mark.parametrize(
    ("title", "fields", "expected_invoice", "expected_amount"),
    [
        ("Receipt Invoice 1048", [], None, None),
        (
            "Receipt Invoice 1048",
            [{"field": 10, "value": "A-42"}, {"field": 11, "value": 0}],
            "A-42",
            0,
        ),
        ("Receipt 1048", [], None, None),
        ("Invoice 1048 and Invoice 1072", [], None, None),
    ],
)
def test_related_document_receipt_metadata(title, fields, expected_invoice, expected_amount):
    payload = intake_review._relationship_document_payload(
        _document(title=title, custom_fields=fields),
        {
            "correspondents": [],
            "document_types": [],
            "tags": [],
            "custom_fields": [{"id": 10, "name": "Invoice Number"}, {"id": 11, "name": "Amount"}],
        },
    )
    assert payload["invoice_number"] == expected_invoice
    assert payload["amount"] == expected_amount


@pytest.mark.parametrize("name", ["Document Amount", "Action Amount"])
def test_related_document_amount_uses_paperless_document_amount(name):
    payload = intake_review._relationship_document_payload(
        _document(custom_fields=[{"field": 11, "value": 0}]),
        {
            "correspondents": [],
            "document_types": [],
            "tags": [],
            "custom_fields": [{"id": 11, "name": name}],
        },
    )
    assert payload["amount"] == 0


def test_related_document_currency_resolves_selected_option():
    payload = intake_review._relationship_document_payload(
        _document(custom_fields=[{"field": 13, "value": 2}]),
        {
            "correspondents": [],
            "document_types": [],
            "tags": [],
            "custom_fields": [
                {
                    "id": 13,
                    "name": "Currency",
                    "data_type": "select",
                    "extra_data": {"select_options": [{"id": 2, "label": "EUR"}]},
                }
            ],
        },
    )
    assert payload["currency"] == "EUR"


@pytest.mark.parametrize("value", [None, 0, "25.50"])
def test_related_document_canonical_amount_takes_precedence(value):
    payload = intake_review._relationship_document_payload(
        _document(
            custom_fields=[
                {"field": 11, "value": value},
                {"field": 12, "value": "99.00"},
            ]
        ),
        {
            "correspondents": [],
            "document_types": [],
            "tags": [],
            "custom_fields": [
                {"id": 11, "name": "Document Amount"},
                {"id": 12, "name": "Action Amount"},
            ],
        },
    )
    assert payload["amount"] == value


@pytest.mark.parametrize("invoice_number", ["INV-42", 2048])
def test_related_document_payload_exposes_structured_fields_without_title_inference(invoice_number):
    taxonomies = {
        "correspondents": [],
        "document_types": [],
        "tags": [],
        "custom_fields": [
            {"id": 101, "name": "Invoice Number"},
            {"id": 102, "name": "Amount"},
            {"id": 103, "name": "Document Date"},
            {"id": 104, "name": "Currency"},
        ],
    }
    payload = intake_review._relationship_document_payload(
        _document(
            created="2026-03-02",
            custom_fields=[
                {"field": 101, "value": invoice_number},
                {"field": 102, "value": "0.00"},
                {"field": 103, "value": "2026-01-01"},
                {"field": 104, "value": "USD"},
            ],
        ),
        taxonomies,
    )
    assert payload["invoice_number"] == str(invoice_number)
    assert payload["amount"] == "0.00"
    assert payload["currency"] == "USD"
    assert payload["document_date"] == "2026-01-01"
    title_only = intake_review._relationship_document_payload(
        _document(title="Invoice INV-42", custom_fields=[]), taxonomies
    )
    assert title_only["invoice_number"] is None


def test_related_documents_endpoint_returns_current_inbox_status(
    client, mock_paperless, monkeypatch
):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    monkeypatch.setattr(
        intake_review,
        "list_document_relationships",
        lambda _document_id: [
            {"source_document_id": 42, "target_document_id": 43},
            {"source_document_id": 42, "target_document_id": 44},
        ],
    )
    mock_paperless.get_document.side_effect = lambda document_id: _document(
        id=document_id, tags=[1] if document_id == 43 else [2]
    )

    response = client.get("/api/intake/documents/42/relationships")

    assert response.status_code == 200
    documents = [item["related_document"] for item in response.json()["relationships"]]
    assert [(document["id"], document["in_inbox"]) for document in documents] == [
        (43, True),
        (44, False),
    ]


def test_related_documents_endpoint_refreshes_paperless_document_amount(
    client, mock_paperless, monkeypatch
):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    monkeypatch.setattr(
        intake_review,
        "list_document_relationships",
        lambda _document_id: [{"source_document_id": 42, "target_document_id": 43}],
    )
    mock_paperless.list_custom_fields.return_value = [{"id": 11, "name": "Document Amount"}]
    mock_paperless.get_document.return_value = _document(
        id=43, custom_fields=[{"field": 11, "value": "24.50"}]
    )
    first = client.get("/api/intake/documents/42/relationships")
    mock_paperless.get_document.return_value = _document(
        id=43, custom_fields=[{"field": 11, "value": "30.00"}]
    )
    refreshed = client.get("/api/intake/documents/42/relationships")
    assert first.status_code == refreshed.status_code == 200
    assert first.json()["relationships"][0]["related_document"]["amount"] == "24.50"
    assert refreshed.json()["relationships"][0]["related_document"]["amount"] == "30.00"


@pytest.mark.parametrize("status", [404, 403, 500])
def test_related_documents_handles_only_missing_links(client, mock_paperless, monkeypatch, status):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    monkeypatch.setattr(
        intake_review,
        "list_document_relationships",
        lambda _document_id: [
            {"source_document_id": 42, "target_document_id": 43},
            {"source_document_id": 44, "target_document_id": 42},
        ],
    )

    def get_document(document_id):
        if document_id == 44:
            request = httpx.Request("GET", "https://paperless.test/api/documents/44/")
            response = httpx.Response(status, request=request)
            raise httpx.HTTPStatusError("Paperless error", request=request, response=response)
        return _document(id=document_id)

    mock_paperless.get_document.side_effect = get_document
    response = client.get("/api/intake/documents/42/relationships")

    if status == 404:
        assert response.status_code == 200
        relationships = response.json()["relationships"]
        assert relationships[0]["related_document"]["id"] == 43
        assert relationships[1]["related_document"] is None
        assert relationships[1]["direction"] == "incoming"
        assert response.json()["count"] == 2
    else:
        assert response.status_code == (403 if status == 403 else 502)


def test_list_intake_documents_uses_inbox_tag_independent_of_action_queue_settings(
    client, mock_paperless
):
    settings_response = client.put(
        "/api/queue/settings",
        json={"scan_mode": "tags", "monitor_tags": ["Medical"]},
    )
    assert settings_response.status_code == 200
    mock_paperless.resolve_tag_ids.return_value = [1]
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(_document(),),
        next_cursor="2",
        total_count=213,
    )

    response = client.get("/api/intake/documents")

    assert response.status_code == 200
    assert response.json()["documents"][0]["id"] == 42
    assert response.json()["total"] == 213
    assert response.json()["next_cursor"] == "2"
    mock_paperless.resolve_tag_ids.assert_awaited_once_with(["Inbox"])
    mock_paperless.list_document_page.assert_any_await(
        page_size=100,
        cursor=None,
        scope_params={"tags__id__in": "1", "ordering": "-id"},
    )
    assert mock_paperless.list_document_page.await_count == 3
    assert client.get("/api/queue/settings").json()["monitor_tags"] == ["Medical"]


def test_list_intake_documents_reports_missing_inbox_tag(client, mock_paperless):
    mock_paperless.resolve_tag_ids.return_value = []

    response = client.get("/api/intake/documents")

    assert response.status_code == 503
    assert response.json()["error"] == {
        "code": "paperless_inbox_tag_missing",
        "message": (
            "Inbox Review requires a Paperless tag named 'Inbox'. "
            "Create the tag in Paperless before using Inbox Review."
        ),
    }
    mock_paperless.list_document_page.assert_not_awaited()


def test_list_intake_documents_applies_search_and_missing_type_to_paperless(client, mock_paperless):
    mock_paperless.resolve_tag_ids.return_value = [1]
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(),
        next_cursor=None,
        total_count=0,
    )

    response = client.get("/api/intake/documents?search=utility&queue_filter=missing_type")

    assert response.status_code == 200
    mock_paperless.list_document_page.assert_any_await(
        page_size=100,
        cursor=None,
        scope_params={
            "tags__id__in": "1",
            "ordering": "-id",
            "query": "utility",
            "document_type__isnull": "true",
        },
    )
    assert response.json()["filter_counts"] == {
        "all": 0,
        "actions": 0,
        "missing_type": 0,
    }


def test_list_intake_documents_applies_requested_sort_to_paperless(client, mock_paperless):
    mock_paperless.resolve_tag_ids.return_value = [1]
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(),
        next_cursor=None,
        total_count=0,
    )

    response = client.get("/api/intake/documents?sort=oldest")

    assert response.status_code == 200
    mock_paperless.list_document_page.assert_any_await(
        page_size=100,
        cursor=None,
        scope_params={
            "tags__id__in": "1",
            "ordering": "id",
        },
    )


def test_list_intake_documents_reports_counts_for_every_filter(client, mock_paperless):
    mock_paperless.resolve_tag_ids.return_value = [1]

    async def list_page(*, page_size, cursor, scope_params):
        if scope_params.get("document_type__isnull") == "true":
            total_count = 3
        elif "id__in" in scope_params:
            total_count = 0
        else:
            total_count = 9
        return PaperlessPage(results=(), next_cursor=None, total_count=total_count)

    mock_paperless.list_document_page.side_effect = list_page

    response = client.get("/api/intake/documents?search=utility&queue_filter=missing_type")

    assert response.status_code == 200
    assert response.json()["filter_counts"] == {
        "all": 9,
        "actions": 0,
        "missing_type": 3,
    }


def test_document_detail_combines_metadata_suggestions_actions_and_ocr(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {
        "correspondents": [1, 2],
        "document_types": [3],
        "tags": [1, 2],
    }
    mock_paperless.get_document_ai_suggestions.return_value = {
        "suggested_title": "October utility bill",
        "suggested_tags": ["Utilities"],
    }
    mock_paperless.get_document_content.return_value = "Searchable OCR text"

    client.get("/api/intake/documents/42/suggestions?refresh=true")
    response = client.get("/api/intake/documents/42")

    assert response.status_code == 200
    payload = response.json()
    assert payload["document"]["correspondent_value"]["name"] == "UnitedHealth"
    assert payload["ocr"]["text"] == "Searchable OCR text"
    assert payload["suggestion_sources"]["paperless_ml"]["available"] is True
    assert {(suggestion["field"], suggestion["name"]) for suggestion in payload["suggestions"]} == {
        ("correspondent", "Aetna"),
        ("document_type", "Letter"),
        ("title", "October utility bill"),
    }
    assert payload["paperless_url"] == "https://paperless.browser.test/documents/42/details"


def test_tag_suggestions_only_use_existing_paperless_tags(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(tags=[1])
    mock_paperless.list_tags.return_value = [
        {"id": 1, "name": "Inbox", "color": "#1f6feb"},
        {"id": 2, "name": "Utilities", "color": "#fbca04"},
    ]
    mock_paperless.get_document_suggestions.return_value = {}
    mock_paperless.get_document_ai_suggestions.return_value = {
        "suggested_tags": ["Utilities", "Brand New Tag"],
    }

    response = client.get("/api/intake/documents/42/suggestions?refresh=true")

    assert response.status_code == 200
    assert response.json()["suggestions"] == [
        {
            "field": "tags",
            "source": "paperless_ai",
            "id": 2,
            "name": "Utilities",
            "color": "#fbca04",
            "colour": "#fbca04",
        }
    ]


def test_correspondent_linked_tag_is_suggested_without_automatic_application(
    client, app, mock_paperless, tmp_path
):
    config_path = tmp_path / "statements.yaml"
    config_path.write_text(
        "source:\n  mode: paperless\n  paperless_url: http://paperless.test\n"
        f"runtime:\n  database_path: '{tmp_path / 'document-sources.db'}'\n",
        encoding="utf-8",
    )
    app.state.statement_tracker_config = str(config_path)
    app.state.statement_tracker_config_loaded = None
    mock_paperless.list_correspondents.return_value = [{"id": 1, "name": "UnitedHealth"}]
    assert client.post("/api/sources/sync").status_code == 200
    source = client.get("/api/sources/1").json()
    linked = client.put(
        "/api/sources/1/metadata",
        json={
            "category": "Medical",
            "category_tag_id": 2,
            "website_url": None,
            "icon": None,
            "expected_updated_at": source["updated_at"],
        },
    )
    assert linked.status_code == 200

    intake_review._taxonomy_cache = None
    mock_paperless.list_tags.return_value = [
        {"id": 1, "name": "Inbox"},
        {"id": 2, "name": "Medical"},
    ]
    mock_paperless.get_document.return_value = _document(tags=[1])
    mock_paperless.get_document_suggestions.return_value = {}
    mock_paperless.get_document_ai_suggestions.return_value = {}

    initial = client.get("/api/intake/documents/42/suggestions")
    assert initial.status_code == 200
    assert initial.json()["suggestions"][0]["source"] == "correspondent_category"
    mock_paperless.get_document_suggestions.assert_not_awaited()
    mock_paperless.get_document_ai_suggestions.assert_not_awaited()

    response = client.get("/api/intake/documents/42/suggestions?refresh=true")

    assert response.status_code == 200
    assert response.json()["suggestions"] == [
        {
            "field": "tags",
            "source": "correspondent_category",
            "id": 2,
            "name": "Medical",
            "color": None,
            "colour": None,
        }
    ]
    assert mock_paperless.get_document.return_value["tags"] == [1]
    mock_paperless.update_document.assert_not_awaited()

    intake_review._taxonomy_cache = None
    mock_paperless.list_tags.return_value = [{"id": 1, "name": "Inbox"}]
    deleted_tag = client.get("/api/intake/documents/42/suggestions?refresh=true")
    assert deleted_tag.status_code == 200
    assert deleted_tag.json()["suggestions"] == []
    persisted_source = client.get("/api/sources/1").json()
    assert persisted_source["category"] == "Medical"
    assert persisted_source["category_tag_id"] == 2


def test_core_document_load_does_not_wait_for_suggestions_or_ocr(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()

    response = client.get("/api/intake/documents/42/core")

    assert response.status_code == 200
    assert response.json()["document"]["title"] == "Utility bill"
    mock_paperless.get_document_suggestions.assert_not_awaited()
    mock_paperless.get_document_ai_suggestions.assert_not_awaited()
    mock_paperless.get_document_content.assert_not_awaited()


def test_core_persists_metadata_for_all_actions_without_changing_decisions(client, mock_paperless):
    from datetime import date

    from doc_intelligence_hub.modules.action_queue.database import Action, get_session

    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(title="Metrowest MRI Statement")
    db = get_session()
    try:
        db.add_all(
            [
                Action(
                    document_id=42,
                    document_title="Old MRI title",
                    correspondent="Old correspondent",
                    document_type="Old type",
                    tags=["Old tag"],
                    title=title,
                    action_type="PAY",
                    status=status,
                    amount=501.02,
                    due_date=date(2026, 12, 30),
                    human_reviewed=True,
                    version=3,
                )
                for title, status in (
                    ("Pay MRI balance", "pending"),
                    ("Second action", "completed"),
                )
            ]
        )
        db.commit()
    finally:
        db.close()

    read_only = client.get("/api/intake/documents/42/core")
    assert read_only.status_code == 200
    db = get_session()
    try:
        assert all(
            action.document_title == "Old MRI title" and action.version == 3
            for action in db.query(Action).filter_by(document_id=42).all()
        )
    finally:
        db.close()
    response = client.get("/api/intake/documents/42/core?refresh_action_metadata=true")
    assert response.status_code == 200
    versions = response.json()["action_versions"]
    assert len(versions) == 2
    assert set(versions.values()) == {4}
    db = get_session()
    try:
        actions = db.query(Action).filter_by(document_id=42).order_by(Action.id).all()
        assert [action.title for action in actions] == ["Pay MRI balance", "Second action"]
        assert [action.status for action in actions] == ["pending", "completed"]
        for action in actions:
            assert action.document_title == "Metrowest MRI Statement"
            assert action.correspondent == "UnitedHealth"
            assert action.document_type == "Bill"
            assert action.tags == ["Inbox", "Medical"]
            assert action.document_date == date(2026, 10, 14)
            assert action.amount == 501.02
            assert action.due_date == date(2026, 12, 30)
            assert action.human_reviewed is True
    finally:
        db.close()

    repeated = client.get("/api/intake/documents/42/core?refresh_action_metadata=true")
    assert repeated.status_code == 200
    assert repeated.json()["action_versions"] == versions
    queue = client.get("/api/queue/actions").json()["actions"]
    refreshed = [action for action in queue if action["document_id"] == 42]
    assert refreshed
    assert all(action["document_title"] == "Metrowest MRI Statement" for action in refreshed)
    mock_paperless.update_document.assert_not_awaited()


def test_core_does_not_replace_saved_metadata_when_paperless_fails(client, mock_paperless):
    from doc_intelligence_hub.modules.action_queue.database import Action, get_session

    db = get_session()
    try:
        db.add(
            Action(
                document_id=42,
                document_title="Saved title",
                title="Pay balance",
                action_type="PAY",
                version=3,
            )
        )
        db.commit()
    finally:
        db.close()
    mock_paperless.get_document.side_effect = RuntimeError("Paperless unavailable")

    response = client.get("/api/intake/documents/42/core?refresh_action_metadata=true")

    assert response.status_code == 502
    assert "Paperless unavailable" not in response.text
    db = get_session()
    try:
        action = db.query(Action).filter_by(document_id=42).one()
        assert action.document_title == "Saved title"
        assert action.version == 3
    finally:
        db.close()


def test_relationship_candidates_suggest_same_recurring_series(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_documents.return_value = [
        _document(),
        _document(id=77, title="September utility bill", created="2026-09-14"),
    ]

    response = client.get("/api/intake/documents/42/relationship-candidates")

    assert response.status_code == 200
    candidate = response.json()["candidates"][0]
    assert candidate["document"]["id"] == 77
    assert candidate["suggested"] is True
    assert candidate["recommendation"]["relationship_type"] == "same_sequence"
    assert candidate["recommendation"]["reason_codes"] == [
        "correspondent_match",
        "document_type_match",
    ]
    mock_paperless.list_documents.assert_awaited_once_with(correspondent_id=1, limit=201)


def test_relationship_candidates_classify_receipt_as_payment_evidence(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Invoice Number"},
        {"id": 11, "name": "Amount"},
    ]
    mock_paperless.get_document.return_value = _document(
        title="New invoice 4826", created="2026-02-01"
    )
    mock_paperless.list_documents.return_value = [
        _document(title="New invoice 4826"),
        _document(
            id=77,
            title="Pool Fence - 4826 Payment Receipt",
            created="2026-02-05",
            custom_fields=[{"field": 10, "value": "4826"}, {"field": 11, "value": "24.50"}],
        ),
    ]

    response = client.get("/api/intake/documents/42/relationship-candidates")

    assert response.status_code == 200
    candidate = response.json()["candidates"][0]
    assert candidate["document"]["invoice_number"] == "4826"
    assert candidate["document"]["amount"] == "24.50"
    recommendation = candidate["recommendation"]
    assert recommendation["source_document_id"] == 77
    assert recommendation["target_document_id"] == 42
    assert recommendation["relationship_type"] == "supports"
    assert recommendation["auto_create"] is False
    assert "payment_evidence" in recommendation["reason_codes"]
    assert "possible_payment_receipt" in recommendation["reason_codes"]


@pytest.mark.parametrize("stage", ["all", "references"])
def test_relationship_candidates_include_cross_correspondent_reference_match(
    client, mock_paperless, stage
):
    intake_review._taxonomy_cache = None
    current = _document(title="Notice for case CV-2026-1042", correspondent=1)
    related = _document(
        id=77,
        title="Prior filing",
        correspondent=2,
        document_type=3,
        created="2026-09-14",
    )
    mock_paperless.get_document.side_effect = [current, related]
    mock_paperless.list_documents.return_value = [current]
    reference = ExplicitReference(kind="case", value="CV-2026-1042", source="llm")
    resolution = ResolvedReference(
        reference=reference,
        document_ids=(77,),
        substring_match_count=2,
        status="resolved",
    )

    with (
        patch(
            "doc_intelligence_hub.api.routers.intake_review.extract_explicit_references",
            new=AsyncMock(return_value=[reference]),
        ),
        patch(
            "doc_intelligence_hub.api.routers.intake_review.resolve_references",
            new=AsyncMock(return_value=[resolution]),
        ),
    ):
        response = client.get(f"/api/intake/documents/42/relationship-candidates?stage={stage}")

    assert response.status_code == 200
    candidate = response.json()["candidates"][0]
    assert candidate["document"]["id"] == 77
    assert candidate["recommendation"]["relationship_type"] == "same_sequence"
    assert candidate["recommendation"]["confidence"] == 0.7
    assert candidate["recommendation"]["reason_codes"] == [
        "explicit_reference_match",
        "chronology",
    ]
    assert candidate["recommendation"]["auto_create"] is False


def test_quick_relationship_stage_does_not_fetch_ocr_or_call_llm(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_documents.return_value = [_document(id=77)]
    with patch(
        "doc_intelligence_hub.api.routers.intake_review.extract_explicit_references",
        new=AsyncMock(),
    ) as extract:
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert response.status_code == 200
    assert [candidate["document"]["id"] for candidate in response.json()["candidates"]] == [77]
    mock_paperless.get_document_content.assert_not_awaited()
    extract.assert_not_awaited()


def test_mobile_triage_reads_cached_suggestions_without_discovery_or_linking(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(title="Invoice 4826")
    mock_paperless.list_documents.return_value = [
        _document(id=77, title="4826 Payment Receipt"),
    ]
    assert (
        client.get("/api/intake/documents/42/relationship-candidates?stage=quick").status_code
        == 200
    )
    mock_paperless.get_document.reset_mock()
    mock_paperless.list_documents.reset_mock()

    response = client.get("/api/intake/mobile-triage")

    assert response.status_code == 200
    assert response.json()["related"][0]["candidate"]["document"]["id"] == 77
    mock_paperless.get_document.assert_not_awaited()
    mock_paperless.list_documents.assert_not_awaited()
    with get_triage_session() as db:
        assert db.query(DocumentRelationship).count() == 0

    batches = "/api/intake/documents/42/relationship-dismissal-batches"
    assert (
        client.post(
            batches,
            json={"operation_id": "mobile-payment-123", "scope": "payment", "document_ids": [77]},
        ).status_code
        == 200
    )
    assert client.get("/api/intake/mobile-triage").json()["related"]
    assert (
        client.post(
            batches,
            json={"operation_id": "mobile-related-123", "scope": "related", "document_ids": [77]},
        ).status_code
        == 200
    )
    assert client.get("/api/intake/mobile-triage").json()["related"] == []
    assert client.delete(f"{batches}/mobile-related-123").status_code == 200
    assert client.get("/api/intake/mobile-triage").json()["related"]
    assert client.put("/api/intake/documents/42/relationship-dismissals/77").status_code == 200
    assert client.get("/api/intake/mobile-triage").json()["related"] == []


def test_mobile_triage_surfaces_existing_paid_tag_without_refresh(
    client, mock_paperless, seed_actions
):
    now = datetime.now(UTC).replace(tzinfo=None)
    with get_action_session() as db:
        db.add(PaymentTagEvidence(document_id=1, paid=True, paid_since=now, checked_at=now))
        db.commit()
    response = client.get("/api/intake/mobile-triage")

    assert response.status_code == 200
    assert [action["document_id"] for action in response.json()["payments"]] == [1]
    assert [action["document_id"] for action in response.json()["actions"]] == [1]
    mock_paperless.get_document.assert_not_awaited()


def test_relationship_prefetch_rotates_after_failed_document(client, mock_paperless, seed_actions):
    with get_action_session() as db:
        db.add(Action(document_id=4, document_title="Another bill", action_type="PAY", title="Pay"))
        db.commit()

    async def discover(_request, document_id, **kwargs):
        if document_id == 1 and kwargs["stage"] == "quick":
            raise RuntimeError("Paperless unavailable")
        return {"candidates": []}

    with (
        patch.object(
            intake_review, "get_intake_relationship_candidates", side_effect=discover
        ) as run,
        patch.object(
            intake_review,
            "_check_single_document",
            new=AsyncMock(
                side_effect=lambda _, doc, **kw: {
                    "current_document": {"id": doc},
                    "matches": [],
                    "limited": False,
                }
            ),
        ),
    ):
        first = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 1})
        second = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 1})

    assert first.status_code == second.status_code == 200
    assert first.json()["failures"][0]["document_id"] == 1
    assert second.json()["failures"] == []
    assert [call.args[1] for call in run.call_args_list] == [1, 1, 4, 4]
    assert client.get("/api/intake/mobile-triage").json()["prefetch_failures"] == 1
    mock_paperless.get_document.assert_not_awaited()


def test_scheduled_prefetch_populates_mobile_queue_without_creating_links(
    client, mock_paperless, seed_actions
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(id=1, title="Invoice 4826")
    mock_paperless.list_documents.return_value = [_document(id=77, title="4826 Payment Receipt")]
    with patch.object(intake_review, "extract_explicit_references", new=AsyncMock(return_value=[])):
        response = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 1})

    assert response.status_code == 200
    assert response.json()["failures"] == []
    assert (
        client.get("/api/intake/mobile-triage").json()["related"][0]["candidate"]["document"]["id"]
        == 77
    )
    mock_paperless.update_document.assert_not_awaited()
    with get_triage_session() as db:
        assert db.query(DocumentRelationship).count() == 0


def test_relationship_prefetch_advances_inbox_cursor(client, mock_paperless, seed_actions):
    mock_paperless.list_document_page.side_effect = [
        PaperlessPage(results=(_document(id=42),), next_cursor="2", total_count=2),
        PaperlessPage(results=(_document(id=43),), next_cursor=None, total_count=2),
    ]
    with (
        patch.object(
            intake_review, "get_intake_relationship_candidates", new=AsyncMock(return_value={})
        ) as discover,
        patch.object(
            intake_review,
            "_check_single_document",
            new=AsyncMock(
                side_effect=lambda _, doc, **kw: {
                    "current_document": {"id": doc},
                    "matches": [],
                    "limited": False,
                }
            ),
        ),
    ):
        first = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 2})
        second = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 2})

    assert first.status_code == second.status_code == 200
    assert [call.args[1] for call in discover.call_args_list] == [1, 1, 42, 42, 1, 1, 43, 43]
    assert mock_paperless.list_document_page.await_args_list[1].kwargs["cursor"] == "2"
    assert not client.get("/api/intake/mobile-triage").json()["inbox_prefetch_failed"]


def test_prefetch_caches_bounded_duplicates_for_both_review_surfaces(
    client, mock_paperless, seed_actions
):
    mock_paperless.get_document.return_value = _document(id=1, title="Bill", checksum="same")
    mock_paperless.list_documents.return_value = [
        _document(id=77, title="Bill copy", checksum="same")
    ]
    with patch.object(
        intake_review, "get_intake_relationship_candidates", new=AsyncMock(return_value={})
    ):
        response = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 1})
    assert response.status_code == 200
    assert response.json()["failures"] == []
    assert mock_paperless.list_documents.await_args.kwargs["limit"] == 201
    cached = client.get("/api/intake/documents/1/duplicate-suggestions").json()
    assert cached["matches"][0]["reasons"] == ["Same document content"]
    mobile = client.get("/api/intake/mobile-triage").json()["related"]
    assert mobile[0]["candidate"]["duplicate_reasons"] == ["Same document content"]
    assert mobile[0]["candidate"]["recommendation"]["relationship_type"] == "possible_duplicate"
    mock_paperless.update_document.assert_not_awaited()
    with get_triage_session() as db:
        assert db.query(DocumentRelationship).count() == 0
    assert client.put("/api/intake/documents/1/relationship-dismissals/77").status_code == 200
    assert client.get("/api/intake/mobile-triage").json()["related"] == []


def test_duplicate_prefetch_failure_preserves_previous_snapshot_and_surfaces_failure(
    client, mock_paperless, seed_actions
):
    mock_paperless.get_document.return_value = _document(id=1, checksum="same")
    mock_paperless.list_documents.return_value = [_document(id=77, checksum="same")]
    with patch.object(
        intake_review, "get_intake_relationship_candidates", new=AsyncMock(return_value={})
    ):
        assert (
            client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).status_code
            == 200
        )
        with patch.object(
            intake_review,
            "_check_single_document",
            new=AsyncMock(side_effect=RuntimeError("unavailable")),
        ):
            result = client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).json()
    assert "duplicates: unavailable" in result["failures"][0]["stages"]
    cached = client.get("/api/intake/documents/1/duplicate-suggestions").json()
    assert cached["matches"] and cached["last_check_failed"]
    assert client.get("/api/intake/mobile-triage").json()["prefetch_failures"] == 1


def test_prefetch_marks_limited_results_and_merges_duplicate_with_related(
    client, mock_paperless, seed_actions
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(id=1, title="Invoice", checksum="same")
    mock_paperless.list_documents.return_value = [
        _document(id=77, title="Invoice", checksum="same"),
        *[_document(id=number, title=f"Other {number}") for number in range(1000, 1200)],
    ]
    with patch.object(intake_review, "extract_explicit_references", new=AsyncMock(return_value=[])):
        response = client.post("/api/intake/relationship-suggestions/prefetch", json={"limit": 1})
    assert response.status_code == 200
    assert response.json()["failures"] == []
    assert client.get("/api/intake/documents/1/duplicate-suggestions").json()["limited"] is True
    suggestions = client.get("/api/intake/mobile-triage").json()["related"]
    matching = [item for item in suggestions if item["candidate"]["document"]["id"] == 77]
    assert len(matching) == 1
    assert "Same document content" in matching[0]["candidate"]["duplicate_reasons"]
    assert matching[0]["limited"] is True


def test_duplicate_prefetch_rotates_candidates_and_reconciles_old_matches(
    client, mock_paperless, seed_actions
):
    mock_paperless.get_document.return_value = _document(id=1, title="Bill", checksum="same")
    documents = [
        _document(id=number, title=f"Other {number}", checksum="different")
        for number in range(2, 202)
    ] + [_document(id=202, title="Bill copy", checksum="same")]
    mock_paperless.list_documents.side_effect = lambda **kwargs: [
        document for document in documents if document["id"] >= (kwargs.get("id_after") or 0)
    ][: kwargs.get("limit")]
    with patch.object(
        intake_review, "get_intake_relationship_candidates", new=AsyncMock(return_value={})
    ):
        assert (
            client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).status_code
            == 200
        )
        first = client.get("/api/intake/documents/1/duplicate-suggestions").json()
        assert first["limited"] and first["matches"] == []
        assert (
            client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).status_code
            == 200
        )
        second = client.get("/api/intake/documents/1/duplicate-suggestions").json()
        assert not second["limited"]
        assert [match["document_id"] for match in second["matches"]] == [202]
        assert mock_paperless.list_documents.await_args.kwargs["id_after"] == 202
        documents[-1]["checksum"] = "changed"
        assert (
            client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).status_code
            == 200
        )
        assert client.get("/api/intake/documents/1/duplicate-suggestions").json()["matches"]
        assert (
            client.post(
                "/api/intake/relationship-suggestions/prefetch", json={"limit": 1}
            ).status_code
            == 200
        )
        assert client.get("/api/intake/documents/1/duplicate-suggestions").json()["matches"] == []


def test_reference_relationship_stage_does_not_repeat_quick_search(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    with patch(
        "doc_intelligence_hub.api.routers.intake_review.extract_explicit_references",
        new=AsyncMock(return_value=[]),
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=references")
    assert response.status_code == 200
    mock_paperless.get_document_content.assert_awaited_once_with(42)
    mock_paperless.list_documents.assert_not_awaited()


@pytest.mark.asyncio
async def test_relationship_check_cancels_work_when_client_disconnects():
    cancelled = asyncio.Event()

    async def work():
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.set()

    request = AsyncMock()
    request.is_disconnected.return_value = True
    with pytest.raises(asyncio.CancelledError):
        await intake_review._await_relationship_check(request, work())
    assert cancelled.is_set()


def test_dismissed_suggestions_are_symmetric_persistent_and_manual_search_can_find_them(
    client, mock_paperless
):
    mock_paperless.get_document.side_effect = lambda doc_id: _document(id=doc_id)
    mock_paperless.list_documents.return_value = [_document(id=77)]

    url = "/api/intake/documents/42/relationship-dismissals/77"
    assert client.put(url).status_code == 200
    assert client.put(url).status_code == 200
    assert client.get("/api/intake/documents/77/relationship-dismissals").json() == {
        "document_ids": [42],
        "related_only_document_ids": [],
        "payment_document_ids": [],
    }
    assert (
        client.get("/api/intake/documents/42/relationship-candidates?stage=quick").json()[
            "candidates"
        ]
        == []
    )
    assert (
        client.get("/api/intake/documents/42/relationship-candidates?q=77&search=true").json()[
            "candidates"
        ][0]["document"]["id"]
        == 77
    )
    assert client.delete("/api/intake/documents/77/relationship-dismissals/42").status_code == 200
    assert client.get("/api/intake/documents/42/relationship-dismissals").json() == {
        "document_ids": [],
        "related_only_document_ids": [],
        "payment_document_ids": [],
    }
    assert client.put("/api/intake/documents/42/relationship-dismissals/42").status_code == 400


def test_payment_dismissal_does_not_hide_related_suggestions(client, mock_paperless):
    mock_paperless.get_document.side_effect = lambda doc_id: _document(id=doc_id)
    mock_paperless.list_documents.return_value = [_document(id=77)]
    url = "/api/intake/documents/42/relationship-dismissals/77?scope=payment"
    assert client.put(url).status_code == 200
    assert client.get("/api/intake/documents/77/relationship-dismissals").json() == {
        "document_ids": [],
        "related_only_document_ids": [],
        "payment_document_ids": [42],
    }
    candidates = client.get("/api/intake/documents/42/relationship-candidates?stage=quick").json()
    assert candidates["candidates"][0]["document"]["id"] == 77
    assert client.put("/api/intake/documents/42/relationship-dismissals/77").status_code == 200
    assert client.delete(url).status_code == 200
    assert client.get("/api/intake/documents/42/relationship-dismissals").json() == {
        "document_ids": [77],
        "related_only_document_ids": [],
        "payment_document_ids": [],
    }


def test_scoped_bulk_dismissal_is_atomic_idempotent_and_undo_preserves_later_decisions(
    client, mock_paperless
):
    mock_paperless.get_document.side_effect = lambda doc_id: _document(id=doc_id)
    mock_paperless.list_documents.return_value = [_document(id=77), _document(id=78)]
    base = "/api/intake/documents/42"
    assert client.put(f"{base}/relationship-dismissals/77").status_code == 200
    body = {"operation_id": "bulk-related-123", "scope": "related", "document_ids": [77, 78]}
    response = client.post(f"{base}/relationship-dismissal-batches", json=body)
    assert response.status_code == 200
    assert response.json()["added_ids"] == [78]
    assert (
        client.post(f"{base}/relationship-dismissal-batches", json=body).json() == response.json()
    )
    assert (
        client.post(
            f"{base}/relationship-dismissal-batches", json={**body, "document_ids": [78]}
        ).status_code
        == 409
    )
    state = client.get(f"{base}/relationship-dismissals").json()
    assert state["document_ids"] == [77]
    assert state["related_only_document_ids"] == [78]
    assert state["payment_document_ids"] == []
    assert client.get(f"{base}/relationship-candidates?stage=quick").json()["candidates"] == []

    # A later broad decision is independent of the batch and survives its undo.
    assert client.put(f"{base}/relationship-dismissals/78").status_code == 200
    operation = f"{base}/relationship-dismissal-batches/bulk-related-123"
    assert client.delete(operation).json()["undone"] is True
    assert client.delete(operation).json()["undone"] is True
    assert client.get(operation).json()["undone"] is True
    state = client.get(f"{base}/relationship-dismissals").json()
    assert state["document_ids"] == [77, 78]
    assert state["related_only_document_ids"] == []


def test_payment_bulk_dismissal_does_not_hide_related_and_undo_preserves_existing(client):
    base = "/api/intake/documents/42"
    assert client.put(f"{base}/relationship-dismissals/77?scope=payment").status_code == 200
    body = {"operation_id": "bulk-payment-123", "scope": "payment", "document_ids": [77, 78]}
    result = client.post(f"{base}/relationship-dismissal-batches", json=body)
    assert result.status_code == 200
    assert result.json()["added_ids"] == [78]
    state = client.get(f"{base}/relationship-dismissals").json()
    assert state["document_ids"] == state["related_only_document_ids"] == []
    assert state["payment_document_ids"] == [77, 78]
    assert (
        client.delete(f"{base}/relationship-dismissal-batches/bulk-payment-123").status_code == 200
    )
    assert client.get(f"{base}/relationship-dismissals").json()["payment_document_ids"] == [77]


def test_relationship_search_filters_receipts_and_keeps_unknown_metadata(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"name": "Amount", "value": "82.45"}],
    )
    mock_paperless.list_documents.return_value = [
        _document(
            id=70,
            title="Receipt",
            created="2026-10-15",
            custom_fields=[{"name": "Amount", "value": "82.45"}],
        ),
        _document(
            id=71,
            title="Wrong amount",
            created="2026-10-15",
            custom_fields=[{"name": "Amount", "value": "90"}],
        ),
        _document(
            id=72,
            title="Too early",
            created="2026-10-10",
            custom_fields=[{"name": "Amount", "value": "82.45"}],
        ),
        _document(id=73, title="Missing amount", created="2026-10-15", custom_fields=[]),
    ]

    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"search": "true", "amount": "82.45", "created_after": "2026-10-14"},
    )

    assert response.status_code == 200
    candidates = response.json()["candidates"]
    assert {item["document"]["id"] for item in candidates} == {70, 73}
    matched = next(item for item in candidates if item["document"]["id"] == 70)
    assert "amount_match" in matched["recommendation"]["reason_codes"]
    assert "on_or_after_document_date" in matched["recommendation"]["reason_codes"]
    assert response.json()["search_defaults"]["amount"] == "82.45"
    mock_paperless.list_documents.assert_awaited_once_with(
        query=None, limit=201, created_after="2026-10-14"
    )


def test_relationship_search_scopes_paperless_to_series_and_selected_fields(client, mock_paperless):
    database = MagicMock()
    database.get_series.return_value = SimpleNamespace(document_ids=list(range(100, 301)))
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_documents.return_value = []
    with patch(
        "doc_intelligence_hub.api.routers.document_sources._database", return_value=database
    ):
        response = client.get(
            "/api/intake/documents/42/relationship-candidates",
            params={
                "search": "true",
                "series_id": "s1",
                "correspondent_id": 3,
                "document_type_id": 4,
                "created_after": "2026-01-01",
                "created_before": "2026-06-30",
            },
        )
    assert response.status_code == 200
    calls = mock_paperless.list_documents.await_args_list
    assert len(calls) == 2
    assert [len(call.kwargs["document_ids"]) for call in calls] == [200, 1]
    for call in calls:
        assert call.kwargs["correspondent_id"] == 3
        assert call.kwargs["document_type_id"] == 4
        assert call.kwargs["created_after"] == "2026-01-01"
        assert call.kwargs["created_before"] == "2026-06-30"


def test_relationship_search_rejects_reversed_date_range(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"search": "true", "created_after": "2026-06-01", "created_before": "2026-01-01"},
    )
    assert response.status_code == 400
    mock_paperless.list_documents.assert_not_awaited()


def test_relationship_search_pushes_known_amount_field_to_paperless(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_custom_fields.return_value = [
        {"id": 11, "name": "Document Amount", "data_type": "monetary"},
        {"id": 12, "name": "Notes", "data_type": "string"},
    ]
    mock_paperless.list_documents.return_value = []
    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"search": "true", "q": "utility", "amount": "82.45"},
    )
    assert response.status_code == 200
    amount_query = ["OR", [[11, "exact", "82.45"], [11, "isnull", True], [11, "exists", False]]]
    calls = mock_paperless.list_documents.await_args_list
    assert calls[0].kwargs["query"] == "utility"
    assert calls[0].kwargs["custom_field_query"] == amount_query
    assert calls[1].kwargs["custom_field_query"] == [
        "AND",
        [["OR", [[11, "icontains", "utility"], [12, "icontains", "utility"]]], amount_query],
    ]


def test_related_ranking_uses_series_payment_preference_without_excluding_matches(
    client, mock_paperless
):
    database = MagicMock()
    database.list_series.return_value = [
        SimpleNamespace(document_ids=[70], expected_payment_mode="not_applicable"),
        SimpleNamespace(document_ids=[73], expected_payment_mode="not_applicable"),
    ]
    mock_paperless.get_document.return_value = _document(title="Payment receipt")
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Account statement"),
        _document(id=71, title="Other statement"),
        _document(id=72, title="Other receipt"),
        _document(id=73, title="Invoice"),
        _document(id=74, title="Other invoice"),
    ]
    with patch(
        "doc_intelligence_hub.api.routers.document_sources._database", return_value=database
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert response.status_code == 200
    candidates = response.json()["candidates"]
    assert {item["document"]["id"] for item in candidates} == {70, 71, 72, 73, 74}
    by_id = {item["document"]["id"]: item for item in candidates}
    assert by_id[71]["related_evidence_rank"] > by_id[70]["related_evidence_rank"]
    assert "series_payment_not_applicable" in by_id[70]["recommendation"]["reason_codes"]
    assert by_id[74]["related_evidence_rank"] > by_id[73]["related_evidence_rank"]
    assert "series_payment_not_applicable" in by_id[73]["recommendation"]["reason_codes"]
    assert "series_payment_not_applicable" not in by_id[74]["recommendation"]["reason_codes"]
    assert "possible_receipt_statement" in by_id[71]["recommendation"]["reason_codes"]


def test_ocr_account_hint_requires_name_suffix_and_unambiguous_active_account():
    account = SimpleNamespace(
        id="a1",
        kind="accountStatementCandidate",
        active=True,
        account_name="Example Bank Sample Rewards",
        institution_name="Example Bank",
        account_last_four="4827",
    )
    duplicate = SimpleNamespace(**{**vars(account), "id": "a2"})
    assert intake_review._ocr_payment_account_hint("Sample Rewards (...4827)", [account]) == account
    assert intake_review._ocr_payment_account_hint("Sample Rewards (...9999)", [account]) is None
    assert intake_review._ocr_payment_account_hint("Other card (...4827)", [account]) is None
    assert (
        intake_review._ocr_payment_account_hint("Sample Rewards (...4827)", [account, duplicate])
        is None
    )


def test_related_ranking_does_not_count_equal_amounts_in_different_currencies(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": 11, "name": "Amount", "data_type": "monetary"},
        {"id": 12, "name": "Currency", "data_type": "string"},
    ]
    mock_paperless.get_document.return_value = _document(
        title="Payment receipt",
        custom_fields=[{"field": 11, "value": "50"}, {"field": 12, "value": "USD"}],
    )
    mock_paperless.list_documents.return_value = [
        _document(
            id=70,
            title="Invoice",
            custom_fields=[{"field": 11, "value": "50"}, {"field": 12, "value": "EUR"}],
        ),
    ]
    response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert response.status_code == 200
    reasons = response.json()["candidates"][0]["recommendation"]["reason_codes"]
    assert "currency_mismatch" in reasons
    assert "amount_match" not in reasons
    assert "amount_close" not in reasons


def test_ocr_account_hint_finds_reviewed_series_documents_without_creating_links(
    client, mock_paperless
):
    account = SimpleNamespace(
        id="a1",
        kind="accountStatementCandidate",
        active=True,
        account_name="Example Bank Sample Rewards",
        institution_name="Example Bank",
        account_last_four="4827",
    )
    series = SimpleNamespace(id="s1", document_ids=[70], expected_payment_mode=None)
    source_db = MagicMock()
    source_db.list_series.return_value = [series]
    source_db.get_external_relationship.return_value = SimpleNamespace(
        resolution="linked", series_ids=["s1"]
    )
    legacy_db = MagicMock()
    legacy_db.list_external_candidates.return_value = [account]
    mock_paperless.get_document.side_effect = lambda doc_id: (
        _document(id=42, title="Payment receipt")
        if doc_id == 42
        else _document(id=70, title="Card statement")
    )
    mock_paperless.get_document_content.return_value = "Sample Rewards (...4827)"
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(_document(id=70, title="Card statement"),),
        next_cursor=None,
        total_count=1,
    )
    with (
        patch(
            "doc_intelligence_hub.api.routers.document_sources._database", return_value=source_db
        ),
        patch(
            "doc_intelligence_hub.api.routers.document_sources._legacy_database",
            return_value=(legacy_db, "deployment"),
        ),
        patch.object(intake_review, "extract_explicit_references", new=AsyncMock(return_value=[])),
        patch.object(intake_review, "resolve_references", new=AsyncMock(return_value=[])),
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=references")
    assert response.status_code == 200
    body = response.json()
    assert body["ocr_account_hint"] == {"name": "Example Bank Sample Rewards", "last_four": "4827"}
    assert body["candidates"][0]["document"]["id"] == 70
    assert (
        "ocr_payment_account_series_match"
        in body["candidates"][0]["recommendation"]["reason_codes"]
    )
    with get_triage_session() as session:
        assert session.query(DocumentRelationship).count() == 0


def test_suggestions_rank_receipt_evidence_beyond_first_page(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        title="Invoice", custom_fields=[{"name": "Amount", "value": "82.45"}]
    )
    mock_paperless.list_documents.return_value = [
        *[
            _document(id=100 + index, title="Earlier statement", created="2026-09-01")
            for index in range(20)
        ],
        _document(
            id=500,
            title="Payment receipt",
            created="2026-10-15",
            custom_fields=[{"name": "Amount", "value": "82.45"}],
        ),
    ]

    response = client.get("/api/intake/documents/42/relationship-candidates")

    assert response.status_code == 200
    first = response.json()["candidates"][0]
    assert first["document"]["id"] == 500
    assert str(first["document"]["amount"]) == "82.45"
    assert {"amount_match", "on_or_after_document_date", "possible_payment_receipt"} <= set(
        first["recommendation"]["reason_codes"]
    )
    assert response.json()["results_truncated"] is True


@pytest.mark.parametrize(
    ("current_title", "candidate_title"),
    [("Invoice", "Payment receipt"), ("Payment receipt", "Invoice")],
)
def test_related_suggests_soft_invoice_receipt_evidence_without_auto_matching(
    client, mock_paperless, current_title, candidate_title
):
    intake_review._taxonomy_cache = None
    current = _document(
        title=current_title,
        created="2026-10-14",
        custom_fields=[{"name": "Amount", "value": "82.45"}],
    )
    candidate = _document(
        id=70,
        title=candidate_title,
        created="2026-10-20",
        custom_fields=[{"name": "Amount", "value": "84"}],
    )
    mock_paperless.get_document.return_value = current
    mock_paperless.list_documents.return_value = [candidate]

    response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")

    assert response.status_code == 200
    suggestion = response.json()["candidates"][0]
    assert suggestion["document"]["id"] == 70
    assert suggestion["recommendation"]["relationship_type"] == "supports"
    assert suggestion["recommendation"]["source_document_id"] == (
        42 if current_title == "Payment receipt" else 70
    )
    assert suggestion["recommendation"]["target_document_id"] == (
        70 if current_title == "Payment receipt" else 42
    )
    assert suggestion["recommendation"]["auto_create"] is False
    assert {
        "possible_payment_receipt",
        "correspondent_match",
        "amount_close",
    } <= set(suggestion["recommendation"]["reason_codes"])
    assert suggestion["payment_evidence_rank"] is not None
    with get_triage_session() as session:
        assert session.query(DocumentRelationship).count() == 0


def test_payment_suggestions_rank_evidence_and_keep_older_documents_searchable(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    invoice = _document(
        title="Invoice 4826",
        created="2025-12-10",
        custom_fields=[{"name": "Amount", "value": "82.45"}],
    )
    old = _document(id=70, title="Receipt 1234", created="2024-10-10", custom_fields=[])
    old_reference = _document(id=71, title="Receipt 4826", created="2024-10-10", custom_fields=[])
    near_amount = _document(
        id=72,
        title="Receipt",
        created="2025-12-20",
        custom_fields=[{"name": "Amount", "value": "82.45"}],
    )
    near = _document(id=73, title="Receipt", created="2025-12-20", custom_fields=[])
    undated = _document(id=74, title="Receipt", created=None, custom_fields=[])
    boundary = _document(id=75, title="Receipt", created="2025-09-11", custom_fields=[])
    recurring = _document(id=76, title="Earlier invoice", created="2024-01-01", custom_fields=[])
    over_boundary = _document(id=77, title="Receipt", created="2025-09-10", custom_fields=[])
    mock_paperless.get_document.return_value = invoice
    mock_paperless.list_documents.return_value = [
        old,
        near,
        undated,
        recurring,
        near_amount,
        old_reference,
        boundary,
        over_boundary,
    ]

    url = "/api/intake/documents/42/relationship-candidates"
    response = client.get(url, params={"stage": "quick", "purpose": "payment"})
    assert response.status_code == 200
    candidates = response.json()["candidates"]
    assert [item["document"]["id"] for item in candidates[:2]] == [72, 73]
    assert {item["document"]["id"] for item in candidates[2:]} == {74, 75}
    assert "amount_match" in candidates[0]["recommendation"]["reason_codes"]
    assert "document_date_near_invoice" in candidates[0]["recommendation"]["reason_codes"]
    assert candidates[-1]["recommendation"]["confidence"] <= 0.59

    with get_triage_session() as session:
        snapshot = (
            session.query(RelationshipSuggestionSnapshot)
            .filter_by(document_id=42, stage="quick")
            .one()
        )
        assert 70 not in {
            item["document"]["id"] for item in json.loads(snapshot.response_json)["candidates"]
        }
    related = client.get(url, params={"stage": "quick"}).json()["candidates"]
    assert 70 not in {item["document"]["id"] for item in related}
    assert 76 in {item["document"]["id"] for item in related}
    search = client.get(
        url, params={"search": "true", "q": "Receipt 1234", "purpose": "payment"}
    ).json()
    old_match = next(item for item in search["candidates"] if item["document"]["id"] == 70)
    assert old_match["recommendation"]["confidence"] <= 0.39
    assert "payment_date_far_before_invoice" in old_match["recommendation"]["reason_codes"]


@pytest.mark.parametrize(
    ("receipt_date", "visible", "confidence_cap", "reason"),
    [
        ("2026-03-02", True, None, None),
        ("2026-03-01", True, 0.59, "payment_date_before_invoice_over_30_days"),
        ("2026-01-01", True, 0.59, "payment_date_before_invoice_over_30_days"),
        ("2025-12-31", False, 0.39, "payment_date_far_before_invoice"),
    ],
)
@pytest.mark.parametrize("purpose", ["payment", "related", "invoice"])
def test_payment_document_date_rules_apply_to_suggestions_and_search(
    client, mock_paperless, receipt_date, visible, confidence_cap, reason, purpose
):
    intake_review._taxonomy_cache = None
    bill = _document(id=42, title="Invoice 4826", created="2026-04-01")
    receipt = _document(id=70, title="Receipt 4826", created=receipt_date)
    if purpose == "invoice":
        bill["id"], receipt["id"] = 70, 42
        mock_paperless.get_document.return_value = receipt
        mock_paperless.list_documents.return_value = [bill]
    else:
        mock_paperless.get_document.return_value = bill
        mock_paperless.list_documents.return_value = [receipt]

    url = "/api/intake/documents/42/relationship-candidates"
    suggested = client.get(url, params={"stage": "quick", "purpose": purpose}).json()["candidates"]
    assert bool(suggested) is visible
    searched = client.get(
        url, params={"search": "true", "q": "4826", "purpose": purpose}
    ).json()["candidates"]
    assert len(searched) == 1
    recommendation = searched[0]["recommendation"]
    if confidence_cap is not None:
        assert recommendation["confidence"] <= confidence_cap
        assert reason in recommendation["reason_codes"]
    else:
        assert "payment_date_before_invoice_over_30_days" not in recommendation["reason_codes"]
        assert "payment_date_far_before_invoice" not in recommendation["reason_codes"]


def test_older_payment_document_ranks_below_a_nearby_matching_document(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        title="Invoice 4826", created="2026-04-01"
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Receipt 4826", created="2026-02-01"),
        _document(id=71, title="Receipt 4826", created="2026-04-02"),
    ]
    candidates = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"stage": "quick", "purpose": "payment"},
    ).json()["candidates"]
    assert [item["document"]["id"] for item in candidates] == [71, 70]
    assert candidates[1]["payment_evidence_rank"] < candidates[0]["payment_evidence_rank"]
    assert candidates[1]["recommendation"]["confidence"] <= 0.59


@pytest.mark.parametrize("type_name", ["Receipt", "Check - Paid"])
def test_old_payment_documents_for_statements_remain_manually_searchable(
    client, mock_paperless, type_name
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_document_types.return_value = [
        {"id": 2, "name": "Statement"},
        {"id": 3, "name": type_name},
    ]
    mock_paperless.get_document.return_value = _document(
        title="Card statement", document_type=2, created="2026-04-01"
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, title=type_name, document_type=3, created="2025-01-01")
    ]
    url = "/api/intake/documents/42/relationship-candidates"
    assert not client.get(
        url, params={"stage": "quick", "purpose": "payment"}
    ).json()["candidates"]
    results = client.get(
        url, params={"search": "true", "q": type_name, "purpose": "payment"}
    ).json()["candidates"]
    assert results[0]["recommendation"]["confidence"] <= 0.39
    assert "payment_date_far_before_invoice" in results[0]["recommendation"]["reason_codes"]


def test_old_receipt_is_flagged_when_searching_from_receipt_to_statement(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        title="Receipt", created="2025-01-01"
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Card statement", created="2026-04-01")
    ]
    url = "/api/intake/documents/42/relationship-candidates"
    assert not client.get(url, params={"stage": "quick"}).json()["candidates"]
    results = client.get(url, params={"search": "true", "q": "statement"}).json()["candidates"]
    assert results[0]["recommendation"]["confidence"] <= 0.39
    assert "payment_date_far_before_invoice" in results[0]["recommendation"]["reason_codes"]


def test_payment_suggestions_rank_before_result_limit(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(title="Invoice", created="2025-12-10")
    mock_paperless.list_documents.return_value = [
        *[_document(id=100 + n, title="Receipt", created="2025-11-01") for n in range(20)],
        _document(id=200, title="Receipt", created="2025-12-17"),
    ]
    response = client.get(
        "/api/intake/documents/42/relationship-candidates?stage=quick&purpose=payment&limit=1"
    )
    assert [item["document"]["id"] for item in response.json()["candidates"]] == [200]
    assert response.json()["results_truncated"] is True


def test_payment_suggestions_keep_receipts_when_invoice_date_is_missing(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(title="Invoice", created=None)
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Receipt", created="2020-01-01")
    ]
    response = client.get(
        "/api/intake/documents/42/relationship-candidates?stage=quick&purpose=payment"
    )
    assert [item["document"]["id"] for item in response.json()["candidates"]] == [70]


def test_payment_suggestions_rank_paid_checks_and_exclude_received_checks(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.list_document_types.return_value = [
        {"id": 2, "name": "Bill"},
        {"id": 3, "name": "Check - Paid"},
        {"id": 4, "name": "Check - Received"},
    ]
    mock_paperless.get_document.return_value = _document(
        title="Invoice",
        created="2026-10-01",
        custom_fields=[{"name": "Amount", "value": "82.45"}],
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, document_type=3, created="2026-10-20", custom_fields=[]),
        _document(
            id=71,
            document_type=3,
            created="2026-10-10",
            custom_fields=[{"name": "Amount", "value": "82.45"}],
        ),
        _document(
            id=72,
            document_type=4,
            title="Payment receipt",
            created="2026-10-10",
            custom_fields=[{"name": "Amount", "value": "82.45"}],
        ),
    ]
    response = client.get(
        "/api/intake/documents/42/relationship-candidates?stage=quick&purpose=payment"
    )
    assert response.status_code == 200
    candidates = response.json()["candidates"]
    assert [item["document"]["id"] for item in candidates] == [71, 70]
    assert {"possible_paid_check", "paid_check_correspondent_match", "amount_match"} <= set(
        candidates[0]["recommendation"]["reason_codes"]
    )
    assert candidates[0]["recommendation"]["auto_create"] is False
    searched = client.get(
        "/api/intake/documents/42/relationship-candidates?search=true&purpose=payment"
    )
    assert 72 not in {item["document"]["id"] for item in searched.json()["candidates"]}


def test_related_suggestions_prefer_nearby_dates_without_excluding_older_records(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(title="Invoice", created="2025-12-10")
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Invoice", created="2022-01-01"),
        _document(id=71, title="Invoice", created="2025-11-16"),
    ]
    response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert [item["document"]["id"] for item in response.json()["candidates"]] == [71, 70]


@pytest.mark.parametrize("receipt_is_current", [False, True])
def test_related_payment_timing_uses_document_and_due_dates(
    client, mock_paperless, receipt_is_current
):
    intake_review._taxonomy_cache = None
    bill = _document(
        id=70 if receipt_is_current else 42,
        title="Card statement",
        document_type=1,
        created="2026-10-01",
        custom_fields=[{"name": "Document Due Date", "value": "2026-10-25"}],
    )
    after = _document(id=42 if receipt_is_current else 71, title="Receipt", created="2026-10-24")
    before = _document(id=72, title="Receipt", created="2026-09-24")
    if receipt_is_current:
        mock_paperless.get_document.return_value = after
        mock_paperless.list_documents.return_value = [bill]
    else:
        mock_paperless.get_document.return_value = bill
        mock_paperless.list_documents.return_value = [before, after]

    candidates = client.get("/api/intake/documents/42/relationship-candidates?stage=quick").json()[
        "candidates"
    ]
    matched = candidates[0]
    assert matched["document"]["id"] == (70 if receipt_is_current else 71)
    assert {"receipt_after_document_date", "receipt_near_due_date"} <= set(
        matched["recommendation"]["reason_codes"]
    )
    if not receipt_is_current:
        assert candidates[1]["document"]["id"] == 72
        assert "receipt_before_document_date" in candidates[1]["recommendation"]["reason_codes"]


@pytest.mark.parametrize("receipt_is_current", [False, True])
def test_related_suggestions_use_recorded_partial_coverage_without_recording_payment(
    client, mock_paperless, receipt_is_current
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
        {"id": 11, "name": "Currency", "data_type": "string"},
    ]

    def fields(amount, currency="USD"):
        return [{"field": 10, "value": amount}, {"field": 11, "value": currency}]

    bill_id = 70 if receipt_is_current else 42
    bill = _document(
        id=bill_id,
        title="Card statement",
        document_type=1,
        created="2026-10-01",
        custom_fields=fields("1000"),
    )
    remainder = _document(
        id=42 if receipt_is_current else 71,
        title="Payment receipt",
        created="2026-10-20",
        custom_fields=fields("975"),
    )
    full = _document(
        id=72,
        title="Payment receipt",
        created="2026-10-20",
        custom_fields=fields("1000"),
    )
    minimum = _document(
        id=73,
        title="Payment receipt",
        created="2026-10-20",
        custom_fields=fields("25"),
    )
    with get_action_session() as session:
        session.add_all(
            [
                Obligation(id="card-obligation", expected_amount_minor=100000, currency="USD"),
                Action(
                    document_id=bill_id,
                    document_title="Card statement",
                    action_type="PAY",
                    title="Pay card",
                    status="pending",
                    obligation_id="card-obligation",
                ),
                PaymentEvidence(
                    id="minimum-payment",
                    source_system="tyrion_bill_match",
                    connector_ref="card",
                    evidence_ref="minimum",
                    transaction_ref="transaction-minimum",
                    kind="posted_transaction",
                    amount_minor=2500,
                    currency="USD",
                    source_state="posted",
                    match_state="matched",
                    payment_status="paid",
                    source_generation="g1",
                    source_as_of=datetime(2026, 10, 10),
                    active=True,
                    payload_digest="digest",
                ),
                ObligationPaymentEdge(
                    id="minimum-edge",
                    obligation_id="card-obligation",
                    evidence_id="minimum-payment",
                    state="active",
                    manual_precedence=True,
                ),
            ]
        )
        session.commit()
    mock_paperless.get_document.return_value = remainder if receipt_is_current else bill
    mock_paperless.list_documents.return_value = (
        [bill] if receipt_is_current else [full, remainder, minimum]
    )
    response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert response.status_code == 200
    candidates = response.json()["candidates"]
    matched = candidates[0]
    assert matched["document"]["id"] == (70 if receipt_is_current else 71)
    assert "matches_recorded_payment_remainder" in matched["recommendation"]["reason_codes"]
    if not receipt_is_current:
        by_id = {candidate["document"]["id"]: candidate for candidate in candidates}
        assert (
            "matches_recorded_payment_remainder" not in by_id[72]["recommendation"]["reason_codes"]
        )
        assert "possible_partial_payment" in by_id[73]["recommendation"]["reason_codes"]
    with get_action_session() as session:
        assert session.query(Action).filter_by(document_id=bill_id).one().status == "pending"
        assert session.query(ObligationPaymentEdge).count() == 1


def test_recorded_coverage_rejects_pending_and_conflicting_posted_evidence(client):
    with get_action_session() as session:
        session.add_all(
            [
                Obligation(id="ambiguous", expected_amount_minor=10000, currency="USD"),
                Action(
                    document_id=42,
                    document_title="Bill",
                    action_type="PAY",
                    title="Pay bill",
                    status="pending",
                    obligation_id="ambiguous",
                ),
                PaymentEvidence(
                    id="pending",
                    source_system="tyrion_bill_match",
                    connector_ref="card",
                    evidence_ref="pending",
                    transaction_ref="pending-tx",
                    kind="pending_transaction",
                    amount_minor=2500,
                    currency="USD",
                    source_state="pending",
                    match_state="matched",
                    payment_status="pending",
                    source_generation="g1",
                    source_as_of=datetime(2026, 1, 1),
                    active=True,
                    payload_digest="digest",
                ),
                ObligationPaymentEdge(
                    id="pending-edge",
                    obligation_id="ambiguous",
                    evidence_id="pending",
                    state="active",
                    manual_precedence=True,
                ),
            ]
        )
        session.commit()
    assert intake_review._recorded_coverage_by_document({42}) == {}
    with get_action_session() as session:
        evidence = session.query(PaymentEvidence).filter_by(id="pending").one()
        evidence.payment_status = "paid"
        evidence.match_state = "conflict"
        session.commit()
    assert intake_review._recorded_coverage_by_document({42}) == {}
    with get_action_session() as session:
        evidence = session.query(PaymentEvidence).filter_by(id="pending").one()
        evidence.match_state = "matched"
        evidence.currency = "EUR"
        session.commit()
    assert intake_review._recorded_coverage_by_document({42}) == {}
    with get_action_session() as session:
        evidence = session.query(PaymentEvidence).filter_by(id="pending").one()
        evidence.currency = "USD"
        edge = session.query(ObligationPaymentEdge).filter_by(id="pending-edge").one()
        edge.manual_precedence = False
        session.commit()
    assert intake_review._recorded_coverage_by_document({42}) == {}
    with get_action_session() as session:
        edge = session.query(ObligationPaymentEdge).filter_by(id="pending-edge").one()
        edge.manual_precedence = True
        session.commit()
    assert intake_review._recorded_coverage_by_document({42})[42]["recorded_amount"] == 25
    with get_action_session() as session:
        session.add_all(
            [
                Obligation(id="other-obligation", expected_amount_minor=10000, currency="USD"),
                Action(
                    document_id=42,
                    document_title="Bill",
                    action_type="PAY",
                    title="Other bill",
                    status="pending",
                    obligation_id="other-obligation",
                ),
            ]
        )
        session.commit()
    assert intake_review._recorded_coverage_by_document({42}) == {}


@pytest.mark.parametrize(
    ("bill_amount", "receipt_currency", "should_match"),
    [("1000", "USD", True), ("1000", "EUR", False), ("1000", None, False), ("1100", "USD", False)],
)
def test_recorded_remainder_requires_agreeing_amount_and_currency(
    client, mock_paperless, bill_amount, receipt_currency, should_match
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
        {"id": 11, "name": "Currency", "data_type": "string"},
    ]
    mock_paperless.get_document.return_value = _document(
        title="Invoice",
        custom_fields=[
            {"field": 10, "value": bill_amount},
            {"field": 11, "value": "USD"},
        ],
    )
    mock_paperless.list_documents.return_value = [
        _document(
            id=70,
            title="Payment receipt",
            custom_fields=[
                {"field": 10, "value": "975"},
                {"field": 11, "value": receipt_currency},
            ],
        )
    ]
    with patch.object(
        intake_review,
        "_recorded_coverage_by_document",
        return_value={
            42: {
                "expected_amount": 1000,
                "recorded_amount": 25,
                "currency": "USD",
                "covers_total": False,
            }
        },
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    reasons = response.json()["candidates"][0]["recommendation"]["reason_codes"]
    assert ("matches_recorded_payment_remainder" in reasons) is should_match


def test_unavailable_recorded_coverage_is_reported_without_hiding_suggestions(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_documents.return_value = [_document(id=70, title="Receipt")]
    with patch.object(
        intake_review, "_recorded_coverage_by_document", side_effect=OSError("database unavailable")
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")
    assert response.status_code == 200
    assert response.json()["payment_coverage_unavailable"] is True
    assert response.json()["candidates"][0]["document"]["id"] == 70


def test_due_date_before_bill_does_not_influence_related_ranking(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        title="Invoice",
        created="2026-10-10",
        custom_fields=[{"name": "Document Due Date", "value": "2026-10-01"}],
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Payment receipt", created="2026-10-11")
    ]
    candidate = client.get("/api/intake/documents/42/relationship-candidates?stage=quick").json()[
        "candidates"
    ][0]
    assert "receipt_after_document_date" in candidate["recommendation"]["reason_codes"]
    assert "receipt_near_due_date" not in candidate["recommendation"]["reason_codes"]


def test_due_date_signal_works_without_a_document_date(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        title="Invoice",
        created=None,
        custom_fields=[{"name": "Document Due Date", "value": "2026-10-25"}],
    )
    mock_paperless.list_documents.return_value = [
        _document(id=70, title="Payment receipt", created="2026-10-24")
    ]
    candidate = client.get("/api/intake/documents/42/relationship-candidates?stage=quick").json()[
        "candidates"
    ][0]
    assert "receipt_near_due_date" in candidate["recommendation"]["reason_codes"]
    assert "receipt_after_document_date" not in candidate["recommendation"]["reason_codes"]


@pytest.mark.parametrize("purpose", ["related", "payment"])
def test_suggests_unrecorded_payment_pairs_only_with_matching_context(
    client, mock_paperless, purpose
):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
        {"id": 11, "name": "Currency", "data_type": "string"},
    ]

    def fields(amount, currency):
        return [{"field": 10, "value": amount}, {"field": 11, "value": currency}]

    mock_paperless.get_document.return_value = _document(
        title="Card statement",
        document_type=1,
        created="2026-10-01",
        custom_fields=fields("1000", "USD"),
    )
    mock_paperless.list_documents.return_value = [
        _document(
            id=70,
            title="Minimum payment receipt",
            created="2026-10-20",
            custom_fields=fields("25", "USD"),
        ),
        _document(
            id=71,
            title="Manual payment receipt",
            created="2026-10-21",
            custom_fields=fields("975", "USD"),
        ),
        _document(
            id=72,
            title="Full payment receipt",
            created="2026-10-21",
            custom_fields=fields("1000", "USD"),
        ),
        _document(
            id=73,
            title="Other currency receipt",
            created="2026-10-21",
            custom_fields=fields("975", "EUR"),
        ),
        _document(
            id=74, title="Early receipt", created="2026-09-30", custom_fields=fields("975", "USD")
        ),
        _document(
            id=75,
            title="Different correspondent receipt",
            correspondent=2,
            created="2026-10-21",
            custom_fields=fields("975", "USD"),
        ),
    ]
    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"stage": "quick", "purpose": purpose},
    )
    assert response.status_code == 200
    candidates = {item["document"]["id"]: item for item in response.json()["candidates"]}
    assert candidates[70]["partial_payment_partner_ids"] == [71]
    assert candidates[71]["partial_payment_partner_ids"] == [70]
    assert "possible_combined_partial_payments" in candidates[70]["recommendation"]["reason_codes"]
    assert 72 in candidates
    for candidate_id in (72, 73, 74, 75):
        assert not candidates[candidate_id].get("partial_payment_partner_ids")
    with get_triage_session() as session:
        assert session.query(DocumentRelationship).count() == 0


def test_relationship_search_looks_up_id_and_trusted_url_without_applying_filters(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.side_effect = lambda doc_id: _document(
        id=doc_id, title=f"Document {doc_id}"
    )
    mock_paperless.list_documents.return_value = []
    for query in ("77", "https://paperless.browser.test/documents/77/details"):
        response = client.get(
            "/api/intake/documents/42/relationship-candidates",
            params={"q": query, "search": "true", "amount": "99"},
        )
        assert response.status_code == 200
        assert response.json()["candidates"][0]["document"]["id"] == 77
    mock_paperless.list_documents.assert_any_await(query="77", limit=201)
    mock_paperless.get_document.assert_any_await(77)

    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"q": "https://untrusted.example/documents/77/details", "search": "true"},
    )
    assert response.status_code == 400


def test_numeric_related_search_includes_full_text_and_custom_field_matches(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.list_document_types.return_value = [{"id": 2, "name": "Check - Paid"}]
    mock_paperless.list_custom_fields.return_value = [
        {"id": 13, "name": "Check Number", "data_type": "integer"},
        {"id": 14, "name": "Notes", "data_type": "string"},
    ]
    mock_paperless.get_document.return_value = _document()
    check = _document(id=11943, title="Brochu Bros", custom_fields=[{"field": 13, "value": 1978}])

    async def lookup(**kwargs):
        if "custom_field_query" in kwargs:
            assert kwargs["custom_field_query"] == [
                "OR",
                [[13, "exact", 1978], [14, "icontains", "1978"]],
            ]
            return [check]
        if kwargs.get("query") == "1978":
            return [_document(id=55, title="Check 1978")]
        return []

    mock_paperless.list_documents.side_effect = lookup
    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"q": "1978", "search": "true"},
    )
    assert response.status_code == 200
    candidates = response.json()["candidates"]
    assert {candidate["document"]["id"] for candidate in candidates} == {55, 11943}
    assert all("check_number_match" in c["recommendation"]["reason_codes"] for c in candidates)


def test_numeric_search_handles_missing_id_and_batches_custom_fields(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.list_custom_fields.return_value = [
        {"id": field_id, "name": f"Field {field_id}", "data_type": "string"}
        for field_id in range(1, 23)
    ]
    request = httpx.Request("GET", "http://paperless.test/api/documents/1978/")
    missing = httpx.HTTPStatusError(
        "Not found", request=request, response=httpx.Response(404, request=request)
    )

    def get_document(doc_id):
        if doc_id == 42:
            return _document()
        raise missing

    mock_paperless.get_document.side_effect = get_document
    mock_paperless.list_documents.return_value = []

    response = client.get(
        "/api/intake/documents/42/relationship-candidates",
        params={"q": "1978", "search": "true"},
    )
    assert response.status_code == 200
    custom_queries = [
        call.kwargs["custom_field_query"]
        for call in mock_paperless.list_documents.await_args_list
        if "custom_field_query" in call.kwargs
    ]
    assert [len(query[1]) for query in custom_queries] == [20, 2]


def test_relationship_search_reports_bounded_scan(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_documents.return_value = [
        _document(id=1000 + index) for index in range(201)
    ]
    response = client.get("/api/intake/documents/42/relationship-candidates?search=true")
    assert response.status_code == 200
    assert response.json()["scan_truncated"] is True
    assert response.json()["results_truncated"] is True


def test_suggestions_are_only_fetched_on_explicit_refresh(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    mock_paperless.get_document_ai_suggestions.return_value = {}

    first = client.get("/api/intake/documents/42/suggestions")
    assert first.json()["has_snapshot"] is False
    assert first.json()["suggestions"] == []
    detail = client.get("/api/intake/documents/42")
    assert detail.json()["suggestions"] == []
    assert detail.json()["suggestions_cached"] is False
    mock_paperless.get_document_suggestions.assert_not_awaited()
    mock_paperless.get_document_ai_suggestions.assert_not_awaited()

    refreshed = client.get("/api/intake/documents/42/suggestions?refresh=true")
    second = client.get("/api/intake/documents/42/suggestions")

    assert refreshed.status_code == 200
    assert refreshed.json()["has_snapshot"] is True
    assert refreshed.json()["cached"] is False
    assert second.status_code == 200
    assert second.json()["cached"] is True
    assert second.json()["stale"] is False
    assert second.json()["suggestions"] == refreshed.json()["suggestions"]
    mock_paperless.get_document_suggestions.assert_awaited_once_with(42)
    mock_paperless.get_document_ai_suggestions.assert_awaited_once_with(42)


@pytest.mark.parametrize("reason", ["expired", "revision", "unavailable"])
def test_cached_suggestions_are_reused_without_retry(client, mock_paperless, reason):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    if reason == "unavailable":
        mock_paperless.get_document_ai_suggestions.side_effect = RuntimeError("unavailable")
    else:
        mock_paperless.get_document_ai_suggestions.return_value = {}
    client.get("/api/intake/documents/42/suggestions?refresh=true")
    if reason == "revision":
        mock_paperless.get_document.return_value = _document(modified="new-revision")
    if reason == "expired":
        db = get_action_session()
        try:
            snapshot = db.get(IntakeSuggestionSnapshot, 42)
            states = {name: dict(state) for name, state in snapshot.source_states.items()}
            for state in states.values():
                state["fetched_at"] = (
                    datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=7)
                ).isoformat()
            snapshot.source_states = states
            db.commit()
        finally:
            db.close()
    mock_paperless.get_document_suggestions.reset_mock()
    mock_paperless.get_document_ai_suggestions.reset_mock()

    response = client.get("/api/intake/documents/42/suggestions")
    detail = client.get("/api/intake/documents/42")

    assert response.json()["cached"] is True
    assert response.json()["stale"] is True
    assert response.json()["suggestions"][0]["name"] == "Aetna"
    assert detail.json()["suggestions_cached"] is True
    mock_paperless.get_document_suggestions.assert_not_awaited()
    mock_paperless.get_document_ai_suggestions.assert_not_awaited()

    client.get("/api/intake/documents/42/suggestions?refresh=true")
    mock_paperless.get_document_suggestions.assert_awaited_once_with(42)
    mock_paperless.get_document_ai_suggestions.assert_awaited_once_with(42)


def test_source_checks_are_independent_and_preserve_dismissals(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    mock_paperless.get_document_ai_suggestions.return_value = {"title": "AI title"}
    url = "/api/intake/documents/42/suggestions"
    client.post(
        "/api/intake/documents/42/suggestion-dismissals", json={"add": ['["title","AI title"]']}
    )

    ml = client.get(f"{url}?refresh=true&source=ml&if_stale=true").json()
    assert [item["source"] for item in ml["suggestions"]] == ["paperless_ml"]
    mock_paperless.get_document_ai_suggestions.assert_not_awaited()
    client.get(f"{url}?refresh=true&source=ml&if_stale=true")
    mock_paperless.get_document_suggestions.assert_awaited_once()

    ai = client.get(f"{url}?refresh=true&source=ai").json()
    assert {item["source"] for item in ai["suggestions"]} == {"paperless_ml", "paperless_ai"}
    assert ai["dismissed_suggestions"] == ['["title","AI title"]']
    assert not ai["suggestion_sources"]["paperless_ml"]["stale"]
    mock_paperless.update_document.assert_not_awaited()

    mock_paperless.get_document_ai_suggestions.side_effect = RuntimeError("AI unavailable")
    failed = client.get(f"{url}?refresh=true&source=ai").json()
    assert failed["suggestion_sources"]["paperless_ai"]["available"] is False
    assert {item["source"] for item in failed["suggestions"]} == {"paperless_ml", "paperless_ai"}
    assert failed["dismissed_suggestions"] == ai["dismissed_suggestions"]


def test_suggestion_acceptance_metrics_only_log_saved_selections(caplog):
    selections = [
        intake_review.IntakeSuggestionSelection(
            source="paperless_ml", key='["title","Private title"]'
        ),
        intake_review.IntakeSuggestionSelection(source="paperless_ai", key='["tags",5]'),
        intake_review.IntakeSuggestionSelection(source="paperless_ai", key='["tags",6]'),
        intake_review.IntakeSuggestionSelection(source="paperless_ai", key='[[],"bad"]'),
    ]
    with caplog.at_level("INFO", logger=intake_review.__name__):
        intake_review._log_saved_suggestion_selections(
            selections, {"title": "Private title", "tags": [5, 6]}, {"tags": [6]}
        )
    messages = [record.message for record in caplog.records]
    assert len(messages) == 2
    assert "source=paperless_ml field=title" in messages[0]
    assert "source=paperless_ai field=tags" in messages[1]
    assert all("Private title" not in message for message in messages)


def test_source_freshness_is_independent_after_revision_change(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    mock_paperless.get_document_ai_suggestions.return_value = {"title": "AI title"}
    url = "/api/intake/documents/42/suggestions"
    client.get(f"{url}?refresh=true")
    mock_paperless.get_document.return_value = _document(modified="new-revision")
    result = client.get(f"{url}?refresh=true&source=ml&if_stale=true").json()
    assert result["suggestion_sources"]["paperless_ml"]["stale"] is False
    assert result["suggestion_sources"]["paperless_ai"]["stale"] is True
    assert mock_paperless.get_document_ai_suggestions.await_count == 1


def test_automatic_ml_failure_is_backed_off_but_manual_retry_is_allowed(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.side_effect = RuntimeError("unavailable")
    url = "/api/intake/documents/42/suggestions"
    first = client.get(f"{url}?refresh=true&source=ml&if_stale=true").json()
    assert first["suggestion_sources"]["paperless_ml"]["available"] is False
    client.get(f"{url}?refresh=true&source=ml&if_stale=true")
    mock_paperless.get_document_suggestions.assert_awaited_once()
    mock_paperless.get_document_suggestions.side_effect = None
    mock_paperless.get_document_suggestions.return_value = {}
    retried = client.get(f"{url}?refresh=true&source=ml").json()
    assert retried["suggestion_sources"]["paperless_ml"]["available"] is True
    assert mock_paperless.get_document_suggestions.await_count == 2


@pytest.mark.asyncio
async def test_slow_ai_does_not_block_or_overwrite_deduplicated_ml(client, mock_paperless):
    entered = asyncio.Event()
    release = asyncio.Event()

    async def slow_ai(_document_id):
        entered.set()
        await release.wait()
        return {"title": "AI title"}

    mock_paperless.get_document_ai_suggestions.side_effect = slow_ai
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    taxonomies = await intake_review._load_taxonomies(mock_paperless)
    document = _document()
    ai_task = asyncio.create_task(
        intake_review._suggestions_for_document(
            mock_paperless, document, taxonomies, force=True, source="ai"
        )
    )
    await entered.wait()
    try:
        ml_results = await asyncio.wait_for(
            asyncio.gather(
                *(
                    intake_review._suggestions_for_document(
                        mock_paperless, document, taxonomies, force=True, source="ml", if_stale=True
                    )
                    for _ in range(2)
                )
            ),
            timeout=2,
        )
        assert any(item["source"] == "paperless_ml" for item in ml_results[0][0])
        mock_paperless.get_document_suggestions.assert_awaited_once()
    finally:
        release.set()
        await ai_task
    saved, states, _, _ = await intake_review._suggestions_for_document(
        mock_paperless, document, taxonomies
    )
    assert {item["source"] for item in saved} == {"paperless_ml", "paperless_ai"}
    assert states["paperless_ml"]["available"] and states["paperless_ai"]["available"]


@pytest.mark.asyncio
async def test_concurrent_explicit_ml_requests_share_one_check(client, mock_paperless):
    entered = asyncio.Event()
    release = asyncio.Event()

    async def slow_ml(_document_id):
        entered.set()
        await release.wait()
        return {"correspondents": [2]}

    mock_paperless.get_document_suggestions.side_effect = slow_ml
    taxonomies = await intake_review._load_taxonomies(mock_paperless)
    first = asyncio.create_task(
        intake_review._suggestions_for_document(
            mock_paperless, _document(), taxonomies, force=True, source="ml"
        )
    )
    await entered.wait()
    second = asyncio.create_task(
        intake_review._suggestions_for_document(
            mock_paperless, _document(), taxonomies, force=True, source="ml"
        )
    )
    await asyncio.sleep(0)
    release.set()
    await asyncio.gather(first, second)
    mock_paperless.get_document_suggestions.assert_awaited_once()


def test_cached_suggestions_hide_values_already_applied(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.get_document_suggestions.return_value = {"correspondents": [2]}
    mock_paperless.get_document_ai_suggestions.return_value = {
        "suggested_title": "New title",
    }
    client.get("/api/intake/documents/42/suggestions?refresh=true")
    mock_paperless.get_document.return_value = _document(
        correspondent=2, title="New title", modified="new-revision"
    )

    response = client.get("/api/intake/documents/42/suggestions")

    assert response.json()["stale"] is True
    assert response.json()["suggestions"] == []
    mock_paperless.get_document_suggestions.assert_awaited_once()


def test_queue_resolves_names_and_includes_action_state(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay utility bill", "amount": 84.2},
    )
    mock_paperless.resolve_tag_ids.return_value = [1]
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(_document(),),
        next_cursor=None,
        total_count=1,
    )

    response = client.get("/api/intake/documents?queue_filter=actions")

    assert response.status_code == 200
    item = response.json()["documents"][0]
    assert item["correspondent_name"] == "UnitedHealth"
    assert item["document_type_name"] == "Bill"
    assert item["thumbnail_url"].endswith("/42/thumb")
    assert item["pending_action_count"] == 1
    mock_paperless.list_document_page.assert_any_await(
        page_size=100,
        cursor=None,
        scope_params={
            "tags__id__in": "1",
            "ordering": "-id",
            "id__in": "42",
        },
    )
    assert mock_paperless.list_document_page.await_count == 3


def test_core_hides_operational_fields_and_exposes_editable_document_fields(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        custom_fields=[
            {"field": 9, "value": "A-123"},
            {"field": 10, "value": "84.20"},
            {"field": 11, "value": "pending"},
            {"field": 12, "value": "INV-2026-1042"},
        ]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
        {"id": 11, "name": "Action Status", "data_type": "string"},
        {"id": 12, "name": "Invoice Number", "data_type": "string"},
    ]

    response = client.get("/api/intake/documents/42/core")

    assert response.status_code == 200
    fields = response.json()["document"]["review_fields"]
    assert [(field["name"], field["field_key"], field["editable"]) for field in fields] == [
        ("Account Identifier", "account_identifier", True),
        ("Document Amount", "document_amount", True),
        ("Invoice Number", "invoice_number", True),
    ]
    assert fields[0]["value"] == "A-123"
    assert fields[0]["audit"] is False


def test_core_recovers_exact_account_identifier_from_document_text(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "ending XYZ9"}]
    )
    mock_paperless.get_document_content.return_value = (
        "Customer Account\nAccount Number DEMOACCOUNTXYZ9\nStatement Date 09/11/2026"
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
    ]

    response = client.get("/api/intake/documents/42/core")

    assert response.status_code == 200
    field = response.json()["document"]["review_fields"][0]
    assert field == {
        "field": 9,
        "field_key": "account_identifier",
        "name": "Account Identifier",
        "value": "DEMOACCOUNTXYZ9",
        "stored_value": "ending XYZ9",
        "identifier_class": "provider_account",
        "recovered_from_document": True,
        "data_type": "string",
        "editable": True,
        "audit": False,
    }
    mock_paperless.get_document_content.assert_awaited_once_with(42)


def test_core_keeps_masked_identifier_when_document_has_no_matching_exact_value(
    client, mock_paperless
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "ending XYZ9"}]
    )
    mock_paperless.get_document_content.return_value = "Account Number OTHER1234"
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
    ]

    response = client.get("/api/intake/documents/42/core")

    assert response.status_code == 200
    field = response.json()["document"]["review_fields"][0]
    assert field["value"] == "ending XYZ9"
    assert "stored_value" not in field
    assert "identifier_class" not in field
    assert "recovered_from_document" not in field


def test_core_exposes_unset_editable_document_fields(client, mock_paperless):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document(custom_fields=[])
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
        {"id": 11, "name": "Document Due Date", "data_type": "date"},
        {"id": 12, "name": "Action Status", "data_type": "string"},
        {"id": 13, "name": "Household Note", "data_type": "string"},
        {"id": 14, "name": "Invoice Number", "data_type": "string"},
        {"id": 15, "name": "Patient Name", "data_type": "string"},
        {"id": 16, "name": "Claim Number", "data_type": "string"},
    ]

    response = client.get("/api/intake/documents/42/core")

    assert response.status_code == 200
    fields = response.json()["document"]["review_fields"]
    assert [(field["name"], field["value"], field["editable"]) for field in fields] == [
        ("Account Identifier", None, True),
        ("Document Amount", None, True),
        ("Document Due Date", None, True),
        ("Household Note", None, True),
        ("Invoice Number", None, True),
        ("Patient Name", None, True),
        ("Claim Number", None, True),
    ]


@pytest.mark.parametrize("refresh_suggestions", [True, False])
def test_refresh_returns_updated_document_metadata(
    client, mock_paperless, monkeypatch, refresh_suggestions
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.side_effect = [
        _document(),
        _document(
            modified="2026-10-17T08:00:00Z",
            custom_fields=[
                {"field": 9, "value": "A-123"},
                {"field": 10, "value": 520.0},
            ],
        ),
    ]
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "monetary"},
    ]
    monkeypatch.setattr(
        intake_review,
        "run_pipeline",
        AsyncMock(return_value={"status": "completed"}),
    )
    suggestions = AsyncMock(return_value=([], {}, False, False))
    monkeypatch.setattr(
        intake_review,
        "_suggestions_for_document",
        suggestions,
    )
    monkeypatch.setattr(
        intake_review,
        "_action_and_quality_payload",
        lambda document_id: {
            "actions": [],
            "analysis": {"available": True},
            "ocr_quality": {
                "quality_score": None,
                "quality_band": "unknown",
                "poor_quality": False,
            },
        },
    )

    response = client.post(
        "/api/intake/documents/42/refresh",
        params={
            "expected_modified": "2026-10-16T12:00:00Z",
            "refresh_suggestions": refresh_suggestions,
        },
    )

    assert response.status_code == 200
    refreshed = response.json()["core"]["document"]
    assert refreshed["modified"] == "2026-10-17T08:00:00Z"
    assert refreshed["review_fields"][1]["name"] == "Document Amount"
    assert refreshed["review_fields"][1]["value"] == 520.0
    if refresh_suggestions:
        suggestions.assert_awaited_once()
        assert response.json()["suggestions"] == []
    else:
        suggestions.assert_not_awaited()
        assert "suggestions" not in response.json()


def test_save_rejects_external_edit_conflict(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(modified="2026-10-17T09:00:00Z")

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Updated title"},
            "disposition": "save",
        },
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "source_revision_conflict"
    mock_paperless.update_document.assert_not_awaited()


def test_save_rebases_unrelated_revision_change(client, mock_paperless, monkeypatch):
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    mock_paperless.get_document.return_value = _document(
        modified="2026-10-17T09:00:00Z",
        custom_fields=[{"field": 9, "value": "A-123"}, {"field": 20, "value": "analysis"}],
    )

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Updated title"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42, {"title": "Updated title"}, expected_modified="2026-10-17T09:00:00Z"
    )


def test_consecutive_saves_after_background_update(client, mock_paperless, monkeypatch):
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    document = _document()

    async def get_document(_document_id):
        return dict(document)

    async def update_document(_document_id, patch, *, expected_modified):
        assert expected_modified == document["modified"]
        document.update(
            patch, modified=f"revision-{len(mock_paperless.update_document.await_args_list)}"
        )
        return dict(document)

    mock_paperless.get_document.side_effect = get_document
    mock_paperless.update_document.side_effect = update_document
    first = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": document["modified"],
            "metadata": {"title": "First edit"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )
    assert first.status_code == 200
    loaded_revision = first.json()["document"]["modified"]
    document.update(modified="background-revision", custom_fields=[{"field": 9, "value": "new"}])
    second = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": loaded_revision,
            "metadata": {"storage_path": 2},
            "base_metadata": {"storage_path": 1},
            "disposition": "save",
        },
    )
    assert second.status_code == 200
    assert document["title"] == "First edit"
    assert document["storage_path"] == 2
    assert document["custom_fields"] == [{"field": 9, "value": "new"}]


@pytest.mark.parametrize(
    ("metadata", "base_metadata", "disposition"),
    [
        ({"title": "Updated title", "storage_path": 2}, {"title": "Utility bill"}, "save"),
        ({}, {}, "save"),
        ({"title": "Updated title"}, {"title": "Utility bill"}, "file_only"),
    ],
)
def test_save_does_not_rebase_without_complete_baseline_or_for_filing(
    client, mock_paperless, metadata, base_metadata, disposition
):
    mock_paperless.get_document.return_value = _document(modified="2026-10-17T09:00:00Z")
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": metadata,
            "base_metadata": base_metadata,
            "disposition": disposition,
        },
    )
    assert response.status_code == 409
    mock_paperless.update_document.assert_not_awaited()


def test_save_rebases_custom_field_without_overwriting_other_fields(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        modified="2026-10-17T09:00:00Z",
        custom_fields=[{"field": 9, "value": "new background value"}, {"field": 10, "value": 80.0}],
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Other", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "float"},
    ]
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 10, "value": 84.2}]},
            "base_metadata": {"custom_fields": [{"field": 10, "value": 80.0}]},
            "disposition": "save",
        },
    )
    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {
            "custom_fields": [
                {"field": 9, "value": "new background value"},
                {"field": 10, "value": 84.2},
            ]
        },
        expected_modified="2026-10-17T09:00:00Z",
    )


def test_save_rejects_rebase_when_edited_custom_field_changed(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        modified="2026-10-17T09:00:00Z",
        custom_fields=[{"field": 10, "value": 90.0}],
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Document Amount", "data_type": "float"},
    ]
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 10, "value": 84.2}]},
            "base_metadata": {"custom_fields": [{"field": 10, "value": 80.0}]},
            "disposition": "save",
        },
    )
    assert response.status_code == 409
    assert response.json()["error"]["conflicts"][0]["field"] == "custom_fields.10"
    mock_paperless.update_document.assert_not_awaited()


def test_rebased_save_rechecks_revision_before_patch(client, mock_paperless):
    current = _document(modified="revision-2")
    raced = _document(title="External title", modified="revision-3")
    mock_paperless.get_document.return_value = current
    mock_paperless.update_document.side_effect = PaperlessRevisionConflict(
        expected_modified="revision-2",
        current_document=raced,
    )
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "revision-1",
            "metadata": {"title": "OWL title"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )
    assert response.status_code == 409
    assert response.json()["error"]["current_modified"] == "revision-3"
    assert response.json()["error"]["conflicts"][0]["paperless_value"] == "External title"
    mock_paperless.update_document.assert_awaited_once_with(
        42, {"title": "OWL title"}, expected_modified="revision-2"
    )


def test_save_conflict_reports_field_level_values_without_logging_them(
    client, mock_paperless, caplog
):
    caplog.set_level("INFO")
    mock_paperless.get_document.return_value = _document(
        title="Paperless title",
        modified="2026-10-17T09:00:00Z",
    )

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "OWL private title"},
            "base_metadata": {"title": "Loaded private title"},
            "disposition": "save",
            "initiated_by": "owl-web:test",
        },
    )

    assert response.status_code == 409
    detail = response.json()["error"]
    assert detail["conflicts"] == [
        {
            "field": "title",
            "label": "Title",
            "loaded_value": "Loaded private title",
            "paperless_value": "Paperless title",
            "owl_value": "OWL private title",
        }
    ]
    assert "initiator=owl-web:test" in caplog.text
    assert "Loaded private title" not in caplog.text
    assert "Paperless title" not in caplog.text
    assert "OWL private title" not in caplog.text


def test_save_treats_matching_newer_value_as_idempotent_replay(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        title="Updated utility bill",
        modified="2026-10-17T09:00:00Z",
    )

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Updated utility bill"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    assert response.json()["idempotent_replay"] is True
    mock_paperless.update_document.assert_not_awaited()


def test_save_rechecks_revision_immediately_before_patch(client, mock_paperless):
    initial = _document()
    raced = _document(title="External title", modified="2026-10-17T09:00:00Z")
    mock_paperless.get_document.return_value = initial
    mock_paperless.update_document.side_effect = PaperlessRevisionConflict(
        expected_modified=initial["modified"],
        current_document=raced,
    )

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": initial["modified"],
            "metadata": {"title": "OWL title"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )

    assert response.status_code == 409
    assert response.json()["error"]["current_modified"] == raced["modified"]
    assert response.json()["error"]["conflicts"][0]["paperless_value"] == "External title"


def test_save_surfaces_post_write_reanalysis_failure_as_warning(
    client, mock_paperless, monkeypatch
):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_tags.side_effect = RuntimeError("taxonomy unavailable")
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Updated utility bill"},
            "base_metadata": {"title": "Utility bill"},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    assert response.json()["warnings"][0]["code"] == "reanalysis_not_scheduled"
    mock_paperless.update_document.assert_awaited_once()


def test_save_queues_targeted_reanalysis_for_material_metadata_change(
    client, mock_paperless, monkeypatch
):
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    mock_paperless.get_document.return_value = _document()

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Updated utility bill"},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    assert response.json()["reanalysis"]["status"] == "pending"
    assert response.json()["reanalysis"]["reason"] == "metadata_changed"


def test_save_refreshes_all_action_snapshots_without_changing_action_decisions(
    client, mock_paperless, monkeypatch
):
    from doc_intelligence_hub.modules.action_queue.database import Action, get_session

    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document()
    db = get_session()
    try:
        db.add_all(
            [
                Action(
                    document_id=42,
                    document_title="Old title",
                    title=title,
                    action_type="PAY",
                    urgency="LOW",
                    status="pending",
                    amount=99,
                )
                for title in ("First action", "Second action")
            ]
        )
        db.commit()
    finally:
        db.close()

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Clean title", "correspondent": 2, "created": "2025-01-08"},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    assert response.json()["warnings"] == []
    db = get_session()
    try:
        actions = db.query(Action).filter_by(document_id=42).order_by(Action.id).all()
        assert [action.document_title for action in actions] == ["Clean title", "Clean title"]
        assert [action.correspondent for action in actions] == ["Aetna", "Aetna"]
        assert all(action.document_date.isoformat() == "2025-01-08" for action in actions)
        assert [action.title for action in actions] == ["First action", "Second action"]
        assert all(action.amount == 99 and action.status == "pending" for action in actions)
    finally:
        db.close()


def test_save_reports_action_snapshot_refresh_failure(client, mock_paperless, monkeypatch):
    intake_review._taxonomy_cache = None
    mock_paperless.get_document.return_value = _document()
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    monkeypatch.setattr(
        intake_review,
        "_refresh_document_action_metadata",
        lambda *_args: (_ for _ in ()).throw(RuntimeError("database unavailable")),
    )
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Clean title"},
            "disposition": "save",
        },
    )
    assert response.status_code == 200
    assert any(w["code"] == "action_metadata_refresh_failed" for w in response.json()["warnings"])


def test_save_does_not_reanalyze_for_storage_path_only(client, mock_paperless, monkeypatch):
    monkeypatch.setattr(intake_review, "spawn_debounced_reanalysis", lambda **_kwargs: None)
    mock_paperless.get_document.return_value = _document()

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"storage_path": 2},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    assert response.json()["reanalysis"] is None


def test_file_only_removes_inbox_without_resolving_actions(client, mock_paperless):
    settings_response = client.put(
        "/api/queue/settings",
        json={"scan_mode": "tags", "monitor_tags": ["Medical"]},
    )
    assert settings_response.status_code == 200
    mock_paperless.get_document.return_value = _document()

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Filed utility bill", "tags": [1, 2]},
            "disposition": "file_only",
        },
    )

    assert response.status_code == 200
    assert response.json()["filed"] is True
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {"title": "Filed utility bill", "tags": [2]},
        expected_modified="2026-10-16T12:00:00Z",
    )
    mock_paperless.resolve_tag_ids.assert_awaited_once_with(["Inbox"])
    assert client.get("/api/queue/settings").json()["monitor_tags"] == ["Medical"]


def test_file_only_reports_missing_inbox_tag_without_saving(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.resolve_tag_ids.return_value = []

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Filed utility bill"},
            "disposition": "file_only",
        },
    )

    assert response.status_code == 503
    assert response.json()["error"]["code"] == "paperless_inbox_tag_missing"
    mock_paperless.update_document.assert_not_awaited()


def test_save_merges_editable_custom_fields(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[
            {"field": 9, "value": "A-123"},
            {"field": 10, "value": 80.0},
        ]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "float"},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 10, "value": 84.2}]},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {
            "custom_fields": [
                {"field": 9, "value": "A-123"},
                {"field": 10, "value": 84.2},
            ]
        },
        expected_modified="2026-10-16T12:00:00Z",
    )


def test_save_ordinary_custom_fields_preserves_unrelated_values(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "keep"}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Household Note", "data_type": "string"},
        {"id": 20, "name": "Verified", "data_type": "boolean"},
        {"id": 21, "name": "Tax year", "data_type": "integer"},
    ]
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {
                "custom_fields": [{"field": 20, "value": False}, {"field": 21, "value": 2026}]
            },
            "disposition": "save",
        },
    )
    assert response.status_code == 200
    assert mock_paperless.update_document.await_args.args[1]["custom_fields"] == [
        {"field": 9, "value": "keep"},
        {"field": 20, "value": False},
        {"field": 21, "value": 2026},
    ]


def test_ordinary_select_only_accepts_configured_option_ids(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(custom_fields=[])
    mock_paperless.list_custom_fields.return_value = [
        {
            "id": 20,
            "name": "Priority",
            "data_type": "select",
            "extra_data": {
                "select_options": [{"id": 7, "label": "High"}, {"id": "low", "label": "Low"}]
            },
        }
    ]
    payload = {
        "expected_modified": "2026-10-16T12:00:00Z",
        "metadata": {"custom_fields": [{"field": 20, "value": 7}]},
        "disposition": "save",
    }
    response = client.put("/api/intake/documents/42", json=payload)
    assert response.status_code == 200
    assert mock_paperless.update_document.await_args.args[1]["custom_fields"] == [
        {"field": 20, "value": 7}
    ]
    mock_paperless.update_document.reset_mock()
    payload["metadata"]["custom_fields"][0]["value"] = "7"
    response = client.put("/api/intake/documents/42", json=payload)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_custom_field_value"
    mock_paperless.update_document.assert_not_awaited()


def test_ordinary_document_links_are_validated_and_preserved(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 20, "value": [7]}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 20, "name": "Supporting links", "data_type": "documentlink"}
    ]
    payload = {
        "expected_modified": "2026-10-16T12:00:00Z",
        "metadata": {"custom_fields": [{"field": 20, "value": [7, 12]}]},
        "disposition": "save",
    }
    response = client.put("/api/intake/documents/42", json=payload)
    assert response.status_code == 200
    assert mock_paperless.update_document.await_args.args[1]["custom_fields"] == [
        {"field": 20, "value": [7, 12]}
    ]
    mock_paperless.update_document.reset_mock()
    payload["metadata"]["custom_fields"][0]["value"] = [7, 7]
    response = client.put("/api/intake/documents/42", json=payload)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_custom_field_value"
    mock_paperless.update_document.assert_not_awaited()


@pytest.mark.parametrize(
    ("name", "field_type", "value", "code"),
    [
        ("Action Status", "string", "done", "custom_field_not_editable"),
        ("Household Choice", "select", "anything", "custom_field_not_editable"),
        ("Tax year", "integer", "not a number", "invalid_custom_field_value"),
        ("Verified", "boolean", "false", "invalid_custom_field_value"),
        ("Document Due Date", "date", "not a date", "invalid_custom_field_value"),
    ],
)
def test_save_rejects_protected_or_invalid_custom_fields(
    client, mock_paperless, name, field_type, value, code
):
    mock_paperless.get_document.return_value = _document()
    mock_paperless.list_custom_fields.return_value = [
        {"id": 99, "name": name, "data_type": field_type}
    ]
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 99, "value": value}]},
            "disposition": "save",
        },
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == code
    mock_paperless.update_document.assert_not_awaited()


def test_save_updates_invoice_number(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 12, "value": "INV-WRONG"}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 12, "name": "Invoice Number", "data_type": "string"},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {
                "custom_fields": [{"field": 12, "value": "INV-2026-1042"}],
            },
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {"custom_fields": [{"field": 12, "value": "INV-2026-1042"}]},
        expected_modified="2026-10-16T12:00:00Z",
    )


@pytest.mark.parametrize(
    ("name", "field_type", "value"),
    [
        ("Patient Name", "string", "Jane Doe"),
        ("Provider Name", "string", "City Medical"),
        ("Claim Number", "string", "CLM-2026-1042"),
        ("Date of Service", "date", "2026-10-16"),
        ("Patient Responsibility", "monetary", "84.20"),
    ],
)
def test_save_updates_durable_medical_fields(client, mock_paperless, name, field_type, value):
    mock_paperless.get_document.return_value = _document(custom_fields=[])
    mock_paperless.list_custom_fields.return_value = [
        {"id": 99, "name": name, "data_type": field_type},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 99, "value": value}]},
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {"custom_fields": [{"field": 99, "value": value}]},
        expected_modified="2026-10-16T12:00:00Z",
    )


@pytest.mark.parametrize("value", ["ACCT-2025-8675309", "12345-678901-2", "7"])
def test_save_updates_exact_classified_account_identifier(client, mock_paperless, value):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "ending 2025"}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {
                "custom_fields": [
                    {
                        "field": 9,
                        "value": value,
                        "identifier_class": "service_account",
                    }
                ]
            },
            "disposition": "save",
        },
    )

    assert response.status_code == 200
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {"custom_fields": [{"field": 9, "value": value}]},
        expected_modified="2026-10-16T12:00:00Z",
    )


def test_file_only_clears_account_identifier(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "ACCT-2025-8675309"}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {
                "tags": [1, 2],
                "custom_fields": [{"field": 9, "value": None}],
            },
            "disposition": "file_only",
        },
    )

    assert response.status_code == 200
    assert response.json()["filed"] is True
    mock_paperless.update_document.assert_awaited_once_with(
        42,
        {
            "tags": [2],
            "custom_fields": [{"field": 9, "value": None}],
        },
        expected_modified="2026-10-16T12:00:00Z",
    )


def test_save_requires_account_identifier_class(client, mock_paperless):
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 9, "value": "ending 2025"}]
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
    ]

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"custom_fields": [{"field": 9, "value": "ACCT-2025-8675309"}]},
            "disposition": "save",
        },
    )

    assert response.status_code == 422
    assert response.json()["error"]["code"] == "account_identifier_class_required"
    mock_paperless.update_document.assert_not_awaited()


def test_confirm_and_file_checks_action_revision_before_paperless_write(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()
    created = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay utility bill", "amount": 84.2},
    ).json()
    mock_paperless.update_document.reset_mock()

    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Filed utility bill"},
            "disposition": "confirm_and_file",
            "action_versions": {str(created["id"]): created["version"] + 1},
        },
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "action_version_conflict"
    mock_paperless.update_document.assert_not_awaited()


def test_confirm_and_file_accepts_proposal_without_completing_it(
    client, mock_paperless, monkeypatch
):
    from doc_intelligence_hub.modules.action_queue.database import Action, get_session

    mock_paperless.get_document.return_value = _document()
    resolved = []
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.triage.database.resolve_queue_item",
        lambda item_id, decision: resolved.append((item_id, decision)) or True,
    )
    db = get_session()
    action = Action(
        document_id=42,
        document_title="Utility bill",
        action_type="PAY",
        title="Pay bill",
        amount=84.2,
        status="pending",
        origin="analysis_proposal",
        action_confirmed=False,
        action_ready=False,
        review_state="needs_review",
        review_item_id="review-42",
        version=1,
    )
    db.add(action)
    db.commit()
    action_id = action.id
    db.close()
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {"title": "Filed utility bill", "tags": [1, 2]},
            "disposition": "confirm_and_file",
            "action_versions": {str(action_id): 1},
        },
    )
    assert response.status_code == 200, response.text
    db = get_session()
    action = db.get(Action, action_id)
    assert action.is_confirmed and action.status == "pending"
    assert action.action_ready and action.version > 1
    db.close()
    assert resolved == [("review-42", "confirm")]


def test_taxonomy_creation_prevents_case_insensitive_duplicates(client, mock_paperless):
    response = client.post("/api/intake/taxonomies/tag", json={"name": " inbox "})

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "taxonomy_duplicate"
    mock_paperless.create_tag.assert_not_awaited()


def test_user_action_can_be_created_and_deleted(client, mock_paperless):
    mock_paperless.get_document.return_value = _document()

    created = client.post(
        "/api/intake/documents/42/actions",
        json={
            "action_type": "PAY",
            "title": "Pay utility bill",
            "summary": "Use the household checking account.",
            "payee_or_owner": "Utility Co",
            "amount": 84.2,
            "due_date": "2026-10-25",
            "reference": "Account 4821",
        },
    )

    assert created.status_code == 200
    action = created.json()
    assert action["origin"] == "user"
    assert action["summary"] == "Use the household checking account."
    assert action["payee_or_owner"] == "Utility Co"
    assert action["history"][0]["event_type"] == "created"

    deleted = client.delete(f"/api/intake/actions/{action['id']}")
    assert deleted.status_code == 204


def test_user_pay_action_requires_amount(client, mock_paperless):
    response = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay utility bill"},
    )

    assert response.status_code == 422
    mock_paperless.get_document.assert_awaited_once_with(42)


def test_manual_pay_defaults_and_matching_are_available_without_analysis(
    client, mock_paperless, monkeypatch
):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    mock_paperless.list_custom_fields.return_value = [
        {"id": 11, "name": "Document Amount", "data_type": "monetary"},
        {"id": 12, "name": "Document Due Date", "data_type": "date"},
    ]
    mock_paperless.get_document.return_value = _document(
        custom_fields=[{"field": 11, "value": "175.25"}, {"field": 12, "value": "2026-10-25"}]
    )
    created = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay bill"},
    )
    assert created.status_code == 200, created.text
    action = created.json()
    assert action["amount"] == action["document_amount"] == 175.25
    assert action["due_date"] == "2026-10-25"
    assert action["payee_or_owner"] == "UnitedHealth"
    assert action["obligation_id"]
    check = client.get(f"/api/payment-reconciliation/v2/actions/{action['id']}")
    assert check.status_code == 200, check.text
    second = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Second payment"},
    )
    assert second.status_code == 422
    second = client.post(
        "/api/intake/documents/42/actions",
        json={
            "action_type": "PAY",
            "title": "Second payment",
            "amount": 30,
            "item_identifier": "TEST-B",
        },
    ).json()
    assert second["obligation_id"] != action["obligation_id"]
    assert second["amount"] == 30
    assert second["document_amount"] == 175.25
    assert second["due_date"] is None
    assert second["item_identifier"] == "TEST-B"
    assert client.get("/api/queue/actions").status_code == 200
    listed = client.get("/api/intake/documents/42/actions").json()["actions"]
    assert len(listed) == 2
    mock_paperless.update_document.assert_not_awaited()


def test_manual_payment_correction_is_local_and_supports_an_account_id(
    client, mock_paperless, monkeypatch
):
    monkeypatch.setattr(client.app.state.hub_settings, "write_to_paperless", False)
    mock_paperless.get_document.return_value = _document()
    action = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay bill", "amount": 100, "currency": "USD"},
    ).json()
    changed = client.patch(
        f"/api/queue/actions/{action['id']}",
        json={"version": action["version"], "amount": 125, "item_identifier": "TEST-A"},
    )
    assert changed.status_code == 200, changed.text
    assert changed.json()["amount"] == 125
    assert changed.json()["document_amount"] == action["document_amount"]
    assert changed.json()["item_identifier"] == "TEST-A"
    with get_action_session() as db:
        obligation = db.get(Obligation, changed.json()["obligation_id"])
        assert obligation.expected_amount_minor == 12500
        assert obligation.currency == "USD"
    cleared = client.patch(
        f"/api/queue/actions/{action['id']}",
        json={"version": changed.json()["version"], "currency": None},
    )
    assert cleared.status_code == 200, cleared.text
    with get_action_session() as db:
        obligation = db.get(Obligation, cleared.json()["obligation_id"])
        assert obligation.currency is None
    mock_paperless.update_document.assert_not_awaited()


def test_action_suggestion_dismissal_is_versioned_and_new_evidence_remains_reviewable(
    client, mock_paperless
):
    from doc_intelligence_hub.modules.action_queue.action_values import propose_action_value

    mock_paperless.get_document.return_value = _document()
    action = client.post(
        "/api/intake/documents/42/actions",
        json={"action_type": "PAY", "title": "Pay bill", "amount": 100},
    ).json()
    with get_action_session() as db:
        stored = db.get(Action, action["id"])
        propose_action_value(stored, "amount", 120, source="analysis", reason="Page states 120.")
        db.commit()
    url = f"/api/queue/actions/{action['id']}"
    suggested = client.get(url).json()
    suggestion_id = suggested["field_suggestions"][0]["id"]
    assert (
        client.patch(
            url, json={"version": suggested["version"] + 1, "dismiss_suggestion_id": suggestion_id}
        ).status_code
        == 409
    )
    dismissed = client.patch(
        url, json={"version": suggested["version"], "dismiss_suggestion_id": suggestion_id}
    )
    assert dismissed.status_code == 200, dismissed.text
    assert dismissed.json()["amount"] == 100
    assert dismissed.json()["field_suggestions"] == []
    with get_action_session() as db:
        stored = db.get(Action, action["id"])
        propose_action_value(stored, "amount", 120, source="analysis", reason="Page states 120.")
        db.commit()
    assert client.get(url).json()["field_suggestions"] == []
    with get_action_session() as db:
        stored = db.get(Action, action["id"])
        propose_action_value(
            stored, "amount", 130, source="analysis", reason="New page states 130."
        )
        db.commit()
    newer = client.get(url).json()
    assert newer["field_suggestions"][0]["value"] == 130
    assert client.patch(url, json={"dismiss_suggestion_id": suggestion_id}).status_code == 409
    accepted = client.patch(url, json={"amount": 130, "version": newer["version"]})
    assert accepted.status_code == 200, accepted.text
    assert accepted.json()["field_suggestions"] == []


def test_invoice_candidates_treat_unclassified_document_as_payment_proof(client, mock_paperless):
    intake_review._taxonomy_cache = None
    proof = _document(title="Bank screenshot")
    bill = _document(id=77, title="Utility bill")
    receipt = _document(id=78, title="Payment receipt")
    mock_paperless.get_document.return_value = proof
    mock_paperless.list_documents.return_value = [proof, bill, receipt]
    url = "/api/intake/documents/42/relationship-candidates?purpose=invoice"

    for suffix in ("&stage=quick", "&search=true&q=bill"):
        candidates = {
            item["document"]["id"]: item for item in client.get(url + suffix).json()["candidates"]
        }
        recommendation = candidates[77]["recommendation"]
        assert recommendation["source_document_id"] == 42
        assert recommendation["target_document_id"] == 77
        assert recommendation["relationship_type"] == "supports"
        assert candidates[77]["pay_actions"] == []
        assert (78 in candidates) is ("search" in suffix)
