"""OWL group identity and lifecycle; Paperless remains the membership authority."""

from __future__ import annotations

import sqlite3
import uuid
from datetime import UTC, datetime
from typing import Literal

import httpx
from fastapi import APIRouter, HTTPException, Path, Query, Request
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool

from doc_intelligence_hub.api.routers import document_sources
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError

router = APIRouter(prefix="/api/document-groups", tags=["document-groups"])


class RegisterGroup(BaseModel):
    tag_id: int = Field(gt=0)


class CreateGroup(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    parent_id: int | None = Field(default=None, gt=0)


class GroupSettings(BaseModel):
    root_tag_id: int | None = Field(default=None, gt=0)


class DisableMatching(BaseModel):
    expected_algorithm: int = Field(ge=0)


class GroupRevision(BaseModel):
    tag_id: int = Field(gt=0)
    revision: int = Field(gt=0)


class GroupStatusUpdate(BaseModel):
    status: Literal["open", "closed"]
    revision: int = Field(gt=0)
    subgroups: list[GroupRevision] = Field(default_factory=list, max_length=100)


def _descendants(tag_id: int, tags: dict[int, dict]) -> set[int]:
    result = {tag_id}
    while True:
        children = {
            ident
            for ident, tag in tags.items()
            if tag.get("parent") in result and ident not in result
        }
        if not children:
            return result
        result.update(children)


def _path(tag_id: int, tags: dict[int, dict]) -> list[str]:
    path: list[str] = []
    seen: set[int] = set()
    current: int | None = tag_id
    while current is not None and current in tags and current not in seen:
        seen.add(current)
        tag = tags[current]
        path.append(str(tag.get("name") or f"Tag #{current}"))
        parent = tag.get("parent")
        current = parent if type(parent) is int else None
    return list(reversed(path))


async def _catalog(client) -> dict[int, dict]:
    tags = await client.list_tags()
    return {tag["id"]: tag for tag in tags if isinstance(tag, dict) and type(tag.get("id")) is int}


def _group(row, tags: dict[int, dict]) -> dict:
    tag_id = row["tag_id"]
    return {
        "tag_id": tag_id,
        "name": tags[tag_id].get("name") if tag_id in tags else None,
        "path": _path(tag_id, tags),
        "tag_available": tag_id in tags,
        "status": row["status"],
        "revision": row["revision"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _rows(db):
    return (
        db.connect()
        .execute(
            "SELECT * FROM document_groups WHERE deployment_id = ? ORDER BY tag_id",
            (db.deployment_id,),
        )
        .fetchall()
    )


def _register(db, tag_id: int):
    now = datetime.now(UTC).isoformat()
    conn = db.connect()
    with conn:
        cursor = conn.execute(
            """INSERT INTO document_groups
               (deployment_id, tag_id, status, revision, created_at, updated_at)
               VALUES (?, ?, 'open', 1, ?, ?) ON CONFLICT DO NOTHING""",
            (db.deployment_id, tag_id, now, now),
        )
        if cursor.rowcount:
            conn.execute(
                "INSERT INTO document_group_events VALUES (?, ?, ?, 'registered', ?)",
                (str(uuid.uuid4()), db.deployment_id, tag_id, now),
            )
    return conn.execute(
        "SELECT * FROM document_groups WHERE deployment_id = ? AND tag_id = ?",
        (db.deployment_id, tag_id),
    ).fetchone()


def _document(document: dict, group_tag: int, included: set[int]) -> dict:
    tags = document.get("tags")
    if not isinstance(tags, list) or any(type(tag) is not int for tag in tags):
        raise ValueError("Paperless returned a document without valid tag membership.")
    return {
        "id": document["id"],
        "title": document.get("title"),
        "created": document.get("created"),
        "correspondent_id": document.get("correspondent"),
        "document_type_id": document.get("document_type"),
        "direct": group_tag in tags,
        "matching_tag_ids": sorted(set(tags) & included),
    }


@router.get("")
async def list_groups(
    request: Request,
    correspondent_id: int | None = Query(default=None, gt=0),
    exclude_document_id: int | None = Query(default=None, gt=0),
):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=60.0)
    try:
        tags = await _catalog(client)

        def load_group_data():
            rows = _rows(db)
            settings = (
                db.connect()
                .execute(
                    "SELECT root_tag_id FROM document_group_settings WHERE deployment_id = ?",
                    (db.deployment_id,),
                )
                .fetchone()
            )
            return rows, settings["root_tag_id"] if settings else None

        rows, root_tag_id = await run_in_threadpool(load_group_data)
        groups = [_group(row, tags) for row in rows]
        if correspondent_id is None:
            return {"groups": groups, "tags": list(tags.values()), "root_tag_id": root_tag_id}
        if not groups:
            return {"groups": [], "tags": [], "root_tag_id": root_tag_id}
        documents = await client.list_documents(
            correspondent_id=correspondent_id, include_content=False
        )
        documents = [
            item
            for item in documents
            if item.get("correspondent") == correspondent_id
            and item.get("id") != exclude_document_id
        ]
        for group in groups:
            members = _descendants(group["tag_id"], tags)
            local = [
                item
                for item in documents
                if _document(item, group["tag_id"], members)["matching_tag_ids"]
            ]
            group["local_count"] = len(local)
            group["preview_document_id"] = local[0]["id"] if local else None
        matched = [item for item in groups if item["local_count"]]
        all_tag_ids = sorted(
            {ident for group in matched for ident in _descendants(group["tag_id"], tags)}
        )
        global_documents: dict[int, dict] = {}
        for start in range(0, len(all_tag_ids), 100):
            for item in await client.list_documents_by_tag_ids(
                all_tag_ids[start : start + 100], include_content=False
            ):
                global_documents[item["id"]] = item
        for group in matched:
            members = _descendants(group["tag_id"], tags)
            group["total_count"] = sum(
                bool(_document(item, group["tag_id"], members)["matching_tag_ids"])
                for item in global_documents.values()
            )
        return {"groups": matched, "tags": [], "root_tag_id": root_tag_id}
    finally:
        db.close()
        await client.aclose()


@router.put("/settings")
async def update_group_settings(request: Request, body: GroupSettings):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        tags = await _catalog(client)
        if body.root_tag_id is not None and body.root_tag_id not in tags:
            raise HTTPException(404, detail={"message": "Paperless tag not found."})
        conn = db.connect()
        with conn:
            conn.execute(
                """INSERT INTO document_group_settings (deployment_id, root_tag_id) VALUES (?, ?)
                   ON CONFLICT(deployment_id) DO UPDATE SET root_tag_id = excluded.root_tag_id""",
                (db.deployment_id, body.root_tag_id),
            )
        return {"root_tag_id": body.root_tag_id}
    finally:
        db.close()
        await client.aclose()


@router.post("/create", status_code=201)
async def create_group(request: Request, body: CreateGroup):
    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(403, detail={"message": "Paperless writes are disabled."})
    name = body.name.strip()
    if not name:
        raise HTTPException(422, detail={"message": "A group name is required."})
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        tags = await _catalog(client)
        if body.parent_id is not None and body.parent_id not in tags:
            raise HTTPException(409, detail={"message": "The parent tag is unavailable. Refresh."})
        if any(str(tag.get("name", "")).casefold() == name.casefold() for tag in tags.values()):
            raise HTTPException(
                409, detail={"message": "That tag name already exists. Register it instead."}
            )
        try:
            tag = await client.create_group_tag(name, body.parent_id)
        except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValueError) as exc:
            raise HTTPException(
                502,
                detail={
                    "message": "Tag creation could not be confirmed. Check Paperless before retrying."
                },
            ) from exc
        tag_id = tag.get("id") if isinstance(tag, dict) else None
        if type(tag_id) is not int or tag_id <= 0:
            raise HTTPException(
                502, detail={"message": "Tag creation was not confirmed. Check Paperless."}
            )
    finally:
        await client.aclose()
    db = document_sources._database(request)
    try:
        row = _register(db, tag_id)
        tags[tag_id] = tag
        return _group(row, tags)
    except sqlite3.Error as exc:
        raise HTTPException(
            502,
            detail={
                "message": "The tag was created but registration failed. Register the existing tag."
            },
        ) from exc
    finally:
        db.close()


@router.post("", status_code=201)
async def register_group(request: Request, body: RegisterGroup):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        tags = await _catalog(client)
        if body.tag_id not in tags:
            raise HTTPException(404, detail={"message": "Paperless tag not found."})
        return _group(_register(db, body.tag_id), tags)
    finally:
        db.close()
        await client.aclose()


@router.get("/{tag_id}")
async def group_detail(request: Request, tag_id: int = Path(gt=0)):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=60.0)
    try:
        rows = _rows(db)
        row = next((item for item in rows if item["tag_id"] == tag_id), None)
        if row is None:
            raise HTTPException(404, detail={"message": "Document group not found."})
        tags = await _catalog(client)
        group = _group(row, tags)
        if tag_id not in tags:
            return {**group, "documents": None, "subgroups": [], "writes_enabled": False}
        members = _descendants(tag_id, tags)
        raw = []
        member_ids = sorted(members)
        for start in range(0, len(member_ids), 100):
            raw.extend(await client.list_documents_by_tag_ids(member_ids[start : start + 100]))
        documents_by_id = {item["id"]: _document(item, tag_id, members) for item in raw}
        documents = [item for item in documents_by_id.values() if item["matching_tag_ids"]]
        correspondents = await client.list_correspondents()
        names = {
            item["id"]: item.get("name")
            for item in correspondents
            if isinstance(item, dict) and type(item.get("id")) is int
        }
        for item in documents:
            item["correspondent_name"] = names.get(item["correspondent_id"])
            item["matching_paths"] = [_path(ident, tags) for ident in item["matching_tag_ids"]]
        documents.sort(key=lambda item: (item["created"] or "", item["id"]), reverse=True)
        subgroups = [
            _group(item, tags)
            for item in rows
            if item["tag_id"] != tag_id and item["tag_id"] in members
        ]
        return {
            **group,
            "documents": documents,
            "subgroups": subgroups,
            "writes_enabled": request.app.state.hub_settings.write_to_paperless,
        }
    finally:
        db.close()
        await client.aclose()


