"""Durable Paperless import observations and their Needs Review entries."""

from __future__ import annotations

import asyncio
import json
import logging
import uuid
from datetime import UTC, datetime
from typing import Any

import httpx

from doc_intelligence_hub.modules.triage.database import (
    PaperlessImportEvent,
    PaperlessImportSync,
    PaperlessImportTask,
    TriageQueueItem,
    clear_paperless_import_deferrals,
    get_session,
    init_db,
)

lock = asyncio.Lock()
logger = logging.getLogger(__name__)


def _now() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _meta(item: TriageQueueItem) -> dict:
    return json.loads(item.metadata_json or "{}")


def _kind(task: dict) -> str:
    if task.get("task_type") == "consume_file" and (task.get("result_data") or {}).get(
        "duplicate_of"
    ):
        return "duplicate"
    return "revoked" if task["status"] == "revoked" else "failure"


def _validate(task: Any) -> None:
    if (
        not isinstance(task, dict)
        or type(task.get("id")) is not int
        or not isinstance(task.get("task_type"), str)
        or not task.get("task_type")
        or task.get("status") not in {"failure", "revoked"}
        or type(task.get("acknowledged")) is not bool
        or not isinstance(task.get("result_data") or {}, dict)
        or not isinstance(task.get("input_data") or {}, dict)
    ):
        raise ValueError("Invalid Paperless v10 task")
    duplicate = (
        (task.get("result_data") or {}).get("duplicate_of")
        if task["task_type"] == "consume_file"
        else None
    )
    if duplicate is not None and (type(duplicate) is not int or duplicate <= 0):
        raise ValueError("Invalid duplicate document ID")


def mark_unavailable(deployment: str) -> None:
    init_db()
    with get_session() as db:
        state = db.get(PaperlessImportSync, deployment)
        if not state:
            state = PaperlessImportSync(deployment=deployment)
            db.add(state)
        state.available = 0
        db.commit()


def _task_order(task: dict) -> tuple[float, int]:
    try:
        received = datetime.fromisoformat(str(task.get("date_created", "")).replace("Z", "+00:00"))
        if received.tzinfo is None:
            received = received.replace(tzinfo=UTC)
        timestamp = received.timestamp()
    except (ValueError, OverflowError, OSError):
        timestamp = float("-inf")
    return timestamp, task["id"]


def _update_review_metadata(item: TriageQueueItem, tasks: list[dict]) -> None:
    if not tasks:
        return
    latest = max(tasks, key=_task_order)
    meta = _meta(item)
    input_data = latest.get("input_data") or {}
    result = latest.get("result_data") or {}
    filename = input_data.get("filename")
    filename = filename if isinstance(filename, str) and filename else None
    task_type = latest.get("task_type_display") or latest["task_type"].replace("_", " ")
    kind = meta["kind"]
    if kind == "duplicate":
        matched = meta.get("document_title") or f"document #{meta['duplicate_of']}"
        state = meta.get("document_state", "unknown")
        suffix = {
            "trash": " (in Trash)",
            "missing": " (original unavailable)",
            "unknown": " (location unknown)",
        }.get(state, "")
        summary = f"Duplicate of {matched}{suffix}"
    else:
        detail = result.get("error_message") or result.get("reason")
        summary = (
            detail
            if isinstance(detail, str) and detail
            else (f"{task_type} cancelled" if kind == "revoked" else f"{task_type} failed")
        )
    meta.update(
        {
            "latest_filename": filename,
            "task_type": latest["task_type"],
            "task_type_display": task_type,
            "latest_task_id": latest["id"],
            "task_count": len(tasks),
            "outcome": kind,
            "summary": summary,
        }
    )
    if latest["task_type"] == "consume_file" and filename:
        item.reason = f"{filename} — {summary}"
    else:
        item.reason = f"{task_type} — {summary}"
    item.metadata_json = json.dumps(meta)


