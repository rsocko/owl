from __future__ import annotations

import asyncio
from datetime import UTC, date, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

import httpx
import pytest
from fastapi import HTTPException, Request
from pydantic import SecretStr

from doc_intelligence_hub.api.routers.payment_reconciliation import (
    _check_payment,
    _confirmed_payee_hints_for_action,
    _effective_bill_matching_credentials,
    _raise_service_error,
)
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    CompletionNoteProjection,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentActionReceipt,
    PaymentEvidence,
    PaymentReconciliationCase,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    PaymentCheckRequest,
    PaymentCheckRun,
    PaymentReconciliationService,
    PaymentRelationshipEvent,
    PaymentSearchOptions,
    TyrionBillMatchCapabilities,
    TyrionBillMatchResponseV2,
    TyrionInvalidResponseError,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.database import Database as StatementsDatabase
from doc_intelligence_hub.modules.statements.payee_review import (
    PayeePatternProjectionV1,
    PayeeReviewAction,
    PayeeReviewService,
)

RECEIPT_HEADERS = {"Authorization": "Bearer receipt-intake-test-token"}
MC_HEADERS = {"Authorization": "Bearer mc-secret"}


@pytest.fixture(autouse=True)
def legacy_tyrion_capabilities():
    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.bill_match_capabilities",
        new=AsyncMock(return_value=None),
    ):
        yield


@pytest.mark.parametrize(
    ("code", "message"),
    [
        ("payment_candidate_not_found", "This transaction is no longer in the payment results."),
        ("payment_candidate_not_reviewable", "This transaction can no longer be reviewed."),
        ("payment_rejection_not_undoable", "This transaction dismissal can no longer be undone."),
        ("payment_candidate_not_confirmable", "This transaction cannot be recorded"),
        ("payment_match_not_confirmable", "This payment match can no longer be recorded."),
        ("payment_too_many_dismissed_transactions", "at most 100 dismissed transaction exclusions"),
        ("payment_too_many_reviewed_payees", "at most 50 reviewed payee mappings"),
        ("payment_v3_request_too_large", "exceeds Tyrion's 32 KiB limit"),
    ],
)
def test_candidate_rejections_explain_the_reason(code: str, message: str) -> None:
    with pytest.raises(HTTPException) as raised:
        _raise_service_error(ValueError(code))
    assert raised.value.status_code == 409
    assert raised.value.detail["code"] == code
    assert message in raised.value.detail["message"]


def test_bill_matching_uses_ui_saved_tyrion_connection() -> None:
    app = SimpleNamespace(
        state=SimpleNamespace(
            hub_settings=SimpleNamespace(
                paperless_url="http://paperless.test",
                tyrion_bill_matching_url="http://deployment.test/api/connector/v1/bill-matches",
                tyrion_api_token=SecretStr("deployment-token"),
            )
        )
    )
    request = Request({"type": "http", "app": app})
    config = SimpleNamespace(
        runtime=SimpleNamespace(database_path="data/test.db"),
        source=SimpleNamespace(paperless_url=None),
    )

    policy_db = SimpleNamespace(
        get_external_signal_credentials=lambda _deployment_id: {
            "base_url": "https://tyrion.socko.us",
            "api_token": "saved-token",
            "verify_ssl": False,
            "timeout_seconds": 45,
        },
        close=lambda: None,
    )

    with (
        patch(
            "doc_intelligence_hub.api.routers.payment_reconciliation."
            "load_statement_config_from_request",
            return_value=config,
        ),
        patch(
            "doc_intelligence_hub.api.routers.payment_reconciliation.StatementsDatabase",
            return_value=policy_db,
        ),
    ):
        credentials = _effective_bill_matching_credentials(request)

    assert credentials == {
        "url": "https://tyrion.socko.us/api/connector/v1/bill-matches",
        "api_token": "saved-token",
        "verify_ssl": False,
        "timeout_seconds": 30.0,
    }


def test_payment_check_uses_confirmed_payee_mapping_for_action_correspondent(
    tmp_path,
) -> None:
    database_path = str(tmp_path / "statements.db")
    deployment_id = paperless_deployment_identity("http://paperless.test")
    review = PayeeReviewService(StatementsDatabase(database_path), deployment_id)
    try:
        review.database.reconcile_correspondents(
            deployment_id, [{"id": 42, "name": "Example Utility"}]
        )
        snapshot = PayeePatternProjectionV1.model_validate(
            {
                "contractVersion": "1",
                "connectorRef": "opaque-connector",
                "sourceGeneration": "generation-1",
                "sourceAsOf": "2026-10-08T12:00:00Z",
                "completeness": "complete",
                "payees": [
                    {
                        "payeeRef": "opaque-payee",
                        "displayName": "Example Utility",
                        "activity": "active",
                        "classification": "recurring-variable",
                        "observationCount": 8,
                        "observationWindow": {
                            "firstObservedOn": "2026-01-01",
                            "lastObservedOn": "2026-09-30",
                        },
                        "intervalEvidence": {
                            "sampleCount": 7,
                            "medianDays": 30,
                            "minimumDays": 27,
                            "maximumDays": 34,
                        },
                        "confidence": 0.85,
                        "basis": ["interval_pattern"],
                        "provenance": {
                            "transactionHistory": True,
                            "monarchRecurring": True,
                        },
                        "monarchConfirmedRecurring": {
                            "active": True,
                            "cadence": "monthly",
                        },
                    }
                ],
            }
        )
        review.replace_snapshot(snapshot)
        candidate = review.list_queue()[0]
        review.review(
            candidate.id,
            PayeeReviewAction(
                document_decision="documents_expected",
                mappings=[{"correspondent_id": 42}],
            ),
        )
    finally:
        review.close()

    app = SimpleNamespace(
        state=SimpleNamespace(hub_settings=SimpleNamespace(paperless_url="http://paperless.test"))
    )
    request = Request({"type": "http", "app": app})
    config = SimpleNamespace(
        runtime=SimpleNamespace(database_path=database_path),
        source=SimpleNamespace(paperless_url=None),
    )
    action = SimpleNamespace(correspondent="Example Utility")
    with patch(
        "doc_intelligence_hub.api.routers.payment_reconciliation."
        "load_statement_config_from_request",
        return_value=config,
    ):
        hints = _confirmed_payee_hints_for_action(
            request,
            SimpleNamespace(get=lambda _model, _action_id: action),
            1,
        )

    assert hints == [("Example Utility", None, None)]


