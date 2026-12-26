"""Reconcile confirmed series membership with one opt-in Paperless tag."""

from __future__ import annotations

import json
import logging
import sqlite3
import uuid
from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Any

import httpx

from doc_intelligence_hub.core.paperless import PaperlessClient
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase

logger = logging.getLogger(__name__)
NETWORK_ERRORS = (httpx.HTTPError, PaperlessError, CircuitOpenError, ValueError, TypeError)


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _member(conn: sqlite3.Connection, deployment: str, document_id: int) -> bool:
    return bool(
        conn.execute(
            """SELECT 1 FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               WHERE s.deployment_id = ? AND m.document_id = ? LIMIT 1""",
            (deployment, document_id),
        ).fetchone()
    )


def _tags(document: dict[str, Any]) -> set[int]:
    tags = document.get("tags")
    if not isinstance(tags, list) or any(type(tag) is not int for tag in tags):
        raise ValueError("Paperless document did not contain a valid tag list")
    return set(tags)


def _ack(conn: sqlite3.Connection, deployment: str, document_id: int, generation: int) -> None:
    result = conn.execute(
        """UPDATE series_tag_projection_pending SET processed_generation = ?
           WHERE deployment_id = ? AND document_id = ? AND generation = ?""",
        (generation, deployment, document_id, generation),
    )
    if result.rowcount:
        conn.execute(
            """DELETE FROM series_tag_projection_backfill_intents
               WHERE deployment_id = ? AND document_id = ? AND generation <= ?""",
            (deployment, document_id, generation),
        )


def _transition(
    conn: sqlite3.Connection,
    deployment: str,
    document_id: int,
    claim: str,
    *,
    status: str,
    reason: str | None,
    task_id: str | None = None,
    operation: str | None = None,
    origin: str | None = None,
) -> bool:
    cursor = conn.execute(
        """UPDATE series_tag_projection_state
           SET status = ?, reason = ?, task_id = ?, operation = ?,
               origin = COALESCE(?, origin), updated_at = ?
           WHERE deployment_id = ? AND document_id = ? AND claim_id = ?""",
        (status, reason, task_id, operation, origin, _now(), deployment, document_id, claim),
    )
    return cursor.rowcount == 1


def _claim(db: SourceDatabase) -> dict[str, Any] | None:
    conn = db.connect()
    deployment = db.deployment_id
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        # A check cannot write to Paperless. A lost check may safely be retried.
        cutoff = (datetime.now(UTC) - timedelta(minutes=2)).isoformat()
        conn.execute(
            """UPDATE series_tag_projection_state
               SET status = 'queued', reason = NULL, claim_id = NULL, updated_at = ?
               WHERE deployment_id = ? AND status = 'checking' AND updated_at < ?""",
            (_now(), deployment, cutoff),
        )
        row = conn.execute(
            """SELECT p.document_id, p.generation, c.tag_id,
                      s.status, s.generation AS state_generation, s.origin, s.operation,
                      b.expected_tagged
               FROM series_tag_projection_pending p
               JOIN series_tag_projection_config c ON c.deployment_id = p.deployment_id
               LEFT JOIN series_tag_projection_state s
                 ON s.deployment_id = p.deployment_id AND s.document_id = p.document_id
               LEFT JOIN series_tag_projection_backfill_intents b
                 ON b.deployment_id = p.deployment_id AND b.document_id = p.document_id
                AND b.generation = p.generation
               WHERE p.deployment_id = ? AND c.enabled = 1
                 AND p.generation > p.processed_generation
                 AND (s.status IS NULL OR s.status IN ('queued', 'synced', 'external',
                                                      'approved_remove', 'approved_add'))
               ORDER BY p.updated_at, p.document_id LIMIT 1""",
            (deployment,),
        ).fetchone()
        if row is None:
            return None
        if (
            row["status"] in {"approved_add", "approved_remove"}
            and row["state_generation"] != row["generation"]
        ):
            conn.execute(
                """UPDATE series_tag_projection_state
                   SET status = 'conflict', reason = ?, observed_member = NULL,
                       observed_tagged = NULL, updated_at = ?
                   WHERE deployment_id = ? AND document_id = ?""",
                (
                    "Membership changed after approval. Refresh evidence and review again.",
                    _now(),
                    deployment,
                    row["document_id"],
                ),
            )
            return None
        claim = str(uuid.uuid4())
        conn.execute(
            """INSERT INTO series_tag_projection_state
                   (deployment_id, document_id, tag_id, generation, status, origin, operation,
                    claim_id, updated_at)
               VALUES (?, ?, ?, ?, 'checking', ?, ?, ?, ?)
               ON CONFLICT(deployment_id, document_id) DO UPDATE SET
                   tag_id = excluded.tag_id, generation = excluded.generation,
                   status = 'checking', operation = excluded.operation,
                   task_id = NULL, claim_id = excluded.claim_id, updated_at = excluded.updated_at""",
            (
                deployment,
                row["document_id"],
                row["tag_id"],
                row["generation"],
                row["origin"] or "none",
                (
                    "remove"
                    if row["status"] == "approved_remove"
                    else "add_approved"
                    if row["status"] == "approved_add"
                    else None
                ),
                claim,
                _now(),
            ),
        )
        return {
            "document_id": row["document_id"],
            "generation": row["generation"],
            "tag_id": row["tag_id"],
            "origin": row["origin"] or "none",
            "remove_approved": row["status"] == "approved_remove",
            "add_approved": row["status"] == "approved_add",
            "expected_tagged": row["expected_tagged"],
            "claim": claim,
        }


