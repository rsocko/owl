from __future__ import annotations

import asyncio
import json
import logging
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request
from pydantic import BaseModel, Field, field_validator, model_validator
from pydantic_core import PydanticCustomError
from sqlalchemy import String as SAString
from sqlalchemy import func, or_, update
from sqlalchemy.orm import Session
from starlette.responses import StreamingResponse

from doc_intelligence_hub.api.document_access import (
    DOCUMENT_ACCESS_ERRORS,
    raise_document_access_error,
)
from doc_intelligence_hub.api.document_summary import build_document_summary
from doc_intelligence_hub.api.routers import get_loaded_statement_config, make_paperless_client
from doc_intelligence_hub.core.datetime_utils import serialize_utc_datetime
from doc_intelligence_hub.core.paperless import (
    MetadataDiagnosticCode,
    MetadataFieldKey,
    PaperlessMetadataResolver,
    ResolvedMetadataSchema,
    get_metadata_field_spec,
    provisioned_metadata_field_keys,
    resolve_metadata_schema,
    resolve_metadata_value,
)
from doc_intelligence_hub.modules.action_queue.action_values import (
    dismiss_action_suggestion,
    propose_action_value,
    visible_action_suggestions,
)
from doc_intelligence_hub.modules.action_queue.analyzer import OllamaAnalyzer
from doc_intelligence_hub.modules.action_queue.config import settings as action_queue_settings
from doc_intelligence_hub.modules.action_queue.database import (
    ACTIONABLE_ACTION_TYPES,
    LEGACY_FILING_ACTION_TYPES,
    Action,
    ActionFeedback,
    ActionLifecycleEvent,
    CompletionNoteProjection,
    Obligation,
    ObligationDocument,
    PaymentTagDismissal,
    PaymentTagEvidence,
    QueueConfiguration,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.lifecycle import (
    CLASSIFICATION_FIELDS,
    action_has_critical_details,
    document_action_status,
    file_action_in_paperless,
    mark_action_ready,
    mark_human_corrections,
    project_action_metadata,
    recalculate_action_risk,
    record_action_feedback,
    refresh_recommended_cta,
    route_action_to_review,
    sync_action_status,
    transition_action_status,
)
from doc_intelligence_hub.modules.action_queue.obligation_projection import (
    obligation_projection_document_ids,
    project_obligations_to_paperless,
)
from doc_intelligence_hub.modules.action_queue.obligations import (
    associate_pay_action,
    backfill_obligations,
    completion_suggestion,
    linked_document_role,
    linked_documents,
    lock_payment_coverage,
    manually_link_actions,
    manually_link_document,
    process_manual_relationship_intents,
    refresh_payment_obligation,
    replace_action_source,
    suggest_related_actions,
    sync_obligation_status,
    timeline_documents,
    unlink_document,
)
from doc_intelligence_hub.modules.action_queue.payment_tags import (
    ACTIVE_STATUSES,
    payment_tag_status,
    refresh_payment_tag,
    related_document_ids,
    related_duplicate_evidence,
    related_payment_evidence,
)
from doc_intelligence_hub.modules.action_queue.pipeline import (
    _action_analysis_identity,
    get_pipeline_progress,
    run_pipeline,
)
from doc_intelligence_hub.modules.action_queue.risk_scoring import recalculate_risk_scores
from doc_intelligence_hub.modules.statements.config import resolve_api_token
from doc_intelligence_hub.modules.triage.payment_links import (
    counted_obligations,
    distinct_payment_detail,
    other_payment_proofs,
)
from doc_intelligence_hub.modules.triage.relationships import (
    list_relationships_for_documents,
    requeue_active_relationship_projections,
)

router = APIRouter(prefix="/api/queue", tags=["action-queue"])
logger = logging.getLogger(__name__)

_INITIAL_QUEUE_SETTINGS = {
    "scan_mode": "tags",
    "monitor_tags": list(action_queue_settings.monitor_tags),
    "saved_view_id": None,
    "lookback_days": 548,
    "confidence_threshold": action_queue_settings.confidence_threshold,
    "document_limit": None,
    "rate_limit_delay": action_queue_settings.rate_limit_delay,
    "remove_source_tag_on_resolve": action_queue_settings.remove_source_tag_on_resolve,
}


async def _project_obligation_documents(
    request: Request,
    db: Session,
    document_ids: set[int],
) -> dict[str, Any]:
    if not action_queue_settings.write_to_paperless:
        return await project_obligations_to_paperless(
            db,
            None,
            document_ids=document_ids,
            write_enabled=False,
        )
    client = None
    try:
        client = make_paperless_client(request, timeout=15.0)
        return await project_obligations_to_paperless(
            db,
            client,
            document_ids=document_ids,
        )
    except Exception:
        logging.getLogger(__name__).exception("Failed to project OWL obligation to Paperless")
        targets = sorted(document_ids)
        return {
            "synced": False,
            "attempted": len(targets),
            "succeeded": 0,
            "failed": len(targets),
            "documents": targets,
            "errors": [],
            "error": "Failed to sync obligation projection to Paperless",
        }
    finally:
        if client is not None:
            await client.aclose()


def _paperless_query_diagnostics(response: httpx.Response) -> list[str]:
    """Extract Paperless's structured advanced-query validation messages."""
    try:
        payload = response.json()
    except ValueError:
        return []
    if not isinstance(payload, dict):
        return []
    query_errors = payload.get("query")
    if isinstance(query_errors, str):
        return [query_errors]
    if isinstance(query_errors, list):
        return [error for error in query_errors if isinstance(error, str)]
    return []


class QueueRunRequest(BaseModel):
    limit: int | None = Field(default=None, ge=1, le=500)
    dry_run: bool = True
    force: bool = False
    # Source overrides (for custom/ad-hoc runs)
    tag_override: str | None = Field(
        default=None, description="Comma-separated tag names to override configured defaults"
    )
    saved_view_id: int | None = Field(
        default=None, description="Paperless saved view ID to use as document source"
    )
    all_documents: bool = Field(
        default=False, description="Use all Paperless documents instead of the configured source"
    )
    document_id: int | None = Field(default=None, description="Analyze a specific document by ID")
    created_after: str | None = Field(
        default=None, description="Filter: document created after (YYYY-MM-DD)"
    )
    created_before: str | None = Field(
        default=None, description="Filter: document created before (YYYY-MM-DD)"
    )
    added_after: str | None = Field(
        default=None, description="Filter: added to Paperless after (YYYY-MM-DD)"
    )
    added_before: str | None = Field(
        default=None, description="Filter: added to Paperless before (YYYY-MM-DD)"
    )
    correspondent: str | None = Field(default=None, description="Filter by correspondent name")
    document_type: str | None = Field(default=None, description="Filter by document type name")

    @model_validator(mode="after")
    def validate_source_scope(self) -> QueueRunRequest:
        if self.all_documents and any(
            (self.document_id is not None, self.saved_view_id is not None, bool(self.tag_override))
        ):
            raise ValueError(
                "all_documents cannot be combined with document_id, saved_view_id, or tag_override"
            )
        return self


def _effective_run_limit(body: QueueRunRequest, source_settings: dict[str, Any]) -> int | None:
    if body.limit is not None:
        return body.limit
    has_explicit_scope = any(
        (
            body.all_documents,
            body.document_id is not None,
            body.saved_view_id is not None,
            bool(body.tag_override),
            bool(body.created_after),
            bool(body.created_before),
            bool(body.added_after),
            bool(body.added_before),
            bool(body.correspondent),
            bool(body.document_type),
        )
    )
    return None if has_explicit_scope else source_settings.get("document_limit")


def _configured_added_after(
    body: QueueRunRequest,
    source_settings: dict[str, Any],
) -> str | None:
    if body.added_after is not None:
        return body.added_after
    has_explicit_scope = any(
        (
            body.all_documents,
            body.document_id is not None,
            body.saved_view_id is not None,
            bool(body.tag_override),
            bool(body.created_after),
            bool(body.created_before),
            bool(body.added_before),
            bool(body.correspondent),
            bool(body.document_type),
        )
    )
    if has_explicit_scope:
        return None
    lookback_days = int(source_settings.get("lookback_days") or 548)
    return (date.today() - timedelta(days=lookback_days)).isoformat()


class ActionUpdateRequest(BaseModel):
    confirm_action: bool = False
    status: str | None = Field(
        default=None,
        pattern=r"^(completed|dismissed|pending|acknowledged|snoozed|not_an_action)$",
    )
    dry_run: bool = True
    version: int | None = Field(
        default=None,
        description="Expected version for optimistic locking (returns 409 on mismatch)",
    )
    snoozed_until: str | None = Field(
        default=None, description="ISO timestamp for snooze expiry (required when status=snoozed)"
    )
    action_type: str | None = Field(default=None, description="Corrected action type")
    title: str | None = Field(default=None, description="Editable task title")
    summary: str | None = Field(default=None, description="Editable action summary")
    due_date: date | None = Field(default=None, description="Editable due date")
    amount: float | None = Field(default=None, description="Editable amount")
    document_due_date: date | None = Field(
        default=None, description="Editable Paperless document due date"
    )
    urgency: str | None = Field(
        default=None,
        pattern=r"^(CRITICAL|HIGH|MEDIUM|LOW)$",
        description="Editable urgency",
    )
    correspondent: str | None = Field(default=None, description="Editable correspondent")
    payee_or_owner: str | None = Field(default=None, description="Editable payee or owner")
    reference: str | None = Field(default=None, description="Editable action reference")
    item_identifier: str | None = Field(default=None, min_length=1, max_length=120)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    paid_date: date | None = None
    dismiss_suggestion_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("action_type")
    @classmethod
    def _normalize_action_type(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip().upper()
        if normalized not in ACTIONABLE_ACTION_TYPES:
            raise PydanticCustomError(
                "invalid_action_type",
                "action_type must be one of: {valid_types}",
                {"valid_types": ", ".join(sorted(ACTIONABLE_ACTION_TYPES))},
            )
        return normalized

    @field_validator("title")
    @classmethod
    def _validate_title(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        if not normalized:
            raise PydanticCustomError("blank_title", "title cannot be blank")
        return normalized

    @field_validator("summary", "correspondent", "payee_or_owner", "reference")
    @classmethod
    def _normalize_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        return normalized or None

    @model_validator(mode="after")
    def _require_changes(self) -> "ActionUpdateRequest":
        mutable_fields = {
            "status",
            "snoozed_until",
            "action_type",
            "title",
            "summary",
            "due_date",
            "amount",
            "document_due_date",
            "urgency",
            "correspondent",
            "payee_or_owner",
            "reference",
            "item_identifier",
            "currency",
            "paid_date",
            "dismiss_suggestion_id",
        }
        if not (self.model_fields_set & mutable_fields):
            raise PydanticCustomError(
                "missing_editable_fields",
                "At least one editable field must be provided",
            )

        for field_name in ("status", "action_type", "title", "urgency"):
            if field_name in self.model_fields_set and getattr(self, field_name) is None:
                raise PydanticCustomError(
                    "null_editable_field",
                    "{field_name} cannot be null",
                    {"field_name": field_name},
                )

        return self


class ActionLinkRequest(BaseModel):
    related_action_id: int | None = Field(default=None, gt=0)
    related_document_id: int | None = Field(default=None, gt=0)
    confirm_distinct_payment: bool = False

    @model_validator(mode="after")
    def _require_one_target(self) -> ActionLinkRequest:
        if (self.related_action_id is None) == (self.related_document_id is None):
            raise PydanticCustomError(
                "invalid_link_target",
                "Provide exactly one related action or Paperless document",
            )
        return self


class ActionSourceReplacementRequest(BaseModel):
    document_id: int = Field(gt=0)
    version: int = Field(ge=1)


class ActionNoteCreateRequest(BaseModel):
    note: str = Field(min_length=1, max_length=10_000)

    @field_validator("note")
    @classmethod
    def _normalize_note(cls, value: str) -> str:
        normalized = value.strip()
        if not normalized:
            raise PydanticCustomError("blank_note", "note cannot be blank")
        return normalized


class CompletionNoteRetryRequest(BaseModel):
    confirmed_missing: bool


class ActionCreateRequest(BaseModel):
    action_type: str
    title: str = Field(min_length=1)
    summary: str | None = None
    due_date: date | None = None
    amount: float | None = None
    payee_or_owner: str | None = None
    reference: str | None = None
    urgency: str = Field(default="LOW", pattern=r"^(CRITICAL|HIGH|MEDIUM|LOW)$")

    @field_validator("action_type")
    @classmethod
    def _normalize_action_type(cls, value: str) -> str:
        normalized = value.strip().upper()
        if normalized not in ACTIONABLE_ACTION_TYPES:
            raise ValueError(
                f"action_type must be one of: {', '.join(sorted(ACTIONABLE_ACTION_TYPES))}"
            )
        return normalized

    @field_validator("summary", "payee_or_owner", "reference")
    @classmethod
    def _normalize_optional_text(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip()
        return normalized or None


class ActionMergeRequest(BaseModel):
    absorbed_action_ids: list[int] = Field(min_length=1)
    action_type: str | None = None
    title: str | None = None
    summary: str | None = None
    due_date: date | None = None
    amount: float | None = None
    urgency: str | None = Field(default=None, pattern=r"^(CRITICAL|HIGH|MEDIUM|LOW)$")

    @field_validator("action_type")
    @classmethod
    def _normalize_merge_action_type(cls, value: str | None) -> str | None:
        if value is None:
            return None
        normalized = value.strip().upper()
        if normalized not in ACTIONABLE_ACTION_TYPES:
            raise ValueError(
                f"action_type must be one of: {', '.join(sorted(ACTIONABLE_ACTION_TYPES))}"
            )
        return normalized


class BulkActionRequest(BaseModel):
    action: str = Field(
        ...,
        pattern=r"^(complete|dismiss|reopen|acknowledge|snooze|not_an_action)$",
        description="Bulk action: 'complete', 'dismiss', 'reopen', 'acknowledge', 'snooze', or 'not_an_action'",
    )
    action_ids: list[int] = Field(
        ...,
        min_length=1,
        max_length=200,
        description="List of action IDs to update (max 200)",
    )
    snoozed_until: str | None = Field(
        default=None, description="ISO timestamp for snooze expiry (required for 'snooze' action)"
    )
    source_removed_document_id: int | None = Field(
        default=None,
        gt=0,
        description="Dismiss only pending/acknowledged actions on this removed source document.",
    )

    @model_validator(mode="after")
    def _validate_snooze(self) -> "BulkActionRequest":
        if self.source_removed_document_id is not None and self.action != "dismiss":
            raise PydanticCustomError(
                "invalid_source_removal_outcome", "Source removal can only dismiss pending actions"
            )
        if self.action == "snooze" and not self.snoozed_until:
            raise PydanticCustomError(
                "missing_snoozed_until",
                "snoozed_until is required when action is 'snooze'",
            )
        if self.snoozed_until:
            try:
                datetime.fromisoformat(self.snoozed_until)
            except ValueError as exc:
                raise PydanticCustomError(
                    "invalid_snoozed_until",
                    "snoozed_until must be a valid ISO timestamp",
                ) from exc
        return self


def _sync_action_queue_settings(request: Request) -> None:
    hub_settings = request.app.state.hub_settings
    statement_config = get_loaded_statement_config(request)

    if hub_settings.paperless_url:
        action_queue_settings.paperless_url = hub_settings.paperless_url
    elif statement_config and statement_config.source.paperless_url:
        action_queue_settings.paperless_url = statement_config.source.paperless_url

    token = hub_settings.resolved_paperless_token or (
        resolve_api_token(statement_config) if statement_config else None
    )
    if token:
        action_queue_settings.paperless_api_token = token

    action_queue_settings.write_to_paperless = hub_settings.write_to_paperless
    action_queue_settings.ollama_url = hub_settings.ollama_url
    action_queue_settings.ollama_model = hub_settings.ollama_model
    _get_queue_settings(request)


def _build_preview_url(document_id: int | None) -> str | None:
    """Build a Paperless document preview URL, or None if unavailable."""
    paperless_base = action_queue_settings.paperless_url.rstrip("/")
    if not paperless_base or not document_id:
        return None
    return f"{paperless_base}/documents/{document_id}/details"


@dataclass
class _PageLookups:
    """Related rows for a page of actions, loaded once instead of per action."""

    corrections: dict[int, list[dict[str, Any]]]
    relationships: dict[int, list[dict[str, Any]]]
    # Held so the session identity map can serve ``db.get(Obligation, ...)``.
    obligations: list[Obligation]
    obligation_documents: dict[str, list[ObligationDocument]]
    payment_tags: dict[int, PaymentTagEvidence]
    tag_dismissals: dict[int, PaymentTagDismissal]


def _load_page_lookups(db: Session, actions: list[Action]) -> _PageLookups:
    from doc_intelligence_hub.modules.triage.database import get_corrections_for_documents

    document_ids = {action.document_id for action in actions if action.document_id is not None}
    obligation_ids = {action.obligation_id for action in actions if action.obligation_id}
    action_ids = [action.id for action in actions]
    return _PageLookups(
        corrections=get_corrections_for_documents(document_ids),
        relationships=list_relationships_for_documents(document_ids),
        obligations=db.query(Obligation).filter(Obligation.id.in_(obligation_ids)).all(),
        obligation_documents=timeline_documents(db, obligation_ids),
        payment_tags={
            row.document_id: row
            for row in db.query(PaymentTagEvidence).filter(
                PaymentTagEvidence.document_id.in_(document_ids)
            )
        },
        tag_dismissals={
            row.action_id: row
            for row in db.query(PaymentTagDismissal).filter(
                PaymentTagDismissal.action_id.in_(action_ids)
            )
        },
    )


def _serialize_action(a: Action, corrections: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    """Serialize an Action row to a JSON-safe dict with preview_url."""
    import json

    from doc_intelligence_hub.modules.triage.database import get_corrections_for_document

    # Deserialize recommended_cta from JSON string if stored as such
    cta = a.recommended_cta
    if isinstance(cta, str):
        try:
            cta = json.loads(cta)
        except (json.JSONDecodeError, TypeError):
            pass  # Keep as string if not valid JSON

    extracted_data = dict(a.extracted_data) if isinstance(a.extracted_data, dict) else None
    if extracted_data is not None:
        extracted_data.pop("account_number", None)
        extracted_data.pop("account_identifier", None)

    document_amount = a.document_amount
    document_due_date = a.document_due_date.isoformat() if a.document_due_date else None
    corrected_fields: dict[str, bool] = {}

    # Document amounts use the latest Paperless snapshot; correction records
    # are historical and must not override a later Paperless edit.
    if a.document_id is not None:
        latest_by_field: dict[str, str | None] = {}
        seen_fields: set[str] = set()
        if corrections is None:
            corrections = get_corrections_for_document(a.document_id)
        for correction in corrections:
            field_name = correction.get("field_name")
            if field_name in seen_fields:
                continue
            seen_fields.add(field_name)
            latest_by_field[field_name] = correction.get("corrected_value")

        if "document_amount" in latest_by_field:
            raw_amount = latest_by_field["document_amount"]
            if raw_amount in (None, "") and document_amount is None:
                corrected_fields["document_amount"] = True
            elif raw_amount not in (None, ""):
                try:
                    corrected_amount = float(raw_amount)
                except (TypeError, ValueError):
                    logging.getLogger(__name__).warning(
                        "Ignoring non-numeric document_amount correction for document_id=%s: %r",
                        a.document_id,
                        raw_amount,
                    )
                else:
                    if corrected_amount == document_amount:
                        corrected_fields["document_amount"] = True
        if "document_due_date" in latest_by_field:
            raw_due_date = latest_by_field["document_due_date"]
            document_due_date = raw_due_date or None
            corrected_fields["document_due_date"] = True
        if extracted_data is not None:
            if "invoice_number" in latest_by_field:
                extracted_data["reference_number"] = latest_by_field["invoice_number"]
                corrected_fields["invoice_number"] = True

    payload = {
        "id": a.id,
        "document_id": a.document_id,
        "document_title": a.document_title,
        "action_type": a.action_type,
        "title": a.title,
        "summary": a.summary,
        "due_date": a.due_date.isoformat() if a.due_date else None,
        "item_type": a.item_type,
        "item_identifier": a.item_identifier,
        "currency": a.currency,
        "paid_date": a.paid_date.isoformat() if a.paid_date else None,
        "amount": a.amount,
        "document_amount": document_amount,
        "field_suggestions": visible_action_suggestions(a),
        "human_corrected_fields": a.human_corrected_fields or [],
        "document_due_date": document_due_date,
        "corrected_fields": corrected_fields,
        "urgency": a.urgency,
        "severity": _urgency_to_severity(a.urgency),
        "confidence": a.confidence,
        "risk_score": a.risk_score,
        "status": a.status,
        "recommended_cta": cta,
        "action_ready": bool(a.action_ready),
        "action_confirmed": a.is_confirmed,
        "review_state": a.review_state or ("ready" if a.action_ready else "needs_review"),
        "needs_review_url": (
            f"#/needs-review?type=action_classification&item={a.review_item_id}"
            if a.review_item_id
            else None
        ),
        "action_url": f"#/actions/{a.id}",
        "correspondent": a.correspondent,
        "payee_or_owner": (
            a.payee_or_owner
            if "payee_or_owner" in (a.human_corrected_fields or [])
            else a.payee_or_owner or a.correspondent
        ),
        "reference": (
            a.reference
            if "reference" in (a.human_corrected_fields or [])
            else a.reference or (extracted_data or {}).get("reference_number")
        ),
        "origin": a.origin or "inferred",
        "document_date": a.document_date.isoformat() if a.document_date else None,
        "document_created_at": a.document_date.isoformat() if a.document_date else None,
        "document_type": a.document_type,
        "tags": a.tags if isinstance(a.tags, list) else None,
        "extracted_data": extracted_data,
        "ai_reasoning": a.ai_reasoning,
        "version": a.version or 1,
        "action_index": a.action_index,
        "is_primary": bool(a.is_primary),
        "parent_action_id": a.parent_action_id,
        "superseded_by_action_id": a.superseded_by_action_id,
        "preview_url": _build_preview_url(a.document_id),
        "created_at": a.created_at.isoformat() if a.created_at else None,
        "updated_at": a.updated_at.isoformat() if a.updated_at else None,
        "completed_at": a.completed_at.isoformat() if a.completed_at else None,
        "acknowledged_at": a.acknowledged_at.isoformat() if a.acknowledged_at else None,
        "snoozed_until": a.snoozed_until.isoformat() if a.snoozed_until else None,
    }
    if a.document_id is not None:
        payload["document_summary"] = build_document_summary(
            {
                **payload,
                "document_type_name": a.document_type,
            }
        )
    return payload


def _serialize_action_with_siblings(
    db: Session,
    action: Action,
    *,
    sibling_ids: list[int] | None = None,
    history: list[ActionLifecycleEvent] | None = None,
    lookups: _PageLookups | None = None,
) -> dict[str, Any]:
    corrections = relationships = None
    if lookups is not None:
        corrections = lookups.corrections.get(action.document_id, [])
        relationships = lookups.relationships.get(action.document_id, [])
    serialized = _serialize_action(action, corrections)
    if sibling_ids is None:
        sibling_ids = [
            sibling.id
            for sibling in (
                db.query(Action)
                .filter(
                    Action.document_id == action.document_id,
                    Action.superseded_by_action_id.is_(None),
                )
                .order_by(Action.action_index.asc(), Action.id.asc())
                .all()
            )
        ]
    if history is None:
        history = (
            db.query(ActionLifecycleEvent)
            .filter_by(action_id=action.id)
            .order_by(ActionLifecycleEvent.id.asc())
            .all()
        )
    serialized["sibling_count"] = len(sibling_ids)
    serialized["sibling_action_ids"] = sibling_ids
    serialized["action_position"] = next(
        (index for index, sibling_id in enumerate(sibling_ids, start=1) if sibling_id == action.id),
        None,
    )
    serialized["history"] = [
        {
            "id": event.id,
            "event_type": event.event_type,
            "previous_status": event.previous_status,
            "new_status": event.new_status,
            "action_version": event.action_version,
            "actor": event.actor,
            "details": event.details or {},
            "created_at": event.created_at.isoformat() if event.created_at else None,
        }
        for event in history
    ]
    documents = linked_documents(db, action, lookups.obligation_documents if lookups else None)
    serialized["obligation_id"] = action.obligation_id
    obligation = db.get(Obligation, action.obligation_id) if action.obligation_id else None
    serialized["obligation_identity"] = obligation.identity_key if obligation else None
    serialized["authoritative_document_id"] = (
        obligation.authoritative_document_id if obligation else None
    )
    serialized["relationship_rules"] = obligation.relationship_rules if obligation else []
    serialized["relationship_explanation"] = (
        obligation.relationship_explanation if obligation else None
    )
    serialized["linked_documents"] = [
        {
            **document,
            "document_summary": build_document_summary(
                {
                    **document,
                    "document_type_name": document.get("document_type"),
                }
            ),
            "thumbnail_url": f"/api/statements/documents/{document['document_id']}/thumb",
            "preview_url": _build_preview_url(document["document_id"]),
        }
        for document in documents
    ]
    serialized["linked_document_count"] = len(documents)
    serialized["completion_suggestion"] = completion_suggestion(db, action)
    serialized["payment_tag"] = payment_tag_status(
        db,
        action,
        evidence_by_document=lookups.payment_tags if lookups else None,
        dismissals_by_action=lookups.tag_dismissals if lookups else None,
    )
    serialized["related_duplicate_evidence"] = related_duplicate_evidence(db, action, relationships)
    serialized["related_payment_evidence"] = related_payment_evidence(db, action, relationships)
    return serialized


def _urgency_to_severity(urgency: str | None) -> str:
    """Map 4-tier urgency to 3-tier severity for consistent display."""
    mapping = {"CRITICAL": "critical", "HIGH": "focus", "MEDIUM": "focus", "LOW": "safe"}
    return mapping.get((urgency or "LOW").upper(), "safe")


async def _resurface_expired_snoozes(db: Session, *, now: datetime | None = None) -> list[Action]:
    """Move expired snoozes back to pending and return the affected actions."""
    expired = (
        db.query(Action)
        .filter(
            Action.status == "snoozed",
            Action.snoozed_until.isnot(None),
            Action.snoozed_until <= (now or datetime.utcnow()),
        )
        .all()
    )
    for action in expired:
        transition_action_status(action, "pending")
        action.version = (action.version or 1) + 1

    if expired:
        db.commit()
        import logging

        for action in expired:
            await sync_action_status(
                db,
                action,
                "pending",
                logger=logging.getLogger(__name__),
            )
    return expired


async def _database_counts() -> dict[str, int]:
    init_db()
    db = get_session()
    try:
        await _resurface_expired_snoozes(db)
        trusted = Action.action_ready.is_(True)
        pending = db.query(Action).filter(Action.status == "pending", trusted).count()
        acknowledged = db.query(Action).filter(Action.status == "acknowledged", trusted).count()
        completed = db.query(Action).filter(Action.status == "completed", trusted).count()
        dismissed = db.query(Action).filter(Action.status == "dismissed", trusted).count()
        snoozed = db.query(Action).filter(Action.status == "snoozed", trusted).count()
        not_an_action = db.query(Action).filter_by(status="not_an_action").count()
        return {
            "pending": pending,
            "acknowledged": acknowledged,
            "completed": completed,
            "dismissed": dismissed,
            "snoozed": snoozed,
            "not_an_action": not_an_action,
            "needs_review": db.query(Action)
            .filter(
                Action.review_state == "needs_review",
                Action.superseded_by_action_id.is_(None),
            )
            .count(),
            "total": pending + acknowledged + completed + dismissed + snoozed + not_an_action,
        }
    finally:
        db.close()


@router.get("/check")
async def queue_check(request: Request) -> dict[str, Any]:
    _sync_action_queue_settings(request)
    client = make_paperless_client(request, timeout=10.0)
    paperless = await client.health_check()
    analyzer = OllamaAnalyzer()
    ollama_ok = await analyzer.health_check()
    return {
        "status": "ok" if ollama_ok else "degraded",
        "module": "action-queue",
        "read_only": not action_queue_settings.write_to_paperless,
        "paperless": paperless,
        "ollama": {
            "status": "ok" if ollama_ok else "error",
            "base_url": analyzer.base_url,
            "model": analyzer.model,
        },
    }


def _metadata_schema_readiness(
    schema: ResolvedMetadataSchema,
    *,
    write_enabled: bool,
) -> dict[str, Any]:
    hard_codes = {
        MetadataDiagnosticCode.DUPLICATE_FIELD,
        MetadataDiagnosticCode.INCOMPATIBLE_TYPE,
        MetadataDiagnosticCode.INVALID_SELECT_OPTION,
    }
    hard_diagnostics = [
        diagnostic for diagnostic in schema.diagnostics if diagnostic.code in hard_codes
    ]
    setup_diagnostics = [
        diagnostic
        for diagnostic in schema.diagnostics
        if diagnostic.code
        in {
            MetadataDiagnosticCode.MISSING_FIELD,
            MetadataDiagnosticCode.MISSING_SELECT_OPTION,
        }
    ]
    if hard_diagnostics:
        status = "incompatible"
        category = "paperless_schema_incompatible"
    elif setup_diagnostics:
        status = "missing"
        category = "paperless_schema_setup_required"
    elif not write_enabled:
        status = "write_disabled"
        category = "paperless_writes_disabled"
    else:
        status = "ready"
        category = None
    return {
        "status": status,
        "category": category,
        "write_enabled": write_enabled,
        "can_setup": bool(setup_diagnostics) and not hard_diagnostics and write_enabled,
        "ready_count": sum(
            schema.field(key).is_compatible for key in provisioned_metadata_field_keys()
        ),
        "total_count": len(provisioned_metadata_field_keys()),
        "fields": [
            {
                "key": key.value,
                "name": get_metadata_field_spec(key).canonical_name,
                "type": get_metadata_field_spec(key).create_type.value,
                "options": list(get_metadata_field_spec(key).select_options),
                "status": (
                    "ready"
                    if schema.field(key).is_compatible
                    else (
                        "missing"
                        if any(
                            diagnostic.code
                            in {
                                MetadataDiagnosticCode.MISSING_FIELD,
                                MetadataDiagnosticCode.MISSING_SELECT_OPTION,
                            }
                            for diagnostic in schema.field(key).diagnostics
                        )
                        else "incompatible"
                    )
                ),
                "diagnostics": [
                    diagnostic.code.value for diagnostic in schema.field(key).diagnostics
                ],
            }
            for key in provisioned_metadata_field_keys()
        ],
    }


@router.get("/metadata/schema")
async def queue_check_metadata_schema(request: Request) -> dict[str, Any]:
    """Validate every active OWL-owned Paperless metadata field."""
    _sync_action_queue_settings(request)
    client = None
    try:
        client = make_paperless_client(request, timeout=15.0)
        schema = await PaperlessMetadataResolver(client).resolve(provisioned_metadata_field_keys())
        return _metadata_schema_readiness(
            schema,
            write_enabled=action_queue_settings.write_to_paperless,
        )
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        return {
            "status": "not_configured",
            "category": detail.get("code", "paperless_not_configured"),
            "write_enabled": action_queue_settings.write_to_paperless,
            "can_setup": False,
            "ready_count": 0,
            "total_count": len(provisioned_metadata_field_keys()),
            "fields": [],
        }
    except httpx.HTTPStatusError as exc:
        logger.exception("Paperless metadata schema check failed")
        permission_denied = exc.response.status_code in {401, 403}
        return {
            "status": "permission_denied" if permission_denied else "endpoint_unavailable",
            "category": (
                "paperless_permission_denied"
                if permission_denied
                else "paperless_custom_fields_unavailable"
            ),
            "write_enabled": action_queue_settings.write_to_paperless,
            "can_setup": False,
            "ready_count": 0,
            "total_count": len(provisioned_metadata_field_keys()),
            "fields": [],
        }
    except Exception:
        logger.exception("Paperless metadata schema check failed")
        return {
            "status": "endpoint_unavailable",
            "category": "paperless_custom_fields_unavailable",
            "write_enabled": action_queue_settings.write_to_paperless,
            "can_setup": False,
            "ready_count": 0,
            "total_count": len(provisioned_metadata_field_keys()),
            "fields": [],
        }
    finally:
        if client is not None:
            await client.aclose()


@router.post("/metadata/schema/setup")
async def queue_setup_metadata_schema(request: Request) -> dict[str, Any]:
    """Safely provision the complete active Paperless metadata schema."""
    _sync_action_queue_settings(request)
    if not action_queue_settings.write_to_paperless:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "paperless_writes_disabled",
                "message": "Enable Paperless writeback before provisioning metadata fields.",
            },
        )

    client = make_paperless_client(request, timeout=30.0)
    try:
        resolver = PaperlessMetadataResolver(client)
        keys = provisioned_metadata_field_keys()
        current = await resolver.resolve(keys)
        readiness = _metadata_schema_readiness(current, write_enabled=True)
        native_relationship_field_missing = (
            current.field(MetadataFieldKey.RELATED_DOCUMENTS).canonical_id is None
        )
        if readiness["status"] == "incompatible":
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "paperless_schema_incompatible",
                    "message": (
                        "Existing Paperless fields have incompatible types or options; "
                        "no fields were changed."
                    ),
                },
            )
        schema = await resolver.ensure(keys)
        result = _metadata_schema_readiness(schema, write_enabled=True)
        result["requeued_relationships"] = (
            requeue_active_relationship_projections() if native_relationship_field_missing else 0
        )
        return result
    except HTTPException:
        raise
    except httpx.HTTPStatusError as exc:
        logger.exception("Paperless metadata schema setup failed")
        permission_denied = exc.response.status_code in {401, 403}
        raise HTTPException(
            status_code=exc.response.status_code if permission_denied else 502,
            detail={
                "code": (
                    "paperless_permission_denied"
                    if permission_denied
                    else "paperless_custom_fields_unavailable"
                ),
                "message": (
                    "Paperless denied metadata setup."
                    if permission_denied
                    else "Paperless custom fields could not be provisioned."
                ),
            },
        ) from exc
    except Exception as exc:
        logger.exception("Paperless metadata schema setup failed")
        raise HTTPException(
            status_code=502,
            detail={
                "code": "paperless_custom_fields_unavailable",
                "message": "Paperless custom fields could not be provisioned.",
            },
        ) from exc
    finally:
        await client.aclose()


@router.post("/run")
async def queue_run(request: Request, body: QueueRunRequest) -> dict[str, Any]:
    _sync_action_queue_settings(request)
    source_settings = _get_queue_settings(request)
    effective_limit = _effective_run_limit(body, source_settings)
    effective_added_after = _configured_added_after(body, source_settings)
    started_at = serialize_utc_datetime(datetime.now(UTC))
    request.app.state.last_queue_status = {
        "status": "running",
        "started_at": started_at,
        "dry_run": body.dry_run,
        "limit": effective_limit,
        "read_only": not action_queue_settings.write_to_paperless,
    }

    # Apply persisted source settings when no explicit overrides are provided
    saved_view_id = body.saved_view_id
    if (
        not body.all_documents
        and not saved_view_id
        and not body.tag_override
        and not body.document_id
    ):
        if source_settings.get("scan_mode") == "saved_view" and source_settings.get(
            "saved_view_id"
        ):
            saved_view_id = source_settings["saved_view_id"]

    result = await run_pipeline(
        covered_dates_config_path=request.app.state.statement_tracker_config,
        covered_date_ai_enabled=request.app.state.hub_settings.covered_date_ai_enabled,
        limit=effective_limit,
        dry_run=body.dry_run,
        force=body.force,
        tag_override=body.tag_override,
        saved_view_id=saved_view_id,
        all_documents=body.all_documents,
        document_id=body.document_id,
        created_after=body.created_after,
        created_before=body.created_before,
        added_after=effective_added_after,
        added_before=body.added_before,
        correspondent=body.correspondent,
        document_type=body.document_type,
    )
    finished_at = serialize_utc_datetime(datetime.now(UTC))

    # Emit unified alerts for pending actions (best-effort)
    if not body.dry_run:
        try:
            from doc_intelligence_hub.core.alerts import emit_action_queue_alerts

            init_db()
            db = get_session()
            try:
                pending_actions = db.query(Action).filter_by(status="pending").all()
                action_dicts = [
                    {
                        "id": a.id,
                        "title": a.title,
                        "document_title": a.document_title,
                        "urgency": a.urgency,
                        "status": a.status,
                        "due_date": a.due_date.isoformat() if a.due_date else None,
                        "action_type": a.action_type,
                    }
                    for a in pending_actions
                ]
                emit_action_queue_alerts(action_dicts)
            finally:
                db.close()
        except Exception as exc:
            import logging

            logging.getLogger(__name__).debug("Alert emission failed (best-effort): %s", exc)

    status = {
        "status": "ok",
        "started_at": started_at,
        "finished_at": finished_at,
        "dry_run": body.dry_run,
        "limit": effective_limit,
        "read_only": not action_queue_settings.write_to_paperless,
        "result": result,
        "database": await _database_counts(),
    }
    request.app.state.last_queue_status = status
    return status


@router.post("/run/stream")
async def queue_run_stream(
    request: Request,
    body: QueueRunRequest,
) -> StreamingResponse:
    """SSE endpoint that runs the pipeline and streams progress events."""
    _sync_action_queue_settings(request)
    source_settings = _get_queue_settings(request)
    effective_limit = _effective_run_limit(body, source_settings)
    effective_added_after = _configured_added_after(body, source_settings)

    # Reject if a pipeline is already running
    current_status = getattr(request.app.state, "last_queue_status", None) or {}
    if current_status.get("status") == "running":
        from fastapi.responses import JSONResponse

        return JSONResponse(  # type: ignore[return-value]
            {"detail": {"message": "A pipeline run is already in progress."}},
            status_code=409,
        )

    # Apply persisted source settings when no explicit overrides are provided
    effective_saved_view_id = body.saved_view_id
    if (
        not body.all_documents
        and not effective_saved_view_id
        and not body.tag_override
        and not body.document_id
    ):
        if source_settings.get("scan_mode") == "saved_view" and source_settings.get(
            "saved_view_id"
        ):
            effective_saved_view_id = source_settings["saved_view_id"]

    async def event_generator():
        started_at = serialize_utc_datetime(datetime.now(UTC))
        request.app.state.last_queue_status = {
            "status": "running",
            "started_at": started_at,
            "dry_run": body.dry_run,
            "limit": effective_limit,
            "read_only": not action_queue_settings.write_to_paperless,
        }

        # Emit an initial "starting" event so the client knows the stream is alive
        yield f"data: {json.dumps({'stage': 'starting', 'message': 'Pipeline starting…', 'current': 0, 'total': 0})}\n\n"

        # Start the pipeline in a background task
        pipeline_task = asyncio.create_task(
            run_pipeline(
                covered_dates_config_path=request.app.state.statement_tracker_config,
                covered_date_ai_enabled=request.app.state.hub_settings.covered_date_ai_enabled,
                limit=effective_limit,
                dry_run=body.dry_run,
                force=body.force,
                tag_override=body.tag_override,
                saved_view_id=effective_saved_view_id,
                all_documents=body.all_documents,
                document_id=body.document_id,
                created_after=body.created_after,
                created_before=body.created_before,
                added_after=effective_added_after,
                added_before=body.added_before,
                correspondent=body.correspondent,
                document_type=body.document_type,
            )
        )

        last_progress = None
        try:
            while not pipeline_task.done():
                await asyncio.sleep(0.5)
                progress = get_pipeline_progress()
                current_step = progress.get("current_step", "")

                # Don't forward the pipeline's internal "complete" step as a stream event
                # — our own explicit "complete" event below is the real terminal signal.
                if current_step == "complete":
                    continue

                # Only emit when progress changes
                if progress != last_progress:
                    last_progress = dict(progress)
                    progress_str = progress.get("progress", "")
                    current_doc = progress.get("current_document", "")

                    # Parse "3/10 documents processed" into current/total
                    current = 0
                    total = 0
                    if progress_str and "/" in str(progress_str):
                        try:
                            parts = str(progress_str).split("/")
                            current = int(parts[0])
                            total = int(parts[1].split()[0])
                        except (ValueError, IndexError):
                            pass

                    event = {
                        "stage": current_step,
                        "message": current_doc or progress_str or current_step,
                        "current": current,
                        "total": total,
                    }
                    yield f"data: {json.dumps(event)}\n\n"

            # Pipeline finished — get the result
            result = await pipeline_task
            finished_at = serialize_utc_datetime(datetime.now(UTC))

            # Emit alerts (best-effort)
            if not body.dry_run:
                try:
                    from doc_intelligence_hub.core.alerts import emit_action_queue_alerts

                    init_db()
                    db = get_session()
                    try:
                        pending_actions = db.query(Action).filter_by(status="pending").all()
                        action_dicts = [
                            {
                                "id": a.id,
                                "title": a.title,
                                "document_title": a.document_title,
                                "urgency": a.urgency,
                                "status": a.status,
                                "due_date": a.due_date.isoformat() if a.due_date else None,
                                "action_type": a.action_type,
                            }
                            for a in pending_actions
                        ]
                        emit_action_queue_alerts(action_dicts)
                    finally:
                        db.close()
                except Exception:
                    pass

            # Update app state
            final_status = {
                "status": "ok",
                "started_at": started_at,
                "finished_at": finished_at,
                "dry_run": body.dry_run,
                "limit": effective_limit,
                "read_only": not action_queue_settings.write_to_paperless,
                "result": result,
                "database": await _database_counts(),
            }
            request.app.state.last_queue_status = final_status

            yield f"data: {json.dumps({'stage': 'complete', 'result': result})}\n\n"
        except Exception as exc:
            request.app.state.last_queue_status = {"status": "error", "error": str(exc)}
            yield f"data: {json.dumps({'stage': 'error', 'message': str(exc)})}\n\n"

    return StreamingResponse(
        event_generator(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


@router.get("/status")
async def queue_status(request: Request) -> dict[str, Any]:
    _sync_action_queue_settings(request)
    base_status = request.app.state.last_queue_status or {"status": "idle"}
    return {
        **base_status,
        "read_only": not action_queue_settings.write_to_paperless,
        "database": await _database_counts(),
        "progress": get_pipeline_progress(),
    }


@router.get("/todo-documents")
async def list_todo_documents(request: Request) -> dict[str, Any]:
    """Return Paperless documents explicitly tagged TODO, without creating actions."""
    client = make_paperless_client(request, timeout=30.0)
    try:
        tags = await client.list_tags()
        tag_ids = [tag["id"] for tag in tags if str(tag.get("name", "")).casefold() == "todo"]
        documents = await client.list_documents_by_tag_ids(tag_ids) if tag_ids else []
        correspondents = (
            {item["id"]: item["name"] for item in await client.list_correspondents()}
            if any(document.get("correspondent") is not None for document in documents)
            else {}
        )
        return {
            "documents": [
                {
                    "id": document["id"],
                    "title": document.get("title"),
                    "created": document.get("created"),
                    "correspondent": correspondents.get(document.get("correspondent")),
                    "correspondent_unavailable": (
                        document.get("correspondent") is not None
                        and document["correspondent"] not in correspondents
                    ),
                }
                for document in documents
            ]
        }
    except Exception as exc:
        logger.exception("Failed to load TODO documents from Paperless")
        raise HTTPException(
            status_code=502, detail="Could not load TODO documents from Paperless"
        ) from exc
    finally:
        await client.aclose()


@router.delete("/todo-documents/{document_id}")
async def clear_todo_document(request: Request, document_id: int) -> dict[str, bool]:
    """Remove only the explicit TODO tag when requested by the user."""
    _sync_action_queue_settings(request)
    if not action_queue_settings.write_to_paperless:
        raise HTTPException(status_code=403, detail="Paperless writes are disabled")
    client = make_paperless_client(request, timeout=30.0)
    try:
        tags = await client.list_tags()
        names = [tag["name"] for tag in tags if str(tag.get("name", "")).casefold() == "todo"]
        await client.remove_tags_from_document(document_id, names)
        return {"removed": True}
    except Exception as exc:
        logger.exception("Failed to remove TODO tag from document %s", document_id)
        raise HTTPException(
            status_code=502, detail="Could not remove TODO tag in Paperless"
        ) from exc
    finally:
        await client.aclose()


@router.get("/actions")
async def list_actions(
    request: Request,
    status: str | None = None,
    document_type: str | None = None,
    tag: str | None = None,
    search: str | None = Query(default=None, max_length=200),
    action_type: str | None = Query(
        default=None,
        pattern=r"^(pay|respond|sign|schedule|file_archive)$",
    ),
    limit: int = Query(default=50, ge=1, le=200),
    offset: int = Query(default=0, ge=0),
    include_not_ready: bool = False,
    include_resolved_no_action: bool = False,
) -> dict[str, Any]:
    """List action items from the database with optional status/document_type/tag filters."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        await _resurface_expired_snoozes(db)
        if backfill_obligations(db):
            db.commit()
        query = db.query(Action)
        if action_type != "file_archive":
            query = query.filter(func.upper(Action.action_type).not_in(LEGACY_FILING_ACTION_TYPES))
        if include_resolved_no_action and not include_not_ready:
            query = query.filter(
                or_(Action.action_ready.is_(True), Action.status == "not_an_action")
            )
        elif not include_not_ready:
            query = query.filter(Action.action_ready.is_(True))
        if status:
            query = query.filter_by(status=status)
        if document_type:
            query = query.filter(Action.document_type == document_type)
        if tag:
            # SQLite JSON: check if tag appears in the JSON array
            query = query.filter(Action.tags.isnot(None))
            query = query.filter(Action.tags.cast(SAString).contains(f'"{tag}"'))
        if action_type == "file_archive":
            query = query.filter(func.upper(Action.action_type).in_(("FILE", "ARCHIVE")))
        elif action_type:
            query = query.filter(func.upper(Action.action_type) == action_type.upper())
        if search and (needle := search.strip().lower()):
            searchable_fields = (
                Action.title,
                Action.document_title,
                Action.summary,
                Action.correspondent,
                Action.action_type,
                Action.document_type,
            )
            query = query.filter(
                or_(
                    *(
                        func.lower(func.coalesce(field, "")).contains(needle)
                        for field in searchable_fields
                    ),
                    Action.document_id.cast(SAString).contains(needle),
                    func.lower(func.coalesce(Action.tags.cast(SAString), "")).contains(needle),
                )
            )
        # Sort before pagination so history views receive the newest lifecycle changes.
        if status == "pending":
            query = query.order_by(
                Action.risk_score.desc(),
                Action.created_at.desc(),
                Action.id.desc(),
            )
        elif status in {"completed", "dismissed", "not_an_action"} or status is None:
            query = query.order_by(
                func.coalesce(Action.completed_at, Action.updated_at, Action.created_at).desc(),
                Action.id.desc(),
            )
        else:
            query = query.order_by(Action.created_at.desc(), Action.id.desc())
        total = query.count()
        actions = query.offset(offset).limit(limit).all()

        siblings_by_document: dict[int | None, list[int]] = {}
        history_by_action: dict[int, list[ActionLifecycleEvent]] = {}
        if actions:
            document_ids = {action.document_id for action in actions}
            sibling_filter = Action.document_id.in_(
                [document_id for document_id in document_ids if document_id is not None]
            )
            if None in document_ids:
                sibling_filter = or_(sibling_filter, Action.document_id.is_(None))
            for document_id, sibling_id in (
                db.query(Action.document_id, Action.id)
                .filter(sibling_filter, Action.superseded_by_action_id.is_(None))
                .order_by(Action.action_index.asc(), Action.id.asc())
            ):
                siblings_by_document.setdefault(document_id, []).append(sibling_id)
            for event in (
                db.query(ActionLifecycleEvent)
                .filter(ActionLifecycleEvent.action_id.in_([action.id for action in actions]))
                .order_by(ActionLifecycleEvent.id.asc())
            ):
                history_by_action.setdefault(event.action_id, []).append(event)

        lookups = _load_page_lookups(db, actions)
        return {
            "actions": [
                _serialize_action_with_siblings(
                    db,
                    action,
                    sibling_ids=siblings_by_document.get(action.document_id, []),
                    history=history_by_action.get(action.id, []),
                    lookups=lookups,
                )
                for action in actions
            ],
            "total": total,
            "limit": limit,
            "offset": offset,
        }
    finally:
        db.close()


@router.post("/actions/resurface-expired")
async def resurface_expired_snoozes(request: Request) -> dict[str, Any]:
    """Move snoozed actions whose reminder time has passed back to pending."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        resurfaced = await _resurface_expired_snoozes(db)
        return {
            "resurfaced": len(resurfaced),
            "action_ids": [action.id for action in resurfaced],
        }
    finally:
        db.close()


@router.get("/actions/expired-snoozes")
async def expired_snoozes(request: Request) -> dict[str, Any]:
    """Find snoozed actions whose snooze has expired (ready to resurface)."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        now = datetime.utcnow()
        expired = (
            db.query(Action)
            .filter(Action.status == "snoozed", Action.snoozed_until <= now)
            .order_by(Action.snoozed_until.asc())
            .all()
        )
        return {
            "count": len(expired),
            "actions": [_serialize_action(a) for a in expired],
        }
    finally:
        db.close()


@router.post("/actions/refresh-payment-tags")
async def refresh_payment_tags(request: Request) -> dict[str, int]:
    """Refresh a bounded batch of the least recently checked open payment documents."""
    init_db()
    db = get_session()
    client = make_paperless_client(request, timeout=10.0)
    try:
        rows = (
            db.query(Action.document_id)
            .outerjoin(PaymentTagEvidence, PaymentTagEvidence.document_id == Action.document_id)
            .filter(
                func.upper(Action.action_type) == "PAY",
                Action.status.in_(ACTIVE_STATUSES),
                Action.superseded_by_action_id.is_(None),
            )
            .group_by(Action.document_id, PaymentTagEvidence.attempted_at)
            .order_by(PaymentTagEvidence.attempted_at.asc(), Action.document_id.asc())
            .limit(10)
            .all()
        )
        failed = 0
        for (document_id,) in rows:
            try:
                await refresh_payment_tag(db, client, document_id)
            except (*DOCUMENT_ACCESS_ERRORS, KeyError, TypeError, ValueError):
                logger.exception("Could not refresh payment tag for document %s", document_id)
                failed += 1
        if failed:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "payment_tag_refresh_failed",
                    "message": "Some Paperless payment tags could not be refreshed.",
                    "checked": len(rows) - failed,
                    "failed": failed,
                },
            )
        return {"checked": len(rows) - failed, "failed": failed}
    finally:
        await client.aclose()
        db.close()


@router.post("/actions/{action_id}/payment-tag/refresh")
async def refresh_action_payment_tag(request: Request, action_id: int) -> dict[str, Any]:
    init_db()
    db = get_session()
    try:
        action = db.get(Action, action_id)
        if not action:
            raise HTTPException(status_code=404, detail="Action not found")
        if payment_tag_status(db, action) is None:
            raise HTTPException(status_code=409, detail="Action is not an open payment")
        client = make_paperless_client(request, timeout=15.0)
        try:
            await refresh_payment_tag(db, client, action.document_id)
            for document_id in related_document_ids(action.document_id):
                try:
                    await refresh_payment_tag(db, client, document_id)
                except (*DOCUMENT_ACCESS_ERRORS, KeyError, TypeError, ValueError):
                    logger.warning(
                        "Could not refresh payment tag for related document %s",
                        document_id,
                        exc_info=True,
                    )
        except DOCUMENT_ACCESS_ERRORS as exc:
            logger.warning(
                "Could not refresh payment tag for document %s: %s", action.document_id, exc
            )
            raise_document_access_error(exc, action.document_id)
        except (KeyError, TypeError, ValueError) as exc:
            logger.warning("Invalid Paperless tags for document %s: %s", action.document_id, exc)
            raise HTTPException(status_code=502, detail="Paperless tags could not be read") from exc
        finally:
            await client.aclose()
        return {
            "payment_tag": payment_tag_status(db, action),
            "related_duplicate_evidence": related_duplicate_evidence(db, action),
            "related_payment_evidence": related_payment_evidence(db, action),
        }
    finally:
        db.close()


@router.post("/actions/{action_id}/payment-tag/dismiss")
async def dismiss_action_payment_tag(action_id: int) -> dict[str, Any]:
    init_db()
    db = get_session()
    try:
        action = db.get(Action, action_id)
        if not action:
            raise HTTPException(status_code=404, detail="Action not found")
        evidence = db.get(PaymentTagEvidence, action.document_id)
        if (
            payment_tag_status(db, action) is None
            or not evidence
            or not evidence.paid
            or not evidence.paid_since
        ):
            raise HTTPException(status_code=409, detail="No payment tag suggestion to dismiss")
        dismissal = db.get(PaymentTagDismissal, action.id)
        if dismissal is None:
            dismissal = PaymentTagDismissal(action_id=action.id)
            db.add(dismissal)
        dismissal.document_id = action.document_id
        dismissal.paid_since = evidence.paid_since
        db.commit()
        return {"payment_tag": payment_tag_status(db, action)}
    finally:
        db.close()


@router.get("/actions/{action_id}")
async def get_action(request: Request, action_id: int) -> dict[str, Any]:
    """Return one action by its durable identity, regardless of its current surface."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        return _serialize_action_with_siblings(db, action)
    finally:
        db.close()


@router.patch("/actions/{action_id}")
async def update_action(
    request: Request, action_id: int, body: ActionUpdateRequest, background_tasks: BackgroundTasks
) -> dict[str, Any]:
    """Update an action's editable fields and/or status.

    Supports optimistic locking: if `version` is provided in the request body,
    the update will only succeed if the action's current version matches.
    Returns 409 Conflict if another request modified the action first.

    Also syncs the status change to Paperless custom fields (best-effort).
    """
    from fastapi import HTTPException

    _sync_action_queue_settings(request)
    from doc_intelligence_hub.api.arrival_payment_evidence import (
        check_payment_evidence_after_review,
        prepare_review_payment_checks,
    )

    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")

        # Optimistic locking: reject if version doesn't match
        was_ready = action.action_ready
        if body.version is not None and action.version != body.version:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=409,
                detail={
                    "error": "version_conflict",
                    "message": f"Action {action_id} was modified by another request",
                    "expected_version": body.version,
                    "current_version": action.version,
                },
            )
        if body.confirm_action and body.version is None:
            raise HTTPException(
                status_code=422, detail="A version is required to confirm an action."
            )
        claimed_version = None
        if body.version is not None:
            claimed = db.execute(
                update(Action)
                .where(Action.id == action_id, Action.version == body.version)
                .values(version=Action.version + 1)
                .execution_options(synchronize_session=False)
            ).rowcount
            if not claimed:
                raise HTTPException(
                    status_code=409,
                    detail={
                        "error": "version_conflict",
                        "message": "Action was modified by another request",
                    },
                )
            claimed_version = body.version + 1
            db.refresh(action)

        supplied_fields = body.model_fields_set
        was_confirmed = action.is_confirmed
        review_item_id = action.review_item_id if body.confirm_action else None
        risk_inputs_changed = False
        status_changed = False
        paperless_correspondent_id: int | None = None
        paperless_client = None

        document_fact_fields = supplied_fields.intersection({"document_due_date"})
        if document_fact_fields:
            if not action_queue_settings.write_to_paperless:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=409,
                    detail="Paperless writes are disabled; document facts were not changed.",
                )
            if action.document_id is None:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=409,
                    detail="This action has no Paperless document to update.",
                )

        if "correspondent" in supplied_fields:
            if not action_queue_settings.write_to_paperless:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=409,
                    detail="Paperless writes are disabled; the correspondent was not changed.",
                )
            if action.document_id is None:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=409,
                    detail="This action has no Paperless document to update.",
                )
            try:
                paperless_client = make_paperless_client(request, timeout=15.0)
                if body.correspondent is not None:
                    paperless_correspondent_id = await paperless_client.resolve_correspondent_id(
                        body.correspondent
                    )
            except Exception as exc:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=502,
                    detail=f"Could not resolve the Paperless correspondent: {exc}",
                ) from exc
            if body.correspondent is not None and paperless_correspondent_id is None:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=422,
                    detail=(
                        f"Correspondent {body.correspondent!r} does not uniquely match "
                        "a Paperless correspondent."
                    ),
                )

        feedback_changed = False
        routed_to_review = False
        if "action_type" in supplied_fields and body.action_type != action.action_type:
            _, feedback_changed = record_action_feedback(
                db,
                action,
                feedback_type="misclassified",
                corrected_action_type=body.action_type,
                reason="Corrected from Action Queue",
            )
            risk_inputs_changed = True
        if "title" in supplied_fields:
            action.title = body.title
        if "summary" in supplied_fields:
            action.summary = body.summary
        if "due_date" in supplied_fields:
            action.due_date = body.due_date
            risk_inputs_changed = True
        if "amount" in supplied_fields:
            action.amount = body.amount
            risk_inputs_changed = True
        if "document_due_date" in supplied_fields:
            siblings = db.query(Action).filter_by(document_id=action.document_id).all()
            for sibling in siblings:
                sibling.document_due_date = body.document_due_date
                sibling.document_due_date_overridden = True
        if "urgency" in supplied_fields:
            action.urgency = body.urgency
            risk_inputs_changed = True
        if "correspondent" in supplied_fields:
            siblings = db.query(Action).filter_by(document_id=action.document_id).all()
            for sibling in siblings:
                sibling.correspondent = body.correspondent
                mark_human_corrections(sibling, {"correspondent"})
        if "payee_or_owner" in supplied_fields:
            action.payee_or_owner = body.payee_or_owner
        if "reference" in supplied_fields:
            action.reference = body.reference
        for field in ("item_identifier", "currency", "paid_date"):
            if field in supplied_fields:
                setattr(action, field, getattr(body, field))
        if "item_identifier" in supplied_fields and action.item_identifier:
            action.item_type = action.item_type or "account"
            action.analysis_identity = _action_analysis_identity(
                {"action_type": action.action_type, "item_identifier": action.item_identifier}
            )

        corrected_fields = supplied_fields.intersection(
            {
                "action_type",
                "title",
                "summary",
                "due_date",
                "amount",
                "urgency",
                "correspondent",
                "payee_or_owner",
                "reference",
                "item_identifier",
                "currency",
                "paid_date",
            }
        )
        if corrected_fields:
            mark_human_corrections(action, corrected_fields)
        if body.dismiss_suggestion_id:
            try:
                dismiss_action_suggestion(action, body.dismiss_suggestion_id)
            except ValueError as exc:
                from fastapi import HTTPException

                raise HTTPException(status_code=409, detail=str(exc)) from exc

        if body.confirm_action:
            if not action_has_critical_details(action):
                raise HTTPException(
                    status_code=422,
                    detail="Action requires a title and, for payments, an amount before confirmation.",
                )
            if action.origin == "analysis_proposal":
                action.origin = "inferred"
            action.action_confirmed = True
            mark_human_corrections(action, CLASSIFICATION_FIELDS, classification_reviewed=True)
            mark_action_ready(action)

        previous_status_for_event = action.status
        if "status" in supplied_fields or "snoozed_until" in supplied_fields:
            effective_status = body.status or action.status
            previous_status = action.status
            if effective_status == "completed" and (action.action_type or "").upper() in {
                "FILE",
                "ARCHIVE",
            }:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=409,
                    detail="Use the file action to complete FILE or ARCHIVE work",
                )
            snoozed_until = None
            if effective_status == "snoozed":
                if not body.snoozed_until:
                    from fastapi import HTTPException

                    raise HTTPException(
                        status_code=422,
                        detail="snoozed_until is required when status is 'snoozed'",
                    )
                try:
                    snoozed_until = datetime.fromisoformat(body.snoozed_until)
                except ValueError as exc:
                    from fastapi import HTTPException

                    raise HTTPException(
                        status_code=422,
                        detail="snoozed_until must be a valid ISO timestamp",
                    ) from exc
            elif "snoozed_until" in supplied_fields:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=422,
                    detail="snoozed_until can only be changed for a snoozed action",
                )
            status_changed = transition_action_status(
                action,
                effective_status,
                snoozed_until=snoozed_until,
            )
            if previous_status == "not_an_action" and effective_status == "pending":
                mark_action_ready(action)

        if risk_inputs_changed:
            recalculate_action_risk(action)

        readiness_inputs_changed = bool(
            supplied_fields.intersection({"action_type", "title", "amount"})
        )
        if "action_type" in supplied_fields:
            refresh_recommended_cta(action)
        if readiness_inputs_changed and not action_has_critical_details(action):
            route_action_to_review(
                db,
                action,
                reason=f"{action.action_type} is missing critical action details after correction",
            )
            routed_to_review = True
        elif readiness_inputs_changed and action.review_state != "needs_review":
            mark_action_ready(action)

        if "correspondent" in supplied_fields:
            try:
                await paperless_client.update_document(
                    action.document_id,
                    {"correspondent": paperless_correspondent_id},
                )
            except Exception as exc:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=502,
                    detail=f"Paperless rejected the correspondent change: {exc}",
                ) from exc
        if document_fact_fields:
            try:
                from doc_intelligence_hub.modules.action_queue.enricher import PaperlessEnricher

                enricher = PaperlessEnricher()
                if "document_due_date" in supplied_fields:
                    await enricher.sync_document_due_date(
                        action.document_id, body.document_due_date, source="action_queue"
                    )
            except Exception as exc:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=502,
                    detail=f"Paperless rejected the document metadata change: {exc}",
                ) from exc

        if claimed_version is not None:
            action.version = claimed_version
        elif not feedback_changed:
            action.version = (action.version or 1) + 1
        if status_changed:
            event_type = (
                "completion_undone"
                if previous_status_for_event == "completed" and action.status != "completed"
                else "status_changed"
            )
            db.add(
                ActionLifecycleEvent(
                    action_id=action.id,
                    event_type=event_type,
                    previous_status=previous_status_for_event,
                    new_status=action.status,
                    action_version=action.version or 1,
                    details={
                        "completed_at_retained_in_history": previous_status_for_event
                        == "completed",
                    },
                )
            )
        if body.confirm_action and not was_confirmed:
            db.add(
                ActionLifecycleEvent(
                    action_id=action.id,
                    event_type="confirmed",
                    previous_status=previous_status_for_event,
                    new_status=action.status,
                    action_version=action.version or 1,
                    details={},
                )
            )
        if body.confirm_action or supplied_fields.intersection(
            {"action_type", "amount", "currency", "item_identifier"}
        ):
            refresh_payment_obligation(db, action)
        if status_changed or "action_type" in supplied_fields:
            sync_obligation_status(db, action)
        payment_action_ids = prepare_review_payment_checks(
            db, [action] if (body.confirm_action or not was_ready) and action.action_ready else []
        )
        if body.confirm_action and review_item_id:
            try:
                await project_action_metadata(
                    action,
                    action_status=action.status or "pending",
                    include_action_amount=(action.action_type or "").upper() != "PAY",
                )
            except Exception as exc:
                logger.exception("Failed to project metadata during action confirmation")
                raise HTTPException(
                    status_code=502,
                    detail="Paperless metadata update failed; action confirmation was not saved.",
                ) from exc
        db.commit()
        confirmation_warning = None
        if body.confirm_action and review_item_id:
            from doc_intelligence_hub.modules.triage.database import resolve_queue_item

            try:
                if not resolve_queue_item(review_item_id, "confirm"):
                    confirmation_warning = (
                        "Action was confirmed, but its review item could not be found."
                    )
            except Exception:
                logger.exception("Failed to resolve review item after action confirmation")
                confirmation_warning = (
                    "Action was confirmed, but its review item could not be resolved."
                )
        if routed_to_review:
            try:
                await project_action_metadata(action, action_status=None)
            except Exception as exc:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=502,
                    detail=(
                        "Action moved to Needs Review, but stale Paperless action "
                        f"metadata could not be cleared: {exc}"
                    ),
                ) from exc

        # Sync status to Paperless (best-effort — don't fail the user action)
        if "status" in supplied_fields and (
            status_changed or action.last_synced_status != body.status
        ):
            import logging

            await sync_action_status(
                db,
                action,
                body.status,
                logger=logging.getLogger(__name__),
            )

        if payment_action_ids:
            background_tasks.add_task(
                check_payment_evidence_after_review, request, payment_action_ids
            )
        result = _serialize_action_with_siblings(db, action)
        if confirmation_warning:
            result["confirmation_warning"] = confirmation_warning
        return result
    finally:
        db.close()


