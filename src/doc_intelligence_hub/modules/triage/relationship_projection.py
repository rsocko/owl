"""Rebuild the non-authoritative Paperless projection of direct relationships."""

from __future__ import annotations

import logging
from typing import Any

from doc_intelligence_hub.core.paperless import (
    MetadataFieldKey,
    PaperlessClient,
    PaperlessMetadataResolver,
    build_metadata_update,
)
from doc_intelligence_hub.modules.triage.related_migration import (
    _definitions,
    mark_migration_ready,
    migration_ready,
)
from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

logger = logging.getLogger(__name__)
_PROJECTION_FIELDS = (MetadataFieldKey.RELATED_DOCUMENTS,)


def _projection_values(document_id: int) -> tuple[list[int], str]:
    relationships = list_document_relationships(document_id)
    related_ids: list[int] = []
    summaries: list[str] = []
    for relationship in relationships:
        if not relationship["paperless_projection_enabled"]:
            continue
        if relationship["source_document_id"] == document_id:
            other_id = relationship["target_document_id"]
            summaries.append(f"{relationship['relationship_type']} #{other_id}")
        else:
            other_id = relationship["source_document_id"]
            summaries.append(f"#{other_id} {relationship['relationship_type']} this")
        related_ids.append(other_id)
    return sorted(set(related_ids)), "; ".join(summaries)


def _failed(targets: list[int], code: str, message: str) -> dict[str, Any]:
    return {
        "synced": False,
        "status": "failed",
        "attempted": len(targets),
        "succeeded": 0,
        "failed": len(targets),
        "documents": targets,
        "failed_documents": targets,
        "errors": [],
        "error_code": code,
        "error": message,
        "obligation_projection": None,
    }


async def project_relationships_to_paperless(
    client: PaperlessClient,
    document_ids: set[int],
) -> dict[str, Any]:
    """Rebuild the shared field only after existing values have been reviewed."""
    targets = sorted(document_ids)
    if not targets:
        return {
            "synced": True,
            "status": "synced",
            "attempted": 0,
            "succeeded": 0,
            "failed": 0,
            "documents": [],
            "failed_documents": [],
            "errors": [],
            "error_code": None,
            "error": None,
            "obligation_projection": None,
        }
    try:
        definitions = await client.list_custom_fields()
        current, legacy = _definitions(definitions)
        if current is None and legacy is None:
            schema = await PaperlessMetadataResolver(client).ensure(_PROJECTION_FIELDS)
            field_id = schema.field(MetadataFieldKey.RELATED_DOCUMENTS).canonical_id
            definitions = await client.list_custom_fields()
            current, legacy = _definitions(definitions)
            if field_id is None or current != field_id or legacy is not None:
                raise ValueError("Paperless relationship fields changed during setup")
            mark_migration_ready(client, current, legacy)
        elif not migration_ready(client, definitions):
            return _failed(
                targets,
                "related_documents_migration_required",
                "Review and migrate the existing Paperless related-document fields first.",
            )
        else:
            schema = await PaperlessMetadataResolver(client).ensure(_PROJECTION_FIELDS)
        if not schema.field(MetadataFieldKey.RELATED_DOCUMENTS).is_compatible:
            return _failed(
                targets,
                "paperless_schema_incompatible",
                "Paperless relationship fields are unavailable or incompatible.",
            )
    except Exception:
        logger.exception("Failed to resolve Paperless relationship projection fields")
        return _failed(
            targets,
            "paperless_schema_unavailable",
            "Paperless relationship fields are unavailable or incompatible.",
        )

    succeeded: list[int] = []
    errors: list[dict[str, Any]] = []
    for document_id in targets:
        try:
            related_ids, _ = _projection_values(document_id)
            update = build_metadata_update(MetadataFieldKey.RELATED_DOCUMENTS, related_ids, schema)
            await client.update_custom_fields_verified(document_id, [update])
            succeeded.append(document_id)
        except Exception:
            logger.exception(
                "Failed to update Paperless relationships for document %s", document_id
            )
            errors.append(
                {
                    "document_id": document_id,
                    "code": "paperless_document_update_failed",
                    "message": "Paperless relationship fields could not be updated.",
                }
            )
    failed_documents = sorted(set(targets) - set(succeeded))
    status = "synced" if not errors else ("partial" if succeeded else "failed")
    return {
        "synced": status == "synced",
        "status": status,
        "attempted": len(targets),
        "succeeded": len(succeeded),
        "failed": len(failed_documents),
        "documents": targets,
        "failed_documents": failed_documents,
        "errors": errors,
        "error_code": None if not errors else "paperless_document_update_failed",
        "error": None if not errors else "One or more Paperless documents could not be updated.",
        "obligation_projection": None,
    }
