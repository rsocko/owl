"""Measure how fast OWL delivers document previews and thumbnails.

    python tools/measure_preview.py --owl-url https://owl.example.com 12 345 678

Add ``--paperless-url`` (with PAPERLESS_API_TOKEN set) to also time Paperless
directly and check whether it honours Range requests.

Prints document IDs, sizes and timings only. Document bytes are never saved.
"""

from __future__ import annotations

import argparse
import json
import os
import statistics
import sys
import time
from dataclasses import dataclass

import httpx


@dataclass
class Fetch:
    status: int
    headers: httpx.Headers
    first_byte_ms: float
    total_ms: float
    size: int
    head: bytes


def fetch(client: httpx.Client, url: str, headers: dict[str, str] | None = None) -> Fetch:
    started = time.perf_counter()
    first_byte = None
    size = 0
    head = b""
    with client.stream("GET", url, headers=headers) as response:
        for chunk in response.iter_bytes():
            if first_byte is None:
                first_byte = time.perf_counter()
            size += len(chunk)
            if len(head) < 1024:
                head += chunk[: 1024 - len(head)]
    finished = time.perf_counter()
    return Fetch(
        status=response.status_code,
        headers=response.headers,
        first_byte_ms=((first_byte or finished) - started) * 1000,
        total_ms=(finished - started) * 1000,
        size=size,
        head=head,
    )


def measure(client: httpx.Client, url: str, runs: int) -> dict:
    """Time full downloads, then one revalidation like the browser would send."""
    fetch(client, url)  # Warm-up: connection setup and server caches are not counted.
    samples = [fetch(client, url) for _ in range(runs)]
    failed = next((sample for sample in samples if sample.status != 200), None)
    if failed:
        return {"error": f"HTTP {failed.status}"}
    last = samples[-1]
    result = {
        "bytes": last.size,
        "first_byte_ms": round(statistics.median(s.first_byte_ms for s in samples)),
        "total_ms": round(statistics.median(s.total_ms for s in samples)),
        "slowest_ms": round(max(s.total_ms for s in samples)),
        "linearized": b"/Linearized" in last.head if last.head.startswith(b"%PDF") else None,
    }
    conditional = {}
    if etag := last.headers.get("etag"):
        conditional = {"If-None-Match": etag}
    elif modified := last.headers.get("last-modified"):
        conditional = {"If-Modified-Since": modified}
    if conditional:
        again = fetch(client, url, conditional)
        result["revalidate_status"] = again.status
        result["revalidate_ms"] = round(again.total_ms)
    return result


def range_supported(client: httpx.Client, url: str) -> bool:
    with client.stream("GET", url, headers={"Range": "bytes=0-99"}) as response:
        return response.status_code == 206


def run(
    owl: httpx.Client,
    paperless: httpx.Client | None,
    document_ids: list[int],
    kind: str,
    runs: int,
) -> list[dict]:
    rows = []
    for document_id in document_ids:
        targets = [("owl", owl, f"api/statements/documents/{document_id}/{kind}")]
        if paperless:
            targets.append(("paperless", paperless, f"api/documents/{document_id}/{kind}/"))
        for source, client, path in targets:
            row = {"document_id": document_id, "source": source}
            try:
                row.update(measure(client, path, runs))
                if source == "paperless" and "error" not in row:
                    row["range"] = range_supported(client, path)
            except httpx.HTTPError as exc:
                row["error"] = type(exc).__name__
            rows.append(row)
    return rows


def format_table(rows: list[dict]) -> str:
    columns = [
        "document_id",
        "source",
        "bytes",
        "first_byte_ms",
        "total_ms",
        "slowest_ms",
        "revalidate_status",
        "revalidate_ms",
        "linearized",
        "range",
        "error",
    ]
    columns = [name for name in columns if any(row.get(name) is not None for row in rows)]
    table = [columns] + [
        ["-" if row.get(name) is None else str(row[name]) for name in columns] for row in rows
    ]
    widths = [max(len(line[index]) for line in table) for index in range(len(columns))]
    return "\n".join(
        "  ".join(cell.rjust(width) for cell, width in zip(line, widths, strict=True))
        for line in table
    )


def main() -> int:
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument("document_ids", nargs="+", type=int, help="Paperless document IDs")
    parser.add_argument("--owl-url", required=True)
    parser.add_argument("--paperless-url", help="also measure Paperless directly")
    parser.add_argument("--kind", choices=["preview", "thumb"], default="preview")
    parser.add_argument("--runs", type=int, default=5)
    parser.add_argument(
        "--header",
        action="append",
        default=[],
        metavar="NAME:VALUE",
        help="extra header for OWL, such as a reverse proxy login",
    )
    parser.add_argument("--json", action="store_true", help="print JSON to save and compare")
    args = parser.parse_args()
    if args.runs < 1:
        parser.error("--runs must be at least 1")
    if any(":" not in header for header in args.header):
        parser.error("--header must look like NAME:VALUE")
    token = os.getenv("PAPERLESS_API_TOKEN")
    if args.paperless_url and not token:
        parser.error("--paperless-url needs PAPERLESS_API_TOKEN")

    headers = (header.split(":", 1) for header in args.header)
    owl = httpx.Client(
        base_url=args.owl_url,
        headers={name.strip(): value.strip() for name, value in headers},
        timeout=120,
    )
    paperless = (
        httpx.Client(
            base_url=args.paperless_url,
            headers={"Authorization": f"Token {token}"},
            timeout=120,
        )
        if args.paperless_url
        else None
    )
    with owl:
        try:
            rows = run(owl, paperless, args.document_ids, args.kind, args.runs)
        finally:
            if paperless:
                paperless.close()
    print(json.dumps(rows, indent=2) if args.json else format_table(rows))
    return 1 if any("error" in row for row in rows) else 0


if __name__ == "__main__":
    sys.exit(main())
