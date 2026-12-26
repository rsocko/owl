from __future__ import annotations

import re
import unicodedata
from difflib import SequenceMatcher

from doc_intelligence_hub.modules.document_sources.models import DocumentSource
from doc_intelligence_hub.modules.statements.payee_review import PayeeReviewService


def _name(value: str) -> str:
    return " ".join(re.findall(r"[^\W_]+", unicodedata.normalize("NFKC", value).casefold()))


def payee_suggestions(
    service: PayeeReviewService,
    source: DocumentSource,
    linked_account_ids: set[str],
    dismissed: set[tuple[str, str]] | None = None,
) -> dict:
    dismissed = dismissed or set()
    names = {_name(value) for value in [source.current_name, *source.aliases] if _name(value)}
    suggestions = []
    offset = 0
    while True:
        page = service.list_queue(status="all", limit=500, offset=offset)
        for item in page:
            if not item.active or any(
                mapping.correspondent_id == source.correspondent_id for mapping in item.mappings
            ):
                continue
            linked_account = any(
                mapping.account_candidate_id in linked_account_ids
                for mapping in item.mappings
                if mapping.account_candidate_id
            )
            name = _name(item.display_hint)
            name_match = any(
                name == candidate
                or (
                    min(len(name), len(candidate)) >= 6
                    and (
                        SequenceMatcher(None, name, candidate).ratio() >= 0.85
                        or set(name.split()).issubset(candidate.split())
                        or set(candidate.split()).issubset(name.split())
                    )
                )
                for candidate in names
            )
            if not linked_account and not name_match:
                continue
            basis = "linked_account" if linked_account else "name_only"
            if (item.id, basis) in dismissed:
                continue
            suggestions.append(
                {
                    "id": item.id,
                    "display_hint": item.display_hint,
                    "classification": item.classification,
                    "basis": basis,
                    "source_as_of": item.source_as_of,
                    "reviewed_at": item.reviewed_at,
                    "document_decision": item.document_decision,
                }
            )
        if len(page) < 500:
            break
        offset += len(page)
    suggestions.sort(
        key=lambda item: (
            item["basis"] != "linked_account",
            item["display_hint"].casefold(),
            item["id"],
        )
    )
    return {"suggestions": suggestions[:100], "limited": len(suggestions) > 100}
