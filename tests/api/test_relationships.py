"""API tests for document relationships."""

from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from doc_intelligence_hub.core.paperless import MetadataFieldKey
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
)
from doc_intelligence_hub.modules.action_queue.database import (
    get_session as get_action_queue_session,
)
from doc_intelligence_hub.modules.action_queue.obligations import ensure_obligation
from doc_intelligence_hub.modules.triage.database import (
    DocumentDuplicate,
    DocumentRelationship,
    TriageQueueItem,
    create_duplicate_pair,
    set_triage_setting,
)
from doc_intelligence_hub.modules.triage.database import (
    get_session as get_triage_session,
)
from doc_intelligence_hub.modules.triage.payment_links import other_payment_proofs
from doc_intelligence_hub.modules.triage.relationship_projection import (
    _projection_values,
    project_relationships_to_paperless,
)
from doc_intelligence_hub.modules.triage.relationship_scans import (
    create_scan_run,
    get_scan_run,
    update_scan_run,
)
from doc_intelligence_hub.modules.triage.relationships import (
    create_document_relationship,
    get_document_relationship,
    set_projection_result,
)


def test_create_query_and_remove_relationship_without_projection(client):
    create_response = client.post(
        "/api/relationships",
        json={
            "source_document_id": 20,
            "target_document_id": 10,
            "relationship_type": "follows",
            "provenance": "user",
            "reason_codes": ["second_notice"],
            "priority_adjustment": 12,
            "priority_explanation": "Priority +12: second notice",
            "project_to_paperless": False,
        },
    )
    assert create_response.status_code == 200
    body = create_response.json()
    assert body["created"] is True
    assert body["projection"] is None

    query_response = client.get("/api/relationships/documents/10?direction=incoming")
    assert query_response.status_code == 200
    assert query_response.json()["relationships"][0]["source_document_id"] == 20

    delete_response = client.delete(
        f"/api/relationships/{body['relationship']['id']}?project_to_paperless=false"
    )
    assert delete_response.status_code == 200
    assert delete_response.json()["relationship"]["removed_at"] is not None


def test_conflict_returns_409(client):
    first = {
        "source_document_id": 20,
        "target_document_id": 10,
        "relationship_type": "follows",
        "provenance": "user",
        "project_to_paperless": False,
    }
    assert client.post("/api/relationships", json=first).status_code == 200
    response = client.post(
        "/api/relationships",
        json={
            **first,
            "source_document_id": 10,
            "target_document_id": 20,
            "relationship_type": "supersedes",
        },
    )
    assert response.status_code == 409


def test_retry_projection_preserves_one_durable_relationship(client):
    relationship, _ = create_document_relationship(
        source_document_id=101,
        target_document_id=202,
        relationship_type="supports",
        provenance="user",
        project_to_paperless=True,
    )
    with patch(
        "doc_intelligence_hub.api.routers.relationships._project_documents",
        new=AsyncMock(
            side_effect=[
                {"synced": False, "error": "Offline", "error_code": "offline"},
                {"synced": True, "error": None, "error_code": None},
            ]
        ),
    ):
        failed = client.post(f"/api/relationships/{relationship['id']}/retry-projection")
        assert failed.status_code == 200
        assert failed.json()["relationship"]["projection_error"] == "Offline"
        retried = client.post(f"/api/relationships/{relationship['id']}/retry-projection")
        assert retried.status_code == 200
        assert retried.json()["relationship"]["paperless_synced"] is True
    listed = client.get("/api/relationships/documents/101").json()["relationships"]
    assert [item["id"] for item in listed] == [relationship["id"]]


def test_retry_projection_rejects_unknown_or_disabled_relationships(client):
    assert client.post("/api/relationships/missing/retry-projection").status_code == 404
    relationship, _ = create_document_relationship(
        source_document_id=101,
        target_document_id=202,
        relationship_type="related",
        provenance="user",
        project_to_paperless=False,
    )
    assert (
        client.post(f"/api/relationships/{relationship['id']}/retry-projection").status_code == 400
    )


def test_projection_excludes_opted_out_relationships_when_rebuilding(client):
    create_document_relationship(
        source_document_id=101,
        target_document_id=202,
        relationship_type="related",
        provenance="user",
        project_to_paperless=False,
    )
    create_document_relationship(
        source_document_id=101,
        target_document_id=303,
        relationship_type="related",
        provenance="user",
        project_to_paperless=True,
    )

    assert _projection_values(101) == [303]
    assert _projection_values(202) == []


def test_propose_second_notice(client):
    response = client.post(
        "/api/relationships/propose",
        json={
            "left_document_id": 1,
            "right_document_id": 2,
            "left_metadata": {
                "provider": "Utility",
                "invoice_number": "ABC",
                "amount": 75,
                "document_date": "2026-07-01",
                "title": "Bill",
            },
            "right_metadata": {
                "provider": "Utility",
                "invoice_number": "ABC",
                "amount": 75,
                "document_date": "2026-08-01",
                "title": "Second Notice",
            },
        },
    )
    assert response.status_code == 200
    proposal = response.json()["proposal"]
    assert proposal["source_document_id"] == 2
    assert proposal["relationship_type"] == "follows"
    assert proposal["priority_adjustment"] == 12


