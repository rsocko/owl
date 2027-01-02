from __future__ import annotations

import json
from datetime import UTC, date, datetime, timedelta

import httpx
import pytest
from pydantic import ValidationError

from doc_intelligence_hub.modules.action_queue.config import settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    DocumentPaymentEvidenceEvent,
    DocumentPaymentEvidenceLink,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentCheckRun,
    PaymentEvidence,
    PaymentEvidenceGeneration,
    PaymentReconciliationCase,
    PaymentRelationshipEvent,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.obligations import sync_obligation_status
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    DocumentPaymentBatchDecisionRequest,
    DocumentPaymentCheckRequest,
    DocumentPaymentDecisionRequest,
    DocumentPaymentReconciliationService,
    IdempotencyConflictError,
    PaymentCandidateDecisionRequest,
    PaymentCheckInProgressError,
    PaymentCheckRequest,
    PaymentEvidenceSnapshot,
    PaymentReconciliationService,
    PaymentReviewAction,
    PaymentSearchOptions,
    RevisionConflictError,
    TyrionBillCheckRequestV2,
    TyrionBillCheckRequestV3,
    TyrionBillCheckRequestV4,
    TyrionBillMatchingClient,
    TyrionBillMatchIngestRequest,
    TyrionBillMatchResponseV2,
    TyrionBillMatchResponseV3,
    TyrionBillMatchResponseV4,
    TyrionInvalidResponseError,
    TyrionReceiptEvidenceIngestRequest,
    recorded_posted_coverage,
)


def test_shared_payment_allocations_cover_each_loan_without_counting_total_twice(db):
    obligations = [
        Obligation(id=f"loan-{index}", expected_amount_minor=amount, currency="USD")
        for index, amount in ((1, 12000), (2, 18000))
    ]
    evidence = PaymentEvidence(
        id="payment-1",
        source_system="synthetic",
        connector_ref="synthetic-connector",
        evidence_ref="synthetic-payment",
        transaction_ref="synthetic-transaction",
        kind="posted_transaction",
        amount_minor=30000,
        currency="USD",
        source_state="posted",
        match_state="matched",
        payment_status="paid",
        source_generation="synthetic-generation",
        source_as_of=datetime(2026, 12, 9),
        payload_digest="synthetic",
        active=True,
    )
    edges = [
        ObligationPaymentEdge(
            id=f"edge-{index}",
            obligation_id=obligation.id,
            evidence_id=evidence.id,
            allocated_amount_minor=obligation.expected_amount_minor,
            manual_precedence=True,
        )
        for index, obligation in enumerate(obligations)
    ]
    db.add_all([*obligations, evidence, *edges])
    db.flush()
    service = PaymentReconciliationService(db)
    for edge in edges:
        service._transition_edge(
            edge, "active", actor="user", action="confirmed", idempotency_key=edge.id
        )
        db.flush()
    assert [
        recorded_posted_coverage(obligation, [(evidence, edge)])["recorded_amount"]
        for obligation, edge in zip(obligations, edges, strict=True)
    ] == [120, 180]
    assert all(
        recorded_posted_coverage(obligation, [(evidence, edge)])["covers_total"]
        for obligation, edge in zip(obligations, edges, strict=True)
    )
    edges[1].allocated_amount_minor = 18001
    with pytest.raises(ValueError, match="payment_allocation_exceeds_payment_amount"):
        service._transition_edge(
            edges[1], "active", actor="user", action="confirmed", idempotency_key="too-much"
        )


@pytest.fixture()
def db(tmp_path):
    original = settings.database_url
    settings.database_url = f"sqlite:///{tmp_path / 'actions.db'}"
    init_db()
    session = get_session()
    try:
        yield session
    finally:
        session.close()
        settings.database_url = original


def _obligation(db, *, expected: int | None = 10_000, status: str = "open") -> Obligation:
    obligation = Obligation(
        id="obligation-1",
        status=status,
        expected_amount_minor=expected,
        currency="USD" if expected is not None else None,
    )
    db.add(obligation)
    db.commit()
    return obligation


def _pay_action(db, obligation: Obligation, *, action_id: int = 1) -> Action:
    action = Action(
        id=action_id,
        document_id=100 + action_id,
        document_title="Utility bill",
        action_type="PAY",
        title="Pay utility bill",
        amount=100.00,
        due_date=date(2026, 10, 20),
        document_date=date(2026, 10, 10),
        payee_or_owner="City Utilities",
        status="pending",
        action_ready=True,
        obligation_id=obligation.id,
    )
    db.add(action)
    db.commit()
    return action


def test_existing_payment_review_database_adds_background_suppression_column(db) -> None:
    engine = db.get_bind()
    db.close()
    with engine.begin() as connection:
        connection.exec_driver_sql(
            "ALTER TABLE payment_reconciliation_cases DROP COLUMN background_suppressed"
        )
    init_db()
    with engine.connect() as connection:
        columns = connection.exec_driver_sql(
            "PRAGMA table_info(payment_reconciliation_cases)"
        ).fetchall()
    assert any(column[1] == "background_suppressed" for column in columns)


def _snapshot(
    *,
    generation: str = "generation-1",
    source_as_of: datetime | None = None,
    evidence_ref: str = "evidence-reference-1",
    amount_minor: int = 10_000,
    payment_status: str = "paid",
    match_state: str = "matched",
    confidence: str | None = "high",
) -> PaymentEvidenceSnapshot:
    return PaymentEvidenceSnapshot.model_validate(
        {
            "contract_version": "1.0",
            "source_system": "tyrion_bill_match",
            "connector_ref": "opaque-connector",
            "source_generation": generation,
            "source_as_of": (source_as_of or datetime(2026, 10, 10, tzinfo=UTC)).isoformat(),
            "completeness": "partial",
            "obligation_id": "obligation-1",
            "evidence": [
                {
                    "evidence_ref": evidence_ref,
                    "transaction_ref": f"transaction-{evidence_ref}",
                    "kind": "posted_transaction",
                    "amount_minor": amount_minor,
                    "currency": "USD",
                    "evidence_date": "2026-10-10",
                    "source_state": "posted",
                    "match_state": match_state,
                    "payment_status": payment_status,
                    "confidence": confidence,
                    "reason_codes": ["amount_exact", "date_exact"],
                }
            ],
        }
    )


def _no_match_response(run_id: str, document_id: int) -> TyrionBillMatchResponseV2:
    return TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": run_id,
            "billRef": f"paperless:{document_id}",
            "matchStatus": "noMatch",
            "paymentStatus": "unmatched",
            "selectedTransactionRef": None,
            "candidates": [],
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


def _matched_response_with_alternatives(
    run_id: str,
    document_id: int,
) -> TyrionBillMatchResponseV2:
    def candidate(
        rank: int,
        transaction_ref: str,
        payee: str,
        score: int,
        score_gap: int | None,
    ) -> dict:
        return {
            "rank": rank,
            "transactionRef": transaction_ref,
            "transactionDate": "2026-10-18",
            "transactionState": "posted",
            "payee": payee,
            "amountMinor": 10_000,
            "currency": "USD",
            "accountDisplayName": "Household checking",
            "accountLastFour": None,
            "scoreBasisPoints": score,
            "confidence": "high" if rank == 1 else "medium",
            "scoreGapBasisPoints": score_gap,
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
                    "strength": "strong" if rank == 1 else "partial",
                    "contributionBasisPoints": 1400 if rank == 1 else 900,
                },
                {
                    "kind": "account",
                    "strength": "notProvided",
                    "contributionBasisPoints": 500,
                },
            ],
        }

    return TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": run_id,
            "billRef": f"paperless:{document_id}",
            "matchStatus": "matched",
            "paymentStatus": "paid",
            "selectedTransactionRef": "transaction-selected",
            "candidates": [
                candidate(1, "transaction-selected", "City Utilities", 9600, 900),
                candidate(2, "transaction-alternative", "City Services", 8700, None),
            ],
            "searchContext": {
                "anchorDate": "2026-10-20",
                "windowStart": "2026-10-11",
                "windowEnd": "2026-10-18",
                "dateWindowDays": 7,
                "amountToleranceMinor": 200,
                "sourceAsOf": "2026-10-18T12:00:00Z",
                "searchedAt": "2026-10-18T12:01:00Z",
                "eligibleAccountCount": 3,
                "candidatePoolSize": 18,
            },
        }
    )


def _ambiguous_response_with_candidates(
    run_id: str,
    document_id: int,
) -> TyrionBillMatchResponseV2:
    payload = _matched_response_with_alternatives(run_id, document_id).model_dump(
        by_alias=True,
        mode="json",
    )
    payload.update(
        {
            "matchStatus": "ambiguous",
            "paymentStatus": "ambiguous",
            "selectedTransactionRef": None,
        }
    )
    return TyrionBillMatchResponseV2.model_validate(payload)


def test_tyrion_v2_response_accepts_nullable_candidate_metadata() -> None:
    response = TyrionBillMatchResponseV2.model_validate(
        {
            "contractVersion": "2.0",
            "requestRef": "payment-check-response-contract",
            "billRef": "paperless:101",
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
                    "amountMinor": 10_000,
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
                "windowStart": "2026-10-20",
                "windowEnd": "2026-10-20",
                "dateWindowDays": 0,
                "amountToleranceMinor": 100,
                "sourceAsOf": "2026-10-18T12:00:00Z",
                "searchedAt": "2026-10-18T12:01:00Z",
                "eligibleAccountCount": 3,
                "candidatePoolSize": 1,
            },
        }
    )

    assert response.candidates[0].account_last_four is None
    assert response.candidates[0].score_gap_basis_points is None
    assert response.search_context.date_window_days == 0


