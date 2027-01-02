"""Unified Paperless intake review API."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import re
import sqlite3
import time
import weakref
from collections import Counter
from datetime import UTC, date, datetime, timedelta
from decimal import Decimal, InvalidOperation
from typing import Annotated, Any, Awaitable, Literal, TypeVar
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from pydantic import BaseModel, Field, field_validator, model_validator
from sqlalchemy import delete, func, or_, select, update
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import SQLAlchemyError
from starlette.concurrency import run_in_threadpool

from doc_intelligence_hub.api.document_summary import build_document_summary
from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.action_queue import (
    _refresh_document_action_metadata,
    _serialize_action_with_siblings,
    _sync_action_queue_settings,
)
from doc_intelligence_hub.api.routers.duplicates import _check_single_document
from doc_intelligence_hub.core.extractors.account_numbers import (
    evaluate_account_identifiers,
    extract_account_numbers,
    normalize_masked_account_identifier,
)
from doc_intelligence_hub.core.paperless import (
    AccountIdentifierClass,
    MetadataFieldKey,
    MetadataProjectionPolicy,
    MetadataSchemaError,
    MetadataValueError,
    PaperlessRevisionConflict,
    build_account_identifier_update,
    get_metadata_field_spec,
    resolve_metadata_schema,
)
from doc_intelligence_hub.core.paperless.metadata import (
    ordinary_select_options as _ordinary_select_options,
)
from doc_intelligence_hub.core.paperless.writeback import (
    audit_paperless_write,
    build_write_conflicts,
    is_idempotent_replay,
    sanitize_initiator,
    values_equal,
)
from doc_intelligence_hub.modules.action_queue.analyzer import OllamaAnalyzer
from doc_intelligence_hub.modules.action_queue.database import (
    LEGACY_FILING_ACTION_TYPES,
    VALID_ACTION_TYPES,
    Action,
    ActionLifecycleEvent,
    IntakeQuickTriage,
    IntakeSuggestionDismissal,
    IntakeSuggestionSnapshot,
    Obligation,
    ObligationPaymentEdge,
    PaymentEvidence,
    ProcessingHistory,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.lifecycle import (
    mark_action_ready,
    mark_human_corrections,
    recalculate_action_risk,
    refresh_recommended_cta,
)
from doc_intelligence_hub.modules.action_queue.obligations import (
    associate_pay_action,
    refresh_payment_obligation,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    recorded_posted_coverage,
)
from doc_intelligence_hub.modules.action_queue.pipeline import (
    ACTION_QUEUE_ANALYSIS_MODULE_NAME,
    ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
    _action_analysis_identity,
    _analysis_config_hash,
    run_pipeline,
)
from doc_intelligence_hub.modules.analysis_invalidation.config import (
    settings as invalidation_settings,
)
from doc_intelligence_hub.modules.analysis_invalidation.database import (
    init_db as init_invalidation_db,
)
from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import (
    document_source_fingerprint,
)
from doc_intelligence_hub.modules.analysis_invalidation.models import (
    FreshnessStatus,
    InvalidationReason,
)
from doc_intelligence_hub.modules.analysis_invalidation.service import (
    AnalysisFreshnessService,
)
from doc_intelligence_hub.modules.analysis_invalidation.targeted_reanalysis import (
    TargetedReanalysisService,
    spawn_debounced_reanalysis,
)
from doc_intelligence_hub.modules.eob_matching.related_candidates import (
    load_medical_records,
    medical_pair_score,
    medical_role,
)
from doc_intelligence_hub.modules.triage.database import (
    DismissedPaymentEvidenceSuggestion,
    DismissedRelationshipSuggestion,
    DocumentRelationship,
    RelationshipDismissalBatch,
    RelationshipPrefetchState,
    RelationshipSuggestionSnapshot,
    ScopedRelationshipDismissal,
    TriageSetting,
)
from doc_intelligence_hub.modules.triage.database import (
    get_session as get_triage_session,
)
from doc_intelligence_hub.modules.triage.database import init_db as init_triage_db
from doc_intelligence_hub.modules.triage.payment_links import (
    evidence_status,
    pay_action_summary,
    pay_actions_by_document,
)
from doc_intelligence_hub.modules.triage.quick_triage_reviews import (
    DECISIONS,
    close_ai_suggestions,
    invalidate_changed_reviews,
    list_quick_triage_reviews,
    mark_quick_triage_reviewed,
    reopen_ai_suggestions,
)
from doc_intelligence_hub.modules.triage.reference_discovery import (
    extract_explicit_references,
    resolve_references,
)
from doc_intelligence_hub.modules.triage.relationship_discovery import (
    normalize_paperless_document,
)
from doc_intelligence_hub.modules.triage.relationships import (
    classify_document_role,
    classify_related_notice,
    list_document_relationships,
)

router = APIRouter(prefix="/api/intake", tags=["intake-review"])
logger = logging.getLogger(__name__)
_T = TypeVar("_T")


QuickTriageAnswer = Literal[
    "pay",
    "respond",
    "sign",
    "schedule",
    "renew_cancel",
    "review",
    "nothing",
    "bill_invoice",
    "statement",
    "eob_claim",
    "proof_of_payment",
    "payment_notice",
    "money_owed",
    "series",
    "group",
    "related_document",
    "reference",
    "tax_record",
    "warranty",
    "legal_identity",
    "duplicate",
    "junk",
    "other",
]
_QUICK_TRIAGE_ACTIONS = {"pay", "respond", "sign", "schedule", "renew_cancel", "review"}


class QuickTriageSave(BaseModel):
    answers: list[QuickTriageAnswer] = Field(max_length=23)
    touched_answers: list[QuickTriageAnswer] | None = Field(default=None, max_length=23)
    note: str = Field(default="", max_length=500)
    expected_revision: int = Field(ge=0)

    @model_validator(mode="after")
    def validate_answers(self) -> "QuickTriageSave":
        if len(set(self.answers)) != len(self.answers):
            raise ValueError("Triage answers must be unique.")
        if self.touched_answers is not None and len(set(self.touched_answers)) != len(
            self.touched_answers
        ):
            raise ValueError("Touched triage answers must be unique.")
        if "nothing" in self.answers and _QUICK_TRIAGE_ACTIONS.intersection(self.answers):
            raise ValueError("Nothing cannot be selected with another action.")
        return self


class QuickTriageReviewSave(BaseModel):
    expected_revision: int = Field(ge=1)


class QuickTriageSuggestionReviewSave(BaseModel):
    expected_signature: str = Field(pattern=r"^[0-9a-f]{64}$")
    outcome: Literal["reviewed", "set_aside"] = "reviewed"


class SuggestionDismissalChange(BaseModel):
    add: list[str] = Field(default_factory=list, max_length=1000)
    remove: list[str] = Field(default_factory=list, max_length=1000)
    clear: bool = False

    @field_validator("add", "remove")
    @classmethod
    def validate_keys(cls, keys: list[str]) -> list[str]:
        if any(not key or len(key) > 4096 for key in keys):
            raise ValueError("Suggestion keys must be between 1 and 4096 characters.")
        return list(dict.fromkeys(keys))


async def _check_quick_triage_document(request: Request, document_id: int) -> None:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            await client.get_document(document_id)
        except Exception as exc:
            _raise_paperless_error(exc, "loading document for quick triage")
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/quick-triage")
async def get_quick_triage(request: Request, document_id: int) -> dict[str, Any]:
    await _check_quick_triage_document(request, document_id)
    init_db()
    with get_session() as db:
        row = db.get(IntakeQuickTriage, document_id)
        return {
            "answers": row.answers if row else [],
            "touched_answers": row.touched_answers if row else [],
            "note": row.note if row else "",
            "revision": row.revision if row else 0,
        }


@router.put("/documents/{document_id}/quick-triage")
async def save_quick_triage(
    request: Request, document_id: int, body: QuickTriageSave
) -> dict[str, Any]:
    await _check_quick_triage_document(request, document_id)
    init_db()
    with get_session() as db:
        previous = db.get(IntakeQuickTriage, document_id)
        previous_answers = list(previous.answers) if previous else []
        values = {"answers": body.answers, "note": body.note}
        if body.touched_answers is not None:
            values["touched_answers"] = body.touched_answers
        elif body.expected_revision == 0:
            values["touched_answers"] = []
        if body.expected_revision == 0:
            result = db.execute(
                sqlite_insert(IntakeQuickTriage)
                .values(document_id=document_id, revision=1, **values)
                .on_conflict_do_nothing(index_elements=["document_id"])
            )
        else:
            result = db.execute(
                update(IntakeQuickTriage)
                .where(
                    IntakeQuickTriage.document_id == document_id,
                    IntakeQuickTriage.revision == body.expected_revision,
                )
                .values(
                    **values,
                    revision=body.expected_revision + 1,
                    updated_at=datetime.now(UTC).replace(tzinfo=None),
                )
            )
        if not result.rowcount:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail="Quick triage changed elsewhere. Reload before saving your changes.",
            )
        invalidate_changed_reviews(db, document_id, previous_answers, body.answers)
        db.commit()
        row = db.get(IntakeQuickTriage, document_id)
        return {
            "answers": row.answers,
            "touched_answers": row.touched_answers,
            "note": row.note,
            "revision": row.revision,
        }


@router.get("/documents/{document_id}/quick-triage/reviews")
async def get_quick_triage_reviews(request: Request, document_id: int) -> list[dict[str, Any]]:
    await _check_quick_triage_document(request, document_id)
    reviews = await run_in_threadpool(list_quick_triage_reviews, None, document_id)
    for review in reviews:
        if "freshness" not in review["metadata"]:
            continue
        freshness = await _action_analysis_freshness(request, document_id)
        review["metadata"]["freshness"] = freshness
        review["reason"] = {
            "fresh": "Review AI suggestions",
            "stale": "Outdated AI suggestions",
            "unverified": "Unverified AI suggestions",
        }[freshness]
    return reviews


@router.put("/documents/{document_id}/quick-triage/reviews/{decision}")
async def review_quick_triage_decision(
    request: Request, document_id: int, decision: str, body: QuickTriageReviewSave
) -> dict[str, Any]:
    if decision not in DECISIONS:
        raise HTTPException(status_code=404, detail="Quick-triage decision not found.")
    await _check_quick_triage_document(request, document_id)
    init_db()
    with get_session() as db:
        locked = db.execute(
            update(IntakeQuickTriage)
            .where(
                IntakeQuickTriage.document_id == document_id,
                IntakeQuickTriage.revision == body.expected_revision,
            )
            .values(revision=IntakeQuickTriage.revision)
        )
        if not locked.rowcount:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail="Quick triage changed. Reload this review before continuing.",
            )
        triage = db.get(IntakeQuickTriage, document_id)
        if triage is None:
            db.rollback()
            raise HTTPException(status_code=404, detail="Quick triage not found.")
        try:
            mark_quick_triage_reviewed(db, triage, decision)
        except ValueError as exc:
            db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        db.commit()
        return {"decision": decision, "revision": triage.revision}


@router.put("/documents/{document_id}/quick-triage/suggestions/review")
async def review_quick_triage_suggestions(
    request: Request, document_id: int, body: QuickTriageSuggestionReviewSave
) -> dict[str, str]:
    await _check_quick_triage_document(request, document_id)
    freshness = None
    if body.outcome == "reviewed":
        freshness = await _action_analysis_freshness(request, document_id)
        if freshness == "unverified":
            raise HTTPException(
                status_code=503,
                detail="Action-analysis freshness could not be verified. Retry this review.",
            )
    init_db()
    with get_session() as db:
        try:
            close_ai_suggestions(
                db,
                document_id,
                body.expected_signature,
                body.outcome,
                analysis_is_fresh=freshness == "fresh",
            )
        except ValueError as exc:
            db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        db.commit()
        return {"decision": "suggestions", "signature": body.expected_signature}


@router.delete("/documents/{document_id}/quick-triage/suggestions/review")
async def reopen_quick_triage_suggestions(
    request: Request,
    document_id: int,
    expected_signature: Annotated[str, Query(pattern=r"^[0-9a-f]{64}$")],
) -> dict[str, str]:
    await _check_quick_triage_document(request, document_id)
    init_db()
    with get_session() as db:
        try:
            reopen_ai_suggestions(db, document_id, expected_signature)
        except ValueError as exc:
            db.rollback()
            raise HTTPException(status_code=409, detail=str(exc)) from exc
        db.commit()
        return {"decision": "suggestions", "signature": expected_signature}


def _dismissed_suggestion_keys(document_id: int) -> list[str]:
    init_db()
    with get_session() as db:
        return list(
            db.scalars(
                select(IntakeSuggestionDismissal.suggestion_key).where(
                    IntakeSuggestionDismissal.document_id == document_id
                )
            )
        )


_TAXONOMY_METHODS = {
    "tag": ("list_tags", "create_tag"),
    "correspondent": ("list_correspondents", "create_correspondent"),
    "document_type": ("list_document_types", "create_document_type"),
    "storage_path": ("list_storage_paths", "create_storage_path"),
}
_TAXONOMY_CACHE_TTL = timedelta(minutes=5)
_SUGGESTION_CACHE_TTL = timedelta(hours=6)
_INBOX_TAG_NAME = "Inbox"
_CORRESPONDENT_TAG_CACHE_SECONDS = 3600
_CORRESPONDENT_TAG_SAMPLE_SIZE = 200
_taxonomy_cache: tuple[datetime, dict[str, list[dict[str, Any]]]] | None = None
_taxonomy_cache_lock = asyncio.Lock()
_suggestion_locks: weakref.WeakValueDictionary[tuple[int, str], asyncio.Lock] = (
    weakref.WeakValueDictionary()
)
_suggestion_limits = {"paperless_ml": asyncio.Semaphore(4), "paperless_ai": asyncio.Semaphore(2)}
_relationship_prefetch_lock = asyncio.Lock()
_EDITABLE_CUSTOM_FIELD_KEYS = {
    MetadataFieldKey.ACCOUNT_IDENTIFIER,
    MetadataFieldKey.DOCUMENT_AMOUNT,
    MetadataFieldKey.DOCUMENT_DUE_DATE,
    MetadataFieldKey.INVOICE_NUMBER,
    MetadataFieldKey.PATIENT_NAME,
    MetadataFieldKey.PROVIDER_NAME,
    MetadataFieldKey.DATE_OF_SERVICE,
    MetadataFieldKey.PATIENT_RESPONSIBILITY,
    MetadataFieldKey.CLAIM_NUMBER,
}
_HIDDEN_CUSTOM_FIELD_NAMES = {
    "Action Status",
    "Action Analyzed",
    "Action Type",
    "Action Due Date",
    "Action Urgency",
    "Action Summary",
    "Action Count",
    "Related Document IDs",
    "Relationship Summary",
    "Related Documents",
    "Obligation ID",
    "Obligation Role",
}
_ORDINARY_CUSTOM_FIELD_TYPES = {
    "string",
    "longtext",
    "url",
    "date",
    "boolean",
    "integer",
    "float",
    "decimal",
    "monetary",
    "documentlink",
}


def _utcnow_naive() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


class IntakeCustomFieldPatch(BaseModel):
    field: int = Field(gt=0)
    value: Any = None
    identifier_class: AccountIdentifierClass | None = None


class IntakeMetadataPatch(BaseModel):
    title: str | None = None
    correspondent: int | None = Field(default=None, ge=1)
    document_type: int | None = Field(default=None, ge=1)
    storage_path: int | None = Field(default=None, ge=1)
    created: date | None = None
    tags: list[int] | None = None
    custom_fields: list[IntakeCustomFieldPatch] | None = None

    @field_validator("title")
    @classmethod
    def normalize_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise ValueError("title cannot be blank")
        return normalized

    @field_validator("tags")
    @classmethod
    def unique_tags(cls, value: list[int] | None) -> list[int] | None:
        if value is None:
            return None
        if any(isinstance(item, bool) or item <= 0 for item in value):
            raise ValueError("tags must contain positive integer IDs")
        if len(value) != len(set(value)):
            raise ValueError("tags cannot contain duplicates")
        return value

    @field_validator("custom_fields")
    @classmethod
    def valid_custom_fields(
        cls, value: list[IntakeCustomFieldPatch] | None
    ) -> list[IntakeCustomFieldPatch] | None:
        if value is None:
            return None
        field_ids = [item.field for item in value]
        if len(field_ids) != len(set(field_ids)):
            raise ValueError("custom fields cannot contain duplicate field IDs")
        return value


class IntakeSuggestionSelection(BaseModel):
    source: Literal["paperless_ml", "paperless_ai", "correspondent_category", "check_extraction"]
    key: str = Field(min_length=1, max_length=4096)


class IntakeSaveRequest(BaseModel):
    expected_modified: str
    metadata: IntakeMetadataPatch
    base_metadata: IntakeMetadataPatch | None = None
    disposition: Literal["save", "defer", "file_only", "confirm_and_file"] = "save"
    action_versions: dict[int, int] = Field(default_factory=dict)
    initiated_by: str = Field(default="owl-intake-review", min_length=1, max_length=64)
    suggestion_selections: list[IntakeSuggestionSelection] = Field(
        default_factory=list, max_length=100
    )

    @model_validator(mode="after")
    def validate_confirmation(self) -> "IntakeSaveRequest":
        if self.disposition == "confirm_and_file" and not self.action_versions:
            raise ValueError("action_versions are required when confirming actions")
        return self


_INTAKE_FIELD_LABELS = {
    "title": "Title",
    "created": "Document date",
    "correspondent": "Correspondent",
    "document_type": "Document type",
    "storage_path": "Storage path",
    "tags": "Tags",
}


def _intake_patch_values(patch: IntakeMetadataPatch | None) -> dict[str, Any]:
    if patch is None:
        return {}
    values: dict[str, Any] = {}
    for field in patch.model_fields_set:
        value = getattr(patch, field)
        if field == "custom_fields":
            for item in value or []:
                values[f"custom_fields.{item.field}"] = item.value
        else:
            values[field] = value.isoformat() if isinstance(value, date) else value
    return values


def _log_saved_suggestion_selections(
    selections: list[IntakeSuggestionSelection], patch: dict[str, Any], before: dict[str, Any]
) -> None:
    for selection in selections:
        try:
            key = json.loads(selection.key)
        except (ValueError, TypeError):
            continue
        if (
            not isinstance(key, list)
            or len(key) != 2
            or not isinstance(key[0], str)
            or key[0] not in patch
        ):
            continue
        field, value = key
        if field == "tags":
            matched = value in (patch[field] or []) and value not in (before.get(field) or [])
        else:
            matched = field in _INTAKE_FIELD_LABELS and patch[field] == value
        if matched:
            logger.info(
                "Saved selected metadata suggestion source=%s field=%s", selection.source, field
            )


def _intake_document_values(document: dict[str, Any], fields: set[str]) -> dict[str, Any]:
    custom_fields = {
        int(item["field"]): item.get("value")
        for item in document.get("custom_fields") or []
        if isinstance(item, dict) and str(item.get("field", "")).isdigit()
    }
    return {
        field: (
            custom_fields.get(int(field.rsplit(".", 1)[1]))
            if field.startswith("custom_fields.")
            else document.get(field)
        )
        for field in fields
    }


def _intake_field_labels(definitions: list[dict[str, Any]]) -> dict[str, str]:
    labels = dict(_INTAKE_FIELD_LABELS)
    labels.update(
        {
            f"custom_fields.{definition['id']}": str(definition.get("name") or "Custom field")
            for definition in definitions
            if isinstance(definition, dict) and definition.get("id")
        }
    )
    return labels


def _source_revision_conflict(
    *,
    expected_modified: str,
    current: dict[str, Any],
    loaded_values: dict[str, Any],
    proposed_values: dict[str, Any],
    labels: dict[str, str],
) -> HTTPException:
    current_values = _intake_document_values(current, set(proposed_values))
    return HTTPException(
        status_code=409,
        detail={
            "code": "source_revision_conflict",
            "message": "This document changed in Paperless. Resolve the changed fields before saving.",
            "expected_modified": expected_modified,
            "current_modified": current.get("modified"),
            "conflicts": build_write_conflicts(
                loaded=loaded_values,
                current=current_values,
                proposed=proposed_values,
                labels=labels,
            ),
        },
    )


class TaxonomyCreateRequest(BaseModel):
    name: str = Field(min_length=1, max_length=255)

    @field_validator("name")
    @classmethod
    def normalize_name(cls, value: str) -> str:
        normalized = " ".join(value.split())
        if not normalized:
            raise ValueError("name cannot be blank")
        return normalized


class UserActionCreateRequest(BaseModel):
    action_type: str
    title: str = Field(min_length=1, max_length=500)
    summary: str | None = Field(default=None, max_length=10_000)
    payee_or_owner: str | None = None
    amount: float | None = Field(default=None, ge=0)
    due_date: date | None = None
    reference: str | None = None
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    item_identifier: str | None = Field(default=None, min_length=1, max_length=120)

    @field_validator("action_type")
    @classmethod
    def normalize_type(cls, value: str) -> str:
        normalized = value.strip().upper()
        if normalized not in VALID_ACTION_TYPES:
            raise ValueError(f"action_type must be one of: {', '.join(sorted(VALID_ACTION_TYPES))}")
        return normalized

    @field_validator("title")
    @classmethod
    def normalize_action_title(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise ValueError("title cannot be blank")
        return normalized

    @field_validator("summary", "payee_or_owner", "reference")
    @classmethod
    def normalize_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        return value.strip() or None


def _raise_paperless_error(exc: Exception, operation: str) -> None:
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        if status in {401, 403}:
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "paperless_access_denied",
                    "message": f"Paperless denied access while {operation}.",
                },
            ) from exc
        if status == 404:
            raise HTTPException(
                status_code=404,
                detail={
                    "code": "paperless_resource_not_found",
                    "message": f"The Paperless resource was not found while {operation}.",
                },
            ) from exc
    raise HTTPException(
        status_code=502,
        detail={
            "code": "paperless_request_failed",
            "message": f"Paperless failed while {operation}.",
        },
    ) from exc


def _catalog_map(values: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    return {
        int(value["id"]): value
        for value in values
        if isinstance(value, dict)
        and isinstance(value.get("id"), int)
        and not isinstance(value.get("id"), bool)
    }


def _catalog_value(catalog: dict[int, dict[str, Any]], value: Any) -> dict[str, Any] | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    item = catalog.get(value)
    if item is None:
        return {"id": value, "name": f"Unknown value #{value}", "unresolved": True}
    return item


def _suggestion_values(payload: dict[str, Any], *keys: str) -> list[Any]:
    values: list[Any] = []
    for key in keys:
        value = payload.get(key)
        if isinstance(value, list):
            values.extend(value)
        elif value is not None:
            values.append(value)
    return values


def _normalize_suggestions(
    payload: dict[str, Any],
    source: str,
    catalogs: dict[str, dict[int, dict[str, Any]]],
    current: dict[str, Any],
) -> list[dict[str, Any]]:
    field_specs = {
        "correspondent": (
            ("correspondents", "correspondent", "suggested_correspondent"),
            catalogs["correspondents"],
        ),
        "document_type": (
            ("document_types", "document_type", "suggested_document_type"),
            catalogs["document_types"],
        ),
        "storage_path": (
            ("storage_paths", "storage_path", "suggested_storage_path"),
            catalogs["storage_paths"],
        ),
        "tags": (("tags", "suggested_tags"), catalogs["tags"]),
    }
    normalized: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for field, (keys, catalog) in field_specs.items():
        applied = set(current.get(field) or []) if field == "tags" else {current.get(field)}
        catalog_by_name = {
            str(item.get("name") or "").strip().casefold(): item
            for item in catalog.values()
            if item.get("name")
        }
        for raw in _suggestion_values(payload, *keys):
            item = _catalog_value(catalog, raw)
            if item is None and isinstance(raw, str):
                name = raw.strip()
                item = catalog_by_name.get(name.casefold()) if name else None
                if item is None and name and field != "tags":
                    item = {"id": None, "name": name, "create": True}
            if item is None or item.get("id") in applied:
                continue
            identity = (field, str(item.get("id") or item.get("name", "")).casefold())
            if identity in seen:
                continue
            seen.add(identity)
            normalized.append({"field": field, "source": source, **item})

    for field, keys in {
        "title": ("title", "suggested_title"),
        "created": (
            "created",
            "date",
            "dates",
            "created_dates",
            "suggested_date",
            "suggested_dates",
        ),
    }.items():
        for raw in _suggestion_values(payload, *keys):
            if not isinstance(raw, str) or not raw.strip() or raw == current.get(field):
                continue
            identity = (field, raw.strip().casefold())
            if identity not in seen:
                seen.add(identity)
                normalized.append(
                    {"field": field, "source": source, "value": raw.strip(), "name": raw.strip()}
                )
    return normalized


async def _resolve_inbox_tag_id(client: Any) -> int:
    tag_ids = await client.resolve_tag_ids([_INBOX_TAG_NAME])
    if not tag_ids:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "paperless_inbox_tag_missing",
                "message": (
                    "Inbox Review requires a Paperless tag named 'Inbox'. "
                    "Create the tag in Paperless before using Inbox Review."
                ),
            },
        )
    return tag_ids[0]


async def _load_taxonomies(client: Any) -> dict[str, list[dict[str, Any]]]:
    global _taxonomy_cache
    now = datetime.now(UTC)
    if _taxonomy_cache and now - _taxonomy_cache[0] < _TAXONOMY_CACHE_TTL:
        return _taxonomy_cache[1]
    async with _taxonomy_cache_lock:
        now = datetime.now(UTC)
        if _taxonomy_cache and now - _taxonomy_cache[0] < _TAXONOMY_CACHE_TTL:
            return _taxonomy_cache[1]
        taxonomies = await _fetch_taxonomies(client)
        _taxonomy_cache = (now, taxonomies)
        return taxonomies


async def _fetch_taxonomies(client: Any) -> dict[str, list[dict[str, Any]]]:
    tags, correspondents, document_types, storage_paths, custom_fields = await asyncio.gather(
        client.list_tags(),
        client.list_correspondents(),
        client.list_document_types(),
        client.list_storage_paths(),
        client.list_custom_fields(),
    )
    normalized_tags = [
        {
            **tag,
            "colour": tag.get("colour") or tag.get("color"),
        }
        for tag in tags
    ]
    return {
        "tags": normalized_tags,
        "correspondents": correspondents,
        "document_types": document_types,
        "storage_paths": storage_paths,
        "custom_fields": custom_fields,
    }


def _paperless_document_url(request: Request, document_id: int) -> str | None:
    settings = request.app.state.hub_settings
    base_url = settings.paperless_browser_url or settings.paperless_url
    if not base_url:
        return None
    parsed = urlsplit(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    return f"{base_url.rstrip('/')}/documents/{document_id}/details"


def _metadata_spec_by_name(name: str) -> tuple[MetadataFieldKey, Any] | None:
    normalized = name.strip().casefold()
    for key in MetadataFieldKey:
        spec = get_metadata_field_spec(key)
        if normalized in {
            spec.canonical_name.casefold(),
            *(alias.casefold() for alias in spec.aliases),
        }:
            return key, spec
    return None


def _custom_field_editable(definition: dict[str, Any]) -> bool:
    name = str(definition.get("name") or "").strip()
    if name.casefold() in {item.casefold() for item in _HIDDEN_CUSTOM_FIELD_NAMES}:
        return False
    matched = _metadata_spec_by_name(name)
    if matched:
        allowed_types = {
            MetadataFieldKey.ACCOUNT_IDENTIFIER: {"string"},
            MetadataFieldKey.INVOICE_NUMBER: {"string"},
            MetadataFieldKey.PATIENT_NAME: {"string"},
            MetadataFieldKey.PROVIDER_NAME: {"string"},
            MetadataFieldKey.DATE_OF_SERVICE: {"date"},
            MetadataFieldKey.PATIENT_RESPONSIBILITY: {"integer", "float", "decimal", "monetary"},
            MetadataFieldKey.CLAIM_NUMBER: {"string"},
            MetadataFieldKey.DOCUMENT_AMOUNT: {"integer", "float", "decimal", "monetary"},
            MetadataFieldKey.DOCUMENT_DUE_DATE: {"date"},
        }
        return definition.get("data_type") in allowed_types.get(matched[0], set())
    if definition.get("data_type") == "select":
        return bool(_ordinary_select_options(definition))
    return definition.get("data_type") in _ORDINARY_CUSTOM_FIELD_TYPES


def _validate_ordinary_custom_value(definition: dict[str, Any], value: Any) -> Any:
    if value is None:
        return None
    field_type = definition.get("data_type")
    try:
        if field_type in {"string", "longtext", "url"} and isinstance(value, str):
            return value
        if field_type == "boolean" and isinstance(value, bool):
            return value
        if field_type == "select" and not isinstance(value, bool):
            if any(
                type(value) is type(option["id"]) and value == option["id"]
                for option in _ordinary_select_options(definition)
            ):
                return value
        if field_type == "integer" and isinstance(value, int) and not isinstance(value, bool):
            return value
        if field_type == "documentlink" and isinstance(value, list):
            if all(
                isinstance(item, int) and not isinstance(item, bool) and item > 0 for item in value
            ) and len(value) == len(set(value)):
                return value
        if field_type in {"float", "decimal", "monetary"} and not isinstance(value, bool):
            if (
                field_type == "monetary"
                and isinstance(value, str)
                and len(value) <= 128
                and re.fullmatch(r"[A-Z]{3}-?\d+\.\d{1,2}", value)
            ):
                return value
            number = Decimal(str(value))
            if number.is_finite():
                return value
        if field_type == "date" and isinstance(value, str):
            return date.fromisoformat(value).isoformat()
    except (ValueError, InvalidOperation):
        pass
    raise HTTPException(
        status_code=422,
        detail={
            "code": "invalid_custom_field_value",
            "message": f"Invalid value for custom field {definition.get('name', '')}.",
            "field_ids": [definition["id"]],
        },
    )


def _validate_custom_field_value(
    definition: dict[str, Any],
    value: Any,
    identifier_class: AccountIdentifierClass | None,
    definitions: list[dict[str, Any]],
) -> tuple[int, Any]:
    matched = _metadata_spec_by_name(str(definition.get("name") or ""))
    if not matched or matched[0] is not MetadataFieldKey.ACCOUNT_IDENTIFIER:
        return definition["id"], _validate_ordinary_custom_value(definition, value)
    if value is None or (isinstance(value, str) and not value.strip()):
        return definition["id"], None
    if identifier_class is None:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "account_identifier_class_required",
                "message": "Identifier type is required for Account Identifier.",
                "field_ids": [definition["id"]],
            },
        )
    try:
        schema = resolve_metadata_schema(definitions, (MetadataFieldKey.ACCOUNT_IDENTIFIER,))
        update, _projection = build_account_identifier_update(value, identifier_class, 1.0, schema)
    except (MetadataSchemaError, MetadataValueError) as exc:
        raise HTTPException(
            status_code=422,
            detail={
                "code": "invalid_account_identifier",
                "message": str(exc),
                "field_ids": [definition["id"]],
            },
        ) from exc
    return int(update["field"]), update["value"]


def _review_custom_fields(
    document: dict[str, Any],
    definitions: list[dict[str, Any]],
    *,
    content: str | None = None,
) -> list[dict[str, Any]]:
    values_by_id = {
        item.get("field"): item.get("value")
        for item in document.get("custom_fields") or []
        if isinstance(item, dict) and item.get("field")
    }
    fields: list[dict[str, Any]] = []
    for definition in definitions:
        if not isinstance(definition, dict) or not definition.get("id"):
            continue
        field_id = definition["id"]
        name = str(definition.get("name") or f"Field {field_id}")
        if name.casefold() in {item.casefold() for item in _HIDDEN_CUSTOM_FIELD_NAMES}:
            continue
        matched = _metadata_spec_by_name(name)
        if (
            matched
            and matched[1].projection_policy is MetadataProjectionPolicy.OPERATIONAL
            and matched[0] not in _EDITABLE_CUSTOM_FIELD_KEYS
        ):
            continue
        key = matched[0] if matched else None
        if (
            field_id not in values_by_id
            and key is not None
            and key not in _EDITABLE_CUSTOM_FIELD_KEYS
        ):
            continue
        stored_value = values_by_id.get(field_id)
        value = stored_value
        recovered_identifier_class: str | None = None
        recovered_from_document = False
        if (
            key is MetadataFieldKey.ACCOUNT_IDENTIFIER
            and normalize_masked_account_identifier(stored_value)
            and content
        ):
            decision = evaluate_account_identifiers(extract_account_numbers(content))
            if (
                decision.candidate
                and decision.projection
                and not decision.requires_review
                and normalize_masked_account_identifier(decision.projection.display_value)
                == normalize_masked_account_identifier(stored_value)
            ):
                value = decision.projection.paperless_value
                recovered_identifier_class = decision.projection.identifier_class.value
                recovered_from_document = value is not None and value != stored_value
        fields.append(
            {
                "field": field_id,
                "field_key": key.value if key else None,
                "name": name,
                "value": value,
                **(
                    {
                        "stored_value": stored_value,
                        "identifier_class": recovered_identifier_class,
                        "recovered_from_document": True,
                    }
                    if recovered_from_document
                    else {}
                ),
                "data_type": definition.get("data_type"),
                **(
                    {"options": _ordinary_select_options(definition)}
                    if definition.get("data_type") == "select"
                    else {}
                ),
                "editable": _custom_field_editable(definition),
                "audit": False,
            }
        )
    return fields


def _needs_account_identifier_recovery(
    document: dict[str, Any],
    definitions: list[dict[str, Any]],
) -> bool:
    return any(
        field["field_key"] == MetadataFieldKey.ACCOUNT_IDENTIFIER.value
        and normalize_masked_account_identifier(field["value"])
        for field in _review_custom_fields(document, definitions)
    )


def _intake_core_payload(
    request: Request,
    document_id: int,
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    *,
    content: str | None = None,
) -> dict[str, Any]:
    return {
        "document": _native_document_payload(document, taxonomies, content=content),
        "taxonomies": taxonomies,
        "preview_url": f"/api/statements/documents/{document_id}/preview",
        "download_url": f"/api/documents/{document_id}/download",
        "paperless_url": _paperless_document_url(request, document_id),
        "write_enabled": bool(request.app.state.hub_settings.write_to_paperless),
        "analysis": _analysis_freshness_payload(document, taxonomies),
    }


def _analysis_input_ids(
    taxonomies: dict[str, list[dict[str, Any]]],
) -> tuple[set[int], set[int]]:
    governed_custom_field_ids = {
        int(definition["id"])
        for definition in taxonomies["custom_fields"]
        if isinstance(definition, dict)
        and definition.get("id")
        and (matched := _metadata_spec_by_name(str(definition.get("name") or "")))
        and matched[0] in _EDITABLE_CUSTOM_FIELD_KEYS
    }
    ignored_tag_ids = {
        int(tag["id"])
        for tag in taxonomies["tags"]
        if isinstance(tag, dict)
        and tag.get("id")
        and str(tag.get("name") or "").strip().casefold() == _INBOX_TAG_NAME.casefold()
    }
    return governed_custom_field_ids, ignored_tag_ids


def _document_analysis_inputs(
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
) -> tuple[str, str, dict[str, Any]]:
    governed_custom_field_ids, ignored_tag_ids = _analysis_input_ids(taxonomies)
    return document_source_fingerprint(
        document,
        governed_custom_field_ids=governed_custom_field_ids,
        ignored_tag_ids=ignored_tag_ids,
    )


def _analysis_freshness_payload(
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    init_invalidation_db()
    source_fingerprint, content_identity, metadata_fields = _document_analysis_inputs(
        document, taxonomies
    )
    freshness_service = AnalysisFreshnessService()
    freshness = freshness_service.check_freshness(
        document_id=int(document["id"]),
        module_name=ACTION_QUEUE_ANALYSIS_MODULE_NAME,
        module_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
        config_hash=_analysis_config_hash(OllamaAnalyzer().model),
        current_checksum=content_identity,
        metadata_fields=metadata_fields,
    )
    latest = freshness_service.get_latest_fingerprint(
        document_id=int(document["id"]),
        module_name=ACTION_QUEUE_ANALYSIS_MODULE_NAME,
    )
    request = TargetedReanalysisService().get(int(document["id"]))
    status = freshness.status.value
    if freshness.status is FreshnessStatus.UNKNOWN:
        status = "not_analyzed"
    if request and request["source_fingerprint"] == source_fingerprint:
        if request["status"] in {"pending", "running"}:
            status = "reanalyzing"
        elif request["status"] == "failed":
            status = "failed"
    return {
        "status": status,
        "available": latest is not None,
        "reasons": [reason.value for reason in freshness.reasons],
        "reason": request["reason"] if request else None,
        "analyzer_version": ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
        "current_source_fingerprint": source_fingerprint,
        "evaluated_source_fingerprint": latest["source_fingerprint"] if latest else None,
        "evaluated_at": latest["computed_at"] if latest else None,
        "requested_at": request["requested_at"] if request else None,
        "due_at": request["due_at"] if request else None,
        "last_error_code": request["last_error_code"] if request else None,
    }


async def _action_analysis_freshness(
    request: Request, document_id: int
) -> Literal["fresh", "stale", "unverified"]:
    """Compare one document's inferred actions with its current Paperless inputs."""
    try:
        client = make_paperless_client(request, timeout=15.0)
        try:
            document = await client.get_document(document_id)
            taxonomies = await _load_taxonomies(client)
            payload = await run_in_threadpool(_analysis_freshness_payload, document, taxonomies)
        finally:
            await client.aclose()
    except Exception:
        logger.exception("Could not verify action-analysis freshness for document %s", document_id)
        return "unverified"
    return "fresh" if payload["status"] == FreshnessStatus.FRESH.value else "stale"