@router.get("/{tag_id}/matching")
async def group_matching(request: Request, tag_id: int = Path(gt=0)):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        if not any(row["tag_id"] == tag_id for row in _rows(db)):
            raise HTTPException(404, detail={"message": "Document group not found."})
        tags = await _catalog(client)
        algorithm = tags.get(tag_id, {}).get("matching_algorithm")
        if type(algorithm) is not int:
            raise HTTPException(503, detail={"message": "Paperless tag matching is unavailable."})
        return {
            "matching_algorithm": algorithm,
            "writes_enabled": request.app.state.hub_settings.write_to_paperless,
        }
    finally:
        db.close()
        await client.aclose()


@router.put("/{tag_id}/matching")
async def disable_group_matching(request: Request, body: DisableMatching, tag_id: int = Path(gt=0)):
    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(403, detail={"message": "Paperless writes are disabled."})
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        group = next((row for row in _rows(db) if row["tag_id"] == tag_id), None)
        if group is None or group["status"] != "closed":
            raise HTTPException(
                409, detail={"message": "Only a closed group can disable matching here."}
            )
        tags = await _catalog(client)
        algorithm = tags.get(tag_id, {}).get("matching_algorithm")
        if type(algorithm) is not int or algorithm != body.expected_algorithm:
            raise HTTPException(
                409, detail={"message": "Matching settings changed or are unavailable. Refresh."}
            )
        if algorithm == 0:
            return {"matching_algorithm": 0}
        try:
            updated = await client.update_tag_matching(tag_id, 0)
        except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValueError) as exc:
            raise HTTPException(
                502,
                detail={
                    "message": "Matching change was not confirmed. Check Paperless before retrying."
                },
            ) from exc
        if not isinstance(updated, dict) or updated.get("matching_algorithm") != 0:
            raise HTTPException(
                502, detail={"message": "Matching change was not confirmed. Check Paperless."}
            )
        return {"matching_algorithm": 0}
    finally:
        db.close()
        await client.aclose()


