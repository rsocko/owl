from __future__ import annotations

from datetime import date
from typing import Any

from doc_intelligence_hub.modules.document_sources.models import (
    DocumentExpectation,
    RecognitionConflict,
    RecognitionReview,
)


def review_recognition(
    expectation: DocumentExpectation,
    document: dict[str, Any] | None,
    document_date: date | None,
    *,
    covered_dates: dict[str, Any] | None = None,
) -> RecognitionReview:
    rule = expectation.fulfillment_rule
    conflicts: list[RecognitionConflict] = []
    unverified: list[str] = []
    if document is None:
        unverified.append("paperless_document")
    elif type(document.get("correspondent")) is not int:
        unverified.append("correspondent")
    raw_date = (document.get("created_date") or document.get("created")) if document else None
    try:
        paperless_date = date.fromisoformat(raw_date[:10]) if isinstance(raw_date, str) else None
    except ValueError:
        paperless_date = None
    if paperless_date is None or document_date != paperless_date:
        unverified.append("document_date")
    if rule.match_kind:
        unverified.append("document_kind")
    if rule.match_calendar_period:
        unverified.append("covered_period")
    if rule.required_tag_ids:
        tags = document.get("tags") if document is not None else None
        if not isinstance(tags, list) or any(type(tag) is not int or tag <= 0 for tag in tags):
            unverified.append("required_tags")
        else:
            actual = sorted(set(tags))
            if not set(rule.required_tag_ids).issubset(actual):
                conflicts.append(
                    RecognitionConflict(
                        code="required_tags", expected=rule.required_tag_ids, actual=actual
                    )
                )
    if rule.required_document_type_id is not None:
        if document is None or "document_type" not in document:
            unverified.append("document_type")
        else:
            actual_type = document["document_type"]
            if actual_type is not None and (type(actual_type) is not int or actual_type <= 0):
                unverified.append("document_type")
            elif actual_type != rule.required_document_type_id:
                conflicts.append(
                    RecognitionConflict(
                        code="document_type",
                        expected=rule.required_document_type_id,
                        actual=actual_type,
                    )
                )
    evidence = {
        "rule": rule.model_dump(mode="json"),
        "paperless": (
            {
                key: document[key]
                for key in (
                    "id",
                    "correspondent",
                    "created_date",
                    "created",
                    "tags",
                    "document_type",
                )
                if key in document
            }
            if document is not None
            else None
        ),
    }
    if covered_dates is not None:
        evidence["covered_dates"] = covered_dates
    return RecognitionReview(conflicts=conflicts, unverified=unverified, evidence=evidence)
