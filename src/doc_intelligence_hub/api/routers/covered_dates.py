"""Covered-period extraction and advisory review endpoints."""

from __future__ import annotations

import logging
from datetime import date
from typing import Any

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator

from doc_intelligence_hub.api.routers import (
    load_statement_config_from_request,
    make_paperless_client,
    raise_api_error,
)
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError
from doc_intelligence_hub.modules.document_sources.covered_dates import (
    CoveredDateResult,
    extract_covered_dates,
)
from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
    CoveredDatesStore,
    LeaseLostError,
    analysis_lease,
    source_revision,
)
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)

router = APIRouter(prefix="/api/covered-date-evidence", tags=["covered-date-evidence"])
logger = logging.getLogger(__name__)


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


class AnalysisFailure(BaseModel):
    document_id: int
    code: str
    message: str


class AnalysisBatchResult(BaseModel):
    results: list[CoveredDateResult]
    failures: list[AnalysisFailure]
    retry_document_ids: list[int]
    complete: bool


class SeriesEvidenceSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")
    document_ids: list[int] = Field(min_length=1, max_length=50)

    @model_validator(mode="after")
    def valid_ids(self) -> SeriesEvidenceSelection:
        if any(type(item) is not int or item <= 0 for item in self.document_ids):
            raise ValueError("document IDs must be positive integers")
        if len(set(self.document_ids)) != len(self.document_ids):
            raise ValueError("document IDs must be unique")
        return self


def _store(request: Request) -> CoveredDatesStore:
    config = load_statement_config_from_request(request)
    url = request.app.state.hub_settings.paperless_url or config.source.paperless_url
    if not url:
        raise_api_error(503, "paperless_not_configured", "Paperless is not configured.")
    return CoveredDatesStore(config.runtime.database_path, paperless_deployment_identity(url))


def _validate_series_selection(
    request: Request, store: CoveredDatesStore, series_id: str, document_ids: list[int]
) -> None:
    config = load_statement_config_from_request(request)
    database = SourceDatabase(config.runtime.database_path, store.deployment_id)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Document series not found.")
        if not set(document_ids).issubset(series.document_ids):
            raise_api_error(
                409, "series_membership_changed", "Some documents are no longer members."
            )
    finally:
        database.close()


@router.post("/series/{series_id}/rescan")
async def rescan_series_evidence(
    request: Request, series_id: str, body: SeriesEvidenceSelection
) -> dict[str, Any]:
    store = _store(request)
    try:
        _validate_series_selection(request, store, series_id, body.document_ids)
        try:
            store.enqueue_series_documents(body.document_ids, force=True, series_id=series_id)
        except ValueError as exc:
            raise_api_error(409, "series_membership_changed", str(exc))
        return {"queued_document_ids": body.document_ids}
    finally:
        store.close()


@router.post("/series/{series_id}/status")
async def series_evidence_status(
    request: Request, series_id: str, body: SeriesEvidenceSelection
) -> dict[str, Any]:
    store = _store(request)
    try:
        _validate_series_selection(request, store, series_id, body.document_ids)
        return {"items": store.series_document_status(body.document_ids)}
    finally:
        store.close()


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
    lease_owner: str,
    ai_enabled: bool,
    queue_failure: bool = False,
    attempt_token: str | None = None,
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
            if queue_failure:
                store.reconcile_retry(existing, lease_owner, attempt_token)
            return existing
    store.assert_lease(lease_owner)
    result = await extract_covered_dates(
        document, definitions, content, revision, ai_enabled=ai_enabled
    )
    return store.save(
        result,
        lease_owner=lease_owner,
        queue_failure=queue_failure,
        attempt_token=attempt_token,
    )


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