@router.post("/completion-notes/drain")
async def drain_document_completion_notes(request: Request) -> dict[str, Any]:
    """Run durable completion-note projection; uncertain writes are read back only."""
    from doc_intelligence_hub.modules.action_queue.completion_notes import drain_completion_notes

    _sync_action_queue_settings(request)
    if not action_queue_settings.write_to_paperless:
        return {"examined": 0, "delivered": 0, "disabled": True}
    init_db()
    db = get_session()
    client = make_paperless_client(request, timeout=15.0)
    try:
        return await drain_completion_notes(db, client)
    finally:
        await client.aclose()
        db.close()


@router.post("/completion-notes/{projection_id}/retry")
async def retry_document_completion_note(
    projection_id: str,
    body: CompletionNoteRetryRequest,
) -> dict[str, str]:
    """Permit a retry only after the operator has checked the ambiguous write."""
    if not body.confirmed_missing:
        raise HTTPException(status_code=422, detail="Confirm the note is absent in Paperless.")
    init_db()
    db = get_session()
    try:
        changed = db.execute(
            update(CompletionNoteProjection)
            .where(
                CompletionNoteProjection.id == projection_id,
                CompletionNoteProjection.state == "uncertain",
            )
            .values(state="pending", updated_at=datetime.utcnow(), last_error=None)
        ).rowcount
        if not changed:
            if not db.get(CompletionNoteProjection, projection_id):
                raise HTTPException(status_code=404, detail="Completion note not found")
            raise HTTPException(status_code=409, detail="This completion note is not uncertain.")
        db.commit()
        return {"state": "pending"}
    finally:
        db.close()


