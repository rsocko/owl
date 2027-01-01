"""Paperless-ngx async API client — shared across all Document Intelligence Hub modules.

Provides:
- Document CRUD (list, fetch, update, paginated queries)
- Tag resolution (name ↔ ID)
- Correspondent resolution
- Custom fields (list, create, update)
- Saved views
- Document versions (upload/list/delete/label) — issue #18 slice 2
- Connection health check
- Fixture loading for tests
- Automatic retry with exponential backoff for transient errors
"""

from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import mimetypes
import secrets
import time
from collections.abc import AsyncIterator, Callable, Coroutine
from contextlib import asynccontextmanager
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from pathlib import Path
from typing import Any, Literal

import httpx

from doc_intelligence_hub.core.paperless.shared import (
    add_paperless_observer as add_paperless_observer,
)
from doc_intelligence_hub.core.paperless.shared import (
    cached_taxonomy,
    emit,
    instrument,
    pooled_client,
)
from doc_intelligence_hub.core.paperless.shared import (
    close_shared_paperless_clients as close_shared_paperless_clients,
)
from doc_intelligence_hub.core.paperless.tags import TagNames
from doc_intelligence_hub.core.resilience import (
    CircuitOpenError,
    PaperlessError,
    UnsupportedSavedViewError,
    get_circuit_breaker,
)

logger = logging.getLogger(__name__)

# Cache identities are process-local; a secret key prevents an exposed cache
# key from becoming an offline verifier for a guessed credential.
_CACHE_IDENTITY_KEY = secrets.token_bytes(32)

# Every document serializer field except the OCR `content`.
_DOCUMENT_METADATA_FIELDS = (
    "id,correspondent,document_type,storage_path,title,tags,created,created_date,modified,"
    "added,deleted_at,archive_serial_number,original_file_name,archived_file_name,owner,"
    "user_can_change,is_shared_by_requester,notes,custom_fields,page_count,mime_type"
)

_SAFE_UPLOAD_EXTENSIONS = {
    "application/pdf": ".pdf",
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/tiff": ".tiff",
}

# HTTP methods that are safe to retry (idempotent)
_IDEMPOTENT_METHODS = frozenset({"GET", "HEAD", "PUT", "DELETE", "OPTIONS"})

# Status codes that indicate transient server issues
_TRANSIENT_STATUS_CODES = frozenset({408, 429, 500, 502, 503, 504})

_SAVED_VIEW_NULLABLE_ID_RULES = {
    3: ("correspondent__id", "correspondent__isnull"),
    4: ("document_type__id", "document_type__isnull"),
    25: ("storage_path__id", "storage_path__isnull"),
}
_SAVED_VIEW_MULTI_ID_RULES = {
    6: "tags__id__all",
    17: "tags__id__none",
    26: "correspondent__id__in",
}
_SAVED_VIEW_BOOLEAN_RULES = {
    7: "is_tagged",
    50: "has_duplicates",
}
_SAVED_VIEW_STRING_RULES = {20: "query"}
_SAVED_VIEW_CUSTOM_FIELD_QUERY_RULE = 42
_CUSTOM_FIELD_QUERY_MAX_DEPTH = 10
_CUSTOM_FIELD_QUERY_MAX_ATOMS = 20
_CUSTOM_FIELD_QUERY_LOGICAL_OPERATORS = frozenset({"and", "or", "not"})
_CUSTOM_FIELD_QUERY_OPERATORS = frozenset(
    {
        "contains",
        "exact",
        "exists",
        "gt",
        "gte",
        "icontains",
        "iendswith",
        "in",
        "isnull",
        "istartswith",
        "lt",
        "lte",
        "range",
    }
)


class PaperlessRevisionConflict(PaperlessError):
    """Raised when Paperless changed after the caller loaded a document."""

    def __init__(
        self,
        *,
        expected_modified: str | None,
        current_document: dict[str, Any],
    ) -> None:
        super().__init__("Paperless document revision changed", status_code=409)
        self.expected_modified = expected_modified
        self.current_document = current_document


class SavedViewWriteConflict(PaperlessError):
    """A saved view changed since the caller previewed it."""


class SavedViewWriteForbidden(PaperlessError):
    """Paperless did not confirm permission to change this view."""


class SavedViewWriteUnconfirmed(PaperlessError):
    """Paperless may have saved the view, but OWL could not confirm the result."""


class SeriesBrowseError(PaperlessError):
    """A complete, stable series-filtered browse result could not be verified."""


