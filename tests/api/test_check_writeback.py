from __future__ import annotations

import base64
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime

import httpx
import pytest

from doc_intelligence_hub.api.routers import check_writeback
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    CheckWritebackOperation,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
    get_session,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import (
    PaymentReconciliationService,
)

BASE = "/api/payment-reconciliation/v2/actions/707/check-writeback"
TOKEN = "a" * 64


@pytest.fixture()
def setup_writeback(client, app, monkeypatch):
    app.state.hub_settings.tyrion_check_writeback_enabled = True
    connector = app.state.hub_settings.tyrion_bill_matching_connector_ref
    with get_session() as db:
        obligation = Obligation(id="check-obligation", status="open", currency="USD")
        db.add(obligation)
        db.add(
            Action(
                id=707,
                document_id=700,
                document_title="Bill",
                action_type="PAY",
                title="Pay",
                status="pending",
                obligation_id=obligation.id,
            )
        )
        db.add(
            ObligationDocument(
                obligation_id=obligation.id,
                document_id=701,
                role="receipt",
                title="Paid check",
                document_type="Check - Paid",
                source="user_link",
            )
        )
        db.add(
            PaymentEvidence(
                id="transaction-evidence",
                source_system="tyrion_bill_match",
                connector_ref=connector,
                evidence_ref="opaque-transaction",
                transaction_ref="opaque-transaction",
                kind="posted_transaction",
                payee_hint="CHECK # 123",
                amount_minor=10000,
                currency="USD",
                evidence_date=date(2026, 10, 18),
                source_state="posted",
                match_state="matched",
                payment_status="paid",
                source_generation="generation",
                source_as_of=datetime.now(UTC),
                payload_digest="digest",
                reason_codes=[],
            )
        )
        db.add(
            ObligationPaymentEdge(
                id="transaction-edge",
                obligation_id=obligation.id,
                evidence_id="transaction-evidence",
                state="active",
                manual_precedence=True,
            )
        )
        db.commit()
        PaymentReconciliationService(db).record_legacy_receipt(
            obligation,
            document_id=701,
            amount_minor=10000,
            evidence_date=date(2026, 10, 18),
            confidence=1.0,
            manual=True,
        )
        db.commit()

    calls = []
    upstream = {"mode": "success", "snapshot": TOKEN, "outcome": None}

    def handle(request):
        import json

        assert request.headers["authorization"] == "Bearer test-token"
        calls.append(request)
        if "/transactions/" in request.url.path:
            return httpx.Response(
                200,
                json={
                    "contractVersion": "1.0",
                    "transactionRef": "opaque-transaction",
                    "snapshotToken": upstream["snapshot"],
                    "accountRef": "opaque-account",
                    "transactionDate": "2026-10-18",
                    "amountMinor": -10000,
                    "payee": "CHECK # 123",
                    "attachmentCount": 0,
                    "eligible": True,
                },
            )
        if request.method == "GET":
            return httpx.Response(404, json={"error": {"code": "operation_not_found"}})
        op_id = request.url.path.split("/operations/")[1].split("/")[0]
        payload = json.loads(request.content)
        if request.url.path.endswith("/reconcile"):
            return httpx.Response(
                200,
                json={
                    "contractVersion": "1.0",
                    "operationId": op_id,
                    "type": "attachment",
                    "status": "unknown",
                    "reconciliationOutcome": payload["outcome"],
                    "reconciliationBasis": "operator_asserted",
                },
            )
        if upstream["mode"] == "timeout":
            raise httpx.ReadTimeout("response lost", request=request)
        if upstream["mode"] == "ambiguous_error":
            return httpx.Response(500, json={"error": {"code": "invalid_request"}})
        if upstream["mode"] == "malformed":
            return httpx.Response(
                200,
                json={
                    "contractVersion": "1.0",
                    "operationId": op_id,
                    "type": payload["action"]["type"],
                    "status": ["succeeded"],
                },
            )
        return httpx.Response(
            200,
            json={
                "contractVersion": "1.0",
                "operationId": op_id,
                "type": payload["action"]["type"],
                "status": "succeeded",
                "reconciliationOutcome": None,
                "reconciliationBasis": None,
            },
        )

    def tyrion(_request):
        return (
            httpx.AsyncClient(
                transport=httpx.MockTransport(handle),
                headers={"Authorization": "Bearer test-token"},
            ),
            "https://tyrion.test/api/connector/v1/check-writebacks",
        )

    class Paperless:
        content = b"%PDF-1.4 check"
        document_type = "Check - Paid"
        downloads = 0

        async def get_document(self, _id):
            return {"title": "Paid check", "document_type": 1, "correspondent": 2}

        async def fetch_all_metadata(self):
            return ({2: "Acme"}, {}, {1: self.document_type})

        @asynccontextmanager
        async def stream_document_download(self, _id):
            self.downloads += 1

            async def chunks():
                yield self.content

            yield chunks(), "application/pdf"

        async def aclose(self):
            pass

    paperless = Paperless()
    monkeypatch.setattr(check_writeback, "_tyrion", tyrion)
    monkeypatch.setattr(
        check_writeback,
        "_connection",
        lambda _request: ({}, "https://tyrion.test/api/connector/v1/check-writebacks"),
    )
    monkeypatch.setattr(check_writeback, "make_paperless_client", lambda *_a, **_kw: paperless)
    monkeypatch.setattr(check_writeback, "is_monarch_recovery_document", lambda _id: False)
    return client, app, calls, upstream, paperless