@router.get("/documents/{document_id}/history")
async def document_history(request: Request, document_id: int) -> dict[str, Any]:
    """Return recorded Paperless notes and OWL action events for this document."""
    init_db()
    db = get_session()
    client = make_paperless_client(request, timeout=15.0)
    try:
        try:
            notes = await client.get_document_notes(document_id)
        except Exception as exc:
            raise HTTPException(
                status_code=502, detail=f"Could not load Paperless notes: {exc}"
            ) from exc
        events = [
            {
                "id": f"paperless-{note.get('id')}",
                "source": "paperless",
                "kind": "note",
                "created_at": note.get("created"),
                "text": note.get("note", ""),
            }
            for note in notes
        ]
        previously_linked = db.query(ActionLifecycleEvent.action_id).filter(
            ActionLifecycleEvent.event_type == "source_replaced",
            ActionLifecycleEvent.details["previous_document_id"].as_integer() == document_id,
        )
        rows = (
            db.query(ActionLifecycleEvent, Action)
            .join(Action, Action.id == ActionLifecycleEvent.action_id)
            .filter(or_(Action.document_id == document_id, Action.id.in_(previously_linked)))
            .order_by(Action.id, ActionLifecycleEvent.id.desc())
            .all()
        )
        document_at_event: dict[int, int] = {}
        for event, action in rows:
            current_document = document_at_event.setdefault(action.id, action.document_id)
            previous_document = (event.details or {}).get("previous_document_id")
            belongs = current_document == document_id or (
                event.event_type == "source_replaced" and previous_document == document_id
            )
            if belongs:
                events.append(
                    {
                        "id": f"owl-{event.id}",
                        "source": "owl",
                        "kind": "action",
                        "created_at": serialize_utc_datetime(event.created_at),
                        "action_id": action.id,
                        "action_title": action.title,
                        "event_type": event.event_type,
                        "previous_status": event.previous_status,
                        "new_status": event.new_status,
                        "actor": event.actor,
                        "details": event.details or {},
                    }
                )
            if event.event_type == "source_replaced" and previous_document is not None:
                document_at_event[action.id] = previous_document

        def event_time(event: dict[str, Any]) -> datetime:
            try:
                parsed = datetime.fromisoformat(
                    (event.get("created_at") or "").replace("Z", "+00:00")
                )
                return (
                    parsed.replace(tzinfo=UTC) if parsed.tzinfo is None else parsed.astimezone(UTC)
                )
            except ValueError:
                return datetime.min.replace(tzinfo=UTC)

        events.sort(key=event_time, reverse=True)
        projections = (
            db.query(CompletionNoteProjection)
            .filter_by(document_id=document_id)
            .filter(CompletionNoteProjection.state != "delivered")
            .order_by(CompletionNoteProjection.completed_at.desc())
            .all()
        )
        return {
            "events": events,
            "completion_notes": [
                {
                    "id": item.id,
                    "action_title": item.action_title,
                    "state": item.state,
                    "last_error": item.last_error,
                }
                for item in projections
            ],
        }
    finally:
        await client.aclose()
        db.close()


