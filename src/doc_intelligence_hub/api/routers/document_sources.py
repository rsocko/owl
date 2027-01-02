from __future__ import annotations

import asyncio
import base64
import hashlib
import json
import logging
import os
import sqlite3
import uuid
from datetime import UTC, date, datetime
from decimal import Decimal
from typing import Annotated, Any, Literal

import httpx
from fastapi import APIRouter, BackgroundTasks, HTTPException, Query, Request, Response
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from doc_intelligence_hub.api.routers import (
    load_statement_config_from_request,
    make_paperless_client,
    raise_api_error,
)
from doc_intelligence_hub.core.extractors.account_numbers import (
    extract_account_numbers,
    pick_masked_account_identifier,
)
from doc_intelligence_hub.core.paperless import (
    MetadataFieldKey,
    PaperlessClient,
    PaperlessMetadataResolver,
    ResolvedMetadataSchema,
    resolve_metadata_schema,
    resolve_metadata_value,
)
from doc_intelligence_hub.core.paperless.tags import tag_ancestors
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError
from doc_intelligence_hub.modules.document_sources.activity import source_activity
from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
    CoveredDatesStore,
    source_revision,
)
from doc_intelligence_hub.modules.document_sources.database import (
    CoverageAssignmentConflict,
    GuidedSetupRejected,
    SourceDatabase,
)
from doc_intelligence_hub.modules.document_sources.icons import normalize_uploaded_icon
from doc_intelligence_hub.modules.document_sources.logo_lookup import LogoLookupError, lookup_logo
from doc_intelligence_hub.modules.document_sources.models import (
    CoverageEvaluationRequest,
    CoverageGraceExtension,
    CoverageNearMatch,
    CoverageOccurrence,
    CoveragePeriodConfirmation,
    CoveragePeriodReview,
    CoverageReassignment,
    DocumentExpectationCreate,
    DocumentExpectationPolicy,
    DocumentExpectationUpdate,
    DocumentSeries,
    DocumentSeriesCreate,
    DocumentSeriesUpdate,
    DocumentSource,
    DocumentSourceUpdate,
    ExternalSignalQueueItem,
    ExternalSignalRelationship,
    ExternalSignalRelationshipUpdate,
    GuardedScheduleUpdate,
    GuidedSeriesSetup,
    NamingDraft,
    NamingRule,
    NamingRuleInput,
    NamingRuleReviewApply,
    NamingRuleReviewRequest,
    NamingRuleUpdate,
    PaperlessCorrespondentFields,
    PaperlessCorrespondentSettings,
    PaperlessCorrespondentUpdate,
    RecognitionReview,
    SeriesAnalysisDismiss,
    SeriesAssignmentGroup,
    SeriesCorrection,
    SeriesCorrectionApply,
    SeriesCoverageOccurrence,
    SeriesCoverageOccurrenceDetail,
    SeriesCoveragePeriodReview,
    SeriesDeletionRequest,
    SeriesDocumentAssignment,
    SeriesMatchResolution,
    SeriesMemberPeriod,
    SeriesMembersAdd,
    SeriesPolicyApply,
    SeriesPolicyApplyResponse,
    SeriesPolicyPreview,
    SeriesPolicyUndo,
    SeriesSetupRequest,
    SeriesSetupResult,
    SeriesSuggestionDismiss,
    SourceCandidateDismissal,
    SourceCandidateDismissRequest,
    SourceCategoryUpdate,
    SourceDocumentExclusion,
    SourceDocumentExclusionCreateRequest,
    SourceDocumentExclusionRestoreRequest,
    SourceMetadataUpdate,
    SourcePayeeSuggestionConfirm,
    SourcePayeeSuggestionDismiss,
    SourceReopenRequest,
    SourceSeriesAIRequest,
    SourceSeriesAIResult,
    SourceSeriesAnalysisDocument,
    SourceSeriesAnalysisRequest,
    SourceSeriesAnalysisResult,
    TitleAdditionOutcome,
    TitleReviewApply,
    TitleReviewPreview,
    TitleReviewSelection,
    WebsiteLookupApply,
    WebsiteLookupSettingUpdate,
)
from doc_intelligence_hub.modules.document_sources.paid_from import suggest_paid_from
from doc_intelligence_hub.modules.document_sources.payee_suggestions import payee_suggestions
from doc_intelligence_hub.modules.document_sources.recognition import review_recognition
from doc_intelligence_hub.modules.document_sources.website_lookup import (
    WebsiteLookupError,
    lookup_website,
)
from doc_intelligence_hub.modules.statements.correspondent_ai import (
    AI_DISCLOSURE,
    EXCERPT_LENGTH,
    InvalidAIProposal,
    propose_series,
)
from doc_intelligence_hub.modules.statements.correspondent_analysis import (
    analyze_correspondent_policy,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    TITLE_VALUE_UNAVAILABLE,
    AcquisitionSource,
    AcquisitionSourceCreate,
    AcquisitionSourceUpdate,
    CandidateOverride,
    DocumentMetadataSnapshot,
    ExpectationPolicyPreview,
    PaperlessDocumentPatch,
    PolicyApplyRequest,
    PolicyApplyResponse,
    PolicyOperationResult,
    PolicyPatchOperation,
    PolicyUndoRequest,
    SelectedPolicyOperation,
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    DocumentExpectation as LegacyDocumentExpectation,
)
from doc_intelligence_hub.modules.statements.database import Database
from doc_intelligence_hub.modules.statements.models import DocumentRecord
from doc_intelligence_hub.modules.statements.paperless import build_document_records
from doc_intelligence_hub.modules.statements.payee_review import (
    PayeeReviewAction,
    PayeeReviewService,
)
from doc_intelligence_hub.modules.statements.policy_corrections import (
    apply_policy_operations,
    undo_policy_operation,
)
from doc_intelligence_hub.modules.statements.policy_evaluation import (
    evaluate_expectation_policy,
    evaluate_expectation_titles,
    policy_operation_id,
    resolved_title,
    title_custom_values,
    title_resolution,
    title_tag_matches,
)
from doc_intelligence_hub.modules.statements.utils import normalize_title

router = APIRouter(prefix="/api", tags=["document-sources"])
logger = logging.getLogger(__name__)


def _paperless_correspondent_fields(
    data: dict, correspondent_id: int
) -> PaperlessCorrespondentFields:
    if data.get("id") != correspondent_id or isinstance(data.get("id"), bool):
        raise ValueError("Paperless returned an invalid correspondent.")
    return PaperlessCorrespondentFields.model_validate(
        {key: data.get(key) for key in ("name", "match", "matching_algorithm", "is_insensitive")}
    )


def _paperless_correspondent_revision(fields: PaperlessCorrespondentFields) -> str:
    serialized = json.dumps(
        fields.model_dump(), sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )
    return hashlib.sha256(serialized.encode("utf-8")).hexdigest()


def _paperless_settings(
    fields: PaperlessCorrespondentFields, writes_enabled: bool
) -> PaperlessCorrespondentSettings:
    return PaperlessCorrespondentSettings(
        **fields.model_dump(),
        revision=_paperless_correspondent_revision(fields),
        writes_enabled=writes_enabled,
    )


class _SourceEvidenceRecord(DocumentRecord):
    document_amount: str | None = None
    document_currency: str | None = None


async def _source_documents(
    client: PaperlessClient,
    correspondent_id: int,
    *,
    selected_ids: set[int] | None = None,
    recent_limit: int | None = None,
    include_ocr: bool = True,
) -> list[_SourceEvidenceRecord]:
    correspondents, tags, document_types = await client.fetch_all_metadata()
    if include_ocr:
        raw_documents = await client.list_documents(correspondent_id=correspondent_id)
    else:
        raw_documents = await client.list_documents(
            correspondent_id=correspondent_id, include_content=False
        )
    raw_documents = [
        item for item in raw_documents if item.get("correspondent") == correspondent_id
    ]
    if selected_ids is not None:
        if not selected_ids.issubset({item["id"] for item in raw_documents}):
            raise_api_error(
                409,
                "source_membership_conflict",
                "Some selected documents are unavailable or no longer belong to this source.",
            )
        raw_documents = [item for item in raw_documents if item["id"] in selected_ids]
    definitions = await client.list_custom_fields()
    schema = resolve_metadata_schema(
        definitions, (MetadataFieldKey.ACCOUNT_IDENTIFIER, MetadataFieldKey.DOCUMENT_AMOUNT)
    )
    if recent_limit is not None:
        records = build_document_records(
            raw_documents, correspondents, tags, document_types, metadata_schema=schema
        )
        recent_ids = {
            document.id
            for document in sorted(
                records, key=lambda document: (document.created, document.id), reverse=True
            )[:recent_limit]
        }
        raw_documents = [item for item in raw_documents if item["id"] in recent_ids]
    records = (
        await _records_with_accounts(
            client, raw_documents, correspondents, tags, document_types, schema
        )
        if include_ocr
        else build_document_records(
            raw_documents, correspondents, tags, document_types, metadata_schema=schema
        )
    )
    raw_by_id = {item["id"]: item for item in raw_documents}
    currency_fields = {
        field["id"]: field
        for field in definitions
        if isinstance(field, dict)
        and isinstance(field.get("id"), int)
        and str(field.get("name") or "").strip().casefold().replace("_", " ")
        in {"currency", "currency code"}
    }
    enriched = []
    for record in records:
        fields = raw_by_id[record.id].get("custom_fields")
        if not isinstance(fields, list):
            enriched.append(_SourceEvidenceRecord(**record.model_dump()))
            continue
        valid_fields = [item for item in fields if isinstance(item, dict)]
        amount = resolve_metadata_value(MetadataFieldKey.DOCUMENT_AMOUNT, valid_fields, schema)
        amount_value = (
            str(amount.value)
            if isinstance(amount.value, Decimal)
            and amount.value.is_finite()
            and not amount.validation_error
            and not amount.conflict
            else None
        )
        currency = None
        for field in valid_fields:
            field_id = field.get("field")
            definition = currency_fields.get(field_id) if isinstance(field_id, int) else None
            value = field.get("value")
            if definition is None or value is None:
                continue
            if definition.get("data_type") == "select":
                extra = definition.get("extra_data")
                options = extra.get("select_options", []) if isinstance(extra, dict) else []
                if not isinstance(options, list):
                    options = []
                value = next(
                    (
                        option.get("label")
                        for option in options
                        if isinstance(option, dict) and str(option.get("id")) == str(value)
                    ),
                    value,
                )
            currency = str(value).strip() if value is not None else None
            break
        enriched.append(
            _SourceEvidenceRecord(
                **record.model_dump(),
                document_amount=amount_value,
                document_currency=currency or None,
            )
        )
    return enriched


async def _records_with_accounts(
    client: PaperlessClient,
    raw_documents: list[dict],
    correspondents: dict[int, str],
    tags: dict[int, str],
    document_types: dict[int, str],
    schema: ResolvedMetadataSchema,
) -> list[DocumentRecord]:
    documents = build_document_records(
        raw_documents, correspondents, tags, document_types, metadata_schema=schema
    )
    raw_by_id = {item["id"]: item for item in raw_documents}
    account_patterns = {
        "bank_account",
        "payment_card",
        "payment_card_ending",
        "service_account",
        "account_last4",
        "account_number_full",
        "ending_in",
        "masked_number",
    }

    async def enrich(document: DocumentRecord) -> DocumentRecord:
        if document.account_identifier:
            return document
        raw = raw_by_id[document.id]
        content = raw.get("content")
        async with semaphore:
            if content is None:
                content = await client.get_document_content(document.id)
            matches = [
                match
                for match in await run_in_threadpool(extract_account_numbers, content)
                if match["pattern"] in account_patterns
            ]
        # A full number and its masked form can agree; different suffixes cannot.
        identifiers = {
            identifier
            for match in matches
            if (identifier := pick_masked_account_identifier([match]))
        }
        if len(identifiers) == 1:
            return document.model_copy(
                update={
                    "account_identifier": next(iter(identifiers)),
                    "account_identifier_source": "extracted",
                }
            )
        return document

    semaphore = asyncio.Semaphore(8)
    return list(await asyncio.gather(*(enrich(document) for document in documents)))


def _document_evidence(document: _SourceEvidenceRecord) -> SourceSeriesAnalysisDocument:
    return SourceSeriesAnalysisDocument(
        id=document.id,
        title=document.title,
        created=document.created,
        document_type=document.document_type,
        tags=document.tags,
        account_identifier_display=document.account_identifier,
        account_identifier_source=document.account_identifier_source,
        document_amount=document.document_amount,
        document_currency=document.document_currency,
    )


@router.get(
    "/sources/{correspondent_id}/documents",
    response_model=list[SourceSeriesAnalysisDocument],
)
async def list_source_documents(
    request: Request, correspondent_id: int, include_ocr: bool = True
) -> list[SourceSeriesAnalysisDocument]:
    request.state.source_documents_mode = "full" if include_ocr else "metadata"
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return [
            _document_evidence(document)
            for document in await _source_documents(
                client, correspondent_id, include_ocr=include_ocr
            )
        ]
    finally:
        database.close()
        await client.aclose()


@router.get("/sources/{correspondent_id}/document-dates")
async def list_source_document_dates(request: Request, correspondent_id: int) -> list[dict]:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        documents = await client.list_documents(
            correspondent_id=correspondent_id, include_content=False
        )
        return [
            {"id": item["id"], "created": item.get("created")}
            for item in documents
            if item.get("correspondent") == correspondent_id
        ]
    finally:
        database.close()
        await client.aclose()


@router.get("/sources/{correspondent_id}/activity")
async def get_source_activity(request: Request, correspondent_id: int) -> dict:
    from doc_intelligence_hub.modules.action_queue.database import get_session

    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        documents = await client.list_documents(
            correspondent_id=correspondent_id, include_content=False
        )
        ids = {item["id"] for item in documents if item.get("correspondent") == correspondent_id}
        with get_session() as session:
            return source_activity(session, ids)
    finally:
        database.close()
        await client.aclose()


def _database(request: Request) -> SourceDatabase:
    config = load_statement_config_from_request(request)
    settings = request.app.state.hub_settings
    paperless_url = settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        raise_api_error(
            503,
            "paperless_not_configured",
            "A Paperless deployment URL is required for document sources.",
        )
    return SourceDatabase(
        config.runtime.database_path,
        paperless_deployment_identity(paperless_url),
    )


def _legacy_database(request: Request) -> tuple[Database, str]:
    config = load_statement_config_from_request(request)
    settings = request.app.state.hub_settings
    paperless_url = settings.paperless_url or config.source.paperless_url
    if not paperless_url:
        raise_api_error(
            503,
            "paperless_not_configured",
            "A Paperless deployment URL is required for document sources.",
        )
    return Database(config.runtime.database_path), paperless_deployment_identity(paperless_url)


def _domain_error(exc: KeyError | ValueError) -> None:
    code = exc.args[0] if isinstance(exc, KeyError) and exc.args else "policy_conflict"
    if isinstance(exc, KeyError):
        raise_api_error(404, str(code), str(code).replace("_", " "))
    raise_api_error(409, "policy_conflict", str(exc))


@router.post("/sources/sync")
async def sync_document_sources(request: Request) -> dict[str, int]:
    client = make_paperless_client(request, timeout=30.0)
    database = _database(request)
    try:
        return database.sync_sources(await client.list_correspondents())
    finally:
        database.close()
        await client.aclose()


@router.get("/sources", response_model=list[DocumentSource])
def list_document_sources(
    request: Request,
    review_state: Literal["needs_review", "resolved"] | None = None,
    disposition: str | None = None,
    search: str | None = Query(default=None, max_length=200),
) -> list[DocumentSource]:
    database = _database(request)
    try:
        return database.list_sources(
            review_state=review_state,
            disposition=disposition,
            search=search,
        )
    finally:
        database.close()


@router.get("/sources/{correspondent_id}", response_model=DocumentSource)
async def get_document_source(request: Request, correspondent_id: int) -> DocumentSource:
    database = _database(request)
    try:
        source = database.get_source(correspondent_id)
        if source is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return source
    finally:
        database.close()


@router.put("/sources/{correspondent_id}/custom-icon", response_model=DocumentSource)
async def upload_correspondent_icon(
    request: Request, correspondent_id: int, expected_updated_at: datetime
) -> DocumentSource:
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 1024 * 1024:
            raise_api_error(413, "icon_too_large", "Choose an image no larger than 1 MB.")
        data.extend(chunk)
    try:
        image = normalize_uploaded_icon(bytes(data))
    except ValueError as exc:
        raise_api_error(422, "invalid_icon", str(exc))
    database = _database(request)
    try:
        try:
            return database.save_custom_icon(correspondent_id, expected_updated_at, image)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/sources/{correspondent_id}/custom-icon")
async def get_correspondent_icon(request: Request, correspondent_id: int) -> Response:
    database = _database(request)
    try:
        image = database.get_custom_icon(correspondent_id)
        if image is None:
            raise_api_error(404, "custom_icon_not_found", "No uploaded icon is available.")
        return Response(
            image,
            media_type="image/png",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )
    finally:
        database.close()


