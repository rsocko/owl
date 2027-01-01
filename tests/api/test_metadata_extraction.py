import asyncio
from unittest.mock import AsyncMock

import pytest

from doc_intelligence_hub.api.routers import metadata_extraction
from doc_intelligence_hub.core.paperless.client import PaperlessPage
from doc_intelligence_hub.modules.action_queue.database import Action, get_session
from doc_intelligence_hub.modules.triage.database import create_extraction_correction


def _document(document_id: int, *, fields=None):
    return {
        "id": document_id,
        "title": f"Invoice {document_id}",
        "correspondent": 7,
        "created": "2026-01-01",
        "modified": "2026-01-02T00:00:00Z",
        "content": "Invoice number: INV-2026-42",
        "custom_fields": fields or [],
    }


def test_metadata_extraction_preview_and_run_are_action_queue_independent(
    client, mock_paperless, monkeypatch
):
    mock_paperless.get_document.side_effect = lambda document_id: _document(document_id)
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=(_document(1),), next_cursor=None, total_count=1
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    gateway = AsyncMock(
        return_value={
            "fields": {
                "invoice_number": {
                    "value": "INV-2026-42",
                    "confidence": 98,
                    "evidence": "Invoice number: INV-2026-42",
                }
            }
        }
    )
    monkeypatch.setattr(metadata_extraction, "chat_json", gateway)
    session = get_session()
    try:
        before = session.query(Action).count()
    finally:
        session.close()

    preview = client.post(
        "/api/metadata-extraction/preview",
        json={"correspondent_id": 7},
    )
    assert preview.status_code == 200
    assert preview.json()["documents"][0]["id"] == 1

    response = client.post(
        "/api/metadata-extraction/run",
        json={"correspondent_id": 7, "document_ids": [1]},
    )
    assert response.status_code == 200
    result = response.json()["results"][0]
    assert result["fields"][0]["field_name"] == "invoice_number"
    assert result["fields"][0]["value"] == "INV-2026-42"
    assert "source_content_sha256" not in result
    assert "actions" not in gateway.await_args.args[0]
    assert "Never classify" in gateway.await_args.kwargs["system"]
    assert client.get("/api/metadata-extraction/1").json()["status"] == "succeeded"
    session = get_session()
    try:
        assert session.query(Action).count() == before
    finally:
        session.close()


@pytest.mark.parametrize(
    ("title", "content", "value", "evidence", "expected"),
    [
        (
            "Credit Card Statement",
            "New Balance: $1,234.56\nMinimum Payment Due: $40.00",
            40,
            "Minimum Payment Due: $40.00",
            False,
        ),
        (
            "Credit Card Statement",
            "New Balance: $1,234.56\nMinimum Payment Due: $40.00",
            1234.56,
            "New Balance: $1,234.56",
            True,
        ),
        (
            "Monthly statement",
            "New Balance: $1,234.56\nMinimum Payment Due: $40.00",
            40,
            "Minimum Payment Due: $40.00",
            False,
        ),
        (
            "Credit Card Statement",
            "Minimum Payment Due: $40.00",
            40,
            "Minimum Payment Due: $40.00",
            False,
        ),
        (
            "Credit Card Statement",
            "New Balance: $100.00\nStatement Balance: $200.00",
            100,
            "New Balance: $100.00",
            False,
        ),
        ("Invoice", "Amount due: $40.00", 40, "Amount due: $40.00", True),
        ("Invoice", "Amount due: $40.00\nPay by credit card", 40, "Amount due: $40.00", True),
    ],
)
def test_credit_card_document_amount_requires_labeled_statement_balance(
    monkeypatch, title, content, value, evidence, expected
):
    gateway = AsyncMock(
        return_value={
            "fields": {
                "document_amount": {
                    "value": value,
                    "confidence": 95,
                    "evidence": evidence,
                }
            }
        }
    )
    monkeypatch.setattr(metadata_extraction, "chat_json", gateway)
    result = asyncio.run(
        metadata_extraction._extract_document(
            {
                "id": 1,
                "title": title,
                "content": content,
            }
        )
    )
    amounts = [field for field in result["fields"] if field["field_name"] == "document_amount"]
    assert bool(amounts) is expected
    assert "not the minimum payment due" in gateway.await_args.args[0]


def test_metadata_extraction_records_latest_failure(client, mock_paperless, monkeypatch):
    mock_paperless.get_document.side_effect = lambda document_id: _document(document_id)
    mock_paperless.list_custom_fields.return_value = []
    monkeypatch.setattr(metadata_extraction, "chat_json", AsyncMock(return_value=None))

    response = client.post(
        "/api/metadata-extraction/run",
        json={"document_ids": [1]},
    )

    assert response.status_code == 200
    assert response.json()["failures"][0]["document_id"] == 1
    status = client.get("/api/metadata-extraction/1").json()
    assert status["status"] == "failed"
    assert status["attempted_at"]
    assert status["completed_at"]


def test_apply_saves_reviewed_value_and_skips_existing_metadata(
    client, mock_paperless, monkeypatch
):
    mock_paperless.get_document.side_effect = lambda document_id: _document(document_id)
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(
            return_value={
                "fields": {
                    "invoice_number": {
                        "value": "INV-2026-42",
                        "confidence": 98,
                        "evidence": "Invoice number: INV-2026-42",
                    }
                }
            }
        ),
    )
    client.post("/api/metadata-extraction/run", json={"document_ids": [1]})

    response = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 1,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )

    assert response.status_code == 200
    assert response.json()["results"][0]["status"] == "saved"
    assert response.json()["results"][0]["saved_to_owl"] is True
    assert response.json()["results"][0]["saved_to_paperless"] is True
    mock_paperless.update_custom_fields_verified.assert_awaited_once()


