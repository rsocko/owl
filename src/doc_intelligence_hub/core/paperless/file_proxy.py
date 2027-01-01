"""Let browsers cache proxied document files, but revalidate them on every use."""

from __future__ import annotations

from collections.abc import Mapping

import httpx
from fastapi import Response

# Paperless omits the ETag for previews without an archive file, so keep the date pair too.
_REQUEST_VALIDATORS = ("if-none-match", "if-modified-since")
_RESPONSE_VALIDATORS = ("etag", "last-modified")


def request_validators(headers: Mapping[str, str]) -> dict[str, str]:
    """Pick the browser's conditional headers to forward to Paperless."""
    return {name: headers[name] for name in _REQUEST_VALIDATORS if name in headers}


def revalidated_file_response(upstream: httpx.Response, default_media_type: str) -> Response:
    """Relay a Paperless file or ``304 Not Modified`` as a private response."""
    headers = {"Cache-Control": "private, no-cache"}
    headers.update(
        {name: upstream.headers[name] for name in _RESPONSE_VALIDATORS if name in upstream.headers}
    )
    if upstream.status_code == 304:
        return Response(status_code=304, headers=headers)
    return Response(
        content=upstream.content,
        media_type=upstream.headers.get("content-type", default_media_type),
        headers=headers,
    )
