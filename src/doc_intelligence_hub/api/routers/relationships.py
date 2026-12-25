"""Typed document relationship API."""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.core.paperless import PaperlessRevisionConflict
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    Obligation,
    ObligationDocument,
)
from doc_intelligence_hub.modules.action_queue.database import (
    get_session as get_action_queue_session,
)
from doc_intelligence_hub.modules.action_queue.database import (
    init_db as init_action_queue_db,
)
from doc_intelligence_hub.modules.action_queue.obligations import (
    completion_suggestion,
    manually_link_document,
    process_manual_relationship_intents,
)
from doc_intelligence_hub.modules.action_queue.relationship_graph import (
    RelationshipGraphNotFoundError,
    build_relationship_graph,
)
from doc_intelligence_hub.modules.triage.database import (
    DismissedPaymentEvidenceSuggestion,
)
from doc_intelligence_hub.modules.triage.database import (
    get_session as get_triage_session,
)
from doc_intelligence_hub.modules.triage.duplicates import get_document_metadata
from doc_intelligence_hub.modules.triage.related_migration import (
    apply_related_migration,
    preview_related_migration,
)
from doc_intelligence_hub.modules.triage.relationship_projection import (
    project_relationships_to_paperless,
)
from doc_intelligence_hub.modules.triage.relationship_sync_history import (
    finish_sync_run,
    list_sync_runs,
    record_sync_item,
    start_sync_run,
)
from doc_intelligence_hub.modules.triage.relationships import (
    PROVENANCE_TYPES,
    RELATIONSHIP_TYPES,
    RelationshipConflictError,
    classify_document_role,
    classify_related_notice,
    confirm_payment_evidence_relationship,
    create_document_relationship,
    get_document_relationship,
    get_projection_health,
    list_document_relationships,
    list_pending_projection_relationships,
    remove_document_relationship,
    set_projection_result,
)

router = APIRouter(prefix="/api/relationships", tags=["document-relationships"])
logger = logging.getLogger(__name__)


class RelationshipCreateRequest(BaseModel):
    source_document_id: int = Field(gt=0)
    target_document_id: int = Field(gt=0)
    relationship_type: str
    provenance: str = "user"
    confidence: float | None = Field(default=None, ge=0, le=1)
    reason_codes: list[str] = Field(default_factory=list)
    priority_adjustment: int = Field(default=0, ge=0, le=100)
    priority_explanation: str = ""
    source_duplicate_pair_id: str | None = None
    project_to_paperless: bool = True


class RelationshipProposalRequest(BaseModel):
    left_document_id: int = Field(gt=0)
    right_document_id: int = Field(gt=0)
    left_metadata: dict[str, Any] | None = None
    right_metadata: dict[str, Any] | None = None


class RelatedMigrationRequest(BaseModel):
    snapshot: str
    retain_pairs: list[tuple[int, int]] = Field(default_factory=list)
    discard_pairs: list[tuple[int, int]] = Field(default_factory=list)
    retain_memberships: list[int] = Field(default_factory=list)
    discard_memberships: list[int] = Field(default_factory=list)
    writers_paused: bool = False


class PaymentEvidenceLinkRequest(BaseModel):
    left_document_id: int = Field(gt=0)
    right_document_id: int = Field(gt=0)
    existing_relationship_only: bool = False


@router.get("/graph")
async def get_relationship_graph(
    action_id: int = Query(gt=0),
) -> dict[str, Any]:
    """Return the read-only OWL relationship projection for one action."""
    try:
        return build_relationship_graph(action_id)
    except RelationshipGraphNotFoundError as exc:
        raise HTTPException(status_code=404, detail=str(exc)) from exc


async def _project_documents(
    request: Request,
    document_ids: set[int],
) -> dict[str, Any]:
    client = None
    try:
        client = make_paperless_client(request, timeout=30.0)
        return await project_relationships_to_paperless(client, document_ids)
    except HTTPException as exc:
        detail = exc.detail if isinstance(exc.detail, dict) else {}
        return {
            "synced": False,
            "status": "failed",
            "failed_documents": sorted(document_ids),
            "error_code": detail.get("code", "paperless_not_configured"),
            "error": detail.get("message", "Paperless connection settings are incomplete."),
        }
    except Exception:
        logger.exception("Failed to project document relationship to Paperless")
        return {
            "synced": False,
            "status": "failed",
            "failed_documents": sorted(document_ids),
            "error_code": "paperless_document_update_failed",
            "error": "Paperless relationship fields could not be updated.",
        }
    finally:
        if client is not None:
            await client.aclose()


