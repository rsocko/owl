from __future__ import annotations

import asyncio
import time
from unittest.mock import AsyncMock, MagicMock

import httpx
from fastapi.testclient import TestClient
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader
from starlette.responses import StreamingResponse

from doc_intelligence_hub.core.paperless import PaperlessClient, shared
from doc_intelligence_hub.core.performance import METRIC_VIEWS, PerformanceTelemetry


def test_real_paperless_metrics_and_app_shutdown(app, mock_paperless, monkeypatch):
    from doc_intelligence_hub.api import app as app_module

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    telemetry = PerformanceTelemetry(provider)
    real_client = httpx.AsyncClient

    def handle(request):
        return httpx.Response(
            200, json={"count": 1, "next": None, "results": [{"id": 42, "name": "private-value"}]}
        )

    class Client(real_client):
        def __init__(self, **kwargs):
            super().__init__(**kwargs, transport=httpx.MockTransport(handle))

    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setattr(app_module, "PerformanceTelemetry", lambda: telemetry)
    monkeypatch.setattr(httpx, "AsyncClient", Client)

    @app.get("/telemetry-test")
    async def probe():
        client = PaperlessClient(
            "http://paperless.test", "private-token", shared=True, cache_taxonomies=True
        )
        await client.list_tags()
        await client.list_tags()
        return {"ok": True}

    observers_before = len(shared._observers)
    with TestClient(app) as client:
        assert len(shared._observers) == observers_before + 1
        assert client.get("/telemetry-test?private=secret").status_code == 200
        metrics = reader.get_metrics_data()
        data = {
            metric.name: metric.data.data_points
            for resource in metrics.resource_metrics
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }
        paperless = data["owl.paperless.request.duration"]
        cache = data["owl.paperless.cache"]
        assert len(paperless) == 1
        assert paperless[0].attributes == {"method": "GET", "resource": "tags", "status": "200"}
        assert paperless[0].count == 1
        assert {p.attributes["result"]: p.value for p in cache} == {"miss": 1, "hit": 1}
        assert "private-token" not in repr(data)
        assert "private-value" not in repr(data)
        assert "secret" not in repr(data)
        pooled = list(shared._pool.values())
        assert pooled and all(not c.is_closed for c in pooled)
    assert len(shared._observers) == observers_before
    assert all(c.is_closed for c in pooled)
    assert app.state.performance_telemetry is None


def test_streamed_response_records_first_byte_before_total_and_full_size(
    app, mock_paperless, monkeypatch
):
    from doc_intelligence_hub.api import app as app_module
    from doc_intelligence_hub.core.paperless import client as paperless_module

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], views=METRIC_VIEWS, shutdown_on_exit=False)
    telemetry = PerformanceTelemetry(provider)
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setattr(app_module, "PerformanceTelemetry", lambda: telemetry)
    monkeypatch.setattr(
        paperless_module, "close_shared_paperless_clients", AsyncMock(), raising=False
    )

    async def chunks():
        yield b"a" * 2000
        await asyncio.sleep(0.05)
        yield b"b" * 3000

    @app.get("/stream-test")
    async def probe():
        return StreamingResponse(chunks())

    with TestClient(app) as client:
        assert len(client.get("/stream-test").content) == 5000
        points = {
            metric.name: point
            for resource in reader.get_metrics_data().resource_metrics
            for scope in resource.scope_metrics
            for metric in scope.metrics
            for point in metric.data.data_points
            if point.attributes.get("route") == "/stream-test"
        }
    assert points["owl.http.server.response.body.size"].sum == 5000
    assert 1024 in points["owl.http.server.response.body.size"].explicit_bounds
    first_byte = points["owl.http.server.time_to_first_byte"].sum
    assert points["owl.http.server.duration"].sum - first_byte >= 0.04


