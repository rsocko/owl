"""Tests for statement tracker endpoints (/api/statements/*)."""

from __future__ import annotations

from unittest.mock import AsyncMock, MagicMock, patch

import httpx
import pytest

from doc_intelligence_hub.api.routers import load_statement_config_from_request
from doc_intelligence_hub.modules.statements.config import resolve_api_token


class TestDocumentPreviewRecovery:
    @pytest.mark.parametrize(
        ("preview_status", "lookup_status", "status", "code"),
        [
            (404, 404, 404, "paperless_document_unavailable"),
            (404, None, 502, "paperless_preview_unavailable"),
            (500, None, 502, "paperless_preview_unavailable"),
            (404, 403, 403, "paperless_access_denied"),
            (403, None, 403, "paperless_access_denied"),
            (401, None, 502, "paperless_authentication_failed"),
            (429, None, 503, "paperless_temporarily_unavailable"),
        ],
    )
    def test_classifies_failures(
        self, client, mock_paperless, preview_status, lookup_status, status, code
    ):
        def error(upstream_status):
            request = httpx.Request("GET", "http://paperless.test/api/documents/99/")
            return httpx.HTTPStatusError(
                "private upstream diagnostic",
                request=request,
                response=httpx.Response(upstream_status, request=request),
            )

        mock_paperless.fetch_document_file.side_effect = error(preview_status)
        if lookup_status:
            mock_paperless.get_document.side_effect = error(lookup_status)
        response = client.get("/api/statements/documents/99/preview")
        assert response.status_code == status
        assert response.json()["error"]["code"] == code
        assert "private upstream diagnostic" not in response.text
        if preview_status in {401, 403, 429}:
            mock_paperless.get_document.assert_not_awaited()

    def test_connection_failure_is_retryable(self, client, mock_paperless):
        mock_paperless.fetch_document_file.side_effect = httpx.ConnectError("connection failed")
        response = client.get("/api/statements/documents/99/preview")
        assert response.status_code == 503
        assert response.json()["error"]["code"] == "paperless_temporarily_unavailable"

    def test_metadata_lookup_classifies_missing_without_claiming_deletion(
        self, client, mock_paperless
    ):
        request = httpx.Request("GET", "http://paperless.test/api/documents/99/")
        mock_paperless.get_document.side_effect = httpx.HTTPStatusError(
            "Not found",
            request=request,
            response=httpx.Response(404, request=request),
        )
        response = client.get("/api/documents/99/metadata")
        assert response.status_code == 404
        assert response.json()["error"]["code"] == "paperless_document_unavailable"
        assert "deleted" not in response.json()["error"]["message"].lower()

    def test_success_still_returns_pdf(self, client, mock_paperless):
        response = client.get("/api/statements/documents/99/preview")
        assert response.status_code == 200
        assert response.content == b"%PDF-1.4"
        assert response.headers["content-type"] == "application/pdf"
        mock_paperless.get_document.assert_not_awaited()


def test_statement_config_uses_runtime_paperless_settings(app, tmp_path):
    config_path = tmp_path / "statements.yaml"
    config_path.write_text(
        """
source:
  mode: paperless
  paperless_url: http://paperless:8000
  api_token_env: UNUSED_TOKEN
runtime:
  database_path: statements.db
"""
    )
    app.state.statement_tracker_config = str(config_path)
    request = MagicMock()
    request.app = app

    config = load_statement_config_from_request(request)

    assert config.source.paperless_url == "http://paperless.test"
    assert resolve_api_token(config) == "test-token"


class TestStatementHealth:
    """Tests for GET /api/statements/health."""

    def test_health_returns_ok(self, client):
        mock_config = MagicMock()
        mock_config.source.mode = "paperless"
        mock_config.source.paperless_url = "http://paperless.test"

        with patch(
            "doc_intelligence_hub.api.routers.statements.load_statement_config_from_request",
            return_value=mock_config,
        ):
            resp = client.get("/api/statements/health")
            assert resp.status_code == 200
            data = resp.json()
            assert data["status"] == "ok"
            assert data["module"] == "statement-tracker"


class TestDiscoveryRun:
    """Tests for POST /api/statements/discovery/run."""

    def test_discovery_run_success(self, client):
        mock_result = MagicMock()
        mock_result.model_dump.return_value = {
            "providers": [{"name": "Electric Co", "key": "electric-co"}],
            "total_documents": 10,
        }

        with patch(
            "doc_intelligence_hub.api.routers.statements.run_discovery",
            new_callable=AsyncMock,
            return_value=mock_result,
        ) as mock_run:
            resp = client.post("/api/statements/discovery/run")
            assert resp.status_code == 200
            data = resp.json()
            assert "providers" in data
            config = mock_run.await_args.args[0]
            assert not isinstance(config, str)


