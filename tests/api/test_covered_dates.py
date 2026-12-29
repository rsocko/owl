import asyncio
import subprocess
import sys
from pathlib import Path
from unittest.mock import AsyncMock

import pytest

from doc_intelligence_hub.core.paperless.client import PaperlessPage
from doc_intelligence_hub.core.resilience import PaperlessError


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


def test_series_backlog_failure_and_explicit_rescan(client, mock_paperless, configured):
    from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
    from doc_intelligence_hub.modules.document_sources.models import DocumentSeriesCreate
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    gateway, path = configured
    database = SourceDatabase(path, paperless_deployment_identity("http://paperless.test"))
    database.sync_sources([{"id": 42, "name": "Example"}])
    series = database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42, name="Old", kind="statement", document_ids=[1, 2]
        )
    )
    conn = database.connect()
    with conn:
        conn.execute("DELETE FROM covered_date_series_queue")
    database.close()
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = []
    original = mock_paperless.get_document.side_effect

    def unavailable(item):
        if item == 2:
            raise PaperlessError("unavailable")
        return original(item)

    mock_paperless.get_document.side_effect = unavailable
    processed = client.post("/api/covered-date-evidence/background").json()
    assert processed["series_processed"] == 2
    assert processed["series_failures"] == [2]
    path_prefix = f"/api/covered-date-evidence/series/{series.id}"
    status = client.post(f"{path_prefix}/status", json={"document_ids": [1, 2]}).json()["items"]
    assert [item["state"] for item in status] == ["complete", "failed"]
    assert status[1]["last_error"] == "document_error"
    assert client.post(f"{path_prefix}/rescan", json={"document_ids": [999]}).status_code == 409
    assert client.post(f"{path_prefix}/rescan", json={"document_ids": [2]}).json() == {
        "queued_document_ids": [2]
    }
    mock_paperless.get_document.side_effect = original
    assert client.post("/api/covered-date-evidence/background").json()["series_processed"] == 1
    assert (
        client.post(f"{path_prefix}/status", json={"document_ids": [2]}).json()["items"][0]["state"]
        == "complete"
    )
    assert gateway.await_count == 2
    mock_paperless.update_document.assert_not_awaited()


def test_series_background_surfaces_unexpected_programming_errors(
    client, mock_paperless, configured
):
    from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
    from doc_intelligence_hub.modules.document_sources.models import DocumentSeriesCreate
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    _, path = configured
    database = SourceDatabase(path, paperless_deployment_identity("http://paperless.test"))
    database.sync_sources([{"id": 42, "name": "Example"}])
    series = database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42, name="Old", kind="statement", document_ids=[1]
        )
    )
    database.close()
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.get_document.side_effect = RuntimeError("unexpected bug")
    response = client.post("/api/covered-date-evidence/background")
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "internal_server_error"
    status = client.post(
        f"/api/covered-date-evidence/series/{series.id}/status", json={"document_ids": [1]}
    ).json()
    assert status["items"][0]["state"] == "pending"