def _saved_view_revision(view: dict[str, Any]) -> str:
    encoded = json.dumps(view, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(encoded.encode("utf-8")).hexdigest()


_CUSTOM_FIELD_QUERY_DATE_COMPONENTS = frozenset(
    {
        "day",
        "iso_week_day",
        "iso_year",
        "month",
        "quarter",
        "week",
        "week_day",
        "year",
    }
)


@dataclass(frozen=True)
class PaperlessPage:
    """One bounded page from a Paperless list endpoint."""

    results: tuple[dict, ...]
    next_cursor: str | None
    total_count: int


def _equivalent_field_value(actual: Any, expected: Any, *, numeric: bool = False) -> bool:
    if actual == expected:
        return True
    if (
        numeric
        and isinstance(actual, (str, int, float))
        and isinstance(expected, (str, int, float))
    ):
        try:
            return Decimal(str(actual)) == Decimal(str(expected))
        except InvalidOperation:
            return False
    return False


def _saved_view_filter_params(filter_rules: Any) -> dict[str, Any]:
    """Translate supported Paperless saved-view rules into document query params."""
    if not isinstance(filter_rules, list) or not filter_rules:
        raise PaperlessError("Saved view has no usable filter rules")

    params: dict[str, Any] = {}
    multi_values: dict[str, list[str]] = {}
    single_rule_types: set[int] = set()
    for index, rule in enumerate(filter_rules):
        if not isinstance(rule, dict):
            raise PaperlessError(f"Saved view rule {index} is malformed")
        rule_type = rule.get("rule_type")
        if isinstance(rule_type, bool) or not isinstance(rule_type, int):
            raise PaperlessError(f"Saved view rule {index} has an invalid rule type")
        value = rule.get("value")

        if rule_type in _SAVED_VIEW_NULLABLE_ID_RULES:
            if rule_type in single_rule_types:
                raise PaperlessError(f"Saved view rule {index} duplicates rule type {rule_type}")
            single_rule_types.add(rule_type)
            filter_param, null_param = _SAVED_VIEW_NULLABLE_ID_RULES[rule_type]
            if value is None:
                target_param, rendered = null_param, 1
            elif isinstance(value, str) and value.strip() == "-1":
                target_param, rendered = null_param, 0
            else:
                target_param = filter_param
                rendered = _saved_view_positive_ids(value, index, allow_multiple=False)[0]
            if target_param in params:
                raise PaperlessError(f"Saved view rule {index} duplicates {target_param}")
            params[target_param] = rendered
            continue

        if rule_type in _SAVED_VIEW_MULTI_ID_RULES:
            target_param = _SAVED_VIEW_MULTI_ID_RULES[rule_type]
            multi_values.setdefault(target_param, []).extend(
                _saved_view_positive_ids(value, index, allow_multiple=True)
            )
            continue

        if rule_type in _SAVED_VIEW_BOOLEAN_RULES:
            target_param = _SAVED_VIEW_BOOLEAN_RULES[rule_type]
            if target_param in params:
                raise PaperlessError(f"Saved view rule {index} duplicates {target_param}")
            if isinstance(value, bool):
                rendered_bool = value
            elif isinstance(value, str) and value.strip().lower() in {"true", "1", "false", "0"}:
                rendered_bool = value.strip().lower() in {"true", "1"}
            else:
                raise PaperlessError(f"Saved view rule {index} has an invalid boolean value")
            params[target_param] = 1 if rendered_bool else 0
            continue

        if rule_type in _SAVED_VIEW_STRING_RULES:
            target_param = _SAVED_VIEW_STRING_RULES[rule_type]
            if target_param in params:
                raise PaperlessError(f"Saved view rule {index} duplicates {target_param}")
            if not isinstance(value, str) or not value.strip():
                raise PaperlessError(f"Saved view rule {index} has an invalid string value")
            params[target_param] = value.strip()
            continue

        if rule_type == _SAVED_VIEW_CUSTOM_FIELD_QUERY_RULE:
            target_param = "custom_field_query"
            if target_param in params:
                raise PaperlessError(f"Saved view rule {index} duplicates rule type {rule_type}")
            params[target_param] = _validated_custom_field_query(value, index)
            continue

        raise PaperlessError(f"Saved view rule type {rule_type} is not supported")

    params.update({key: ",".join(values) for key, values in multi_values.items()})
    return params


def _validated_custom_field_query(value: Any, rule_index: int) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PaperlessError(f"Saved view rule {rule_index} has an invalid custom field query")

    try:
        expression = json.loads(
            value,
            parse_constant=lambda _constant: (_ for _ in ()).throw(ValueError()),
        )
    except (json.JSONDecodeError, ValueError):
        raise PaperlessError(
            f"Saved view rule {rule_index} has an invalid custom field query"
        ) from None

    atom_count = 0

    def validate(node: Any, depth: int) -> None:
        nonlocal atom_count
        if depth > _CUSTOM_FIELD_QUERY_MAX_DEPTH:
            raise PaperlessError(
                f"Saved view rule {rule_index} custom field query exceeds maximum depth"
            )
        if not isinstance(node, list):
            raise PaperlessError(
                f"Saved view rule {rule_index} has an invalid custom field query expression"
            )

        if len(node) == 2:
            logical_operator, operands = node
            if (
                not isinstance(logical_operator, str)
                or logical_operator.lower() not in _CUSTOM_FIELD_QUERY_LOGICAL_OPERATORS
            ):
                raise PaperlessError(
                    f"Saved view rule {rule_index} has an unsupported logical operator"
                )
            if logical_operator.lower() == "not":
                validate(operands, depth + 1)
                return
            if not isinstance(operands, list) or not operands:
                raise PaperlessError(
                    f"Saved view rule {rule_index} has an invalid custom field query expression"
                )
            for operand in operands:
                validate(operand, depth + 1)
            return

        if len(node) != 3:
            raise PaperlessError(
                f"Saved view rule {rule_index} has an invalid custom field query expression"
            )

        field_name, operator_name, operand = node
        if not isinstance(field_name, str) or not field_name:
            raise PaperlessError(
                f"Saved view rule {rule_index} custom field query requires a field name"
            )
        if not isinstance(operator_name, str):
            raise PaperlessError(
                f"Saved view rule {rule_index} has an unsupported custom field operator"
            )

        operator_parts = operator_name.split("__")
        if len(operator_parts) == 1:
            operator = operator_parts[0]
        elif len(operator_parts) == 2 and operator_parts[0] in _CUSTOM_FIELD_QUERY_DATE_COMPONENTS:
            operator = operator_parts[1]
        else:
            raise PaperlessError(
                f"Saved view rule {rule_index} has an unsupported custom field operator"
            )
        if operator not in _CUSTOM_FIELD_QUERY_OPERATORS:
            raise PaperlessError(
                f"Saved view rule {rule_index} has an unsupported custom field operator"
            )

        if operator in {"exists", "isnull"}:
            valid_operand = isinstance(operand, bool)
        elif operator in {"icontains", "iendswith", "istartswith"}:
            valid_operand = isinstance(operand, str)
        elif operator == "in":
            valid_operand = (
                isinstance(operand, list)
                and bool(operand)
                and all(_is_custom_field_query_scalar(item) for item in operand)
            )
        elif operator == "range":
            valid_operand = (
                isinstance(operand, list)
                and len(operand) == 2
                and all(_is_custom_field_query_scalar(item) for item in operand)
            )
        elif operator == "contains":
            valid_operand = isinstance(operand, list) and all(
                isinstance(item, int) and not isinstance(item, bool) for item in operand
            )
        else:
            valid_operand = _is_custom_field_query_scalar(operand)
        if not valid_operand:
            raise PaperlessError(
                f"Saved view rule {rule_index} has an invalid custom field query operand"
            )

        atom_count += 1
        if atom_count > _CUSTOM_FIELD_QUERY_MAX_ATOMS:
            raise PaperlessError(
                f"Saved view rule {rule_index} custom field query has too many conditions"
            )

    validate(expression, 1)
    return value


def _is_custom_field_query_scalar(value: Any) -> bool:
    return isinstance(value, (str, int, float, bool)) and not (
        isinstance(value, float) and not (-float("inf") < value < float("inf"))
    )


def _saved_view_positive_ids(value: Any, rule_index: int, *, allow_multiple: bool) -> list[str]:
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise PaperlessError(f"Saved view rule {rule_index} has an invalid ID value")
    parts = str(value).split(",") if allow_multiple else [str(value)]
    rendered: list[str] = []
    for part in parts:
        candidate = part.strip()
        if not candidate.isdigit() or int(candidate) <= 0:
            raise PaperlessError(f"Saved view rule {rule_index} has an invalid ID value")
        rendered.append(str(int(candidate)))
    return rendered


def _refine_saved_view(
    params: dict[str, Any],
    *,
    search: str | None,
    correspondent: int | None,
    document_type: int | None,
    tag: int | None,
) -> None:
    """Conjoin representable refinements without replacing saved constraints."""
    for field, selected in (("correspondent", correspondent), ("document_type", document_type)):
        if selected is None:
            continue
        exact_key = f"{field}__id"
        null_key = f"{field}__isnull"
        in_key = f"{field}__id__in"
        if (
            (exact_key in params and params[exact_key] != str(selected))
            or params.get(null_key) == 1
            or (in_key in params and str(selected) not in params[in_key].split(","))
        ):
            raise UnsupportedSavedViewError(f"{field} conflicts with the saved view")
        params[exact_key] = str(selected)

    if tag is not None:
        selected_tag = str(tag)
        if params.get("is_tagged") == 0 or selected_tag in params.get("tags__id__none", "").split(
            ","
        ):
            raise UnsupportedSavedViewError("tag conflicts with the saved view")
        tags = params.get("tags__id__all", "").split(",") if "tags__id__all" in params else []
        if selected_tag not in tags:
            tags.append(selected_tag)
        params["tags__id__all"] = ",".join(tags)

    if search is not None:
        if "query" in params and params["query"] != search:
            raise UnsupportedSavedViewError(
                "search cannot be combined with the saved view's existing query"
            )
        params["query"] = search


class PaperlessClient:
    """Async HTTP client for Paperless-NGX REST API.

    Usage:
        client = PaperlessClient(base_url="https://paperless.example.com", token="abc123")
        docs = await client.list_documents(tags=["Inbox"])
    """

    def __init__(
        self,
        base_url: str,
        token: str,
        verify_ssl: bool = True,
        timeout: float = 30.0,
        connect_timeout: float = 10.0,
        read_timeout: float | None = None,
        write_timeout: float = 10.0,
        pool_timeout: float = 10.0,
        *,
        shared: bool = False,
        cache_taxonomies: bool = False,
    ):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.verify_ssl = verify_ssl
        self.timeout = timeout
        # A shared client borrows a process-wide connection pool that outlives
        # this instance. Only shared clients may serve cached taxonomies.
        self.shared = shared
        self.cache_taxonomies = shared and cache_taxonomies
        # Per-phase httpx timeouts. `asyncio.wait_for` around the overall
        # fetch is only a backstop — cancelling an asyncio task does not
        # reliably interrupt a blocking socket read/connect inside httpx, so
        # a stalled connect or a server that accepts the connection but never
        # sends a response body could otherwise hang well past the outer
        # timeout. Configuring these directly on the transport means httpx
        # itself raises (and fails fast) long before that backstop ever needs
        # to fire.
        self.connect_timeout = connect_timeout
        self.read_timeout = timeout if read_timeout is None else read_timeout
        self.write_timeout = write_timeout
        self.pool_timeout = pool_timeout
        # Reused across calls so we don't pay a fresh TCP/TLS handshake for
        # every single request (health check, per-tag lookups, per-document
        # content fetches, etc). Created lazily on first use.
        self._client: httpx.AsyncClient | None = None
        # Tag names rarely change within the lifetime of a single client, so
        # cache the name→id mapping instead of re-fetching /api/tags/ on
        # every list_documents()/get_documents_by_tags() call.
        self._tag_name_to_id_cache: dict[str, int] | None = None

    def _make_client(self) -> httpx.AsyncClient:
        client = httpx.AsyncClient(
            base_url=self.base_url,
            headers={
                # No static Content-Type here: httpx computes the right one
                # per request from `json=`/`files=`/`data=`, but a fixed
                # client-level header would win over that (httpx applies
                # explicit headers after auto-encoding request content), which
                # would silently corrupt multipart uploads (wrong boundary).
                "Authorization": f"Token {self.token}",
            },
            verify=self.verify_ssl,
            timeout=httpx.Timeout(
                connect=self.connect_timeout,
                read=self.read_timeout,
                write=self.write_timeout,
                pool=self.pool_timeout,
            ),
            follow_redirects=True,
        )
        return instrument(client)

    def _identity(self) -> tuple[str, str, bool]:
        return (
            self.base_url,
            hmac.digest(_CACHE_IDENTITY_KEY, self.token.encode(), "sha256").hex(),
            self.verify_ssl,
        )

    def _timeouts(self) -> tuple[float, float, float, float]:
        return (self.connect_timeout, self.read_timeout, self.write_timeout, self.pool_timeout)

    def _get_client(self) -> httpx.AsyncClient:
        """Return this instance's AsyncClient, or the pooled one when shared."""
        if self._client is not None and not self._client.is_closed:
            return self._client
        if self.shared:
            return pooled_client((*self._identity(), *self._timeouts()), self._make_client)
        self._client = self._make_client()
        return self._client

    async def aclose(self) -> None:
        """Close this instance's own HTTP client; pooled connections stay open."""
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    async def __aenter__(self) -> PaperlessClient:
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.aclose()

    async def _import_pages(self, path: str, params: dict[str, Any] | None = None) -> list[dict]:
        results: list[dict] = []
        page = 1
        expected_count: int | None = None
        while True:
            response = await self._request(
                "GET",
                path,
                params={**(params or {}), "page": page, "page_size": 100},
                headers={"Accept": "application/json; version=10"},
            )
            response.raise_for_status()
            data = response.json()
            if (
                not isinstance(data, dict)
                or not isinstance(data.get("results"), list)
                or type(data.get("count")) is not int
            ):
                raise PaperlessError("Unexpected Paperless paginated response")
            if expected_count is None:
                expected_count = data["count"]
            elif data["count"] != expected_count:
                raise PaperlessError("Paperless results changed during pagination")
            results.extend(data["results"])
            if not data.get("next"):
                if len(results) != expected_count:
                    raise PaperlessError("Incomplete Paperless paginated response")
                return results
            if not data["results"]:
                raise PaperlessError("Paperless returned an empty page with a continuation")
            page += 1

    async def list_import_tasks(self) -> list[dict]:
        tasks = []
        for status in ("failure", "revoked"):
            tasks.extend(await self._import_pages("/api/tasks/", {"status": status}))
        return tasks

    async def list_trash(self) -> list[dict]:
        return await self._import_pages("/api/trash/")

    async def get_trash_delay(self) -> int:
        response = await self._request("GET", "/api/ui_settings/")
        response.raise_for_status()
        settings = response.json().get("settings")
        delay = settings.get("trash_delay") if isinstance(settings, dict) else None
        if type(delay) is not int or delay < 0:
            raise PaperlessError("Paperless did not provide a valid trash retention delay")
        return delay

    async def acknowledge_import_tasks(self, ids: list[int]) -> None:
        response = await self._request(
            "POST",
            "/api/tasks/acknowledge/",
            json={"tasks": ids},
            headers={"Accept": "application/json; version=10"},
            max_attempts=1,
        )
        response.raise_for_status()
        if response.json().get("result") != len(ids):
            raise PaperlessError("Paperless did not confirm all acknowledgements")

    async def restore_trash_document(self, document_id: int) -> None:
        response = await self._request(
            "POST",
            "/api/trash/",
            json={"documents": [document_id], "action": "restore"},
            headers={"Accept": "application/json; version=10"},
            max_attempts=1,
        )
        response.raise_for_status()
        data = response.json()
        if data.get("result") != "OK" or document_id not in data.get("doc_ids", []):
            raise PaperlessError("Paperless did not confirm document restore")

    # ------------------------------------------------------------------
    # Resilient HTTP request helper
    # ------------------------------------------------------------------

    async def _request(
        self,
        method: str,
        path: str,
        *,
        max_attempts: int = 3,
        breaker_name: str = "paperless",
        **kwargs: Any,
    ) -> httpx.Response:
        """Execute an HTTP request with retry logic and circuit breaker.

        Retries on transient errors (timeouts, 429, 5xx) for idempotent
        methods. Non-idempotent methods (POST, PATCH) retry only on
        connection/timeout errors (not on 5xx, to avoid duplicate writes).

        Multipart (``files=``) requests are never retried on a transient
        server response (only on connection/timeout errors before any bytes
        were sent) regardless of ``method`` — re-POSTing a multipart upload
        after Paperless returned e.g. a 503 could otherwise create two
        upload attempts server-side. GET/HEAD/PUT/DELETE/OPTIONS remain
        idempotent-retryable as before.
        """
        client = self._get_client()
        breaker = get_circuit_breaker(breaker_name, failure_threshold=5, recovery_timeout=60.0)
        is_multipart = "files" in kwargs
        is_idempotent = method.upper() in _IDEMPOTENT_METHODS and not is_multipart

        if not breaker.allow_request():
            raise CircuitOpenError(breaker)

        delay = 1.0
        last_exc: BaseException | None = None

        for attempt in range(1, max_attempts + 1):
            try:
                resp = await client.request(method, path, **kwargs)
                # Don't retry client errors (4xx), only transient server errors
                if resp.status_code in _TRANSIENT_STATUS_CODES:
                    if attempt < max_attempts and (is_idempotent or resp.status_code == 429):
                        logger.warning(
                            "Paperless %s %s returned %d (attempt %d/%d), retrying in %.1fs",
                            method,
                            path,
                            resp.status_code,
                            attempt,
                            max_attempts,
                            delay,
                        )
                        await asyncio.sleep(delay)
                        delay = min(delay * 2, 30.0)
                        continue
                    # Transient error but not retrying — record as failure
                    breaker.record_failure()
                    return resp
                breaker.record_success()
                return resp
            except (httpx.TimeoutException, httpx.ConnectError) as e:
                last_exc = e
                breaker.record_failure()
                if attempt >= max_attempts:
                    raise PaperlessError(
                        f"{method} {path} failed after {max_attempts} attempts: {e}",
                        status_code=None,
                    ) from e
                logger.warning(
                    "Paperless %s %s failed (attempt %d/%d): %s, retrying in %.1fs",
                    method,
                    path,
                    attempt,
                    max_attempts,
                    e,
                    delay,
                )
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30.0)

        # Should not reach here
        raise PaperlessError(f"{method} {path} exhausted retries") from last_exc

    # ------------------------------------------------------------------
    # Health / connectivity
    # ------------------------------------------------------------------

    async def health_check(self) -> dict[str, Any]:
        """Verify connectivity and return basic stats."""
        client = self._get_client()
        api_resp = await client.get("/api/")
        api_resp.raise_for_status()

        doc_resp = await client.get("/api/documents/", params={"page": 1, "page_size": 1})
        doc_resp.raise_for_status()
        doc_data = doc_resp.json()

        corr_data = await self._safe_list(client, "/api/correspondents/")
        tag_data = await self._safe_list(client, "/api/tags/")

        return {
            "status": "ok",
            "base_url": self.base_url,
            "documents": int(doc_data.get("count", 0)),
            "correspondents": int(corr_data.get("count", 0)),
            "tags": int(tag_data.get("count", 0)),
            "correspondents_access": str(corr_data.get("access", "ok")),
            "tags_access": str(tag_data.get("access", "ok")),
        }

    async def check_custom_fields(self) -> dict[str, Any]:
        """Check custom fields endpoint health — useful for diagnosing 500 errors."""
        client = self._get_client()
        resp = await client.get("/api/custom_fields/")
        if resp.status_code == 500:
            # Try to get error details from response body
            try:
                body = resp.text
            except Exception:
                body = "(could not read response body)"
            return {
                "status": "error",
                "http_status": 500,
                "detail": body[:500],
                "fix_hint": (
                    "Paperless custom_fields endpoint returns 500. "
                    "Check Paperless logs: docker logs paperless-ngx --tail 50. "
                    "Common cause: corrupt select field options in DB. "
                    "Fix: delete broken custom fields via Django shell or Paperless admin UI."
                ),
            }
        resp.raise_for_status()
        data = resp.json()
        results = data.get("results", data) if isinstance(data, dict) else data
        return {
            "status": "ok",
            "count": len(results),
            "fields": [
                {"id": f.get("id"), "name": f.get("name"), "data_type": f.get("data_type")}
                for f in results
            ],
        }

    # ------------------------------------------------------------------
    # Documents — read
    # ------------------------------------------------------------------

    async def list_documents(
        self,
        *,
        tags: list[str] | None = None,
        query: str | None = None,
        custom_field_query: list | None = None,
        correspondent: str | None = None,
        correspondent_id: int | None = None,
        document_type: str | None = None,
        document_type_id: int | None = None,
        document_ids: list[int] | None = None,
        created_after: str | None = None,
        created_before: str | None = None,
        added_after: str | None = None,
        added_before: str | None = None,
        id_after: int | None = None,
        id_before: int | None = None,
        saved_view: int | None = None,
        ordering: str | None = None,
        page_size: int = 100,
        limit: int | None = None,
        on_progress: ProgressCallback | None = None,
        include_content: bool = True,
    ) -> list[dict]:
        """Fetch documents with flexible filtering.

        All filters are applied server-side via Paperless query params
        (``tags__id__in``, ``correspondent__id``, etc) — nothing is fetched
        and then discarded client-side.

        Args:
            page_size: Page size to request from the API (capped by Paperless).
            limit: Stop paginating once this many documents have been
                collected. Pass this whenever the caller only needs a handful
                of documents (e.g. ``limit=5``) so we don't walk thousands of
                pages for a large Paperless instance.
            include_content: Pass ``False`` only when the caller never reads
                the OCR ``content`` of the returned documents.

        Returns raw Paperless document dicts (id, title, correspondent, tags, etc).
        """
        client = self._get_client()
        effective_page_size = min(page_size, limit) if limit is not None else page_size
        params: dict[str, Any] = {"page_size": effective_page_size}
        if not include_content:
            params["fields"] = _DOCUMENT_METADATA_FIELDS

        if saved_view is not None:
            if any(
                (
                    tags,
                    query,
                    custom_field_query,
                    correspondent,
                    correspondent_id,
                    document_type,
                    document_type_id,
                    document_ids,
                    created_after,
                    created_before,
                    added_after,
                    added_before,
                    id_after,
                    id_before,
                    ordering,
                )
            ):
                raise PaperlessError("A saved view cannot be combined with explicit filters")
            view = await self.get_saved_view(saved_view)
            params.update(_saved_view_filter_params(view.get("filter_rules")))

        if query:
            params["query"] = query
        if custom_field_query:
            params["custom_field_query"] = json.dumps(custom_field_query)
        if created_after:
            params["created__date__gte"] = created_after
        if created_before:
            params["created__date__lte"] = created_before
        if added_after:
            params["added__date__gte"] = added_after
        if added_before:
            params["added__date__lte"] = added_before
        if id_after is not None:
            if id_after <= 0:
                raise PaperlessError("id_after must be positive")
            params["id__gte"] = id_after
        if id_before is not None:
            if id_before <= 0:
                raise PaperlessError("id_before must be positive")
            params["id__lte"] = id_before
        if ordering:
            params["ordering"] = ordering

        if tags:
            tag_ids = await self._resolve_tag_ids(client, tags)
            if not tag_ids:
                return []
            # Use __in for OR logic (docs with ANY of these tags)
            params["tags__id__in"] = ",".join(str(t) for t in tag_ids)

        if correspondent:
            if correspondent_id is not None:
                raise PaperlessError("correspondent and correspondent_id cannot be combined")
            corr_id = await self._resolve_correspondent_id(client, correspondent)
            if corr_id:
                params["correspondent__id"] = corr_id
        elif correspondent_id is not None:
            if correspondent_id <= 0:
                raise PaperlessError("correspondent_id must be positive")
            params["correspondent__id"] = correspondent_id

        if document_ids is not None:
            if not document_ids or any(item <= 0 for item in document_ids):
                raise PaperlessError("document_ids must contain positive IDs")
            params["id__in"] = ",".join(str(item) for item in sorted(set(document_ids)))

        if document_type and document_type_id is not None:
            raise PaperlessError("document_type and document_type_id cannot be combined")
        if document_type_id is not None:
            if document_type_id <= 0:
                raise PaperlessError("document_type_id must be positive")
            params["document_type__id"] = document_type_id
        elif document_type:
            type_id = await self._resolve_document_type_id(client, document_type)
            if type_id:
                params["document_type__id"] = type_id

        return await self._paginate(
            client, "/api/documents/", params, limit=limit, on_progress=on_progress
        )

    async def list_documents_with_tag_id(self, tag_id: int) -> list[dict]:
        """List documents bearing an existing tag, without resolving its name."""
        if tag_id <= 0:
            raise PaperlessError("tag_id must be positive")
        return await self._paginate(
            self._get_client(), "/api/documents/", {"tags__id__in": str(tag_id)}
        )

    async def search_documents_by_content(
        self,
        reference: str,
        *,
        limit: int = 201,
    ) -> list[dict]:
        """Return a deterministically ordered, bounded OCR substring search."""
        normalized = str(reference).strip()
        if not normalized:
            return []
        client = self._get_client()
        return await self._paginate(
            client,
            "/api/documents/",
            {
                "content__icontains": normalized,
                "ordering": "id",
                "page_size": min(100, limit),
            },
            limit=limit,
        )

    async def count_documents_for_saved_view(self, view_id: int) -> int:
        """Return Paperless's server-side count for one saved-view definition."""
        view = await self.get_saved_view(view_id)
        try:
            filter_params = _saved_view_filter_params(view.get("filter_rules"))
        except PaperlessError as exc:
            raise UnsupportedSavedViewError(str(exc)) from exc
        params = {
            "page": 1,
            "page_size": 1,
            **filter_params,
        }
        resp = await self._request("GET", "/api/documents/", params=params)
        resp.raise_for_status()
        try:
            payload = resp.json()
        except ValueError as exc:
            raise PaperlessError(
                f"Saved view {view_id} document query returned malformed JSON"
            ) from exc
        count = payload.get("count") if isinstance(payload, dict) else None
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise PaperlessError(f"Saved view {view_id} document query returned an invalid count")
        return count

    async def browse_catalog(self) -> dict[str, list[dict]]:
        """Fetch complete navigation lists without silently accepting partial pages."""

        async def collect(path: str) -> list[dict]:
            items: list[dict] = []
            page = 1
            while True:
                payload = await self._browse_page(path, {"page": page, "page_size": 100})
                items.extend(payload["results"])
                if payload["next"] is None:
                    if len(items) < payload["count"]:
                        raise PaperlessError("Paperless returned an incomplete catalog")
                    return items
                if not payload["results"]:
                    raise PaperlessError("Paperless returned an empty non-final page")
                page += 1

        views = await collect("/api/saved_views/")
        correspondents = await collect("/api/correspondents/")
        document_types = await collect("/api/document_types/")
        tags = await collect("/api/tags/")
        if any("show_on_dashboard" not in v or "show_in_sidebar" not in v for v in views):
            dashboard: list[Any] | None = None
            sidebar: list[Any] | None = None
            try:
                response = await self._request("GET", "/api/ui_settings/")
                response.raise_for_status()
                settings = response.json()["settings"]
                if not isinstance(settings, dict):
                    raise ValueError
                dashboard_value = settings.get(
                    "general-settings:saved-views:dashboard-views-visible-ids", []
                )
                sidebar_value = settings.get(
                    "general-settings:saved-views:sidebar-views-visible-ids", []
                )
                if isinstance(dashboard_value, list) and all(
                    isinstance(item, int) and not isinstance(item, bool) and item > 0
                    for item in dashboard_value
                ):
                    dashboard = dashboard_value
                if isinstance(sidebar_value, list) and all(
                    isinstance(item, int) and not isinstance(item, bool) and item > 0
                    for item in sidebar_value
                ):
                    sidebar = sidebar_value
            except (
                KeyError,
                TypeError,
                ValueError,
                httpx.HTTPError,
                PaperlessError,
                CircuitOpenError,
            ):
                logger.warning("Paperless saved-view pin visibility is unavailable")
            for view in views:
                view.setdefault(
                    "show_on_dashboard",
                    view.get("id") in dashboard if dashboard is not None else None,
                )
                view.setdefault(
                    "show_in_sidebar", view.get("id") in sidebar if sidebar is not None else None
                )
        return {
            "views": views,
            "correspondents": correspondents,
            "document_types": document_types,
            "tags": tags,
        }

    async def _browse_page(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        response = await self._request("GET", path, params=params)
        response.raise_for_status()
        try:
            data = response.json()
        except ValueError as exc:
            raise PaperlessError("Paperless returned malformed JSON") from exc
        if (
            not isinstance(data, dict)
            or not isinstance(data.get("results"), list)
            or any(not isinstance(item, dict) for item in data["results"])
            or isinstance(data.get("count"), bool)
            or not isinstance(data.get("count"), int)
            or data["count"] < 0
            or "next" not in data
            or (data["next"] is not None and not isinstance(data["next"], str))
            or data["next"] == ""
        ):
            raise PaperlessError("Paperless returned an invalid page")
        return data

    async def browse_documents(
        self,
        *,
        saved_view: int | None,
        search: str | None,
        correspondent: int | None,
        document_type: int | None,
        tag: int | None,
        ordering: str | None,
        page: int,
        page_size: int,
        include_custom_fields: bool = True,
        document_ids: set[int] | None = None,
        availability: str | None = None,
        display_fields_by_type: dict[int, list[int]] | None = None,
        display_fields_by_view: dict[int, list[int]] | None = None,
        detail_groups_by_type: dict[int, list[dict[str, Any]]] | None = None,
        detail_default_groups: list[dict[str, Any]] | None = None,
        detail_default_configured: bool = False,
    ) -> dict[str, Any]:
        params: dict[str, Any] = {
            "page": page,
            "page_size": page_size,
            "fields": "id,title,created,added,correspondent,document_type,tags"
            + (",custom_fields" if include_custom_fields else ""),
        }
        if saved_view is not None:
            view = await self.get_saved_view(saved_view)
            try:
                rules = view.get("filter_rules")
                params.update({} if rules == [] else _saved_view_filter_params(rules))
                _refine_saved_view(
                    params,
                    search=search,
                    correspondent=correspondent,
                    document_type=document_type,
                    tag=tag,
                )
                if ordering is not None:
                    params["ordering"] = ordering
                else:
                    sort_field, reverse = view.get("sort_field"), view.get("sort_reverse")
                    if (
                        not isinstance(sort_field, str)
                        or sort_field not in {"created", "added", "title"}
                        or not isinstance(reverse, bool)
                    ):
                        raise PaperlessError(
                            "Saved view ordering is not supported; choose a supported ordering"
                        )
                    params["ordering"] = ("-" if reverse else "") + sort_field
            except PaperlessError as exc:
                raise UnsupportedSavedViewError(str(exc)) from exc
        else:
            if search is not None:
                params["query"] = search
            if correspondent is not None:
                params["correspondent__id"] = correspondent
            if document_type is not None:
                params["document_type__id"] = document_type
            if tag is not None:
                params["tags__id__all"] = str(tag)
            if ordering is not None:
                params["ordering"] = ordering

        async def browse_page() -> dict[str, Any]:
            try:
                return await self._browse_page("/api/documents/", params)
            except httpx.HTTPStatusError as exc:
                if (
                    not include_custom_fields
                    or "custom_fields" not in params["fields"]
                    or exc.response.status_code != 400
                ):
                    raise
                params["fields"] = "id,title,created,added,correspondent,document_type,tags"
                return await self._browse_page("/api/documents/", params)

        membership_summary = None
        if document_ids is None:
            result = await browse_page()
        elif not document_ids:
            result = {"results": [], "count": 0, "next": None}
            membership_summary = {
                "total": 0,
                "matching": 0,
                "unavailable": 0
                if not any((saved_view, search, correspondent, document_type, tag))
                else None,
            }
        else:
            unfiltered = not any((saved_view, search, correspondent, document_type, tag))
            if len(document_ids) > 100_000:
                raise SeriesBrowseError("Series browsing supports at most 100,000 members.")
            sort = params.get("ordering", "-created")
            params["ordering"] = f"{sort},{'-' if sort.startswith('-') else ''}id"
            params["page_size"] = 100
            matched_documents: list[dict[str, Any]] = []
            seen: set[int] = set()
            start = (page - 1) * page_size
            ids = sorted(document_ids)
            for offset in range(0, len(ids), 200):
                batch = set(ids[offset : offset + 200])
                params["id__in"] = ",".join(str(item) for item in sorted(batch))
                params["page"] = 1
                expected_count: int | None = None
                batch_seen: set[int] = set()
                while True:
                    current = await browse_page()
                    if expected_count is None:
                        expected_count = current["count"]
                    if current["count"] != expected_count or expected_count > len(batch):
                        raise SeriesBrowseError(
                            "Paperless returned inconsistent results or ignored the member-ID filter."
                        )
                    for document in current["results"]:
                        document_id = document.get("id")
                        if (
                            isinstance(document_id, bool)
                            or not isinstance(document_id, int)
                            or document_id not in batch
                            or document_id in seen
                        ):
                            raise SeriesBrowseError(
                                "Paperless returned invalid or duplicate documents during series filtering; retry the request."
                            )
                        seen.add(document_id)
                        batch_seen.add(document_id)
                        matched_documents.append(document)
                    if current["next"] is None:
                        break
                    if not current["results"] or len(batch_seen) >= expected_count:
                        raise SeriesBrowseError(
                            "Paperless returned inconsistent pagination during series filtering; retry the request."
                        )
                    params["page"] += 1
                if len(batch_seen) != expected_count:
                    raise SeriesBrowseError(
                        "Paperless results changed during series filtering; retry the request."
                    )
            field = sort.lstrip("+-")
            if len(ids) > 200:
                matched_documents.sort(
                    key=lambda document: (
                        document["id"]
                        if field == "id"
                        else str(document.get(field) or "").casefold(),
                        document["id"],
                    ),
                    reverse=sort.startswith("-"),
                )
            missing = sorted(document_ids - seen) if unfiltered else []
            if availability == "unavailable":
                matched_documents = []
            if availability != "available":
                matched_documents.extend(
                    {"id": document_id, "series_member_unavailable": True}
                    for document_id in missing
                )
            matching = len(matched_documents)
            membership_summary = {
                "total": len(document_ids),
                "matching": matching,
                "unavailable": len(missing) if unfiltered else None,
            }
            result = {
                "results": matched_documents[start : start + page_size],
                "count": matching,
                "next": "more" if start + page_size < matching else None,
            }
        allowed_fields = (
            "id",
            "title",
            "created",
            "added",
            "correspondent",
            "document_type",
            "tags",
            "series_member_unavailable",
        )
        display_names = {
            "document amount": "Amount",
            "action amount": "Amount",
            "document due date": "Due date",
            "invoice number": "Invoice number",
            "check number": "Check number",
            "cheque number": "Check number",
            "paid": "Paid",
        }
        documents = [
            {key: document[key] for key in allowed_fields if key in document}
            for document in result["results"]
        ]
        custom_fields_available = include_custom_fields and all(
            isinstance(document.get("custom_fields"), list)
            for document in result["results"]
            if not document.get("series_member_unavailable")
        )
        if result["results"] and custom_fields_available:
            try:
                definitions = await self.list_custom_fields()
                if not isinstance(definitions, list):
                    raise ValueError("Invalid custom field definitions")
                aliases = {
                    item["id"]: display_names[item["name"].strip().casefold()]
                    for item in definitions
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), int)
                    and isinstance(item.get("name"), str)
                    and item["name"].strip().casefold() in display_names
                }
                definitions_by_id = {
                    item["id"]: item
                    for item in definitions
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), int)
                    and isinstance(item.get("name"), str)
                }
                detail_names = {
                    field_id: aliases.get(field_id, definition["name"].strip())
                    for field_id, definition in definitions_by_id.items()
                }
                paid_field_ids = {
                    field_id
                    for field_id, definition in definitions_by_id.items()
                    if definition["name"].strip().casefold() == "paid"
                }
                currency_definitions = {
                    item["id"]: item
                    for item in definitions
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), int)
                    and isinstance(item.get("name"), str)
                    and item["name"].strip().casefold().replace("_", " ")
                    in {"currency", "currency code"}
                }
                canonical_amount_ids = {
                    item["id"]
                    for item in definitions
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), int)
                    and str(item.get("name") or "").strip().casefold() == "document amount"
                }
                legacy_amount_ids = {
                    item["id"]
                    for item in definitions
                    if isinstance(item, dict)
                    and isinstance(item.get("id"), int)
                    and str(item.get("name") or "").strip().casefold() == "action amount"
                }
                for source, target in zip(result["results"], documents, strict=True):
                    if source.get("series_member_unavailable"):
                        continue
                    fields: list[tuple[int, dict[str, Any]]] = []
                    configured_ids = (
                        display_fields_by_view.get(saved_view)
                        if saved_view is not None and saved_view in (display_fields_by_view or {})
                        else None
                    )
                    if configured_ids is None:
                        configured_ids = (display_fields_by_type or {}).get(
                            source.get("document_type")
                        )
                    target["display_fields_configured"] = configured_ids is not None
                    names = (
                        {
                            field_id: aliases.get(
                                field_id, definitions_by_id[field_id]["name"].strip()
                            )
                            for field_id in configured_ids
                            if field_id in definitions_by_id
                        }
                        if configured_ids is not None
                        else aliases
                    )
                    document_type_id = source.get("document_type")
                    detail_groups = None
                    if document_type_id is not None and document_type_id in (
                        detail_groups_by_type or {}
                    ):
                        detail_groups = (detail_groups_by_type or {})[document_type_id]
                    elif detail_default_configured:
                        detail_groups = detail_default_groups or []
                    detail_layout_configured = detail_groups is not None
                    target["detail_fields_configured"] = detail_layout_configured
                    has_canonical_amount = any(
                        isinstance(field, dict)
                        and isinstance(field.get("field"), int)
                        and field["field"] in canonical_amount_ids
                        for field in source["custom_fields"]
                    )
                    detail_values: dict[int, dict[str, Any]] = {}
                    for field in source["custom_fields"]:
                        if not isinstance(field, dict) or not isinstance(field.get("field"), int):
                            continue
                        field_id = field["field"]
                        if has_canonical_amount and field_id in legacy_amount_ids:
                            continue
                        value = field.get("value")
                        definition = definitions_by_id.get(field_id, {})
                        if definition.get("data_type") == "select":
                            extra = definition.get("extra_data")
                            options = (
                                extra.get("select_options") if isinstance(extra, dict) else None
                            )
                            value = next(
                                (
                                    option.get("label")
                                    for option in (options if isinstance(options, list) else [])
                                    if isinstance(option, dict)
                                    and str(option.get("id")) == str(value)
                                ),
                                value,
                            )
                        if (
                            field_id in currency_definitions
                            and isinstance(value, str)
                            and value.strip()
                        ):
                            target["currency"] = value.strip()
                        if definition.get("data_type") == "documentlink" and isinstance(
                            value, list
                        ):
                            if not all(
                                isinstance(document_id, int)
                                and not isinstance(document_id, bool)
                                and document_id > 0
                                for document_id in value
                            ):
                                continue
                            value = ", ".join(f"Document #{document_id}" for document_id in value)
                        if not isinstance(value, (str, int, float, bool)) or value == "":
                            continue
                        if field_id in paid_field_ids and not isinstance(value, bool):
                            continue
                        value_length = len(str(value))
                        if field_id in names and value_length <= 200:
                            fields.append(
                                (
                                    field_id,
                                    {"label": names[field_id], "value": value},
                                )
                            )
                        if field_id in detail_names and value_length <= 2000:
                            detail_values[field_id] = {
                                "field_id": field_id,
                                "label": detail_names[field_id],
                                "value": value,
                            }
                    if configured_ids is not None:
                        field_order = {
                            field_id: index for index, field_id in enumerate(configured_ids)
                        }
                        fields.sort(key=lambda item: field_order.get(item[0], len(field_order)))
                    if detail_layout_configured:
                        groups = detail_groups or []
                        assigned_ids = {
                            field_id for group in groups for field_id in group["field_ids"]
                        }
                        detail_fields = []
                        for group in groups:
                            if not group["visible"]:
                                continue
                            for field_id in group["field_ids"]:
                                value = detail_values.get(field_id)
                                if value is not None:
                                    detail_fields.append(
                                        {
                                            **value,
                                            "group_id": group["id"],
                                            "group_name": group["name"],
                                        }
                                    )
                        detail_fields.extend(
                            {
                                **value,
                                "group_id": "other",
                                "group_name": "Other fields",
                            }
                            for field_id, value in detail_values.items()
                            if field_id not in assigned_ids
                        )
                    else:
                        detail_fields = [
                            {
                                **value,
                                "group_id": "other",
                                "group_name": "Other fields",
                            }
                            for field_id, value in fields
                            if field_id not in paid_field_ids
                        ]
                    if fields:
                        target["display_fields"] = [value for _, value in fields]
                    if detail_fields:
                        target["detail_fields"] = detail_fields
            except (RuntimeError, ValueError, httpx.HTTPError, PaperlessError, CircuitOpenError):
                logger.warning("Paperless browse custom fields are unavailable")
                custom_fields_available = False
        response = {
            "results": documents,
            "count": result["count"],
            "next_page": page + 1 if result["next"] is not None else None,
            "custom_fields_available": custom_fields_available if include_custom_fields else None,
        }
        if membership_summary is not None:
            response["series_membership"] = membership_summary
        return response

    async def preview_browse_view(
        self,
        *,
        saved_view: int | None,
        search: str | None,
        correspondent: int | None,
        document_type: int | None,
        tag: int | None,
        ordering: str | None,
    ) -> dict[str, Any]:
        view = await self.get_saved_view(saved_view) if saved_view is not None else None
        rules = view.get("filter_rules") if view is not None else []
        if not isinstance(rules, list):
            raise UnsupportedSavedViewError("Saved view has an unknown rule definition")
        for rule in rules:
            if (
                not isinstance(rule, dict)
                or set(rule) != {"rule_type", "value"}
                or isinstance(rule["rule_type"], bool)
                or not isinstance(rule["rule_type"], int)
                or (rule["value"] is not None and not isinstance(rule["value"], str))
                or (isinstance(rule["value"], str) and len(rule["value"]) > 255)
            ):
                raise UnsupportedSavedViewError("Saved view has an unknown rule definition")
        try:
            original_params = _saved_view_filter_params(rules) if rules else {}
            refined_params = dict(original_params)
            _refine_saved_view(
                refined_params,
                search=search,
                correspondent=correspondent,
                document_type=document_type,
                tag=tag,
            )
        except PaperlessError as exc:
            raise UnsupportedSavedViewError(str(exc)) from exc

        updated_rules = [dict(rule) for rule in rules]
        for value, rule_type, param in (
            (correspondent, 3, "correspondent__id"),
            (document_type, 4, "document_type__id"),
            (tag, 6, "tags__id__all"),
            (search, 20, "query"),
        ):
            if value is None:
                continue
            if rule_type == 6:
                existing = original_params.get(param, "").split(",")
                if str(value) in existing:
                    continue
            elif param in original_params:
                continue
            rendered = str(value)
            if len(rendered) > 255:
                raise UnsupportedSavedViewError(
                    "Search is too long to save in Paperless (maximum 255 characters)"
                )
            updated_rules.append({"rule_type": rule_type, "value": rendered})

        if ordering is not None:
            sort_field = ordering.lstrip("+-")
            reverse = ordering.startswith("-")
        elif view is not None:
            sort_field, reverse = view.get("sort_field"), view.get("sort_reverse")
            if (
                not isinstance(sort_field, str)
                or sort_field not in {"created", "added", "title"}
                or not isinstance(reverse, bool)
            ):
                raise UnsupportedSavedViewError("Choose a supported ordering for this saved view")
        else:
            raise UnsupportedSavedViewError("Choose an ordering before saving a new view")
        return {
            "source_id": saved_view,
            "revision": _saved_view_revision(view) if view is not None else None,
            "can_update": view.get("user_can_change")
            if view is not None and isinstance(view.get("user_can_change"), bool)
            else None,
            "filter_rules": updated_rules,
            "sort_field": sort_field,
            "sort_reverse": reverse,
        }

    async def write_browse_view(
        self,
        *,
        source_id: int | None,
        expected_revision: str | None,
        name: str | None,
        update: bool,
        refinements: dict[str, Any],
    ) -> dict[str, Any]:
        preview = await self.preview_browse_view(saved_view=source_id, **refinements)
        if source_id is not None and preview["revision"] != expected_revision:
            raise SavedViewWriteConflict(
                "The Paperless view changed; preview it again before saving"
            )
        if update and preview["can_update"] is not True:
            raise SavedViewWriteForbidden(
                "Paperless has not confirmed permission to change this view"
            )
        payload = {
            "filter_rules": preview["filter_rules"],
            "sort_field": preview["sort_field"],
            "sort_reverse": preview["sort_reverse"],
        }
        if update:
            path, method = f"/api/saved_views/{source_id}/", "PATCH"
        else:
            path, method = "/api/saved_views/", "POST"
            payload["name"] = name
        try:
            response = await self._request(method, path, json=payload, max_attempts=1)
        except (PaperlessError, CircuitOpenError, httpx.RequestError) as exc:
            raise SavedViewWriteUnconfirmed(
                "The write could not be confirmed; check Paperless before retrying"
            ) from exc
        if response.status_code >= 500:
            raise SavedViewWriteUnconfirmed(
                "Paperless returned a server error; check the view before retrying"
            )
        response.raise_for_status()
        try:
            result = response.json()
        except ValueError as exc:
            raise SavedViewWriteUnconfirmed(
                "Paperless returned an invalid response; check the view before retrying"
            ) from exc
        if (
            not isinstance(result, dict)
            or type(result.get("id")) is not int
            or result["id"] <= 0
            or (update and result["id"] != source_id)
            or (not update and result.get("name") != name)
            or not isinstance(result.get("name"), str)
            or any(
                result.get(key) != payload[key]
                for key in ("filter_rules", "sort_field", "sort_reverse")
            )
        ):
            raise SavedViewWriteUnconfirmed(
                "Paperless returned an unexpected definition; check the view before retrying"
            )
        return {
            "id": result["id"],
            "name": result.get("name"),
            "revision": _saved_view_revision(result),
            "can_update": result.get("user_can_change")
            if isinstance(result.get("user_can_change"), bool)
            else None,
            "filter_rules": result.get("filter_rules"),
            "sort_field": result.get("sort_field"),
            "sort_reverse": result.get("sort_reverse"),
        }

    async def list_documents_by_tag_ids(
        self,
        tag_ids: list[int],
        *,
        page_size: int = 100,
        limit: int | None = None,
        include_content: bool = True,
    ) -> list[dict]:
        """Fetch documents matching any of the given tag IDs.

        Issues a single server-side query using ``tags__id__in`` (OR
        semantics) instead of one query per tag ID — Paperless already
        deduplicates documents that match multiple tags within one query.
        """
        if not tag_ids:
            return []
        client = self._get_client()
        # When a limit is given, request exactly that page size (capped by
        # the caller-provided page_size) so _paginate's early-stop check
        # after page 1 is guaranteed to succeed and we never walk into a
        # second page — even when thousands of documents share these tags.
        effective_page_size = min(page_size, limit) if limit is not None else page_size
        params = {
            "tags__id__in": ",".join(str(t) for t in tag_ids),
            "page_size": effective_page_size,
        }
        if not include_content:
            params["fields"] = _DOCUMENT_METADATA_FIELDS
        return await self._paginate(client, "/api/documents/", params, limit=limit)

    async def list_document_page(
        self,
        *,
        page_size: int = 100,
        cursor: str | None = None,
        scope_params: dict[str, Any] | None = None,
        ordering: str = "id",
    ) -> PaperlessPage:
        """Fetch one deterministically ordered document page.

        The cursor is intentionally an opaque string to callers. It currently
        encodes the Paperless page number and can be persisted in protected
        restart state without retaining a deployment URL.

        ``scope_params`` are additional server-side query params (e.g.
        ``{"tags__id__in": "1,2"}``) applied on every page of a scoped,
        resumable scan. Pass the same ``scope_params`` on resume as on the
        original call — callers are responsible for detecting scope changes
        across a resume (e.g. via a digest of these params).
        """
        if page_size < 1:
            raise ValueError("page_size must be at least 1")
        try:
            page = int(cursor) if cursor is not None else 1
        except ValueError as exc:
            raise ValueError("Invalid Paperless pagination cursor") from exc
        if page < 1:
            raise ValueError("Invalid Paperless pagination cursor")

        params: dict[str, Any] = {"page": page, "page_size": page_size, "ordering": ordering}
        if scope_params:
            params.update(scope_params)

        resp = await self._request("GET", "/api/documents/", params=params)
        resp.raise_for_status()
        payload = resp.json()
        results = tuple(payload.get("results", ()))
        next_cursor = str(page + 1) if payload.get("next") else None
        return PaperlessPage(
            results=results,
            next_cursor=next_cursor,
            total_count=int(payload.get("count", len(results))),
        )

    async def iter_document_pages(
        self,
        *,
        page_size: int = 100,
        cursor: str | None = None,
        scope_params: dict[str, Any] | None = None,
    ) -> AsyncIterator[PaperlessPage]:
        """Yield bounded document pages from an optional restart cursor."""
        next_cursor = cursor
        while True:
            page = await self.list_document_page(
                page_size=page_size, cursor=next_cursor, scope_params=scope_params
            )
            yield page
            if page.next_cursor is None:
                return
            next_cursor = page.next_cursor

    async def get_document(self, document_id: int) -> dict:
        """Get full document metadata by ID."""
        resp = await self._request("GET", f"/api/documents/{document_id}/")
        resp.raise_for_status()
        return resp.json()

    async def get_document_suggestions(self, document_id: int) -> dict:
        """Get Paperless classifier suggestions for a document."""
        resp = await self._request("GET", f"/api/documents/{document_id}/suggestions/")
        resp.raise_for_status()
        suggestions = resp.json()
        if not isinstance(suggestions, dict):
            raise PaperlessError(
                f"Paperless suggestions for document {document_id} returned an invalid response"
            )
        return suggestions

    async def get_document_ai_suggestions(self, document_id: int) -> dict:
        """Get Paperless AI suggestions for a document when the capability is enabled."""
        resp = await self._request(
            "GET", f"/api/documents/{document_id}/ai_suggestions/", breaker_name="paperless_ai"
        )
        resp.raise_for_status()
        suggestions = resp.json()
        if not isinstance(suggestions, dict):
            raise PaperlessError(
                f"Paperless AI suggestions for document {document_id} returned an invalid response"
            )
        return suggestions

    async def get_document_content(self, document_id: int) -> str:
        """Get the OCR/text content of a document."""
        resp = await self._request("GET", f"/api/documents/{document_id}/")
        resp.raise_for_status()
        return resp.json().get("content", "")

    async def fetch_document_file(
        self,
        document_id: int,
        kind: Literal["preview", "thumb"],
        *,
        validators: dict[str, str] | None = None,
    ) -> httpx.Response:
        """Get a preview or thumbnail response, which may be ``304 Not Modified``."""
        resp = await self._request(
            "GET", f"/api/documents/{document_id}/{kind}/", headers=validators
        )
        if resp.status_code != 304:
            resp.raise_for_status()
        return resp

    async def get_document_preview(self, document_id: int) -> tuple[bytes, str]:
        """Get document PDF preview bytes and content-type."""
        resp = await self._request("GET", f"/api/documents/{document_id}/preview/")
        resp.raise_for_status()
        return resp.content, resp.headers.get("content-type", "application/pdf")

    @asynccontextmanager
    async def stream_document_download(self, document_id: int):
        """Stream canonical file bytes without buffering or persisting them in OWL."""
        client = self._get_client()
        async with client.stream("GET", f"/api/documents/{document_id}/download/") as response:
            response.raise_for_status()
            media_type = response.headers.get("content-type", "application/octet-stream").split(
                ";", 1
            )[0]
            yield response.aiter_bytes(), media_type

    async def get_document_notes(self, document_id: int) -> list[dict]:
        """Get native Paperless notes attached to a document."""
        notes = []
        page = 1
        while True:
            resp = await self._request(
                "GET", f"/api/documents/{document_id}/notes/", params={"page": page}
            )
            resp.raise_for_status()
            payload = resp.json()
            if isinstance(payload, list):
                return notes + payload
            if not isinstance(payload, dict) or not isinstance(payload.get("results"), list):
                raise PaperlessError(
                    f"Paperless notes for document {document_id} returned invalid data"
                )
            notes.extend(payload["results"])
            if not payload.get("next"):
                return notes
            page += 1

    # ------------------------------------------------------------------
    # Documents — write
    # ------------------------------------------------------------------

    async def update_document(
        self,
        document_id: int,
        data: dict,
        *,
        expected_modified: str | None = None,
    ) -> dict:
        """Patch document metadata (title, correspondent, tags, etc)."""
        if expected_modified is not None:
            current = await self.get_document(document_id)
            if current.get("modified") != expected_modified:
                raise PaperlessRevisionConflict(
                    expected_modified=expected_modified,
                    current_document=current,
                )
        resp = await self._request("PATCH", f"/api/documents/{document_id}/", json=data)
        resp.raise_for_status()
        return resp.json()

    async def create_document_note(self, document_id: int, note: str) -> dict:
        """Append a native Paperless note to a document."""
        resp = await self._request(
            "POST",
            f"/api/documents/{document_id}/notes/",
            json={"note": note},
            max_attempts=1,
        )
        resp.raise_for_status()
        payload = resp.json()
        if not isinstance(payload, dict):
            raise PaperlessError(f"Paperless note creation for document {document_id} failed")
        return payload

    async def update_custom_field(self, field_id: int, data: dict) -> dict:
        """Patch a Paperless custom field definition."""
        resp = await self._request("PATCH", f"/api/custom_fields/{field_id}/", json=data)
        resp.raise_for_status()
        return resp.json()

    async def delete_custom_field(self, field_id: int) -> None:
        """Delete a Paperless custom field definition."""
        resp = await self._request("DELETE", f"/api/custom_fields/{field_id}/")
        resp.raise_for_status()

    async def update_custom_fields(
        self,
        document_id: int,
        custom_fields: list[dict],
        *,
        expected_modified: str | None = None,
    ) -> dict:
        """Update custom field values on a document (merge, not replace).

        Reads existing fields first to avoid overwriting unrelated ones.
        custom_fields format: [{"field": <field_id>, "value": <value>}, ...]
        """
        resp = await self._request("GET", f"/api/documents/{document_id}/")
        resp.raise_for_status()
        doc = resp.json()
        if expected_modified is not None and doc.get("modified") != expected_modified:
            raise PaperlessRevisionConflict(
                expected_modified=expected_modified,
                current_document=doc,
            )
        existing = doc.get("custom_fields", [])

        # Merge: keep existing, update/add ours
        field_map = {f["field"]: f["value"] for f in existing}
        for new_field in custom_fields:
            field_map[new_field["field"]] = new_field["value"]

        merged = [{"field": fid, "value": val} for fid, val in field_map.items()]
        resp = await self._request(
            "PATCH", f"/api/documents/{document_id}/", json={"custom_fields": merged}
        )
        resp.raise_for_status()
        payload = resp.json()
        return payload if isinstance(payload, dict) else {**doc, "custom_fields": merged}

    async def update_custom_fields_verified(
        self,
        document_id: int,
        custom_fields: list[dict],
        *,
        numeric_field_ids: set[int] | None = None,
        expected_modified: str | None = None,
    ) -> dict:
        """Merge custom fields and verify the requested values by reading them back."""
        numeric_field_ids = numeric_field_ids or set()
        if expected_modified is None:
            await self.update_custom_fields(document_id, custom_fields)
        else:
            await self.update_custom_fields(
                document_id, custom_fields, expected_modified=expected_modified
            )
        verified = await self.get_document(document_id)
        actual = {
            int(item["field"]): item.get("value")
            for item in verified.get("custom_fields", [])
            if isinstance(item, dict) and str(item.get("field", "")).isdigit()
        }
        expected = {int(item["field"]): item.get("value") for item in custom_fields}
        if any(
            not _equivalent_field_value(
                actual.get(field_id), value, numeric=field_id in numeric_field_ids
            )
            for field_id, value in expected.items()
        ):
            raise PaperlessError(
                f"Paperless custom-field verification failed for document {document_id}",
                status_code=None,
            )
        return verified

    async def upload_document(self, path: Path, media_type: str | None = None) -> str:
        """Submit one canonical document without retrying the multipart POST.

        The caller owns temporary-file lifecycle. Only a generated safe filename
        is sent to Paperless; the source filename never crosses this boundary.
        """
        resolved_media_type = media_type or mimetypes.guess_type(path.name)[0] or "application/pdf"
        safe_filename = f"receipt-intake{_SAFE_UPLOAD_EXTENSIONS.get(resolved_media_type, '')}"
        with path.open("rb") as document:
            response = await self._request(
                "POST",
                "/api/documents/post_document/",
                files={"document": (safe_filename, document, resolved_media_type)},
                max_attempts=1,
            )
        response.raise_for_status()
        task_id = response.json()
        if not isinstance(task_id, str) or not task_id:
            raise PaperlessError(
                "Paperless document upload did not return a task id",
                status_code=None,
            )
        return task_id

    async def find_document_by_checksum(self, checksum: str) -> dict[str, Any] | None:
        """Return one Paperless document with the exact checksum, if present."""
        response = await self._request(
            "GET",
            "/api/documents/",
            params={"checksum": checksum, "page_size": 2},
        )
        response.raise_for_status()
        results = response.json().get("results", [])
        exact = [document for document in results if document.get("checksum") == checksum]
        if len(exact) > 1:
            raise PaperlessError("Paperless returned multiple documents for an exact checksum")
        return exact[0] if exact else None

    # ------------------------------------------------------------------
    # Document versions — issue #18 slice 2 (apply/rollback an OCR candidate)
    #
    # Paperless's own document-version mechanism: a document can be
    # "merged in" as a version of another (root) document. The version
    # with the highest internal ordering is always what preview/download/
    # content resolve to as "latest" — there is no separate "promote"
    # call; rollback works by deleting the newer version(s) so the
    # previous one becomes latest again. Uploading via ``update_version``
    # with the root id set at consumption time means the result is never
    # a separate/duplicate top-level document.
    # ------------------------------------------------------------------

    async def upload_document_version(
        self,
        root_document_id: int,
        filename: str,
        content: bytes,
        *,
        version_label: str | None = None,
    ) -> str:
        """Upload ``content`` as a new version of ``root_document_id``.

        POSTs multipart to ``/api/documents/{root_document_id}/update_version/``.
        Paperless runs this through its normal (async) consume pipeline with
        the root id fixed at consumption time, so the result is attached as
        a version directly — never a separate top-level document. Returns
        the Celery task UUID string; poll it with :meth:`get_task`.
        """
        files = {"document": (filename, content, "application/pdf")}
        data = {"version_label": version_label} if version_label else {}
        resp = await self._request(
            "POST",
            f"/api/documents/{root_document_id}/update_version/",
            files=files,
            data=data,
            max_attempts=1,  # never auto-retry a multipart upload
        )
        resp.raise_for_status()
        task_id = resp.json()
        if not isinstance(task_id, str) or not task_id:
            raise PaperlessError(
                f"Paperless update_version for document {root_document_id} did not "
                f"return a task id: {task_id!r}",
                status_code=None,
            )
        return task_id

    async def submit_document_tag_edit(
        self, document_id: int, tag_id: int, *, remove: bool = False
    ) -> httpx.Response:
        """Submit one tag-only bulk operation without retrying an uncertain write."""
        return await self._request(
            "POST",
            "/api/documents/bulk_edit/",
            json={
                "documents": [document_id],
                "method": "remove_tag" if remove else "add_tag",
                "parameters": {"tag": tag_id},
            },
            max_attempts=1,
        )

    async def submit_document_bulk_edit(
        self, document_ids: list[int], method: str, parameters: dict[str, Any]
    ) -> httpx.Response:
        """Submit a bulk edit once; an interrupted write must not be retried blindly."""
        return await self._request(
            "POST",
            "/api/documents/bulk_edit/",
            json={"documents": document_ids, "method": method, "parameters": parameters},
            max_attempts=1,
        )

    async def get_task(self, task_id: str) -> dict[str, Any] | None:
        """Fetch one Paperless task's status by its Celery task id.

        Returns ``None`` if Paperless has no record of it (yet, or ever).

        Response shape: confirmed live against a real Paperless-ngx instance
        (``GET /api/tasks/?task_id=<uuid>`` returns
        ``{"count", "next", "previous", "results": [...]}`` — the standard
        paginated envelope, never a bare top-level list, matching this
        client's default API version 10+ behavior per paperless-ngx's
        source). Each result dict's ``status`` field is a lowercase string
        (``"pending"``, ``"success"``, ``"failure"``, ...) — see
        ``_TERMINAL_TASK_STATUSES`` in ``application_service.py``, which
        compares against these exact values.
        """
        resp = await self._request("GET", "/api/tasks/", params={"task_id": task_id})
        resp.raise_for_status()
        results = resp.json().get("results", [])
        if not results:
            return None
        return results[0]

    async def list_document_versions(self, root_document_id: int) -> list[dict[str, Any]]:
        """Return the root document's own entry plus every merged-in version.

        Each entry has ``id``, ``added``, ``checksum``, ``version_label``,
        and ``is_root`` (from Paperless's ``DocumentVersionInfoSerializer`).
        Order is not guaranteed to reflect recency — callers must not assume
        ``versions[0]`` is latest.
        """
        document = await self.get_document(root_document_id)
        versions = document.get("versions")
        if not versions:
            # Older Paperless without version support, or a document that
            # has never had a version merged in: treat the document itself
            # as its only "version" so callers have a uniform shape.
            return [
                {
                    "id": root_document_id,
                    "added": document.get("added"),
                    "checksum": document.get("checksum"),
                    "version_label": None,
                    "is_root": True,
                }
            ]
        return list(versions)

    async def delete_document(self, document_id: int) -> bool:
        """Move a document to the Paperless trash. Already-deleted documents are accepted."""
        try:
            resp = await self._request("DELETE", f"/api/documents/{document_id}/")
            resp.raise_for_status()
            return True
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code != 404:
                raise
            return False

    async def restore_document(self, document_id: int) -> None:
        """Restore exactly one document from Paperless trash."""
        resp = await self._request(
            "POST", "/api/trash/", json={"action": "restore", "documents": [document_id]}
        )
        resp.raise_for_status()
        result = resp.json()
        if result.get("result") != "OK" or result.get("doc_ids") != [document_id]:
            raise ValueError("Paperless did not confirm the requested document was restored.")

    async def delete_document_version(self, root_document_id: int, version_id: int) -> dict:
        """Delete one version of ``root_document_id``.

        Paperless rejects deleting the root/original version itself. On
        success Paperless auto-promotes whatever version now has the
        highest ordering to "latest" and returns its id as
        ``current_version_id`` — this is the rollback primitive.
        """
        resp = await self._request(
            "DELETE",
            f"/api/documents/{root_document_id}/versions/{version_id}/",
        )
        resp.raise_for_status()
        return resp.json()

    async def label_document_version(
        self, root_document_id: int, version_id: int, label: str
    ) -> dict:
        """Set a human-readable label on one version, for audit purposes."""
        resp = await self._request(
            "PATCH",
            f"/api/documents/{root_document_id}/versions/{version_id}/",
            json={"version_label": label},
        )
        resp.raise_for_status()
        return resp.json()

    # ------------------------------------------------------------------
    # Tags
    # ------------------------------------------------------------------

    async def list_tags(self) -> list[dict]:
        """List all tags (paginated, returns full list)."""
        return await self._taxonomy("tags")

    async def create_tag(self, name: str) -> dict:
        """Create a Paperless tag."""
        resp = await self._request("POST", "/api/tags/", json={"name": name})
        resp.raise_for_status()
        return resp.json()

    async def create_group_tag(self, name: str, parent: int | None) -> dict:
        """Create a group tag once; an uncertain write must not be retried blindly."""
        resp = await self._request(
            "POST", "/api/tags/", json={"name": name, "parent": parent}, max_attempts=1
        )
        resp.raise_for_status()
        return resp.json()

    async def update_tag_matching(self, tag_id: int, algorithm: int) -> dict:
        """Change only a tag's matching algorithm."""
        resp = await self._request(
            "PATCH", f"/api/tags/{tag_id}/", json={"matching_algorithm": algorithm}, max_attempts=1
        )
        resp.raise_for_status()
        return resp.json()

    async def resolve_tag_names(self, tag_ids: list[int]) -> dict[int, str]:
        """Resolve tag IDs to names. Returns {id: name} mapping."""
        tags = await self.list_tags()
        return {t["id"]: t["name"] for t in tags if t["id"] in tag_ids}

    async def resolve_tag_ids(self, tag_names: list[str]) -> list[int]:
        """Resolve tag names to IDs (cached — safe to call repeatedly)."""
        client = self._get_client()
        return await self._resolve_tag_ids(client, tag_names)

    async def remove_tags_from_document(self, document_id: int, tag_names: list[str]) -> dict:
        """Remove specific tags from a document by name.

        Fetches the document's current tag list, resolves the names to IDs,
        filters them out, and PATCHes the updated list back.
        Returns the updated document dict, or the original if no change was needed.
        """
        tag_ids_to_remove = await self.resolve_tag_ids(tag_names)
        if not tag_ids_to_remove:
            return await self.get_document(document_id)

        doc = await self.get_document(document_id)
        current_tags: list[int] = doc.get("tags", [])
        remove_set = set(tag_ids_to_remove)
        updated_tags = [t for t in current_tags if t not in remove_set]

        if len(updated_tags) == len(current_tags):
            return doc  # None of the target tags were present

        return await self.update_document(document_id, {"tags": updated_tags})

    async def add_tags_to_document(self, document_id: int, tag_names: list[str]) -> dict:
        """Add existing Paperless tags by name while preserving current tags."""
        tag_ids_to_add = await self.resolve_tag_ids(tag_names)
        if len(tag_ids_to_add) != len(set(tag_names)):
            raise PaperlessError("One or more configured Paperless tags do not exist")

        doc = await self.get_document(document_id)
        current_tags: list[int] = doc.get("tags", [])
        updated_tags = list(dict.fromkeys([*current_tags, *tag_ids_to_add]))
        if updated_tags == current_tags:
            return doc
        return await self.update_document(document_id, {"tags": updated_tags})

    # ------------------------------------------------------------------
    # Correspondents
    # ------------------------------------------------------------------

    async def list_correspondents(self) -> list[dict]:
        """List all correspondents (paginated, returns full list)."""
        return await self._taxonomy("correspondents")

    async def get_correspondent(self, correspondent_id: int) -> dict:
        response = await self._request("GET", f"/api/correspondents/{correspondent_id}/")
        response.raise_for_status()
        data = response.json()
        if not isinstance(data, dict):
            raise PaperlessError("Paperless returned an invalid correspondent.")
        return data

    async def update_correspondent(self, correspondent_id: int, changes: dict[str, Any]) -> dict:
        response = await self._request(
            "PATCH", f"/api/correspondents/{correspondent_id}/", json=changes, max_attempts=1
        )
        response.raise_for_status()
        data = response.json()
        if not isinstance(data, dict):
            raise PaperlessError("Paperless returned an invalid correspondent.")
        return data

    async def create_correspondent(self, name: str) -> dict:
        """Create a Paperless correspondent."""
        resp = await self._request("POST", "/api/correspondents/", json={"name": name})
        resp.raise_for_status()
        return resp.json()

    async def resolve_correspondent_id(self, name: str) -> int | None:
        """Resolve an exact correspondent name to its Paperless ID."""
        normalized = name.strip().casefold()
        if not normalized:
            return None
        matches = [
            correspondent
            for correspondent in await self.list_correspondents()
            if str(correspondent.get("name", "")).strip().casefold() == normalized
        ]
        if len(matches) != 1:
            return None
        correspondent_id = matches[0].get("id")
        return (
            int(correspondent_id)
            if isinstance(correspondent_id, int) and not isinstance(correspondent_id, bool)
            else None
        )

    async def list_document_types(self) -> list[dict]:
        """List all Paperless document types."""
        return await self._taxonomy("document_types")

    async def create_document_type(self, name: str) -> dict:
        """Create a Paperless document type."""
        resp = await self._request("POST", "/api/document_types/", json={"name": name})
        resp.raise_for_status()
        return resp.json()

    async def list_storage_paths(self) -> list[dict]:
        """List all Paperless storage paths."""
        client = self._get_client()
        return await self._paginate(client, "/api/storage_paths/", {"page_size": 100})

    async def create_storage_path(self, name: str) -> dict:
        """Create a Paperless storage path."""
        resp = await self._request("POST", "/api/storage_paths/", json={"name": name})
        resp.raise_for_status()
        return resp.json()

    # ------------------------------------------------------------------
    # Custom fields
    # ------------------------------------------------------------------

    async def list_custom_fields(self) -> list[dict]:
        """List all custom-field definitions, following paginated responses."""
        return await self._taxonomy("custom_fields")

    async def _fetch_custom_fields(self) -> list[dict]:
        page_size = 100
        resp = await self._request(
            "GET", "/api/custom_fields/", params={"page": 1, "page_size": page_size}
        )
        if resp.status_code == 500:
            resp2 = await self._request(
                "GET", "/api/custom_fields/", params={"page": 1, "page_size": page_size}
            )
            if resp2.status_code == 500:
                raise RuntimeError(
                    "Paperless /api/custom_fields/ returns 500. "
                    "This is likely a Paperless-side issue (DB migration or corrupt field). "
                    "Check Paperless container logs: docker logs paperless-ngx"
                )
            resp = resp2
        resp.raise_for_status()
        data = resp.json()
        if isinstance(data, dict) and "results" in data:
            results = list(data["results"])
            page = 1
            while data.get("next"):
                page += 1
                resp = await self._request(
                    "GET",
                    "/api/custom_fields/",
                    params={"page": page, "page_size": page_size},
                )
                resp.raise_for_status()
                data = resp.json()
                results.extend(data.get("results", []))
            return results
        return data

    async def create_custom_field(self, field_def: dict) -> dict:
        """Create a new custom field definition."""
        client = self._get_client()
        resp = await client.post("/api/custom_fields/", json=field_def)
        resp.raise_for_status()
        return resp.json()

    async def list_workflows(self) -> list[dict]:
        """List Paperless workflows for custom-field dependency checks."""
        client = self._get_client()
        return await self._paginate(client, "/api/workflows/", {"page_size": 100})

    # ------------------------------------------------------------------
    # Saved views
    # ------------------------------------------------------------------

    async def list_saved_views(self) -> list[dict]:
        """List all saved views."""
        client = self._get_client()
        return await self._paginate(client, "/api/saved_views/", {"page_size": 100})

    async def get_saved_view(self, view_id: int) -> dict:
        """Fetch and validate one saved view by its unique Paperless ID."""
        if isinstance(view_id, bool) or not isinstance(view_id, int) or view_id <= 0:
            raise PaperlessError("Saved view ID must be a positive integer")
        resp = await self._request("GET", f"/api/saved_views/{view_id}/")
        resp.raise_for_status()
        try:
            data = resp.json()
        except ValueError as exc:
            raise PaperlessError(f"Saved view {view_id} returned malformed JSON") from exc
        if not isinstance(data, dict):
            raise PaperlessError(f"Saved view {view_id} returned a malformed definition")
        actual_id = data.get("id")
        if isinstance(actual_id, bool) or not isinstance(actual_id, (str, int)):
            raise PaperlessError(f"Saved view {view_id} returned a malformed definition")
        try:
            normalized_id = int(actual_id)
        except ValueError as exc:
            raise PaperlessError(f"Saved view {view_id} returned a malformed definition") from exc
        if normalized_id != view_id:
            raise PaperlessError(f"Saved view {view_id} returned a mismatched definition")
        return data

    # ------------------------------------------------------------------
    # Metadata helpers (fetch all correspondents + tags for enrichment)
    # ------------------------------------------------------------------

    async def fetch_all_metadata(
        self,
        *,
        on_progress: ProgressCallback | None = None,
    ) -> tuple[dict[int, str], dict[int, str], dict[int, str]]:
        """Fetch all correspondents, tags, and document types as {id: name} mappings.

        Useful for enriching document records with human-readable names.
        """
        if on_progress:
            await on_progress(
                "metadata", "Loading correspondents, tags, and document types...", 0, 0
            )

        loads = [
            asyncio.create_task(self._readable_taxonomy(resource))
            for resource in ("correspondents", "tags", "document_types")
        ]
        try:
            correspondent_items, tag_items, type_items = await asyncio.gather(*loads)
        except BaseException:
            for load in loads:
                load.cancel()
            await asyncio.gather(*loads, return_exceptions=True)
            raise

        correspondents = {int(item["id"]): item["name"] for item in correspondent_items}
        tags = TagNames()
        for item in tag_items:
            tags[int(item["id"])] = item["name"]
            if item.get("parent") is not None:
                tags.parents[int(item["id"])] = int(item["parent"])
        document_types = {int(item["id"]): item["name"] for item in type_items}

        return correspondents, tags, document_types

    # ------------------------------------------------------------------
    # Internal helpers
    # ------------------------------------------------------------------

    async def _taxonomy(self, resource: str) -> list[dict]:
        """Load one taxonomy, from the short-lived cache when this client allows it."""

        async def load() -> list[dict]:
            if resource == "custom_fields":
                return await self._fetch_custom_fields()
            page_size = 500 if resource == "tags" else 100
            return await self._paginate(
                self._get_client(), f"/api/{resource}/", {"page_size": page_size}
            )

        if not self.cache_taxonomies:
            emit("cache", {"resource": resource, "result": "bypass"})
            return await load()
        return await cached_taxonomy(self._identity(), self._timeouts(), resource, load)

    async def _readable_taxonomy(self, resource: str) -> list[dict]:
        """Like ``_taxonomy``, but a restricted or absent endpoint reads as empty."""
        try:
            return await self._taxonomy(resource)
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code in {403, 404}:
                return []
            raise

    async def _paginate(
        self,
        client: httpx.AsyncClient,
        endpoint: str,
        params: dict,
        *,
        limit: int | None = None,
        on_progress: ProgressCallback | None = None,
    ) -> list[dict]:
        """Paginate through results for an endpoint, stopping early if limit is reached."""
        start = time.monotonic()
        results: list[dict] = []
        page = 1
        params = {**params}
        params.setdefault("page_size", 100)

        # If a limit is specified and smaller than page_size, reduce page_size to avoid over-fetching
        if limit is not None and limit < params["page_size"]:
            params["page_size"] = limit

        def _log_perf(pages_fetched: int, stopped_early: bool) -> None:
            logger.info(
                "Paperless fetch complete: endpoint=%s docs=%d pages=%d duration=%.2fs "
                "limit=%s stopped_early=%s",
                endpoint,
                len(results),
                pages_fetched,
                time.monotonic() - start,
                limit,
                stopped_early,
            )

        resp = await client.get(endpoint, params={**params, "page": page})
        resp.raise_for_status()
        data = resp.json()
        results.extend(data.get("results", []))
        total = int(data.get("count", len(results)))

        if on_progress:
            await on_progress("fetching", "Fetching documents...", len(results), total)

        # Stop early if we've gathered enough results
        if limit is not None and len(results) >= limit:
            _log_perf(page, stopped_early=True)
            return results[:limit]

        while data.get("next"):
            page += 1
            resp = await client.get(endpoint, params={**params, "page": page})
            resp.raise_for_status()
            data = resp.json()
            results.extend(data.get("results", []))
            if on_progress:
                await on_progress(
                    "fetching", "Fetching documents...", min(len(results), total), total
                )
            # Stop early if we've gathered enough results
            if limit is not None and len(results) >= limit:
                _log_perf(page, stopped_early=True)
                return results[:limit]

        _log_perf(page, stopped_early=False)
        return results

    async def _safe_list(self, client: httpx.AsyncClient, path: str, page: int = 1) -> dict:
        """Fetch a list endpoint, gracefully handling 403/404."""
        resp = await client.get(path, params={"page": page, "page_size": 100})
        if resp.status_code in {403, 404}:
            return {"count": 0, "results": [], "next": None, "access": "restricted"}
        resp.raise_for_status()
        payload = resp.json()
        payload.setdefault("access", "ok")
        return payload

    async def _resolve_tag_ids(self, client: httpx.AsyncClient, tag_names: list[str]) -> list[int]:
        """Resolve tag names to IDs, using a per-client cache (tags rarely change)."""
        name_to_id = await self._get_tag_name_to_id_map(client)
        normalized_name_to_id = {
            name.strip().casefold(): tag_id for name, tag_id in name_to_id.items()
        }
        return [
            normalized_name_to_id[normalized]
            for name in tag_names
            if (normalized := name.strip().casefold()) in normalized_name_to_id
        ]

    async def _get_tag_name_to_id_map(self, client: httpx.AsyncClient) -> dict[str, int]:
        """Return the cached {name: id} tag mapping, fetching it once per client instance."""
        if self.cache_taxonomies:
            return {tag["name"]: tag["id"] for tag in await self._taxonomy("tags")}
        if self._tag_name_to_id_cache is None:
            resp = await client.get("/api/tags/", params={"page_size": 500})
            resp.raise_for_status()
            data = resp.json()
            tags = data["results"] if isinstance(data, dict) and "results" in data else data
            self._tag_name_to_id_cache = {tag["name"]: tag["id"] for tag in tags}
        return self._tag_name_to_id_cache

    async def _resolve_correspondent_id(self, client: httpx.AsyncClient, name: str) -> int | None:
        """Resolve correspondent name to ID."""
        resp = await client.get("/api/correspondents/", params={"name__icontains": name})
        resp.raise_for_status()
        data = resp.json()
        results = data["results"] if isinstance(data, dict) and "results" in data else data
        return results[0]["id"] if results else None

    async def _resolve_document_type_id(self, client: httpx.AsyncClient, name: str) -> int | None:
        """Resolve document type name to ID."""
        resp = await client.get("/api/document_types/", params={"name__icontains": name})
        resp.raise_for_status()
        data = resp.json()
        results = data["results"] if isinstance(data, dict) and "results" in data else data
        return results[0]["id"] if results else None


# Type alias for progress callbacks
ProgressCallback = Callable[[str, str, int, int], Coroutine[Any, Any, None]]


# ------------------------------------------------------------------
# Fixture loading (for tests and offline development)
# ------------------------------------------------------------------


def load_fixture(fixture_path: str) -> list[dict]:
    """Load documents from a JSON fixture file."""
    with Path(fixture_path).open("r", encoding="utf-8") as handle:
        return json.load(handle)
