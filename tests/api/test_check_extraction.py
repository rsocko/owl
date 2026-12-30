"""Check extraction is review-only, image-based, and conservative."""

from __future__ import annotations

import asyncio
import io
import json
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import httpx
import pytest
from openai import APIConnectionError, APIStatusError, APITimeoutError, AsyncOpenAI
from reportlab.pdfgen.canvas import Canvas
from sqlalchemy.exc import SQLAlchemyError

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


@pytest.mark.parametrize(
    ("direction", "expected"),
    [("received", 6), ("issued", 7), ("unknown", 5)],
)
def test_suggests_directional_check_type_only_when_direction_known(direction, expected):
    catalog = taxonomies()
    catalog["document_types"] += [
        {"id": 6, "name": "Check - Received"},
        {"id": 7, "name": "Check - Paid"},
    ]
    result = extraction.check_suggestions(reading(direction=direction), {}, catalog, [])
    suggestion = next(item for item in result["suggestions"] if item["field"] == "document_type")
    assert suggestion["id"] == expected


def test_correspondent_reading_offers_ranked_existing_matches_without_creating_them():
    catalog = taxonomies()
    catalog["correspondents"] = [
        {"id": 8, "name": "William Raveis Real Estate"},
        {"id": 9, "name": "William Raveis RE Home Services"},
        {"id": 10, "name": "Unrelated Clinic"},
    ]
    result = extraction.check_suggestions(
        reading(payee={"value": "William Raveis RE & Home Serv.", "legible": True}),
        {},
        catalog,
        [],
    )
    assert result["recognized_correspondent"] == "William Raveis RE & Home Serv."
    matches = [item for item in result["suggestions"] if item["field"] == "correspondent"]
    assert matches[0]["create"] is True
    assert [item["id"] for item in matches[1:]] == [9, 8]
    assert all(item["possible_match"] for item in matches[1:])


def test_correspondent_matching_respects_exact_unclear_and_received_readings():
    catalog = taxonomies()
    catalog["correspondents"].append({"id": 6, "name": "Example Clinics"})
    exact = extraction.check_suggestions(reading(), {"correspondent": 4}, catalog, [])
    assert exact["recognized_correspondent"] == "Example Clinic"
    assert not any(item["field"] == "correspondent" for item in exact["suggestions"])

    unclear = extraction.check_suggestions(
        reading(payee={"value": "Example Clinic", "legible": False}), {}, catalog, []
    )
    assert unclear["recognized_correspondent"] is None
    assert not any(item["field"] == "correspondent" for item in unclear["suggestions"])

    received = extraction.check_suggestions(
        reading(direction="received", payer={"value": "Example Clinics", "legible": True}),
        {},
        catalog,
        [],
    )
    assert received["recognized_correspondent"] == "Example Clinics"
    assert (
        next(item for item in received["suggestions"] if item["field"] == "correspondent")["id"]
        == 6
    )


def test_correspondent_fuzzy_matches_are_capped_and_short_readings_are_not_matched():
    catalog = taxonomies()
    catalog["correspondents"] = [{"id": n, "name": f"Example Clinic {n}"} for n in range(1, 6)]
    result = extraction.check_suggestions(reading(), {}, catalog, [])
    assert len([item for item in result["suggestions"] if item.get("possible_match")]) == 3
    short = extraction.check_suggestions(
        reading(payee={"value": "Ex", "legible": True}), {}, catalog, []
    )
    assert not any(item.get("possible_match") for item in short["suggestions"])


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
    with pytest.raises(extraction.CheckExtractionError, match="DNS, TLS, and network access"):
        await extraction.extract_check(b"pdf")


