"""One link per document pair, as chosen in the side-by-side comparison view.

A link is either a confirmed duplicate (stored on the duplicate pair) or a typed
document relationship. For ``duplicate`` the source is the primary copy; for the
directed relationship types it is the newer, follow-up, or supporting document.
"""

from __future__ import annotations

from typing import Any

from .database import (
    create_duplicate_pair,
    find_existing_duplicate_pair,
    resolve_duplicate_pair,
)
from .duplicates import (
    get_document_metadata,
    merge_documents,
    reconcile_duplicate_actions,
    resolve_not_duplicate,
    set_duplicate_tag,
)
from .relationships import (
    SYMMETRIC_TYPES,
    calculate_priority_adjustment,
    create_document_relationship,
    list_document_relationships,
    remove_document_relationship,
)

LINK_TYPES = frozenset({"duplicate", "supersedes", "follows", "supports", "related", "none"})
DUPLICATE_STATUSES = frozenset({"true_duplicate", "superseded"})


def _relationships_between(first_id: int, second_id: int) -> list[dict[str, Any]]:
    wanted = {first_id, second_id}
    return [
        row
        for row in list_document_relationships(first_id)
        if {row["source_document_id"], row["target_document_id"]} == wanted
    ]


def get_document_link(first_id: int, second_id: int) -> dict[str, Any]:
    """Describe how two documents are currently linked."""
    pair = find_existing_duplicate_pair(first_id, second_id)
    link_type, source_id = "none", None
    if pair and pair["status"] in DUPLICATE_STATUSES and pair["primary_doc_id"]:
        link_type, source_id = "duplicate", pair["primary_doc_id"]
    else:
        # A "possible duplicate" is a detector suggestion, not a link the user made.
        linked = next(
            (
                row
                for row in _relationships_between(first_id, second_id)
                if row["relationship_type"] != "possible_duplicate"
            ),
            None,
        )
        if linked:
            link_type = linked["relationship_type"]
            if link_type == "same_sequence":
                link_type = "related"
            source_id = linked["source_document_id"]
    return {"link_type": link_type, "source_document_id": source_id, "pair": pair}


def set_document_link(
    first_id: int,
    second_id: int,
    link_type: str,
    source_id: int | None = None,
) -> dict[str, Any]:
    """Replace whatever links two documents with ``link_type``.

    Returns the new link state plus the relationships that changed, so the caller
    can project them to Paperless. No document is deleted and no action is
    completed.
    """
    if first_id == second_id:
        raise ValueError("A document cannot be related to itself")
    if link_type not in LINK_TYPES:
        raise ValueError(f"Unsupported link type: {link_type}")
    if link_type == "none":
        source_id = None
    elif source_id is None and link_type in SYMMETRIC_TYPES:
        source_id = first_id
    elif source_id not in {first_id, second_id}:
        raise ValueError("source_document_id must identify one of the two documents")
    target_id = second_id if source_id == first_id else first_id

    pair = find_existing_duplicate_pair(first_id, second_id)
    was_duplicate = bool(pair and pair["status"] in DUPLICATE_STATUSES and pair["primary_doc_id"])
    changed: list[dict[str, Any]] = []

    keep_id = None
    for row in _relationships_between(first_id, second_id):
        same_link = row["relationship_type"] == link_type and (
            link_type in SYMMETRIC_TYPES or row["source_document_id"] == source_id
        )
        if same_link and keep_id is None:
            keep_id = row["id"]
            continue
        removed = remove_document_relationship(row["id"], removed_by="user")
        if removed:
            changed.append(removed)

    if was_duplicate and (link_type != "duplicate" or pair["primary_doc_id"] != source_id):
        old_primary = pair["primary_doc_id"]
        old_copy = pair["doc_b_id"] if pair["doc_a_id"] == old_primary else pair["doc_a_id"]
        set_duplicate_tag(old_copy, old_primary, present=False)

    if link_type == "duplicate":
        if pair is None:
            pair = create_duplicate_pair(
                doc_a_id=first_id, doc_b_id=second_id, similarity_score=1.0
            )
        if not was_duplicate or pair["primary_doc_id"] != source_id:
            merge_documents(pair["id"], source_id, "true_duplicate")
    else:
        if pair and pair["status"] == "pending":
            resolve_not_duplicate(pair["id"])
        elif was_duplicate:
            resolve_duplicate_pair(pair["id"], "not_duplicate")
            reconcile_duplicate_actions(first_id, second_id, "duplicate_unmarked")
        if link_type != "none" and keep_id is None:
            metadata = get_document_metadata(source_id) or {}
            text = " ".join(
                str(metadata.get(key) or "") for key in ("title", "summary", "content", "text")
            )
            adjustment, reasons, explanation = calculate_priority_adjustment(text, link_type)
            relationship, _created = create_document_relationship(
                source_document_id=source_id,
                target_document_id=target_id,
                relationship_type=link_type,
                provenance="user",
                reason_codes=["comparison_review", *reasons],
                priority_adjustment=adjustment,
                priority_explanation=explanation,
                source_duplicate_pair_id=pair["id"] if pair else None,
            )
            changed.append(relationship)

    return {**get_document_link(first_id, second_id), "changed_relationships": changed}