def _seed_obligation() -> None:
    db = get_session()
    try:
        db.add(
            Obligation(
                id="api-obligation",
                status="open",
                expected_amount_minor=10_000,
                currency="USD",
            )
        )
        db.commit()
    finally:
        db.close()


def test_legacy_receipt_review_is_confirmation_only_and_idempotent(client) -> None:
    _seed_obligation()
    db = get_session()
    try:
        obligation = db.query(Obligation).filter_by(id="api-obligation").one()
        db.add(
            Action(
                id=707,
                document_id=1707,
                document_title="Invoice",
                action_type="PAY",
                title="Pay invoice",
                amount=100,
                status="pending",
                obligation_id=obligation.id,
            )
        )
        db.add(
            ObligationDocument(
                obligation_id=obligation.id,
                document_id=1708,
                role="receipt",
                title="Matched receipt",
                source="receipt_match",
            )
        )
        db.commit()
        service = PaymentReconciliationService(db)
        service.record_legacy_receipt(
            obligation,
            document_id=1708,
            amount_minor=10_000,
            evidence_date=date(2026, 10, 18),
            confidence=0.9,
            manual=False,
        )
        case = (
            db.query(PaymentReconciliationCase)
            .filter_by(
                obligation_id=obligation.id,
                case_kind="confirmation_required",
                active=True,
            )
            .one()
        )
        db.commit()
        revision = case.revision
    finally:
        db.close()

    payload = {
        "action": "confirm",
        "expected_revision": revision,
        "idempotency_key": "legacy-receipt-confirm-1",
    }
    response = client.post(
        "/api/payment-reconciliation/v2/actions/707/receipts/1708/review",
        json=payload,
    )
    assert response.status_code == 200, response.text
    assert response.json()["action"] == "confirm"
    assert response.json()["idempotent"] is False

    replay = client.post(
        "/api/payment-reconciliation/v2/actions/707/receipts/1708/review",
        json=payload,
    )
    assert replay.status_code == 200, replay.text
    assert replay.json()["idempotent"] is True

    db = get_session()
    try:
        evidence = db.query(PaymentEvidence).filter_by(evidence_ref="legacy-receipt-1708").one()
        edge = db.query(ObligationPaymentEdge).filter_by(evidence_id=evidence.id).one()
        action = db.query(Action).filter_by(id=707).one()
        assert edge.state == "active"
        assert edge.manual_precedence is True
        assert edge.provenance == "user"
        assert action.status == "pending"
        assert (
            db.query(PaymentActionReceipt)
            .filter_by(idempotency_key=payload["idempotency_key"])
            .count()
            == 1
        )
    finally:
        db.close()


def _ambiguous_snapshot() -> dict:
    return {
        "contract_version": "1.0",
        "source_system": "tyrion_bill_match",
        "connector_ref": "opaque-connector",
        "source_generation": "api-generation-1",
        "source_as_of": "2026-10-10T12:00:00Z",
        "completeness": "partial",
        "obligation_id": "api-obligation",
        "evidence": [
            {
                "evidence_ref": "api-evidence-reference",
                "kind": "bill",
                "amount_minor": 10_000,
                "currency": "USD",
                "source_state": "ambiguous",
                "match_state": "ambiguous",
                "payment_status": "ambiguous",
                "reason_codes": ["close_candidates"],
            }
        ],
    }


def _seed_check_action(action_id: int, obligation_id: str) -> None:
    init_db()
    db = get_session()
    try:
        obligation = Obligation(
            id=obligation_id,
            status="open",
            expected_amount_minor=8_245,
            currency="USD",
        )
        action = Action(
            id=action_id,
            document_id=action_id + 1000,
            document_title="Utility bill",
            action_type="PAY",
            title="Pay utility bill",
            amount=82.45,
            due_date=date(2026, 10, 20),
            document_date=date(2026, 10, 10),
            payee_or_owner="City Utilities",
            status="pending",
            action_ready=True,
            obligation_id=obligation.id,
        )
        db.add_all([obligation, action])
        db.commit()
    finally:
        db.close()


def _request_for(app, action_id: int) -> Request:
    return Request(
        {
            "type": "http",
            "app": app,
            "method": "POST",
            "path": f"/api/payment-reconciliation/v2/actions/{action_id}/check-payment",
            "headers": [],
        }
    )