@pytest.mark.asyncio
async def test_serialized_vision_request_disables_mcp_and_preserves_partial_readings(monkeypatch):
    settings = LLMSettings(
        base_url="https://gateway.test/v1",
        api_key="synthetic-test-key",
        model="azure/gpt-4o-mini",
        vision_model=None,
    )
    partial = reading(
        payee={"value": None, "legible": False},
        check_number={"value": None, "legible": False},
        written_amount={"value": None, "legible": False},
        direction="unknown",
    )
    requests = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        payload = json.loads(request.content)
        if "tool_choice" in payload and not payload.get("tools"):
            return httpx.Response(
                400,
                json={
                    "error": {
                        "type": "invalid_request_error",
                        "param": "tool_choice",
                        "message": "'tool_choice' is only allowed when 'tools' are specified.",
                    }
                },
            )
        return httpx.Response(
            200,
            json={
                "id": "synthetic-vision-request",
                "object": "chat.completion",
                "created": 0,
                "model": settings.model,
                "choices": [
                    {
                        "index": 0,
                        "finish_reason": "stop",
                        "message": {"role": "assistant", "content": partial.model_dump_json()},
                    }
                ],
            },
        )

    monkeypatch.setattr(extraction, "_render_check_page", lambda _: b"synthetic-png")
    monkeypatch.setattr(extraction, "get_llm_settings", lambda: settings)
    monkeypatch.setattr(extraction, "get_circuit_breaker", lambda *a, **k: MagicMock())
    async with AsyncOpenAI(
        base_url=settings.base_url,
        api_key=settings.api_key,
        http_client=httpx.AsyncClient(transport=httpx.MockTransport(respond)),
    ) as gateway:
        monkeypatch.setattr(extraction, "get_llm_client", lambda: gateway)
        result = await extraction.extract_check(b"synthetic-pdf")

    assert result == partial
    assert len(requests) == 1
    request = requests[0]
    assert request.url.path == "/v1/chat/completions"
    for header in ("x-bf-mcp-include-clients", "x-bf-mcp-include-tools"):
        assert header in request.headers
        assert request.headers[header] == ""
    payload = json.loads(request.content)
    assert payload["model"] == settings.model
    assert "tool_choice" not in payload
    assert "tools" not in payload and "functions" not in payload
    assert [message["role"] for message in payload["messages"]] == ["system", "user"]
    image = payload["messages"][1]["content"][1]["image_url"]
    assert image == {
        "url": "data:image/png;base64,c3ludGhldGljLXBuZw==",
        "detail": "high",
    }
    assert payload["response_format"] == {"type": "json_object"}
    suggestions_for_partial = suggestions(result)
    assert any(item.get("id") == 11 for item in suggestions_for_partial["suggestions"])
    assert not any(item["field"] == "title" for item in suggestions_for_partial["suggestions"])


@pytest.mark.asyncio
async def test_unidentified_check_is_not_reported_as_a_gateway_failure(monkeypatch):
    monkeypatch.setattr(extraction, "_render_check_page", lambda _: b"synthetic-png")
    monkeypatch.setattr(extraction, "get_llm_settings", lambda: LLMSettings())
    monkeypatch.setattr(extraction, "get_circuit_breaker", lambda *a, **k: MagicMock())
    gateway = MagicMock()
    gateway.with_options.return_value.chat.completions.create = AsyncMock(
        return_value=SimpleNamespace(
            choices=[
                SimpleNamespace(
                    finish_reason="stop",
                    message=SimpleNamespace(content=reading(single_check=False).model_dump_json()),
                )
            ]
        )
    )
    monkeypatch.setattr(extraction, "get_llm_client", lambda: gateway)
    with pytest.raises(
        extraction.CheckExtractionError, match="could not confidently identify"
    ) as exc:
        await extraction.extract_check(b"synthetic-pdf")
    assert exc.value.code == "check_not_identified"
    assert exc.value.status == 422