async def document_states(
    client: Any, ids: set[int]
) -> dict[int, tuple[str, str | None, str | None]]:
    if not ids:
        return {}
    try:
        trash = {doc["id"]: doc for doc in await client.list_trash()}
    except Exception:
        logger.warning("Paperless Trash could not be loaded", exc_info=True)
        trash = None
    limit = asyncio.Semaphore(8)

    async def state(doc_id: int) -> tuple[str, str | None, str | None]:
        if trash is not None and doc_id in trash:
            return ("trash", trash[doc_id].get("title"), trash[doc_id].get("deleted_at"))
        try:
            async with limit:
                doc = await client.get_document(doc_id)
            return ("live", doc.get("title"), None)
        except httpx.HTTPStatusError:
            return ("unknown", None, None)
        except Exception:
            logger.warning("Paperless document %s could not be checked", doc_id, exc_info=True)
            return ("unknown", None, None)

    ordered = list(ids)
    return dict(zip(ordered, await asyncio.gather(*map(state, ordered)), strict=True))


async def sync(client: Any, deployment: str) -> dict:
    """Fetch complete task snapshot before committing any changes."""
    init_db()
    clear_paperless_import_deferrals()
    try:
        tasks = await client.list_import_tasks()
        for task in tasks:
            _validate(task)
        if len({t["id"] for t in tasks}) != len(tasks):
            raise ValueError("Duplicate task IDs in Paperless response")
        ids = {
            (t.get("result_data") or {}).get("duplicate_of")
            for t in tasks
            if _kind(t) == "duplicate"
        }
        with get_session() as db:
            for row in db.query(PaperlessImportTask).filter_by(deployment=deployment):
                stored = json.loads(row.record_json)
                if _kind(stored) == "duplicate":
                    ids.add((stored.get("result_data") or {}).get("duplicate_of"))
        states = await document_states(client, {i for i in ids if i})
        trash_delay = None
        if any(state[0] == "trash" for state in states.values()):
            try:
                trash_delay = await client.get_trash_delay()
            except Exception:
                logger.warning("Paperless Trash retention could not be loaded", exc_info=True)
    except Exception:
        mark_unavailable(deployment)
        raise

    with get_session() as db:
        state = db.get(PaperlessImportSync, deployment)
        if state is None:
            state = PaperlessImportSync(deployment=deployment)
            db.add(state)
        existing = {
            t.task_id: t for t in db.query(PaperlessImportTask).filter_by(deployment=deployment)
        }
        for task in tasks:
            row = existing.get(task["id"])
            if row is not None:
                row.record_json = json.dumps(task)
        db.flush()
        tasks_by_item: dict[str, list[dict]] = {}
        for row in existing.values():
            tasks_by_item.setdefault(row.item_id, []).append(json.loads(row.record_json))
        existing_items = db.query(TriageQueueItem).filter_by(item_type="paperless_import").all()
        for item in existing_items:
            if _meta(item).get("deployment_id") != deployment:
                continue
            records = tasks_by_item.get(item.id, [])
            if not records:
                continue
            acknowledged = all(record["acknowledged"] for record in records)
            if acknowledged and item.status in {"pending", "deferred"}:
                item.status = "resolved"
                item.resolved_at = _now()
                item.resolved_action = "acknowledged_in_paperless"
                item.deferred_until = None
                db.add(PaperlessImportEvent(item_id=item.id, action="cleared_in_paperless"))
            elif not acknowledged and item.status != "pending":
                item.status = "pending"
                item.resolved_at = None
                item.resolved_action = None
                item.deferred_until = None
                db.add(PaperlessImportEvent(item_id=item.id, action="needs_attention_in_paperless"))
        db.flush()
        open_items = (
            db.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "paperless_import",
                TriageQueueItem.status.in_(("pending", "deferred")),
            )
            .all()
        )
        groups = {
            meta["duplicate_of"]: item
            for item in open_items
            if (meta := _meta(item)).get("deployment_id") == deployment and meta.get("duplicate_of")
        }
        created = 0
        # Stable processing order ensures old acknowledged tasks never absorb new ones.
        for task in sorted(tasks, key=lambda t: (t.get("date_created") or "", t["id"])):
            row = existing.get(task["id"])
            if row is not None:
                continue
            kind = _kind(task)
            duplicate = (
                (task.get("result_data") or {}).get("duplicate_of") if kind == "duplicate" else None
            )
            resolved = task["acknowledged"]
            item = groups.get(duplicate) if duplicate and not resolved else None
            if item is None:
                item_id = uuid.uuid4().hex
                item = TriageQueueItem(
                    id=item_id,
                    item_type="paperless_import",
                    priority=90
                    if duplicate and states.get(duplicate, (None,))[0] == "trash"
                    else 70
                    if kind != "duplicate"
                    else 60,
                    status="resolved" if resolved else "pending",
                    source="paperless",
                    target_type="paperless_import",
                    target_id=item_id,
                    reason="Paperless import requires attention",
                    metadata_json=json.dumps(
                        {"deployment_id": deployment, "kind": kind, "duplicate_of": duplicate}
                    ),
                    created_at=_now(),
                    resolved_at=_now() if resolved else None,
                    resolved_action="already_acknowledged" if resolved else None,
                )
                db.add(item)
                db.add(
                    PaperlessImportEvent(
                        item_id=item_id,
                        action="history" if resolved else "opened",
                        created_at=_now(),
                    )
                )
                if duplicate and not resolved:
                    groups[duplicate] = item
                created += 1
            db.add(
                PaperlessImportTask(
                    deployment=deployment,
                    task_id=task["id"],
                    item_id=item.id,
                    record_json=json.dumps(task),
                )
            )
        db.flush()
        tasks_by_item: dict[str, list[dict]] = {}
        for row in db.query(PaperlessImportTask).filter_by(deployment=deployment):
            tasks_by_item.setdefault(row.item_id, []).append(json.loads(row.record_json))
        observed_ids = {task["id"] for task in tasks}
        for item in db.query(TriageQueueItem).filter_by(item_type="paperless_import").all():
            meta = _meta(item)
            if meta.get("deployment_id") != deployment:
                continue
            meta["unavailable_task_count"] = sum(
                record["id"] not in observed_ids for record in tasks_by_item.get(item.id, [])
            )
            duplicate = meta.get("duplicate_of")
            if duplicate in states:
                doc_state, title, deleted_at = states[duplicate]
                meta["document_state"] = doc_state
                meta["deleted_at"] = deleted_at
                meta["trash_delay"] = (
                    trash_delay if doc_state == "trash" and type(trash_delay) is int else None
                )
                if title:
                    meta["document_title"] = title
                item.priority = 90 if doc_state == "trash" else 60 if doc_state == "live" else 65
            item.metadata_json = json.dumps(meta)
            _update_review_metadata(item, tasks_by_item.get(item.id, []))
        state.last_synced_at = _now()
        state.available = 1
        db.commit()
        return {
            "tasks": len(tasks),
            "created": created,
            "last_synced_at": state.last_synced_at.isoformat() + "Z",
            "available": True,
        }