async def _run_targeted_analysis(
    request: Request,
    service: TargetedReanalysisService,
    document_id: int,
    expected_source_fingerprint: str,
    *,
    force: bool,
    verify_source: bool = True,
) -> dict[str, Any]:
    if verify_source:
        client = make_paperless_client(request, timeout=30.0)
        try:
            document, taxonomies = await asyncio.gather(
                client.get_document(document_id),
                _load_taxonomies(client),
            )
        finally:
            await client.aclose()
        current_source_fingerprint, _, _ = _document_analysis_inputs(document, taxonomies)
        if current_source_fingerprint != expected_source_fingerprint:
            replacement = service.schedule(
                document_id=document_id,
                source_fingerprint=current_source_fingerprint,
                source_modified=document.get("modified"),
                reason="source_changed_during_reanalysis",
                analyzer_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
                debounce_seconds=invalidation_settings.targeted_reanalysis_debounce_seconds,
            )
            spawn_debounced_reanalysis(
                service=service,
                document_id=document_id,
                generation=replacement["generation"],
                delay_seconds=invalidation_settings.targeted_reanalysis_debounce_seconds,
                analyze=lambda target_id, fingerprint: _run_targeted_analysis(
                    request,
                    service,
                    target_id,
                    fingerprint,
                    force=False,
                ),
            )
            return {"status": "superseded"}

    _sync_action_queue_settings(request)
    result = await run_pipeline(
        document_id=document_id,
        force=force,
        dry_run=False,
        covered_dates_config_path=request.app.state.statement_tracker_config,
        covered_date_ai_enabled=request.app.state.hub_settings.covered_date_ai_enabled,
    )
    if result.get("failed") or result.get("fetch_timed_out") or result.get("timed_out"):
        raise RuntimeError("targeted action analysis failed")
    return result


