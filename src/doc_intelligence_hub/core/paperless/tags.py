"""Paperless tag hierarchy, taken only from the native parent field."""

from __future__ import annotations

import re


class TagNames(dict[int, str]):
    """Tag ``{id: name}`` mapping that also carries each tag's Paperless parent."""

    def __init__(self, *args, parents: dict[int, int] | None = None, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self.parents: dict[int, int] = dict(parents or {})


def tag_ancestors(tag_names: dict[int, str], tag_id: int) -> list[int]:
    """Return ancestor tag IDs, nearest first."""
    parents = getattr(tag_names, "parents", {})
    ancestors: list[int] = []
    current = parents.get(tag_id)
    while current is not None and current != tag_id and current not in ancestors:
        ancestors.append(current)
        current = parents.get(current)
    return ancestors


def tag_leaf_name(tag_names: dict[int, str], tag_id: int) -> str:
    """Tag name without a repeated ``Parent:`` prefix naming its actual parent."""
    name = tag_names[tag_id]
    parent = tag_names.get(getattr(tag_names, "parents", {}).get(tag_id))
    if not parent:
        return name
    return re.sub(rf"^{re.escape(parent)}\s*:\s*", "", name, flags=re.IGNORECASE) or name


def tag_full_name(tag_names: dict[int, str], tag_id: int) -> str:
    lineage = [*reversed(tag_ancestors(tag_names, tag_id)), tag_id]
    return ": ".join(tag_leaf_name(tag_names, item) for item in lineage if item in tag_names)
