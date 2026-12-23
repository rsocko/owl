"""Explicit, review-only check extraction for document details."""

from __future__ import annotations

import asyncio
import logging
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from doc_intelligence_hub.api.document_access import (
    DOCUMENT_ACCESS_ERRORS,
    raise_document_access_error,
)
from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.intake_review import _load_taxonomies, _review_custom_fields
from doc_intelligence_hub.modules.check_extraction import (
    CheckExtractionError,
    check_suggestions,
    extract_check,
)

router = APIRouter(prefix="/api/intake", tags=["check-extraction"])
logger = logging.getLogger(__name__)


class ExtractCheckRequest(BaseModel):
    expected_modified: str = Field(min_length=1, max_length=100)
    send_to_ai: Literal[True]


@router.post("/documents/{document_id}/extract-check")
async def extract_document_check(
    request: Request, document_id: int, body: ExtractCheckRequest
) -> dict:
    client = make_paperless_client(request, timeout=30.0)
    try:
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
        reading = await extract_check(pdf_bytes)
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
    except CheckExtractionError as exc:
        logger.warning("Check extraction failed for document %s: %s", document_id, exc.code)
        raise HTTPException(exc.status, detail={"code": exc.code, "message": str(exc)}) from exc
    finally:
        await client.aclose()
