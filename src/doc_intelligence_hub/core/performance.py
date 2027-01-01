"""Opt-in, bounded-attribute performance metrics for the hub process."""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import time
import uuid
from collections.abc import Callable
from typing import Any

from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
from opentelemetry.sdk.metrics.view import ExplicitBucketHistogramAggregation, View
from opentelemetry.sdk.resources import Resource
from sqlalchemy import event
from sqlalchemy.engine import Engine

_BUCKETS = (0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30)
_SIZE_BUCKETS = tuple(1024 * 4**power for power in range(9))  # 1 KiB to 64 MiB
METRIC_VIEWS = (
    View(
        instrument_name="owl.*",
        instrument_unit="s",
        aggregation=ExplicitBucketHistogramAggregation(_BUCKETS),
    ),
    View(
        instrument_name="owl.http.server.response.body.size",
        aggregation=ExplicitBucketHistogramAggregation(_SIZE_BUCKETS),
    ),
)
_METHODS = frozenset({"GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"})
_RESOURCES = frozenset(
    {
        "documents",
        "tags",
        "correspondents",
        "document_types",
        "custom_fields",
        "storage_paths",
        "saved_views",
        "tasks",
        "trash",
        "ui_settings",
        "all",
        "other",
    }
)
_CACHE_RESULTS = frozenset({"hit", "miss", "coalesced", "bypass", "invalidate"})
_sqlite_observers: list[Callable[[str, str, str, float], None]] = []
logger = logging.getLogger(__name__)


def _record(instrument: Any, value: float, attrs: dict[str, str] | None = None) -> None:
    try:
        if hasattr(instrument, "record"):
            instrument.record(value, attrs)
        else:
            instrument.add(value, attrs)
    except Exception:
        logger.warning("Could not record performance metric")


def _method(value: object) -> str:
    return value if isinstance(value, str) and value in _METHODS else "OTHER"


def _sqlite_result(exc: BaseException) -> str:
    code = getattr(exc, "sqlite_errorcode", None)
    if isinstance(code, int):
        if code & 0xFF == sqlite3.SQLITE_BUSY:
            return "busy"
        if code & 0xFF == sqlite3.SQLITE_LOCKED:
            return "locked"
    return "error"


class ObservedSourceConnection(sqlite3.Connection):
    """Measure SourceDatabase's direct connection operations, without inspecting SQL."""

    _transaction_started: float | None = None

    def _run(self, operation: str, func: Callable[..., Any], *args: Any) -> Any:
        if not _sqlite_observers:
            return func(*args)
        started = time.monotonic()
        was_in_transaction = self.in_transaction
        result = "ok"
        try:
            return func(*args)
        except Exception as exc:
            result = _sqlite_result(exc) if isinstance(exc, sqlite3.Error) else "error"
            raise
        finally:
            elapsed = time.monotonic() - started
            for observer in tuple(_sqlite_observers):
                observer("operation", operation, result, elapsed)
            if not was_in_transaction and self.in_transaction:
                self._transaction_started = started
            elif was_in_transaction and not self.in_transaction:
                # Only commit()/rollback() are classified; SQL-driven boundaries are omitted.
                if operation in {"commit", "rollback"} and self._transaction_started is not None:
                    for observer in tuple(_sqlite_observers):
                        observer(
                            "transaction",
                            operation,
                            operation,
                            time.monotonic() - self._transaction_started,
                        )
                self._transaction_started = None

    def execute(self, sql: str, parameters: Any = (), /) -> sqlite3.Cursor:
        return self._run("execute", super().execute, sql, parameters)

    def executemany(self, sql: str, parameters: Any, /) -> sqlite3.Cursor:
        return self._run("executemany", super().executemany, sql, parameters)

    def executescript(self, sql_script: str, /) -> sqlite3.Cursor:
        return self._run("executescript", super().executescript, sql_script)

    def commit(self) -> None:
        self._run("commit", super().commit)

    def rollback(self) -> None:
        self._run("rollback", super().rollback)


