from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

import httpx

_PATH = Path(__file__).parents[1] / "tools" / "measure_preview.py"
_SPEC = importlib.util.spec_from_file_location("measure_preview", _PATH)
measure_preview = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = measure_preview
_SPEC.loader.exec_module(measure_preview)


def test_reports_timings_revalidation_and_range_without_document_content():
    body = b"%PDF-1.7\n/Linearized 1\nprivate statement text"

    def handle(request):
        if request.url.path.endswith("/404/preview"):
            return httpx.Response(404)
        if request.headers.get("if-none-match") == '"v1"':
            return httpx.Response(304)
        if "range" in request.headers:
            return httpx.Response(200, content=body)
        return httpx.Response(200, content=body, headers={"etag": '"v1"'})

    client = httpx.Client(base_url="http://test", transport=httpx.MockTransport(handle))
    rows = measure_preview.run(client, client, [1], "preview", 2)
    rows += measure_preview.run(client, None, [404], "preview", 2)

    owl, paperless, missing = rows
    assert (owl["bytes"], owl["linearized"], owl["revalidate_status"]) == (len(body), True, 304)
    assert paperless["range"] is False
    assert missing == {"document_id": 404, "source": "owl", "error": "HTTP 404"}
    assert "private" not in measure_preview.format_table(rows) + repr(rows)


def test_revalidates_by_date_when_there_is_no_etag():
    modified = "Wed, 30 Dec 2026 20:19:06 GMT"

    def handle(request):
        if request.headers.get("if-modified-since") == modified:
            return httpx.Response(304)
        return httpx.Response(200, content=b"%PDF-1.7", headers={"last-modified": modified})

    client = httpx.Client(base_url="http://test", transport=httpx.MockTransport(handle))

    assert measure_preview.run(client, None, [1], "preview", 1)[0]["revalidate_status"] == 304