async def _check_and_submit(
    db: SourceDatabase,
    client: PaperlessClient,
    item: dict[str, Any],
    write_enabled: Callable[[], bool],
) -> None:
    conn = db.connect()
    deployment, document_id, claim = db.deployment_id, item["document_id"], item["claim"]
    try:
        document_tags = _tags(await client.get_document(document_id))
    except NETWORK_ERRORS:
        logger.warning("Could not read Paperless document %s for projection", document_id)
        with conn:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="retryable",
                operation=(
                    "remove"
                    if item["remove_approved"]
                    else "add_approved"
                    if item["add_approved"]
                    else None
                ),
                reason="Paperless document could not be read. Retry after checking the connection.",
            )
        return

    with conn:
        conn.execute("BEGIN IMMEDIATE")
        current = conn.execute(
            """SELECT p.generation, c.enabled, c.tag_id, s.status, s.claim_id
               FROM series_tag_projection_pending p
               JOIN series_tag_projection_config c ON c.deployment_id = p.deployment_id
               JOIN series_tag_projection_state s
                 ON s.deployment_id = p.deployment_id AND s.document_id = p.document_id
               WHERE p.deployment_id = ? AND p.document_id = ?""",
            (deployment, document_id),
        ).fetchone()
        if current is None or current["status"] != "checking" or current["claim_id"] != claim:
            return
        if (
            current["generation"] != item["generation"]
            or not current["enabled"]
            or current["tag_id"] != item["tag_id"]
        ):
            _transition(conn, deployment, document_id, claim, status="queued", reason=None)
            return
        member = _member(conn, deployment, document_id)
        tagged = item["tag_id"] in document_tags
        conn.execute(
            """UPDATE series_tag_projection_state SET observed_member = ?, observed_tagged = ?
               WHERE deployment_id = ? AND document_id = ? AND claim_id = ?""",
            (int(member), int(tagged), deployment, document_id, claim),
        )
        if (
            not item["add_approved"]
            and not item["remove_approved"]
            and item["expected_tagged"] is not None
            and tagged != bool(item["expected_tagged"])
        ):
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="conflict",
                reason="The tag changed after the backfill preview. Review before changing it.",
            )
            return
        if item["remove_approved"] and member:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="conflict",
                reason="Membership changed after removal was approved. Review the current state.",
            )
            return
        if item["add_approved"] and (not member or tagged):
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="conflict",
                reason="The document changed after addition was approved. Review the current state.",
            )
            return
        if member and tagged:
            if item["origin"] == "none":
                _transition(
                    conn,
                    deployment,
                    document_id,
                    claim,
                    status="conflict",
                    reason="The tag was already present; its ownership is unknown.",
                )
            else:
                status = "external" if item["origin"] == "external" else "synced"
                _transition(conn, deployment, document_id, claim, status=status, reason=None)
                _ack(conn, deployment, document_id, item["generation"])
            return
        if not member and not tagged:
            _transition(
                conn, deployment, document_id, claim, status="synced", reason=None, origin="none"
            )
            _ack(conn, deployment, document_id, item["generation"])
            return
        if not member and tagged and not item["remove_approved"]:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="conflict",
                reason="The tag remains on a document outside a series. Review before removal.",
            )
            return
        if member and not tagged and item["origin"] != "none" and not item["add_approved"]:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="conflict",
                reason="The series tag was removed in Paperless. Review before changing it.",
            )
            return
        if not write_enabled():
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="retryable",
                operation=(
                    "remove"
                    if item["remove_approved"]
                    else "add_approved"
                    if item["add_approved"]
                    else None
                ),
                reason="Paperless writeback is disabled. Enable it before retrying.",
            )
            return
        operation = (
            "remove"
            if item["remove_approved"]
            else "add_approved"
            if item["add_approved"]
            else "add"
        )
        _transition(
            conn,
            deployment,
            document_id,
            claim,
            status="submitting",
            operation=operation,
            reason="Submission is in progress; do not retry an uncertain result.",
        )

    try:
        response = await client.submit_document_tag_edit(
            document_id, item["tag_id"], remove=operation == "remove"
        )
    except NETWORK_ERRORS:
        logger.warning("Paperless tag submission for document %s is unconfirmed", document_id)
        with conn:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="unknown",
                operation=operation,
                reason="Submission outcome is unknown. Check Paperless tasks; do not retry blindly.",
            )
        return
    with conn:
        if response.status_code in {400, 401, 403, 404, 422}:
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="retryable",
                operation=operation,
                reason=f"Paperless rejected the tag request (HTTP {response.status_code}).",
            )
            return
        try:
            payload = response.json()
        except ValueError:
            payload = None
        task_id = payload.get("task_id") if isinstance(payload, dict) else None
        if (
            not response.is_success
            or not isinstance(task_id, str)
            or not task_id.strip()
            or payload.get("result") != "OK"
        ):
            _transition(
                conn,
                deployment,
                document_id,
                claim,
                status="unknown",
                operation=operation,
                reason="Paperless did not confirm a task ID. Check its tasks before taking action.",
            )
            return
        _transition(
            conn,
            deployment,
            document_id,
            claim,
            status="pending",
            operation=operation,
            task_id=task_id,
            reason="Waiting for the Paperless task and final document state.",
        )