def _native_document_payload(
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    *,
    content: str | None = None,
) -> dict[str, Any]:
    catalogs = {
        key: _catalog_map(taxonomies[key])
        for key in ("tags", "correspondents", "document_types", "storage_paths")
    }
    return {
        **document,
        "document_summary": build_document_summary(
            {
                **document,
                "correspondent_name": (
                    _catalog_value(catalogs["correspondents"], document.get("correspondent")) or {}
                ).get("name"),
                "document_type_name": (
                    _catalog_value(catalogs["document_types"], document.get("document_type")) or {}
                ).get("name"),
            }
        ),
        "correspondent_value": _catalog_value(
            catalogs["correspondents"], document.get("correspondent")
        ),
        "document_type_value": _catalog_value(
            catalogs["document_types"], document.get("document_type")
        ),
        "storage_path_value": _catalog_value(
            catalogs["storage_paths"], document.get("storage_path")
        ),
        "tag_values": [
            item
            for tag_id in document.get("tags") or []
            if (item := _catalog_value(catalogs["tags"], tag_id)) is not None
        ],
        "review_fields": _review_custom_fields(
            document,
            taxonomies["custom_fields"],
            content=content,
        ),
    }


def _relationship_document_payload(
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    *,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    catalogs = {
        key: _catalog_map(taxonomies[key]) for key in ("correspondents", "document_types", "tags")
    }
    document_id = int(document["id"])
    raw_tags = document.get("tags")
    resolved_tags = (
        [_catalog_value(catalogs["tags"], tag_id) for tag_id in raw_tags]
        if isinstance(raw_tags, list)
        else None
    )
    in_inbox = None
    if resolved_tags is not None:
        if any(
            tag and str(tag.get("name") or "").strip().casefold() == "inbox"
            for tag in resolved_tags
        ):
            in_inbox = True
        elif all(tag and not tag.get("unresolved") and tag.get("name") for tag in resolved_tags):
            in_inbox = False
    metadata = metadata if metadata is not None else _relationship_metadata(document, taxonomies)
    invoice_number = metadata.get("invoice_number")
    currency_fields = {
        field["id"]: field
        for field in taxonomies.get("custom_fields", [])
        if str(field.get("name") or "").strip().casefold().replace("_", " ")
        in {"currency", "currency code"}
    }
    currency = None
    for field in document.get("custom_fields") or []:
        if not isinstance(field, dict) or not isinstance(field.get("field"), int):
            continue
        definition = currency_fields.get(field.get("field"))
        value = field.get("value")
        if definition is None or value is None:
            continue
        if definition.get("data_type") == "select":
            value = next(
                (
                    option["label"]
                    for option in _ordinary_select_options(definition)
                    if str(option["id"]) == str(value)
                ),
                value,
            )
        currency = value
        break
    return {
        "id": document_id,
        "title": document.get("title") or f"Document #{document_id}",
        "created": document.get("created"),
        "document_date": metadata.get("document_date"),
        "amount": metadata.get("amount"),
        "currency": str(currency) if currency is not None else None,
        "invoice_number": str(invoice_number) if invoice_number is not None else None,
        "correspondent_name": (
            _catalog_value(catalogs["correspondents"], document.get("correspondent")) or {}
        ).get("name"),
        "document_type_name": (
            _catalog_value(catalogs["document_types"], document.get("document_type")) or {}
        ).get("name"),
        "in_inbox": in_inbox,
        "thumbnail_url": f"/api/statements/documents/{document_id}/thumb",
        "preview_url": f"/api/statements/documents/{document_id}/preview",
    }


def _relationship_metadata(
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    correspondents = {
        int(item["id"]): str(item["name"])
        for item in taxonomies["correspondents"]
        if isinstance(item.get("id"), int) and item.get("name")
    }
    field_names = {
        int(item["id"]): str(item["name"])
        for item in taxonomies.get("custom_fields", [])
        if isinstance(item.get("id"), int) and item.get("name")
    }
    document_types = {
        int(item["id"]): str(item["name"])
        for item in taxonomies["document_types"]
        if isinstance(item.get("id"), int) and item.get("name")
    }
    return normalize_paperless_document(
        document,
        correspondents=correspondents,
        field_names=field_names,
        document_types=document_types,
    ) or {"document_id": document.get("id"), "title": document.get("title")}


def _relationship_amount(value: Any) -> Decimal | None:
    if value in (None, ""):
        return None
    try:
        result = Decimal(str(value).replace(",", "").replace("$", ""))
        return result if result.is_finite() and result >= 0 else None
    except InvalidOperation:
        return None


def _relationship_amounts_close(left: Decimal | None, right: Decimal | None) -> bool:
    if left is None or right is None:
        return False
    return abs(left - right) <= max(Decimal("1"), max(abs(left), abs(right)) * Decimal("0.05"))


def _recorded_coverage_by_document(document_ids: set[int]) -> dict[int, dict]:
    if not document_ids:
        return {}
    db = get_session()
    try:
        obligations_by_document: dict[int, set[str]] = {}
        ids = sorted(document_ids)
        for start in range(0, len(ids), 500):
            actions = (
                db.query(Action.document_id, Action.obligation_id)
                .filter(
                    Action.document_id.in_(ids[start : start + 500]),
                    func.upper(Action.action_type) == "PAY",
                    Action.obligation_id.isnot(None),
                    Action.superseded_by_action_id.is_(None),
                    Action.status.notin_(("dismissed", "not_an_action")),
                )
                .all()
            )
            for document_id, obligation_id in actions:
                obligations_by_document.setdefault(document_id, set()).add(obligation_id)
        unique = {
            document_id: next(iter(obligations))
            for document_id, obligations in obligations_by_document.items()
            if len(obligations) == 1
        }
        coverage_by_obligation: dict[str, dict] = {}
        obligation_ids = sorted(set(unique.values()))
        for start in range(0, len(obligation_ids), 500):
            batch = obligation_ids[start : start + 500]
            obligations = db.query(Obligation).filter(Obligation.id.in_(batch)).all()
            evidence_by_obligation: dict[
                str, list[tuple[PaymentEvidence, ObligationPaymentEdge]]
            ] = {}
            for evidence, edge in (
                db.query(PaymentEvidence, ObligationPaymentEdge)
                .join(
                    ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id
                )
                .filter(
                    ObligationPaymentEdge.obligation_id.in_(batch),
                    ObligationPaymentEdge.state == "active",
                    PaymentEvidence.active.is_(True),
                )
                .all()
            ):
                evidence_by_obligation.setdefault(edge.obligation_id, []).append((evidence, edge))
            for obligation in obligations:
                coverage = recorded_posted_coverage(
                    obligation, evidence_by_obligation.get(obligation.id, [])
                )
                if coverage:
                    coverage_by_obligation[obligation.id] = coverage
        return {
            document_id: coverage_by_obligation[obligation_id]
            for document_id, obligation_id in unique.items()
            if obligation_id in coverage_by_obligation
        }
    finally:
        db.close()


def _relationship_date(value: Any) -> date | None:
    if not value:
        return None
    try:
        return date.fromisoformat(str(value)[:10])
    except ValueError:
        return None


def _ocr_payment_account_hint(content: str, signals: list[Any]) -> Any | None:
    """Identify an active account only when its name and masked suffix agree on a line."""
    lines = [" ".join(line.casefold().split()) for line in content.splitlines()]
    matches = []
    for signal in signals:
        if (
            not signal.active
            or signal.kind != "accountStatementCandidate"
            or not signal.account_name
            or not signal.account_last_four
        ):
            continue
        name = " ".join(signal.account_name.casefold().split())
        institution = " ".join((signal.institution_name or "").casefold().split())
        names = {name}
        if institution and name.startswith(institution + " "):
            names.add(name[len(institution) + 1 :])
        names = {item for item in names if len(item) >= 6}
        suffix = re.escape(signal.account_last_four)
        masked = re.compile(
            rf"(?:[*x.]+|ending\s+(?:in\s+)?|last\s*4\s*[:.]?\s*){suffix}(?!\d)",
            re.I,
        )
        if any(any(name in line for name in names) and masked.search(line) for line in lines):
            matches.append(signal)
    return matches[0] if len(matches) == 1 else None


def _payment_suggestion_rank(
    reasons: list[str], invoice_date: date | None, receipt_date: date | None
) -> tuple[int, bool]:
    """Rank payment evidence separately from general document relationships."""
    identity_match = any(
        reason in reasons
        for reason in (
            "explicit_reference_match",
            "invoice_number_match",
            "claim_number_match",
            "title_reference_match",
            "check_number_match",
        )
    )
    rank = (
        100 * int(identity_match)
        + 30 * int("amount_match" in reasons)
        + 20 * int("amount_close" in reasons and "amount_match" not in reasons)
        + 10 * int("correspondent_match" in reasons)
        + 20 * int("paid_check_correspondent_match" in reasons)
    )
    if invoice_date is None or receipt_date is None:
        return rank, True
    days = (receipt_date - invoice_date).days
    if days < 0:
        reasons.append("document_before_invoice")
    if days < -90:
        reasons.append("payment_date_far_before_invoice")
        return rank - 120, False
    if days < -30:
        reasons.append("payment_date_before_invoice_over_30_days")
        rank -= 60
    if 0 <= days <= 30:
        reasons.append("document_date_near_invoice")
        rank += 25
    elif -30 <= days < 0:
        reasons.append("document_date_near_invoice")
        rank += 5
    elif 0 <= days <= 90:
        rank += 18
    elif 0 <= days <= 365:
        rank += 8
    return rank, True


def _sanitize_tag_suggestions(
    suggestions: list[dict[str, Any]],
    taxonomies: dict[str, list[dict[str, Any]]],
) -> list[dict[str, Any]]:
    tags = _catalog_map(taxonomies["tags"])
    sanitized: list[dict[str, Any]] = []
    for suggestion in suggestions:
        if suggestion.get("field") != "tags":
            sanitized.append(suggestion)
            continue
        tag = _catalog_value(tags, suggestion.get("id"))
        if tag is not None and not tag.get("unresolved"):
            sanitized.append(
                {
                    **suggestion,
                    **tag,
                    "field": "tags",
                    "source": suggestion.get("source"),
                }
            )
    return sanitized


def _add_correspondent_category_tag(
    suggestions: list[dict[str, Any]],
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    category_tag_id: int | None,
) -> list[dict[str, Any]]:
    if category_tag_id is None or category_tag_id in (document.get("tags") or []):
        return suggestions
    tag = next(
        (item for item in taxonomies["tags"] if item.get("id") == category_tag_id),
        None,
    )
    if tag is None or any(
        suggestion.get("field") == "tags" and suggestion.get("id") == category_tag_id
        for suggestion in suggestions
    ):
        return suggestions
    return [
        *suggestions,
        {
            "field": "tags",
            "source": "correspondent_category",
            "id": category_tag_id,
            "name": str(tag["name"]),
            "color": tag.get("color"),
            "colour": tag.get("colour") or tag.get("color"),
        },
    ]


def _unapplied_suggestions(
    suggestions: list[dict[str, Any]], document: dict[str, Any]
) -> list[dict[str, Any]]:
    return [
        suggestion
        for suggestion in suggestions
        if not (
            suggestion.get("field") in ("correspondent", "document_type", "storage_path")
            and suggestion.get("id") is not None
            and suggestion["id"] == document.get(suggestion["field"])
            or suggestion.get("field") == "tags"
            and suggestion.get("id") in (document.get("tags") or [])
            or suggestion.get("field") in ("title", "created")
            and suggestion.get("value") == document.get(suggestion["field"])
        )
    ]


async def _suggestions_for_document(
    client: Any,
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    *,
    category_tag_id: int | None = None,
    force: bool = False,
    source: Literal["both", "ml", "ai"] = "both",
    if_stale: bool = False,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], bool, bool]:
    document_id = int(document["id"])
    if force and source == "both":
        await asyncio.gather(
            *(
                _suggestions_for_document(
                    client,
                    document,
                    taxonomies,
                    category_tag_id=category_tag_id,
                    force=True,
                    source=name,
                    if_stale=if_stale,
                )
                for name in ("ml", "ai")
            )
        )
        suggestions, states, _, stale = await _suggestions_for_document(
            client,
            document,
            taxonomies,
            category_tag_id=category_tag_id,
        )
        return suggestions, states, False, stale
    lock = _suggestion_locks.setdefault((document_id, source), asyncio.Lock())
    waiting_for_same_source = lock.locked()
    async with lock:
        return await _suggestions_for_document_locked(
            client,
            document,
            taxonomies,
            category_tag_id=category_tag_id,
            force=force,
            source=source,
            if_stale=if_stale or (force and waiting_for_same_source),
        )


async def _suggestions_for_document_locked(
    client: Any,
    document: dict[str, Any],
    taxonomies: dict[str, list[dict[str, Any]]],
    *,
    category_tag_id: int | None,
    force: bool,
    source: Literal["both", "ml", "ai"],
    if_stale: bool,
) -> tuple[list[dict[str, Any]], dict[str, dict[str, Any]], bool, bool]:
    init_db()
    db = get_session()
    source_modified = str(document.get("modified") or "")
    try:
        snapshot = db.get(IntakeSuggestionSnapshot, int(document["id"]))
        states = (
            {key: dict(value) for key, value in (snapshot.source_states or {}).items()}
            if snapshot
            else {}
        )
        if snapshot:
            for state in states.values():
                if "attempted_at" not in state:
                    state.setdefault("source_modified", snapshot.source_modified)
                    state.setdefault("fetched_at", snapshot.fetched_at.isoformat())

        def stale(state: dict[str, Any]) -> bool:
            try:
                fetched_at = datetime.fromisoformat(state["fetched_at"])
                return state.get("source_modified") != source_modified or (
                    _utcnow_naive() - fetched_at >= _SUGGESTION_CACHE_TTL
                )
            except (KeyError, TypeError, ValueError):
                return True

        requested = (
            ("paperless_ml", "paperless_ai") if source == "both" else (f"paperless_{source}",)
        )
        if force and if_stale:

            def needs_refresh(name: str) -> bool:
                state = states.get(name, {})
                if state.get("available") and not stale(state):
                    return False
                if (
                    state.get("available") is False
                    and state.get("attempted_source_modified") == source_modified
                ):
                    try:
                        attempted = datetime.fromisoformat(state["attempted_at"])
                        if _utcnow_naive() - attempted < timedelta(minutes=5):
                            return False
                    except (KeyError, TypeError, ValueError):
                        pass
                return True

            requested = tuple(name for name in requested if needs_refresh(name))
            force = bool(requested)
        if not force and snapshot:
            suggestions = _sanitize_tag_suggestions(list(snapshot.suggestions or []), taxonomies)
            suggestions = [
                suggestion
                for suggestion in suggestions
                if suggestion.get("source") != "correspondent_category"
            ]
            suggestions = _unapplied_suggestions(suggestions, document)
            suggestions = _add_correspondent_category_tag(
                suggestions, document, taxonomies, category_tag_id
            )
            visible_states = {
                name: {**state, "stale": stale(state)} for name, state in states.items()
            }
            return (
                suggestions,
                visible_states,
                True,
                any(stale(state) for state in states.values()),
            )
        if not force:
            suggestions = _add_correspondent_category_tag([], document, taxonomies, category_tag_id)
            source_states = (
                {"correspondent_category": {"available": True, "error": None}}
                if suggestions
                else {}
            )
            return suggestions, source_states, False, False

        catalogs = {
            key: _catalog_map(taxonomies[key])
            for key in ("tags", "correspondents", "document_types", "storage_paths")
        }
        current = {
            "correspondent": document.get("correspondent"),
            "document_type": document.get("document_type"),
            "storage_path": document.get("storage_path"),
            "tags": document.get("tags") or [],
            "title": document.get("title"),
            "created": document.get("created"),
        }

        async def fetch(name: str) -> tuple[Any, float]:
            started = time.monotonic()
            try:
                async with _suggestion_limits[name]:
                    if name == "paperless_ml":
                        result = await client.get_document_suggestions(int(document["id"]))
                    else:
                        result = await client.get_document_ai_suggestions(int(document["id"]))
                return result, time.monotonic() - started
            except Exception as exc:
                return exc, time.monotonic() - started

        suggestion_results = await asyncio.gather(*(fetch(name) for name in requested))
        # Another source may have completed while this request was in flight.
        db.expire_all()
        snapshot = db.get(IntakeSuggestionSnapshot, int(document["id"]))
        if snapshot:
            states = {key: dict(value) for key, value in (snapshot.source_states or {}).items()}
            for state in states.values():
                if "attempted_at" not in state:
                    state.setdefault("source_modified", snapshot.source_modified)
                    state.setdefault("fetched_at", snapshot.fetched_at.isoformat())
        suggestions = list(snapshot.suggestions or []) if snapshot else []
        suggestions = [
            item for item in suggestions if item.get("source") != "correspondent_category"
        ]
        for name, (result, elapsed) in zip(requested, suggestion_results, strict=True):
            logger.info(
                "Paperless suggestion source=%s duration_ms=%.0f success=%s",
                name,
                elapsed * 1000,
                not isinstance(result, Exception),
            )
            if isinstance(result, Exception):
                status = (
                    result.response.status_code
                    if isinstance(result, httpx.HTTPStatusError)
                    else None
                )
                states[name] = {
                    **states.get(name, {}),
                    "available": False,
                    "status": status,
                    "error": str(result),
                    "attempted_at": _utcnow_naive().isoformat(),
                    "attempted_source_modified": source_modified,
                }
                continue
            states[name] = {
                "available": True,
                "status": 200,
                "error": None,
                "fetched_at": _utcnow_naive().isoformat(),
                "source_modified": source_modified,
            }
            suggestions = [item for item in suggestions if item.get("source") != name]
            suggestions.extend(_normalize_suggestions(result, name, catalogs, current))
        suggestions = _sanitize_tag_suggestions(suggestions, taxonomies)
        suggestions = _add_correspondent_category_tag(
            suggestions, document, taxonomies, category_tag_id
        )

        if snapshot is None:
            snapshot = IntakeSuggestionSnapshot(document_id=int(document["id"]))
            db.add(snapshot)
        snapshot.source_modified = source_modified
        snapshot.suggestions = suggestions
        snapshot.source_states = states
        snapshot.fetched_at = _utcnow_naive()
        db.commit()
        visible_states = {name: {**state, "stale": stale(state)} for name, state in states.items()}
        return (
            _unapplied_suggestions(suggestions, document),
            visible_states,
            False,
            any(stale(state) for state in states.values()),
        )
    finally:
        db.close()


def _action_and_quality_payload(document_id: int) -> dict[str, Any]:
    init_db()
    db = get_session()
    try:
        actions = (
            db.query(Action)
            .filter(
                Action.document_id == document_id,
                Action.superseded_by_action_id.is_(None),
            )
            .order_by(Action.action_index.asc(), Action.id.asc())
            .all()
        )
        history = (
            db.query(ProcessingHistory)
            .filter_by(document_id=document_id)
            .order_by(ProcessingHistory.processed_at.desc())
            .first()
        )
        score = history.text_quality_score if history else None
        return {
            "actions": [_serialize_action_with_siblings(db, action) for action in actions],
            "analysis": {
                "available": history is not None,
                "processed_at": (
                    history.processed_at.isoformat() if history and history.processed_at else None
                ),
                "disposition": history.disposition if history else None,
            },
            "ocr_quality": {
                "quality_score": score,
                "quality_band": (
                    "green"
                    if score is not None and score >= 90
                    else "amber"
                    if score is not None and score >= 75
                    else "red"
                    if score is not None
                    else "unknown"
                ),
                "poor_quality": score is not None and score < 75,
            },
        }
    finally:
        db.close()


async def _document_detail(request: Request, document_id: int) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            document, taxonomies, content = await asyncio.gather(
                client.get_document(document_id),
                _load_taxonomies(client),
                client.get_document_content(document_id),
            )
        except Exception as exc:
            _raise_paperless_error(exc, "loading the intake document")
        category_tag_id = _linked_category_tag_id(request, document.get("correspondent"))
        (
            suggestions,
            suggestion_sources,
            suggestion_cached,
            suggestion_stale,
        ) = await _suggestions_for_document(
            client, document, taxonomies, category_tag_id=category_tag_id
        )
        action_payload = _action_and_quality_payload(document_id)
        return {
            "document": _native_document_payload(document, taxonomies, content=content),
            "taxonomies": taxonomies,
            "suggestions": suggestions,
            "suggestion_sources": suggestion_sources,
            "suggestions_cached": suggestion_cached,
            "suggestions_stale": suggestion_stale,
            "actions": action_payload["actions"],
            "ocr": {
                **action_payload["ocr_quality"],
                "text": content,
            },
            "analysis": {
                **action_payload["analysis"],
                "source_modified": document.get("modified"),
                **_analysis_freshness_payload(document, taxonomies),
            },
            "preview_url": f"/api/statements/documents/{document_id}/preview",
            "download_url": f"/api/documents/{document_id}/download",
            "paperless_url": _paperless_document_url(request, document_id),
            "write_enabled": bool(request.app.state.hub_settings.write_to_paperless),
        }
    finally:
        await client.aclose()


def _linked_category_tag_id(request: Request, correspondent_id: Any) -> int | None:
    if type(correspondent_id) is not int or correspondent_id <= 0:
        return None
    from doc_intelligence_hub.api.routers.document_sources import _database as source_database

    database = None
    try:
        database = source_database(request)
        source = database.get_source(correspondent_id)
        return source.category_tag_id if source else None
    except Exception as exc:
        logger.debug("Could not load category tag for correspondent %s: %s", correspondent_id, exc)
        return None
    finally:
        if database is not None:
            database.close()


@router.get("/documents")
async def list_intake_documents(
    request: Request,
    page_size: int = Query(default=100, ge=1, le=200),
    cursor: str | None = None,
    search: str = Query(default="", max_length=200),
    queue_filter: Literal["all", "actions", "missing_type"] = "all",
    sort: Literal["newest", "oldest", "document_date", "title"] = "newest",
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            inbox_tag_id = await _resolve_inbox_tag_id(client)
            ordering = {
                "newest": "-id",
                "oldest": "id",
                "document_date": "-created",
                "title": "title",
            }[sort]
            base_scope_params = {
                "tags__id__in": str(inbox_tag_id),
                "ordering": ordering,
            }
            if search.strip():
                base_scope_params["query"] = search.strip()
            init_db()
            db = get_session()
            try:
                active_document_ids = [
                    document_id
                    for (document_id,) in (
                        db.query(Action.document_id)
                        .filter(
                            Action.superseded_by_action_id.is_(None),
                            Action.status.notin_({"completed", "dismissed", "not_an_action"}),
                        )
                        .distinct()
                        .all()
                    )
                ]
            finally:
                db.close()
            filter_scope_params = {
                "all": dict(base_scope_params),
                "actions": {
                    **base_scope_params,
                    "id__in": (
                        ",".join(str(document_id) for document_id in active_document_ids)
                        if active_document_ids
                        else "0"
                    ),
                },
                "missing_type": {
                    **base_scope_params,
                    "document_type__isnull": "true",
                },
            }
            count_filters = [
                filter_name for filter_name in filter_scope_params if filter_name != queue_filter
            ]
            page, taxonomies, *count_pages = await asyncio.gather(
                client.list_document_page(
                    page_size=page_size,
                    cursor=cursor,
                    scope_params=filter_scope_params[queue_filter],
                ),
                _load_taxonomies(client),
                *(
                    client.list_document_page(
                        page_size=1,
                        cursor=None,
                        scope_params=filter_scope_params[filter_name],
                    )
                    for filter_name in count_filters
                ),
            )
            filter_counts = {
                queue_filter: page.total_count,
                **{
                    filter_name: count_page.total_count
                    for filter_name, count_page in zip(count_filters, count_pages, strict=True)
                },
            }
            documents = list(page.results)
        except HTTPException:
            raise
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc
        except Exception as exc:
            _raise_paperless_error(exc, "loading the intake queue")
        document_ids = [document.get("id") for document in documents if document.get("id")]
        catalogs = {
            key: _catalog_map(taxonomies[key])
            for key in ("tags", "correspondents", "document_types")
        }
        init_db()
        db = get_session()
        try:
            action_rows = (
                db.query(Action.document_id, Action.status, func.count(Action.id))
                .filter(
                    Action.document_id.in_(document_ids),
                    Action.superseded_by_action_id.is_(None),
                )
                .group_by(Action.document_id, Action.status)
                .all()
                if document_ids
                else []
            )
        finally:
            db.close()
        counts: dict[int, dict[str, int]] = {}
        for document_id, status, count in action_rows:
            counts.setdefault(document_id, {})[status] = count
        return {
            "documents": [
                {
                    "id": document.get("id"),
                    "title": document.get("title") or "Untitled document",
                    "created": document.get("created"),
                    "modified": document.get("modified"),
                    "correspondent": document.get("correspondent"),
                    "correspondent_name": (
                        _catalog_value(catalogs["correspondents"], document.get("correspondent"))
                        or {}
                    ).get("name"),
                    "document_type": document.get("document_type"),
                    "document_type_name": (
                        _catalog_value(catalogs["document_types"], document.get("document_type"))
                        or {}
                    ).get("name"),
                    "tags": document.get("tags") or [],
                    "tag_values": [
                        item
                        for tag_id in document.get("tags") or []
                        if (item := _catalog_value(catalogs["tags"], tag_id)) is not None
                    ],
                    "document_summary": build_document_summary(
                        {
                            **document,
                            "correspondent_name": (
                                _catalog_value(
                                    catalogs["correspondents"],
                                    document.get("correspondent"),
                                )
                                or {}
                            ).get("name"),
                            "document_type_name": (
                                _catalog_value(
                                    catalogs["document_types"],
                                    document.get("document_type"),
                                )
                                or {}
                            ).get("name"),
                        }
                    ),
                    "thumbnail_url": f"/api/statements/documents/{document.get('id')}/thumb",
                    "action_counts": counts.get(document.get("id"), {}),
                    "pending_action_count": sum(
                        count
                        for status, count in counts.get(document.get("id"), {}).items()
                        if status not in {"completed", "not_action", "confirmed_no_action"}
                    ),
                }
                for document in documents
            ],
            "total": page.total_count,
            "next_cursor": page.next_cursor,
            "filter_counts": filter_counts,
        }
    finally:
        await client.aclose()


@router.get("/documents/{document_id}")
async def get_intake_document(request: Request, document_id: int) -> dict[str, Any]:
    return await _document_detail(request, document_id)


@router.get("/documents/{document_id}/core")
async def get_intake_document_core(
    request: Request, document_id: int, refresh_action_metadata: bool = False
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=15.0)
    try:
        try:
            document, taxonomies = await asyncio.gather(
                client.get_document(document_id),
                _load_taxonomies(client),
            )
        except Exception as exc:
            _raise_paperless_error(exc, "loading the intake document")
        action_versions = {}
        if refresh_action_metadata:
            _sync_action_queue_settings(request)
            init_db()
            db = get_session()
            try:
                schema = resolve_metadata_schema(
                    taxonomies["custom_fields"],
                    (MetadataFieldKey.DOCUMENT_AMOUNT, MetadataFieldKey.DOCUMENT_DUE_DATE),
                )
                _refresh_document_action_metadata(
                    db,
                    document,
                    {item["id"]: item["name"] for item in taxonomies["correspondents"]},
                    {item["id"]: item["name"] for item in taxonomies["tags"]},
                    {item["id"]: item["name"] for item in taxonomies["document_types"]},
                    schema,
                )
                db.commit()
                action_versions = {
                    action.id: action.version
                    for action in db.query(Action).filter_by(document_id=document_id).all()
                }
            finally:
                db.close()
        content = document.get("content")
        if _needs_account_identifier_recovery(document, taxonomies["custom_fields"]):
            try:
                content = await client.get_document_content(document_id)
            except Exception as exc:
                logger.warning(
                    "Could not recover an exact Account Identifier for document %d: %s",
                    document_id,
                    type(exc).__name__,
                )
        payload = _intake_core_payload(
            request,
            document_id,
            document,
            taxonomies,
            content=content if isinstance(content, str) else None,
        )
        return {**payload, "action_versions": action_versions}
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/relationship-metadata")
async def get_relationship_document_metadata(request: Request, document_id: int) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=20.0)
    try:
        try:
            document, taxonomies = await asyncio.gather(
                client.get_document(document_id), _load_taxonomies(client)
            )
        except Exception as exc:
            _raise_paperless_error(exc, "loading related document metadata")
        return _relationship_document_payload(document, taxonomies)
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/relationships")
async def get_intake_document_relationships(
    request: Request,
    document_id: int,
) -> dict[str, Any]:
    relationships = list_document_relationships(document_id)
    related_ids = sorted(
        {
            relationship["target_document_id"]
            if relationship["source_document_id"] == document_id
            else relationship["source_document_id"]
            for relationship in relationships
        }
    )
    if not related_ids:
        return {"relationships": [], "count": 0}

    client = make_paperless_client(request, timeout=20.0)

    async def load_related_document(related_id: int) -> dict[str, Any] | None:
        try:
            return await client.get_document(related_id)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code != 404:
                raise
            logger.warning("Related Paperless document %d was not found", related_id)
            return None

    try:
        try:
            documents, taxonomies = await asyncio.gather(
                asyncio.gather(*(load_related_document(related_id) for related_id in related_ids)),
                _load_taxonomies(client),
            )
        except Exception as exc:
            _raise_paperless_error(exc, "loading related documents")
        documents_by_id = {int(document["id"]): document for document in documents if document}
        enriched = []
        for relationship in relationships:
            related_id = (
                relationship["target_document_id"]
                if relationship["source_document_id"] == document_id
                else relationship["source_document_id"]
            )
            related_document = documents_by_id.get(related_id)
            enriched.append(
                {
                    **relationship,
                    "direction": (
                        "outgoing"
                        if relationship["source_document_id"] == document_id
                        else "incoming"
                    ),
                    "related_document": (
                        _relationship_document_payload(related_document, taxonomies)
                        if related_document
                        else None
                    ),
                }
            )
        return {"relationships": enriched, "count": len(enriched)}
    finally:
        await client.aclose()


async def _await_relationship_check(request: Request, work: Awaitable[_T]) -> _T:
    task = asyncio.ensure_future(work)
    try:
        while not task.done():
            done, _ = await asyncio.wait({task}, timeout=0.25)
            if done:
                break
            if await request.is_disconnected():
                raise asyncio.CancelledError
        return await task
    finally:
        if not task.done():
            task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await task


def _dismissed_relationship_ids(
    document_id: int, model=DismissedRelationshipSuggestion
) -> set[int]:
    with get_triage_session() as session:
        rows = session.execute(
            select(
                model.document_low_id,
                model.document_high_id,
            ).where(
                or_(
                    model.document_low_id == document_id,
                    model.document_high_id == document_id,
                )
            )
        ).all()
    return {high if low == document_id else low for low, high in rows}


def _scoped_dismissed_relationship_ids(document_id: int, scope: str) -> set[int]:
    with get_triage_session() as session:
        rows = session.execute(
            select(
                ScopedRelationshipDismissal.document_low_id,
                ScopedRelationshipDismissal.document_high_id,
            ).where(
                ScopedRelationshipDismissal.scope == scope,
                or_(
                    ScopedRelationshipDismissal.document_low_id == document_id,
                    ScopedRelationshipDismissal.document_high_id == document_id,
                ),
            )
        ).all()
    return {high if low == document_id else low for low, high in rows}


class RelationshipDismissalBatchRequest(BaseModel):
    operation_id: str = Field(min_length=8, max_length=100, pattern=r"^[A-Za-z0-9_-]+$")
    scope: Literal["related", "payment"]
    document_ids: list[int] = Field(min_length=1, max_length=1000)


def _batch_result(batch: RelationshipDismissalBatch) -> dict[str, Any]:
    return {
        "operation_id": batch.id,
        "document_id": batch.document_id,
        "scope": batch.scope,
        "added_ids": json.loads(batch.added_json),
        "undone": bool(batch.undone),
    }


@router.post("/documents/{document_id}/relationship-dismissal-batches")
async def dismiss_relationship_batch(
    document_id: int, body: RelationshipDismissalBatchRequest
) -> dict[str, Any]:
    requested = sorted(set(body.document_ids))
    if document_id <= 0 or any(item <= 0 or item == document_id for item in requested):
        raise HTTPException(status_code=400, detail="Choose different positive document IDs.")
    requested_json = json.dumps(requested)
    with get_triage_session() as session:
        inserted_batch = session.execute(
            sqlite_insert(RelationshipDismissalBatch)
            .values(
                id=body.operation_id,
                document_id=document_id,
                scope=body.scope,
                requested_json=requested_json,
                added_json="[]",
                undone=0,
            )
            .on_conflict_do_nothing(index_elements=["id"])
            .returning(RelationshipDismissalBatch.id)
        ).scalar_one_or_none()
        batch = session.get(RelationshipDismissalBatch, body.operation_id)
        if inserted_batch is None:
            if (
                batch.document_id != document_id
                or batch.scope != body.scope
                or batch.requested_json != requested_json
            ):
                raise HTTPException(status_code=409, detail="Dismissal operation ID already used.")
            return _batch_result(batch)
        legacy_model = (
            DismissedPaymentEvidenceSuggestion
            if body.scope == "payment"
            else DismissedRelationshipSuggestion
        )
        added = []
        for other_id in requested:
            low, high = sorted((document_id, other_id))
            if session.get(legacy_model, (low, high)):
                continue
            inserted = session.execute(
                sqlite_insert(ScopedRelationshipDismissal)
                .values(
                    document_low_id=low,
                    document_high_id=high,
                    scope=body.scope,
                    batch_id=body.operation_id,
                )
                .on_conflict_do_nothing()
                .returning(ScopedRelationshipDismissal.document_low_id)
            ).scalar_one_or_none()
            if inserted is not None:
                added.append(other_id)
        batch.added_json = json.dumps(added)
        session.commit()
        return _batch_result(batch)


@router.get("/documents/{document_id}/relationship-dismissal-batches/{operation_id}")
async def get_relationship_dismissal_batch(document_id: int, operation_id: str) -> dict[str, Any]:
    with get_triage_session() as session:
        batch = session.get(RelationshipDismissalBatch, operation_id)
        if not batch or batch.document_id != document_id:
            raise HTTPException(status_code=404, detail="Dismissal operation not found.")
        return _batch_result(batch)


@router.delete("/documents/{document_id}/relationship-dismissal-batches/{operation_id}")
async def undo_relationship_dismissal_batch(document_id: int, operation_id: str) -> dict[str, Any]:
    with get_triage_session() as session:
        batch = session.get(RelationshipDismissalBatch, operation_id)
        if not batch or batch.document_id != document_id:
            raise HTTPException(status_code=404, detail="Dismissal operation not found.")
        if not batch.undone:
            session.execute(
                delete(ScopedRelationshipDismissal).where(
                    ScopedRelationshipDismissal.batch_id == operation_id
                )
            )
            batch.undone = 1
            session.commit()
        return _batch_result(batch)


@router.get("/documents/{document_id}/relationship-dismissals")
async def get_relationship_dismissals(document_id: int) -> dict[str, Any]:
    if document_id <= 0:
        raise HTTPException(status_code=400, detail="Document ID must be positive.")
    return {
        "document_ids": sorted(_dismissed_relationship_ids(document_id)),
        "related_only_document_ids": sorted(
            _scoped_dismissed_relationship_ids(document_id, "related")
        ),
        "payment_document_ids": sorted(
            _dismissed_relationship_ids(document_id, DismissedPaymentEvidenceSuggestion)
            | _scoped_dismissed_relationship_ids(document_id, "payment")
        ),
    }


@router.put("/documents/{document_id}/relationship-dismissals/{other_id}")
async def dismiss_relationship_suggestion(
    document_id: int, other_id: int, scope: Literal["related", "payment"] = "related"
) -> dict[str, Any]:
    if min(document_id, other_id) <= 0 or document_id == other_id:
        raise HTTPException(status_code=400, detail="Choose two different positive document IDs.")
    low, high = sorted((document_id, other_id))
    model = (
        DismissedPaymentEvidenceSuggestion
        if scope == "payment"
        else DismissedRelationshipSuggestion
    )
    with get_triage_session() as session:
        session.execute(
            sqlite_insert(model)
            .values(document_low_id=low, document_high_id=high)
            .on_conflict_do_nothing()
        )
        session.commit()
    return {"dismissed": True}


@router.delete("/documents/{document_id}/relationship-dismissals/{other_id}")
async def restore_relationship_suggestion(
    document_id: int,
    other_id: int,
    scope: Literal["related", "related_only", "payment"] = "related",
) -> dict[str, Any]:
    if min(document_id, other_id) <= 0 or document_id == other_id:
        raise HTTPException(status_code=400, detail="Choose two different positive document IDs.")
    low, high = sorted((document_id, other_id))
    model = (
        DismissedPaymentEvidenceSuggestion
        if scope == "payment"
        else DismissedRelationshipSuggestion
    )
    with get_triage_session() as session:
        if scope != "related_only":
            session.execute(
                delete(model).where(
                    model.document_low_id == low,
                    model.document_high_id == high,
                )
            )
        session.execute(
            delete(ScopedRelationshipDismissal).where(
                ScopedRelationshipDismissal.document_low_id == low,
                ScopedRelationshipDismissal.document_high_id == high,
                ScopedRelationshipDismissal.scope
                == ("payment" if scope == "payment" else "related"),
            )
        )
        session.commit()
    return {"dismissed": False}


@router.get("/documents/{document_id}/relationship-search-options")
async def relationship_search_options(request: Request, document_id: int) -> dict[str, Any]:
    from doc_intelligence_hub.api.routers.document_sources import _database

    client = make_paperless_client(request, timeout=20.0)
    try:
        taxonomies = await _load_taxonomies(client)
        database = _database(request)
        try:
            series = database.list_series()
        finally:
            database.close()
        return {
            "correspondents": taxonomies["correspondents"],
            "document_types": taxonomies["document_types"],
            "series": [
                {"id": item.id, "name": item.name, "correspondent_id": item.source_correspondent_id}
                for item in series
            ],
        }
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/relationship-candidates")
async def get_intake_relationship_candidates(
    request: Request,
    document_id: int,
    q: str | None = None,
    limit: int = 12,
    search: bool = False,
    correspondent: str | None = None,
    document_type: str | None = None,
    correspondent_id: Annotated[int | None, Query(gt=0)] = None,
    document_type_id: Annotated[int | None, Query(gt=0)] = None,
    series_id: str | None = None,
    amount: Annotated[Decimal | None, Query(ge=0)] = None,
    created_after: date | None = None,
    created_before: date | None = None,
    stage: Literal["all", "quick", "references"] = "all",
    purpose: Literal["related", "payment", "invoice"] = "related",
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=20.0)
    bounded_limit = max(1, min(limit, 25))
    scan_truncated = False
    medical_categories_unavailable = False
    medical_records_unavailable = False
    ocr_account_unavailable = False
    ocr_account_hint: dict[str, str] | None = None
    ocr_account_series_ids: set[str] = set()
    started = time.monotonic()
    try:
        try:
            current, taxonomies = await _await_relationship_check(
                request,
                asyncio.gather(client.get_document(document_id), _load_taxonomies(client)),
            )
            current_relationship_metadata = _relationship_metadata(current, taxonomies)
            if created_after and created_before and created_after > created_before:
                raise HTTPException(
                    status_code=400, detail="Start date must not be after end date."
                )
            medical_categories: dict[int, str | None] = {}
            medical_current_role = medical_role(current_relationship_metadata)
            query = (q or "").strip()
            logger.info(
                "Relationship lookup metadata stage=%s duration_ms=%d",
                stage,
                (time.monotonic() - started) * 1000,
            )
            direct_id = None
            if query.isdecimal() and not search:
                direct_id = int(query)
            elif query.startswith(("http://", "https://")):
                parsed = urlsplit(query)
                settings = request.app.state.hub_settings
                allowed_origins = {
                    (urlsplit(value).scheme, urlsplit(value).netloc)
                    for value in (settings.paperless_browser_url, settings.paperless_url)
                    if value
                }
                match = re.search(r"/documents/(\d+)(?:/details)?/?$", parsed.path)
                if (parsed.scheme, parsed.netloc) not in allowed_origins or not match:
                    raise HTTPException(
                        status_code=400,
                        detail="Enter a document URL from the configured Paperless instance.",
                    )
                direct_id = int(match.group(1))
            if direct_id is not None:
                if direct_id <= 0:
                    raise HTTPException(status_code=400, detail="Document ID must be positive.")
                documents = [
                    await _await_relationship_check(request, client.get_document(direct_id))
                ]
                reference_matches: dict[int, list[str]] = {}
            elif search:
                scope: dict[str, Any] = {}
                if correspondent_id is not None:
                    scope["correspondent_id"] = correspondent_id
                if document_type_id is not None:
                    scope["document_type_id"] = document_type_id
                if created_after is not None:
                    scope["created_after"] = created_after.isoformat()
                if created_before is not None:
                    scope["created_before"] = created_before.isoformat()
                scopes = [scope]
                if series_id:
                    from doc_intelligence_hub.api.routers.document_sources import _database

                    database = _database(request)
                    try:
                        series = database.get_series(series_id)
                    finally:
                        database.close()
                    if series is None:
                        raise HTTPException(status_code=404, detail="Series not found.")
                    scopes = [
                        {**scope, "document_ids": series.document_ids[start : start + 200]}
                        for start in range(0, len(series.document_ids), 200)
                    ]

                async def find_document_by_id(value: int) -> list[dict]:
                    try:
                        return [await client.get_document(value)]
                    except httpx.HTTPStatusError as exc:
                        if exc.response.status_code == 404:
                            return []
                        raise

                amount_fields = [
                    field
                    for field in taxonomies["custom_fields"]
                    if str(field.get("name") or "").strip().casefold() == "document amount"
                    and field.get("data_type") == "monetary"
                    and isinstance(field.get("id"), int)
                ]
                amount_query = None
                if amount is not None and len(amount_fields) == 1:
                    field_id = amount_fields[0]["id"]
                    amount_query = [
                        "OR",
                        [
                            [field_id, "exact", str(amount)],
                            [field_id, "isnull", True],
                            [field_id, "exists", False],
                        ],
                    ]
                semaphore = asyncio.Semaphore(8)

                async def scoped_search(**kwargs: Any) -> list[dict]:
                    async with semaphore:
                        return await client.list_documents(**kwargs)

                amount_scope = {"custom_field_query": amount_query} if amount_query else {}
                searches = [
                    scoped_search(query=query or None, limit=201, **batch_scope, **amount_scope)
                    for batch_scope in scopes
                ]
                conditions = []
                if query:
                    for field in taxonomies["custom_fields"]:
                        field_id, field_type = field.get("id"), field.get("data_type")
                        if not isinstance(field_id, int):
                            continue
                        if field_type in {"string", "longtext", "url", "monetary"}:
                            conditions.append([field_id, "icontains", query])
                        elif field_type == "integer" and query.isdecimal():
                            conditions.append([field_id, "exact", int(query)])
                        elif field_type == "float" and re.fullmatch(r"-?\d+(?:\.\d+)?", query):
                            conditions.append([field_id, "exact", query])
                        elif field_type == "date":
                            try:
                                parsed_date = date.fromisoformat(query)
                            except ValueError:
                                continue
                            conditions.append([field_id, "exact", parsed_date.isoformat()])
                    field_batch_size = 17 if amount_query else 20
                    for start in range(0, len(conditions), field_batch_size):
                        field_query = ["OR", conditions[start : start + field_batch_size]]
                        searches.extend(
                            scoped_search(
                                custom_field_query=(
                                    ["AND", [field_query, amount_query]]
                                    if amount_query
                                    else field_query
                                ),
                                limit=201,
                                **batch_scope,
                            )
                            for batch_scope in scopes
                        )
                    if query.isdecimal() and int(query) > 0:
                        searches.append(find_document_by_id(int(query)))
                batches = await _await_relationship_check(request, asyncio.gather(*searches))
                scan_truncated = any(len(batch) > 200 for batch in batches)
                documents = list(
                    {
                        document["id"]: document
                        for batch in batches
                        for document in batch[:200]
                        if isinstance(document.get("id"), int)
                    }.values()
                )
                reference_matches = {}
            elif query:
                documents = await _await_relationship_check(
                    request, client.list_documents(query=query, limit=bounded_limit)
                )
                reference_matches: dict[int, list[str]] = {}
            elif stage == "quick":
                reference_matches = {}
                if isinstance(current.get("correspondent"), int):
                    documents = await _await_relationship_check(
                        request,
                        client.list_documents(correspondent_id=current["correspondent"], limit=201),
                    )
                else:
                    documents = await _await_relationship_check(
                        request,
                        client.list_documents(
                            query=str(current.get("title") or "").strip(), limit=201
                        ),
                    )
                scan_truncated = len(documents) > 200
                documents = documents[:200]
            else:
                reference_started = time.monotonic()
                current_content = await _await_relationship_check(
                    request, client.get_document_content(document_id)
                )
                reference_document_ids: set[int] = set()
                if isinstance(current_content, str) and (
                    purpose == "invoice"
                    or classify_document_role(current_relationship_metadata) == "receipt"
                ):
                    from doc_intelligence_hub.api.routers.document_sources import (
                        _database,
                        _legacy_database,
                    )

                    try:
                        legacy_db, deployment_id = _legacy_database(request)
                        try:
                            signals = legacy_db.list_external_candidates(deployment_id)
                        finally:
                            legacy_db.close()
                        account = _ocr_payment_account_hint(current_content, signals)
                        if account is not None:
                            ocr_account_hint = {
                                "name": account.account_name,
                                "last_four": account.account_last_four,
                            }
                            source_db = _database(request)
                            try:
                                try:
                                    relationship = source_db.get_external_relationship(account.id)
                                except KeyError:
                                    relationship = None
                                if relationship and relationship.resolution == "linked":
                                    ocr_account_series_ids = set(relationship.series_ids)
                                linked_series = [
                                    item
                                    for item in source_db.list_series()
                                    if item.id in ocr_account_series_ids and item.document_ids
                                ]
                            finally:
                                source_db.close()
                            for item in linked_series:
                                page = await _await_relationship_check(
                                    request,
                                    client.list_document_page(
                                        page_size=20,
                                        ordering="-created,-id",
                                        scope_params={
                                            "id__in": ",".join(
                                                str(member_id)
                                                for member_id in item.document_ids[-200:]
                                            )
                                        },
                                    ),
                                )
                                scan_truncated = (
                                    scan_truncated
                                    or bool(page.next_cursor)
                                    or len(item.document_ids) > 200
                                )
                                for related_document in page.results:
                                    related_id = related_document.get("id")
                                    if isinstance(related_id, int) and not isinstance(
                                        related_id, bool
                                    ):
                                        reference_document_ids.add(related_id)
                    except (sqlite3.Error, OSError, HTTPException):
                        logger.exception("OCR account context unavailable")
                        ocr_account_unavailable = True
                references = await _await_relationship_check(
                    request,
                    extract_explicit_references(
                        current_content if isinstance(current_content, str) else "",
                        title=str(current.get("title") or ""),
                        document_type=str(
                            current_relationship_metadata.get("document_type_name") or ""
                        ),
                    ),
                )
                logger.info(
                    "Relationship reference extraction duration_ms=%d count=%d",
                    (time.monotonic() - reference_started) * 1000,
                    len(references),
                )
                resolution_started = time.monotonic()
                resolutions = await _await_relationship_check(
                    request, resolve_references(client, references, exclude_document_id=document_id)
                )
                logger.info(
                    "Relationship reference resolution duration_ms=%d count=%d",
                    (time.monotonic() - resolution_started) * 1000,
                    len(resolutions),
                )
                reference_matches = {}
                for resolution in resolutions:
                    if resolution.status != "resolved":
                        continue
                    for related_id in resolution.document_ids:
                        reference_document_ids.add(related_id)
                        reference_matches.setdefault(related_id, []).append(
                            resolution.reference.value
                        )

                if stage == "references":
                    standard_documents = []
                elif isinstance(current.get("correspondent"), int):
                    standard_documents = await client.list_documents(
                        correspondent_id=current["correspondent"],
                        limit=201,
                    )
                else:
                    standard_documents = await client.list_documents(
                        query=str(current.get("title") or "").strip(),
                        limit=201,
                    )
                scan_truncated = scan_truncated or len(standard_documents) > 200
                standard_documents = standard_documents[:200]
                reference_documents = await _await_relationship_check(
                    request,
                    asyncio.gather(
                        *(
                            client.get_document(related_id)
                            for related_id in sorted(reference_document_ids)
                        )
                    ),
                )
                documents_by_id = {
                    int(document["id"]): document
                    for document in [*standard_documents, *reference_documents]
                    if isinstance(document.get("id"), int)
                    and not isinstance(document.get("id"), bool)
                }
                documents = list(documents_by_id.values())

            if (
                not query
                and not search
                and stage != "references"
                and purpose == "related"
                and medical_current_role
            ):
                from doc_intelligence_hub.api.routers.document_sources import _database

                try:
                    source_db = _database(request)
                    try:
                        medical_categories = {
                            source.correspondent_id: source.category
                            for source in source_db.list_sources()
                        }
                    finally:
                        source_db.close()
                except (sqlite3.Error, OSError, HTTPException):
                    logger.exception("Medical correspondent categories unavailable")
                    medical_categories_unavailable = True
                category = medical_categories.get(current.get("correspondent"))
                is_medical_bill = medical_current_role == "bill" and (
                    not category or str(category).strip().casefold() == "medical"
                )
                if medical_current_role == "eob" or is_medical_bill:
                    wanted_role = "bill" if medical_current_role == "eob" else "eob"
                    type_names = [
                        str(item["name"])
                        for item in taxonomies["document_types"]
                        if item.get("name")
                        and medical_role({"document_type_name": item["name"]}) == wanted_role
                    ]
                    if len(type_names) > 10:
                        scan_truncated = True
                    batches = await _await_relationship_check(
                        request,
                        asyncio.gather(
                            *(
                                client.list_documents(document_type=name, limit=201)
                                for name in type_names[:10]
                            )
                        ),
                    )
                    scan_truncated = scan_truncated or any(len(batch) > 200 for batch in batches)
                    combined = {
                        item["id"]: item for item in documents if isinstance(item.get("id"), int)
                    }
                    for type_name, batch in zip(type_names[:10], batches, strict=True):
                        for item in batch[:200]:
                            actual_type = _relationship_metadata(item, taxonomies).get(
                                "document_type_name"
                            )
                            if str(actual_type or "").casefold() != type_name.casefold():
                                continue
                            item_category = medical_categories.get(item.get("correspondent"))
                            if (
                                wanted_role == "bill"
                                and item_category
                                and str(item_category).strip().casefold() != "medical"
                            ):
                                continue
                            if isinstance(item.get("id"), int):
                                combined[item["id"]] = item
                    documents = list(combined.values())
                else:
                    medical_current_role = None
        except HTTPException:
            raise
        except Exception as exc:
            logger.exception("Relationship candidate discovery failed")
            _raise_paperless_error(exc, "finding related documents")

        # purpose=invoice: the operator said this document is proof (or notice) of a payment,
        # whatever its title or type, so only existing payment links hide a candidate.
        for_invoice = purpose == "invoice"
        linked_ids = {
            relationship["target_document_id"]
            if relationship["source_document_id"] == document_id
            else relationship["source_document_id"]
            for relationship in list_document_relationships(document_id)
            if not for_invoice or evidence_status(relationship["reason_codes"])
        }
        dismissed_ids = (
            _dismissed_relationship_ids(
                document_id,
                DismissedPaymentEvidenceSuggestion
                if for_invoice
                else DismissedRelationshipSuggestion,
            )
            if not query and not search
            else set()
        )
        if not query and not search:
            if purpose == "related":
                dismissed_ids |= _scoped_dismissed_relationship_ids(document_id, "related")
            elif for_invoice:
                dismissed_ids |= _scoped_dismissed_relationship_ids(document_id, "payment")
        pay_actions: dict[int, list[dict[str, Any]]] = {}
        pay_actions_unavailable = False
        if for_invoice:
            try:
                init_db()
                action_session = get_session()
                try:
                    pay_actions = {
                        key: [pay_action_summary(action) for action in actions]
                        for key, actions in pay_actions_by_document(
                            action_session,
                            {item["id"] for item in documents if isinstance(item.get("id"), int)},
                        ).items()
                    }
                finally:
                    action_session.close()
            except (SQLAlchemyError, OSError):
                logger.exception("Payment actions unavailable for invoice suggestions")
                pay_actions_unavailable = True
        recorded_coverage: dict[int, dict] = {}
        payment_coverage_unavailable = False
        if not query and not search:
            try:
                recorded_coverage = _recorded_coverage_by_document(
                    {document_id}
                    | {item["id"] for item in documents if isinstance(item.get("id"), int)}
                )
            except (SQLAlchemyError, OSError):
                logger.exception("Recorded payment coverage unavailable for relationship ranking")
                payment_coverage_unavailable = True
        base_current_metadata = current_relationship_metadata
        series_by_document: dict[int, list[Any]] = {}
        series_ranking_unavailable = False
        if not query and not search and purpose == "related":
            from doc_intelligence_hub.api.routers.document_sources import _database

            try:
                source_db = _database(request)
                try:
                    for series in source_db.list_series():
                        for member_id in series.document_ids:
                            series_by_document.setdefault(member_id, []).append(series)
                finally:
                    source_db.close()
            except (sqlite3.Error, OSError, HTTPException):
                logger.exception("Series context unavailable for relationship ranking")
                series_ranking_unavailable = True
        medical_records: dict[tuple[int, str], dict[str, Any]] = {}
        if (
            medical_current_role
            and not query
            and not search
            and stage != "references"
            and purpose == "related"
        ):
            try:
                medical_records = load_medical_records(
                    {document_id}
                    | {item["id"] for item in documents if isinstance(item.get("id"), int)}
                )
            except (SQLAlchemyError, OSError, ValueError):
                logger.exception("Extracted medical records unavailable")
                medical_records_unavailable = True

        def medical_metadata(metadata: dict[str, Any], doc_id: int, role: str) -> dict[str, Any]:
            merged = dict(metadata)
            for key, value in medical_records.get((doc_id, role), {}).items():
                if merged.get(key) in (None, "", []):
                    merged[key] = value
            return merged

        candidates = []
        eligible_payment_ids: set[int] = set()
        current_payload = _relationship_document_payload(current, taxonomies)
        for document in documents:
            candidate_id = document.get("id")
            if (
                isinstance(candidate_id, bool)
                or not isinstance(candidate_id, int)
                or candidate_id == document_id
                or candidate_id in linked_ids
                or candidate_id in dismissed_ids
            ):
                continue
            current_metadata = dict(base_current_metadata)
            candidate_metadata = _relationship_metadata(document, taxonomies)
            candidate_payload = _relationship_document_payload(
                document, taxonomies, metadata=candidate_metadata
            )
            current_currency = str(current_payload.get("currency") or "").strip().upper()
            candidate_currency = str(candidate_payload.get("currency") or "").strip().upper()
            currency_conflict = bool(
                current_currency and candidate_currency and current_currency != candidate_currency
            )
            medical_score = None
            candidate_role = medical_role(candidate_metadata)
            current_role = "receipt" if for_invoice else classify_document_role(current_metadata)
            candidate_document_role = classify_document_role(candidate_metadata)
            invoice_like = False
            if for_invoice:
                if candidate_document_role == "received_check":
                    continue
                invoice_like = candidate_id in pay_actions or (
                    candidate_document_role != "receipt"
                    and (
                        candidate_document_role == "invoice"
                        or bool(
                            re.search(
                                r"\b(invoice|bill|statement)s?\b",
                                f"{candidate_metadata.get('title') or ''} "
                                f"{candidate_metadata.get('document_type_name') or ''}",
                                re.I,
                            )
                        )
                    )
                )
                # A manual pick is the operator's call; suggestions need a sign it is a bill.
                if not query and not search:
                    suggested_invoice = invoice_like or (
                        candidate_document_role != "receipt"
                        and (
                            bool(reference_matches.get(candidate_id))
                            or (
                                current.get("correspondent") is not None
                                and current.get("correspondent") == document.get("correspondent")
                                and _relationship_amount(
                                    current_relationship_metadata.get("amount")
                                )
                                is not None
                                and _relationship_amount(candidate_metadata.get("amount"))
                                == _relationship_amount(current_relationship_metadata.get("amount"))
                            )
                        )
                    )
                    if not suggested_invoice:
                        continue
                candidate_document_role = "invoice"
            payment_pair = {current_role, candidate_document_role} == {"invoice", "receipt"}
            current_statement = bool(
                re.search(
                    r"\bstatements?\b",
                    f"{current_metadata.get('title') or ''} {current_metadata.get('document_type_name') or ''}",
                    re.I,
                )
            )
            candidate_statement = bool(
                re.search(
                    r"\bstatements?\b",
                    f"{candidate_metadata.get('title') or ''} {candidate_metadata.get('document_type_name') or ''}",
                    re.I,
                )
            )
            receipt_statement = (current_role == "receipt" and candidate_statement) or (
                candidate_document_role == "receipt" and current_statement
            )
            candidate_category = medical_categories.get(document.get("correspondent"))
            if (
                medical_current_role
                and {medical_current_role, candidate_role} == {"eob", "bill"}
                and not query
                and not search
                and stage != "references"
                and purpose == "related"
                and (
                    candidate_role != "bill"
                    or not candidate_category
                    or str(candidate_category).strip().casefold() == "medical"
                )
            ):
                current_medical = medical_metadata(
                    current_metadata, document_id, medical_current_role
                )
                candidate_medical = medical_metadata(
                    candidate_metadata, candidate_id, candidate_role
                )
                eob, bill = (
                    (current_medical, candidate_medical)
                    if medical_current_role == "eob"
                    else (candidate_medical, current_medical)
                )
                medical_score = medical_pair_score(eob, bill)
            candidate_type_name = str(candidate_metadata.get("document_type_name") or "").strip()
            is_paid_check = candidate_type_name.casefold() == "check - paid"
            is_received_check = candidate_type_name.casefold() == "check - received"
            if purpose == "payment" and is_received_check:
                continue
            is_numeric_id_match = query.isdecimal() and candidate_id == int(query)
            if search and direct_id is None and not is_numeric_id_match:
                candidate_correspondent = str(candidate_metadata.get("correspondent") or "")
                candidate_type = str(candidate_metadata.get("document_type_name") or "")
                if (
                    correspondent
                    and candidate_correspondent
                    and (correspondent.casefold() not in candidate_correspondent.casefold())
                ):
                    continue
                if (
                    document_type
                    and candidate_type
                    and (document_type.casefold() not in candidate_type.casefold())
                ):
                    continue
                candidate_amount = _relationship_amount(candidate_metadata.get("amount"))
                if (
                    amount is not None
                    and candidate_amount is not None
                    and candidate_amount != amount
                ):
                    continue
                candidate_date = candidate_metadata.get("document_date")
                if created_after and candidate_date:
                    try:
                        if date.fromisoformat(str(candidate_date)[:10]) < created_after:
                            continue
                    except ValueError:
                        pass
                if created_before and candidate_date:
                    try:
                        if date.fromisoformat(str(candidate_date)[:10]) > created_before:
                            continue
                    except ValueError:
                        pass
            matched_references = reference_matches.get(candidate_id, [])
            if matched_references:
                current_metadata["explicit_references"] = matched_references
                candidate_metadata["explicit_references"] = matched_references
            proposal = classify_related_notice(
                document_id,
                current_metadata,
                candidate_id,
                candidate_metadata,
            )
            if proposal:
                recommendation = proposal.to_dict()
            else:
                same_correspondent = current.get("correspondent") is not None and current.get(
                    "correspondent"
                ) == document.get("correspondent")
                same_type = current.get("document_type") is not None and current.get(
                    "document_type"
                ) == document.get("document_type")
                recommendation = {
                    "source_document_id": document_id,
                    "target_document_id": candidate_id,
                    "relationship_type": (
                        "same_sequence" if same_correspondent and same_type else "supports"
                    ),
                    "confidence": (
                        0.68
                        if matched_references
                        else 0.58
                        if same_correspondent and same_type
                        else 0.35
                    ),
                    "reason_codes": [
                        reason
                        for matched, reason in (
                            (bool(matched_references), "explicit_reference_match"),
                            (same_correspondent, "correspondent_match"),
                            (same_type, "document_type_match"),
                            (bool(query), "search_match"),
                        )
                        if matched
                    ],
                    "priority_adjustment": 0,
                    "priority_explanation": "No relationship priority adjustment",
                    "auto_create": False,
                }
            if medical_score is not None:
                recommendation["relationship_type"] = "supports"
                recommendation["source_document_id"] = (
                    document_id if medical_current_role == "eob" else candidate_id
                )
                recommendation["target_document_id"] = (
                    candidate_id if medical_current_role == "eob" else document_id
                )
                recommendation["auto_create"] = False
                recommendation["priority_adjustment"] = 0
                recommendation["priority_explanation"] = "No relationship priority adjustment"
                recommendation["reason_codes"].append(
                    "possible_medical_bill" if medical_current_role == "eob" else "possible_eob"
                )
            if payment_pair:
                receipt_id = document_id if current_role == "receipt" else candidate_id
                invoice_id = document_id if current_role == "invoice" else candidate_id
                recommendation["relationship_type"] = "supports"
                recommendation["source_document_id"] = receipt_id
                recommendation["target_document_id"] = invoice_id
                recommendation["auto_create"] = False
                if "possible_payment_receipt" not in recommendation["reason_codes"]:
                    recommendation["reason_codes"].append("possible_payment_receipt")
                if (
                    current.get("correspondent") is not None
                    and current.get("correspondent") == document.get("correspondent")
                    and "correspondent_match" not in recommendation["reason_codes"]
                ):
                    recommendation["reason_codes"].append("correspondent_match")
            reference_amount = (
                amount
                if search
                else _relationship_amount(current_relationship_metadata.get("amount"))
            )
            candidate_amount = _relationship_amount(candidate_metadata.get("amount"))
            if (
                not currency_conflict
                and reference_amount is not None
                and candidate_amount == reference_amount
            ):
                recommendation["reason_codes"].append("amount_match")
            current_amount = _relationship_amount(current_metadata.get("amount"))
            if (
                payment_pair
                and not currency_conflict
                and not query
                and not search
                and current_amount != candidate_amount
                and _relationship_amounts_close(current_amount, candidate_amount)
                and "amount_close" not in recommendation["reason_codes"]
            ):
                recommendation["reason_codes"].append("amount_close")
            if query.isdecimal() and is_paid_check:
                check_field_ids = {
                    field["id"]
                    for field in taxonomies["custom_fields"]
                    if re.sub(r"[^a-z]", "", str(field.get("name") or "").lower())
                    in {"checknumber", "chequenumber"}
                    and isinstance(field.get("id"), int)
                }
                check_field_match = any(
                    item.get("field") in check_field_ids
                    and str(item.get("value") or "").strip() == query
                    for item in document.get("custom_fields") or []
                    if isinstance(item, dict)
                )
                title_match = re.search(
                    rf"\b(?:check|cheque)\s*(?:number|no\.?|#)?\s*{re.escape(query)}\b",
                    str(document.get("title") or ""),
                    re.IGNORECASE,
                )
                if check_field_match or title_match:
                    recommendation["relationship_type"] = "supports"
                    recommendation["source_document_id"] = candidate_id
                    recommendation["target_document_id"] = document_id
                    recommendation["reason_codes"].append("check_number_match")
            reference_date = created_after or current_relationship_metadata.get("document_date")
            candidate_date = candidate_metadata.get("document_date")
            if reference_date and candidate_date:
                try:
                    if date.fromisoformat(str(candidate_date)[:10]) >= date.fromisoformat(
                        str(reference_date)[:10]
                    ):
                        recommendation["reason_codes"].append("on_or_after_document_date")
                except ValueError:
                    pass
            possible_receipt = payment_pair
            type_rank = 0
            if currency_conflict:
                recommendation["reason_codes"] = [
                    reason for reason in recommendation["reason_codes"] if reason != "amount_close"
                ]
                recommendation["reason_codes"].append("currency_mismatch")
                type_rank -= 2
            if ocr_account_series_ids and any(
                item.id in ocr_account_series_ids
                for item in series_by_document.get(candidate_id, [])
            ):
                type_rank += 1
                recommendation["reason_codes"].append("ocr_payment_account_series_match")
            if receipt_statement:
                type_rank += 1
                recommendation["reason_codes"].append("possible_receipt_statement")
                if purpose == "payment" and candidate_document_role == "receipt":
                    recommendation["relationship_type"] = "supports"
                    recommendation["source_document_id"] = candidate_id
                    recommendation["target_document_id"] = document_id
                    recommendation["auto_create"] = False
                    if "possible_payment_receipt" not in recommendation["reason_codes"]:
                        recommendation["reason_codes"].append("possible_payment_receipt")
            if current_role == "receipt" and candidate_document_role != "receipt":
                related_series = series_by_document.get(candidate_id, [])
            elif candidate_document_role == "receipt" and current_role != "receipt":
                related_series = series_by_document.get(document_id, [])
            else:
                related_series = []
            if (
                len(related_series) == 1
                and related_series[0].expected_payment_mode == "not_applicable"
            ):
                type_rank -= 2
                recommendation["reason_codes"].append("series_payment_not_applicable")
            if current_role == candidate_document_role == "receipt":
                type_rank -= 1
                recommendation["reason_codes"].append("both_documents_are_receipts")
            current_date = _relationship_date(current_relationship_metadata.get("document_date"))
            related_date = _relationship_date(candidate_metadata.get("document_date"))
            if payment_pair or receipt_statement:
                receipt_is_current = current_role == "receipt"
                bill_metadata = candidate_metadata if receipt_is_current else current_metadata
                bill_date = related_date if receipt_is_current else current_date
                receipt_date = current_date if receipt_is_current else related_date
                bill_amount = candidate_amount if receipt_is_current else current_amount
                receipt_amount = current_amount if receipt_is_current else candidate_amount
                bill_id = candidate_id if receipt_is_current else document_id
                receipt_currency = current_currency if receipt_is_current else candidate_currency
                due_date = _relationship_date(bill_metadata.get("document_due_date"))
                if bill_date and receipt_date:
                    days_after = (receipt_date - bill_date).days
                    if 0 <= days_after <= 90:
                        type_rank += 1
                        recommendation["reason_codes"].append("receipt_after_document_date")
                    elif days_after < 0:
                        recommendation["reason_codes"].append("receipt_before_document_date")
                if (
                    due_date
                    and receipt_date
                    and (not bill_date or (due_date >= bill_date and receipt_date >= bill_date))
                    and abs((receipt_date - due_date).days) <= 7
                ):
                    type_rank += 1
                    recommendation["reason_codes"].append("receipt_near_due_date")
                if (
                    not currency_conflict
                    and bill_amount is not None
                    and receipt_amount is not None
                    and Decimal(0) < receipt_amount < bill_amount
                    and not _relationship_amounts_close(receipt_amount, bill_amount)
                ):
                    type_rank += 0.5
                    recommendation["reason_codes"].append("possible_partial_payment")
                coverage = recorded_coverage.get(bill_id)
                if (
                    coverage
                    and receipt_amount is not None
                    and bill_amount == Decimal(str(coverage["expected_amount"]))
                    and receipt_currency
                    and receipt_currency == str(coverage["currency"]).upper()
                ):
                    remaining = Decimal(str(coverage["expected_amount"])) - Decimal(
                        str(coverage["recorded_amount"])
                    )
                    if remaining > 0 and receipt_amount == remaining:
                        type_rank += 1
                        recommendation["reason_codes"].append("matches_recorded_payment_remainder")
            if is_paid_check and current_role not in {
                "receipt",
                "received_check",
            }:
                recommendation["relationship_type"] = "supports"
                recommendation["source_document_id"] = candidate_id
                recommendation["target_document_id"] = document_id
                recommendation["auto_create"] = False
                recommendation["reason_codes"].append("possible_paid_check")
                if current.get("correspondent") is not None and current.get(
                    "correspondent"
                ) == document.get("correspondent"):
                    recommendation["reason_codes"].append("paid_check_correspondent_match")
            payment_candidate = recommendation["relationship_type"] == "supports" and any(
                reason in recommendation["reason_codes"]
                for reason in (
                    "payment_evidence",
                    "possible_payment_receipt",
                    "possible_paid_check",
                    "check_number_match",
                )
            )
            payment_rank = None
            if payment_candidate or receipt_statement:
                if current_role == "receipt" and (payment_pair or receipt_statement):
                    invoice_date, receipt_date = related_date, current_date
                else:
                    invoice_date, receipt_date = current_date, related_date
                payment_rank, payment_eligible = _payment_suggestion_rank(
                    recommendation["reason_codes"], invoice_date, receipt_date
                )
                if "payment_date_far_before_invoice" in recommendation["reason_codes"]:
                    recommendation["confidence"] = min(recommendation["confidence"], 0.39)
                elif "payment_date_before_invoice_over_30_days" in recommendation["reason_codes"]:
                    recommendation["confidence"] = min(recommendation["confidence"], 0.59)
                payment_rank += (
                    6 * int("receipt_near_due_date" in recommendation["reason_codes"])
                    + 4 * int("possible_partial_payment" in recommendation["reason_codes"])
                    + 8
                    * int("matches_recorded_payment_remainder" in recommendation["reason_codes"])
                )
            else:
                payment_eligible = False
            if (
                (payment_candidate or receipt_statement)
                and not payment_eligible
                and not query
                and not search
            ):
                continue
            if payment_eligible and (
                for_invoice or not payment_pair or candidate_document_role == "receipt"
            ):
                eligible_payment_ids.add(candidate_id)
            candidates.append(
                {
                    **({"pay_actions": pay_actions.get(candidate_id, [])} if for_invoice else {}),
                    "document": candidate_payload,
                    "suggested": not bool(query),
                    "recommendation": recommendation,
                    "payment_evidence_rank": payment_rank,
                    "medical_match": medical_score,
                    "related_evidence_rank": (
                        type_rank
                        + int("amount_match" in recommendation["reason_codes"])
                        + int(possible_receipt)
                        + int("amount_close" in recommendation["reason_codes"])
                        + int("correspondent_match" in recommendation["reason_codes"])
                        + (1 + medical_score["score"] / 100 if medical_score else 0)
                        + 3 * int("check_number_match" in recommendation["reason_codes"])
                        + 3
                        * int(
                            any(
                                reason in recommendation["reason_codes"]
                                for reason in (
                                    "explicit_reference_match",
                                    "invoice_number_match",
                                    "claim_number_match",
                                    "title_reference_match",
                                )
                            )
                        )
                        - 6
                        * int(
                            "payment_date_before_invoice_over_30_days"
                            in recommendation["reason_codes"]
                        )
                        - 12
                        * int("payment_date_far_before_invoice" in recommendation["reason_codes"])
                    ),
                    "related_date_distance": (
                        abs((related_date - current_date).days)
                        if current_date and related_date
                        else None
                    ),
                }
            )

        if not query and not search:
            bill_role = classify_document_role(base_current_metadata)
            bill_is_statement = bool(
                re.search(
                    r"\bstatements?\b",
                    f"{base_current_metadata.get('title') or ''} "
                    f"{base_current_metadata.get('document_type_name') or ''}",
                    re.I,
                )
            )
            bill_amount = _relationship_amount(base_current_metadata.get("amount"))
            bill_date = _relationship_date(base_current_metadata.get("document_date"))
            bill_currency = str(current_payload.get("currency") or "").strip().upper()
            correspondent_id = current.get("correspondent")
            source_documents = {item.get("id"): item for item in documents}
            target_amount = bill_amount
            coverage = recorded_coverage.get(document_id)
            if (
                coverage
                and bill_amount == Decimal(str(coverage["expected_amount"]))
                and bill_currency == str(coverage["currency"]).upper()
            ):
                target_amount = bill_amount - Decimal(str(coverage["recorded_amount"]))
            if (
                (bill_role == "invoice" or bill_is_statement)
                and bill_role != "receipt"
                and bill_amount
                and target_amount
                and target_amount > 0
                and bill_date
                and bill_currency
                and correspondent_id is not None
            ):
                receipt_candidates = []
                for item in candidates:
                    doc = source_documents[item["document"]["id"]]
                    metadata = _relationship_metadata(doc, taxonomies)
                    receipt_date = _relationship_date(metadata.get("document_date"))
                    receipt_amount = _relationship_amount(metadata.get("amount"))
                    if (
                        classify_document_role(metadata) == "receipt"
                        and doc.get("correspondent") == correspondent_id
                        and str(item["document"].get("currency") or "").strip().upper()
                        == bill_currency
                        and receipt_date
                        and 0 <= (receipt_date - bill_date).days <= 90
                        and receipt_amount is not None
                        and 0 < receipt_amount < target_amount
                    ):
                        receipt_candidates.append((item, receipt_amount))
                amounts: dict[Decimal, list[dict]] = {}
                for item, receipt_amount in receipt_candidates:
                    for other in amounts.get(target_amount - receipt_amount, []):
                        for match, partner in ((item, other), (other, item)):
                            partner_ids = match.setdefault("partial_payment_partner_ids", [])
                            if len(partner_ids) < 3:
                                partner_ids.append(partner["document"]["id"])
                            reasons = match["recommendation"]["reason_codes"]
                            if "possible_combined_partial_payments" not in reasons:
                                reasons.append("possible_combined_partial_payments")
                                match["related_evidence_rank"] += 1
                                if match["payment_evidence_rank"] is not None:
                                    match["payment_evidence_rank"] += 8
                    bucket = amounts.setdefault(receipt_amount, [])
                    if len(bucket) < 3:
                        bucket.append(item)

        def candidate_order(candidate: dict[str, Any], *, payment: bool) -> tuple:
            return (
                -(candidate["payment_evidence_rank"] or 0)
                if payment
                else -candidate["related_evidence_rank"],
                -float(candidate["recommendation"]["confidence"]),
                candidate["related_date_distance"]
                if candidate["related_date_distance"] is not None
                else date.max.toordinal(),
                str(candidate["document"].get("created") or ""),
                candidate["document"]["id"],
            )

        related_candidates = sorted(
            candidates, key=lambda item: candidate_order(item, payment=False)
        )
        payment_suggestions = purpose != "related" and not query and not search
        if payment_suggestions:
            candidates = sorted(
                (item for item in candidates if item["document"]["id"] in eligible_payment_ids),
                key=lambda item: candidate_order(item, payment=True),
            )
        else:
            candidates = related_candidates
        default_amount = _relationship_amount(current_relationship_metadata.get("amount"))
        logger.info(
            "Relationship lookup complete stage=%s duration_ms=%d candidates=%d",
            stage,
            (time.monotonic() - started) * 1000,
            len(candidates),
        )
        response = {
            "candidates": candidates[:bounded_limit],
            "current_document": current_payload,
            "query": query,
            "search_defaults": {
                "correspondent": current_relationship_metadata.get("correspondent"),
                "amount": str(default_amount) if default_amount is not None else None,
                "created_after": str(current_relationship_metadata.get("document_date") or "")[:10],
            },
            "scan_truncated": scan_truncated,
            "medical_categories_unavailable": medical_categories_unavailable,
            "medical_records_unavailable": medical_records_unavailable,
            "series_ranking_unavailable": series_ranking_unavailable,
            "payment_coverage_unavailable": payment_coverage_unavailable,
            "ocr_account_unavailable": ocr_account_unavailable,
            "ocr_account_hint": ocr_account_hint,
            "results_truncated": len(candidates) > bounded_limit,
        }
        if for_invoice:
            response["pay_actions_unavailable"] = pay_actions_unavailable
        # Invoice suggestions must not replace the prefetched related-document snapshot.
        if not for_invoice and not query and not search and stage in {"quick", "references"}:
            snapshot_response = {
                **response,
                "candidates": related_candidates[:bounded_limit],
                "results_truncated": len(related_candidates) > bounded_limit,
            }
            init_triage_db()
            with get_triage_session() as session:
                insert = sqlite_insert(RelationshipSuggestionSnapshot).values(
                    document_id=document_id,
                    stage=stage,
                    document_json=json.dumps(
                        jsonable_encoder(
                            {
                                **_relationship_document_payload(current, taxonomies),
                                "amount": current_relationship_metadata.get("amount"),
                                "modified": current.get("modified"),
                            }
                        )
                    ),
                    response_json=json.dumps(jsonable_encoder(snapshot_response)),
                    fetched_at=_utcnow_naive(),
                )
                session.execute(
                    insert.on_conflict_do_update(
                        index_elements=["document_id", "stage"],
                        set_={
                            "document_json": insert.excluded.document_json,
                            "response_json": insert.excluded.response_json,
                            "fetched_at": insert.excluded.fetched_at,
                        },
                    )
                )
                session.commit()
        return response
    finally:
        await client.aclose()


class RelationshipPrefetchRequest(BaseModel):
    limit: int = Field(default=4, ge=1, le=4)


@router.get("/documents/{document_id}/duplicate-suggestions")
async def cached_duplicate_suggestions(document_id: int) -> dict[str, Any]:
    """Return the last background duplicate check without starting discovery."""
    init_triage_db()
    with get_triage_session() as session:
        snapshot = session.get(RelationshipSuggestionSnapshot, (document_id, "duplicates"))
        state = session.get(RelationshipPrefetchState, document_id)
        failed = bool(state and state.last_error and "duplicates:" in state.last_error)
        if snapshot is None:
            return {
                "matches": None,
                "fetched_at": None,
                "stale": False,
                "limited": False,
                "last_check_failed": failed,
            }
        result = json.loads(snapshot.response_json)
        return {
            "matches": result["matches"],
            "fetched_at": snapshot.fetched_at.isoformat() + "Z",
            "stale": snapshot.fetched_at < _utcnow_naive() - timedelta(hours=24),
            "limited": result["limited"],
            "last_check_failed": failed,
        }


@router.get("/mobile-triage")
async def mobile_triage_queue() -> dict[str, Any]:
    """Return stored suggestions and payment indicators without running discovery."""
    init_db()
    init_triage_db()
    db = get_session()
    try:
        actions = (
            db.query(Action)
            .filter(
                Action.status.in_(("pending", "acknowledged")),
                Action.action_ready.is_(True),
                Action.superseded_by_action_id.is_(None),
                func.upper(Action.action_type).not_in(LEGACY_FILING_ACTION_TYPES),
            )
            .order_by(Action.due_date.is_(None), Action.due_date, Action.id)
            .all()
        )
        action_data = [_serialize_action_with_siblings(db, action) for action in actions]
        evidence_obligations = {
            row[0]
            for row in (
                db.query(ObligationPaymentEdge.obligation_id)
                .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                .filter(
                    ObligationPaymentEdge.state.in_(("active", "proposed")),
                    PaymentEvidence.active.is_(True),
                    PaymentEvidence.match_state != "no_match",
                )
                .distinct()
                .all()
            )
        }
    finally:
        db.close()
    due_by_document: dict[int, str] = {}
    for action in action_data:
        if action["due_date"]:
            due_by_document.setdefault(action["document_id"], action["due_date"])
    payments = [
        action
        for action in action_data
        if (action["action_type"] or "").upper() == "PAY"
        and (
            action["obligation_id"] in evidence_obligations
            or bool((action.get("payment_tag") or {}).get("suggested"))
            or any(
                item.get("paid") or item.get("completed_actions")
                for item in action.get("related_duplicate_evidence") or []
            )
        )
    ]
    with get_triage_session() as session:
        snapshots = session.query(RelationshipSuggestionSnapshot).all()
        linked = {
            tuple(sorted((row.source_document_id, row.target_document_id)))
            for row in session.query(DocumentRelationship)
            .filter(DocumentRelationship.removed_at.is_(None))
            .all()
        }
        dismissed = {
            (row.document_low_id, row.document_high_id)
            for row in session.query(DismissedRelationshipSuggestion).all()
        }
        dismissed.update(
            (row.document_low_id, row.document_high_id)
            for row in session.query(ScopedRelationshipDismissal).filter_by(scope="related").all()
        )
        failed_prefetch = (
            session.query(RelationshipPrefetchState)
            .filter(
                RelationshipPrefetchState.last_error.isnot(None),
                or_(
                    RelationshipPrefetchState.document_id.in_(
                        [action["document_id"] for action in action_data]
                    ),
                    RelationshipPrefetchState.attempted_at >= _utcnow_naive() - timedelta(days=7),
                ),
            )
            .count()
        )
        prefetch_attempts = session.query(RelationshipPrefetchState).count()
        inbox_error = session.get(TriageSetting, "relationship_prefetch_inbox_error")
        related: dict[tuple[int, int], dict[str, Any]] = {}
        for snapshot in snapshots:
            if snapshot.stage == "duplicates":
                continue
            source = json.loads(snapshot.document_json)
            result = json.loads(snapshot.response_json)
            for candidate in result.get("candidates", []):
                other_id = candidate["document"]["id"]
                pair = tuple(sorted((snapshot.document_id, other_id)))
                if pair in linked or pair in dismissed:
                    continue
                recommendation = candidate["recommendation"]
                if recommendation["confidence"] < 0.58:
                    continue
                suggestion = {
                    "document": source,
                    "candidate": candidate,
                    "fetched_at": snapshot.fetched_at.isoformat() + "Z",
                    "stale": snapshot.fetched_at < _utcnow_naive() - timedelta(hours=24),
                    "limited": bool(
                        result.get("scan_truncated") or result.get("results_truncated")
                    ),
                    "due_date": min(
                        (
                            due_by_document[document_id]
                            for document_id in pair
                            if document_id in due_by_document
                        ),
                        default=None,
                    ),
                }
                previous = related.get(pair)
                if previous is None or (
                    suggestion["candidate"]["recommendation"]["confidence"],
                    suggestion["fetched_at"],
                ) > (
                    previous["candidate"]["recommendation"]["confidence"],
                    previous["fetched_at"],
                ):
                    related[pair] = suggestion
        for snapshot in snapshots:
            if snapshot.stage != "duplicates":
                continue
            source = json.loads(snapshot.document_json)
            result = json.loads(snapshot.response_json)
            for match in result["matches"]:
                other_id = match["document_id"]
                pair = tuple(sorted((snapshot.document_id, other_id)))
                if pair in linked or pair in dismissed:
                    continue
                existing = related.get(pair)
                if existing:
                    existing["candidate"]["duplicate_reasons"] = match["reasons"]
                    existing["limited"] = existing["limited"] or result["limited"]
                    existing["stale"] = existing["stale"] or (
                        snapshot.fetched_at < _utcnow_naive() - timedelta(hours=24)
                    )
                    continue
                related[pair] = {
                    "document": source,
                    "candidate": {
                        "document": {
                            "id": other_id,
                            "title": match["title"] or f"Document #{other_id}",
                            "created": match["document_date"],
                            "correspondent_name": match.get("correspondent_name"),
                            "document_type_name": match.get("document_type_name"),
                        },
                        "duplicate_reasons": match["reasons"],
                        "recommendation": {
                            "source_document_id": snapshot.document_id,
                            "target_document_id": other_id,
                            "relationship_type": "possible_duplicate",
                            "confidence": None,
                            "reason_codes": [],
                            "priority_adjustment": 0,
                            "priority_explanation": "",
                        },
                    },
                    "fetched_at": snapshot.fetched_at.isoformat() + "Z",
                    "stale": snapshot.fetched_at < _utcnow_naive() - timedelta(hours=24),
                    "limited": result["limited"],
                    "due_date": min(
                        (due_by_document[item] for item in pair if item in due_by_document),
                        default=None,
                    ),
                }
    return {
        "related": list(related.values()),
        "payments": payments,
        "actions": action_data,
        "prefetch_failures": failed_prefetch,
        "prefetch_attempts": prefetch_attempts,
        "inbox_prefetch_failed": bool(inbox_error and inbox_error.value),
    }


@router.post("/relationship-suggestions/prefetch")
async def prefetch_relationship_suggestions(
    request: Request, body: RelationshipPrefetchRequest
) -> dict[str, Any]:
    """Refresh Inbox and active-action suggestions without creating relationships."""
    if _relationship_prefetch_lock.locked():
        raise HTTPException(status_code=409, detail="Relationship prefetch is already running.")
    async with _relationship_prefetch_lock:
        init_db()
        db = get_session()
        try:
            rows = (
                db.query(Action.document_id, func.min(Action.due_date))
                .filter(
                    Action.status.in_(("pending", "acknowledged")),
                    Action.action_ready.is_(True),
                    Action.superseded_by_action_id.is_(None),
                    func.upper(Action.action_type).not_in(LEGACY_FILING_ACTION_TYPES),
                )
                .group_by(Action.document_id)
                .all()
            )
        finally:
            db.close()
        init_triage_db()
        with get_triage_session() as session:
            attempts = {
                row.document_id: row.attempted_at
                for row in session.query(RelationshipPrefetchState).all()
            }
        rows.sort(
            key=lambda row: (
                attempts.get(row[0]) or datetime.min,
                row[1] or date.max,
                row[0],
            )
        )
        inbox_limit = body.limit if not rows else body.limit // 2
        inbox_documents: list[int] = []
        next_cursor: str | None = None
        inbox_error = ""
        if inbox_limit:
            with get_triage_session() as session:
                cursor_setting = session.get(TriageSetting, "relationship_prefetch_inbox_cursor")
                cursor = cursor_setting.value or None if cursor_setting else None
            client = make_paperless_client(request, timeout=30.0)
            try:
                inbox_tag_id = await _resolve_inbox_tag_id(client)
                page = await client.list_document_page(
                    page_size=inbox_limit,
                    cursor=cursor,
                    scope_params={"tags__id__in": str(inbox_tag_id), "ordering": "-id"},
                )
                inbox_documents = [
                    item["id"]
                    for item in page.results
                    if isinstance(item.get("id"), int) and not isinstance(item["id"], bool)
                ]
                next_cursor = page.next_cursor
            except Exception as exc:
                logger.exception("Could not load Inbox for relationship prefetch")
                inbox_error = str(exc) or type(exc).__name__
            finally:
                await client.aclose()
            with get_triage_session() as session:
                for key, value in (
                    ("relationship_prefetch_inbox_error", inbox_error),
                    *(
                        (("relationship_prefetch_inbox_cursor", next_cursor or ""),)
                        if not inbox_error
                        else ()
                    ),
                ):
                    setting = session.get(TriageSetting, key)
                    if setting:
                        setting.value = value
                        setting.updated_at = _utcnow_naive()
                    else:
                        session.add(TriageSetting(key=key, value=value))
                session.commit()
        action_limit = body.limit - len(inbox_documents)
        document_ids = list(
            dict.fromkeys([*[row[0] for row in rows[:action_limit]], *inbox_documents])
        )
        failures = []
        for document_id in document_ids:
            errors = []
            for stage in ("quick", "references"):
                try:
                    await asyncio.wait_for(
                        get_intake_relationship_candidates(
                            request,
                            document_id,
                            q=None,
                            limit=12,
                            search=False,
                            correspondent=None,
                            document_type=None,
                            amount=None,
                            created_after=None,
                            stage=stage,
                        ),
                        timeout=25,
                    )
                except Exception as exc:
                    logger.exception(
                        "Relationship prefetch failed for document %s (%s)", document_id, stage
                    )
                    errors.append(f"{stage}: {exc}")
            try:
                with get_triage_session() as session:
                    previous_snapshot = session.get(
                        RelationshipSuggestionSnapshot, (document_id, "duplicates")
                    )
                    previous = (
                        json.loads(previous_snapshot.response_json) if previous_snapshot else {}
                    )
                    previous_fetched_at = (
                        previous_snapshot.fetched_at if previous_snapshot else None
                    )
                after_id = previous.get("next_after_id")
                duplicates = await asyncio.wait_for(
                    _check_single_document(request, document_id, limit=200, after_id=after_id),
                    timeout=15,
                )
                cycle_matches = {
                    item["document_id"]: item
                    for item in (previous.get("cycle_matches", []) if after_id else [])
                }
                cycle_matches.update({item["document_id"]: item for item in duplicates["matches"]})
                if duplicates.get("next_after_id"):
                    visible = {item["document_id"]: item for item in previous.get("matches", [])}
                    visible.update(cycle_matches)
                    duplicates["matches"] = list(visible.values())
                    duplicates["cycle_matches"] = list(cycle_matches.values())
                else:
                    duplicates["matches"] = list(cycle_matches.values())
                    duplicates["cycle_matches"] = []
                fetched_at = (
                    previous_fetched_at if after_id and previous_fetched_at else _utcnow_naive()
                )
                with get_triage_session() as session:
                    insert = sqlite_insert(RelationshipSuggestionSnapshot).values(
                        document_id=document_id,
                        stage="duplicates",
                        document_json=json.dumps(jsonable_encoder(duplicates["current_document"])),
                        response_json=json.dumps(jsonable_encoder(duplicates)),
                        fetched_at=fetched_at,
                    )
                    session.execute(
                        insert.on_conflict_do_update(
                            index_elements=["document_id", "stage"],
                            set_={
                                "document_json": insert.excluded.document_json,
                                "response_json": insert.excluded.response_json,
                                "fetched_at": insert.excluded.fetched_at,
                            },
                        )
                    )
                    session.commit()
            except Exception as exc:
                logger.exception("Duplicate prefetch failed for document %s", document_id)
                errors.append(f"duplicates: {exc}")
            with get_triage_session() as session:
                insert = sqlite_insert(RelationshipPrefetchState).values(
                    document_id=document_id,
                    attempted_at=_utcnow_naive(),
                    last_error="; ".join(errors) if errors else None,
                )
                session.execute(
                    insert.on_conflict_do_update(
                        index_elements=["document_id"],
                        set_={
                            "attempted_at": insert.excluded.attempted_at,
                            "last_error": insert.excluded.last_error,
                        },
                    )
                )
                session.commit()
            if errors:
                failures.append({"document_id": document_id, "stages": errors})
        return {
            "attempted": len(document_ids),
            "remaining": max(0, len(rows) - action_limit),
            "failures": failures,
            "inbox_error": inbox_error or None,
        }


@router.get("/documents/{document_id}/suggestions")
async def get_intake_document_suggestions(
    request: Request,
    document_id: int,
    refresh: bool = False,
    source: Literal["both", "ml", "ai"] = "both",
    if_stale: bool = False,
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            document, taxonomies = await asyncio.gather(
                client.get_document(document_id),
                _load_taxonomies(client),
            )
            suggestions, sources, cached, stale = await _suggestions_for_document(
                client,
                document,
                taxonomies,
                category_tag_id=_linked_category_tag_id(request, document.get("correspondent")),
                force=refresh,
                source=source,
                if_stale=if_stale,
            )
        except HTTPException:
            raise
        except Exception as exc:
            _raise_paperless_error(exc, "loading document suggestions")
        return {
            "suggestions": suggestions,
            "dismissed_suggestions": _dismissed_suggestion_keys(document_id),
            "suggestion_sources": sources,
            "cached": cached,
            "has_snapshot": cached or refresh,
            "stale": stale,
            "source_modified": document.get("modified"),
        }
    finally:
        await client.aclose()


@router.post("/documents/{document_id}/suggestion-dismissals")
async def change_suggestion_dismissals(
    request: Request, document_id: int, body: SuggestionDismissalChange
) -> dict[str, list[str]]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            await client.get_document(document_id)
        except Exception as exc:
            _raise_paperless_error(exc, "loading document for suggestion dismissal")
        init_db()
        with get_session() as db:
            added: list[str] = []
            if body.clear:
                db.execute(
                    delete(IntakeSuggestionDismissal).where(
                        IntakeSuggestionDismissal.document_id == document_id
                    )
                )
            if body.remove:
                db.execute(
                    delete(IntakeSuggestionDismissal).where(
                        IntakeSuggestionDismissal.document_id == document_id,
                        IntakeSuggestionDismissal.suggestion_key.in_(body.remove),
                    )
                )
            for key in body.add:
                result = db.execute(
                    sqlite_insert(IntakeSuggestionDismissal)
                    .values(
                        document_id=document_id,
                        suggestion_key=key,
                    )
                    .on_conflict_do_nothing()
                )
                if result.rowcount:
                    added.append(key)
            keys = list(
                db.scalars(
                    select(IntakeSuggestionDismissal.suggestion_key).where(
                        IntakeSuggestionDismissal.document_id == document_id
                    )
                )
            )
            db.commit()
        return {"dismissed_suggestions": keys, "added_suggestions": added}
    finally:
        await client.aclose()


@router.get("/correspondents/{correspondent_id}/common-tags")
async def correspondent_common_tags(
    request: Request,
    correspondent_id: int,
    document_id: Annotated[int, Query(gt=0)],
    document_type_id: Annotated[int | None, Query(gt=0)] = None,
) -> dict[str, Any]:
    if correspondent_id <= 0:
        raise HTTPException(status_code=422, detail="Correspondent ID must be positive")
    state = request.app.state
    if not hasattr(state, "correspondent_tag_cache"):
        state.correspondent_tag_cache = {}
        state.correspondent_tag_cache_lock = asyncio.Lock()
    async with state.correspondent_tag_cache_lock:
        cache = state.correspondent_tag_cache
        now = time.monotonic()
        entry = cache.get(correspondent_id)
        if entry is None or now - entry[0] >= _CORRESPONDENT_TAG_CACHE_SECONDS:
            client = make_paperless_client(request, timeout=30.0)
            try:
                try:
                    documents = await client.list_documents(
                        correspondent_id=correspondent_id,
                        ordering="-added",
                        limit=_CORRESPONDENT_TAG_SAMPLE_SIZE,
                    )
                except Exception as exc:
                    _raise_paperless_error(exc, "loading correspondent tag history")
            finally:
                await client.aclose()
            entry = (
                time.monotonic(),
                [
                    (doc.get("id"), doc.get("document_type"), doc.get("tags") or [])
                    for doc in documents
                ],
            )
            if len(cache) >= 128 and correspondent_id not in cache:
                del cache[min(cache, key=lambda key: cache[key][0])]
            cache[correspondent_id] = entry

    general: Counter[int] = Counter()
    same_type: Counter[int] = Counter()
    for doc_id, doc_type, tags in entry[1]:
        if doc_id == document_id:
            continue
        tag_ids = {tag for tag in tags if isinstance(tag, int) and not isinstance(tag, bool)}
        general.update(tag_ids)
        if document_type_id is not None and doc_type == document_type_id:
            same_type.update(tag_ids)
    ranked = sorted(general, key=lambda tag: (-same_type[tag], -general[tag], tag))
    return {
        "tags": [
            {"id": tag, "same_type_count": same_type[tag], "count": general[tag]} for tag in ranked
        ]
    }


@router.get("/documents/{document_id}/actions")
async def get_intake_document_actions(document_id: int) -> dict[str, Any]:
    return _action_and_quality_payload(document_id)


@router.get("/documents/{document_id}/ocr")
async def get_intake_document_ocr(request: Request, document_id: int) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            content = await client.get_document_content(document_id)
        except Exception as exc:
            _raise_paperless_error(exc, "loading OCR text")
        return {"text": content, **_action_and_quality_payload(document_id)["ocr_quality"]}
    finally:
        await client.aclose()


@router.post("/taxonomies/{kind}")
async def create_taxonomy(
    request: Request,
    kind: Literal["tag", "correspondent", "document_type", "storage_path"],
    body: TaxonomyCreateRequest,
) -> dict[str, Any]:
    global _taxonomy_cache
    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "paperless_writes_disabled",
                "message": "Paperless writes are disabled; the value was not created.",
            },
        )
    client = make_paperless_client(request)
    try:
        list_method_name, create_method_name = _TAXONOMY_METHODS[kind]
        try:
            values = await getattr(client, list_method_name)()
        except Exception as exc:
            _raise_paperless_error(exc, f"checking existing {kind} values")
        duplicate = next(
            (
                value
                for value in values
                if str(value.get("name", "")).strip().casefold() == body.name.casefold()
            ),
            None,
        )
        if duplicate:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "taxonomy_duplicate",
                    "message": f"{body.name!r} already exists.",
                    "existing": duplicate,
                },
            )
        try:
            created = await getattr(client, create_method_name)(body.name)
        except Exception as exc:
            _raise_paperless_error(exc, f"creating the {kind}")
        _taxonomy_cache = None
        return {"value": created}
    finally:
        await client.aclose()