def test_new_old_series_member_is_queued_and_newer_rescan_survives_completion(
    client, mock_paperless, configured
):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore
    from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
    from doc_intelligence_hub.modules.document_sources.models import DocumentSeriesCreate
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    _, path = configured
    deployment = paperless_deployment_identity("http://paperless.test")
    database = SourceDatabase(path, deployment)
    database.sync_sources([{"id": 42, "name": "Example"}])
    series = database.create_series(
        DocumentSeriesCreate(source_correspondent_id=42, name="Old", kind="statement")
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    database.add_series_members(series.id, [1])
    database.close()
    store = CoveredDatesStore(path, deployment)
    assert store.pending_series_documents()[0][0] == 1
    assert store.claim_lease("test", 60)
    generation = store.pending_series_documents()[0][1]
    store.enqueue_series_documents([1], force=True)
    store.finish_series_document(1, generation, "test")
    assert store.pending_series_documents() == [(1, generation + 1, True)]
    store.release_lease("test")
    store.close()
    mock_paperless.list_documents.return_value = []
    assert client.post("/api/covered-date-evidence/background").json()["series_processed"] == 1
    assert client.get("/api/covered-date-evidence/1").json()["document_id"] == 1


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


def test_background_queues_fetch_failure_without_losing_document(
    client, mock_paperless, configured, monkeypatch
):
    gateway, _ = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}, {"id": 102}]

    def content(document_id):
        if document_id == 102:
            return {"id": 102, "content": None, "custom_fields": []}
        return {"id": document_id, "content": "", "custom_fields": []}

    mock_paperless.get_document.side_effect = content
    mock_paperless.get_document_content.return_value = None
    failed = client.post("/api/covered-date-evidence/background").json()
    assert failed["last_document_id"] == 102
    assert failed["new_failures"] == [{"document_id": 102, "code": "document_error"}]
    mock_paperless.list_documents.return_value = []
    mock_paperless.get_document_content.return_value = ""
    retried = client.post("/api/covered-date-evidence/background")
    assert retried.json()["last_document_id"] == 102
    assert retried.json()["retry_processed"] == 2
    assert mock_paperless.list_documents.await_args.kwargs["id_after"] == 103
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


def test_background_retries_survive_restart_and_do_not_block_new_documents(
    client, mock_paperless, configured, monkeypatch
):
    gateway, path = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    gateway.side_effect = [None, {"candidates": []}, {"candidates": []}]
    mock_paperless.list_documents.return_value = [{"id": 101}]
    first = client.post("/api/covered-date-evidence/background").json()
    assert first["last_document_id"] == 101
    assert first["results"][0]["ai_status"] == "unavailable"
    queued = client.get("/api/covered-date-evidence/101").json()["background_retry"]
    assert queued["state"] == "pending" and queued["attempts"] == 1

    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    restarted = CoveredDatesStore(path, paperless_deployment_identity("http://paperless.test"))
    assert restarted.get_retry(101)["attempts"] == 1
    restarted.close()
    mock_paperless.list_documents.return_value = [{"id": 102}]
    second = client.post("/api/covered-date-evidence/background").json()
    assert second["retry_processed"] == 1
    assert second["retry_results"][0]["document_id"] == 101
    assert second["last_document_id"] == 102
    assert gateway.await_count == 3
    assert client.get("/api/covered-date-evidence/101").json()["background_retry"] is None


def test_background_retry_is_bounded_and_manual_success_clears_exhaustion(
    client, mock_paperless, configured, monkeypatch
):
    gateway, _ = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )

    def document(item):
        text = "No covered dates." if item == 101 else "Statement period: 2026-01-01 to 2026-01-31"
        return {"id": item, "content": text, "custom_fields": []}

    mock_paperless.get_document.side_effect = document
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    gateway.return_value = None
    for item in (101, 102, 103):
        mock_paperless.list_documents.return_value = [{"id": item}]
        response = client.post("/api/covered-date-evidence/background").json()
        assert response["last_document_id"] == item
    retry = client.get("/api/covered-date-evidence/retries").json()["retries"][0]
    assert retry["document_id"] == 101
    assert retry["state"] == "exhausted"
    assert retry["attempts"] == retry["max_attempts"] == 3
    assert retry["next_attempt_at"] is None
    mock_paperless.list_documents.return_value = []
    assert client.post("/api/covered-date-evidence/background").json()["retry_processed"] == 0
    assert gateway.await_count == 3
    gateway.return_value = {"candidates": []}
    manual = client.post("/api/covered-date-evidence/analyze", json={"document_ids": [101]}).json()
    assert manual["complete"] is True
    assert client.get("/api/covered-date-evidence/retries").json()["retries"] == []


