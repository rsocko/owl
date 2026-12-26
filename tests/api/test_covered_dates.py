import asyncio
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from doc_intelligence_hub.core.paperless.client import PaperlessPage


@pytest.fixture
def configured(client, app, mock_paperless, tmp_path, monkeypatch):
    db = str(tmp_path / "covered.db")
    config = tmp_path / "config.yaml"
    config.write_text(
        f"source:\n  mode: paperless\n  paperless_url: http://paperless.test\n"
        f"runtime:\n  database_path: '{db}'\n",
        encoding="utf-8",
    )
    app.state.statement_tracker_config = str(config)
    app.state.statement_tracker_config_loaded = None
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "title": f"Synthetic {item}",
        "created": "2026-03-15",
        "modified": "2026-03-16",
        "custom_fields": [],
        "content": "No covered dates.",
    }
    mock_paperless.list_documents.return_value = [
        {"id": 1, "title": "Synthetic 1", "created": "2026-03-15"}
    ]
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=({"id": 1, "title": "Synthetic 1", "created": "2026-03-15"},),
        next_cursor=None,
        total_count=1,
    )
    mock_paperless.list_custom_fields.return_value = []
    gateway = AsyncMock(return_value={"candidates": []})
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates.chat_json", gateway
    )
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.covered_dates.make_paperless_client",
        lambda *_args, **_kwargs: mock_paperless,
    )
    return gateway, db


def test_preview_is_scoped_and_never_calls_gateway(client, mock_paperless, configured):
    gateway, _ = configured
    assert client.post("/api/covered-date-evidence/preview", json={}).status_code == 422
    result = client.post(
        "/api/covered-date-evidence/preview",
        json={"correspondent_id": 42, "created_after": "2026-01-01"},
    )
    assert result.status_code == 200
    assert result.json()["documents"][0]["id"] == 1
    assert (
        mock_paperless.list_document_page.await_args.kwargs["scope_params"]["correspondent__id"]
        == 42
    )
    gateway.assert_not_awaited()
    assert (
        client.post("/api/covered-date-evidence/analyze", json={"correspondent_id": 42}).status_code
        == 422
    )


def test_background_initializes_without_historical_analysis_then_processes_new_ids(
    client, mock_paperless, configured
):
    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    initial = client.post("/api/covered-date-evidence/background")
    assert initial.json() == {"initialized": True, "processed": 0, "last_document_id": 100}
    gateway.assert_not_awaited()
    mock_paperless.list_documents.return_value = [{"id": 101}, {"id": 102}]
    result = client.post("/api/covered-date-evidence/background")
    assert result.status_code == 200
    assert result.json()["processed"] == 2
    assert result.json()["last_document_id"] == 102
    assert mock_paperless.list_documents.await_args.kwargs["id_after"] == 101
    assert gateway.await_count == 2
    assert client.get("/api/covered-date-evidence/101").json()["status"] == "unavailable"
    mock_paperless.update_document.assert_not_awaited()


def test_background_rejects_non_increasing_documents(client, mock_paperless, configured):
    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 100}]
    assert client.post("/api/covered-date-evidence/background").status_code == 502
    gateway.assert_not_awaited()


def test_background_validates_entire_page_before_advancing_cursor(
    client, mock_paperless, configured
):
    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 102}, {"id": 101}]
    assert client.post("/api/covered-date-evidence/background").status_code == 502
    gateway.assert_not_awaited()
    mock_paperless.list_documents.return_value = [{"id": 101}, {"id": 102}]
    result = client.post("/api/covered-date-evidence/background")
    assert result.json()["last_document_id"] == 102
    assert mock_paperless.list_documents.await_args.kwargs["id_after"] == 101


def test_background_reuses_fresh_evidence_and_reanalyzes_changed_source(
    client, mock_paperless, configured
):
    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    first = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [101]}).json()[
        "results"
    ][0]
    mock_paperless.list_documents.return_value = [{"id": 101}]
    result = client.post("/api/covered-date-evidence/background").json()
    assert result["results"][0]["input_revision"] == first["input_revision"]
    assert gateway.await_count == 1

    client.post("/api/covered-date-evidence/analyze", json={"document_ids": [102]})
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "new-version",
        "custom_fields": [],
        "content": "Different OCR without covered dates.",
    }
    mock_paperless.list_documents.return_value = [{"id": 102}]
    client.post("/api/covered-date-evidence/background")
    assert gateway.await_count == 3