def test_background_checks_prioritize_due_and_preserve_confirmation(client, app) -> None:
    for action_id in (801, 802, 803, 804, 807):
        _seed_check_action(action_id, f"background-{action_id}")
    db = get_session()
    try:
        db.query(Action).filter_by(id=801).one().due_date = date.today() + timedelta(days=5)
        db.query(Action).filter_by(id=801).one().is_primary = False
        db.query(Obligation).filter_by(id="background-801").one().primary_action_id = 801
        db.query(Action).filter_by(id=802).one().due_date = date.today() - timedelta(days=1)
        db.query(Action).filter_by(id=803).one().status = "snoozed"
        db.query(Action).filter_by(id=803).one().due_date = date.today()
        db.query(Action).filter_by(id=804).one().due_date = date.today()
        db.query(Action).filter_by(id=807).one().due_date = date.today()
        db.add(
            ObligationPaymentEdge(
                obligation_id="background-804",
                evidence_id="manual-evidence",
                manual_precedence=True,
            )
        )
        db.add(
            PaymentReconciliationCase(
                obligation_id="background-807",
                case_kind="ambiguous",
                state="deferred",
                deferred_until=datetime.now(UTC).replace(tzinfo=None) + timedelta(days=1),
            )
        )
        db.commit()
    finally:
        db.close()
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test"

    async def posted(check):
        now = datetime.now(UTC).isoformat()
        return TyrionBillMatchResponseV2.model_validate(
            {
                "contractVersion": "2.0",
                "requestRef": check.request_ref,
                "billRef": check.bill_ref,
                "matchStatus": "matched",
                "paymentStatus": "paid",
                "selectedTransactionRef": f"txn-{check.bill_ref}",
                "candidates": [
                    {
                        "rank": 1,
                        "transactionRef": f"txn-{check.bill_ref}",
                        "transactionDate": date.today().isoformat(),
                        "transactionState": "posted",
                        "payee": "City Utilities",
                        "amountMinor": 8245,
                        "currency": "USD",
                        "accountDisplayName": "Checking",
                        "scoreBasisPoints": 9600,
                        "confidence": "high",
                        "signals": [
                            {"kind": kind, "strength": "exact", "contributionBasisPoints": 100}
                            for kind in ("amount", "date", "payee", "account")
                        ],
                    }
                ],
                "searchContext": {
                    "anchorDate": date.today().isoformat(),
                    "windowStart": date.today().isoformat(),
                    "windowEnd": date.today().isoformat(),
                    "dateWindowDays": 0,
                    "amountToleranceMinor": 0,
                    "sourceAsOf": now,
                    "searchedAt": now,
                    "eligibleAccountCount": 1,
                    "candidatePoolSize": 1,
                },
            }
        )

    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.check",
        new=AsyncMock(side_effect=posted),
    ) as check:
        first = client.post("/api/payment-reconciliation/v2/background-checks", json={"limit": 1})
        second = client.post("/api/payment-reconciliation/v2/background-checks", json={"limit": 5})
        third = client.post("/api/payment-reconciliation/v2/background-checks", json={})

    assert first.json() == {"checked": 1, "skipped": 0}
    assert second.json() == {"checked": 1, "skipped": 0}
    assert third.json() == {"checked": 0, "skipped": 0}
    assert [call.args[0].bill_ref for call in check.await_args_list] == [
        "paperless:1802",
        "paperless:1801",
    ]
    db = get_session()
    try:
        assert db.query(Action).filter_by(id=802).one().status == "pending"
        assert db.query(Obligation).filter_by(id="background-802").one().status != "settled"
        event = (
            db.query(PaymentRelationshipEvent)
            .filter_by(obligation_id="background-802", action="check_started")
            .one()
        )
        assert event.actor == "system"
    finally:
        db.close()


def test_background_checks_stop_and_back_off_when_source_fails(client, app) -> None:
    _seed_check_action(805, "background-failure")
    _seed_check_action(806, "background-next")
    db = get_session()
    try:
        db.query(Action).filter(Action.id.in_((805, 806))).update(
            {Action.due_date: date.today()}, synchronize_session=False
        )
        db.commit()
    finally:
        db.close()
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test"
    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.check",
        new=AsyncMock(side_effect=httpx.ConnectError("unavailable")),
    ) as check:
        response = client.post("/api/payment-reconciliation/v2/background-checks", json={})
    assert response.status_code == 503
    assert check.await_count == 1
    db = get_session()
    try:
        run = db.query(PaymentCheckRun).one()
        assert run.status == "source_unavailable"
        from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
            PaymentReconciliationService,
        )

        service = PaymentReconciliationService(db)
        now = datetime.now(UTC).replace(tzinfo=None)
        assert not service.background_check_candidates(now=now, limit=1, action_id=805)
        assert service.background_check_candidates(
            now=now + timedelta(hours=7), limit=1, action_id=805
        )
    finally:
        db.close()


def test_background_check_requires_configured_source_without_creating_a_run(client) -> None:
    _seed_check_action(808, "background-unconfigured")
    db = get_session()
    try:
        db.query(Action).filter_by(id=808).one().due_date = date.today()
        db.commit()
    finally:
        db.close()
    with patch(
        "doc_intelligence_hub.api.routers.payment_reconciliation."
        "_effective_bill_matching_credentials",
        return_value={"url": None},
    ):
        response = client.post("/api/payment-reconciliation/v2/background-checks", json={})
    assert response.status_code == 503
    db = get_session()
    try:
        assert db.query(PaymentCheckRun).count() == 0
    finally:
        db.close()


def test_strict_aggregate_auth_actions_attention_and_privacy(client, app) -> None:
    _seed_obligation()
    created = client.post(
        "/api/payment-reconciliation/v1/evidence",
        headers=RECEIPT_HEADERS,
        json=_ambiguous_snapshot(),
    )
    assert created.status_code == 200
    assert client.get("/api/mc/v1/payment-reconciliation-reviews").status_code == 503

    app.state.hub_settings.mission_control_api_token = SecretStr("mc-secret")
    queue = client.get(
        "/api/mc/v1/payment-reconciliation-reviews",
        headers=MC_HEADERS,
    )
    assert queue.status_code == 200
    item = queue.json()[0]
    assert item["case_kind"] == "ambiguous"
    assert item["revision"] == 1
    serialized = queue.text.lower()
    assert all(
        forbidden not in serialized
        for forbidden in (
            "transaction_ref",
            "receipt_ref",
            "canonical_document_ref",
            "account",
            "signed_url",
            "ocr",
        )
    )

    delivered = client.post(
        f"/api/mc/v1/payment-reconciliation-reviews/{item['id']}/actions",
        headers=MC_HEADERS,
        json={
            "contract_version": "1.0",
            "action": "deliver_attention",
            "expected_revision": 1,
            "idempotency_key": "delivery-key-1",
            "attention_delivery_ref": "mission-control-delivery-1",
        },
    )
    assert delivered.status_code == 200
    assert delivered.json()["case"]["attention_state"] == "delivered"
    assert delivered.json()["authoritative_read_back"] is True

    stale = client.post(
        f"/api/mc/v1/payment-reconciliation-reviews/{item['id']}/actions",
        headers=MC_HEADERS,
        json={
            "contract_version": "1.0",
            "action": "acknowledge_attention",
            "expected_revision": 1,
            "idempotency_key": "ack-key-1",
        },
    )
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "payment_reconciliation_revision_conflict"

    replay = client.post(
        f"/api/mc/v1/payment-reconciliation-reviews/{item['id']}/actions",
        headers=MC_HEADERS,
        json={
            "contract_version": "1.0",
            "action": "deliver_attention",
            "expected_revision": 1,
            "idempotency_key": "delivery-key-1",
            "attention_delivery_ref": "mission-control-delivery-1",
        },
    )
    assert replay.status_code == 200
    assert replay.json()["idempotent"] is True