@router.post("/documents/{document_id}/notes")
async def create_document_note(
    request: Request,
    document_id: int,
    body: ActionNoteCreateRequest,
) -> dict[str, Any]:
    """Append a shared document note directly to Paperless."""
    _sync_action_queue_settings(request)
    if not action_queue_settings.write_to_paperless:
        raise HTTPException(status_code=409, detail="Paperless writes are disabled")
    client = make_paperless_client(request, timeout=15.0)
    try:
        try:
            return {"note": await client.create_document_note(document_id, body.note)}
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Could not confirm the Paperless note was saved; check Paperless before retrying: {exc}",
            ) from exc
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/notes")
async def document_notes(request: Request, document_id: int) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=15.0)
    try:
        try:
            return {"notes": await client.get_document_notes(document_id)}
        except Exception as exc:
            raise HTTPException(
                status_code=502, detail=f"Could not load Paperless notes: {exc}"
            ) from exc
    finally:
        await client.aclose()


@router.get("/actions/{action_id}/notes")
async def get_action_notes(request: Request, action_id: int) -> dict[str, Any]:
    """Return native Paperless notes for an action's source document."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        if action.document_id is None:
            return {"notes": []}

        try:
            client = make_paperless_client(request, timeout=15.0)
            notes = await client.get_document_notes(action.document_id)
        except Exception as exc:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=502,
                detail=f"Could not load Paperless notes: {exc}",
            ) from exc
        return {"notes": notes}
    finally:
        db.close()


@router.post("/actions/{action_id}/notes")
async def create_action_note(
    request: Request,
    action_id: int,
    body: ActionNoteCreateRequest,
) -> dict[str, Any]:
    """Append a native Paperless note to an action's source document."""
    _sync_action_queue_settings(request)
    if not action_queue_settings.write_to_paperless:
        from fastapi import HTTPException

        raise HTTPException(status_code=409, detail="Paperless writes are disabled")

    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        if action.document_id is None:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=409,
                detail="This action has no Paperless document for notes.",
            )

        try:
            client = make_paperless_client(request, timeout=15.0)
            note = await client.create_document_note(action.document_id, body.note)
        except Exception as exc:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=502,
                detail=f"Could not save the Paperless note: {exc}",
            ) from exc
        return {"note": note}
    finally:
        db.close()