@pytest.mark.parametrize("visible", [True, False])
def test_precomputed_model_response_requires_visible_source_and_never_calls_gateway(
    configured, visible
):
    from doc_intelligence_hub.modules.document_sources.covered_dates import extract_covered_dates

    gateway, _ = configured
    citation = "Billing period: 2026-01-01 to 2026-01-31"
    text = f"{citation} and another date 2026-02-05"
    result = asyncio.run(
        extract_covered_dates(
            {"id": 1, "custom_fields": []},
            [],
            text,
            "source-revision",
            model_response={
                "candidates": [
                    {
                        "start_date": "2026-01-01",
                        "end_date": "2026-01-31",
                        "evidence": citation,
                    }
                ]
            },
            model_visible_text=text if visible else "different model-visible text",
        )
    )
    assert result.ai_status == ("used" if visible else "invalid")
    assert len(result.candidates) == int(visible)
    gateway.assert_not_awaited()


def test_background_keeps_cursor_before_failed_document(client, mock_paperless, configured):
    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}, {"id": 102}]

    def content(document_id):
        if document_id == 102:
            return {"id": 102, "content": None, "custom_fields": []}
        return {"id": document_id, "content": "", "custom_fields": []}

    mock_paperless.get_document.side_effect = content
    mock_paperless.get_document_content.return_value = None
    failed = client.post("/api/covered-date-evidence/background")
    assert failed.status_code == 502
    mock_paperless.list_documents.return_value = [{"id": 102}]
    mock_paperless.get_document_content.return_value = ""
    retried = client.post("/api/covered-date-evidence/background")
    assert retried.json()["last_document_id"] == 102
    assert mock_paperless.list_documents.await_args.kwargs["id_after"] == 102
    gateway.assert_not_awaited()


def test_unknown_document_type_cannot_expand_scope(client, mock_paperless, configured):
    gateway, _ = configured
    mock_paperless.list_document_types.return_value = [{"id": 3, "name": "Statement"}]
    mock_paperless.list_documents.reset_mock()
    result = client.post("/api/covered-date-evidence/preview", json={"document_type": "Unknown"})
    assert result.status_code == 400
    mock_paperless.list_document_page.assert_not_awaited()
    gateway.assert_not_awaited()


def test_changed_correspondent_is_rejected_before_gateway(client, mock_paperless, configured):
    gateway, _ = configured
    result = client.post(
        "/api/covered-date-evidence/analyze",
        json={"document_ids": [1], "correspondent_id": 42},
    )
    assert result.status_code == 200
    assert result.json()["failures"][0]["code"] == "scope_changed"
    gateway.assert_not_awaited()


def test_local_ocr_persists_revision_and_never_confirms_membership(
    client, mock_paperless, configured
):
    gateway, _ = configured
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "version-1",
        "custom_fields": [],
        "content": "Statement period: 2026-01-01 to 2026-01-31",
    }
    body = {"document_ids": [1]}
    first = client.post("/api/covered-date-evidence/analyze", json=body)
    assert first.status_code == 200, first.text
    result = first.json()["results"][0]
    assert result["status"] == "conclusive"
    assert result["candidates"][0]["start_date"] == "2026-01-01"
    assert result["candidates"][0]["end_date"] == "2026-01-31"
    assert result["candidates"][0]["source"] == "ocr"
    assert result["ai_status"] == "not_needed"
    gateway.assert_not_awaited()
    assert client.get("/api/covered-date-evidence/1").json()["stale"] is False
    second = client.post("/api/covered-date-evidence/analyze", json=body).json()["results"][0]
    assert second["input_revision"] == result["input_revision"]
    mock_paperless.update_document.assert_not_awaited()
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "version-2",
        "custom_fields": [],
        "content": "Statement period: 2026-02-01 to 2026-02-28",
    }
    assert client.get("/api/covered-date-evidence/1").json()["stale"] is True
    changed = client.post("/api/covered-date-evidence/analyze", json=body).json()["results"][0]
    assert changed["input_revision"] != result["input_revision"]


