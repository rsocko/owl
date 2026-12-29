"""Explicit, review-only check extraction for document details."""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from collections.abc import AsyncIterator
from datetime import UTC, datetime
from typing import Any, Literal
from uuid import uuid4

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.exc import SQLAlchemyError
from starlette.responses import StreamingResponse

from doc_intelligence_hub.api.document_access import (
    DOCUMENT_ACCESS_ERRORS,
    raise_document_access_error,
)
from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.intake_review import _load_taxonomies, _review_custom_fields
from doc_intelligence_hub.modules.action_queue.database import (
    CheckExtractionSnapshot,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.check_extraction import (
    CheckExtractionError,
    ProgressCallback,
    check_suggestions,
    extract_check,
    gateway_details,
)

router = APIRouter(prefix="/api/intake", tags=["check-extraction"])
logger = logging.getLogger(__name__)
EXTRACTION_TIMEOUT_SECONDS = 120
HEARTBEAT_INTERVAL_SECONDS = 5.0


class ExtractCheckRequest(BaseModel):
    expected_modified: str = Field(min_length=1, max_length=100)
    send_to_ai: Literal[True]
    persist_result: bool = False


def _persist_result(document_id: int, result: dict[str, Any]) -> None:
    try:
        init_db()
        with get_session() as db:
            statement = sqlite_insert(CheckExtractionSnapshot).values(
                document_id=document_id,
                source_modified=result["source_modified"],
                result=result,
                created_at=datetime.now(UTC).replace(tzinfo=None),
            )
            db.execute(
                statement.on_conflict_do_update(
                    index_elements=[CheckExtractionSnapshot.document_id],
                    set_={
                        "source_modified": statement.excluded.source_modified,
                        "result": statement.excluded.result,
                        "created_at": statement.excluded.created_at,
                    },
                )
            )
            db.commit()
    except SQLAlchemyError as exc:
        logger.exception("Could not save check extraction document=%s", document_id)
        raise HTTPException(
            500,
            detail={
                "code": "check_result_save_failed",
                "message": "Check extraction finished, but its suggestions could not be saved for review.",
            },
        ) from exc


@router.get("/documents/{document_id}/check-extraction")
async def saved_check_extraction(request: Request, document_id: int) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        document = await client.get_document(document_id)
        init_db()
        with get_session() as db:
            snapshot = db.get(CheckExtractionSnapshot, document_id)
            if snapshot is None:
                return {"result": None, "stale": False}
            if snapshot.source_modified != document.get("modified"):
                return {"result": None, "stale": True}
            return {"result": snapshot.result, "stale": False}
    except DOCUMENT_ACCESS_ERRORS as exc:
        raise_document_access_error(exc, document_id)
    finally:
        await client.aclose()


@router.post("/documents/{document_id}/extract-check")
async def extract_document_check(
    request: Request, document_id: int, body: ExtractCheckRequest
) -> dict[str, Any]:
    return await _extract_document_check(request, document_id, body)


async def _extract_document_check(
    request: Request,
    document_id: int,
    body: ExtractCheckRequest,
    on_progress: ProgressCallback | None = None,
) -> dict[str, Any]:
    reference = uuid4().hex[:16]
    started = time.monotonic()
    diagnostics = {**gateway_details(), "reference": reference}
    logger.info(
        "Check extraction started document=%s reference=%s model=%s gateway=%s timeout=%s",
        document_id,
        reference,
        diagnostics["model"],
        diagnostics["gateway"],
        diagnostics["timeout_seconds"],
    )
    try:
        async with asyncio.timeout(EXTRACTION_TIMEOUT_SECONDS):
            result = await _extract_source(request, document_id, body, on_progress)
            if body.persist_result:
                _persist_result(document_id, result)
        logger.info(
            "Check extraction completed document=%s reference=%s elapsed_seconds=%.1f",
            document_id,
            reference,
            time.monotonic() - started,
        )
        return result
    except CheckExtractionError as exc:
        details = {**diagnostics, **exc.details}
        logger.warning(
            "Check extraction failed document=%s reference=%s code=%s model=%s gateway=%s "
            "upstream_status=%s upstream_request_id=%s elapsed_seconds=%.1f",
            document_id,
            reference,
            exc.code,
            details["model"],
            details["gateway"],
            details.get("upstream_status"),
            details.get("upstream_request_id"),
            time.monotonic() - started,
        )
        raise HTTPException(
            exc.status,
            detail={"code": exc.code, "message": str(exc), "details": details},
        ) from exc
    except TimeoutError as exc:
        logger.warning(
            "Check extraction timed out document=%s reference=%s elapsed_seconds=%.1f",
            document_id,
            reference,
            time.monotonic() - started,
        )
        raise HTTPException(
            504,
            detail={
                "code": "check_extraction_timeout",
                "message": f"Check extraction exceeded {EXTRACTION_TIMEOUT_SECONDS} seconds. "
                "Check OWL and Bifrost logs using the diagnostic reference before retrying. "
                "No metadata was changed.",
                "details": diagnostics,
            },
        ) from exc


async def _extract_source(
    request: Request,
    document_id: int,
    body: ExtractCheckRequest,
    on_progress: ProgressCallback | None,
) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=30.0)
    try:
        if on_progress:
            on_progress("loading_document", "Loading the saved check document from Paperless.")
        document, taxonomies = await asyncio.gather(
            client.get_document(document_id), _load_taxonomies(client)
        )
        if document.get("modified") != body.expected_modified:
            raise HTTPException(
                409,
                detail={
                    "code": "source_revision_conflict",
                    "message": "The document changed. Reload its details before extracting a check.",
                },
            )
        pdf_bytes, media_type = await client.get_document_preview(document_id)
        if media_type.split(";")[0] != "application/pdf":
            raise CheckExtractionError(
                "check_pdf_required", "Check extraction requires a PDF preview."
            )
        reading = await extract_check(pdf_bytes, on_progress=on_progress)
        if on_progress:
            on_progress(
                "matching_suggestions", "Verifying the document and matching metadata suggestions."
            )
        current = await client.get_document(document_id)
        if current.get("modified") != body.expected_modified:
            raise HTTPException(
                409,
                detail={
                    "code": "source_revision_conflict",
                    "message": "The document changed during extraction. Reload and try again.",
                },
            )
        return {
            "document_id": document_id,
            "source_modified": body.expected_modified,
            **check_suggestions(
                reading,
                document,
                taxonomies,
                _review_custom_fields(document, taxonomies["custom_fields"]),
            ),
        }
    except DOCUMENT_ACCESS_ERRORS as exc:
        raise_document_access_error(exc, document_id)
    finally:
        await client.aclose()


@router.post("/documents/{document_id}/extract-check/stream")
async def stream_document_check(
    request: Request,
    document_id: int,
    body: ExtractCheckRequest,
) -> StreamingResponse:
    """Stream real stages and heartbeats; never report a disconnected stream as success."""

    async def events() -> AsyncIterator[str]:
        updates: asyncio.Queue[dict[str, Any] | None] = asyncio.Queue()

        def progress(stage: str, message: str) -> None:
            updates.put_nowait({"stage": stage, "message": message})

        task = asyncio.create_task(_extract_document_check(request, document_id, body, progress))
        task.add_done_callback(lambda _: updates.put_nowait(None))
        try:
            while True:
                try:
                    update = await asyncio.wait_for(
                        updates.get(), timeout=HEARTBEAT_INTERVAL_SECONDS
                    )
                except TimeoutError:
                    update = {"stage": "heartbeat"}
                if update is None:
                    try:
                        result = await task
                    except HTTPException as exc:
                        update = {"stage": "error", **exc.detail}
                    else:
                        update = {"stage": "complete", "result": result}
                    yield f"data: {json.dumps(update)}\n\n"
                    return
                yield f"data: {json.dumps(update)}\n\n"
        finally:
            if not task.done():
                task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await task

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
