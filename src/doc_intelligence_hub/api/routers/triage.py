"""Triage Queue API router — unified inbox for items needing human review.

Endpoints:
    GET    /api/triage/queue                       — List queue items (with filters)
    POST   /api/triage/queue/populate              — Trigger queue population scan
    POST   /api/triage/queue/bulk                  — Bulk action on multiple items
    POST   /api/triage/queue/bulk-confirm-threshold — Confirm all matches ≥ threshold
    GET    /api/triage/queue/{id}                   — Single item detail
    POST   /api/triage/queue/{id}/resolve           — Resolve item
    POST   /api/triage/queue/{id}/defer             — Defer item
    POST   /api/triage/queue/{id}/dismiss           — Dismiss item
    POST   /api/triage/queue/{id}/undo              — Undo resolution
    GET    /api/triage/stats                        — Counts by type and status
"""

from __future__ import annotations

import asyncio
import json
import logging
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from doc_intelligence_hub.modules.triage.database import (
    CorrectionEvent,
    bulk_confirm_by_threshold,
    bulk_defer_items,
    bulk_dismiss_items,
    bulk_resolve_items,
    count_queue_items,
    defer_queue_item,
    dismiss_queue_item,
    get_queue_item,
    get_queue_stats,
    list_queue_items,
    resolve_queue_item,
    undo_resolution,
)
from doc_intelligence_hub.modules.triage.database import (
    get_session as get_triage_session,
)
from doc_intelligence_hub.modules.triage.paperless_sync import (
    sync_all_pending,
    sync_correction_to_paperless,
)
from doc_intelligence_hub.modules.triage.quick_triage_reviews import (
    group_quick_triage_by_document,
    list_ai_suggestion_document_ids,
    list_quick_triage_reviews,
)
from doc_intelligence_hub.modules.triage.review_queue import build_context_reviews, query_reviews

router = APIRouter(prefix="/api/triage", tags=["triage"])
logger = logging.getLogger(__name__)
_REVIEW_SOURCE_TIMEOUT_SECONDS = 30

# Valid enum values for input validation
_VALID_ITEM_TYPES = {
    "action_classification",
    "duplicate_document",
    "eob_match_review",
    "grouping_anomaly",
    "naming_review",
    "ocr_quality_review",
    "orphan_document",
    "paperless_import",
}
_VALID_STATUSES = {"pending", "deferred", "resolved", "dismissed"}
_VALID_SORTS = {"priority", "created_at", "type"}
_VALID_OCR_REVIEW_STATUSES = {"UNCERTAIN", "REVIEW_RECOMMENDED", "FAILED"}
_VALID_ACTION_TYPES = {
    "PAY",
    "RESPOND",
    "SIGN",
    "SCHEDULE",
    "TASK",
    "REVIEW",
    "SHARE",
    "CANCEL",
    "RENEW",
    "DISPUTE",
}

# Orphan deferral period (days)
_ORPHAN_DEFER_DAYS = 30


# ------------------------------------------------------------------
# Request / response models
# ------------------------------------------------------------------


class ResolveRequest(BaseModel):
    action: str = Field(
        ..., description="Resolution action (e.g. 'confirm', 'reject', 'manual_link')"
    )
    payload: dict[str, Any] | None = Field(default=None, description="Action-specific details")


class DeferRequest(BaseModel):
    until: str | None = Field(
        default=None, description="ISO timestamp to defer until (default: 7 days from now)"
    )


class BulkActionRequest(BaseModel):
    action: str = Field(..., description="Bulk action: 'confirm', 'reject', 'defer', or 'dismiss'")
    item_ids: list[str] = Field(
        ..., max_length=200, description="List of triage queue item IDs (max 200)"
    )
    payload: dict[str, Any] | None = Field(
        default=None, description="Action-specific details (e.g. defer until)"
    )


class BulkConfirmThresholdRequest(BaseModel):
    min_confidence: int = Field(
        default=90, ge=0, le=100, description="Minimum confidence percentage"
    )


# ------------------------------------------------------------------
# Endpoints
# ------------------------------------------------------------------


def _naming_deployment(request: Request) -> str | None:
    from doc_intelligence_hub.api.routers.imports import deployment_for_request

    return deployment_for_request(request)


def _check_naming_visibility(item: dict[str, Any] | None, request: Request) -> None:
    if item and item["item_type"] in {"naming_review", "paperless_import"}:
        deployment = _naming_deployment(request)
        if not deployment or (item.get("metadata") or {}).get("deployment_id") != deployment:
            raise HTTPException(status_code=404, detail="Triage item not found")


