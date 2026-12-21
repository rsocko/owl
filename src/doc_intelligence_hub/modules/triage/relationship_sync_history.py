"""Persistence for manual Paperless relationship sync attempts."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Any

from doc_intelligence_hub.modules.triage.database import (
    DocumentRelationship,
    RelationshipSyncRun,
    get_session,
)


def _serialize(run: RelationshipSyncRun) -> dict[str, Any]:
    items = json.loads(run.items_json)
    return {
        "id": run.id,
        "started_at": run.started_at.isoformat(),
        "finished_at": run.finished_at.isoformat() if run.finished_at else None,
        "status": run.status,
        "attempted": len(items),
        "succeeded": sum(1 for item in items if item["synced"]),
        "failed": sum(1 for item in items if not item["synced"]),
        "remaining": run.remaining,
        "items": items,
    }


def start_sync_run() -> str:
    with get_session() as session:
        run = RelationshipSyncRun(status="running", items_json="[]")
        session.add(run)
        session.commit()
        return str(run.id)


def record_sync_item(run_id: str, item: dict[str, Any]) -> None:
    with get_session() as session:
        run = session.get(RelationshipSyncRun, run_id)
        if run is None:
            raise ValueError(f"Unknown relationship sync run {run_id}")
        relationship = session.get(DocumentRelationship, item["relationship_id"])
        if relationship is None:
            raise ValueError(f"Unknown relationship {item['relationship_id']}")
        relationship.paperless_synced = int(item["synced"])
        relationship.projection_error = item["error"]
        relationship.projection_error_code = item["error_code"]
        items = json.loads(run.items_json)
        items.append(item)
        run.items_json = json.dumps(items)
        session.commit()


def finish_sync_run(run_id: str, remaining: int) -> None:
    with get_session() as session:
        run = session.get(RelationshipSyncRun, run_id)
        if run is None:
            raise ValueError(f"Unknown relationship sync run {run_id}")
        run.status = "completed"
        run.remaining = remaining
        run.finished_at = datetime.now(UTC)
        session.commit()


def list_sync_runs(limit: int = 100) -> list[dict[str, Any]]:
    with get_session() as session:
        runs = (
            session.query(RelationshipSyncRun)
            .order_by(RelationshipSyncRun.started_at.desc(), RelationshipSyncRun.id.desc())
            .limit(limit)
            .all()
        )
        return [_serialize(run) for run in runs]