@pytest.mark.parametrize("evidence_type", ["Receipt", "Check - Paid"])
def test_auto_links_user_related_receipt_once_without_completing_action(
    client, mock_paperless, evidence_type
):
    with get_action_queue_session() as db:
        db.add(
            Action(
                document_id=10,
                document_title="Utility notice",
                action_type="PAY",
                title="Pay utility",
                status="pending",
                version=1,
                action_ready=True,
                review_state="ready",
                is_primary=True,
            )
        )
        db.commit()
    documents = {
        10: {"id": 10, "title": "Utility notice", "document_type": 1},
        20: {"id": 20, "title": "Payment record", "document_type": 2},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.return_value = ""
    mock_paperless.fetch_all_metadata.return_value = ({}, {}, {1: "Notice", 2: evidence_type})
    body = {"left_document_id": 10, "right_document_id": 20, "existing_relationship_only": True}
    projection = {"synced": True, "status": "synced", "error": None, "error_code": None}
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value=projection),
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
    ):
        assert client.post("/api/relationships/payment-evidence", json=body).status_code == 409
        create_document_relationship(
            source_document_id=10,
            target_document_id=20,
            relationship_type="related",
            provenance="user",
            project_to_paperless=False,
        )
        dismissal = "/api/intake/documents/10/relationship-dismissals/20?scope=payment"
        assert client.put(dismissal).status_code == 200
        assert client.post("/api/relationships/payment-evidence", json=body).json()["skipped"]
        assert client.delete(dismissal).status_code == 200
        batches = "/api/intake/documents/10/relationship-dismissal-batches"
        assert (
            client.post(
                batches,
                json={
                    "operation_id": "related-batch-123",
                    "scope": "related",
                    "document_ids": [20],
                },
            ).status_code
            == 200
        )
        assert (
            client.post(
                batches,
                json={
                    "operation_id": "payment-batch-123",
                    "scope": "payment",
                    "document_ids": [20],
                },
            ).status_code
            == 200
        )
        assert client.post("/api/relationships/payment-evidence", json=body).json()["skipped"]
        assert client.delete(f"{batches}/payment-batch-123").status_code == 200
        response = client.post("/api/relationships/payment-evidence", json=body)
        assert response.status_code == 200
        assert response.json()["created"] is True
        assert (
            client.post("/api/relationships/payment-evidence", json=body).json()["skipped"] is True
        )
        with get_action_queue_session() as db:
            action = db.query(Action).filter_by(document_id=10).one()
            receipt = db.query(ObligationDocument).filter_by(document_id=20).one()
            assert action.status == "pending"
            assert receipt.role == "receipt"
            version = action.version
            receipt.excluded = True
            db.commit()
        assert (
            client.post("/api/relationships/payment-evidence", json=body).json()["skipped"] is True
        )
        with get_action_queue_session() as db:
            assert db.query(Action).filter_by(document_id=10).one().version == version
            assert db.query(ObligationDocument).filter_by(document_id=20).one().excluded
        documents[20]["document_type"] = 1
        assert client.post("/api/relationships/payment-evidence", json=body).status_code == 409


def test_manual_payment_evidence_link_offers_obligation_completion(client, mock_paperless):
    db = get_action_queue_session()
    try:
        db.add(
            Action(
                document_id=10,
                document_title="Invoice 4826",
                action_type="PAY",
                title="Pay invoice 4826",
                status="pending",
                version=1,
                action_ready=True,
                review_state="ready",
                is_primary=True,
            )
        )
        db.commit()
    finally:
        db.close()

    documents = {
        10: {
            "id": 10,
            "title": "Invoice 4826",
            "correspondent": 1,
            "document_type": 1,
            "created": "2026-01-06",
        },
        20: {
            "id": 20,
            "title": "Payment receipt 4826",
            "correspondent": 1,
            "document_type": 2,
            "created": "2026-02-05",
        },
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.side_effect = lambda document_id: (
        "Invoice 4826 amount due $1,913.00"
        if document_id == 10
        else "Payment received for invoice 4826. Total $1,913.00"
    )
    mock_paperless.fetch_all_metadata.return_value = (
        {1: "Reliable Fence"},
        {},
        {1: "Bill", 2: "Receipt"},
    )
    projection = {
        "synced": True,
        "status": "synced",
        "error": None,
        "error_code": None,
    }
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value=projection),
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
    ):
        response = client.post(
            "/api/relationships/payment-evidence",
            json={"left_document_id": 10, "right_document_id": 20},
        )

    assert response.status_code == 200
    body = response.json()
    assert body["relationship"]["relationship_type"] == "supports"
    assert body["relationship"]["source_document_id"] == 20
    assert body["relationship"]["target_document_id"] == 10
    assert body["completion_offer"]["action_title"] == "Pay invoice 4826"
    assert body["completion_offer"]["action_version"] == 2

    db = get_action_queue_session()
    try:
        obligation = db.query(Obligation).one()
        receipt = db.query(ObligationDocument).filter_by(document_id=20).one()
        assert obligation.status == "payment_detected"
        assert obligation.completion_suggested is True
        assert receipt.role == "receipt"
    finally:
        db.close()


@pytest.mark.parametrize("document_type_name", ["Bill", "Credit Card Statement"])
def test_manual_payment_evidence_without_payable_action_saves_relationship(
    client, mock_paperless, document_type_name
):
    documents = {
        10: {"id": 10, "title": "Samsung Loan - Affirm Stmt", "document_type": 1},
        20: {"id": 20, "title": "Samsung Loan Payment", "document_type": 2},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.return_value = ""
    mock_paperless.fetch_all_metadata.return_value = (
        {},
        {},
        {1: document_type_name, 2: "Receipt"},
    )
    projection = {
        "synced": True,
        "status": "synced",
        "error": None,
        "error_code": None,
    }
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value=projection),
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
    ):
        response = client.post(
            "/api/relationships/payment-evidence",
            json={"left_document_id": 10, "right_document_id": 20},
        )

    assert response.status_code == 200
    body = response.json()
    assert body["created"] is True
    assert body["relationship"]["relationship_type"] == "supports"
    assert body["relationship"]["source_document_id"] == 20
    assert body["relationship"]["target_document_id"] == 10
    assert body["completion_offer"] is None
    with get_action_queue_session() as db:
        assert db.query(Action).count() == 0
        assert db.query(Obligation).count() == 0


@pytest.mark.parametrize("origin", ["analysis_proposal", "inferred"])
def test_payment_link_does_not_count_an_unreviewed_action(client, mock_paperless, origin):
    with get_action_queue_session() as db:
        action = Action(
            document_id=10,
            document_title="Invoice",
            action_type="PAY",
            title="Suggested payment",
            status="pending",
            origin=origin,
            action_ready=False,
            review_state="needs_review",
        )
        db.add(action)
        db.commit()
        action_id = action.id
    documents = {
        10: {"id": 10, "title": "Invoice", "document_type": 1},
        20: {"id": 20, "title": "Receipt", "document_type": 2},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.return_value = ""
    mock_paperless.fetch_all_metadata.return_value = ({}, {}, {1: "Bill", 2: "Receipt"})
    body = {"left_document_id": 10, "right_document_id": 20}
    projection = {"synced": True, "status": "synced", "error": None, "error_code": None}
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value=projection),
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
    ):
        explicit = client.post(
            "/api/relationships/payment-evidence", json={**body, "action_id": action_id}
        )
        response = client.post("/api/relationships/payment-evidence", json=body)
    assert explicit.status_code == 409
    assert response.status_code == 200
    assert response.json()["counted"] is False
    assert response.json()["count_reason"] == "no_payment_action"
    with get_action_queue_session() as db:
        assert db.get(Action, action_id).obligation_id is None
        assert db.query(Obligation).count() == 0