@router.get("/actions/{action_id}/link-candidates")
async def list_action_link_candidates(
    request: Request,
    action_id: int,
    q: str | None = None,
    limit: int = 10,
) -> dict[str, Any]:
    """Suggest related actions and search Paperless documents for manual linking."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        suggestions = suggest_related_actions(
            db,
            action,
            query=q,
            limit=max(1, min(limit, 25)),
        )
        candidates = [
            {
                "kind": "action",
                "action": _serialize_action_with_siblings(db, candidate["action"]),
                "score": candidate["score"],
                "reasons": candidate["reasons"],
            }
            for candidate in suggestions
        ]
        if q and q.strip():
            try:
                paperless = make_paperless_client(request, timeout=15.0)
                documents, metadata, custom_fields = await asyncio.gather(
                    paperless.list_documents(
                        query=q.strip(),
                        limit=max(1, min(limit, 25)),
                    ),
                    paperless.fetch_all_metadata(),
                    paperless.list_custom_fields(),
                )
            except httpx.HTTPStatusError as exc:
                from fastapi import HTTPException

                if exc.response.status_code == 400:
                    diagnostics = _paperless_query_diagnostics(exc.response)
                    raise HTTPException(
                        status_code=400,
                        detail={
                            "code": "invalid_paperless_query",
                            "message": "Paperless rejected the advanced search query.",
                            "details": {"query": diagnostics},
                        },
                    ) from exc
                raise HTTPException(
                    status_code=502,
                    detail=f"Paperless document search failed: {exc}",
                ) from exc
            except Exception as exc:
                from fastapi import HTTPException

                raise HTTPException(
                    status_code=502,
                    detail=f"Paperless document search failed: {exc}",
                ) from exc

            correspondents, _, document_types = metadata
            metadata_schema = resolve_metadata_schema(
                custom_fields,
                (
                    MetadataFieldKey.DOCUMENT_AMOUNT,
                    MetadataFieldKey.DOCUMENT_DUE_DATE,
                    MetadataFieldKey.ACCOUNT_IDENTIFIER,
                    MetadataFieldKey.INVOICE_NUMBER,
                ),
            )
            action_document_ids = {
                row[0]
                for row in db.query(Action.document_id).filter(Action.document_id.isnot(None))
            }
            linked_document_ids = {
                document["document_id"] for document in linked_documents(db, action)
            }
            for document in documents:
                document_id = int(document["id"])
                if document_id in action_document_ids or document_id in linked_document_ids:
                    continue
                document_custom_fields = document.get("custom_fields") or []
                amount = resolve_metadata_value(
                    MetadataFieldKey.DOCUMENT_AMOUNT,
                    document_custom_fields,
                    metadata_schema,
                ).value
                due_date = resolve_metadata_value(
                    MetadataFieldKey.DOCUMENT_DUE_DATE,
                    document_custom_fields,
                    metadata_schema,
                ).value
                reference_number = resolve_metadata_value(
                    MetadataFieldKey.INVOICE_NUMBER,
                    document_custom_fields,
                    metadata_schema,
                ).value
                document_payload = {
                    "id": document_id,
                    "title": document.get("title") or f"Document #{document_id}",
                    "document_type": document.get("document_type_name")
                    or _resolve_metadata_name(document.get("document_type"), document_types),
                    "correspondent": document.get("correspondent_name")
                    or _resolve_metadata_name(document.get("correspondent"), correspondents),
                    "document_date": document.get("created"),
                    "amount": float(amount) if amount is not None else None,
                    "due_date": due_date,
                    "reference_number": reference_number,
                    "thumbnail_url": (f"/api/statements/documents/{document_id}/thumb"),
                    "paperless_url": _build_preview_url(document_id),
                }
                document_payload["document_summary"] = build_document_summary(
                    {
                        **document_payload,
                        "document_type_name": document_payload["document_type"],
                    }
                )
                candidates.append(
                    {
                        "kind": "document",
                        "document": document_payload,
                        "score": 0.0,
                        "reasons": ["Paperless document search result"],
                    }
                )
        return {
            "action_id": action_id,
            "candidates": candidates,
        }
    finally:
        db.close()


@router.post("/actions/{action_id}/replace-source")
async def replace_source_document(
    request: Request, action_id: int, body: ActionSourceReplacementRequest
) -> dict[str, Any]:
    """Explicitly replace the source of one action, retaining its original evidence and history."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise HTTPException(404, detail="Action not found.")
        if action.version != body.version:
            raise HTTPException(409, detail="Action changed. Refresh before linking a replacement.")
        if action.document_id == body.document_id:
            raise HTTPException(422, detail="Choose a different Paperless document.")
        client = make_paperless_client(request, timeout=15.0)
        try:
            document = await client.get_document(body.document_id)
            correspondents, tags, document_types = await client.fetch_all_metadata()
        except DOCUMENT_ACCESS_ERRORS as exc:
            raise_document_access_error(exc, body.document_id)
        reserved = (
            db.query(Action)
            .filter(Action.id == action_id, Action.version == body.version)
            .update({Action.version: Action.version + 1}, synchronize_session=False)
        )
        if reserved != 1:
            raise HTTPException(409, detail="Action changed. Refresh before linking a replacement.")
        db.refresh(action)
        previous_document_id = action.document_id
        previous_title = action.document_title
        document = {
            **document,
            "correspondent_name": _resolve_metadata_name(
                document.get("correspondent"), correspondents
            ),
            "document_type_name": _resolve_metadata_name(
                document.get("document_type"), document_types
            ),
            "tag_names": _resolve_document_tags(document, tags),
        }
        replace_action_source(db, action, document)
        db.add(
            ActionLifecycleEvent(
                action_id=action.id,
                event_type="source_replaced",
                previous_status=action.status,
                new_status=action.status,
                action_version=action.version,
                details={
                    "previous_document_id": previous_document_id,
                    "previous_document_title": previous_title,
                    "document_id": body.document_id,
                    "document_title": action.document_title,
                },
            )
        )
        db.commit()
        return _serialize_action_with_siblings(db, action)
    finally:
        db.close()