@pytest.mark.asyncio
async def test_tyrion_client_exchanges_the_published_v2_contract() -> None:
    captured: dict = {}

    async def handler(request: httpx.Request) -> httpx.Response:
        captured["authorization"] = request.headers.get("Authorization")
        captured["payload"] = request.read().decode()
        payload = json.loads(captured["payload"])
        return httpx.Response(
            200,
            json={
                "contractVersion": "2.0",
                "requestRef": payload["requestRef"],
                "billRef": payload["billRef"],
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
                        "amountMinor": 10_000,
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
                    "windowStart": "2026-10-10",
                    "windowEnd": "2026-10-18",
                    "dateWindowDays": 30,
                    "amountToleranceMinor": 100,
                    "sourceAsOf": "2026-10-18T12:00:00Z",
                    "searchedAt": "2026-10-18T12:01:00Z",
                    "eligibleAccountCount": 3,
                    "candidatePoolSize": 1,
                },
            },
        )

    request = TyrionBillCheckRequestV2(
        requestRef="payment-check-client-contract",
        billRef="paperless:101",
        payee="City Utilities",
        expectedAmountMinor=10_000,
        currency="USD",
        dueDate=date(2026, 10, 20),
    )
    response = await TyrionBillMatchingClient(
        url="https://tyrion.test/api/connector/v1/bill-matches",
        api_token="bridge-token",
        transport=httpx.MockTransport(handler),
    ).check(request)

    payload = json.loads(captured["payload"])
    assert captured["authorization"] == "Bearer " + "bridge-token"
    assert payload == {
        "contractVersion": "2.0",
        "requestRef": "payment-check-client-contract",
        "billRef": "paperless:101",
        "payee": "City Utilities",
        "expectedAmountMinor": 10_000,
        "currency": "USD",
        "dueDate": "2026-10-20",
        "accountScope": "configuredEligible",
        "candidateLimit": 10,
    }
    assert response.candidates[0].account_last_four is None
    assert response.candidates[0].score_gap_basis_points is None


@pytest.mark.asyncio
async def test_tyrion_client_rejects_a_response_outside_the_v2_contract() -> None:
    request = TyrionBillCheckRequestV2(
        requestRef="payment-check-invalid-response",
        billRef="paperless:101",
        payee="City Utilities",
        expectedAmountMinor=10_000,
        currency="USD",
        dueDate=date(2026, 10, 20),
    )
    client = TyrionBillMatchingClient(
        url="https://tyrion.test/api/connector/v1/bill-matches",
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(200, json={"contractVersion": "2.0"})
        ),
    )

    with pytest.raises(TyrionInvalidResponseError, match="tyrion_response_invalid"):
        await client.check(request)


@pytest.mark.asyncio
async def test_tyrion_capability_negotiation_only_accepts_exact_legacy_405() -> None:
    endpoint = "https://tyrion.test/api/connector/v1/bill-matches"
    capability = TyrionBillMatchingClient(
        url=endpoint,
        api_token="bridge-token",
        transport=httpx.MockTransport(
            lambda request: httpx.Response(
                200,
                json={
                    "contractVersion": "1.0",
                    "billMatchVersions": ["1.0", "2.0", "3.0"],
                },
            )
        ),
    )
    assert (await capability.bill_match_capabilities()).bill_match_versions == [
        "1.0",
        "2.0",
        "3.0",
    ]

    legacy = TyrionBillMatchingClient(
        url=endpoint,
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(
                405,
                json={
                    "error": {
                        "code": "method_not_allowed",
                        "message": "Method not allowed for this operation",
                    }
                },
            )
        ),
    )
    assert await legacy.bill_match_capabilities() is None

    invalid_legacy = TyrionBillMatchingClient(
        url=endpoint,
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(
                405,
                json={"error": {"code": "method_not_allowed", "message": "Unexpected"}},
            )
        ),
    )
    with pytest.raises(TyrionInvalidResponseError, match="tyrion_capabilities_response_invalid"):
        await invalid_legacy.bill_match_capabilities()

    unauthorized = TyrionBillMatchingClient(
        url=endpoint,
        transport=httpx.MockTransport(lambda _request: httpx.Response(401, text="Not authorized")),
    )
    with pytest.raises(httpx.HTTPStatusError):
        await unauthorized.bill_match_capabilities()


@pytest.mark.asyncio
@pytest.mark.parametrize("mapped", [False, True])
@pytest.mark.parametrize("use_v4", [False, True])
async def test_v3_discovery_uses_mapping_as_evidence_without_asserting_payment(
    db, mapped, use_v4
) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, tyrion_request, replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="discovery-search-request",
            search=PaymentSearchOptions(
                mode="discovery",
                amount_minor=12_500,
                amount_tolerance_minor=300,
                candidate_limit=35,
            ),
        ),
        use_v3=True,
        use_v4=use_v4,
        payee_connector_ref="payee-v1_pattern_namespace" if mapped else None,
        reviewed_payee_refs=["payee-v1_reviewed_identity"] if mapped else [],
    )

    assert not replay
    assert isinstance(tyrion_request, TyrionBillCheckRequestV3)
    assert isinstance(tyrion_request, TyrionBillCheckRequestV4) is use_v4
    payload = tyrion_request.model_dump(by_alias=True, mode="json", exclude_none=True)
    assert payload["expectedAmountMinor"] == 10_000
    if mapped:
        assert payload["connectorRef"] == "payee-v1_pattern_namespace"
    else:
        assert "connectorRef" not in payload
    assert payload["reviewedPayeeRefs"] == (["payee-v1_reviewed_identity"] if mapped else [])
    assert payload["search"] == {
        "mode": "discovery",
        "candidateLimit": 35,
        "excludedTransactionRefs": [],
        "amountMinor": 12_500,
        "amountToleranceMinor": 300,
    }

    response_type = TyrionBillMatchResponseV4 if use_v4 else TyrionBillMatchResponseV3
    response = response_type.model_validate(
        {
            "contractVersion": "4.0" if use_v4 else "3.0",
            "requestRef": run.id,
            "billRef": f"paperless:{action.document_id}",
            "disposition": "suggested",
            "advisoryTransactionRef": "transaction-advisory-1",
            "candidates": [
                {
                    "rank": 1,
                    "transactionRef": "transaction-advisory-1",
                    "transactionDate": "2026-10-18",
                    "transactionState": "posted",
                    "payee": "City Utilities",
                    **({"checkNumberIndicator": "001978"} if use_v4 else {}),
                    "payeeRef": "payee-v1_reviewed_identity" if mapped else None,
                    "reviewedPayeeMatch": mapped,
                    "amountMinor": 12_500,
                    "currency": "USD",
                    "accountDisplayName": "Household checking",
                    "scoreBasisPoints": 9_100,
                    "confidence": "high",
                    "signals": [
                        {"kind": "amount", "strength": "none", "contributionBasisPoints": 0},
                        {"kind": "date", "strength": "strong", "contributionBasisPoints": 2_200},
                        {"kind": "payee", "strength": "exact", "contributionBasisPoints": 5_500},
                        {"kind": "account", "strength": "partial", "contributionBasisPoints": 500},
                    ],
                }
            ],
            "searchContext": {
                "anchorDate": "2026-10-20",
                "windowStart": "2026-09-01",
                "windowEnd": "2026-10-20",
                "dateWindowDays": 49,
                "amountToleranceMinor": 100,
                "sourceAsOf": "2026-10-18T12:00:00Z",
                "searchedAt": "2026-10-18T12:01:00Z",
                "eligibleAccountCount": 3,
                "candidatePoolSize": 35,
                "mode": "discovery",
                "searchAmountMinor": 12_500,
                "searchAmountToleranceMinor": 300,
                "scoringAmountMinor": 10_000,
                "resultLimit": 35,
                "resultsTruncated": True,
            },
        }
    )
    if use_v4:
        malformed = response.model_dump(by_alias=True, mode="json")
        del malformed["candidates"][0]["checkNumberIndicator"]
        with pytest.raises(ValidationError):
            TyrionBillMatchResponseV4.model_validate(malformed)
        malformed["candidates"][0]["checkNumberIndicator"] = "1234567890123"
        with pytest.raises(ValidationError):
            TyrionBillMatchResponseV4.model_validate(malformed)

    response_payload = response.model_dump(by_alias=True, mode="json")
    client = TyrionBillMatchingClient(
        url="https://tyrion.test/api/connector/v1/bill-matches",
        transport=httpx.MockTransport(lambda _request: httpx.Response(200, json=response_payload)),
    )
    response = (
        await client.check_v4(tyrion_request) if use_v4 else await client.check_v3(tyrion_request)
    )
    projection = service.finish_check(
        run.id,
        response,
        connector_ref="bill-matching-connector",
    )
    candidate = projection["candidates"][0]
    evidence = db.query(PaymentEvidence).filter_by(transaction_ref="transaction-advisory-1").one()
    edge = db.query(ObligationPaymentEdge).filter_by(evidence_id=evidence.id).one()
    db.refresh(action)

    assert candidate["advisory"] is True
    if use_v4:
        assert candidate["check_number_indicator"] == "001978"
        assert projection["discovery_available"] is True
    assert candidate["reviewed_payee_match"] is mapped
    assert ("reviewed_payee_match" in candidate["match_reasons"]) is mapped
    assert candidate["recorded"] is False
    assert edge.state == "proposed"
    assert evidence.match_state == "ambiguous"
    assert evidence.payment_status == "ambiguous"
    assert action.status == "pending"

    response_payload["candidates"][0]["payeeRef"] = None if mapped else "invented-namespace"
    response_payload["candidates"][0]["reviewedPayeeMatch"] = False
    response_type.model_validate(response_payload)
    with pytest.raises(
        TyrionInvalidResponseError,
        match="tyrion_v4_response_invalid" if use_v4 else "tyrion_v3_response_invalid",
    ):
        if use_v4:
            await client.check_v4(tyrion_request)
        else:
            await client.check_v3(tyrion_request)


