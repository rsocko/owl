from __future__ import annotations

import asyncio
from datetime import date

import httpx

from doc_intelligence_hub.modules.action_queue.config import settings
from doc_intelligence_hub.modules.action_queue.database import get_session, init_db
from doc_intelligence_hub.modules.action_queue.match_context import transaction_categories
from doc_intelligence_hub.modules.action_queue.match_policy import (
    MatchPreferences,
    apply_match_policy,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    TyrionBillMatchResponseV2,
)


def _response(*candidates: tuple[str, str, str], selected: str | None = None):
    return TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": "request-1",
            "billRef": "bill-1",
            "matchStatus": "matched" if selected else "ambiguous",
            "paymentStatus": "paid" if selected else "ambiguous",
            "selectedTransactionRef": selected,
            "candidates": [
                {
                    "rank": rank,
                    "transactionRef": ref,
                    "transactionDate": paid_on,
                    "transactionState": "posted",
                    "payee": payee,
                    "amountMinor": 10_000,
                    "currency": "USD",
                    "accountDisplayName": "Checking",
                    "scoreBasisPoints": 9000,
                    "confidence": "high",
                    "signals": [
                        {"kind": kind, "strength": "none", "contributionBasisPoints": 0}
                        for kind in ("amount", "date", "payee", "account")
                    ],
                }
                for rank, (ref, paid_on, payee) in enumerate(candidates, start=1)
            ],
            "searchContext": {
                "anchorDate": "2026-10-10",
                "windowStart": "2026-09-10",
                "windowEnd": "2026-11-30",
                "dateWindowDays": 30,
                "amountToleranceMinor": 100,
                "sourceAsOf": "2026-11-30T12:00:00Z",
                "searchedAt": "2026-11-30T12:01:00Z",
                "eligibleAccountCount": 1,
                "candidatePoolSize": 8,
            },
        }
    )


def _refs(response) -> list[str]:
    return [candidate.transaction_ref for candidate in response.candidates]


DATES = {"bill_date": date(2026, 10, 1), "due_date": date(2026, 10, 20)}


def test_hides_earlier_transactions_and_prefers_on_time_then_closer() -> None:
    response = _response(
        ("before", "2026-09-30", "Utility"),
        ("far-late", "2026-11-20", "Utility"),
        ("late", "2026-10-22", "Utility"),
        ("early", "2026-10-02", "Utility"),
        ("on-due", "2026-10-20", "Utility"),
        selected="before",
    )

    ranked, hidden = apply_match_policy(response, MatchPreferences(**DATES))

    assert hidden == 1
    assert _refs(ranked) == ["on-due", "early", "late", "far-late"]
    assert [candidate.rank for candidate in ranked.candidates] == [1, 2, 3, 4]
    assert ranked.match_status == "ambiguous"
    assert ranked.selected_transaction_ref is None


def test_keeps_recorded_transactions_and_honors_an_explicit_start() -> None:
    response = _response(
        ("recorded", "2026-08-01", "Utility"),
        ("asked", "2026-09-25", "Utility"),
        ("older", "2026-09-01", "Utility"),
    )

    ranked, hidden = apply_match_policy(
        response,
        MatchPreferences(**DATES, explicit_start=date(2026, 9, 20), protected_refs={"recorded"}),
    )

    assert hidden == 1
    assert set(_refs(ranked)) == {"recorded", "asked"}


def test_linked_payee_and_category_outrank_timing_within_the_limit() -> None:
    response = _response(
        ("on-due", "2026-10-20", "Unrelated"),
        ("category", "2026-10-12", "Other"),
        ("payee", "2026-10-08", "City  Power"),
    )

    ranked, _ = apply_match_policy(
        response,
        MatchPreferences(
            **DATES,
            payee_names={"city power"},
            category_ids={"utilities"},
            category_by_ref={"category": "utilities"},
        ),
        limit=2,
    )

    assert _refs(ranked) == ["payee", "category"]


def test_transaction_categories_are_cached(tmp_path, monkeypatch) -> None:
    monkeypatch.setattr(settings, "database_url", f"sqlite:///{tmp_path / 'actions.db'}")
    init_db()
    requested: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        ref = request.url.path.rsplit("/", 1)[-1]
        requested.append(ref)
        return httpx.Response(
            200, json={"transaction": {"id": ref, "category": {"id": "c1", "name": "Power"}}}
        )

    credentials = {"url": "http://tyrion.test/api/connector/v1/bill-matches"}
    transport = httpx.MockTransport(handler)
    db = get_session()
    try:
        for _ in range(2):
            categories = asyncio.run(
                transaction_categories(
                    db, credentials, "cache-test", ["txn-1"], transport=transport
                )
            )
            assert categories == {"txn-1": "c1"}
    finally:
        db.close()
    assert requested == ["txn-1"]