@router.get("/review-queue")
async def review_queue(
    request: Request,
    status: Literal["pending", "deferred", "resolved"] = "pending",
    type: Annotated[list[str] | None, Query()] = None,
    search: str = Query(default="", max_length=200),
    quick: Annotated[list[str] | None, Query()] = None,
    priority: Annotated[list[str] | None, Query()] = None,
    due: Annotated[list[str] | None, Query()] = None,
    age: Annotated[list[str] | None, Query()] = None,
    correspondent: Annotated[list[str] | None, Query()] = None,
    action_type: str = "",
    ocr_review_status: str = "",
    sort: Literal["priority", "oldest", "recent", "due", "confidence"] = "priority",
    today: date | None = None,
    page: int = Query(default=0, ge=0),
    limit: int = Query(default=50, ge=1, le=200),
    item: str | None = Query(default=None, max_length=300),
    quick_view: Literal["decision", "document"] = "decision",
) -> dict[str, Any]:
    """Query stored and contextual reviews together before pagination."""
    from doc_intelligence_hub.api.routers import document_sources

    type = type or []
    quick = quick or []
    priority = priority or []
    due = due or []
    age = age or []
    correspondent = correspondent or []
    if set(type) - (_VALID_ITEM_TYPES | {"source_coverage", "quick_triage"}):
        raise HTTPException(status_code=400, detail="Invalid review type.")
    if quick_view == "document" and type != ["quick_triage"]:
        raise HTTPException(status_code=400, detail="Document view requires quick-triage reviews.")
    if action_type and action_type not in _VALID_ACTION_TYPES:
        raise HTTPException(status_code=400, detail="Invalid action type.")
    if ocr_review_status and ocr_review_status not in _VALID_OCR_REVIEW_STATUSES:
        raise HTTPException(status_code=400, detail="Invalid OCR review status.")
    if sort == "confidence" and (
        len(type) != 1
        or type[0]
        not in {
            "action_classification",
            "eob_match_review",
            "duplicate_document",
        }
    ):
        raise HTTPException(
            status_code=400, detail="Confidence sorting requires one compatible review type."
        )
    for selected, valid in (
        (quick, {"act-now", "overdue", "exclude-ocr"}),
        (priority, {"0", "1", "2"}),
        (due, {"overdue", "soon", "later", "unknown", "not-applicable"}),
        (age, {"week", "month", "older", "unknown"}),
    ):
        if set(selected) - valid:
            raise HTTPException(status_code=400, detail="Invalid review filter.")

    now = datetime.now(UTC)
    coverage_today = now.date()
    try:
        horizon = coverage_today.replace(year=coverage_today.year - 1)
    except ValueError:
        horizon = date(coverage_today.year - 1, 3, 1)
    deployment = _naming_deployment(request)

    async def stored() -> tuple[list[dict[str, Any]], int]:
        rows = await run_in_threadpool(
            list_queue_items,
            status=status,
            include_dismissed=status == "resolved",
            limit=None,
            naming_deployment=deployment,
        )
        malformed = 0
        for row in rows:
            if row["metadata"] is not None and not isinstance(row["metadata"], dict):
                row["metadata"] = None
                malformed += 1
        return rows, malformed

    async def inventory() -> tuple[list[Any], list[Any]]:
        sources = await run_in_threadpool(
            document_sources.list_document_sources,
            request,
            review_state=None,
            disposition=None,
            search=None,
        )
        series = await run_in_threadpool(
            document_sources.list_document_series,
            request,
            correspondent_id=None,
        )
        return (
            [source.model_dump(mode="json") for source in sources],
            [entry.model_dump(mode="json") for entry in series],
        )

    async def coverage_items() -> list[dict[str, Any]]:
        occurrences = await document_sources.list_document_coverage(
            request, coverage_today, horizon
        )
        return [entry.model_dump(mode="json") for entry in occurrences]

    async def assignment_items() -> list[dict[str, Any]]:
        histories = await document_sources.list_all_series_assignments(request)
        return [
            document_sources.SeriesAssignmentGroup.model_validate(entry).model_dump(mode="json")
            for entry in histories
        ]

    async def quick_triage_items() -> tuple[list[dict[str, Any]], bool]:
        from doc_intelligence_hub.api.routers.intake_review import (
            fresh_action_analysis_document_ids,
        )

        document_ids = await run_in_threadpool(list_ai_suggestion_document_ids)
        fresh_ids, not_fresh_ids, failed_ids = await fresh_action_analysis_document_ids(
            request, set(document_ids)
        )
        items = await run_in_threadpool(list_quick_triage_reviews, status, None, fresh_ids)
        return items, bool(not_fresh_ids or failed_ids)

    tasks = await asyncio.gather(
        asyncio.wait_for(stored(), timeout=_REVIEW_SOURCE_TIMEOUT_SECONDS),
        asyncio.wait_for(inventory(), timeout=_REVIEW_SOURCE_TIMEOUT_SECONDS),
        asyncio.wait_for(coverage_items(), timeout=_REVIEW_SOURCE_TIMEOUT_SECONDS),
        asyncio.wait_for(assignment_items(), timeout=_REVIEW_SOURCE_TIMEOUT_SECONDS),
        asyncio.wait_for(quick_triage_items(), timeout=_REVIEW_SOURCE_TIMEOUT_SECONDS),
        return_exceptions=True,
    )
    errors: dict[str, str] = {}
    for name, result in zip(
        ("triage", "inventory", "coverage", "assignments", "quick_triage"), tasks, strict=True
    ):
        if isinstance(result, BaseException) and not isinstance(result, Exception):
            raise result
        if isinstance(result, Exception):
            logger.error("Needs Review %s source failed", name, exc_info=result)
            errors[name] = {
                "triage": "Stored reviews could not be loaded.",
                "inventory": "Correspondent and series reviews could not be loaded.",
                "coverage": "Coverage reviews could not be loaded.",
                "assignments": "Member assignment history could not be loaded.",
                "quick_triage": "Quick-triage follow-ups could not be loaded.",
            }[name]
    triage, malformed = ([], 0) if isinstance(tasks[0], BaseException) else tasks[0]
    if malformed:
        logger.warning("Needs Review has %d stored items with malformed metadata", malformed)
        errors["triage_metadata"] = (
            "Some stored review details are malformed and may be incomplete."
        )
    inventory_result = None if isinstance(tasks[1], BaseException) else tasks[1]
    coverage = [] if isinstance(tasks[2], BaseException) else tasks[2]
    histories = [] if isinstance(tasks[3], BaseException) else tasks[3]
    quick_triage_result = ([], False) if isinstance(tasks[4], BaseException) else tasks[4]
    quick_triage, freshness_incomplete = quick_triage_result
    if freshness_incomplete and "quick_triage" not in errors:
        errors["quick_triage"] = (
            "Some AI follow-ups are hidden because their action analysis is not fresh or its freshness could not be verified."
        )
    contextual: list[dict[str, Any]] = []
    if inventory_result is not None:
        sources, series = inventory_result
        contextual, incomplete = await run_in_threadpool(
            build_context_reviews,
            sources,
            series,
            coverage,
            histories,
        )
        if incomplete and "assignments" not in errors:
            errors["assignments"] = "Some series or members were missing from assignment history."

    combined = [*triage, *quick_triage, *(contextual if status == "pending" else [])]
    rows, correspondents = await run_in_threadpool(
        query_reviews,
        combined,
        today=today or coverage_today,
        now=now,
        types=type,
        search=search,
        quick=quick,
        priorities=priority,
        dates=due,
        ages=age,
        correspondents=correspondent,
        action_type=action_type,
        ocr_status=ocr_review_status,
        sort=sort,
    )
    if quick_view == "document":
        rows = group_quick_triage_by_document(rows)
    if item:
        index = next((index for index, row in enumerate(rows) if row["id"] == item), None)
        if index is not None:
            page = index // limit
    page = min(page, max(0, (len(rows) - 1) // limit))
    return {
        "items": rows[page * limit : (page + 1) * limit],
        "total": len(rows),
        "page": page,
        "limit": limit,
        "correspondents": correspondents,
        "context_count": len(contextual),
        "errors": errors,
    }


@router.get("/queue")
async def list_queue(
    request: Request,
    type: str | None = Query(default=None, description="Filter by item type"),
    subtype: str | None = Query(default=None, description="Filter by item subtype"),
    action_type: str | None = Query(
        default=None, description="Filter action classifications by action type"
    ),
    status: str | None = Query(default=None, description="Filter by status"),
    include_dismissed: bool = Query(default=False, description="Include dismissed with resolved"),
    search: str | None = Query(
        default=None, max_length=200, description="Search safe summary fields"
    ),
    ocr_review_status: str | None = Query(
        default=None, description="Filter OCR reviews by assessment status"
    ),
    sort: str = Query(default="priority", description="Sort field"),
    limit: int = Query(default=50, ge=1, le=200, description="Max items to return"),
    offset: int = Query(default=0, ge=0, description="Pagination offset"),
) -> dict[str, Any]:
    """List triage queue items with optional filters."""
    if type and type not in _VALID_ITEM_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid type '{type}'. Must be one of: {', '.join(sorted(_VALID_ITEM_TYPES))}",
        )
    effective_action_type = action_type or (subtype if subtype in _VALID_ACTION_TYPES else None)
    effective_ocr_review_status = ocr_review_status or (
        subtype if type == "ocr_quality_review" and subtype in _VALID_OCR_REVIEW_STATUSES else None
    )
    if subtype and effective_action_type is None and effective_ocr_review_status is None:
        raise HTTPException(status_code=400, detail=f"Invalid subtype '{subtype}'.")
    if (
        effective_ocr_review_status
        and effective_ocr_review_status not in _VALID_OCR_REVIEW_STATUSES
    ):
        raise HTTPException(
            status_code=400,
            detail=f"Invalid OCR review status '{effective_ocr_review_status}'.",
        )
    if effective_action_type and effective_action_type not in _VALID_ACTION_TYPES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid action type '{effective_action_type}'.",
        )
    if status and status not in _VALID_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid status '{status}'. Must be one of: {', '.join(sorted(_VALID_STATUSES))}",
        )
    if sort not in _VALID_SORTS:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid sort '{sort}'. Must be one of: {', '.join(sorted(_VALID_SORTS))}",
        )
    if ocr_review_status and ocr_review_status not in _VALID_OCR_REVIEW_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Invalid OCR review status '{ocr_review_status}'. Must be one of: "
                f"{', '.join(sorted(_VALID_OCR_REVIEW_STATUSES))}"
            ),
        )

    if include_dismissed and status != "resolved":
        raise HTTPException(status_code=400, detail="include_dismissed requires resolved status.")
    deployment = _naming_deployment(request)
    items = await run_in_threadpool(
        list_queue_items,
        item_type=type,
        action_type=effective_action_type,
        status=status,
        include_dismissed=include_dismissed,
        search=search,
        ocr_review_status=effective_ocr_review_status,
        sort=sort,
        limit=limit,
        offset=offset,
        naming_deployment=deployment,
    )
    effective_status = status or "pending"
    total = count_queue_items(
        item_type=type,
        action_type=effective_action_type,
        status=effective_status,
        include_dismissed=include_dismissed,
        search=search,
        ocr_review_status=effective_ocr_review_status,
        naming_deployment=deployment,
    )
    return {
        "items": items,
        "count": len(items),
        "total": total,
        "offset": offset,
        "limit": limit,
    }


