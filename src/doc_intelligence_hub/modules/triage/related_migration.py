"""Review and migrate the two Paperless document-link projections."""

from __future__ import annotations

import hashlib
import json
from typing import Any

from doc_intelligence_hub.core.paperless import (
    MetadataFieldKey,
    PaperlessClient,
    PaperlessMetadataResolver,
    PaperlessRevisionConflict,
    build_metadata_update,
)
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    ManualRelationshipIntent,
    Obligation,
    ObligationDocument,
)
from doc_intelligence_hub.modules.action_queue.database import get_session as get_action_session
from doc_intelligence_hub.modules.triage.database import (
    CorrectionEvent,
    DocumentRelationship,
    get_session,
    get_triage_setting,
    set_triage_setting,
)
from doc_intelligence_hub.modules.triage.relationships import (
    create_document_relationship,
    requeue_active_relationship_projections,
)

_CURRENT = "Related Documents"
_LEGACY = "OWL Related Documents"


def _setting_key(client: PaperlessClient) -> str:
    instance = hashlib.sha256(client.base_url.encode("utf-8")).hexdigest()
    return f"related_documents_migration:{instance}"


def _definitions(definitions: list[dict[str, Any]]) -> tuple[int | None, int | None]:
    ids: list[int | None] = []
    for name in (_CURRENT, _LEGACY):
        matching = [item for item in definitions if item.get("name") == name]
        if len(matching) > 1:
            raise ValueError(f"Multiple Paperless fields named {name}")
        if not matching:
            ids.append(None)
            continue
        field = matching[0]
        if field.get("data_type") != "documentlink":
            raise ValueError(f"Paperless field {name} is not a document link")
        try:
            field_id = int(field["id"])
        except (KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"Paperless field {name} has an invalid ID") from exc
        ids.append(field_id)
    return ids[0], ids[1]


def migration_ready(client: PaperlessClient, definitions: list[dict[str, Any]]) -> bool:
    current, legacy = _definitions(definitions)
    saved = get_triage_setting(_setting_key(client))
    try:
        recorded = json.loads(saved) if saved else None
    except (TypeError, ValueError):
        return False
    return (
        current is not None
        and isinstance(recorded, list)
        and len(recorded) == 2
        and recorded[0] == current
        and (legacy is None or recorded[1] == legacy)
    )


def mark_migration_ready(client: PaperlessClient, current: int, legacy: int | None) -> None:
    set_triage_setting(_setting_key(client), json.dumps([current, legacy]))


def _links(document: dict[str, Any], field_id: int | None) -> set[int]:
    if field_id is None:
        return set()
    matching = [
        item
        for item in document.get("custom_fields", [])
        if isinstance(item, dict) and item.get("field") == field_id
    ]
    if len(matching) > 1:
        raise ValueError("A document has duplicate link field values")
    if not matching or matching[0].get("value") is None:
        return set()
    value = matching[0]["value"]
    if not isinstance(value, list):
        raise ValueError("A document has an invalid link field value")
    if any(
        isinstance(item, bool)
        or not (isinstance(item, int) or (isinstance(item, str) and item.isdecimal()))
        for item in value
    ):
        raise ValueError("A document has an invalid linked document ID")
    links = {int(item) for item in value}
    if any(item <= 0 for item in links):
        raise ValueError("A document has an invalid linked document ID")
    return links


def _pair(left: int, right: int) -> tuple[int, int]:
    return min(left, right), max(left, right)


def _without_link_updates(document: dict[str, Any], field_ids: set[int]) -> dict[str, Any]:
    result = {key: value for key, value in document.items() if key != "modified"}
    result["custom_fields"] = sorted(
        (
            item
            for item in document.get("custom_fields", [])
            if not isinstance(item, dict) or item.get("field") not in field_ids
        ),
        key=lambda item: json.dumps(item, sort_keys=True),
    )
    return result


def _graph(*, include_disabled: bool = False) -> set[tuple[int, int]]:
    db = get_session()
    try:
        query = db.query(DocumentRelationship).filter(DocumentRelationship.removed_at.is_(None))
        if not include_disabled:
            query = query.filter(DocumentRelationship.paperless_projection_enabled == 1)
        rows = query.all()
        return {_pair(row.source_document_id, row.target_document_id) for row in rows}
    finally:
        db.close()


