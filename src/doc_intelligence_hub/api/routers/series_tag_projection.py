from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request, Response
from pydantic import BaseModel, Field

from doc_intelligence_hub.api.routers import make_paperless_client, raise_api_error
from doc_intelligence_hub.api.routers.document_sources import _database
from doc_intelligence_hub.modules.document_sources.series_tag_projection import (
    _member,
    _now,
    _tags,
    documents_snapshot,
    encode_preview,
    pending_item,
    process_once,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)

router = APIRouter(prefix="/api/series-tag-projection", tags=["series-tag-projection"])
logger = logging.getLogger(__name__)


async def _verified_client(request: Request, db):
    client = make_paperless_client(request)
    if paperless_deployment_identity(client.base_url) != db.deployment_id:
        await client.aclose()
        raise_api_error(
            409,
            "paperless_deployment_mismatch",
            "The active Paperless connection does not match the source database. "
            "Refresh the connection before using projection.",
        )
    return client


def _require_current_deployment(request: Request, db) -> None:
    if _database(request).deployment_id != db.deployment_id:
        raise_api_error(
            409,
            "paperless_deployment_changed",
            "The Paperless connection changed. Refresh before continuing.",
        )


async def projection_worker(app) -> None:
    request = Request({"type": "http", "app": app})
    while True:
        db = None
        client = None
        try:
            db = _database(request)
            if not Path(db.path).is_file():
                await asyncio.sleep(15)
                continue
            conn = db.connect()
            config = _config(conn, db.deployment_id)
            has_pending_task = conn.execute(
                """SELECT 1 FROM series_tag_projection_state
                   WHERE deployment_id = ? AND status = 'pending' LIMIT 1""",
                (db.deployment_id,),
            ).fetchone()
            if (config and config["enabled"]) or has_pending_task:
                client = await _verified_client(request, db)
                await process_once(
                    db,
                    client,
                    write_enabled=lambda deployment=db.deployment_id: (
                        app.state.hub_settings.write_to_paperless
                        and _database(request).deployment_id == deployment
                    ),
                )
            with conn:
                conn.execute(
                    """INSERT INTO series_tag_projection_health (deployment_id, error, updated_at)
                       VALUES (?, NULL, ?) ON CONFLICT(deployment_id) DO UPDATE SET
                       error = NULL, updated_at = excluded.updated_at""",
                    (db.deployment_id, _now()),
                )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            if db is None and isinstance(exc, HTTPException) and exc.status_code == 503:
                logger.debug("Series tag projection is waiting for Paperless configuration")
            else:
                logger.exception("Series tag projection worker could not complete its pass")
            if db is not None:
                try:
                    conn = db.connect()
                    with conn:
                        conn.execute(
                            """INSERT INTO series_tag_projection_health
                               (deployment_id, error, updated_at) VALUES (?, ?, ?)
                               ON CONFLICT(deployment_id) DO UPDATE SET
                                   error = excluded.error, updated_at = excluded.updated_at""",
                            (
                                db.deployment_id,
                                "The projection worker could not run. Check the connection and logs.",
                                _now(),
                            ),
                        )
                except Exception:
                    logger.exception("Could not save projection worker error")
        finally:
            if db is not None:
                db.close()
            if client is not None:
                await client.aclose()
        await asyncio.sleep(15)


class Configuration(BaseModel):
    enabled: bool
    tag_id: int | None = Field(default=None, gt=0)


class BackfillApply(BaseModel):
    preview_id: str


class Review(BaseModel):
    generation: int = Field(gt=0)
    action: Literal["leave_unchanged", "remove_tag", "add_tag"]
    observed_member: bool
    observed_tagged: bool


def _config(conn, deployment):
    return conn.execute(
        "SELECT * FROM series_tag_projection_config WHERE deployment_id = ?", (deployment,)
    ).fetchone()


