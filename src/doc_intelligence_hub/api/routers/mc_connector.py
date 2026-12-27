"""Mission Control connector endpoints.

Exposes the flat-array endpoints that the MC Document Intelligence connector
expects: /api/action-queue/actions, /api/statements/missing, /api/eob/unmatched.
"""

from __future__ import annotations

import json
import logging
from datetime import datetime
from typing import Any

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, Field
from sqlalchemy import and_, func, or_
from sqlalchemy.orm import Session

from doc_intelligence_hub.api.routers import (
    get_loaded_statement_config,
    load_statement_config_from_request,
    require_mission_control_auth,
)
from doc_intelligence_hub.api.routers.action_queue import (
    _resurface_expired_snoozes,
    _serialize_action,
    _serialize_action_with_siblings,
    _sync_action_queue_settings,
)
from doc_intelligence_hub.modules.action_queue.config import settings as action_queue_settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
)
from doc_intelligence_hub.modules.action_queue.database import (
    get_session as get_aq_session,
)
from doc_intelligence_hub.modules.action_queue.database import (
    init_db as aq_init_db,
)
from doc_intelligence_hub.modules.action_queue.lifecycle import (
    VALID_FEEDBACK_TYPES,
    action_has_critical_details,
    normalize_action_status,
    normalize_utc_datetime,
    project_action_metadata,
    record_action_feedback,
    route_action_to_review,
    serialize_utc_datetime,
    stored_status_values,
    sync_action_status,
    transition_action_status,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    PaymentReconciliationService,
)
from doc_intelligence_hub.modules.eob_matching.database import (
    EOBRecord,
    MatchRecord,
)
from doc_intelligence_hub.modules.eob_matching.database import (
    get_session as get_eob_session,
)
from doc_intelligence_hub.modules.eob_matching.database import (
    init_db as eob_init_db,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.database import Database as StatementsDB
from doc_intelligence_hub.modules.statements.payee_review import (
    PayeeCorrespondentMapping,
    PayeeReviewAction,
    PayeeReviewQueueItem,
    PayeeReviewService,
)

router = APIRouter(tags=["mc-connector"])
logger = logging.getLogger(__name__)


class MCActionUpdateRequest(BaseModel):
    status: str = Field(
        default="done",
        pattern=r"^(pending|reopen|completed|done|dismissed)$",
    )


class MCSnoozeRequest(BaseModel):
    until: datetime


class MCFeedbackRequest(BaseModel):
    feedback_type: str = Field(
        ...,
        pattern=r"^(not_an_action|misclassified|wrong_urgency|wrong_amount)$",
    )
    corrected_action_type: str | None = None
    corrected_urgency: str | None = None
    corrected_amount: float | None = None
    reason: str | None = None


class MCPayeeMappingRequest(BaseModel):
    mappings: list[PayeeCorrespondentMapping] = Field(default_factory=list, max_length=100)
    expectation_ids: list[str] = Field(default_factory=list, max_length=100)
    notes: str | None = Field(default=None, max_length=1000)


class MCNoDocumentsExpectedRequest(BaseModel):
    mappings: list[PayeeCorrespondentMapping] = Field(default_factory=list, max_length=100)
    notes: str | None = Field(default=None, max_length=1000)


class MCCorrespondent(BaseModel):
    id: int
    name: str
    lifecycle_status: str
    owl_deep_link: str


def _get_payee_review_service(request: Request) -> PayeeReviewService:
    config = load_statement_config_from_request(request)
    paperless_url = request.app.state.hub_settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        raise HTTPException(
            status_code=503,
            detail={
                "code": "paperless_not_configured",
                "message": "A Paperless deployment URL is required for payee review.",
            },
        )
    return PayeeReviewService(
        StatementsDB(config.runtime.database_path),
        paperless_deployment_identity(paperless_url),
    )


def _deserialize_recommended_cta(value: object) -> dict[str, Any] | None:
    """Return the structured CTA stored on an action, if available."""
    if isinstance(value, dict):
        return value
    if isinstance(value, str):
        try:
            parsed = json.loads(value)
        except (json.JSONDecodeError, TypeError):
            return None
        return parsed if isinstance(parsed, dict) else None
    return None


@router.get(
    "/api/mc/v1/payee-document-reviews",
    response_model=list[PayeeReviewQueueItem],
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_list_payee_document_reviews(
    request: Request,
    status: str = Query(default="all", pattern=r"^(all|unreviewed|reviewed|inactive)$"),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[PayeeReviewQueueItem]:
    """Return OWL-owned payee/document review work without exposing Tyrion identities."""
    service = _get_payee_review_service(request)
    try:
        return service.list_queue(status=status, limit=limit, offset=offset)
    finally:
        service.close()


@router.get(
    "/api/mc/v1/correspondents",
    response_model=list[MCCorrespondent],
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_list_correspondents(
    request: Request,
    query: str | None = Query(default=None, max_length=200),
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[MCCorrespondent]:
    """Search display metadata only; correspondent IDs remain the mapping identity."""
    service = _get_payee_review_service(request)
    try:
        profiles = service.database.list_correspondent_profiles(service.deployment_id)
        if query:
            folded = query.casefold()
            profiles = [
                profile for profile in profiles if folded in profile.current_name.casefold()
            ]
        return [
            MCCorrespondent(
                id=profile.correspondent_id,
                name=profile.current_name,
                lifecycle_status=profile.lifecycle_status,
                owl_deep_link=f"#/correspondents/{profile.correspondent_id}",
            )
            for profile in profiles[offset : offset + limit]
        ]
    finally:
        service.close()


@router.put(
    "/api/mc/v1/payee-document-reviews/{candidate_id}/mapping",
    response_model=PayeeReviewQueueItem,
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_set_payee_document_mapping(
    request: Request,
    candidate_id: str,
    body: MCPayeeMappingRequest,
) -> PayeeReviewQueueItem:
    service = _get_payee_review_service(request)
    try:
        try:
            return service.review(
                candidate_id,
                PayeeReviewAction(
                    document_decision="documents_expected",
                    mappings=body.mappings,
                    expectation_ids=body.expectation_ids,
                    notes=body.notes,
                ),
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc.args[0])) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    finally:
        service.close()


@router.post(
    "/api/mc/v1/payee-document-reviews/{candidate_id}/no-documents-expected",
    response_model=PayeeReviewQueueItem,
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_mark_no_documents_expected(
    request: Request,
    candidate_id: str,
    body: MCNoDocumentsExpectedRequest,
) -> PayeeReviewQueueItem:
    service = _get_payee_review_service(request)
    try:
        try:
            return service.review(
                candidate_id,
                PayeeReviewAction(
                    document_decision="no_documents_expected",
                    mappings=body.mappings,
                    notes=body.notes,
                ),
            )
        except KeyError as exc:
            raise HTTPException(status_code=404, detail=str(exc.args[0])) from exc
        except ValueError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    finally:
        service.close()


def _serialize_mc_action(request: Request, db, action: Action) -> dict[str, Any]:
    superseded = action.superseded_by_action_id is not None
    if superseded:
        normalized_status = "dismissed"
    else:
        try:
            normalized_status = normalize_action_status(action.status)
        except ValueError:
            logger.warning(
                "Action %d has unsupported stored status %r; exposing it as pending",
                action.id,
                action.status,
            )
            normalized_status = "pending"
    serialized = _serialize_action_with_siblings(db, action)
    source_actions = []
    payment_check = None
    if not superseded and (action.action_type or "").upper() == "PAY" and action.obligation_id:
        try:
            raw_payment_check = PaymentReconciliationService(
                db,
                bill_matching_connector_ref=(
                    request.app.state.hub_settings.tyrion_bill_matching_connector_ref
                ),
            ).payment_projection(action.id)
            payment_check = {
                key: value for key, value in raw_payment_check.items() if not key.startswith("_")
            }
        except (KeyError, ValueError):
            payment_check = None
    if action.action_ready and not superseded:
        source_actions.append(
            {
                "id": "send_to_review",
                "label": "Send to Needs Review",
                "method": "POST",
                "url": f"/api/action-queue/actions/{action.id}/review",
            }
        )
        if (
            (action.action_type or "").upper() == "PAY"
            and action.obligation_id
            and action.amount is not None
            and action.amount > 0
            and (action.payee_or_owner or action.correspondent)
            and (action.due_date or action.document_date)
            and action.status not in {"completed", "dismissed", "not_an_action"}
            and payment_check is not None
        ):
            revision = payment_check["revision"]
            source_actions.append(
                {
                    "id": "check_payment",
                    "label": "Check for payment",
                    "method": "POST",
                    "url": f"/api/action-queue/actions/{action.id}/check-payment",
                    "revision": revision,
                    "idempotency_key": f"check-payment:{action.id}:{revision}",
                }
            )
            first_posted = next(
                (item for item in payment_check["candidates"] if item["status"] == "posted"),
                None,
            )
            if (
                payment_check["state"] == "posted_match"
                and first_posted
                and first_posted["can_confirm"]
            ):
                source_actions.append(
                    {
                        "id": "confirm_payment",
                        "label": "Confirm payment match",
                        "method": "POST",
                        "url": (f"/api/action-queue/actions/{action.id}/confirm-payment"),
                        "revision": revision,
                        "idempotency_key": f"confirm-payment:{action.id}:{revision}",
                    }
                )
        if action_queue_settings.write_to_paperless and (action.action_type or "").upper() in {
            "FILE",
            "ARCHIVE",
        }:
            source_actions.append(
                {
                    "id": "file_document",
                    "label": "File in Paperless",
                    "method": "POST",
                    "url": f"/api/action-queue/actions/{action.id}/file",
                }
            )
    paperless_url = getattr(request.app.state.hub_settings, "paperless_url", "") or ""
    base_url = paperless_url.rstrip("/") if paperless_url else ""
    return {
        "id": str(action.id),
        "document_id": action.document_id,
        "document_group_id": f"paperless:{action.document_id}",
        "sibling_action_ids": [str(sibling_id) for sibling_id in serialized["sibling_action_ids"]],
        "sibling_count": serialized["sibling_count"],
        "action_position": serialized["action_position"],
        "is_primary": serialized["is_primary"],
        "parent_action_id": str(action.parent_action_id) if action.parent_action_id else None,
        "superseded_by_action_id": (
            str(action.superseded_by_action_id) if action.superseded_by_action_id else None
        ),
        "document_title": action.document_title or "",
        "title": action.title or "",
        "action_type": (action.action_type or "review").lower(),
        "category": (action.action_type or "review").lower(),
        "urgency": (action.urgency or "medium").lower(),
        "confidence": action.confidence,
        "due_date": action.due_date.isoformat() if action.due_date else None,
        "amount": action.amount,
        "correspondent": action.correspondent,
        "summary": action.summary or "",
        "document_created_at": serialized["document_created_at"],
        "recommended_cta": _deserialize_recommended_cta(action.recommended_cta),
        "action_ready": serialized["action_ready"] and not superseded,
        "review_state": serialized["review_state"],
        "needs_review_url": serialized["needs_review_url"],
        "action_url": serialized["action_url"],
        "source_actions": source_actions,
        "payment_check": payment_check,
        "extracted_data": serialized["extracted_data"],
        "status": normalized_status,
        "created_at": serialize_utc_datetime(action.created_at),
        "updated_at": serialize_utc_datetime(action.updated_at),
        "completed_at": serialize_utc_datetime(action.completed_at),
        "snoozed_until": (None if superseded else serialize_utc_datetime(action.snoozed_until)),
        "document_url": (
            f"{base_url}/documents/{action.document_id}/details"
            if base_url and action.document_id
            else None
        ),
    }


@router.get("/api/action-queue/actions")
async def mc_list_actions(
    request: Request,
    response: Response,
    status: str | None = None,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
    updated_since: datetime | None = None,
    include_not_ready: bool = False,
) -> list[dict[str, Any]]:
    """List actions as a deterministic flat array for Mission Control reconciliation."""
    _sync_action_queue_settings(request)
    aq_init_db()
    db = get_aq_session()
    try:
        await _resurface_expired_snoozes(db)
        query = db.query(Action)
        if not include_not_ready:
            query = query.filter(
                or_(
                    Action.action_ready.is_(True),
                    Action.status.in_(stored_status_values("dismissed")),
                    Action.status.in_(stored_status_values("not_an_action")),
                    Action.superseded_by_action_id.isnot(None),
                )
            )
            query = query.filter(func.upper(Action.action_type).not_in(("FILE", "ARCHIVE")))
        if status and status != "all":
            try:
                normalized_filter = normalize_action_status(status)
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from exc
            matching_status = Action.status.in_(stored_status_values(normalized_filter))
            if normalized_filter == "dismissed":
                query = query.filter(
                    or_(
                        Action.superseded_by_action_id.isnot(None),
                        and_(Action.superseded_by_action_id.is_(None), matching_status),
                    )
                )
            else:
                query = query.filter(
                    Action.superseded_by_action_id.is_(None),
                    matching_status,
                )
        if updated_since:
            query = query.filter(Action.updated_at >= normalize_utc_datetime(updated_since))
        total = query.count()
        if updated_since:
            query = query.order_by(
                func.coalesce(Action.updated_at, Action.created_at).asc(),
                Action.id.asc(),
            )
        else:
            query = query.order_by(Action.created_at.desc(), Action.id.desc())
        actions = query.offset(offset).limit(limit).all()

        response.headers["X-Total-Count"] = str(total)
        response.headers["X-Page-Limit"] = str(limit)
        response.headers["X-Page-Offset"] = str(offset)
        response.headers["X-Has-More"] = str(offset + len(actions) < total).lower()
        response.headers["Access-Control-Expose-Headers"] = (
            "X-Total-Count, X-Page-Limit, X-Page-Offset, X-Has-More"
        )
        return [_serialize_mc_action(request, db, action) for action in actions]
    finally:
        db.close()


@router.post("/api/action-queue/actions/{action_id}/review")
async def mc_send_action_to_review(request: Request, action_id: int) -> dict[str, Any]:
    from doc_intelligence_hub.api.routers.action_queue import send_action_to_review

    return await send_action_to_review(request, action_id)


@router.post("/api/action-queue/actions/{action_id}/file")
async def mc_file_action(request: Request, action_id: int) -> dict[str, Any]:
    from doc_intelligence_hub.api.routers.action_queue import file_action

    return await file_action(request, action_id)


def _reserve_active_mc_action(db: Session, action_id: int) -> Action:
    # Reserve the row before reading it so supersession cannot race the mutation.
    reserved = (
        db.query(Action)
        .filter(Action.id == action_id, Action.superseded_by_action_id.is_(None))
        .update(
            {Action.version: Action.version, Action.updated_at: Action.updated_at},
            synchronize_session=False,
        )
    )
    action = db.query(Action).filter_by(id=action_id).first()
    if action is None:
        raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
    if not reserved:
        raise HTTPException(
            status_code=409,
            detail={
                "code": "action_superseded",
                "superseded_by_action_id": str(action.superseded_by_action_id),
            },
        )
    return action


@router.patch("/api/action-queue/actions/{action_id}")
async def mc_update_action(
    request: Request,
    action_id: int,
    body: MCActionUpdateRequest | None = None,
) -> dict[str, Any]:
    """Update an action through OWL's shared lifecycle behavior."""
    _sync_action_queue_settings(request)
    internal_status = normalize_action_status((body or MCActionUpdateRequest()).status)
    aq_init_db()
    db = get_aq_session()
    try:
        action = _reserve_active_mc_action(db, action_id)
        if internal_status == "completed" and (action.action_type or "").upper() in {
            "FILE",
            "ARCHIVE",
        }:
            raise HTTPException(
                status_code=409,
                detail="Use the file_document source action for FILE or ARCHIVE work",
            )

        previous_status = action.status
        changed = transition_action_status(action, internal_status)
        if changed:
            action.version = (action.version or 1) + 1
            from doc_intelligence_hub.modules.action_queue.database import ActionLifecycleEvent

            db.add(
                ActionLifecycleEvent(
                    action_id=action.id,
                    event_type="status_changed",
                    previous_status=previous_status,
                    new_status=internal_status,
                    action_version=action.version,
                    actor="mission_control",
                    details={},
                )
            )
        db.commit()

        if changed or action.last_synced_status != internal_status:
            await sync_action_status(db, action, internal_status, logger=logger)

        return {"status": "ok", "id": str(action_id), "new_status": internal_status}
    finally:
        db.close()


@router.post("/api/action-queue/actions/{action_id}/snooze")
async def mc_snooze_action(
    request: Request,
    action_id: int,
    body: MCSnoozeRequest,
) -> dict[str, Any]:
    """Snooze the OWL source action until the supplied ISO timestamp."""
    _sync_action_queue_settings(request)
    aq_init_db()
    db = get_aq_session()
    try:
        action = _reserve_active_mc_action(db, action_id)

        changed = transition_action_status(action, "snoozed", snoozed_until=body.until)
        if changed:
            action.version = (action.version or 1) + 1
        db.commit()
        if changed or action.last_synced_status != "snoozed":
            await sync_action_status(db, action, "snoozed", logger=logger)

        return {
            "status": "ok",
            "id": str(action_id),
            "new_status": "snoozed",
            "snoozed_until": serialize_utc_datetime(action.snoozed_until),
        }
    finally:
        db.close()


@router.post("/api/action-queue/actions/{action_id}/feedback")
async def mc_submit_feedback(
    request: Request,
    action_id: int,
    body: MCFeedbackRequest,
) -> dict[str, Any]:
    """Record classifier feedback and apply any supplied source correction."""
    _sync_action_queue_settings(request)
    if body.feedback_type not in VALID_FEEDBACK_TYPES:
        raise HTTPException(status_code=422, detail="Unsupported feedback type")

    aq_init_db()
    db = get_aq_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if not action:
            raise HTTPException(status_code=404, detail=f"Action {action_id} not found")
        try:
            corrected_amount_supplied = "corrected_amount" in body.model_fields_set
            if body.feedback_type == "wrong_amount":
                if not corrected_amount_supplied:
                    raise HTTPException(
                        status_code=422,
                        detail="corrected_amount is required for wrong_amount feedback",
                    )
                if not action_queue_settings.write_to_paperless:
                    raise HTTPException(
                        status_code=409,
                        detail="Paperless writes are disabled; the document amount was not changed.",
                    )
                from doc_intelligence_hub.modules.action_queue.enricher import PaperlessEnricher

                try:
                    await PaperlessEnricher().sync_document_amount(
                        action.document_id,
                        body.corrected_amount,
                        source="action_queue",
                    )
                except Exception as exc:
                    raise HTTPException(
                        status_code=502,
                        detail=f"Paperless rejected the document amount change: {exc}",
                    ) from exc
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
                for sibling in db.query(Action).filter_by(document_id=action.document_id).all():
                    sibling.amount = body.corrected_amount
                    sibling.document_amount = body.corrected_amount
                    sibling.document_amount_overridden = True
        except ValueError as exc:
            raise HTTPException(status_code=422, detail=str(exc)) from exc
        routed_to_review = body.feedback_type in {
            "misclassified",
            "wrong_amount",
        } and not action_has_critical_details(action)
        if routed_to_review:
            route_action_to_review(
                db,
                action,
                reason=f"{action.action_type} is missing critical details after correction",
            )
        db.commit()

        if body.feedback_type == "not_an_action":
            await sync_action_status(db, action, "not_an_action", logger=logger)
        elif routed_to_review:
            try:
                await project_action_metadata(action, action_status=None)
            except Exception as exc:
                raise HTTPException(
                    status_code=502,
                    detail=(
                        "Correction was saved and routed to Needs Review, but stale "
                        f"Paperless metadata could not be cleared: {exc}"
                    ),
                ) from exc

        serialized = _serialize_action(action)
        return {
            "status": "ok",
            "id": str(action_id),
            "feedback_id": feedback.id,
            "feedback_type": body.feedback_type,
            "action_status": action.status,
            "action_type": action.action_type,
            "urgency": action.urgency,
            "amount": action.amount,
            "recommended_cta": serialized["recommended_cta"],
            "action_ready": serialized["action_ready"],
            "review_state": serialized["review_state"],
            "needs_review_url": serialized["needs_review_url"],
            "action_url": serialized["action_url"],
        }
    finally:
        db.close()


@router.get("/api/statements/missing")
async def mc_missing_statements(request: Request) -> list[dict[str, Any]]:
    """Return missing statements for Mission Control alerts.

    Returns a flat array of MissingStatement objects derived from the
    latest recommendation run.
    """
    try:
        config = get_loaded_statement_config(request)
        if config is None:
            return []

        db = StatementsDB(config.runtime.database_path)
        try:
            recommendations = db.load_latest_recommendations()
            if not recommendations:
                return []

            results: list[dict[str, Any]] = []
            for rec in recommendations.recommendations:
                if rec.status != "missing":
                    continue

                results.append(
                    {
                        "id": rec.provider_key,
                        "correspondent": rec.provider_name,
                        "correspondent_id": None,
                        "expected_period": rec.expected_date.strftime("%Y-%m"),
                        "frequency": "monthly",
                        "last_received_date": None,
                        "days_overdue": rec.days_late,
                    }
                )

            return results
        finally:
            db.close()
    except Exception:
        return []


@router.get("/api/eob/unmatched")
async def mc_unmatched_eobs(request: Request) -> list[dict[str, Any]]:
    """Return unmatched EOBs for Mission Control alerts.

    Returns EOB records that have no confirmed match, formatted as
    UnmatchedEob objects for the MC connector.
    """
    try:
        eob_init_db()
        db = get_eob_session()
        try:
            # Get EOB document IDs that have confirmed matches
            confirmed_eob_ids = {
                r.eob_document_id
                for r in db.query(MatchRecord.eob_document_id).filter_by(status="confirmed").all()
            }

            # Get all EOB records not in confirmed set
            eobs = db.query(EOBRecord).all()
            paperless_url = getattr(request.app.state.hub_settings, "paperless_url", "") or ""
            base_url = paperless_url.rstrip("/") if paperless_url else ""

            results: list[dict[str, Any]] = []
            for eob in eobs:
                if eob.document_id in confirmed_eob_ids:
                    continue
                eob_status = getattr(eob, "status", None) or "unmatched"
                results.append(
                    {
                        "id": str(eob.id),
                        "provider": eob.provider_name or "Unknown",
                        "amount": eob.total_billed or 0.0,
                        "date_of_service": eob.date_of_service.isoformat()
                        if eob.date_of_service
                        else "",
                        "patient_responsibility": eob.total_patient_responsibility or 0.0,
                        "document_url": f"{base_url}/documents/{eob.document_id}/details"
                        if base_url and eob.document_id
                        else None,
                        "created_at": eob.created_at.isoformat()
                        if hasattr(eob, "created_at") and eob.created_at
                        else None,
                        "doc_type": "eob",
                        "orphaned": eob_status == "orphan",
                        "status": eob_status,
                    }
                )

            return results
        finally:
            db.close()
    except Exception:
        return []


@router.get("/api/triage/badge-count")
async def mc_triage_badge_count(request: Request) -> dict[str, Any]:
    """Return pending triage count for MC badge display.

    Designed to be polled every 15 minutes by the MC connector.
    """
    try:
        from doc_intelligence_hub.modules.triage.database import (
            get_queue_stats,
        )
        from doc_intelligence_hub.modules.triage.database import (
            init_db as triage_init_db,
        )

        triage_init_db()
        from doc_intelligence_hub.api.routers.triage import _naming_deployment

        stats = get_queue_stats(naming_deployment=_naming_deployment(request))
        return {
            "pending": stats.get("pending", 0),
            "total": stats.get("total", 0),
            "by_type": stats.get("by_type", {}),
        }
    except Exception:
        return {"pending": 0, "total": 0, "by_type": {}}