def test_v3_reviewed_payees_require_connector_namespace(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    with pytest.raises(ValueError, match="payment_payee_connector_not_configured"):
        PaymentReconciliationService(db).start_check(
            action.id,
            PaymentCheckRequest(revision="v1:1:1", idempotency_key="missing-mapped-namespace"),
            use_v3=True,
            reviewed_payee_refs=["payee-v1_reviewed_identity"],
        )
    with pytest.raises(ValidationError, match="connectorRef is required"):
        TyrionBillCheckRequestV3(
            requestRef="namespace-validation",
            billRef="paperless:1",
            payee="Example",
            expectedAmountMinor=10000,
            currency="USD",
            dueDate="2026-10-20",
            reviewedPayeeRefs=["payee-v1_reviewed_identity"],
            search={"mode": "discovery"},
        )


@pytest.mark.asyncio
@pytest.mark.parametrize("signal", ["true", 1, None])
async def test_unmapped_capability_requires_boolean_true(signal) -> None:
    client = TyrionBillMatchingClient(
        url="https://tyrion.test/bill-matches",
        transport=httpx.MockTransport(
            lambda _request: httpx.Response(
                200,
                json={
                    "contractVersion": "1.0",
                    "billMatchVersions": ["3.0"],
                    "unmappedSearchSupported": signal,
                },
            )
        ),
    )
    with pytest.raises(TyrionInvalidResponseError, match="tyrion_capabilities_response_invalid"):
        await client.bill_match_capabilities()


def test_v3_search_rejects_future_start_date() -> None:
    with pytest.raises(ValidationError, match="search dates cannot be in the future"):
        PaymentSearchOptions(
            mode="discovery",
            start_date=date.today() + timedelta(days=1),
        )


def test_tyrion_receipt_contract_is_exact_and_never_claims_payment_status() -> None:
    payload = {
        "obligation_id": "obligation-1",
        "connector_ref": "opaque-connector",
        "evidence": {
            "receiptContractVersion": "1.0",
            "intake": {
                "schema_version": "1.0",
                "intake_ref": "intake_opaque",
                "outcome": "new_canonical",
                "attempt_state": "accepted",
                "canonical_document_ref": "canonical_opaque",
                "review_ref": None,
                "reason_codes": [],
                "source_channel": "manual_upload",
                "source_occurrence_version": "1",
                "source_as_of": "2026-10-10T12:00:00Z",
                "retry_safe": True,
                "external_replica_eligible": True,
            },
            "replicaRef": "receipt-v1_opaque",
            "replicaLifecycle": "matched",
            "revision": 2,
            "nativeEvidence": {
                "receiptSource": "upload",
                "receiptState": "matched",
                "transactionRef": "transaction-v1_opaque",
                "attachmentCount": 1,
                "sourceAsOf": "2026-10-10T12:01:00Z",
                "observedAt": "2026-10-10T12:02:00Z",
            },
            "reviewRequired": False,
            "reasonCodes": [],
        },
    }
    request = TyrionReceiptEvidenceIngestRequest.model_validate(payload)
    normalized = request.to_snapshot().evidence[0]

    assert normalized.match_state == "matched"
    assert normalized.payment_status == "unknown"
    assert normalized.transaction_ref == "transaction-v1_opaque"

    payload["evidence"]["nativeEvidence"]["signedUrl"] = "https://forbidden.test"
    with pytest.raises(ValidationError):
        TyrionReceiptEvidenceIngestRequest.model_validate(payload)
    payload["evidence"]["nativeEvidence"].pop("signedUrl")
    payload["evidence"]["replicaRef"] = "constructor"
    with pytest.raises(ValidationError):
        TyrionReceiptEvidenceIngestRequest.model_validate(payload)


def test_bill_match_adapter_reuses_tyrion_decision_without_rescoring() -> None:
    request = TyrionBillMatchIngestRequest.model_validate(
        {
            "obligation_id": "obligation-1",
            "connector_ref": "opaque-connector",
            "source_generation": "bill-generation-1",
            "source_as_of": "2026-10-10T12:00:00Z",
            "canonical_document_ref": "canonical_opaque",
            "expected_amount_minor": 10_000,
            "currency": "USD",
            "response": {
                "contractVersion": "1.0",
                "billRef": "bill-opaque",
                "matchStatus": "matched",
                "paymentStatus": "paid",
                "selectedTransactionRef": "transaction-opaque",
                "candidates": [
                    {
                        "transactionRef": "transaction-opaque",
                        "transactionDate": "2026-10-09",
                        "transactionState": "posted",
                        "scoreBasisPoints": 9300,
                        "confidence": "high",
                        "signals": [
                            {
                                "kind": "amount",
                                "strength": "exact",
                                "contributionBasisPoints": 5500,
                            },
                            {
                                "kind": "date",
                                "strength": "exact",
                                "contributionBasisPoints": 2500,
                            },
                            {
                                "kind": "payee",
                                "strength": "strong",
                                "contributionBasisPoints": 1300,
                            },
                            {
                                "kind": "account",
                                "strength": "notProvided",
                                "contributionBasisPoints": 500,
                            },
                        ],
                    }
                ],
            },
        }
    )
    normalized = request.to_snapshot().evidence[0]

    assert normalized.payment_status == "paid"
    assert normalized.confidence == "high"
    assert normalized.reason_codes == [
        "amount_exact",
        "date_exact",
        "payee_strong",
        "account_notprovided",
    ]
    assert normalized.amount_minor == 10_000

    invalid = request.model_dump(by_alias=True, mode="json")
    invalid["response"]["selectedTransactionRef"] = "different-transaction"
    with pytest.raises(ValidationError):
        TyrionBillMatchIngestRequest.model_validate(invalid)
    invalid = request.model_dump(by_alias=True, mode="json")
    invalid["response"]["candidates"][0]["signals"][0]["contributionBasisPoints"] = 5501
    with pytest.raises(ValidationError):
        TyrionBillMatchIngestRequest.model_validate(invalid)
    invalid = request.model_dump(by_alias=True, mode="json")
    invalid["response"]["billRef"] = "prototype"
    with pytest.raises(ValidationError):
        TyrionBillMatchIngestRequest.model_validate(invalid)


def test_replay_freshness_and_generation_collision_are_fail_closed(db) -> None:
    _obligation(db)
    service = PaymentReconciliationService(db)
    current = _snapshot()

    applied = service.ingest_snapshot(current)
    replayed = service.ingest_snapshot(current)
    stale = service.ingest_snapshot(
        _snapshot(
            generation="older-generation",
            source_as_of=datetime(2026, 10, 1, tzinfo=UTC),
            amount_minor=8_000,
        )
    )

    assert applied.disposition == "applied"
    assert replayed.disposition == "replayed"
    assert stale.disposition == "stale"
    assert db.query(PaymentEvidence).one().amount_minor == 10_000
    assert db.query(PaymentReconciliationCase).filter_by(case_kind="stale").one().active

    collision = current.model_copy(deep=True)
    collision.evidence[0].amount_minor = 9_000
    with pytest.raises(ValueError, match="source_generation_payload_conflict"):
        service.ingest_snapshot(collision)


def test_posted_evidence_requires_review_before_it_affects_obligation(db) -> None:
    obligation = _obligation(db)
    result = PaymentReconciliationService(db).ingest_snapshot(_snapshot())
    db.refresh(obligation)
    edge = db.query(ObligationPaymentEdge).one()

    assert result.active_edge_count == 0
    assert edge.state == "proposed"
    assert obligation.status == "open"
    assert obligation.completion_suggested is False
    assert obligation.status != "settled"


def test_payment_projection_serializes_database_timestamps_as_utc(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(source_as_of=datetime(2026, 10, 10, tzinfo=UTC)))

    projection = service.payment_projection(action.id)
    assert projection["checked_at"] == "2026-10-10T00:00:00Z"
    assert projection["stale_after"] == "2026-10-17T00:00:00Z"

    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision=projection["revision"], idempotency_key="timestamp-test"),
    )
    run.status = "source_unavailable"
    run.updated_at = datetime(2026, 10, 18, 16, 14, 53)
    db.commit()
    assert service.payment_projection(action.id)["checked_at"] == "2026-10-18T16:14:53Z"


def test_payment_projection_only_links_reviewed_receipts(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(evidence_ref="automatic-payment", amount_minor=4_000))
    db.add(
        ObligationDocument(
            obligation_id=obligation.id,
            document_id=987,
            role="receipt",
            title="Payment receipt",
            source="user_link",
        )
    )
    receipt = service.record_legacy_receipt(
        obligation,
        document_id=987,
        amount_minor=6_000,
        evidence_date=date(2026, 10, 11),
        confidence=1.0,
        manual=True,
    )
    db.add(
        ObligationDocument(
            obligation_id=obligation.id,
            document_id=989,
            role="receipt",
            title="Automatically matched receipt",
            source="receipt_match",
        )
    )
    service.record_legacy_receipt(
        obligation,
        document_id=989,
        amount_minor=2_000,
        evidence_date=None,
        confidence=0.9,
        manual=False,
    )
    service.record_legacy_receipt(
        obligation,
        document_id=990,
        amount_minor=3_000,
        evidence_date=None,
        confidence=0.9,
        manual=False,
    )
    service.record_legacy_receipt(
        obligation,
        document_id=988,
        amount_minor=1_000,
        evidence_date=None,
        confidence=1.0,
        manual=True,
        rejected=True,
    )
    db.commit()

    projection = service.payment_projection(action.id)
    linked = projection["linked_evidence"]
    assert len(linked) == 1
    automatic_evidence = db.query(PaymentEvidence).filter_by(evidence_ref="automatic-payment").one()
    automatic_edge = (
        db.query(ObligationPaymentEdge).filter_by(evidence_id=automatic_evidence.id).one()
    )
    assert automatic_edge.state == "proposed"
    assert (
        db.query(PaymentReconciliationCase)
        .filter_by(evidence_id=automatic_evidence.id, case_kind="confirmation_required")
        .one()
        .active
    )
    for document_id in (989, 990):
        evidence = (
            db.query(PaymentEvidence).filter_by(evidence_ref=f"legacy-receipt-{document_id}").one()
        )
        edge = db.query(ObligationPaymentEdge).filter_by(evidence_id=evidence.id).one()
        case = (
            db.query(PaymentReconciliationCase)
            .filter_by(evidence_id=evidence.id, case_kind="confirmation_required")
            .one()
        )
        assert edge.state == "proposed"
        assert case.active is True
        assert evidence.id not in {item["id"] for item in linked}
    receipt_item = next(item for item in linked if item["id"] == receipt.id)
    assert receipt_item == {
        "id": receipt.id,
        "kind": "receipt",
        "payee": None,
        "amount": 60,
        "allocated_amount": 60,
        "currency": None,
        "date": "2026-10-11",
        "status": "paid",
        "account_display_name": None,
        "account_last_four": None,
        "link_origin": "user",
        "document_id": 987,
        "document_title": "Payment receipt",
    }
    assert all(item["kind"] != "transaction" for item in linked)


def test_orphaned_check_expires_with_audit_and_allows_retry(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    first, _request, replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-first",
        ),
    )
    first.updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    db.commit()

    projection = service.payment_projection(action.id)

    db.refresh(first)
    assert projection["state"] == "source_unavailable"
    assert first.status == "source_unavailable"
    assert first.error_code == "tyrion_check_expired"
    assert replay is False
    assert (
        db.query(PaymentRelationshipEvent)
        .filter_by(action_scope=f"payment_check:{first.id}", action="check_failed")
        .one()
        .new_state["error_code"]
        == "tyrion_check_expired"
    )

    retry, _request, replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=projection["revision"],
            idempotency_key="payment-check-retry",
        ),
    )

    assert retry.status == "checking"
    assert retry.id != first.id
    assert replay is False


