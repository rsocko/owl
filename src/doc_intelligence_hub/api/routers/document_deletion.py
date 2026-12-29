"""Delete a Paperless document from OWL and clean up what OWL recorded about it.

Deletion moves the document to the Paperless trash, so it stays restorable there.
The same cleanup serves documents already deleted directly in Paperless.
"""

from __future__ import annotations

import logging
from typing import Any

import httpx
from fastapi import APIRouter, Path, Request

from doc_intelligence_hub.api.routers import make_paperless_client, raise_api_error
from doc_intelligence_hub.api.routers.document_sources import _database
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    ProcessingHistory,
)
from doc_intelligence_hub.modules.action_queue.database import (
    get_session as get_action_queue_session,
)
from doc_intelligence_hub.modules.action_queue.database import (
    init_db as init_action_queue_db,
)
from doc_intelligence_hub.modules.action_queue.obligations import (
    reconcile_deleted_source_documents,
)
from doc_intelligence_hub.modules.triage.database import (
    init_db as init_triage_db,
)
from doc_intelligence_hub.modules.triage.database import (
    record_document_deletion,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/documents", tags=["document-deletion"])


def _clean_up(request: Request, document_id: int, source: str) -> dict[str, Any]:
    database = _database(request)
    try:
        removed = database.remove_deleted_document(document_id)
    finally:
        database.close()

    init_action_queue_db()
    session = get_action_queue_session()
    try:
        action_ids = [
            row.id for row in session.query(Action.id).filter(Action.document_id == document_id)
        ]
        reconcile_deleted_source_documents(session, {document_id})
        # A restored document must be analyzed again.
        session.query(ProcessingHistory).filter(
            ProcessingHistory.document_id == document_id
        ).delete(synchronize_session=False)
        session.commit()
    finally:
        session.close()

    init_triage_db()
    record_document_deletion(document_id, {"source": source, **removed}, action_ids)
    return {"document_id": document_id, **removed}


@router.get("/{document_id}/deletion-impact")
async def deletion_impact(request: Request, document_id: int = Path(gt=0)) -> dict[str, Any]:
    database = _database(request)
    try:
        return database.document_deletion_impact(document_id)
    finally:
        database.close()


@router.delete("/{document_id}")
async def delete_document(request: Request, document_id: int = Path(gt=0)) -> dict[str, Any]:
    """Move a document to the Paperless trash, then clean up OWL. Safe to retry."""
    if not request.app.state.hub_settings.write_to_paperless:
        raise_api_error(409, "paperless_writes_disabled", "Paperless writes are disabled.")
    client = make_paperless_client(request, timeout=60.0)
    try:
        await client.delete_document(document_id)
    except Exception as exc:
        logger.warning("Paperless delete failed for document %s", document_id, exc_info=True)
        raise_api_error(
            502,
            "paperless_delete_failed",
            "Paperless did not delete the document. Check its permissions and try again.",
            {"reason": type(exc).__name__},
        )
    finally:
        await client.aclose()
    return _clean_up(request, document_id, "owl")


@router.post("/{document_id}/deleted-cleanup")
async def clean_up_deleted_document(
    request: Request, document_id: int = Path(gt=0)
) -> dict[str, Any]:
    """Clean up OWL for a document that Paperless no longer has. Never deletes."""
    client = make_paperless_client(request, timeout=30.0)
    try:
        await client.get_document(document_id)
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code != 404:
            raise_api_error(502, "paperless_unavailable", "Paperless could not be checked.")
    except Exception:
        raise_api_error(502, "paperless_unavailable", "Paperless could not be checked.")
    else:
        raise_api_error(
            409, "document_still_exists", "This document is in Paperless again. Nothing changed."
        )
    finally:
        await client.aclose()
    return _clean_up(request, document_id, "paperless")