# NOTE: /queue/populate MUST be registered BEFORE /queue/{item_id} to avoid
# FastAPI matching "populate" as an item_id path parameter.
@router.post("/queue/populate")
async def populate() -> dict[str, Any]:
    """Trigger a queue population scan to auto-flag items for triage."""
    from doc_intelligence_hub.modules.triage.populate import populate_queue

    result = populate_queue()
    return result


@router.post("/queue/naming-scan")
async def scan_title_findings(request: Request) -> dict[str, Any]:
    from doc_intelligence_hub.api.routers.naming_queue import scan_naming_queue

    return await scan_naming_queue(request)


# NOTE: /queue/bulk* MUST be registered BEFORE /queue/{item_id} to avoid
# FastAPI matching "bulk" as an item_id path parameter.
@router.post("/queue/bulk")
async def bulk_action(body: BulkActionRequest, request: Request) -> dict[str, Any]:
    """Apply an action to multiple triage queue items at once."""
    if not body.item_ids:
        raise HTTPException(status_code=400, detail="item_ids must not be empty")
    item_types = {
        item_id: (get_queue_item(item_id) or {}).get("item_type") for item_id in body.item_ids
    }
    if "paperless_import" in item_types.values():
        if any(value != "paperless_import" for value in item_types.values()):
            raise HTTPException(status_code=422, detail="Imports require a separate bulk action.")
        if body.action == "dismiss":
            from doc_intelligence_hub.api.routers.imports import perform_action

            affected = 0
            errors = []
            for item_id in dict.fromkeys(body.item_ids):
                try:
                    await perform_action(
                        item_id,
                        "dismiss",
                        request,
                        routine_only=(body.payload or {}).get("routine_only") is True,
                    )
                    affected += 1
                except HTTPException as exc:
                    errors.append({"id": item_id, "error": exc.detail})
            return {"affected": affected, "errors": errors}
        raise HTTPException(status_code=422, detail="Paperless tasks support only bulk dismiss.")
    if any(
        item_type in {"ocr_quality_review", "naming_review"} for item_type in item_types.values()
    ):
        raise HTTPException(
            status_code=422,
            detail="OCR and naming reviews are excluded from generic bulk actions",
        )
    if body.action in {"confirm", "reject", "dismiss"}:
        protected_ids = [
            item_id
            for item_id, item_type in item_types.items()
            if item_type == "action_classification"
        ]
        if protected_ids:
            raise HTTPException(
                status_code=422,
                detail=("Action classifications require item-specific resolution"),
            )
    if body.action in ("confirm", "reject"):
        affected = bulk_resolve_items(body.item_ids, body.action, body.payload)
    elif body.action == "defer":
        until = body.payload.get("until") if body.payload else None
        if until is not None:
            try:
                datetime.fromisoformat(until)
            except (ValueError, TypeError) as exc:
                raise HTTPException(
                    status_code=422, detail=f"Invalid 'until' timestamp: {until}"
                ) from exc
        affected = bulk_defer_items(body.item_ids, until)
    elif body.action == "dismiss":
        affected = bulk_dismiss_items(body.item_ids)
    else:
        raise HTTPException(status_code=400, detail=f"Unknown action: {body.action}")
    return {"affected": affected}