def test_replica_write_back_uses_independent_owl_revision(client, mock_paperless) -> None:
    mock_paperless.upload_document.return_value = "task-fixture"
    mock_paperless.get_task.return_value = {"status": "success", "related_document": 818}
    intake = client.post(
        "/api/receipt-intake/v1/occurrences",
        content=b"%PDF-synthetic receipt",
        headers={
            **RECEIPT_HEADERS,
            "Content-Type": "application/pdf",
            "X-OWL-Source-Channel": "manual_upload",
            "X-OWL-Source-Occurrence": "a" * 64,
            "X-OWL-Source-Occurrence-Version": "1",
            "X-OWL-Source-Observed-At": "2026-10-10T12:00:00Z",
        },
    )
    canonical_ref = intake.json()["canonical_document_ref"]

    first = client.post(
        "/api/receipt-intake/v1/external-replicas",
        headers=RECEIPT_HEADERS,
        json={
            "canonical_document_ref": canonical_ref,
            "external_system": "monarch",
            "external_replica_ref": "receipt-v1_opaque",
            "lifecycle_state": "submitted",
            "source_revision": 1,
            "expected_revision": 0,
        },
    )
    assert first.status_code == 200
    assert first.json()["revision"] == 1

    stale = client.post(
        "/api/receipt-intake/v1/external-replicas",
        headers=RECEIPT_HEADERS,
        json={
            "canonical_document_ref": canonical_ref,
            "external_system": "monarch",
            "external_replica_ref": "receipt-v1_opaque",
            "lifecycle_state": "matched",
            "source_revision": 2,
            "expected_revision": 0,
        },
    )
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "external_replica_revision_conflict"


def test_active_check_and_confirmation_leave_action_open(client, app) -> None:
    db = get_session()
    try:
        obligation = Obligation(
            id="active-check-obligation",
            status="open",
            expected_amount_minor=8_245,
            currency="USD",
        )
        action = Action(
            id=701,
            document_id=1701,
            document_title="Utility bill",
            action_type="PAY",
            title="Pay utility bill",
            amount=82.45,
            due_date=date(2026, 10, 20),
            document_date=date(2026, 10, 10),
            payee_or_owner="City Utilities",
            correspondent="City Utilities",
            status="pending",
            action_ready=True,
            obligation_id=obligation.id,
        )
        db.add_all([obligation, action])
        db.commit()
    finally:
        db.close()

    app.state.hub_settings.tyrion_bill_matching_url = (
        "http://tyrion.test/api/connector/v1/bill-matches"
    )
    tyrion_response = TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": "placeholder-request-ref",
            "billRef": "paperless:1701",
            "matchStatus": "matched",
            "paymentStatus": "paid",
            "selectedTransactionRef": "transaction-posted-1",
            "candidates": [
                {
                    "rank": 1,
                    "transactionRef": "transaction-posted-1",
                    "transactionDate": "2026-10-18",
                    "transactionState": "posted",
                    "payee": "City Utilities",
                    "amountMinor": 8245,
                    "currency": "USD",
                    "accountDisplayName": "Household checking",
                    "accountLastFour": None,
                    "scoreBasisPoints": 9600,
                    "confidence": "high",
                    "scoreGapBasisPoints": None,
                    "signals": [
                        {
                            "kind": "amount",
                            "strength": "exact",
                            "contributionBasisPoints": 5500,
                        },
                        {
                            "kind": "date",
                            "strength": "strong",
                            "contributionBasisPoints": 2200,
                        },
                        {
                            "kind": "payee",
                            "strength": "strong",
                            "contributionBasisPoints": 1400,
                        },
                        {
                            "kind": "account",
                            "strength": "partial",
                            "contributionBasisPoints": 500,
                        },
                    ],
                }
            ],
            "searchContext": {
                "anchorDate": "2026-10-20",
                "windowStart": "2026-09-20",
                "windowEnd": "2026-10-27",
                "dateWindowDays": 30,
                "amountToleranceMinor": 100,
                "sourceAsOf": "2026-10-18T12:00:00Z",
                "searchedAt": "2026-10-18T12:01:00Z",
                "eligibleAccountCount": 3,
                "candidatePoolSize": 8,
            },
        }
    )

    listed = client.get("/api/action-queue/actions").json()[0]
    payment = listed["payment_check"]
    check_action = next(
        action for action in listed["source_actions"] if action["id"] == "check_payment"
    )
    assert payment["state"] == "unchecked"

    async def checked(request):
        return tyrion_response.model_copy(update={"request_ref": request.request_ref})

    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.check",
        new=AsyncMock(side_effect=checked),
    ):
        checked_response = client.post(
            check_action["url"],
            json={
                "revision": check_action["revision"],
                "idempotency_key": check_action["idempotency_key"],
            },
        )

    assert checked_response.status_code == 200
    checked_payment = checked_response.json()["action"]["payment_check"]
    assert checked_payment["state"] == "posted_match"
    summary = client.get("/api/payment-reconciliation/v2/documents/1701/review-summary").json()
    assert summary["actions"] == [
        {
            "action_id": 701,
            "title": "Pay utility bill",
            "state": "posted_match",
            "needs_review": True,
        }
    ]
    assert checked_payment["candidates"][0] == {
        "id": checked_payment["candidates"][0]["id"],
        "payee": "City Utilities",
        "payee_ref": None,
        "reviewed_payee_match": False,
        "advisory": False,
        "amount": 82.45,
        "currency": "USD",
        "transaction_date": "2026-10-18",
        "status": "posted",
        "account_display_name": "Household checking",
        "account_last_four": None,
        "confidence": "high",
        "score": 96.0,
        "rank": 1,
        "score_gap_basis_points": None,
        "match_reasons": [
            "amount_exact",
            "date_strong",
            "payee_strong",
            "account_partial",
        ],
        "receipt_association": None,
        "can_reject": True,
        "can_confirm_conflict": False,
        "can_confirm": True,
        "covers_total": True,
        "recorded": False,
        "confirm_warning": None,
        "allocated_actions": [],
    }
    assert checked_payment["search_context"]["eligible_account_count"] == 3
    live_payment = client.get("/api/payment-reconciliation/v2/actions/701").json()["payment_check"]
    assert live_payment["linked_evidence"] == []
    assert live_payment["candidates"][0]["recorded"] is False

    refreshed = client.get("/api/action-queue/actions").json()[0]
    assert refreshed["payment_check"]["candidates"][0]["can_reject"] is True
    confirm_action = next(
        action for action in refreshed["source_actions"] if action["id"] == "confirm_payment"
    )
    for path in (
        "/api/action-queue/actions/701/confirm-payment-and-complete",
        "/api/payment-reconciliation/v2/actions/701/confirm-payment-and-complete",
    ):
        assert client.post(path, json={}).status_code == 410
    confirmed = client.post(
        confirm_action["url"],
        json={
            "revision": confirm_action["revision"],
            "idempotency_key": confirm_action["idempotency_key"],
        },
    )

    assert confirmed.status_code == 200
    assert confirmed.json()["action"]["status"] == "pending"
    assert confirmed.json()["payment_check"]["coverage"]["covers_total"]
    summary = client.get("/api/payment-reconciliation/v2/documents/1701/review-summary").json()
    assert summary["actions"][0]["needs_review"] is False
    db = get_session()
    try:
        stored_action = db.query(Action).filter_by(id=701).one()
        stored_obligation = db.query(Obligation).filter_by(id="active-check-obligation").one()
        assert stored_action.status == "pending"
        assert stored_obligation.status != "settled"
        assert stored_obligation.completion_suggested
        assert db.query(CompletionNoteProjection).filter_by(action_id=stored_action.id).count() == 0
    finally:
        db.close()

    completed = client.patch(
        "/api/queue/actions/701",
        json={
            "version": client.get("/api/queue/actions/701").json()["version"],
            "status": "completed",
        },
    )
    assert completed.status_code == 200
    assert completed.json()["status"] == "completed"
    db = get_session()
    try:
        assert db.query(CompletionNoteProjection).filter_by(action_id=701).one().state == "pending"
    finally:
        db.close()


