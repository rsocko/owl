import asyncio
import io
from unittest.mock import AsyncMock

import httpx
import pytest
from PIL import Image

from doc_intelligence_hub.modules.document_sources import logo_lookup


def _client(monkeypatch, handler):
    client = httpx.AsyncClient
    monkeypatch.setattr(
        logo_lookup.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )


def test_logo_lookup_uses_saved_domain_and_downloads_a_normalized_image(monkeypatch):
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, format="PNG")

    def handle(request):
        assert request.url.params["domain"] == "example.com"
        assert request.headers["authorization"] == "Bearer test-secret"
        return httpx.Response(200, json={"data": {"url": "https://img.logo.dev/assets/signed"}})

    _client(monkeypatch, handle)
    fetch = AsyncMock(return_value=(image.getvalue(), "image/png", ""))
    monkeypatch.setattr(logo_lookup, "_fetch", fetch)
    result = asyncio.run(logo_lookup.lookup_logo("https://example.com/private-path", "test-secret"))
    assert Image.open(io.BytesIO(result)).format == "PNG"
    fetch.assert_awaited_once_with(
        "https://img.logo.dev/assets/signed?size=256&format=png",
        1024 * 1024,
        allowed_host="img.logo.dev",
    )


@pytest.mark.parametrize(
    ("status", "message"),
    [(202, "indexing"), (404, "no logo"), (401, "API key"), (402, "credits"), (429, "rate limit")],
)
def test_logo_lookup_reports_provider_status(monkeypatch, status, message):
    _client(monkeypatch, lambda request: httpx.Response(status))
    with pytest.raises(logo_lookup.LogoLookupError, match=message):
        asyncio.run(logo_lookup.lookup_logo("https://example.com", "test-secret"))


@pytest.mark.parametrize("website", ["http://127.0.0.1", "http://localhost", "https://foo.local"])
def test_logo_lookup_rejects_nonpublic_domain_before_request(monkeypatch, website):
    _client(monkeypatch, lambda request: pytest.fail("No network request expected"))
    with pytest.raises(logo_lookup.LogoLookupError, match="public"):
        asyncio.run(logo_lookup.lookup_logo(website, "test-secret"))


def test_logo_lookup_rejects_untrusted_download_url(monkeypatch):
    _client(
        monkeypatch,
        lambda request: httpx.Response(
            200, json={"data": {"url": "https://attacker.example/logo.png"}}
        ),
    )
    with pytest.raises(logo_lookup.LogoLookupError, match="invalid"):
        asyncio.run(logo_lookup.lookup_logo("https://example.com", "test-secret"))


def test_logo_lookup_requires_key():
    with pytest.raises(logo_lookup.LogoLookupError, match="OWL_LOGO_DEV_API_KEY"):
        asyncio.run(logo_lookup.lookup_logo("https://example.com", ""))
