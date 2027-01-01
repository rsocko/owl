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
    connect_observed,
)
from doc_intelligence_hub.core.webhooks import WebhookDB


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
        p.attributes
        == {
            "backend": "source",
            "database": "statements",
            "operation": "execute",
            "result": "busy",
        }
        for p in operations
    )
    assert any(
        p.attributes
        == {"backend": "sqlalchemy", "database": "other", "operation": "execute", "result": "busy"}
        for p in operations
    )
    assert any(
        p.attributes == {"backend": "source", "database": "statements", "result": "commit"}
        for p in points(reader, "owl.sqlite.transaction.duration")
    )
    assert "private-value" not in repr(operations)


def test_raw_cursor_fetch_context_and_rollback_metrics(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    conn = connect_observed(tmp_path / "secret-path.db", database_id="receipt_intake")
    try:
        conn.execute("CREATE TABLE sample (value TEXT)")
        with conn:
            conn.cursor().execute("INSERT INTO sample VALUES (?)", ("private-value",))
        assert conn.execute("SELECT value FROM sample").fetchone() == ("private-value",)
        assert conn.cursor().execute("SELECT value FROM sample").fetchall() == [("private-value",)]
        conn.execute("INSERT INTO sample VALUES ('discard')")
        conn.rollback()
    finally:
        conn.close()
        remove()
    operations = points(reader, "owl.sqlite.operation.duration")
    assert {"execute", "fetchone", "fetchall", "context_exit", "rollback"} <= {
        p.attributes["operation"] for p in operations
    }
    assert {p.attributes["database"] for p in operations} == {"receipt_intake"}
    transactions = points(reader, "owl.sqlite.transaction.duration")
    assert {p.attributes["result"] for p in transactions} == {"ended", "rollback"}
    assert "private-value" not in repr(operations)
    assert "secret-path" not in repr(operations)


def test_successful_contended_write_is_timed_not_classified_as_busy(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    path = tmp_path / "contention.db"
    locker = sqlite3.connect(path)
    locker.execute("CREATE TABLE sample (value TEXT)")
    locker.execute("BEGIN EXCLUSIVE")
    started = threading.Event()
    errors = []

    def writer():
        conn = connect_observed(path, database_id="webhooks", timeout=2)
        try:
            started.set()
            conn.execute("INSERT INTO sample VALUES ('x')")
            conn.commit()
        except Exception as exc:
            errors.append(exc)
        finally:
            conn.close()

    thread = threading.Thread(target=writer)
    try:
        thread.start()
        assert started.wait(1)
        time.sleep(0.15)
        locker.rollback()
        thread.join(timeout=3)
        assert not thread.is_alive()
        assert not errors
    finally:
        locker.rollback()
        locker.close()
        thread.join(timeout=3)
        remove()
    operations = points(reader, "owl.sqlite.operation.duration")
    writes = [p for p in operations if p.attributes["operation"] == "execute"]
    assert len(writes) == 1
    assert writes[0].attributes["result"] == "ok"
    assert writes[0].sum >= 0.1


def test_locked_cursor_and_failed_commit_are_observed(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    path = tmp_path / "commit.db"
    reader_conn = sqlite3.connect(path)
    writer = connect_observed(path, database_id="webhooks", timeout=0)
    shared_uri = "file:owl-telemetry-lock-test?mode=memory&cache=shared"
    shared_locker = sqlite3.connect(shared_uri, uri=True)
    shared_writer = connect_observed(shared_uri, database_id="receipt_intake", uri=True, timeout=0)
    try:
        reader_conn.execute("CREATE TABLE sample (value TEXT)")
        reader_conn.execute("BEGIN")
        reader_conn.execute("SELECT * FROM sample").fetchall()
        writer.execute("INSERT INTO sample VALUES ('x')")
        with pytest.raises(sqlite3.OperationalError):
            writer.commit()
        assert writer.in_transaction
        writer.rollback()

        shared_locker.execute("CREATE TABLE sample (value TEXT)")
        shared_locker.execute("BEGIN")
        shared_locker.execute("INSERT INTO sample VALUES ('x')")
        with pytest.raises(sqlite3.OperationalError):
            shared_writer.cursor().execute("INSERT INTO sample VALUES ('y')")
    finally:
        shared_locker.rollback()
        shared_locker.close()
        shared_writer.close()
        reader_conn.rollback()
        reader_conn.close()
        writer.close()
        remove()
    operations = points(reader, "owl.sqlite.operation.duration")
    assert any(
        p.attributes
        == {"backend": "raw", "database": "webhooks", "operation": "commit", "result": "busy"}
        for p in operations
    )
    assert any(
        p.attributes
        == {
            "backend": "raw",
            "database": "receipt_intake",
            "operation": "execute",
            "result": "locked",
        }
        for p in operations
    )
    transactions = points(reader, "owl.sqlite.transaction.duration")
    assert any(p.attributes["result"] == "rollback" for p in transactions)
    assert not any(p.attributes["result"] == "commit" for p in transactions)


def test_wal_size_observed_without_paths_and_custom_identity_is_bounded(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    path = tmp_path / "secret-filename.db"
    conn = connect_observed(path, database_id="webhooks")
    other = connect_observed(tmp_path / "other.db", database_id="private-identity")
    try:
        assert conn.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
        conn.execute("PRAGMA wal_autocheckpoint=0")
        conn.execute("CREATE TABLE sample (value TEXT)")
        conn.execute("INSERT INTO sample VALUES ('private-value')")
        conn.commit()
        other.execute("SELECT 1").fetchone()
        wal = points(reader, "owl.sqlite.wal.size")
        assert len(wal) == 1
        assert wal[0].attributes == {"database": "webhooks"}
        assert wal[0].value == (tmp_path / "secret-filename.db-wal").stat().st_size
        assert wal[0].value > 0
        assert "secret-filename" not in repr(wal)
        operations = points(reader, "owl.sqlite.operation.duration")
        assert {p.attributes["database"] for p in operations} == {"webhooks", "other"}
        assert "private-identity" not in repr(operations)
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        assert points(reader, "owl.sqlite.wal.size")[0].value == 0
    finally:
        conn.close()
        other.close()
        remove()


def test_sqlalchemy_database_identity_and_disabled_raw_observation(metrics, tmp_path):
    telemetry, reader = metrics
    conn = connect_observed(tmp_path / "private.db", database_id="webhooks")
    conn.execute("SELECT 1").fetchone()
    assert not points(reader, "owl.sqlite.operation.duration")
    remove = telemetry.install_sqlite_observers()
    engine = create_engine(f"sqlite:///{tmp_path / 'actions.db'}")
    try:
        with engine.begin() as session:
            session.execute(text("SELECT 1")).fetchone()
        conn.execute("SELECT 2").fetchone()
    finally:
        remove()
        engine.dispose()
        conn.close()
    records = points(reader, "owl.sqlite.operation.duration")
    assert {p.attributes["database"] for p in records} == {"actions", "webhooks"}
    assert "private.db" not in repr(records)


def test_raw_store_reports_role_for_custom_path(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    store = WebhookDB(str(tmp_path / "custom-private-name.db"))
    try:
        store.connect().execute("SELECT 1").fetchone()
    finally:
        store.close()
        remove()
    records = points(reader, "owl.sqlite.operation.duration")
    assert any(p.attributes["database"] == "webhooks" for p in records)
    assert any(p.attributes["operation"] == "fetchone" for p in records)
    assert "custom-private-name" not in repr(records)


def test_unobserved_transaction_does_not_reuse_previous_start_time(metrics, tmp_path):
    telemetry, reader = metrics
    remove = telemetry.install_sqlite_observers()
    conn = connect_observed(tmp_path / "test.db", database_id="webhooks")
    try:
        conn.execute("CREATE TABLE sample (value TEXT)")
        conn.execute("INSERT INTO sample VALUES ('first')")
        remove()
        conn.rollback()
        conn.execute("INSERT INTO sample VALUES ('second')")
        remove = telemetry.install_sqlite_observers()
        conn.commit()
        assert not points(reader, "owl.sqlite.transaction.duration")
    finally:
        conn.close()
        remove()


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
