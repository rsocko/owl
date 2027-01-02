"""Typed document relationship API."""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any, Literal

from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

from doc_intelligence_hub.api.routers import make_paperless_client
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
    lock_payment_coverage,
    manually_link_document,
    process_manual_relationship_intents,
)
from doc_intelligence_hub.modules.action_queue.relationship_graph import (
    RelationshipGraphNotFoundError,
    build_relationship_graph,
)
from doc_intelligence_hub.modules.triage.database import (
    DismissedPaymentEvidenceSuggestion,
    ScopedRelationshipDismissal,
)
from doc_intelligence_hub.modules.triage.database import (
    get_session as get_triage_session,
)
from doc_intelligence_hub.modules.triage.duplicates import get_document_metadata
from doc_intelligence_hub.modules.triage.payment_links import (
    EXPECTED_STATUSES,
    counted_obligations,
    detect_evidence_status,
    distinct_payment_detail,
    evidence_status,
    other_payment_proofs,
    pay_action_summary,
    pay_actions_by_document,
    set_payment_link,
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


class PaymentEvidenceLinkRequest(BaseModel):
    left_document_id: int = Field(gt=0)
    right_document_id: int = Field(gt=0)
    existing_relationship_only: bool = False
    evidence_status: Literal["posted", "pending", "scheduled"] | None = None
    payment_document_id: int | None = Field(default=None, gt=0)
    action_id: int | None = Field(default=None, gt=0)
    confirm_distinct_payment: bool = False


def _payment_link(payment_id: int, invoice_id: int) -> dict[str, Any] | None:
    return next(
        (
            item
            for item in list_document_relationships(payment_id)
            if item["relationship_type"] == "supports"
            and item["source_document_id"] == payment_id
            and item["target_document_id"] == invoice_id
        ),
        None,
    )


def _save_payment_link(payment_id: int, invoice_id: int, status: str) -> dict[str, Any]:
    if _payment_link(payment_id, invoice_id) is None:
        try:
            create_document_relationship(
                source_document_id=payment_id,
                target_document_id=invoice_id,
                relationship_type="supports",
                provenance="user",
                reason_codes=["payment_evidence"]
                if status == "posted"
                else ["payment_notice", f"payment_{status}"],
                project_to_paperless=True,
                reconcile_action_queue=False,
                reclassify_same_sequence=False,
            )
        except RelationshipConflictError as exc:
            raise HTTPException(status_code=409, detail=str(exc)) from exc
    set_payment_link(payment_id, invoice_id, status)
    relationship = _payment_link(payment_id, invoice_id)
    if relationship is None:
        raise HTTPException(status_code=500, detail="The payment evidence link was not persisted.")
    return relationship


@router.get("/payment-links/{document_id}")
async def get_payment_links(document_id: int) -> dict[str, Any]:
    """List payment links touching a proof, notice, or invoice."""
    rows = [
        (item, status)
        for item in list_document_relationships(document_id)
        if item["relationship_type"] == "supports"
        and (status := evidence_status(item["reason_codes"]))
    ]
    init_action_queue_db()
    db = get_action_queue_session()
    try:
        actions = pay_actions_by_document(
            db, {document_id, *(item["target_document_id"] for item, _ in rows)}
        )
        links = []
        for item, status in rows:
            payment_id = item["source_document_id"]
            invoice_id = item["target_document_id"]
            invoice_actions = actions.get(invoice_id, [])
            counted = counted_obligations(db, payment_id) if status == "posted" else set()
            counted_ids = [a.id for a in invoice_actions if a.obligation_id in counted]
            links.append(
                {
                    "relationship_id": item["id"],
                    "payment_document_id": payment_id,
                    "invoice_document_id": invoice_id,
                    "evidence_status": status,
                    "provenance": item["provenance"],
                    "needs_review": item["provenance"] == "automatic",
                    "counted": bool(counted_ids),
                    "counted_action_ids": counted_ids,
                    "pay_actions": [pay_action_summary(a) for a in invoice_actions],
                    "created_at": item["created_at"],
                }
            )
    finally:
        db.close()
    return {
        "document_id": document_id,
        "links": links,
        "count": len(links),
        "pay_actions": [pay_action_summary(a) for a in actions.get(document_id, [])],
    }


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
    pair = {body.left_document_id, body.right_document_id}
    if len(pair) != 2:
        raise HTTPException(status_code=400, detail="Choose two different documents.")
    if body.payment_document_id is not None and body.payment_document_id not in pair:
        raise HTTPException(
            status_code=400, detail="payment_document_id must be one of the two documents."
        )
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
    left_is_statement = bool(
        re.search(r"\bstatement\b", str(left.get("document_type_name") or ""), re.I)
    )
    right_is_statement = bool(
        re.search(r"\bstatement\b", str(right.get("document_type_name") or ""), re.I)
    )
    existing = [
        item
        for item in list_document_relationships(body.left_document_id)
        if {item["source_document_id"], item["target_document_id"]} == pair
    ]
    current_link, current_status = next(
        (
            (item, status)
            for item in existing
            if item["relationship_type"] == "supports"
            and (status := evidence_status(item["reason_codes"]))
        ),
        (None, None),
    )

    def skipped(status: str | None) -> dict[str, Any]:
        return {
            "created": False,
            "skipped": True,
            "completion_offer": None,
            "projection": None,
            "evidence_status": status,
            "counted": False,
        }

    explicit_payment_id = body.payment_document_id
    if body.existing_relationship_only:
        # Automatic promotion never turns an expected payment into a posted one.
        if current_status in EXPECTED_STATUSES or body.evidence_status in EXPECTED_STATUSES:
            return skipped(current_status or body.evidence_status)
        if not any(
            item["provenance"] == "user" and item["relationship_type"] != "possible_duplicate"
            for item in existing
        ):
            raise HTTPException(
                status_code=409, detail="A user-confirmed document link is required."
            )
        right_type = str(right.get("document_type_name") or "").strip()
        if right_type.casefold() != "check - paid" and not re.search(
            r"\breceipts?\b", right_type, re.I
        ):
            raise HTTPException(
                status_code=409, detail="The linked document is not a receipt or paid check type."
            )
        low, high = sorted(pair)
        with get_triage_session() as triage:
            if triage.get(DismissedPaymentEvidenceSuggestion, (low, high)) or triage.get(
                ScopedRelationshipDismissal, (low, high, "payment")
            ):
                return skipped(current_status)
        if detect_evidence_status(right.get("title"), right.get("content")) != "posted":
            return skipped(current_status)
        status = "posted"
        explicit_payment_id = None
    else:
        if current_status in EXPECTED_STATUSES and body.evidence_status is None:
            raise HTTPException(
                status_code=409,
                detail="This is a pending or scheduled notice. Confirm that it posted first.",
            )
        if current_status == "posted" and body.evidence_status in EXPECTED_STATUSES:
            raise HTTPException(
                status_code=409,
                detail="Remove the posted payment link before recording it as expected.",
            )
        status = body.evidence_status or "posted"
        if explicit_payment_id is None and current_status in EXPECTED_STATUSES:
            explicit_payment_id = current_link["source_document_id"]

    if body.existing_relationship_only:
        receipt, payment_document = right, left
    elif explicit_payment_id is not None:
        receipt, payment_document = (
            (left, right) if explicit_payment_id == body.left_document_id else (right, left)
        )
        if classify_document_role(receipt) == "received_check":
            raise HTTPException(
                status_code=409, detail="A received check is not evidence that you paid."
            )
    elif str(
        left.get("document_type_name") or ""
    ).strip().casefold() == "check - paid" and right_role not in {"receipt", "received_check"}:
        receipt, payment_document = left, right
    elif str(
        right.get("document_type_name") or ""
    ).strip().casefold() == "check - paid" and left_role not in {"receipt", "received_check"}:
        receipt, payment_document = right, left
    elif not (
        {left_role, right_role} == {"invoice", "receipt"}
        or (left_role == "receipt" and right_is_statement)
        or (right_role == "receipt" and left_is_statement)
    ):
        raise HTTPException(
            status_code=409,
            detail=(
                "Choose one invoice, bill, or statement and one receipt, paid check, or payment "
                "confirmation to record payment evidence."
            ),
        )
    else:
        receipt = left if left_role == "receipt" else right
        payment_document = right if left_role == "receipt" else left
    receipt_id = int(receipt["id"])
    payment_document_id = int(payment_document["id"])
    reverse = _payment_link(payment_document_id, receipt_id)
    if reverse and evidence_status(reverse["reason_codes"]):
        raise HTTPException(
            status_code=409,
            detail="These documents are already linked as payment in the opposite direction.",
        )
    created = _payment_link(receipt_id, payment_document_id) is None

    init_action_queue_db()
    db = get_action_queue_session()
    completion_offer = None
    counted = False
    count_reason: str | None = None
    payables: list[Action] = []
    try:
        lock_payment_coverage(db)
        payables = pay_actions_by_document(db, {payment_document_id}).get(payment_document_id, [])
        summaries = [pay_action_summary(item) for item in payables]
        action = None
        if status in EXPECTED_STATUSES:
            count_reason = "expected_payment"
        else:
            if body.action_id is not None:
                requested = db.get(Action, body.action_id)
                action = next(
                    (
                        item
                        for item in payables
                        if requested is not None
                        and (
                            item.id == requested.id
                            or (
                                requested.action_type == "PAY"
                                and item.obligation_id is not None
                                and item.obligation_id == requested.obligation_id
                            )
                        )
                    ),
                    None,
                )
                if action is None:
                    raise HTTPException(
                        status_code=409,
                        detail="That action is not a payment action for this invoice.",
                    )
            elif len(payables) == 1:
                action = payables[0]
            else:
                count_reason = "multiple_payment_actions" if payables else "no_payment_action"
        if action is not None and action.document_id == receipt_id:
            action, count_reason = None, "payment_document_has_action"
        if action is not None:
            # Each legacy receipt edge carries the full amount, so count a proof only once.
            if counted_obligations(db, receipt_id) - {action.obligation_id}:
                action, count_reason = None, "already_counted_elsewhere"

        if action is not None:
            if body.existing_relationship_only and action.obligation_id:
                existing_document = (
                    db.query(ObligationDocument)
                    .filter_by(obligation_id=action.obligation_id, document_id=receipt_id)
                    .first()
                )
                if existing_document and (
                    existing_document.excluded or existing_document.role == "receipt"
                ):
                    return skipped(current_status)

            obligation_id = action.obligation_id
            if obligation_id and obligation_id not in counted_obligations(db, receipt_id):
                others = other_payment_proofs(db, obligation_id, receipt_id)
                if others and (
                    body.existing_relationship_only or not body.confirm_distinct_payment
                ):
                    if body.existing_relationship_only:
                        return {
                            **skipped(current_status),
                            "count_reason": "distinct_payment_confirmation_required",
                        }
                    raise HTTPException(
                        status_code=409,
                        detail=distinct_payment_detail(action.id, others),
                    )

            manually_link_document(db, action, receipt, role="receipt")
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
            counted = action.obligation_id in counted_obligations(db, receipt_id)
            count_reason = None if counted else "not_counted"
            suggestion = completion_suggestion(db, primary)
            if counted and suggestion and primary.status != "completed":
                completion_offer = {
                    "action_id": primary.id,
                    "action_title": primary.title,
                    "action_version": primary.version,
                    "reason": suggestion["reason"],
                }
    finally:
        db.close()

    result = await _project_and_record(
        request, _save_payment_link(receipt_id, payment_document_id, status)
    )
    return {
        **result,
        "created": created,
        "completion_offer": completion_offer,
        "evidence_status": status,
        "counted": counted,
        "count_reason": count_reason,
        "pay_actions": summaries,
    }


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
