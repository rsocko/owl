"""Check extraction is review-only, image-based, and conservative."""

from __future__ import annotations

import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from openai import APIConnectionError
from reportlab.pdfgen.canvas import Canvas

from doc_intelligence_hub.api.routers import check_extraction as router
from doc_intelligence_hub.api.routers import intake_review
from doc_intelligence_hub.core.llm import LLMSettings
from doc_intelligence_hub.modules import check_extraction as extraction
from doc_intelligence_hub.modules.action_queue.database import Action, get_session


def reading(**overrides):
    payload = {
        "single_check": True,
        "payee": {"value": "Example Clinic", "legible": True},
        "payer": {"value": None, "legible": False},
        "check_number": {"value": "001596", "legible": True},
        "check_date": {"value": "2018-06-10", "legible": True},
        "numeric_amount": {"value": "175.00", "legible": True},
        "written_amount": {"value": "175.00", "legible": True},
        "direction": "issued",
        **overrides,
    }
    return extraction.CheckReading.model_validate_json(json.dumps(payload))


def taxonomies():
    return {
        "correspondents": [{"id": 4, "name": "Example Clinic"}],
        "document_types": [{"id": 5, "name": "Check"}],
        "custom_fields": [
            {"id": 11, "name": "Document Amount", "data_type": "float"},
            {"id": 12, "name": "Check Number", "data_type": "string"},
        ],
    }


def suggestions(check=None, fields=None, document=None):
    return extraction.check_suggestions(
        check or reading(),
        document or {"created": "2024-11-26"},
        taxonomies(),
        fields
        if fields is not None
        else [
            {
                "field": 11,
                "field_key": "document_amount",
                "name": "Document Amount",
                "data_type": "float",
                "editable": True,
                "value": None,
            },
            {
                "field": 12,
                "field_key": None,
                "name": "Check Number",
                "data_type": "string",
                "editable": True,
                "value": None,
            },
        ],
    )


def test_suggestions_use_visible_date_and_preserve_check_number():
    result = suggestions()
    by_field = {item["field"]: item for item in result["suggestions"]}
    assert by_field["title"]["value"] == "Example Clinic - Check #001596"
    assert by_field["created"]["value"] == "2018-06-10"
    assert by_field["correspondent"]["id"] == 4
    assert by_field["document_type"]["id"] == 5
    assert [
        (item["id"], item["value"])
        for item in result["suggestions"]
        if item["field"] == "custom_fields"
    ] == [(11, "175.00"), (12, "001596")]
    assert any("date differs" in warning for warning in result["warnings"])


def test_disagreeing_amounts_are_not_suggested():
    result = suggestions(reading(written_amount={"value": "172.00", "legible": True}))
    assert not any(item.get("id") == 11 for item in result["suggestions"])
    assert any("amounts disagree" in warning for warning in result["warnings"])


def test_unclear_fields_do_not_produce_values_or_titles():
    result = suggestions(
        reading(
            payee={"value": "Uncertain", "legible": False},
            check_number={"value": "1596", "legible": False},
            check_date={"value": "2018-06-10", "legible": False},
            numeric_amount={"value": "175.00", "legible": False},
        )
    )
    assert [item["field"] for item in result["suggestions"]] == ["document_type"]


def test_numeric_only_amount_is_flagged_for_review():
    result = suggestions(reading(written_amount={"value": None, "legible": False}))
    assert any(item.get("id") == 11 for item in result["suggestions"])
    assert any("written amount could not be verified" in warning for warning in result["warnings"])


def test_received_check_suggests_payer_not_payee():
    result = suggestions(
        reading(
            direction="received",
            payer={"value": "Example Payer", "legible": True},
        )
    )
    correspondent = next(item for item in result["suggestions"] if item["field"] == "correspondent")
    assert correspondent["name"] == "Example Payer"
    assert correspondent["create"] is True
    assert correspondent["id"] is None


def test_existing_amount_field_and_ambiguous_fields():
    fields = [
        {
            "field": 13,
            "field_key": None,
            "name": "Amount",
            "data_type": "monetary",
            "editable": True,
            "value": None,
        },
    ]
    result = suggestions(fields=fields)
    assert any(item.get("id") == 13 and item["value"] == "175.00" for item in result["suggestions"])
    result = suggestions(fields=fields + [{**fields[0], "field": 14}])
    assert not any(item["field"] == "custom_fields" for item in result["suggestions"])
    assert any("No unique editable amount" in warning for warning in result["warnings"])


def test_missing_fields_do_not_get_created_and_integer_number_preserves_zeroes():
    result = suggestions(fields=[])
    assert not any(item["field"] == "custom_fields" for item in result["suggestions"])
    assert len([warning for warning in result["warnings"] if "No unique editable" in warning]) == 2
    result = suggestions(
        fields=[
            {
                "field": 12,
                "field_key": None,
                "name": "Check Number",
                "data_type": "integer",
                "editable": True,
                "value": None,
            },
        ]
    )
    assert not any(item.get("id") == 12 for item in result["suggestions"])
    assert any("leading zeroes" in warning for warning in result["warnings"])


def test_render_uses_real_pdf_and_rejects_protection_and_size():
    buffer = io.BytesIO()
    canvas = Canvas(buffer)
    canvas.drawString(40, 700, "Synthetic check")
    canvas.save()
    png = extraction._render_check_page(buffer.getvalue())
    assert png.startswith(b"\x89PNG")
    with pytest.raises(extraction.CheckExtractionError, match="smaller than 20"):
        extraction._render_check_page(b"x" * (extraction.MAX_PDF_BYTES + 1))
    with pytest.raises(extraction.CheckExtractionError, match="could not be read"):
        extraction._render_check_page(b"not a PDF")
    from pypdf import PdfWriter

    writer = PdfWriter()
    writer.add_blank_page(width=600, height=800)
    writer.encrypt("password")
    buffer = io.BytesIO()
    writer.write(buffer)
    with pytest.raises(extraction.CheckExtractionError, match="Protected"):
        extraction._render_check_page(buffer.getvalue())


