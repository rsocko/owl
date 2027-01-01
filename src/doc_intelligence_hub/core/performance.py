"""Opt-in, bounded-attribute performance metrics for the hub process."""

from __future__ import annotations

import asyncio
import logging
import os
import sqlite3
import threading
import time
import uuid
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import Any

from opentelemetry.exporter.otlp.proto.http.metric_exporter import OTLPMetricExporter
from opentelemetry.metrics import Observation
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
_DATABASE_FILES = {
    "actions.db": "actions",
    "eob_matching.db": "eob_matching",
    "analysis.db": "analysis",
    "analysis_invalidation.db": "analysis_invalidation",
    "ocr_quality.db": "ocr_quality",
    "triage.db": "triage",
    "alerts.db": "alerts",
    "statement-tracker.db": "statements",
    "webhook_log.db": "webhooks",
    "receipt_intake.db": "receipt_intake",
    "monarch_delivery.db": "monarch_delivery",
    "investigations.db": "investigations",
}
_DATABASE_IDS = frozenset(_DATABASE_FILES.values()) | {"other"}
_sqlite_observers: list[Callable[[str, str, str, str | None, str, str, float], None]] = []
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


class ObservedCursor(sqlite3.Cursor):
    """Observe explicitly requested cursors and cursors returned by connection methods."""

    def execute(self, sql: str, parameters: Any = (), /) -> sqlite3.Cursor:
        return self.connection._run("execute", super().execute, sql, parameters)

    def executemany(self, sql: str, parameters: Any, /) -> sqlite3.Cursor:
        return self.connection._run("executemany", super().executemany, sql, parameters)

    def executescript(self, sql_script: str, /) -> sqlite3.Cursor:
        return self.connection._run("executescript", super().executescript, sql_script)

    def fetchone(self) -> Any:
        return self.connection._run("fetchone", super().fetchone)

    def fetchmany(self, *args: Any, **kwargs: Any) -> list:
        return self.connection._run("fetchmany", super().fetchmany, *args, **kwargs)

    def fetchall(self) -> list:
        return self.connection._run("fetchall", super().fetchall)