def test_apply_allows_unrelated_metadata_edits_after_extraction(
    client, mock_paperless, monkeypatch
):
    document = _document(1)
    mock_paperless.get_document.side_effect = lambda document_id: document
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(
            return_value={
                "fields": {
                    "invoice_number": {
                        "value": "INV-2026-42",
                        "confidence": 98,
                        "evidence": "Invoice number: INV-2026-42",
                    }
                }
            }
        ),
    )
    client.post("/api/metadata-extraction/run", json={"document_ids": [1]})
    document["title"] = "Operator-edited title"
    document["modified"] = "2026-01-03T00:00:00Z"

    response = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 1,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )

    assert response.status_code == 200
    assert response.json()["results"][0]["status"] == "saved"
    mock_paperless.update_custom_fields_verified.assert_awaited_once_with(
        1,
        [{"field": 4, "value": "INV-2026-42"}],
        numeric_field_ids=set(),
        expected_modified="2026-01-03T00:00:00Z",
    )


def test_apply_skips_a_field_changed_after_extraction(client, mock_paperless, monkeypatch):
    document = _document(1)
    mock_paperless.get_document.side_effect = lambda document_id: document
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(
            return_value={
                "fields": {
                    "invoice_number": {
                        "value": "INV-SUGGESTED",
                        "confidence": 98,
                        "evidence": "Invoice number: INV-2026-42",
                    }
                }
            }
        ),
    )
    client.post("/api/metadata-extraction/run", json={"document_ids": [1]})
    document["custom_fields"] = [{"field": 4, "value": "INV-OPERATOR"}]
    document["modified"] = "2026-01-03T00:00:00Z"

    response = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 1,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )

    assert response.status_code == 200
    assert response.json()["results"] == [
        {
            "field_name": "invoice_number",
            "status": "skipped_changed_since_extraction",
        }
    ]
    mock_paperless.update_custom_fields_verified.assert_not_awaited()


def test_apply_rejects_document_text_changed_after_extraction(client, mock_paperless, monkeypatch):
    document = _document(1)
    mock_paperless.get_document.side_effect = lambda document_id: document
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(
            return_value={
                "fields": {
                    "invoice_number": {
                        "value": "INV-2026-42",
                        "confidence": 98,
                        "evidence": "Invoice number: INV-2026-42",
                    }
                }
            }
        ),
    )
    client.post("/api/metadata-extraction/run", json={"document_ids": [1]})
    document["content"] = "Invoice number: INV-CHANGED"

    response = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 1,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "source_revision_conflict"
    mock_paperless.update_custom_fields_verified.assert_not_awaited()


def test_metadata_extraction_runs_with_bounded_concurrency(client, mock_paperless, monkeypatch):
    document_ids = list(range(1, 7))
    mock_paperless.get_document.side_effect = lambda document_id: _document(document_id)
    mock_paperless.list_custom_fields.return_value = []
    active = 0
    max_active = 0

    async def gateway(*args, **kwargs):
        nonlocal active, max_active
        active += 1
        max_active = max(max_active, active)
        try:
            await asyncio.sleep(0.01)
            return {"fields": {}}
        finally:
            active -= 1

    monkeypatch.setattr(metadata_extraction, "chat_json", gateway)

    response = client.post(
        "/api/metadata-extraction/run",
        json={"document_ids": document_ids},
    )

    assert response.status_code == 200
    assert len(response.json()["results"]) == len(document_ids)
    assert max_active > 1
    assert max_active <= metadata_extraction._MAX_CONCURRENT_EXTRACTIONS


def test_account_identifier_is_masked_in_batch_results(client, mock_paperless, monkeypatch):
    secret = "MEMBER123456"
    mock_paperless.get_document.side_effect = lambda document_id: {
        **_document(document_id),
        "content": f"Member ID: {secret}",
    }
    mock_paperless.list_custom_fields.return_value = []
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(return_value={"fields": {}}),
    )

    response = client.post(
        "/api/metadata-extraction/run",
        json={"document_ids": [1]},
    )

    assert response.status_code == 200
    assert "member ending 3456" in str(response.json())
    assert secret not in str(response.json())
    status = client.get("/api/metadata-extraction/1").json()
    assert secret not in str(status)


def test_apply_never_overwrites_existing_values_or_human_corrections(
    client, mock_paperless, monkeypatch
):
    mock_paperless.get_document.side_effect = lambda document_id: _document(
        document_id,
        fields=[{"field": 4, "value": "INV-EXISTING"}] if document_id == 1 else [],
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 4, "name": "Invoice Number", "data_type": "string"}
    ]
    create_extraction_correction(
        document_id=2,
        field_name="invoice_number",
        corrected_value="INV-HUMAN",
        correction_type="corrected",
    )
    monkeypatch.setattr(
        metadata_extraction,
        "chat_json",
        AsyncMock(
            return_value={
                "fields": {
                    "invoice_number": {
                        "value": "INV-SUGGESTED",
                        "confidence": 98,
                        "evidence": "Invoice number: INV-2026-42",
                    }
                }
            }
        ),
    )
    client.post("/api/metadata-extraction/run", json={"document_ids": [1, 2]})

    existing = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 1,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )
    corrected = client.post(
        "/api/metadata-extraction/apply",
        json={
            "document_id": 2,
            "field_names": ["invoice_number"],
            "expected_modified": "2026-01-02T00:00:00Z",
        },
    )

    assert existing.json()["results"][0]["status"] == "skipped_existing_value"
    assert corrected.json()["results"][0]["status"] == "skipped_human_correction"
    mock_paperless.update_custom_fields_verified.assert_not_awaited()
