"""Covered-period extraction and advisory review endpoints."""

from __future__ import annotations

import asyncio
from datetime import date
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field, model_validator

from doc_intelligence_hub.api.routers import (
    load_statement_config_from_request,
    make_paperless_client,
    raise_api_error,
)
from doc_intelligence_hub.modules.document_sources.covered_dates import (
    CoveredDateResult,
    extract_covered_dates,
)
from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
    CoveredDatesStore,
    source_revision,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)

router = APIRouter(prefix="/api/covered-date-evidence", tags=["covered-date-evidence"])
_background_lock = asyncio.Lock()


class AnalysisScope(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document_ids: list[int] = Field(default_factory=list, max_length=50)
    correspondent_id: int | None = Field(default=None, gt=0)
    document_type: str | None = Field(default=None, min_length=1, max_length=200)
    created_after: date | None = None
    created_before: date | None = None

    @model_validator(mode="after")
    def valid_scope(self) -> AnalysisScope:
        if not (
            self.document_ids
            or self.correspondent_id
            or self.document_type
            or self.created_after
            or self.created_before
        ):
            raise ValueError("specify document IDs or at least one filter")
        if any(type(item) is not int or item <= 0 for item in self.document_ids):
            raise ValueError("document IDs must be positive")
        if len(set(self.document_ids)) != len(self.document_ids):
            raise ValueError("document IDs must be unique")
        if self.created_after and self.created_before and self.created_after > self.created_before:
            raise ValueError("created_after must not be after created_before")
        return self


def _store(request: Request) -> CoveredDatesStore:
    config = load_statement_config_from_request(request)
    url = request.app.state.hub_settings.paperless_url or config.source.paperless_url
    if not url:
        raise_api_error(503, "paperless_not_configured", "Paperless is not configured.")
    return CoveredDatesStore(config.runtime.database_path, paperless_deployment_identity(url))


async def _scope_documents(client: Any, scope: AnalysisScope) -> tuple[list[dict], bool]:
    has_filter = any(
        (scope.correspondent_id, scope.document_type, scope.created_after, scope.created_before)
    )
    if has_filter:
        params: dict[str, Any] = {}
        if scope.correspondent_id:
            params["correspondent__id"] = scope.correspondent_id
        if scope.document_type:
            types = await client.list_document_types()
            matches = [
                item
                for item in types
                if str(item.get("name", "")).casefold() == scope.document_type.casefold()
            ]
            if len(matches) != 1:
                raise_api_error(
                    400,
                    "document_type_not_found",
                    "The document type is unavailable or ambiguous. Choose another filter.",
                )
            params["document_type__id"] = matches[0]["id"]
        if scope.created_after:
            params["created__date__gte"] = scope.created_after.isoformat()
        if scope.created_before:
            params["created__date__lte"] = scope.created_before.isoformat()
        if scope.document_ids:
            params["id__in"] = ",".join(str(item) for item in scope.document_ids)
        page = await client.list_document_page(page_size=51, scope_params=params, ordering="-id")
        return list(page.results[:50]), page.next_cursor is not None or len(page.results) > 50
    return [await client.get_document(item) for item in scope.document_ids], False


async def _analyze_document(
    client: Any,
    store: CoveredDatesStore,
    document_id: int,
    definitions: list[dict],
    *,
    scope: AnalysisScope | None = None,
    document_type_id: int | None = None,
    reuse_fresh: bool = False,
) -> CoveredDateResult:
    document = await client.get_document(document_id)
    if document.get("id") != document_id:
        raise_api_error(
            502, "document_identity_mismatch", "Paperless returned a different document."
        )
    if scope is not None:
        raw_date = document.get("created_date") or document.get("created")
        try:
            created = date.fromisoformat(raw_date[:10]) if isinstance(raw_date, str) else None
        except ValueError:
            created = None
        outside = (
            (
                scope.correspondent_id is not None
                and document.get("correspondent") != scope.correspondent_id
            )
            or (
                scope.document_type is not None
                and document.get("document_type") != document_type_id
            )
            or (
                scope.created_after is not None
                and (created is None or created < scope.created_after)
            )
            or (
                scope.created_before is not None
                and (created is None or created > scope.created_before)
            )
        )
        if outside:
            raise_api_error(409, "scope_changed", "Some selected documents are no longer in scope.")
    content = document.get("content")
    if content is None:
        content = await client.get_document_content(document_id)
        document["content"] = content
    if not isinstance(content, str):
        raise_api_error(502, "document_content_unavailable", "Document OCR is unavailable.")
    revision = source_revision(document, definitions)
    if reuse_fresh:
        existing = store.get(document_id)
        if existing and existing.source_revision == revision:
            return existing
    result = await extract_covered_dates(document, definitions, content, revision)
    return store.save(result)


@router.post("/preview")
async def preview_covered_dates(request: Request, body: AnalysisScope) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=60.0)
    try:
        documents, truncated = await _scope_documents(client, body)
        return {
            "documents": [
                {"id": item["id"], "title": item.get("title"), "created": item.get("created")}
                for item in documents
            ],
            "truncated": truncated,
        }
    finally:
        await client.aclose()