@pytest.mark.parametrize("use_v3,mode", [(False, "check"), (True, "check"), (True, "discovery")])
@pytest.mark.parametrize(
    "error_code",
    ["tyrion_bill_match_query_too_broad", "tyrion_bill_match_search_limit_exceeded"],
)
def test_search_limit_recovery_survives_failed_checks(db, use_v3, mode, error_code) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    revision = "v1:1:1"
    for attempt in range(2):
        run, _request, _replay = service.start_check(
            action.id,
            PaymentCheckRequest(
                revision=revision,
                idempotency_key=f"search-limit-{attempt}",
                search=PaymentSearchOptions(mode=mode),
            ),
            use_v3=use_v3,
            payee_connector_ref="payee-connector" if use_v3 else None,
            mapping_notice=None if use_v3 else "Find more requires a Tyrion upgrade.",
        )
        projection = service.fail_check(
            run.id, connector_ref="bill-connector", error_code=error_code
        )
        db.expire_all()
        reloaded = service.payment_projection(action.id)
        for key in ("discovery_available", "search_error_code", "message", "mapping_notice"):
            assert reloaded[key] == projection[key]
        assert projection["state"] == "source_unavailable"
        assert projection["search_context"] is None
        assert projection["discovery_available"] is use_v3
        assert projection["search_error_code"] == error_code
        assert projection["candidates"] == []
        assert "could not search this wide a date range" not in projection["message"]
        if use_v3:
            assert "Advanced search" in projection["message"]
        else:
            assert "Advanced search requires a supported Tyrion v3" in projection["message"]
            assert projection["mapping_notice"] == "Find more requires a Tyrion upgrade."
        db.refresh(action)
        db.refresh(obligation)
        assert action.status == "pending"
        assert obligation.expected_amount_minor == 10_000
        revision = projection["revision"]


def test_failed_discovery_projects_exact_retry_criteria_after_reload(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    search = PaymentSearchOptions(
        mode="discovery",
        start_date=date(2026, 8, 1),
        end_date=date(2026, 10, 20),
        amount_minor=12550,
        amount_tolerance_minor=250,
        candidate_limit=25,
    )
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="persisted-retry-criteria",
            search=search,
        ),
        use_v3=True,
    )
    service.fail_check(run.id, connector_ref="bill-connector", error_code="tyrion_timeout")
    db.expire_all()
    projection = service.payment_projection(action.id)
    assert projection["last_search"] == search.model_dump(mode="json", exclude_none=True)
    assert "excludedTransactionRefs" not in projection["last_search"]
    assert projection["search_context"] is None
    assert projection["discovery_available"] is True


def test_search_failure_preserves_recorded_payments_and_dismissals(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db, bill_matching_connector_ref="bill-connector")
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="preserve-evidence-check"),
    )
    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="bill-connector",
    )
    service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="preserve-evidence-confirm",
            evidence_id=projection["candidates"][0]["id"],
        ),
        actor="owl",
    )
    projection = service.payment_projection(action.id)
    service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=projection["revision"],
            idempotency_key="preserve-evidence-reject",
            evidence_id=projection["candidates"][1]["id"],
        ),
        actor="owl",
    )
    before = service.payment_projection(action.id)
    assert "cannot automatically detect changes" in before["dismissed_edits_notice"]
    dismissed = service.dismissed_transaction_refs(obligation.id)
    run, request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=before["revision"],
            idempotency_key="preserve-evidence-failure",
            search=PaymentSearchOptions(mode="discovery"),
        ),
        use_v3=True,
        payee_connector_ref="payee-connector",
    )
    assert request.search.excluded_transaction_refs == dismissed
    service.fail_check(
        run.id,
        connector_ref="bill-connector",
        error_code="tyrion_bill_match_search_limit_exceeded",
    )
    after = service.payment_projection(action.id)
    assert after["dismissed_edits_notice"] == before["dismissed_edits_notice"]
    assert after["coverage"] == before["coverage"]
    assert after["linked_evidence"] == before["linked_evidence"]
    assert service.dismissed_transaction_refs(obligation.id) == dismissed
    db.refresh(action)
    assert action.status == "pending"


def test_background_check_after_manual_decisions_finds_new_candidates(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db, bill_matching_connector_ref="bill-connector")
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="initial-check-decisions"),
    )
    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="bill-connector",
    )
    service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-first-payment",
            evidence_id=projection["candidates"][0]["id"],
        ),
        actor="owl",
    )
    projection = service.payment_projection(action.id)
    service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=projection["revision"],
            idempotency_key="dismiss-alternative-payment",
            evidence_id=projection["candidates"][1]["id"],
        ),
        actor="owl",
    )
    before = service.payment_projection(action.id)
    run.updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(days=2)
    db.commit()
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=before["revision"],
            idempotency_key="background-after-decisions",
        ),
        actor="system",
    )
    response = _matched_response_with_alternatives(run.id, action.document_id).model_dump(
        by_alias=True, mode="json"
    )
    response["candidates"].append(
        {**response["candidates"][1], "rank": 3, "transactionRef": "transaction-new"}
    )
    after = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(response),
        connector_ref="bill-connector",
    )
    candidate_ids = {candidate["id"] for candidate in after["candidates"]}
    assert {
        evidence.transaction_ref
        for evidence in db.query(PaymentEvidence).filter(PaymentEvidence.id.in_(candidate_ids))
    } == {
        "transaction-selected",
        "transaction-new",
    }
    assert after["coverage"] == before["coverage"]
    assert service.dismissed_transaction_refs(obligation.id) == ["transaction-alternative"]
    db.refresh(action)
    assert action.status == "pending"


def test_repeated_source_failures_do_not_become_payment_candidates(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)

    revision = "v1:1:1"
    for attempt in range(2):
        run, _request, replay = service.start_check(
            action.id,
            PaymentCheckRequest(
                revision=revision,
                idempotency_key=f"payment-check-failure-{attempt}",
            ),
        )
        projection = service.fail_check(
            run.id,
            connector_ref="tyrion-bill-matching-v2",
            error_code="tyrion_transport_unavailable",
        )

        assert replay is False
        assert projection["state"] == "source_unavailable"
        assert projection["candidates"] == []
        revision = projection["revision"]

    assert (
        db.query(PaymentEvidence)
        .filter(PaymentEvidence.evidence_ref.like("%:source-unavailable"))
        .count()
        == 2
    )


def test_orphaned_check_uses_the_configured_connector_reference(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(
        db,
        bill_matching_connector_ref="custom-bill-matching",
    )
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-custom-connector",
        ),
    )
    run.updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    db.commit()

    service.payment_projection(action.id)

    generation = (
        db.query(PaymentEvidenceGeneration)
        .filter_by(source_generation=f"{run.id}:source-unavailable")
        .one()
    )
    assert generation.connector_ref == "custom-bill-matching"


def test_orphaned_check_recovers_from_legacy_partial_failure_generation(db) -> None:
    obligation = _obligation(db, expected=None)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-partial-failure",
        ),
    )
    service.ingest_snapshot(
        PaymentEvidenceSnapshot.model_validate(
            {
                "source_system": "tyrion_bill_match",
                "connector_ref": "tyrion-bill-matching-v2",
                "source_generation": run.id,
                "source_as_of": "2026-10-18T16:20:00Z",
                "completeness": "partial",
                "obligation_id": obligation.id,
                "evidence": [
                    {
                        "evidence_ref": f"{run.id}:source-unavailable",
                        "canonical_document_ref": f"paperless:{action.document_id}",
                        "kind": "bill",
                        "payee_hint": action.payee_or_owner,
                        "amount_minor": 10_000,
                        "currency": "USD",
                        "source_state": "source_unavailable",
                        "match_state": "source_unavailable",
                        "payment_status": "unknown",
                        "reason_codes": ["tyrion_check_expired"],
                    }
                ],
            }
        )
    )
    run = db.query(PaymentCheckRun).filter_by(id=run.id).one()
    run.updated_at = datetime.now(UTC).replace(tzinfo=None) - timedelta(minutes=1)
    db.commit()

    projection = service.payment_projection(action.id)

    db.refresh(run)
    assert projection["state"] == "source_unavailable"
    assert run.status == "source_unavailable"
    assert run.error_code == "tyrion_check_expired"
    recovered_evidence = (
        db.query(PaymentEvidence).filter_by(evidence_ref=f"{run.id}:source-unavailable").one()
    )
    assert recovered_evidence.amount_minor == 10_000
    assert recovered_evidence.currency == "USD"
    generations = {
        row.source_generation
        for row in db.query(PaymentEvidenceGeneration).filter_by(obligation_id=obligation.id).all()
    }
    assert generations == {run.id, f"{run.id}:source-unavailable"}

    retry, _request, replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=projection["revision"],
            idempotency_key="payment-check-after-partial-failure",
        ),
    )
    assert retry.status == "checking"
    assert replay is False


def test_active_check_rejects_a_different_idempotency_key(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-first",
        ),
    )

    with pytest.raises(PaymentCheckInProgressError, match="payment_check_in_progress"):
        service.start_check(
            action.id,
            PaymentCheckRequest(
                revision="v1:1:2",
                idempotency_key="payment-check-overlap",
            ),
        )

    assert db.query(PaymentCheckRun).filter_by(status="checking").count() == 1


def test_failure_status_is_committed_before_projection_build(db, monkeypatch) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-failure-order",
        ),
    )
    monkeypatch.setattr(
        service,
        "payment_projection",
        lambda _action_id: (_ for _ in ()).throw(RuntimeError("projection failed")),
    )

    with pytest.raises(RuntimeError, match="projection failed"):
        service.fail_check(
            run.id,
            connector_ref="tyrion-bill-matching-v2",
            error_code="tyrion_check_failed",
        )

    db.expire_all()
    stored = db.query(PaymentCheckRun).filter_by(id=run.id).one()
    assert stored.status == "source_unavailable"
    assert stored.error_code == "tyrion_check_failed"
    assert (
        db.query(PaymentRelationshipEvent)
        .filter_by(action_scope=f"payment_check:{run.id}", action="check_failed")
        .count()
        == 1
    )


def test_completion_status_is_committed_before_projection_build(db, monkeypatch) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-completion-order",
        ),
    )
    monkeypatch.setattr(
        service,
        "payment_projection",
        lambda _action_id: (_ for _ in ()).throw(RuntimeError("projection failed")),
    )

    with pytest.raises(RuntimeError, match="projection failed"):
        service.finish_check(
            run.id,
            _no_match_response(run.id, action.document_id),
            connector_ref="tyrion-bill-matching-v2",
        )

    db.expire_all()
    stored = db.query(PaymentCheckRun).filter_by(id=run.id).one()
    assert stored.status == "completed"
    assert stored.response_payload is not None