@pytest.mark.asyncio
async def test_cancelled_check_is_finalized_and_cancellation_is_preserved(app) -> None:
    action_id = 702
    _seed_check_action(action_id, "cancelled-check-obligation")
    app.state.hub_settings.tyrion_bill_matching_url = (
        "http://tyrion.test/api/connector/v1/bill-matches"
    )

    with (
        patch(
            "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
            "TyrionBillMatchingClient.check",
            new=AsyncMock(side_effect=asyncio.CancelledError()),
        ),
        pytest.raises(asyncio.CancelledError),
    ):
        await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(
                revision="v1:1:1",
                idempotency_key="cancelled-payment-check",
            ),
        )

    db = get_session()
    try:
        run = db.query(PaymentCheckRun).filter_by(action_id=action_id).one()
        assert run.status == "source_unavailable"
        assert run.error_code == "tyrion_check_cancelled"
        assert (
            db.query(PaymentRelationshipEvent)
            .filter_by(action_scope=f"payment_check:{run.id}", action="check_failed")
            .one()
            .new_state["error_code"]
            == "tyrion_check_cancelled"
        )
    finally:
        db.close()


@pytest.mark.asyncio
async def test_unexpected_check_failure_is_finalized_before_reraising(app) -> None:
    action_id = 703
    _seed_check_action(action_id, "failed-check-obligation")
    app.state.hub_settings.tyrion_bill_matching_url = (
        "http://tyrion.test/api/connector/v1/bill-matches"
    )

    with (
        patch(
            "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
            "TyrionBillMatchingClient.check",
            new=AsyncMock(side_effect=RuntimeError("worker interrupted")),
        ),
        pytest.raises(RuntimeError, match="worker interrupted"),
    ):
        await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(
                revision="v1:1:1",
                idempotency_key="failed-payment-check",
            ),
        )

    db = get_session()
    try:
        run = db.query(PaymentCheckRun).filter_by(action_id=action_id).one()
        assert run.status == "source_unavailable"
        assert run.error_code == "tyrion_check_failed"
    finally:
        db.close()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("action_id", "error", "expected_error_code"),
    [
        (
            710,
            httpx.ReadTimeout(
                "timed out",
                request=httpx.Request("POST", "http://tyrion.test"),
            ),
            "tyrion_timeout",
        ),
        (
            711,
            httpx.HTTPStatusError(
                "unauthorized",
                request=httpx.Request("POST", "http://tyrion.test"),
                response=httpx.Response(401),
            ),
            "tyrion_http_401",
        ),
        (
            712,
            httpx.ConnectError(
                "connection failed",
                request=httpx.Request("POST", "http://tyrion.test"),
            ),
            "tyrion_transport_unavailable",
        ),
        (
            713,
            TyrionInvalidResponseError("tyrion_response_invalid"),
            "tyrion_response_invalid",
        ),
    ],
)
async def test_tyrion_failures_record_distinct_durable_reason_codes(
    app,
    action_id: int,
    error: Exception,
    expected_error_code: str,
) -> None:
    _seed_check_action(action_id, f"failed-check-obligation-{action_id}")
    app.state.hub_settings.tyrion_bill_matching_url = (
        "http://tyrion.test/api/connector/v1/bill-matches"
    )

    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.check",
        new=AsyncMock(side_effect=error),
    ):
        result = await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(
                revision="v1:1:1",
                idempotency_key=f"failed-payment-check-{action_id}",
            ),
        )

    assert result["status"] == "source_unavailable"
    assert result["payment"]["message"] != "The payment source could not complete the check."
    db = get_session()
    try:
        run = db.query(PaymentCheckRun).filter_by(action_id=action_id).one()
        assert run.error_code == expected_error_code
    finally:
        db.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("unmapped_support", [False, None])