def test_paid_check_links_to_pay_obligation_but_received_check_is_rejected(client, mock_paperless):
    with get_action_queue_session() as db:
        db.add(
            Action(
                document_id=10,
                document_title="Utility notice",
                action_type="PAY",
                title="Pay utility",
                status="pending",
                version=1,
                action_ready=True,
                review_state="ready",
                is_primary=True,
            )
        )
        db.commit()
    documents = {
        10: {"id": 10, "title": "Utility notice", "document_type": 1},
        20: {"id": 20, "title": "Check 123", "document_type": 2},
        21: {"id": 21, "title": "Payment receipt", "document_type": 3},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.return_value = ""
    mock_paperless.fetch_all_metadata.return_value = (
        {},
        {},
        {1: "Notice", 2: "Check - Paid", 3: "Check - Received"},
    )
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value={"synced": True, "status": "synced", "error": None}),
        ),
    ):
        rejected = client.post(
            "/api/relationships/payment-evidence",
            json={"left_document_id": 10, "right_document_id": 21},
        )
        assert rejected.status_code == 409
        response = client.post(
            "/api/relationships/payment-evidence",
            json={"left_document_id": 10, "right_document_id": 20},
        )
    assert response.status_code == 200
    with get_action_queue_session() as db:
        assert db.query(Action).filter_by(document_id=10).one().status == "pending"
        assert db.query(ObligationDocument).filter_by(document_id=20).one().role == "receipt"


def test_projection_failure_is_reported_without_losing_relationship(client):
    projection = AsyncMock(side_effect=RuntimeError("Paperless unavailable"))
    with patch(
        "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
        projection,
    ):
        response = client.post(
            "/api/relationships",
            json={
                "source_document_id": 2,
                "target_document_id": 1,
                "relationship_type": "follows",
                "provenance": "user",
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert body["relationship"]["paperless_synced"] is False
    assert body["projection"]["error"] == "Paperless relationship fields could not be updated."
    assert body["projection"]["error_code"] == "paperless_document_update_failed"
    assert client.get("/api/relationships/documents/1").json()["count"] == 1


def test_ingestion_endpoint_projects_relationship_and_is_retry_safe(client):
    set_triage_setting("duplicate_auto_detect", "true")
    relationship = {
        "id": "relationship-1",
        "source_document_id": 2,
        "target_document_id": 1,
    }
    detection_results = [
        {
            "document_id": 2,
            "skipped": False,
            "relationships_created": 1,
            "relationship_ids": ["relationship-1"],
        },
        {
            "document_id": 2,
            "skipped": False,
            "relationships_created": 0,
            "relationship_ids": ["relationship-1"],
        },
    ]
    projection = AsyncMock(return_value={"synced": True, "documents": [1, 2], "error": None})
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates.on_document_ingested",
            side_effect=detection_results,
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.get_document_relationship",
            return_value=relationship,
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.set_projection_result"
        ) as record_projection,
        patch(
            "doc_intelligence_hub.api.routers.duplicates.project_relationships_to_paperless",
            new=projection,
        ),
    ):
        first = client.post("/api/duplicates/document-ingested", json={"document_id": 2})
        retried = client.post("/api/duplicates/document-ingested", json={"document_id": 2})

    assert first.status_code == 200
    assert retried.status_code == 200
    assert first.json()["projection"]["synced"] is True
    assert retried.json()["relationships_created"] == 0
    assert projection.await_count == 2
    assert record_projection.call_count == 2


def test_manual_duplicate_check_uses_paperless_and_action_evidence_when_auto_disabled(client):
    set_triage_setting("duplicate_auto_detect", "false")
    db = get_action_queue_session()
    try:
        db.add_all(
            [
                Action(
                    document_id=101,
                    document_title="Bill",
                    action_type="PAY",
                    title="Pay bill",
                    extracted_data={"reference_number": "INV-123"},
                    status="pending",
                ),
                Action(
                    document_id=102,
                    document_title="Bill copy",
                    action_type="PAY",
                    title="Pay bill",
                    extracted_data={"reference_number": "INV-123"},
                    status="pending",
                ),
            ]
        )
        db.commit()
    finally:
        db.close()
    paperless = AsyncMock()
    paperless.get_document.return_value = {
        "id": 101,
        "title": "Bill",
        "correspondent": 1,
        "created": "2026-01-01",
    }
    paperless.list_documents.return_value = [
        paperless.get_document.return_value,
        {"id": 102, "title": "Bill copy", "correspondent": 1, "created": "2026-02-01"},
        {"id": 103, "title": "Bill", "correspondent": 2, "created": "2026-01-01"},
    ]
    paperless.fetch_all_metadata.return_value = ({1: "Utility", 2: "Other"}, {}, {})
    paperless.list_custom_fields.return_value = []
    with patch(
        "doc_intelligence_hub.api.routers.duplicates.make_paperless_client", return_value=paperless
    ):
        response = client.post("/api/duplicates/check-single", json={"document_id": 101})
    assert response.status_code == 200
    matches = response.json()["matches"]
    assert [match["document_id"] for match in matches] == [102]
    assert matches[0]["reasons"] == ["Same correspondent and reference"]
    assert matches[0]["actions"][0]["title"] == "Pay bill"
    assert "reference" not in matches[0]["actions"][0]
    db = get_action_queue_session()
    try:
        assert {action.status for action in db.query(Action).all()} == {"pending"}
    finally:
        db.close()
    paperless.aclose.assert_awaited_once()