def _body(kind="payee"):
    return {
        "evidence_id": "transaction-evidence",
        "document_id": 701,
        "snapshot_token": TOKEN,
        "kind": kind,
        "confirmed": True,
        "merchant_name": "Acme" if kind == "payee" else None,
    }


def _prepare(client, body):
    operation_id = str(uuid.uuid4())
    response = client.post(f"{BASE}/operations/{operation_id}/prepare", json=body)
    assert response.status_code == 200, response.text
    return operation_id


def test_preview_and_payee_write_are_explicit_and_idempotent(setup_writeback):
    client, _, calls, _, paperless = setup_writeback
    options = client.get(BASE)
    assert options.status_code == 200, options.text
    assert options.headers["cache-control"] == "no-store"
    assert [doc["id"] for doc in options.json()["documents"]] == [701]
    assert [item["id"] for item in options.json()["transactions"]] == ["transaction-evidence"]
    preview = client.get(
        f"{BASE}/preview", params={"evidence_id": "transaction-evidence", "document_id": 701}
    )
    assert preview.status_code == 200, preview.text
    assert preview.json()["proposed_payee"] == "Acme"
    op_id = _prepare(client, _body())
    assert not [call for call in calls if call.method == "POST"]
    result = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert result.status_code == 200, result.text
    assert result.json()["state"] == "succeeded"
    replay = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert replay.json()["state"] == "succeeded"
    assert len([call for call in calls if call.method == "POST"]) == 1
    assert paperless.downloads == 0
    with get_session() as db:
        assert db.get(Action, 707).status == "pending"


def test_attachment_is_bounded_and_not_sent_twice(setup_writeback):
    client, _, calls, _, paperless = setup_writeback
    body = _body("attachment")
    op_id = _prepare(client, body)
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=body)
    assert response.status_code == 200, response.text
    assert response.json()["state"] == "succeeded"
    import json

    posted = json.loads([call for call in calls if call.method == "POST"][0].content)
    assert base64.b64decode(posted["action"]["contentBase64"]) == paperless.content
    assert paperless.downloads == 1
    blocked = client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=body)
    assert blocked.status_code == 409


def test_unknown_attachment_requires_inspection_and_preserves_id(setup_writeback):
    client, _, calls, upstream, _ = setup_writeback
    upstream["mode"] = "timeout"
    body = _body("attachment")
    op_id = _prepare(client, body)
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=body)
    assert response.json()["state"] == "unknown"
    assert client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=body).status_code == 409
    status = client.post(f"{BASE}/operations/{op_id}/status")
    assert status.json()["state"] == "unknown"
    assert "could not confirm" in status.json()["status_message"]
    replay = client.post(f"{BASE}/operations/{op_id}/submit", json=body)
    assert replay.json()["state"] == "unknown"
    altered = client.post(
        f"{BASE}/operations/{op_id}/submit", json={**body, "snapshot_token": "b" * 64}
    )
    assert altered.status_code == 409
    assert len([call for call in calls if call.method == "POST"]) == 1
    reconciled = client.post(
        f"{BASE}/operations/{op_id}/reconcile",
        json={
            "confirmed": True,
            "outcome": "not_attached",
        },
    )
    assert reconciled.status_code == 200, reconciled.text
    assert reconciled.json()["state"] == "asserted_not_attached"
    assert reconciled.json()["reconciliation_basis"] == "operator_asserted"
    assert client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=body).status_code == 200


def test_disabled_and_received_checks_cannot_write(setup_writeback):
    client, app, calls, _, paperless = setup_writeback
    app.state.hub_settings.tyrion_check_writeback_enabled = False
    assert client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=_body()).status_code == 503
    app.state.hub_settings.tyrion_check_writeback_enabled = True
    paperless.document_type = "Check - Received"
    op_id = _prepare(client, _body())
    assert client.post(f"{BASE}/operations/{op_id}/submit", json=_body()).status_code == 409
    assert not [call for call in calls if call.method == "POST"]


