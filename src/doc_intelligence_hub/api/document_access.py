"""Safe, actionable errors for Paperless document access."""

from typing import NoReturn

import httpx

from doc_intelligence_hub.api.routers import raise_api_error
from doc_intelligence_hub.core.resilience import CircuitOpenError, PaperlessError

DOCUMENT_ACCESS_ERRORS = (httpx.HTTPError, PaperlessError, CircuitOpenError)


def raise_document_access_error(exc: Exception, document_id: int) -> NoReturn:
    upstream_status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else None
    details = {"document_id": document_id, "upstream_status": upstream_status}
    if upstream_status == 404:
        raise_api_error(
            404,
            "paperless_document_unavailable",
            f"Paperless document #{document_id} was not found or is not accessible to OWL. "
            "It may have been removed or replaced. Your OWL actions are still available.",
            details,
        )
    if upstream_status == 403:
        raise_api_error(
            403,
            "paperless_access_denied",
            "Paperless denied OWL access to this document. Check its permissions in Paperless.",
            details,
        )
    if upstream_status == 401:
        raise_api_error(
            502,
            "paperless_authentication_failed",
            "OWL could not authenticate with Paperless. Check the Paperless connection in Settings.",
            details,
        )
    raise_api_error(
        503,
        "paperless_temporarily_unavailable",
        "Paperless is temporarily unavailable. Try again; your OWL actions are unchanged.",
        details,
    )
