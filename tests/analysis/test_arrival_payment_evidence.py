"""Tyrion payment evidence gathered after arrival analysis."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from datetime import date, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import BackgroundTasks, FastAPI, HTTPException
from fastapi.testclient import TestClient

from doc_intelligence_hub.api import arrival_payment_evidence as evidence
from doc_intelligence_hub.api import automatic_payment_work as work
from doc_intelligence_hub.api import proposal_payment_evidence as proposals
from doc_intelligence_hub.api.app import HubSettings
from doc_intelligence_hub.api.proposal_payment_evidence import (
    proposal_projection,
    queue_changed_proposals,
)
from doc_intelligence_hub.api.routers.payment_reconciliation import search_proposal_payment
from doc_intelligence_hub.modules.action_queue.config import settings as database_settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    AutomaticPaymentWork,
    DocumentPaymentCheck,
    Obligation,
    PaymentCheckRun,
    ProposalPaymentCheck,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    TyrionBillMatchingClient,
    TyrionBillMatchResponseV2,
    _utcnow,
)

DOCUMENT_ID = 42


@pytest.mark.asyncio
@pytest.mark.parametrize("analysis_committed", [False, True])
async def test_arrival_crash_before_search_enqueue_requires_reconciliation(
    tyrion, monkeypatch, analysis_committed
):
    from doc_intelligence_hub.api.routers import analysis
    from doc_intelligence_hub.modules.analysis import rule_executor
    from doc_intelligence_hub.modules.analysis.models import ExecuteRequest, TriggerType

    tyrion.request.app.state.hub_settings.analyze_on_arrival = True

    async def interrupted_analysis(**kwargs):
        if analysis_committed:
            _add_actions({"ready": False})
            return {"errors": [], "results": [{"success": True}]}
        raise asyncio.CancelledError

    def interrupted_enqueue(_):
        raise asyncio.CancelledError

    monkeypatch.setattr(analysis, "execute_trigger", interrupted_analysis)
    monkeypatch.setattr(analysis, "queue_arrival_payment_work", interrupted_enqueue)
    with pytest.raises(asyncio.CancelledError):
        await analysis.trigger_execution(
            ExecuteRequest(
                trigger_type=TriggerType.DOCUMENT_ADDED, document_id=DOCUMENT_ID, dry_run=False
            ),
            tyrion.request,
            BackgroundTasks(),
        )
    db = get_session()
    recovery = db.get(AutomaticPaymentWork, f"arrival-analysis:{DOCUMENT_ID}")
    assert recovery.status == "running"
    assert db.get(AutomaticPaymentWork, f"arrival:{DOCUMENT_ID}") is None
    recovery.lease_until = _utcnow() - timedelta(seconds=1)
    db.commit()
    db.close()

    recovered = AsyncMock()
    monkeypatch.setattr(rule_executor, "execute_trigger", recovered)
    await work.drain_payment_work(tyrion.request, [f"arrival-analysis:{DOCUMENT_ID}"])
    recovered.assert_not_awaited()
    db = get_session()
    recovery = db.get(AutomaticPaymentWork, f"arrival-analysis:{DOCUMENT_ID}")
    assert recovery.status == "needs_reconciliation"
    assert recovery.error_code == "arrival_analysis_outcome_uncertain"
    assert db.get(AutomaticPaymentWork, f"arrival:{DOCUMENT_ID}") is None
    db.close()
    tyrion.check.assert_not_awaited()
    assert work.begin_arrival_analysis(DOCUMENT_ID) is None


@pytest.mark.asyncio
async def test_failed_analysis_keeps_uncertain_intent_without_replay(tyrion, monkeypatch):
    job = work.begin_arrival_analysis(DOCUMENT_ID)
    work.finish_arrival_analysis(job, False)
    await work.drain_payment_work(tyrion.request, [job["id"]])
    db = get_session()
    assert db.get(AutomaticPaymentWork, job["id"]).status == "needs_reconciliation"
    assert db.get(AutomaticPaymentWork, f"arrival:{DOCUMENT_ID}") is None
    db.close()
    tyrion.check.assert_not_awaited()


def test_legacy_pending_arrival_is_quarantined_without_claiming(tyrion):
    db = get_session()
    try:
        db.add(
            AutomaticPaymentWork(
                id=f"arrival-analysis:{DOCUMENT_ID}",
                document_id=DOCUMENT_ID,
                generation=3,
                status="pending",
                available_at=_utcnow(),
            )
        )
        db.commit()
    finally:
        db.close()
    assert work._claim(None, limit=1) == []
    assert work.begin_arrival_analysis(DOCUMENT_ID) is None
    assert work.list_arrival_reconciliation(0, 100) == [
        {"document_id": DOCUMENT_ID, "generation": 3, "status": "needs_reconciliation"}
    ]


def test_concurrent_arrivals_only_start_one_analysis(tyrion):
    with ThreadPoolExecutor(max_workers=4) as executor:
        jobs = list(executor.map(lambda _: work.begin_arrival_analysis(DOCUMENT_ID), range(4)))
    claimed = [job for job in jobs if job is not None]
    assert len(claimed) == 1
    assert work.finish_arrival_analysis(claimed[0], True)


def test_stale_arrival_cannot_complete_after_reconciliation(tyrion):
    original = work.begin_arrival_analysis(DOCUMENT_ID)
    db = get_session()
    try:
        db.get(AutomaticPaymentWork, original["id"]).lease_until = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()
    assert not work.finish_arrival_analysis(original, True)
    assert work.list_arrival_reconciliation(0, 100)[0]["generation"] == original["generation"]
    assert not work.finish_arrival_analysis(original, True)
    assert work.acknowledge_arrival_reconciliation(DOCUMENT_ID, original["generation"])
    replacement = work.begin_arrival_analysis(DOCUMENT_ID)
    assert not work.finish_arrival_analysis(original, True)
    assert work.finish_arrival_analysis(replacement, True)


def test_reconciliation_requires_authenticated_explicit_review_and_current_generation(tyrion):
    from doc_intelligence_hub.api.routers import analysis

    job = work.begin_arrival_analysis(DOCUMENT_ID)
    db = get_session()
    db.get(AutomaticPaymentWork, job["id"]).lease_until = _utcnow() - timedelta(seconds=1)
    db.commit()
    db.close()
    app = FastAPI()
    app.state.hub_settings = HubSettings(
        _env_file=None, paperless_webhook_token="test-arrival-secret"
    )
    app.include_router(analysis.router)
    headers = {"Authorization": "Bearer test-arrival-secret"}
    path = f"/api/analysis/arrival-reconciliation/{DOCUMENT_ID}/acknowledge"
    with TestClient(app) as client:
        assert client.get("/api/analysis/arrival-reconciliation").status_code == 401
        response = client.get("/api/analysis/arrival-reconciliation", headers=headers)
        assert response.json() == {
            "items": [
                {"document_id": DOCUMENT_ID, "generation": 1, "status": "needs_reconciliation"}
            ]
        }
        assert client.post(path, json={"generation": 1, "reviewed": True}).status_code == 401
        assert (
            client.post(
                path, headers=headers, json={"generation": 1, "reviewed": False}
            ).status_code
            == 422
        )
        assert (
            client.post(path, headers=headers, json={"generation": 2, "reviewed": True}).status_code
            == 409
        )
        assert work.begin_arrival_analysis(DOCUMENT_ID) is None
        assert (
            client.post(path, headers=headers, json={"generation": 1, "reviewed": True}).status_code
            == 200
        )
        assert client.get("/api/analysis/arrival-reconciliation", headers=headers).json() == {
            "items": []
        }
    assert work.begin_arrival_analysis(DOCUMENT_ID)["generation"] == 2
    tyrion.check.assert_not_awaited()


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
                    amount=spec.get("amount", 100.0 * index),
                    due_date=date(2026, 10, 20),
                    payee_or_owner="City Utilities",
                    reference=spec.get("reference"),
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
async def test_pay_action_awaiting_review_gets_a_proposal_check(tyrion, monkeypatch):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    (check,) = _rows(ProposalPaymentCheck)
    assert check.request_payload["expectedAmountMinor"] == 10_000
    assert check.status == "completed"
    assert _rows(DocumentPaymentCheck) == []
    assert _rows(Obligation) == []


@pytest.mark.asyncio
async def test_multiple_held_payments_are_searched_before_separate_document_total(
    tyrion, monkeypatch
):
    _add_actions({"ready": False, "reference": "LOAN-1"}, {"ready": False, "reference": "LOAN-2"})
    _paperless(monkeypatch, title="Loan statement", amount="USD999.00")

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    await evidence.check_payment_evidence_after_review(tyrion.request, [1, 2])

    assert [call.args[0].expected_amount_minor for call in tyrion.check.await_args_list] == [
        10_000,
        20_000,
        99_900,
    ]
    assert [call.args[0].reference for call in tyrion.check.await_args_list] == [
        "LOAN-1",
        "LOAN-2",
        None,
    ]
    assert len(_rows(ProposalPaymentCheck)) == 2
    assert len(_rows(DocumentPaymentCheck)) == 1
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
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
@pytest.mark.parametrize("document_amount", [None, "USD999.00"])
async def test_missing_proposal_amount_is_unchecked_not_no_match(
    tyrion, monkeypatch, document_amount
):
    _add_actions({"ready": False}, {"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=document_amount)
    db = get_session()
    try:
        db.get(Action, 1).amount = None
        db.commit()
    finally:
        db.close()

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    assert tyrion.check.await_count == (2 if document_amount else 1)
    db = get_session()
    try:
        first = proposal_projection(db, db.get(Action, 1))
        second = proposal_projection(db, db.get(Action, 2))
        assert first["state"] == "unchecked" and first["reason"] == "missing_amount"
        assert first["candidates"] == []
        assert second["state"] == "no_match"
        assert db.query(Obligation).count() == db.query(PaymentCheckRun).count() == 0
    finally:
        db.close()


@pytest.mark.asyncio
async def test_proposal_failure_does_not_block_other_proposals_and_is_retried(tyrion, monkeypatch):
    _add_actions({"ready": False}, {"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)

    def one_offline(query):
        if query.expected_amount_minor == 10_000:
            raise httpx.ConnectError("offline")
        return _no_match(query)

    tyrion.check.side_effect = one_offline
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    db = get_session()
    try:
        assert db.get(ProposalPaymentCheck, 1).status == "source_unavailable"
        assert db.get(ProposalPaymentCheck, 2).status == "completed"
        projection = proposal_projection(db, db.get(Action, 1))
        assert projection["state"] == "source_unavailable" and projection["search_scheduled"]
        job = db.get(AutomaticPaymentWork, f"arrival:{DOCUMENT_ID}")
        assert job.status == "pending"
        job.available_at = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()
    tyrion.check.side_effect = _no_match

    await work.drain_payment_work(tyrion.request)

    assert tyrion.check.await_count == 3
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
async def test_restart_recovers_expired_work_lease_without_creating_obligations(
    tyrion, monkeypatch
):
    _add_actions({"ready": False}, {"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    (claimed,) = work._claim([work_id], limit=1)
    assert claimed["id"] == work_id
    assert work._claim([work_id], limit=1) == []
    # A different DB session sees persisted intent even if its original worker never ran.
    db = get_session()
    try:
        row = db.get(AutomaticPaymentWork, work_id)
        assert row.status == "running"
        row.lease_until = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()

    await work.drain_payment_work(tyrion.request)
    await work.drain_payment_work(tyrion.request)

    assert tyrion.check.await_count == 2
    assert _rows(AutomaticPaymentWork)[0].status == "completed"
    assert len(_rows(ProposalPaymentCheck)) == 2
    assert _rows(Obligation) == []


@pytest.mark.asyncio
async def test_changed_proposal_inputs_hide_old_candidates_and_recheck(tyrion, monkeypatch):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    db = get_session()
    try:
        action = db.get(Action, 1)
        action.amount = 250
        action.version += 1
        db.commit()
        assert proposal_projection(db, action)["state"] == "unchecked"
    finally:
        db.close()

    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)

    assert [call.args[0].expected_amount_minor for call in tyrion.check.await_args_list] == [
        10_000,
        25_000,
    ]


@pytest.mark.asyncio
@pytest.mark.parametrize("manual", [False, True])
async def test_proposal_reset_and_search_intent_roll_back_together(tyrion, monkeypatch, manual):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    old_digest = _rows(ProposalPaymentCheck)[0].input_digest
    old_generation = _rows(AutomaticPaymentWork)[0].generation
    if not manual:
        db = get_session()
        try:
            db.get(Action, 1).amount = 250
            db.commit()
        finally:
            db.close()
    enqueue = proposals.enqueue_arrival_payment_work

    def fail_after_enqueue(db, document_id):
        enqueue(db, document_id)
        raise RuntimeError("interrupted before commit")

    monkeypatch.setattr(proposals, "enqueue_arrival_payment_work", fail_after_enqueue)
    with pytest.raises(RuntimeError, match="interrupted before commit"):
        if manual:
            proposals.request_proposal_search(DOCUMENT_ID, 1)
        else:
            proposals.queue_changed_proposals()

    check = _rows(ProposalPaymentCheck)[0]
    assert check.input_digest == old_digest and check.status == "completed"
    job = _rows(AutomaticPaymentWork)[0]
    assert job.generation == old_generation and job.status == "completed"


@pytest.mark.asyncio
async def test_cancelled_proposal_search_is_recovered_after_lease_expiry(tyrion, monkeypatch):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    tyrion.check.side_effect = asyncio.CancelledError()
    with pytest.raises(asyncio.CancelledError):
        await work.drain_payment_work(tyrion.request, [work_id])
    db = get_session()
    try:
        job = db.get(AutomaticPaymentWork, work_id)
        assert job.status == "running"
        check = db.get(ProposalPaymentCheck, 1)
        assert check.status == "checking"
        job.lease_until = _utcnow() - timedelta(seconds=1)
        check.updated_at = _utcnow() - timedelta(minutes=16)
        db.commit()
    finally:
        db.close()
    tyrion.check.side_effect = _no_match

    await work.drain_payment_work(tyrion.request, [work_id])

    assert tyrion.check.await_count == 2
    assert _rows(AutomaticPaymentWork)[0].status == "completed"
    assert _rows(ProposalPaymentCheck)[0].status == "completed"
    assert _rows(Obligation) == []


@pytest.mark.asyncio
async def test_approval_work_is_persisted_before_background_callback(tyrion):
    _add_actions({"ready": False})
    db = get_session()
    try:
        action = db.get(Action, 1)
        action.action_ready = True
        assert evidence.prepare_review_payment_checks(db, [action]) == [1]
        db.commit()
    finally:
        db.close()
    assert _rows(AutomaticPaymentWork)[0].status == "pending"

    await work.drain_payment_work(tyrion.request)

    assert tyrion.check.await_count == 1
    assert _rows(AutomaticPaymentWork)[0].status == "completed"
    assert _rows(Action)[0].status == "pending"


def test_redelivery_during_a_lease_keeps_new_work_pending(tyrion):
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    (claimed,) = work._claim([work_id], limit=1)
    work.queue_arrival_payment_work(DOCUMENT_ID)

    work._release(claimed, True, None)

    (job,) = _rows(AutomaticPaymentWork)
    assert job.status == "pending" and job.generation == 2


def test_expired_or_replaced_lease_cannot_record_a_work_outcome(tyrion):
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    (original,) = work._claim([work_id], limit=1)
    db = get_session()
    try:
        db.get(AutomaticPaymentWork, work_id).lease_until = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()

    assert work._release(original, True, None) is False
    assert _rows(AutomaticPaymentWork)[0].status == "running"
    (replacement,) = work._claim([work_id], limit=1)
    assert work._release(original, True, None) is False
    assert _rows(AutomaticPaymentWork)[0].lease_token == replacement["token"]
    assert work._release(replacement, True, None) is True
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


def test_concurrent_redeliveries_keep_every_generation(tyrion):
    work.queue_arrival_payment_work(DOCUMENT_ID)

    def enqueue(_):
        db = get_session()
        try:
            work.enqueue_arrival_payment_work(db, DOCUMENT_ID)
            db.commit()
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(enqueue, range(12)))

    (job,) = _rows(AutomaticPaymentWork)
    assert job.status == "pending" and job.generation == 13


@pytest.mark.asyncio
async def test_worker_drains_persisted_work_on_startup(tyrion, monkeypatch):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    work.queue_arrival_payment_work(DOCUMENT_ID)
    drained = asyncio.Event()
    original = work.drain_payment_work

    async def observed(request):
        await original(request)
        drained.set()

    monkeypatch.setattr(work, "drain_payment_work", observed)
    worker = asyncio.create_task(work.payment_work_worker(tyrion.request.app))
    try:
        await asyncio.wait_for(drained.wait(), timeout=10)
    finally:
        worker.cancel()
        with pytest.raises(asyncio.CancelledError):
            await worker

    assert tyrion.check.await_count == 1
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
async def test_interrupted_document_search_is_recovered_after_lease_expiry(tyrion, monkeypatch):
    _paperless(monkeypatch, title="Water bill")
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    work._claim([work_id], limit=1)
    db = get_session()
    try:
        db.add(
            DocumentPaymentCheck(
                document_id=DOCUMENT_ID,
                revision=2,
                status="checking",
                run_id="interrupted",
                updated_at=_utcnow() - timedelta(minutes=16),
            )
        )
        db.get(AutomaticPaymentWork, work_id).lease_until = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()

    await work.drain_payment_work(tyrion.request)

    assert tyrion.check.await_count == 1
    assert _rows(DocumentPaymentCheck)[0].status == "completed"
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
async def test_committed_proposal_snapshot_is_not_researched_after_worker_interruption(
    tyrion, monkeypatch
):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    work_id = work.queue_arrival_payment_work(DOCUMENT_ID)
    original_release = work._release

    def interrupted(*args):
        raise RuntimeError("worker interrupted after snapshot commit")

    monkeypatch.setattr(work, "_release", interrupted)
    with pytest.raises(RuntimeError, match="after snapshot commit"):
        await work.drain_payment_work(tyrion.request)
    assert _rows(ProposalPaymentCheck)[0].status == "completed"
    monkeypatch.setattr(work, "_release", original_release)
    db = get_session()
    try:
        db.get(AutomaticPaymentWork, work_id).lease_until = _utcnow() - timedelta(seconds=1)
        db.commit()
    finally:
        db.close()

    await work.drain_payment_work(tyrion.request)

    assert tyrion.check.await_count == 1
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
async def test_corrected_proposal_is_searched_again_once(tyrion, monkeypatch):
    _add_actions({"ready": False, "amount": None})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    tyrion.check.assert_not_awaited()

    def edit(**values):
        db = get_session()
        try:
            action = db.get(Action, 1)
            for name, value in values.items():
                setattr(action, name, value)
            db.commit()
        finally:
            db.close()

    edit(amount=100, version=2)
    queue_changed_proposals()
    await work.drain_payment_work(tyrion.request)
    assert tyrion.check.await_count == 1

    edit(title="Renamed suggestion", version=3)
    queue_changed_proposals()
    assert _rows(AutomaticPaymentWork)[0].status == "completed"


@pytest.mark.asyncio
async def test_search_again_replaces_a_cached_proposal_result(tyrion, monkeypatch):
    _add_actions({"ready": False})
    _paperless(monkeypatch, title="Loan statement", amount=None)
    await evidence.check_payment_evidence_on_arrival(tyrion.request, DOCUMENT_ID)
    tasks = BackgroundTasks()

    response = await search_proposal_payment(tyrion.request, DOCUMENT_ID, 1, tasks)
    await tasks()

    assert response["status"] == "queued"
    assert tyrion.check.await_count == 2
    assert _rows(ProposalPaymentCheck)[0].status == "completed"
    assert _rows(Action)[0].status == "pending"
    assert _rows(Obligation) == []


@pytest.mark.parametrize(
    "values,action_id,status",
    [({"ready": True}, 1, 409), ({"ready": False, "amount": None}, 1, 409), ({}, 99, 404)],
)
@pytest.mark.asyncio
async def test_search_again_refuses_unsearchable_payments(tyrion, values, action_id, status):
    _add_actions(values)

    with pytest.raises(HTTPException) as error:
        await search_proposal_payment(tyrion.request, DOCUMENT_ID, action_id, BackgroundTasks())

    assert error.value.status_code == status
    assert _rows(AutomaticPaymentWork) == []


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
