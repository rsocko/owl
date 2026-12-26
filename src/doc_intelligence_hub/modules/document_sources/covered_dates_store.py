"""Persistence for advisory covered-date evidence, scoped to a Paperless deployment."""

from __future__ import annotations

import asyncio
import logging
import sqlite3
import time
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from typing import Any

from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import stable_digest
from doc_intelligence_hub.modules.document_sources.covered_dates import CoveredDateResult

logger = logging.getLogger(__name__)
LEASE_SECONDS = 300.0
LEASE_HEARTBEAT_SECONDS = 30.0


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
        self.connection = sqlite3.connect(path)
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

    def save(
        self, result: CoveredDateResult, *, lease_owner: str | None = None
    ) -> CoveredDateResult:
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
        return result