def test_structured_fields_and_contradictions_are_advisory(client, mock_paperless, configured):
    gateway, _ = configured
    mock_paperless.list_custom_fields.return_value = [
        {"id": 1, "name": "Statement Period Start", "data_type": "date"},
        {"id": 2, "name": "Statement Period End", "data_type": "date"},
    ]
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "v1",
        "custom_fields": [{"field": 1, "value": "2026-01-01"}, {"field": 2, "value": "2026-01-31"}],
        "content": "Billing period: 2026-02-01 to 2026-02-28",
    }
    result = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]}).json()[
        "results"
    ][0]
    assert result["status"] == "ambiguous"
    assert {candidate["source"] for candidate in result["candidates"]} == {"structured", "ocr"}
    assert result["candidates"][0]["evidence"] == (
        "Paperless date fields: Statement Period Start, Statement Period End"
    )
    assert result["candidates"][1]["evidence"] == "OCR label: Billing period"
    gateway.assert_awaited_once()


@pytest.mark.parametrize(
    ("model_response", "expected_status", "ai_status"),
    [
        (None, "error", "unavailable"),
        (
            {
                "candidates": [
                    {"start_date": "2026-01-01", "end_date": "2026-01-31", "evidence": "invented"}
                ]
            },
            "error",
            "invalid",
        ),
        ({"candidates": []}, "unavailable", "used"),
        (
            {
                "candidates": [
                    {
                        "start_date": "2026-01-01",
                        "end_date": "2026-01-31",
                        "evidence": "Billing period: 2026-01-01 to 2026-01-31",
                    }
                ]
            },
            "ambiguous",
            "used",
        ),
    ],
)
def test_ai_fallback_is_bounded_and_unverified(
    client, mock_paperless, configured, model_response, expected_status, ai_status
):
    gateway, _ = configured
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "v1",
        "custom_fields": [],
        "content": "Billing period: 2026-01-01 to 2026-01-31 and additional date 2026-02-05",
    }
    gateway.return_value = model_response
    result = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]}).json()[
        "results"
    ][0]
    assert result["status"] == expected_status
    assert result["ai_status"] == ai_status
    if result["candidates"]:
        assert result["candidates"][0]["source"] == "llm"
        assert result["candidates"][0]["confidence"] == "low"
    gateway.assert_awaited_once()


def test_document_date_and_ambiguous_numeric_dates_are_not_coverage(
    client, mock_paperless, configured
):
    gateway, _ = configured
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "modified": "v1",
        "created": "2026-01-31",
        "custom_fields": [],
        "content": "Statement period: 01/02/2026 to 02/03/2026",
    }
    result = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]}).json()[
        "results"
    ][0]
    assert result["status"] == "unavailable"
    assert result["candidates"] == []
    gateway.assert_awaited_once()


def test_historical_partial_results_include_explicit_retry_ids(client, mock_paperless, configured):
    gateway, _ = configured
    gateway.return_value = None

    def document(item):
        if item == 2:
            return {"id": 2, "content": None, "custom_fields": []}
        return {"id": item, "content": "No covered dates.", "custom_fields": []}

    mock_paperless.get_document.side_effect = document
    mock_paperless.get_document_content.return_value = None
    response = client.post(
        "/api/covered-date-evidence/analyze", json={"document_ids": [1, 2, 3]}
    ).json()
    assert response["complete"] is False
    assert [item["document_id"] for item in response["results"]] == [1, 3]
    assert response["failures"] == [
        {
            "document_id": 2,
            "code": "document_content_unavailable",
            "message": "Document OCR is unavailable.",
        }
    ]
    assert response["retry_document_ids"] == [1, 2, 3]
    assert client.get("/api/covered-date-evidence/1").json()["ai_status"] == "unavailable"
    gateway.return_value = {"candidates": []}
    mock_paperless.get_document_content.return_value = "No covered dates."
    retried = client.post(
        "/api/covered-date-evidence/analyze", json={"document_ids": response["retry_document_ids"]}
    ).json()
    assert retried["complete"] is True
    assert len(retried["results"]) == 3