def test_retry_fetch_failure_is_visible_and_does_not_block_new_documents(
    client, mock_paperless, configured, monkeypatch
):
    gateway, _ = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}]
    gateway.return_value = None
    client.post("/api/covered-date-evidence/background")

    def document(item):
        if item == 101:
            raise RuntimeError("synthetic Paperless failure")
        return {"id": item, "content": "", "custom_fields": []}

    mock_paperless.get_document.side_effect = document
    mock_paperless.list_documents.return_value = [{"id": 102}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["last_document_id"] == 102
    assert response["retry_failures"] == [{"document_id": 101, "code": "document_error"}]
    retry = client.get("/api/covered-date-evidence/retries").json()["retries"][0]
    assert retry["attempts"] == 2 and retry["last_error"] == "document_error"


def test_crash_after_persistence_does_not_repeat_failed_provider_call(
    client, mock_paperless, configured, monkeypatch
):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
        CoveredDatesStore,
        LeaseLostError,
    )

    gateway, _ = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}]
    gateway.return_value = None
    advance = CoveredDatesStore.advance_cursor

    def interrupted(*args, **kwargs):
        raise LeaseLostError("simulated crash before cursor advance")

    monkeypatch.setattr(CoveredDatesStore, "advance_cursor", interrupted)
    assert client.post("/api/covered-date-evidence/background").status_code == 409
    monkeypatch.setattr(CoveredDatesStore, "advance_cursor", advance)
    assert client.post("/api/covered-date-evidence/background").json()["last_document_id"] == 101
    assert gateway.await_count == 1
    retry = client.get("/api/covered-date-evidence/retries").json()["retries"][0]
    assert retry["attempts"] == 1