@router.put("/{tag_id}/status")
async def update_group_status(request: Request, body: GroupStatusUpdate, tag_id: int = Path(gt=0)):
    db = document_sources._database(request)
    client = document_sources.make_paperless_client(request, timeout=30.0)
    try:
        tags = await _catalog(client)
        selected = [GroupRevision(tag_id=tag_id, revision=body.revision), *body.subgroups]
        ids = [item.tag_id for item in selected]
        if len(set(ids)) != len(ids) or (body.subgroups and body.status != "closed"):
            raise HTTPException(422, detail={"message": "Invalid subgroup selection."})
        if tag_id not in tags or any(
            item.tag_id not in _descendants(tag_id, tags) for item in body.subgroups
        ):
            raise HTTPException(
                409, detail={"message": "The Paperless tag hierarchy changed. Refresh and retry."}
            )
        conn = db.connect()
        now = datetime.now(UTC).isoformat()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            for item in selected:
                current = conn.execute(
                    "SELECT status, revision FROM document_groups WHERE deployment_id = ? AND tag_id = ?",
                    (db.deployment_id, item.tag_id),
                ).fetchone()
                if current is None or current["revision"] != item.revision:
                    raise HTTPException(
                        409, detail={"message": "A group changed. Refresh and review again."}
                    )
                if current["status"] != body.status:
                    conn.execute(
                        """UPDATE document_groups SET status = ?, revision = revision + 1,
                           updated_at = ? WHERE deployment_id = ? AND tag_id = ?""",
                        (body.status, now, db.deployment_id, item.tag_id),
                    )
                    conn.execute(
                        "INSERT INTO document_group_events VALUES (?, ?, ?, ?, ?)",
                        (str(uuid.uuid4()), db.deployment_id, item.tag_id, body.status, now),
                    )
        return {"status": body.status}
    finally:
        db.close()
        await client.aclose()