@router.get("")
def get_projection(request: Request) -> dict:
    db = _database(request)
    try:
        conn = db.connect()
        config = _config(conn, db.deployment_id)
        health = conn.execute(
            "SELECT error FROM series_tag_projection_health WHERE deployment_id = ?",
            (db.deployment_id,),
        ).fetchone()
        enabled = bool(config and config["enabled"])
        write_enabled = request.app.state.hub_settings.write_to_paperless
        rows = conn.execute(
            """SELECT p.document_id, p.generation, p.processed_generation,
                      p.updated_at AS pending_updated_at, s.*
               FROM series_tag_projection_pending p
               LEFT JOIN series_tag_projection_state s
                 ON s.deployment_id = p.deployment_id AND s.document_id = p.document_id
               WHERE p.deployment_id = ? ORDER BY p.updated_at DESC, p.document_id""",
            (db.deployment_id,),
        ).fetchall()
        items = []
        for row in rows:
            status = row["status"] or "queued"
            if status == "submitting":
                status = "unknown"
            is_conflict = status == "conflict"
            member = _member(conn, db.deployment_id, row["document_id"])
            observed_member = row["observed_member"]
            observed_tagged = row["observed_tagged"]
            reviewable = is_conflict and observed_member is not None and observed_tagged is not None
            items.append(
                {
                    "document_id": row["document_id"],
                    "tag_id": row["tag_id"] or (config["tag_id"] if config else None),
                    "status": status,
                    "reason": row["reason"],
                    "task_id": row["task_id"],
                    "generation": row["generation"],
                    "observed_member": bool(observed_member)
                    if observed_member is not None
                    else None,
                    "observed_tagged": bool(observed_tagged)
                    if observed_tagged is not None
                    else None,
                    "can_retry": status == "retryable" and enabled and write_enabled,
                    "can_leave_unchanged": reviewable,
                    "can_remove_tag": bool(
                        reviewable
                        and not observed_member
                        and observed_tagged
                        and not member
                        and enabled
                        and write_enabled
                    ),
                    "can_add_tag": bool(
                        reviewable
                        and observed_member
                        and not observed_tagged
                        and member
                        and enabled
                        and write_enabled
                    ),
                    "updated_at": row["updated_at"] or row["pending_updated_at"],
                }
            )
        return {
            "enabled": enabled,
            "tag_id": config["tag_id"] if config else None,
            "write_enabled": write_enabled,
            "worker_error": health["error"] if health else None,
            "items": items,
        }
    finally:
        db.close()


@router.get("/tags")
async def list_tags(request: Request) -> list[dict]:
    db = _database(request)
    client = await _verified_client(request, db)
    try:
        tags = await client.list_tags()
        return [
            {"id": tag["id"], "name": tag["name"]}
            for tag in tags
            if type(tag.get("id")) is int and isinstance(tag.get("name"), str)
        ]
    finally:
        db.close()
        await client.aclose()


@router.put("")
async def set_projection(request: Request, body: Configuration) -> dict:
    if body.enabled and body.tag_id is None:
        raise_api_error(422, "tag_required", "Choose an existing Paperless tag.")
    db = _database(request)
    try:
        if body.tag_id is not None:
            client = await _verified_client(request, db)
            try:
                tags = await client.list_tags()
                if body.tag_id not in {tag.get("id") for tag in tags}:
                    raise_api_error(
                        422, "tag_not_found", "The chosen Paperless tag no longer exists."
                    )
            finally:
                await client.aclose()
        _require_current_deployment(request, db)
        conn = db.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = _config(conn, db.deployment_id)
            if current and current["tag_id"] != body.tag_id:
                used = conn.execute(
                    """SELECT 1 FROM series_tag_projection_pending
                       WHERE deployment_id = ? LIMIT 1""",
                    (db.deployment_id,),
                ).fetchone()
                if used:
                    raise_api_error(
                        409,
                        "tag_change_requires_review",
                        "This tag has projection history. Changing it is not supported yet; "
                        "existing Paperless tags will not be changed.",
                    )
            conn.execute(
                """INSERT INTO series_tag_projection_config (deployment_id, enabled, tag_id)
                   VALUES (?, ?, ?)
                   ON CONFLICT(deployment_id) DO UPDATE SET
                       enabled = excluded.enabled, tag_id = excluded.tag_id""",
                (db.deployment_id, int(body.enabled), body.tag_id),
            )
    finally:
        db.close()
    return get_projection(request)