@router.put("/documents/{document_id}")
async def save_intake_document(
    request: Request, document_id: int, body: IntakeSaveRequest, background_tasks: BackgroundTasks
) -> dict[str, Any]:
    from doc_intelligence_hub.api.arrival_payment_evidence import (
        check_payment_evidence_after_review,
        prepare_review_payment_checks,
    )

    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "paperless_writes_disabled",
                "message": "Paperless writes are disabled; no changes were saved.",
            },
        )
    client = make_paperless_client(request, timeout=30.0)
    action_db = None
    actions_to_confirm: list[Action] = []
    payment_action_ids: list[int] = []
    initiator = sanitize_initiator(body.initiated_by, fallback="owl-intake-review")
    proposed_values = _intake_patch_values(body.metadata)
    loaded_values = _intake_patch_values(body.base_metadata)
    write_fields = list(proposed_values)
    definitions: list[dict[str, Any]] = []
    try:
        try:
            current = await client.get_document(document_id)
        except Exception as exc:
            _raise_paperless_error(exc, "checking the current document revision")
        if body.metadata.custom_fields is not None:
            try:
                definitions = await client.list_custom_fields()
            except Exception as exc:
                _raise_paperless_error(exc, "validating custom field updates")
        labels = _intake_field_labels(definitions)
        current_values = _intake_document_values(current, set(proposed_values))
        replayed = current.get("modified") != body.expected_modified and is_idempotent_replay(
            current_values, proposed_values
        )
        safe_rebase = (
            body.disposition == "save"
            and bool(proposed_values)
            and proposed_values.keys() <= loaded_values.keys()
            and not build_write_conflicts(
                loaded=loaded_values,
                current=current_values,
                proposed=proposed_values,
            )
        )
        if current.get("modified") != body.expected_modified and not (replayed or safe_rebase):
            audit_paperless_write(
                logger,
                initiator=initiator,
                surface="intake-review",
                fields=write_fields,
                outcome="conflict",
            )
            raise _source_revision_conflict(
                expected_modified=body.expected_modified,
                current=current,
                loaded_values=loaded_values,
                proposed_values=proposed_values,
                labels=labels,
            )

        if body.disposition == "confirm_and_file":
            init_db()
            action_db = get_session()
            actions_to_confirm = (
                action_db.query(Action)
                .filter(
                    Action.id.in_(body.action_versions),
                    Action.document_id == document_id,
                    Action.superseded_by_action_id.is_(None),
                )
                .all()
            )
            if len(actions_to_confirm) != len(body.action_versions):
                raise HTTPException(
                    status_code=422,
                    detail={
                        "code": "invalid_action_selection",
                        "message": "One or more selected actions do not belong to this document.",
                    },
                )
            for action in actions_to_confirm:
                expected_version = body.action_versions[action.id]
                if action.version != expected_version:
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "action_version_conflict",
                            "message": f"Action {action.id} changed before confirmation.",
                            "action_id": action.id,
                            "expected_version": expected_version,
                            "current_version": action.version,
                        },
                    )

        patch: dict[str, Any] = {}
        for field in body.metadata.model_fields_set:
            value = getattr(body.metadata, field)
            if field != "custom_fields":
                patch[field] = value.isoformat() if isinstance(value, date) else value

        if body.metadata.custom_fields is not None:
            editable_definitions_by_id = {
                definition["id"]: definition
                for definition in definitions
                if isinstance(definition, dict)
                and definition.get("id")
                and _custom_field_editable(definition)
            }
            requested_ids = {item.field for item in body.metadata.custom_fields}
            disallowed = sorted(requested_ids - editable_definitions_by_id.keys())
            if disallowed:
                raise HTTPException(
                    status_code=422,
                    detail={
                        "code": "custom_field_not_editable",
                        "message": "One or more custom fields are read-only in Inbox Review.",
                        "field_ids": disallowed,
                    },
                )
            requested_by_id: dict[int, Any] = {}
            for item in body.metadata.custom_fields:
                definition = editable_definitions_by_id[item.field]
                field_id, normalized_value = _validate_custom_field_value(
                    definition, item.value, item.identifier_class, definitions
                )
                requested_by_id[field_id] = normalized_value
            merged_custom_fields = [
                {
                    "field": item["field"],
                    "value": requested_by_id.get(item["field"], item.get("value")),
                }
                for item in current.get("custom_fields") or []
                if isinstance(item, dict) and item.get("field")
            ]
            existing_ids = {item["field"] for item in merged_custom_fields}
            merged_custom_fields.extend(
                {"field": field_id, "value": value}
                for field_id, value in requested_by_id.items()
                if field_id not in existing_ids
            )
            patch["custom_fields"] = merged_custom_fields

        if body.disposition in {"file_only", "confirm_and_file"}:
            inbox_tag_id = await _resolve_inbox_tag_id(client)
            source_tags = patch.get("tags", current.get("tags") or [])
            patch["tags"] = [tag_id for tag_id in source_tags if tag_id != inbox_tag_id]
            if "tags" not in write_fields:
                write_fields.append("tags")

        try:
            effective_patch = {
                field: value
                for field, value in patch.items()
                if not values_equal(current.get(field), value)
            }
            updated_response = (
                await client.update_document(
                    document_id,
                    effective_patch,
                    expected_modified=current.get("modified"),
                )
                if effective_patch
                else current
            )
            updated = {**current, **updated_response}
            _log_saved_suggestion_selections(
                body.suggestion_selections,
                {
                    field: value
                    for field, value in effective_patch.items()
                    if values_equal(updated.get(field), value)
                },
                current,
            )
        except PaperlessRevisionConflict as exc:
            audit_paperless_write(
                logger,
                initiator=initiator,
                surface="intake-review",
                fields=write_fields,
                outcome="conflict",
            )
            raise _source_revision_conflict(
                expected_modified=current.get("modified"),
                current=exc.current_document,
                loaded_values=_intake_document_values(current, set(proposed_values)),
                proposed_values=proposed_values,
                labels=labels,
            ) from exc
        except Exception as exc:
            audit_paperless_write(
                logger,
                initiator=initiator,
                surface="intake-review",
                fields=write_fields,
                outcome="failed",
            )
            _raise_paperless_error(exc, "saving document metadata")

        reanalysis: dict[str, Any] | None = None
        warnings: list[dict[str, str]] = []
        if patch:
            try:
                taxonomies = await _load_taxonomies(client)
            except Exception as exc:
                logger.warning(
                    "Paperless write succeeded but reanalysis preparation failed: %s", exc
                )
                warnings.append(
                    {
                        "code": "reanalysis_not_scheduled",
                        "message": "Changes were saved, but automatic reanalysis could not be scheduled.",
                    }
                )
            else:
                before_source_fingerprint, _, _ = _document_analysis_inputs(current, taxonomies)
                (
                    after_source_fingerprint,
                    content_identity,
                    metadata_fields,
                ) = _document_analysis_inputs(updated, taxonomies)
                if before_source_fingerprint != after_source_fingerprint:
                    init_invalidation_db()
                    AnalysisFreshnessService().record_invalidation(
                        document_id=document_id,
                        accepted_checksum=content_identity,
                        metadata_fields=metadata_fields,
                        reason=InvalidationReason.METADATA_CHANGED,
                        triggered_by=initiator,
                    )
                    targeted_service = TargetedReanalysisService()
                    reanalysis = targeted_service.schedule(
                        document_id=document_id,
                        source_fingerprint=after_source_fingerprint,
                        source_modified=updated.get("modified"),
                        reason="metadata_changed",
                        analyzer_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
                        debounce_seconds=invalidation_settings.targeted_reanalysis_debounce_seconds,
                    )
                    spawn_debounced_reanalysis(
                        service=targeted_service,
                        document_id=document_id,
                        generation=reanalysis["generation"],
                        delay_seconds=invalidation_settings.targeted_reanalysis_debounce_seconds,
                        analyze=lambda target_id, fingerprint: _run_targeted_analysis(
                            request,
                            targeted_service,
                            target_id,
                            fingerprint,
                            force=False,
                        ),
                    )

        if body.disposition == "confirm_and_file" and action_db is not None:
            review_item_ids = [
                action.review_item_id for action in actions_to_confirm if action.review_item_id
            ]
            try:
                for action in actions_to_confirm:
                    if action.origin == "analysis_proposal":
                        action.origin = "inferred"
                    action.action_confirmed = True
                    mark_action_ready(action)
                    action.human_reviewed = True
                    action.version = (action.version or 1) + 1
                    action_db.add(
                        ActionLifecycleEvent(
                            action_id=action.id,
                            event_type="confirmed",
                            previous_status=action.status,
                            new_status=action.status,
                            action_version=action.version,
                            details={"document_id": document_id, "disposition": body.disposition},
                        )
                    )
                payment_action_ids = prepare_review_payment_checks(action_db, actions_to_confirm)
                action_db.commit()
            except Exception as exc:
                action_db.rollback()
                audit_paperless_write(
                    logger,
                    initiator=initiator,
                    surface="intake-review",
                    fields=write_fields,
                    outcome="partial_failure",
                )
                raise HTTPException(
                    status_code=500,
                    detail={
                        "code": "partial_write_failure",
                        "message": (
                            "Paperless was updated, but action confirmation failed. "
                            "Reload before retrying."
                        ),
                        "paperless_updated": True,
                        "current_modified": updated.get("modified"),
                    },
                ) from exc
            from doc_intelligence_hub.modules.triage.database import resolve_queue_item

            for item_id in review_item_ids:
                try:
                    if not resolve_queue_item(item_id, "confirm"):
                        warnings.append(
                            {
                                "code": "action_review_item_missing",
                                "message": f"Action confirmed, but review item {item_id} was not found.",
                            }
                        )
                except Exception:
                    logger.exception("Could not resolve review item %s after confirmation", item_id)
                    warnings.append(
                        {
                            "code": "action_review_resolution_failed",
                            "message": f"Action confirmed, but review item {item_id} could not be resolved.",
                        }
                    )

        if patch or replayed:
            try:
                taxonomies = await _load_taxonomies(client)
                schema = resolve_metadata_schema(
                    taxonomies["custom_fields"],
                    (MetadataFieldKey.DOCUMENT_AMOUNT, MetadataFieldKey.DOCUMENT_DUE_DATE),
                )
                if action_db is None:
                    init_db()
                    action_db = get_session()
                _refresh_document_action_metadata(
                    action_db,
                    updated,
                    {item["id"]: item["name"] for item in taxonomies["correspondents"]},
                    {item["id"]: item["name"] for item in taxonomies["tags"]},
                    {item["id"]: item["name"] for item in taxonomies["document_types"]},
                    schema,
                )
                action_db.commit()
            except Exception:
                if action_db is not None:
                    action_db.rollback()
                logger.exception("Paperless write succeeded but action metadata refresh failed")
                warnings.append(
                    {
                        "code": "action_metadata_refresh_failed",
                        "message": "Action Queue metadata could not be refreshed from Paperless.",
                    }
                )

        audit_paperless_write(
            logger,
            initiator=initiator,
            surface="intake-review",
            fields=write_fields,
            outcome="replayed" if replayed else "succeeded",
        )

        if payment_action_ids:
            background_tasks.add_task(
                check_payment_evidence_after_review, request, payment_action_ids
            )
        return {
            "document": updated,
            "disposition": body.disposition,
            "filed": body.disposition in {"file_only", "confirm_and_file"},
            "confirmed_action_ids": sorted(body.action_versions)
            if body.disposition == "confirm_and_file"
            else [],
            "reanalysis": reanalysis,
            "warnings": warnings,
            "idempotent_replay": replayed,
        }
    finally:
        if action_db is not None:
            action_db.close()
        await client.aclose()