class ObservedConnection(sqlite3.Connection):
    """Observe raw SQLite operations without inspecting statements or parameters."""

    _backend = "raw"

    def __init__(self, database: Any, *args: Any, database_id: str = "other", **kwargs: Any):
        super().__init__(database, *args, **kwargs)
        self._database_id = database_id if database_id in _DATABASE_IDS else "other"
        path = os.fsdecode(database)
        self._database_path = None if path == ":memory:" or path.startswith("file:") else path
        self._transaction_started: float | None = None

    def _run(self, operation: str, func: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        if not _sqlite_observers:
            self._transaction_started = None
            return func(*args, **kwargs)
        observers = tuple(_sqlite_observers)
        started = time.monotonic()
        was_in_transaction = self.in_transaction
        result = "ok"
        try:
            return func(*args, **kwargs)
        except Exception as exc:
            result = _sqlite_result(exc) if isinstance(exc, sqlite3.Error) else "error"
            raise
        finally:
            elapsed = time.monotonic() - started
            for observer in observers:
                observer(
                    "operation",
                    self._backend,
                    self._database_id,
                    self._database_path,
                    operation,
                    result,
                    elapsed,
                )
            if not was_in_transaction and self.in_transaction:
                self._transaction_started = started
            elif was_in_transaction and not self.in_transaction:
                if self._transaction_started is not None:
                    outcome = operation if operation in {"commit", "rollback"} else "ended"
                    for observer in observers:
                        observer(
                            "transaction",
                            self._backend,
                            self._database_id,
                            self._database_path,
                            operation,
                            outcome,
                            time.monotonic() - self._transaction_started,
                        )
                self._transaction_started = None

    def cursor(self, factory: Any = ObservedCursor) -> sqlite3.Cursor:
        return super().cursor(factory)

    def execute(self, sql: str, parameters: Any = (), /) -> sqlite3.Cursor:
        return self.cursor().execute(sql, parameters)

    def executemany(self, sql: str, parameters: Any, /) -> sqlite3.Cursor:
        return self.cursor().executemany(sql, parameters)

    def executescript(self, sql_script: str, /) -> sqlite3.Cursor:
        return self.cursor().executescript(sql_script)

    def commit(self) -> None:
        self._run("commit", super().commit)

    def rollback(self) -> None:
        self._run("rollback", super().rollback)

    def __exit__(self, *args: Any) -> bool | None:
        return self._run("context_exit", super().__exit__, *args)


class ObservedSourceConnection(ObservedConnection):
    _backend = "source"

    def __init__(self, database: Any, *args: Any, **kwargs: Any):
        super().__init__(database, *args, database_id="statements", **kwargs)


def connect_observed(database: Any, *, database_id: str, **kwargs: Any) -> sqlite3.Connection:
    return sqlite3.connect(
        database, factory=partial(ObservedConnection, database_id=database_id), **kwargs
    )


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
        self._sqlite_paths: dict[str, dict[str, str]] = {}
        self._sqlite_paths_lock = threading.Lock()
        self.wal_size = meter.create_observable_gauge(
            "owl.sqlite.wal.size", callbacks=[self._observe_wal_size], unit="By"
        )
        self.lag = meter.create_histogram("owl.event_loop.lag", unit="s")

    def _register_sqlite_path(self, database_id: str, path: str | None) -> None:
        if database_id == "other" or path is None:
            return
        with self._sqlite_paths_lock:
            paths = self._sqlite_paths.setdefault(database_id, {})
            if path not in paths and len(paths) < 8:
                try:
                    paths[path] = os.path.abspath(path)
                except (OSError, ValueError):
                    logger.warning("Could not register SQLite WAL observation")

    def _observe_wal_size(self, options: Any) -> list[Observation]:
        with self._sqlite_paths_lock:
            paths = {name: set(values.values()) for name, values in self._sqlite_paths.items()}
        observations = []
        for name, databases in paths.items():
            total = 0
            found = False
            for database in databases:
                try:
                    Path(database).stat()
                    found = True
                    wal = Path(database + "-wal")
                    try:
                        total += wal.stat().st_size
                    except FileNotFoundError:
                        pass
                except FileNotFoundError:
                    continue
                except OSError:
                    logger.warning("Could not observe SQLite WAL size")
                    found = False
                    break
            if found:
                observations.append(Observation(total, {"database": name}))
        return observations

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

    def source_observer(
        self,
        kind: str,
        backend: str,
        database_id: str,
        path: str | None,
        operation: str,
        result: str,
        duration: float,
    ) -> None:
        self._register_sqlite_path(database_id, path)
        if kind == "operation":
            _record(
                self.sqlite,
                duration,
                {
                    "backend": backend,
                    "database": database_id,
                    "operation": operation,
                    "result": result,
                },
            )
        else:
            _record(
                self.transactions,
                duration,
                {
                    "backend": backend,
                    "database": database_id,
                    "result": result,
                },
            )

    def install_sqlite_observers(self) -> Callable[[], None]:
        _sqlite_observers.append(self.source_observer)

        def before(
            conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, many: bool
        ) -> None:
            if conn.dialect.name == "sqlite":
                context._owl_sql_started = time.monotonic()
                path = conn.engine.url.database
                database_id = _DATABASE_FILES.get(Path(path).name, "other") if path else "other"
                context._owl_database_id = database_id
                if path and path != ":memory:" and not path.startswith("file:"):
                    self._register_sqlite_path(database_id, path)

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
                        "database": context._owl_database_id,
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
                        "database": execution._owl_database_id,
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
                            "database": _DATABASE_FILES.get(
                                Path(conn.engine.url.database or "").name, "other"
                            ),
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
