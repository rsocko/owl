from __future__ import annotations

import asyncio
import ipaddress
import json
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import httpx

from doc_intelligence_hub.modules.document_sources.icons import normalize_uploaded_icon
from doc_intelligence_hub.modules.document_sources.website_lookup import (
    WebsiteLookupError,
    _fetch,
)


class LogoLookupError(ValueError):
    pass


def _domain(website: str) -> str:
    try:
        parts = urlsplit(website)
        host = (parts.hostname or "").encode("idna").decode("ascii").lower().rstrip(".")
        if parts.scheme not in {"http", "https"} or not host or parts.username or parts.password:
            raise ValueError
        try:
            ipaddress.ip_address(host)
        except ValueError:
            pass
        else:
            raise ValueError
        if "." not in host or host.endswith((".local", ".localhost", ".internal")):
            raise ValueError
        return host
    except (ValueError, UnicodeError) as exc:
        raise LogoLookupError("Save a public company website domain before searching.") from exc


async def lookup_logo(website: str, api_key: str) -> bytes:
    if not api_key.strip():
        raise LogoLookupError("Logo.dev is not configured. Set OWL_LOGO_DEV_API_KEY on the server.")
    domain = _domain(website)
    try:
        async with httpx.AsyncClient(timeout=20, follow_redirects=False, trust_env=False) as client:
            async with client.stream(
                "GET",
                "https://api.logo.dev/v2/brands/logo",
                params={"domain": domain},
                headers={"Authorization": f"Bearer {api_key}", "Accept-Encoding": "identity"},
            ) as response:
                if response.status_code == 202:
                    raise LogoLookupError("Logo.dev is indexing this company. Try again later.")
                if response.status_code == 404:
                    raise LogoLookupError("Logo.dev has no logo for this website.")
                if response.status_code in {401, 403}:
                    raise LogoLookupError("Logo.dev rejected the configured API key.")
                if response.status_code == 402:
                    raise LogoLookupError("Logo.dev has no API credits available.")
                if response.status_code == 429:
                    raise LogoLookupError("Logo.dev rate limit reached. Try again later.")
                response.raise_for_status()
                data = bytearray()
                async for chunk in response.aiter_bytes():
                    data.extend(chunk)
                    if len(data) > 256 * 1024:
                        raise LogoLookupError("Logo.dev returned an oversized response.")
        payload = json.loads(data)
        image_url = payload["data"]["url"]
        if not isinstance(image_url, str):
            raise ValueError
        parts = urlsplit(image_url)
        if (
            parts.scheme != "https"
            or parts.hostname != "img.logo.dev"
            or parts.username
            or parts.password
            or parts.port not in (None, 443)
        ):
            raise ValueError
        query = [
            (key, value) for key, value in parse_qsl(parts.query) if key not in {"size", "format"}
        ]
        query.extend([("size", "256"), ("format", "png")])
        image_url = urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(query), ""))
        image, _, _ = await _fetch(image_url, 1024 * 1024, allowed_host="img.logo.dev")
        normalized = normalize_uploaded_icon(image)
        if len(normalized) > 1024 * 1024:
            raise LogoLookupError("The Logo.dev image is too large to save.")
        return normalized
    except (httpx.HTTPError, TimeoutError, asyncio.TimeoutError) as exc:
        raise LogoLookupError("Logo.dev could not be reached. Try again later.") from exc
    except WebsiteLookupError as exc:
        raise LogoLookupError("Logo.dev's image could not be downloaded safely.") from exc
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        if isinstance(exc, LogoLookupError):
            raise
        raise LogoLookupError("Logo.dev returned an invalid logo or response.") from exc
