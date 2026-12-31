"""Process-wide Paperless connection pooling, taxonomy caching and observer hooks.

Everything here is in-memory and per process. Observer attributes never carry
URLs, document IDs, query strings or credentials.
"""

from __future__ import annotations

import asyncio
import copy
import logging
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Hashable
from http.cookiejar import DefaultCookiePolicy
from typing import Any

import httpx

logger = logging.getLogger(__name__)

TAXONOMY_TTL_SECONDS = 30.0
TAXONOMY_CACHE_MAX_ENTRIES = 64

_RESOURCES = frozenset(
    {
        "correspondents",
        "custom_fields",
        "document_types",
        "documents",
        "saved_views",
        "storage_paths",
        "tags",
        "tasks",
        "trash",
        "ui_settings",
        "workflows",
    }
)
_READ_METHODS = frozenset({"GET", "HEAD", "OPTIONS"})

PaperlessObserver = Callable[[str, dict[str, Any]], None]

_observers: list[PaperlessObserver] = []
_pool: dict[tuple, httpx.AsyncClient] = {}
_cache: OrderedDict[tuple, tuple[float, list[dict]]] = OrderedDict()
_inflight: dict[tuple, asyncio.Task] = {}
_generation = 0


def add_paperless_observer(observer: PaperlessObserver) -> Callable[[], None]:
    """Register a synchronous ``observer(event, attrs)``; returns a remover.

    Events are ``"request"`` (``method``, ``resource``, ``status`` with 0 for a
    transport failure, ``duration_ms``) and ``"cache"`` (``resource``, ``result``
    of hit, miss, coalesced, bypass or invalidate).
    """
    _observers.append(observer)

    def remove() -> None:
        if observer in _observers:
            _observers.remove(observer)

    return remove


def emit(event: str, attrs: dict[str, Any]) -> None:
    for observer in list(_observers):
        try:
            observer(event, dict(attrs))
        except Exception:
            logger.debug("Paperless observer failed", exc_info=True)


def _resource(path: str) -> str:
    segments = [segment for segment in path.split("/") if segment]
    if "api" in segments:
        position = segments.index("api") + 1
        if position < len(segments) and segments[position] in _RESOURCES:
            return segments[position]
    return "other"


def instrument(client: httpx.AsyncClient) -> httpx.AsyncClient:
    """Observe every request and drop cached taxonomies around every write.

    Wrapping ``send`` also covers callers that use the underlying client directly.
    """
    send = getattr(client, "send", None)
    if send is None:
        return client

    async def observed_send(request: httpx.Request, *args: Any, **kwargs: Any) -> httpx.Response:
        is_write = request.method not in _READ_METHODS
        if is_write:
            invalidate_taxonomy_cache(notify=False)
        status = 0
        start = time.perf_counter()
        try:
            response = await send(request, *args, **kwargs)
            status = response.status_code
            return response
        finally:
            if is_write:
                invalidate_taxonomy_cache()
            emit(
                "request",
                {
                    "method": request.method,
                    "resource": _resource(request.url.path),
                    "status": status,
                    "duration_ms": (time.perf_counter() - start) * 1000,
                },
            )

    client.send = observed_send  # type: ignore[method-assign]
    return client


def _drop_closed_loops() -> None:
    for key in list(_pool):
        if key[0].is_closed():
            _pool.pop(key, None)
    for key in list(_cache):
        if key[0].is_closed():
            _cache.pop(key, None)


def pooled_client(
    identity: tuple[Hashable, ...], factory: Callable[[], httpx.AsyncClient]
) -> httpx.AsyncClient:
    """Return the client shared by this event loop for one connection identity."""
    key = (asyncio.get_running_loop(), httpx.AsyncClient, *identity)
    client = _pool.get(key)
    if client is None or client.is_closed:
        _drop_closed_loops()
        client = factory()
        cookies = getattr(client, "cookies", None)
        if cookies is not None:
            # Token auth only: never let one request's session cookie affect another.
            cookies.jar.set_policy(DefaultCookiePolicy(allowed_domains=[]))
        _pool[key] = client
    return client


def invalidate_taxonomy_cache(*, notify: bool = True) -> None:
    """Forget cached taxonomies, including loads that are still in flight."""
    global _generation
    _generation += 1
    _cache.clear()
    if notify:
        emit("cache", {"resource": "all", "result": "invalidate"})


async def cached_taxonomy(
    identity: tuple[Hashable, ...],
    flight: tuple[Hashable, ...],
    resource: str,
    load: Callable[[], Awaitable[list[dict]]],
) -> list[dict]:
    """Serve a short-lived copy, coalescing concurrent misses. Errors are not cached."""
    loop = asyncio.get_running_loop()
    key = (loop, httpx.AsyncClient, *identity, resource)
    entry = _cache.get(key)
    if entry is not None and entry[0] > time.monotonic():
        emit("cache", {"resource": resource, "result": "hit"})
        return copy.deepcopy(entry[1])

    generation = _generation
    flight_key = (key, flight, generation)
    task = _inflight.get(flight_key)
    if task is None:
        emit("cache", {"resource": resource, "result": "miss"})

        async def fill() -> list[dict]:
            data = await load()
            if generation == _generation:
                _cache[key] = (time.monotonic() + TAXONOMY_TTL_SECONDS, data)
                _cache.move_to_end(key)
                while len(_cache) > TAXONOMY_CACHE_MAX_ENTRIES:
                    _cache.popitem(last=False)
            return data

        task = loop.create_task(fill())
        _inflight[flight_key] = task

        def finished(done: asyncio.Task) -> None:
            _inflight.pop(flight_key, None)
            if not done.cancelled():
                done.exception()

        task.add_done_callback(finished)
    else:
        emit("cache", {"resource": resource, "result": "coalesced"})
    # Shielded so one cancelled request does not fail the others waiting on the load.
    return copy.deepcopy(await asyncio.shield(task))


async def close_shared_paperless_clients() -> None:
    """Close this event loop's pooled clients. Call on application shutdown."""
    loop = asyncio.get_running_loop()
    loads = [task for task in _inflight.values() if task.get_loop() is loop]
    for task in loads:
        task.cancel()
    await asyncio.gather(*loads, return_exceptions=True)
    for key in list(_pool):
        if key[0] is loop:
            await _pool.pop(key).aclose()
    _cache.clear()
    _drop_closed_loops()
