"""Reviewed paid-check transaction updates and direct attachments."""

from __future__ import annotations

import base64
import hashlib
import json
import re
import uuid
from datetime import datetime
from typing import Literal
from urllib.parse import quote, urlsplit, urlunsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.payment_reconciliation import (
    _effective_bill_matching_credentials,
)
from doc_intelligence_hub.core.resilience import PaperlessError
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    CheckWritebackOperation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.receipt_intake.service import is_monarch_recovery_document


def _same_origin(request: Request, response: Response) -> None:
    response.headers["Cache-Control"] = "no-store"
    origin = request.headers.get("origin")
    fetch_site = request.headers.get("sec-fetch-site")
    if fetch_site and fetch_site not in {"same-origin", "none"}:
        raise HTTPException(403, detail="Check write-back requires a same-origin request.")
    if origin:
        parsed = urlsplit(origin)
        if (
            parsed.scheme != request.url.scheme
            or parsed.netloc.lower() != request.url.netloc.lower()
            or parsed.path
            or parsed.query
            or parsed.fragment
            or parsed.username
            or parsed.password
        ):
            raise HTTPException(403, detail="Check write-back requires a same-origin request.")


router = APIRouter(tags=["check-writeback"], dependencies=[Depends(_same_origin)])
_BASE = "/api/payment-reconciliation/v2/actions/{action_id}/check-writeback"
_LIMIT = 2 * 1024 * 1024
_BLOCKING = ("preparing", "submitting", "unknown")
_SAFE_REJECTIONS = {
    "invalid_request": {400, 401, 422},
    "invalid_attachment": {400, 401, 422},
    "payload_too_large": {413},
    "unsupported_media_type": {415},
    "transaction_not_found": {404},
    "transaction_ineligible": {409},
    "snapshot_mismatch": {409},
    "writeback_account_ineligible": {403},
    "writeback_preflight_failed": {409},
    "snapshot_unavailable": {502},
}


class SubmitRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    evidence_id: str = Field(min_length=1, max_length=200)
    document_id: int = Field(gt=0)
    snapshot_token: str = Field(pattern=r"^[0-9a-f]{64}$")
    kind: Literal["payee", "attachment"]
    merchant_name: str | None = Field(default=None, min_length=1, max_length=120)
    confirmed: Literal[True]


class ReconcileRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    confirmed: Literal[True]
    outcome: Literal["attached", "not_attached", "applied", "not_applied"]


def _enabled(request: Request) -> None:
    if not request.app.state.hub_settings.tyrion_check_writeback_enabled:
        raise HTTPException(503, detail="Check transaction write-back is disabled.")


def _connection(request: Request) -> tuple[dict, str]:
    credentials = _effective_bill_matching_credentials(request)
    url, token = credentials["url"], credentials["api_token"]
    if not url or not token:
        raise HTTPException(503, detail="Tyrion payment credentials are not configured.")
    parsed = urlsplit(url)
    suffix = "/api/connector/v1/bill-matches"
    if (
        parsed.scheme not in {"http", "https"}
        or not parsed.netloc
        or parsed.username
        or parsed.password
        or parsed.query
        or parsed.fragment
        or not parsed.path.endswith(suffix)
    ):
        raise HTTPException(503, detail="The configured Tyrion bill-matching URL is invalid.")
    base = urlunsplit((parsed.scheme, parsed.netloc, parsed.path[: -len(suffix)], "", ""))
    return credentials, f"{base}/api/connector/v1/check-writebacks"


def _tyrion(request: Request) -> tuple[httpx.AsyncClient, str]:
    credentials, base = _connection(request)
    return (
        httpx.AsyncClient(
            headers={
                "Authorization": f"Bearer {credentials['api_token']}",
                "Accept": "application/json",
            },
            timeout=credentials["timeout_seconds"],
            verify=credentials["verify_ssl"],
            follow_redirects=False,
        ),
        base,
    )


def _same_authority(operation: CheckWritebackOperation, base: str) -> None:
    if hashlib.sha256(base.encode()).hexdigest() != operation.authority_digest:
        raise HTTPException(
            409, detail="Tyrion connection changed; restore the original connection to continue."
        )