def test_due_retries_pause_while_ai_is_disabled(client, mock_paperless, configured, monkeypatch):
    gateway, _ = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    gateway.return_value = None
    mock_paperless.list_documents.return_value = [{"id": 101}]
    client.post("/api/covered-date-evidence/background")
    client.put("/api/settings", json={"covered_date_ai_enabled": False})
    mock_paperless.list_documents.return_value = [{"id": 102}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["last_document_id"] == 102
    assert response["retry_processed"] == 0
    assert gateway.await_count == 1
    client.put("/api/settings", json={"covered_date_ai_enabled": True})
    mock_paperless.list_documents.return_value = []
    gateway.return_value = {"candidates": []}
    assert client.post("/api/covered-date-evidence/background").json()["retry_processed"] == 1
    assert client.get("/api/covered-date-evidence/101").json()["background_retry"] is None


def test_retry_queue_paginates_and_new_failures_wait_for_backoff(
    client, mock_paperless, configured
):
    gateway, path = configured
    gateway.return_value = None
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = [{"id": 101}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.list_documents.return_value = []
    assert client.post("/api/covered-date-evidence/background").json()["retry_processed"] == 0
    assert gateway.await_count == 1

    import sqlite3

    with sqlite3.connect(path) as connection:
        deployment = connection.execute(
            "SELECT deployment_id FROM covered_date_background_retry LIMIT 1"
        ).fetchone()[0]
        connection.executemany(
            "INSERT INTO covered_date_background_retry VALUES (?, ?, ?, ?, ?, ?)",
            [(deployment, item, 3, None, "invalid", f"token-{item}") for item in range(200, 300)],
        )
    first = client.get("/api/covered-date-evidence/retries").json()
    assert len(first["retries"]) == 100
    assert first["truncated"] is True and first["next_offset"] == 100
    second = client.get("/api/covered-date-evidence/retries?offset=100").json()
    assert len(second["retries"]) == 1
    assert second["truncated"] is False and second["next_offset"] is None


def test_invalid_model_output_and_missing_ocr_have_distinct_retry_reasons(
    client, mock_paperless, configured
):
    gateway, _ = configured
    gateway.return_value = {"unexpected": True}
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    mock_paperless.get_document.side_effect = lambda item: {
        "id": item,
        "content": "No covered dates." if item == 101 else "",
        "custom_fields": [],
    }
    mock_paperless.list_documents.return_value = [{"id": 101}, {"id": 102}]
    assert client.post("/api/covered-date-evidence/background").json()["processed"] == 2
    reasons = {
        item["document_id"]: item["last_error"]
        for item in client.get("/api/covered-date-evidence/retries").json()["retries"]
    }
    assert reasons == {101: "invalid", 102: "ocr_unavailable"}


def test_interrupted_provider_attempts_are_reserved_and_bounded(
    client, mock_paperless, configured, monkeypatch
):
    gateway, _ = configured
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.document_sources.covered_dates_store.BACKGROUND_RETRY_DELAYS",
        (0, 0),
    )
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    gateway.side_effect = RuntimeError("synthetic interrupted request")
    mock_paperless.list_documents.return_value = [{"id": 101}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["last_document_id"] == 101
    assert response["new_failures"] == [{"document_id": 101, "code": "document_error"}]
    mock_paperless.list_documents.return_value = []
    client.post("/api/covered-date-evidence/background")
    client.post("/api/covered-date-evidence/background")
    assert client.post("/api/covered-date-evidence/background").json()["retry_processed"] == 0
    assert gateway.await_count == 3
    retry = client.get("/api/covered-date-evidence/retries").json()["retries"][0]
    assert retry["state"] == "exhausted" and retry["attempts"] == 3


def test_restart_after_reserved_attempt_defers_cursor_to_durable_queue(
    client, mock_paperless, configured
):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    gateway, path = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    store = CoveredDatesStore(path, paperless_deployment_identity("http://paperless.test"))
    assert store.claim_lease("crashed-process", 300)
    assert store.reserve_attempt(101, "crashed-process", due_only=False)
    store.release_lease("crashed-process")
    store.close()

    mock_paperless.list_documents.return_value = [{"id": 101}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["last_document_id"] == 101
    assert response["retry_deferred"] == [101]
    gateway.assert_not_awaited()
    retry = client.get("/api/covered-date-evidence/retries").json()["retries"][0]
    assert retry["attempts"] == 1 and retry["last_error"] == "analysis_interrupted"
    assert client.get("/api/covered-date-evidence/101").json() is None


def test_retry_processing_is_capped_and_new_documents_continue(client, mock_paperless, configured):
    import sqlite3

    gateway, path = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    with sqlite3.connect(path) as connection:
        deployment = connection.execute(
            "SELECT deployment_id FROM covered_date_background_cursor LIMIT 1"
        ).fetchone()[0]
        connection.executemany(
            "INSERT INTO covered_date_background_retry VALUES (?, ?, ?, ?, ?, ?)",
            [(deployment, item, 1, 0, "unavailable", f"token-{item}") for item in range(1, 7)],
        )
    mock_paperless.list_documents.return_value = [{"id": 101}]
    response = client.post("/api/covered-date-evidence/background").json()
    assert response["retry_processed"] == 5
    assert response["processed"] == 1 and response["last_document_id"] == 101
    assert gateway.await_count == 6
    assert len(client.get("/api/covered-date-evidence/retries").json()["retries"]) == 1


def test_shared_producer_save_clears_background_retry(client, mock_paperless, configured):
    from doc_intelligence_hub.modules.document_sources.covered_dates import extract_covered_dates
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore
    from doc_intelligence_hub.modules.statements.correspondent_models import (
        paperless_deployment_identity,
    )

    gateway, path = configured
    mock_paperless.list_documents.return_value = [{"id": 100}]
    client.post("/api/covered-date-evidence/background")
    gateway.return_value = None
    mock_paperless.list_documents.return_value = [{"id": 101}]
    client.post("/api/covered-date-evidence/background")
    assert len(client.get("/api/covered-date-evidence/retries").json()["retries"]) == 1

    store = CoveredDatesStore(path, paperless_deployment_identity("http://paperless.test"))
    try:
        assert store.claim_lease("producer", 300)
        document = {"id": 101}
        result = asyncio.run(
            extract_covered_dates(
                document, [], "Statement period: 2026-01-01 to 2026-01-31", "revision"
            )
        )
        store.save(result, lease_owner="producer")
        assert store.get_retry(101) is None
    finally:
        store.close()