def test_ranked_alternatives_are_reviewable_without_overriding_the_selected_match(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-ranked-alternatives",
        ),
    )

    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )

    assert projection["state"] == "posted_match"
    assert [candidate["payee"] for candidate in projection["candidates"]] == [
        "City Utilities",
        "City Services",
    ]
    assert projection["search_context"]["eligible_account_count"] == 3
    assert projection["search_context"]["candidate_pool_size"] == 18
    assert projection["search_context"]["due_date"] == "2026-10-20"
    assert projection["search_context"]["bill_date"] == "2026-10-10"
    action.due_date = date(2026, 11, 20)
    db.commit()
    assert service.payment_projection(action.id)["search_context"]["due_date"] == "2026-10-20"
    evidence = db.query(PaymentEvidence).order_by(PaymentEvidence.rank).all()
    assert [item.transaction_ref for item in evidence] == [
        "transaction-selected",
        "transaction-alternative",
    ]
    assert [item.match_state for item in evidence] == ["matched", "ambiguous"]

    alternative_id = projection["candidates"][1]["id"]
    confirmed = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-ranked-alternative",
            evidence_id=alternative_id,
        ),
        actor="owl",
    )

    assert confirmed["payment_check"]["coverage"]["covers_total"]
    db.refresh(action)
    assert action.status == "pending"
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=obligation.id, evidence_id=projection["candidates"][0]["id"])
        .one()
        .state
        == "proposed"
    )


def test_legacy_ranked_alternatives_are_backfilled_when_reviewed(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-legacy-ranked-alternatives",
        ),
    )
    response = _matched_response_with_alternatives(run.id, action.document_id)
    legacy_response = response.model_copy(update={"candidates": response.candidates[:1]})
    service.finish_check(
        run.id,
        legacy_response,
        connector_ref="tyrion-bill-matching-v2",
    )
    run.response_payload = response.model_dump(by_alias=True, mode="json")
    db.commit()

    projection = service.payment_projection(action.id)
    assert len(projection["candidates"]) == 2
    alternative_id = projection["candidates"][1]["id"]

    confirmed = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-legacy-ranked-alternative",
            evidence_id=alternative_id,
        ),
        actor="owl",
    )

    assert confirmed["payment_check"]["coverage"]["covers_total"]
    assert db.query(PaymentEvidence).filter_by(source_generation=run.id).count() == 2
    db.refresh(action)
    assert action.status == "pending"


def test_ambiguous_candidates_can_be_discarded_and_selected(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-ambiguous-candidates",
        ),
    )
    projection = service.finish_check(
        run.id,
        _ambiguous_response_with_candidates(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )

    assert projection["state"] == "multiple_matches"
    revision = projection["revision"]
    rejected_id = projection["candidates"][0]["id"]
    selected_id = projection["candidates"][1]["id"]

    rejected = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=revision,
            idempotency_key="reject-ambiguous-candidate",
            evidence_id=rejected_id,
        ),
        actor="owl",
    )

    assert [candidate["id"] for candidate in rejected["payment_check"]["candidates"]] == [
        selected_id
    ]
    confirmed = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=rejected["payment_check"]["revision"],
            idempotency_key="confirm-ambiguous-candidate",
            evidence_id=selected_id,
        ),
        actor="owl",
    )

    assert confirmed["payment_check"]["coverage"]["covers_total"]
    db.refresh(action)
    assert action.status == "pending"
    assert (
        db.query(ObligationPaymentEdge).filter_by(evidence_id=rejected_id).one().state == "rejected"
    )


def test_confirmed_payee_mapping_is_added_as_corroborating_match_reason(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-mapped-payee",
        ),
    )

    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
        mapped_payee_hints=[("City Utilities", None, None)],
    )

    selected = next(
        candidate
        for candidate in projection["candidates"]
        if candidate["payee"] == "City Utilities"
    )
    assert "correspondent_payee_mapping" in selected["match_reasons"]
    assert selected["score"] == 96
    assert selected["confidence"] == "high"
    assert projection["state"] == "posted_match"
    db.refresh(action)
    assert action.status == "pending"


@pytest.mark.parametrize(("mapped_last_four", "expected"), [("4821", True), ("9999", False)])
def test_account_scoped_payee_mapping_requires_the_same_transaction_account(
    db, mapped_last_four: str, expected: bool
) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key=f"payment-check-account-mapping-{mapped_last_four}",
        ),
    )
    response_payload = _matched_response_with_alternatives(run.id, action.document_id).model_dump(
        by_alias=True, mode="json"
    )
    response_payload["candidates"][0]["accountLastFour"] = "4821"

    projection = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(response_payload),
        connector_ref="tyrion-bill-matching-v2",
        mapped_payee_hints=[("City Utilities", "Household checking", mapped_last_four)],
    )

    selected = next(
        candidate
        for candidate in projection["candidates"]
        if candidate["payee"] == "City Utilities"
    )
    assert ("correspondent_payee_mapping" in selected["match_reasons"]) is expected


def test_ambiguous_candidates_can_all_be_rejected(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _request, _replay = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision="v1:1:1",
            idempotency_key="payment-check-reject-all",
        ),
    )
    projection = service.finish_check(
        run.id,
        _ambiguous_response_with_candidates(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )

    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject_all",
            revision=projection["revision"],
            idempotency_key="reject-all-ambiguous-candidates",
        ),
        actor="owl",
    )

    assert result["payment_check"]["state"] == "no_match"
    assert result["payment_check"]["message"] == "You rejected all suggested transactions."
    assert result["payment_check"]["candidates"] == []
    db.refresh(action)
    assert action.status == "pending"


@pytest.mark.parametrize("decision", ["reject", "reject_all"])
def test_rejected_candidates_can_be_undone(db, decision: str) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="check-undo-rejection"),
    )
    projection = service.finish_check(
        run.id,
        _ambiguous_response_with_candidates(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    original_ids = {item["id"] for item in projection["candidates"]}
    rejected = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action=decision,
            revision=projection["revision"],
            idempotency_key="reject-for-undo",
            evidence_id=projection["candidates"][0]["id"] if decision == "reject" else None,
        ),
        actor="owl",
    )
    undo_request = PaymentCandidateDecisionRequest(
        action="undo_reject",
        revision=rejected["payment_check"]["revision"],
        idempotency_key="undo-rejection",
        rejection_key="reject-for-undo",
    )
    restored = service.review_candidate(action.id, undo_request, actor="owl")
    assert {item["id"] for item in restored["payment_check"]["candidates"]} == original_ids
    assert restored["payment_check"]["state"] == projection["state"]
    assert service.review_candidate(action.id, undo_request, actor="owl")["idempotent"]
    assert all(
        not edge.manual_precedence
        for edge in db.query(ObligationPaymentEdge).filter_by(obligation_id=obligation.id).all()
    )
    events = db.query(PaymentRelationshipEvent).filter_by(action="rejection_undone").all()
    assert len(events) == (1 if decision == "reject" else len(original_ids))
    assert all(event.previous_state["state"] == "rejected" for event in events)
    assert all(event.previous_state["manual_precedence"] for event in events)
    assert all(not event.new_state["manual_precedence"] for event in events)
    with pytest.raises(IdempotencyConflictError):
        service.review_candidate(
            action.id,
            undo_request.model_copy(update={"rejection_key": "different-rejection"}),
            actor="owl",
        )
    db.refresh(action)
    assert action.status == "pending"


def test_undo_reject_refuses_stale_revision(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id, PaymentCheckRequest(revision="v1:1:1", idempotency_key="check-stale-undo")
    )
    projection = service.finish_check(
        run.id,
        _ambiguous_response_with_candidates(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    rejected = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=projection["revision"],
            idempotency_key="reject-stale-undo",
            evidence_id=projection["candidates"][0]["id"],
        ),
        actor="owl",
    )
    service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=rejected["payment_check"]["revision"],
            idempotency_key="reject-another-candidate",
            evidence_id=projection["candidates"][1]["id"],
        ),
        actor="owl",
    )
    with pytest.raises(RevisionConflictError):
        service.review_candidate(
            action.id,
            PaymentCandidateDecisionRequest(
                action="undo_reject",
                revision=rejected["payment_check"]["revision"],
                idempotency_key="undo-stale-rejection",
                rejection_key="reject-stale-undo",
            ),
            actor="owl",
        )


def test_selected_pending_transaction_can_be_reviewed_without_completing(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="check-pending-selected"),
    )
    payload = _matched_response_with_alternatives(run.id, action.document_id).model_dump(
        by_alias=True, mode="json"
    )
    payload["paymentStatus"] = "pending"
    payload["candidates"][0]["transactionState"] = "pending"
    projection = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(payload),
        connector_ref="tyrion-bill-matching-v2",
    )
    assert projection["state"] == "pending_match"
    selected = projection["candidates"][0]
    assert selected["can_reject"]
    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-pending-selected",
            evidence_id=selected["id"],
        ),
        actor="owl",
    )
    db.refresh(action)
    assert action.status == "pending"
    assert result["payment_check"]["state"] == "pending_match"
    assert not result["payment_check"]["candidates"][0]["can_reject"]


def test_conflicting_ranked_candidate_can_be_rejected_without_affecting_other_obligation(
    db,
) -> None:
    first = _obligation(db)
    second = Obligation(
        id="obligation-2", status="open", expected_amount_minor=10_000, currency="USD"
    )
    db.add(second)
    db.commit()
    first_action = _pay_action(db, first)
    second_action = _pay_action(db, second, action_id=2)
    service = PaymentReconciliationService(db)

    for action in (first_action, second_action):
        run, _, _ = service.start_check(
            action.id,
            PaymentCheckRequest(
                revision=service.payment_projection(action.id)["revision"],
                idempotency_key=f"check-conflicting-{action.id}",
            ),
        )
        projection = service.finish_check(
            run.id,
            _matched_response_with_alternatives(run.id, action.document_id),
            connector_ref="tyrion-bill-matching-v2",
        )

    assert projection["state"] == "conflict"
    assert all(candidate["can_reject"] for candidate in projection["candidates"])
    assert [candidate["can_confirm_conflict"] for candidate in projection["candidates"]] == [
        True,
        True,
    ]
    conflicting_id = projection["candidates"][0]["id"]
    result = service.review_candidate(
        second_action.id,
        PaymentCandidateDecisionRequest(
            action="reject",
            revision=projection["revision"],
            idempotency_key="reject-conflicting-transaction",
            evidence_id=conflicting_id,
        ),
        actor="owl",
    )

    assert conflicting_id not in {
        candidate["id"] for candidate in result["payment_check"]["candidates"]
    }
    assert result["payment_check"]["state"] == "conflict"
    assert all(
        candidate["can_confirm_conflict"] for candidate in result["payment_check"]["candidates"]
    )
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=second.id, evidence_id=conflicting_id)
        .one()
        .state
        == "rejected"
    )
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=first.id, evidence_id=conflicting_id)
        .one()
        .state
        == "proposed"
    )
    db.refresh(first_action)
    db.refresh(second_action)
    assert first_action.status == second_action.status == "pending"


