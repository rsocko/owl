"""Documents the operator marked as standalone: no bill is expected for them."""

import sqlite3
from contextlib import closing
from datetime import UTC, datetime

from doc_intelligence_hub.core.performance import connect_observed


class StandaloneStore:
    def __init__(self, database_path: str, deployment_id: str) -> None:
        self.database_path = database_path
        self.deployment_id = deployment_id
        with closing(self._connect()) as connection, connection:
            connection.execute(
                """CREATE TABLE IF NOT EXISTS standalone_documents (
                    deployment_id TEXT NOT NULL,
                    correspondent_id INTEGER NOT NULL,
                    document_id INTEGER NOT NULL,
                    created_at TEXT NOT NULL,
                    PRIMARY KEY (deployment_id, correspondent_id, document_id)
                )"""
            )

    def _connect(self) -> sqlite3.Connection:
        return connect_observed(self.database_path, database_id="statements", timeout=30)

    def list(self, correspondent_id: int) -> list[int]:
        with closing(self._connect()) as connection:
            rows = connection.execute(
                "SELECT document_id FROM standalone_documents "
                "WHERE deployment_id = ? AND correspondent_id = ? ORDER BY document_id",
                (self.deployment_id, correspondent_id),
            )
            return [row[0] for row in rows]

    def mark(self, correspondent_id: int, document_id: int) -> None:
        with closing(self._connect()) as connection, connection:
            connection.execute(
                "INSERT OR IGNORE INTO standalone_documents VALUES (?, ?, ?, ?)",
                (
                    self.deployment_id,
                    correspondent_id,
                    document_id,
                    datetime.now(UTC).isoformat(),
                ),
            )

    def unmark(self, correspondent_id: int, document_id: int) -> None:
        with closing(self._connect()) as connection, connection:
            connection.execute(
                "DELETE FROM standalone_documents "
                "WHERE deployment_id = ? AND correspondent_id = ? AND document_id = ?",
                (self.deployment_id, correspondent_id, document_id),
            )
