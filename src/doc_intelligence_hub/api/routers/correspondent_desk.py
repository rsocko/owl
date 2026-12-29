"""Correspondent workspace state that is not part of series or action records."""

import json

from fastapi import APIRouter, Path, Request

from doc_intelligence_hub.api.routers import raise_api_error
from doc_intelligence_hub.api.routers.document_sources import _database
from doc_intelligence_hub.modules.document_sources.standalone import StandaloneStore
from doc_intelligence_hub.modules.triage.database import (
    MetadataExtractionRun,
    get_session,
    init_db,
)

router = APIRouter(prefix="/api/sources/{correspondent_id}", tags=["correspondent-desk"])


def _store(request: Request, correspondent_id: int) -> StandaloneStore:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return StandaloneStore(database.path, database.deployment_id)
    finally:
        database.close()


def _amount_states(correspondent_id: int) -> dict[str, str]:
    """Which documents have already been read, and whether an amount awaits review."""
    init_db()
    session = get_session()
    try:
        runs = session.query(MetadataExtractionRun).filter(
            MetadataExtractionRun.status.in_(("succeeded", "no_suggestions")),
            (MetadataExtractionRun.correspondent_id == correspondent_id)
            | MetadataExtractionRun.correspondent_id.is_(None),
        )
        states = {}
        for run in runs:
            fields = json.loads(run.result_json).get("fields", []) if run.result_json else []
            suggested = any(item.get("field_name") == "document_amount" for item in fields)
            states[str(run.document_id)] = "suggested" if suggested else "none"
        return states
    finally:
        session.close()


@router.get("/desk")
def get_desk_state(request: Request, correspondent_id: int) -> dict:
    return {
        "standalone_document_ids": _store(request, correspondent_id).list(correspondent_id),
        "amount_states": _amount_states(correspondent_id),
    }


@router.put("/standalone-documents/{document_id}", status_code=204)
def mark_standalone(request: Request, correspondent_id: int, document_id: int = Path(gt=0)) -> None:
    _store(request, correspondent_id).mark(correspondent_id, document_id)


@router.delete("/standalone-documents/{document_id}", status_code=204)
def unmark_standalone(
    request: Request, correspondent_id: int, document_id: int = Path(gt=0)
) -> None:
    _store(request, correspondent_id).unmark(correspondent_id, document_id)