def _action(db: Session, action_id: int) -> Action:
    action = db.get(Action, action_id)
    if not action or action.action_type != "PAY" or not action.obligation_id:
        raise HTTPException(404, detail="A payable obligation was not found.")
    return action


def _context(
    db: Session, action_id: int, evidence_id: str, document_id: int, connector_ref: str
) -> tuple[PaymentEvidence, ObligationDocument]:
    action = _action(db, action_id)
    transaction = (
        db.query(PaymentEvidence)
        .join(ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id)
        .filter(
            PaymentEvidence.id == evidence_id,
            PaymentEvidence.source_system == "tyrion_bill_match",
            PaymentEvidence.connector_ref == connector_ref,
            PaymentEvidence.transaction_ref.isnot(None),
            PaymentEvidence.source_state == "posted",
            ObligationPaymentEdge.obligation_id == action.obligation_id,
            ObligationPaymentEdge.state == "active",
            ObligationPaymentEdge.manual_precedence.is_(True),
        )
        .first()
    )
    document = (
        db.query(ObligationDocument)
        .filter_by(obligation_id=action.obligation_id, document_id=document_id, excluded=False)
        .first()
    )
    document_edge = (
        db.query(ObligationPaymentEdge)
        .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
        .filter(
            PaymentEvidence.source_system == "legacy_receipt",
            PaymentEvidence.evidence_ref == f"legacy-receipt-{document_id}",
            ObligationPaymentEdge.obligation_id == action.obligation_id,
            ObligationPaymentEdge.state == "active",
            ObligationPaymentEdge.manual_precedence.is_(True),
        )
        .first()
    )
    if (
        not transaction
        or not document
        or not document_edge
        or (document.document_type or "").strip().casefold() != "check - paid"
    ):
        raise HTTPException(
            409, detail="First record the posted transaction and link the paid check as evidence."
        )
    return transaction, document


def _operation(item: CheckWritebackOperation) -> dict:
    return {
        "id": item.id,
        "evidence_id": item.evidence_id,
        "document_id": item.document_id,
        "kind": item.kind,
        "state": item.state,
        "error_code": item.error_code,
        "reconciliation_outcome": item.reconciliation_outcome,
        "reconciliation_basis": item.reconciliation_basis,
    }


@router.get(_BASE)
def options(request: Request, action_id: int) -> dict:
    init_db()
    with get_session() as db:
        action = _action(db, action_id)
        transactions = (
            db.query(PaymentEvidence)
            .join(ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id)
            .filter(
                ObligationPaymentEdge.obligation_id == action.obligation_id,
                ObligationPaymentEdge.state == "active",
                ObligationPaymentEdge.manual_precedence.is_(True),
                PaymentEvidence.source_system == "tyrion_bill_match",
                PaymentEvidence.connector_ref
                == request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
                PaymentEvidence.transaction_ref.isnot(None),
                PaymentEvidence.source_state == "posted",
            )
            .all()
        )
        documents = (
            db.query(ObligationDocument)
            .join(
                PaymentEvidence,
                PaymentEvidence.evidence_ref
                == (
                    "legacy-receipt-" + ObligationDocument.document_id.cast(PaymentEvidence.id.type)
                ),
            )
            .join(ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id)
            .filter(
                ObligationDocument.obligation_id == action.obligation_id,
                ObligationDocument.excluded.is_(False),
                PaymentEvidence.source_system == "legacy_receipt",
                ObligationPaymentEdge.obligation_id == action.obligation_id,
                ObligationPaymentEdge.state == "active",
                ObligationPaymentEdge.manual_precedence.is_(True),
            )
            .all()
        )
        operations = (
            db.query(CheckWritebackOperation)
            .filter_by(action_id=action_id)
            .order_by(CheckWritebackOperation.created_at.desc())
            .all()
        )
        return {
            "enabled": request.app.state.hub_settings.tyrion_check_writeback_enabled,
            "transactions": [
                {
                    "id": item.id,
                    "payee": item.payee_hint,
                    "amount_minor": item.amount_minor,
                    "currency": item.currency,
                    "date": item.evidence_date.isoformat() if item.evidence_date else None,
                    "account": item.account_display_name,
                    "account_last_four": item.account_last_four,
                }
                for item in transactions
            ],
            "documents": [
                {"id": item.document_id, "title": item.title}
                for item in documents
                if (item.document_type or "").strip().casefold() == "check - paid"
            ],
            "operations": [_operation(item) for item in operations],
        }