def test_conflicting_candidate_can_be_confirmed_across_obligations_with_warning(db) -> None:
    first = _obligation(db)
    second = Obligation(
        id="obligation-2", status="open", expected_amount_minor=10_000, currency="USD"
    )
    db.add(second)
    db.commit()
    first_action = _pay_action(db, first)
    second_action = _pay_action(db, second, action_id=2)
    service = PaymentReconciliationService(db)
    for action in (first_action, second_action):
        run, _, _ = service.start_check(
            action.id,
            PaymentCheckRequest(
                revision=service.payment_projection(action.id)["revision"],
                idempotency_key=f"check-conflict-confirm-{action.id}",
            ),
        )
        projection = service.finish_check(
            run.id,
            _matched_response_with_alternatives(run.id, action.document_id),
            connector_ref="tyrion-bill-matching-v2",
        )
    conflicting, alternative = projection["candidates"]
    assert conflicting["can_confirm"] and conflicting["can_confirm_conflict"]
    assert "suggested for another obligation" in conflicting["confirm_warning"]
    assert conflicting["allocated_actions"] == [
        {
            "action_id": first_action.id,
            "document_id": first_action.document_id,
            "document_title": first_action.document_title,
            "action_title": first_action.title,
            "edge_state": "proposed",
        }
    ]
    assert alternative["can_confirm_conflict"]
    result = service.review_candidate(
        second_action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-cross-linked-candidate",
            evidence_id=conflicting["id"],
        ),
        actor="owl",
    )
    assert result["payment_check"]["candidates"][0]["recorded"]
    db.refresh(first_action)
    db.refresh(second_action)
    assert first_action.status == "pending"
    assert second_action.status == "pending"
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=first.id, evidence_id=conflicting["id"])
        .one()
        .state
        == "proposed"
    )
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=second.id, evidence_id=conflicting["id"])
        .one()
        .state
        == "active"
    )


@pytest.mark.parametrize(
    ("currency", "warning"),
    [
        ("CAD", "Linked evidence above uses CAD; this bill uses USD."),
        (
            None,
            "Linked evidence above has no currency recorded, so OWL cannot "
            "compare it with this bill.",
        ),
    ],
)
def test_unsafe_other_payment_evidence_warns_but_allows_confirmation(
    db, currency: str | None, warning: str
) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(
            generation="existing-payment", evidence_ref="existing-payment", amount_minor=4_000
        )
    )
    existing_evidence = db.query(PaymentEvidence).filter_by(evidence_ref="existing-payment").one()
    existing_edge = (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=obligation.id, evidence_id=existing_evidence.id)
        .one()
    )
    existing_edge.manual_precedence = True
    existing_edge.state = "active"
    existing_evidence.currency = currency
    db.commit()

    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=service.payment_projection(action.id)["revision"],
            idempotency_key="check-with-inconsistent-existing-payment",
        ),
    )
    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    candidate = projection["candidates"][0]

    assert candidate["amount"] == action.amount
    assert candidate["can_confirm"]
    assert warning in candidate["confirm_warning"]

    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-with-inconsistent-existing-payment",
            evidence_id=candidate["id"],
        ),
        actor="owl",
    )
    assert result["payment_check"]["candidates"][0]["recorded"]


def test_linked_receipt_without_currency_is_not_reported_as_foreign_payment(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    receipt = service.record_legacy_receipt(
        obligation,
        document_id=987,
        amount_minor=4_000,
        evidence_date=date(2026, 10, 10),
        confidence=1.0,
        manual=True,
    )
    db.commit()
    assert receipt.currency is None
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=service.payment_projection(action.id)["revision"],
            idempotency_key="check-with-receipt-no-currency",
        ),
    )
    projection = service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    for candidate in projection["candidates"]:
        assert candidate["can_confirm"]
        assert "no currency recorded" in candidate["confirm_warning"]
        assert "different currency" not in candidate["confirm_warning"]


@pytest.mark.parametrize(
    ("case_kind", "state", "warning"),
    [
        ("double_payment", "possible_double_payment", "possible additional payment"),
        ("stale", "stale", "payment results are stale"),
    ],
)
def test_exceptional_payment_evidence_warns_but_can_be_confirmed(
    db, case_kind: str, state: str, warning: str
) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key=f"check-{case_kind}"),
    )
    service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    service._upsert_case(obligation, None, case_kind, {}, datetime.now(UTC))
    db.commit()
    projection = service.payment_projection(action.id)
    candidate = projection["candidates"][0]
    assert projection["state"] == state
    assert candidate["can_confirm"]
    assert warning in candidate["confirm_warning"]

    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key=f"confirm-{case_kind}",
            evidence_id=candidate["id"],
        ),
        actor="owl",
    )
    assert result["payment_check"]["candidates"][0]["recorded"]
    db.refresh(action)
    assert action.status == "pending"


def test_automatic_hidden_evidence_and_unmatched_payee_warn_without_blocking(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(generation="old-payment", evidence_ref="old-payment", amount_minor=4_000)
    )
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=service.payment_projection(action.id)["revision"],
            idempotency_key="check-with-hidden-evidence",
        ),
    )
    payload = _matched_response_with_alternatives(run.id, action.document_id).model_dump(
        by_alias=True, mode="json"
    )
    payload["candidates"][0]["signals"][2]["strength"] = "none"
    projection = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(payload),
        connector_ref="tyrion-bill-matching-v2",
    )
    candidate = projection["candidates"][0]
    assert candidate["can_confirm"]
    assert "Another payment suggestion is awaiting review." in candidate["confirm_warning"]
    assert "payee did not match" in candidate["confirm_warning"]

    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-with-hidden-evidence",
            evidence_id=candidate["id"],
        ),
        actor="owl",
    )
    assert result["payment_check"]["candidates"][0]["recorded"]


def test_currency_mismatch_explains_block_and_cannot_be_confirmed(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="check-currency-mismatch"),
    )
    service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )
    obligation.currency = "EUR"
    db.commit()
    projection = service.payment_projection(action.id)
    candidate = projection["candidates"][0]
    assert not candidate["can_confirm"]
    assert candidate["confirm_block_reason"] == (
        "Transaction currency USD does not match action currency EUR."
    )
    with pytest.raises(ValueError, match="payment_candidate_not_confirmable"):
        service.review_candidate(
            action.id,
            PaymentCandidateDecisionRequest(
                action="confirm",
                revision=projection["revision"],
                idempotency_key="confirm-currency-mismatch",
                evidence_id=candidate["id"],
            ),
            actor="owl",
        )


def test_reviewing_multiple_partial_transactions_suggests_coverage_without_completion(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision="v1:1:1", idempotency_key="check-partials"),
    )
    payload = _ambiguous_response_with_candidates(run.id, action.document_id).model_dump(
        by_alias=True, mode="json"
    )
    payload["candidates"][0]["amountMinor"] = 4_000
    payload["candidates"][1]["amountMinor"] = 6_000
    projection = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(payload),
        connector_ref="tyrion-bill-matching-v2",
    )
    first, second = projection["candidates"]
    assert first["can_confirm"] and not first["covers_total"]
    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-first-partial",
            evidence_id=first["id"],
        ),
        actor="owl",
    )["payment_check"]
    db.refresh(action)
    assert action.status == "pending"
    assert result["state"] == "partial_payment"
    assert result["candidates"][0]["recorded"]
    assert not result["candidates"][0]["can_confirm"]
    assert result["candidates"][1]["can_confirm"]
    assert result["candidates"][1]["covers_total"]
    assert result["coverage"]["recorded_amount"] == 40
    assert not result["coverage"]["covers_total"]
    assert (
        db.query(ObligationPaymentEdge).filter_by(evidence_id=second["id"]).one().state
        == "proposed"
    )

    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(revision=result["revision"], idempotency_key="check-partials-again"),
    )
    payload["requestRef"] = run.id
    result = service.finish_check(
        run.id,
        TyrionBillMatchResponseV2.model_validate(payload),
        connector_ref="tyrion-bill-matching-v2",
    )
    assert result["candidates"][0]["recorded"]
    assert result["candidates"][1]["covers_total"]

    final = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=result["revision"],
            idempotency_key="confirm-second-partial",
            evidence_id=second["id"],
        ),
        actor="owl",
    )["payment_check"]
    db.refresh(action)
    db.refresh(obligation)
    assert action.status == "pending"
    assert obligation.status != "settled"
    assert obligation.completion_suggested
    assert final["coverage"]["recorded_amount"] == 100
    assert final["coverage"]["covers_total"]
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=obligation.id, state="active")
        .count()
        == 2
    )


def test_partial_candidates_can_be_matched_in_conflict(db) -> None:
    first = _obligation(db)
    second = Obligation(
        id="obligation-2", status="open", expected_amount_minor=10_000, currency="USD"
    )
    db.add(second)
    db.commit()
    service = PaymentReconciliationService(db)
    for action in (_pay_action(db, first), _pay_action(db, second, action_id=2)):
        run, _, _ = service.start_check(
            action.id,
            PaymentCheckRequest(
                revision=service.payment_projection(action.id)["revision"],
                idempotency_key=f"check-partial-conflict-{action.id}",
            ),
        )
        payload = _matched_response_with_alternatives(run.id, action.document_id).model_dump(
            by_alias=True, mode="json"
        )
        payload["candidates"][1]["amountMinor"] = 4_000
        projection = service.finish_check(
            run.id,
            TyrionBillMatchResponseV2.model_validate(payload),
            connector_ref="tyrion-bill-matching-v2",
        )
    conflicting, partial = projection["candidates"]
    assert conflicting["can_confirm"]
    assert "suggested for another obligation" in conflicting["confirm_warning"]
    assert partial["can_confirm"] and not partial["covers_total"]
    result = service.review_candidate(
        action.id,
        PaymentCandidateDecisionRequest(
            action="confirm",
            revision=projection["revision"],
            idempotency_key="confirm-conflict-partial",
            evidence_id=partial["id"],
        ),
        actor="owl",
    )["payment_check"]
    db.refresh(action)
    assert action.status == "pending"
    assert result["candidates"][1]["recorded"]
    assert (
        db.query(ObligationPaymentEdge)
        .filter_by(obligation_id=first.id, evidence_id=conflicting["id"])
        .one()
        .state
        == "proposed"
    )