async def _project_and_record(
    request: Request,
    relationship: dict[str, Any],
) -> dict[str, Any]:
    projection = await _project_documents(
        request,
        {
            relationship["source_document_id"],
            relationship["target_document_id"],
        },
    )
    updated = set_projection_result(
        relationship["id"],
        synced=bool(projection["synced"]),
        error=projection["error"],
        error_code=projection.get("error_code"),
    )
    return {"relationship": updated or relationship, "projection": projection}


@router.post("/propose")
async def propose_relationship(body: RelationshipProposalRequest) -> dict[str, Any]:
    left = body.left_metadata or get_document_metadata(body.left_document_id)
    right = body.right_metadata or get_document_metadata(body.right_document_id)
    if left is None or right is None:
        raise HTTPException(status_code=404, detail="Document metadata is unavailable")
    proposal = classify_related_notice(
        body.left_document_id,
        left,
        body.right_document_id,
        right,
    )
    return {"proposal": proposal.to_dict() if proposal else None}


@router.get("/migration/preview")
async def related_migration_preview(request: Request) -> dict[str, Any]:
    """Inventory both fields and identify links that need a user decision."""
    init_action_queue_db()
    client = make_paperless_client(request, timeout=30.0)
    try:
        return await preview_related_migration(client)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    finally:
        await client.aclose()


@router.post("/migration/apply")
async def related_migration_apply(
    request: Request, body: RelatedMigrationRequest
) -> dict[str, Any]:
    """Apply a reviewed inventory while all other metadata writers are paused."""
    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(status_code=409, detail="Paperless writes are disabled")
    if not body.writers_paused:
        raise HTTPException(status_code=409, detail="Pause other metadata writers first")
    init_action_queue_db()
    client = make_paperless_client(request, timeout=30.0)
    try:
        return await apply_related_migration(
            client,
            snapshot=body.snapshot,
            retain_pairs=[list(pair) for pair in body.retain_pairs],
            discard_pairs=[list(pair) for pair in body.discard_pairs],
            retain_memberships=body.retain_memberships,
            discard_memberships=body.discard_memberships,
        )
    except PaperlessRevisionConflict as exc:
        raise HTTPException(
            status_code=409, detail="A Paperless document changed; review a new preview."
        ) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    finally:
        await client.aclose()


@router.post("")
async def create_relationship(
    request: Request,
    body: RelationshipCreateRequest,
) -> dict[str, Any]:
    if body.relationship_type not in RELATIONSHIP_TYPES:
        raise HTTPException(status_code=400, detail="Unsupported relationship type")
    if body.provenance not in PROVENANCE_TYPES:
        raise HTTPException(status_code=400, detail="Unsupported provenance")
    try:
        relationship, created = create_document_relationship(
            source_document_id=body.source_document_id,
            target_document_id=body.target_document_id,
            relationship_type=body.relationship_type,
            provenance=body.provenance,
            confidence=body.confidence,
            reason_codes=body.reason_codes,
            priority_adjustment=body.priority_adjustment,
            priority_explanation=body.priority_explanation,
            source_duplicate_pair_id=body.source_duplicate_pair_id,
            project_to_paperless=body.project_to_paperless,
        )
    except RelationshipConflictError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    if not body.project_to_paperless:
        return {"relationship": relationship, "created": created, "projection": None}
    result = await _project_and_record(request, relationship)
    return {**result, "created": created}


@router.post("/{relationship_id}/retry-projection")
async def retry_relationship_projection(request: Request, relationship_id: str) -> dict[str, Any]:
    relationship = get_document_relationship(relationship_id)
    if relationship is None:
        raise HTTPException(status_code=404, detail="Relationship not found")
    if not relationship["paperless_projection_enabled"]:
        raise HTTPException(
            status_code=400, detail="Paperless projection is disabled for this link"
        )
    return await _project_and_record(request, relationship)