def _manual_memberships() -> tuple[list[dict[str, Any]], int]:
    db = get_action_session()
    try:
        memberships = db.query(ObligationDocument).filter_by(excluded=False).all()
        groups: dict[str, set[int]] = {}
        for item in memberships:
            groups.setdefault(item.obligation_id, set()).add(int(item.document_id))
        obligations = {item.id: item for item in db.query(Obligation).all()}
        actions = {item.id: item for item in db.query(Action).all()}
        review = []
        for item in memberships:
            if item.source != "user_link":
                continue
            neighbors = groups[item.obligation_id] - {item.document_id}
            if not neighbors:
                continue
            obligation = obligations.get(item.obligation_id)
            action = actions.get(obligation.primary_action_id) if obligation else None
            review.append(
                {
                    "membership_id": item.id,
                    "obligation_id": item.obligation_id,
                    "document_id": item.document_id,
                    "current_primary_document_id": action.document_id if action else None,
                    "other_document_ids": sorted(neighbors),
                }
            )
        pending = db.query(ManualRelationshipIntent).filter_by(processed=False).count()
        return sorted(review, key=lambda item: item["membership_id"]), pending
    finally:
        db.close()


async def preview_related_migration(client: PaperlessClient) -> dict[str, Any]:
    definitions = await client.list_custom_fields()
    current, legacy = _definitions(definitions)
    graph = _graph()
    documents: dict[int, dict[str, Any]] = {}
    existing: set[tuple[int, int]] = set()
    async for page in client.iter_document_pages(page_size=100):
        for document in page.results:
            document_id = int(document["id"])
            if document_id in documents:
                raise ValueError("Paperless returned a document more than once")
            current_links = _links(document, current)
            legacy_links = _links(document, legacy)
            if document_id in current_links or document_id in legacy_links:
                raise ValueError("A document links to itself")
            documents[document_id] = {
                "current": sorted(current_links),
                "legacy": sorted(legacy_links),
                "modified": document.get("modified"),
            }
            existing.update(_pair(document_id, other) for other in current_links | legacy_links)
    missing = {item for pair in graph | existing for item in pair} - documents.keys()
    manual, pending = _manual_memberships()
    state = {
        "current_field_id": current,
        "legacy_field_id": legacy,
        "documents": documents,
        "graph": sorted(graph),
        "manual_memberships": manual,
        "pending_manual_relationships": pending,
    }
    digest = hashlib.sha256(
        json.dumps(state, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    return {
        "snapshot": digest,
        "current_field_id": current,
        "legacy_field_id": legacy,
        "documents": documents,
        "direct_pairs": [list(pair) for pair in sorted(graph)],
        "review_pairs": [list(pair) for pair in sorted(existing - graph)],
        "manual_memberships": manual,
        "pending_manual_relationships": pending,
        "missing_document_ids": sorted(missing),
    }


async def apply_related_migration(
    client: PaperlessClient,
    *,
    snapshot: str,
    retain_pairs: list[list[int]],
    discard_pairs: list[list[int]],
    retain_memberships: list[int],
    discard_memberships: list[int],
) -> dict[str, Any]:
    preview = await preview_related_migration(client)
    if preview["snapshot"] != snapshot:
        raise ValueError("Migration inventory changed; review a new preview")
    if preview["missing_document_ids"]:
        raise ValueError("Resolve missing linked documents before migration")
    if preview["pending_manual_relationships"]:
        raise ValueError("Synchronize pending manual relationships before migration")
    expected = {tuple(pair) for pair in preview["review_pairs"]}

    def normalize(pairs: list[list[int]]) -> set[tuple[int, int]]:
        result = set()
        for pair in pairs:
            if len(pair) != 2 or any(isinstance(item, bool) or item <= 0 for item in pair):
                raise ValueError("Invalid reviewed document pair")
            if pair[0] == pair[1]:
                raise ValueError("A document cannot link to itself")
            result.add(_pair(*pair))
        return result

    retained, discarded = normalize(retain_pairs), normalize(discard_pairs)
    if retained & discarded or retained | discarded != expected:
        raise ValueError("Every review pair must be explicitly retained or discarded")
    retained_memberships = set(retain_memberships)
    discarded_memberships = set(discard_memberships)
    if retained_memberships & discarded_memberships or (
        retained_memberships | discarded_memberships
    ) != {item["membership_id"] for item in preview["manual_memberships"]}:
        raise ValueError(
            "Every ambiguous manual membership must be explicitly retained or discarded"
        )
    existing_graph = {tuple(pair) for pair in preview["direct_pairs"]}
    for item in preview["manual_memberships"]:
        if item["membership_id"] in retained_memberships and not any(
            _pair(item["document_id"], other) in (existing_graph | retained)
            for other in item["other_document_ids"]
        ):
            raise ValueError(
                "A retained membership needs a direct relationship to an obligation document"
            )
    if retained & (_graph(include_disabled=True) - existing_graph):
        raise ValueError("A retained pair has projection disabled")

    set_triage_setting(_setting_key(client), "migration_in_progress")
    with get_session() as db:
        db.add(
            CorrectionEvent(
                event_type="related_documents_migration_reviewed",
                target_type="related_documents_migration",
                target_id=snapshot,
                payload_json=json.dumps(
                    {
                        "retain_pairs": sorted(retained),
                        "discard_pairs": sorted(discarded),
                        "retain_memberships": sorted(retained_memberships),
                        "discard_memberships": sorted(discarded_memberships),
                    }
                ),
            )
        )
        db.commit()
    for left, right in sorted(retained):
        create_document_relationship(
            source_document_id=left,
            target_document_id=right,
            relationship_type="related",
            provenance="user",
            reason_codes=["reviewed_paperless_migration"],
            reconcile_action_queue=False,
        )
    graph = _graph()
    if graph != {tuple(pair) for pair in preview["direct_pairs"]} | retained:
        raise ValueError("Relationships changed or a retained pair has projection disabled")
    schema = await PaperlessMetadataResolver(client).ensure((MetadataFieldKey.RELATED_DOCUMENTS,))
    field_id = schema.field(MetadataFieldKey.RELATED_DOCUMENTS).canonical_id
    if field_id is None:
        raise ValueError("Related Documents field is unavailable")
    desired: dict[int, set[int]] = {int(key): set() for key in preview["documents"]}
    for left, right in graph:
        desired[left].add(right)
        desired[right].add(left)
    expected_links = {
        int(key): {
            "current": set(value["current"]),
            "legacy": set(value["legacy"]),
        }
        for key, value in preview["documents"].items()
    }
    write_ids = [
        int(key)
        for key, old in preview["documents"].items()
        if old["current"] != sorted(desired[int(key)])
        or (preview["legacy_field_id"] is not None and old["legacy"])
    ]
    link_field_ids = {field_id}
    if preview["legacy_field_id"] is not None:
        link_field_ids.add(preview["legacy_field_id"])
    baseline: dict[int, dict[str, Any]] = {}
    for document_id in write_ids:
        document = await client.get_document(document_id)
        expected_modified = preview["documents"][document_id]["modified"]
        if not expected_modified or document.get("modified") != expected_modified:
            raise PaperlessRevisionConflict(
                expected_modified=expected_modified, current_document=document
            )
        baseline[document_id] = _without_link_updates(document, link_field_ids)

    touched: set[int] = set()
    for raw_id, old in preview["documents"].items():
        document_id = int(raw_id)
        value = sorted(desired[document_id])
        updates = [build_metadata_update(MetadataFieldKey.RELATED_DOCUMENTS, value, schema)]
        if preview["legacy_field_id"] is not None and old["legacy"]:
            updates.append({"field": preview["legacy_field_id"], "value": []})
        if old["current"] != value or len(updates) > 1:
            expected_modified = old["modified"]
            if document_id in touched:
                document = await client.get_document(document_id)
                expected = expected_links[document_id]
                if (
                    _without_link_updates(document, link_field_ids) != baseline[document_id]
                    or _links(document, field_id) != expected["current"]
                    or _links(document, preview["legacy_field_id"]) != expected["legacy"]
                ):
                    raise PaperlessRevisionConflict(
                        expected_modified=expected_modified, current_document=document
                    )
                expected_modified = document.get("modified")
                if not expected_modified:
                    raise ValueError("Paperless document revision is unavailable")
            await client.update_custom_fields_verified(
                document_id, updates, expected_modified=expected_modified
            )
            changes = [("current", set(value))]
            if len(updates) > 1:
                changes.append(("legacy", set()))
            for key, updated in changes:
                previous = expected_links[document_id][key]
                for other in previous ^ updated:
                    if other not in expected_links:
                        raise ValueError("A linked document disappeared during migration")
                    reciprocal = expected_links[other][key]
                    if other in updated:
                        reciprocal.add(document_id)
                    else:
                        reciprocal.discard(document_id)
                    touched.add(other)
                expected_links[document_id][key] = updated
    if _graph() != graph:
        raise ValueError("Relationships changed during migration; review a new preview")
    verified = await preview_related_migration(client)
    if (
        verified["current_field_id"] != field_id
        or verified["legacy_field_id"] != preview["legacy_field_id"]
        or set(verified["documents"]) != set(preview["documents"])
        or verified["pending_manual_relationships"]
        or {tuple(pair) for pair in verified["direct_pairs"]} != graph
    ):
        raise ValueError("Migration state changed during verification; review a new preview")
    for raw_id, values in verified["documents"].items():
        if values["legacy"] or values["current"] != sorted(desired[int(raw_id)]):
            raise ValueError("Paperless links changed during verification; review a new preview")
    requeued = requeue_active_relationship_projections()
    mark_migration_ready(client, field_id, preview["legacy_field_id"])
    return {"synced": True, "documents": len(desired), "requeued_relationships": requeued}
