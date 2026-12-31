"""Paperless import history and review actions."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any, Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Query, Request

from doc_intelligence_hub.api.routers import (
    get_loaded_statement_config,
    make_paperless_client,
    raise_api_error,
)
from doc_intelligence_hub.api.routers.document_sources import paperless_deployment_identity
from doc_intelligence_hub.modules.paperless_imports import service
from doc_intelligence_hub.modules.triage.database import (
    PaperlessImportEvent,
    PaperlessImportSync,
    PaperlessImportTask,
    TriageQueueItem,
    clear_paperless_import_deferrals,
    get_session,
    init_db,
)

router = APIRouter(prefix="/api/imports", tags=["imports"])
logger = logging.getLogger(__name__)


def deployment_for_request(request: Request) -> str | None:
    config = get_loaded_statement_config(request)
    url = request.app.state.hub_settings.paperless_url or (
        config.source.paperless_url if config else None
    )
    return paperless_deployment_identity(url) if url else None


def _item(db: Any, item_id: str, deployment: str | None) -> TriageQueueItem:
    item = db.get(TriageQueueItem, item_id)
    if (
        not item
        or item.item_type != "paperless_import"
        or service._meta(item).get("deployment_id") != deployment
    ):
        raise_api_error(404, "import_not_found", "Import not found.")
    return item


async def _sync(request: Request, deployment: str) -> dict:
    try:
        client = make_paperless_client(request, timeout=30)
    except Exception:
        service.mark_unavailable(deployment)
        raise
    try:
        return await service.sync(client, deployment)
    except Exception:
        logger.warning("Paperless import sync failed", exc_info=True)
        raise_api_error(
            502, "paperless_sync_failed", "Paperless imports could not be synchronized."
        )
    finally:
        await client.aclose()


@router.post("/sync")
async def sync_imports(request: Request) -> dict:
    deployment = deployment_for_request(request)
    if not deployment:
        raise_api_error(503, "paperless_not_configured", "Paperless is not configured.")
    async with service.lock:
        return await _sync(request, deployment)


@router.get("")
async def list_imports(
    request: Request,
    status: Literal["open", "pending", "deferred", "resolved", "dismissed"] | None = None,
    kind: Literal["trashed", "duplicate", "failure", "revoked"] | None = None,
    source: str | None = Query(default=None, max_length=200),
    search: str | None = Query(default=None, max_length=200),
    sort: Literal["priority", "recent"] = "priority",
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
) -> dict:
    init_db()
    clear_paperless_import_deferrals()
    deployment = deployment_for_request(request)
    with get_session() as db:
        state = db.get(PaperlessImportSync, deployment) if deployment else None
        rows = db.query(TriageQueueItem).filter_by(item_type="paperless_import").all()
        items = [
            service.item_dict(db, row, state)
            for row in rows
            if service._meta(row).get("deployment_id") == deployment
        ]
        sources = sorted(
            {
                task["trigger_source"]
                for item in items
                for task in item["tasks"]
                if isinstance(task.get("trigger_source"), str) and task["trigger_source"]
            }
        )
        if status:
            if status in {"open", "pending"}:
                items = [item for item in items if item["status"] == "open"]
            elif status in {"resolved", "dismissed"}:
                items = [item for item in items if item["status"] == "resolved"]
            else:
                items = []
        if kind:
            if kind == "trashed":
                items = [
                    item
                    for item in items
                    if item["kind"] == "duplicate" and item["document_state"] == "trash"
                ]
            elif kind == "duplicate":
                items = [
                    item
                    for item in items
                    if item["kind"] == "duplicate" and item["document_state"] != "trash"
                ]
            else:
                items = [item for item in items if item["kind"] == kind]
        if source:
            items = [
                item
                for item in items
                if any(task.get("trigger_source") == source for task in item["tasks"])
            ]
        if search:
            needle = search.casefold()
            items = [
                item
                for item in items
                if needle
                in json.dumps(
                    [item["document_title"], item["duplicate_of"], item["tasks"]],
                    ensure_ascii=False,
                ).casefold()
            ]

        def sort_key(item: dict) -> tuple:
            latest = max(
                (service._task_order(task)[0] for task in item["tasks"]),
                default=float("-inf"),
            )
            priority = (
                0 if item["document_state"] == "trash" else 1 if item["kind"] != "duplicate" else 2
            )
            return (
                *((0 if item["status"] == "open" else 1, priority) if sort == "priority" else ()),
                -latest,
                item["id"],
            )

        items.sort(key=sort_key)
        return {
            "items": items[offset : offset + limit],
            "sources": sources,
            "total": len(items),
            "limit": limit,
            "offset": offset,
            "last_synced_at": state.last_synced_at.isoformat() + "Z"
            if state and state.last_synced_at
            else None,
            "available": bool(state and state.available),
        }


@router.get("/status")
async def imports_status(request: Request) -> dict:
    init_db()
    deployment = deployment_for_request(request)
    with get_session() as db:
        state = db.get(PaperlessImportSync, deployment) if deployment else None
        return {
            "configured": bool(deployment),
            "available": bool(state and state.available),
            "last_synced_at": state.last_synced_at.isoformat() + "Z"
            if state and state.last_synced_at
            else None,
        }


@router.get("/{item_id}")
async def get_import(item_id: str, request: Request) -> dict:
    init_db()
    clear_paperless_import_deferrals()
    deployment = deployment_for_request(request)
    with get_session() as db:
        result = service.item_dict(
            db, _item(db, item_id, deployment), db.get(PaperlessImportSync, deployment)
        )
        settings = request.app.state.hub_settings
        config = get_loaded_statement_config(request)
        base = (
            settings.paperless_browser_url
            or settings.paperless_url
            or (config.source.paperless_url if config else None)
        )
        parsed = urlsplit(base or "")
        result["trash_url"] = (
            f"{base.rstrip('/')}/trash"
            if parsed.scheme in {"http", "https"} and parsed.netloc
            else None
        )
        return result


async def perform_action(
    item_id: str, action: str, request: Request, *, routine_only: bool = False
) -> dict:
    init_db()
    deployment = deployment_for_request(request)
    if not deployment:
        raise_api_error(503, "paperless_not_configured", "Paperless is not configured.")
    async with service.lock:
        with get_session() as db:
            item = _item(db, item_id, deployment)
            if action == "reopen":
                raise_api_error(
                    409,
                    "paperless_reopen_unsupported",
                    "Paperless does not support reopening acknowledged tasks.",
                )
            duplicate = service._meta(item).get("duplicate_of")
        if not request.app.state.hub_settings.write_to_paperless:
            raise_api_error(409, "paperless_writes_disabled", "Paperless writes are disabled.")
        # Dismissal only acknowledges tasks already shown (Paperless confirms the count),
        # so it skips the slow full sync. Restore needs current document state.
        if action == "restore":
            try:
                await _sync(request, deployment)
            except HTTPException as exc:
                detail = exc.detail if isinstance(exc.detail, dict) else {}
                raise_api_error(
                    exc.status_code,
                    detail.get("code", "paperless_sync_failed"),
                    detail.get("message", "Paperless imports could not be synchronized."),
                    {
                        "document_id": duplicate,
                        "restore_attempted": False,
                        "restore_confirmed": False,
                        "acknowledgement_attempted": False,
                        "acknowledgement_confirmed": False,
                    },
                )
        client = make_paperless_client(request, timeout=30)
        try:
            with get_session() as db:
                item = _item(db, item_id, deployment)
                meta = service._meta(item)
                if routine_only:
                    state = meta.get("document_state")
                    if meta.get("kind") == "duplicate" and state == "live":
                        document_id = meta["duplicate_of"]
                        states = await service.document_states(client, {document_id})
                        state = states[document_id][0]
                    if meta.get("kind") != "duplicate" or state != "live":
                        raise_api_error(
                            409,
                            "import_not_routine",
                            "The matching document is no longer confirmed in the library.",
                        )
                task_rows = (
                    db.query(PaperlessImportTask)
                    .filter_by(deployment=deployment, item_id=item_id)
                    .all()
                )
                ids = [
                    row.task_id
                    for row in task_rows
                    if not json.loads(row.record_json)["acknowledged"]
                ]
                if action == "dismiss" and not ids:
                    return service.item_dict(db, item, db.get(PaperlessImportSync, deployment))
                if ids and meta.get("unavailable_task_count"):
                    raise_api_error(
                        409,
                        "paperless_tasks_unavailable",
                        "Some tasks are no longer available in Paperless; their status cannot "
                        "be confirmed. Check Paperless permissions or task history.",
                    )
                if action == "restore":
                    if not meta.get("duplicate_of") or meta.get("document_state") != "trash":
                        raise_api_error(
                            409,
                            "import_not_restorable",
                            "The matching document is not confirmed in trash.",
                        )
                    try:
                        await client.restore_trash_document(meta["duplicate_of"])
                    except Exception:
                        raise_api_error(
                            502,
                            "paperless_restore_failed",
                            "Paperless did not confirm the restore; the OWL status is unchanged.",
                            {
                                "document_id": meta["duplicate_of"],
                                "restore_attempted": True,
                                "restore_confirmed": False,
                                "acknowledgement_attempted": False,
                                "acknowledgement_confirmed": False,
                            },
                        )
                    meta["document_state"] = "live"
                    meta["deleted_at"] = None
                    meta["trash_delay"] = None
                    item.metadata_json = json.dumps(meta)
                    item.priority = 60
                    service._update_review_metadata(
                        item, [json.loads(row.record_json) for row in task_rows]
                    )
                    db.add(
                        PaperlessImportEvent(
                            item_id=item_id, action="restored", created_at=service._now()
                        )
                    )
                    db.commit()
                try:
                    if ids:
                        await client.acknowledge_import_tasks(ids)
                except Exception:
                    raise_api_error(
                        502,
                        "paperless_acknowledge_failed",
                        "Paperless did not confirm acknowledgement; the OWL status is unchanged.",
                        {
                            "document_id": meta.get("duplicate_of"),
                            "restore_attempted": action == "restore",
                            "restore_confirmed": action == "restore",
                            "acknowledgement_attempted": True,
                            "acknowledgement_confirmed": False,
                        },
                    )
                for row in db.query(PaperlessImportTask).filter_by(
                    deployment=deployment, item_id=item_id
                ):
                    task = json.loads(row.record_json)
                    task["acknowledged"] = True
                    row.record_json = json.dumps(task)
                if item.status in {"pending", "deferred"}:
                    item.status = "resolved"
                    item.resolved_at = service._now()
                    item.deferred_until = None
                item.resolved_action = action
                db.add(
                    PaperlessImportEvent(item_id=item_id, action=action, created_at=service._now())
                )
                db.commit()
                return service.item_dict(db, item, db.get(PaperlessImportSync, deployment))
        finally:
            await client.aclose()


@router.post("/{item_id}/dismiss")
async def dismiss_import(item_id: str, request: Request) -> dict:
    return await perform_action(item_id, "dismiss", request)


@router.post("/{item_id}/restore")
async def restore_import(item_id: str, request: Request) -> dict:
    return await perform_action(item_id, "restore", request)


@router.post("/{item_id}/reopen")
async def reopen_import(item_id: str, request: Request) -> dict:
    return await perform_action(item_id, "reopen", request)


async def sync_worker(app: Any) -> None:
    while True:
        try:
            request = Request({"type": "http", "app": app, "headers": []})
            deployment = deployment_for_request(request)
            if deployment:
                async with service.lock:
                    await _sync(request, deployment)
        except Exception:
            logger.warning("Scheduled Paperless import sync failed")
        await asyncio.sleep(300)