async def _poll(db: SourceDatabase, client: PaperlessClient, item: sqlite3.Row) -> None:
    conn, deployment, document_id = db.connect(), db.deployment_id, item["document_id"]
    task_id = item["task_id"]
    try:
        task = await client.get_task(task_id)
        if not isinstance(task, dict) or task.get("task_id") != task_id:
            with conn:
                conn.execute(
                    """UPDATE series_tag_projection_state
                       SET reason = ?, updated_at = ?
                       WHERE deployment_id = ? AND document_id = ?
                         AND status = 'pending' AND task_id = ?""",
                    (
                        "Paperless has not confirmed the exact task; checking will continue.",
                        _now(),
                        deployment,
                        document_id,
                        task_id,
                    ),
                )
            return
        status = task.get("status")
        if status not in {"success", "failure", "revoked"}:
            with conn:
                conn.execute(
                    """UPDATE series_tag_projection_state SET reason = ?, updated_at = ?
                       WHERE deployment_id = ? AND document_id = ?
                         AND status = 'pending' AND task_id = ?""",
                    (
                        "Waiting for the Paperless task and final document state.",
                        _now(),
                        deployment,
                        document_id,
                        task_id,
                    ),
                )
            return
        tags = _tags(await client.get_document(document_id)) if status == "success" else set()
    except NETWORK_ERRORS:
        logger.warning("Could not reconcile Paperless task %s", task_id)
        with conn:
            conn.execute(
                """UPDATE series_tag_projection_state SET reason = ?, updated_at = ?
                   WHERE deployment_id = ? AND document_id = ?
                     AND status = 'pending' AND task_id = ?""",
                (
                    "Could not check the task or final document. Checking will continue.",
                    _now(),
                    deployment,
                    document_id,
                    task_id,
                ),
            )
        return
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        current = conn.execute(
            """SELECT * FROM series_tag_projection_state
               WHERE deployment_id = ? AND document_id = ? AND status = 'pending'
                 AND task_id = ? AND claim_id = ?""",
            (deployment, document_id, task_id, item["claim_id"]),
        ).fetchone()
        if current is None:
            return
        if status != "success":
            _transition(
                conn,
                deployment,
                document_id,
                item["claim_id"],
                status="retryable",
                operation=current["operation"],
                task_id=task_id,
                reason="The Paperless task failed. Retry will recheck the document first.",
            )
            return
        expected = current["operation"] in {"add", "add_approved"}
        if (current["tag_id"] in tags) != expected:
            conn.execute(
                """UPDATE series_tag_projection_state SET observed_member = ?, observed_tagged = ?
                   WHERE deployment_id = ? AND document_id = ? AND claim_id = ?""",
                (
                    int(_member(conn, deployment, document_id)),
                    int(current["tag_id"] in tags),
                    deployment,
                    document_id,
                    item["claim_id"],
                ),
            )
            _transition(
                conn,
                deployment,
                document_id,
                item["claim_id"],
                status="conflict",
                reason="The task succeeded but the final tag state differs. Review in Paperless.",
            )
            return
        origin = "owl" if expected else "none"
        _transition(
            conn,
            deployment,
            document_id,
            item["claim_id"],
            status="synced",
            reason=None,
            origin=origin,
        )
        _ack(conn, deployment, document_id, current["generation"])