def item_dict(db: Any, item: TriageQueueItem, state: PaperlessImportSync | None) -> dict:
    meta = _meta(item)
    tasks = [
        json.loads(row.record_json)
        for row in db.query(PaperlessImportTask)
        .filter_by(deployment=meta["deployment_id"], item_id=item.id)
        .order_by(PaperlessImportTask.task_id)
        .all()
    ]
    events = (
        db.query(PaperlessImportEvent)
        .filter_by(item_id=item.id)
        .order_by(PaperlessImportEvent.id)
        .all()
    )
    return {
        "id": item.id,
        "status": "resolved" if tasks and all(t["acknowledged"] for t in tasks) else "open",
        "owl_status": item.status,
        "triage_status": item.status if item.status in {"pending", "deferred"} else "resolved",
        "kind": meta["kind"],
        "duplicate_of": meta.get("duplicate_of"),
        "document_title": meta.get("document_title"),
        "document_state": meta.get("document_state", "unknown"),
        "deleted_at": meta.get("deleted_at"),
        "trash_delay": meta.get("trash_delay"),
        "task_count": len(tasks),
        "unavailable_task_count": meta.get("unavailable_task_count", 0),
        "tasks": tasks,
        "history": [
            {"action": event.action, "at": event.created_at.isoformat() + "Z"} for event in events
        ],
        "paperless_acknowledged": bool(tasks) and all(t["acknowledged"] for t in tasks),
        "created_at": item.created_at.isoformat() + "Z" if item.created_at else None,
        "deferred_until": item.deferred_until.isoformat() + "Z" if item.deferred_until else None,
        "resolved_at": item.resolved_at.isoformat() + "Z" if item.resolved_at else None,
        "last_synced_at": state.last_synced_at.isoformat() + "Z"
        if state and state.last_synced_at
        else None,
        "available": bool(state and state.available),
    }