def test_manual_rejection_survives_newer_generation(db) -> None:
    _obligation(db)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(match_state="ambiguous", payment_status="ambiguous", confidence=None)
    )
    case = db.query(PaymentReconciliationCase).filter_by(case_kind="ambiguous").one()
    evidence = db.query(PaymentEvidence).one()

    service.act(
        case.id,
        PaymentReviewAction(
            action="reject",
            expected_revision=case.revision,
            idempotency_key="reject-evidence-1",
            evidence_id=evidence.id,
        ),
        actor="user",
    )
    service.ingest_snapshot(
        _snapshot(
            generation="generation-2",
            source_as_of=datetime(2026, 10, 11, tzinfo=UTC),
        )
    )
    edge = db.query(ObligationPaymentEdge).one()

    assert edge.state == "rejected"
    assert edge.manual_precedence is True


@pytest.mark.parametrize("decision", ["reject", "defer"])
def test_manual_decision_overrides_suppressed_background_review(db, decision: str) -> None:
    obligation = _obligation(db)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(match_state="ambiguous", payment_status="ambiguous", confidence=None)
    )
    case = db.query(PaymentReconciliationCase).filter_by(case_kind="ambiguous").one()
    evidence = db.query(PaymentEvidence).one()
    case.active = False
    case.background_suppressed = True
    db.commit()
    service.act(
        case.id,
        PaymentReviewAction(
            action=decision,
            expected_revision=case.revision,
            idempotency_key=f"manual-{decision}-suppressed",
            evidence_id=evidence.id if decision == "reject" else None,
            defer_until=datetime.now(UTC) + timedelta(days=1) if decision == "defer" else None,
        ),
        actor="user",
    )
    service.resume_background_reviews(obligation.id)
    db.refresh(case)
    assert not case.background_suppressed
    assert case.state == ("resolved" if decision == "reject" else "deferred")
    assert case.active is (decision == "defer")


def test_partial_many_payment_and_double_payment_review(db) -> None:
    obligation = _obligation(db, expected=10_000)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(generation="partial-1", evidence_ref="payment-one", amount_minor=4_000)
    )
    first_case = (
        db.query(PaymentReconciliationCase)
        .filter_by(obligation_id=obligation.id, case_kind="confirmation_required", active=True)
        .one()
    )
    service.act(
        first_case.id,
        PaymentReviewAction(
            action="confirm",
            expected_revision=first_case.revision,
            idempotency_key="confirm-first-partial-payment",
            evidence_id=first_case.evidence_id,
            allocated_amount_minor=4_000,
        ),
        actor="user",
    )
    assert db.query(PaymentReconciliationCase).filter_by(case_kind="partial_payment").one().active
    service.ingest_snapshot(
        _snapshot(
            generation="partial-2",
            source_as_of=datetime(2026, 10, 11, tzinfo=UTC),
            evidence_ref="payment-two",
            amount_minor=6_000,
        )
    )
    partial = db.query(PaymentReconciliationCase).filter_by(case_kind="partial_payment").one()
    db.refresh(obligation)
    assert partial.active is True
    assert obligation.completion_suggested is False
    second_case = (
        db.query(PaymentReconciliationCase)
        .filter_by(
            obligation_id=obligation.id,
            case_kind="confirmation_required",
            active=True,
        )
        .one()
    )
    service.act(
        second_case.id,
        PaymentReviewAction(
            action="confirm",
            expected_revision=second_case.revision,
            idempotency_key="confirm-second-partial-payment",
            evidence_id=second_case.evidence_id,
            allocated_amount_minor=6_000,
        ),
        actor="user",
    )
    db.refresh(obligation)
    assert obligation.completion_suggested is True
    assert partial.active is False

    obligation.status = "settled"
    db.commit()
    service.ingest_snapshot(
        _snapshot(
            generation="extra-payment",
            source_as_of=datetime(2026, 10, 12, tzinfo=UTC),
            evidence_ref="payment-three",
            amount_minor=2_000,
        )
    )
    double = (
        db.query(PaymentReconciliationCase)
        .filter_by(
            obligation_id=obligation.id,
            case_kind="confirmation_required",
            active=True,
        )
        .one()
    )
    db.refresh(obligation)
    assert double.active is True
    assert obligation.status == "settled"
    assert obligation.completion_suggested is False


def test_expected_revision_and_idempotency_are_authoritative(db) -> None:
    _obligation(db)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(
        _snapshot(match_state="ambiguous", payment_status="ambiguous", confidence=None)
    )
    case = db.query(PaymentReconciliationCase).filter_by(case_kind="ambiguous").one()
    evidence = db.query(PaymentEvidence).one()
    action = PaymentReviewAction(
        action="confirm",
        expected_revision=case.revision,
        idempotency_key="confirm-evidence-1",
        evidence_id=evidence.id,
        allocated_amount_minor=10_000,
    )

    first = service.act(case.id, action, actor="mission_control")
    replay = service.act(case.id, action, actor="mission_control")

    assert first["authoritative_read_back"] is True
    assert replay["idempotent"] is True
    with pytest.raises(IdempotencyConflictError):
        service.act(
            case.id,
            action.model_copy(update={"action": "reject"}),
            actor="mission_control",
        )
    with pytest.raises(RevisionConflictError):
        service.act(
            case.id,
            action.model_copy(
                update={
                    "idempotency_key": "new-action-key-1",
                    "expected_revision": 1,
                }
            ),
            actor="mission_control",
        )


def test_legacy_receipt_backfill_is_idempotent_and_preserves_exclusion(db) -> None:
    obligation = _obligation(db)
    db.add_all(
        [
            ObligationDocument(
                obligation_id=obligation.id,
                document_id=10,
                role="receipt",
                amount=40.0,
                confidence=0.9,
                source="receipt_match",
            ),
            ObligationDocument(
                obligation_id=obligation.id,
                document_id=11,
                role="receipt",
                amount=60.0,
                confidence=1.0,
                source="user_link",
                excluded=True,
            ),
        ]
    )
    db.commit()
    service = PaymentReconciliationService(db)
    old_receipt = service.record_legacy_receipt(
        obligation,
        document_id=10,
        amount_minor=4_000,
        evidence_date=None,
        confidence=0.9,
        manual=False,
    )
    old_edge = db.query(ObligationPaymentEdge).filter_by(evidence_id=old_receipt.id).one()
    old_edge.state = "active"
    db.commit()

    assert service.backfill_legacy_receipts() == 2
    db.commit()
    assert service.backfill_legacy_receipts() == 2
    db.commit()

    assert db.query(PaymentEvidence).count() == 2
    edges = db.query(ObligationPaymentEdge).order_by(ObligationPaymentEdge.evidence_id).all()
    assert len(edges) == 2
    assert {edge.state for edge in edges} == {"proposed", "rejected"}
    rejected = next(edge for edge in edges if edge.state == "rejected")
    assert rejected.manual_precedence is True
    proposed = next(edge for edge in edges if edge.state == "proposed")
    assert proposed.manual_precedence is False
    assert (
        db.query(PaymentRelationshipEvent)
        .filter_by(
            edge_id=proposed.id,
            action="existing_automatic_receipt_requires_review",
        )
        .count()
        == 1
    )
    assert (
        db.query(PaymentReconciliationCase)
        .filter_by(
            evidence_id=proposed.evidence_id,
            case_kind="confirmation_required",
            active=True,
        )
        .count()
        == 1
    )


def test_backfill_migrates_existing_automatic_edges_but_preserves_user_decisions(db) -> None:
    _obligation(db)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(evidence_ref="old-automatic"))
    automatic_evidence = db.query(PaymentEvidence).filter_by(evidence_ref="old-automatic").one()
    automatic_edge = (
        db.query(ObligationPaymentEdge).filter_by(evidence_id=automatic_evidence.id).one()
    )
    automatic_edge.state = "active"
    db.commit()

    service.ingest_snapshot(
        _snapshot(generation="confirmed-generation", evidence_ref="already-confirmed")
    )
    confirmed_evidence = db.query(PaymentEvidence).filter_by(evidence_ref="already-confirmed").one()
    confirmed_edge = (
        db.query(ObligationPaymentEdge).filter_by(evidence_id=confirmed_evidence.id).one()
    )
    confirmation_case = (
        db.query(PaymentReconciliationCase)
        .filter_by(
            evidence_id=confirmed_evidence.id,
            case_kind="confirmation_required",
            active=True,
        )
        .one()
    )
    service.act(
        confirmation_case.id,
        PaymentReviewAction(
            action="confirm",
            expected_revision=confirmation_case.revision,
            idempotency_key="confirm-before-migration",
            evidence_id=confirmed_evidence.id,
            allocated_amount_minor=confirmed_evidence.amount_minor,
        ),
        actor="user",
    )

    service.backfill_legacy_receipts()
    db.commit()
    db.refresh(automatic_edge)
    db.refresh(confirmed_edge)

    assert automatic_edge.state == "proposed"
    assert automatic_edge.manual_precedence is False
    assert (
        db.query(PaymentReconciliationCase)
        .filter_by(
            evidence_id=automatic_evidence.id,
            case_kind="confirmation_required",
            active=True,
        )
        .count()
        == 1
    )
    assert (
        db.query(PaymentRelationshipEvent)
        .filter_by(
            edge_id=automatic_edge.id,
            action="existing_automatic_payment_requires_review",
        )
        .count()
        == 1
    )
    assert confirmed_edge.state == "active"
    assert confirmed_edge.manual_precedence is True
    assert confirmed_edge.provenance == "user"
    assert (
        db.query(PaymentReconciliationCase)
        .filter_by(
            evidence_id=confirmed_evidence.id,
            case_kind="confirmation_required",
            active=True,
        )
        .count()
        == 0
    )