@pytest.mark.parametrize("versions", [["2.0", "3.0"], ["2.0", "3.0", "4.0"]])
async def test_old_tyrion_preserves_v2_and_explains_unmapped_upgrade(
    app, unmapped_support, versions
) -> None:
    action_id = 715
    _seed_check_action(action_id, "missing-payee-namespace")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = None
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=TyrionBillMatchCapabilities.model_validate(
                    {
                        "contractVersion": "1.0",
                        "billMatchVersions": versions,
                        **(
                            {"unmappedSearchSupported": unmapped_support}
                            if unmapped_support is not None
                            else {}
                        ),
                    }
                )
            ),
        ) as capabilities,
        patch(
            f"{client_path}.check",
            new=AsyncMock(side_effect=httpx.ConnectError("synthetic unavailable")),
        ) as check_v2,
        patch(f"{client_path}.check_v3", new=AsyncMock()) as check_v3,
        patch(f"{client_path}.check_v4", new=AsyncMock()) as check_v4,
    ):
        result = await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="missing-namespace-check"),
        )
        assert "OWL_TYRION_PAYEE_CONNECTOR_REF" in result["payment"]["mapping_notice"]
        assert "Upgrade Tyrion" in result["payment"]["mapping_notice"]
        assert result["payment"]["discovery_available"] is False
        check_v2.assert_awaited_once()
        check_v3.assert_not_awaited()
        check_v4.assert_not_awaited()
        capabilities.assert_awaited_once()
        with pytest.raises(HTTPException) as raised:
            await _check_payment(
                _request_for(app, action_id),
                action_id,
                PaymentCheckRequest(
                    revision=result["payment"]["revision"],
                    idempotency_key="missing-namespace-discovery",
                    search=PaymentSearchOptions(mode="discovery"),
                ),
            )
        assert raised.value.status_code == 409
        assert raised.value.detail["code"] == "payment_unmapped_search_requires_tyrion_upgrade"
        assert "unmappedSearchSupported" in raised.value.detail["message"]
        check_v2.assert_awaited_once()
        check_v3.assert_not_awaited()
        check_v4.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["check", "discovery"])
@pytest.mark.parametrize("use_v4", [False, True])
async def test_unmapped_search_negotiates_and_never_loads_reviewed_mappings(
    app, mode, use_v4
) -> None:
    action_id = 715
    _seed_check_action(action_id, "unmapped-search")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = None
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=TyrionBillMatchCapabilities(
                    contractVersion="1.0",
                    billMatchVersions=["2.0", "3.0", "4.0"] if use_v4 else ["2.0", "3.0"],
                    unmappedSearchSupported=True,
                )
            ),
        ) as capabilities,
        patch(f"{client_path}.check", new=AsyncMock()) as check_v2,
        patch(
            f"{client_path}.check_v3",
            new=AsyncMock(side_effect=httpx.ConnectError("synthetic unavailable")),
        ) as check_v3,
        patch(
            f"{client_path}.check_v4",
            new=AsyncMock(side_effect=httpx.ConnectError("synthetic unavailable")),
        ) as check_v4,
        patch(
            "doc_intelligence_hub.api.routers.payment_reconciliation."
            "_reviewed_payee_mapping_context",
            new=AsyncMock(),
        ) as mappings,
    ):
        result = await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(
                revision="v1:1:1",
                idempotency_key=f"unmapped-{mode}",
                search=PaymentSearchOptions(mode=mode),
            ),
        )
    capabilities.assert_awaited_once()
    check_v2.assert_not_awaited()
    assert check_v3.await_count == int(not use_v4)
    assert check_v4.await_count == int(use_v4)
    mappings.assert_not_awaited()
    request = (check_v4 if use_v4 else check_v3).call_args.args[0]
    assert request.contract_version == ("4.0" if use_v4 else "3.0")
    assert "connectorRef" not in request.model_dump(by_alias=True, exclude_none=True)
    assert request.reviewed_payee_refs == []
    assert result["payment"]["discovery_available"] is True
    assert (
        "Payment search and Find more do not require mapping setup"
        in result["payment"]["mapping_notice"]
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("versions", [["2.0", "3.0", "4.0"], ["2.0", "3.0"], ["2.0"]])
async def test_unmapped_retry_rechecks_downgraded_capability_without_fallback(
    app, versions
) -> None:
    action_id = 715
    _seed_check_action(action_id, "unmapped-downgrade")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = None
    db = get_session()
    try:
        service = PaymentReconciliationService(db)
        run, _, _ = service.start_check(
            action_id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="unmapped-before-downgrade"),
            use_v3=True,
        )
        payment = service.fail_check(
            run.id,
            connector_ref="bill-matching",
            error_code="tyrion_bill_match_search_limit_exceeded",
        )
        assert payment["discovery_available"]
    finally:
        db.close()
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=TyrionBillMatchCapabilities(
                    contractVersion="1.0", billMatchVersions=versions, unmappedSearchSupported=False
                ),
            ),
        ) as capabilities,
        patch(f"{client_path}.check", new=AsyncMock()) as check_v2,
        patch(f"{client_path}.check_v3", new=AsyncMock()) as check_v3,
        patch(f"{client_path}.check_v4", new=AsyncMock()) as check_v4,
    ):
        with pytest.raises(HTTPException) as raised:
            await _check_payment(
                _request_for(app, action_id),
                action_id,
                PaymentCheckRequest(
                    revision=payment["revision"],
                    idempotency_key="unmapped-after-downgrade",
                    search=PaymentSearchOptions(mode="discovery"),
                ),
            )
    assert raised.value.status_code == 409
    assert raised.value.detail["code"] == (
        "payment_unmapped_search_requires_tyrion_upgrade"
        if "3.0" in versions
        else "payment_find_more_requires_tyrion_v3"
    )
    capabilities.assert_awaited_once()
    check_v2.assert_not_awaited()
    check_v3.assert_not_awaited()
    check_v4.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure,code,status",
    [
        (
            httpx.HTTPStatusError(
                "synthetic unauthorized",
                request=httpx.Request("GET", "http://tyrion.test"),
                response=httpx.Response(401),
            ),
            "tyrion_capabilities_auth_failed",
            502,
        ),
        (httpx.ConnectError("synthetic unavailable"), "tyrion_capabilities_unavailable", 503),
        (
            TyrionInvalidResponseError("synthetic invalid"),
            "tyrion_capabilities_response_invalid",
            502,
        ),
    ],
)
async def test_unmapped_capability_failure_never_silently_uses_v2(
    app, failure, code, status
) -> None:
    action_id = 715
    _seed_check_action(action_id, "unmapped-capability-error")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = None
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(f"{client_path}.bill_match_capabilities", new=AsyncMock(side_effect=failure)),
        patch(f"{client_path}.check", new=AsyncMock()) as check_v2,
        patch(f"{client_path}.check_v3", new=AsyncMock()) as check_v3,
    ):
        with pytest.raises(HTTPException) as raised:
            await _check_payment(
                _request_for(app, action_id),
                action_id,
                PaymentCheckRequest(revision="v1:1:1", idempotency_key="unmapped-error-request"),
            )
    assert raised.value.status_code == status
    assert raised.value.detail["code"] == code
    check_v2.assert_not_awaited()
    check_v3.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("use_v3", [False, True])
