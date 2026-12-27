"""Refresh grouped document-title findings in the Needs Review queue."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import sqlite3
from datetime import UTC, datetime
from typing import Any

import httpx
from fastapi import HTTPException, Request

from doc_intelligence_hub.api.routers import document_sources
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError
from doc_intelligence_hub.modules.document_sources.models import NamingRuleReviewRequest
from doc_intelligence_hub.modules.triage.database import TriageQueueItem, get_session

logger = logging.getLogger(__name__)
_scan_lock = asyncio.Lock()
_MAX_RULE_PAGES = 100


def _item_id(deployment: str, kind: str, target: str) -> str:
    digest = hashlib.sha256(f"{deployment}\0{kind}\0{target}".encode()).hexdigest()[:32]
    return f"naming-{digest}"


def _reconcile(deployment: str, groups: list[dict[str, Any]]) -> int:
    session = get_session()
    created = 0
    try:
        existing = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "naming_review",
                TriageQueueItem.source == "naming_scan",
            )
            .all()
        )
        by_id = {item.id: item for item in existing}
        seen = set()
        now = datetime.now(UTC)
        for group in groups:
            item_id = _item_id(deployment, group["kind"], group["target_id"])
            seen.add(item_id)
            item = by_id.get(item_id)
            needs_attention = group["count"] > 0 or group["incomplete"]
            if not needs_attention:
                if item and item.status in {"pending", "deferred"}:
                    item.status = "resolved"
                    item.resolved_at = now
                    item.resolved_action = "naming_scan_clear"
                continue
            if item is None:
                item = TriageQueueItem(
                    id=item_id,
                    item_type="naming_review",
                    source="naming_scan",
                    target_type=group["kind"],
                    target_id=group["target_id"],
                    priority=20,
                    status="pending",
                )
                session.add(item)
                created += 1
            elif item.status in {"resolved", "dismissed"}:
                item.status = "pending"
                item.resolved_at = None
                item.resolved_action = None
                item.deferred_until = None
            elif item.status == "deferred" and item.deferred_until:
                deferred = item.deferred_until
                if deferred.replace(tzinfo=UTC) <= now:
                    item.status = "pending"
                    item.deferred_until = None
            item.reason = group["reason"]
            item.metadata_json = json.dumps({**group, "deployment_id": deployment})
        for item in existing:
            if item.id in seen or item.status not in {"pending", "deferred"}:
                continue
            try:
                metadata = json.loads(item.metadata_json or "{}")
            except (TypeError, json.JSONDecodeError):
                logger.warning(
                    "Cannot reconcile naming queue item %s with invalid metadata", item.id
                )
                continue
            if metadata.get("deployment_id") == deployment:
                item.status = "resolved"
                item.resolved_at = now
                item.resolved_action = "naming_rule_inactive"
        session.commit()
        return created
    finally:
        session.close()


async def scan_naming_queue(request: Request) -> dict[str, Any]:
    """Scan configured conventions. An incomplete scan is never treated as compliant."""
    async with _scan_lock:
        database = document_sources._database(request)
        database.connect()
        observer = sqlite3.connect(database.path)
        version = observer.execute("PRAGMA data_version").fetchone()[0]
        initial_deployment = database.deployment_id
        database.close()
        try:
            return await _scan_naming_queue(request, observer, version, initial_deployment)
        finally:
            observer.close()


async def _scan_naming_queue(
    request: Request, observer: sqlite3.Connection, version: int, initial_deployment: str
) -> dict[str, Any]:
    database = document_sources._database(request)
    try:
        deployment = database.deployment_id
        if deployment != initial_deployment:
            raise HTTPException(
                status_code=409, detail="Paperless deployment changed; retry title scan."
            )
        series = {item.id: item for item in database.list_series()}
        schedules: dict[str, list[Any]] = {}
        for item in database.list_expectations():
            if (
                item.series_id
                and item.status == "confirmed"
                and item.expectation_mode != "not_expected"
                and item.title_convention
            ):
                schedules.setdefault(item.series_id, []).append(item)
        rules = document_sources.list_naming_rules(request)
    finally:
        database.close()

    groups: list[dict[str, Any]] = []
    failures = 0
    for series_id, attached in schedules.items():
        active = [item for item in attached if item.title_convention.queue_enabled]
        if not active or series_id not in series:
            continue
        group: dict[str, Any] = {
            "kind": "series",
            "target_id": series_id,
            "name": series[series_id].name,
            "schedule_id": active[0].id,
            "count": 0,
            "incomplete": False,
        }
        if series[series_id].migration_review_required:
            group.update(
                incomplete=True, reason="Review the series migration before checking titles."
            )
        elif len(attached) > 1:
            group.update(count=1, reason="Multiple series schedules have title conventions.")
        else:
            try:
                preview = await document_sources.preview_title_review(request, active[0].id)
                group["count"] = len(preview.findings)
                group["incomplete"] = preview.matched_document_count < len(
                    series[series_id].document_ids
                )
                group["reason"] = f"{group['count']} title finding(s)." + (
                    " Some series members could not be checked." if group["incomplete"] else ""
                )
            except (
                HTTPException,
                CircuitOpenError,
                PaperlessError,
                httpx.HTTPError,
                sqlite3.Error,
                ValueError,
            ):
                logger.exception("Could not scan title convention for series %s", series_id)
                group.update(
                    incomplete=True, reason="Title review could not be checked. Retry the scan."
                )
        failures += int(group["incomplete"])
        groups.append(group)

    for rule in rules:
        if rule.mode != "matching" or not rule.convention.queue_enabled:
            continue
        group = {
            "kind": "rule",
            "target_id": rule.id,
            "name": rule.name,
            "count": 0,
            "incomplete": False,
        }
        cursor = None
        cursors: set[str] = set()
        try:
            for _ in range(_MAX_RULE_PAGES):
                page = await document_sources.review_naming_rule(
                    request, rule.id, NamingRuleReviewRequest(cursor=cursor)
                )
                group["count"] += sum(
                    row["status"] in {"ready", "missing", "conflict"} for row in page["findings"]
                )
                cursor = page["next_cursor"]
                if not cursor:
                    break
                if cursor in cursors:
                    raise ValueError("Repeated Paperless page cursor")
                cursors.add(cursor)
            else:
                group["incomplete"] = True
            group["reason"] = f"{group['count']} title finding(s)." + (
                " Scan reached its page limit; further documents were not checked."
                if group["incomplete"]
                else ""
            )
        except (
            HTTPException,
            CircuitOpenError,
            PaperlessError,
            httpx.HTTPError,
            sqlite3.Error,
            ValueError,
        ):
            logger.exception("Could not scan naming rule %s", rule.id)
            group.update(
                incomplete=True,
                reason="Title review could not be checked completely. Retry the scan.",
            )
        failures += int(group["incomplete"])
        groups.append(group)
    current = document_sources._database(request)
    try:
        changed = current.deployment_id != deployment
    finally:
        current.close()
    if changed or observer.execute("PRAGMA data_version").fetchone()[0] != version:
        raise HTTPException(
            status_code=409, detail="Title settings changed during the scan; retry."
        )
    created = _reconcile(deployment, groups)
    return {"items_created": created, "incomplete_groups": failures}