def test_manual_duplicate_check_finds_same_content_without_metadata(client):
    paperless = AsyncMock()
    paperless.get_document.return_value = {"id": 1, "title": "A", "checksum": "same"}
    paperless.list_documents.return_value = [
        {"id": 1, "title": "A", "checksum": "same"},
        {"id": 2, "title": "B", "checksum": "same"},
        {"id": 3, "title": "C", "checksum": "different"},
    ]
    paperless.fetch_all_metadata.return_value = ({}, {}, {})
    paperless.list_custom_fields.return_value = []
    with patch(
        "doc_intelligence_hub.api.routers.duplicates.make_paperless_client", return_value=paperless
    ):
        response = client.post("/api/duplicates/check-single", json={"document_id": 1})
    assert response.status_code == 200
    assert [(item["document_id"], item["reasons"]) for item in response.json()["matches"]] == [
        (2, ["Same document content"])
    ]


def test_manual_duplicate_check_finds_matching_inquiries_without_a_reference(client):
    db = get_action_queue_session()
    try:
        db.add_all(
            [
                Action(
                    document_id=10,
                    document_title="Notice",
                    action_type="RESPOND",
                    title="Reply to inquiry",
                    status="pending",
                ),
                Action(
                    document_id=11,
                    document_title="Copy",
                    action_type="RESPOND",
                    title="Reply to inquiry",
                    status="pending",
                ),
            ]
        )
        db.commit()
    finally:
        db.close()
    paperless = AsyncMock()
    paperless.get_document.return_value = {
        "id": 10,
        "title": "Notice",
        "correspondent": 1,
        "created": "2026-01-01",
    }
    paperless.list_documents.return_value = [
        {"id": 11, "title": "Copy", "correspondent": 1, "created": "2026-01-01"},
        {"id": 12, "title": "Copy", "correspondent": 1, "created": "2026-02-01"},
    ]
    paperless.fetch_all_metadata.return_value = ({1: "Example"}, {}, {})
    paperless.list_custom_fields.return_value = []
    with patch(
        "doc_intelligence_hub.api.routers.duplicates.make_paperless_client", return_value=paperless
    ):
        response = client.post("/api/duplicates/check-single", json={"document_id": 10})
    assert response.status_code == 200
    assert [match["document_id"] for match in response.json()["matches"]] == [11]
    assert response.json()["matches"][0]["reasons"] == [
        "Same correspondent, action, and document date"
    ]


def test_reconcile_projection_failures_after_restart(client):
    relationship, _ = create_document_relationship(
        source_document_id=2,
        target_document_id=1,
        relationship_type="follows",
        provenance="automatic",
    )
    set_projection_result(
        relationship["id"],
        synced=False,
        error="Paperless connection settings are incomplete.",
        error_code="paperless_not_configured",
    )
    projection = AsyncMock(return_value={"synced": True, "documents": [1, 2], "error": None})
    with patch(
        "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
        new=projection,
    ):
        response = client.post("/api/relationships/reconcile-projections")

    assert response.status_code == 200
    assert response.json()["attempted"] == 1
    assert response.json()["succeeded"] == 1
    assert response.json()["failed"] == 0
    assert response.json()["remaining"] == 0
    assert response.json()["errors"] == []
    assert get_document_relationship(relationship["id"])["paperless_synced"] is True
    runs = client.get("/api/relationships/projection-sync-runs").json()["runs"]
    assert len(runs) == 1
    assert runs[0]["status"] == "completed"
    assert runs[0]["attempted"] == runs[0]["succeeded"] == 1
    assert runs[0]["remaining"] == 0
    assert runs[0]["items"] == [
        {
            "relationship_id": relationship["id"],
            "source_document_id": 2,
            "target_document_id": 1,
            "relationship_type": "follows",
            "synced": True,
            "error_code": None,
            "error": None,
        }
    ]


def test_projection_health_distinguishes_opt_out_pending_and_failed(client):
    opted_out = client.post(
        "/api/relationships",
        json={
            "source_document_id": 20,
            "target_document_id": 10,
            "relationship_type": "follows",
            "project_to_paperless": False,
        },
    ).json()["relationship"]
    pending, _ = create_document_relationship(
        source_document_id=30,
        target_document_id=10,
        relationship_type="supports",
        provenance="automatic",
    )
    failed, _ = create_document_relationship(
        source_document_id=40,
        target_document_id=10,
        relationship_type="supports",
        provenance="automatic",
    )
    set_projection_result(
        failed["id"],
        synced=False,
        error="Paperless connection settings are incomplete.",
        error_code="paperless_not_configured",
    )

    response = client.get("/api/relationships/projection-health")

    assert response.status_code == 200
    assert response.json() == {
        "pending": 1,
        "failed": 1,
        "not_intended": 1,
        "last_error": {
            "relationship_id": failed["id"],
            "code": "paperless_not_configured",
            "message": "Paperless connection settings are incomplete.",
            "recorded_at": response.json()["last_error"]["recorded_at"],
        },
    }
    assert get_document_relationship(opted_out["id"])["paperless_projection_enabled"] is False


def test_reconcile_projection_reports_partial_failure(client):
    first, _ = create_document_relationship(
        source_document_id=2,
        target_document_id=1,
        relationship_type="follows",
        provenance="automatic",
    )
    second, _ = create_document_relationship(
        source_document_id=3,
        target_document_id=1,
        relationship_type="supports",
        provenance="automatic",
    )
    projection = AsyncMock(
        side_effect=[
            {"synced": True, "documents": [1, 2], "error": None},
            {
                "synced": False,
                "documents": [1, 3],
                "error_code": "paperless_document_update_failed",
                "error": "Paperless relationship fields could not be updated.",
            },
        ]
    )
    with patch(
        "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
        new=projection,
    ):
        response = client.post("/api/relationships/reconcile-projections")

    assert response.status_code == 200
    assert response.json() == {
        "attempted": 2,
        "succeeded": 1,
        "failed": 1,
        "remaining": 1,
        "errors": [
            {
                "relationship_id": second["id"],
                "code": "paperless_document_update_failed",
                "message": "Paperless relationship fields could not be updated.",
            }
        ],
    }
    assert get_document_relationship(first["id"])["paperless_synced"] is True
    assert get_document_relationship(second["id"])["paperless_synced"] is False
    run = client.get("/api/relationships/projection-sync-runs").json()["runs"][0]
    assert (run["attempted"], run["succeeded"], run["failed"], run["remaining"]) == (2, 1, 1, 1)
    assert run["items"][1]["relationship_id"] == second["id"]
    assert run["items"][1]["error_code"] == "paperless_document_update_failed"