@router.post("/backfill/preview")
async def preview_backfill(request: Request) -> dict:
    db = _database(request)
    client = await _verified_client(request, db)
    try:
        conn = db.connect()
        config = _config(conn, db.deployment_id)
        if not config or not config["enabled"]:
            raise_api_error(409, "projection_disabled", "Enable projection before previewing.")
        tag_id = config["tag_id"]
        ids = documents_snapshot(db)
        tagged_documents = await client.list_documents_with_tag_id(tag_id)
        tagged_ids = set()
        for document in tagged_documents:
            if type(document.get("id")) is not int or tag_id not in _tags(document):
                raise ValueError("Paperless returned an invalid tagged-document listing")
            tagged_ids.add(document["id"])
        documents = []
        for document_id in ids:
            tags = _tags(await client.get_document(document_id))
            documents.append(
                {
                    "document_id": document_id,
                    "action": "already_tagged" if tag_id in tags else "would_add",
                }
            )
        _require_current_deployment(request, db)
        documents.extend(
            {"document_id": document_id, "action": "outside_series"}
            for document_id in sorted(tagged_ids - set(ids))
        )
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = _config(conn, db.deployment_id)
            if not current or not current["enabled"] or current["tag_id"] != tag_id:
                raise_api_error(409, "preview_stale", "Projection settings changed; preview again.")
            if documents_snapshot(db) != ids:
                raise_api_error(409, "preview_stale", "Membership changed; preview again.")
            preview_id = str(uuid.uuid4())
            conn.execute(
                "DELETE FROM series_tag_projection_previews WHERE created_at < ?",
                ((datetime.now(UTC) - timedelta(minutes=15)).isoformat(),),
            )
            conn.execute(
                """INSERT INTO series_tag_projection_previews
                   (id, deployment_id, tag_id, documents_json, created_at) VALUES (?, ?, ?, ?, ?)""",
                (preview_id, db.deployment_id, tag_id, encode_preview(documents), _now()),
            )
        return {"preview_id": preview_id, "documents": documents}
    finally:
        db.close()
        await client.aclose()


