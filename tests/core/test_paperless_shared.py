"""Connection pooling, taxonomy caching and observer hooks."""

from __future__ import annotations

import asyncio
import hashlib
from collections import Counter
from types import SimpleNamespace

import httpx
import pytest
import pytest_asyncio

from doc_intelligence_hub.api.routers import make_paperless_client
from doc_intelligence_hub.core.paperless import PaperlessClient, shared

pytestmark = pytest.mark.asyncio


class FakePaperless:
    """Replaces ``httpx.AsyncClient`` with one backed by an in-memory server."""

    def __init__(self, monkeypatch: pytest.MonkeyPatch) -> None:
        self.requests: list[httpx.Request] = []
        self.clients: list[httpx.AsyncClient] = []
        self.status: dict[str, int] = {}
        self.gate: asyncio.Event | None = None
        self.active = 0
        self.max_active = 0
        fake = self
        real = httpx.AsyncClient

        class Client(real):
            def __init__(self, **kwargs):
                super().__init__(**kwargs, transport=httpx.MockTransport(fake.handle))
                fake.clients.append(self)

        monkeypatch.setattr(httpx, "AsyncClient", Client)

    async def handle(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        self.active += 1
        self.max_active = max(self.max_active, self.active)
        try:
            await asyncio.sleep(0)
            if self.gate is not None and request.method == "GET":
                await self.gate.wait()
            resource = request.url.path.strip("/").split("/")[1]
            status = self.status.get(resource, 200)
            item = {"id": 1, "name": f"{resource}-1", "extra_data": {"select_options": []}}
            return httpx.Response(
                status,
                json={"count": 1, "next": None, "results": [item]},
                headers={"set-cookie": "sessionid=abc; Path=/"},
            )
        finally:
            self.active -= 1

    def count(self, resource: str) -> int:
        return Counter(r.url.path for r in self.requests)[f"/api/{resource}/"]


@pytest_asyncio.fixture
async def paperless(monkeypatch):
    shared.invalidate_taxonomy_cache()
    yield FakePaperless(monkeypatch)
    await shared.close_shared_paperless_clients()


def _client(token: str = "secret", *, cache: bool = True, **kwargs) -> PaperlessClient:
    return PaperlessClient(
        "http://paperless.test", token, shared=True, cache_taxonomies=cache, **kwargs
    )


async def test_shared_clients_reuse_one_pool_per_connection_identity(paperless):
    for client in (_client(cache=False), _client(cache=False)):
        await client.list_tags()
        await client.aclose()

    assert len(paperless.clients) == 1
    assert not paperless.clients[0].is_closed
    assert "cookie" not in paperless.requests[-1].headers

    await _client("other", cache=False).list_tags()
    await _client(cache=False, verify_ssl=False).list_tags()
    await PaperlessClient(
        "http://other.test", "secret", shared=True, cache_taxonomies=False
    ).list_tags()
    assert len(paperless.clients) == 4

    await shared.close_shared_paperless_clients()
    assert all(client.is_closed for client in paperless.clients)


async def test_taxonomies_are_cached_per_credential_until_ttl(paperless, monkeypatch):
    first = await _client().list_tags()
    first[0]["name"] = "mutated by caller"

    assert (await _client().list_tags())[0]["name"] == "tags-1"
    assert paperless.count("tags") == 1

    await _client("other").list_tags()
    await _client(verify_ssl=False).list_tags()
    await PaperlessClient(
        "http://other.test", "secret", shared=True, cache_taxonomies=True
    ).list_tags()
    await _client(cache=False).list_tags()
    assert paperless.count("tags") == 5

    later = shared.time.monotonic() + shared.TAXONOMY_TTL_SECONDS + 1
    monkeypatch.setattr(
        shared, "time", SimpleNamespace(monotonic=lambda: later, perf_counter=float)
    )
    await _client().list_tags()
    assert paperless.count("tags") == 6


async def test_cache_identity_is_stable_without_exposing_a_plain_credential_digest():
    token = "guessable-test-credential"
    identity = _client(token)._identity()

    assert identity == _client(token)._identity()
    assert identity[1] != token
    assert identity[1] != hashlib.sha256(token.encode()).hexdigest()
    assert identity != _client("other")._identity()


async def test_metadata_loads_concurrently_and_coalesces_misses(paperless):
    results = await asyncio.gather(_client().fetch_all_metadata(), _client().fetch_all_metadata())

    assert results[0] == results[1]
    assert results[0][1] == {1: "tags-1"}
    assert paperless.max_active == 3
    assert [paperless.count(r) for r in ("correspondents", "tags", "document_types")] == [1, 1, 1]


async def test_writes_invalidate_including_loads_already_in_flight(paperless):
    paperless.gate = asyncio.Event()
    stale = asyncio.create_task(_client().list_tags())
    while not paperless.requests:
        await asyncio.sleep(0)

    # Direct use of the underlying client must invalidate too.
    writer = PaperlessClient("http://paperless.test", "secret")
    await writer._get_client().post("/api/tags/", json={"name": "new"})
    await writer.aclose()

    paperless.gate.set()
    await stale
    await _client().list_tags()

    assert [r.method for r in paperless.requests] == ["GET", "POST", "GET"]


async def test_cancelled_waiter_does_not_fail_other_waiters(paperless):
    paperless.gate = asyncio.Event()
    first = asyncio.create_task(_client().list_tags())
    second = asyncio.create_task(_client().list_tags())
    while not paperless.requests:
        await asyncio.sleep(0)

    first.cancel()
    paperless.gate.set()

    assert await second
    assert paperless.count("tags") == 1


async def test_errors_are_not_cached_and_restricted_taxonomies_read_as_empty(paperless):
    paperless.status["correspondents"] = 403
    assert (await _client().fetch_all_metadata())[0] == {}
    with pytest.raises(httpx.HTTPStatusError):
        await _client().list_correspondents()

    paperless.status["correspondents"] = 502
    with pytest.raises(httpx.HTTPStatusError):
        await _client().fetch_all_metadata()

    del paperless.status["correspondents"]
    assert (await _client().fetch_all_metadata())[0] == {1: "correspondents-1"}


async def test_document_list_can_omit_ocr_content(paperless):
    client = _client()
    await client.list_documents(include_content=False)
    await client.list_documents()

    fields = paperless.requests[0].url.params["fields"].split(",")
    assert "content" not in fields
    assert {"id", "correspondent", "custom_fields", "tags", "created_date"} <= set(fields)
    assert "fields" not in paperless.requests[1].url.params


async def test_observer_reports_requests_and_cache_results_without_identifiers(paperless):
    events: list[tuple[str, dict]] = []
    remove = shared.add_paperless_observer(lambda event, attrs: events.append((event, attrs)))
    try:
        await _client().list_tags()
        await _client().list_tags()
    finally:
        remove()

    assert [(e, a.get("result", a.get("status"))) for e, a in events] == [
        ("cache", "miss"),
        ("request", 200),
        ("cache", "hit"),
    ]
    assert set(events[1][1]) == {"method", "resource", "status", "duration_ms"}
    assert events[1][1]["resource"] == "tags"


@pytest.mark.parametrize(
    ("method", "query", "headers", "cached"),
    [
        ("GET", b"", [], True),
        ("GET", b"refresh=true", [], False),
        ("GET", b"", [(b"cache-control", b"no-cache")], False),
        ("POST", b"", [], False),
        ("PATCH", b"", [], False),
    ],
)
async def test_router_factory_only_caches_plain_reads(method, query, headers, cached):
    from fastapi import Request

    settings = SimpleNamespace(
        paperless_url="http://paperless.test", resolved_paperless_token="secret"
    )
    state = SimpleNamespace(hub_settings=settings, statement_tracker_config_loaded=None)
    state.statement_tracker_config = "missing.yaml"
    request = Request(
        {
            "type": "http",
            "method": method,
            "query_string": query,
            "headers": headers,
            "app": SimpleNamespace(state=state),
        }
    )

    client = make_paperless_client(request)

    assert client.shared is True
    assert client.cache_taxonomies is cached