def test_interrupted_sync_keeps_completed_items_visible(client):
    create_document_relationship(
        source_document_id=2,
        target_document_id=1,
        relationship_type="follows",
        provenance="automatic",
    )
    create_document_relationship(
        source_document_id=3,
        target_document_id=1,
        relationship_type="supports",
        provenance="automatic",
    )
    projection = AsyncMock(
        side_effect=[
            {"synced": True, "error": None},
            RuntimeError("interrupted"),
        ]
    )
    with patch(
        "doc_intelligence_hub.api.routers.relationships._project_documents",
        new=projection,
    ):
        response = client.post("/api/relationships/reconcile-projections")

    assert response.status_code == 500
    run = client.get("/api/relationships/projection-sync-runs").json()["runs"][0]
    assert run["status"] == "running"
    assert run["finished_at"] is None
    assert run["attempted"] == run["succeeded"] == 1
    assert run["remaining"] is None


@pytest.mark.asyncio
async def test_projection_uses_injected_runtime_client_without_loading_statement_config():
    client = MagicMock()
    client.list_custom_fields = AsyncMock(
        return_value=[
            {"id": 1, "name": "Related Documents", "data_type": "documentlink"},
        ]
    )
    client.update_custom_fields_verified = AsyncMock()
    resolver = MagicMock()
    resolver.ensure = AsyncMock(return_value=MagicMock())
    with (
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection.PaperlessMetadataResolver",
            return_value=resolver,
        ),
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection._projection_values",
            return_value=[],
        ),
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection.build_metadata_update",
            return_value={"field": 1, "value": ""},
        ),
    ):
        result = await project_relationships_to_paperless(client, {1})

    assert result["synced"] is True
    client.update_custom_fields_verified.assert_awaited_once()
    resolver.ensure.assert_awaited_once_with((MetadataFieldKey.RELATED_DOCUMENTS,))


@pytest.mark.asyncio
async def test_projection_isolates_one_failed_paperless_document():
    client = MagicMock()
    client.list_custom_fields = AsyncMock(
        return_value=[
            {"id": 1, "name": "Related Documents", "data_type": "documentlink"},
        ]
    )
    client.update_custom_fields_verified = AsyncMock(
        side_effect=[None, RuntimeError("private Paperless response")]
    )
    resolver = MagicMock()
    resolver.ensure = AsyncMock(return_value=MagicMock())
    with (
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection.PaperlessMetadataResolver",
            return_value=resolver,
        ),
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection._projection_values",
            return_value=[],
        ),
        patch(
            "doc_intelligence_hub.modules.triage.relationship_projection.build_metadata_update",
            return_value={"field": 1, "value": ""},
        ),
    ):
        result = await project_relationships_to_paperless(client, {1, 2})

    assert result["status"] == "partial"
    assert result["succeeded"] == 1
    assert result["failed"] == 1
    assert result["failed_documents"] == [2]
    assert "private Paperless response" not in str(result)


def test_historical_scan_preview_does_not_mutate(client, seed_eob):
    metadata = {
        200: {
            "title": "Original utility bill",
            "provider": "Utility",
            "invoice_number": "INV-001",
            "amount": 150,
            "document_date": "2026-06-01",
        },
        201: {
            "title": "Second notice utility bill",
            "provider": "Utility",
            "invoice_number": "INV-001",
            "amount": 150,
            "document_date": "2026-07-01",
        },
    }
    with patch(
        "doc_intelligence_hub.api.routers.duplicates._discover_scan_documents",
        new=AsyncMock(
            return_value=(
                [{**value, "document_id": key} for key, value in metadata.items()],
                {
                    "documents_discovered": 2,
                    "scope": {"kind": "action_queue", "description": "Action Queue tags: Inbox"},
                },
            )
        ),
    ):
        response = client.post("/api/duplicates/scan/preview")

    assert response.status_code == 200
    assert response.json()["dry_run"] is True
    assert response.json()["documents_examined"] == 2
    assert response.json()["relationships_created"] == 1
    db = get_triage_session()
    try:
        assert db.query(DocumentRelationship).count() == 0
        assert db.query(DocumentDuplicate).count() == 0
        assert db.query(TriageQueueItem).count() == 0
    finally:
        db.close()


def test_historical_scan_application_is_idempotent(client, seed_eob):
    metadata = {
        200: {
            "title": "Original utility bill",
            "provider": "Utility",
            "invoice_number": "INV-001",
            "amount": 150,
            "document_date": "2026-06-01",
        },
        201: {
            "title": "Second notice utility bill",
            "provider": "Utility",
            "invoice_number": "INV-001",
            "amount": 150,
            "document_date": "2026-07-01",
        },
    }
    projection = AsyncMock(return_value={"synced": True, "documents": [200, 201], "error": None})
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates._discover_scan_documents",
            new=AsyncMock(
                return_value=(
                    [{**value, "document_id": key} for key, value in metadata.items()],
                    {
                        "documents_discovered": 2,
                        "scope": {
                            "kind": "action_queue",
                            "description": "Action Queue tags: Inbox",
                        },
                    },
                )
            ),
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.project_relationships_to_paperless",
            new=projection,
        ),
    ):
        first = client.post("/api/duplicates/scan")
        second = client.post("/api/duplicates/scan")

    assert first.status_code == 200
    assert second.status_code == 200
    assert first.json()["relationships_created"] == 1
    assert second.json()["relationships_created"] == 0
    assert second.json()["relationships_reused"] == 1
    db = get_triage_session()
    try:
        assert db.query(DocumentRelationship).count() == 1
    finally:
        db.close()


def test_tracked_scan_persists_completed_status(client):
    result = {
        "documents_examined": 12,
        "relationships_created": 2,
        "relationships_reused": 1,
        "triage_items_created": 3,
        "conflicts": 0,
        "failures": 0,
        "errors": [],
        "relationship_ids": [],
    }
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates._discover_scan_documents",
            new=AsyncMock(
                return_value=(
                    [],
                    {
                        "documents_discovered": 0,
                        "scope": {
                            "kind": "action_queue",
                            "description": "Action Queue tags: Inbox",
                        },
                    },
                )
            ),
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.scan_all_duplicates",
            return_value=result,
        ),
    ):
        started = client.post("/api/duplicates/scan/runs")

    assert started.status_code == 202
    status = client.get(f"/api/duplicates/scan/runs/{started.json()['run_id']}")
    assert status.status_code == 200
    assert status.json()["status"] == "completed"
    assert status.json()["counts"]["documents_examined"] == 12


