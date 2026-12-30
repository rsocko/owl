import asyncio
import io
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
from pypdf import PdfWriter

from doc_intelligence_hub.api.routers import duplicates
from doc_intelligence_hub.modules.triage import document_comparison as comparison


def pdf(pages: int) -> bytes:
    writer = PdfWriter()
    for _ in range(pages):
        writer.add_blank_page(width=200, height=200)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def test_visual_comparison_limits_pages_and_uses_vision(monkeypatch):
    rendered_pages = []

    def render_page_image(*, pdf_bytes, page_number, dpi):
        rendered_pages.append(page_number)
        return b"png", 200, 200

    create = AsyncMock(
        return_value=SimpleNamespace(
            choices=[
                SimpleNamespace(
                    finish_reason="stop",
                    message=SimpleNamespace(
                        content='{"assessment":"possibly_same","duplicate_confidence":0.83,"image_match":"identical","explanation":"Similar",'
                        '"first":{"amount":null,"date":null,"description":"First"},'
                        '"second":{"amount":"10","date":null,"description":"Second"}}'
                    ),
                )
            ]
        )
    )
    client = SimpleNamespace(
        with_options=lambda **_: SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=create))
        )
    )
    monkeypatch.setattr(comparison, "render_page_image", render_page_image)
    monkeypatch.setattr(comparison, "get_llm_client", lambda: client)
    monkeypatch.setattr(
        comparison,
        "get_llm_settings",
        lambda: SimpleNamespace(timeout=30, vision_model="vision", model="text"),
    )
    result, counts = asyncio.run(comparison.compare_previews(pdf(4), pdf(1)))
    assert counts == [4, 1]
    assert rendered_pages == [1, 2, 3, 1]
    assert result.assessment == "possibly_same"
    assert result.duplicate_confidence == 0.83
    assert result.image_match == "identical"
    assert create.await_args.kwargs["model"] == "vision"
    assert create.await_args.kwargs["extra_headers"]["x-bf-mcp-include-tools"] == ""
    messages = create.await_args.kwargs["messages"]
    assert "not a pixel-by-pixel verification" in messages[0]["content"]
    assert "For a credit card statement" in messages[0]["content"]
    assert "not the minimum payment due" in messages[0]["content"]
    assert "For non-credit-card documents" in messages[0]["content"]
    assert "First document has 4 pages" in messages[1]["content"][0]["text"]


def test_ocr_comparison_requires_substantial_matching_text():
    text = " ".join(f"distinctword{index}" for index in range(40))
    assert comparison.compare_ocr_text(text, text.replace(" ", "\n")) == "same"
    assert comparison.compare_ocr_text(text, text + " extra") == "different"
    assert comparison.compare_ocr_text("", "") == "insufficient"
    assert comparison.compare_ocr_text("same " * 100, "same " * 100) == "insufficient"