async def _live_document(request: Request, document_id: int) -> tuple[str, str | None]:
    paperless = make_paperless_client(request, timeout=30.0)
    try:
        document = await paperless.get_document(document_id)
        correspondents, _, document_types = await paperless.fetch_all_metadata()
        if str(document_types.get(document.get("document_type")) or "").strip().casefold() != (
            "check - paid"
        ):
            raise HTTPException(409, detail="Paperless no longer identifies this as a paid check.")
        name = correspondents.get(document.get("correspondent"))
        return str(document.get("title") or f"Document #{document_id}"), str(name) if name else None
    finally:
        await paperless.aclose()


async def _snapshot(client: httpx.AsyncClient, base: str, evidence: PaymentEvidence) -> dict:
    response = await client.get(f"{base}/transactions/{quote(evidence.transaction_ref, safe='')}")
    response.raise_for_status()
    payload = response.json()
    token = payload.get("snapshotToken") if isinstance(payload, dict) else None
    if (
        not isinstance(payload, dict)
        or payload.get("contractVersion") != "1.0"
        or payload.get("transactionRef") != evidence.transaction_ref
        or payload.get("eligible") is not True
        or not isinstance(token, str)
        or not re.fullmatch(r"[0-9a-f]{64}", token)
        or not isinstance(payload.get("amountMinor"), int)
        or isinstance(payload.get("amountMinor"), bool)
        or payload["amountMinor"] >= 0
        or evidence.amount_minor != -payload["amountMinor"]
        or not evidence.evidence_date
        or payload.get("transactionDate") != evidence.evidence_date.isoformat()
        or not isinstance(payload.get("payee"), str)
        or not payload["payee"].strip()
        or not isinstance(payload.get("accountRef"), str)
        or not payload["accountRef"]
        or not isinstance(payload.get("attachmentCount"), int)
        or isinstance(payload.get("attachmentCount"), bool)
        or payload["attachmentCount"] < 0
    ):
        raise HTTPException(409, detail="Transaction details changed; refresh the payment match.")
    return payload


@router.get(_BASE + "/preview")
async def preview(request: Request, action_id: int, evidence_id: str, document_id: int) -> dict:
    _enabled(request)
    init_db()
    with get_session() as db:
        evidence, _ = _context(
            db,
            action_id,
            evidence_id,
            document_id,
            request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
        )
        client, base = _tyrion(request)
        try:
            title, correspondent = await _live_document(request, document_id)
            snapshot = await _snapshot(client, base, evidence)
            return {
                "snapshot_token": snapshot["snapshotToken"],
                "current_payee": snapshot["payee"],
                "proposed_payee": correspondent,
                "transaction_date": snapshot["transactionDate"],
                "amount_minor": -snapshot["amountMinor"],
                "currency": evidence.currency,
                "account": evidence.account_display_name,
                "account_last_four": evidence.account_last_four,
                "attachment_count": snapshot.get("attachmentCount"),
                "document_title": title,
            }
        except (httpx.HTTPError, PaperlessError, ValueError) as exc:
            raise HTTPException(502, detail="Paperless or Tyrion details are unavailable.") from exc
        finally:
            await client.aclose()


async def _content(request: Request, document_id: int) -> tuple[str, str]:
    if is_monarch_recovery_document(document_id):
        raise HTTPException(409, detail="A Monarch recovery document cannot be sent back.")
    paperless = make_paperless_client(request, timeout=100.0)
    try:
        async with paperless.stream_document_download(document_id) as (chunks, media_type):
            signatures = {
                "application/pdf": b"%PDF-",
                "image/jpeg": b"\xff\xd8\xff",
                "image/png": b"\x89PNG\r\n\x1a\n",
            }
            if media_type not in signatures:
                raise HTTPException(415, detail="Only PDF, JPEG, and PNG checks can be attached.")
            content = bytearray()
            async for chunk in chunks:
                if len(chunk) > _LIMIT - len(content):
                    raise HTTPException(413, detail="The check exceeds the 2 MiB attachment limit.")
                content.extend(chunk)
            if not content.startswith(signatures[media_type]):
                raise HTTPException(422, detail="The check file does not match its content type.")
            return media_type, base64.b64encode(content).decode("ascii")
    finally:
        await paperless.aclose()