def _require_distinct_merge(db: Any, primary: Action, related: Action) -> None:
    """Refuse to merge two obligations that may each prove the same payment."""
    if (
        primary.action_type != "PAY"
        or related.action_type != "PAY"
        or related.superseded_by_action_id is not None
        or primary.document_id == related.document_id
        or not primary.obligation_id
        or not related.obligation_id
        or primary.obligation_id == related.obligation_id
    ):
        return
    ours = other_payment_proofs(db, primary.obligation_id, 0)
    theirs = other_payment_proofs(db, related.obligation_id, 0)
    # The very same proof documents on both sides are only counted once.
    if ours and theirs and (ours != theirs or None in ours):
        proofs = list(dict.fromkeys(ours + theirs))
        raise HTTPException(status_code=409, detail=distinct_payment_detail(primary.id, proofs))


def _link_proof_role(db: Any, action: Action, document: dict[str, Any], *, confirmed: bool) -> str:
    """Return the role to link with, refusing an unconfirmed second count of a payment."""
    document_id = int(document["id"])
    counted = counted_obligations(db, document_id)
    if action.obligation_id in counted:
        # A retry must not demote a proof the operator already chose.
        return "receipt"
    role = linked_document_role(document)
    if counted and document_id != action.document_id:
        raise HTTPException(
            status_code=409,
            detail="This payment proof is already counted on another payment action.",
        )
    if role == "receipt" and document_id != action.document_id and not confirmed:
        proofs = (
            other_payment_proofs(db, action.obligation_id, document_id)
            if action.obligation_id
            else []
        )
        if proofs:
            raise HTTPException(
                status_code=409,
                detail=distinct_payment_detail(action.id, proofs),
            )
    return role


@router.post("/actions/{action_id}/link")
async def link_action_document(
    request: Request,
    action_id: int,
    body: ActionLinkRequest,
) -> dict[str, Any]:
    """Explicitly link another action or Paperless document to this obligation."""
    from fastapi import HTTPException

    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        primary = db.query(Action).filter_by(id=action_id).first()
        if not primary:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        if body.related_action_id is not None:
            related = db.query(Action).filter_by(id=body.related_action_id).first()
            if not related:
                raise HTTPException(status_code=404, detail="Related action was not found")
            lock_payment_coverage(db)
            if not body.confirm_distinct_payment:
                _require_distinct_merge(db, primary, related)
            try:
                manually_link_actions(db, primary, related)
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            related.version = (related.version or 1) + 1
            db.commit()
            await sync_action_status(
                db,
                related,
                related.status,
                logger=logging.getLogger(__name__),
            )
        else:
            try:
                paperless = make_paperless_client(request, timeout=15.0)
                document, metadata, custom_fields = await asyncio.gather(
                    paperless.get_document(body.related_document_id),
                    paperless.fetch_all_metadata(),
                    paperless.list_custom_fields(),
                )
                correspondents, _, document_types = metadata
                metadata_schema = resolve_metadata_schema(
                    custom_fields,
                    (
                        MetadataFieldKey.DOCUMENT_AMOUNT,
                        MetadataFieldKey.ACCOUNT_IDENTIFIER,
                        MetadataFieldKey.INVOICE_NUMBER,
                    ),
                )
                document = {
                    **document,
                    "correspondent_name": document.get("correspondent_name")
                    or _resolve_metadata_name(document.get("correspondent"), correspondents),
                    "document_type_name": document.get("document_type_name")
                    or _resolve_metadata_name(document.get("document_type"), document_types),
                    "document_amount": resolve_metadata_value(
                        MetadataFieldKey.DOCUMENT_AMOUNT,
                        document.get("custom_fields") or [],
                        metadata_schema,
                    ).value,
                    "account_identifier": resolve_metadata_value(
                        MetadataFieldKey.ACCOUNT_IDENTIFIER,
                        document.get("custom_fields") or [],
                        metadata_schema,
                    ).value,
                    "invoice_number": resolve_metadata_value(
                        MetadataFieldKey.INVOICE_NUMBER,
                        document.get("custom_fields") or [],
                        metadata_schema,
                    ).value,
                }
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            except Exception as exc:
                raise HTTPException(
                    status_code=502,
                    detail=f"Could not load the Paperless document: {exc}",
                ) from exc
            lock_payment_coverage(db)
            role = _link_proof_role(db, primary, document, confirmed=body.confirm_distinct_payment)
            try:
                manually_link_document(db, primary, document, role=role)
            except ValueError as exc:
                raise HTTPException(status_code=409, detail=str(exc)) from exc
            db.commit()
        primary.version = (primary.version or 1) + 1
        db.commit()
        try:
            process_manual_relationship_intents(db)
        except Exception as exc:
            logger.exception("Could not sync saved manual relationship")
            raise HTTPException(
                status_code=503,
                detail="Link saved, but document relationship synchronization is pending.",
            ) from exc
        db.refresh(primary)
        projection_ids = obligation_projection_document_ids(
            db,
            {primary.obligation_id} if primary.obligation_id else set(),
        )
        projection = await _project_obligation_documents(request, db, projection_ids)
        return {
            **_serialize_action_with_siblings(db, primary),
            "obligation_projection": projection,
        }
    finally:
        db.close()


@router.delete("/actions/{action_id}/links/{document_id}")
async def unlink_action_document(
    request: Request,
    action_id: int,
    document_id: int,
) -> dict[str, Any]:
    """Remove a mistaken obligation link without deleting either Paperless document."""
    from fastapi import HTTPException

    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        primary = db.query(Action).filter_by(id=action_id).first()
        if not primary:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        obligation_id = primary.obligation_id
        try:
            restored_actions = unlink_document(db, primary, document_id)
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc

        primary.version = (primary.version or 1) + 1
        db.commit()
        try:
            process_manual_relationship_intents(db)
        except Exception as exc:
            logger.exception("Could not sync removed manual relationship")
            raise HTTPException(
                status_code=503,
                detail="Unlink saved, but document relationship synchronization is pending.",
            ) from exc
        for restored in restored_actions:
            await sync_action_status(
                db,
                restored,
                restored.status,
                logger=logging.getLogger(__name__),
            )
        db.refresh(primary)
        projection_ids = obligation_projection_document_ids(
            db,
            {obligation_id} if obligation_id else set(),
        )
        projection_ids.add(document_id)
        projection = await _project_obligation_documents(request, db, projection_ids)
        return {
            **_serialize_action_with_siblings(db, primary),
            "obligation_projection": projection,
        }
    finally:
        db.close()


@router.post("/obligations/reconcile-projections")
async def reconcile_obligation_projections(request: Request) -> dict[str, Any]:
    """Idempotently rebuild every OWL-owned obligation field in Paperless."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        process_manual_relationship_intents(db)
        document_ids = obligation_projection_document_ids(db)
        return await _project_obligation_documents(request, db, document_ids)
    finally:
        db.close()


@router.get("/actions/{action_id}/siblings")
async def list_action_siblings(request: Request, action_id: int) -> dict[str, Any]:
    """Return every action inferred from the same Paperless document."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        siblings = (
            db.query(Action)
            .filter_by(document_id=action.document_id)
            .order_by(Action.action_index.asc(), Action.id.asc())
            .all()
        )
        return {
            "document_id": action.document_id,
            "actions": [_serialize_action_with_siblings(db, sibling) for sibling in siblings],
        }
    finally:
        db.close()


@router.post("/actions/{action_id}/split")
async def split_action(
    request: Request, action_id: int, body: ActionCreateRequest
) -> dict[str, Any]:
    """Create a new independently managed action for the same document."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        source = db.query(Action).filter_by(id=action_id).first()
        if not source:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        max_index = max(
            (
                sibling.action_index
                for sibling in db.query(Action).filter_by(document_id=source.document_id).all()
                if sibling.action_index is not None
            ),
            default=-1,
        )
        new_action = Action(
            document_id=source.document_id,
            document_title=source.document_title,
            correspondent=source.correspondent,
            document_date=source.document_date,
            document_type=source.document_type,
            tags=source.tags,
            action_type=body.action_type,
            title=body.title.strip(),
            summary=body.summary,
            due_date=body.due_date,
            amount=body.amount if "amount" in body.model_fields_set else source.amount,
            payee_or_owner=body.payee_or_owner,
            reference=body.reference,
            document_amount=source.document_amount,
            document_due_date=source.document_due_date,
            document_amount_overridden=source.document_amount_overridden,
            document_due_date_overridden=source.document_due_date_overridden,
            urgency=body.urgency,
            confidence=source.confidence,
            status="pending",
            action_ready=True,
            review_state="ready",
            action_index=max(max_index + 1, 1000),
            is_primary=False,
            parent_action_id=source.id,
            origin="user",
            human_reviewed=True,
            version=1,
        )
        refresh_recommended_cta(new_action)
        recalculate_action_risk(new_action)
        db.add(new_action)
        db.flush()
        mark_human_corrections(
            new_action,
            {
                "action_type",
                "title",
                "summary",
                "due_date",
                "amount",
                "urgency",
                "payee_or_owner",
                "reference",
            },
        )
        if new_action.action_type == "PAY":
            associate_pay_action(db, new_action, {"id": new_action.document_id})
            refresh_payment_obligation(db, new_action)
        db.commit()
        db.refresh(new_action)
        import logging

        await sync_action_status(
            db,
            new_action,
            "pending",
            logger=logging.getLogger(__name__),
        )
        return _serialize_action_with_siblings(db, new_action)
    finally:
        db.close()


@router.post("/actions/{action_id}/merge")
async def merge_actions(
    request: Request, action_id: int, body: ActionMergeRequest
) -> dict[str, Any]:
    """Merge sibling actions while preserving the selected survivor's identity."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        from fastapi import HTTPException

        survivor = db.query(Action).filter_by(id=action_id).first()
        if not survivor:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        if action_id in body.absorbed_action_ids:
            raise HTTPException(status_code=422, detail="A survivor cannot absorb itself")
        absorbed = db.query(Action).filter(Action.id.in_(body.absorbed_action_ids)).all()
        if len(absorbed) != len(set(body.absorbed_action_ids)):
            raise HTTPException(
                status_code=404, detail="One or more absorbed actions were not found"
            )
        if any(action.document_id != survivor.document_id for action in absorbed):
            raise HTTPException(status_code=422, detail="Only sibling actions can be merged")
        if any(action.superseded_by_action_id is not None for action in absorbed):
            raise HTTPException(status_code=409, detail="An absorbed action was already merged")
        if any(action.item_type for action in [survivor, *absorbed]):
            raise HTTPException(
                status_code=409,
                detail="Loan and account items must remain separate; correct each item individually.",
            )

        selected = [survivor, *absorbed]
        merge_fields = ("action_type", "title", "summary", "due_date", "amount", "urgency")
        conflicts = {
            field_name
            for field_name in merge_fields
            if len({getattr(action, field_name) for action in selected}) > 1
        }
        unresolved = conflicts - body.model_fields_set
        if unresolved:
            raise HTTPException(
                status_code=422,
                detail={
                    "error": "merge_conflicts",
                    "fields": sorted(unresolved),
                    "message": "Choose the surviving value for every conflicting field.",
                },
            )
        for field_name in merge_fields:
            if field_name in body.model_fields_set:
                setattr(survivor, field_name, getattr(body, field_name))
        mark_human_corrections(survivor, set(merge_fields).intersection(body.model_fields_set))
        refresh_payment_obligation(db, survivor)
        if any(action.is_primary for action in absorbed):
            survivor.is_primary = True
        for action in absorbed:
            action.superseded_by_action_id = survivor.id
            action.status = "dismissed"
            action.action_ready = False
            action.review_state = "resolved_no_action"
            action.version = (action.version or 1) + 1
        survivor.version = (survivor.version or 1) + 1
        refresh_recommended_cta(survivor)
        recalculate_action_risk(survivor)
        db.commit()
        import logging

        await sync_action_status(
            db,
            survivor,
            survivor.status,
            logger=logging.getLogger(__name__),
        )
        return _serialize_action_with_siblings(db, survivor)
    finally:
        db.close()


@router.post("/actions/{action_id}/review")
async def send_action_to_review(request: Request, action_id: int) -> dict[str, Any]:
    """Route a trusted action back to Needs Review without changing lifecycle."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        route_action_to_review(db, action, reason="User requested action-classification review")
        action.version = (action.version or 1) + 1
        db.commit()
        try:
            await project_action_metadata(action, action_status=None)
        except Exception as exc:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=502,
                detail=(
                    "Action moved to Needs Review, but stale Paperless action "
                    f"metadata could not be cleared: {exc}"
                ),
            ) from exc
        return _serialize_action(action)
    finally:
        db.close()


@router.post("/actions/{action_id}/file")
async def file_action(request: Request, action_id: int) -> dict[str, Any]:
    """File a FILE/ARCHIVE item in Paperless and complete it at the source."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        try:
            await file_action_in_paperless(db, action)
        except PermissionError as exc:
            from fastapi import HTTPException

            raise HTTPException(status_code=409, detail=str(exc)) from exc
        except ValueError as exc:
            from fastapi import HTTPException

            raise HTTPException(status_code=422, detail=str(exc)) from exc
        except Exception as exc:
            from fastapi import HTTPException

            db.rollback()
            raise HTTPException(
                status_code=502,
                detail=f"Paperless filing failed; OWL action remains open: {exc}",
            ) from exc
        return _serialize_action(action)
    finally:
        db.close()


# Bulk action mapping: request action → DB status
_BULK_ACTION_STATUS: dict[str, str] = {
    "complete": "completed",
    "dismiss": "dismissed",
    "reopen": "pending",
    "acknowledge": "acknowledged",
    "snooze": "snoozed",
    "not_an_action": "not_an_action",
}


