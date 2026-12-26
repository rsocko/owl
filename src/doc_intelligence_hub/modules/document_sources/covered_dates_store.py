"""Persistence for advisory covered-date evidence, scoped to a Paperless deployment."""

from __future__ import annotations

import sqlite3
import uuid
from typing import Any

from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import stable_digest
from doc_intelligence_hub.modules.document_sources.covered_dates import CoveredDateResult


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

    def set_cursor(self, document_id: int) -> None:
        with self.connection:
            self.connection.execute(
                """INSERT INTO covered_date_background_cursor VALUES (?, ?)
                   ON CONFLICT(deployment_id) DO UPDATE SET last_document_id =
                   MAX(covered_date_background_cursor.last_document_id, excluded.last_document_id)""",
                (self.deployment_id, document_id),
            )

    def save(self, result: CoveredDateResult) -> CoveredDateResult:
        with self.connection:
            self.connection.execute("BEGIN IMMEDIATE")
            previous = self.get(result.document_id)
            if previous and (
                previous.status == result.status
                and previous.candidates == result.candidates
                and previous.ai_status == result.ai_status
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
