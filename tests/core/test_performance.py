from __future__ import annotations

import asyncio
import sqlite3
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.proto.collector.metrics.v1.metrics_service_pb2 import ExportMetricsServiceRequest
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import InMemoryMetricReader, PeriodicExportingMetricReader
from sqlalchemy import create_engine, text
from sqlalchemy.exc import OperationalError

from doc_intelligence_hub.core.performance import (
    ObservedSourceConnection,
    PerformanceMiddleware,
    PerformanceTelemetry,
)


@pytest.fixture
def metrics():
    reader = InMemoryMetricReader()
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    telemetry = PerformanceTelemetry(provider)
    yield telemetry, reader
    provider.shutdown()


def points(reader, name):
    data = reader.get_metrics_data()
    if data is None:
        return []
    return [
        point
        for resource in data.resource_metrics
        for scope in resource.scope_metrics
        for metric in scope.metrics
        if metric.name == name
        for point in metric.data.data_points
    ]


def test_http_routes_are_templates_and_do_not_include_request_data(metrics):
    telemetry, reader = metrics
    app = FastAPI()
    app.state.performance_telemetry = telemetry
    app.add_middleware(PerformanceMiddleware)

    @app.get("/documents/{document_id}")
    def document(document_id: str):
        return {"ok": True}

    with TestClient(app) as client:
        assert client.get("/documents/private-id?search=secret").status_code == 200
        assert client.get("/unmatched/private-id").status_code == 404
        assert client.get("/health").status_code == 404

    records = points(reader, "owl.http.server.duration")
    assert {p.attributes["route"] for p in records} == {"/documents/{document_id}", "unmatched"}
    assert {p.attributes["status"] for p in records} == {"200", "404"}
    assert "private-id" not in repr(records)
    assert "secret" not in repr(records)


def test_paperless_metrics_bound_attributes_and_count_cache(metrics):
    telemetry, reader = metrics
    telemetry.paperless_observer(
        "request",
        {
            "method": "GET",
            "resource": "documents",
            "status": 503,
            "duration_ms": 125,
        },
    )
    telemetry.paperless_observer(
        "request",
        {
            "method": "sensitive",
            "resource": "private-id",
            "status": 0,
            "duration_ms": 5,
        },
    )
    telemetry.paperless_observer("cache", {"resource": "tags", "result": "hit"})
    requests = points(reader, "owl.paperless.request.duration")
    assert {tuple(sorted(p.attributes.items())) for p in requests} == {
        (("method", "GET"), ("resource", "documents"), ("status", "503")),
        (("method", "OTHER"), ("resource", "other"), ("status", "transport_error")),
    }
    assert sorted(p.sum for p in requests) == [0.005, 0.125]
    cache = points(reader, "owl.paperless.cache")
    assert cache[0].attributes == {"resource": "tags", "result": "hit"}
    assert cache[0].value == 1


def test_recording_failure_does_not_change_http_response(metrics, caplog):
    telemetry, _ = metrics

    class BrokenInstrument:
        def record(self, value, attributes):
            raise RuntimeError("private diagnostic")

    telemetry.http = BrokenInstrument()
    app = FastAPI()
    app.state.performance_telemetry = telemetry
    app.add_middleware(PerformanceMiddleware)

    @app.get("/test")
    def endpoint():
        return {"ok": True}

    with TestClient(app) as client:
        assert client.get("/test").json() == {"ok": True}
    assert "Could not record performance metric" in caplog.text
    assert "private diagnostic" not in caplog.text


def test_sqlite_busy_and_transactions_are_recorded_without_sql_or_parameters(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    path = tmp_path / "test.db"
    locker = sqlite3.connect(path)
    source = sqlite3.connect(path, timeout=0, factory=ObservedSourceConnection)
    engine = create_engine(f"sqlite:///{path}", connect_args={"timeout": 0})
    try:
        source.execute("CREATE TABLE sample (value TEXT)")
        source.execute("INSERT INTO sample VALUES (?)", ("private-value",))
        source.commit()
        locker.execute("BEGIN EXCLUSIVE")
        with pytest.raises(sqlite3.OperationalError):
            source.execute("INSERT INTO sample VALUES (?)", ("private-value",))
        with pytest.raises(OperationalError):
            with engine.begin() as conn:
                conn.execute(text("INSERT INTO sample VALUES ('private-value')"))
    finally:
        locker.rollback()
        locker.close()
        source.close()
        engine.dispose()
        remove()
    operations = points(reader, "owl.sqlite.operation.duration")
    assert any(
        p.attributes == {"backend": "source", "operation": "execute", "result": "busy"}
        for p in operations
    )
    assert any(
        p.attributes == {"backend": "sqlalchemy", "operation": "execute", "result": "busy"}
        for p in operations
    )
    assert any(
        p.attributes == {"backend": "source", "result": "commit"}
        for p in points(reader, "owl.sqlite.transaction.duration")
    )
    assert "private-value" not in repr(operations)


@pytest.mark.asyncio
async def test_loop_lag_records_blocking(metrics):
    telemetry, reader = metrics
    task = asyncio.create_task(telemetry.observe_loop())
    try:
        await asyncio.sleep(0.95)
        time.sleep(0.15)
        await asyncio.sleep(0.05)
    finally:
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert points(reader, "owl.event_loop.lag")[0].sum >= 0.05


def test_otlp_http_exports_metrics_without_request_data():
    received = []

    class Receiver(BaseHTTPRequestHandler):
        def do_POST(self):
            received.append((self.path, self.rfile.read(int(self.headers["Content-Length"]))))
            self.send_response(200)
            self.end_headers()

        def log_message(self, format, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    exporter = OTLPMetricExporter(endpoint=f"http://127.0.0.1:{server.server_port}/v1/metrics")
    reader = PeriodicExportingMetricReader(exporter, export_interval_millis=60000)
    provider = MeterProvider(metric_readers=[reader], shutdown_on_exit=False)
    try:
        telemetry = PerformanceTelemetry(provider)
        telemetry.paperless_observer(
            "request",
            {"method": "GET", "resource": "private-id", "status": 200, "duration_ms": 8},
        )
        assert provider.force_flush(timeout_millis=3000)
        path, body = received[0]
        request = ExportMetricsServiceRequest.FromString(body)
        assert path == "/v1/metrics"
        assert "owl.paperless.request.duration" in str(request)
        assert b"private-id" not in body
    finally:
        provider.shutdown(timeout_millis=2000)
        server.shutdown()
        server.server_close()
        thread.join()