@router.post("/queue/bulk-confirm-threshold")
async def bulk_confirm_threshold(body: BulkConfirmThresholdRequest) -> dict[str, Any]:
    """Confirm all pending EOB matches at or above a confidence threshold."""
    affected = bulk_confirm_by_threshold(body.min_confidence)
    return {"affected": affected}


@router.get("/queue/{item_id}")
async def get_item(item_id: str, request: Request) -> dict[str, Any]:
    """Get a single triage queue item by ID."""
    item = get_queue_item(item_id)
    _check_naming_visibility(item, request)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    return item


@router.post("/queue/{item_id}/resolve")
async def resolve_item(item_id: str, body: ResolveRequest, request: Request) -> dict[str, Any]:
    """Resolve a triage queue item with the given action."""
    current = get_queue_item(item_id)
    if not current:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    if current["item_type"] == "naming_review":
        raise HTTPException(status_code=422, detail="Review naming findings in their source.")
    if current["item_type"] == "paperless_import":
        raise HTTPException(status_code=422, detail="Use the import dismiss or restore action.")
    if current["item_type"] == "action_classification":
        if current["status"] not in {"pending", "deferred"}:
            raise HTTPException(
                status_code=409,
                detail="This action-classification review is already resolved",
            )
        return await _resolve_action_classification(current, body, request)
    if current["item_type"] == "ocr_quality_review":
        if current["status"] not in {"pending", "deferred"}:
            raise HTTPException(status_code=409, detail="This OCR review is already resolved")
        if body.action != "mark_reviewed":
            raise HTTPException(
                status_code=422,
                detail="OCR quality reviews must be resolved with mark_reviewed",
            )
    item = resolve_queue_item(item_id, body.action, body.payload)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    return item