class PerformanceTelemetry:
    def __init__(self, provider: MeterProvider | None = None) -> None:
        resource = Resource.create(
            {
                "service.name": os.getenv("OTEL_SERVICE_NAME") or "owl",
                "service.version": "0.2.0",
                "service.instance.id": str(uuid.uuid4()),
            }
        )
        if provider is None:
            exporter = OTLPMetricExporter(timeout=2)
            reader = PeriodicExportingMetricReader(
                exporter, export_interval_millis=60000, export_timeout_millis=2000
            )
            provider = MeterProvider(
                resource=resource,
                metric_readers=[reader],
                views=METRIC_VIEWS,
                shutdown_on_exit=False,
            )
        self.provider = provider
        meter = self.provider.get_meter("owl.performance")
        self.http = meter.create_histogram("owl.http.server.duration", unit="s")
        self.first_byte = meter.create_histogram("owl.http.server.time_to_first_byte", unit="s")
        self.response_size = meter.create_histogram("owl.http.server.response.body.size", unit="By")
        self.paperless = meter.create_histogram("owl.paperless.request.duration", unit="s")
        self.cache = meter.create_counter("owl.paperless.cache", unit="{event}")
        self.sqlite = meter.create_histogram("owl.sqlite.operation.duration", unit="s")
        self.transactions = meter.create_histogram("owl.sqlite.transaction.duration", unit="s")
        self.lag = meter.create_histogram("owl.event_loop.lag", unit="s")

    def paperless_observer(self, name: str, attrs: dict[str, str | int | float]) -> None:
        resource = attrs.get("resource")
        resource = resource if isinstance(resource, str) and resource in _RESOURCES else "other"
        if name == "request":
            status = attrs.get("status")
            status = (
                str(status) if type(status) is int and 100 <= status <= 599 else "transport_error"
            )
            duration = attrs.get("duration_ms")
            if isinstance(duration, (int, float)) and duration >= 0:
                _record(
                    self.paperless,
                    duration / 1000,
                    {
                        "method": _method(attrs.get("method")),
                        "resource": resource,
                        "status": status,
                    },
                )
        elif name == "cache" and attrs.get("result") in _CACHE_RESULTS:
            _record(self.cache, 1, {"resource": resource, "result": str(attrs["result"])})

    def source_observer(self, kind: str, operation: str, result: str, duration: float) -> None:
        if kind == "operation":
            _record(
                self.sqlite,
                duration,
                {"backend": "source", "operation": operation, "result": result},
            )
        else:
            _record(self.transactions, duration, {"backend": "source", "result": result})

    def install_sqlite_observers(self) -> Callable[[], None]:
        _sqlite_observers.append(self.source_observer)

        def before(
            conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, many: bool
        ) -> None:
            if conn.dialect.name == "sqlite":
                context._owl_sql_started = time.monotonic()

        def after(
            conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, many: bool
        ) -> None:
            started = getattr(context, "_owl_sql_started", None)
            if started is not None:
                _record(
                    self.sqlite,
                    time.monotonic() - started,
                    {
                        "backend": "sqlalchemy",
                        "operation": "executemany" if many else "execute",
                        "result": "ok",
                    },
                )

        def error(context: Any) -> None:
            execution = context.execution_context
            started = getattr(execution, "_owl_sql_started", None)
            if started is not None and isinstance(context.original_exception, sqlite3.Error):
                _record(
                    self.sqlite,
                    time.monotonic() - started,
                    {
                        "backend": "sqlalchemy",
                        "operation": "executemany" if execution.executemany else "execute",
                        "result": _sqlite_result(context.original_exception),
                    },
                )

        def begin(conn: Any) -> None:
            if conn.dialect.name == "sqlite":
                conn.info["_owl_transaction_started"] = time.monotonic()

        def finish(conn: Any, result: str) -> None:
            if conn.dialect.name == "sqlite":
                started = conn.info.pop("_owl_transaction_started", None)
                if started is not None:
                    _record(
                        self.transactions,
                        time.monotonic() - started,
                        {
                            "backend": "sqlalchemy",
                            "result": result,
                        },
                    )

        def commit(conn: Any) -> None:
            finish(conn, "commit")

        def rollback(conn: Any) -> None:
            finish(conn, "rollback")

        listeners = (
            ("before_cursor_execute", before),
            ("after_cursor_execute", after),
            ("handle_error", error),
            ("begin", begin),
            ("commit", commit),
            ("rollback", rollback),
        )
        installed = []
        try:
            for name, listener in listeners:
                event.listen(Engine, name, listener)
                installed.append((name, listener))
        except Exception:
            _sqlite_observers.remove(self.source_observer)
            for name, listener in installed:
                event.remove(Engine, name, listener)
            raise

        def remove() -> None:
            _sqlite_observers.remove(self.source_observer)
            for name, listener in listeners:
                event.remove(Engine, name, listener)

        return remove

    async def observe_loop(self) -> None:
        loop = asyncio.get_running_loop()
        while True:
            target = loop.time() + 1
            await asyncio.sleep(1)
            _record(self.lag, max(0, loop.time() - target))


class PerformanceMiddleware:
    def __init__(self, app: Any) -> None:
        self.app = app

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        telemetry = (
            getattr(scope.get("app", object()).state, "performance_telemetry", None)
            if scope.get("app")
            else None
        )
        if scope["type"] != "http" or telemetry is None or scope.get("path") == "/health":
            await self.app(scope, receive, send)
            return
        started = time.monotonic()
        status = 500
        first_byte: float | None = None
        size = 0

        async def send_observed(message: dict[str, Any]) -> None:
            nonlocal status, first_byte, size
            if message["type"] == "http.response.start":
                status = message["status"]
            elif message["type"] == "http.response.body":
                if first_byte is None:
                    first_byte = time.monotonic() - started
                size += len(message.get("body", b""))
            await send(message)

        try:
            await self.app(scope, receive, send_observed)
        finally:
            route = getattr(scope.get("route"), "path", "unmatched")
            attrs = {"method": _method(scope.get("method")), "route": route, "status": str(status)}
            mode = scope.get("state", {}).get("source_documents_mode")
            if route == "/api/sources/{correspondent_id}/documents" and mode in {
                "full",
                "metadata",
            }:
                attrs["mode"] = mode
            _record(telemetry.http, time.monotonic() - started, attrs)
            if first_byte is not None:
                _record(telemetry.first_byte, first_byte, attrs)
                _record(telemetry.response_size, size, attrs)
