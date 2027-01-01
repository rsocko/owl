"""Build and query the mixed Needs Review queue."""

from __future__ import annotations

import json
import math
from datetime import UTC, date, datetime
from typing import Any
from urllib.parse import quote


def _actionable(occurrence: dict[str, Any]) -> bool:
    return (
        occurrence["state"] in {"missing", "due_soon", "unverified"}
        or occurrence.get("pending_document_id") is not None
        or bool(occurrence.get("confirmation_review_required"))
    )


def _covered(
    related: dict[str, dict[str, Any]],
    document_id: int,
    match: dict[str, Any],
    confirmation: bool = False,
) -> bool:
    occurrence = related.get(match.get("occurrence_id"))
    if not occurrence:
        return False
    if confirmation:
        return occurrence.get("fulfilled_document_id") == document_id and bool(
            occurrence.get("confirmation_review_required")
        )
    return occurrence.get("pending_document_id") == document_id and _actionable(occurrence)


def build_context_reviews(
    sources: list[dict[str, Any]],
    series_list: list[dict[str, Any]],
    occurrences: list[dict[str, Any]],
    histories: list[dict[str, Any]],
) -> tuple[list[dict[str, Any]], bool]:
    """Preserve the coverage workspace's review and member deduplication rules."""
    items: dict[str, dict[str, Any]] = {}
    source_names = {source["correspondent_id"]: source["current_name"] for source in sources}
    series_by_key = {
        (series["source_correspondent_id"], series["id"]): series for series in series_list
    }

    def add(
        kind: str,
        target: str,
        title: str,
        correspondent: str,
        reason: str,
        href: str,
        action: str,
        series_href: str | None = None,
    ) -> None:
        key = f"context:{kind}:{target}"
        detail = {
            "kind": kind,
            "title": title,
            "correspondent": correspondent,
            "href": href,
            "action": action,
        }
        if series_href:
            detail["seriesHref"] = series_href
        items[key] = {
            "id": key,
            "item_type": "source_coverage",
            "priority": 0,
            "status": "pending",
            "source": "source_coverage",
            "target_type": kind,
            "target_id": target,
            "reason": reason,
            "metadata": None,
            "deferred_until": None,
            "resolved_at": None,
            "resolved_action": None,
            "created_at": None,
            "contextReview": detail,
        }

    def source_name(source_id: int) -> str:
        return source_names.get(source_id, f"Correspondent #{source_id}")

    for source in sources:
        if source["review_state"] == "needs_review":
            reasons = source.get("reopen_reasons") or []
            reason = ", ".join(value.replace("_", " ").title() for value in reasons)
            source_id = source["correspondent_id"]
            add(
                "correspondent",
                str(source_id),
                source["current_name"],
                source["current_name"],
                reason or "Correspondent decision needs review",
                f"/correspondents-home/{source_id}?section=decision",
                "Review correspondent",
            )

    for series in series_list:
        reasons = []
        if series.get("migration_review_required"):
            reasons.append("Series migration needs review")
        if series.get("schedule_review_required"):
            reasons.append("Schedule needs review")
        if (series.get("schedule") or {}).get("status") == "suggested":
            reasons.append("Suggested schedule needs review")
        if reasons:
            href = f"/coverage/series/{quote(series['id'], safe='')}"
            add(
                "series",
                series["id"],
                series["name"],
                source_name(series["source_correspondent_id"]),
                " · ".join(reasons),
                f"{href}/settings",
                "Review series settings",
                href,
            )

    for occurrence in occurrences:
        if not _actionable(occurrence):
            continue
        series = series_by_key.get((occurrence["source_correspondent_id"], occurrence["series_id"]))
        migrating = bool(series and series.get("migration_review_required"))
        if (
            migrating
            and occurrence.get("pending_document_id") is None
            and not occurrence.get("confirmation_review_required")
        ):
            continue
        reasons = []
        if not migrating and occurrence["state"] in {"missing", "due_soon", "unverified"}:
            reasons.append(
                {"missing": "Missing", "due_soon": "Available soon", "unverified": "Unverified"}[
                    occurrence["state"]
                ]
            )
        if occurrence.get("pending_document_id") is not None:
            reasons.append("Potential document needs review")
        if occurrence.get("confirmation_review_required"):
            reasons.append("Confirmation evidence needs review")
        series_name = series["name"] if series else occurrence["series_name"]
        href = f"/coverage/series/{quote(series['id'], safe='')}" if series else None
        add(
            "occurrence",
            occurrence["id"],
            f"{series_name} · {occurrence['period_key']}",
            occurrence["source_name"],
            " · ".join(dict.fromkeys(reasons)),
            f"/coverage?occurrence={quote(occurrence['id'], safe='')}",
            "Review period",
            href,
        )

    histories_by_series = {history["series_id"]: history["assignments"] for history in histories}
    incomplete = False
    for series in series_list:
        assignments = histories_by_series.get(series["id"])
        if assignments is None:
            incomplete = True
            continue
        member_ids = set(series["document_ids"])
        if not member_ids.issubset({a["document_id"] for a in assignments if a["is_member"]}):
            incomplete = True
        related = {
            occurrence["id"]: occurrence
            for occurrence in occurrences
            if occurrence["source_correspondent_id"] == series["source_correspondent_id"]
            and occurrence["series_id"] == series["id"]
        }

        active = (series.get("schedule") or {}).get("status") == "confirmed"
        count = 0
        for assignment in assignments:
            if not assignment["is_member"] or assignment["document_id"] not in member_ids:
                continue
            document_id = assignment["document_id"]
            pending, candidates, confirmed = (
                assignment["pending"],
                assignment["candidates"],
                assignment["confirmed"],
            )
            if (
                any(not _covered(related, document_id, match) for match in pending + candidates)
                or any(
                    match["review_required"] and not _covered(related, document_id, match, True)
                    for match in confirmed
                )
                or (not confirmed and assignment.get("legacy_period") is not None)
                or (
                    not confirmed
                    and not pending
                    and not candidates
                    and assignment.get("legacy_period") is None
                    and active
                )
            ):
                count += 1
        if count:
            href = f"/coverage/series/{quote(series['id'], safe='')}"
            add(
                "member_review",
                series["id"],
                series["name"],
                source_name(series["source_correspondent_id"]),
                f"{count} series member{' needs' if count == 1 else 's need'} period review",
                f"{href}?section=member-period-review",
                "Review series members",
            )
    return list(items.values()), incomplete