def _digest(body: SubmitRequest) -> str:
    return hashlib.sha256(
        json.dumps(body.model_dump(), sort_keys=True, separators=(",", ":")).encode()
    ).hexdigest()


def _read_result(payload: object, operation: CheckWritebackOperation) -> dict | None:
    if (
        not isinstance(payload, dict)
        or payload.get("contractVersion") != "1.0"
        or payload.get("operationId") != operation.id
        or payload.get("type") != operation.kind
        or not isinstance(payload.get("status"), str)
        or payload["status"] not in {"unknown", "succeeded", "unchanged"}
        or "reconciliationOutcome" not in payload
        or "reconciliationBasis" not in payload
    ):
        return None
    outcome, basis = payload.get("reconciliationOutcome"), payload.get("reconciliationBasis")
    allowed = (
        {"attached", "not_attached"}
        if operation.kind == "attachment"
        else {
            "applied",
            "not_applied",
        }
    )
    if not (
        (outcome is None and basis is None)
        or (isinstance(outcome, str) and outcome in allowed and basis == "operator_asserted")
    ):
        return None
    if payload["status"] in {"succeeded", "unchanged"} and outcome in {
        "not_attached",
        "not_applied",
    }:
        return None
    return payload


def _apply_result(db: Session, operation: CheckWritebackOperation, result: dict) -> None:
    outcome, basis = result.get("reconciliationOutcome"), result.get("reconciliationBasis")
    if basis == "operator_asserted" and outcome in {
        "attached",
        "not_attached",
        "applied",
        "not_applied",
    }:
        state = f"asserted_{outcome}"
    elif result["status"] in {"succeeded", "unchanged"}:
        state = (
            "succeeded"
            if operation.kind == "attachment" and result["status"] == "unchanged"
            else result["status"]
        )
    else:
        return
    db.execute(
        update(CheckWritebackOperation)
        .where(
            CheckWritebackOperation.id == operation.id,
            CheckWritebackOperation.state.in_(_BLOCKING),
        )
        .values(
            state=state,
            reconciliation_outcome=outcome,
            reconciliation_basis=basis,
            error_code=None,
            updated_at=datetime.utcnow(),
        )
    )
    db.commit()
    db.refresh(operation)


@router.post(_BASE + "/operations/{operation_id}/prepare")
def prepare(request: Request, action_id: int, operation_id: str, body: SubmitRequest) -> dict:
    _enabled(request)
    try:
        if str(uuid.UUID(operation_id)) != operation_id:
            raise ValueError
    except ValueError as exc:
        raise HTTPException(422, detail="Operation ID must be a lowercase UUID.") from exc
    if (body.kind == "payee") != bool(body.merchant_name):
        raise HTTPException(422, detail="A payee is required only for a payee update.")
    init_db()
    with get_session() as db:
        existing = db.get(CheckWritebackOperation, operation_id)
        if existing:
            if existing.action_id != action_id or existing.request_digest != _digest(body):
                raise HTTPException(409, detail="This operation ID belongs to another request.")
            return _operation(existing)
        evidence, _ = _context(
            db,
            action_id,
            body.evidence_id,
            body.document_id,
            request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
        )
        _, base = _connection(request)
        operation = CheckWritebackOperation(
            id=operation_id,
            action_id=action_id,
            evidence_id=body.evidence_id,
            document_id=body.document_id,
            connector_ref=evidence.connector_ref,
            transaction_ref=evidence.transaction_ref,
            authority_digest=hashlib.sha256(base.encode()).hexdigest(),
            request_digest=_digest(body),
            kind=body.kind,
            state="preparing",
        )
        db.add(operation)
        try:
            db.commit()
        except IntegrityError as exc:
            db.rollback()
            existing = db.get(CheckWritebackOperation, operation_id)
            if (
                existing
                and existing.action_id == action_id
                and existing.request_digest == _digest(body)
            ):
                return _operation(existing)
            raise HTTPException(
                409, detail="An existing write must be checked before submitting another."
            ) from exc
        return _operation(operation)