@pytest.mark.parametrize(
    ("status", "message", "expected_code"),
    [
        (401, "invalid key", "check_ai_access_denied"),
        (403, "model forbidden", "check_ai_access_denied"),
        (404, "model not found", "check_ai_model_not_found"),
        (429, "quota exceeded", "check_ai_rate_limited"),
        (400, "images are not supported", "check_ai_vision_unsupported"),
        (
            400,
            "Multimodal data provided, but model does not support multimodal requests.",
            "check_ai_vision_unsupported",
        ),
        (400, "unsupported response_format", "check_ai_request_rejected"),
        (504, "provider timed out", "check_ai_provider_timeout"),
        (502, "upstream error", "check_ai_provider_failed"),
    ],
)
def test_gateway_http_failures_are_specific_and_do_not_echo_documents(
    status, message, expected_code
):
    secret = "PRIVATE-CHECK-CONTENT"
    response = httpx.Response(
        status,
        request=httpx.Request("POST", "https://gateway.test/v1/chat/completions"),
        headers={"x-request-id": "gateway-request-123"},
    )
    error = APIStatusError(
        message,
        response=response,
        body={"error": {"message": message + " " + secret}},
    )
    result = extraction._gateway_failure(
        error,
        {
            "model": "gpt-4o-mini",
            "gateway": "gateway.test",
            "timeout_seconds": 90.0,
        },
    )
    assert result.code == expected_code
    assert f"HTTP {status}" in str(result)
    assert "gpt-4o-mini" in str(result)
    assert result.details["upstream_status"] == status
    assert result.details["upstream_request_id"] == "gateway-request-123"
    assert secret not in str(result)
    assert secret not in json.dumps(result.details)


def test_gateway_sdk_timeout_is_not_reported_as_bad_configuration():
    error = APITimeoutError(request=httpx.Request("POST", "https://gateway.test"))
    result = extraction._gateway_failure(
        error,
        {
            "model": "gpt-4o-mini",
            "gateway": "gateway.test",
            "timeout_seconds": 90.0,
        },
    )
    assert result.code == "check_ai_timeout"
    assert result.status == 504
    assert "90 seconds" in str(result)


@pytest.mark.asyncio
async def test_ai_has_an_absolute_deadline_and_emits_progress(monkeypatch):
    monkeypatch.setattr(extraction, "_render_check_page", lambda _: b"png")
    monkeypatch.setattr(
        extraction,
        "get_llm_settings",
        lambda: LLMSettings(
            vision_model="gpt-4o-mini",
            timeout=0.01,
        ),
    )
    gateway = MagicMock()

    async def never_responds(**_):
        await asyncio.sleep(1)

    gateway.with_options.return_value.chat.completions.create = never_responds
    monkeypatch.setattr(extraction, "get_llm_client", lambda: gateway)
    monkeypatch.setattr(extraction, "get_circuit_breaker", lambda *a, **k: MagicMock())
    progress = []
    with pytest.raises(extraction.CheckExtractionError) as error:
        await extraction.extract_check(
            b"pdf", on_progress=lambda stage, message: progress.append(stage)
        )
    assert error.value.code == "check_ai_timeout"
    assert progress == ["rendering_page", "requesting_ai"]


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
    extractor.assert_awaited_once_with(b"%PDF-1.4", on_progress=None)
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


def test_batch_result_is_persisted_and_hidden_after_source_changes(
    client, mock_paperless, monkeypatch
):
    prepare_endpoint(mock_paperless, monkeypatch)
    assert client.get("/api/intake/documents/42/check-extraction").json() == {
        "result": None,
        "stale": False,
    }
    response = client.post(
        "/api/intake/documents/42/extract-check/stream",
        json={"expected_modified": "v1", "send_to_ai": True, "persist_result": True},
    )
    assert _stream_events(response)[-1]["stage"] == "complete"
    saved = client.get("/api/intake/documents/42/check-extraction").json()
    assert saved["result"]["source_modified"] == "v1"
    assert saved["result"]["suggestions"]
    assert saved["stale"] is False
    mock_paperless.get_document.return_value["modified"] = "v2"
    assert client.get("/api/intake/documents/42/check-extraction").json() == {
        "result": None,
        "stale": True,
    }
    mock_paperless.update_document.assert_not_awaited()


def test_unsaved_extraction_does_not_create_snapshot(client, mock_paperless, monkeypatch):
    prepare_endpoint(mock_paperless, monkeypatch)
    response = client.post(
        "/api/intake/documents/42/extract-check",
        json={"expected_modified": "v1", "send_to_ai": True},
    )
    assert response.status_code == 200
    assert client.get("/api/intake/documents/42/check-extraction").json()["result"] is None