@router.post("/backfill/apply")
async def apply_backfill(request: Request, body: BackfillApply) -> dict:
    if not request.app.state.hub_settings.write_to_paperless:
        raise_api_error(409, "paperless_read_only", "Paperless writeback is disabled.")
    db = _database(request)
    client = await _verified_client(request, db)
    try:
        conn = db.connect()
        preview = conn.execute(
            """SELECT * FROM series_tag_projection_previews
               WHERE id = ? AND deployment_id = ?""",
            (body.preview_id, db.deployment_id),
        ).fetchone()
        if not preview:
            raise_api_error(409, "preview_expired", "Preview again before applying.")
        documents = json.loads(preview["documents_json"])
        tagged_documents = await client.list_documents_with_tag_id(preview["tag_id"])
        tagged_ids = set()
        for document in tagged_documents:
            if type(document.get("id")) is not int or preview["tag_id"] not in _tags(document):
                raise ValueError("Paperless returned an invalid tagged-document listing")
            tagged_ids.add(document["id"])
        preview_tagged = {
            document["document_id"]
            for document in documents
            if document["action"] in {"already_tagged", "outside_series"}
        }
        if tagged_ids != preview_tagged:
            raise_api_error(409, "preview_stale", "Paperless tags changed; preview again.")
        for document in documents:
            tags = _tags(await client.get_document(document["document_id"]))
            tagged = preview["tag_id"] in tags
            if tagged != (document["action"] in {"already_tagged", "outside_series"}):
                raise_api_error(409, "preview_stale", "Paperless tags changed; preview again.")
        _require_current_deployment(request, db)
        if not request.app.state.hub_settings.write_to_paperless:
            raise_api_error(409, "paperless_read_only", "Paperless writeback is disabled.")
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            config = _config(conn, db.deployment_id)
            preview = conn.execute(
                """SELECT * FROM series_tag_projection_previews
                   WHERE id = ? AND deployment_id = ?""",
                (body.preview_id, db.deployment_id),
            ).fetchone()
            if not preview or datetime.fromisoformat(preview["created_at"]) < (
                datetime.now(UTC) - timedelta(minutes=15)
            ):
                raise_api_error(409, "preview_expired", "Preview again before applying.")
            if not config or not config["enabled"] or config["tag_id"] != preview["tag_id"]:
                raise_api_error(409, "preview_stale", "Projection settings changed; preview again.")
            if json.loads(preview["documents_json"]) != documents:
                raise_api_error(409, "preview_stale", "The preview changed; preview again.")
            if documents_snapshot(db) != [
                document["document_id"]
                for document in documents
                if document["action"] != "outside_series"
            ]:
                raise_api_error(409, "preview_stale", "Membership changed; preview again.")
            for document in documents:
                conn.execute(
                    """INSERT INTO series_tag_projection_pending
                       (deployment_id, document_id, generation, updated_at) VALUES (?, ?, 1, ?)
                       ON CONFLICT(deployment_id, document_id) DO UPDATE SET
                           generation = generation + 1, updated_at = excluded.updated_at""",
                    (db.deployment_id, document["document_id"], _now()),
                )
                conn.execute(
                    """INSERT INTO series_tag_projection_backfill_intents
                       (deployment_id, document_id, generation, expected_tagged)
                       SELECT deployment_id, document_id, generation, ?
                       FROM series_tag_projection_pending
                       WHERE deployment_id = ? AND document_id = ?""",
                    (
                        int(document["action"] in {"already_tagged", "outside_series"}),
                        db.deployment_id,
                        document["document_id"],
                    ),
                )
            conn.execute(
                "DELETE FROM series_tag_projection_previews WHERE id = ?", (body.preview_id,)
            )
        return {"queued": len(documents)}
    finally:
        db.close()
        await client.aclose()


@router.post("/items/{document_id}/retry", status_code=204)
def retry_item(request: Request, document_id: int) -> Response:
    db = _database(request)
    try:
        conn = db.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            config = _config(conn, db.deployment_id)
            item = pending_item(db, document_id)
            if (
                not config
                or not config["enabled"]
                or not request.app.state.hub_settings.write_to_paperless
            ):
                raise_api_error(
                    409, "projection_disabled", "Enable projection and Paperless writeback."
                )
            if item is None or item["status"] != "retryable":
                raise_api_error(409, "retry_unavailable", "This item cannot safely be retried.")
            conn.execute(
                """UPDATE series_tag_projection_state SET status = ?,
                   reason = NULL, task_id = NULL, updated_at = ?
                   WHERE deployment_id = ? AND document_id = ?""",
                (
                    (
                        "approved_remove"
                        if item["operation"] == "remove"
                        else "approved_add"
                        if item["operation"] == "add_approved"
                        else "queued"
                    ),
                    _now(),
                    db.deployment_id,
                    document_id,
                ),
            )
        return Response(status_code=204)
    finally:
        db.close()


