from __future__ import annotations

from unittest.mock import AsyncMock, patch

import httpx
import pytest

from doc_intelligence_hub.modules.statements.correspondent_models import (
    DocumentExpectationSignalsV1,
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.database import Database


def _configure_statement_database(app, tmp_path, *, tyrion_base_url: str | None = None) -> str:
    database_path = str(tmp_path / "correspondent-policy.db")
    config_path = tmp_path / "statements.yaml"
    lines = [
        "source:",
        "  mode: paperless",
        "  paperless_url: http://paperless.test",
        "runtime:",
        f"  database_path: '{database_path}'",
    ]
    if tyrion_base_url is not None:
        lines.extend(["external_signals:", f"  base_url: {tyrion_base_url}"])
    config_path.write_text(
        "\n".join(lines),
        encoding="utf-8",
    )
    app.state.statement_tracker_config = str(config_path)
    app.state.statement_tracker_config_loaded = None
    return database_path


def test_profile_and_acquisition_contract(client, app, mock_paperless, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]

    sync = client.post("/api/statements/correspondent-profiles/sync")
    assert sync.status_code == 200
    assert sync.json()["created"] == 1

    profile_update = client.patch(
        "/api/statements/correspondent-profiles/42",
        json={
            "review_status": "reviewed",
            "aliases": ["Example Financial"],
            "notes": "Use the reviewed checking-series policy.",
            "profile_defaults": {
                "title_convention": {
                    "template": "{correspondent} - {kind} - {document_date}",
                    "date_basis": "document_date",
                    "example": "Example Bank - Statement - 2026-08-22",
                },
                "metadata_policy": {"all_of": [7]},
            },
            "observed_summary": {
                "document_count": 12,
                "candidate_series_count": 2,
            },
        },
    )
    assert profile_update.status_code == 200
    profile = profile_update.json()
    assert profile["current_name"] == "Example Bank"
    assert profile["aliases"] == ["Example Financial"]
    assert profile["profile_defaults"]["metadata_policy"]["all_of"] == [7]
    assert profile["observed_summary"]["document_count"] == 12
    assert "deployment_id" not in profile

    source = client.post(
        "/api/statements/acquisition-sources",
        json={
            "channel": "portal_manual",
            "delivery_mode": "pull",
            "portal_url": "https://example.test/statements",
            "instructions": "Sign in and download the monthly PDF.",
        },
    )
    assert source.status_code == 201
    source_id = source.json()["id"]
    source_update = client.patch(
        f"/api/statements/acquisition-sources/{source_id}",
        json={"automation_state": "available"},
    )
    assert source_update.status_code == 200
    assert source_update.json()["automation_state"] == "available"


def test_sync_marks_deleted_correspondent_orphaned(client, app, mock_paperless, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Old Name"}]
    assert client.post("/api/statements/correspondent-profiles/sync").status_code == 200

    mock_paperless.list_correspondents.return_value = [{"id": 84, "name": "Old Name"}]
    result = client.post("/api/statements/correspondent-profiles/sync")

    assert result.status_code == 200
    assert result.json()["orphaned"] == 1
    profiles = client.get("/api/statements/correspondent-profiles").json()
    by_id = {profile["correspondent_id"]: profile for profile in profiles}
    assert by_id[42]["lifecycle_status"] == "orphaned"
    assert by_id[84]["lifecycle_status"] == "active"


def test_correspondent_analysis_is_explainable_and_read_only(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": month,
            "title": f"Example Bank Statement 2026-{month:02d}",
            "correspondent": 42,
            "document_type": 3,
            "created_date": f"2026-{month:02d}-03",
            "added": f"2026-{month:02d}-04T08:00:00Z",
            "tags": [7],
        }
        for month in range(1, 5)
    ]
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/statements/correspondent-profiles/sync").status_code == 200

    response = client.post("/api/statements/correspondent-profiles/analyze")

    assert response.status_code == 200
    result = response.json()[0]
    assert result["correspondent_id"] == 42
    assert result["observed_summary"]["document_count"] == 4
    assert result["suggestions"][0]["expectation_mode"] == "recurring"
    assert result["suggestions"][0]["title"]["coverage"] == 1
    assert result["suggestions"][0]["metadata"]["policy"]["all_of"] == [7]
    profile = client.get("/api/statements/correspondent-profiles/42").json()
    assert profile["observed_summary"] == result["observed_summary"]
    assert profile["last_analyzed_at"] == result["analyzed_at"]
    assert mock_paperless.update_document.await_count == 0
    assert mock_paperless.aclose.await_count == 1

    single = client.post("/api/statements/correspondent-profiles/42/analyze")
    assert single.status_code == 200
    mock_paperless.list_documents.assert_awaited_with(correspondent_id=42, include_content=False)
    assert mock_paperless.aclose.await_count == 2


def test_correspondent_analysis_uses_stored_masked_account_identifiers(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"}
    ]
    mock_paperless.list_documents.return_value = [
        {
            "id": document_id,
            "title": f"Checking Statement 2026-{month:02d}",
            "correspondent": 42,
            "document_type": 3,
            "created_date": f"2026-{month:02d}-03",
            "tags": [7],
            "custom_fields": [{"field": 9, "value": f"ending {account}"}],
        }
        for document_id, account, month in (
            (1, 1234, 1),
            (2, 1234, 2),
            (3, 5678, 1),
            (4, 5678, 2),
        )
    ]
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/statements/correspondent-profiles/sync").status_code == 200

    response = client.post("/api/statements/correspondent-profiles/42/analyze")

    assert response.status_code == 200
    assert len(response.json()["suggestions"]) == 2
    assert response.json()["account_identifiers"] == {
        "extraction_requested": False,
        "stored_document_count": 4,
        "extracted_document_count": 0,
        "unresolved_document_count": 0,
        "extraction_failed_document_count": 0,
    }
    mock_paperless.get.assert_not_awaited()


def test_correspondent_analysis_can_extract_missing_identifiers_without_writing(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": document_id,
            "title": f"Checking Statement 2026-{month:02d}",
            "correspondent": 42,
            "document_type": 3,
            "created_date": f"2026-{month:02d}-03",
            "tags": [7],
            "custom_fields": [],
        }
        for document_id, month in ((1, 1), (2, 2), (3, 1), (4, 2))
    ]
    mock_paperless.get.side_effect = lambda path: {
        "content": f"Account #****{'1234' if int(path.split('/')[-2]) <= 2 else '5678'}"
    }
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/statements/correspondent-profiles/sync").status_code == 200

    response = client.post(
        "/api/statements/correspondent-profiles/42/analyze?extract_missing_account_identifiers=true"
    )

    assert response.status_code == 200
    assert len(response.json()["suggestions"]) == 2
    assert response.json()["account_identifiers"] == {
        "extraction_requested": True,
        "stored_document_count": 0,
        "extracted_document_count": 4,
        "unresolved_document_count": 0,
        "extraction_failed_document_count": 0,
    }
    assert mock_paperless.get.await_count == 4
    mock_paperless.update_custom_fields.assert_not_awaited()

    # OCR text already in the listing is reused instead of refetched per document.
    for item in mock_paperless.list_documents.return_value:
        item["content"] = mock_paperless.get.side_effect(f"/api/documents/{item['id']}/")["content"]
    mock_paperless.get.reset_mock()
    listed = client.post(
        "/api/statements/correspondent-profiles/42/analyze?extract_missing_account_identifiers=true"
    )

    assert listed.status_code == 200
    assert listed.json()["account_identifiers"] == response.json()["account_identifiers"]
    mock_paperless.get.assert_not_awaited()
    mock_paperless.list_documents.assert_awaited_with(correspondent_id=42, include_content=True)