def test_stream_reports_failure_if_batch_result_cannot_be_saved(
    client, mock_paperless, monkeypatch
):
    prepare_endpoint(mock_paperless, monkeypatch)
    monkeypatch.setattr(
        router, "get_session", MagicMock(side_effect=SQLAlchemyError("write failed"))
    )
    response = client.post(
        "/api/intake/documents/42/extract-check/stream",
        json={"expected_modified": "v1", "send_to_ai": True, "persist_result": True},
    )
    assert _stream_events(response)[-1]["code"] == "check_result_save_failed"
    assert not any(event["stage"] == "complete" for event in _stream_events(response))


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


def _stream_events(response):
    return [
        json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")
    ]


def test_stream_reports_real_stages_and_completion(client, mock_paperless, monkeypatch):
    prepare_endpoint(mock_paperless, monkeypatch)

    async def extract_with_progress(_pdf, *, on_progress):
        on_progress("rendering_page", "Rendering the first page.")
        on_progress("requesting_ai", "Waiting for gpt-4o-mini.")
        on_progress("validating_response", "Checking the response.")
        return reading()

    monkeypatch.setattr(router, "extract_check", extract_with_progress)
    response = client.post(
        "/api/intake/documents/42/extract-check/stream",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )
    assert response.status_code == 200
    assert response.headers["x-accel-buffering"] == "no"
    events = _stream_events(response)
    assert [event["stage"] for event in events] == [
        "loading_document",
        "rendering_page",
        "requesting_ai",
        "validating_response",
        "matching_suggestions",
        "complete",
    ]
    assert events[-1]["result"]["document_id"] == 42
    mock_paperless.update_document.assert_not_awaited()


def test_stream_keeps_alive_and_reports_timeout_with_diagnostics(
    client, mock_paperless, monkeypatch
):
    prepare_endpoint(mock_paperless, monkeypatch)
    monkeypatch.setattr(router, "HEARTBEAT_INTERVAL_SECONDS", 0.001)
    monkeypatch.setattr(router, "EXTRACTION_TIMEOUT_SECONDS", 0.02)

    async def stalled_extraction(_pdf, *, on_progress):
        on_progress("requesting_ai", "Waiting for the model.")
        await asyncio.sleep(1)

    monkeypatch.setattr(router, "extract_check", stalled_extraction)
    response = client.post(
        "/api/intake/documents/42/extract-check/stream",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )
    events = _stream_events(response)
    assert any(event["stage"] == "heartbeat" for event in events)
    assert events[-1]["stage"] == "error"
    assert events[-1]["code"] == "check_extraction_timeout"
    assert events[-1]["details"]["reference"]
    assert not any(event["stage"] == "complete" for event in events)
    mock_paperless.aclose.assert_awaited()


def test_stream_error_preserves_safe_gateway_diagnostics(
    client, mock_paperless, monkeypatch, caplog
):
    extractor = prepare_endpoint(mock_paperless, monkeypatch)
    extractor.side_effect = extraction.CheckExtractionError(
        "check_ai_access_denied",
        "Bifrost rejected authentication.",
        502,
        {"model": "gpt-4o-mini", "gateway": "gateway.test", "upstream_status": 401},
    )
    response = client.post(
        "/api/intake/documents/42/extract-check/stream",
        json={
            "expected_modified": "v1",
            "send_to_ai": True,
        },
    )
    events = _stream_events(response)
    assert events[-1]["stage"] == "error"
    assert events[-1]["code"] == "check_ai_access_denied"
    reference = events[-1]["details"]["reference"]
    assert reference in caplog.text
    assert "upstream_status=401" in caplog.text
    assert not any(event["stage"] == "complete" for event in events)


@pytest.mark.asyncio
async def test_disconnect_cancels_in_flight_extraction(monkeypatch):
    cancelled = asyncio.Event()

    async def work(_request, _document_id, _body, progress):
        progress("loading_document", "Loading the document.")
        try:
            await asyncio.sleep(60)
        except asyncio.CancelledError:
            cancelled.set()
            raise

    monkeypatch.setattr(router, "_extract_document_check", work)
    response = await router.stream_document_check(
        SimpleNamespace(),
        42,
        router.ExtractCheckRequest(expected_modified="v1", send_to_ai=True),
    )
    iterator = response.body_iterator
    assert "loading_document" in await anext(iterator)
    await iterator.aclose()
    assert cancelled.is_set()
