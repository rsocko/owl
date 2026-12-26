"""Compatibility entry point for the shared related-document projection."""

from __future__ import annotations

from typing import Any, Iterable

from sqlalchemy.orm import Session

from doc_intelligence_hub.core.paperless import PaperlessClient

from .database import ObligationDocument


def obligation_projection_document_ids(
    db: Session,
    obligation_ids: Iterable[str] | None = None,
) -> set[int]:
    query = db.query(ObligationDocument.document_id)
    if obligation_ids is not None:
        ids = set(obligation_ids)
        if not ids:
            return set()
        query = query.filter(ObligationDocument.obligation_id.in_(ids))
    return {int(row[0]) for row in query.distinct().all()}


async def project_obligations_to_paperless(
    db: Session,
    client: PaperlessClient | None,
    *,
    document_ids: Iterable[int] | None = None,
    write_enabled: bool = True,
) -> dict[str, Any]:
    """Rebuild direct links for documents affected by an obligation change."""
    targets = (
        {int(document_id) for document_id in document_ids}
        if document_ids is not None
        else obligation_projection_document_ids(db)
    )
    if not write_enabled:
        return {
            "synced": False,
            "attempted": 0,
            "succeeded": 0,
            "failed": 0,
            "documents": sorted(targets),
            "errors": [],
            "error": "Paperless writes are disabled",
        }
    if client is None:
        raise ValueError("A Paperless client is required when writes are enabled")
    from doc_intelligence_hub.modules.triage.relationship_projection import (
        project_relationships_to_paperless,
    )

    return await project_relationships_to_paperless(client, targets)