def test_acquisition_source_rejects_credential_bearing_url(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)

    response = client.post(
        "/api/statements/acquisition-sources",
        json={
            "channel": "portal_manual",
            "delivery_mode": "pull",
            "portal_url": "https://user:secret@example.test/path?account=123",
        },
    )

    assert response.status_code == 422


def test_external_candidate_poll_and_review_contract(client, app, tmp_path) -> None:
    database_path = _configure_statement_database(
        app, tmp_path, tyrion_base_url="https://tyrion.test"
    )
    database = Database(database_path)
    try:
        database.reconcile_correspondents(
            paperless_deployment_identity("http://paperless.test"),
            [{"id": 42, "name": "Example Bank"}],
        )
    finally:
        database.close()
    snapshot = DocumentExpectationSignalsV1.model_validate(
        {
            "contractVersion": "1",
            "connectorRef": "opaque-connector",
            "sourceGeneration": "opaque-generation",
            "sourceAsOf": "2026-08-23T00:00:00Z",
            "completeness": "complete",
            "signals": [
                {
                    "seriesRef": "opaque-series",
                    "kind": "accountStatementCandidate",
                    "active": True,
                    "displayHint": "Credit account",
                    "cadence": None,
                    "nextExpectedDate": None,
                    "confidence": 0.6,
                    "basis": ["active_non_cash_account"],
                }
            ],
        }
    )
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        source_client.fetch = AsyncMock(return_value=snapshot)
        source_client.close = AsyncMock()
        response = client.post(
            "/api/statements/external-candidates/poll",
            json={
                "source_generation": "opaque-generation",
            },
        )

    assert response.status_code == 200
    assert response.json() == {
        "source_generation": "opaque-generation",
        "idempotent": False,
        "active_candidates": 1,
        "deactivated_candidates": 0,
    }
    source_client.fetch.assert_awaited_once_with("opaque-generation")

    candidates = client.get("/api/statements/external-candidates")
    assert candidates.status_code == 200
    candidate = candidates.json()[0]
    assert candidate["display_hint"] == "Credit account"
    assert candidate["recurrence_evidence"] == "high"
    assert "series_ref" not in candidate
    assert "connector_ref" not in candidate

    mapped = client.put(
        f"/api/statements/external-candidates/{candidate['id']}/review",
        json={"outcome": "mapped", "correspondent_id": 42, "expectation_ids": []},
    )
    assert mapped.status_code == 200
    assert mapped.json()["outcome"] == "mapped"
    assert mapped.json()["correspondent_id"] == 42
    assert mapped.json()["expectation_ids"] == []

    reviewed = client.put(
        f"/api/statements/external-candidates/{candidate['id']}/review",
        json={"outcome": "ambiguous"},
    )
    assert reviewed.status_code == 200
    assert reviewed.json()["outcome"] == "ambiguous"

    documentless = client.put(
        f"/api/statements/external-candidates/{candidate['id']}/review",
        json={"outcome": "not_applicable", "correspondent_id": 42},
    )
    assert documentless.status_code == 200
    assert documentless.json()["outcome"] == "not_applicable"
    assert documentless.json()["expectation_id"] is None
    assert documentless.json()["expectation_ids"] == []