async def _resolve_action_classification(
    item: dict[str, Any], body: ResolveRequest, request: Request
) -> dict[str, Any]:
    """Apply action review outcomes through Action Queue lifecycle helpers."""
    from doc_intelligence_hub.modules.action_queue.database import (
        VALID_ACTION_TYPES,
        Action,
    )
    from doc_intelligence_hub.modules.action_queue.database import (
        get_session as get_action_session,
    )
    from doc_intelligence_hub.modules.action_queue.database import (
        init_db as init_action_db,
    )
    from doc_intelligence_hub.modules.action_queue.lifecycle import (
        CLASSIFICATION_FIELDS,
        action_has_critical_details,
        mark_action_ready,
        mark_human_corrections,
        project_action_metadata,
        recalculate_action_risk,
        record_action_feedback,
        refresh_recommended_cta,
        route_action_to_review,
        sync_action_status,
    )
    from doc_intelligence_hub.modules.action_queue.pipeline import run_pipeline

    allowed = {"confirm", "correct", "no_action", "re_evaluate"}
    if body.action not in allowed:
        raise HTTPException(
            status_code=422,
            detail=f"Action classification resolution must be one of: {', '.join(sorted(allowed))}",
        )
    init_action_db()
    db = get_action_session()
    try:
        action = db.query(Action).filter_by(id=int(item["target_id"])).first()
        if not action:
            raise HTTPException(status_code=404, detail="Source action not found")
        payload = body.payload or {}
        resolution_payload = payload
        proposed_actions = payload.get("actions")
        normalized_proposals: list[dict[str, Any]] | None = None
        if proposed_actions is not None:
            if not isinstance(proposed_actions, list) or not proposed_actions:
                raise HTTPException(
                    status_code=422,
                    detail="actions must be a non-empty list",
                )
            if len(proposed_actions) > 20:
                raise HTTPException(
                    status_code=422,
                    detail="A document review can accept at most 20 actions",
                )
            normalized_proposals = []
            for position, proposal in enumerate(proposed_actions, start=1):
                if not isinstance(proposal, dict):
                    raise HTTPException(
                        status_code=422,
                        detail=f"Action {position} must be an object",
                    )
                action_type = str(proposal.get("action_type") or "").strip().upper()
                title = str(proposal.get("title") or "").strip()
                if action_type not in VALID_ACTION_TYPES:
                    raise HTTPException(
                        status_code=422,
                        detail=f"Action {position} has an unsupported action type",
                    )
                if not title:
                    raise HTTPException(
                        status_code=422,
                        detail=f"Action {position} requires a title",
                    )
                amount = proposal.get("amount")
                if action_type == "PAY" and amount is None:
                    raise HTTPException(
                        status_code=422,
                        detail=f"Action {position} requires an amount",
                    )
                due_date = proposal.get("due_date")
                if due_date:
                    from datetime import date

                    try:
                        due_date = date.fromisoformat(str(due_date))
                    except ValueError as exc:
                        raise HTTPException(
                            status_code=422,
                            detail=f"Action {position} has an invalid due date",
                        ) from exc
                normalized_proposals.append(
                    {
                        "action_type": action_type,
                        "title": title,
                        "summary": proposal.get("summary"),
                        "amount": amount,
                        "due_date": due_date,
                    }
                )
        original_version = action.version or 1
        created_actions: list[Action] = []
        if body.action == "confirm":
            if not action_has_critical_details(action):
                return {
                    **item,
                    "action": "confirm",
                    "action_ready": False,
                    "review_state": "needs_review",
                    "reason": "Critical details are still missing.",
                }
            mark_human_corrections(
                action,
                CLASSIFICATION_FIELDS,
                classification_reviewed=True,
            )
            mark_action_ready(action)
        elif body.action == "correct":
            if normalized_proposals is not None:
                payload = normalized_proposals[0]
            corrected_type = payload.get("action_type")
            if corrected_type and corrected_type.upper() != action.action_type:
                record_action_feedback(
                    db,
                    action,
                    feedback_type="misclassified",
                    corrected_action_type=corrected_type,
                    reason=payload.get("reason") or "Corrected in Needs Review",
                )
            for field in ("title", "summary", "amount", "due_date"):
                if field not in payload:
                    continue
                value = payload[field]
                if field == "due_date" and isinstance(value, str):
                    from datetime import date

                    value = date.fromisoformat(value)
                setattr(action, field, value)
            mark_human_corrections(
                action,
                CLASSIFICATION_FIELDS.intersection(payload),
                classification_reviewed=True,
            )
            recalculate_action_risk(action)
            refresh_recommended_cta(action)
            from doc_intelligence_hub.modules.action_queue.obligations import (
                refresh_payment_obligation,
            )

            refresh_payment_obligation(db, action)
            if not action_has_critical_details(action):
                reason = "Correction saved, but critical details are still missing."
                action.version = original_version + 1
                db.commit()
                route_action_to_review(db, action, reason=reason)
                db.commit()
                try:
                    await project_action_metadata(action, action_status=None)
                except Exception as exc:
                    raise HTTPException(
                        status_code=502,
                        detail=(
                            f"Correction was saved, but Paperless metadata cleanup failed: {exc}"
                        ),
                    ) from exc
                refreshed_item = get_queue_item(action.review_item_id) or item
                return {
                    **refreshed_item,
                    "action": "correct",
                    "action_ready": False,
                    "review_state": "needs_review",
                    "reason": reason,
                }
            mark_action_ready(action)
            if normalized_proposals is not None:
                max_index = max(
                    (
                        sibling.action_index
                        for sibling in db.query(Action)
                        .filter_by(document_id=action.document_id)
                        .all()
                        if sibling.action_index is not None
                    ),
                    default=-1,
                )
                for offset, proposal in enumerate(normalized_proposals[1:], start=1):
                    sibling = Action(
                        document_id=action.document_id,
                        document_title=action.document_title,
                        correspondent=action.correspondent,
                        document_date=action.document_date,
                        document_type=action.document_type,
                        tags=action.tags,
                        action_type=proposal["action_type"],
                        title=proposal["title"],
                        summary=proposal["summary"],
                        due_date=proposal["due_date"],
                        amount=proposal["amount"],
                        document_amount=action.document_amount,
                        document_due_date=action.document_due_date,
                        document_amount_overridden=action.document_amount_overridden,
                        document_due_date_overridden=action.document_due_date_overridden,
                        urgency=action.urgency,
                        confidence=action.confidence,
                        status="pending",
                        action_ready=True,
                        review_state="ready",
                        action_index=max(max_index + offset, 1000 + offset - 1),
                        is_primary=False,
                        parent_action_id=action.id,
                        origin="manual",
                        version=1,
                    )
                    mark_human_corrections(
                        sibling,
                        CLASSIFICATION_FIELDS,
                        classification_reviewed=True,
                    )
                    recalculate_action_risk(sibling)
                    refresh_recommended_cta(sibling)
                    db.add(sibling)
                    created_actions.append(sibling)
                db.flush()
        elif body.action == "no_action":
            record_action_feedback(
                db,
                action,
                feedback_type="not_an_action",
                reason=payload.get("reason") or "False positive confirmed in Needs Review",
            )
        else:
            await run_pipeline(
                document_id=action.document_id,
                force=True,
                dry_run=False,
                covered_dates_config_path=request.app.state.statement_tracker_config,
                covered_date_ai_enabled=request.app.state.hub_settings.covered_date_ai_enabled,
            )
            db.expire_all()
            action = db.query(Action).filter_by(id=int(item["target_id"])).first()
            if not action:
                raise HTTPException(status_code=404, detail="Re-evaluated action not found")
            if action.review_state == "needs_review" or not action.action_ready:
                refreshed_item = get_queue_item(item["id"]) or item
                return {
                    **refreshed_item,
                    "action": "re_evaluate",
                    "action_ready": False,
                    "review_state": "needs_review",
                    "reason": "Re-evaluation still requires review.",
                }

        if body.action in {"confirm", "correct"}:
            try:
                await project_action_metadata(
                    action,
                    action_status=action.status or "pending",
                )
            except Exception as exc:
                db.rollback()
                raise HTTPException(
                    status_code=502,
                    detail=f"Paperless metadata update failed; review remains open: {exc}",
                ) from exc

        action.version = original_version + 1
        db.commit()
        if body.action == "no_action":
            import logging

            await sync_action_status(
                db, action, "not_an_action", logger=logging.getLogger(__name__)
            )
        resolved = resolve_queue_item(item["id"], body.action, resolution_payload)
        return {
            **(resolved or item),
            "action_id": action.id,
            "action_ids": [action.id, *(created.id for created in created_actions)],
            "action_ready": bool(action.action_ready),
            "review_state": action.review_state,
        }
    finally:
        db.close()


