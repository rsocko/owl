from __future__ import annotations

import asyncio
import ipaddress
import socket
from dataclasses import dataclass
from html.parser import HTMLParser
from urllib.parse import urljoin, urlsplit, urlunsplit

import httpx

from doc_intelligence_hub.modules.document_sources.icons import normalize_uploaded_icon


class WebsiteLookupError(ValueError):
    pass


class _MetadataParser(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.title = ""
        self.category = ""
        self.icon = ""
        self._in_title = False

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        values = {key.lower(): value for key, value in attrs}
        if tag.lower() == "title":
            self._in_title = True
        elif tag.lower() == "meta":
            name = (values.get("property") or values.get("name") or "").lower()
            content = (values.get("content") or "").strip()
            if name in {"article:section", "category"} and content and not self.category:
                self.category = content[:80]
        elif tag.lower() == "link":
            rel = (values.get("rel") or "").lower().split()
            if not self.icon and ("icon" in rel or "apple-touch-icon" in rel):
                self.icon = (values.get("href") or "").strip()

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() == "title":
            self._in_title = False

    def handle_data(self, data: str) -> None:
        if self._in_title and len(self.title) < 200:
            self.title += data[: 200 - len(self.title)]


@dataclass(frozen=True)
class WebsiteSuggestion:
    title: str | None
    category: str | None
    icon: bytes | None
    warning: str | None


async def _public_target(url: str) -> tuple[str, str, str]:
    try:
        parts = urlsplit(url)
        scheme = parts.scheme.lower()
        host = parts.hostname
        port = parts.port
        if (
            scheme not in {"http", "https"}
            or not host
            or parts.username is not None
            or parts.password is not None
            or port not in (None, 80 if scheme == "http" else 443)
        ):
            raise ValueError
        host = host.encode("idna").decode("ascii").lower().rstrip(".")
        if not host or "%" in host:
            raise ValueError
        addresses = await asyncio.wait_for(
            asyncio.get_running_loop().getaddrinfo(
                host, port or (443 if scheme == "https" else 80), type=socket.SOCK_STREAM
            ),
            timeout=3,
        )
        ips = {ipaddress.ip_address(row[4][0]) for row in addresses}
        if not ips or any(
            not ip.is_global or ip.is_multicast or ip.is_reserved or ip.is_unspecified for ip in ips
        ):
            raise ValueError
        ip = sorted(ips, key=lambda value: (value.version, int(value)))[0]
        target_host = f"[{ip}]" if ip.version == 6 else str(ip)
        host_header = f"[{host}]" if ":" in host else host
        target = urlunsplit((scheme, target_host, parts.path or "/", parts.query, ""))
        return target, host_header, host
    except (ValueError, UnicodeError, OSError, TimeoutError) as exc:
        raise WebsiteLookupError(
            "Website must resolve only to public HTTP or HTTPS addresses."
        ) from exc


async def _fetch(
    url: str, limit: int, *, allowed_host: str | None = None
) -> tuple[bytes, str, str]:
    for _ in range(4):
        if allowed_host and (
            urlsplit(url).scheme.lower() != "https" or urlsplit(url).hostname != allowed_host
        ):
            raise WebsiteLookupError("Image download redirected to an untrusted host.")
        target, host_header, host = await _public_target(url)
        try:
            async with httpx.AsyncClient(
                follow_redirects=False, trust_env=False, timeout=httpx.Timeout(5.0)
            ) as client:
                async with client.stream(
                    "GET",
                    target,
                    headers={
                        "Host": host_header,
                        "Accept-Encoding": "identity",
                        "User-Agent": "OWL website metadata lookup",
                    },
                    extensions={"sni_hostname": host},
                ) as response:
                    if response.status_code in {301, 302, 303, 307, 308}:
                        location = response.headers.get("location")
                        if not location:
                            raise WebsiteLookupError("Website redirect has no destination.")
                        redirected = urljoin(url, location)
                        if (
                            urlsplit(url).scheme.lower() == "https"
                            and urlsplit(redirected).scheme.lower() != "https"
                        ):
                            raise WebsiteLookupError("Website redirected to an insecure address.")
                        url = redirected
                        continue
                    response.raise_for_status()
                    if response.headers.get("content-encoding", "identity").lower() != "identity":
                        raise WebsiteLookupError(
                            "Website returned an unsupported encoded response."
                        )
                    length = response.headers.get("content-length")
                    if length and (not length.isdecimal() or int(length) > limit):
                        raise WebsiteLookupError("Website response is too large.")
                    data = bytearray()
                    async for chunk in response.aiter_raw():
                        data.extend(chunk)
                        if len(data) > limit:
                            raise WebsiteLookupError("Website response is too large.")
                    return bytes(data), response.headers.get("content-type", ""), url
        except httpx.HTTPError as exc:
            raise WebsiteLookupError("Website could not be reached securely.") from exc
    raise WebsiteLookupError("Website redirected too many times.")


async def lookup_website(url: str, *, include_icon: bool = True) -> WebsiteSuggestion:
    async def lookup() -> WebsiteSuggestion:
        data, content_type, final_url = await _fetch(url, 512 * 1024)
        if content_type.split(";", 1)[0].strip().lower() not in {
            "text/html",
            "application/xhtml+xml",
        }:
            raise WebsiteLookupError("Website did not return an HTML page.")
        parser = _MetadataParser()
        parser.feed(data.decode("utf-8", errors="replace"))
        icon = None
        warning = None
        if parser.icon and include_icon:
            try:
                icon_url = urljoin(final_url, parser.icon)
                if (
                    urlsplit(final_url).scheme.lower() == "https"
                    and urlsplit(icon_url).scheme.lower() != "https"
                ):
                    raise WebsiteLookupError("Website icon uses an insecure address.")
                icon_data, _, _ = await _fetch(icon_url, 1024 * 1024)
                icon = normalize_uploaded_icon(icon_data)
            except (WebsiteLookupError, ValueError):
                warning = "The website icon could not be used. Choose or upload an icon instead."
        return WebsiteSuggestion(
            parser.title.strip() or None, parser.category or None, icon, warning
        )

    try:
        return await asyncio.wait_for(lookup(), timeout=20)
    except TimeoutError as exc:
        raise WebsiteLookupError(
            "Website lookup timed out; retry when the site is available."
        ) from exc