def test_ocr_endpoint_returns_only_match_status(monkeypatch):
    text = " ".join(f"distinctword{index}" for index in range(40))
    client = SimpleNamespace(
        get_document_content=AsyncMock(return_value=text),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    assert asyncio.run(duplicates.compare_ocr(None, 1, 2)) == {"status": "same"}
    assert client.get_document_content.await_count == 2
    client.aclose.assert_awaited_once()


def test_ocr_endpoint_closes_client_on_failure(monkeypatch):
    client = SimpleNamespace(
        get_document_content=AsyncMock(side_effect=RuntimeError("Paperless unavailable")),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    with pytest.raises(RuntimeError, match="Paperless unavailable"):
        asyncio.run(duplicates.compare_ocr(None, 1, 2))
    client.aclose.assert_awaited_once()


@pytest.mark.parametrize("confidence", [-0.01, 1.01])
def test_visual_comparison_rejects_out_of_range_confidence(confidence):
    with pytest.raises(comparison.ValidationError):
        comparison.VisualComparison(
            assessment="possibly_same",
            duplicate_confidence=confidence,
            explanation="Similar",
            first={"amount": None, "date": None, "description": "First"},
            second={"amount": None, "date": None, "description": "Second"},
        )


def test_visual_comparison_rejects_bad_pdf():
    with pytest.raises(ValueError, match="readable PDF"):
        comparison._render(b"not a pdf")


def test_preview_page_count_does_not_run_ai(monkeypatch):
    client = SimpleNamespace(
        get_document_preview=AsyncMock(return_value=(pdf(4), "application/pdf")),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    assert asyncio.run(duplicates.comparison_page_count(None, 1)) == {"page_count": 4}
    client.aclose.assert_awaited_once()


def test_preview_page_count_reports_invalid_pdf(monkeypatch):
    client = SimpleNamespace(
        get_document_preview=AsyncMock(return_value=(b"invalid", "application/pdf")),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    with pytest.raises(duplicates.HTTPException) as error:
        asyncio.run(duplicates.comparison_page_count(None, 1))
    assert error.value.status_code == 422
    client.aclose.assert_awaited_once()


@pytest.mark.parametrize(
    ("checksums", "expected"),
    [
        (["abc", "abc"], "same"),
        (["abc", "def"], "different"),
        (["abc", None], "unavailable"),
    ],
)
def test_checksum_comparison(monkeypatch, checksums, expected):
    client = SimpleNamespace(
        get_document=AsyncMock(side_effect=[{"checksum": value} for value in checksums]),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    result = asyncio.run(duplicates.compare_checksums(None, 1, 2))
    assert result == {"status": expected}
    client.aclose.assert_awaited_once()


def test_saved_analysis_is_reused_masked_and_saved_without_overwriting(monkeypatch, tmp_path):
    from doc_intelligence_hub.modules.triage import database

    original_url = database._db_url
    database.set_db_url(f"sqlite:///{tmp_path / 'triage.db'}")
    documents = {pdf_id: pdf(pdf_id) for pdf_id in (1, 2)}
    client = SimpleNamespace(
        get_document_preview=AsyncMock(
            side_effect=lambda document_id: (documents[document_id], "application/pdf")
        ),
        get_document=AsyncMock(return_value={"modified": "rev", "created": "2026-01-01"}),
        update_document=AsyncMock(),
        aclose=AsyncMock(),
    )
    page = {"amount": "$12.50", "date": "2026-01-09", "description": "Account 0000-0000-4321"}
    compare = AsyncMock(
        return_value=(
            comparison.VisualComparison(
                assessment="possibly_same",
                duplicate_confidence=0.83,
                explanation="Both show 000000004321.",
                first={**page, "account_number": "000000004321"},
                second={**page, "description": "Second"},
            ),
            [2, 1],
        )
    )
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    monkeypatch.setattr(comparison, "compare_previews", compare)
    request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(hub_settings=SimpleNamespace(write_to_paperless=True))
        )
    )
    try:
        # Requested high ID first, then read back low ID first.
        created = asyncio.run(
            duplicates.analyze_comparison(
                request, duplicates.AnalyzeComparisonRequest(first_id=2, second_id=1)
            )
        )
        assert created["page_counts"] == [2, 1]
        assert created["result"]["first"]["amount"] == "12.50"
        assert created["result"]["duplicate_confidence"] == 0.83
        assert created["result"]["first"]["account_number"] == "Ending 4321"
        assert "000000004321" not in str(created)
        assert "0000-0000-4321" not in str(created)

        saved = asyncio.run(duplicates.get_saved_comparison(request, 1, 2))["analysis"]
        assert saved["result"]["second"]["account_number"] == "Ending 4321"
        assert saved["result"]["duplicate_confidence"] == 0.83
        assert saved["page_counts"] == [1, 2]
        asyncio.run(
            duplicates.analyze_comparison(
                request, duplicates.AnalyzeComparisonRequest(first_id=1, second_id=2)
            )
        )
        assert compare.await_count == 1

        def save(replace):
            body = duplicates.SaveComparisonValuesRequest(
                first_id=1,
                second_id=2,
                changes=[{"document_id": 1, "field_name": "document_date", "replace": replace}],
                expected_modified={1: "rev"},
            )
            return asyncio.run(duplicates.save_comparison_values(request, body))["results"]

        assert save(False)[0]["status"] == "skipped_existing_value"
        client.update_document.assert_not_awaited()
        assert save(True)[0]["status"] == "saved"
        client.update_document.assert_awaited_once_with(
            1, {"created": "2026-01-09"}, expected_modified="rev"
        )

        with monkeypatch.context() as patch:
            patch.setattr(comparison, "PROMPT_VERSION", "next-version")
            assert asyncio.run(duplicates.get_saved_comparison(request, 1, 2)) == {"analysis": None}
        documents[1] = pdf(3)
        assert asyncio.run(duplicates.get_saved_comparison(request, 1, 2)) == {"analysis": None}
    finally:
        database.set_db_url(original_url)


def test_comparison_auto_analysis_defaults_off(monkeypatch):
    monkeypatch.setattr(duplicates, "get_triage_setting", lambda _key, default: default)
    assert asyncio.run(duplicates.get_comparison_settings()) == {"auto_analyze": False}


def test_manual_comparison_value_saves_without_analysis_and_checks_revision(monkeypatch):
    client = SimpleNamespace(
        get_document=AsyncMock(return_value={"modified": "rev", "created": "2026-01-01"}),
        update_document=AsyncMock(),
        get_document_preview=AsyncMock(),
        aclose=AsyncMock(),
    )
    corrections = []
    monkeypatch.setattr(duplicates, "make_paperless_client", lambda *_args, **_kwargs: client)
    monkeypatch.setattr(duplicates, "init_triage_db", lambda: None)
    monkeypatch.setattr(
        duplicates, "create_extraction_correction", lambda **kwargs: corrections.append(kwargs)
    )
    request = SimpleNamespace(
        app=SimpleNamespace(
            state=SimpleNamespace(hub_settings=SimpleNamespace(write_to_paperless=True))
        )
    )
    body = duplicates.SaveComparisonValuesRequest(
        first_id=1,
        second_id=2,
        changes=[
            {
                "document_id": 1,
                "field_name": "document_date",
                "replace": True,
                "value": "2026-02-02",
            }
        ],
        expected_modified={1: "rev"},
    )
    result = asyncio.run(duplicates.save_comparison_values(request, body))
    assert result["results"][0]["status"] == "saved"
    client.update_document.assert_awaited_once_with(
        1, {"created": "2026-02-02"}, expected_modified="rev"
    )
    client.get_document_preview.assert_not_awaited()
    assert corrections[0]["corrected_value"] == "2026-02-02"

    client.get_document.return_value["modified"] = "newer"
    with pytest.raises(duplicates.HTTPException) as error:
        asyncio.run(duplicates.save_comparison_values(request, body))
    assert error.value.status_code == 409
    assert client.update_document.await_count == 1


def test_manual_account_and_amount_save_with_unedited_analysis_value(monkeypatch):
    schema = SimpleNamespace(field=lambda _key: SimpleNamespace(canonical_id=8))
    client = SimpleNamespace(
        get_document=AsyncMock(return_value={"modified": "rev", "custom_fields": []}),
        update_custom_fields_verified=AsyncMock(return_value={"modified": "rev2"}),
    )
    corrections = []
    monkeypatch.setattr(
        duplicates,
        "PaperlessMetadataResolver",
        lambda _client: SimpleNamespace(resolve=AsyncMock(return_value=schema)),
    )
    monkeypatch.setattr(
        duplicates,
        "resolve_metadata_value",
        lambda *_args: SimpleNamespace(value=None),
    )
    monkeypatch.setattr(
        duplicates,
        "build_account_identifier_update",
        lambda value, *_args: (
            {"id": 7, "value": value},
            SimpleNamespace(display_value="ending 5678"),
        ),
    )
    monkeypatch.setattr(
        duplicates,
        "build_metadata_update",
        lambda key, value, _schema: {
            "id": 8 if key.value == "document_amount" else 9,
            "value": str(value),
        },
    )
    monkeypatch.setattr(
        duplicates, "create_extraction_correction", lambda **kwargs: corrections.append(kwargs)
    )
    monkeypatch.setattr(duplicates, "has_correction_for_field", lambda *_args: False)
    changes = [
        duplicates.ComparisonValueChange(
            document_id=1, field_name="account_identifier", value="12345678", replace=True
        ),
        duplicates.ComparisonValueChange(
            document_id=1, field_name="document_amount", value="$15.00", replace=True
        ),
        duplicates.ComparisonValueChange(document_id=1, field_name="invoice_number"),
    ]
    results = asyncio.run(
        duplicates._save_document_values(client, 1, {"invoice_number": "INV-1"}, changes, "rev")
    )
    assert [item["status"] for item in results] == ["saved", "saved", "saved"]
    client.update_custom_fields_verified.assert_awaited_once_with(
        1,
        [{"id": 7, "value": "12345678"}, {"id": 8, "value": "15.00"}, {"id": 9, "value": "INV-1"}],
        numeric_field_ids={8},
        expected_modified="rev",
    )
    assert corrections[0]["corrected_value"] == "ending 5678"
    assert "12345678" not in str(corrections)


@pytest.mark.parametrize(
    ("field", "value"),
    [
        ("document_amount", "nan"),
        ("document_amount", "abc"),
        ("document_date", "2026-02-30"),
        ("document_due_date", "not a date"),
        ("invoice_number", "  "),
    ],
)
def test_comparison_manual_values_reject_invalid_input(field, value):
    with pytest.raises(comparison.ValidationError):
        duplicates.ComparisonValueChange(document_id=1, field_name=field, value=value)


def test_comparison_auto_analysis_setting_can_be_enabled(monkeypatch):
    stored = {}
    monkeypatch.setattr(duplicates, "set_triage_setting", stored.__setitem__)
    result = asyncio.run(
        duplicates.update_comparison_settings(
            duplicates.ComparisonSettingsRequest(auto_analyze=True)
        )
    )
    assert result == {"auto_analyze": True}
    assert stored["comparison_auto_analyze"] == "true"