def test_tracked_scan_persists_running_progress(client):
    run = create_scan_run()

    update_scan_run(
        run["run_id"],
        status="running",
        counts={"documents_examined": 4, "documents_total": 12},
    )

    stored = get_scan_run(run["run_id"])
    assert stored is not None
    assert stored["status"] == "running"
    assert stored["started_at"] is not None
    assert stored["counts"] == {"documents_examined": 4, "documents_total": 12}


def test_tracked_scan_surfaces_failure(client):
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates._discover_scan_documents",
            new=AsyncMock(
                return_value=(
                    [],
                    {
                        "documents_discovered": 0,
                        "scope": {
                            "kind": "action_queue",
                            "description": "Action Queue tags: Inbox",
                        },
                    },
                )
            ),
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.scan_all_duplicates",
            side_effect=RuntimeError("private connector detail"),
        ),
    ):
        started = client.post("/api/duplicates/scan/runs")

    status = client.get(f"/api/duplicates/scan/runs/{started.json()['run_id']}")
    assert status.json()["status"] == "failed"
    assert status.json()["errors"] == [
        {
            "code": "RuntimeError",
            "message": "The relationship scan could not be completed.",
        }
    ]
    assert "private connector detail" not in str(status.json())


def test_tracked_scan_attaches_to_same_scope_without_starting_second_worker(client):
    from doc_intelligence_hub.api.routers import duplicates as duplicates_router

    active = create_scan_run(scope_key="same-scope", scope_kind="tag")
    duplicates_router._active_scan_run_ids.add(active["run_id"])
    try:
        with patch(
            "doc_intelligence_hub.api.routers.duplicates._scan_scope_key",
            return_value="same-scope",
        ):
            response = client.post(
                "/api/duplicates/scan/runs",
                json={"kind": "tag", "tags": ["Inbox"]},
            )
    finally:
        duplicates_router._active_scan_run_ids.discard(active["run_id"])

    assert response.status_code == 202
    assert response.json()["run_id"] == active["run_id"]
    assert response.json()["attached"] is True


def test_tracked_scan_rejects_different_scope_with_safe_active_scope(client):
    from doc_intelligence_hub.api.routers import duplicates as duplicates_router

    active = create_scan_run(scope_key="active-scope", scope_kind="tag")
    duplicates_router._active_scan_run_ids.add(active["run_id"])
    try:
        response = client.post("/api/duplicates/scan/runs", json={"kind": "all"})
    finally:
        duplicates_router._active_scan_run_ids.discard(active["run_id"])

    assert response.status_code == 409
    assert response.json()["error"] == {
        "code": "relationship_scan_scope_conflict",
        "message": "A historical relationship scan is already in progress for another scope.",
        "run_id": active["run_id"],
        "active_scope": {"kind": "tag"},
    }


def test_tracked_scan_reports_projection_as_partial_success(client):
    result = {
        "documents_examined": 12,
        "relationships_created": 2,
        "relationships_reused": 0,
        "triage_items_created": 0,
        "conflicts": 0,
        "failures": 0,
        "errors": [],
        "relationship_ids": ["rel-1"],
    }
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates._discover_scan_documents",
            new=AsyncMock(
                return_value=(
                    [],
                    {
                        "documents_discovered": 12,
                        "scope": {
                            "kind": "action_queue",
                            "description": "Action Queue tags: Inbox",
                        },
                    },
                )
            ),
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.scan_all_duplicates",
            return_value=result,
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates._project_automatic_relationships",
            new=AsyncMock(
                return_value={
                    "synced": False,
                    "status": "failed",
                    "error_code": "paperless_document_update_failed",
                    "error": "One or more Paperless documents could not be updated.",
                }
            ),
        ),
    ):
        started = client.post("/api/duplicates/scan/runs")

    status = client.get(f"/api/duplicates/scan/runs/{started.json()['run_id']}").json()
    assert status["status"] == "completed"
    assert status["counts"]["failures"] == 0
    assert status["errors"] == []
    assert status["projection"] == {
        "status": "failed",
        "error_code": "paperless_document_update_failed",
        "message": "One or more Paperless documents could not be updated.",
    }


def test_duplicate_review_related_resolution_applies_notice_priority(client):
    pair = create_duplicate_pair(
        doc_a_id=10,
        doc_b_id=20,
        similarity_score=0.9,
        breakdown={"invoice_number": 1.0},
    )
    metadata = {
        10: {"title": "Original Bill"},
        20: {"title": "Second Notice - Past Due"},
    }
    with (
        patch(
            "doc_intelligence_hub.api.routers.duplicates.get_document_metadata",
            side_effect=lambda document_id: metadata[document_id],
        ),
        patch(
            "doc_intelligence_hub.api.routers.duplicates.project_relationships_to_paperless",
            new=AsyncMock(return_value={"synced": True, "documents": [10, 20], "error": None}),
        ),
    ):
        response = client.post(
            f"/api/duplicates/{pair['id']}/resolve",
            json={
                "resolution": "related",
                "primary_doc_id": 20,
                "relationship_type": "follows",
            },
        )

    assert response.status_code == 200
    body = response.json()
    assert body["duplicate"]["status"] == "not_duplicate"
    assert body["relationship"]["priority_adjustment"] == 18
    assert body["relationship"]["reason_codes"] == ["duplicate_review", "past_due"]
    assert body["relationship"]["priority_explanation"] == "Priority +18: past due"