@pytest.mark.parametrize(
    "upstream_code", ["bill_match_query_too_broad", "bill_match_search_limit_exceeded"]
)
async def test_search_limit_errors_keep_negotiated_recovery(app, use_v3, upstream_code) -> None:
    action_id = 714
    _seed_check_action(action_id, "search-limit-obligation")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = "payee-connector"
    error = httpx.HTTPStatusError(
        "search limit",
        request=httpx.Request("POST", "http://tyrion.test/bill-matches"),
        response=httpx.Response(422, json={"error": {"code": upstream_code}}),
    )
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=TyrionBillMatchCapabilities(
                    contractVersion="1.0", billMatchVersions=["2.0", "3.0"] if use_v3 else ["2.0"]
                )
            ),
        ),
        patch(f"{client_path}.check", new=AsyncMock(side_effect=error)) as check_v2,
        patch(f"{client_path}.check_v3", new=AsyncMock(side_effect=error)) as check_v3,
        patch(
            "doc_intelligence_hub.api.routers.payment_reconciliation."
            "_reviewed_payee_mapping_context",
            new=AsyncMock(return_value=([], None)),
        ),
    ):
        result = await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="search-limit-request"),
        )
    assert check_v3.await_count == int(use_v3)
    assert check_v2.await_count == int(not use_v3)
    payment = result["payment"]
    assert payment["search_error_code"] == f"tyrion_{upstream_code}"
    assert payment["discovery_available"] is use_v3
    assert payment["search_context"] is None
    assert payment["candidates"] == []
    if not use_v3:
        assert "upgrade" in payment["mapping_notice"]


@pytest.mark.asyncio
async def test_payment_check_negotiates_v4_before_v3(app) -> None:
    action_id = 714
    _seed_check_action(action_id, "v4-negotiation-obligation")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = "payee-connector"
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=TyrionBillMatchCapabilities(
                    contractVersion="1.0", billMatchVersions=["2.0", "3.0", "4.0"]
                )
            ),
        ),
        patch(f"{client_path}.check_v3", new=AsyncMock()) as check_v3,
        patch(
            f"{client_path}.check_v4", new=AsyncMock(side_effect=httpx.ReadTimeout("timeout"))
        ) as check_v4,
        patch(
            "doc_intelligence_hub.api.routers.payment_reconciliation."
            "_reviewed_payee_mapping_context",
            new=AsyncMock(return_value=([], None)),
        ),
    ):
        result = await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="v4-negotiation-request"),
        )
    check_v3.assert_not_awaited()
    check_v4.assert_awaited_once()
    assert check_v4.await_args.args[0].contract_version == "4.0"
    assert result["payment"]["discovery_available"] is True
    assert result["status"] == "source_unavailable"


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy_capabilities", [None, ["2.0"]])
async def test_refining_after_v3_failure_rechecks_capabilities_without_v2_fallback(
    app, legacy_capabilities
) -> None:
    action_id = 714
    _seed_check_action(action_id, "discovery-downgrade-obligation")
    app.state.hub_settings.tyrion_bill_matching_url = "http://tyrion.test/bill-matches"
    app.state.hub_settings.tyrion_payee_connector_ref = "payee-connector"
    db = get_session()
    try:
        service = PaymentReconciliationService(db)
        run, _request, _replay = service.start_check(
            action_id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="before-downgrade"),
            use_v3=True,
            payee_connector_ref="payee-connector",
        )
        payment = service.fail_check(
            run.id,
            connector_ref="bill-connector",
            error_code="tyrion_bill_match_search_limit_exceeded",
        )
        assert payment["discovery_available"]
    finally:
        db.close()
    client_path = (
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation.TyrionBillMatchingClient"
    )
    with (
        patch(
            f"{client_path}.bill_match_capabilities",
            new=AsyncMock(
                return_value=(
                    TyrionBillMatchCapabilities(
                        contractVersion="1.0", billMatchVersions=legacy_capabilities
                    )
                    if legacy_capabilities
                    else None
                )
            ),
        ) as capabilities,
        patch(f"{client_path}.check", new=AsyncMock()) as check_v2,
        patch(f"{client_path}.check_v3", new=AsyncMock()) as check_v3,
        pytest.raises(HTTPException) as raised,
    ):
        await _check_payment(
            _request_for(app, action_id),
            action_id,
            PaymentCheckRequest(
                revision=payment["revision"],
                idempotency_key="after-downgrade",
                search=PaymentSearchOptions(mode="discovery"),
            ),
        )
    assert raised.value.detail["code"] == "payment_find_more_requires_tyrion_v3"
    capabilities.assert_awaited_once()
    check_v2.assert_not_awaited()
    check_v3.assert_not_awaited()
    db = get_session()
    try:
        assert db.query(PaymentCheckRun).filter_by(action_id=action_id).count() == 1
    finally:
        db.close()