async def process_once(
    db: SourceDatabase, client: PaperlessClient, *, write_enabled: Callable[[], bool]
) -> None:
    conn = db.connect()
    tasks = conn.execute(
        """SELECT * FROM series_tag_projection_state
           WHERE deployment_id = ? AND status = 'pending' ORDER BY updated_at LIMIT 50""",
        (db.deployment_id,),
    ).fetchall()
    for task in tasks:
        await _poll(db, client, task)
    if write_enabled():
        for _ in range(20):
            item = _claim(db)
            if item is None:
                break
            await _check_and_submit(db, client, item, write_enabled)
    await audit_once(db, client)


async def audit_once(db: SourceDatabase, client: PaperlessClient) -> None:
    conn, deployment = db.connect(), db.deployment_id
    cutoff = (datetime.now(UTC) - timedelta(minutes=5)).isoformat()
    rows = conn.execute(
        """SELECT s.* FROM series_tag_projection_state s
           JOIN series_tag_projection_config c ON c.deployment_id = s.deployment_id
           JOIN series_tag_projection_pending p
             ON p.deployment_id = s.deployment_id AND p.document_id = s.document_id
           WHERE s.deployment_id = ? AND c.enabled = 1 AND s.status IN ('synced', 'external')
             AND p.generation = p.processed_generation
             AND (s.last_checked_at IS NULL OR s.last_checked_at < ?)
           ORDER BY s.last_checked_at LIMIT 20""",
        (deployment, cutoff),
    ).fetchall()
    for row in rows:
        try:
            tags = _tags(await client.get_document(row["document_id"]))
        except NETWORK_ERRORS:
            logger.warning("Could not audit Paperless tag on document %s", row["document_id"])
            with conn:
                conn.execute(
                    """UPDATE series_tag_projection_state
                       SET reason = ?, last_checked_at = ?
                       WHERE deployment_id = ? AND document_id = ? AND status = ?
                         AND updated_at = ?""",
                    (
                        "Could not check the current Paperless tag. Verification will retry.",
                        _now(),
                        deployment,
                        row["document_id"],
                        row["status"],
                        row["updated_at"],
                    ),
                )
            continue
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = conn.execute(
                """SELECT s.*, p.generation AS pending_generation, p.processed_generation
                   FROM series_tag_projection_state s JOIN series_tag_projection_pending p
                     ON p.deployment_id = s.deployment_id AND p.document_id = s.document_id
                   WHERE s.deployment_id = ? AND s.document_id = ?""",
                (deployment, row["document_id"]),
            ).fetchone()
            if (
                current is None
                or current["status"] != row["status"]
                or current["updated_at"] != row["updated_at"]
                or current["pending_generation"] != current["processed_generation"]
            ):
                continue
            member = _member(conn, deployment, row["document_id"])
            tagged = row["tag_id"] in tags
            if row["status"] == "external":
                mismatch = row["accepted_member"] != int(member) or row["accepted_tagged"] != int(
                    tagged
                )
            else:
                mismatch = member != tagged
            if mismatch:
                conn.execute(
                    """UPDATE series_tag_projection_pending
                       SET generation = generation + 1, updated_at = ?
                       WHERE deployment_id = ? AND document_id = ?""",
                    (_now(), deployment, row["document_id"]),
                )
                conn.execute(
                    """UPDATE series_tag_projection_state
                       SET status = 'conflict', reason = ?, updated_at = ?, last_checked_at = ?,
                           observed_member = ?, observed_tagged = ?
                       WHERE deployment_id = ? AND document_id = ?""",
                    (
                        "Paperless tag or OWL membership changed since the last review.",
                        _now(),
                        _now(),
                        int(member),
                        int(tagged),
                        deployment,
                        row["document_id"],
                    ),
                )
            else:
                conn.execute(
                    """UPDATE series_tag_projection_state SET last_checked_at = ?,
                       reason = CASE WHEN status = 'external'
                           THEN 'Left unchanged by review; OWL will not claim ownership.'
                           ELSE NULL END
                       WHERE deployment_id = ? AND document_id = ?""",
                    (_now(), deployment, row["document_id"]),
                )


def pending_item(db: SourceDatabase, document_id: int) -> sqlite3.Row | None:
    return (
        db.connect()
        .execute(
            """SELECT p.*, s.status, s.origin, s.tag_id, s.task_id, s.reason, s.operation
           FROM series_tag_projection_pending p
           LEFT JOIN series_tag_projection_state s
             ON s.deployment_id = p.deployment_id AND s.document_id = p.document_id
           WHERE p.deployment_id = ? AND p.document_id = ?""",
            (db.deployment_id, document_id),
        )
        .fetchone()
    )


def documents_snapshot(db: SourceDatabase) -> list[int]:
    return [
        row[0]
        for row in db.connect().execute(
            """SELECT DISTINCT m.document_id FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               WHERE s.deployment_id = ? ORDER BY m.document_id""",
            (db.deployment_id,),
        )
    ]


def encode_preview(documents: list[dict[str, Any]]) -> str:
    return json.dumps(documents, separators=(",", ":"), sort_keys=True)