def item_title(item: dict[str, Any]) -> str:
    context = item.get("contextReview")
    if context:
        return context["title"]
    meta = item.get("metadata") or {}
    kind, target = item["item_type"], item["target_id"]
    if kind == "paperless_import":
        return str(meta.get("latest_filename") or item.get("reason") or "Paperless import")
    if kind == "naming_review":
        return f"Titles: {meta.get('name') or target}"
    if kind == "quick_triage":
        return f"{item.get('reason') or 'Quick triage'}: Document #{target}"
    if kind == "action_classification":
        return str(
            meta.get("title")
            or meta.get("document_title")
            or f"Action #{meta.get('action_id', target)}"
        )
    if kind == "orphan_document":
        return f"Orphan: {meta.get('provider_name') or 'Unknown provider'} (doc #{meta.get('document_id', target)})"
    if kind == "grouping_anomaly":
        return f"Grouping: {meta.get('series_name') or target}"
    if kind in {"eob_match_review", "duplicate_document"}:
        score = meta.get("score_pct")
        suffix = (
            f" ({score}%)"
            if isinstance(score, (int, float)) and not isinstance(score, bool)
            else ""
        )
        if kind == "eob_match_review":
            left = meta.get("eob_document_id")
            right = meta.get("bill_document_id")
            return f"EOB #{left if left is not None else '?'} ↔ Bill #{right if right is not None else '?'}{suffix}"
        left, right = meta.get("doc_a_id"), meta.get("doc_b_id")
        return f"Duplicate: #{left if left is not None else '?'} ↔ #{right if right is not None else '?'}{suffix}"
    if kind == "ocr_quality_review":
        return str(meta.get("document_title") or f"Document #{meta.get('document_id', target)}")
    return f"{kind.upper()}: {target}"


def due_date(item: dict[str, Any]) -> date | None:
    raw = (item.get("metadata") or {}).get("due_date")
    if item["item_type"] != "action_classification" or not isinstance(raw, str):
        return None
    try:
        value = raw[:10]
        parsed = date.fromisoformat(value)
        return parsed if parsed.isoformat() == value else None
    except ValueError:
        return None