@router.post("/queue/{item_id}/defer")
async def defer_item(
    item_id: str, request: Request, body: DeferRequest | None = None
) -> dict[str, Any]:
    """Defer a triage queue item."""
    current = get_queue_item(item_id)
    _check_naming_visibility(current, request)
    if current and current["item_type"] == "paperless_import":
        raise HTTPException(status_code=422, detail="Paperless tasks cannot be snoozed.")
    until = body.until if body else None
    item = defer_queue_item(item_id, until)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    return item


@router.post("/queue/{item_id}/dismiss")
async def dismiss_item(item_id: str, request: Request) -> dict[str, Any]:
    """Dismiss a triage queue item."""
    current = get_queue_item(item_id)
    if current and current["item_type"] == "paperless_import":
        from doc_intelligence_hub.api.routers.imports import perform_action

        await perform_action(item_id, "dismiss", request)
        return get_queue_item(item_id)
    if current and current["item_type"] == "naming_review":
        raise HTTPException(status_code=422, detail="Review naming findings in their source.")
    if current and current["item_type"] == "action_classification":
        raise HTTPException(
            status_code=422,
            detail="Use no_action to resolve an action classification as a false positive",
        )
    item = dismiss_queue_item(item_id)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    return item


@router.post("/queue/{item_id}/undo")
async def undo_item(item_id: str, request: Request) -> dict[str, Any]:
    """Undo a resolution — reset item back to pending."""
    current = get_queue_item(item_id)
    _check_naming_visibility(current, request)
    if current and current["item_type"] == "paperless_import":
        raise HTTPException(status_code=422, detail="Paperless tasks cannot be reopened.")
    if current and current["item_type"] == "action_classification":
        from doc_intelligence_hub.modules.action_queue.database import Action
        from doc_intelligence_hub.modules.action_queue.database import (
            get_session as get_action_session,
        )
        from doc_intelligence_hub.modules.action_queue.database import (
            init_db as init_action_db,
        )
        from doc_intelligence_hub.modules.action_queue.lifecycle import (
            project_action_metadata,
            transition_action_status,
        )

        init_action_db()
        action_db = get_action_session()
        try:
            action = action_db.query(Action).filter_by(id=int(current["target_id"])).first()
            if not action:
                raise HTTPException(status_code=404, detail="Source action not found")
            action.action_ready = False
            action.review_state = "needs_review"
            action.review_item_id = item_id
            if action.status == "not_an_action":
                transition_action_status(action, "pending")
            action.version = (action.version or 1) + 1
            try:
                await project_action_metadata(action, action_status=None)
            except Exception as exc:
                action_db.rollback()
                raise HTTPException(
                    status_code=502,
                    detail=f"Could not reopen review because Paperless metadata cleanup failed: {exc}",
                ) from exc
            action_db.commit()
        finally:
            action_db.close()
    item = undo_resolution(item_id)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    return item