@router.post("/actions/bulk")
async def bulk_action(
    request: Request, body: BulkActionRequest, background_tasks: BackgroundTasks
) -> dict[str, Any]:
    """Apply an action to multiple action queue items at once.

    Also syncs status changes to Paperless custom fields (best-effort).
    """
    from fastapi import HTTPException

    from doc_intelligence_hub.api.arrival_payment_evidence import (
        check_payment_evidence_after_review,
        prepare_review_payment_checks,
    )

    _sync_action_queue_settings(request)
    target_status = _BULK_ACTION_STATUS.get(body.action)
    if not target_status:
        raise HTTPException(status_code=400, detail=f"Unknown action: {body.action}")
    snoozed_until = (
        datetime.fromisoformat(body.snoozed_until)
        if body.action == "snooze" and body.snoozed_until
        else None
    )

    init_db()
    db = get_session()
    try:
        query = db.query(Action).filter(Action.id.in_(body.action_ids))
        if body.source_removed_document_id is not None:
            query = query.filter(
                Action.document_id == body.source_removed_document_id,
                Action.status.in_(["pending", "acknowledged"]),
            )
        actions = query.all()
        if not actions:
            raise HTTPException(status_code=404, detail="No matching actions found")
        if body.action == "complete" and any(
            (action.action_type or "").upper() in {"FILE", "ARCHIVE"} for action in actions
        ):
            raise HTTPException(
                status_code=409,
                detail="FILE and ARCHIVE work must use the source filing action",
            )

        affected = 0
        sync_actions: list[Action] = []
        newly_ready: list[Action] = []
        for action in actions:
            if action.status == target_status:
                if action.last_synced_status != target_status:
                    sync_actions.append(action)
                continue
            if target_status == "not_an_action":
                record_action_feedback(db, action, feedback_type="not_an_action")
            else:
                previous_status = action.status
                transition_action_status(
                    action,
                    target_status,
                    snoozed_until=snoozed_until,
                )
                if previous_status == "not_an_action" and target_status == "pending":
                    mark_action_ready(action)
                    newly_ready.append(action)
                action.version = (action.version or 1) + 1
                sync_obligation_status(db, action)
                db.add(
                    ActionLifecycleEvent(
                        action_id=action.id,
                        event_type="status_changed",
                        previous_status=previous_status,
                        new_status=target_status,
                        action_version=action.version,
                        details={
                            "reason": "Source document removed; work no longer needed.",
                            "document_id": body.source_removed_document_id,
                        }
                        if body.source_removed_document_id is not None
                        else {},
                    )
                )
            affected += 1
            sync_actions.append(action)

        payment_action_ids = prepare_review_payment_checks(db, newly_ready)
        db.commit()

        # Sync status to Paperless for affected actions (best-effort)
        if sync_actions and body.source_removed_document_id is None:
            import logging

            log = logging.getLogger(__name__)
            for action in sync_actions:
                await sync_action_status(db, action, target_status, logger=log)

        if payment_action_ids:
            background_tasks.add_task(
                check_payment_evidence_after_review, request, payment_action_ids
            )
        return {"affected": affected, "action": body.action}
    finally:
        db.close()


@router.post("/actions/recalculate-risk")
async def recalculate_risk(request: Request) -> dict[str, Any]:
    """Recalculate risk_score for all pending actions.

    Use this to backfill scores for actions created before risk scoring
    was implemented, or to refresh scores when due dates have shifted.
    """
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        pending_actions = db.query(Action).filter_by(status="pending").all()
        changed = recalculate_risk_scores(pending_actions)
        db.commit()
        return {
            "total_pending": len(pending_actions),
            "scores_updated": changed,
        }
    finally:
        db.close()


class RefreshMetadataRequest(BaseModel):
    status_filter: str | None = Field(
        default=None,
        pattern=r"^(pending|acknowledged|completed|dismissed|snoozed|not_an_action)$",
        description="Only refresh actions with this status (default: all)",
    )
    limit: int | None = Field(default=None, ge=1, le=1000, description="Max actions to refresh")
    force: bool = Field(
        default=False,
        description="Re-fetch even if metadata fields are already populated",
    )


def _resolve_metadata_name(value: Any, names: dict[int, str]) -> str | None:
    if value is None:
        return None
    if isinstance(value, int):
        return names.get(value, str(value))
    return str(value) or None


def _resolve_document_tags(document: dict[str, Any], tags: dict[int, str]) -> list[str]:
    tag_names = document.get("tag_names")
    if isinstance(tag_names, list):
        return [str(tag) for tag in tag_names]

    raw_tags = document.get("tags")
    if not isinstance(raw_tags, list):
        return []
    return [tags.get(tag, str(tag)) if isinstance(tag, int) else str(tag) for tag in raw_tags]


def _replace_action_metadata(
    action: Action,
    document: dict[str, Any],
    correspondents: dict[int, str],
    tags: dict[int, str],
    document_types: dict[int, str],
    metadata_schema: ResolvedMetadataSchema | None = None,
) -> bool:
    """Replace an action's Paperless snapshot with current document metadata."""
    values: dict[str, Any] = {}
    suggestions_changed = False
    document_title = document.get("title")
    if document_title is not None:
        values["document_title"] = str(document_title)
    values["correspondent"] = _resolve_metadata_name(document.get("correspondent"), correspondents)
    values["document_date"] = _parse_date_safe(document.get("created"))
    values["document_type"] = _resolve_metadata_name(document.get("document_type"), document_types)
    values["tags"] = _resolve_document_tags(document, tags)
    if metadata_schema is not None:
        document_custom_fields = document.get("custom_fields") or []
        if metadata_schema.field(MetadataFieldKey.DOCUMENT_AMOUNT).canonical_id is not None:
            amount = resolve_metadata_value(
                MetadataFieldKey.DOCUMENT_AMOUNT,
                document_custom_fields,
                metadata_schema,
            ).value
            current_amount = float(amount) if amount is not None else None
            values["document_amount"] = current_amount
            if not action.item_type:
                suggestions_changed = propose_action_value(
                    action,
                    "amount",
                    current_amount,
                    source="document",
                    reason=f"Document #{action.document_id} has a different Document Amount.",
                )
            values["document_amount_overridden"] = (
                action.document_amount_overridden or current_amount != action.document_amount
            )
        if metadata_schema.field(MetadataFieldKey.DOCUMENT_DUE_DATE).canonical_id is not None:
            due_date = resolve_metadata_value(
                MetadataFieldKey.DOCUMENT_DUE_DATE,
                document_custom_fields,
                metadata_schema,
            ).value
            values["document_due_date"] = (
                _parse_date_safe(due_date) if isinstance(due_date, str) else due_date
            )
            values["document_due_date_overridden"] = True
    if not suggestions_changed and all(
        getattr(action, field) == value for field, value in values.items()
    ):
        return False
    for field, value in values.items():
        setattr(action, field, value)
    if "amount" in values:
        recalculate_action_risk(action)
        refresh_recommended_cta(action)
    action.updated_at = datetime.utcnow()
    action.version = (action.version or 1) + 1
    return True


def _refresh_document_action_metadata(
    db: Session,
    document: dict[str, Any],
    correspondents: dict[int, str],
    tags: dict[int, str],
    document_types: dict[int, str],
    metadata_schema: ResolvedMetadataSchema | None = None,
) -> int:
    actions = db.query(Action).filter_by(document_id=int(document["id"])).all()
    return sum(
        _replace_action_metadata(
            action, document, correspondents, tags, document_types, metadata_schema
        )
        for action in actions
    )


@router.get("/actions/{action_id}/refresh")
async def refresh_action_from_paperless(request: Request, action_id: int) -> dict[str, Any]:
    """Replace one action's stored document metadata with the current Paperless values."""
    from fastapi import HTTPException

    from doc_intelligence_hub.core.paperless import PaperlessClient

    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")

        client = PaperlessClient(
            base_url=action_queue_settings.paperless_url,
            token=action_queue_settings.paperless_api_token,
        )
        try:
            correspondents, tags, document_types = await client.fetch_all_metadata()
            custom_fields = await client.list_custom_fields()
            document = await client.get_document(action.document_id)
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=(
                    f"Failed to refresh action {action_id} from Paperless "
                    f"document {action.document_id}: {exc}"
                ),
            ) from exc

        metadata_schema = resolve_metadata_schema(
            custom_fields,
            (MetadataFieldKey.DOCUMENT_AMOUNT, MetadataFieldKey.DOCUMENT_DUE_DATE),
        )
        _refresh_document_action_metadata(
            db, document, correspondents, tags, document_types, metadata_schema
        )
        db.commit()
        db.refresh(action)
        return _serialize_action_with_siblings(db, action)
    finally:
        db.close()


@router.post("/actions/refresh-metadata")
async def refresh_metadata_from_paperless(
    request: Request, body: RefreshMetadataRequest
) -> dict[str, Any]:
    """Refresh cached document metadata from Paperless.

    Fetches current metadata from the Paperless API and updates the local action
    database. No AI/LLM call is made — this only reads Paperless document metadata.
    Use this to backfill metadata columns for actions created before these fields
    were added, or to pick up changes made in Paperless after initial ingestion.
    """
    import logging

    from doc_intelligence_hub.core.paperless import PaperlessClient

    _sync_action_queue_settings(request)

    init_db()
    db = get_session()
    log = logging.getLogger(__name__)

    try:
        # Build query for actions to refresh
        query = db.query(Action)

        if body.status_filter:
            query = query.filter_by(status=body.status_filter)

        if not body.force:
            # Only actions missing at least one metadata field
            query = query.filter(
                (Action.document_date == None)  # noqa: E711
                | (Action.document_type == None)  # noqa: E711
                | (Action.tags == None)  # noqa: E711
            )

        query = query.order_by(Action.created_at.asc())

        if body.limit:
            query = query.limit(body.limit)

        actions_to_refresh = query.all()

        if not actions_to_refresh:
            return {"updated": 0, "failed": 0, "message": "No actions need metadata refresh."}

        # Collect unique document IDs to fetch
        doc_ids = list({a.document_id for a in actions_to_refresh})

        # Build metadata lookup caches from Paperless
        client = PaperlessClient(
            base_url=action_queue_settings.paperless_url,
            token=action_queue_settings.paperless_api_token,
        )
        correspondents, tags_map, doc_types = await client.fetch_all_metadata()
        metadata_schema = (
            resolve_metadata_schema(
                await client.list_custom_fields(),
                (MetadataFieldKey.DOCUMENT_AMOUNT, MetadataFieldKey.DOCUMENT_DUE_DATE),
            )
            if body.force
            else None
        )

        # Fetch each document's metadata from Paperless (batched with rate limiting)
        doc_metadata: dict[int, dict] = {}
        fetch_errors: list[dict[str, Any]] = []
        for doc_id in doc_ids:
            try:
                doc = await client.get_document(doc_id)
                doc_metadata[doc_id] = doc
            except Exception as exc:
                fetch_errors.append({"document_id": doc_id, "error": str(exc)})
                log.warning("refresh-metadata: failed to fetch doc_id=%s: %s", doc_id, exc)
            await asyncio.sleep(0.05)  # Light rate limiting

        # Update actions with fresh metadata
        updated = 0
        skipped = 0
        for action in actions_to_refresh:
            doc = doc_metadata.get(action.document_id)
            if not doc:
                skipped += 1
                continue

            if body.force:
                if _replace_action_metadata(
                    action, doc, correspondents, tags_map, doc_types, metadata_schema
                ):
                    updated += 1
                else:
                    skipped += 1
                continue

            changed = False

            # Document date (Paperless "created" field)
            new_date = _parse_date_safe(doc.get("created"))
            if new_date and action.document_date is None:
                action.document_date = new_date
                changed = True

            # Document type (resolve ID to name)
            doc_type_raw = doc.get("document_type")
            doc_type_name = None
            if doc_type_raw is not None:
                if isinstance(doc_type_raw, int):
                    doc_type_name = doc_types.get(doc_type_raw, str(doc_type_raw))
                else:
                    doc_type_name = str(doc_type_raw) if doc_type_raw else None
            if doc_type_name and action.document_type is None:
                action.document_type = doc_type_name
                changed = True

            # Tags (resolve IDs to names)
            tag_ids = doc.get("tags", [])
            if tag_ids:
                tag_names = [tags_map.get(tid, str(tid)) for tid in tag_ids if isinstance(tid, int)]
                if not tag_names:
                    # tag_names might already be strings
                    tag_names = [str(t) for t in doc.get("tag_names", tag_ids)]
            else:
                tag_names = [str(t) for t in doc.get("tag_names", [])]
            if tag_names and action.tags is None:
                action.tags = tag_names
                changed = True

            # Correspondent (resolve ID to name)
            corr_raw = doc.get("correspondent")
            corr_name = None
            if corr_raw is not None:
                if isinstance(corr_raw, int):
                    corr_name = correspondents.get(corr_raw, str(corr_raw))
                else:
                    corr_name = str(corr_raw) if corr_raw else None
            if corr_name and action.correspondent is None:
                action.correspondent = corr_name
                changed = True

            if changed:
                action.updated_at = datetime.utcnow()
                action.version = (action.version or 1) + 1
                updated += 1
            else:
                skipped += 1

        db.commit()

        return {
            "updated": updated,
            "skipped": skipped,
            "failed": len(fetch_errors),
            "total_candidates": len(actions_to_refresh),
            "unique_documents_fetched": len(doc_metadata),
            "errors": fetch_errors[:20],
        }
    finally:
        db.close()


def _parse_date_safe(date_str: str | None):
    """Parse a date string, returning None on failure."""
    if not date_str:
        return None
    try:
        from dateutil.parser import parse

        return parse(date_str).date()
    except (ValueError, TypeError):
        return None


class BackfillRequest(BaseModel):
    status_filter: str | None = Field(
        default=None,
        pattern=r"^(pending|completed|dismissed)$",
        description="Only backfill actions with this status (default: all unsynced)",
    )
    limit: int | None = Field(default=None, ge=1, le=500, description="Max actions to backfill")
    dry_run: bool = Field(
        default=True, description="Preview what would be written without modifying Paperless"
    )
    force: bool = Field(
        default=False, description="Re-sync even if last_synced_status is already set"
    )


@router.post("/actions/backfill")
async def backfill_paperless(request: Request, body: BackfillRequest) -> dict[str, Any]:
    """Re-write action metadata to Paperless custom fields without re-running AI analysis.

    Use this to fix Paperless after a bug in the enrichment step, or to sync
    actions that were created while write_to_paperless was disabled.

    This uses the action data already stored in DocIntel's database — no Ollama
    call is made.
    """
    import asyncio
    import logging

    from doc_intelligence_hub.modules.action_queue.enricher import PaperlessEnricher

    _sync_action_queue_settings(request)

    if not action_queue_settings.write_to_paperless and not body.dry_run:
        from fastapi import HTTPException

        raise HTTPException(
            status_code=400,
            detail="write_to_paperless is disabled in settings. Enable it or use dry_run mode.",
        )

    init_db()
    db = get_session()
    log = logging.getLogger(__name__)

    try:
        query = db.query(Action)

        if body.status_filter:
            query = query.filter_by(status=body.status_filter)

        query = query.order_by(Action.created_at.asc())
        actions_to_sync = query.all()
        if not body.force:
            actions_to_sync = [
                action
                for action in actions_to_sync
                if action.last_synced_status != document_action_status(db, action.document_id)
            ]
        if body.limit:
            actions_to_sync = actions_to_sync[: body.limit]

        if body.dry_run:
            return {
                "dry_run": True,
                "would_sync": len(actions_to_sync),
                "actions": [
                    {
                        "id": a.id,
                        "document_id": a.document_id,
                        "document_title": a.document_title,
                        "action_type": a.action_type,
                        "status": a.status,
                        "last_synced_status": a.last_synced_status,
                    }
                    for a in actions_to_sync
                ],
            }

        # Live run — write to Paperless
        enricher = PaperlessEnricher()
        await enricher.ensure_custom_fields_exist()

        synced = 0
        failed = 0
        errors: list[dict[str, Any]] = []

        actions_by_document: dict[int, list[Action]] = {}
        for action in actions_to_sync:
            actions_by_document.setdefault(action.document_id, []).append(action)

        for document_id, document_actions in actions_by_document.items():
            action = next(
                (candidate for candidate in document_actions if candidate.is_primary),
                document_actions[0],
            )
            try:
                # Reconstruct enrichment payload from stored action fields
                enrichment_data = {
                    "action_type": action.action_type,
                    "urgency": action.urgency or "LOW",
                    "due_date": action.due_date.isoformat() if action.due_date else None,
                    "amount": (
                        action.document_amount
                        if action.document_amount is not None
                        else action.amount
                    ),
                    "document_due_date": (
                        action.document_due_date.isoformat() if action.document_due_date else None
                    ),
                    "summary": action.summary or "",
                    "overall_confidence": action.confidence or 0,
                }

                await enricher.enrich_document(action.document_id, enrichment_data)

                aggregate_status = document_action_status(db, document_id)
                await enricher.sync_status(document_id, aggregate_status)

                siblings = db.query(Action).filter_by(document_id=document_id).all()
                for sibling in siblings:
                    sibling.last_synced_status = aggregate_status
                synced += len(document_actions)
                log.info(
                    "Backfill: doc_id=%s action_id=%s synced to Paperless (status=%s)",
                    document_id,
                    action.id,
                    aggregate_status,
                )
            except Exception as exc:
                failed += 1
                errors.append(
                    {
                        "action_id": action.id,
                        "document_id": action.document_id,
                        "error": str(exc),
                    }
                )
                log.warning(
                    "Backfill: doc_id=%s action_id=%s failed: %s",
                    action.document_id,
                    action.id,
                    exc,
                )

            # Brief pause to avoid hammering Paperless
            await asyncio.sleep(0.1)

        db.commit()

        return {
            "dry_run": False,
            "total_candidates": len(actions_to_sync),
            "synced": synced,
            "failed": failed,
            "errors": errors[:20],  # Cap error list to avoid huge responses
        }
    finally:
        db.close()