@router.post("/{relationship_id}/confirm-payment-evidence")
async def confirm_payment_evidence_link(relationship_id: str) -> dict[str, Any]:
    try:
        relationship = confirm_payment_evidence_relationship(relationship_id)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if relationship is None:
        raise HTTPException(status_code=404, detail="Relationship not found")
    return {"relationship": relationship, "confirmed": True}


@router.post("/payment-evidence")
async def create_payment_evidence_relationship(
    request: Request,
    body: PaymentEvidenceLinkRequest,
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            left, right, metadata, left_content, right_content = await asyncio.gather(
                client.get_document(body.left_document_id),
                client.get_document(body.right_document_id),
                client.fetch_all_metadata(),
                client.get_document_content(body.left_document_id),
                client.get_document_content(body.right_document_id),
            )
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail="The documents could not be loaded from Paperless.",
            ) from exc
    finally:
        await client.aclose()

    correspondents, _, document_types = metadata

    def enrich(document: dict[str, Any], content: str) -> dict[str, Any]:
        correspondent = document.get("correspondent")
        document_type = document.get("document_type")
        return {
            **document,
            "content": content,
            "correspondent_name": (
                correspondents.get(correspondent)
                if isinstance(correspondent, int)
                else correspondent
            ),
            "document_type_name": (
                document_types.get(document_type)
                if isinstance(document_type, int)
                else document_type
            ),
        }

    left = enrich(left, left_content)
    right = enrich(right, right_content)
    left_role = classify_document_role(left)
    right_role = classify_document_role(right)
    if body.existing_relationship_only:
        existing = list_document_relationships(body.left_document_id)
        if not any(
            item["provenance"] == "user"
            and item["relationship_type"] != "possible_duplicate"
            and body.right_document_id in (item["source_document_id"], item["target_document_id"])
            for item in existing
        ):
            raise HTTPException(
                status_code=409, detail="A user-confirmed document link is required."
            )
        if not re.search(r"\breceipts?\b", str(right.get("document_type_name") or ""), re.I):
            raise HTTPException(
                status_code=409, detail="The linked document is not a receipt type."
            )
        low, high = sorted((body.left_document_id, body.right_document_id))
        with get_triage_session() as triage:
            if triage.get(DismissedPaymentEvidenceSuggestion, (low, high)):
                return {
                    "created": False,
                    "skipped": True,
                    "completion_offer": None,
                    "projection": None,
                }
        receipt, invoice = right, left
    elif {left_role, right_role} != {"invoice", "receipt"}:
        raise HTTPException(
            status_code=409,
            detail=(
                "Choose one invoice or bill and one receipt or payment confirmation "
                "to record payment evidence."
            ),
        )
    else:
        receipt = left if left_role == "receipt" else right
        invoice = left if left_role == "invoice" else right
    receipt_id = int(receipt["id"])
    invoice_id = int(invoice["id"])

    init_action_queue_db()
    db = get_action_queue_session()
    try:
        action = (
            db.query(Action)
            .filter(
                Action.document_id == invoice_id,
                Action.action_type == "PAY",
                Action.status != "source_deleted",
            )
            .order_by(Action.is_primary.desc(), Action.id.asc())
            .first()
        )
        if action is None:
            linked = (
                db.query(ObligationDocument)
                .filter_by(document_id=invoice_id, excluded=False)
                .order_by(ObligationDocument.created_at.asc())
                .first()
            )
            obligation = db.get(Obligation, linked.obligation_id) if linked else None
            action = db.get(Action, obligation.primary_action_id) if obligation else None
        if action is None or action.action_type != "PAY":
            raise HTTPException(
                status_code=409,
                detail="The selected invoice does not have a payable obligation to update.",
            )

        if body.existing_relationship_only and action.obligation_id:
            existing_document = (
                db.query(ObligationDocument)
                .filter_by(obligation_id=action.obligation_id, document_id=receipt_id)
                .first()
            )
            if existing_document and (
                existing_document.excluded or existing_document.role == "receipt"
            ):
                return {
                    "created": False,
                    "skipped": True,
                    "completion_offer": None,
                    "projection": None,
                }

        manually_link_document(db, action, receipt)
        obligation = db.get(Obligation, action.obligation_id) if action.obligation_id else None
        primary = (
            db.get(Action, obligation.primary_action_id)
            if obligation and obligation.primary_action_id
            else action
        )
        primary.version = (primary.version or 1) + 1
        db.commit()
        try:
            process_manual_relationship_intents(db)
        except Exception as exc:
            logger.exception("Could not sync saved payment relationship")
            raise HTTPException(
                status_code=503,
                detail="Payment evidence saved, but relationship synchronization is pending.",
            ) from exc
        db.refresh(primary)
        suggestion = completion_suggestion(db, primary)
        completion_offer = (
            {
                "action_id": primary.id,
                "action_title": primary.title,
                "action_version": primary.version,
                "reason": suggestion["reason"],
            }
            if suggestion and primary.status != "completed"
            else None
        )
    finally:
        db.close()

    relationship = next(
        (
            item
            for item in list_document_relationships(receipt_id, direction="outgoing")
            if item["relationship_type"] == "supports" and item["target_document_id"] == invoice_id
        ),
        None,
    )
    if relationship is None:
        raise HTTPException(status_code=500, detail="The payment evidence link was not persisted.")
    result = await _project_and_record(request, relationship)
    return {**result, "created": True, "completion_offer": completion_offer}