def urgency(item: dict[str, Any], today: date) -> int:
    due = due_date(item)
    if item["status"] not in {"pending", "deferred"} or not due:
        return 2
    return 0 if due < today else 1 if (due - today).days <= 7 else 2


def correspondent(item: dict[str, Any]) -> str:
    context = item.get("contextReview") or {}
    meta = item.get("metadata") or {}
    value = context.get("correspondent") or meta.get("correspondent") or meta.get("provider_name")
    return value.strip() if isinstance(value, str) and value.strip() else "Unknown"


def _created(item: dict[str, Any]) -> float:
    value = item.get("created_at")
    if not value:
        return math.inf
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return (
            parsed.replace(tzinfo=UTC).timestamp() if parsed.tzinfo is None else parsed.timestamp()
        )
    except (ValueError, OverflowError):
        return math.inf


def _confidence(item: dict[str, Any]) -> float:
    meta = item.get("metadata") or {}
    for name in ("confidence", "action_confidence", "score_pct", "quality_score"):
        if meta.get(name) is not None:
            try:
                value = float(meta[name])
                return value if math.isfinite(value) else math.inf
            except (TypeError, ValueError):
                return math.inf
    return math.inf


def query_reviews(
    items: list[dict[str, Any]],
    *,
    today: date,
    now: datetime,
    types: list[str],
    search: str,
    quick: list[str],
    priorities: list[str],
    dates: list[str],
    ages: list[str],
    correspondents: list[str],
    action_type: str,
    ocr_status: str,
    sort: str,
) -> tuple[list[dict[str, Any]], list[str]]:
    """Apply all queue filters and a deterministic global order."""
    candidates = []
    needle = search.strip().casefold()
    for item in items:
        if types and item["item_type"] not in types:
            continue
        meta = item.get("metadata") or {}
        if action_type and (
            item["item_type"] != "action_classification" or meta.get("action_type") != action_type
        ):
            continue
        if ocr_status and (
            item["item_type"] != "ocr_quality_review" or meta.get("review_status") != ocr_status
        ):
            continue
        context = item.get("contextReview")
        haystack = (
            " ".join((context["title"], context["correspondent"], item.get("reason") or ""))
            if context
            else " ".join(
                (
                    item.get("reason") or "",
                    str(item.get("target_id") or ""),
                    json.dumps(meta, ensure_ascii=False),
                )
            )
        )
        if needle and needle not in haystack.casefold():
            continue
        candidates.append(item)
    available_correspondents = sorted(
        {correspondent(item) for item in candidates}, key=str.casefold
    )
    result = []
    for item in candidates:
        due = due_date(item)
        due_category = (
            "not-applicable"
            if item["item_type"] != "action_classification"
            else "unknown"
            if not due
            else "overdue"
            if due < today
            else "soon"
            if (due - today).days <= 7
            else "later"
        )
        created = _created(item)
        age_days = (
            max(0, (now.timestamp() - created) / 86400) if math.isfinite(created) else math.inf
        )
        age = (
            "unknown"
            if not math.isfinite(age_days)
            else "week"
            if age_days < 7
            else "month"
            if age_days < 30
            else "older"
        )
        if "exclude-ocr" in quick and item["item_type"] == "ocr_quality_review":
            continue
        if ("act-now" in quick or "overdue" in quick) and item["status"] not in {
            "pending",
            "deferred",
        }:
            continue
        if "act-now" in quick and (not due or (due - today).days > 7):
            continue
        if "overdue" in quick and (not due or due >= today):
            continue
        if priorities and str(urgency(item, today)) not in priorities:
            continue
        if dates and due_category not in dates:
            continue
        if ages and age not in ages:
            continue
        if correspondents and correspondent(item) not in correspondents:
            continue
        result.append(item)

    def order(item: dict[str, Any]) -> tuple[Any, ...]:
        created = _created(item)
        stable = item["id"]
        if sort == "confidence":
            return _confidence(item), created, stable
        if sort == "oldest":
            return created, stable
        if sort == "recent":
            return -created if math.isfinite(created) else math.inf, stable
        if sort == "due":
            return due_date(item) or date.max, created, stable
        import_priority = -item["priority"] if types == ["paperless_import"] else 0
        return urgency(item, today), import_priority, item_title(item).casefold(), stable

    result.sort(key=order)
    return result, available_correspondents