@router.post("/analyze", response_model=AnalysisBatchResult)
async def analyze_covered_dates(request: Request, body: AnalysisScope) -> AnalysisBatchResult:
    if not body.document_ids:
        raise_api_error(
            422, "selection_required", "Select document IDs from the preview before analysis."
        )
    client = make_paperless_client(request, timeout=60.0)
    store = _store(request)
    try:
        has_filter = any(
            (body.correspondent_id, body.document_type, body.created_after, body.created_before)
        )
        documents, truncated = (
            await _scope_documents(client, body)
            if has_filter
            else ([{"id": item} for item in body.document_ids], False)
        )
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
        results: list[CoveredDateResult] = []
        failures: list[AnalysisFailure] = []
        retry_ids: list[int] = []
        async with analysis_lease(store) as owner:
            if owner is None:
                raise_api_error(
                    409, "analysis_running", "Covered-date analysis is already running."
                )
            for index, item in enumerate(documents):
                document_id = item["id"]
                try:
                    result = await _analyze_document(
                        client,
                        store,
                        document_id,
                        definitions,
                        scope=body,
                        document_type_id=document_type_id,
                        lease_owner=owner,
                        ai_enabled=request.app.state.hub_settings.covered_date_ai_enabled,
                    )
                except LeaseLostError:
                    for pending in documents[index:]:
                        retry_ids.append(pending["id"])
                        failures.append(
                            AnalysisFailure(
                                document_id=pending["id"],
                                code="analysis_lease_lost",
                                message="Analysis stopped; retry this document.",
                            )
                        )
                    break
                except HTTPException as exc:
                    detail = exc.detail if isinstance(exc.detail, dict) else {}
                    failures.append(
                        AnalysisFailure(
                            document_id=document_id,
                            code=detail.get("code", "document_error"),
                            message=detail.get("message", "Document analysis failed."),
                        )
                    )
                    retry_ids.append(document_id)
                    continue
                except Exception:
                    logger.exception("Covered-date analysis failed for document %s", document_id)
                    failures.append(
                        AnalysisFailure(
                            document_id=document_id,
                            code="document_error",
                            message="Document analysis failed. Check the server logs.",
                        )
                    )
                    retry_ids.append(document_id)
                    continue
                results.append(result)
                if result.ai_status in {"unavailable", "invalid"} and (
                    result.status == "error" or result.candidates
                ):
                    retry_ids.append(document_id)
        return AnalysisBatchResult(
            results=results,
            failures=failures,
            retry_document_ids=retry_ids,
            complete=not retry_ids,
        )
    finally:
        store.close()
        await client.aclose()


