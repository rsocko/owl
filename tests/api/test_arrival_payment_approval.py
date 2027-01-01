"""Payment evidence follows persisted operator approval, not review proposals."""

from datetime import date
from unittest.mock import AsyncMock

import pytest

from doc_intelligence_hub.api import arrival_payment_evidence as evidence
from doc_intelligence_hub.api.routers import payment_reconciliation
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    Obligation,
    PaymentCheckRun,
    get_session,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    TyrionBillMatchingClient,
    TyrionBillMatchResponseV2,
)
from doc_intelligence_hub.modules.triage.database import create_action_classification_review


@pytest.fixture
def payment_source(monkeypatch):
    credentials = {
        "url": "http://tyrion.test/bill-matches",
        "api_token": "token",
        "verify_ssl": True,
        "timeout_seconds": 1.0,
    }
    monkeypatch.setattr(evidence, "_effective_bill_matching_credentials", lambda _: credentials)
    monkeypatch.setattr(
        payment_reconciliation, "_effective_bill_matching_credentials", lambda _: credentials
    )
    monkeypatch.setattr(
        TyrionBillMatchingClient, "bill_match_capabilities", AsyncMock(return_value=None)
    )

    async def no_match(request):
        return TyrionBillMatchResponseV2.model_validate(
            {
                "contractVersion": "2.0",
                "requestRef": request.request_ref,
                "billRef": request.bill_ref,
                "matchStatus": "noMatch",
                "paymentStatus": "unmatched",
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

    check = AsyncMock(side_effect=no_match)
    monkeypatch.setattr(TyrionBillMatchingClient, "check", check)
    projection = AsyncMock()
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
        projection,
    )
    check.projection = projection
    return check


def _held_actions(*, proposal=False):
    db = get_session()
    try:
        actions = [
            Action(
                document_id=42,
                document_title="Two loan statement",
                action_type="PAY",
                title=f"Pay loan {index}",
                amount=amount,
                document_amount=999,
                correspondent="Loan Co",
                payee_or_owner="Loan Co",
                document_date=date(2026, 10, 10),
                action_ready=False,
                review_state="needs_review",
                origin="analysis_proposal" if proposal else "inferred",
            )
            for index, amount in enumerate((100, 200), start=1)
        ]
        db.add_all(actions)
        db.commit()
        return {action.id: action.version for action in actions}
    finally:
        db.close()


def _assert_independent_checks(payment_source, ids):
    assert sorted(
        call.args[0].expected_amount_minor for call in payment_source.await_args_list
    ) == [10_000, 20_000]
    db = get_session()
    try:
        assert {run.action_id for run in db.query(PaymentCheckRun)} == set(ids)
        assert db.query(Obligation).count() == 2
        assert db.query(DocumentPaymentCheck).count() == 0
        actions = db.query(Action).filter(Action.id.in_(ids)).all()
        assert sorted(action.amount for action in actions) == [100, 200]
        assert all(action.action_ready and action.status == "pending" for action in actions)
        assert all(action.origin != "analysis_proposal" for action in actions)
    finally:
        db.close()


def test_each_held_payment_is_checked_after_triage_approval(client, payment_source):
    ids = _held_actions(proposal=True)
    items = [
        create_action_classification_review(
            action_id=action_id,
            document_id=42,
            confidence=50,
            reason="Review each loan",
            metadata={},
        )
        for action_id in ids
    ]
    db = get_session()
    try:
        assert db.query(Obligation).count() == 0
    finally:
        db.close()

    for item in items:
        response = client.post(
            f"/api/triage/queue/{item['id']}/resolve", json={"action": "confirm"}
        )
        assert response.status_code == 200, response.text
        assert (
            client.post(
                f"/api/triage/queue/{item['id']}/resolve", json={"action": "confirm"}
            ).status_code
            == 409
        )

    _assert_independent_checks(payment_source, ids)


def test_confirm_and_file_checks_only_explicit_pay_amounts(client, mock_paperless, payment_source):
    ids = _held_actions(proposal=True)
    mock_paperless.get_document.return_value = {
        "id": 42,
        "title": "Two loan statement",
        "modified": "2026-10-16T12:00:00Z",
        "created": "2026-10-10",
        "tags": [1],
        "custom_fields": [{"field": 9, "value": "999.00"}],
    }
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Document Amount", "data_type": "float"}
    ]
    response = client.put(
        "/api/intake/documents/42",
        json={
            "expected_modified": "2026-10-16T12:00:00Z",
            "metadata": {},
            "disposition": "confirm_and_file",
            "action_versions": {str(key): value for key, value in ids.items()},
        },
    )
    assert response.status_code == 200, response.text
    _assert_independent_checks(payment_source, ids)
    assert all(
        "custom_fields" not in call.args[1]
        for call in mock_paperless.update_document.await_args_list
    )


def test_correcting_into_multiple_payments_checks_each_accepted_action(client, payment_source):
    ids = _held_actions(proposal=True)
    original_id = next(iter(ids))
    item = create_action_classification_review(
        action_id=original_id,
        document_id=42,
        confidence=50,
        reason="Review loans",
        metadata={},
    )
    response = client.post(
        f"/api/triage/queue/{item['id']}/resolve",
        json={
            "action": "correct",
            "payload": {
                "actions": [
                    {"action_type": "PAY", "title": "Pay first loan", "amount": 100},
                    {"action_type": "PAY", "title": "Pay second loan", "amount": 200},
                ]
            },
        },
    )
    assert response.status_code == 200, response.text
    _assert_independent_checks(payment_source, response.json()["action_ids"])
    assert payment_source.projection.await_args.kwargs["include_action_amount"] is False
    db = get_session()
    try:
        assert all(action.document_amount == 999 for action in db.query(Action))
        held = db.get(Action, list(ids)[1])
        assert held.action_ready is False and held.obligation_id is None
    finally:
        db.close()


@pytest.mark.parametrize("bulk", [False, True])
def test_restoring_false_positive_payments_schedules_only_ready_actions(
    client, payment_source, bulk
):
    ids = _held_actions()
    db = get_session()
    try:
        for action in db.query(Action).filter(Action.id.in_(ids)):
            action.status = "not_an_action"
        db.commit()
    finally:
        db.close()
    if bulk:
        response = client.post(
            "/api/queue/actions/bulk", json={"action": "reopen", "action_ids": list(ids)}
        )
        assert response.status_code == 200, response.text
    else:
        for action_id in ids:
            response = client.patch(f"/api/queue/actions/{action_id}", json={"status": "pending"})
            assert response.status_code == 200, response.text
    _assert_independent_checks(payment_source, ids)