@router.post(_BASE + "/operations/{operation_id}/submit")
async def submit(request: Request, action_id: int, operation_id: str, body: SubmitRequest) -> dict:
    _enabled(request)
    init_db()
    with get_session() as db:
        operation = db.get(CheckWritebackOperation, operation_id)
        if not operation or operation.action_id != action_id:
            raise HTTPException(404, detail="Prepare the operation before submitting it.")
        if operation.request_digest != _digest(body):
            raise HTTPException(409, detail="This operation ID belongs to another request.")
        claimed = db.execute(
            update(CheckWritebackOperation)
            .where(
                CheckWritebackOperation.id == operation.id,
                CheckWritebackOperation.state == "preparing",
            )
            .values(state="submitting", updated_at=datetime.utcnow())
        )
        db.commit()
        db.refresh(operation)
        if claimed.rowcount != 1:
            return _operation(operation)
        client = None
        try:
            evidence, _ = _context(
                db,
                action_id,
                body.evidence_id,
                body.document_id,
                request.app.state.hub_settings.tyrion_bill_matching_connector_ref,
            )
            client, base = _tyrion(request)
            _same_authority(operation, base)
            await _live_document(request, body.document_id)
            snapshot = await _snapshot(client, base, evidence)
            if snapshot["snapshotToken"] != body.snapshot_token:
                raise HTTPException(409, detail="Transaction changed; review it again.")
            if body.kind == "attachment":
                content_type, content = await _content(request, body.document_id)
                action = {
                    "type": "attachment",
                    "confirmed": True,
                    "contentType": content_type,
                    "contentBase64": content,
                }
            else:
                action = {"type": "payee", "confirmed": True, "merchantName": body.merchant_name}
            db.expire_all()
            current, _ = _context(
                db,
                action_id,
                body.evidence_id,
                body.document_id,
                operation.connector_ref,
            )
            if (
                current.transaction_ref != operation.transaction_ref
                or current.amount_minor != -snapshot["amountMinor"]
                or not current.evidence_date
                or current.evidence_date.isoformat() != snapshot["transactionDate"]
            ):
                raise HTTPException(409, detail="Payment evidence changed; review it again.")
        except (HTTPException, httpx.HTTPError, PaperlessError, ValueError) as exc:
            operation.state = "failed"
            operation.error_code = "preflight_failed"
            db.commit()
            if client:
                await client.aclose()
            if isinstance(exc, HTTPException):
                raise
            raise HTTPException(502, detail="Paperless or Tyrion is unavailable.") from exc
        try:
            try:
                response = await client.post(
                    f"{base}/operations/{operation.id}",
                    json={
                        "contractVersion": "1.0",
                        "transactionRef": operation.transaction_ref,
                        "snapshotToken": body.snapshot_token,
                        "action": action,
                    },
                )
                payload = response.json()
                result = _read_result(payload, operation) if response.status_code == 200 else None
                if result:
                    _apply_result(db, operation, result)
                    if result["status"] == "unknown":
                        db.execute(
                            update(CheckWritebackOperation)
                            .where(
                                CheckWritebackOperation.id == operation.id,
                                CheckWritebackOperation.state == "submitting",
                            )
                            .values(state="unknown", updated_at=datetime.utcnow())
                        )
                else:
                    error = payload.get("error", {}) if isinstance(payload, dict) else {}
                    code = error.get("code") if isinstance(error, dict) else None
                    code = code if isinstance(code, str) else None
                    db.execute(
                        update(CheckWritebackOperation)
                        .where(
                            CheckWritebackOperation.id == operation.id,
                            CheckWritebackOperation.state == "submitting",
                        )
                        .values(
                            state=(
                                "failed"
                                if response.status_code in _SAFE_REJECTIONS.get(code, set())
                                else "unknown"
                            ),
                            error_code=code or "outcome_unknown",
                            updated_at=datetime.utcnow(),
                        )
                    )
            except (httpx.HTTPError, ValueError):
                db.execute(
                    update(CheckWritebackOperation)
                    .where(
                        CheckWritebackOperation.id == operation.id,
                        CheckWritebackOperation.state == "submitting",
                    )
                    .values(
                        state="unknown",
                        error_code="outcome_unknown",
                        updated_at=datetime.utcnow(),
                    )
                )
            db.commit()
            db.refresh(operation)
            return _operation(operation)
        finally:
            await client.aclose()


class AbandonRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    confirmed: Literal[True]


@router.post(_BASE + "/operations/{operation_id}/abandon")
def abandon(request: Request, action_id: int, operation_id: str, body: AbandonRequest) -> dict:
    init_db()
    with get_session() as db:
        changed = db.execute(
            update(CheckWritebackOperation)
            .where(
                CheckWritebackOperation.id == operation_id,
                CheckWritebackOperation.action_id == action_id,
                CheckWritebackOperation.state == "preparing",
            )
            .values(state="failed", error_code="abandoned_before_submission")
        )
        db.commit()
        operation = db.get(CheckWritebackOperation, operation_id)
        if not operation or operation.action_id != action_id:
            raise HTTPException(404, detail="Check write-back operation not found.")
        if changed.rowcount != 1:
            raise HTTPException(409, detail="This operation may already have been submitted.")
        return _operation(operation)


@router.post(_BASE + "/operations/{operation_id}/status")
async def status(request: Request, action_id: int, operation_id: str) -> dict:
    init_db()
    with get_session() as db:
        operation = db.get(CheckWritebackOperation, operation_id)
        if not operation or operation.action_id != action_id:
            raise HTTPException(404, detail="Check write-back operation not found.")
        if operation.state not in _BLOCKING:
            return _operation(operation)
        client, base = _tyrion(request)
        try:
            _same_authority(operation, base)
            response = await client.get(f"{base}/operations/{quote(operation.id, safe='')}")
            response.raise_for_status()
            result = _read_result(response.json(), operation)
            if not result:
                raise ValueError("invalid operation response")
            _apply_result(db, operation, result)
            return {**_operation(operation), "status_message": None}
        except (httpx.HTTPError, ValueError):
            return {
                **_operation(operation),
                "status_message": "Tyrion could not confirm the outcome. Do not retry as a new write.",
            }
        finally:
            await client.aclose()


@router.post(_BASE + "/operations/{operation_id}/reconcile")
async def reconcile(
    request: Request, action_id: int, operation_id: str, body: ReconcileRequest
) -> dict:
    _enabled(request)
    init_db()
    with get_session() as db:
        operation = db.get(CheckWritebackOperation, operation_id)
        if not operation or operation.action_id != action_id:
            raise HTTPException(404, detail="Check write-back operation not found.")
        if operation.state not in _BLOCKING:
            raise HTTPException(409, detail="This operation is no longer unresolved.")
        allowed = (
            {"attached", "not_attached"}
            if operation.kind == "attachment"
            else {
                "applied",
                "not_applied",
            }
        )
        if body.outcome not in allowed:
            raise HTTPException(422, detail="That outcome does not apply to this operation.")
        client, base = _tyrion(request)
        try:
            _same_authority(operation, base)
            response = await client.post(
                f"{base}/operations/{quote(operation.id, safe='')}/reconcile",
                json={"contractVersion": "1.0", "confirmed": True, "outcome": body.outcome},
            )
            response.raise_for_status()
            result = _read_result(response.json(), operation)
            if (
                not result
                or result.get("reconciliationBasis") != "operator_asserted"
                or result.get("reconciliationOutcome") != body.outcome
            ):
                raise ValueError("invalid reconciliation response")
            _apply_result(db, operation, result)
            return _operation(operation)
        except (httpx.HTTPError, ValueError) as exc:
            raise HTTPException(
                502, detail="The reconciliation result is uncertain; check operation status."
            ) from exc
        finally:
            await client.aclose()