async def _load_paperless_correspondent(
    client: PaperlessClient, correspondent_id: int
) -> PaperlessCorrespondentFields:
    try:
        return _paperless_correspondent_fields(
            await client.get_correspondent(correspondent_id), correspondent_id
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code in {403, 404}:
            raise_api_error(
                exc.response.status_code,
                "paperless_correspondent_unavailable",
                "Paperless denied access or the correspondent was not found.",
            )
        raise_api_error(
            502,
            "paperless_correspondent_unavailable",
            "Paperless could not load correspondent settings.",
        )
    except (httpx.HTTPError, CircuitOpenError, PaperlessError, ValueError):
        raise_api_error(
            502,
            "paperless_correspondent_unavailable",
            "Paperless could not load correspondent settings.",
        )


@router.get(
    "/sources/{correspondent_id}/paperless-settings", response_model=PaperlessCorrespondentSettings
)
async def get_paperless_correspondent_settings(
    request: Request, correspondent_id: int
) -> PaperlessCorrespondentSettings:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
    finally:
        database.close()
    client = make_paperless_client(request, timeout=20.0)
    try:
        fields = await _load_paperless_correspondent(client, correspondent_id)
        return _paperless_settings(fields, request.app.state.hub_settings.write_to_paperless)
    finally:
        await client.aclose()


@router.put(
    "/sources/{correspondent_id}/paperless-settings", response_model=PaperlessCorrespondentSettings
)
async def update_paperless_correspondent_settings(
    request: Request, correspondent_id: int, body: PaperlessCorrespondentUpdate
) -> PaperlessCorrespondentSettings:
    if not request.app.state.hub_settings.write_to_paperless:
        raise_api_error(403, "paperless_writes_disabled", "Paperless writes are disabled in OWL.")
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        client = make_paperless_client(request, timeout=20.0)
        try:
            before = await _load_paperless_correspondent(client, correspondent_id)
            if _paperless_correspondent_revision(before) != body.expected_revision:
                raise_api_error(
                    409,
                    "paperless_correspondent_changed",
                    "Paperless settings changed; reload them before saving.",
                )
            desired = PaperlessCorrespondentFields.model_validate(
                body.model_dump(exclude={"expected_revision"})
            )
            changes = {
                key: value
                for key, value in desired.model_dump().items()
                if getattr(before, key) != value
            }
            if not changes:
                return _paperless_settings(before, True)
            try:
                result = _paperless_correspondent_fields(
                    await client.update_correspondent(correspondent_id, changes), correspondent_id
                )
                if result != desired:
                    raise ValueError("Paperless returned different settings.")
            except httpx.HTTPStatusError as exc:
                if 400 <= exc.response.status_code < 500:
                    raise_api_error(
                        exc.response.status_code,
                        "paperless_correspondent_rejected",
                        "Paperless rejected the settings update.",
                    )
                raise_api_error(
                    502,
                    "paperless_write_unconfirmed",
                    "Paperless may have saved the settings. Reload Paperless before trying again.",
                )
            except (httpx.HTTPError, CircuitOpenError, PaperlessError, ValueError):
                raise_api_error(
                    502,
                    "paperless_write_unconfirmed",
                    "Paperless may have saved the settings. Reload Paperless before trying again.",
                )
            try:
                database.update_source_name_from_paperless(correspondent_id, result.name)
            except sqlite3.Error:
                raise_api_error(
                    502,
                    "paperless_saved_local_sync_failed",
                    "Paperless saved the settings, but OWL could not refresh the correspondent name. Sync sources before trying again.",
                )
            return _paperless_settings(result, True)
        finally:
            await client.aclose()
    finally:
        database.close()


@router.put("/sources/{correspondent_id}/disposition", response_model=DocumentSource)
async def set_source_disposition(
    request: Request, correspondent_id: int, body: DocumentSourceUpdate
) -> DocumentSource:
    database = _database(request)
    try:
        try:
            return database.update_source(correspondent_id, body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.put("/sources/{correspondent_id}/category", response_model=DocumentSource)
async def set_source_category(
    request: Request, correspondent_id: int, body: SourceCategoryUpdate
) -> DocumentSource:
    database = _database(request)
    try:
        try:
            return database.update_source_category(correspondent_id, body)
        except KeyError as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.put("/sources/{correspondent_id}/metadata", response_model=DocumentSource)
async def set_source_metadata(
    request: Request, correspondent_id: int, body: SourceMetadataUpdate, background: BackgroundTasks
) -> DocumentSource:
    database = _database(request)
    try:
        try:
            source, lookup_id = database.update_source_metadata(correspondent_id, body)
            if lookup_id and body.website_url:
                background.add_task(
                    _run_website_lookup,
                    database.path,
                    database.deployment_id,
                    correspondent_id,
                    lookup_id,
                    body.website_url,
                    True,
                )
            return source
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


async def _run_website_lookup(
    path: str,
    deployment_id: str,
    correspondent_id: int,
    lookup_id: str,
    url: str,
    include_icon: bool,
) -> None:
    database = SourceDatabase(path, deployment_id)
    try:
        try:
            current = database.get_website_lookup(correspondent_id)
            source = database.get_source(correspondent_id)
            if not current or current["id"] != lookup_id or not source or source.website_url != url:
                return
            if include_icon and source.icon:
                database.finish_website_lookup(
                    correspondent_id,
                    lookup_id,
                    error="Lookup skipped because an icon is already set.",
                )
                return
            suggestion = await lookup_website(url, include_icon=include_icon)
            database.finish_website_lookup(
                correspondent_id,
                lookup_id,
                title=suggestion.title,
                category=suggestion.category,
                icon=suggestion.icon,
                warning=suggestion.warning,
            )
        except WebsiteLookupError as exc:
            database.finish_website_lookup(correspondent_id, lookup_id, error=str(exc))
        except Exception:
            logger.exception(
                "Website metadata lookup failed for correspondent %s", correspondent_id
            )
            database.finish_website_lookup(
                correspondent_id, lookup_id, error="Website lookup failed unexpectedly; retry."
            )
    finally:
        database.close()


@router.get("/sources/website-lookup/settings")
async def get_website_lookup_settings(request: Request) -> dict:
    database = _database(request)
    try:
        return {"enabled": database.website_lookup_enabled()}
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/logo-lookup")
async def search_correspondent_logo(request: Request, correspondent_id: int) -> dict:
    database = _database(request)
    try:
        source = database.get_source(correspondent_id)
        if source is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        if not source.website_url:
            raise_api_error(422, "website_required", "Save a website before searching for a logo.")
        try:
            image = await lookup_logo(source.website_url, os.getenv("OWL_LOGO_DEV_API_KEY", ""))
        except LogoLookupError as exc:
            raise_api_error(422, "logo_lookup_failed", str(exc))
        return {"image": base64.b64encode(image).decode("ascii")}
    finally:
        database.close()


@router.put("/sources/website-lookup/settings")
async def set_website_lookup_settings(request: Request, body: WebsiteLookupSettingUpdate) -> dict:
    database = _database(request)
    try:
        database.set_website_lookup_enabled(body.enabled)
        return {"enabled": body.enabled}
    finally:
        database.close()


@router.get("/sources/{correspondent_id}/website-lookup")
async def get_website_lookup(request: Request, correspondent_id: int) -> dict | None:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return database.get_website_lookup(correspondent_id)
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/website-lookup", status_code=202)
async def start_website_lookup(
    request: Request, correspondent_id: int, background: BackgroundTasks
) -> dict:
    database = _database(request)
    try:
        try:
            lookup_id, url, include_icon = database.start_website_lookup(correspondent_id)
            background.add_task(
                _run_website_lookup,
                database.path,
                database.deployment_id,
                correspondent_id,
                lookup_id,
                url,
                include_icon,
            )
            return {"id": lookup_id, "status": "pending"}
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/sources/{correspondent_id}/website-lookup/{lookup_id}/icon")
async def get_website_lookup_icon(
    request: Request, correspondent_id: int, lookup_id: str
) -> Response:
    database = _database(request)
    try:
        icon = database.get_website_lookup_icon(correspondent_id, lookup_id)
        if icon is None:
            raise_api_error(
                404, "website_icon_not_found", "No website icon suggestion is available."
            )
        return Response(
            icon,
            media_type="image/png",
            headers={"X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"},
        )
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/website-lookup/apply", response_model=DocumentSource)
async def apply_website_lookup(
    request: Request, correspondent_id: int, body: WebsiteLookupApply
) -> DocumentSource:
    database = _database(request)
    try:
        try:
            return database.apply_website_lookup(
                correspondent_id,
                body.lookup_id,
                body.expected_updated_at,
                use_category=body.use_category,
                use_icon=body.use_icon,
            )
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/reopen", response_model=DocumentSource)
async def reopen_document_source(
    request: Request, correspondent_id: int, body: SourceReopenRequest
) -> DocumentSource:
    database = _database(request)
    try:
        try:
            return database.reopen_source(correspondent_id, body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/sources/reopen-due")
async def reopen_due_sources(request: Request, as_of: Annotated[date, Query()]) -> dict[str, int]:
    database = _database(request)
    try:
        return {"reopened": database.reopen_due_waiting_sources(as_of)}
    finally:
        database.close()


@router.get("/series", response_model=list[DocumentSeries])
def list_document_series(
    request: Request, correspondent_id: int | None = None
) -> list[DocumentSeries]:
    database = _database(request)
    try:
        return database.list_series(correspondent_id)
    finally:
        database.close()


@router.get("/documents/{document_id}/series-context")
async def document_series_context(request: Request, document_id: int) -> dict:
    client = make_paperless_client(request, timeout=20.0)
    try:
        document = await client.get_document(document_id)
        correspondent_id = document.get("correspondent")
        if not isinstance(correspondent_id, int) or isinstance(correspondent_id, bool):
            return {"correspondent_id": None, "series": []}
        database = _database(request)
        try:
            return {
                "correspondent_id": correspondent_id,
                "series": database.list_series(correspondent_id),
            }
        finally:
            database.close()
    finally:
        await client.aclose()


@router.get("/documents/{document_id}/series-suggestions")
async def document_series_suggestions(
    request: Request,
    document_id: int,
    include_alternatives: bool = False,
    include_decision: bool = False,
) -> dict:
    client = make_paperless_client(request, timeout=60.0)
    database = _database(request)
    try:
        current = await client.get_document(document_id)
        correspondent_id = current.get("correspondent")
        series_list: list[DocumentSeries] = []
        current_member = False

        def finish(candidates: list[dict], fingerprints: list[str], limited: bool) -> dict:
            snapshot = {
                "matcher_version": 1,
                "document": document_id,
                "modified": current.get("modified"),
                "correspondent": correspondent_id,
                "series": sorted(
                    (series.id, series.membership_revision, series.updated_at.isoformat())
                    for series in series_list
                ),
                "matches": sorted(fingerprints),
                "limited": limited,
            }
            fingerprint = hashlib.sha256(
                json.dumps(snapshot, sort_keys=True).encode("utf-8")
            ).hexdigest()
            not_series = (
                not current_member
                and database.series_relevance_fingerprint(document_id) == fingerprint
            )
            result = {"candidates": [] if not_series else candidates, "limited": limited}
            if include_decision:
                result.update(
                    decision_fingerprint=fingerprint,
                    not_series=not_series,
                    current_member=current_member,
                )
            return result

        if not isinstance(correspondent_id, int) or isinstance(correspondent_id, bool):
            return finish([], [], False)
        series_list = database.list_series(correspondent_id)
        current_member = any(document_id in series.document_ids for series in series_list)
        if not include_alternatives and current_member:
            return finish([], [], False)
        sampled_series = [
            series
            for series in series_list
            if series.document_ids and document_id not in series.document_ids
        ]
        limited = len(sampled_series) > 20
        sampled_series = sampled_series[:20]
        if not sampled_series:
            return finish([], [], limited)
        semaphore = asyncio.Semaphore(4)

        async def sample(series: DocumentSeries) -> tuple[DocumentSeries, list[dict], bool]:
            ids = series.document_ids[-200:]
            async with semaphore:
                page = await client.list_document_page(
                    page_size=4,
                    ordering="-created,-id",
                    scope_params={"id__in": ",".join(str(item) for item in ids)},
                )
            items = [item for item in page.results if item.get("correspondent") == correspondent_id]
            return series, items, len(items) < len(series.document_ids)

        samples = await asyncio.gather(*(sample(series) for series in sampled_series))
        limited = limited or any(incomplete for _, _, incomplete in samples)
        raw_by_id = {int(current["id"]): current}
        for _, items, _ in samples:
            raw_by_id.update({int(item["id"]): item for item in items})
        schema = await PaperlessMetadataResolver(client).resolve(
            (MetadataFieldKey.ACCOUNT_IDENTIFIER, MetadataFieldKey.INVOICE_NUMBER)
        )
        records = await _records_with_accounts(client, list(raw_by_id.values()), {}, {}, {}, schema)
        by_id = {record.id: record for record in records}
        target = by_id[document_id]

        def invoice_number(item: dict) -> str | None:
            fields = item.get("custom_fields")
            if not isinstance(fields, list):
                return None
            value = resolve_metadata_value(MetadataFieldKey.INVOICE_NUMBER, fields, schema).value
            return (
                str(value).strip().casefold() if value is not None and str(value).strip() else None
            )

        target_invoice = invoice_number(current)
        dismissed = database.dismissed_series_suggestions(document_id)
        candidates = []
        fingerprints = []
        for series, items, _ in samples:
            for item in items:
                evidence = by_id[int(item["id"])]
                if (
                    target.document_type_id is not None
                    and evidence.document_type_id is not None
                    and target.document_type_id != evidence.document_type_id
                ):
                    continue
                if target.account_identifier and evidence.account_identifier:
                    if target.account_identifier != evidence.account_identifier:
                        continue
                    reasons = ["Matching masked account identifier"]
                else:
                    evidence_invoice = invoice_number(item)
                    if target_invoice and target_invoice == evidence_invoice:
                        reasons = ["Matching invoice number"]
                    else:
                        title = normalize_title(target.title)
                        if (
                            not title
                            or title != normalize_title(evidence.title)
                            or target.document_type_id is None
                            or target.document_type_id != evidence.document_type_id
                        ):
                            continue
                        reasons = ["Same document type and title pattern"]
                fingerprint_data = {
                    "document": document_id,
                    "modified": current.get("modified"),
                    "title": target.title,
                    "type": target.document_type_id,
                    "date": target.created.isoformat(),
                    "account": target.account_identifier,
                    "series": series.id,
                    "revision": series.membership_revision,
                    "evidence": evidence.id,
                    "evidence_modified": item.get("modified"),
                    "evidence_title": evidence.title,
                    "evidence_type": evidence.document_type_id,
                    "evidence_date": evidence.created.isoformat(),
                    "evidence_account": evidence.account_identifier,
                    "invoice_match": bool(
                        target_invoice and target_invoice == invoice_number(item)
                    ),
                }
                fingerprint = hashlib.sha256(
                    json.dumps(fingerprint_data, sort_keys=True).encode("utf-8")
                ).hexdigest()
                fingerprints.append(fingerprint)
                if dismissed.get(series.id) != fingerprint:
                    candidates.append(
                        {
                            "series_id": series.id,
                            "reasons": reasons,
                            "fingerprint": fingerprint,
                            "possible_overlap": fingerprint_data["invoice_match"],
                            "evidence_document": {
                                "id": evidence.id,
                                "title": evidence.title,
                                "created": evidence.created,
                            },
                        }
                    )
                break
        return finish(candidates, fingerprints, limited)
    finally:
        database.close()
        await client.aclose()


@router.put("/documents/{document_id}/series-relevance", status_code=204)
async def mark_document_not_series(
    request: Request, document_id: int, body: SeriesSuggestionDismiss
) -> Response:
    result = await document_series_suggestions(
        request, document_id, include_alternatives=True, include_decision=True
    )
    if result["current_member"]:
        raise_api_error(
            409, "source_membership_conflict", "Remove the confirmed series membership first."
        )
    if body.fingerprint != result["decision_fingerprint"]:
        raise_api_error(409, "series_evidence_changed", "Series evidence changed. Review it again.")
    database = _database(request)
    try:
        database.set_series_relevance_fingerprint(document_id, body.fingerprint)
        return Response(status_code=204)
    finally:
        database.close()


@router.delete("/documents/{document_id}/series-relevance", status_code=204)
async def clear_document_not_series(request: Request, document_id: int) -> Response:
    client = make_paperless_client(request, timeout=30.0)
    database = _database(request)
    try:
        await client.get_document(document_id)
        database.clear_series_relevance_fingerprint(document_id)
        return Response(status_code=204)
    finally:
        database.close()
        await client.aclose()


@router.post("/documents/{document_id}/series-suggestions/{series_id}/dismiss", status_code=204)
async def dismiss_document_series_suggestion(
    request: Request,
    document_id: int,
    series_id: str,
    body: SeriesSuggestionDismiss,
) -> Response:
    await _validate_series_suggestion(request, document_id, series_id, body.fingerprint)
    database = _database(request)
    client = make_paperless_client(request, timeout=30.0)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Document series not found.")
        document = await client.get_document(document_id)
        if document.get("correspondent") != series.source_correspondent_id:
            raise_api_error(
                409, "source_membership_conflict", "Document no longer belongs to this source."
            )
        database.dismiss_series_suggestion(document_id, series_id, body.fingerprint)
        return Response(status_code=204)
    finally:
        database.close()
        await client.aclose()


async def _validate_series_suggestion(
    request: Request, document_id: int, series_id: str, fingerprint: str
) -> None:
    result = await document_series_suggestions(request, document_id, include_alternatives=True)
    if not any(
        candidate["series_id"] == series_id and candidate["fingerprint"] == fingerprint
        for candidate in result["candidates"]
    ):
        raise_api_error(
            409,
            "series_suggestion_changed",
            "This suggestion changed. Refresh and review the current evidence.",
        )


def _naming_rule(row: sqlite3.Row) -> NamingRule:
    return NamingRule(
        id=row["id"],
        name=row["name"],
        correspondent_id=row["correspondent_id"],
        document_type_id=row["document_type_id"],
        mode=row["mode"],
        match_tag_id=row["match_tag_id"],
        match_tag_mode=row["match_tag_mode"],
        convention=json.loads(row["convention_json"]),
        created_at=row["created_at"],
        updated_at=row["updated_at"],
    )


def _naming_rule_rank(rule: NamingRule) -> int:
    if rule.mode == "manual":
        return -1
    if rule.correspondent_id is not None:
        return 4 if rule.document_type_id is not None else 3
    if rule.document_type_id is not None:
        return 2
    return 1 if rule.match_tag_id is not None else 0


@router.get("/title-rules", response_model=list[NamingRule])
def list_naming_rules(request: Request) -> list[NamingRule]:
    database = _database(request)
    try:
        rows = (
            database.connect()
            .execute(
                "SELECT * FROM document_title_rules WHERE deployment_id = ? ORDER BY name, id",
                (database.deployment_id,),
            )
            .fetchall()
        )
        return sorted(
            (_naming_rule(row) for row in rows),
            key=lambda rule: (
                -_naming_rule_rank(rule),
                rule.match_tag_id is None,
                rule.name,
                rule.id,
            ),
        )
    finally:
        database.close()


@router.get("/title-rules/metadata")
async def naming_rule_metadata(request: Request) -> dict:
    client = make_paperless_client(request, timeout=30.0)
    try:
        correspondents, tags, types = await client.fetch_all_metadata()
        return {
            "correspondents": [{"id": key, "name": value} for key, value in correspondents.items()],
            "document_types": [{"id": key, "name": value} for key, value in types.items()],
            "tags": [{"id": key, "name": value} for key, value in tags.items()],
        }
    finally:
        await client.aclose()


@router.post("/title-rules/preview")
async def preview_naming_rule(request: Request, body: NamingDraft) -> dict:
    return await _preview_naming_rule(request, body)


async def _preview_naming_rule(
    request: Request,
    body: NamingDraft,
    metadata: tuple[dict[int, str], dict[int, str], dict[int, str]] | None = None,
    manual_rule: NamingRule | None = None,
    custom_field_cache: dict[str, dict[int, dict[str, Any]]] | None = None,
) -> dict:
    database = _database(request)
    try:
        conn = database.connect()
        schedules = (
            []
            if manual_rule
            else conn.execute(
                """SELECT s.id AS series_id, s.name AS series_name, e.id AS expectation_id
               FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               JOIN source_expectations e ON e.series_id = s.id AND e.deployment_id = s.deployment_id
               WHERE s.deployment_id = ? AND m.document_id = ? AND e.status = 'confirmed'
                 AND e.expectation_mode != 'not_expected' AND e.title_convention_json IS NOT NULL""",
                (database.deployment_id, body.document_id),
            ).fetchall()
        )
        if len(schedules) > 1:
            return {
                "status": "conflict",
                "series_conflict": True,
                "reason": "Multiple series schedules have title conventions.",
            }
        if schedules:
            return {
                "status": "series",
                "series_id": schedules[0]["series_id"],
                "series_name": schedules[0]["series_name"],
                "reason": "The series convention takes precedence; review it in the series.",
            }
        rows = (
            []
            if manual_rule
            else conn.execute(
                """SELECT * FROM document_title_rules WHERE deployment_id = ?
               AND mode = 'matching'
               AND (correspondent_id IS NULL OR correspondent_id = ?)
               AND (document_type_id IS NULL OR document_type_id = ?)""",
                (database.deployment_id, body.correspondent_id, body.document_type_id),
            ).fetchall()
        )
        if not manual_rule and not rows:
            return {"status": "none"}
        if metadata is None:
            client = make_paperless_client(request, timeout=30.0)
            try:
                metadata = await client.fetch_all_metadata()
            finally:
                await client.aclose()
        if manual_rule:
            rule = manual_rule
        else:
            candidates = [_naming_rule(row) for row in rows]
            matches = []
            for candidate in candidates:
                if candidate.match_tag_id is None:
                    matches.append(candidate)
                elif candidate.match_tag_mode == "exact":
                    if candidate.match_tag_id in body.tag_ids:
                        matches.append(candidate)
                else:
                    if candidate.match_tag_id not in metadata[1] or any(
                        tag_id not in metadata[1] for tag_id in body.tag_ids
                    ):
                        return {
                            "status": "conflict",
                            "reason": "Tag hierarchy is unavailable; refresh metadata.",
                        }
                    if any(
                        candidate.match_tag_id in tag_ancestors(metadata[1], tag_id)
                        for tag_id in body.tag_ids
                    ):
                        matches.append(candidate)
            if not matches:
                return {"status": "none"}
            rank = max(_naming_rule_rank(candidate) for candidate in matches)
            matches = [candidate for candidate in matches if _naming_rule_rank(candidate) == rank]

            def implies(a: NamingRule, b: NamingRule) -> bool:
                if b.correspondent_id is not None and a.correspondent_id != b.correspondent_id:
                    return False
                if b.document_type_id is not None and a.document_type_id != b.document_type_id:
                    return False
                if b.match_tag_id is None:
                    return True
                if a.match_tag_id is None:
                    return False
                if b.match_tag_mode == "exact":
                    return a.match_tag_mode == "exact" and a.match_tag_id == b.match_tag_id
                if a.match_tag_id == b.match_tag_id:
                    return True
                return b.match_tag_id in tag_ancestors(metadata[1], a.match_tag_id)

            winners = [
                candidate
                for candidate in matches
                if not any(
                    implies(other, candidate) and not implies(candidate, other)
                    for other in matches
                    if other.id != candidate.id
                )
            ]
            if len(winners) != 1:
                return {
                    "status": "conflict",
                    "reason": "Multiple naming rules match without a clear winner.",
                    "rule_names": [candidate.name for candidate in winners],
                    "rule_ids": [candidate.id for candidate in winners],
                }
            rule = winners[0]
    finally:
        database.close()
    custom_definitions = None
    if rule.convention.custom_field_bindings:
        cache = custom_field_cache if custom_field_cache is not None else {}
        if "definitions" not in cache:
            client = make_paperless_client(request, timeout=30.0)
            try:
                cache["definitions"] = _custom_field_definitions(await client.list_custom_fields())
            finally:
                await client.aclose()
        custom_definitions = cache["definitions"]
    correspondents, tags, document_types = metadata
    tag_values, tag_choices = title_tag_matches(rule.convention, body.tag_ids, tags)
    values = {
        "correspondent": correspondents.get(body.correspondent_id, TITLE_VALUE_UNAVAILABLE)
        if body.correspondent_id
        else None,
        "document_type": document_types.get(body.document_type_id, TITLE_VALUE_UNAVAILABLE)
        if body.document_type_id
        else None,
        "document_date": body.document_date,
        **tag_values,
        **title_custom_values(rule.convention, body.custom_fields, custom_definitions),
    }
    missing = rule.convention.missing_fields(values)
    if missing:
        return {
            "status": "missing",
            "rule_id": rule.id,
            "rule_name": rule.name,
            "missing_fields": missing,
            "title_resolution": title_resolution(rule.convention, values, tag_choices),
        }
    try:
        title = rule.convention.render(values)
    except ValueError as exc:
        return {"status": "missing", "rule_id": rule.id, "rule_name": rule.name, "reason": str(exc)}
    return {"status": "suggestion", "rule_id": rule.id, "rule_name": rule.name, "title": title}


def _naming_draft(document: dict[str, Any]) -> NamingDraft:
    created = document.get("created")
    return NamingDraft(
        document_id=document["id"],
        correspondent_id=document.get("correspondent"),
        document_type_id=document.get("document_type"),
        document_date=created[:10] if isinstance(created, str) and created else None,
        tag_ids=document.get("tags") or [],
        custom_fields=document.get("custom_fields"),
    )


def _custom_field_definitions(definitions: list[dict[str, Any]]) -> dict[int, dict[str, Any]]:
    if not isinstance(definitions, list) or any(
        not isinstance(item, dict)
        or not isinstance(item.get("id"), int)
        or isinstance(item["id"], bool)
        or item["id"] <= 0
        for item in definitions
    ):
        raise ValueError("Paperless custom field definitions are unavailable or invalid")
    result = {item["id"]: item for item in definitions}
    if len(result) != len(definitions):
        raise ValueError("Paperless custom field definitions contain duplicate IDs")
    return result


def _naming_operation(
    rule: NamingRule,
    draft: NamingDraft,
    document: dict[str, Any],
    suggested: str,
    tags: dict[int, str],
    document_types: dict[int, str],
    title_context: dict | None = None,
) -> PolicyPatchOperation:
    tag_ids = sorted(draft.tag_ids)
    type_id = draft.document_type_id
    expected = DocumentMetadataSnapshot(
        title=document.get("title") or "",
        tag_ids=tag_ids,
        tag_names=[tags.get(tag_id, str(tag_id)) for tag_id in tag_ids],
        document_type_id=type_id,
        document_type_name=document_types.get(type_id) if type_id is not None else None,
    )
    return PolicyPatchOperation(
        expectation_id=f"naming:{rule.id}:{rule.updated_at}:{draft.correspondent_id}:{draft.document_date}",
        document_id=draft.document_id,
        expected=expected,
        patch=PaperlessDocumentPatch(title=suggested),
        title_context=title_context,
    )


def _get_naming_rule(database: SourceDatabase, rule_id: str) -> NamingRule:
    row = (
        database.connect()
        .execute(
            "SELECT * FROM document_title_rules WHERE deployment_id = ? AND id = ?",
            (database.deployment_id, rule_id),
        )
        .fetchone()
    )
    if row is None:
        raise_api_error(404, "title_rule_not_found", "Naming rule not found.")
    return _naming_rule(row)


@router.post("/title-rules/{rule_id}/title-review")
async def review_naming_rule(request: Request, rule_id: str, body: NamingRuleReviewRequest) -> dict:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        rule = _get_naming_rule(database, rule_id)
        metadata = await client.fetch_all_metadata()
        scope: dict[str, Any] = {}
        if rule.correspondent_id is not None:
            scope["correspondent__id"] = rule.correspondent_id
        if rule.document_type_id is not None:
            scope["document_type__id"] = rule.document_type_id
        page = await client.list_document_page(
            page_size=100, cursor=body.cursor, scope_params=scope
        )
        findings = []
        custom_field_cache: dict[str, dict[int, dict[str, Any]]] = {}
        for document in page.results:
            try:
                draft = _naming_draft(document)
                resolved = await _preview_naming_rule(
                    request,
                    draft,
                    metadata,
                    manual_rule=rule if rule.mode == "manual" else None,
                    custom_field_cache=custom_field_cache,
                )
            except (KeyError, TypeError, ValidationError):
                findings.append(
                    {
                        "document_id": document.get("id"),
                        "current_title": document.get("title") or "",
                        "status": "missing",
                        "reason": "Document metadata is invalid or unavailable.",
                    }
                )
                continue
            row = {
                "document_id": draft.document_id,
                "current_title": document.get("title") or "",
                "status": resolved["status"],
            }
            if (
                resolved["status"] == "missing"
                and resolved.get("title_resolution")
                and resolved.get("rule_id") == rule.id
            ):
                operation = _naming_operation(
                    rule,
                    draft,
                    document,
                    row["current_title"],
                    metadata[1],
                    metadata[2],
                    resolved["title_resolution"],
                )
                preview_id = policy_operation_id(operation, signing_key=client.token)
                accepted = (
                    None
                    if rule.mode == "manual"
                    else database.connect()
                    .execute(
                        """SELECT preview_id FROM document_title_rule_exceptions
                           WHERE deployment_id = ? AND rule_id = ? AND document_id = ?""",
                        (database.deployment_id, rule.id, draft.document_id),
                    )
                    .fetchone()
                )
                row.update(
                    status="accepted"
                    if accepted is not None and accepted["preview_id"] == preview_id
                    else "needs_choice",
                    preview_id=preview_id,
                    title_resolution=resolved["title_resolution"],
                )
            elif resolved["status"] != "suggestion":
                row["reason"] = resolved.get("reason") or ", ".join(
                    resolved.get("missing_fields", [])
                )
                if (
                    (resolved.get("rule_id") and resolved["rule_id"] != rule.id)
                    or (resolved.get("rule_ids") and rule.id not in resolved["rule_ids"])
                    or resolved.get("series_conflict")
                ):
                    row.update(status="overridden", reason="Another convention takes precedence.")
            elif resolved["rule_id"] != rule.id:
                row.update(status="overridden", reason=f"Uses {resolved['rule_name']} instead.")
            elif resolved["title"] == row["current_title"]:
                row["status"] = "match"
            else:
                operation = _naming_operation(
                    rule, draft, document, resolved["title"], metadata[1], metadata[2]
                )
                preview_id = policy_operation_id(operation, signing_key=client.token)
                accepted = (
                    None
                    if rule.mode == "manual"
                    else database.connect()
                    .execute(
                        """SELECT preview_id, rule_updated_at FROM document_title_rule_exceptions
                       WHERE deployment_id = ? AND rule_id = ? AND document_id = ?""",
                        (database.deployment_id, rule.id, draft.document_id),
                    )
                    .fetchone()
                )
                accepted_id = preview_id
                if accepted is not None and accepted["rule_updated_at"]:
                    prior_rule = rule.model_copy(update={"updated_at": accepted["rule_updated_at"]})
                    prior_operation = _naming_operation(
                        prior_rule, draft, document, resolved["title"], metadata[1], metadata[2]
                    )
                    accepted_id = policy_operation_id(prior_operation, signing_key=client.token)
                row.update(
                    status="accepted"
                    if accepted is not None and accepted["preview_id"] == accepted_id
                    else "ready",
                    proposed_title=resolved["title"],
                    preview_id=preview_id,
                )
            findings.append(row)
        if _get_naming_rule(database, rule_id).updated_at != rule.updated_at:
            raise_api_error(409, "title_rule_stale", "The rule changed; refresh the review.")
        return {
            "rule": rule,
            "findings": findings,
            "next_cursor": page.next_cursor,
            "total": page.total_count,
            "writes_enabled": request.app.state.hub_settings.write_to_paperless,
        }
    finally:
        database.close()
        await client.aclose()


@router.post("/title-rules/{rule_id}/title-apply")
async def apply_naming_rule_review(
    request: Request, rule_id: str, body: NamingRuleReviewApply
) -> dict:
    if len({item.document_id for item in body.selections}) != len(body.selections):
        raise_api_error(422, "duplicate_title_selection", "A document was selected more than once.")
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    results: list[dict] = []
    try:
        rule = _get_naming_rule(database, rule_id)
        if rule.updated_at != body.expected_updated_at:
            raise_api_error(409, "title_rule_stale", "The rule changed; refresh the review.")
        metadata = await client.fetch_all_metadata()
        custom_field_cache: dict[str, dict[int, dict[str, Any]]] = {}
        for item in body.selections:
            try:
                document = await client.get_document(item.document_id)
                draft = _naming_draft(document)
                resolved = await _preview_naming_rule(
                    request,
                    draft,
                    metadata,
                    manual_rule=rule if rule.mode == "manual" else None,
                    custom_field_cache=custom_field_cache,
                )
                current_rule = _get_naming_rule(database, rule_id)
                needs_choice = resolved["status"] == "missing" and resolved.get("title_resolution")
                if (
                    current_rule.updated_at != rule.updated_at
                    or (resolved["status"] != "suggestion" and not needs_choice)
                    or resolved["rule_id"] != rule_id
                ):
                    raise ValueError("The applicable rule or evidence changed.")
                if needs_choice:
                    if (
                        resolved_title(resolved["title_resolution"], item.title_choices).strip()
                        != item.title
                    ):
                        raise ValueError("The selected title or evidence changed.")
                    suggested_title = document.get("title") or ""
                else:
                    if item.title_choices:
                        raise ValueError("Unexpected title choices.")
                    suggested_title = resolved["title"]
                operation = _naming_operation(
                    rule,
                    draft,
                    document,
                    suggested_title,
                    metadata[1],
                    metadata[2],
                    resolved["title_resolution"] if needs_choice else None,
                )
                if policy_operation_id(operation, signing_key=client.token) != item.preview_id:
                    raise ValueError("The title or its evidence changed.")
                accepted = (
                    None
                    if rule.mode == "manual"
                    else database.connect()
                    .execute(
                        """SELECT preview_id FROM document_title_rule_exceptions
                       WHERE deployment_id = ? AND rule_id = ? AND document_id = ?""",
                        (database.deployment_id, rule_id, item.document_id),
                    )
                    .fetchone()
                )
                if accepted is not None and accepted["preview_id"] == item.preview_id:
                    raise ValueError("This title is already an accepted variation.")
                if item.title != operation.expected.title:
                    if not request.app.state.hub_settings.write_to_paperless:
                        results.append(
                            {
                                "document_id": item.document_id,
                                "status": "failed",
                                "message": "Paperless writes are disabled.",
                            }
                        )
                        continue
                    write_operation = operation.model_copy(
                        update={"patch": PaperlessDocumentPatch(title=item.title)}
                    )
                    signed = SelectedPolicyOperation(
                        preview_id=policy_operation_id(write_operation, signing_key=client.token),
                        operation=write_operation,
                    )
                    applied = await apply_policy_operations(
                        expectation_id=operation.expectation_id,
                        request=PolicyApplyRequest(
                            reason="Approved naming rule title review", operations=[signed]
                        ),
                        client=client,
                        tag_names=metadata[1],
                        document_type_names=metadata[2],
                        preview_signing_key=client.token,
                    )
                    if applied.results[0].status != "succeeded":
                        results.append(
                            {
                                "document_id": item.document_id,
                                "status": "failed",
                                "message": applied.results[0].message,
                            }
                        )
                        continue
                if rule.mode == "manual":
                    results.append(
                        {
                            "document_id": item.document_id,
                            "status": "succeeded",
                            "message": "One-time title applied.",
                        }
                    )
                    continue
                with database.connect() as conn:
                    if not needs_choice and item.title == resolved["title"]:
                        conn.execute(
                            "DELETE FROM document_title_rule_exceptions WHERE deployment_id = ? AND rule_id = ? AND document_id = ?",
                            (database.deployment_id, rule_id, item.document_id),
                        )
                    else:
                        future = operation.model_copy(
                            update={
                                "expected": operation.expected.model_copy(
                                    update={"title": item.title}
                                ),
                                **(
                                    {"patch": PaperlessDocumentPatch(title=item.title)}
                                    if needs_choice
                                    else {}
                                ),
                            }
                        )
                        conn.execute(
                            """INSERT OR REPLACE INTO document_title_rule_exceptions
                               (deployment_id, rule_id, document_id, preview_id) VALUES (?, ?, ?, ?)""",
                            (
                                database.deployment_id,
                                rule_id,
                                item.document_id,
                                policy_operation_id(future, signing_key=client.token),
                            ),
                        )
                results.append(
                    {
                        "document_id": item.document_id,
                        "status": "succeeded",
                        "message": "Title reviewed.",
                    }
                )
            except (
                KeyError,
                TypeError,
                ValueError,
                ValidationError,
                HTTPException,
                CircuitOpenError,
                PaperlessError,
                httpx.HTTPError,
                sqlite3.Error,
            ) as exc:
                logger.warning(
                    "Naming rule review failed for document %s: %s",
                    item.document_id,
                    type(exc).__name__,
                )
                results.append(
                    {
                        "document_id": item.document_id,
                        "status": "failed",
                        "message": "The title could not be reviewed; refresh and retry. A write may have succeeded.",
                    }
                )
        return {"results": results}
    finally:
        database.close()
        await client.aclose()


@router.delete("/title-rules/{rule_id}/title-exceptions/{document_id}", status_code=204)
async def reopen_naming_rule_exception(
    request: Request, rule_id: str, document_id: int
) -> Response:
    database = _database(request)
    try:
        _get_naming_rule(database, rule_id)
        with database.connect() as conn:
            deleted = conn.execute(
                "DELETE FROM document_title_rule_exceptions WHERE deployment_id = ? AND rule_id = ? AND document_id = ?",
                (database.deployment_id, rule_id, document_id),
            )
            if not deleted.rowcount:
                raise_api_error(404, "title_exception_not_found", "Title exception not found.")
        return Response(status_code=204)
    finally:
        database.close()


@router.post("/title-rules", response_model=NamingRule, status_code=201)
def create_naming_rule(request: Request, body: NamingRuleInput) -> NamingRule:
    database = _database(request)
    try:
        conn = database.connect()
        rule_id = uuid.uuid4().hex
        now = datetime.now(UTC).isoformat()
        try:
            with conn:
                conn.execute(
                    """INSERT INTO document_title_rules
                       (id, deployment_id, name, correspondent_id, document_type_id,
                        mode, match_tag_id, match_tag_mode, convention_json, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                    (
                        rule_id,
                        database.deployment_id,
                        body.name,
                        body.correspondent_id,
                        body.document_type_id,
                        body.mode,
                        body.match_tag_id,
                        body.match_tag_mode,
                        body.convention.model_dump_json(),
                        now,
                        now,
                    ),
                )
        except sqlite3.IntegrityError:
            raise_api_error(409, "title_rule_scope_exists", "A rule already exists for that scope.")
        return _naming_rule(
            conn.execute(
                "SELECT * FROM document_title_rules WHERE id = ? AND deployment_id = ?",
                (rule_id, database.deployment_id),
            ).fetchone()
        )
    finally:
        database.close()


@router.put("/title-rules/{rule_id}", response_model=NamingRule)
def update_naming_rule(request: Request, rule_id: str, body: NamingRuleUpdate) -> NamingRule:
    database = _database(request)
    try:
        conn = database.connect()
        now = datetime.now(UTC).isoformat()
        try:
            with conn:
                current = _get_naming_rule(database, rule_id)
                before = current.model_dump(exclude={"id", "created_at", "updated_at"})
                after = body.model_dump(exclude={"expected_updated_at"})
                before_queue = before["convention"].pop("queue_enabled")
                after_queue = after["convention"].pop("queue_enabled")
                queue_only = before_queue != after_queue and before == after
                updated = conn.execute(
                    """UPDATE document_title_rules SET name = ?, correspondent_id = ?,
                       document_type_id = ?, mode = ?, match_tag_id = ?, match_tag_mode = ?,
                       convention_json = ?, updated_at = ?
                       WHERE id = ? AND deployment_id = ? AND updated_at = ?""",
                    (
                        body.name,
                        body.correspondent_id,
                        body.document_type_id,
                        body.mode,
                        body.match_tag_id,
                        body.match_tag_mode,
                        body.convention.model_dump_json(),
                        now,
                        rule_id,
                        database.deployment_id,
                        body.expected_updated_at,
                    ),
                )
                if updated.rowcount != 1:
                    raise_api_error(
                        409, "title_rule_stale", "The rule changed or was removed; refresh."
                    )
                conn.execute(
                    """UPDATE document_title_rule_exceptions SET rule_updated_at =
                       CASE WHEN ? THEN COALESCE(rule_updated_at, ?) ELSE NULL END
                       WHERE deployment_id = ? AND rule_id = ?""",
                    (queue_only, current.updated_at, database.deployment_id, rule_id),
                )
        except sqlite3.IntegrityError:
            raise_api_error(409, "title_rule_scope_exists", "A rule already exists for that scope.")
        return _naming_rule(
            conn.execute(
                "SELECT * FROM document_title_rules WHERE id = ? AND deployment_id = ?",
                (rule_id, database.deployment_id),
            ).fetchone()
        )
    finally:
        database.close()


@router.delete("/title-rules/{rule_id}", status_code=204)
def delete_naming_rule(request: Request, rule_id: str, expected_updated_at: str) -> Response:
    database = _database(request)
    try:
        conn = database.connect()
        with conn:
            deleted = conn.execute(
                "DELETE FROM document_title_rules WHERE id = ? AND deployment_id = ? AND updated_at = ?",
                (rule_id, database.deployment_id, expected_updated_at),
            )
            if deleted.rowcount != 1:
                raise_api_error(
                    409, "title_rule_stale", "The rule changed or was removed; refresh."
                )
        return Response(status_code=204)
    finally:
        database.close()


@router.post(
    "/documents/{document_id}/series-suggestions/{series_id}/confirm", response_model=DocumentSeries
)
async def confirm_document_series_suggestion(
    request: Request, document_id: int, series_id: str, body: SeriesSuggestionDismiss
) -> DocumentSeries:
    await _validate_series_suggestion(request, document_id, series_id, body.fingerprint)
    return await add_series_members(
        request, series_id, SeriesMembersAdd(document_ids=[document_id])
    )


@router.get("/series/{series_id}/recent-documents")
async def recent_series_documents(request: Request, series_id: str) -> list[dict]:
    database = _database(request)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Document series not found.")
        document_ids = series.document_ids
    finally:
        database.close()
    if not document_ids:
        return []

    client = make_paperless_client(request, timeout=20.0)
    try:
        documents = []
        chunks = [document_ids[start : start + 200] for start in range(0, len(document_ids), 200)]
        for start in range(0, len(chunks), 4):
            pages = await asyncio.gather(
                *(
                    client.list_document_page(
                        page_size=4,
                        ordering="-created,-id",
                        scope_params={"id__in": ",".join(str(item) for item in ids)},
                    )
                    for ids in chunks[start : start + 4]
                )
            )
            for page in pages:
                documents.extend(page.results)
        documents.sort(key=lambda item: (item.get("created") or "", item["id"]), reverse=True)
        return [
            {
                "id": item["id"],
                "title": item.get("title") or f"Document #{item['id']}",
                "created": item.get("created"),
            }
            for item in documents[:4]
        ]
    finally:
        await client.aclose()


def _reject_excluded_ai_documents(
    request: Request, database: SourceDatabase, correspondent_id: int, document_ids: list[int]
) -> None:
    legacy_database, deployment_id = _legacy_database(request)
    try:
        selected = set(document_ids)
        exclusions = [
            {"document_id": item["document_id"], "origin": "source"}
            for item in database.list_source_document_exclusions(correspondent_id)
            if item["document_id"] in selected
        ]
        exclusions.extend(
            {"document_id": item.document_id, "origin": "legacy"}
            for item in legacy_database.list_candidate_overrides(deployment_id, correspondent_id)
            if item.excluded and item.document_id in selected
        )
    finally:
        legacy_database.close()
    if exclusions:
        raise_api_error(
            409,
            "series_analysis_documents_excluded",
            "Selected documents were marked not recurring or not in a series. "
            "Restore all exclusions for those documents before AI analysis, "
            "or remove them from the selection.",
            {"exclusions": exclusions},
        )


@router.post(
    "/sources/{correspondent_id}/series-analysis/ai",
    response_model=SourceSeriesAIResult,
)
async def analyze_source_series_with_ai(
    request: Request, correspondent_id: int, body: SourceSeriesAIRequest
) -> SourceSeriesAIResult:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        _reject_excluded_ai_documents(request, database, correspondent_id, body.document_ids)
        raw_documents = []
        for document_id in body.document_ids:
            document = await client.get_document(document_id)
            if (
                document.get("id") != document_id
                or document.get("correspondent") != correspondent_id
            ):
                raise_api_error(
                    400,
                    "document_outside_source",
                    "Every selected document must belong to this source.",
                )
            raw_documents.append(document)

        correspondents, tags, document_types = await client.fetch_all_metadata()
        records = build_document_records(raw_documents, correspondents, tags, document_types)
        documents = []
        truncated_ids = []
        for raw, record in zip(raw_documents, records, strict=True):
            content = raw.get("content")
            if content is None:
                content = await client.get_document_content(record.id)
            if not isinstance(content, str):
                raise_api_error(
                    502, "document_content_unavailable", "Document OCR text is unavailable."
                )
            if len(content) > EXCERPT_LENGTH:
                truncated_ids.append(record.id)
            documents.append(
                {
                    "id": record.id,
                    "date": record.created.isoformat(),
                    "document_type": (record.document_type or "")[:100],
                    "tags": [tag[:100] for tag in record.tags[:20]],
                    "ocr_excerpt": content[:EXCERPT_LENGTH],
                }
            )
        _reject_excluded_ai_documents(request, database, correspondent_id, body.document_ids)
        try:
            groups = await propose_series(documents)
        except InvalidAIProposal:
            raise_api_error(502, "invalid_ai_proposal", "The model returned an invalid proposal.")
        if groups is None:
            raise_api_error(
                503, "ai_analysis_unavailable", "The configured LLM could not produce an analysis."
            )
        assigned = {document_id for group in groups for document_id in group.document_ids}
        return SourceSeriesAIResult(
            groups=groups,
            unassigned_document_ids=[item for item in body.document_ids if item not in assigned],
            truncated_document_ids=truncated_ids,
        )
    finally:
        database.close()
        await client.aclose()


@router.get("/sources/series-analysis/ai-disclosure")
async def source_series_ai_disclosure() -> dict[str, str]:
    return {"disclosure": AI_DISCLOSURE}


@router.get("/series/{series_id}/coverage-periods", response_model=list[SeriesCoveragePeriodReview])
async def series_coverage_periods(
    request: Request,
    series_id: str,
    as_of: date,
    horizon_start: date,
    evaluation_date: date | None = None,
) -> list[CoveragePeriodReview]:
    if horizon_start > as_of or (as_of - horizon_start).days > 1098:
        raise_api_error(
            422, "invalid_coverage_window", "Choose a period window of at most three years."
        )

    def load() -> list[CoveragePeriodReview]:
        database = _database(request)
        try:
            if database.get_series(series_id) is None:
                raise_api_error(404, "document_series_not_found", "Document series not found.")
            occurrences = database.evaluate_coverage(
                evaluation_date or as_of, horizon_start, series_id=series_id, horizon_end=as_of
            )
            documents_by_expectation: dict[str, dict[str, list[int]]] = {}
            result = []
            for occurrence in occurrences:
                if occurrence.state in {"unmonitored", "cancelled"}:
                    continue
                if occurrence.expectation_id not in documents_by_expectation:
                    documents_by_expectation[occurrence.expectation_id] = (
                        database.series_period_documents(series_id, occurrence.expectation_id)
                    )
                result.append(
                    CoveragePeriodReview(
                        **occurrence.model_dump(),
                        period_document_ids=documents_by_expectation[occurrence.expectation_id].get(
                            occurrence.period_key, []
                        ),
                    )
                )
            return result
        finally:
            database.close()

    return await run_in_threadpool(load)


@router.post(
    "/sources/{correspondent_id}/series-analysis",
    response_model=SourceSeriesAnalysisResult,
)
async def analyze_source_series(
    request: Request,
    correspondent_id: int,
    body: SourceSeriesAnalysisRequest | None = None,
) -> SourceSeriesAnalysisResult:
    return await _analyze_source_series(request, correspondent_id, body)


async def _analyze_source_series(
    request: Request,
    correspondent_id: int,
    body: SourceSeriesAnalysisRequest | None = None,
    *,
    persist: bool = True,
    include_dismissed: bool = False,
) -> SourceSeriesAnalysisResult:
    database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        source = database.get_source(correspondent_id)
        if source is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        body = body or SourceSeriesAnalysisRequest()
        requested_ids = set(body.document_ids or []) if body.scope == "selected" else None
        documents = await _source_documents(
            client,
            correspondent_id,
            selected_ids=requested_ids,
            recent_limit=body.recent_limit
            if body.scope == "recent" and not body.signal_id
            else None,
        )
        signal = None
        if body.signal_id:
            signal = next(
                (
                    item
                    for item in legacy_database.list_external_candidates(deployment_id)
                    if item.id == body.signal_id
                ),
                None,
            )
            if signal is None:
                raise_api_error(404, "external_signal_not_found", "External signal not found.")
            candidate_terms = (
                [signal.account_last_four]
                if signal.account_last_four
                else [signal.account_name, signal.account_type]
            )
            terms = [
                value.casefold() for value in candidate_terms if value and len(value.strip()) >= 3
            ]
            documents = [
                document
                for document in documents
                if (
                    document.account_identifier.rsplit(" ", 1)[-1].casefold()
                    == signal.account_last_four.casefold()
                    if signal.account_last_four and document.account_identifier
                    else any(term in document.title.casefold() for term in terms)
                )
            ]
        if body.scope == "selected":
            assert requested_ids is not None
            if not requested_ids.issubset({document.id for document in documents}):
                raise_api_error(
                    409,
                    "series_analysis_scope_conflict",
                    "Some selected documents do not match the requested signal.",
                )
            documents = [document for document in documents if document.id in requested_ids]
            documents.sort(key=lambda document: (document.created, document.id), reverse=True)
        elif body.scope == "recent":
            documents = sorted(
                documents, key=lambda document: (document.created, document.id), reverse=True
            )[: body.recent_limit]
        existing_series = [
            {
                "id": item.id,
                "name": item.name,
                "correspondent_id": item.source_correspondent_id,
                "correspondent_name": source.current_name,
                "document_ids": item.document_ids,
            }
            for item in database.list_series(correspondent_id)
        ]
        linked_signal_ids = database.list_linked_external_signal_ids(correspondent_id)
        confirmed_account_suffixes = {
            item.account_last_four
            for item in legacy_database.list_external_candidates(deployment_id)
            if item.active
            and item.kind == "accountStatementCandidate"
            and item.account_last_four
            and item.id in linked_signal_ids
        }
        overrides = {
            override.document_id: override
            for override in legacy_database.list_candidate_overrides(
                deployment_id, correspondent_id
            )
        }
        for exclusion in database.list_source_document_exclusions(correspondent_id):
            document_id = exclusion["document_id"]
            override = overrides.get(document_id)
            overrides[document_id] = (
                override.model_copy(update={"excluded": True})
                if override
                else CandidateOverride(document_id=document_id, excluded=True)
            )
        result = analyze_correspondent_policy(
            correspondent_id,
            source.current_name,
            documents,
            existing_series,
            account_identifier_extraction_requested=True,
            metadata_first=True,
            candidate_overrides=overrides,
            confirmed_account_suffixes=confirmed_account_suffixes,
        )
        dismissed_keys = (
            set()
            if include_dismissed
            else {
                item["suggestion_key"]
                for item in database.list_source_candidate_dismissals(correspondent_id)
            }
        )
        suggestions = [
            suggestion
            for suggestion in result.suggestions
            if suggestion.evidence.sample_size >= 2
            and (suggestion.statement_series_id or suggestion.suggestion_key not in dismissed_keys)
        ]
        low_evidence_document_count = len(
            {
                document_id
                for suggestion in result.suggestions
                if suggestion.evidence.sample_size < 2
                for document_id in suggestion.document_ids
            }
        )
        response = SourceSeriesAnalysisResult(
            **result.model_dump(exclude={"suggestions"}),
            suggestions=suggestions,
            signal_id=signal.id if signal else None,
            signal_label=signal.display_hint if signal else None,
            scope=body.scope,
            scope_document_ids=[document.id for document in documents],
            recent_limit=body.recent_limit,
            low_evidence_document_count=low_evidence_document_count,
            documents=[_document_evidence(document) for document in documents],
        )
        response.observed_summary.candidate_series_count = len(suggestions)
        if persist and body.scope == "full":
            database.save_series_analysis(response)
        return response
    finally:
        database.close()
        legacy_database.close()
        await client.aclose()


@router.get(
    "/sources/{correspondent_id}/series-analysis",
    response_model=SourceSeriesAnalysisResult | None,
)
async def get_source_series_analysis(
    request: Request,
    correspondent_id: int,
    signal_id: str | None = Query(default=None, max_length=200),
) -> SourceSeriesAnalysisResult | None:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return database.get_series_analysis(correspondent_id, signal_id)
    finally:
        database.close()


@router.get(
    "/sources/{correspondent_id}/series-analysis/candidate-dismissals",
    response_model=list[SourceCandidateDismissal],
)
async def list_source_candidate_dismissals(request: Request, correspondent_id: int) -> list[dict]:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return database.list_source_candidate_dismissals(correspondent_id)
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/series-analysis/candidate-dismissals", status_code=204)
async def dismiss_source_candidate(
    request: Request, correspondent_id: int, body: SourceCandidateDismissRequest
) -> Response:
    scope = SourceSeriesAnalysisRequest.model_validate(body.model_dump(exclude={"suggestion_key"}))
    analysis = await _analyze_source_series(
        request, correspondent_id, scope, persist=False, include_dismissed=True
    )
    suggestion = next(
        (
            item
            for item in analysis.suggestions
            if item.suggestion_key == body.suggestion_key and item.statement_series_id is None
        ),
        None,
    )
    if suggestion is None:
        raise_api_error(
            409,
            "series_candidate_changed",
            "This candidate is no longer available in the requested scope. Analyze again.",
        )
    database = _database(request)
    try:
        database.dismiss_source_candidate(correspondent_id, suggestion)
        return Response(status_code=204)
    finally:
        database.close()


@router.delete("/sources/{correspondent_id}/series-analysis/candidate-dismissals/{suggestion_key}")
async def restore_source_candidate(
    request: Request, correspondent_id: int, suggestion_key: str
) -> dict[str, int]:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return {"restored": database.restore_source_candidate(correspondent_id, suggestion_key)}
    finally:
        database.close()


@router.get(
    "/sources/{correspondent_id}/series-analysis/document-exclusions",
    response_model=list[SourceDocumentExclusion],
)
async def list_source_document_exclusions(request: Request, correspondent_id: int) -> list[dict]:
    database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        exclusions = database.list_source_document_exclusions(correspondent_id)
        exclusions.extend(
            {
                "document_id": item.document_id,
                "origin": "legacy",
                "updated_at": item.updated_at,
            }
            for item in legacy_database.list_candidate_overrides(deployment_id, correspondent_id)
            if item.excluded
        )
        return exclusions
    finally:
        database.close()
        legacy_database.close()


@router.post("/sources/{correspondent_id}/series-analysis/document-exclusions", status_code=204)
async def exclude_source_documents(
    request: Request, correspondent_id: int, body: SourceDocumentExclusionCreateRequest
) -> Response:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        raw_documents = await client.list_documents(
            correspondent_id=correspondent_id, include_content=False
        )
        source_ids = {
            document["id"]
            for document in raw_documents
            if document.get("correspondent") == correspondent_id
        }
        if not set(body.document_ids).issubset(source_ids):
            raise_api_error(
                409,
                "source_membership_conflict",
                "Some selected documents are unavailable or no longer belong to this source.",
            )
        rule = None
        if body.create_rule:
            example = next(doc for doc in raw_documents if doc.get("id") == body.document_ids[0])
            title = example.get("title")
            document_type = example.get("document_type")
            normalized = normalize_title(title) if isinstance(title, str) else ""
            if (
                not normalized
                or not isinstance(document_type, int)
                or isinstance(document_type, bool)
                or document_type <= 0
            ):
                raise_api_error(
                    422,
                    "exclusion_rule_evidence_missing",
                    "A reusable rule requires an example with a title and document type.",
                )
            rule = {
                "example_document_id": body.document_ids[0],
                "example_title": title,
                "normalized_title": normalized,
                "document_type_id": document_type,
            }
        database.set_source_document_exclusions(correspondent_id, body.document_ids, rule)
        return Response(status_code=204)
    finally:
        database.close()
        await client.aclose()


@router.get("/sources/{correspondent_id}/series-analysis/exclusion-rules")
async def source_exclusion_rule_suggestions(request: Request, correspondent_id: int) -> dict:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        rules = database.list_source_exclusion_rules(correspondent_id)
        dismissed = database.list_source_exclusion_rule_dismissals(correspondent_id)
        dismissed_keys = {(item["rule_id"], item["document_id"]) for item in dismissed}
        suggestions = []
        missing_added = False
        if rules:
            documents = await client.list_documents(
                correspondent_id=correspondent_id, include_content=False
            )
            for document in documents:
                if document.get("correspondent") != correspondent_id:
                    continue
                title, document_type, added = (
                    document.get("title"),
                    document.get("document_type"),
                    document.get("added"),
                )
                if (
                    not isinstance(title, str)
                    or not isinstance(document_type, int)
                    or isinstance(document_type, bool)
                ):
                    continue
                try:
                    added_at = datetime.fromisoformat(added.replace("Z", "+00:00"))
                    if added_at.utcoffset() is None:
                        raise ValueError("Added date has no timezone")
                except (AttributeError, TypeError, ValueError):
                    missing_added = True
                    continue
                normalized = normalize_title(title)
                for rule in rules:
                    if (
                        document["id"] != rule["example_document_id"]
                        and document_type == rule["document_type_id"]
                        and normalized == rule["normalized_title"]
                        and added_at > datetime.fromisoformat(rule["created_at"])
                        and (rule["id"], document["id"]) not in dismissed_keys
                    ):
                        suggestions.append(
                            {
                                "document_id": document["id"],
                                "rule_id": rule["id"],
                                "example_title": rule["example_title"],
                            }
                        )
        return {
            "rules": [
                {
                    "id": rule["id"],
                    "example_title": rule["example_title"],
                    "created_at": rule["created_at"],
                }
                for rule in rules
            ],
            "suggestions": suggestions,
            "dismissed": dismissed,
            "missing_added": missing_added,
        }
    finally:
        database.close()
        await client.aclose()


@router.delete("/sources/{correspondent_id}/series-analysis/exclusion-rules/{rule_id}")
async def delete_source_exclusion_rule(
    request: Request, correspondent_id: int, rule_id: str
) -> dict:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return {"deleted": database.delete_source_exclusion_rule(correspondent_id, rule_id)}
    finally:
        database.close()


@router.post(
    "/sources/{correspondent_id}/series-analysis/exclusion-rules/{rule_id}/dismiss/{document_id}"
)
async def dismiss_source_exclusion_rule(
    request: Request, correspondent_id: int, rule_id: str, document_id: int
) -> Response:
    current = await source_exclusion_rule_suggestions(request, correspondent_id)
    if not any(
        item["rule_id"] == rule_id and item["document_id"] == document_id
        for item in current["suggestions"]
    ):
        raise_api_error(
            409, "exclusion_suggestion_changed", "This suggestion changed; reload and review it."
        )
    database = _database(request)
    try:
        try:
            database.dismiss_source_exclusion_rule(correspondent_id, rule_id, document_id)
        except sqlite3.IntegrityError:
            raise_api_error(
                409, "exclusion_suggestion_changed", "This rule changed; reload and review it."
            )
        return Response(status_code=204)
    finally:
        database.close()


@router.delete(
    "/sources/{correspondent_id}/series-analysis/exclusion-rules/{rule_id}/dismiss/{document_id}"
)
async def restore_source_exclusion_rule_suggestion(
    request: Request, correspondent_id: int, rule_id: str, document_id: int
) -> dict:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return {
            "restored": database.restore_source_exclusion_rule_suggestion(
                correspondent_id, rule_id, document_id
            )
        }
    finally:
        database.close()


@router.delete("/sources/{correspondent_id}/series-analysis/document-exclusions")
async def restore_source_documents(
    request: Request, correspondent_id: int, body: SourceDocumentExclusionRestoreRequest
) -> dict[str, int]:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        if body.origin == "source":
            restored = database.restore_source_document_exclusions(
                correspondent_id, body.document_ids
            )
        else:
            legacy_database, _ = _legacy_database(request)
            try:
                legacy_database.connect()
            finally:
                legacy_database.close()
            restored = database.restore_legacy_document_exclusions(
                correspondent_id, body.document_ids
            )
        return {"restored": restored}
    finally:
        database.close()


@router.post("/sources/{correspondent_id}/series-analysis/dismiss", status_code=204)
async def dismiss_source_series_candidate(
    request: Request,
    correspondent_id: int,
    body: SeriesAnalysisDismiss,
) -> Response:
    database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        legacy_database.set_candidate_overrides(
            deployment_id,
            correspondent_id,
            body.document_ids,
            group_key=None,
            excluded=True,
        )
        database.clear_series_analysis(correspondent_id)
        return Response(status_code=204)
    finally:
        database.close()
        legacy_database.close()


@router.post("/series/setup", response_model=SeriesSetupResult, status_code=201)
async def setup_document_series(request: Request, body: SeriesSetupRequest) -> SeriesSetupResult:
    setup = GuidedSeriesSetup(
        request_id=body.request_id,
        series=body.series,
        expectation=body.schedule,
        disposition=body.disposition,
        signal_id=body.signal_id,
    )
    database = _database(request)
    try:
        try:
            existing = database.find_guided_setup(setup)
            if existing is not None:
                return SeriesSetupResult(series=existing.series)
            if body.signal_id is not None:
                legacy_database, _ = _legacy_database(request)
                try:
                    legacy_database.connect()
                finally:
                    legacy_database.close()
            if body.series.document_ids:
                client = make_paperless_client(request, timeout=60.0)
                try:
                    documents = await client.list_documents(
                        correspondent_id=body.series.source_correspondent_id,
                        include_content=False,
                    )
                finally:
                    await client.aclose()
                if not set(body.series.document_ids).issubset({item["id"] for item in documents}):
                    raise ValueError("selected documents no longer belong to this source")
            return SeriesSetupResult(series=database.create_guided_setup(setup).series)
        except GuidedSetupRejected as exc:
            raise_api_error(exc.status_code, "series_setup_rejected", str(exc))
        except (KeyError, ValueError) as exc:
            status_code = 404 if isinstance(exc, KeyError) else 409
            message = (
                str(exc.args[0]).replace("_", " ")
                if isinstance(exc, KeyError) and exc.args
                else str(exc)
            )
            try:
                existing = database.reject_guided_setup(setup, message, status_code)
            except GuidedSetupRejected as rejected:
                raise_api_error(rejected.status_code, "series_setup_rejected", str(rejected))
            except ValueError as conflict:
                _domain_error(conflict)
            if existing is not None:
                return SeriesSetupResult(series=existing.series)
            raise_api_error(status_code, "series_setup_rejected", message)
    finally:
        database.close()


@router.get("/series/setup-requests/{request_id}", response_model=SeriesSetupResult)
async def get_series_setup_request(request: Request, request_id: str) -> SeriesSetupResult:
    database = _database(request)
    try:
        try:
            result = database.get_guided_setup(request_id)
        except GuidedSetupRejected as exc:
            raise_api_error(exc.status_code, "series_setup_rejected", str(exc))
        except ValueError as exc:
            _domain_error(exc)
        if result is None:
            raise_api_error(404, "series_setup_not_found", "Series setup request not found.")
        return SeriesSetupResult(series=result.series)
    finally:
        database.close()


@router.post("/series/setup-requests/{request_id}/check", response_model=SeriesSetupResult)
async def check_series_setup_request(
    request: Request, request_id: str, body: SeriesSetupRequest
) -> SeriesSetupResult:
    if request_id != body.request_id:
        raise_api_error(409, "policy_conflict", "Request ID does not match the saved request.")
    setup = GuidedSeriesSetup(
        request_id=body.request_id,
        series=body.series,
        expectation=body.schedule,
        disposition=body.disposition,
        signal_id=body.signal_id,
    )
    database = _database(request)
    try:
        try:
            result = database.find_guided_setup(setup)
        except GuidedSetupRejected as exc:
            raise_api_error(exc.status_code, "series_setup_rejected", str(exc))
        except ValueError as exc:
            _domain_error(exc)
        if result is None:
            raise_api_error(404, "series_setup_not_found", "Series setup request not found.")
        return SeriesSetupResult(series=result.series)
    finally:
        database.close()


@router.post("/series/setup-requests/{request_id}/cancel", status_code=204)
async def cancel_series_setup_request(request: Request, request_id: str) -> Response:
    database = _database(request)
    try:
        try:
            database.cancel_guided_setup(request_id)
        except ValueError as exc:
            _domain_error(exc)
        return Response(status_code=204)
    finally:
        database.close()


@router.post("/series", response_model=DocumentSeries, status_code=201)
async def create_document_series(request: Request, body: DocumentSeriesCreate) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            return database.create_series(body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/series/{series_id}/schedule", response_model=DocumentSeries, status_code=201)
async def create_series_schedule(
    request: Request, series_id: str, body: DocumentExpectationPolicy
) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            series = database.get_series(series_id)
            if series is None:
                raise KeyError("document_series_not_found")
            database.create_expectation(
                DocumentExpectationCreate(
                    **body.model_dump(),
                    source_correspondent_id=series.source_correspondent_id,
                    series_id=series.id,
                    kind=series.kind,
                )
            )
            result = database.get_series(series_id)
            assert result is not None
            return result
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/series/assignments", response_model=list[SeriesAssignmentGroup])
async def list_all_series_assignments(request: Request) -> list[dict]:
    def load() -> list[dict]:
        database = _database(request)
        try:
            return database.all_series_assignments()
        finally:
            database.close()

    return await run_in_threadpool(load)


@router.get("/series/{series_id}/assignments", response_model=list[SeriesDocumentAssignment])
async def list_series_assignments(request: Request, series_id: str) -> list[dict]:
    database = _database(request)
    try:
        try:
            return database.series_assignments(series_id)
        except KeyError as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/series/{series_id}/members/{document_id}/period-suggestions/{period_key}/dismiss")
async def dismiss_period_suggestion(
    request: Request, series_id: str, document_id: int, period_key: str
) -> dict[str, str]:
    database = _database(request)
    try:
        try:
            database.dismiss_period_suggestion(series_id, document_id, period_key)
            return {"status": "dismissed"}
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/series/{series_id}/migration-review", response_model=DocumentSeries)
async def complete_series_migration_review(request: Request, series_id: str) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            return database.complete_series_migration_review(series_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.delete("/series/{series_id}/migration-review", status_code=204)
async def discard_migrated_series(request: Request, series_id: str) -> Response:
    database = _database(request)
    try:
        try:
            database.discard_migrated_series(series_id)
            return Response(status_code=204)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/series/{series_id}/deletion-preview")
async def preview_series_deletion(request: Request, series_id: str) -> dict:
    database = _database(request)
    try:
        try:
            return database.preview_series_deletion(series_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/series/{series_id}/delete", status_code=204)
async def delete_series(request: Request, series_id: str, body: SeriesDeletionRequest) -> Response:
    database = _database(request)
    try:
        try:
            database.delete_series(series_id, body.revision)
            return Response(status_code=204)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.patch("/series/{series_id}/schedule", response_model=DocumentSeries)
async def update_series_schedule(
    request: Request, series_id: str, body: DocumentExpectationUpdate
) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            if database.get_series(series_id) is None:
                raise KeyError("document_series_not_found")
            schedule = database.get_series_expectation(series_id)
            if schedule is None:
                raise KeyError("document_expectation_not_found")
            database.update_expectation(schedule.id, body)
            result = database.get_series(series_id)
            assert result is not None
            return result
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.patch("/series/{series_id}/schedule/guarded", response_model=DocumentSeries)
async def update_series_schedule_guarded(
    request: Request, series_id: str, body: GuardedScheduleUpdate
) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            if database.get_series(series_id) is None:
                raise KeyError("document_series_not_found")
            schedule = database.get_series_expectation(series_id)
            if schedule is None:
                raise KeyError("document_expectation_not_found")
            database.update_expectation(
                schedule.id,
                body.update,
                expected_updated_at=body.expected_updated_at,
                annual_reset_revision=body.annual_reset_revision,
            )
            result = database.get_series(series_id)
            assert result is not None
            return result
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/series/{series_id}/schedule/annual-reset-preview")
async def annual_period_reset_preview(request: Request, series_id: str) -> dict:
    database = _database(request)
    try:
        try:
            return database.annual_period_reset_preview(series_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/series/{series_id}/paid-from-suggestion")
async def series_paid_from_suggestion(request: Request, series_id: str) -> dict:
    from doc_intelligence_hub.modules.action_queue.database import get_session

    database = _database(request)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Document series not found.")
    finally:
        database.close()
    legacy_database, deployment_id = _legacy_database(request)
    try:
        signals = legacy_database.list_external_candidates(deployment_id)
    finally:
        legacy_database.close()
    with get_session() as session:
        return suggest_paid_from(session, series.document_ids, signals)


def _with_tyrion_payee_name(request: Request, body: DocumentSeriesUpdate) -> DocumentSeriesUpdate:
    """Accept only known TYRION payees and take their names from the projection."""
    name = None
    if "tyrion_payee_ref" not in body.model_fields_set:
        if "tyrion_payee_name" not in body.model_fields_set:
            return body
        raise ValueError("Tyrion payee names are derived from the selected payee")
    if body.tyrion_payee_ref is not None:
        legacy_database, deployment_id = _legacy_database(request)
        service = PayeeReviewService(legacy_database, deployment_id)
        try:
            connector_ref = request.app.state.hub_settings.tyrion_payee_connector_ref
            name = dict(service.list_active_payees(connector_ref)).get(body.tyrion_payee_ref)
        finally:
            service.close()
        if name is None:
            raise ValueError("Tyrion payee is unavailable or inactive")
    return DocumentSeriesUpdate.model_validate(
        {**body.model_dump(exclude_unset=True), "tyrion_payee_name": name}
    )


@router.patch("/series/{series_id}", response_model=DocumentSeries)
async def update_document_series(
    request: Request, series_id: str, body: DocumentSeriesUpdate
) -> DocumentSeries:
    database = _database(request)
    try:
        try:
            if body.paid_from_account_id is not None:
                legacy_database, deployment_id = _legacy_database(request)
                try:
                    accounts = legacy_database.list_external_candidates(deployment_id)
                    if not any(
                        item.id == body.paid_from_account_id
                        and item.active
                        and item.kind == "accountStatementCandidate"
                        for item in accounts
                    ):
                        raise ValueError("Paid From account is unavailable or inactive")
                finally:
                    legacy_database.close()
            body = _with_tyrion_payee_name(request, body)
            return database.update_series(series_id, body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.put("/series/{series_id}/custom-icon", response_model=DocumentSeries)
async def upload_series_icon(
    request: Request, series_id: str, expected_updated_at: datetime
) -> DocumentSeries:
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > 1024 * 1024:
            raise_api_error(413, "icon_too_large", "Choose an image no larger than 1 MB.")
        data.extend(chunk)
    try:
        image = normalize_uploaded_icon(bytes(data))
    except ValueError as exc:
        raise_api_error(422, "invalid_icon", str(exc))
    database = _database(request)
    try:
        try:
            return database.save_series_icon(series_id, expected_updated_at, image)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/series/{series_id}/custom-icon")
async def get_series_icon(request: Request, series_id: str) -> Response:
    database = _database(request)
    try:
        image = database.get_series_icon(series_id)
        if image is None:
            raise_api_error(404, "custom_icon_not_found", "No uploaded icon is available.")
        return Response(
            image,
            media_type="image/png",
            headers={"Cache-Control": "no-store", "X-Content-Type-Options": "nosniff"},
        )
    finally:
        database.close()


def _public_series_correction_preview(preview: dict) -> dict:
    schedules = preview["expectations"]
    schedule_series = {item["id"]: item["series_id"] for item in schedules}
    return {
        **{
            key: value
            for key, value in preview.items()
            if key not in {"expectations", "affected_schedule_matches"}
        },
        "schedules": [
            {key: value for key, value in item.items() if key != "id"} for item in schedules
        ],
        "affected_schedule_matches": [
            {
                **{
                    key: value
                    for key, value in match.items()
                    if key not in {"expectation_id", "expectation_status"}
                },
                "series_id": schedule_series[match["expectation_id"]],
                "schedule_status": match["expectation_status"],
            }
            for match in preview["affected_schedule_matches"]
        ],
    }


@router.post("/series/{series_id}/correction/preview")
async def preview_series_correction(
    request: Request, series_id: str, body: SeriesCorrection
) -> dict:
    database = _database(request)
    try:
        try:
            await _validate_correction_source(request, database, series_id, body)
            return _public_series_correction_preview(
                database.preview_series_correction(series_id, body)
            )
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post("/series/{series_id}/correction/apply")
async def apply_series_correction(
    request: Request, series_id: str, body: SeriesCorrectionApply
) -> dict:
    database = _database(request)
    try:
        try:
            await _validate_correction_source(request, database, series_id, body.correction)
            preview = database.preview_series_correction(series_id, body.correction)
            if _public_series_correction_preview(preview) != body.preview:
                raise ValueError(
                    "The series or its period matches changed. Preview the correction again."
                )
            schedule_ids = {item["series_id"]: item["id"] for item in preview["expectations"]}
            resolutions = []
            for item in body.resolutions:
                if item.series_id is not None and item.series_id not in schedule_ids:
                    raise ValueError("The selected series has no schedule in this preview.")
                resolutions.append(
                    SeriesMatchResolution(
                        document_id=item.document_id,
                        action=item.action,
                        expectation_id=schedule_ids[item.series_id] if item.series_id else None,
                        period_key=item.period_key,
                    )
                )
            return database.apply_series_correction(
                series_id, body.correction, preview, resolutions
            )
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


async def _validate_correction_source(
    request: Request, database: SourceDatabase, series_id: str, correction: SeriesCorrection
) -> None:
    if correction.operation == "remove":
        return
    series = database.get_series(series_id)
    if series is None:
        raise KeyError("document_series_not_found")
    client = make_paperless_client(request, timeout=60.0)
    try:
        documents = await client.list_documents(
            correspondent_id=series.source_correspondent_id, include_content=False
        )
        if not set(correction.document_ids).issubset({document["id"] for document in documents}):
            raise ValueError(
                "A selected document is unavailable or no longer belongs to this source. "
                "Refresh and check Paperless before moving it."
            )
    finally:
        await client.aclose()


@router.put("/series/{series_id}/members/{document_id}/period", status_code=204)
async def record_series_member_period(
    request: Request,
    series_id: str,
    document_id: int,
    body: SeriesMemberPeriod,
) -> Response:
    database = _database(request)
    try:
        try:
            database.record_series_member_period(
                series_id,
                document_id,
                body.document_date,
                body.period_key,
                replace_existing=body.replace_existing,
            )
        except CoverageAssignmentConflict as exc:
            raise_api_error(409, exc.code, str(exc))
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        return Response(status_code=204)
    finally:
        database.close()


@router.post("/series/{series_id}/members", response_model=DocumentSeries)
async def add_series_members(
    request: Request, series_id: str, body: SeriesMembersAdd
) -> DocumentSeries:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Document series not found.")
        documents = await client.list_documents(
            correspondent_id=series.source_correspondent_id, include_content=False
        )
        if not set(body.document_ids).issubset({item["id"] for item in documents}):
            raise_api_error(
                409,
                "source_membership_conflict",
                "Selected documents no longer belong to this source. Refresh and try again.",
            )
        try:
            updated, added_ids = database.add_series_members_with_added(
                series_id, body.document_ids
            )
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        if not added_ids:
            return updated
        schedules = [
            item
            for item in database.list_expectations(series.source_correspondent_id)
            if item.series_id == series_id
            and item.status == "confirmed"
            and item.expectation_mode != "not_expected"
            and item.title_convention is not None
        ]
        if len(schedules) != 1 or schedules[0].title_convention.on_add != "automatic":
            return updated
        schedule = schedules[0]
        renamed = 0
        review_needed = len(added_ids)
        failed = 0
        try:
            preview = await preview_title_review(request, schedule.id)
            if preview.writes_enabled:
                eligible = [
                    item
                    for item in preview.findings
                    if item.operation.document_id in added_ids
                    and not item.unresolved_violations
                    and "title_mismatch" in item.violations
                ]
                for start in range(0, len(eligible), 100):
                    batch = eligible[start : start + 100]
                    result = await apply_title_review(
                        request,
                        schedule.id,
                        TitleReviewApply(
                            expectation_updated_at=preview.expectation_updated_at,
                            membership_revision=preview.membership_revision,
                            selections=[
                                TitleReviewSelection(
                                    document_id=item.operation.document_id,
                                    preview_id=item.preview_id,
                                    title=item.proposed.title,
                                )
                                for item in batch
                            ],
                        ),
                    )
                    renamed += sum(item.status == "succeeded" for item in result.results)
                    failed += sum(item.status != "succeeded" for item in result.results)
            review_needed = len(added_ids) - renamed
            message = (
                f"Confirmed {renamed} automatic title change(s). "
                f"{review_needed} may need title review."
            )
            if failed:
                message += (
                    " Some changes could not be confirmed; refresh Paperless before retrying."
                )
        except (
            HTTPException,
            CircuitOpenError,
            PaperlessError,
            httpx.HTTPError,
            sqlite3.Error,
            ValidationError,
            ValueError,
            KeyError,
            TypeError,
        ):
            logger.exception("Automatic title review failed for series %s", series_id)
            message = (
                f"Membership was saved. Confirmed {renamed} automatic title change(s); "
                "other changes could not be confirmed. Refresh Paperless before retrying."
            )
        return updated.model_copy(
            update={
                "title_addition": TitleAdditionOutcome(
                    renamed=renamed,
                    review_needed=review_needed,
                    message=message,
                )
            }
        )
    finally:
        database.close()
        await client.aclose()


@router.get("/series/{series_id}/schedule/coverage-eligibility")
async def get_series_schedule_coverage_eligibility(
    request: Request, series_id: str
) -> dict[str, bool]:
    database = _database(request)
    try:
        expectation = database.get_series_expectation(series_id)
        if expectation is None:
            raise_api_error(404, "series_schedule_not_found", "Series schedule not found.")
        return {"eligible": database.expectation_is_coverage_eligible(expectation.id)}
    finally:
        database.close()


async def preview_expectation_policy(
    request: Request, expectation_id: str, title_only: bool = False
) -> ExpectationPolicyPreview:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        expectation = database.get_expectation(expectation_id)
        if expectation is None:
            raise_api_error(
                404, "document_expectation_not_found", "Document expectation not found."
            )
        series = database.get_series(expectation.series_id) if expectation.series_id else None
        if series is None:
            raise_api_error(
                409,
                "expectation_series_missing",
                "Policy preview requires a reviewed document series.",
            )
        correspondents, tags, document_types = await client.fetch_all_metadata()
        custom_field_definitions = (
            _custom_field_definitions(await client.list_custom_fields())
            if expectation.title_convention and expectation.title_convention.custom_field_bindings
            else None
        )
        raw_documents = await client.list_documents(
            correspondent_id=expectation.source_correspondent_id, include_content=False
        )
        documents = [
            document
            for document in build_document_records(
                raw_documents, correspondents, tags, document_types
            )
            if document.id in set(series.document_ids)
        ]
        legacy = LegacyDocumentExpectation(
            id=expectation.id,
            correspondent_id=expectation.source_correspondent_id,
            kind=expectation.kind,
            statement_series_id=series.id if expectation.kind == "statement" else None,
            document_ids=series.document_ids,
            series_discriminator=series.name if title_only else series.discriminator or series.name,
            expectation_mode=expectation.expectation_mode,
            status=expectation.status,
            cadence=expectation.cadence,
            importance=expectation.importance,
            monitoring_mode=expectation.monitoring_mode,
            calendar_rule=expectation.calendar_rule,
            availability_window=expectation.availability_window,
            grace_period_days=expectation.grace_period_days,
            escalation_policy=expectation.escalation_policy,
            fulfillment_rule=expectation.fulfillment_rule,
            evidence=expectation.evidence,
            title_convention=expectation.title_convention,
            metadata_policy=expectation.metadata_policy,
            acquisition_source_id=expectation.acquisition_source_id,
        )
        if title_only:
            confirmed_rows = (
                database.connect()
                .execute(
                    """SELECT h.document_id, h.period_key
                   FROM coverage_human_confirmations h
                   JOIN coverage_schedule_matches m
                     ON m.expectation_id = h.expectation_id AND m.period_key = h.period_key
                    AND m.document_id = h.document_id
                   WHERE h.expectation_id = ? AND h.review_required = 0""",
                    (expectation_id,),
                )
                .fetchall()
            )
            period_options: dict[int, set[str]] = {}
            for row in confirmed_rows:
                period_options.setdefault(row["document_id"], set()).add(row["period_key"])
            return evaluate_expectation_titles(
                legacy,
                database.get_source(expectation.source_correspondent_id).current_name,
                documents,
                tag_names=tags,
                document_type_names=document_types,
                confirmed_periods={
                    document_id: next(iter(periods))
                    if len(periods) == 1
                    else TITLE_VALUE_UNAVAILABLE
                    for document_id, periods in period_options.items()
                },
                preview_signing_key=client.token,
                custom_field_definitions=custom_field_definitions,
            )
        member_rows = (
            database.connect()
            .execute(
                """SELECT document_id, document_date AS statement_date,
                      period_key AS period_label
               FROM document_series_members_v2 WHERE series_id = ?""",
                (series.id,),
            )
            .fetchall()
        )
        return evaluate_expectation_policy(
            legacy,
            database.get_source(expectation.source_correspondent_id).current_name,
            documents,
            tag_names=tags,
            document_type_names=document_types,
            series_documents={row["document_id"]: dict(row) for row in member_rows},
            preview_signing_key=client.token,
            custom_field_definitions=custom_field_definitions,
        )
    except (KeyError, ValueError) as exc:
        _domain_error(exc)
    finally:
        database.close()
        await client.aclose()


async def preview_title_review(request: Request, expectation_id: str) -> TitleReviewPreview:
    database = _database(request)
    try:
        before = database.get_expectation(expectation_id)
        if before is None or before.series_id is None:
            raise_api_error(409, "title_review_stale", "The schedule changed; refresh the review.")
        initial_series = database.get_series(before.series_id)
        if initial_series is None or initial_series.migration_review_required:
            raise_api_error(409, "title_review_stale", "The series changed; refresh the review.")
        preview = await preview_expectation_policy(request, expectation_id, title_only=True)
        expectation = database.get_expectation(expectation_id)
        if expectation is None or expectation.series_id is None:
            raise_api_error(409, "title_review_stale", "The schedule changed; refresh the review.")
        series = database.get_series(expectation.series_id)
        if (
            series is None
            or series.migration_review_required
            or before.updated_at != expectation.updated_at
            or initial_series.membership_revision != series.membership_revision
        ):
            raise_api_error(409, "title_review_stale", "The series changed; refresh the review.")
        records = (
            database.connect()
            .execute(
                """SELECT e.document_id, e.preview_id, e.expectation_updated_at,
                      e.member_created_at, m.created_at AS current_member_created_at
               FROM source_title_exceptions e
               JOIN document_series_members_v2 m ON m.document_id = e.document_id AND m.series_id = ?
               WHERE e.deployment_id = ? AND e.expectation_id = ?""",
                (series.id, database.deployment_id, expectation_id),
            )
            .fetchall()
        )
        accepted = {
            row["document_id"]: row["preview_id"]
            for row in records
            if row["expectation_updated_at"] == expectation.updated_at.isoformat()
            and row["member_created_at"] is not None
            and row["member_created_at"] == row["current_member_created_at"]
        }
        exceptions = [
            finding
            for finding in preview.findings
            if accepted.get(finding.operation.document_id) == finding.preview_id
        ]
        return TitleReviewPreview(
            **preview.model_dump(exclude={"findings"}),
            findings=[
                finding
                for finding in preview.findings
                if accepted.get(finding.operation.document_id) != finding.preview_id
            ],
            accepted_exceptions=exceptions,
            expectation_updated_at=expectation.updated_at,
            membership_revision=series.membership_revision,
            writes_enabled=request.app.state.hub_settings.write_to_paperless,
        )
    finally:
        database.close()


async def apply_title_review(
    request: Request, expectation_id: str, body: TitleReviewApply
) -> PolicyApplyResponse:
    def valid_selection(finding: Any, selected: Any) -> bool:
        if not finding.unresolved_violations:
            return "title_mismatch" in finding.violations and not selected.title_choices
        if (
            finding.unresolved_violations != ["title_missing_fields"]
            or not finding.title_resolution
        ):
            return False
        try:
            return (
                resolved_title(finding.title_resolution, selected.title_choices).strip()
                == selected.title
            )
        except ValueError:
            return False

    preview = await preview_title_review(request, expectation_id)
    if (
        preview.expectation_updated_at != body.expectation_updated_at
        or preview.membership_revision != body.membership_revision
    ):
        raise_api_error(409, "title_review_stale", "The schedule or membership changed; refresh.")
    findings = {finding.operation.document_id: finding for finding in preview.findings}
    if len({item.document_id for item in body.selections}) != len(body.selections):
        raise_api_error(422, "duplicate_title_selection", "A document was selected more than once.")
    for selected in body.selections:
        finding = findings.get(selected.document_id)
        if (
            finding is None
            or finding.preview_id != selected.preview_id
            or not valid_selection(finding, selected)
        ):
            raise_api_error(409, "title_review_stale", "A title or its evidence changed; refresh.")
        if selected.title != finding.operation.expected.title and not preview.writes_enabled:
            raise_api_error(
                403, "paperless_writes_disabled", "Paperless writes are disabled in OWL."
            )

    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    results: list[PolicyOperationResult] = []
    try:
        expectation = database.get_expectation(expectation_id)
        if expectation is None or expectation.series_id is None:
            raise_api_error(409, "title_review_stale", "The schedule changed; refresh.")
        competing = [
            item
            for item in database.list_expectations(expectation.source_correspondent_id)
            if item.id != expectation_id
            and item.series_id == expectation.series_id
            and item.status == "confirmed"
            and item.title_convention is not None
            and item.expectation_mode != "not_expected"
        ]
        if competing:
            raise_api_error(
                409,
                "title_rule_conflict",
                "Multiple schedules have title conventions; resolve the conflict before applying.",
            )
        _, tags, document_types = await client.fetch_all_metadata()
        for selected in body.selections:
            try:
                latest = await preview_title_review(request, expectation_id)
            except (HTTPException, CircuitOpenError, PaperlessError, httpx.HTTPError):
                results.append(
                    PolicyOperationResult(
                        preview_id=selected.preview_id,
                        document_id=selected.document_id,
                        status="failed",
                        error_code="title_review_unavailable",
                        message="The title review could not be refreshed; retry after checking Paperless.",
                    )
                )
                continue
            latest_finding = next(
                (
                    item
                    for item in latest.findings
                    if item.operation.document_id == selected.document_id
                ),
                None,
            )
            current_schedule = database.get_expectation(expectation_id)
            current_series = database.get_series(expectation.series_id)
            current_competing = any(
                item.id != expectation_id
                and item.series_id == expectation.series_id
                and item.status == "confirmed"
                and item.title_convention is not None
                and item.expectation_mode != "not_expected"
                for item in database.list_expectations(expectation.source_correspondent_id)
            )
            if (
                current_schedule is None
                or current_schedule.updated_at != preview.expectation_updated_at
                or current_series is None
                or current_series.migration_review_required
                or current_series.membership_revision != preview.membership_revision
                or current_competing
                or latest_finding is None
                or latest_finding.preview_id != selected.preview_id
                or not valid_selection(latest_finding, selected)
            ):
                results.append(
                    PolicyOperationResult(
                        preview_id=selected.preview_id,
                        document_id=selected.document_id,
                        status="failed",
                        error_code="title_review_stale",
                        message="The title, rule, period or membership changed; refresh.",
                    )
                )
                continue
            finding = findings[selected.document_id]
            operation = finding.operation
            new_title = selected.title
            result = PolicyOperationResult(
                preview_id=selected.preview_id,
                document_id=selected.document_id,
                status="succeeded",
                message="Existing title accepted.",
            )
            if new_title == operation.expected.title:
                try:
                    document = await client.get_document(selected.document_id)
                except (CircuitOpenError, PaperlessError, httpx.HTTPError) as exc:
                    results.append(
                        result.model_copy(
                            update={
                                "status": "failed",
                                "error_code": "paperless_read_failed",
                                "message": str(exc),
                            }
                        )
                    )
                    continue
                if (
                    document.get("title") != operation.expected.title
                    or sorted(document.get("tags") or []) != operation.expected.tag_ids
                    or document.get("document_type") != operation.expected.document_type_id
                ):
                    results.append(
                        result.model_copy(
                            update={
                                "status": "failed",
                                "error_code": "stale_document",
                                "message": "Paperless metadata changed after preview; refresh.",
                            }
                        )
                    )
                    continue
            if new_title != operation.expected.title:
                title_operation = operation.model_copy(
                    update={"patch": PaperlessDocumentPatch(title=new_title)}
                )
                signed = SelectedPolicyOperation(
                    preview_id=policy_operation_id(title_operation, signing_key=client.token),
                    operation=title_operation,
                )
                applied = await apply_policy_operations(
                    expectation_id=expectation_id,
                    request=PolicyApplyRequest(reason="Approved title review", operations=[signed]),
                    client=client,
                    tag_names=tags,
                    document_type_names=document_types,
                    preview_signing_key=client.token,
                )
                result = applied.results[0].model_copy(update={"preview_id": selected.preview_id})
            if result.status == "succeeded":
                try:
                    with database.connect() as conn:
                        if new_title == finding.proposed.title and not finding.title_resolution:
                            conn.execute(
                                """DELETE FROM source_title_exceptions
                                   WHERE deployment_id = ? AND expectation_id = ? AND document_id = ?""",
                                (database.deployment_id, expectation_id, selected.document_id),
                            )
                        else:
                            expected = operation.expected.model_copy(update={"title": new_title})
                            future_operation = operation.model_copy(update={"expected": expected})
                            future_id = policy_operation_id(
                                future_operation, signing_key=client.token
                            )
                            member = conn.execute(
                                """SELECT created_at FROM document_series_members_v2
                                   WHERE series_id = ? AND document_id = ?""",
                                (expectation.series_id, selected.document_id),
                            ).fetchone()
                            if member is None:
                                raise sqlite3.IntegrityError("Series membership changed")
                            conn.execute(
                                """INSERT OR REPLACE INTO source_title_exceptions
                                   (deployment_id, expectation_id, document_id, title, preview_id,
                                    expectation_updated_at, membership_revision, member_created_at, created_at)
                                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                                (
                                    database.deployment_id,
                                    expectation_id,
                                    selected.document_id,
                                    new_title,
                                    future_id,
                                    preview.expectation_updated_at.isoformat(),
                                    preview.membership_revision,
                                    member["created_at"],
                                    datetime.now().astimezone().isoformat(),
                                ),
                            )
                except sqlite3.Error:
                    result = result.model_copy(
                        update={
                            "status": "failed",
                            "error_code": "exception_save_failed",
                            "message": "The title may have changed, but its review state could not be saved.",
                        }
                    )
            results.append(result)
        return PolicyApplyResponse(expectation_id=expectation_id, results=results)
    finally:
        database.close()
        await client.aclose()


async def reopen_title_exception(
    request: Request, expectation_id: str, document_id: int
) -> Response:
    database = _database(request)
    try:
        with database.connect() as conn:
            deleted = conn.execute(
                """DELETE FROM source_title_exceptions
                   WHERE deployment_id = ? AND expectation_id = ? AND document_id = ?""",
                (database.deployment_id, expectation_id, document_id),
            )
            if not deleted.rowcount:
                raise_api_error(404, "title_exception_not_found", "Title exception not found.")
        return Response(status_code=204)
    finally:
        database.close()


async def apply_expectation_policy(
    request: Request,
    expectation_id: str,
    body: PolicyApplyRequest,
) -> PolicyApplyResponse:
    database = _database(request)
    client = make_paperless_client(request, timeout=60.0)
    try:
        expectation = database.get_expectation(expectation_id)
        if expectation is None:
            raise_api_error(
                404, "document_expectation_not_found", "Document expectation not found."
            )
        if expectation.status != "confirmed":
            raise_api_error(
                409,
                "expectation_not_confirmed",
                "Only confirmed expectations can apply policy corrections.",
            )
        _, tags, document_types = await client.fetch_all_metadata()
        return await apply_policy_operations(
            expectation_id=expectation_id,
            request=body,
            client=client,
            tag_names=tags,
            document_type_names=document_types,
            preview_signing_key=client.token,
        )
    finally:
        database.close()
        await client.aclose()


def _series_title_schedule_id(request: Request, series_id: str) -> str:
    database = _database(request)
    try:
        series = database.get_series(series_id)
        if series is None:
            raise_api_error(404, "document_series_not_found", "Series not found.")
        if series.migration_review_required:
            raise_api_error(
                409, "series_migration_review_required", "Review the series migration first."
            )
        schedule = database.get_series_expectation(series_id)
        if (
            schedule is None
            or schedule.status != "confirmed"
            or schedule.expectation_mode == "not_expected"
            or schedule.title_convention is None
        ):
            raise_api_error(
                409, "title_review_stale", "The series title convention is unavailable."
            )
        return schedule.id
    finally:
        database.close()


@router.post("/series/{series_id}/title-review", response_model=TitleReviewPreview)
async def preview_series_titles(request: Request, series_id: str) -> TitleReviewPreview:
    return await preview_title_review(request, _series_title_schedule_id(request, series_id))


@router.post("/series/{series_id}/title-apply", response_model=PolicyApplyResponse)
async def apply_series_titles(
    request: Request, series_id: str, body: TitleReviewApply
) -> PolicyApplyResponse:
    return await apply_title_review(request, _series_title_schedule_id(request, series_id), body)


@router.delete("/series/{series_id}/title-exceptions/{document_id}", status_code=204)
async def reopen_series_title_exception(
    request: Request, series_id: str, document_id: int
) -> Response:
    return await reopen_title_exception(
        request, _series_title_schedule_id(request, series_id), document_id
    )


@router.post("/series/{series_id}/schedule/policy-preview", response_model=SeriesPolicyPreview)
async def preview_series_schedule_policy(request: Request, series_id: str) -> SeriesPolicyPreview:
    database = _database(request)
    try:
        expectation = database.get_series_expectation(series_id)
        if expectation is None:
            raise_api_error(404, "series_schedule_not_found", "Series schedule not found.")
    finally:
        database.close()
    preview = await preview_expectation_policy(request, expectation.id)
    findings = []
    for finding in preview.findings:
        data = finding.model_dump(mode="json")
        data["operation"].pop("expectation_id")
        data["operation"]["series_id"] = series_id
        findings.append(data)
    return SeriesPolicyPreview(
        series_id=series_id,
        correspondent_id=preview.correspondent_id,
        matched_document_count=preview.matched_document_count,
        compliant_document_count=preview.compliant_document_count,
        findings=findings,
    )


@router.post("/series/{series_id}/schedule/policy-apply", response_model=SeriesPolicyApplyResponse)
async def apply_series_schedule_policy(
    request: Request, series_id: str, body: SeriesPolicyApply
) -> SeriesPolicyApplyResponse:
    database = _database(request)
    try:
        expectation = database.get_series_expectation(series_id)
        if expectation is None:
            raise_api_error(404, "series_schedule_not_found", "Series schedule not found.")
    finally:
        database.close()
    operations = []
    for selected in body.operations:
        if selected.operation.series_id != series_id:
            raise_api_error(
                409, "policy_series_mismatch", "Policy operation belongs to another series."
            )
        data = selected.model_dump(mode="json")
        data["operation"].pop("series_id")
        data["operation"]["expectation_id"] = expectation.id
        operations.append(data)
    result = await apply_expectation_policy(
        request,
        expectation.id,
        PolicyApplyRequest(actor=body.actor, reason=body.reason, operations=operations),
    )
    return SeriesPolicyApplyResponse(series_id=series_id, results=result.results)


@router.post(
    "/series/{series_id}/schedule/policy-corrections/{event_id}/undo",
    response_model=PolicyOperationResult,
)
async def undo_series_schedule_policy(
    request: Request, series_id: str, event_id: str, body: SeriesPolicyUndo
) -> PolicyOperationResult:
    if body.operation.series_id != series_id:
        raise_api_error(
            409, "policy_series_mismatch", "Policy operation belongs to another series."
        )
    database = _database(request)
    try:
        expectation = database.get_series_expectation(series_id)
        if expectation is None:
            raise_api_error(404, "series_schedule_not_found", "Series schedule not found.")
    finally:
        database.close()

    internal_request = PolicyUndoRequest.model_validate(
        {
            "actor": body.actor,
            "reason": body.reason,
            "preview_id": body.preview_id,
            "operation": {
                "expectation_id": expectation.id,
                "document_id": body.operation.document_id,
                "expected": body.operation.expected.model_dump(mode="json"),
                "patch": body.operation.patch.model_dump(mode="json", exclude_none=True),
            },
        }
    )
    client = make_paperless_client(request, timeout=60.0)
    try:
        _, tags, document_types = await client.fetch_all_metadata()
        return await undo_policy_operation(
            event_id=event_id,
            request=internal_request,
            client=client,
            tag_names=tags,
            document_type_names=document_types,
            preview_signing_key=client.token,
        )
    finally:
        await client.aclose()


@router.post("/acquisition-sources", response_model=AcquisitionSource, status_code=201)
async def create_acquisition_source(
    request: Request, body: AcquisitionSourceCreate
) -> AcquisitionSource:
    database, deployment_id = _legacy_database(request)
    try:
        return database.create_acquisition_source(deployment_id, body)
    finally:
        database.close()


@router.get("/acquisition-sources", response_model=list[AcquisitionSource])
async def list_acquisition_sources(request: Request) -> list[AcquisitionSource]:
    database, deployment_id = _legacy_database(request)
    try:
        return database.list_acquisition_sources(deployment_id)
    finally:
        database.close()


@router.patch("/acquisition-sources/{source_id}", response_model=AcquisitionSource)
async def update_acquisition_source(
    request: Request, source_id: str, body: AcquisitionSourceUpdate
) -> AcquisitionSource:
    database, deployment_id = _legacy_database(request)
    try:
        try:
            return database.update_acquisition_source(deployment_id, source_id, body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.put(
    "/external-signals/{signal_id}/relationship",
    response_model=ExternalSignalRelationship,
)
async def set_external_signal_relationship(
    request: Request,
    signal_id: str,
    body: ExternalSignalRelationshipUpdate,
) -> ExternalSignalRelationship:
    database = _database(request)
    try:
        try:
            return database.set_external_relationship(signal_id, body)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get("/external-signals", response_model=list[ExternalSignalQueueItem])
async def list_external_signals(
    request: Request,
    active_only: bool = True,
) -> list[ExternalSignalQueueItem]:
    source_database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    try:
        items = legacy_database.list_external_candidates(deployment_id)
        results: list[ExternalSignalQueueItem] = []
        for item in items:
            if active_only and not item.active:
                continue
            try:
                relationship = source_database.get_external_relationship(item.id)
            except KeyError:
                relationship = None
            results.append(
                ExternalSignalQueueItem(
                    id=item.id,
                    kind=item.kind,
                    active=item.active,
                    display_hint=item.display_hint,
                    confidence=item.confidence,
                    basis=item.basis,
                    source_as_of=item.source_as_of,
                    account_name=item.account_name,
                    institution_name=item.institution_name,
                    account_type=item.account_type,
                    account_last_four=item.account_last_four,
                    relationship=relationship,
                )
            )
        return results
    finally:
        source_database.close()
        legacy_database.close()


@router.get(
    "/sources/{correspondent_id}/payee-suggestions",
)
async def list_source_payee_suggestions(request: Request, correspondent_id: int) -> dict:
    source_database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    service = PayeeReviewService(legacy_database, deployment_id)
    try:
        source = source_database.get_source(correspondent_id)
        if source is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        active_accounts = {
            item.id
            for item in legacy_database.list_external_candidates(deployment_id)
            if item.active and item.kind == "accountStatementCandidate"
        }
        linked_accounts = source_database.list_linked_external_signal_ids(correspondent_id)
        dismissed = source_database.list_payee_suggestion_dismissals(correspondent_id)
        result = payee_suggestions(
            service,
            source,
            active_accounts & linked_accounts,
            {(item["candidate_id"], item["basis"]) for item in dismissed},
        )
        return {**result, "dismissed": dismissed, "source_updated_at": source.updated_at}
    finally:
        source_database.close()
        service.close()


@router.post(
    "/sources/{correspondent_id}/payee-suggestions/{candidate_id}/dismiss",
    status_code=204,
)
async def dismiss_source_payee_suggestion(
    request: Request, correspondent_id: int, candidate_id: str, body: SourcePayeeSuggestionDismiss
) -> Response:
    result = await list_source_payee_suggestions(request, correspondent_id)
    item = next(
        (
            item
            for item in result["suggestions"]
            if item["id"] == candidate_id and item["basis"] == body.basis
        ),
        None,
    )
    if item is None:
        raise_api_error(409, "payee_suggestion_changed", "Payee suggestion changed; reload it.")
    database = _database(request)
    try:
        database.set_payee_suggestion_dismissal(
            correspondent_id, candidate_id, body.basis, item["display_hint"]
        )
        return Response(status_code=204)
    finally:
        database.close()


@router.delete(
    "/sources/{correspondent_id}/payee-suggestions/{candidate_id}/dismiss/{basis}",
)
async def restore_source_payee_suggestion(
    request: Request,
    correspondent_id: int,
    candidate_id: str,
    basis: Literal["linked_account", "name_only"],
) -> dict:
    database = _database(request)
    try:
        if database.get_source(correspondent_id) is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        return {
            "restored": database.restore_payee_suggestion(correspondent_id, candidate_id, basis)
        }
    finally:
        database.close()


@router.post(
    "/sources/{correspondent_id}/payee-suggestions/{candidate_id}/confirm",
)
async def confirm_source_payee_suggestion(
    request: Request, correspondent_id: int, candidate_id: str, body: SourcePayeeSuggestionConfirm
) -> dict:
    source_database = _database(request)
    legacy_database, deployment_id = _legacy_database(request)
    service = PayeeReviewService(legacy_database, deployment_id)
    try:
        source = source_database.get_source(correspondent_id)
        if source is None:
            raise_api_error(404, "document_source_not_found", "Document source not found.")
        try:
            if source.updated_at != body.source_updated_at:
                raise ValueError("Correspondent changed; reload suggestions before confirming.")
            current = await list_source_payee_suggestions(request, correspondent_id)
            if not any(
                item["id"] == candidate_id and item["basis"] == body.basis
                for item in current["suggestions"]
            ):
                raise ValueError("Payee suggestion changed; reload before confirming.")
            action = (
                PayeeReviewAction(document_decision=body.document_decision)
                if body.document_decision
                else None
            )
            result = service.review(
                candidate_id,
                action,
                append_correspondent_id=correspondent_id,
                expected_source_as_of=body.source_as_of,
                expected_reviewed_at=body.reviewed_at,
            )
            return {"id": result.id, "document_decision": result.document_decision}
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        source_database.close()
        service.close()


@router.post("/coverage/evaluate", response_model=list[SeriesCoverageOccurrence])
async def evaluate_document_coverage(
    request: Request, body: CoverageEvaluationRequest
) -> list[CoverageOccurrence]:
    database = _database(request)
    try:
        occurrences = await run_in_threadpool(
            database.evaluate_coverage, body.as_of, body.horizon_start
        )
        if await _refresh_confirmation_evidence(request, database, occurrences):
            return await run_in_threadpool(
                database.evaluate_coverage, body.as_of, body.horizon_start
            )
        return occurrences
    finally:
        database.close()


@router.get("/coverage", response_model=list[SeriesCoveragePeriodReview])
async def list_document_coverage(
    request: Request,
    as_of: Annotated[date, Query()],
    horizon_start: date | None = None,
) -> list[CoveragePeriodReview]:
    database = _database(request)
    try:
        occurrences = await run_in_threadpool(database.evaluate_coverage, as_of, horizon_start)
        if await _refresh_confirmation_evidence(request, database, occurrences):
            occurrences = await run_in_threadpool(database.evaluate_coverage, as_of, horizon_start)

        def with_period_documents() -> list[CoveragePeriodReview]:
            documents = {}
            result = []
            for occurrence in occurrences:
                key = (occurrence.series_id, occurrence.expectation_id)
                if key not in documents:
                    documents[key] = database.series_period_documents(*key)
                result.append(
                    CoveragePeriodReview(
                        **occurrence.model_dump(),
                        period_document_ids=documents[key].get(occurrence.period_key, []),
                    )
                )
            return result

        return await run_in_threadpool(with_period_documents)
    finally:
        database.close()


@router.get(
    "/coverage/occurrences/{occurrence_id}",
    response_model=SeriesCoverageOccurrenceDetail,
)
async def get_coverage_occurrence(
    request: Request, occurrence_id: str
) -> SeriesCoverageOccurrenceDetail:
    database = _database(request)
    try:
        try:
            detail = database.get_occurrence_detail(occurrence_id)
            await _refresh_confirmation_evidence(request, database, [detail.occurrence])
            detail = database.get_occurrence_detail(occurrence_id)
            if detail.series is None:
                raise ValueError("Coverage schedule has no series")
            return SeriesCoverageOccurrenceDetail(
                occurrence=detail.occurrence,
                series=detail.series,
                recent_document_ids=detail.recent_document_ids,
                pending_match=detail.pending_match,
                human_confirmation=detail.human_confirmation,
            )
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post(
    "/coverage/occurrences/{occurrence_id}/extend-grace",
    response_model=SeriesCoverageOccurrence,
)
async def extend_coverage_occurrence_grace(
    request: Request,
    occurrence_id: str,
    body: CoverageGraceExtension,
) -> CoverageOccurrence:
    database = _database(request)
    try:
        try:
            return database.extend_occurrence_grace(occurrence_id, body.extend_until)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.post(
    "/coverage/occurrences/{occurrence_id}/skip",
    response_model=SeriesCoverageOccurrence,
)
async def skip_coverage_occurrence(request: Request, occurrence_id: str) -> CoverageOccurrence:
    database = _database(request)
    try:
        try:
            return database.set_occurrence_skipped(occurrence_id, True)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.delete(
    "/coverage/occurrences/{occurrence_id}/skip",
    response_model=SeriesCoverageOccurrence,
)
async def restore_coverage_occurrence(request: Request, occurrence_id: str) -> CoverageOccurrence:
    database = _database(request)
    try:
        try:
            return database.set_occurrence_skipped(occurrence_id, False)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.get(
    "/coverage/occurrences/{occurrence_id}/near-matches",
    response_model=list[CoverageNearMatch],
)
async def list_coverage_near_matches(
    request: Request, occurrence_id: str
) -> list[CoverageNearMatch]:
    database = _database(request)
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            detail = database.get_occurrence_detail(occurrence_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        _, _, document_types = await client.fetch_all_metadata()
        documents = await client.list_documents(
            correspondent_id=detail.occurrence.source_correspondent_id,
            created_after=(detail.occurrence.due_start - date.resolution * 62).isoformat(),
            created_before=(detail.occurrence.due_end + date.resolution * 62).isoformat(),
            limit=50,
            include_content=False,
        )
        assigned = database.occurrence_assigned_document_ids()
        if detail.series is not None:
            assigned.difference_update(detail.series.document_ids)
            assigned.update(database.other_series_document_ids(detail.series.id))
        return [
            CoverageNearMatch(
                document_id=int(item["id"]),
                title=str(item.get("title") or "Untitled document"),
                document_date=item.get("created_date") or item.get("created"),
                correspondent_id=item.get("correspondent"),
                document_type=document_types.get(item.get("document_type")),
                already_assigned=int(item["id"]) in assigned,
            )
            for item in documents
        ]
    finally:
        database.close()
        await client.aclose()


async def _recognition_document(
    client: PaperlessClient, document_id: int, source_id: int
) -> dict | None:
    try:
        document = await client.get_document(document_id)
    except (httpx.HTTPError, PaperlessError, CircuitOpenError, ValueError) as exc:
        logger.warning(
            "Paperless metadata unavailable for document %s: %s", document_id, type(exc).__name__
        )
        return None
    if (
        not isinstance(document, dict)
        or type(document.get("id")) is not int
        or document["id"] != document_id
    ):
        logger.warning("Paperless returned invalid metadata for document %s", document_id)
        return None
    correspondent = document.get("correspondent")
    if type(correspondent) is int and correspondent != source_id:
        raise_api_error(
            409,
            "coverage_document_not_eligible",
            "The selected Paperless document belongs to a different source.",
        )
    return document


def _recognition_document_date(document: dict | None) -> date | None:
    raw_date = (document.get("created_date") or document.get("created")) if document else None
    if not raw_date:
        return None
    try:
        return date.fromisoformat(str(raw_date)[:10])
    except ValueError:
        raise_api_error(
            502, "invalid_document_date", "Paperless returned an invalid document date."
        )


async def _covered_date_snapshot(
    request: Request,
    database: SourceDatabase,
    client: PaperlessClient,
    document_id: int,
    document: dict | None,
) -> dict:
    config = load_statement_config_from_request(request)

    def load_result():
        store = CoveredDatesStore(config.runtime.database_path, database.deployment_id)
        try:
            return store.get(document_id)
        finally:
            store.close()

    result = await run_in_threadpool(load_result)
    if result is None:
        return {"input_revision": None, "freshness": "not_analyzed", "candidates": []}
    snapshot = {
        "input_revision": result.input_revision,
        "status": result.status,
        "ai_status": result.ai_status,
        "ocr_truncated": result.ocr_truncated,
        "model_input_truncated": result.model_input_truncated,
        "candidates": [candidate.model_dump(mode="json") for candidate in result.candidates],
        "freshness": "unavailable",
    }
    if document is None:
        return snapshot
    try:
        current = dict(document)
        if current.get("content") is None:
            current["content"] = await client.get_document_content(document_id)
        if not isinstance(current["content"], str):
            return snapshot
        definitions = await client.list_custom_fields()
        snapshot["freshness"] = (
            "fresh" if source_revision(current, definitions) == result.source_revision else "stale"
        )
    except (httpx.HTTPError, PaperlessError, CircuitOpenError, ValueError) as exc:
        logger.warning("Covered-date evidence freshness unavailable: %s", type(exc).__name__)
    return snapshot


async def _refresh_confirmation_evidence(
    request: Request, database: SourceDatabase, occurrences: list[CoverageOccurrence]
) -> bool:
    def load_checks():
        return [
            (occurrence, confirmation)
            for occurrence in occurrences
            if occurrence.confirmed_by_user
            and (confirmation := database.confirmation_evidence(occurrence.id))
            and not confirmation["review_required"]
        ]

    checks = await run_in_threadpool(load_checks)
    if not checks:
        return False
    client = make_paperless_client(request, timeout=30.0)
    semaphore = asyncio.Semaphore(8)

    async def fetch(document_id: int, needs_covered_dates: bool) -> tuple[dict | None, dict | None]:
        async with semaphore:
            try:
                document = await client.get_document(document_id)
            except (httpx.HTTPError, PaperlessError, CircuitOpenError, ValueError) as exc:
                logger.warning("Paperless confirmation recheck unavailable: %s", type(exc).__name__)
                document = None
            if not isinstance(document, dict) or document.get("id") != document_id:
                document = None
            covered_dates = (
                await _covered_date_snapshot(request, database, client, document_id, document)
                if needs_covered_dates
                else None
            )
            return document, covered_dates

    async def bounded_fetch(
        document_id: int, needs_covered_dates: bool
    ) -> tuple[dict | None, dict | None]:
        try:
            return await asyncio.wait_for(fetch(document_id, needs_covered_dates), timeout=15)
        except TimeoutError:
            logger.warning("Paperless confirmation recheck timed out for document %s", document_id)
            return None, None

    try:
        unique: dict[int, bool] = {}
        for _, confirmation in checks:
            document_id = confirmation["document_id"]
            saved = json.loads(confirmation["evidence_json"])
            unique[document_id] = (
                unique.get(document_id, False) or "covered_dates" in saved["review"]["evidence"]
            )
        results = await asyncio.gather(
            *(bounded_fetch(document_id, needs) for document_id, needs in unique.items())
        )
        documents = dict(zip(unique, results, strict=True))

        def observe_checks():
            changed = False
            for occurrence, confirmation in checks:
                document, covered_dates = documents[confirmation["document_id"]]
                needs_refresh = database.observe_confirmation_evidence(
                    occurrence.id, confirmation, document, covered_dates
                )
                changed = changed or needs_refresh
            return changed

        return await run_in_threadpool(observe_checks)
    finally:
        await client.aclose()


@router.get(
    "/coverage/occurrences/{occurrence_id}/recognition/{document_id}",
    response_model=RecognitionReview,
)
async def preview_coverage_recognition(
    request: Request,
    occurrence_id: str,
    document_id: int,
    document_date: date | None = None,
    use_document_date: bool = False,
) -> RecognitionReview:
    if document_id <= 0:
        raise_api_error(422, "invalid_document_id", "Document ID must be positive.")
    database = _database(request)
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            detail = database.get_occurrence_detail(occurrence_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        document = await _recognition_document(
            client, document_id, detail.occurrence.source_correspondent_id
        )
        if use_document_date:
            document_date = _recognition_document_date(document)
        covered_dates = await _covered_date_snapshot(
            request, database, client, document_id, document
        )
        return review_recognition(
            detail.expectation,
            document,
            document_date,
            covered_dates=covered_dates,
        )
    finally:
        database.close()
        await client.aclose()


@router.post(
    "/coverage/occurrences/{occurrence_id}/confirm-period",
    response_model=SeriesCoverageOccurrence,
)
async def confirm_coverage_occurrence_document(
    request: Request,
    occurrence_id: str,
    body: CoveragePeriodConfirmation,
) -> CoverageOccurrence:
    database = _database(request)
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            detail = database.get_occurrence_detail(occurrence_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        try:
            documents = {}
            document_dates = {}
            covered_dates = {}
            for document_id in {body.document_id, body.primary_document_id}:
                document = await _recognition_document(
                    client, document_id, detail.occurrence.source_correspondent_id
                )
                documents[document_id] = document
                document_dates[document_id] = _recognition_document_date(document)
                covered_dates[document_id] = await _covered_date_snapshot(
                    request, database, client, document_id, document
                )
            return database.confirm_occurrence_document(
                occurrence_id,
                body.document_id,
                body.primary_document_id,
                body.expected_primary_document_id,
                body.expected_period_document_ids,
                move_from_period_key=body.move_from_period_key,
                documents=documents,
                document_dates=document_dates,
                reviewed_recognitions=body.reviewed_recognitions,
                acknowledged_conflicts=body.acknowledged_conflicts,
                covered_dates=covered_dates,
            )
        except CoverageAssignmentConflict as exc:
            raise_api_error(409, exc.code, str(exc))
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()
        await client.aclose()


@router.post(
    "/coverage/occurrences/{occurrence_id}/reassign",
    response_model=SeriesCoverageOccurrence,
)
async def reassign_coverage_occurrence_document(
    request: Request,
    occurrence_id: str,
    body: CoverageReassignment,
) -> CoverageOccurrence:
    database = _database(request)
    client = make_paperless_client(request, timeout=30.0)
    try:
        try:
            detail = database.get_occurrence_detail(occurrence_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
        document = await _recognition_document(
            client, body.document_id, detail.occurrence.source_correspondent_id
        )
        covered_dates = await _covered_date_snapshot(
            request, database, client, body.document_id, document
        )
        try:
            return database.reassign_occurrence_document(
                occurrence_id,
                body.document_id,
                body.document_date,
                replace_existing=body.replace_existing,
                document=document,
                acknowledged_conflicts=body.acknowledged_conflicts,
                reviewed_recognition=body.reviewed_recognition,
                confirm_by_user=body.confirm_by_user,
                covered_start=body.covered_start,
                covered_end=body.covered_end,
                covered_dates=covered_dates,
            )
        except CoverageAssignmentConflict as exc:
            raise_api_error(409, exc.code, str(exc))
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()
        await client.aclose()


@router.delete(
    "/coverage/occurrences/{occurrence_id}/recognition",
    response_model=SeriesCoverageOccurrence,
)
async def discard_coverage_recognition(request: Request, occurrence_id: str) -> CoverageOccurrence:
    database = _database(request)
    try:
        try:
            return database.discard_pending_recognition(occurrence_id)
        except (KeyError, ValueError) as exc:
            _domain_error(exc)
    finally:
        database.close()


@router.delete("/sources/legacy-contract", include_in_schema=False)
async def legacy_contract_removed() -> Response:
    return Response(status_code=410)