def test_complete_snapshot_is_scoped_to_one_obligation(db) -> None:
    first = _obligation(db)
    second = Obligation(
        id="obligation-2",
        status="open",
        expected_amount_minor=5_000,
        currency="USD",
    )
    db.add(second)
    db.commit()
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(evidence_ref="first-payment"))
    second_snapshot = _snapshot(
        generation="second-generation",
        source_as_of=datetime(2026, 10, 11, tzinfo=UTC),
        evidence_ref="second-payment",
        amount_minor=5_000,
    ).model_copy(update={"obligation_id": second.id})
    service.ingest_snapshot(second_snapshot)

    empty_first = PaymentEvidenceSnapshot(
        source_system="tyrion_bill_match",
        connector_ref="opaque-connector",
        source_generation="first-complete-empty",
        source_as_of=datetime(2026, 10, 12, tzinfo=UTC),
        completeness="complete",
        obligation_id=first.id,
        evidence=[],
    )
    service.ingest_snapshot(empty_first)

    first_edge = db.query(ObligationPaymentEdge).filter_by(obligation_id=first.id).one()
    second_edge = db.query(ObligationPaymentEdge).filter_by(obligation_id=second.id).one()
    assert first_edge.state == "removed"
    assert second_edge.state == "proposed"
    assert db.query(PaymentEvidence).filter_by(evidence_ref="second-payment").one().active


def test_newer_generation_refreshes_automatic_allocation(db) -> None:
    _obligation(db)
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(amount_minor=4_000))
    service.ingest_snapshot(
        _snapshot(
            generation="generation-2",
            source_as_of=datetime(2026, 10, 11, tzinfo=UTC),
            amount_minor=10_000,
        )
    )

    edge = db.query(ObligationPaymentEdge).one()
    assert edge.allocated_amount_minor == 10_000


def test_reopen_uses_normalized_payment_state_without_legacy_receipt(db) -> None:
    obligation = _obligation(db)
    action = Action(
        document_id=42,
        document_title="Bill",
        action_type="PAY",
        title="Pay bill",
        status="completed",
        obligation_id=obligation.id,
    )
    db.add(action)
    db.commit()
    PaymentReconciliationService(db).ingest_snapshot(_snapshot())
    obligation.status = "settled"
    obligation.completion_suggested = False
    db.commit()

    action.status = "pending"
    sync_obligation_status(db, action)

    assert obligation.status == "open"
    assert obligation.completion_suggested is False


def test_one_evidence_item_cannot_auto_allocate_to_two_obligations(db) -> None:
    _obligation(db)
    second = Obligation(
        id="obligation-2",
        status="open",
        expected_amount_minor=10_000,
        currency="USD",
    )
    db.add(second)
    db.commit()
    service = PaymentReconciliationService(db)
    service.ingest_snapshot(_snapshot(evidence_ref="shared-payment"))
    second_snapshot = _snapshot(
        generation="second-obligation-generation",
        source_as_of=datetime(2026, 10, 11, tzinfo=UTC),
        evidence_ref="shared-payment",
    ).model_copy(update={"obligation_id": second.id})

    service.ingest_snapshot(second_snapshot)

    edges = (
        db.query(ObligationPaymentEdge)
        .filter(ObligationPaymentEdge.evidence_id == db.query(PaymentEvidence.id).scalar())
        .all()
    )
    assert [edge.state for edge in edges].count("active") == 0
    assert [edge.state for edge in edges].count("proposed") == 2
    assert (
        db.query(PaymentReconciliationCase)
        .filter_by(obligation_id=second.id, case_kind="conflict")
        .one()
        .active
    )


def test_document_only_payment_search_and_confirmation_needs_no_action_or_obligation(db) -> None:
    service = DocumentPaymentReconciliationService(db)
    check, tyrion_request, replay = service.start_check(
        8779,
        DocumentPaymentCheckRequest(
            revision=1,
            idempotency_key="document-check-8779-v1",
            payee="City Utilities",
            amount_minor=10_000,
            currency="USD",
            bill_date=date(2026, 10, 10),
        ),
    )

    assert not replay
    assert tyrion_request.bill_ref == "paperless:8779"
    assert tyrion_request.expected_amount_minor == 10_000
    response = _matched_response_with_alternatives(check.run_id, 8779)
    projection = service.finish_check(8779, check.run_id, response)
    candidate = projection["candidates"][0]
    assert projection["state"] == "posted_match"
    assert candidate["can_confirm"]

    reviewed = service.decide(
        8779,
        DocumentPaymentDecisionRequest(
            revision=projection["revision"],
            idempotency_key="document-confirm-8779-txn",
            action="confirm",
            transaction_ref=candidate["id"],
        ),
        actor="owl",
    )

    assert reviewed["candidates"][0]["recorded"]
    assert reviewed["confirmed_evidence"][0]["transaction_ref"] == candidate["id"]
    assert db.query(Action).count() == 0
    assert db.query(Obligation).count() == 0
    assert db.query(DocumentPaymentCheck).filter_by(document_id=8779).one().revision == 3
    assert db.query(DocumentPaymentEvidenceLink).filter_by(state="confirmed").count() == 1
    event = db.query(DocumentPaymentEvidenceEvent).one()
    assert event.action == "confirm"
    assert event.actor == "owl"


def test_document_confirmed_evidence_can_be_removed_after_a_later_search_omits_it(db) -> None:
    service = DocumentPaymentReconciliationService(db)
    check, _, _ = service.start_check(
        8782,
        DocumentPaymentCheckRequest(
            revision=1,
            idempotency_key="document-check-8782",
            payee="City Utilities",
            amount_minor=10_000,
            currency="USD",
            bill_date=date(2026, 10, 10),
        ),
    )
    projection = service.finish_check(
        8782, check.run_id, _matched_response_with_alternatives(check.run_id, 8782)
    )
    ref = projection["candidates"][0]["id"]
    reviewed = service.decide(
        8782,
        DocumentPaymentDecisionRequest(
            revision=projection["revision"],
            idempotency_key="confirm-8782",
            action="confirm",
            transaction_ref=ref,
        ),
        actor="owl",
    )
    saved_check = db.get(DocumentPaymentCheck, 8782)
    saved_check.response_payload = {**saved_check.response_payload, "candidates": []}
    db.commit()
    result = service.decide(
        8782,
        DocumentPaymentDecisionRequest(
            revision=reviewed["revision"],
            idempotency_key="remove-8782",
            action="reject",
            transaction_ref=ref,
        ),
        actor="owl",
    )
    assert result["confirmed_evidence"] == []
    assert (
        db.query(DocumentPaymentEvidenceLink)
        .filter_by(document_id=8782, transaction_ref=ref)
        .one()
        .state
        == "rejected"
    )


def test_document_payment_check_requires_an_anchor_date() -> None:
    with pytest.raises(ValidationError, match="bill_date or due_date is required"):
        DocumentPaymentCheckRequest(
            revision=1,
            idempotency_key="document-check-no-date",
            payee="City Utilities",
            amount_minor=10_000,
        )


def test_document_payment_bulk_rejection_undo_preserves_later_decisions(db) -> None:
    service = DocumentPaymentReconciliationService(db)
    check, _, _ = service.start_check(
        8780,
        DocumentPaymentCheckRequest(
            revision=1,
            idempotency_key="document-check-8780-v1",
            payee="City Utilities",
            amount_minor=10_000,
            bill_date=date(2026, 10, 10),
        ),
    )
    initial = service.finish_check(
        8780, check.run_id, _matched_response_with_alternatives(check.run_id, 8780)
    )
    refs = [candidate["id"] for candidate in initial["candidates"]]
    request = DocumentPaymentBatchDecisionRequest(
        revision=initial["revision"],
        idempotency_key="batch-dismiss-8780",
        action="reject_all",
        transaction_refs=refs,
    )
    rejected = service.decide_batch(8780, request, actor="owl")
    assert all(candidate["rejected"] for candidate in rejected["candidates"])
    assert service.decide_batch(8780, request, actor="owl")["idempotent"]
    reviewed = service.decide(
        8780,
        DocumentPaymentDecisionRequest(
            revision=rejected["revision"],
            idempotency_key="later-confirm-8780",
            action="confirm",
            transaction_ref=refs[0],
        ),
        actor="owl",
    )
    restored = service.decide_batch(
        8780,
        DocumentPaymentBatchDecisionRequest(
            revision=reviewed["revision"],
            idempotency_key="batch-undo-8780",
            action="undo_reject",
            rejection_key=request.idempotency_key,
        ),
        actor="owl",
    )
    assert restored["candidates"][0]["recorded"]
    assert not restored["candidates"][1]["rejected"]
    assert db.query(Action).count() == 0


def test_document_payment_bulk_cannot_dismiss_confirmed_candidate(db) -> None:
    service = DocumentPaymentReconciliationService(db)
    check, _, _ = service.start_check(
        8781,
        DocumentPaymentCheckRequest(
            revision=1,
            idempotency_key="document-check-8781-v1",
            payee="City Utilities",
            amount_minor=10_000,
            bill_date=date(2026, 10, 10),
        ),
    )
    initial = service.finish_check(
        8781, check.run_id, _matched_response_with_alternatives(check.run_id, 8781)
    )
    refs = [candidate["id"] for candidate in initial["candidates"]]
    reviewed = service.decide(
        8781,
        DocumentPaymentDecisionRequest(
            revision=initial["revision"],
            idempotency_key="confirm-first-8781",
            action="confirm",
            transaction_ref=refs[0],
        ),
        actor="owl",
    )
    with pytest.raises(ValueError, match="not_reviewable"):
        service.decide_batch(
            8781,
            DocumentPaymentBatchDecisionRequest(
                revision=reviewed["revision"],
                idempotency_key="invalid-batch-8781",
                action="reject_all",
                transaction_refs=refs,
            ),
            actor="owl",
        )
    projection = service.projection(8781)
    assert projection["revision"] == reviewed["revision"]
    assert projection["candidates"][0]["recorded"]
    assert not projection["candidates"][1]["rejected"]


def test_automatic_transaction_evidence_stays_proposed_until_review(db) -> None:
    obligation = _obligation(db)
    action = _pay_action(db, obligation)
    service = PaymentReconciliationService(db)
    run, _, _ = service.start_check(
        action.id,
        PaymentCheckRequest(
            revision=service.payment_projection(action.id)["revision"],
            idempotency_key="automatic-link-review-check",
        ),
    )
    service.finish_check(
        run.id,
        _matched_response_with_alternatives(run.id, action.document_id),
        connector_ref="tyrion-bill-matching-v2",
    )

    edges = db.query(ObligationPaymentEdge).filter_by(obligation_id=obligation.id).all()
    assert len(edges) == 2
    assert {edge.state for edge in edges} == {"proposed"}
    assert all(edge.provenance == "automatic" and not edge.manual_precedence for edge in edges)
