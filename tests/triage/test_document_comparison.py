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
                        content='{"assessment":"possibly_same","explanation":"Similar",'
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
    assert create.await_args.kwargs["model"] == "vision"
    assert create.await_args.kwargs["extra_headers"]["x-bf-mcp-include-tools"] == ""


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


def test_comparison_auto_analysis_defaults_off(monkeypatch):
    monkeypatch.setattr(duplicates, "get_triage_setting", lambda _key, default: default)
    assert asyncio.run(duplicates.get_comparison_settings()) == {"auto_analyze": False}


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