def test_cross_origin_requests_are_rejected(setup_writeback):
    client, _, calls, _, _ = setup_writeback
    response = client.post(
        f"{BASE}/operations/{uuid.uuid4()}/prepare",
        headers={"Origin": "https://untrusted.example", "Sec-Fetch-Site": "cross-site"},
        json=_body(),
    )
    assert response.status_code == 403
    assert client.get(BASE, headers={"Origin": "https://untrusted.example"}).status_code == 403
    assert not calls


def test_attachment_requires_explicit_confirmation(setup_writeback):
    client, _, calls, _, paperless = setup_writeback
    response = client.post(
        f"{BASE}/operations/{uuid.uuid4()}/prepare",
        json={**_body("attachment"), "confirmed": False},
    )
    assert response.status_code == 422
    assert paperless.downloads == 0
    assert not calls


def test_concurrent_preparations_have_one_winner(setup_writeback):
    client, _, calls, _, _ = setup_writeback
    ids = [str(uuid.uuid4()), str(uuid.uuid4())]
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(
            pool.map(
                lambda operation_id: client.post(
                    f"{BASE}/operations/{operation_id}/prepare", json=_body("attachment")
                ),
                ids,
            )
        )
    assert sorted(result.status_code for result in results) == [200, 409]
    assert not calls


@pytest.mark.parametrize("change", ["pending", "excluded", "other_connector"])
def test_unconfirmed_or_ineligible_evidence_cannot_be_prepared(setup_writeback, change):
    client, _, calls, _, _ = setup_writeback
    with get_session() as db:
        if change == "excluded":
            db.query(ObligationDocument).filter_by(document_id=701).one().excluded = True
        elif change == "pending":
            db.get(PaymentEvidence, "transaction-evidence").source_state = "pending"
        else:
            db.get(PaymentEvidence, "transaction-evidence").connector_ref = "other-connector"
        db.commit()
    result = client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=_body())
    assert result.status_code == 409
    assert not calls


def test_unrecognized_error_status_remains_unknown(setup_writeback):
    client, _, _, upstream, _ = setup_writeback
    upstream["mode"] = "ambiguous_error"
    op_id = _prepare(client, _body())
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert response.json()["state"] == "unknown"
    assert client.post(f"{BASE}/operations/{uuid.uuid4()}/prepare", json=_body()).status_code == 409


def test_malformed_success_response_remains_unknown(setup_writeback):
    client, _, _, upstream, _ = setup_writeback
    upstream["mode"] = "malformed"
    op_id = _prepare(client, _body())
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert response.status_code == 200
    assert response.json()["state"] == "unknown"


def test_connection_change_prevents_sending_or_reconciling(setup_writeback, monkeypatch):
    client, _, calls, _, _ = setup_writeback
    op_id = _prepare(client, _body())
    original = check_writeback._tyrion

    def changed(request):
        http, _ = original(request)
        return http, "https://different.test/api/connector/v1/check-writebacks"

    monkeypatch.setattr(check_writeback, "_tyrion", changed)
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert response.status_code == 409
    assert not calls
    with get_session() as db:
        assert db.get(CheckWritebackOperation, op_id).state == "failed"


@pytest.mark.parametrize(
    "content",
    [b"not a pdf", b"%PDF-" + b"x" * (2 * 1024 * 1024)],
    ids=["invalid-signature", "oversized"],
)
def test_attachment_rejects_bad_or_oversized_content(setup_writeback, content):
    client, _, calls, _, paperless = setup_writeback
    paperless.content = content
    op_id = _prepare(client, _body("attachment"))
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=_body("attachment"))
    assert response.status_code in {413, 422}
    assert not [call for call in calls if call.method == "POST"]
    with get_session() as db:
        assert db.get(CheckWritebackOperation, op_id).state == "failed"


def test_stale_snapshot_and_wrong_obligation_do_not_write(setup_writeback):
    client, _, calls, upstream, _ = setup_writeback
    assert (
        client.post(
            f"{BASE}/operations/{uuid.uuid4()}/prepare",
            json={
                **_body(),
                "document_id": 999,
            },
        ).status_code
        == 409
    )
    op_id = _prepare(client, _body())
    upstream["snapshot"] = "b" * 64
    response = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert response.status_code == 409
    assert not [call for call in calls if call.method == "POST"]


def test_preparation_can_be_abandoned_but_not_submitted_afterwards(setup_writeback):
    client, _, calls, _, _ = setup_writeback
    op_id = _prepare(client, _body())
    cancelled = client.post(f"{BASE}/operations/{op_id}/abandon", json={"confirmed": True})
    assert cancelled.json()["state"] == "failed"
    result = client.post(f"{BASE}/operations/{op_id}/submit", json=_body())
    assert result.json()["state"] == "failed"
    assert not calls
