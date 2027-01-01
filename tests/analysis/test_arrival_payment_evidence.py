"""Tyrion payment evidence gathered after arrival analysis."""

from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest

from doc_intelligence_hub.api import arrival_payment_evidence as evidence
from doc_intelligence_hub.modules.action_queue.config import settings as database_settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    Obligation,
    PaymentCheckRun,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    TyrionBillMatchingClient,
    TyrionBillMatchResponseV2,
)

DOCUMENT_ID = 42


def _no_match(request):
    return TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": request.request_ref,
            "billRef": request.bill_ref,
            "matchStatus": "noMatch",
            "paymentStatus": "unmatched",
            "selectedTransactionRef": None,
            "candidates": [],
            "searchContext": {
                "anchorDate": "2026-10-10",
                "windowStart": "2026-09-10",
                "windowEnd": "2026-11-10",
                "dateWindowDays": 30,
                "amountToleranceMinor": 100,
                "sourceAsOf": "2026-10-12T12:00:00Z",
                "searchedAt": "2026-10-12T12:01:00Z",
                "eligibleAccountCount": 1,
                "candidatePoolSize": 0,
            },
        }
    )


@pytest.fixture
def tyrion(tmp_path, monkeypatch):
    monkeypatch.setattr(database_settings, "database_url", f"sqlite:///{tmp_path / 'actions.db'}")
    monkeypatch.setattr(evidence, "get_triage_setting", lambda *args: "USD")
    init_db()
    credentials = {
        "url": "http://tyrion.test/bill-matches",
        "api_token": "token",
        "verify_ssl": True,
        "timeout_seconds": 1.0,
    }
    monkeypatch.setattr(evidence, "_effective_bill_matching_credentials", lambda _: credentials)
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.payment_reconciliation."
        "_effective_bill_matching_credentials",
        lambda _: credentials,
    )
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.payment_reconciliation."
        "load_statement_config_from_request",
        lambda _: SimpleNamespace(source=SimpleNamespace(paperless_url=None)),
    )
    monkeypatch.setattr(
        TyrionBillMatchingClient, "bill_match_capabilities", AsyncMock(return_value=None)
    )
    check = AsyncMock(side_effect=_no_match)
    monkeypatch.setattr(TyrionBillMatchingClient, "check", check)
    hub_settings = SimpleNamespace(
        tyrion_bill_matching_connector_ref="tyrion-test",
        tyrion_payee_connector_ref=None,
        paperless_url=None,
    )
    request = SimpleNamespace(app=SimpleNamespace(state=SimpleNamespace(hub_settings=hub_settings)))
    return SimpleNamespace(request=request, check=check, credentials=credentials)