@router.post("/background")
async def analyze_new_covered_dates(request: Request) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=60.0)
    store = _store(request)
    try:
        async with analysis_lease(store) as owner:
            if owner is None:
                raise_api_error(
                    409, "analysis_running", "Covered-date analysis is already running."
                )
            cursor = store.get_cursor()
            if cursor is None:
                latest = await client.list_documents(ordering="-id", limit=1, include_content=False)
                cursor = latest[0]["id"] if latest else 0
                if (
                    len(latest) > 1
                    or type(cursor) is not int
                    or cursor < 0
                    or (latest and cursor == 0)
                ):
                    raise_api_error(
                        502, "invalid_document_order", "Paperless returned an invalid ID."
                    )
                store.advance_cursor(None, cursor, owner)
                return {"initialized": True, "processed": 0, "last_document_id": cursor}
            ai_enabled = request.app.state.hub_settings.covered_date_ai_enabled
            store.queue_series_backlog()
            series_pending = store.pending_series_documents()
            series_definitions = await client.list_custom_fields() if series_pending else None
            series_failures = []
            for document_id, generation, force in series_pending:
                try:
                    await _analyze_document(
                        client,
                        store,
                        document_id,
                        series_definitions or [],
                        reuse_fresh=not force,
                        lease_owner=owner,
                        ai_enabled=ai_enabled,
                        queue_failure=True,
                    )
                except LeaseLostError:
                    raise
                except (
                    HTTPException,
                    httpx.HTTPError,
                    PaperlessError,
                    CircuitOpenError,
                    TimeoutError,
                    ValidationError,
                ):
                    logger.exception(
                        "Series covered-date analysis failed for document %s", document_id
                    )
                    store.finish_series_document(
                        document_id, generation, owner, error="document_error"
                    )
                    series_failures.append(document_id)
                else:
                    store.finish_series_document(document_id, generation, owner)
            due_retries = store.list_retries(due_only=True, limit=5) if ai_enabled else []
            retry_results = []
            retry_failures = []
            retry_definitions = await client.list_custom_fields() if due_retries else None
            for retry in due_retries:
                document_id = retry["document_id"]
                token = store.reserve_attempt(document_id, owner, due_only=True)
                if token is None:
                    continue
                try:
                    result = await _analyze_document(
                        client,
                        store,
                        document_id,
                        retry_definitions or [],
                        lease_owner=owner,
                        ai_enabled=ai_enabled,
                        queue_failure=True,
                        attempt_token=token,
                    )
                    retry_results.append(result.model_dump(mode="json"))
                except LeaseLostError:
                    raise
                except Exception:
                    logger.exception("Covered-date retry failed for document %s", document_id)
                    store.record_retry_error(document_id, owner, token)
                    retry_failures.append({"document_id": document_id, "code": "document_error"})
            documents = await client.list_documents(id_after=cursor + 1, ordering="id", limit=20)
            previous_id = cursor
            if len(documents) > 20:
                raise_api_error(
                    502, "invalid_document_order", "Paperless returned too many documents."
                )
            for item in documents:
                document_id = item.get("id")
                if type(document_id) is not int or document_id <= previous_id:
                    raise_api_error(
                        502,
                        "invalid_document_order",
                        "Paperless returned an invalid document order.",
                    )
                previous_id = document_id
            definitions = (
                retry_definitions
                if retry_definitions is not None
                else (await client.list_custom_fields() if documents else [])
            )
            results = []
            new_failures = []
            retry_deferred = []
            for item in documents:
                document_id = item["id"]
                if store.get_retry(document_id) is not None:
                    retry_deferred.append(document_id)
                    store.advance_cursor(cursor, document_id, owner)
                    cursor = document_id
                    continue
                token = (
                    store.reserve_attempt(document_id, owner, due_only=False)
                    if ai_enabled
                    else None
                )
                try:
                    result = await _analyze_document(
                        client,
                        store,
                        document_id,
                        definitions,
                        reuse_fresh=True,
                        lease_owner=owner,
                        ai_enabled=ai_enabled,
                        queue_failure=True,
                        attempt_token=token,
                    )
                    results.append(result)
                except LeaseLostError:
                    raise
                except Exception:
                    if token is None:
                        raise
                    logger.exception("Covered-date analysis failed for document %s", document_id)
                    store.record_retry_error(document_id, owner, token)
                    new_failures.append({"document_id": document_id, "code": "document_error"})
                store.advance_cursor(cursor, document_id, owner)
                cursor = document_id
            return {
                "initialized": False,
                "processed": len(results),
                "last_document_id": cursor,
                "results": [result.model_dump(mode="json") for result in results],
                "retry_processed": len(due_retries),
                "retry_results": retry_results,
                "retry_failures": retry_failures,
                "new_failures": new_failures,
                "retry_deferred": retry_deferred,
                "series_processed": len(series_pending),
                "series_failures": series_failures,
            }
    except LeaseLostError:
        raise_api_error(409, "analysis_lease_lost", "Analysis stopped; retry the run.")
    finally:
        store.close()
        await client.aclose()


@router.get("/retries")
async def list_covered_date_retries(
    request: Request, offset: int = Query(default=0, ge=0)
) -> dict[str, Any]:
    store = _store(request)
    try:
        retries = store.list_retries(limit=101, offset=offset)
        truncated = len(retries) > 100
        return {
            "retries": retries[:100],
            "truncated": truncated,
            "next_offset": offset + 100 if truncated else None,
        }
    finally:
        store.close()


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
                "background_retry": store.get_retry(document_id),
            }
        finally:
            await client.aclose()
    finally:
        store.close()