def test_document_only_transaction_check_and_confirmation(client, monkeypatch) -> None:
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.payment_reconciliation."
        "_effective_bill_matching_credentials",
        lambda _request: {
            "url": "http://tyrion.test/api/connector/v1/bill-matches",
            "api_token": None,
            "verify_ssl": True,
            "timeout_seconds": 30,
        },
    )

    async def match(request):
        return TyrionBillMatchResponseV2.model_validate(
            {
                "contractVersion": "2.0",
                "requestRef": request.request_ref,
                "billRef": request.bill_ref,
                "matchStatus": "matched",
                "paymentStatus": "paid",
                "selectedTransactionRef": "transaction-document-only",
                "candidates": [
                    {
                        "rank": 1,
                        "transactionRef": "transaction-document-only",
                        "transactionDate": "2026-10-18",
                        "transactionState": "posted",
                        "payee": "City Utilities",
                        "amountMinor": 10_000,
                        "currency": "USD",
                        "accountDisplayName": "Checking",
                        "accountLastFour": "1234",
                        "scoreBasisPoints": 9500,
                        "confidence": "high",
                        "signals": [
                            {
                                "kind": "amount",
                                "strength": "exact",
                                "contributionBasisPoints": 5500,
                            },
                            {"kind": "date", "strength": "strong", "contributionBasisPoints": 2200},
                            {
                                "kind": "payee",
                                "strength": "strong",
                                "contributionBasisPoints": 1400,
                            },
                            {
                                "kind": "account",
                                "strength": "partial",
                                "contributionBasisPoints": 500,
                            },
                        ],
                    }
                ],
                "searchContext": {
                    "anchorDate": "2026-10-10",
                    "windowStart": "2026-09-10",
                    "windowEnd": "2026-10-17",
                    "dateWindowDays": 30,
                    "amountToleranceMinor": 100,
                    "sourceAsOf": "2026-10-18T12:00:00Z",
                    "searchedAt": "2026-10-18T12:01:00Z",
                    "eligibleAccountCount": 1,
                    "candidatePoolSize": 8,
                },
            }
        )

    with patch(
        "doc_intelligence_hub.modules.action_queue.payment_reconciliation."
        "TyrionBillMatchingClient.check",
        new=AsyncMock(side_effect=match),
    ):
        checked = client.post(
            "/api/payment-reconciliation/v2/documents/8779/check-payment",
            json={
                "revision": 1,
                "idempotency_key": "document-check-8779-v1",
                "payee": "City Utilities",
                "amount_minor": 10_000,
                "currency": "USD",
                "bill_date": "2026-10-10",
            },
        )

    assert checked.status_code == 200
    projection = checked.json()["document_payment_check"]
    assert projection["state"] == "posted_match"
    assert projection["candidates"][0]["can_confirm"]
    summary = client.get("/api/payment-reconciliation/v2/documents/8779/review-summary")
    assert summary.json()["document"] == {"state": "posted_match", "needs_review": True}
    confirmed = client.post(
        "/api/payment-reconciliation/v2/documents/8779/review",
        json={
            "action": "confirm",
            "transaction_ref": "transaction-document-only",
            "revision": projection["revision"],
            "idempotency_key": "document-confirm-8779-v1",
        },
    )
    assert confirmed.status_code == 200
    assert (
        client.get("/api/payment-reconciliation/v2/documents/8779/review-summary").json()[
            "document"
        ]["needs_review"]
        is False
    )
    assert confirmed.json()["document_payment_check"]["confirmed_evidence"][0][
        "transaction_ref"
    ] == ("transaction-document-only")
    db = get_session()
    try:
        assert db.query(Action).count() == 0
        assert db.query(Obligation).count() == 0
    finally:
        db.close()


def test_payment_review_summary_does_not_finalize_expired_checks(client) -> None:
    _seed_obligation()
    db = get_session()
    try:
        db.add(
            Action(
                id=709,
                document_id=1709,
                document_title="Invoice",
                action_type="PAY",
                title="Electric bill",
                status="pending",
                obligation_id="api-obligation",
            )
        )
        db.add(
            PaymentCheckRun(
                id="expired-summary",
                action_id=709,
                obligation_id="api-obligation",
                idempotency_key="expired-summary",
                request_digest="digest",
                expected_revision=1,
                status="checking",
                request_payload={},
                updated_at=datetime.now(UTC).replace(tzinfo=None) - timedelta(hours=2),
            )
        )
        db.commit()
    finally:
        db.close()
    summary = client.get("/api/payment-reconciliation/v2/documents/1709/review-summary")
    assert summary.status_code == 200, summary.text
    assert summary.json()["actions"] == [
        {
            "action_id": 709,
            "title": "Electric bill",
            "state": "source_unavailable",
            "needs_review": False,
        }
    ]
    db = get_session()
    try:
        assert db.get(PaymentCheckRun, "expired-summary").status == "checking"
        assert db.get(Action, 709).status == "pending"
    finally:
        db.close()