def _paperless(monkeypatch, *, title: str, amount: str | None = "USD125.00"):
    custom_fields = [{"field": 1, "value": amount}] if amount else []
    client = SimpleNamespace(
        get_document=AsyncMock(
            return_value={
                "id": DOCUMENT_ID,
                "title": title,
                "correspondent": 7,
                "created_date": "2026-10-10",
                "custom_fields": custom_fields,
                "content": title,
            }
        ),
        fetch_all_metadata=AsyncMock(return_value=({7: "City Utilities"}, {}, {})),
        list_custom_fields=AsyncMock(return_value=[{"id": 1, "name": "Document Amount"}]),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(evidence, "make_paperless_client", lambda _: client)


def _add_actions(*specs: dict) -> None:
    db = get_session()
    try:
        for index, spec in enumerate(specs, start=1):
            ready = spec.get("ready", True)
            if ready:
                db.add(
                    Obligation(
                        id=f"obligation-{index}",
                        status="open",
                        expected_amount_minor=10_000,
                        currency="USD",
                        primary_action_id=index,
                    )
                )
            db.add(
                Action(
                    id=index,
                    document_id=DOCUMENT_ID,
                    document_title="Loan statement",
                    action_type="PAY",
                    title=f"Pay loan {index}",
                    amount=100.0 * index,
                    due_date=date(2026, 10, 20),
                    payee_or_owner="City Utilities",
                    status=spec.get("status", "pending"),
                    action_ready=ready,
                    obligation_id=f"obligation-{index}" if ready else None,
                )
            )
        db.commit()
    finally:
        db.close()


def _rows(model):
    db = get_session()
    try:
        return db.query(model).all()
    finally:
        db.close()


@pytest.mark.asyncio
async def test_each_pay_action_is_checked_once_and_never_completed(tyrion):
    _add_actions({}, {})

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    assert tyrion.check.await_count == 2
    assert sorted(run.action_id for run in _rows(PaymentCheckRun)) == [1, 2]
    assert {action.status for action in _rows(Action)} == {"pending"}
    assert _rows(DocumentPaymentCheck) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("title", ["Water bill", "Card statement", "Payment confirmation"])
async def test_document_without_pay_action_is_checked_once(tyrion, monkeypatch, title):
    _paperless(monkeypatch, title=title)

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    assert tyrion.check.await_count == 1
    (check,) = _rows(DocumentPaymentCheck)
    assert check.status == "completed"
    assert check.request_payload["expectedAmountMinor"] == 12_500
    assert _rows(Action) == []


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("title", "amount"),
    [("Water bill", None), ("Bank statement", "USD125.00"), ("Lease", "USD125.00")],
)
async def test_document_without_payment_criteria_is_not_searched(
    tyrion, monkeypatch, title, amount
):
    _paperless(monkeypatch, title=title, amount=amount)

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    tyrion.check.assert_not_awaited()
    assert _rows(DocumentPaymentCheck) == []


@pytest.mark.asyncio
async def test_pay_action_awaiting_review_gets_a_document_check(tyrion):
    _add_actions({"ready": False})

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    (check,) = _rows(DocumentPaymentCheck)
    assert check.request_payload["expectedAmountMinor"] == 10_000


@pytest.mark.asyncio
async def test_multiple_held_payments_never_use_document_total(tyrion, monkeypatch):
    _add_actions({"ready": False}, {"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount="USD999.00")

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    await evidence.check_payment_evidence_after_review(tyrion.request, [1, 2])

    tyrion.check.assert_not_awaited()
    assert _rows(DocumentPaymentCheck) == []
    assert _rows(Obligation) == []


@pytest.mark.asyncio
async def test_post_approval_checks_are_idempotent_and_ignore_held_siblings(tyrion):
    _add_actions({}, {"ready": False})

    await evidence.check_payment_evidence_after_review(tyrion.request, [1, 2])
    await evidence.check_payment_evidence_after_review(tyrion.request, [1, 2])

    assert tyrion.check.await_count == 1
    assert [run.action_id for run in _rows(PaymentCheckRun)] == [1]


@pytest.mark.asyncio
async def test_proposal_origin_never_triggers_an_action_check(tyrion):
    _add_actions({})
    db = get_session()
    try:
        action = db.get(Action, 1)
        action.origin = "analysis_proposal"
        action.human_reviewed = True
        db.commit()
    finally:
        db.close()

    await evidence.check_payment_evidence_after_review(tyrion.request, [1])

    tyrion.check.assert_not_awaited()
    assert _rows(PaymentCheckRun) == []


@pytest.mark.asyncio
async def test_finished_pay_action_is_left_alone(tyrion):
    _add_actions({"status": "completed"})

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    tyrion.check.assert_not_awaited()


@pytest.mark.asyncio
async def test_unconfigured_tyrion_leaves_payment_unchecked(tyrion):
    _add_actions({})
    tyrion.credentials["url"] = None

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    assert _rows(PaymentCheckRun) == []


@pytest.mark.asyncio
async def test_unavailable_tyrion_is_not_recorded_as_no_match(tyrion, monkeypatch):
    _paperless(monkeypatch, title="Water bill")
    tyrion.check.side_effect = httpx.ConnectError("offline")

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    (check,) = _rows(DocumentPaymentCheck)
    assert check.status == "source_unavailable"