# ------------------------------------------------------------------
# Feedback endpoint — false positive / misclassification signals
# ------------------------------------------------------------------


class FeedbackRequest(BaseModel):
    feedback_type: str = Field(
        ...,
        pattern=r"^(not_an_action|misclassified|wrong_urgency|wrong_amount)$",
        description="Type of feedback signal",
    )
    corrected_action_type: str | None = Field(
        default=None,
        description="What the action type should be (for misclassified feedback)",
    )
    corrected_urgency: str | None = Field(
        default=None,
        description="What the urgency should be (for wrong_urgency feedback)",
    )
    corrected_amount: float | None = Field(
        default=None,
        description="What the amount should be (for wrong_amount feedback)",
    )
    reason: str | None = Field(default=None, description="Optional user explanation")


@router.post("/actions/{action_id}/feedback")
async def submit_feedback(
    request: Request, action_id: int, body: FeedbackRequest
) -> dict[str, Any]:
    """Submit feedback on an action item — trains the classifier over time.

    Feedback types:
    - not_an_action: This document doesn't require any action (false positive)
    - misclassified: The action type is wrong (for example, PAY should be REVIEW)
    - wrong_urgency: Urgency level is incorrect
    - wrong_amount: Extracted amount is wrong

    When feedback_type is 'not_an_action', the action status is also set to 'not_an_action'.
    """
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")

        try:
            corrected_amount_supplied = "corrected_amount" in body.model_fields_set
            if body.feedback_type == "wrong_amount":
                if not corrected_amount_supplied:
                    raise HTTPException(
                        status_code=422,
                        detail="corrected_amount is required for wrong_amount feedback",
                    )
            feedback, _ = record_action_feedback(
                db,
                action,
                feedback_type=body.feedback_type,
                corrected_action_type=body.corrected_action_type,
                corrected_urgency=body.corrected_urgency,
                corrected_amount=body.corrected_amount,
                corrected_amount_supplied=corrected_amount_supplied,
                reason=body.reason,
            )
            if body.feedback_type == "wrong_amount":
                refresh_payment_obligation(db, action)
        except ValueError as exc:
            from fastapi import HTTPException

            raise HTTPException(status_code=422, detail=str(exc)) from exc

        db.commit()

        if body.feedback_type == "not_an_action":
            import logging

            await sync_action_status(
                db,
                action,
                "not_an_action",
                logger=logging.getLogger(__name__),
            )

        return {
            "feedback_id": feedback.id,
            "action_id": action_id,
            "feedback_type": body.feedback_type,
            "action_status": action.status,
            "action_type": action.action_type,
            "urgency": action.urgency,
            "amount": action.amount,
        }
    finally:
        db.close()


@router.get("/actions/{action_id}/feedback")
async def get_feedback(request: Request, action_id: int) -> dict[str, Any]:
    """Get all feedback submitted for an action item."""
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        feedbacks = (
            db.query(ActionFeedback)
            .filter_by(action_id=action_id)
            .order_by(ActionFeedback.created_at.desc())
            .all()
        )
        return {
            "action_id": action_id,
            "feedback": [
                {
                    "id": f.id,
                    "feedback_type": f.feedback_type,
                    "original_action_type": f.original_action_type,
                    "corrected_action_type": f.corrected_action_type,
                    "original_urgency": f.original_urgency,
                    "corrected_urgency": f.corrected_urgency,
                    "original_amount": f.original_amount,
                    "corrected_amount": f.corrected_amount,
                    "reason": f.reason,
                    "created_at": f.created_at.isoformat() if f.created_at else None,
                }
                for f in feedbacks
            ],
        }
    finally:
        db.close()


# ------------------------------------------------------------------
# Convenience snooze endpoint
# ------------------------------------------------------------------


class SnoozeRequest(BaseModel):
    until: str = Field(..., description="ISO timestamp when the action should resurface")


@router.post("/actions/{action_id}/snooze")
async def snooze_action(request: Request, action_id: int, body: SnoozeRequest) -> dict[str, Any]:
    """Snooze an action — defer it until a specified time.

    The action moves to 'snoozed' status and will resurface when the snooze expires.
    Use the queue/unsnoozed endpoint to find actions whose snooze has expired.
    """
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")

        try:
            snooze_dt = datetime.fromisoformat(body.until)
        except (ValueError, TypeError) as err:
            from fastapi import HTTPException

            raise HTTPException(
                status_code=422,
                detail=f"Invalid ISO timestamp: {body.until}",
            ) from err

        changed = transition_action_status(action, "snoozed", snoozed_until=snooze_dt)
        if changed:
            action.version = (action.version or 1) + 1
        db.commit()

        import logging

        if changed or action.last_synced_status != "snoozed":
            await sync_action_status(
                db,
                action,
                "snoozed",
                logger=logging.getLogger(__name__),
            )

        return _serialize_action(action)
    finally:
        db.close()


@router.post("/actions/{action_id}/acknowledge")
async def acknowledge_action(request: Request, action_id: int) -> dict[str, Any]:
    """Acknowledge an action — mark as seen/owned without claiming completion.

    Use when you've seen the action and intend to handle it, but haven't completed
    the actual task yet. Removes it from the active queue.
    """
    _sync_action_queue_settings(request)
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            from fastapi import HTTPException

            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")

        changed = transition_action_status(action, "acknowledged")
        if changed:
            action.version = (action.version or 1) + 1
        db.commit()

        import logging

        if changed or action.last_synced_status != "acknowledged":
            await sync_action_status(
                db,
                action,
                "acknowledged",
                logger=logging.getLogger(__name__),
            )

        return _serialize_action(action)
    finally:
        db.close()


# ---------------------------------------------------------------------------
# Action Queue Settings (persisted via app.state for this server session)
# ---------------------------------------------------------------------------


class QueueSettingsResponse(BaseModel):
    scan_mode: str = Field(
        default="tags", description="Default scan source: 'tags' or 'saved_view'"
    )
    monitor_tags: list[str] = Field(default_factory=lambda: ["Inbox"])
    saved_view_id: int | None = None
    lookback_days: int = 548
    confidence_threshold: int = 70
    document_limit: int | None = None
    rate_limit_delay: float = 0.25
    remove_source_tag_on_resolve: bool = True


class QueueSettingsUpdate(BaseModel):
    scan_mode: str | None = Field(default=None, pattern=r"^(tags|saved_view)$")
    monitor_tags: list[str] | None = None
    saved_view_id: int | None = Field(default=None, description="Set to 0 to clear")
    lookback_days: int | None = Field(default=None, ge=30, le=3650)
    confidence_threshold: int | None = Field(default=None, ge=1, le=100)
    document_limit: int | None = Field(default=None, description="Set to 0 to clear (unlimited)")
    rate_limit_delay: float | None = Field(default=None, ge=0, le=10)
    remove_source_tag_on_resolve: bool | None = None


def _get_queue_settings(request: Request) -> dict:
    """Load durable queue settings, creating them from environment defaults once."""
    init_db()
    db = get_session()
    try:
        stored = db.get(QueueConfiguration, 1)
        if stored is None:
            stored = QueueConfiguration(id=1, **_INITIAL_QUEUE_SETTINGS)
            db.add(stored)
            db.commit()
            db.refresh(stored)

        values = {
            "scan_mode": stored.scan_mode,
            "monitor_tags": list(stored.monitor_tags or []),
            "saved_view_id": stored.saved_view_id,
            "lookback_days": stored.lookback_days,
            "confidence_threshold": stored.confidence_threshold,
            "document_limit": stored.document_limit,
            "rate_limit_delay": stored.rate_limit_delay,
            "remove_source_tag_on_resolve": stored.remove_source_tag_on_resolve,
        }
    finally:
        db.close()

    action_queue_settings.tags_to_monitor = ",".join(values["monitor_tags"])
    action_queue_settings.confidence_threshold = values["confidence_threshold"]
    action_queue_settings.rate_limit_delay = values["rate_limit_delay"]
    action_queue_settings.remove_source_tag_on_resolve = values["remove_source_tag_on_resolve"]
    return values


def _persist_queue_settings(values: dict[str, Any]) -> None:
    init_db()
    db = get_session()
    try:
        stored = db.get(QueueConfiguration, 1)
        if stored is None:
            stored = QueueConfiguration(id=1)
            db.add(stored)
        for field_name, value in values.items():
            setattr(stored, field_name, value)
        db.commit()
    finally:
        db.close()


@router.get("/settings")
async def get_queue_settings(request: Request) -> dict[str, Any]:
    """Get current Action Queue source configuration."""
    _sync_action_queue_settings(request)
    return _get_queue_settings(request)


@router.put("/settings")
async def update_queue_settings(request: Request, body: QueueSettingsUpdate) -> dict[str, Any]:
    """Update Action Queue source configuration."""
    _sync_action_queue_settings(request)
    current = _get_queue_settings(request)
    changed = []

    if body.scan_mode is not None:
        current["scan_mode"] = body.scan_mode
        changed.append("scan_mode")
    if body.monitor_tags is not None:
        current["monitor_tags"] = [t.strip() for t in body.monitor_tags if t.strip()]
        changed.append("monitor_tags")
        # Also update the action_queue module settings so next run uses them
        action_queue_settings.tags_to_monitor = ",".join(current["monitor_tags"])
    if "saved_view_id" in body.model_fields_set:
        # saved_view_id=0 means "clear"; any positive value means "set"
        current["saved_view_id"] = (
            body.saved_view_id
            if body.saved_view_id is not None and body.saved_view_id > 0
            else None
        )
        changed.append("saved_view_id")
    if body.lookback_days is not None:
        current["lookback_days"] = body.lookback_days
        changed.append("lookback_days")
    if body.confidence_threshold is not None:
        current["confidence_threshold"] = body.confidence_threshold
        changed.append("confidence_threshold")
        action_queue_settings.confidence_threshold = body.confidence_threshold
    if "document_limit" in body.model_fields_set:
        # document_limit=0 means "clear" (unlimited); positive value means "set"
        current["document_limit"] = (
            body.document_limit
            if body.document_limit is not None and body.document_limit > 0
            else None
        )
        changed.append("document_limit")
    if body.rate_limit_delay is not None:
        current["rate_limit_delay"] = body.rate_limit_delay
        changed.append("rate_limit_delay")
    if body.remove_source_tag_on_resolve is not None:
        current["remove_source_tag_on_resolve"] = body.remove_source_tag_on_resolve
        changed.append("remove_source_tag_on_resolve")

    if current["scan_mode"] == "tags" and not current["monitor_tags"]:
        from fastapi import HTTPException

        raise HTTPException(
            status_code=422,
            detail="At least one monitored tag is required when scan mode is 'tags'",
        )
    if current["scan_mode"] == "saved_view" and current["saved_view_id"] is None:
        from fastapi import HTTPException

        raise HTTPException(
            status_code=422,
            detail="A saved view is required when scan mode is 'saved_view'",
        )

    _persist_queue_settings(current)
    action_queue_settings.tags_to_monitor = ",".join(current["monitor_tags"])
    action_queue_settings.confidence_threshold = current["confidence_threshold"]
    action_queue_settings.rate_limit_delay = current["rate_limit_delay"]
    action_queue_settings.remove_source_tag_on_resolve = current["remove_source_tag_on_resolve"]
    return {"status": "ok", "changed": changed, "settings": current}


# ---------------------------------------------------------------------------
# Paperless metadata endpoints (for UI dropdowns)
# ---------------------------------------------------------------------------


@router.get("/metadata/tags")
async def list_paperless_tags(request: Request) -> dict[str, Any]:
    """List all tags from Paperless (for tag picker UI)."""
    _sync_action_queue_settings(request)
    try:
        client = make_paperless_client(request, timeout=15.0)
        tags = await client.list_tags()
        return {
            "tags": [
                {
                    "id": item["id"],
                    "name": item["name"],
                    "colour": item.get("colour") or item.get("color"),
                }
                for item in tags
            ],
        }
    except Exception as exc:
        return {"tags": [], "error": str(exc)}


@router.get("/metadata/saved-views")
async def list_paperless_saved_views(request: Request) -> dict[str, Any]:
    """List all saved views from Paperless."""
    _sync_action_queue_settings(request)
    try:
        client = make_paperless_client(request, timeout=15.0)
        views = await client.list_saved_views()
        return {
            "saved_views": [{"id": v["id"], "name": v["name"]} for v in views],
        }
    except Exception as exc:
        return {"saved_views": [], "error": str(exc)}


@router.get("/metadata/correspondents")
async def list_paperless_correspondents(
    request: Request, document_id: int | None = None
) -> dict[str, Any]:
    """List correspondents and identify Paperless suggestions for a document."""
    _sync_action_queue_settings(request)
    try:
        client = make_paperless_client(request, timeout=15.0)
        correspondents = await client.list_correspondents()
        suggested_ids: list[int] = []
        suggestion_error = None
        if document_id is not None:
            try:
                suggestions = await client.get_document_suggestions(document_id)
                suggested_ids = [
                    value
                    for value in suggestions.get("correspondents", [])
                    if isinstance(value, int)
                ]
            except Exception as exc:
                suggestion_error = str(exc)
        suggestion_rank = {
            correspondent_id: index for index, correspondent_id in enumerate(suggested_ids)
        }
        options = [
            {
                "id": correspondent["id"],
                "name": correspondent["name"],
                "suggested": correspondent["id"] in suggestion_rank,
            }
            for correspondent in correspondents
        ]
        options.sort(
            key=lambda correspondent: (
                suggestion_rank.get(correspondent["id"], len(suggestion_rank)),
                correspondent["name"].casefold(),
            )
        )
        return {
            "correspondents": options,
            "suggestion_error": suggestion_error,
        }
    except Exception as exc:
        return {"correspondents": [], "error": str(exc)}


@router.get("/metadata/document-types")
async def list_paperless_document_types(request: Request) -> dict[str, Any]:
    """List all document types from Paperless."""
    _sync_action_queue_settings(request)
    try:
        client = make_paperless_client(request, timeout=15.0)
        _, _, doc_types = await client.fetch_all_metadata()
        return {
            "document_types": [
                {"id": type_id, "name": name}
                for type_id, name in sorted(doc_types.items(), key=lambda x: x[1])
            ],
        }
    except Exception as exc:
        return {"document_types": [], "error": str(exc)}