def test_graph_projects_only_durable_owl_relationship_identities(client):
    db = get_action_queue_session()
    try:
        obligation = Obligation(
            id="obligation-graph",
            identity_key="provider:account:invoice",
            authoritative_document_id=20,
            relationship_explanation="Second notice follows the original statement.",
            relationship_rules=["second_notice"],
        )
        action = Action(
            document_id=20,
            document_title="Second notice",
            action_type="PAY",
            title="Pay utility balance",
            status="pending",
            obligation_id=obligation.id,
        )
        db.add_all([obligation, action])
        db.flush()
        obligation.primary_action_id = action.id
        db.add_all(
            [
                ObligationDocument(
                    obligation_id=obligation.id,
                    document_id=10,
                    role="invoice",
                    title="Utility statement",
                    source="relationship",
                ),
                ObligationDocument(
                    obligation_id=obligation.id,
                    document_id=20,
                    role="reminder",
                    title="Second notice",
                    source="relationship",
                ),
            ]
        )
        evidence = PaymentEvidence(
            id="evidence-graph",
            source_system="tyrion_bill_match",
            connector_ref="opaque-connector",
            evidence_ref="opaque-evidence",
            kind="posted_transaction",
            amount_minor=12500,
            currency="USD",
            source_state="posted",
            match_state="matched",
            payment_status="paid",
            reason_codes=["amount_exact"],
            source_generation="generation-1",
            source_as_of=datetime(2026, 10, 10, 12, tzinfo=UTC),
            payload_digest="digest",
        )
        db.add(evidence)
        db.add(
            ObligationPaymentEdge(
                id="payment-edge-graph",
                obligation_id=obligation.id,
                evidence_id=evidence.id,
                state="active",
                reason_codes=["amount_exact"],
            )
        )
        db.commit()
        action_id = action.id
    finally:
        db.close()

    triage_db = get_triage_session()
    try:
        triage_db.add(
            DocumentRelationship(
                id="relationship-graph",
                source_document_id=20,
                target_document_id=10,
                relationship_type="follows",
                provenance="automatic",
                reason_codes_json='["second_notice"]',
            )
        )
        triage_db.commit()
    finally:
        triage_db.close()

    response = client.get(f"/api/relationships/graph?action_id={action_id}")

    assert response.status_code == 200
    body = response.json()
    assert body["contract_version"] == "1.0"
    assert body["scope"] == {
        "action_id": action_id,
        "obligation_id": "obligation-graph",
    }
    assert {node["id"] for node in body["nodes"]} == {
        "obligation:obligation-graph",
        f"action:{action_id}",
        "document:10",
        "document:20",
        "payment-evidence:evidence-graph",
    }
    assert "document-relationship:relationship-graph" in {edge["id"] for edge in body["edges"]}
    payment_node = next(
        node for node in body["nodes"] if node["id"] == "payment-evidence:evidence-graph"
    )
    assert payment_node["metadata"]["source_system"] == "tyrion_bill_match"
    assert "evidence_ref" not in payment_node["metadata"]
    assert body["warnings"] == [
        {
            "code": "mission_control_task_identity_unavailable",
            "message": (
                "Mission Control task nodes are omitted: OWL exports actions but does not "
                "receive a durable Mission Control task identity."
            ),
        },
        {
            "code": "tyrion_source_record_identity_private",
            "message": (
                "Tyrion source-record nodes are omitted: the graph uses OWL's durable, "
                "privacy-bounded payment-evidence identity instead of upstream references."
            ),
        },
    ]


def test_graph_returns_404_for_unknown_action(client):
    response = client.get("/api/relationships/graph?action_id=999999")

    assert response.status_code == 404


def _pay_action(**overrides):
    values = {
        "document_id": 10,
        "document_title": "Utility bill",
        "action_type": "PAY",
        "title": "Pay utility",
        "status": "pending",
        "amount": 80.0,
        "version": 1,
        "action_ready": True,
        "review_state": "ready",
        "is_primary": True,
    }
    return Action(**{**values, **overrides})


@pytest.fixture
def unclassified_proof(mock_paperless):
    documents = {
        10: {"id": 10, "title": "Utility bill", "document_type": 1},
        20: {"id": 20, "title": "Bank screenshot", "document_type": None},
        21: {"id": 21, "title": "Second screenshot", "document_type": None},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    mock_paperless.get_document_content.return_value = ""
    mock_paperless.fetch_all_metadata.return_value = ({}, {}, {1: "Bill"})
    projection = {"synced": True, "status": "synced", "error": None, "error_code": None}
    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.make_paperless_client",
            return_value=mock_paperless,
        ),
        patch(
            "doc_intelligence_hub.api.routers.relationships.project_relationships_to_paperless",
            new=AsyncMock(return_value=projection),
        ),
    ):
        yield documents


def _link(client, proof_id=20, **extra):
    return client.post(
        "/api/relationships/payment-evidence",
        json={
            "left_document_id": 10,
            "right_document_id": proof_id,
            "payment_document_id": proof_id,
            **extra,
        },
    )


def test_payment_actions_are_available_before_a_document_is_linked(client):
    with get_action_queue_session() as db:
        db.add_all(
            [
                _pay_action(title="Eligible payment"),
                _pay_action(
                    title="Unconfirmed proposal",
                    origin="analysis_proposal",
                    action_confirmed=False,
                    human_reviewed=True,
                ),
                _pay_action(
                    title="Unconfirmed inferred", origin="inferred", action_confirmed=False
                ),
                _pay_action(
                    title="Confirmed proposal", origin="analysis_proposal", action_confirmed=True
                ),
            ]
        )
        db.commit()
    result = client.get("/api/relationships/payment-links/10")
    assert result.status_code == 200
    assert result.json()["links"] == []
    assert {action["title"] for action in result.json()["pay_actions"]} == {
        "Eligible payment",
        "Confirmed proposal",
    }


def test_payment_notice_is_not_counted_until_confirmed_posted(client, unclassified_proof):
    with get_action_queue_session() as db:
        db.add(_pay_action())
        db.commit()

    notice = _link(client, evidence_status="scheduled").json()
    assert (notice["counted"], notice["count_reason"]) == (False, "expected_payment")
    auto = _link(client, existing_relationship_only=True).json()
    assert auto["skipped"] is True
    assert _link(client).status_code == 409
    with get_action_queue_session() as db:
        assert db.query(PaymentEvidence).count() == 0
        assert db.query(ObligationDocument).count() == 0
    links = client.get("/api/relationships/payment-links/10").json()["links"]
    assert [(link["evidence_status"], link["counted"]) for link in links] == [("scheduled", False)]

    posted = _link(client, evidence_status="posted").json()
    assert posted["counted"] is True
    assert posted["relationship"]["id"] == notice["relationship"]["id"]
    assert "payment_notice" not in posted["relationship"]["reason_codes"]
    assert _link(client, evidence_status="pending").status_code == 409

    assert _link(client, 21, confirm_distinct_payment=True).json()["counted"] is True
    links = client.get("/api/relationships/payment-links/10").json()["links"]
    assert sorted((link["payment_document_id"], link["counted"]) for link in links) == [
        (20, True),
        (21, True),
    ]
    with get_action_queue_session() as db:
        action = db.query(Action).one()
        assert (action.status, action.amount) == ("pending", 80.0)
        assert db.query(ObligationPaymentEdge).count() == 2