@pytest.mark.asyncio
@pytest.mark.parametrize("invalid", [False, True])
async def test_model_receives_image_and_validates_result(monkeypatch, invalid):
    monkeypatch.setattr(extraction, "_render_check_page", lambda _: b"synthetic-png")
    monkeypatch.setattr(
        extraction,
        "get_llm_settings",
        lambda: LLMSettings(
            model="text-model",
            vision_model="vision-model",
        ),
    )
    completion = AsyncMock(
        return_value=SimpleNamespace(
            choices=[
                SimpleNamespace(
                    finish_reason="stop",
                    message=SimpleNamespace(
                        content='{"single_check": true}'
                        if invalid
                        else reading().model_dump_json(),
                    ),
                ),
            ]
        )
    )
    gateway = MagicMock()
    gateway.with_options.return_value.chat.completions.create = completion
    monkeypatch.setattr(extraction, "get_llm_client", lambda: gateway)
    monkeypatch.setattr(extraction, "get_circuit_breaker", lambda *a, **k: MagicMock())
    if invalid:
        with pytest.raises(extraction.CheckExtractionError, match="invalid check details"):
            await extraction.extract_check(b"pdf")
    else:
        result = await extraction.extract_check(b"pdf")
        assert result.payee.value == "Example Clinic"
    kwargs = completion.call_args.kwargs
    assert kwargs["model"] == "vision-model"
    assert kwargs["messages"][1]["content"][1]["image_url"]["url"].startswith(
        "data:image/png;base64,"
    )
    assert gateway.with_options.call_args.kwargs["max_retries"] == 0


@pytest.mark.asyncio
async def test_gateway_failure_is_actionable(monkeypatch):
    monkeypatch.setattr(extraction, "_render_check_page", lambda _: b"png")
    gateway = MagicMock()
    gateway.with_options.return_value.chat.completions.create = AsyncMock(
        side_effect=APIConnectionError(request=httpx.Request("POST", "https://gateway.test")),
    )
    monkeypatch.setattr(extraction, "get_llm_client", lambda: gateway)
    monkeypatch.setattr(extraction, "get_llm_settings", lambda: LLMSettings())
    monkeypatch.setattr(extraction, "get_circuit_breaker", lambda *a, **k: MagicMock())
    with pytest.raises(extraction.CheckExtractionError, match="LLM_VISION_MODEL"):
        await extraction.extract_check(b"pdf")


def prepare_endpoint(mock_paperless, monkeypatch):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    mock_paperless.get_document.return_value = {
        "id": 42,
        "title": "Old title",
        "created": "2024-11-26",
        "modified": "v1",
    }
    for key, method in [
        ("correspondents", "list_correspondents"),
        ("document_types", "list_document_types"),
        ("custom_fields", "list_custom_fields"),
    ]:
        getattr(mock_paperless, method).return_value = taxonomies()[key]
    extractor = AsyncMock(return_value=reading())
    monkeypatch.setattr(router, "extract_check", extractor)
    return extractor


def test_endpoint_never_saves_metadata_or_completes_actions(client, mock_paperless, monkeypatch):
    extractor = prepare_endpoint(mock_paperless, monkeypatch)
    db = get_session()
    action = Action(
        document_id=42,
        document_title="Old title",
        action_type="PAY",
        title="Pay clinic",
        status="pending",
        confidence=90,
        urgency="normal",
    )
    db.add(action)
    db.commit()
    action_id = action.id
    db.close()

    response = client.post(
        "/api/intake/documents/42/extract-check",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )

    assert response.status_code == 200
    assert response.json()["source_modified"] == "v1"
    assert response.json()["suggestions"][0]["value"] == "Example Clinic - Check #001596"
    extractor.assert_awaited_once_with(b"%PDF-1.4")
    mock_paperless.update_document.assert_not_awaited()
    mock_paperless.create_correspondent.assert_not_awaited()
    db = get_session()
    assert db.get(Action, action_id).status == "pending"
    db.close()
    mock_paperless.aclose.assert_awaited()


@pytest.mark.parametrize("when", ["before", "during"])
def test_endpoint_rejects_source_changes(client, mock_paperless, monkeypatch, when):
    extractor = prepare_endpoint(mock_paperless, monkeypatch)
    if when == "before":
        mock_paperless.get_document.return_value["modified"] = "v2"
    else:
        mock_paperless.get_document.side_effect = [
            mock_paperless.get_document.return_value,
            {**mock_paperless.get_document.return_value, "modified": "v2"},
        ]
    response = client.post(
        "/api/intake/documents/42/extract-check",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "source_revision_conflict"
    if when == "before":
        extractor.assert_not_awaited()


def test_endpoint_requires_explicit_consent(client, mock_paperless, monkeypatch):
    extractor = prepare_endpoint(mock_paperless, monkeypatch)
    for body in [{"expected_modified": "v1"}, {"expected_modified": "v1", "send_to_ai": False}]:
        assert client.post("/api/intake/documents/42/extract-check", json=body).status_code == 422
    extractor.assert_not_awaited()


def test_endpoint_reports_non_check_without_success_response(client, mock_paperless, monkeypatch):
    extractor = prepare_endpoint(mock_paperless, monkeypatch)
    extractor.side_effect = extraction.CheckExtractionError(
        "check_not_identified",
        "The first page did not contain one identifiable check.",
    )
    response = client.post(
        "/api/intake/documents/42/extract-check",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "check_not_identified"
    mock_paperless.update_document.assert_not_awaited()