@router.post("/items/{document_id}/review", status_code=204)
async def review_item(request: Request, document_id: int, body: Review) -> Response:
    db = _database(request)
    client = await _verified_client(request, db)
    try:
        document_tags = _tags(await client.get_document(document_id))
        _require_current_deployment(request, db)
        conn = db.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            config = _config(conn, db.deployment_id)
            item = pending_item(db, document_id)
            if (
                not config
                or item is None
                or item["status"] != "conflict"
                or item["generation"] != body.generation
            ):
                raise_api_error(409, "review_stale", "This item changed. Refresh before reviewing.")
            member = _member(conn, db.deployment_id, document_id)
            tagged = item["tag_id"] in document_tags
            observed = conn.execute(
                """SELECT observed_member, observed_tagged FROM series_tag_projection_state
                   WHERE deployment_id = ? AND document_id = ?""",
                (db.deployment_id, document_id),
            ).fetchone()
            if (
                observed is None
                or observed["observed_member"] != int(body.observed_member)
                or observed["observed_tagged"] != int(body.observed_tagged)
                or member != body.observed_member
                or tagged != body.observed_tagged
            ):
                raise_api_error(409, "review_stale", "Paperless or membership changed; refresh.")
            if body.action == "remove_tag":
                if (
                    not config["enabled"]
                    or not request.app.state.hub_settings.write_to_paperless
                    or member
                    or not tagged
                ):
                    raise_api_error(409, "review_stale", "Removal is no longer applicable.")
                conn.execute(
                    """UPDATE series_tag_projection_state SET status = 'approved_remove',
                       generation = ?, reason = 'Removal was explicitly approved.', updated_at = ?
                       WHERE deployment_id = ? AND document_id = ?""",
                    (body.generation, _now(), db.deployment_id, document_id),
                )
            elif body.action == "add_tag":
                if (
                    not config["enabled"]
                    or not request.app.state.hub_settings.write_to_paperless
                    or not member
                    or tagged
                ):
                    raise_api_error(409, "review_stale", "Addition is no longer applicable.")
                conn.execute(
                    """UPDATE series_tag_projection_state SET status = 'approved_add',
                       generation = ?, reason = 'Addition was explicitly approved.', updated_at = ?
                       WHERE deployment_id = ? AND document_id = ?""",
                    (body.generation, _now(), db.deployment_id, document_id),
                )
            else:
                conn.execute(
                    """UPDATE series_tag_projection_state
                       SET status = 'external', origin = 'external', reason = ?,
                           accepted_member = ?, accepted_tagged = ?, updated_at = ?,
                           last_checked_at = ?
                       WHERE deployment_id = ? AND document_id = ?""",
                    (
                        "Left unchanged by review; OWL will not claim ownership.",
                        int(member),
                        int(tagged),
                        _now(),
                        _now(),
                        db.deployment_id,
                        document_id,
                    ),
                )
                conn.execute(
                    """UPDATE series_tag_projection_pending SET processed_generation = ?
                       WHERE deployment_id = ? AND document_id = ? AND generation = ?""",
                    (body.generation, db.deployment_id, document_id, body.generation),
                )
                conn.execute(
                    """DELETE FROM series_tag_projection_backfill_intents
                       WHERE deployment_id = ? AND document_id = ? AND generation <= ?""",
                    (db.deployment_id, document_id, body.generation),
                )
        return Response(status_code=204)
    finally:
        db.close()
        await client.aclose()


@router.post("/items/{document_id}/refresh", status_code=204)
async def refresh_item(request: Request, document_id: int) -> Response:
    db = _database(request)
    client = await _verified_client(request, db)
    try:
        tags = _tags(await client.get_document(document_id))
        _require_current_deployment(request, db)
        conn = db.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            item = pending_item(db, document_id)
            if item is None or item["status"] != "conflict":
                raise_api_error(409, "review_stale", "This item no longer needs review.")
            conn.execute(
                """UPDATE series_tag_projection_state
                   SET observed_member = ?, observed_tagged = ?, updated_at = ?
                   WHERE deployment_id = ? AND document_id = ?""",
                (
                    int(_member(conn, db.deployment_id, document_id)),
                    int(item["tag_id"] in tags),
                    _now(),
                    db.deployment_id,
                    document_id,
                ),
            )
        return Response(status_code=204)
    finally:
        db.close()
        await client.aclose()