@router.get("/stats")
async def stats(request: Request) -> dict[str, Any]:
    """Get queue statistics — counts by type and status."""
    result = get_queue_stats(naming_deployment=_naming_deployment(request))
    from doc_intelligence_hub.api.routers.intake_review import (
        fresh_action_analysis_document_ids,
    )

    document_ids = await run_in_threadpool(list_ai_suggestion_document_ids)
    fresh_ids, not_fresh_ids, failed_ids = await fresh_action_analysis_document_ids(
        request, set(document_ids)
    )
    if not_fresh_ids or failed_ids:
        logger.warning(
            "Quick-triage statistics omitted suggestions with non-fresh or unverifiable analysis for %d documents",
            len(not_fresh_ids | failed_ids),
        )
    quick_triage = await run_in_threadpool(list_quick_triage_reviews, None, None, fresh_ids)
    if quick_triage:
        counts = result["by_type_status"].setdefault("quick_triage", {})
        for item in quick_triage:
            status = item["status"]
            counts[status] = counts.get(status, 0) + 1
            result["by_status"][status] = result["by_status"].get(status, 0) + 1
        result["by_type"]["quick_triage"] = len(quick_triage)
        result["total"] += len(quick_triage)
        result["pending"] = result["by_status"].get("pending", 0)
    return result


