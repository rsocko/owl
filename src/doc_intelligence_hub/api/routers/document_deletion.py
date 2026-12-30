"""Delete a Paperless document from OWL and clean up what OWL recorded about it.

Deletion moves the document to the Paperless trash, so it stays restorable there.
The same cleanup serves documents already deleted directly in Paperless.
"""

from __future__ import annotations

import logging
from typing import Any, Literal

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
    claim_document_restore,
    record_document_deletion,
    start_document_deletion,
    update_document_deletion,
)
from doc_intelligence_hub.modules.triage.database import (
    init_db as init_triage_db,
)

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/api/documents", tags=["document-deletion"])


def _clean_up(
    request: Request,
    document_id: int,
    source: str,
    event_id: str | None = None,
    status: str = "completed",
) -> dict[str, Any]:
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
    record_document_deletion(
        document_id, {"source": source, "status": status, **removed}, action_ids, event_id
    )
    return {"document_id": document_id, "deletion_event_id": event_id, "status": status, **removed}


@router.get("/{document_id}/deletion-impact")
async def deletion_impact(request: Request, document_id: int = Path(gt=0)) -> dict[str, Any]:
    database = _database(request)
    try:
        return database.document_deletion_impact(document_id)
    finally:
        database.close()


@router.delete("/{document_id}")
async def delete_document(
    request: Request,
    document_id: int = Path(gt=0),
    origin: Literal["comparison_left", "comparison_right", "document_workspace", "api"] = "api",
) -> dict[str, Any]:
    """Move a document to the Paperless trash, then clean up OWL. Safe to retry."""
    database = _database(request)
    try:
        deployment_id = database.deployment_id
        impact = database.document_deletion_impact(document_id)
    finally:
        database.close()
    init_triage_db()
    event_id = start_document_deletion(document_id, deployment_id, impact, origin)
    if not request.app.state.hub_settings.write_to_paperless:
        update_document_deletion(event_id, status="blocked", reason="paperless_writes_disabled")
        raise_api_error(409, "paperless_writes_disabled", "Paperless writes are disabled.")
    client = make_paperless_client(request, timeout=60.0)
    try:
        try:
            document = await client.get_document(document_id)
        except Exception:
            document = None
            logger.warning("Could not retrieve title for document %s before deletion", document_id)
        if (
            document
            and document.get("id") == document_id
            and isinstance(document.get("title"), str)
        ):
            update_document_deletion(event_id, title=document["title"])
        deleted = await client.delete_document(document_id)
    except Exception as exc:
        update_document_deletion(event_id, status="delete_unconfirmed", reason=type(exc).__name__)
        logger.warning("Paperless delete failed for document %s", document_id, exc_info=True)
        raise_api_error(
            502,
            "paperless_delete_failed",
            "Paperless deletion could not be confirmed. Check Paperless and its trash before retrying.",
            {"reason": type(exc).__name__},
        )
    finally:
        await client.aclose()
    status = "already_missing" if deleted is False else "completed"
    update_document_deletion(
        event_id, status="paperless_deleted" if deleted is not False else status
    )
    try:
        return _clean_up(request, document_id, "owl", event_id, status)
    except Exception as exc:
        update_document_deletion(event_id, status="cleanup_failed", reason=type(exc).__name__)
        logger.exception("OWL cleanup failed after Paperless delete for document %s", document_id)
        raise_api_error(
            500,
            "deletion_cleanup_failed",
            "Paperless deletion was processed, but OWL cleanup failed. Check history and retry cleanup.",
        )


@router.post("/deletion-history/{event_id}/restore")
async def restore_deleted_document(request: Request, event_id: str) -> dict[str, Any]:
    """Restore Paperless only; OWL's removed associations are not reconstructed."""
    if not request.app.state.hub_settings.write_to_paperless:
        raise_api_error(409, "paperless_writes_disabled", "Paperless writes are disabled.")
    database = _database(request)
    deployment_id = database.deployment_id
    database.close()
    init_triage_db()
    try:
        document_id = claim_document_restore(event_id, deployment_id)
    except ValueError as exc:
        raise_api_error(409, "restore_unavailable", str(exc))
    client = make_paperless_client(request, timeout=60.0)
    try:
        await client.restore_document(document_id)
        document = await client.get_document(document_id)
        if document.get("id") != document_id:
            raise ValueError("Paperless returned a different document.")
    except Exception as exc:
        update_document_deletion(event_id, status="restore_unconfirmed", reason=type(exc).__name__)
        logger.warning("Paperless restore unconfirmed for document %s", document_id, exc_info=True)
        raise_api_error(
            502,
            "paperless_restore_unconfirmed",
            "Restore could not be confirmed. Check Paperless and its trash before retrying.",
        )
    finally:
        await client.aclose()
    update_document_deletion(event_id, status="restored")
    return {"document_id": document_id, "deletion_event_id": event_id}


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
    return _clean_up(request, document_id, "paperless", status="cleanup_completed")