@router.post("/analyze", response_model=list[CoveredDateResult])
async def analyze_covered_dates(request: Request, body: AnalysisScope) -> list[CoveredDateResult]:
    if not body.document_ids:
        raise_api_error(
            422, "selection_required", "Select document IDs from the preview before analysis."
        )
    client = make_paperless_client(request, timeout=60.0)
    store = _store(request)
    try:
        documents, truncated = await _scope_documents(client, body)
        if truncated:
            raise_api_error(409, "scope_too_large", "Narrow the selection to at most 50 documents.")
        if body.document_ids and set(body.document_ids) != {item["id"] for item in documents}:
            raise_api_error(409, "scope_changed", "Some selected documents are no longer in scope.")
        definitions = await client.list_custom_fields()
        document_type_id = None
        if body.document_type:
            types = [
                item
                for item in await client.list_document_types()
                if str(item.get("name", "")).casefold() == body.document_type.casefold()
            ]
            if len(types) != 1:
                raise_api_error(409, "scope_changed", "The selected document type has changed.")
            document_type_id = types[0]["id"]
        results = []
        for item in documents:
            results.append(
                await _analyze_document(
                    client,
                    store,
                    item["id"],
                    definitions,
                    scope=body,
                    document_type_id=document_type_id,
                )
            )
        return results
    finally:
        store.close()
        await client.aclose()


@router.post("/background")
async def analyze_new_covered_dates(request: Request) -> dict[str, Any]:
    if _background_lock.locked():
        raise_api_error(
            409, "analysis_running", "Covered-date background analysis is already running."
        )
    async with _background_lock:
        client = make_paperless_client(request, timeout=60.0)
        store = _store(request)
        try:
            cursor = store.get_cursor()
            if cursor is None:
                latest = await client.list_documents(ordering="-id", limit=1)
                cursor = latest[0]["id"] if latest else 0
                store.set_cursor(cursor)
                return {"initialized": True, "processed": 0, "last_document_id": cursor}
            documents = await client.list_documents(id_after=cursor + 1, ordering="id", limit=20)
            definitions = await client.list_custom_fields() if documents else []
            results = []
            for item in documents:
                document_id = item["id"]
                if type(document_id) is not int or document_id <= cursor:
                    raise_api_error(
                        502,
                        "invalid_document_order",
                        "Paperless returned an invalid document order.",
                    )
                results.append(
                    await _analyze_document(
                        client, store, document_id, definitions, reuse_fresh=True
                    )
                )
                store.set_cursor(document_id)
                cursor = document_id
            return {
                "initialized": False,
                "processed": len(results),
                "last_document_id": cursor,
                "results": [result.model_dump(mode="json") for result in results],
            }
        finally:
            store.close()
            await client.aclose()


@router.get("/{document_id}")
async def get_covered_date_evidence(request: Request, document_id: int) -> dict[str, Any] | None:
    store = _store(request)
    try:
        result = store.get(document_id)
        if result is None:
            return None
        client = make_paperless_client(request, timeout=60.0)
        try:
            document = await client.get_document(document_id)
            if document.get("content") is None:
                document["content"] = await client.get_document_content(document_id)
            definitions = await client.list_custom_fields()
            return {
                **result.model_dump(mode="json"),
                "stale": source_revision(document, definitions) != result.source_revision,
            }
        finally:
            await client.aclose()
    finally:
        store.close()