def test_saved_external_connection_drives_candidate_sync(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    saved = client.put(
        "/api/statements/external-candidates/connection",
        json={
            "base_url": "https://tyrion-ui.test",
            "api_token": "saved-secret",
            "verify_ssl": True,
            "timeout_seconds": 45,
        },
    )
    assert saved.status_code == 200
    assert saved.json() == {
        "configured": True,
        "source": "saved",
        "base_url": "https://tyrion-ui.test",
        "token_configured": True,
        "verify_ssl": True,
        "timeout_seconds": 45,
        "last_source_generation": None,
        "last_source_as_of": None,
        "last_synced_at": None,
        "last_tested_at": None,
        "last_test_status": None,
    }
    assert "saved-secret" not in saved.text

    snapshot = DocumentExpectationSignalsV1.model_validate(
        {
            "contractVersion": "1",
            "connectorRef": "saved-connector",
            "sourceGeneration": "generation-2",
            "sourceAsOf": "2026-08-23T10:00:00Z",
            "completeness": "complete",
            "signals": [],
        }
    )
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        source_client.fetch_latest = AsyncMock(return_value=snapshot)
        source_client.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/sync")

    assert response.status_code == 200
    client_type.assert_called_once_with(
        "https://tyrion-ui.test",
        api_token="saved-secret",
        verify_ssl=True,
        timeout_seconds=45,
    )
    source_client.fetch_latest.assert_awaited_once_with()

    connection = client.get("/api/statements/external-candidates/connection")
    assert connection.status_code == 200
    assert connection.json()["last_source_generation"] == "generation-2"
    assert connection.json()["last_source_as_of"] == "2026-08-23T10:00:00Z"


def test_external_connection_test_uses_effective_configuration_without_syncing(
    client, app, tmp_path
) -> None:
    _configure_statement_database(app, tmp_path, tyrion_base_url="https://tyrion.test")
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        from doc_intelligence_hub.modules.statements.external_signals import ConnectorHealth

        source_client.check_health = AsyncMock(
            return_value=ConnectorHealth.model_validate(
                {
                    "contractVersion": "1.1",
                    "status": "ok",
                    "mode": "live",
                    "reachable": True,
                    "authenticated": True,
                    "authState": "connected",
                }
            )
        )
        source_client.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/connection/test")

    assert response.status_code == 200
    assert response.json()["status"] == "connected"
    assert response.json()["monarch_status"] == "authenticated"
    assert response.json()["monarch_mode"] == "live"
    assert response.json()["checked_at"]
    client_type.assert_called_once_with(
        "https://tyrion.test",
        api_token=None,
        verify_ssl=True,
        timeout_seconds=30,
    )
    source_client.check_health.assert_awaited_once_with()
    assert client.get("/api/statements/external-candidates").json() == []
    connection = client.get("/api/statements/external-candidates/connection").json()
    assert connection["last_source_generation"] is None
    assert connection["last_synced_at"] is None
    assert connection["last_tested_at"] == response.json()["checked_at"]
    assert connection["last_test_status"] == "connected"


def test_deployment_managed_connection_reports_synced_snapshot(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path, tyrion_base_url="https://tyrion.test")
    snapshot = DocumentExpectationSignalsV1.model_validate(
        {
            "contractVersion": "1",
            "connectorRef": "deployment-connector",
            "sourceGeneration": "generation-1",
            "sourceAsOf": "2026-08-23T10:00:00Z",
            "completeness": "complete",
            "signals": [],
        }
    )
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        client_type.return_value.fetch_latest = AsyncMock(return_value=snapshot)
        client_type.return_value.close = AsyncMock()
        assert client.post("/api/statements/external-candidates/sync").status_code == 200
    connection = client.get("/api/statements/external-candidates/connection").json()
    assert connection["source"] == "configuration"
    assert connection["last_source_as_of"] == "2026-08-23T10:00:00Z"


@pytest.mark.parametrize(
    ("auth_state", "status", "expected"),
    [
        ("unauthenticated", "ok", "authentication_required"),
        ("expired", "degraded", "expired"),
        ("degraded", "degraded", "degraded"),
    ],
)
def test_external_connection_reports_bridge_session_state(
    client, app, tmp_path, auth_state, status, expected
) -> None:
    from doc_intelligence_hub.modules.statements.external_signals import ConnectorHealth

    _configure_statement_database(app, tmp_path, tyrion_base_url="https://tyrion.test")
    health = ConnectorHealth.model_validate(
        {
            "contractVersion": "1.1",
            "status": status,
            "mode": "demo",
            "reachable": True,
            "authenticated": False,
            "authState": auth_state,
        }
    )
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        client_type.return_value.check_health = AsyncMock(return_value=health)
        client_type.return_value.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/connection/test")

    assert response.status_code == 200
    assert response.json()["status"] == "connected"
    assert response.json()["monarch_status"] == expected
    assert response.json()["monarch_mode"] == "demo"


def test_external_connection_distinguishes_bridge_failure(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path, tyrion_base_url="https://tyrion.test")
    request = httpx.Request("GET", "https://tyrion.test/api/connector/v1/health")
    upstream = httpx.Response(502, json={"error": {"code": "bridge_unavailable"}}, request=request)
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        client_type.return_value.check_health = AsyncMock(
            side_effect=httpx.HTTPStatusError("failure", request=request, response=upstream)
        )
        client_type.return_value.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/connection/test")

    assert response.status_code == 200
    assert response.json()["status"] == "connected"
    assert response.json()["monarch_status"] == "unknown"


def test_external_connection_does_not_confirm_unrecognized_health(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path, tyrion_base_url="https://tyrion.test")
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        client_type.return_value.check_health = AsyncMock(return_value=None)
        client_type.return_value.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/connection/test")

    assert response.status_code == 200
    assert response.json()["status"] == "unverified"
    assert response.json()["monarch_status"] == "unknown"


@pytest.mark.parametrize(
    ("upstream_status", "expected_message"),
    [
        (
            401,
            "Tyrion rejected the saved credentials. Update the Tyrion API token in Settings.",
        ),
        (
            403,
            "Tyrion rejected the saved credentials. Update the Tyrion API token in Settings.",
        ),
        (
            404,
            "Tyrion's candidate endpoint was not found. Check the Tyrion base URL and version.",
        ),
    ],
)
def test_external_connection_test_sanitizes_upstream_errors(
    client, app, tmp_path, caplog, upstream_status, expected_message
) -> None:
    _configure_statement_database(app, tmp_path)
    secret = "never-return-or-log-this-token"
    assert (
        client.put(
            "/api/statements/external-candidates/connection",
            json={
                "base_url": "https://tyrion.test",
                "api_token": secret,
            },
        ).status_code
        == 200
    )
    request = httpx.Request("GET", "https://tyrion.test/api/connector/v1/health")
    upstream_response = httpx.Response(upstream_status, request=request)
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        source_client.check_health = AsyncMock(
            side_effect=httpx.HTTPStatusError(
                "Upstream failure",
                request=request,
                response=upstream_response,
            )
        )
        source_client.close = AsyncMock()
        response = client.post("/api/statements/external-candidates/connection/test")

    assert response.status_code == 502
    assert response.json()["error"] == {
        "code": "external_signal_source_failed",
        "message": expected_message,
        "details": {"upstream_status": upstream_status},
    }
    assert secret not in response.text
    last_test = client.get("/api/statements/external-candidates/connection").json()
    assert last_test["last_tested_at"]
    assert last_test["last_test_status"] == "failed"
    assert (
        client.put(
            "/api/statements/external-candidates/connection",
            json={"base_url": "https://tyrion.test"},
        ).json()["last_tested_at"]
        is None
    )
    assert secret not in caplog.text
    source_client.check_health.assert_awaited_once_with()


def test_candidate_sync_requires_saved_connection(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)

    response = client.post("/api/statements/external-candidates/sync")

    assert response.status_code == 409
    assert response.json()["error"]["code"] == "external_signal_source_not_configured"


def test_candidate_sync_reports_rejected_tyrion_credentials(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    assert (
        client.put(
            "/api/statements/external-candidates/connection",
            json={
                "base_url": "https://tyrion.test",
                "api_token": "expired-secret",
            },
        ).status_code
        == 200
    )
    request = httpx.Request(
        "GET", "https://tyrion.test/api/connector/v1/document-expectation-signals"
    )
    response = httpx.Response(401, request=request)
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        source_client.fetch_latest = AsyncMock(
            side_effect=httpx.HTTPStatusError(
                "Unauthorized",
                request=request,
                response=response,
            )
        )
        source_client.close = AsyncMock()
        result = client.post("/api/statements/external-candidates/sync")

    assert result.status_code == 502
    assert result.json()["error"] == {
        "code": "external_signal_source_failed",
        "message": (
            "Tyrion rejected the saved credentials. Update the Tyrion API token in Settings."
        ),
        "details": {"upstream_status": 401},
    }
    assert "expired-secret" not in result.text


def test_candidate_sync_reports_missing_tyrion_snapshot(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    assert (
        client.put(
            "/api/statements/external-candidates/connection",
            json={
                "base_url": "https://tyrion.test",
                "api_token": "valid-secret",
            },
        ).status_code
        == 200
    )
    request = httpx.Request(
        "GET", "https://tyrion.test/api/connector/v1/document-expectation-signals"
    )
    response = httpx.Response(
        404,
        request=request,
        json={
            "error": {
                "code": "source_generation_not_found",
                "message": "Source generation was not found",
            }
        },
    )
    with patch(
        "doc_intelligence_hub.api.routers.statements.DocumentExpectationSignalsClient"
    ) as client_type:
        source_client = client_type.return_value
        source_client.fetch_latest = AsyncMock(
            side_effect=httpx.HTTPStatusError(
                "Not found",
                request=request,
                response=response,
            )
        )
        source_client.close = AsyncMock()
        result = client.post("/api/statements/external-candidates/sync")

    assert result.status_code == 502
    assert result.json()["error"] == {
        "code": "external_signal_source_failed",
        "message": (
            "Tyrion is connected, but it has not published candidate data yet. "
            "Sync Tyrion's finance data, then try again."
        ),
        "details": {"upstream_status": 404},
    }


def test_external_connection_does_not_send_saved_token_to_new_origin(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    assert (
        client.put(
            "/api/statements/external-candidates/connection",
            json={
                "base_url": "https://tyrion-one.test",
                "api_token": "origin-one-secret",
            },
        ).status_code
        == 200
    )

    changed = client.put(
        "/api/statements/external-candidates/connection",
        json={
            "base_url": "https://tyrion-two.test",
        },
    )

    assert changed.status_code == 200
    assert changed.json()["token_configured"] is False


def test_external_connection_rejects_token_over_plain_http(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)

    response = client.put(
        "/api/statements/external-candidates/connection",
        json={
            "base_url": "http://tyrion.test",
            "api_token": "insecure-secret",
        },
    )

    assert response.status_code == 422
    assert "insecure-secret" not in response.text


def test_cross_correspondent_series_merge_fails_before_mutation(client, app, tmp_path) -> None:
    database_path = _configure_statement_database(app, tmp_path)
    database = Database(database_path)
    try:
        database.create_series("source", "Checking", "Bank One", correspondent_id=42)
        database.create_series("target", "Savings", "Bank Two", correspondent_id=84)
        database.add_documents_to_series(
            "source",
            [{"document_id": "doc-1", "title": "Statement"}],
        )
    finally:
        database.close()

    response = client.post(
        "/api/statements/series/merge",
        json={"source_series_id": "source", "target_series_id": "target"},
    )

    assert response.status_code == 409
    database = Database(database_path)
    try:
        assert [item["document_id"] for item in database.get_series_documents("source")] == [
            "doc-1"
        ]
        assert database.get_series_documents("target") == []
    finally:
        database.close()


def test_candidate_overrides_require_existing_profile(client, app, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)

    for response in (
        client.get("/api/statements/correspondent-profiles/42/candidate-overrides"),
        client.put(
            "/api/statements/correspondent-profiles/42/candidate-overrides",
            json={"document_ids": [1], "group_key": "household-bills"},
        ),
        client.request(
            "DELETE",
            "/api/statements/correspondent-profiles/42/candidate-overrides",
            json={"document_ids": [1]},
        ),
    ):
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "correspondent_profile_not_found"


def test_candidate_overrides_merge_exclude_and_clear(client, app, mock_paperless, tmp_path) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    sync = client.post("/api/statements/correspondent-profiles/sync")
    assert sync.status_code == 200

    assert client.get("/api/statements/correspondent-profiles/42/candidate-overrides").json() == []

    merge = client.put(
        "/api/statements/correspondent-profiles/42/candidate-overrides",
        json={"document_ids": [1, 2], "group_key": "household-bills"},
    )
    assert merge.status_code == 200
    merged = merge.json()
    assert {item["document_id"] for item in merged} == {1, 2}
    assert all(item["group_key"] == "household-bills" for item in merged)
    assert all(item["excluded"] is False for item in merged)

    exclude = client.put(
        "/api/statements/correspondent-profiles/42/candidate-overrides",
        json={"document_ids": [3], "excluded": True},
    )
    assert exclude.status_code == 200
    excluded_entry = next(item for item in exclude.json() if item["document_id"] == 3)
    assert excluded_entry["excluded"] is True

    listed = client.get("/api/statements/correspondent-profiles/42/candidate-overrides").json()
    assert {item["document_id"] for item in listed} == {1, 2, 3}

    cleared = client.request(
        "DELETE",
        "/api/statements/correspondent-profiles/42/candidate-overrides",
        json={"document_ids": [3]},
    )
    assert cleared.status_code == 200
    assert cleared.json() == {"cleared": 1}

    remaining = client.get("/api/statements/correspondent-profiles/42/candidate-overrides").json()
    assert {item["document_id"] for item in remaining} == {1, 2}


def test_candidate_override_requires_group_key_or_excluded(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_statement_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/statements/correspondent-profiles/sync").status_code == 200

    response = client.put(
        "/api/statements/correspondent-profiles/42/candidate-overrides",
        json={"document_ids": [1]},
    )

    assert response.status_code == 422