# ------------------------------------------------------------------
# Orphan-specific action endpoints
# ------------------------------------------------------------------


def _get_orphan_item(item_id: str) -> dict[str, Any]:
    """Retrieve a triage item and validate it is an orphan_document."""
    item = get_queue_item(item_id)
    if not item:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    if item["item_type"] != "orphan_document":
        raise HTTPException(
            status_code=400,
            detail=f"Item {item_id} is not an orphan_document (got {item['item_type']})",
        )
    return item


@router.post("/orphans/{item_id}/find-match")
async def orphan_find_match(item_id: str) -> dict[str, Any]:
    """Return match search context for an orphan document so the UI can open the manual match flow."""
    item = _get_orphan_item(item_id)
    meta = item.get("metadata") or {}

    return {
        "item_id": item_id,
        "document_id": meta.get("document_id"),
        "document_type": meta.get("document_type"),
        "provider_name": meta.get("provider_name"),
        "patient_name": meta.get("patient_name"),
        "date_of_service": meta.get("date_of_service"),
        "amount": meta.get("amount"),
        "search_hint": f"Find a matching {'bill' if meta.get('document_type') == 'eob' else 'EOB'} for this document",
    }


@router.post("/orphans/{item_id}/defer")
async def orphan_defer(item_id: str) -> dict[str, Any]:
    """Defer an orphan for 30 days with 'waiting for matching document' reason."""
    _get_orphan_item(item_id)

    until = (datetime.now(UTC) + timedelta(days=_ORPHAN_DEFER_DAYS)).isoformat()
    result = defer_queue_item(item_id, until)
    if not result:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")

    # Record the correction event
    session = get_triage_session()
    try:
        event = CorrectionEvent(
            event_type="orphan_defer",
            target_type="document",
            target_id=result["target_id"],
            payload_json=json.dumps(
                {"reason": "waiting_for_match", "deferred_days": _ORPHAN_DEFER_DAYS}
            ),
        )
        session.add(event)
        session.commit()
    finally:
        session.close()

    return result


@router.post("/paperless-sync")
async def paperless_sync() -> dict[str, Any]:
    """Manually trigger sync of all pending CorrectionEvents to Paperless."""
    result = sync_all_pending()
    return result


def _sync_latest_correction(target_id: str) -> None:
    """Find and sync the most recent CorrectionEvent for a given target."""
    event_id = None
    session = get_triage_session()
    try:
        event = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.target_id == target_id,
                CorrectionEvent.paperless_synced == 0,
                CorrectionEvent.undone == 0,
            )
            .order_by(CorrectionEvent.created_at.desc())
            .first()
        )
        if event:
            event_id = event.id
    finally:
        session.close()

    if event_id:
        sync_correction_to_paperless(event_id)


@router.post("/orphans/{item_id}/self-pay")
async def orphan_self_pay(item_id: str) -> dict[str, Any]:
    """Mark an orphan as self-pay / no bill expected."""
    _get_orphan_item(item_id)
    result = resolve_queue_item(
        item_id,
        "self_pay",
        {
            "reason": "Self-pay or no bill expected",
            "paperless_tags": ["no-bill-expected", "self-pay"],
        },
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    _sync_latest_correction(result["target_id"])
    return {**result, "paperless_tags": ["no-bill-expected", "self-pay"]}


@router.post("/orphans/{item_id}/already-paid")
async def orphan_already_paid(item_id: str) -> dict[str, Any]:
    """Mark an orphan as already paid without requiring a bill document."""
    _get_orphan_item(item_id)
    result = resolve_queue_item(
        item_id,
        "already_paid",
        {
            "reason": "Payment confirmed without bill document",
            "paperless_tags": ["already-paid"],
        },
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    _sync_latest_correction(result["target_id"])
    return {**result, "paperless_tags": ["already-paid"]}


@router.post("/orphans/{item_id}/not-medical")
async def orphan_not_medical(item_id: str) -> dict[str, Any]:
    """Mark an orphan as misclassified (not a medical document)."""
    _get_orphan_item(item_id)
    result = resolve_queue_item(
        item_id,
        "not_medical",
        {
            "reason": "Document misclassified — not a medical document",
            "paperless_tags": ["not-medical", "misclassified"],
        },
    )
    if not result:
        raise HTTPException(status_code=404, detail=f"Triage item {item_id} not found")
    _sync_latest_correction(result["target_id"])
    return {**result, "paperless_tags": ["not-medical", "misclassified"]}
