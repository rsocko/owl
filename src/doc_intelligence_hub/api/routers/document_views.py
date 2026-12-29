"""Read-only grouped launcher for Paperless and OWL document views."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
from datetime import UTC, datetime
from decimal import Decimal
from enum import Enum
from typing import Annotated, Any, Literal

import httpx
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import (
    AnyUrl,
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    TypeAdapter,
    ValidationError,
    model_validator,
)
from sqlalchemy.exc import SQLAlchemyError

from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.api.routers.document_sources import _database as source_database
from doc_intelligence_hub.api.routers.intake_review import (
    _custom_field_editable,
    _metadata_spec_by_name,
    _ordinary_select_options,
    _validate_custom_field_value,
)
from doc_intelligence_hub.core.document_views import (
    OWL_VIEW_DEFINITIONS,
    DocumentViewConfig,
    DocumentViewGroupConfig,
    ViewLaunch,
    ViewProvider,
)
from doc_intelligence_hub.core.paperless import (
    AccountIdentifierClass,
    MetadataFieldKey,
    PaperlessClient,
)
from doc_intelligence_hub.core.paperless.client import (
    SavedViewWriteConflict,
    SavedViewWriteForbidden,
    SavedViewWriteUnconfirmed,
    SeriesBrowseError,
)
from doc_intelligence_hub.core.resilience import (
    CircuitOpenError,
    PaperlessError,
    UnsupportedSavedViewError,
)
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    Obligation,
    ObligationDocument,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.triage.database import (
    count_queue_items,
    get_triage_setting,
    set_triage_setting,
)

router = APIRouter(prefix="/api/document-views", tags=["document-views"])
logger = logging.getLogger(__name__)
_MAX_CONCURRENT_PAPERLESS_COUNTS = 5
_BROWSE_GROUPS_KEY = "document_views.browse_groups"
_BROWSE_FIELD_SETTINGS_KEY = "document_views.display_fields"


class BrowseGroup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=120, pattern=r".*\S.*")
    view_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(max_length=1000)

    @model_validator(mode="after")
    def unique_views(self) -> BrowseGroup:
        if len(set(self.view_ids)) != len(self.view_ids):
            raise ValueError("Duplicate view ID in group")
        return self


class BrowseGroups(BaseModel):
    model_config = ConfigDict(extra="forbid")

    groups: list[BrowseGroup] = Field(max_length=200)

    @model_validator(mode="after")
    def unique_groups(self) -> BrowseGroups:
        if len({group.id for group in self.groups}) != len(self.groups):
            raise ValueError("Duplicate group ID")
        return self


class BrowseFieldRule(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject_id: Annotated[StrictInt, Field(gt=0)]
    field_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(max_length=500)

    @model_validator(mode="after")
    def unique_fields(self) -> BrowseFieldRule:
        if len(set(self.field_ids)) != len(self.field_ids):
            raise ValueError("Duplicate custom field ID")
        return self


class BrowseDetailFieldGroup(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    name: str = Field(min_length=1, max_length=120, pattern=r".*\S.*")
    field_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(max_length=500)
    visible: StrictBool = True

    @model_validator(mode="after")
    def unique_fields(self) -> BrowseDetailFieldGroup:
        if len(set(self.field_ids)) != len(self.field_ids):
            raise ValueError("Duplicate custom field ID in detail group")
        return self


class BrowseDetailFieldRule(BaseModel):
    model_config = ConfigDict(extra="forbid")

    subject_id: Annotated[StrictInt, Field(gt=0)]
    groups: list[BrowseDetailFieldGroup] = Field(max_length=100)

    @model_validator(mode="after")
    def unique_groups_and_fields(self) -> BrowseDetailFieldRule:
        if len({group.id for group in self.groups}) != len(self.groups):
            raise ValueError("Duplicate detail group ID")
        field_ids = [field_id for group in self.groups for field_id in group.field_ids]
        if len(set(field_ids)) != len(field_ids):
            raise ValueError("A custom field can belong to only one detail group")
        return self


class BrowseFieldSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_types: list[BrowseFieldRule] = Field(default_factory=list, max_length=1000)
    saved_views: list[BrowseFieldRule] = Field(default_factory=list, max_length=1000)
    detail_default: list[BrowseDetailFieldGroup] = Field(default_factory=list, max_length=100)
    detail_default_configured: StrictBool = False
    detail_document_types: list[BrowseDetailFieldRule] = Field(
        default_factory=list, max_length=1000
    )

    @model_validator(mode="after")
    def unique_subjects(self) -> BrowseFieldSettings:
        if any(
            len({rule.subject_id for rule in rules}) != len(rules)
            for rules in (self.document_types, self.saved_views)
        ):
            raise ValueError("Duplicate display-field rule")
        if len({group.id for group in self.detail_default}) != len(self.detail_default):
            raise ValueError("Duplicate default detail group ID")
        default_field_ids = [
            field_id for group in self.detail_default for field_id in group.field_ids
        ]
        if len(set(default_field_ids)) != len(default_field_ids):
            raise ValueError("A custom field can belong to only one default detail group")
        if len({rule.subject_id for rule in self.detail_document_types}) != len(
            self.detail_document_types
        ):
            raise ValueError("Duplicate detail-field rule")
        return self


class BrowseNamedItem(BaseModel):
    id: StrictInt
    name: str


class BrowseView(BrowseNamedItem):
    show_on_dashboard: StrictBool | None
    show_in_sidebar: StrictBool | None


class BrowseTag(BrowseNamedItem):
    colour: str | None = None
    color: str | None = None


class BrowseCatalog(BaseModel):
    views: list[BrowseView]
    correspondents: list[BrowseNamedItem]
    document_types: list[BrowseNamedItem]
    tags: list[BrowseTag]
    paperless_browser_url: str | None = None


class BrowseDocuments(BaseModel):
    results: list[dict[str, Any]]
    count: int
    next_page: int | None
    custom_fields_available: bool | None
    series_membership: dict[str, int | None] | None = None
    series_metadata_unavailable: bool | None = None
    series_metadata_error: dict[str, Any] | None = None


class BrowseIndicatorsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(max_length=100)


class BrowseBulkEditRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(min_length=1, max_length=100)
    method: Literal[
        "set_correspondent",
        "set_document_type",
        "set_storage_path",
        "add_tag",
        "remove_tag",
        "set_custom_field",
        "remove_custom_field",
    ]
    value: Annotated[StrictInt, Field(gt=0)] | None
    custom_value: Any = None
    identifier_class: AccountIdentifierClass | None = None

    @model_validator(mode="after")
    def validate_edit(self) -> BrowseBulkEditRequest:
        if len(set(self.document_ids)) != len(self.document_ids):
            raise ValueError("Duplicate document ID")
        if (
            self.method in {"add_tag", "remove_tag", "set_custom_field", "remove_custom_field"}
            and self.value is None
        ):
            raise ValueError("A tag or custom field is required")
        if self.method == "set_custom_field":
            if "custom_value" not in self.model_fields_set or self.custom_value is None:
                raise ValueError("A custom field value is required")
        elif "custom_value" in self.model_fields_set or "identifier_class" in self.model_fields_set:
            raise ValueError(
                "Custom field value and identifier type apply only when setting a field"
            )
        return self


class BrowseGroupingValuesRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[Annotated[StrictInt, Field(gt=0)]] = Field(max_length=100)
    group_by: Literal["obligation", "review_state"]


class BrowseRefinements(BaseModel):
    model_config = ConfigDict(extra="forbid")

    search: str | None = Field(default=None, min_length=1, max_length=4096, pattern=r".*\S.*")
    correspondent: Annotated[StrictInt | None, Field(gt=0)] = None
    document_type: Annotated[StrictInt | None, Field(gt=0)] = None
    tag: Annotated[StrictInt | None, Field(gt=0)] = None
    ordering: str | None = None

    @model_validator(mode="after")
    def validate_ordering(self) -> BrowseRefinements:
        if self.ordering is not None:
            if self.ordering not in {
                "created",
                "+created",
                "-created",
                "added",
                "+added",
                "-added",
                "title",
                "+title",
                "-title",
            }:
                raise ValueError(
                    "Ordering must be created, added, or title, optionally prefixed by + or -"
                )
            self.ordering = self.ordering.removeprefix("+")
        return self

    def refinement_args(self) -> dict[str, Any]:
        return self.model_dump(
            include={"search", "correspondent", "document_type", "tag", "ordering"}
        )


class BrowseViewPreviewRequest(BrowseRefinements):
    saved_view: Annotated[StrictInt | None, Field(gt=0)] = None


class BrowseViewCreateRequest(BrowseViewPreviewRequest):
    name: str = Field(min_length=1, max_length=128, pattern=r".*\S.*")
    expected_revision: str | None = Field(default=None, min_length=64, max_length=64)

    @model_validator(mode="after")
    def validate_revision(self) -> BrowseViewCreateRequest:
        if (self.saved_view is None) != (self.expected_revision is None):
            raise ValueError("expected_revision is required exactly when saved_view is provided")
        return self


class BrowseViewUpdateRequest(BrowseRefinements):
    expected_revision: str = Field(min_length=64, max_length=64)


class BrowseViewPreview(BaseModel):
    source_id: int | None
    revision: str | None
    can_update: bool | None
    writes_enabled: bool
    filter_rules: list[dict[str, Any]]
    sort_field: str
    sort_reverse: bool


class BrowseViewWriteResponse(BaseModel):
    id: int
    name: str
    revision: str
    can_update: bool | None
    filter_rules: list[dict[str, Any]]
    sort_field: str
    sort_reverse: bool


def _browse_error(exc: Exception) -> HTTPException:
    if isinstance(exc, SeriesBrowseError):
        return HTTPException(409, detail={"code": "series_filter_unavailable", "message": str(exc)})
    if isinstance(exc, SavedViewWriteConflict):
        return HTTPException(409, detail={"code": "saved_view_changed", "message": str(exc)})
    if isinstance(exc, SavedViewWriteForbidden):
        return HTTPException(403, detail={"code": "saved_view_forbidden", "message": str(exc)})
    if isinstance(exc, SavedViewWriteUnconfirmed):
        return HTTPException(
            502, detail={"code": "paperless_write_unconfirmed", "message": str(exc)}
        )
    if isinstance(exc, UnsupportedSavedViewError):
        return HTTPException(422, detail={"code": "saved_view_unsupported", "message": str(exc)})
    if isinstance(exc, httpx.HTTPStatusError):
        status = exc.response.status_code
        if status == 400:
            return HTTPException(
                422,
                detail={
                    "code": "paperless_rejected",
                    "message": "Paperless rejected the saved view or document query.",
                },
            )
        if status == 409:
            return HTTPException(
                409,
                detail={
                    "code": "paperless_conflict",
                    "message": "Paperless rejected a conflicting change.",
                },
            )
        if status in (403, 404):
            return HTTPException(
                status,
                detail={
                    "code": "paperless_request_failed",
                    "message": "Paperless denied or could not find the requested resource or page.",
                },
            )
    return HTTPException(
        502,
        detail={
            "code": "paperless_unavailable",
            "message": "Paperless returned an error or invalid response.",
        },
    )


def _require_paperless_writes(request: Request) -> None:
    if not request.app.state.hub_settings.write_to_paperless:
        raise HTTPException(
            403,
            detail={
                "code": "paperless_writes_disabled",
                "message": "Enable Paperless writes before making changes.",
            },
        )


@router.post("/browse/views/preview", response_model=BrowseViewPreview)
async def preview_browse_view(
    request: Request, body: BrowseViewPreviewRequest
) -> BrowseViewPreview:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        preview = await paperless.preview_browse_view(
            saved_view=body.saved_view,
            **body.refinement_args(),
        )
        return BrowseViewPreview.model_validate(
            {
                **preview,
                "writes_enabled": bool(request.app.state.hub_settings.write_to_paperless),
            }
        )
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValidationError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.post("/browse/views", response_model=BrowseViewWriteResponse, status_code=201)
async def create_browse_view(
    request: Request, body: BrowseViewCreateRequest
) -> BrowseViewWriteResponse:
    _require_paperless_writes(request)
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        return BrowseViewWriteResponse.model_validate(
            await paperless.write_browse_view(
                source_id=body.saved_view,
                expected_revision=body.expected_revision,
                name=body.name,
                update=False,
                refinements=body.refinement_args(),
            )
        )
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValidationError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.put("/browse/views/{view_id}", response_model=BrowseViewWriteResponse)
async def update_browse_view(
    request: Request, body: BrowseViewUpdateRequest, view_id: Annotated[int, Field(gt=0)]
) -> BrowseViewWriteResponse:
    _require_paperless_writes(request)
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        return BrowseViewWriteResponse.model_validate(
            await paperless.write_browse_view(
                source_id=view_id,
                expected_revision=body.expected_revision,
                name=None,
                update=True,
                refinements=body.refinement_args(),
            )
        )
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValidationError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.get("/browse/storage-paths", response_model=list[BrowseNamedItem])
async def browse_storage_paths(request: Request) -> list[BrowseNamedItem]:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        return [
            BrowseNamedItem.model_validate(item) for item in await paperless.list_storage_paths()
        ]
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValidationError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


async def _bulk_custom_field_definitions(paperless: PaperlessClient) -> list[dict[str, Any]]:
    definitions = await paperless.list_custom_fields()
    if not isinstance(definitions, list):
        raise ValueError("Invalid Paperless custom-field catalog")
    valid = [
        item
        for item in definitions
        if isinstance(item, dict)
        and type(item.get("id")) is int
        and item["id"] > 0
        and isinstance(item.get("name"), str)
        and item["name"].strip()
    ]
    if len({item["id"] for item in valid}) != len(valid):
        raise ValueError("Duplicate Paperless custom-field ID")
    return valid


def _bulk_custom_field_editable(definition: dict[str, Any]) -> bool:
    # Older Paperless bulk endpoints do not validate reciprocal link permissions.
    return definition.get("data_type") != "documentlink" and _custom_field_editable(definition)


def _validate_bulk_custom_constraints(definition: dict[str, Any], value: Any) -> None:
    field_type = definition.get("data_type")
    valid = True
    if field_type == "string":
        valid = len(value) <= 128
    elif field_type == "integer":
        valid = -(2**31) <= value < 2**31
    elif field_type in {"float", "decimal"}:
        valid = math.isfinite(float(Decimal(str(value))))
    elif field_type == "url":
        try:
            url = TypeAdapter(AnyUrl).validate_python(value)
            valid = len(value) <= 200 and url.scheme in {"http", "https", "ftp", "ftps"}
        except ValidationError:
            valid = False
    elif field_type == "select":
        valid = len(str(value)) <= 16
    elif field_type == "monetary":
        text = str(value)
        if re.fullmatch(r"[A-Z]{3}-?\d+\.\d{1,2}", text):
            valid = len(text) <= 128 and len(text[3:].lstrip("-").split(".")[0]) <= 63
        else:
            number = Decimal(text)
            _, digits, exponent = number.as_tuple()
            decimal_places = max(-exponent, 0)
            total_digits = max(len(digits) + max(exponent, 0), decimal_places)
            valid = len(text) <= 128 and total_digits <= 12 and decimal_places <= 2
    if not valid:
        raise HTTPException(
            422,
            detail={
                "code": "invalid_custom_field_value",
                "message": f"Invalid value for custom field {definition['name']}.",
                "field_ids": [definition["id"]],
            },
        )


@router.get("/browse/bulk-custom-fields")
async def browse_bulk_custom_fields(request: Request) -> dict[str, list[dict[str, Any]]]:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        definitions = await _bulk_custom_field_definitions(paperless)
        fields = []
        for item in definitions:
            matched = _metadata_spec_by_name(item["name"])
            fields.append(
                {
                    "id": item["id"],
                    "name": item["name"],
                    "data_type": item.get("data_type"),
                    "editable": _bulk_custom_field_editable(item),
                    "is_account_identifier": bool(
                        matched and matched[0] is MetadataFieldKey.ACCOUNT_IDENTIFIER
                    ),
                    "options": _ordinary_select_options(item)
                    if item.get("data_type") == "select"
                    else [],
                }
            )
        return {"custom_fields": fields}
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValueError, TypeError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.post("/browse/bulk-edit", status_code=202)
async def browse_bulk_edit(request: Request, body: BrowseBulkEditRequest) -> dict[str, str]:
    _require_paperless_writes(request)
    parameter = {
        "set_correspondent": "correspondent",
        "set_document_type": "document_type",
        "set_storage_path": "storage_path",
        "add_tag": "tag",
        "remove_tag": "tag",
    }.get(body.method)
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        method = body.method
        if parameter is None:
            try:
                definitions = await _bulk_custom_field_definitions(paperless)
            except (
                PaperlessError,
                CircuitOpenError,
                httpx.HTTPError,
                ValueError,
                TypeError,
            ) as exc:
                raise HTTPException(
                    503,
                    detail={
                        "code": "custom_field_catalog_unavailable",
                        "message": "Could not verify Paperless custom fields; no changes were submitted.",
                    },
                ) from exc
            definition = next((item for item in definitions if item["id"] == body.value), None)
            if definition is None or not _bulk_custom_field_editable(definition):
                raise HTTPException(
                    422,
                    detail={
                        "code": "custom_field_not_editable",
                        "message": "This custom field is unavailable or read-only in OWL.",
                    },
                )
            method = "modify_custom_fields"
            if body.method == "remove_custom_field":
                parameters = {"add_custom_fields": {}, "remove_custom_fields": [body.value]}
            else:
                matched = _metadata_spec_by_name(definition["name"])
                if body.identifier_class is not None and (
                    not matched or matched[0] is not MetadataFieldKey.ACCOUNT_IDENTIFIER
                ):
                    raise HTTPException(
                        422,
                        detail={
                            "code": "invalid_identifier_type",
                            "message": "Identifier type applies only to Account Identifier.",
                        },
                    )
                field_id, normalized = _validate_custom_field_value(
                    definition, body.custom_value, body.identifier_class, definitions
                )
                if field_id != body.value or normalized is None:
                    raise HTTPException(
                        422,
                        detail={
                            "code": "invalid_custom_field_value",
                            "message": "Choose a valid, non-empty custom field value.",
                        },
                    )
                _validate_bulk_custom_constraints(definition, normalized)
                parameters = {
                    "add_custom_fields": {str(field_id): normalized},
                    "remove_custom_fields": [],
                }
        else:
            parameters = {parameter: body.value}
        response = await paperless.submit_document_bulk_edit(body.document_ids, method, parameters)
        if response.status_code in {401, 403, 404, 422}:
            raise HTTPException(
                response.status_code,
                detail={
                    "code": "paperless_rejected",
                    "message": "Paperless rejected the bulk edit. Check permissions and selection.",
                },
            )
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if (
            not response.is_success
            or not isinstance(payload, dict)
            or payload.get("result") != "OK"
        ):
            raise PaperlessError("Paperless did not confirm the bulk edit")
        # Older Paperless releases complete bulk edits synchronously without a task ID.
        if "task_id" not in payload:
            return {"status": "completed"}
        if not isinstance(payload["task_id"], str) or not payload["task_id"].strip():
            raise PaperlessError("Paperless did not confirm the bulk edit task")
        return {"task_id": payload["task_id"]}
    except (PaperlessError, CircuitOpenError, httpx.HTTPError) as exc:
        raise HTTPException(
            502,
            detail={
                "code": "paperless_write_unconfirmed",
                "message": (
                    "The bulk edit may have been submitted. "
                    "Check the documents and Paperless tasks before retrying."
                ),
            },
        ) from exc
    finally:
        await paperless.aclose()


@router.get("/browse/bulk-edit/task")
async def browse_bulk_edit_task(
    request: Request, task_id: str = Query(min_length=1, max_length=200)
) -> dict[str, str]:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        task = await paperless.get_task(task_id)
        if not isinstance(task, dict) or task.get("task_id") != task_id:
            return {"status": "pending"}
        status = task.get("status")
        if status not in {"success", "failure", "revoked"}:
            return {"status": "pending"}
        return {"status": status}
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValueError, TypeError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.get("/browse/catalog", response_model=BrowseCatalog)
async def browse_catalog(request: Request) -> BrowseCatalog:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        catalog = await paperless.browse_catalog()
        return BrowseCatalog.model_validate(
            {
                **catalog,
                "paperless_browser_url": request.app.state.hub_settings.paperless_browser_url,
            }
        )
    except (PaperlessError, CircuitOpenError, httpx.HTTPError, ValidationError) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.get("/browse/custom-fields")
async def browse_custom_fields(request: Request) -> dict[str, list[dict[str, Any]]]:
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        definitions = await paperless.list_custom_fields()
        if not isinstance(definitions, list):
            raise ValueError("Paperless returned an invalid custom-field catalog")
        return {
            "custom_fields": [
                {
                    "id": item["id"],
                    "name": item["name"],
                    "data_type": item.get("data_type"),
                }
                for item in definitions
                if isinstance(item, dict)
                and isinstance(item.get("id"), int)
                and not isinstance(item.get("id"), bool)
                and item["id"] > 0
                and isinstance(item.get("name"), str)
                and item["name"].strip()
            ]
        }
    except (
        PaperlessError,
        CircuitOpenError,
        httpx.HTTPError,
        RuntimeError,
        ValueError,
        ValidationError,
    ) as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


class SeriesBrowseSelection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    document_ids: list[Annotated[StrictInt, Field(gt=0)]] | None = Field(
        default=None, max_length=100_000
    )
    membership_revision: Annotated[StrictInt, Field(ge=0)]
    availability: Literal["available", "unavailable"] | None = None


def _transient_browse_error(error: Exception) -> bool:
    seen: set[int] = set()
    cause: BaseException | None = error
    while cause is not None and id(cause) not in seen:
        seen.add(id(cause))
        if isinstance(cause, (CircuitOpenError, httpx.TransportError)):
            return True
        if isinstance(cause, httpx.HTTPStatusError):
            return cause.response.status_code == 429 or cause.response.status_code >= 500
        cause = cause.__cause__
    return False


@router.post("/browse/documents", response_model=BrowseDocuments, response_model_exclude_unset=True)
@router.get("/browse/documents", response_model=BrowseDocuments, response_model_exclude_unset=True)
async def browse_documents(
    request: Request,
    saved_view: Annotated[int | None, Query(gt=0)] = None,
    search: Annotated[str | None, Query(min_length=1, max_length=4096, pattern=r".*\S.*")] = None,
    correspondent: Annotated[int | None, Query(gt=0)] = None,
    series: Annotated[str | None, Query(min_length=1, max_length=128)] = None,
    document_type: Annotated[int | None, Query(gt=0)] = None,
    tag: Annotated[int | None, Query(gt=0)] = None,
    ordering: str | None = None,
    page: Annotated[int, Query(ge=1)] = 1,
    page_size: Annotated[int, Query(ge=1, le=100)] = 25,
    include_custom_fields: bool = True,
    body: SeriesBrowseSelection | None = None,
) -> BrowseDocuments:
    if ordering in {"due", "+due", "-due"}:
        raise HTTPException(
            422,
            detail={
                "code": "due_ordering_unavailable",
                "message": "Due-date ordering cannot be verified for this Paperless deployment.",
            },
        )
    if ordering is not None and ordering not in {
        "created",
        "+created",
        "-created",
        "added",
        "+added",
        "-added",
        "title",
        "+title",
        "-title",
        "id",
        "-id",
    }:
        raise HTTPException(
            422,
            detail={
                "code": "ordering_unsupported",
                "message": "Ordering must be created, added, or title (optionally prefixed by + or -), or id/-id; due-date sorting is not supported.",
            },
        )
    if ordering and ordering.startswith("+"):
        ordering = ordering[1:]
    membership: set[int] | None = None
    revision: int | None = None
    membership_total: int | None = None
    if body is not None and series is None:
        raise HTTPException(422, detail="Series selection requires a series.")
    if series is not None:
        database = source_database(request)
        try:
            reviewed = database.get_series(series)
            if reviewed is None:
                raise HTTPException(
                    404,
                    detail={
                        "code": "document_series_not_found",
                        "message": "Reviewed series not found.",
                    },
                )
            if correspondent is not None and correspondent != reviewed.source_correspondent_id:
                raise HTTPException(
                    409,
                    detail={
                        "code": "series_correspondent_mismatch",
                        "message": "This series belongs to a different correspondent.",
                    },
                )
            # Membership belongs to OWL, even if Paperless changed the correspondent.
            correspondent = None
            membership = set(reviewed.document_ids)
            revision = reviewed.membership_revision
            membership_total = len(membership)
            if body is not None:
                if body.membership_revision != revision or (
                    body.document_ids is not None
                    and not set(body.document_ids).issubset(membership)
                ):
                    raise HTTPException(
                        409,
                        detail={
                            "code": "series_membership_changed",
                            "message": "Series membership changed; reload the series.",
                        },
                    )
                if body.document_ids is not None:
                    membership.intersection_update(body.document_ids)
        finally:
            database.close()
    paperless = make_paperless_client(request, timeout=15.0)
    try:
        try:
            stored_fields = get_triage_setting(_BROWSE_FIELD_SETTINGS_KEY)
            field_settings = (
                BrowseFieldSettings.model_validate_json(stored_fields)
                if stored_fields is not None
                else BrowseFieldSettings(document_types=[], saved_views=[])
            )
        except (SQLAlchemyError, ValidationError) as exc:
            raise HTTPException(
                503,
                detail={
                    "code": "display_fields_unavailable",
                    "message": "Stored display-field settings are unavailable or invalid.",
                },
            ) from exc
        result = BrowseDocuments.model_validate(
            await paperless.browse_documents(
                saved_view=saved_view,
                search=search,
                correspondent=correspondent,
                document_type=document_type,
                tag=tag,
                ordering=ordering,
                page=page,
                page_size=page_size,
                include_custom_fields=include_custom_fields,
                document_ids=membership,
                availability=body.availability if body is not None else None,
                display_fields_by_type={
                    rule.subject_id: rule.field_ids for rule in field_settings.document_types
                },
                display_fields_by_view={
                    rule.subject_id: rule.field_ids for rule in field_settings.saved_views
                },
                detail_groups_by_type={
                    rule.subject_id: [group.model_dump() for group in rule.groups]
                    for rule in field_settings.detail_document_types
                },
                detail_default_groups=[
                    group.model_dump() for group in field_settings.detail_default
                ],
                detail_default_configured=field_settings.detail_default_configured,
            )
        )
        if series is not None:
            database = source_database(request)
            try:
                reviewed = database.get_series(series)
                if reviewed is None or reviewed.membership_revision != revision:
                    raise HTTPException(
                        409,
                        detail={
                            "code": "series_membership_changed",
                            "message": "Series membership changed while loading; retry.",
                        },
                    )
            finally:
                database.close()
            assert result.series_membership is not None
            result.series_membership["revision"] = revision
            result.series_membership["total"] = membership_total
        return result
    except (CircuitOpenError, httpx.HTTPError, PaperlessError) as exc:
        if (
            not _transient_browse_error(exc)
            or membership is None
            or any(
                (
                    saved_view,
                    search,
                    document_type,
                    tag,
                    body.availability if body else None,
                )
            )
        ):
            raise _browse_error(exc) from exc
        logger.warning("Paperless series metadata unavailable: %s", exc)
        database = source_database(request)
        try:
            reviewed = database.get_series(series)
            if reviewed is None or reviewed.membership_revision != revision:
                raise HTTPException(
                    409,
                    detail={
                        "code": "series_membership_changed",
                        "message": "Series membership changed while loading; retry.",
                    },
                )
        finally:
            database.close()
        ids = sorted(membership)
        start = (page - 1) * page_size
        return BrowseDocuments(
            results=[
                {"id": item, "series_member_unavailable": True}
                for item in ids[start : start + page_size]
            ],
            count=len(ids),
            next_page=page + 1 if start + page_size < len(ids) else None,
            custom_fields_available=False,
            series_membership={
                "total": membership_total,
                "matching": len(ids),
                "unavailable": None,
                "revision": revision,
            },
            series_metadata_unavailable=True,
            series_metadata_error={
                "code": "paperless_unavailable",
                "message": "Paperless metadata is temporarily unavailable. Retry loading the series.",
                "retryable": True,
            },
        )
    except ValidationError as exc:
        raise _browse_error(exc) from exc
    finally:
        await paperless.aclose()


@router.post("/browse/indicators")
def browse_indicators(body: BrowseIndicatorsRequest) -> dict[str, list[int]]:
    """Identify documents with actionable OWL work; this is not a Paperless tag."""
    if not body.document_ids:
        return {"needs_attention": []}
    try:
        init_db()
        db = get_session()
        try:
            rows = (
                db.query(Action.document_id)
                .filter(
                    Action.document_id.in_(body.document_ids),
                    Action.action_ready.is_(True),
                    Action.status.in_(("pending", "acknowledged")),
                    Action.superseded_by_action_id.is_(None),
                )
                .distinct()
                .all()
            )
            return {"needs_attention": [row[0] for row in rows]}
        finally:
            db.close()
    except SQLAlchemyError as exc:
        raise HTTPException(
            503, detail={"message": "OWL action indicators are unavailable."}
        ) from exc


@router.post("/browse/grouping-values")
def browse_grouping_values(
    body: BrowseGroupingValuesRequest,
) -> dict[str, dict[str, dict[str, str]]]:
    if not body.document_ids:
        return {"values": {}}
    try:
        init_db()
        db = get_session()
        try:
            values: dict[int, set[str]] = {document_id: set() for document_id in body.document_ids}
            if body.group_by == "review_state":
                rows = (
                    db.query(Action.document_id, Action.review_state)
                    .filter(
                        Action.document_id.in_(body.document_ids),
                        Action.superseded_by_action_id.is_(None),
                    )
                    .all()
                )
                for document_id, review_state in rows:
                    values[document_id].add(review_state or "unknown")
                labels = {
                    "needs_review": "Needs review",
                    "ready": "Ready",
                    "resolved_no_action": "Resolved, no action",
                    "linked_document": "Linked document",
                    "source_deleted": "Source unavailable",
                }
                result = {}
                for document_id, states in values.items():
                    if not states:
                        result[str(document_id)] = {"key": "none", "label": "No OWL action"}
                    elif len(states) == 1:
                        state = next(iter(states))
                        result[str(document_id)] = {
                            "key": state,
                            "label": labels.get(state, "Other review state"),
                        }
                    else:
                        result[str(document_id)] = {
                            "key": "mixed",
                            "label": "Multiple review states",
                        }
            else:
                rows = (
                    db.query(
                        ObligationDocument.document_id,
                        Obligation.id,
                        Action.title,
                    )
                    .join(Obligation, Obligation.id == ObligationDocument.obligation_id)
                    .outerjoin(Action, Action.id == Obligation.primary_action_id)
                    .filter(
                        ObligationDocument.document_id.in_(body.document_ids),
                        ObligationDocument.excluded.is_(False),
                    )
                    .all()
                )
                obligation_labels: dict[int, dict[str, str]] = {
                    document_id: {} for document_id in body.document_ids
                }
                for document_id, obligation_id, title in rows:
                    obligation_labels[document_id][obligation_id] = title or "Linked obligation"

                direct_rows = (
                    db.query(Action.document_id, Action.obligation_id, Action.title)
                    .filter(
                        Action.document_id.in_(body.document_ids),
                        Action.obligation_id.isnot(None),
                        Action.superseded_by_action_id.is_(None),
                    )
                    .all()
                )
                for document_id, obligation_id, title in direct_rows:
                    obligation_labels[document_id][obligation_id] = title or "Linked obligation"

                result = {}
                for document_id, obligations in obligation_labels.items():
                    if not obligations:
                        result[str(document_id)] = {"key": "none", "label": "No linked obligation"}
                    elif len(obligations) == 1:
                        obligation_id, label = next(iter(obligations.items()))
                        result[str(document_id)] = {"key": obligation_id, "label": label}
                    else:
                        result[str(document_id)] = {
                            "key": "multiple",
                            "label": "Multiple linked obligations",
                        }
            return {"values": result}
        finally:
            db.close()
    except SQLAlchemyError as exc:
        raise HTTPException(
            503,
            detail={"message": "Document grouping information is unavailable."},
        ) from exc


@router.post("/browse/obligations")
def browse_obligations(body: BrowseIndicatorsRequest) -> dict[str, dict[str, dict[str, str]]]:
    if not body.document_ids:
        return {"obligations": {}}
    try:
        init_db()
        db = get_session()
        try:
            result: dict[str, dict[str, str]] = {}
            linked = (
                db.query(ObligationDocument.document_id, Obligation.id, Obligation.status)
                .join(Obligation, Obligation.id == ObligationDocument.obligation_id)
                .filter(
                    ObligationDocument.document_id.in_(body.document_ids),
                    ObligationDocument.excluded.is_(False),
                )
                .all()
            )
            direct = (
                db.query(Action.document_id, Obligation.id, Obligation.status)
                .join(Obligation, Obligation.id == Action.obligation_id)
                .filter(
                    Action.document_id.in_(body.document_ids),
                    Action.superseded_by_action_id.is_(None),
                )
                .all()
            )
            for document_id, obligation_id, status in [*linked, *direct]:
                result.setdefault(str(document_id), {})[obligation_id] = status
            return {"obligations": result}
        finally:
            db.close()
    except SQLAlchemyError as exc:
        raise HTTPException(
            503, detail={"message": "Obligation information is unavailable."}
        ) from exc


@router.get("/browse/groups", response_model=BrowseGroups)
def get_browse_groups() -> BrowseGroups:
    try:
        stored = get_triage_setting(_BROWSE_GROUPS_KEY)
        return (
            BrowseGroups.model_validate_json(stored)
            if stored is not None
            else BrowseGroups(groups=[])
        )
    except (SQLAlchemyError, ValidationError) as exc:
        raise HTTPException(
            503,
            detail={
                "code": "groups_unavailable",
                "message": "Stored groups are unavailable or invalid.",
            },
        ) from exc


@router.put("/browse/groups", response_model=BrowseGroups)
def put_browse_groups(body: BrowseGroups) -> BrowseGroups:
    try:
        set_triage_setting(_BROWSE_GROUPS_KEY, json.dumps(body.model_dump()))
    except SQLAlchemyError as exc:
        raise HTTPException(
            503, detail={"code": "groups_unavailable", "message": "Could not save groups."}
        ) from exc
    return body


@router.get("/browse/field-settings", response_model=BrowseFieldSettings)
def get_browse_field_settings() -> BrowseFieldSettings:
    try:
        stored = get_triage_setting(_BROWSE_FIELD_SETTINGS_KEY)
        return (
            BrowseFieldSettings.model_validate_json(stored)
            if stored is not None
            else BrowseFieldSettings(document_types=[], saved_views=[])
        )
    except (SQLAlchemyError, ValidationError) as exc:
        raise HTTPException(
            503,
            detail={
                "code": "display_fields_unavailable",
                "message": "Stored display-field settings are unavailable or invalid.",
            },
        ) from exc


@router.put("/browse/field-settings", response_model=BrowseFieldSettings)
def put_browse_field_settings(body: BrowseFieldSettings) -> BrowseFieldSettings:
    try:
        set_triage_setting(_BROWSE_FIELD_SETTINGS_KEY, json.dumps(body.model_dump()))
    except SQLAlchemyError as exc:
        raise HTTPException(
            503,
            detail={
                "code": "display_fields_unavailable",
                "message": "Could not save display-field settings.",
            },
        ) from exc
    return body


class ViewAvailability(str, Enum):
    READY = "ready"
    UNAVAILABLE = "unavailable"
    UNSUPPORTED = "unsupported"


class DocumentViewError(BaseModel):
    code: str
    message: str


class DocumentViewResponse(BaseModel):
    id: str
    label: str
    description: str | None
    provider: ViewProvider
    source_id: int | str
    launch: ViewLaunch
    href: str | None
    count: int | None
    availability: ViewAvailability
    checked_at: datetime
    error: DocumentViewError | None = None


class DocumentViewGroupResponse(BaseModel):
    id: str
    label: str
    description: str | None
    default_expanded: bool
    views: list[DocumentViewResponse]


class DocumentViewCatalogResponse(BaseModel):
    configured: bool
    generated_at: datetime
    groups: list[DocumentViewGroupResponse]


def _view_error(
    view: DocumentViewConfig,
    checked_at: datetime,
    code: str,
    message: str,
    *,
    availability: ViewAvailability = ViewAvailability.UNAVAILABLE,
    href: str | None = None,
) -> DocumentViewResponse:
    return DocumentViewResponse(
        id=view.id,
        label=view.label,
        description=view.description,
        provider=view.provider,
        source_id=view.resolved_source_id,
        launch=view.resolved_launch,
        href=href,
        count=None,
        availability=availability,
        checked_at=checked_at,
        error=DocumentViewError(code=code, message=message),
    )


async def _resolve_view(
    view: DocumentViewConfig,
    *,
    paperless: PaperlessClient | None,
    paperless_browser_url: str | None,
    paperless_setup_error: DocumentViewError | None,
    semaphore: asyncio.Semaphore,
) -> DocumentViewResponse:
    checked_at = datetime.now(UTC)
    if view.provider is ViewProvider.OWL:
        definition = OWL_VIEW_DEFINITIONS[str(view.source_id)]
        try:
            count = count_queue_items(item_type=definition.item_type)
        except SQLAlchemyError:
            return _view_error(
                view,
                checked_at,
                "owl_view_unavailable",
                "The OWL data source is temporarily unavailable for this view.",
                href=definition.route,
            )
        return DocumentViewResponse(
            id=view.id,
            label=view.label,
            description=view.description,
            provider=view.provider,
            source_id=view.resolved_source_id,
            launch=view.resolved_launch,
            href=definition.route,
            count=count,
            availability=ViewAvailability.READY,
            checked_at=checked_at,
        )

    href = (
        view.resolved_owl_route
        if view.resolved_launch is ViewLaunch.OWL
        else (
            f"{paperless_browser_url}/view/{view.source_id}"
            if paperless_browser_url is not None
            else None
        )
    )
    if paperless is None:
        error = paperless_setup_error or DocumentViewError(
            code="paperless_not_configured",
            message="Paperless connection settings are incomplete.",
        )
        return _view_error(view, checked_at, error.code, error.message, href=href)
    try:
        async with semaphore:
            count = await paperless.count_documents_for_saved_view(int(view.source_id))
    except UnsupportedSavedViewError:
        return _view_error(
            view,
            checked_at,
            "saved_view_unsupported",
            "This saved view uses filter rules OWL cannot safely count.",
            availability=ViewAvailability.UNSUPPORTED,
            href=href,
        )
    except httpx.HTTPStatusError as exc:
        if exc.response.status_code == 403:
            code = "saved_view_forbidden"
            message = "The OWL Paperless token cannot access this saved view."
        elif exc.response.status_code == 404:
            code = "saved_view_not_found"
            message = "The configured Paperless saved view no longer exists."
        else:
            code = "paperless_request_failed"
            message = "Paperless could not return this view count."
        return _view_error(view, checked_at, code, message, href=href)
    except (CircuitOpenError, PaperlessError, httpx.RequestError):
        return _view_error(
            view,
            checked_at,
            "paperless_unavailable",
            "Paperless is temporarily unavailable for this view.",
            href=href,
        )
    return DocumentViewResponse(
        id=view.id,
        label=view.label,
        description=view.description,
        provider=view.provider,
        source_id=view.resolved_source_id,
        launch=view.resolved_launch,
        href=href,
        count=count,
        availability=ViewAvailability.READY,
        checked_at=checked_at,
    )


async def _resolve_group(
    group: DocumentViewGroupConfig,
    *,
    paperless: PaperlessClient | None,
    paperless_browser_url: str | None,
    paperless_setup_error: DocumentViewError | None,
    semaphore: asyncio.Semaphore,
) -> DocumentViewGroupResponse:
    views = await asyncio.gather(
        *(
            _resolve_view(
                view,
                paperless=paperless,
                paperless_browser_url=paperless_browser_url,
                paperless_setup_error=paperless_setup_error,
                semaphore=semaphore,
            )
            for view in group.views
        )
    )
    return DocumentViewGroupResponse(
        id=group.id,
        label=group.label,
        description=group.description,
        default_expanded=group.default_expanded,
        views=list(views),
    )


@router.get("", response_model=DocumentViewCatalogResponse)
async def list_document_views(request: Request) -> DocumentViewCatalogResponse:
    """Resolve the configured view allowlist without returning document metadata."""
    catalog = request.app.state.document_views_config
    has_paperless_views = any(
        view.provider is ViewProvider.PAPERLESS for group in catalog.groups for view in group.views
    )
    paperless: PaperlessClient | None = None
    paperless_setup_error: DocumentViewError | None = None
    if has_paperless_views:
        try:
            paperless = make_paperless_client(request, timeout=15.0)
        except HTTPException as exc:
            if exc.status_code != 503:
                raise
            paperless_setup_error = DocumentViewError(
                code="paperless_not_configured",
                message="Paperless connection settings are incomplete.",
            )

    semaphore = asyncio.Semaphore(_MAX_CONCURRENT_PAPERLESS_COUNTS)
    try:
        groups = list(
            await asyncio.gather(
                *(
                    _resolve_group(
                        group,
                        paperless=paperless,
                        paperless_browser_url=request.app.state.hub_settings.paperless_browser_url,
                        paperless_setup_error=paperless_setup_error,
                        semaphore=semaphore,
                    )
                    for group in catalog.groups
                )
            )
        )
    finally:
        if paperless is not None:
            await paperless.aclose()

    return DocumentViewCatalogResponse(
        configured=request.app.state.document_views_configured,
        generated_at=datetime.now(UTC),
        groups=groups,
    )


__all__ = ["router"]