def test_source_document_metrics_distinguish_validated_modes(app, mock_paperless, monkeypatch):
    from doc_intelligence_hub.api import app as app_module
    from doc_intelligence_hub.api.routers import document_sources

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    telemetry = PerformanceTelemetry(provider)
    database = MagicMock()
    database.get_source.return_value = object()
    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setattr(app_module, "PerformanceTelemetry", lambda: telemetry)
    monkeypatch.setattr(document_sources, "_database", lambda request: database)
    monkeypatch.setattr(document_sources, "_source_documents", AsyncMock(return_value=[]))

    with TestClient(app) as client:
        assert (
            client.get("/api/sources/42/documents?include_ocr=false&private=secret").status_code
            == 200
        )
        assert client.get("/api/sources/43/documents").status_code == 200
        assert client.get("/api/sources/44/documents?include_ocr=invalid").status_code == 422
        data = reader.get_metrics_data()
        for name in (
            "owl.http.server.duration",
            "owl.http.server.time_to_first_byte",
            "owl.http.server.response.body.size",
        ):
            points = [
                point
                for resource in data.resource_metrics
                for scope in resource.scope_metrics
                for metric in scope.metrics
                if metric.name == name
                for point in metric.data.data_points
                if point.attributes.get("route") == "/api/sources/{correspondent_id}/documents"
            ]
            assert {(p.attributes.get("mode"), p.attributes["status"]) for p in points} == {
                ("metadata", "200"),
                ("full", "200"),
                (None, "422"),
            }
            assert "secret" not in repr(points)
    provider.shutdown()


def test_lifespan_registers_metrics_and_removes_observer(app, mock_paperless, monkeypatch):
    from doc_intelligence_hub.api import app as app_module
    from doc_intelligence_hub.core.paperless import client as paperless_module

    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    telemetry = PerformanceTelemetry(provider)
    observers = []
    close_clients = AsyncMock()

    def add_observer(observer):
        observers.append(observer)
        return lambda: observers.remove(observer)

    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setattr(app_module, "PerformanceTelemetry", lambda: telemetry)
    monkeypatch.setattr(paperless_module, "add_paperless_observer", add_observer, raising=False)
    monkeypatch.setattr(
        paperless_module, "close_shared_paperless_clients", close_clients, raising=False
    )

    with TestClient(app) as client:
        assert len(observers) == 1
        observers[0](
            "request", {"method": "GET", "resource": "tags", "status": 200, "duration_ms": 5}
        )
        assert client.get("/api/settings").status_code == 200
        metrics = reader.get_metrics_data()
        names = {
            metric.name
            for resource in metrics.resource_metrics
            for scope in resource.scope_metrics
            for metric in scope.metrics
        }
        assert {"owl.http.server.duration", "owl.paperless.request.duration"} <= names
    assert not observers
    assert app.state.performance_telemetry is None
    close_clients.assert_awaited_once()


def test_disabled_telemetry_never_constructs_exporter(app, mock_paperless, monkeypatch):
    from doc_intelligence_hub.api import app as app_module
    from doc_intelligence_hub.core.paperless import client as paperless_module

    monkeypatch.delenv("OTEL_EXPORTER_OTLP_ENDPOINT", raising=False)
    monkeypatch.setattr(
        paperless_module, "close_shared_paperless_clients", AsyncMock(), raising=False
    )

    def unexpected_exporter():
        raise AssertionError("disabled telemetry must not create an exporter")

    monkeypatch.setattr(app_module, "PerformanceTelemetry", unexpected_exporter)
    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert app.state.performance_telemetry is None


def test_exporter_initialization_failure_does_not_prevent_startup(
    app, mock_paperless, monkeypatch, caplog
):
    from doc_intelligence_hub.api import app as app_module
    from doc_intelligence_hub.core.paperless import client as paperless_module

    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:4318")
    monkeypatch.setattr(
        paperless_module, "add_paperless_observer", lambda observer: None, raising=False
    )
    monkeypatch.setattr(
        paperless_module, "close_shared_paperless_clients", AsyncMock(), raising=False
    )

    def broken_exporter():
        raise ValueError("private diagnostic")

    monkeypatch.setattr(app_module, "PerformanceTelemetry", broken_exporter)
    with TestClient(app) as client:
        assert client.get("/health").status_code == 200
        assert app.state.performance_telemetry is None
    assert "Performance telemetry could not be initialized" in caplog.text
    assert "private diagnostic" not in caplog.text


def test_unreachable_collector_does_not_block_requests(app, mock_paperless, monkeypatch):
    from doc_intelligence_hub.core.paperless import client as paperless_module

    monkeypatch.setenv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://127.0.0.1:1")
    monkeypatch.setattr(
        paperless_module, "add_paperless_observer", lambda observer: lambda: None, raising=False
    )
    monkeypatch.setattr(
        paperless_module, "close_shared_paperless_clients", AsyncMock(), raising=False
    )
    with TestClient(app) as client:
        started = time.monotonic()
        assert client.get("/api/settings").status_code == 200
        assert time.monotonic() - started < 5