class TestRecommendationsRun:
    """Tests for POST /api/statements/recommendations/run."""

    def test_recommendations_run_success(self, client):
        mock_result = MagicMock()
        mock_result.model_dump.return_value = {
            "recommendations": [
                {"provider_name": "Electric Co", "status": "missing", "days_late": 5}
            ],
        }

        with patch(
            "doc_intelligence_hub.api.routers.statements.run_recommendations",
            new_callable=AsyncMock,
            return_value=mock_result,
        ):
            resp = client.post("/api/statements/recommendations/run?as_of=2026-07-01")
            assert resp.status_code == 200
            data = resp.json()
            assert "recommendations" in data

    def test_recommendations_requires_as_of(self, client):
        resp = client.post("/api/statements/recommendations/run")
        assert resp.status_code == 422


class TestProviderOverrides:
    """Tests for /api/statements/providers/overrides endpoints."""

    def test_get_overrides(self, client):
        mock_config = MagicMock()
        mock_config.runtime.database_path = ":memory:"
        mock_db = MagicMock()
        mock_db.get_provider_overrides.return_value = {"electric-co": {"status": "confirmed"}}

        with (
            patch(
                "doc_intelligence_hub.api.routers.statements.load_statement_config_from_request",
                return_value=mock_config,
            ),
            patch(
                "doc_intelligence_hub.api.routers.statements.Database",
                return_value=mock_db,
            ),
        ):
            resp = client.get("/api/statements/providers/overrides")
            assert resp.status_code == 200
            data = resp.json()
            assert "electric-co" in data

    def test_set_override(self, client):
        mock_config = MagicMock()
        mock_config.runtime.database_path = ":memory:"
        mock_db = MagicMock()

        with (
            patch(
                "doc_intelligence_hub.api.routers.statements.load_statement_config_from_request",
                return_value=mock_config,
            ),
            patch(
                "doc_intelligence_hub.api.routers.statements.Database",
                return_value=mock_db,
            ),
        ):
            resp = client.post(
                "/api/statements/providers/electric-co/override",
                json={"status": "confirmed", "notes": "Verified manually"},
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["status"] == "ok"
            assert data["provider_key"] == "electric-co"
            mock_db.set_provider_override.assert_called_once()

    def test_delete_override(self, client):
        mock_config = MagicMock()
        mock_config.runtime.database_path = ":memory:"
        mock_db = MagicMock()

        with (
            patch(
                "doc_intelligence_hub.api.routers.statements.load_statement_config_from_request",
                return_value=mock_config,
            ),
            patch(
                "doc_intelligence_hub.api.routers.statements.Database",
                return_value=mock_db,
            ),
        ):
            resp = client.delete("/api/statements/providers/electric-co/override")
            assert resp.status_code == 200
            data = resp.json()
            assert data["status"] == "ok"
            mock_db.delete_provider_override.assert_called_once_with("electric-co")


class TestPaperlessUrl:
    """Tests for GET /api/statements/config/paperless-url."""

    def test_get_paperless_url(self, client):
        mock_config = MagicMock()
        mock_config.source.paperless_url = "http://paperless.test:8000"

        with patch(
            "doc_intelligence_hub.api.routers.statements.load_statement_config_from_request",
            return_value=mock_config,
        ):
            resp = client.get("/api/statements/config/paperless-url")
            assert resp.status_code == 200
            data = resp.json()
            assert data["paperless_url"] == "http://paperless.test:8000"


class TestDocumentEndpoints:
    """Tests for /api/statements/documents/* endpoints."""

    def test_document_thumbnail(self, client, mock_paperless):
        resp = client.get("/api/statements/documents/1/thumb")
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "image/png"

    def test_document_preview(self, client, mock_paperless):
        resp = client.get("/api/statements/documents/1/preview")
        assert resp.status_code == 200
        assert resp.headers["content-type"] == "application/pdf"

    @pytest.mark.parametrize("kind", ["thumb", "preview"])
    def test_browser_copy_is_private_and_revalidated(self, client, mock_paperless, kind):
        url = f"/api/statements/documents/1/{kind}"
        first = client.get(url)
        assert first.headers["cache-control"] == "private, no-cache"
        assert first.headers["etag"] == '"checksum"'

        mock_paperless.fetch_document_file.side_effect = None
        mock_paperless.fetch_document_file.return_value = httpx.Response(
            304, headers={"etag": '"checksum"'}
        )
        again = client.get(url, headers={"If-None-Match": '"checksum"'})

        assert again.status_code == 304
        assert again.content == b""
        assert again.headers["etag"] == '"checksum"'
        assert again.headers["cache-control"] == "private, no-cache"
        mock_paperless.fetch_document_file.assert_awaited_with(
            1, kind, validators={"if-none-match": '"checksum"'}
        )


def test_retired_expectation_routes_are_absent(client):
    assert client.get("/api/statements/correspondent-profiles/41/expectations").status_code == 404
    assert (
        client.post("/api/statements/correspondent-profiles/41/expectations", json={}).status_code
        == 404
    )
    assert (
        client.patch("/api/statements/document-expectations/legacy-id", json={}).status_code == 404
    )
    assert (
        client.post("/api/statements/document-expectations/legacy-id/policy-preview").status_code
        == 404
    )
    assert (
        client.post("/api/statements/policy-corrections/event-id/undo", json={}).status_code == 404
    )
