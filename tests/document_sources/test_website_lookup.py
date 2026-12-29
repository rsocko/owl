import asyncio
import io
import socket

import httpx
import pytest
from PIL import Image

from doc_intelligence_hub.modules.document_sources import website_lookup


class _Stream(httpx.AsyncByteStream):
    def __init__(self, content):
        self.content = content

    async def __aiter__(self):
        yield self.content


def _install_network(monkeypatch, handler, addresses=("8.8.8.8",)):
    async def resolve(self, host, port, **kwargs):
        return [(socket.AF_INET, socket.SOCK_STREAM, 6, "", (ip, port)) for ip in addresses]

    client = httpx.AsyncClient
    monkeypatch.setattr(asyncio.BaseEventLoop, "getaddrinfo", resolve)
    monkeypatch.setattr(
        website_lookup.httpx,
        "AsyncClient",
        lambda **kwargs: client(transport=httpx.MockTransport(handler), **kwargs),
    )


def test_lookup_pins_public_address_and_fetches_reviewable_metadata(monkeypatch):
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, format="PNG")
    requests = []

    def handle(request):
        requests.append(request)
        if request.url.path == "/icon.png":
            return httpx.Response(200, stream=_Stream(image.getvalue()))
        return httpx.Response(
            200,
            headers={"content-type": "text/html"},
            stream=_Stream(
                b'<title>Example</title><meta name="category" content="Finance"><link rel="icon" href="/icon.png">'
            ),
        )

    _install_network(monkeypatch, handle)
    result = asyncio.run(website_lookup.lookup_website("https://example.com/"))
    assert result.title == "Example" and result.category == "Finance" and result.icon
    assert len(requests) == 2
    assert all(request.url.host == "8.8.8.8" for request in requests)
    assert all(request.headers["host"] == "example.com" for request in requests)
    assert all(request.extensions["sni_hostname"] == "example.com" for request in requests)


@pytest.mark.parametrize("addresses", [("127.0.0.1",), ("8.8.8.8", "10.0.0.1"), ("224.0.0.1",)])
def test_lookup_rejects_private_or_mixed_dns_results(monkeypatch, addresses):
    _install_network(
        monkeypatch, lambda request: pytest.fail("No network request expected"), addresses
    )
    with pytest.raises(website_lookup.WebsiteLookupError, match="public"):
        asyncio.run(website_lookup.lookup_website("https://example.com/"))


def test_lookup_checks_redirect_targets_and_rejects_insecure_downgrade(monkeypatch):
    _install_network(
        monkeypatch, lambda request: httpx.Response(302, headers={"location": "http://127.0.0.1/"})
    )
    with pytest.raises(website_lookup.WebsiteLookupError, match="insecure"):
        asyncio.run(website_lookup.lookup_website("https://example.com/"))


def test_lookup_rejects_oversized_or_encoded_responses(monkeypatch):
    _install_network(
        monkeypatch,
        lambda request: httpx.Response(
            200, headers={"content-type": "text/html", "content-encoding": "gzip"}, content=b"x"
        ),
    )
    with pytest.raises(website_lookup.WebsiteLookupError, match="encoded"):
        asyncio.run(website_lookup.lookup_website("https://example.com/"))


def test_https_page_does_not_fetch_insecure_icon(monkeypatch):
    requests = []

    def handle(request):
        requests.append(request)
        return httpx.Response(
            200,
            headers={"content-type": "text/html"},
            stream=_Stream(b'<link rel="icon" href="http://example.com/icon.png">'),
        )

    _install_network(monkeypatch, handle)
    result = asyncio.run(website_lookup.lookup_website("https://example.com/"))
    assert result.icon is None and result.warning
    assert len(requests) == 1


def test_restricted_image_download_rejects_cross_host_redirect(monkeypatch):
    _install_network(
        monkeypatch,
        lambda request: httpx.Response(
            302, headers={"location": "https://other.example/image.png"}
        ),
    )
    with pytest.raises(website_lookup.WebsiteLookupError, match="untrusted"):
        asyncio.run(
            website_lookup._fetch(
                "https://img.logo.dev/image.png", 1024, allowed_host="img.logo.dev"
            )
        )
