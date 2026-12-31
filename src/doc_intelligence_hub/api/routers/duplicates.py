"""Duplicate Detection API router — manage duplicate document pairs.

Endpoints:
    GET    /api/duplicates                — List duplicate pairs (with status filter)
    GET    /api/duplicates/settings       — Get duplicate detection settings
    PUT    /api/duplicates/settings       — Update duplicate detection settings
    GET    /api/duplicates/{id}           — Single pair detail with document metadata
    POST   /api/duplicates/{id}/resolve   — Resolve a duplicate pair
    POST   /api/duplicates/scan           — Trigger a full duplicate scan
    POST   /api/duplicates/check-single   — Run detection for a single document
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
from datetime import date
from decimal import Decimal
from typing import Any, Literal

from fastapi import APIRouter, BackgroundTasks, HTTPException, Request
from pydantic import BaseModel, Field, model_validator

from doc_intelligence_hub.api.document_summary import build_document_summary
from doc_intelligence_hub.api.routers import make_paperless_client, raise_api_error
from doc_intelligence_hub.core.llm import get_llm_settings
from doc_intelligence_hub.core.paperless import (
    AccountIdentifierClass,
    MetadataFieldKey,
    MetadataSchemaError,
    MetadataValueError,
    PaperlessMetadataResolver,
    build_account_identifier_update,
    build_metadata_update,
    mask_account_identifier,
    resolve_metadata_value,
)
from doc_intelligence_hub.core.paperless.client import ProgressCallback
from doc_intelligence_hub.modules.action_queue.config import settings as action_queue_settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    QueueConfiguration,
)
from doc_intelligence_hub.modules.action_queue.database import (
    get_session as get_action_queue_session,
)
from doc_intelligence_hub.modules.action_queue.database import (
    init_db as init_action_queue_db,
)
from doc_intelligence_hub.modules.triage.database import (
    create_extraction_correction,
    get_comparison_analysis,
    get_duplicate_pair,
    get_triage_setting,
    has_correction_for_field,
    list_duplicate_pairs,
    save_comparison_analysis,
    set_triage_setting,
)
from doc_intelligence_hub.modules.triage.database import (
    init_db as init_triage_db,
)
from doc_intelligence_hub.modules.triage.document_links import (
    get_document_link,
    set_document_link,
)
from doc_intelligence_hub.modules.triage.duplicates import (
    get_document_metadata,
    merge_documents,
    on_document_ingested,
    resolve_not_duplicate,
    scan_all_duplicates,
)
from doc_intelligence_hub.modules.triage.relationship_discovery import (
    discover_paperless_documents,
    normalize_paperless_document,
    validate_date_range,
)
from doc_intelligence_hub.modules.triage.relationship_projection import (
    project_relationships_to_paperless,
)
from doc_intelligence_hub.modules.triage.relationship_scans import (
    ScanAlreadyActiveError,
    create_scan_run,
    get_scan_run,
    recover_abandoned_runs,
    update_scan_run,
)
from doc_intelligence_hub.modules.triage.relationships import (
    RelationshipConflictError,
    calculate_priority_adjustment,
    classify_related_notice,
    create_document_relationship,
    get_document_relationship,
    set_projection_result,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/duplicates", tags=["duplicates"])
_active_scan_run_ids: set[str] = set()


# ------------------------------------------------------------------
# Request / response models
# ------------------------------------------------------------------


class ResolveRequest(BaseModel):
    resolution: str = Field(
        ...,
        description="Resolution: 'true_duplicate', 'superseded', 'related', or 'not_duplicate'",
    )
    primary_doc_id: int | None = Field(
        default=None,
        description="ID of the document to keep as primary (required for true_duplicate/superseded)",
    )
    relationship_type: str | None = Field(
        default=None,
        description="Typed relationship used when resolution is 'related'",
    )


class DocumentLinkRequest(BaseModel):
    first_id: int = Field(..., gt=0)
    second_id: int = Field(..., gt=0)
    link_type: Literal["duplicate", "supersedes", "follows", "supports", "related", "none"]
    source_document_id: int | None = Field(
        default=None,
        description=(
            "Primary copy for 'duplicate'; otherwise the newer, follow-up, or supporting document"
        ),
    )


class DuplicateSettingsRequest(BaseModel):
    auto_detect_enabled: bool = Field(
        ...,
        description="Whether to automatically run duplicate detection when a document is ingested",
    )


class CheckSingleRequest(BaseModel):
    document_id: int = Field(
        ...,
        gt=0,
        description="ID of the document to check for duplicates",
    )


class ComparisonSettingsRequest(BaseModel):
    auto_analyze: bool


class CompareDocumentsRequest(BaseModel):
    first_id: int = Field(gt=0)
    second_id: int = Field(gt=0)

    @model_validator(mode="after")
    def distinct_documents(self) -> CompareDocumentsRequest:
        if self.first_id == self.second_id:
            raise ValueError("Choose two different documents.")
        return self


class AnalyzeComparisonRequest(CompareDocumentsRequest):
    force: bool = False


ComparisonField = Literal[
    "account_identifier",
    "invoice_number",
    "document_amount",
    "document_due_date",
    "document_date",
]
# Comparison field -> key in the extracted page values.
_COMPARISON_PAGE_KEYS: dict[str, str] = {
    "account_identifier": "account_number",
    "invoice_number": "invoice_number",
    "document_amount": "amount",
    "document_due_date": "due_date",
    "document_date": "date",
}


class ComparisonValueChange(BaseModel):
    document_id: int = Field(gt=0)
    field_name: ComparisonField
    replace: bool = False
    value: str | None = Field(default=None, min_length=1, max_length=100)

    @model_validator(mode="after")
    def validate_value(self) -> ComparisonValueChange:
        if self.value is None:
            return self
        from doc_intelligence_hub.modules.triage.document_comparison import _amount, _iso_date

        value = self.value.strip()
        if self.field_name == "document_amount":
            value = _amount(value)
        elif self.field_name in ("document_date", "document_due_date"):
            value = _iso_date(value)
        if not value:
            raise ValueError(f"Invalid value for {self.field_name}.")
        self.value = value
        return self


class SaveComparisonValuesRequest(CompareDocumentsRequest):
    changes: list[ComparisonValueChange] = Field(min_length=1, max_length=10)
    expected_modified: dict[int, str]

    @model_validator(mode="after")
    def valid_changes(self) -> SaveComparisonValuesRequest:
        keys = [(change.document_id, change.field_name) for change in self.changes]
        if len(set(keys)) != len(keys):
            raise ValueError("Each value can only be saved once.")
        documents = {change.document_id for change in self.changes}
        if not documents <= {self.first_id, self.second_id}:
            raise ValueError("Values can only be saved to the compared documents.")
        if not documents <= set(self.expected_modified):
            raise ValueError("A document revision is required for each change.")
        return self


class RelationshipScanScope(BaseModel):
    kind: Literal["action_queue", "tag", "saved_view", "date_range", "all"] = "action_queue"
    tags: list[str] = Field(default_factory=list, max_length=20)
    saved_view_id: int | None = Field(default=None, gt=0)
    created_after: date | None = None
    created_before: date | None = None

    @model_validator(mode="after")
    def validate_scope(self) -> RelationshipScanScope:
        self.tags = [tag.strip() for tag in self.tags if tag.strip()]
        if self.kind == "tag" and not self.tags:
            raise ValueError("At least one Paperless tag is required")
        if self.kind == "saved_view" and self.saved_view_id is None:
            raise ValueError("A Paperless saved view is required")
        if self.kind == "date_range":
            if self.created_after is None and self.created_before is None:
                raise ValueError("At least one date boundary is required")
            validate_date_range(self.created_after, self.created_before)
        return self

    def discovery_dict(self) -> dict[str, Any]:
        return {
            "kind": self.kind,
            "tags": self.tags,
            "saved_view_id": self.saved_view_id,
            "created_after": self.created_after.isoformat() if self.created_after else None,
            "created_before": self.created_before.isoformat() if self.created_before else None,
        }


def _action_queue_source() -> dict[str, Any]:
    init_action_queue_db()
    session = get_action_queue_session()
    try:
        stored = session.get(QueueConfiguration, 1)
        if stored is None:
            return {
                "scan_mode": "tags",
                "monitor_tags": list(action_queue_settings.monitor_tags),
                "saved_view_id": None,
                "document_limit": None,
            }
        return {
            "scan_mode": stored.scan_mode,
            "monitor_tags": list(stored.monitor_tags or []),
            "saved_view_id": stored.saved_view_id,
            "document_limit": stored.document_limit,
        }
    finally:
        session.close()


def _scan_scope_key(scope: RelationshipScanScope) -> str:
    payload = json.dumps(scope.discovery_dict(), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def _safe_projection_summary(projection: dict[str, Any] | None) -> dict[str, Any] | None:
    if projection is None:
        return {"status": "not_required", "error_code": None, "message": None}
    return {
        "status": projection.get("status", "synced" if projection.get("synced") else "failed"),
        "error_code": projection.get("error_code"),
        "message": projection.get("error"),
    }


async def _discover_scan_documents(
    request: Request,
    scope: RelationshipScanScope,
    *,
    on_progress: ProgressCallback | None = None,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    client = make_paperless_client(request, timeout=60.0)
    try:
        discovery_scope = scope.discovery_dict()
        discovery_scope["on_progress"] = on_progress
        return await discover_paperless_documents(
            client,
            scope=discovery_scope,
            action_queue_source=_action_queue_source(),
        )
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "relationship_scan_scope_invalid",
                "message": str(exc),
            },
        ) from exc
    except Exception as exc:
        logger.exception("Paperless relationship scan discovery failed")
        raise HTTPException(
            status_code=502,
            detail={
                "code": "relationship_scan_discovery_failed",
                "message": "Paperless documents could not be discovered for this scope.",
            },
        ) from exc
    finally:
        await client.aclose()


# ------------------------------------------------------------------
# Endpoints
# ------------------------------------------------------------------


@router.get("")
async def list_duplicates(
    status: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> dict[str, Any]:
    """List duplicate pairs with optional status filter."""
    pairs = list_duplicate_pairs(status=status, limit=min(limit, 200), offset=offset)
    return {"pairs": pairs, "count": len(pairs), "offset": offset, "limit": limit}


@router.get("/settings")
async def get_duplicate_settings() -> dict[str, Any]:
    """Get duplicate detection settings."""
    auto_detect = get_triage_setting("duplicate_auto_detect", "false")
    return {"auto_detect_enabled": auto_detect == "true"}


@router.put("/settings")
async def update_duplicate_settings(body: DuplicateSettingsRequest) -> dict[str, Any]:
    """Update duplicate detection settings."""
    set_triage_setting("duplicate_auto_detect", "true" if body.auto_detect_enabled else "false")
    return {"auto_detect_enabled": body.auto_detect_enabled}


@router.get("/comparison/settings")
async def get_comparison_settings() -> dict[str, bool]:
    return {"auto_analyze": get_triage_setting("comparison_auto_analyze", "false") == "true"}


@router.put("/comparison/settings")
async def update_comparison_settings(body: ComparisonSettingsRequest) -> dict[str, bool]:
    set_triage_setting("comparison_auto_analyze", "true" if body.auto_analyze else "false")
    return {"auto_analyze": body.auto_analyze}


@router.get("/comparison/checksum")
async def compare_checksums(request: Request, first_id: int, second_id: int) -> dict[str, str]:
    if first_id <= 0 or second_id <= 0 or first_id == second_id:
        raise HTTPException(status_code=422, detail={"message": "Choose two different documents."})
    client = make_paperless_client(request, timeout=60.0)
    try:
        first = await client.get_document(first_id)
        second = await client.get_document(second_id)
        first_checksum, second_checksum = first.get("checksum"), second.get("checksum")
        status = "unavailable"
        if (
            isinstance(first_checksum, str)
            and first_checksum.strip()
            and isinstance(second_checksum, str)
            and second_checksum.strip()
        ):
            status = "same" if first_checksum == second_checksum else "different"
        return {"status": status}
    finally:
        await client.aclose()


@router.get("/comparison/ocr")
async def compare_ocr(request: Request, first_id: int, second_id: int) -> dict[str, str]:
    from doc_intelligence_hub.modules.triage.document_comparison import compare_ocr_text

    if first_id <= 0 or second_id <= 0 or first_id == second_id:
        raise HTTPException(status_code=422, detail={"message": "Choose two different documents."})
    client = make_paperless_client(request, timeout=60.0)
    try:
        first, second = await asyncio.gather(
            client.get_document_content(first_id), client.get_document_content(second_id)
        )
        return {"status": compare_ocr_text(first, second)}
    finally:
        await client.aclose()


@router.get("/comparison/documents/{document_id}/page-count")
async def comparison_page_count(request: Request, document_id: int) -> dict[str, int]:
    from doc_intelligence_hub.modules.triage.document_comparison import preview_page_count

    if document_id <= 0:
        raise HTTPException(status_code=422, detail={"message": "Invalid document ID."})
    client = make_paperless_client(request, timeout=60.0)
    try:
        preview, _ = await client.get_document_preview(document_id)
        try:
            count = await asyncio.to_thread(preview_page_count, preview)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"message": str(exc)}) from exc
        return {"page_count": count}
    finally:
        await client.aclose()


async def _preview_pair(client: Any, first_id: int, second_id: int) -> tuple[bytes, bytes]:
    first, _ = await client.get_document_preview(first_id)
    second, _ = await client.get_document_preview(second_id)
    return first, second


def _current_analysis(
    first_id: int, second_id: int, first_pdf: bytes, second_pdf: bytes
) -> dict[str, Any] | None:
    """Return the saved analysis in request order, or None if missing or out of date."""
    from doc_intelligence_hub.modules.triage.document_comparison import PROMPT_VERSION

    init_triage_db()
    reversed_order = first_id > second_id
    saved = get_comparison_analysis(*sorted((first_id, second_id)))
    if saved is None or saved["prompt_version"] != PROMPT_VERSION:
        return None
    hashes = [hashlib.sha256(pdf).hexdigest() for pdf in (first_pdf, second_pdf)]
    if reversed_order:
        hashes.reverse()
    if hashes != [saved["low_hash"], saved["high_hash"]]:
        return None
    if reversed_order:
        result = saved["result"]
        saved["result"] = {**result, "first": result["second"], "second": result["first"]}
        saved["page_counts"] = saved["page_counts"][::-1]
    return saved


def _analysis_payload(first_id: int, second_id: int, saved: dict[str, Any]) -> dict[str, Any]:
    from doc_intelligence_hub.modules.triage.document_comparison import MAX_PAGES, public_result

    return {
        "result": public_result(saved["result"]),
        "page_counts": saved["page_counts"],
        "page_limit": MAX_PAGES,
        "analyzed_at": saved["analyzed_at"],
        # Values the operator set before; replacing them needs an explicit choice.
        "corrected_fields": {
            side: [
                name
                for name in _COMPARISON_PAGE_KEYS
                if has_correction_for_field(document_id, name)
            ]
            for side, document_id in (("first", first_id), ("second", second_id))
        },
    }


@router.get("/comparison/analysis")
async def get_saved_comparison(request: Request, first_id: int, second_id: int) -> dict[str, Any]:
    """Return a saved analysis without calling the AI provider."""
    if first_id <= 0 or second_id <= 0 or first_id == second_id:
        raise HTTPException(status_code=422, detail={"message": "Choose two different documents."})
    client = make_paperless_client(request, timeout=60.0)
    try:
        first, second = await _preview_pair(client, first_id, second_id)
        saved = _current_analysis(first_id, second_id, first, second)
        return {"analysis": _analysis_payload(first_id, second_id, saved) if saved else None}
    finally:
        await client.aclose()


@router.post("/comparison/analyze")
async def analyze_comparison(request: Request, body: AnalyzeComparisonRequest) -> dict[str, Any]:
    from doc_intelligence_hub.modules.triage.document_comparison import (
        PROMPT_VERSION,
        compare_previews,
        normalize_result,
    )

    client = make_paperless_client(request, timeout=60.0)
    try:
        first, second = await _preview_pair(client, body.first_id, body.second_id)
        if not body.force:
            saved = _current_analysis(body.first_id, body.second_id, first, second)
            if saved:
                return _analysis_payload(body.first_id, body.second_id, saved)
        try:
            result, page_counts = await compare_previews(first, second)
        except ValueError as exc:
            raise HTTPException(status_code=422, detail={"message": str(exc)}) from exc
        except RuntimeError as exc:
            raise HTTPException(status_code=502, detail={"message": str(exc)}) from exc
        data = normalize_result(result)
        stored = {**data}
        hashes = [hashlib.sha256(pdf).hexdigest() for pdf in (first, second)]
        counts = list(page_counts)
        if body.first_id > body.second_id:
            stored["first"], stored["second"] = data["second"], data["first"]
            hashes.reverse()
            counts.reverse()
        low_id, high_id = sorted((body.first_id, body.second_id))
        llm = get_llm_settings()
        init_triage_db()
        save_comparison_analysis(
            low_id=low_id,
            high_id=high_id,
            low_hash=hashes[0],
            high_hash=hashes[1],
            model=llm.vision_model or llm.model,
            prompt_version=PROMPT_VERSION,
            result=stored,
            page_counts=counts,
        )
        saved = _current_analysis(body.first_id, body.second_id, first, second)
        return _analysis_payload(body.first_id, body.second_id, saved)
    finally:
        await client.aclose()


@router.post("/comparison/save")
async def save_comparison_values(
    request: Request, body: SaveComparisonValuesRequest
) -> dict[str, Any]:
    """Write reviewed comparison values to Paperless.

    Unedited page values come from the saved analysis. An existing or previously
    corrected value is only overwritten when ``replace`` is set.
    """
    if not request.app.state.hub_settings.write_to_paperless:
        raise_api_error(409, "paperless_writes_disabled", "Paperless writes are disabled.")
    init_triage_db()
    client = make_paperless_client(request, timeout=60.0)
    try:
        saved = None
        if any(change.value is None for change in body.changes):
            first, second = await _preview_pair(client, body.first_id, body.second_id)
            saved = _current_analysis(body.first_id, body.second_id, first, second)
            if saved is None:
                raise_api_error(
                    409, "analysis_unavailable", "Run the analysis again before saving."
                )
        results: list[dict[str, Any]] = []
        for side, document_id in (("first", body.first_id), ("second", body.second_id)):
            changes = [change for change in body.changes if change.document_id == document_id]
            if changes:
                results.extend(
                    await _save_document_values(
                        client,
                        document_id,
                        saved["result"][side] if saved else {},
                        changes,
                        body.expected_modified[document_id],
                    )
                )
        return {"results": results}
    finally:
        await client.aclose()


async def _save_document_values(
    client: Any,
    document_id: int,
    page_values: dict[str, Any],
    changes: list[ComparisonValueChange],
    expected_modified: str,
) -> list[dict[str, Any]]:
    document = await client.get_document(document_id)
    if document.get("modified") != expected_modified:
        raise_api_error(
            409, "source_revision_conflict", f"Document #{document_id} changed. Reload and retry."
        )
    custom_keys = {
        change.field_name: MetadataFieldKey(change.field_name)
        for change in changes
        if change.field_name != "document_date"
    }
    results: list[dict[str, Any]] = []
    updates: list[dict[str, Any]] = []
    pending: list[tuple[str, Any, Any]] = []
    numeric_ids: set[int] = set()
    new_date: tuple[str, Any] | None = None

    def outcome(field_name: str, status: str, message: str | None = None) -> None:
        results.append(
            {"document_id": document_id, "field_name": field_name, "status": status}
            | ({"message": message} if message else {})
        )

    schema = None
    if custom_keys:
        try:
            schema = await PaperlessMetadataResolver(client).resolve(list(custom_keys.values()))
        except (MetadataSchemaError, MetadataValueError) as exc:
            raise HTTPException(status_code=422, detail={"message": str(exc)}) from exc
    for change in changes:
        name = change.field_name
        value = (
            change.value
            if change.value is not None
            else page_values.get(_COMPARISON_PAGE_KEYS[name])
        )
        if value in (None, ""):
            outcome(name, "unavailable")
            continue
        try:
            if name == "document_date":
                current = str(document.get("created") or "")[:10] or None
            else:
                current = resolve_metadata_value(
                    custom_keys[name], document.get("custom_fields", []), schema
                ).value
            if not change.replace:
                if has_correction_for_field(document_id, name):
                    outcome(name, "skipped_human_correction")
                    continue
                if current not in (None, ""):
                    outcome(name, "skipped_existing_value")
                    continue
            if name == "document_date":
                new_date = (value, current)
                continue
            key = custom_keys[name]
            persisted = value
            if key is MetadataFieldKey.ACCOUNT_IDENTIFIER:
                # The operator chose this value, so it counts as reviewed.
                update, projection = build_account_identifier_update(
                    value, AccountIdentifierClass.PROVIDER_ACCOUNT, 1.0, schema
                )
                persisted = projection.display_value
                current = mask_account_identifier(current)
            elif key is MetadataFieldKey.DOCUMENT_AMOUNT:
                update = build_metadata_update(key, Decimal(value), schema)
                numeric_ids.add(schema.field(key).canonical_id)
            else:
                update = build_metadata_update(key, value, schema)
            updates.append(update)
            pending.append((name, persisted, current))
        except (MetadataSchemaError, MetadataValueError, ValueError, KeyError) as exc:
            outcome(name, "not_saved", str(exc))

    def record(field_name: str, value: Any, previous: Any) -> None:
        create_extraction_correction(
            document_id=document_id,
            field_name=field_name,
            corrected_value=None if value is None else str(value),
            original_value=None if previous in (None, "") else str(previous),
            correction_type="added" if previous in (None, "") else "corrected",
            notes="Chosen from a reviewed document comparison",
        )
        outcome(field_name, "saved")

    revision = expected_modified
    if updates:
        try:
            verified = await client.update_custom_fields_verified(
                document_id, updates, numeric_field_ids=numeric_ids, expected_modified=revision
            )
            revision = verified.get("modified")
        except Exception:
            logger.exception("Comparison values could not be verified for doc_id=%s", document_id)
            for name, _, _ in pending:
                outcome(name, "not_saved", "Paperless could not confirm this update.")
        else:
            for name, persisted, previous in pending:
                record(name, persisted, previous)
    if new_date:
        try:
            await client.update_document(
                document_id, {"created": new_date[0]}, expected_modified=revision
            )
        except Exception:
            logger.exception("Comparison date could not be saved for doc_id=%s", document_id)
            outcome("document_date", "not_saved", "Paperless could not confirm this update.")
        else:
            record("document_date", *new_date)
    return results


@router.post("/scan")
async def trigger_scan(
    request: Request, body: RelationshipScanScope | None = None
) -> dict[str, Any]:
    """Run a compatible synchronous relationship scan for one Paperless scope."""
    scope = body or RelationshipScanScope()
    documents, discovery = await _discover_scan_documents(request, scope)
    result = scan_all_duplicates(documents=documents, discovery=discovery)
    await _project_automatic_relationships(result, request)
    return result


@router.post("/scan/preview")
async def preview_historical_relationship_scan(
    request: Request, body: RelationshipScanScope | None = None
) -> dict[str, Any]:
    """Estimate the historical scan without changing OWL or Paperless state."""
    scope = body or RelationshipScanScope()
    documents, discovery = await _discover_scan_documents(request, scope)
    return scan_all_duplicates(
        dry_run=True,
        documents=documents,
        discovery=discovery,
    )


async def _run_tracked_scan(
    run_id: str,
    request: Request,
    scope: RelationshipScanScope,
) -> None:
    counts: dict[str, Any] = {}

    def record_progress(progress: dict[str, int]) -> None:
        counts.update(progress)
        update_scan_run(run_id, counts=counts)

    async def record_discovery_progress(
        _stage: str,
        _message: str,
        current: int,
        total: int,
    ) -> None:
        counts.update(
            {
                "documents_discovered": current,
                "documents_total": total,
                "scan_stage": "discovering",
            }
        )
        update_scan_run(run_id, counts=counts)

    try:
        update_scan_run(run_id, status="running", counts=counts)
        documents, discovery = await _discover_scan_documents(
            request,
            scope,
            on_progress=record_discovery_progress,
        )
        counts.update(
            {
                "documents_discovered": discovery["documents_discovered"],
                "documents_total": discovery["documents_discovered"],
                "scope": discovery["scope"],
            }
        )
        update_scan_run(run_id, counts=counts)
        result = scan_all_duplicates(
            on_progress=record_progress,
            documents=documents,
            discovery=discovery,
        )
        projection = await _project_automatic_relationships(result, request)
        counts.update(
            {
                key: value
                for key, value in result.items()
                if key not in {"relationship_ids", "projection"}
            }
        )
        update_scan_run(
            run_id,
            status="completed",
            counts=counts,
            errors=result.get("errors", []),
            projection=_safe_projection_summary(projection),
        )
    except Exception as exc:
        logger.exception("Tracked historical relationship scan failed")
        update_scan_run(
            run_id,
            status="failed",
            counts=counts,
            errors=[
                {
                    "code": type(exc).__name__,
                    "message": "The relationship scan could not be completed.",
                }
            ],
        )
    finally:
        _active_scan_run_ids.discard(run_id)


@router.post("/scan/runs", status_code=202)
async def start_historical_relationship_scan(
    background_tasks: BackgroundTasks,
    request: Request,
    body: RelationshipScanScope | None = None,
) -> dict[str, Any]:
    """Start one durable, tracked historical relationship scan."""
    recover_abandoned_runs(_active_scan_run_ids)
    scope = body or RelationshipScanScope()
    scope_key = _scan_scope_key(scope)
    try:
        run = create_scan_run(scope_key=scope_key, scope_kind=scope.kind)
    except ScanAlreadyActiveError as exc:
        active = exc.run
        if exc.scope_key == scope_key:
            stored = get_scan_run(active["run_id"])
            if stored is not None:
                return {**stored, "attached": True}
        raise HTTPException(
            status_code=409,
            detail={
                "code": "relationship_scan_scope_conflict",
                "message": (
                    "A historical relationship scan is already in progress for another scope."
                ),
                "run_id": active["run_id"],
                "active_scope": active.get("scope", {"kind": "unknown"}),
            },
        ) from exc
    run_id = run["run_id"]
    _active_scan_run_ids.add(run_id)
    run["counts"] = {"scope": {"kind": scope.kind}}
    run["attached"] = False
    update_scan_run(run_id, counts=run["counts"])
    background_tasks.add_task(_run_tracked_scan, run_id, request, scope)
    return run


@router.get("/scan/runs/{run_id}")
async def historical_relationship_scan_status(run_id: str) -> dict[str, Any]:
    run = get_scan_run(run_id)
    if run is None:
        raise HTTPException(status_code=404, detail="Relationship scan run not found")
    return run


@router.post("/check-single")
async def check_single_document(request: Request, body: CheckSingleRequest) -> dict[str, Any]:
    """Find possible duplicates for review without changing documents or actions."""
    return await _check_single_document(request, body.document_id)


async def _check_single_document(
    request: Request, document_id: int, *, limit: int | None = None, after_id: int | None = None
) -> dict[str, Any]:
    """Run the same duplicate signals for manual and bounded background checks."""
    client = make_paperless_client(request, timeout=60.0)
    try:
        target = await client.get_document(document_id)
        documents = await client.list_documents(
            page_size=200,
            **(
                {"limit": limit + 1, "ordering": "id", "id_after": after_id}
                if limit is not None
                else {}
            ),
        )
        correspondents, _, document_types = await client.fetch_all_metadata()
        fields = await client.list_custom_fields()
    finally:
        await client.aclose()
    limited = limit is not None and len(documents) > limit
    if limit is not None:
        documents = documents[:limit]
    next_after_id = None
    if limited:
        last_id = documents[-1].get("id")
        if isinstance(last_id, bool) or not isinstance(last_id, int) or last_id <= 0:
            raise HTTPException(status_code=502, detail="Paperless returned an invalid document ID")
        next_after_id = last_id + 1

    field_names = {
        field["id"]: field["name"]
        for field in fields
        if isinstance(field, dict)
        and isinstance(field.get("id"), int)
        and isinstance(field.get("name"), str)
    }
    init_action_queue_db()
    session = get_action_queue_session()
    try:
        document_ids = {raw["id"] for raw in documents if isinstance(raw.get("id"), int)} | {
            document_id
        }
        actions = (
            session.query(Action)
            .filter(
                Action.superseded_by_action_id.is_(None),
                Action.document_id.in_(document_ids),
            )
            .all()
        )
        action_data: dict[int, list[dict[str, Any]]] = {}
        for action in actions:
            action_data.setdefault(action.document_id, []).append(
                {
                    "action_id": action.id,
                    "action_type": action.action_type,
                    "title": action.title,
                    "status": action.status,
                    "reference": action.reference
                    or (
                        (
                            action.extracted_data.get("reference_number")
                            or action.extracted_data.get("invoice_number")
                            or action.extracted_data.get("claim_number")
                        )
                        if isinstance(action.extracted_data, dict)
                        else None
                    ),
                }
            )
    finally:
        session.close()

    def normalize(document: dict[str, Any]) -> dict[str, Any] | None:
        result = normalize_paperless_document(
            document,
            correspondents=correspondents,
            field_names=field_names,
            document_types=document_types,
        )
        if result is not None:
            result["checksum"] = document.get("checksum")
        return result

    current = normalize(target)
    if current is None or current["document_id"] != document_id:
        raise HTTPException(status_code=502, detail="Paperless returned invalid document metadata")

    def key(value: Any) -> str:
        return " ".join(str(value or "").casefold().split())

    def references(document: dict[str, Any]) -> set[str]:
        values = [document.get("invoice_number"), document.get("claim_number")]
        values.extend(document.get("explicit_references") or [])
        values.extend(
            action["reference"] for action in action_data.get(document["document_id"], [])
        )
        return {key(value) for value in values if key(value)}

    matches = []
    for raw in documents:
        candidate = normalize(raw)
        if candidate is None or candidate["document_id"] == document_id:
            continue
        reasons = []
        if current.get("checksum") and current["checksum"] == candidate.get("checksum"):
            reasons.append("Same document content")
        same_provider = key(current.get("provider")) and (
            key(current.get("provider")) == key(candidate.get("provider"))
        )
        if same_provider and references(current) & references(candidate):
            reasons.append("Same correspondent and reference")
        if (
            same_provider
            and key(current.get("title"))
            and key(current.get("title")) == key(candidate.get("title"))
            and current.get("document_date")
            and str(current["document_date"])[:10] == str(candidate.get("document_date") or "")[:10]
        ):
            reasons.append("Same correspondent, title, and document date")
        current_actions = action_data.get(document_id, [])
        candidate_actions = action_data.get(candidate["document_id"], [])
        if (
            same_provider
            and current.get("document_date")
            and str(current["document_date"])[:10] == str(candidate.get("document_date") or "")[:10]
            and any(
                key(left["title"])
                and key(left["title"]) == key(right["title"])
                and key(left["action_type"]) == key(right["action_type"])
                for left in current_actions
                for right in candidate_actions
            )
        ):
            reasons.append("Same correspondent, action, and document date")
        if reasons:
            matches.append(
                {
                    "document_id": candidate["document_id"],
                    "title": candidate.get("title"),
                    "document_date": candidate.get("document_date"),
                    "correspondent_name": candidate.get("provider"),
                    "document_type_name": document_types.get(raw.get("document_type")),
                    "reasons": reasons,
                    "actions": [
                        {key: value for key, value in action.items() if key != "reference"}
                        for action in action_data.get(candidate["document_id"], [])
                    ],
                }
            )
    matches.sort(key=lambda match: match["document_id"])
    return {
        "document_id": document_id,
        "current_document": {
            "id": document_id,
            "title": current.get("title") or f"Document #{document_id}",
            "created": current.get("document_date"),
            "correspondent_name": current.get("provider"),
            "document_type_name": document_types.get(target.get("document_type")),
        },
        "matches": matches,
        "limited": limited,
        "next_after_id": next_after_id,
    }


@router.post("/document-ingested")
async def document_ingested(request: Request, body: CheckSingleRequest) -> dict[str, Any]:
    """Process a Paperless post-consumption event after document metadata is available."""
    result = on_document_ingested(body.document_id)
    await _project_automatic_relationships(result, request)
    return result


async def _project_automatic_relationships(
    result: dict[str, Any],
    request: Request,
) -> dict[str, Any] | None:
    relationship_ids = result.get("relationship_ids", [])
    if not relationship_ids:
        return None
    document_ids: set[int] = set()
    relationships = []
    for relationship_id in relationship_ids:
        relationship = get_document_relationship(relationship_id)
        if relationship:
            relationships.append(relationship)
            document_ids.update(
                {
                    relationship["source_document_id"],
                    relationship["target_document_id"],
                }
            )
    if not relationships:
        return None
    client = None
    try:
        client = make_paperless_client(request, timeout=30.0)
        projection = await project_relationships_to_paperless(client, document_ids)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        projection = {
            "synced": False,
            "status": "failed",
            "failed_documents": sorted(document_ids),
            "error_code": detail.get("code", "paperless_not_configured"),
            "error": detail.get("message", "Paperless connection settings are incomplete."),
        }
    except Exception:
        logger.exception("Failed to project automatic relationships to Paperless")
        projection = {
            "synced": False,
            "status": "failed",
            "failed_documents": sorted(document_ids),
            "error_code": "paperless_document_update_failed",
            "error": "Paperless relationship fields could not be updated.",
        }
    finally:
        if client is not None:
            await client.aclose()
    failed_documents = set(projection.get("failed_documents", []))
    for relationship in relationships:
        relationship_documents = {
            relationship["source_document_id"],
            relationship["target_document_id"],
        }
        synced = bool(projection["synced"]) or not (relationship_documents & failed_documents)
        set_projection_result(
            relationship["id"],
            synced=synced,
            error=None if synced else projection["error"],
            error_code=None if synced else projection.get("error_code"),
        )
    result["projection"] = projection
    logger.info(
        "Relationship projection completed: relationships=%d documents=%d synced=%s",
        len(relationships),
        len(document_ids),
        bool(projection["synced"]),
    )
    return projection


@router.get("/link")
async def get_link(first_id: int, second_id: int) -> dict[str, Any]:
    """Get how two documents are currently linked."""
    return get_document_link(first_id, second_id)


@router.put("/link")
async def put_link(request: Request, body: DocumentLinkRequest) -> dict[str, Any]:
    """Set, change, or remove the single link between two documents."""
    try:
        result = set_document_link(
            body.first_id, body.second_id, body.link_type, body.source_document_id
        )
    except RelationshipConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    changed = result.pop("changed_relationships")
    projection = await _project_automatic_relationships(
        {
            "relationship_ids": [
                row["id"] for row in changed if row.get("paperless_projection_enabled", True)
            ]
        },
        request,
    )
    if projection and not projection["synced"]:
        result["projection_error"] = projection["error"]
    return result


@router.get("/{pair_id}")
async def get_duplicate(pair_id: str) -> dict[str, Any]:
    """Get a single duplicate pair with full detail including document metadata."""
    pair = get_duplicate_pair(pair_id)
    if not pair:
        raise HTTPException(status_code=404, detail=f"Duplicate pair {pair_id} not found")

    # Enrich with document metadata
    doc_a_meta = get_document_metadata(pair["doc_a_id"])
    doc_b_meta = get_document_metadata(pair["doc_b_id"])
    proposal = (
        classify_related_notice(pair["doc_a_id"], doc_a_meta, pair["doc_b_id"], doc_b_meta)
        if doc_a_meta and doc_b_meta
        else None
    )

    public_doc_a_meta = {
        key: value
        for key, value in (doc_a_meta or {}).items()
        if key not in {"patient_name", "account_identifier", "account_hint", "doc_type"}
    }
    public_doc_b_meta = {
        key: value
        for key, value in (doc_b_meta or {}).items()
        if key not in {"patient_name", "account_identifier", "account_hint", "doc_type"}
    }

    return {
        **pair,
        "doc_a_metadata": public_doc_a_meta,
        "doc_b_metadata": public_doc_b_meta,
        "doc_a_summary": build_document_summary(doc_a_meta or {"document_id": pair["doc_a_id"]}),
        "doc_b_summary": build_document_summary(doc_b_meta or {"document_id": pair["doc_b_id"]}),
        "relationship_proposal": proposal.to_dict() if proposal else None,
    }


@router.post("/{pair_id}/resolve")
async def resolve_duplicate(pair_id: str, body: ResolveRequest) -> dict[str, Any]:
    """Resolve a duplicate pair."""
    valid_resolutions = {"true_duplicate", "superseded", "related", "not_duplicate"}
    if body.resolution not in valid_resolutions:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid resolution '{body.resolution}'. Must be one of: {', '.join(valid_resolutions)}",
        )

    if (
        body.resolution in ("true_duplicate", "superseded", "related")
        and body.primary_doc_id is None
    ):
        raise HTTPException(
            status_code=400,
            detail="primary_doc_id is required for true_duplicate, superseded, and related resolutions",
        )

    try:
        if body.resolution == "related":
            pair = get_duplicate_pair(pair_id)
            if not pair:
                raise ValueError(f"Duplicate pair {pair_id} not found")
            if body.primary_doc_id not in {pair["doc_a_id"], pair["doc_b_id"]}:
                raise ValueError("primary_doc_id must identify a document in the duplicate pair")
            relationship_type = body.relationship_type or "follows"
            target_document_id = (
                pair["doc_b_id"] if body.primary_doc_id == pair["doc_a_id"] else pair["doc_a_id"]
            )
            source_metadata = get_document_metadata(body.primary_doc_id) or {}
            source_text = " ".join(
                str(source_metadata.get(key) or "")
                for key in ("title", "summary", "content", "text")
            )
            priority_adjustment, priority_reasons, priority_explanation = (
                calculate_priority_adjustment(source_text, relationship_type)
            )
            relationship, created = create_document_relationship(
                source_document_id=body.primary_doc_id,
                target_document_id=target_document_id,
                relationship_type=relationship_type,
                provenance="user",
                confidence=pair["similarity_score"],
                reason_codes=["duplicate_review", *priority_reasons],
                priority_adjustment=priority_adjustment,
                priority_explanation=priority_explanation,
                source_duplicate_pair_id=pair_id,
            )
            duplicate = resolve_not_duplicate(pair_id)
            try:
                projection = await project_relationships_to_paperless(
                    {body.primary_doc_id, target_document_id}
                )
            except Exception:
                logger.exception("Failed to project related-document relationship to Paperless")
                projection = {
                    "synced": False,
                    "documents": [body.primary_doc_id, target_document_id],
                    "error": "Failed to sync relationship projection to Paperless",
                }
            relationship = (
                set_projection_result(
                    relationship["id"],
                    synced=bool(projection["synced"]),
                    error=projection["error"],
                )
                or relationship
            )
            return {
                "duplicate": duplicate,
                "relationship": relationship,
                "relationship_created": created,
                "projection": projection,
            }
        if body.resolution == "not_duplicate":
            result = resolve_not_duplicate(pair_id)
        else:
            result = merge_documents(pair_id, body.primary_doc_id, body.resolution)
    except RelationshipConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    return result
