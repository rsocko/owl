"""Persistence for advisory covered-date evidence, scoped to a Paperless deployment."""

from __future__ import annotations

import asyncio
import logging
import sqlite3
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from datetime import UTC, datetime
from typing import Any

from doc_intelligence_hub.core.performance import connect_observed
from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import stable_digest
from doc_intelligence_hub.modules.document_sources.covered_dates import CoveredDateResult

logger = logging.getLogger(__name__)
LEASE_SECONDS = 300.0
LEASE_HEARTBEAT_SECONDS = 30.0
MAX_BACKGROUND_ATTEMPTS = 3
BACKGROUND_RETRY_DELAYS = (300, 1800)


class LeaseLostError(RuntimeError):
    """The caller no longer owns the deployment's analysis lease."""


@asynccontextmanager
async def analysis_lease(store: CoveredDatesStore) -> AsyncIterator[str | None]:
    """Claim the deployment lease, renewing it until the caller exits."""
    owner = uuid.uuid4().hex
    if not store.claim_lease(owner, LEASE_SECONDS):
        yield None
        return

    async def heartbeat() -> None:
        while True:
            await asyncio.sleep(LEASE_HEARTBEAT_SECONDS)
            try:
                if not store.renew_lease(owner, LEASE_SECONDS):
                    logger.error("Covered-date analysis lease was lost.")
                    return
            except sqlite3.Error:
                logger.exception("Could not renew covered-date analysis lease.")
                return

    task = asyncio.create_task(heartbeat())
    try:
        yield owner
    finally:
        task.cancel()
        with suppress(asyncio.CancelledError):
            await task
        store.release_lease(owner)


def source_revision(document: dict[str, Any], definitions: list[dict[str, Any]]) -> str:
    return stable_digest(
        {
            "modified": document.get("modified"),
            "checksum": document.get("checksum"),
            "custom_fields": document.get("custom_fields"),
            "definitions": definitions,
            "content": document.get("content"),
        }
    )