@router.post("/documents/{document_id}/refresh")
async def refresh_intake_analysis(
    request: Request, document_id: int, expected_modified: str, refresh_suggestions: bool = True
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            current, current_taxonomies = await asyncio.gather(
                client.get_document(document_id),
                _load_taxonomies(client),
            )
        except Exception as exc:
            _raise_paperless_error(exc, "checking the document before analysis")
        if current.get("modified") != expected_modified:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "source_revision_conflict",
                    "message": "The Paperless source changed. Reload before refreshing analysis.",
                    "current_modified": current.get("modified"),
                },
            )
    finally:
        await client.aclose()

    source_fingerprint, _, _ = _document_analysis_inputs(current, current_taxonomies)
    targeted_service = TargetedReanalysisService()
    reanalysis = targeted_service.schedule(
        document_id=document_id,
        source_fingerprint=source_fingerprint,
        source_modified=current.get("modified"),
        reason="manual_reanalysis",
        analyzer_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
        debounce_seconds=0,
    )
    result = await targeted_service.run_if_current(
        document_id=document_id,
        generation=reanalysis["generation"],
        analyze=lambda target_id, fingerprint: _run_targeted_analysis(
            request,
            targeted_service,
            target_id,
            fingerprint,
            force=True,
            verify_source=False,
        ),
    )
    if result.get("status") == "failed":
        raise HTTPException(
            status_code=502,
            detail={
                "code": "analysis_failed",
                "message": "The targeted analysis failed. Metadata changes were preserved.",
            },
        )
    client = make_paperless_client(request, timeout=30.0)
    try:
        document, taxonomies = await asyncio.gather(
            client.get_document(document_id),
            _load_taxonomies(client),
        )
        content = document.get("content")
        if _needs_account_identifier_recovery(document, taxonomies["custom_fields"]):
            content = await client.get_document_content(document_id)
        if refresh_suggestions:
            suggestions, sources, _, _ = await _suggestions_for_document(
                client, document, taxonomies, force=True
            )
    finally:
        await client.aclose()
    response = {
        "result": result,
        "core": _intake_core_payload(
            request,
            document_id,
            document,
            taxonomies,
            content=content if isinstance(content, str) else None,
        ),
        "actions": _action_and_quality_payload(document_id),
    }
    if refresh_suggestions:
        response["suggestions"] = suggestions
        response["suggestion_sources"] = sources
    return response