@router.get("/documents/{document_id}")
async def get_document_relationships(
    document_id: int,
    direction: str = Query(default="all", pattern="^(all|incoming|outgoing)$"),
    include_removed: bool = False,
) -> dict[str, Any]:
    relationships = list_document_relationships(
        document_id,
        direction=direction,
        include_removed=include_removed,
    )
    return {"relationships": relationships, "count": len(relationships)}


@router.post("/reconcile-projections")
async def reconcile_relationship_projections(
    request: Request,
    limit: int = Query(default=100, ge=1, le=1000),
) -> dict[str, Any]:
    """Retry durable Paperless projections that did not previously sync."""
    init_action_queue_db()
    db = get_action_queue_session()
    try:
        process_manual_relationship_intents(db)
    finally:
        db.close()
    relationships = list_pending_projection_relationships(limit)
    run_id = start_sync_run()

    succeeded = 0
    errors: list[dict[str, str]] = []
    for relationship in relationships:
        projection = await _project_documents(
            request,
            {
                relationship["source_document_id"],
                relationship["target_document_id"],
            },
        )
        record_sync_item(
            run_id,
            {
                "relationship_id": relationship["id"],
                "source_document_id": relationship["source_document_id"],
                "target_document_id": relationship["target_document_id"],
                "relationship_type": relationship["relationship_type"],
                "synced": bool(projection["synced"]),
                "error_code": projection.get("error_code"),
                "error": projection.get("error"),
            },
        )
        if projection["synced"]:
            succeeded += 1
        else:
            errors.append(
                {
                    "relationship_id": relationship["id"],
                    "code": projection.get("error_code") or "paperless_projection_failed",
                    "message": projection["error"]
                    or "Paperless relationship fields could not be updated.",
                }
            )
    health = get_projection_health()
    failed = len(relationships) - succeeded
    finish_sync_run(run_id, health["pending"] + health["failed"])
    logger.info(
        "Relationship projection reconciliation completed: attempted=%d succeeded=%d failed=%d",
        len(relationships),
        succeeded,
        failed,
    )
    return {
        "attempted": len(relationships),
        "succeeded": succeeded,
        "failed": failed,
        "remaining": health["pending"] + health["failed"],
        "errors": errors,
    }


@router.get("/projection-sync-runs")
async def relationship_projection_sync_runs(
    limit: int = Query(default=100, ge=1, le=100),
) -> dict[str, Any]:
    """List recent manual sync attempts, including relationship-level outcomes."""
    return {"runs": list_sync_runs(limit)}


@router.get("/projection-health")
async def relationship_projection_health() -> dict[str, Any]:
    """Return aggregate projection health without document content or connector details."""
    return get_projection_health()


@router.delete("/{relationship_id}")
async def delete_relationship(
    request: Request,
    relationship_id: str,
    removed_by: str = "user",
    project_to_paperless: bool = True,
) -> dict[str, Any]:
    relationship = remove_document_relationship(relationship_id, removed_by=removed_by)
    if not relationship:
        raise HTTPException(status_code=404, detail="Document relationship not found")
    if not project_to_paperless or not relationship["paperless_projection_enabled"]:
        return {"relationship": relationship, "projection": None}
    return await _project_and_record(request, relationship)
