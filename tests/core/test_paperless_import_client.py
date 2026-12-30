import httpx
import pytest

from doc_intelligence_hub.core.paperless.client import PaperlessClient
from doc_intelligence_hub.core.resilience import PaperlessError, reset_circuit_breakers


@pytest.fixture(autouse=True)
def isolate_circuit_breakers():
    reset_circuit_breakers()
    yield
    reset_circuit_breakers()


@pytest.mark.asyncio
async def test_import_endpoints_request_v10_and_paginate():
    seen = []

    def handle(request):
        seen.append(request)
        assert request.headers["accept"] == "application/json; version=10"
        assert "task_type" not in request.url.params
        if request.url.path == "/api/tasks/" and request.url.params["status"] == "failure":
            page = int(request.url.params["page"])
            return httpx.Response(
                200,
                json={
                    "count": 2,
                    "next": "next" if page == 1 else None,
                    "results": [{"id": page}],
                },
            )
        if request.url.path == "/api/tasks/":
            return httpx.Response(200, json={"count": 0, "next": None, "results": []})
        if request.url.path == "/api/tasks/acknowledge/":
            return httpx.Response(200, json={"result": 2})
        if request.url.path == "/api/trash/":
            return httpx.Response(200, json={"result": "OK", "doc_ids": [42]})
        raise AssertionError(request.url)

    client = PaperlessClient("http://paperless.test", "token")
    client._client = httpx.AsyncClient(
        base_url=client.base_url, transport=httpx.MockTransport(handle)
    )
    try:
        assert await client.list_import_tasks() == [{"id": 1}, {"id": 2}]
        await client.acknowledge_import_tasks([1, 2])
        await client.restore_trash_document(42)
        assert len(seen) == 5
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_import_pagination_rejects_incomplete_response():
    client = PaperlessClient("http://paperless.test", "token")
    client._client = httpx.AsyncClient(
        base_url=client.base_url,
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                200, json={"count": 2, "next": None, "results": [{"id": 1}]}
            )
        ),
    )
    try:
        with pytest.raises(PaperlessError):
            await client.list_import_tasks()
    finally:
        await client.aclose()


@pytest.mark.asyncio
async def test_trash_delay_uses_paperless_settings():
    client = PaperlessClient("http://paperless.test", "token")
    client._client = httpx.AsyncClient(
        base_url=client.base_url,
        transport=httpx.MockTransport(
            lambda request: httpx.Response(200, json={"settings": {"trash_delay": 14}})
        ),
    )
    try:
        assert await client.get_trash_delay() == 14
    finally:
        await client.aclose()
