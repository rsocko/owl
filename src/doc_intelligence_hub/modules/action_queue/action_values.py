"""Keep action-owned values separate from later document and analysis evidence."""

from __future__ import annotations

import hashlib
import json
from datetime import date
from typing import Any

from .database import Action


def _value(value: Any) -> Any:
    return value.isoformat() if isinstance(value, date) else value


def propose_action_value(
    action: Action, field: str, value: Any, *, source: str, reason: str
) -> bool:
    """Save the latest proposal per field/source, retaining identical dismissals."""
    value = _value(value)
    suggestions = list(action.field_suggestions or [])
    previous = next(
        (item for item in suggestions if item["field"] == field and item["source"] == source),
        None,
    )
    remaining = [
        item for item in suggestions if not (item["field"] == field and item["source"] == source)
    ]
    if _value(getattr(action, field)) != value:
        key = hashlib.sha256(
            json.dumps([field, source, value], sort_keys=True).encode()
        ).hexdigest()
        remaining.append(
            {
                "id": key,
                "field": field,
                "value": value,
                "source": source,
                "reason": reason,
                "dismissed": bool(previous and previous["id"] == key and previous["dismissed"]),
            }
        )
    if remaining == suggestions:
        return False
    action.field_suggestions = remaining
    return True


def apply_inferred_values(
    action: Action, values: dict[str, Any], *, source: str, reason: str
) -> None:
    """Apply unreviewed inference; conflicting human-owned facts become proposals."""
    protected = set(action.human_corrected_fields or [])
    for field, value in values.items():
        if field in protected or action.origin == "user":
            propose_action_value(action, field, value, source=source, reason=reason)
        else:
            setattr(action, field, value)
        if source != "relationship" and isinstance(action.relationship_base_snapshot, dict):
            action.relationship_base_snapshot = {
                **action.relationship_base_snapshot,
                field: _value(getattr(action, field)),
            }


def visible_action_suggestions(action: Action) -> list[dict[str, Any]]:
    return [
        {**item, "current_value": _value(getattr(action, item["field"]))}
        for item in (action.field_suggestions or [])
        if not item["dismissed"] and _value(getattr(action, item["field"])) != item["value"]
    ]


def dismiss_action_suggestion(action: Action, suggestion_id: str) -> None:
    suggestions = list(action.field_suggestions or [])
    if not any(item["id"] == suggestion_id for item in suggestions):
        raise ValueError("Action suggestion changed; refresh the action and try again.")
    action.field_suggestions = [
        {**item, "dismissed": True} if item["id"] == suggestion_id else item for item in suggestions
    ]