def test_disabled_ai_and_truncation_are_explicit(client, mock_paperless, configured):
    gateway, _ = configured
    settings = client.put("/api/settings", json={"covered_date_ai_enabled": False})
    assert settings.json()["settings"]["covered_date_ai_enabled"] is False
    assert client.get("/api/settings").json()["covered_date_ai_enabled"] is False
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "custom_fields": [],
        "content": "Statement period: 2026-01-01 to 2026-01-31\n" + "x" * 100_001,
    }
    result = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]}).json()[
        "results"
    ][0]
    assert result["status"] == "ambiguous"
    assert result["ai_status"] == "disabled"
    assert result["ocr_truncated"] is True
    assert result["model_input_truncated"] is False
    assert result["candidates"][0]["evidence"] == "OCR label: Statement period"
    gateway.assert_not_awaited()

    client.put("/api/settings", json={"covered_date_ai_enabled": True})
    result = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]}).json()[
        "results"
    ][0]
    assert result["model_input_truncated"] is True
    gateway.assert_awaited_once()


def test_background_respects_ai_disable(client, mock_paperless, configured):
    gateway, _ = configured
    client.put("/api/settings", json={"covered_date_ai_enabled": False})
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["results"][0]["ai_status"] == "disabled"
    gateway.assert_not_awaited()


def test_model_candidate_validator_runs_independently_on_conclusive_ocr():
    from doc_intelligence_hub.modules.document_sources.covered_dates import (
        validate_model_candidates,
    )

    text = "Statement period: 2026-01-01 to 2026-01-31"
    response = {
        "candidates": [{"start_date": "2026-01-01", "end_date": "2026-01-31", "evidence": text}]
    }
    candidates = validate_model_candidates(response, text, text)
    assert candidates is not None and candidates[0].evidence == text
    response["candidates"][0]["evidence"] = "invented"
    assert validate_model_candidates(response, text, text) is None


def test_lease_is_cross_process_and_expired_owner_is_fenced(tmp_path):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
        CoveredDatesStore,
        LeaseLostError,
    )

    path = str(tmp_path / "lease.db")
    first = CoveredDatesStore(path, "deployment")
    second = CoveredDatesStore(path, "deployment")
    try:
        assert first.claim_lease("first", 300)
        code = (
            "import sys; sys.path.insert(0, sys.argv[2]); "
            "from doc_intelligence_hub.modules.document_sources.covered_dates_store "
            "import CoveredDatesStore; "
            "s=CoveredDatesStore(sys.argv[1], 'deployment'); "
            "print(s.claim_lease('child', 300)); s.close()"
        )
        child = subprocess.run(
            [sys.executable, "-c", code, path, str(Path(__file__).resolve().parents[2] / "src")],
            capture_output=True,
            text=True,
            check=True,
        )
        assert child.stdout.strip() == "False"
        first.advance_cursor(None, 5, "first")
        first.connection.execute("UPDATE covered_date_analysis_lease SET expires_at=0")
        first.connection.commit()
        assert second.claim_lease("second", 300)
        from doc_intelligence_hub.modules.document_sources.covered_dates import (
            extract_covered_dates,
        )

        result = asyncio.run(extract_covered_dates({"id": 7}, [], "", "revision", ai_enabled=False))
        with pytest.raises(LeaseLostError):
            first.save(result, lease_owner="first")
        assert second.get(7) is None
        with pytest.raises(LeaseLostError):
            first.advance_cursor(5, 100, "first")
        assert second.get_cursor() == 5
        with pytest.raises(LeaseLostError):
            second.advance_cursor(4, 100, "second")
        second.advance_cursor(5, 6, "second")
        first.release_lease("first")
        second.assert_lease("second")
    finally:
        first.close()
        second.close()


def test_running_lease_prevents_second_run(client, app, configured):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    gateway, path = configured
    url = app.state.hub_settings.paperless_url or "http://paperless.test"
    store = CoveredDatesStore(path, paperless_deployment_identity(url))
    try:
        assert store.claim_lease("other-process", 300)
        response = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [1]})
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "analysis_running"
        gateway.assert_not_awaited()
    finally:
        store.close()