def test_payment_proof_never_picks_among_actions_or_counts_twice(client, unclassified_proof):
    with get_action_queue_session() as db:
        first = _pay_action()
        second = _pay_action(title="Pay second balance", is_primary=False)
        db.add_all([first, second])
        db.commit()
        first_id, second_id = first.id, second.id

    ambiguous = _link(client).json()
    assert (ambiguous["counted"], ambiguous["count_reason"]) == (False, "multiple_payment_actions")
    assert [item["id"] for item in ambiguous["pay_actions"]] == [first_id, second_id]
    assert ambiguous["completion_offer"] is None
    with get_action_queue_session() as db:
        assert db.query(PaymentEvidence).count() == 0
    assert _link(client, action_id=9999).status_code == 409

    chosen = _link(client, action_id=second_id).json()
    assert chosen["counted"] is True
    assert chosen["completion_offer"]["action_id"] == second_id
    again = _link(client, action_id=first_id).json()
    assert (again["counted"], again["count_reason"]) == (False, "already_counted_elsewhere")
    with get_action_queue_session() as db:
        assert db.query(ObligationPaymentEdge).filter_by(state="active").count() == 1


def _edge_amounts():
    with get_action_queue_session() as db:
        return sorted(
            edge.allocated_amount_minor
            for edge in db.query(ObligationPaymentEdge).filter_by(state="active")
        )


def test_second_proof_needs_distinct_payment_confirmation(
    client, mock_paperless, unclassified_proof
):
    mock_paperless.get_document_content.side_effect = lambda document_id: {
        20: "Total $30.00",
        21: "Total $50.00",
    }.get(document_id, "")
    with get_action_queue_session() as db:
        db.add(_pay_action())
        db.commit()

    assert _link(client).json()["counted"] is True
    assert _link(client, 21, evidence_status="pending").status_code == 200

    rejected = _link(client, 21, evidence_status="posted")
    assert rejected.status_code == 409
    assert "distinct_payment_confirmation_required" in rejected.text
    assert _edge_amounts() == [3000]
    links = client.get("/api/relationships/payment-links/10").json()["links"]
    assert {link["payment_document_id"]: link["evidence_status"] for link in links} == {
        20: "posted",
        21: "pending",
    }

    confirmed = _link(client, 21, evidence_status="posted", confirm_distinct_payment=True)
    assert confirmed.json()["counted"] is True
    assert _edge_amounts() == [3000, 5000]
    for proof_id in (20, 21):
        retry = _link(client, proof_id).json()
        assert (retry["counted"], retry["created"]) == (True, False)
    assert _edge_amounts() == [3000, 5000]


def test_payment_link_preserves_other_links_between_the_pair(client, unclassified_proof):
    with get_action_queue_session() as db:
        db.add(_pay_action())
        db.commit()
    originals = [
        create_document_relationship(
            source_document_id=10,
            target_document_id=20,
            relationship_type=relationship_type,
            provenance="user",
            reason_codes=["mine"],
            project_to_paperless=False,
        )[0]
        for relationship_type in ("supports", "same_sequence")
    ]

    linked = _link(client).json()

    assert linked["counted"] is True
    assert linked["relationship"]["source_document_id"] == 20
    for original in originals:
        assert get_document_relationship(original["id"]) == {
            **original,
            "paperless_synced": get_document_relationship(original["id"])["paperless_synced"],
        }


def test_receipt_after_counted_transaction_needs_confirmation(client, unclassified_proof):
    with get_action_queue_session() as db:
        action = _pay_action()
        db.add(action)
        db.flush()
        obligation = ensure_obligation(db, action)
        transaction = PaymentEvidence(
            source_system="tyrion_bill_match",
            connector_ref="tyrion",
            evidence_ref="match-1",
            transaction_ref="transaction-1",
            kind="transaction",
            amount_minor=8000,
            source_state="current",
            match_state="matched",
            payment_status="paid",
            source_generation="1",
            source_as_of=datetime.now(UTC),
            payload_digest="digest",
        )
        db.add(transaction)
        db.flush()
        db.add(
            ObligationPaymentEdge(
                obligation_id=obligation.id,
                evidence_id=transaction.id,
                state="active",
                provenance="user",
                manual_precedence=True,
            )
        )
        db.commit()

    rejected = _link(client)
    assert rejected.status_code == 409
    assert "distinct_payment_confirmation_required" in rejected.text
    assert client.get("/api/relationships/payment-links/10").json()["links"] == []
    with get_action_queue_session() as db:
        assert db.query(ObligationPaymentEdge).count() == 1

    for extra in ({"confirm_distinct_payment": True}, {}):
        response = _link(client, **extra)
        assert response.json()["counted"] is True
    with get_action_queue_session() as db:
        assert db.query(ObligationPaymentEdge).filter_by(state="active").count() == 2


def test_concurrent_first_proofs_cannot_both_pass_the_guard(client, unclassified_proof):
    with get_action_queue_session() as db:
        db.add(_pay_action())
        db.commit()

    def slow_check(*args):
        proofs = other_payment_proofs(*args)
        time.sleep(0.5)
        return proofs

    with (
        patch(
            "doc_intelligence_hub.api.routers.relationships.other_payment_proofs",
            side_effect=slow_check,
        ),
        ThreadPoolExecutor(2) as pool,
    ):
        statuses = sorted(
            response.status_code
            for response in pool.map(
                lambda proof_id: _link(TestClient(client.app), proof_id), (20, 21)
            )
        )

    assert statuses == [200, 409]