class CoveredDatesStore:
    def __init__(self, path: str, deployment_id: str) -> None:
        self.deployment_id = deployment_id
        self.connection = connect_observed(path, database_id="statements")
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_evidence (
                deployment_id TEXT NOT NULL, document_id INTEGER NOT NULL,
                result_json TEXT NOT NULL, PRIMARY KEY (deployment_id, document_id)
            )"""
        )
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_background_cursor (
                deployment_id TEXT PRIMARY KEY, last_document_id INTEGER NOT NULL
            )"""
        )
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_analysis_lease (
                deployment_id TEXT PRIMARY KEY, owner TEXT NOT NULL, expires_at REAL NOT NULL
            )"""
        )
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_background_retry (
                deployment_id TEXT NOT NULL, document_id INTEGER NOT NULL,
                attempts INTEGER NOT NULL, next_retry_at REAL, last_error TEXT NOT NULL,
                attempt_token TEXT NOT NULL, PRIMARY KEY (deployment_id, document_id)
            )"""
        )
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_series_queue (
                deployment_id TEXT NOT NULL, document_id INTEGER NOT NULL,
                generation INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'pending',
                force INTEGER NOT NULL DEFAULT 0, last_error TEXT,
                PRIMARY KEY (deployment_id, document_id)
            )"""
        )
        self.connection.execute(
            """CREATE TABLE IF NOT EXISTS covered_date_series_queue_sequence (
                deployment_id TEXT PRIMARY KEY, generation INTEGER NOT NULL
            )"""
        )
        self.connection.execute(
            """INSERT INTO covered_date_series_queue_sequence (deployment_id, generation)
               SELECT deployment_id, MAX(generation) FROM covered_date_series_queue
               GROUP BY deployment_id
               ON CONFLICT(deployment_id) DO UPDATE SET
               generation = excluded.generation
               WHERE excluded.generation > covered_date_series_queue_sequence.generation"""
        )
        self.connection.commit()

    def close(self) -> None:
        self.connection.close()

    def get(self, document_id: int) -> CoveredDateResult | None:
        row = self.connection.execute(
            "SELECT result_json FROM covered_date_evidence WHERE deployment_id = ? AND document_id = ?",
            (self.deployment_id, document_id),
        ).fetchone()
        return CoveredDateResult.model_validate_json(row[0]) if row else None

    def get_cursor(self) -> int | None:
        row = self.connection.execute(
            "SELECT last_document_id FROM covered_date_background_cursor WHERE deployment_id = ?",
            (self.deployment_id,),
        ).fetchone()
        return int(row[0]) if row else None

    def enqueue_series_documents(
        self, document_ids: list[int], *, force: bool, series_id: str | None = None
    ) -> None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            if series_id is not None:
                members = {
                    row[0]
                    for row in self.connection.execute(
                        """SELECT m.document_id FROM document_series_members_v2 m
                           JOIN document_series_v2 s ON s.id = m.series_id
                           WHERE s.deployment_id = ? AND s.id = ?""",
                        (self.deployment_id, series_id),
                    )
                }
                if not set(document_ids).issubset(members):
                    raise ValueError("Some documents are no longer members.")
            self._enqueue_series_documents(document_ids, force=force)

    def _enqueue_series_documents(
        self, document_ids: list[int], *, force: bool, only_missing: bool = False
    ) -> None:
        for document_id in document_ids:
            self.connection.execute(
                """INSERT INTO covered_date_series_queue_sequence VALUES (?, 1)
                   ON CONFLICT(deployment_id) DO UPDATE SET generation = generation + 1""",
                (self.deployment_id,),
            )
            self.connection.execute(
                """INSERT INTO covered_date_series_queue (deployment_id, document_id, generation, force)
                   SELECT ?, ?, generation, ? FROM covered_date_series_queue_sequence
                   WHERE deployment_id = ?
                   ON CONFLICT(deployment_id, document_id) DO UPDATE SET
                   generation = excluded.generation, state = 'pending',
                   force = MAX(force, excluded.force), last_error = NULL
                   WHERE ? = 0""",
                (
                    self.deployment_id,
                    document_id,
                    int(force),
                    self.deployment_id,
                    int(only_missing),
                ),
            )

    def queue_series_backlog(self) -> None:
        if not self.connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_series_members_v2'"
        ).fetchone():
            return
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.connection.execute(
                """DELETE FROM covered_date_series_queue
                   WHERE deployment_id = ? AND NOT EXISTS (
                       SELECT 1 FROM document_series_members_v2 m
                       JOIN document_series_v2 s ON s.id = m.series_id
                       WHERE s.deployment_id = covered_date_series_queue.deployment_id
                         AND m.document_id = covered_date_series_queue.document_id
                   )""",
                (self.deployment_id,),
            )
            rows = self.connection.execute(
                """SELECT DISTINCT m.document_id
                   FROM document_series_members_v2 m
                   JOIN document_series_v2 s ON s.id = m.series_id
                   LEFT JOIN covered_date_evidence e
                     ON e.deployment_id = s.deployment_id AND e.document_id = m.document_id
                   LEFT JOIN covered_date_series_queue q
                     ON q.deployment_id = s.deployment_id AND q.document_id = m.document_id
                   WHERE s.deployment_id = ? AND e.document_id IS NULL AND q.document_id IS NULL
                   LIMIT 20""",
                (self.deployment_id,),
            ).fetchall()
            self._enqueue_series_documents([row[0] for row in rows], force=False, only_missing=True)

    def pending_series_documents(self, limit: int = 5) -> list[tuple[int, int, bool]]:
        if not self.connection.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='document_series_members_v2'"
        ).fetchone():
            return []
        return [
            (row[0], row[1], bool(row[2]))
            for row in self.connection.execute(
                """SELECT document_id, generation, force FROM covered_date_series_queue
                   WHERE deployment_id = ? AND state = 'pending' AND EXISTS (
                       SELECT 1 FROM document_series_members_v2 m
                       JOIN document_series_v2 s ON s.id = m.series_id
                       WHERE s.deployment_id = covered_date_series_queue.deployment_id
                         AND m.document_id = covered_date_series_queue.document_id
                   )
                   ORDER BY document_id LIMIT ?""",
                (self.deployment_id, limit),
            )
        ]

    def finish_series_document(
        self, document_id: int, generation: int, owner: str, *, error: str | None = None
    ) -> None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.assert_lease(owner)
            self.connection.execute(
                """UPDATE covered_date_series_queue SET state = ?, force = 0, last_error = ?
                   WHERE deployment_id = ? AND document_id = ? AND generation = ?""",
                (
                    "failed" if error else "complete",
                    error,
                    self.deployment_id,
                    document_id,
                    generation,
                ),
            )

    def series_document_status(self, document_ids: list[int]) -> list[dict[str, Any]]:
        result = []
        for document_id in document_ids:
            row = self.connection.execute(
                """SELECT state, last_error FROM covered_date_series_queue
                   WHERE deployment_id = ? AND document_id = ?""",
                (self.deployment_id, document_id),
            ).fetchone()
            result.append(
                {
                    "document_id": document_id,
                    "state": row[0]
                    if row
                    else ("complete" if self.get(document_id) else "pending"),
                    "last_error": row[1] if row else None,
                    "background_retry": self.get_retry(document_id),
                }
            )
        return result

    def claim_lease(self, owner: str, duration: float) -> bool:
        with self.connection:
            now = time.time()
            cursor = self.connection.execute(
                """INSERT INTO covered_date_analysis_lease VALUES (?, ?, ?)
                   ON CONFLICT(deployment_id) DO UPDATE SET owner=excluded.owner,
                   expires_at=excluded.expires_at
                   WHERE covered_date_analysis_lease.expires_at <= ?""",
                (self.deployment_id, owner, now + duration, now),
            )
            return cursor.rowcount == 1

    def renew_lease(self, owner: str, duration: float) -> bool:
        with self.connection:
            now = time.time()
            cursor = self.connection.execute(
                """UPDATE covered_date_analysis_lease SET expires_at=?
                   WHERE deployment_id=? AND owner=? AND expires_at>?""",
                (now + duration, self.deployment_id, owner, now),
            )
            return cursor.rowcount == 1

    def release_lease(self, owner: str) -> None:
        with self.connection:
            self.connection.execute(
                "DELETE FROM covered_date_analysis_lease WHERE deployment_id=? AND owner=?",
                (self.deployment_id, owner),
            )

    def assert_lease(self, owner: str) -> None:
        row = self.connection.execute(
            """SELECT 1 FROM covered_date_analysis_lease
               WHERE deployment_id=? AND owner=? AND expires_at>?""",
            (self.deployment_id, owner, time.time()),
        ).fetchone()
        if row is None:
            raise LeaseLostError("Covered-date analysis lease expired or was replaced.")

    def advance_cursor(self, expected: int | None, document_id: int, owner: str) -> None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.assert_lease(owner)
            if self.get_cursor() != expected or (expected is not None and document_id <= expected):
                raise LeaseLostError("Covered-date cursor changed unexpectedly.")
            self.connection.execute(
                """INSERT INTO covered_date_background_cursor VALUES (?, ?)
                   ON CONFLICT(deployment_id) DO UPDATE SET last_document_id=excluded.last_document_id""",
                (self.deployment_id, document_id),
            )

    def get_retry(self, document_id: int) -> dict[str, Any] | None:
        row = self.connection.execute(
            """SELECT attempts, next_retry_at, last_error
               FROM covered_date_background_retry WHERE deployment_id=? AND document_id=?""",
            (self.deployment_id, document_id),
        ).fetchone()
        if row is None:
            return None
        attempts, next_retry_at, last_error = row
        return {
            "document_id": document_id,
            "state": "pending" if next_retry_at is not None else "exhausted",
            "attempts": attempts,
            "max_attempts": MAX_BACKGROUND_ATTEMPTS,
            "next_attempt_at": (
                datetime.fromtimestamp(next_retry_at, UTC).isoformat()
                if next_retry_at is not None
                else None
            ),
            "last_error": last_error,
        }

    def list_retries(
        self, *, due_only: bool = False, limit: int = 100, offset: int = 0
    ) -> list[dict[str, Any]]:
        sql = """SELECT document_id FROM covered_date_background_retry WHERE deployment_id=?"""
        params: list[Any] = [self.deployment_id]
        if due_only:
            sql += " AND next_retry_at IS NOT NULL AND next_retry_at<=?"
            params.append(time.time())
        sql += " ORDER BY COALESCE(next_retry_at, 1e100), document_id LIMIT ? OFFSET ?"
        params.extend((limit, offset))
        rows = self.connection.execute(sql, params).fetchall()
        return [retry for (doc_id,) in rows if (retry := self.get_retry(doc_id)) is not None]

    def _record_retry(self, document_id: int, error: str, attempt_token: str) -> None:
        row = self.connection.execute(
            """SELECT attempts, attempt_token FROM covered_date_background_retry
               WHERE deployment_id=? AND document_id=?""",
            (self.deployment_id, document_id),
        ).fetchone()
        if row and row[1] == attempt_token:
            self.connection.execute(
                """UPDATE covered_date_background_retry SET last_error=?
                   WHERE deployment_id=? AND document_id=?""",
                (error, self.deployment_id, document_id),
            )
            return
        attempts = min((row[0] if row else 0) + 1, MAX_BACKGROUND_ATTEMPTS)
        next_retry = (
            time.time() + BACKGROUND_RETRY_DELAYS[attempts - 1]
            if attempts < MAX_BACKGROUND_ATTEMPTS
            else None
        )
        self.connection.execute(
            """INSERT INTO covered_date_background_retry VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(deployment_id, document_id) DO UPDATE SET attempts=excluded.attempts,
               next_retry_at=excluded.next_retry_at, last_error=excluded.last_error,
               attempt_token=excluded.attempt_token""",
            (self.deployment_id, document_id, attempts, next_retry, error, attempt_token),
        )

    def _reconcile_retry(
        self, result: CoveredDateResult, *, queue_failure: bool, attempt_token: str | None = None
    ) -> None:
        existing = self.get_retry(result.document_id)
        if result.ai_status == "disabled":
            return
        failed = result.ai_status in {"unavailable", "invalid"}
        if failed and (queue_failure or existing):
            error = (
                "ocr_unavailable"
                if result.ai_status == "unavailable"
                and result.status == "unavailable"
                and not result.candidates
                else result.ai_status
            )
            self._record_retry(
                result.document_id, error, attempt_token or result.analyzed_at.isoformat()
            )
        elif not failed and existing:
            self.connection.execute(
                "DELETE FROM covered_date_background_retry WHERE deployment_id=? AND document_id=?",
                (self.deployment_id, result.document_id),
            )

    def reconcile_retry(
        self, result: CoveredDateResult, owner: str, attempt_token: str | None = None
    ) -> None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.assert_lease(owner)
            self._reconcile_retry(result, queue_failure=True, attempt_token=attempt_token)

    def reserve_attempt(self, document_id: int, owner: str, *, due_only: bool) -> str | None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.assert_lease(owner)
            existing = self.get_retry(document_id)
            if due_only:
                if (
                    existing is None
                    or existing["state"] != "pending"
                    or datetime.fromisoformat(existing["next_attempt_at"]).timestamp() > time.time()
                ):
                    return None
            elif existing is not None:
                return None
            token = uuid.uuid4().hex
            self._record_retry(document_id, "analysis_interrupted", token)
            return token

    def record_retry_error(self, document_id: int, owner: str, attempt_token: str) -> None:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            self.assert_lease(owner)
            self._record_retry(document_id, "document_error", attempt_token)

    def save(
        self,
        result: CoveredDateResult,
        *,
        lease_owner: str | None = None,
        queue_failure: bool = False,
        attempt_token: str | None = None,
    ) -> CoveredDateResult:
        if queue_failure and lease_owner is None:
            raise ValueError("A lease is required to queue background retries.")
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            if lease_owner is not None:
                self.assert_lease(lease_owner)
            previous = self.get(result.document_id)
            if previous and (
                previous.status == result.status
                and previous.candidates == result.candidates
                and previous.ai_status == result.ai_status
                and previous.ocr_truncated == result.ocr_truncated
                and previous.model_input_truncated == result.model_input_truncated
                and previous.source_revision == result.source_revision
            ):
                result.input_revision = previous.input_revision
            else:
                result.input_revision = uuid.uuid4().hex
            self.connection.execute(
                """INSERT INTO covered_date_evidence (deployment_id, document_id, result_json)
                   VALUES (?, ?, ?) ON CONFLICT(deployment_id, document_id)
                   DO UPDATE SET result_json = excluded.result_json""",
                (self.deployment_id, result.document_id, result.model_dump_json()),
            )
            if lease_owner is not None:
                self._reconcile_retry(
                    result, queue_failure=queue_failure, attempt_token=attempt_token
                )
        return result
