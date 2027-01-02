"""Protected OWL payment-reconciliation aggregate and Mission Control projection."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import sqlite3
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Literal

import httpx
from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field, model_validator
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError

from doc_intelligence_hub.api.routers import (
    load_statement_config_from_request,
    make_paperless_client,
    require_mission_control_auth,
    require_receipt_intake_auth,
)
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    DocumentPaymentEvidenceLink,
    HistoricalPaymentScanItem,
    MonarchCategoryMapping,
    Obligation,
    ObligationPaymentEdge,
    PaymentActionReceipt,
    PaymentEvidence,
    PaymentReconciliationCase,
    PaymentScanItem,
    PaymentScanRun,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.match_context import (
    SeriesLink,
    fetch_categories,
    mapped_category_ids,
    recorded_history,
    transaction_categories,
)
from doc_intelligence_hub.modules.action_queue.match_policy import (
    MatchPreferences,
    normalize_payee,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    DEFAULT_CHECK_CANDIDATE_LIMIT,
    TYRION_BILL_MATCH_TIMEOUT_SECONDS,
    DocumentPaymentBatchDecisionRequest,
    DocumentPaymentCheckRequest,
    DocumentPaymentDecisionRequest,
    DocumentPaymentReconciliationService,
    IdempotencyConflictError,
    PaymentActionResult,
    PaymentCandidateDecisionRequest,
    PaymentCheckInProgressError,
    PaymentCheckRequest,
    PaymentCheckResult,
    PaymentConfirmRequest,
    PaymentEvidenceSnapshot,
    PaymentReconciliationService,
    PaymentReviewAction,
    PaymentReviewItem,
    PaymentSearchLimitError,
    PaymentSnapshotResult,
    RevisionConflictError,
    TyrionBillMatchingClient,
    TyrionBillMatchIngestRequest,
    TyrionInvalidResponseError,
    TyrionReceiptEvidenceIngestRequest,
)
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.database import Database as StatementsDatabase
from doc_intelligence_hub.modules.statements.payee_review import PayeeReviewService

router = APIRouter(tags=["payment-reconciliation"])
logger = logging.getLogger(__name__)


class LegacyReceiptReviewRequest(BaseModel):
    action: Literal["confirm", "reject"]
    expected_revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")


def _public_payment_projection(projection: dict) -> dict:
    return {key: value for key, value in projection.items() if not key.startswith("_")}


def _effective_bill_matching_credentials(request: Request) -> dict:
    config = load_statement_config_from_request(request)
    settings = request.app.state.hub_settings
    paperless_url = settings.paperless_url or config.source.paperless_url

    if paperless_url:
        policy_db = StatementsDatabase(config.runtime.database_path)
        try:
            saved = policy_db.get_external_signal_credentials(
                paperless_deployment_identity(paperless_url)
            )
        finally:
            policy_db.close()
        if saved is not None:
            base_url = str(saved["base_url"]).rstrip("/")
            bill_matching_url = (
                base_url
                if base_url.endswith("/api/connector/v1/bill-matches")
                else f"{base_url}/api/connector/v1/bill-matches"
            )
            return {
                "url": bill_matching_url,
                "api_token": saved["api_token"],
                "verify_ssl": bool(saved["verify_ssl"]),
                "timeout_seconds": min(
                    float(saved["timeout_seconds"]), TYRION_BILL_MATCH_TIMEOUT_SECONDS
                ),
            }

    return {
        "url": settings.tyrion_bill_matching_url,
        "api_token": (
            settings.tyrion_api_token.get_secret_value() if settings.tyrion_api_token else None
        ),
        "verify_ssl": True,
        "timeout_seconds": TYRION_BILL_MATCH_TIMEOUT_SECONDS,
    }


def _confirmed_payee_hints_for_action(
    request: Request, db, action_id: int
) -> list[tuple[str, str | None, str | None]]:
    action = db.get(Action, action_id)
    correspondent_name = (action.correspondent or "").strip() if action else ""
    if not correspondent_name:
        return []
    config = load_statement_config_from_request(request)
    settings = request.app.state.hub_settings
    paperless_url = settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        return []
    deployment_id = paperless_deployment_identity(paperless_url)
    review_service = PayeeReviewService(
        StatementsDatabase(config.runtime.database_path),
        deployment_id,
    )
    try:
        profiles = review_service.database.list_correspondent_profiles(deployment_id)
        normalized_name = " ".join(correspondent_name.casefold().split())
        matching_profiles = [
            profile
            for profile in profiles
            if normalized_name
            in {
                " ".join(name.casefold().split())
                for name in [profile.current_name, *profile.aliases]
            }
        ]
        if len(matching_profiles) != 1:
            return []
        return review_service.list_mapped_payee_hints(matching_profiles[0].correspondent_id)
    finally:
        review_service.close()


def _finalize_interrupted_check(
    service: PaymentReconciliationService,
    db,
    run_id: str,
    *,
    action_id: int,
    connector_ref: str,
    error_code: str,
) -> None:
    db.rollback()
    try:
        service.fail_check(
            run_id,
            connector_ref=connector_ref,
            error_code=error_code,
        )
    except Exception:
        logger.exception("Could not finalize interrupted payment check for action %s", action_id)


def _tyrion_error_code(exc: httpx.HTTPStatusError) -> str | None:
    try:
        payload = exc.response.json()
    except ValueError:
        return None
    error = payload.get("error") if isinstance(payload, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    return code if isinstance(code, str) and code.isascii() else None


async def _reviewed_payee_mapping_context(
    request: Request,
    *,
    document_id: int,
    connector_ref: str,
) -> tuple[list[str], str | None]:
    settings = request.app.state.hub_settings
    config = load_statement_config_from_request(request)
    paperless_url = settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        return [], "Reviewed payee mappings were not used because Paperless is not configured."

    client = None
    try:
        client = make_paperless_client(request)
        document = await client.get_document(document_id)
    except (HTTPException, PaperlessError, httpx.HTTPError, CircuitOpenError):
        logger.warning(
            "Could not resolve the Paperless correspondent for payment document %s",
            document_id,
            exc_info=True,
        )
        return [], (
            "Reviewed payee mappings were not used because OWL could not verify this "
            "document's current Paperless correspondent."
        )
    finally:
        if client is not None:
            await client.aclose()

    correspondent_id = document.get("correspondent")
    if type(correspondent_id) is not int or correspondent_id <= 0:
        return [], (
            "Reviewed payee mappings were not used because this document has no "
            "authoritative Paperless correspondent ID."
        )

    database = StatementsDatabase(config.runtime.database_path)
    service = PayeeReviewService(
        database,
        paperless_deployment_identity(paperless_url),
    )
    try:
        refs, account_scoped_count = service.reviewed_payee_refs_for_correspondent(
            connector_ref,
            correspondent_id,
        )
    finally:
        service.close()

    if len(refs) > 50:
        raise PaymentSearchLimitError("payment_too_many_reviewed_payees")
    if not refs and account_scoped_count:
        return [], (
            f"{account_scoped_count} account-specific payee mapping(s) were not used because "
            "Tyrion did not return a verifiable account identity for each transaction."
        )
    if not refs:
        return [], "No reviewed payee mapping is available for this correspondent."
    if account_scoped_count:
        return refs, (
            f"Used {len(refs)} reviewed global payee mapping(s); {account_scoped_count} "
            "account-specific mapping(s) were not used because transaction account identity "
            "is not available."
        )
    return refs, None


@dataclass(frozen=True)
class _MatchContext:
    """What OWL knows about a document that helps rank its TYRION candidates."""

    tag_ids: tuple[int, ...] = ()
    document_type_id: int | None = None
    correspondent_id: int | None = None
    series: tuple[SeriesLink, ...] = ()


async def _load_match_context(request: Request, document_id: int) -> _MatchContext:
    settings = request.app.state.hub_settings
    config = load_statement_config_from_request(request)
    paperless_url = settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        return _MatchContext()
    client = None
    try:
        client = make_paperless_client(request)
        document = await client.get_document(document_id)
    except (HTTPException, PaperlessError, httpx.HTTPError, CircuitOpenError):
        logger.warning("Could not load match metadata for document %s", document_id, exc_info=True)
        return _MatchContext()
    finally:
        if client is not None:
            await client.aclose()

    correspondent_id = document.get("correspondent")
    series: tuple[SeriesLink, ...] = ()
    database = SourceDatabase(
        config.runtime.database_path, paperless_deployment_identity(paperless_url)
    )
    try:
        series = tuple(
            SeriesLink(
                document_ids=tuple(item.document_ids),
                payee_ref=item.tyrion_payee_ref,
                payee_name=item.tyrion_payee_name,
                category_id=item.monarch_category_id,
            )
            for item in database.list_series(correspondent_id)
            if document_id in item.document_ids
        )
    except sqlite3.Error:
        logger.warning("Could not load series for document %s", document_id, exc_info=True)
    finally:
        database.close()
    return _MatchContext(
        tag_ids=tuple(document.get("tags") or ()),
        document_type_id=document.get("document_type"),
        correspondent_id=correspondent_id,
        series=series,
    )


def _series_payee_refs(request: Request, context: _MatchContext, connector_ref: str) -> list[str]:
    """Series-linked payees that still exist in the configured TYRION projection."""
    linked = [link.payee_ref for link in context.series if link.payee_ref]
    if not linked:
        return []
    settings = request.app.state.hub_settings
    config = load_statement_config_from_request(request)
    service = PayeeReviewService(
        StatementsDatabase(config.runtime.database_path),
        paperless_deployment_identity(settings.paperless_url or config.source.paperless_url),
    )
    try:
        active = dict(service.list_active_payees(connector_ref))
    finally:
        service.close()
    return [ref for ref in dict.fromkeys(linked) if ref in active]


async def _match_preferences(
    db,
    context: _MatchContext,
    *,
    document_id: int,
    correspondent: str | None,
    credentials: dict,
    connector_ref: str,
    transaction_refs: list[str],
    payee_refs: list[str],
    payee_hints: list[tuple[str, str | None, str | None]],
) -> MatchPreferences:
    # A category chosen on the series is more specific than tag or type mappings.
    category_ids = {link.category_id for link in context.series if link.category_id}
    if not category_ids:
        category_ids = mapped_category_ids(db, context.tag_ids, context.document_type_id)
    learned_refs, learned_payee_names = recorded_history(
        db,
        document_id=document_id,
        series=list(context.series),
        correspondent=correspondent,
    )
    categories = await transaction_categories(
        db, credentials, connector_ref, [*transaction_refs, *learned_refs]
    )
    payee_names = [link.payee_name for link in context.series if link.payee_name]
    payee_names += [name for name, account, _last_four in payee_hints if account is None]
    return MatchPreferences(
        category_ids=category_ids,
        learned_category_ids={categories[ref] for ref in learned_refs if ref in categories},
        category_by_ref=categories,
        payee_refs={*payee_refs, *(link.payee_ref for link in context.series if link.payee_ref)},
        payee_names={normalize_payee(name) for name in payee_names},
        learned_payee_names=learned_payee_names,
    )


def _raise_service_error(exc: Exception) -> None:
    if isinstance(exc, KeyError):
        raise HTTPException(
            status_code=404,
            detail={"code": str(exc.args[0]), "message": "Payment reconciliation item not found."},
        ) from exc
    if isinstance(exc, RevisionConflictError):
        raise HTTPException(
            status_code=409,
            detail={
                "code": str(exc),
                "message": "The payment reconciliation aggregate changed; read it again.",
            },
        ) from exc
    if isinstance(exc, IdempotencyConflictError):
        raise HTTPException(
            status_code=409,
            detail={
                "code": str(exc),
                "message": "The idempotency key was already used for another action.",
            },
        ) from exc
    if isinstance(exc, PaymentCheckInProgressError):
        raise HTTPException(
            status_code=409,
            detail={
                "code": str(exc),
                "message": "A payment check is already in progress.",
            },
        ) from exc
    messages = {
        "document_payment_candidates_unavailable": (
            "Check transactions before reviewing a document payment candidate."
        ),
        "document_payment_candidate_not_found": (
            "This transaction is no longer in the document payment results. Check again."
        ),
        "payment_candidate_not_found": (
            "This transaction is no longer in the payment results. Check for payment again."
        ),
        "payment_candidate_not_reviewable": (
            "This transaction can no longer be reviewed. Check for payment again."
        ),
        "payment_rejection_not_undoable": (
            "This transaction dismissal can no longer be undone. Check for payment again."
        ),
        "payment_candidate_not_confirmable": (
            "This transaction cannot be recorded as a payment match. "
            "Review its amount, currency, status, and other payment evidence."
        ),
        "payment_match_not_confirmable": (
            "This payment match can no longer be recorded. Check for payment again."
        ),
        "payment_find_more_requires_tyrion_v3": (
            "Find more requires Tyrion bill-match v3. Upgrade Tyrion, then retry."
        ),
        "payment_payee_connector_not_configured": (
            "Find more and reviewed-payee evidence require OWL's Tyrion payee connector "
            "reference. Configure it before retrying."
        ),
        "payment_too_many_dismissed_transactions": (
            "Tyrion accepts at most 100 dismissed transaction exclusions. Review or clear "
            "older dismissed transactions before searching again."
        ),
        "payment_too_many_reviewed_payees": (
            "Tyrion accepts at most 50 reviewed payee mappings. Narrow the mappings for this "
            "correspondent before searching again."
        ),
        "payment_v3_request_too_large": (
            "The payment search request exceeds Tyrion's 32 KiB limit. Reduce the search "
            "criteria and retry."
        ),
    }
    raise HTTPException(
        status_code=409,
        detail={
            "code": str(exc),
            "message": messages.get(str(exc), "Payment reconciliation request was rejected."),
        },
    ) from exc


@router.post(
    "/api/payment-reconciliation/v1/evidence",
    response_model=PaymentSnapshotResult,
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def ingest_payment_evidence(body: PaymentEvidenceSnapshot) -> PaymentSnapshotResult:
    """Ingest one normalized, byte-free evidence generation."""
    init_db()
    db = get_session()
    try:
        try:
            return PaymentReconciliationService(db).ingest_snapshot(body)
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post(
    "/api/payment-reconciliation/v1/tyrion-receipt-evidence",
    response_model=PaymentSnapshotResult,
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def ingest_tyrion_receipt_evidence(
    body: TyrionReceiptEvidenceIngestRequest,
) -> PaymentSnapshotResult:
    """Adapt the exact Tyrion ReceiptEvidenceResponseV1 into OWL evidence."""
    return await ingest_payment_evidence(body.to_snapshot())


@router.post(
    "/api/payment-reconciliation/v1/tyrion-bill-match",
    response_model=PaymentSnapshotResult,
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def ingest_tyrion_bill_match(
    body: TyrionBillMatchIngestRequest,
) -> PaymentSnapshotResult:
    """Adapt the exact Tyrion Bill Matching v1 result without rescoring it."""
    return await ingest_payment_evidence(body.to_snapshot())


@router.get(
    "/api/payment-reconciliation/v1/reviews",
    response_model=list[PaymentReviewItem],
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def list_payment_reviews(
    active_only: bool = True,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[PaymentReviewItem]:
    init_db()
    db = get_session()
    try:
        rows = PaymentReconciliationService(db).list_cases(
            active_only=active_only,
            limit=limit,
            offset=offset,
        )
        db.commit()
        return [PaymentReviewItem.model_validate(row) for row in rows]
    finally:
        db.close()


@router.get(
    "/api/payment-reconciliation/v1/reviews/{case_id}",
    response_model=PaymentReviewItem,
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def get_payment_review(case_id: str) -> PaymentReviewItem:
    init_db()
    db = get_session()
    try:
        try:
            return PaymentReviewItem.model_validate(
                PaymentReconciliationService(db).get_case(case_id)
            )
        except KeyError as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post(
    "/api/payment-reconciliation/v1/reviews/{case_id}/actions",
    response_model=PaymentActionResult,
    dependencies=[Depends(require_receipt_intake_auth)],
)
async def act_on_payment_review(
    case_id: str,
    body: PaymentReviewAction,
) -> PaymentActionResult:
    init_db()
    db = get_session()
    try:
        try:
            result = PaymentReconciliationService(db).act(case_id, body, actor="owl")
            return PaymentActionResult.model_validate(result)
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.get(
    "/api/mc/v1/payment-reconciliation-reviews",
    response_model=list[PaymentReviewItem],
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_list_payment_reviews(
    active_only: bool = True,
    limit: int = Query(default=100, ge=1, le=500),
    offset: int = Query(default=0, ge=0),
) -> list[PaymentReviewItem]:
    return await list_payment_reviews(active_only=active_only, limit=limit, offset=offset)


@router.get(
    "/api/mc/v1/payment-reconciliation-reviews/{case_id}",
    response_model=PaymentReviewItem,
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_get_payment_review(case_id: str) -> PaymentReviewItem:
    return await get_payment_review(case_id)


@router.post(
    "/api/mc/v1/payment-reconciliation-reviews/{case_id}/actions",
    response_model=PaymentActionResult,
    dependencies=[Depends(require_mission_control_auth)],
)
async def mc_act_on_payment_review(
    case_id: str,
    body: PaymentReviewAction,
) -> PaymentActionResult:
    init_db()
    db = get_session()
    try:
        try:
            result = PaymentReconciliationService(db).act(case_id, body, actor="mission_control")
            return PaymentActionResult.model_validate(result)
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.get(
    "/api/payment-reconciliation/v2/actions/{action_id}",
)
async def get_action_payment_check(request: Request, action_id: int) -> dict:
    init_db()
    db = get_session()
    try:
        try:
            service = PaymentReconciliationService(
                db,
                bill_matching_connector_ref=(
                    request.app.state.hub_settings.tyrion_bill_matching_connector_ref
                ),
            )
            action = db.get(Action, action_id)
            if action and action.obligation_id:
                service.resume_background_reviews(action.obligation_id)
            projection = service.payment_projection(action_id)
            db.commit()
            return {
                "contract_version": "2.0",
                "payment_check": _public_payment_projection(projection),
            }
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post("/api/payment-reconciliation/v2/actions/{action_id}/receipts/{document_id}/review")
async def review_legacy_receipt_association(
    action_id: int,
    document_id: int,
    body: LegacyReceiptReviewRequest,
) -> dict:
    init_db()
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise HTTPException(status_code=404, detail="Action not found.")
        if not action.obligation_id:
            raise HTTPException(status_code=409, detail="Action has no payment obligation.")
        evidence = (
            db.query(PaymentEvidence)
            .filter_by(
                source_system="legacy_receipt",
                connector_ref="owl-action-queue",
                evidence_ref=f"legacy-receipt-{document_id}",
            )
            .first()
        )
        if evidence is None:
            raise HTTPException(status_code=404, detail="Receipt evidence was not found.")
        edge = (
            db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=action.obligation_id, evidence_id=evidence.id)
            .first()
        )
        case = (
            db.query(PaymentReconciliationCase)
            .filter_by(
                obligation_id=action.obligation_id,
                evidence_id=evidence.id,
                case_kind="confirmation_required",
            )
            .order_by(
                PaymentReconciliationCase.active.desc(),
                PaymentReconciliationCase.updated_at.desc(),
            )
            .first()
        )
        if edge is None or case is None:
            raise HTTPException(
                status_code=409, detail="Receipt suggestion is no longer reviewable."
            )
        prior = (
            db.query(PaymentActionReceipt)
            .filter_by(case_id=case.id, idempotency_key=body.idempotency_key)
            .first()
        )
        if prior is None and (
            not case.active or edge.state != "proposed" or edge.manual_precedence
        ):
            raise HTTPException(
                status_code=409, detail="Receipt suggestion is no longer reviewable."
            )
        try:
            result = PaymentReconciliationService(db).act(
                case.id,
                PaymentReviewAction(
                    action=body.action,
                    expected_revision=body.expected_revision,
                    idempotency_key=body.idempotency_key,
                    evidence_id=evidence.id,
                    allocated_amount_minor=(
                        evidence.amount_minor if body.action == "confirm" else None
                    ),
                ),
                actor="user",
            )
        except (KeyError, ValueError, RevisionConflictError, IdempotencyConflictError) as exc:
            _raise_service_error(exc)
        return {"action_id": action.id, "document_id": document_id, **result}
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/documents/{document_id}")
async def get_document_payment_check(document_id: int) -> dict:
    init_db()
    db = get_session()
    try:
        projection = DocumentPaymentReconciliationService(db).projection(document_id)
        return {
            "contract_version": "1.0",
            "document_payment_check": projection,
        }
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/documents/{document_id}/review-summary")
async def document_payment_review_summary(request: Request, document_id: int) -> dict:
    """Return existing payment review state without starting or finalizing checks."""
    init_db()
    db = get_session()
    try:
        from doc_intelligence_hub.api.proposal_payment_evidence import (
            held_payment,
            proposal_projection,
        )

        proposals = [
            proposal_projection(db, action)
            for action in db.query(Action).filter_by(document_id=document_id).order_by(Action.id)
            if held_payment(action)
        ]
        document = DocumentPaymentReconciliationService(db).projection(document_id)
        document_state = document["state"]
        document_review = document_state in {
            "posted_match",
            "pending_match",
            "multiple_matches",
        } and any(not item["recorded"] and not item["rejected"] for item in document["candidates"])
        service = PaymentReconciliationService(
            db,
            bill_matching_connector_ref=request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
        )
        actions = (
            db.query(Action)
            .filter(Action.document_id == document_id, Action.obligation_id.isnot(None))
            .order_by(Action.id)
            .all()
        )
        results = []
        for action in actions:
            if (action.action_type or "").upper() != "PAY" or (
                action.status or "pending"
            ).lower() not in {"pending", "acknowledged", "snoozed"}:
                continue
            projection = service.payment_projection(action.id, finalize_expired=False)
            state = projection["state"]
            needs_review = state in {"conflict", "possible_double_payment"} or (
                state in {"posted_match", "pending_match", "multiple_matches", "partial_payment"}
                and any(
                    candidate.get("can_reject") or candidate.get("can_confirm")
                    for candidate in projection["candidates"]
                )
            )
            results.append(
                {
                    "action_id": action.id,
                    "title": action.title,
                    "state": state,
                    "needs_review": needs_review,
                }
            )
        return {
            "document": {"state": document_state, "needs_review": document_review},
            "actions": results,
            **({"proposals": proposals} if proposals else {}),
        }
    finally:
        db.close()


@router.post(
    "/api/payment-reconciliation/v2/documents/{document_id}/proposals/{action_id}/search",
    status_code=202,
)
async def search_proposal_payment(
    request: Request,
    document_id: int,
    action_id: int,
    background_tasks: BackgroundTasks,
) -> dict:
    """Search again for one held proposal. Never records, confirms or completes anything."""
    from doc_intelligence_hub.api.automatic_payment_work import drain_payment_work
    from doc_intelligence_hub.api.proposal_payment_evidence import request_proposal_search

    try:
        work_id = request_proposal_search(document_id, action_id)
    except KeyError as exc:
        raise HTTPException(status_code=404, detail=exc.args[0]) from exc
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc
    if work_id:
        background_tasks.add_task(drain_payment_work, request, [work_id])
    return {"status": "queued" if work_id else "checking", "action_id": action_id}


@router.post("/api/payment-reconciliation/v2/documents/{document_id}/check-payment")
async def check_document_payment(
    request: Request,
    document_id: int,
    body: DocumentPaymentCheckRequest,
) -> dict:
    init_db()
    db = get_session()
    try:
        settings = request.app.state.hub_settings
        service = DocumentPaymentReconciliationService(
            db,
            bill_matching_connector_ref=settings.tyrion_bill_matching_connector_ref,
        )
        try:
            check, tyrion_request, replay = service.start_check(document_id, body)
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
        if replay:
            return {
                "contract_version": "1.0",
                "status": check.status,
                "idempotent": True,
                "document_payment_check": service.projection(document_id),
            }

        try:
            credentials = _effective_bill_matching_credentials(request)
        except Exception:
            logger.exception("Could not load Tyrion settings for document %s", document_id)
            service.fail_check(document_id, check.run_id, "tyrion_check_failed")
            raise
        if not credentials["url"]:
            projection = service.fail_check(document_id, check.run_id, "tyrion_not_configured")
            return {
                "contract_version": "1.0",
                "status": "source_unavailable",
                "idempotent": False,
                "document_payment_check": projection,
            }
        try:
            response = await TyrionBillMatchingClient(
                url=credentials["url"],
                api_token=credentials["api_token"],
                verify_ssl=credentials["verify_ssl"],
                timeout_seconds=credentials["timeout_seconds"],
            ).check(tyrion_request)
        except asyncio.CancelledError:
            service.fail_check(document_id, check.run_id, "tyrion_check_cancelled")
            raise
        except httpx.TimeoutException:
            projection = service.fail_check(document_id, check.run_id, "tyrion_timeout")
        except httpx.HTTPStatusError as exc:
            logger.warning(
                "Tyrion payment check returned HTTP %s for document %s",
                exc.response.status_code,
                document_id,
            )
            projection = service.fail_check(
                document_id, check.run_id, f"tyrion_http_{exc.response.status_code}"
            )
        except httpx.RequestError as exc:
            logger.warning(
                "Tyrion payment check transport failed for document %s: %s", document_id, exc
            )
            projection = service.fail_check(
                document_id, check.run_id, "tyrion_transport_unavailable"
            )
        except TyrionInvalidResponseError as exc:
            logger.warning(
                "Tyrion returned an invalid payment response for document %s: %s", document_id, exc
            )
            projection = service.fail_check(document_id, check.run_id, "tyrion_response_invalid")
        except Exception:
            logger.exception("Unexpected Tyrion payment check failure for document %s", document_id)
            service.fail_check(document_id, check.run_id, "tyrion_check_failed")
            raise
        else:
            try:
                context = await _load_match_context(request, document_id)
                action_row = (
                    db.query(Action.correspondent).filter(Action.document_id == document_id).first()
                )
                preferences = await _match_preferences(
                    db,
                    context,
                    document_id=document_id,
                    correspondent=action_row[0] if action_row else None,
                    credentials=credentials,
                    connector_ref=settings.tyrion_bill_matching_connector_ref,
                    transaction_refs=[item.transaction_ref for item in response.candidates],
                    payee_refs=[],
                    payee_hints=[],
                )
                projection = service.finish_check(
                    document_id, check.run_id, response, preferences=preferences
                )
            except ValueError as exc:
                if str(exc) not in {
                    "tyrion_request_ref_mismatch",
                    "tyrion_bill_ref_mismatch",
                }:
                    logger.exception("Could not apply Tyrion result for document %s", document_id)
                    service.fail_check(document_id, check.run_id, "tyrion_check_failed")
                    raise
                logger.warning(
                    "Tyrion result identifiers did not match document %s: %s", document_id, exc
                )
                projection = service.fail_check(document_id, check.run_id, str(exc))
        return {
            "contract_version": "1.0",
            "status": "source_unavailable"
            if projection["state"] == "source_unavailable"
            else "completed",
            "idempotent": False,
            "document_payment_check": projection,
        }
    finally:
        db.close()


@router.post("/api/payment-reconciliation/v2/documents/{document_id}/review")
async def review_document_payment_candidate(
    document_id: int,
    body: DocumentPaymentDecisionRequest,
) -> dict:
    init_db()
    db = get_session()
    try:
        try:
            projection = DocumentPaymentReconciliationService(db).decide(
                document_id,
                body,
                actor="owl",
            )
            idempotent = projection.pop("idempotent", False)
            return {
                "contract_version": "1.0",
                "document_payment_check": _public_payment_projection(projection),
                "idempotent": idempotent,
            }
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post("/api/payment-reconciliation/v2/documents/{document_id}/review-batch")
async def review_document_payment_batch(
    document_id: int,
    body: DocumentPaymentBatchDecisionRequest,
) -> dict:
    init_db()
    db = get_session()
    try:
        try:
            projection = DocumentPaymentReconciliationService(db).decide_batch(
                document_id, body, actor="owl"
            )
            idempotent = projection.pop("idempotent", False)
            return {
                "contract_version": "1.0",
                "document_payment_check": _public_payment_projection(projection),
                "idempotent": idempotent,
            }
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


async def _check_payment(
    request: Request,
    action_id: int,
    body: PaymentCheckRequest,
    *,
    background: bool = False,
    force_background: bool = False,
) -> dict:
    init_db()
    db = get_session()
    try:
        settings = request.app.state.hub_settings
        connector_ref = settings.tyrion_bill_matching_connector_ref
        service = PaymentReconciliationService(
            db,
            bill_matching_connector_ref=connector_ref,
        )
        try:
            credentials = _effective_bill_matching_credentials(request)
        except Exception as exc:
            logger.exception("Could not load Tyrion payment settings for action %s", action_id)
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "tyrion_settings_unavailable",
                    "message": "OWL could not load Tyrion settings; no payment search was started.",
                },
            ) from exc

        bill_matching_url = credentials["url"]
        payee_connector_ref = settings.tyrion_payee_connector_ref
        use_v3 = False
        use_v4 = False
        mapping_notice = None
        tyrion_client = None
        if body.search.mode == "discovery" and not bill_matching_url:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "tyrion_not_configured",
                    "message": "Find more requires a configured Tyrion bill-matching endpoint.",
                },
            )
        if bill_matching_url:
            tyrion_client = TyrionBillMatchingClient(
                url=bill_matching_url,
                api_token=credentials["api_token"],
                verify_ssl=credentials["verify_ssl"],
                timeout_seconds=credentials["timeout_seconds"],
            )
        if bill_matching_url:
            try:
                capabilities = await tyrion_client.bill_match_capabilities()
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                code = (
                    "tyrion_capabilities_auth_failed"
                    if status in {401, 403}
                    else f"tyrion_capabilities_http_{status}"
                )
                message = (
                    "Tyrion rejected the capability check; verify the API token."
                    if status in {401, 403}
                    else "OWL could not verify Tyrion bill-match capabilities."
                )
                raise HTTPException(
                    status_code=502, detail={"code": code, "message": message}
                ) from exc
            except (httpx.RequestError, httpx.TimeoutException) as exc:
                raise HTTPException(
                    status_code=503,
                    detail={
                        "code": "tyrion_capabilities_unavailable",
                        "message": (
                            "OWL could not verify Tyrion bill-match capabilities. "
                            "Check the connection and retry."
                        ),
                    },
                ) from exc
            except TyrionInvalidResponseError as exc:
                raise HTTPException(
                    status_code=502,
                    detail={
                        "code": "tyrion_capabilities_response_invalid",
                        "message": "Tyrion returned an invalid capability response.",
                    },
                ) from exc
            supports_v4 = bool(capabilities and "4.0" in capabilities.bill_match_versions)
            supports_v3 = supports_v4 or bool(
                capabilities and "3.0" in capabilities.bill_match_versions
            )
            use_v3 = bool(
                supports_v3 and (payee_connector_ref or capabilities.unmapped_search_supported)
            )
            use_v4 = supports_v4 and use_v3
            if supports_v3 and not use_v3:
                if body.search.mode == "discovery":
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "payment_unmapped_search_requires_tyrion_upgrade",
                            "message": (
                                "This Tyrion deployment does not support Find more without "
                                "reviewed payee setup. Upgrade Tyrion to a version advertising "
                                "unmappedSearchSupported, then retry. No mapping setup is "
                                "needed after that upgrade; Check again remains available using v2."
                            ),
                        },
                    )
                mapping_notice = (
                    "This ordinary check used v2. Upgrade Tyrion to enable Find more without "
                    "payee mapping setup. Reviewed payee mappings were not used because "
                    "OWL_TYRION_PAYEE_CONNECTOR_REF is not configured."
                )
            elif not use_v3:
                if body.search.mode == "discovery":
                    raise HTTPException(
                        status_code=409,
                        detail={
                            "code": "payment_find_more_requires_tyrion_v3",
                            "message": (
                                "Find more requires Tyrion bill-match v3. Upgrade Tyrion, "
                                "then retry."
                            ),
                        },
                    )
                mapping_notice = (
                    "Tyrion v3 is unavailable. This ordinary check used v2; reviewed payee "
                    "mappings and Find more require a Tyrion upgrade."
                )
        if use_v3 and not payee_connector_ref:
            mapping_notice = (
                "Reviewed payee mappings were not used because OWL_TYRION_PAYEE_CONNECTOR_REF "
                "is not configured. Payment search and Find more do not require mapping setup. "
                "To use existing reviewed mappings, configure their exact Tyrion payee "
                "projection connectorRef and restart OWL."
            )

        reviewed_payee_refs: list[str] = []
        action = db.query(Action).filter_by(id=action_id).first()
        context = (
            await _load_match_context(request, action.document_id)
            if bill_matching_url and action is not None
            else _MatchContext()
        )
        if use_v3 and payee_connector_ref:
            if action is None:
                _raise_service_error(KeyError("action_not_found"))
            try:
                reviewed_payee_refs, mapping_notice = await _reviewed_payee_mapping_context(
                    request,
                    document_id=action.document_id,
                    connector_ref=payee_connector_ref,
                )
            except PaymentSearchLimitError as exc:
                _raise_service_error(exc)
            series_refs = _series_payee_refs(request, context, payee_connector_ref)
            if series_refs:
                if not reviewed_payee_refs:
                    mapping_notice = None
                reviewed_payee_refs = list(dict.fromkeys([*series_refs, *reviewed_payee_refs]))[:50]
        try:
            run, tyrion_request, replay = service.start_check(
                action_id,
                body,
                actor="system" if background else "user",
                ignore_background_freshness=force_background,
                use_v3=use_v3,
                use_v4=use_v4,
                payee_connector_ref=payee_connector_ref,
                reviewed_payee_refs=reviewed_payee_refs,
                mapping_notice=mapping_notice,
            )
            if replay:
                projection = service.payment_projection(action_id)
                return PaymentCheckResult(
                    run_id=run.id,
                    status=run.status,
                    idempotent=True,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")

            if not bill_matching_url:
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code="tyrion_not_configured",
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            try:
                if use_v4:
                    response = await tyrion_client.check_v4(tyrion_request)
                elif use_v3:
                    response = await tyrion_client.check_v3(tyrion_request)
                else:
                    response = await tyrion_client.check(tyrion_request)
            except asyncio.CancelledError:
                logger.warning("Tyrion payment check was cancelled for action %s", action_id)
                _finalize_interrupted_check(
                    service,
                    db,
                    run.id,
                    action_id=action_id,
                    connector_ref=connector_ref,
                    error_code="tyrion_check_cancelled",
                )
                raise
            except httpx.TimeoutException as exc:
                logger.warning("Tyrion payment check timed out for action %s: %s", action_id, exc)
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code="tyrion_timeout",
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            except httpx.HTTPStatusError as exc:
                status = exc.response.status_code
                logger.warning(
                    "Tyrion payment check returned HTTP %s for action %s",
                    status,
                    action_id,
                )
                upstream_code = _tyrion_error_code(exc)
                search_limit_codes = {
                    "bill_match_query_too_broad",
                    "bill_match_search_limit_exceeded",
                }
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code=(
                        f"tyrion_{upstream_code}"
                        if upstream_code in search_limit_codes
                        else f"tyrion_http_{status}"
                    ),
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            except httpx.RequestError as exc:
                logger.warning(
                    "Tyrion payment check transport failed for action %s: %s",
                    action_id,
                    exc,
                )
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code="tyrion_transport_unavailable",
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            except TyrionInvalidResponseError as exc:
                logger.warning(
                    "Tyrion payment check returned an invalid response for action %s: %s",
                    action_id,
                    exc,
                )
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code="tyrion_response_invalid",
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            except Exception:
                logger.exception("Unexpected Tyrion payment check failure for action %s", action_id)
                _finalize_interrupted_check(
                    service,
                    db,
                    run.id,
                    action_id=action_id,
                    connector_ref=connector_ref,
                    error_code="tyrion_check_failed",
                )
                raise
            try:
                mapped_payee_hints = _confirmed_payee_hints_for_action(request, db, action_id)
                preferences = await _match_preferences(
                    db,
                    context,
                    document_id=action.document_id,
                    correspondent=action.correspondent,
                    credentials=credentials,
                    connector_ref=connector_ref,
                    transaction_refs=[item.transaction_ref for item in response.candidates],
                    payee_refs=reviewed_payee_refs,
                    payee_hints=mapped_payee_hints,
                )
                projection = service.finish_check(
                    run.id,
                    response,
                    connector_ref=connector_ref,
                    mapped_payee_hints=mapped_payee_hints,
                    mapping_notice=mapping_notice,
                    preferences=preferences,
                    candidate_limit=(
                        body.search.candidate_limit or DEFAULT_CHECK_CANDIDATE_LIMIT
                        if body.search.mode == "check"
                        else None
                    ),
                )
            except ValueError as exc:
                if str(exc) not in {
                    "tyrion_request_ref_mismatch",
                    "tyrion_bill_ref_mismatch",
                }:
                    logger.exception(
                        "Could not apply Tyrion payment check result for action %s",
                        action_id,
                    )
                    _finalize_interrupted_check(
                        service,
                        db,
                        run.id,
                        action_id=action_id,
                        connector_ref=connector_ref,
                        error_code="tyrion_check_failed",
                    )
                    raise
                logger.warning(
                    "Tyrion payment check returned mismatched identifiers for action %s: %s",
                    action_id,
                    exc,
                )
                projection = service.fail_check(
                    run.id,
                    connector_ref=connector_ref,
                    error_code=str(exc),
                )
                return PaymentCheckResult(
                    run_id=run.id,
                    status="source_unavailable",
                    idempotent=False,
                    payment=_public_payment_projection(projection),
                ).model_dump(mode="json")
            except Exception:
                logger.exception(
                    "Could not apply Tyrion payment check result for action %s",
                    action_id,
                )
                _finalize_interrupted_check(
                    service,
                    db,
                    run.id,
                    action_id=action_id,
                    connector_ref=connector_ref,
                    error_code="tyrion_check_failed",
                )
                raise
            return PaymentCheckResult(
                run_id=run.id,
                status="completed",
                idempotent=False,
                payment=_public_payment_projection(projection),
            ).model_dump(mode="json")
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


class BackgroundPaymentCheckRequest(BaseModel):
    limit: int = Field(default=5, ge=1, le=5)


@router.post("/api/payment-reconciliation/v2/background-checks")
async def background_payment_checks(request: Request, body: BackgroundPaymentCheckRequest) -> dict:
    """Check a small batch of due obligations without confirming payment."""
    init_db()
    db = get_session()
    try:
        service = PaymentReconciliationService(db)
        candidates = [
            (action.id, service._action_revision(action, obligation))
            for action, obligation in service.background_check_candidates(
                now=datetime.now(UTC).replace(tzinfo=None), limit=body.limit
            )
        ]
    finally:
        db.close()

    if candidates and not _effective_bill_matching_credentials(request)["url"]:
        raise HTTPException(status_code=503, detail="tyrion_not_configured")

    checked = skipped = 0
    for action_id, revision in candidates:
        try:
            result = await _check_payment(
                request,
                action_id,
                PaymentCheckRequest(
                    revision=revision,
                    idempotency_key=f"background:{uuid.uuid4().hex}",
                ),
                background=True,
            )
        except HTTPException as exc:
            if exc.status_code not in (404, 409):
                raise
            skipped += 1
            continue
        checked += 1
        if result["status"] == "source_unavailable":
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "payment_source_unavailable",
                    "checked": checked,
                    "skipped": skipped,
                },
            )
    return {"checked": checked, "skipped": skipped}


class ForcePaymentScanScope(BaseModel):
    action_ids: list[int] | None = Field(default=None, min_length=1, max_length=500)


class PaymentPriorityRequest(BaseModel):
    action_ids: list[int] = Field(min_length=1, max_length=200)


@router.post("/api/payment-reconciliation/v2/priority")
async def payment_priority(body: PaymentPriorityRequest) -> dict:
    from doc_intelligence_hub.modules.action_queue.payment_priority import payment_priority_states
    from doc_intelligence_hub.modules.triage.database import get_session as get_triage_session
    from doc_intelligence_hub.modules.triage.database import init_db as init_triage_db

    init_db()
    init_triage_db()
    db = get_session()
    triage = get_triage_session()
    try:
        return {"states": payment_priority_states(db, triage, body.action_ids)}
    finally:
        triage.close()
        db.close()


class ForcePaymentScanStart(ForcePaymentScanScope):
    preview_digest: str = Field(min_length=64, max_length=64)


def _force_payment_scan_scope(db, body: ForcePaymentScanScope) -> tuple[list[tuple[int, str]], str]:
    service = PaymentReconciliationService(db)
    selected = set(body.action_ids) if body.action_ids is not None else None
    candidates = service.background_check_candidates(
        now=datetime.now(UTC).replace(tzinfo=None),
        limit=None,
        ignore_freshness=True,
    )
    scope = sorted(
        (action.id, service._action_revision(action, obligation))
        for action, obligation in candidates
        if selected is None or action.id in selected
    )
    payload = json.dumps(scope, separators=(",", ":")).encode("utf-8")
    return scope, hashlib.sha256(payload).hexdigest()


def _payment_scan_status(db, run: PaymentScanRun) -> dict:
    model = HistoricalPaymentScanItem if run.kind == "historical" else PaymentScanItem
    items = (
        db.query(model)
        .filter_by(run_id=run.id)
        .order_by(model.document_id if run.kind == "historical" else model.action_id)
        .all()
    )
    counts = {
        state: sum(item.status == state for item in items)
        for state in ("pending", "running", "completed", "skipped", "failed")
    }
    return {
        "run_id": run.id,
        "kind": run.kind,
        "scope": run.scope or {},
        "status": run.status,
        "counts": {**counts, "total": len(items)},
        "retry_after": run.retry_after.isoformat() + "Z" if run.retry_after else None,
        "failures": [
            {
                ("document_id" if run.kind == "historical" else "action_id"): (
                    item.document_id if run.kind == "historical" else item.action_id
                ),
                "status": item.status,
                "code": item.error_code,
            }
            for item in items
            if item.status in {"failed", "skipped"}
        ],
        "documents": [
            {
                "document_id": item.document_id,
                "status": item.status,
                "needs_review": (
                    any(
                        not candidate["recorded"] and not candidate["rejected"]
                        for candidate in DocumentPaymentReconciliationService(db).projection(
                            item.document_id
                        )["candidates"]
                    )
                    if item.status == "completed"
                    else False
                ),
            }
            for item in items
        ]
        if run.kind == "historical"
        else [],
    }


@router.post("/api/payment-reconciliation/v2/force-scans/preview")
async def preview_force_payment_scan(body: ForcePaymentScanScope) -> dict:
    init_db()
    db = get_session()
    try:
        scope, digest = _force_payment_scan_scope(db, body)
        return {
            "preview_digest": digest,
            "eligible_count": len(scope),
            "requested_count": len(set(body.action_ids)) if body.action_ids is not None else None,
            "source": "tyrion_bill_match",
            "batch_size": 5,
            "message": (
                "Checks eligible open payments without changing recorded decisions, "
                "snoozes, deferrals, or action completion."
            ),
        }
    finally:
        db.close()


@router.post("/api/payment-reconciliation/v2/force-scans", status_code=202)
async def start_force_payment_scan(
    request: Request,
    body: ForcePaymentScanStart,
    background_tasks: BackgroundTasks,
) -> dict:
    init_db()
    db = get_session()
    try:
        scope, digest = _force_payment_scan_scope(db, body)
        if digest != body.preview_digest:
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "payment_scan_preview_stale",
                    "message": "Preview the scope again.",
                },
            )
        if not scope:
            raise HTTPException(
                status_code=409,
                detail={"code": "payment_scan_empty", "message": "No eligible payments to check."},
            )
        if not _effective_bill_matching_credentials(request)["url"]:
            raise HTTPException(status_code=503, detail="tyrion_not_configured")
        existing = db.query(PaymentScanRun).filter_by(active_slot="force").first()
        if existing:
            if existing.scope_digest == digest:
                return {**_payment_scan_status(db, existing), "attached": True}
            raise HTTPException(
                status_code=409,
                detail={
                    "code": "payment_scan_in_progress",
                    "message": "Another payment scan is already running.",
                    "run_id": existing.id,
                },
            )
        try:
            run = PaymentScanRun(kind="force", scope_digest=digest, active_slot="force")
            db.add(run)
            db.flush()
            db.add_all(
                PaymentScanItem(run_id=run.id, action_id=action_id) for action_id, _ in scope
            )
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(
                status_code=409,
                detail={"code": "payment_scan_in_progress", "message": "Another scan started."},
            ) from None
        result = _payment_scan_status(db, run)
        background_tasks.add_task(_drain_force_payment_scan, request, run.id)
        return {**result, "attached": False}
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/force-scans/latest")
async def latest_force_payment_scan() -> dict:
    init_db()
    db = get_session()
    try:
        run = (
            db.query(PaymentScanRun)
            .filter_by(kind="force")
            .order_by(PaymentScanRun.created_at.desc(), PaymentScanRun.id.desc())
            .first()
        )
        return {"run": _payment_scan_status(db, run) if run else None}
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/force-scans/{run_id}")
async def get_force_payment_scan(run_id: str) -> dict:
    init_db()
    db = get_session()
    try:
        run = db.get(PaymentScanRun, run_id)
        if run is None or run.kind != "force":
            raise HTTPException(status_code=404, detail="payment_scan_not_found")
        return _payment_scan_status(db, run)
    finally:
        db.close()


async def _drain_force_payment_scan(request: Request, run_id: str) -> None:
    token = uuid.uuid4().hex
    now = datetime.now(UTC).replace(tzinfo=None)
    db = get_session()
    try:
        claimed = (
            db.query(PaymentScanRun)
            .filter(
                PaymentScanRun.id == run_id,
                PaymentScanRun.active_slot == "force",
                or_(PaymentScanRun.lease_until.is_(None), PaymentScanRun.lease_until < now),
                or_(PaymentScanRun.retry_after.is_(None), PaymentScanRun.retry_after <= now),
            )
            .update(
                {
                    PaymentScanRun.lease_token: token,
                    PaymentScanRun.lease_until: now + timedelta(minutes=5),
                    PaymentScanRun.status: "running",
                    PaymentScanRun.retry_after: None,
                },
                synchronize_session=False,
            )
        )
        db.commit()
    finally:
        db.close()
    if not claimed:
        return

    try:
        for _ in range(5):
            db = get_session()
            try:
                run = db.get(PaymentScanRun, run_id)
                if not run or run.lease_token != token:
                    return
                run.lease_until = datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=5)
                item = (
                    db.query(PaymentScanItem)
                    .filter(
                        PaymentScanItem.run_id == run_id,
                        PaymentScanItem.status.in_(("pending", "running")),
                    )
                    .order_by(PaymentScanItem.action_id)
                    .first()
                )
                if not item:
                    run.status = "completed"
                    run.active_slot = None
                    run.finished_at = datetime.now(UTC).replace(tzinfo=None)
                    db.commit()
                    return
                action_id = item.action_id
                item_id = item.id
                action = db.get(Action, action_id)
                if not action or not action.obligation_id:
                    item.status = "skipped"
                    item.error_code = "payment_no_longer_eligible"
                    db.commit()
                    continue
                obligation = db.get(Obligation, action.obligation_id)
                if obligation is None:
                    item.status = "skipped"
                    item.error_code = "payment_no_longer_eligible"
                    db.commit()
                    continue
                revision = PaymentReconciliationService._action_revision(action, obligation)
                item.status = "running"
                db.commit()
            finally:
                db.close()
            outcome, code, outage = "completed", None, False
            try:
                result = await _check_payment(
                    request,
                    action_id,
                    PaymentCheckRequest(
                        revision=revision,
                        idempotency_key=f"force:{run_id}:{action_id}",
                    ),
                    background=True,
                    force_background=True,
                )
                if result["status"] == "source_unavailable":
                    outcome, code, outage = "failed", "payment_source_unavailable", True
                elif result["status"] != "completed":
                    outcome, code = "failed", "payment_check_interrupted"
            except HTTPException as exc:
                if exc.status_code in (404, 409, 422):
                    outcome, code = "skipped", "payment_no_longer_eligible"
                else:
                    outcome, code, outage = "failed", "payment_source_unavailable", True
            except Exception:
                logger.exception("Force payment scan failed for action %s", action_id)
                outcome, code, outage = "failed", "payment_check_failed", True
            db = get_session()
            try:
                run = db.get(PaymentScanRun, run_id)
                item = db.get(PaymentScanItem, item_id)
                if not run or run.lease_token != token or not item:
                    return
                item.status, item.error_code = outcome, code
                db.flush()
                remaining = (
                    db.query(PaymentScanItem.id)
                    .filter(
                        PaymentScanItem.run_id == run_id,
                        PaymentScanItem.status.in_(("pending", "running")),
                    )
                    .first()
                )
                if not remaining:
                    run.status = "completed"
                    run.active_slot = None
                    run.finished_at = datetime.now(UTC).replace(tzinfo=None)
                elif outage:
                    run.status = "waiting"
                    run.retry_after = datetime.now(UTC).replace(tzinfo=None) + timedelta(hours=6)
                db.commit()
                if outage or not remaining:
                    return
            finally:
                db.close()
    finally:
        db = get_session()
        try:
            run = db.get(PaymentScanRun, run_id)
            if run and run.lease_token == token:
                run.lease_token = None
                run.lease_until = None
                db.commit()
        finally:
            db.close()


@router.post("/api/payment-reconciliation/v2/force-scans/drain")
async def drain_force_payment_scans(request: Request) -> dict:
    init_db()
    db = get_session()
    try:
        run = db.query(PaymentScanRun).filter_by(active_slot="force").first()
        run_id = run.id if run else None
    finally:
        db.close()
    if run_id:
        await _drain_force_payment_scan(request, run_id)
    return {"run_id": run_id}


class HistoricalPaymentScanScope(BaseModel):
    created_after: date
    created_before: date
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    after_id: int | None = Field(default=None, ge=1)

    @model_validator(mode="after")
    def validate_dates(self):
        if self.created_after > self.created_before:
            raise ValueError("The start date must not be after the end date.")
        return self


class HistoricalPaymentScanStart(HistoricalPaymentScanScope):
    preview_digest: str = Field(min_length=64, max_length=64)


async def _historical_preview(request: Request, db, body: HistoricalPaymentScanScope) -> dict:
    from doc_intelligence_hub.modules.action_queue.historical_payment_scan import (
        discover_historical_payments,
    )

    client = make_paperless_client(request)
    try:
        preview = await discover_historical_payments(
            client,
            db,
            created_after=body.created_after,
            created_before=body.created_before,
            currency=body.currency,
            after_id=body.after_id,
        )
    finally:
        await client.aclose()
    scope = body.model_dump(mode="json", exclude={"preview_digest"})
    digest = hashlib.sha256(
        json.dumps(
            {"scope": scope, "preview": preview}, sort_keys=True, separators=(",", ":")
        ).encode("utf-8")
    ).hexdigest()
    return {**preview, "preview_digest": digest}


@router.post("/api/payment-reconciliation/v2/historical-scans/preview")
async def preview_historical_payment_scan(
    request: Request, body: HistoricalPaymentScanScope
) -> dict:
    init_db()
    db = get_session()
    try:
        return await _historical_preview(request, db, body)
    finally:
        db.close()


@router.post("/api/payment-reconciliation/v2/historical-scans", status_code=202)
async def start_historical_payment_scan(
    request: Request,
    body: HistoricalPaymentScanStart,
    background_tasks: BackgroundTasks,
) -> dict:
    init_db()
    db = get_session()
    try:
        preview = await _historical_preview(request, db, body)
        if preview["preview_digest"] != body.preview_digest:
            raise HTTPException(409, detail={"code": "payment_scan_preview_stale"})
        if not preview["candidates"]:
            raise HTTPException(409, detail={"code": "payment_scan_empty"})
        if not _effective_bill_matching_credentials(request)["url"]:
            raise HTTPException(503, detail="tyrion_not_configured")
        if db.query(PaymentScanRun).filter_by(active_slot="historical").first():
            raise HTTPException(409, detail={"code": "payment_scan_in_progress"})
        try:
            run = PaymentScanRun(
                kind="historical",
                scope_digest=body.preview_digest,
                scope={
                    **body.model_dump(mode="json", exclude={"preview_digest"}),
                    "next_after_id": preview["next_after_id"],
                    "examined_count": preview["examined_count"],
                    "skipped": preview["skipped"],
                },
                active_slot="historical",
            )
            db.add(run)
            db.flush()
            db.add_all(
                HistoricalPaymentScanItem(
                    run_id=run.id,
                    document_id=candidate["document_id"],
                    document_modified=candidate["document_modified"],
                    criteria=candidate["criteria"],
                )
                for candidate in preview["candidates"]
            )
            db.commit()
        except IntegrityError:
            db.rollback()
            raise HTTPException(409, detail={"code": "payment_scan_in_progress"}) from None
        result = _payment_scan_status(db, run)
        background_tasks.add_task(_drain_historical_payment_scan, request, run.id)
        return result
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/historical-scans/latest")
async def latest_historical_payment_scan() -> dict:
    init_db()
    db = get_session()
    try:
        run = (
            db.query(PaymentScanRun)
            .filter_by(kind="historical")
            .order_by(PaymentScanRun.created_at.desc(), PaymentScanRun.id.desc())
            .first()
        )
        return {"run": _payment_scan_status(db, run) if run else None}
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/historical-scans/review")
async def historical_payment_scan_review(after_id: int = Query(default=0, ge=0)) -> dict:
    init_db()
    db = get_session()
    try:
        completed = db.query(HistoricalPaymentScanItem.document_id).filter_by(status="completed")
        checks = (
            db.query(DocumentPaymentCheck)
            .filter(
                DocumentPaymentCheck.document_id.in_(completed),
                DocumentPaymentCheck.document_id > after_id,
                DocumentPaymentCheck.status == "completed",
            )
            .order_by(DocumentPaymentCheck.document_id)
            .limit(101)
            .all()
        )
        page = checks[:100]
        decisions = {
            (link.document_id, link.transaction_ref)
            for link in db.query(DocumentPaymentEvidenceLink)
            .filter(
                DocumentPaymentEvidenceLink.document_id.in_([check.document_id for check in page])
            )
            .all()
        }
        documents = [
            {"document_id": check.document_id}
            for check in page
            if any(
                (check.document_id, candidate.get("transactionRef")) not in decisions
                for candidate in (check.response_payload or {}).get("candidates", [])
            )
        ]
        return {
            "documents": documents,
            "next_after_id": page[-1].document_id if len(checks) > 100 else None,
        }
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/historical-scans/{run_id}")
async def get_historical_payment_scan(run_id: str) -> dict:
    init_db()
    db = get_session()
    try:
        run = db.get(PaymentScanRun, run_id)
        if not run or run.kind != "historical":
            raise HTTPException(404, detail="payment_scan_not_found")
        return _payment_scan_status(db, run)
    finally:
        db.close()


async def _drain_historical_payment_scan(request: Request, run_id: str) -> None:
    from doc_intelligence_hub.modules.action_queue.historical_payment_scan import has_open_payment

    token = uuid.uuid4().hex
    now = datetime.now(UTC).replace(tzinfo=None)
    db = get_session()
    try:
        claimed = (
            db.query(PaymentScanRun)
            .filter(
                PaymentScanRun.id == run_id,
                PaymentScanRun.active_slot == "historical",
                or_(PaymentScanRun.lease_until.is_(None), PaymentScanRun.lease_until < now),
                or_(PaymentScanRun.retry_after.is_(None), PaymentScanRun.retry_after <= now),
            )
            .update(
                {
                    PaymentScanRun.lease_token: token,
                    PaymentScanRun.lease_until: now + timedelta(minutes=5),
                    PaymentScanRun.status: "running",
                    PaymentScanRun.retry_after: None,
                },
                synchronize_session=False,
            )
        )
        db.commit()
    finally:
        db.close()
    if not claimed:
        return
    try:
        for _ in range(5):
            db = get_session()
            try:
                run = db.get(PaymentScanRun, run_id)
                if not run or run.lease_token != token:
                    return
                run.lease_until = datetime.now(UTC).replace(tzinfo=None) + timedelta(minutes=5)
                item = (
                    db.query(HistoricalPaymentScanItem)
                    .filter(
                        HistoricalPaymentScanItem.run_id == run_id,
                        HistoricalPaymentScanItem.status.in_(("pending", "running")),
                    )
                    .order_by(HistoricalPaymentScanItem.document_id)
                    .first()
                )
                if not item:
                    run.status, run.active_slot = "completed", None
                    run.finished_at = datetime.now(UTC).replace(tzinfo=None)
                    db.commit()
                    return
                item_id, document_id = item.id, item.document_id
                modified, criteria = item.document_modified, dict(item.criteria)
                key = f"historical:{run_id}:{document_id}"
                check = db.get(DocumentPaymentCheck, document_id)
                if check and check.idempotency_key == key:
                    if check.status == "checking":
                        DocumentPaymentReconciliationService(db).fail_check(
                            document_id, check.run_id, "payment_check_interrupted"
                        )
                        item.status, item.error_code = "failed", "payment_check_interrupted"
                    else:
                        item.status = "completed" if check.status == "completed" else "failed"
                        item.error_code = check.error_code
                    db.commit()
                    continue
                if has_open_payment(db, document_id):
                    item.status, item.error_code = "skipped", "payment_action_exists"
                    db.commit()
                    continue
                if check and (
                    check.status == "checking"
                    or check.status == "completed"
                    or check.response_payload
                ):
                    item.status, item.error_code = "skipped", "document_check_exists"
                    db.commit()
                    continue
                item.status = "running"
                db.commit()
            finally:
                db.close()

            outcome, code, outage = "completed", None, False
            try:
                client = make_paperless_client(request)
                try:
                    document = await client.get_document(document_id)
                finally:
                    await client.aclose()
                if document.get("modified") != modified:
                    outcome, code = "skipped", "document_changed"
                else:
                    db = get_session()
                    try:
                        check = db.get(DocumentPaymentCheck, document_id)
                        if has_open_payment(db, document_id):
                            outcome, code = "skipped", "payment_action_exists"
                        elif check and (
                            check.status in {"checking", "completed"} or check.response_payload
                        ):
                            outcome, code = "skipped", "document_check_exists"
                        else:
                            revision = check.revision if check else 1
                    finally:
                        db.close()
                    if outcome == "completed":
                        result = await check_document_payment(
                            request,
                            document_id,
                            DocumentPaymentCheckRequest(
                                revision=revision, idempotency_key=key, **criteria
                            ),
                        )
                        if result["status"] == "source_unavailable":
                            outcome, code, outage = "failed", "payment_source_unavailable", True
                        elif result["status"] != "completed":
                            outcome, code = "failed", "payment_check_interrupted"
            except HTTPException as exc:
                if exc.status_code in (404, 409, 422):
                    outcome, code = "skipped", "document_check_conflict"
                else:
                    outcome, code, outage = "failed", "payment_source_unavailable", True
            except (PaperlessError, httpx.RequestError, httpx.HTTPStatusError):
                logger.exception("Historical scan source failed for document %s", document_id)
                outcome, code, outage = "failed", "paperless_unavailable", True
            except Exception:
                logger.exception("Historical payment scan failed for document %s", document_id)
                outcome, code, outage = "failed", "payment_check_failed", True
            db = get_session()
            try:
                run, item = (
                    db.get(PaymentScanRun, run_id),
                    db.get(HistoricalPaymentScanItem, item_id),
                )
                if not run or run.lease_token != token or not item:
                    return
                item.status, item.error_code = outcome, code
                db.flush()
                remaining = (
                    db.query(HistoricalPaymentScanItem.id)
                    .filter(
                        HistoricalPaymentScanItem.run_id == run_id,
                        HistoricalPaymentScanItem.status.in_(("pending", "running")),
                    )
                    .first()
                )
                if not remaining:
                    run.status, run.active_slot = "completed", None
                    run.finished_at = datetime.now(UTC).replace(tzinfo=None)
                elif outage:
                    run.status = "waiting"
                    run.retry_after = datetime.now(UTC).replace(tzinfo=None) + timedelta(hours=6)
                db.commit()
                if outage or not remaining:
                    return
            finally:
                db.close()
    finally:
        db = get_session()
        try:
            run = db.get(PaymentScanRun, run_id)
            if run and run.lease_token == token:
                run.lease_token, run.lease_until = None, None
                db.commit()
        finally:
            db.close()


@router.post("/api/payment-reconciliation/v2/historical-scans/drain")
async def drain_historical_payment_scans(request: Request) -> dict:
    init_db()
    db = get_session()
    try:
        run = db.query(PaymentScanRun).filter_by(active_slot="historical").first()
        run_id = run.id if run else None
    finally:
        db.close()
    if run_id:
        await _drain_historical_payment_scan(request, run_id)
    return {"run_id": run_id}


@router.post(
    "/api/payment-reconciliation/v2/actions/{action_id}/check-payment",
)
async def check_action_payment(
    request: Request,
    action_id: int,
    body: PaymentCheckRequest,
) -> dict:
    return await _check_payment(request, action_id, body)


@router.post(
    "/api/action-queue/actions/{action_id}/check-payment",
)
async def mc_check_action_payment(
    request: Request,
    action_id: int,
    body: PaymentCheckRequest,
) -> dict:
    from doc_intelligence_hub.api.routers.mc_connector import _serialize_mc_action
    from doc_intelligence_hub.modules.action_queue.database import Action

    result = await _check_payment(request, action_id, body)
    db = get_session()
    try:
        action = db.query(Action).filter_by(id=action_id).one()
        return {
            "action": _serialize_mc_action(request, db, action),
            "idempotent": result["idempotent"],
            "run_id": result["run_id"],
        }
    finally:
        db.close()


async def _confirm_payment(
    request: Request,
    action_id: int,
    body: PaymentConfirmRequest,
    *,
    actor: str,
) -> dict:
    from doc_intelligence_hub.api.routers.mc_connector import _serialize_mc_action
    from doc_intelligence_hub.modules.action_queue.database import Action

    init_db()
    db = get_session()
    try:
        try:
            settings = request.app.state.hub_settings
            service = PaymentReconciliationService(
                db,
                bill_matching_connector_ref=settings.tyrion_bill_matching_connector_ref,
            )
            result = service.confirm_payment(action_id, body, actor=actor)
            action = db.query(Action).filter_by(id=action_id).one()
            return {
                "contract_version": "2.0",
                "action": _serialize_mc_action(request, db, action),
                "payment_check": _public_payment_projection(service.payment_projection(action_id)),
                "idempotent": result["idempotent"],
            }
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post(
    "/api/payment-reconciliation/v2/actions/{action_id}/confirm-payment",
)
async def confirm_action_payment(
    request: Request,
    action_id: int,
    body: PaymentConfirmRequest,
) -> dict:
    return await _confirm_payment(request, action_id, body, actor="owl")


@router.post(
    "/api/payment-reconciliation/v2/actions/{action_id}/review-payment-candidate",
)
async def review_action_payment_candidate(
    request: Request,
    action_id: int,
    body: PaymentCandidateDecisionRequest,
) -> dict:
    init_db()
    db = get_session()
    try:
        try:
            result = PaymentReconciliationService(
                db,
                bill_matching_connector_ref=(
                    request.app.state.hub_settings.tyrion_bill_matching_connector_ref
                ),
            ).review_candidate(action_id, body, actor="owl")
            return {
                "contract_version": "2.0",
                "payment_check": _public_payment_projection(result["payment_check"]),
                "idempotent": result["idempotent"],
            }
        except (KeyError, ValueError) as exc:
            _raise_service_error(exc)
    finally:
        db.close()


@router.post(
    "/api/action-queue/actions/{action_id}/confirm-payment",
)
async def mc_confirm_action_payment(
    request: Request,
    action_id: int,
    body: PaymentConfirmRequest,
) -> dict:
    return await _confirm_payment(request, action_id, body, actor="mission_control")


@router.post("/api/payment-reconciliation/v2/actions/{action_id}/confirm-payment-and-complete")
@router.post("/api/action-queue/actions/{action_id}/confirm-payment-and-complete")
async def retired_confirm_and_complete(action_id: int) -> None:
    raise HTTPException(
        status_code=410,
        detail="This operation is retired. Confirm the payment and mark the action done separately.",
    )


class CategoryMappingInput(BaseModel):
    source_kind: Literal["tag", "document_type"]
    source_id: int = Field(ge=1)
    category_id: str = Field(min_length=1, max_length=200)
    category_name: str = Field(min_length=1, max_length=200)


class CategoryMappingsUpdate(BaseModel):
    mappings: list[CategoryMappingInput] = Field(max_length=500)


def _category_mappings(db) -> list[dict]:
    return [
        {
            "source_kind": row.source_kind,
            "source_id": row.source_id,
            "category_id": row.category_id,
            "category_name": row.category_name,
        }
        for row in db.query(MonarchCategoryMapping)
        .order_by(
            MonarchCategoryMapping.source_kind,
            MonarchCategoryMapping.source_id,
            MonarchCategoryMapping.category_name,
        )
        .all()
    ]


@router.put("/api/payment-reconciliation/v2/category-mappings")
async def replace_category_mappings(body: CategoryMappingsUpdate) -> dict:
    init_db()
    db = get_session()
    try:
        db.query(MonarchCategoryMapping).delete()
        unique = {
            (item.source_kind, item.source_id, item.category_id): item for item in body.mappings
        }
        db.add_all(MonarchCategoryMapping(**item.model_dump()) for item in unique.values())
        db.commit()
        return {"mappings": _category_mappings(db)}
    finally:
        db.close()


@router.get("/api/payment-reconciliation/v2/match-options")
async def get_match_options(request: Request) -> dict:
    """Choices for linking series, tags, and document types to TYRION payees and categories."""
    settings = request.app.state.hub_settings
    config = load_statement_config_from_request(request)
    paperless_url = settings.paperless_url or config.source.paperless_url

    payees: list[tuple[str, str]] = []
    tags: list[dict] = []
    document_types: list[dict] = []
    paperless_error = None
    if paperless_url:
        service = PayeeReviewService(
            StatementsDatabase(config.runtime.database_path),
            paperless_deployment_identity(paperless_url),
        )
        try:
            payees = service.list_active_payees(settings.tyrion_payee_connector_ref)
        finally:
            service.close()
        client = None
        try:
            client = make_paperless_client(request)
            tags = await client.list_tags()
            document_types = await client.list_document_types()
        except (HTTPException, PaperlessError, httpx.HTTPError, CircuitOpenError):
            logger.warning("Could not load Paperless tags and document types", exc_info=True)
            paperless_error = "Paperless tags and document types could not be loaded."
        finally:
            if client is not None:
                await client.aclose()

    categories: list[dict] = []
    categories_error = None
    try:
        categories = await fetch_categories(_effective_bill_matching_credentials(request))
    except ValueError:
        categories_error = "Configure Tyrion bill matching to load Monarch categories."
    except httpx.HTTPError:
        logger.warning("Could not load Tyrion categories", exc_info=True)
        categories_error = "Monarch categories could not be loaded from Tyrion."

    init_db()
    db = get_session()
    try:
        mappings = _category_mappings(db)
    finally:
        db.close()

    def named(items: list[dict]) -> list[dict]:
        return sorted(
            ({"id": item["id"], "name": item["name"]} for item in items),
            key=lambda item: item["name"].casefold(),
        )

    return {
        "payees": [{"payee_ref": ref, "name": name} for ref, name in payees],
        "categories": categories,
        "categories_error": categories_error,
        "tags": named(tags),
        "document_types": named(document_types),
        "paperless_error": paperless_error,
        "mappings": mappings,
    }