@router.post("/reanalysis/drain")
async def drain_targeted_reanalysis(request: Request, limit: int = 25) -> dict[str, Any]:
    targeted_service = TargetedReanalysisService()
    due = targeted_service.list_due(limit=max(1, min(limit, 100)))
    results = []
    for pending in due:
        results.append(
            await targeted_service.run_if_current(
                document_id=pending["document_id"],
                generation=pending["generation"],
                analyze=lambda target_id, fingerprint: _run_targeted_analysis(
                    request,
                    targeted_service,
                    target_id,
                    fingerprint,
                    force=False,
                ),
            )
        )
    return {"processed": len(results), "results": results}


@router.post("/documents/{document_id}/actions")
async def create_user_action(
    request: Request, document_id: int, body: UserActionCreateRequest
) -> dict[str, Any]:
    client = make_paperless_client(request)
    try:
        try:
            document = await client.get_document(document_id)
            taxonomies = await _load_taxonomies(client)
            metadata = _relationship_metadata(document, taxonomies)
            document_details = _relationship_document_payload(
                document, taxonomies, metadata=metadata
            )
        except Exception as exc:
            _raise_paperless_error(exc, "loading the action source document")
    finally:
        await client.aclose()

    init_db()
    db = get_session()
    try:
        next_index = (
            db.query(func.max(Action.action_index)).filter_by(document_id=document_id).scalar()
        )
        amount = body.amount
        document_amount = _relationship_amount(metadata.get("amount"))
        has_payments = (
            db.query(Action.id)
            .filter(
                Action.document_id == document_id,
                Action.action_type == "PAY",
                Action.superseded_by_action_id.is_(None),
            )
            .first()
        )
        if body.action_type == "PAY" and "amount" not in body.model_fields_set and not has_payments:
            amount = float(document_amount) if document_amount is not None else None
        if body.action_type == "PAY" and amount is None:
            raise HTTPException(status_code=422, detail="amount is required for PAY actions")
        due_date = body.due_date
        raw_due_date = metadata.get("document_due_date")
        if (
            body.action_type == "PAY"
            and "due_date" not in body.model_fields_set
            and raw_due_date
            and not has_payments
        ):
            due_date = date.fromisoformat(str(raw_due_date)[:10])
        action = Action(
            document_id=document_id,
            document_title=document.get("title") or f"Document {document_id}",
            action_type=body.action_type,
            title=body.title,
            summary=body.summary,
            payee_or_owner=(
                body.payee_or_owner
                if "payee_or_owner" in body.model_fields_set
                else metadata.get("correspondent")
            ),
            amount=amount,
            due_date=due_date,
            reference=body.reference,
            currency=(
                body.currency
                if "currency" in body.model_fields_set
                else document_details.get("currency")
            ),
            item_type="account" if body.item_identifier else None,
            item_identifier=body.item_identifier,
            analysis_identity=(
                _action_analysis_identity(
                    {"action_type": body.action_type, "item_identifier": body.item_identifier}
                )
                if body.item_identifier
                else None
            ),
            correspondent=metadata.get("correspondent"),
            document_type=metadata.get("document_type_name"),
            tags=[
                item["name"]
                for item in taxonomies["tags"]
                if item.get("id") in (document.get("tags") or [])
            ],
            document_amount=float(document_amount) if document_amount is not None else None,
            document_due_date=date.fromisoformat(str(raw_due_date)[:10]) if raw_due_date else None,
            document_amount_overridden=True,
            document_due_date_overridden=True,
            document_date=(
                date.fromisoformat(document["created"][:10]) if document.get("created") else None
            ),
            status="pending",
            confidence=100,
            action_ready=True,
            review_state="ready",
            human_reviewed=True,
            action_index=(next_index if next_index is not None else -1) + 1,
            is_primary=next_index is None,
            origin="user",
        )
        db.add(action)
        db.flush()
        mark_human_corrections(
            action,
            {
                "action_type",
                "title",
                "amount",
                "due_date",
                "payee_or_owner",
                "reference",
                "summary",
                "item_identifier",
            }
            | (
                {"currency"}
                if action.currency is not None or "currency" in body.model_fields_set
                else set()
            ),
            classification_reviewed=True,
        )
        recalculate_action_risk(action)
        refresh_recommended_cta(action)
        if action.action_type == "PAY":
            associate_pay_action(db, action, document)
            refresh_payment_obligation(db, action)
        db.add(
            ActionLifecycleEvent(
                action_id=action.id,
                event_type="created",
                previous_status=None,
                new_status="pending",
                action_version=action.version or 1,
                details={"document_id": document_id, "origin": "user"},
            )
        )
        db.commit()
        db.refresh(action)
        return _serialize_action_with_siblings(db, action)
    finally:
        db.close()


@router.delete("/actions/{action_id}", status_code=204)
async def delete_user_action(action_id: int) -> None:
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        if action.origin != "user":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "inferred_action_cannot_be_deleted",
                    "message": "Inferred actions must be marked Not an Action to preserve audit history.",
                },
            )
        db.add(
            ActionLifecycleEvent(
                action_id=action.id,
                event_type="deleted",
                previous_status=action.status,
                new_status=None,
                action_version=action.version or 1,
                details={"document_id": action.document_id, "origin": "user"},
            )
        )
        db.delete(action)
        db.commit()
    finally:
        db.close()
