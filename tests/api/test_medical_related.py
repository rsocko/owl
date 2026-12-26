from datetime import datetime
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import pytest

from doc_intelligence_hub.api.routers import intake_review
from doc_intelligence_hub.modules.action_queue.database import (
    DocumentPaymentEvidenceLink,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentEvidence,
)
from doc_intelligence_hub.modules.action_queue.database import get_session as action_session
from doc_intelligence_hub.modules.analysis.context_builder import build_context
from doc_intelligence_hub.modules.analysis.models import (
    RuleConfig,
    RuleTier,
    RuleTrigger,
    TriggerType,
)
from doc_intelligence_hub.modules.eob_matching.database import BillRecord, EOBRecord, MatchRecord
from doc_intelligence_hub.modules.eob_matching.database import get_session as eob_session
from doc_intelligence_hub.modules.eob_matching.related_candidates import load_medical_records
from doc_intelligence_hub.modules.triage.database import DocumentRelationship
from doc_intelligence_hub.modules.triage.database import get_session as triage_session


def test_medical_record_lookup_preserves_roles(app):
    with eob_session() as session:
        session.add_all(
            [
                EOBRecord(document_id=42, provider_name="EOB provider"),
                BillRecord(document_id=42, provider_name="Bill provider"),
            ]
        )
        session.commit()
    records = load_medical_records({42})
    assert records[(42, "eob")]["provider_name"] == "EOB provider"
    assert records[(42, "bill")]["provider_name"] == "Bill provider"


@pytest.mark.parametrize("current_is_eob", [True, False])
@pytest.mark.parametrize("records_available", [True, False])
def test_related_discovers_medical_documents_across_correspondents(
    client, mock_paperless, current_is_eob, records_available, monkeypatch
):
    monkeypatch.setattr(intake_review, "_taxonomy_cache", None)
    mock_paperless.list_document_types.return_value = [
        {"id": 1, "name": "EOB"},
        {"id": 2, "name": "Statement"},
        {"id": 3, "name": "Letter"},
    ]
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Date of Service"},
        {"id": 11, "name": "Date of Service End"},
        {"id": 12, "name": "Patient Responsibility"},
        {"id": 13, "name": "Amount"},
    ]
    eob = {
        "id": 42 if current_is_eob else 77,
        "title": "EOB",
        "document_type": 1,
        "correspondent": 1,
        "tags": [],
        "created": "2025-02-01",
        "custom_fields": [
            {"field": 10, "value": "2025-01-01"},
            {"field": 11, "value": "2025-01-31"},
            {"field": 12, "value": "100"},
        ],
    }
    bill = {
        "id": 77 if current_is_eob else 42,
        "title": "Statement",
        "document_type": 2,
        "correspondent": 2,
        "tags": [],
        "created": "2025-02-05",
        "custom_fields": [
            {"field": 10, "value": "2025-01-15"},
            {"field": 13, "value": "100"},
        ],
    }
    current, other = (eob, bill) if current_is_eob else (bill, eob)
    unrelated = {"id": 78, "title": "Letter", "document_type": 3, "correspondent": 2}
    mock_paperless.get_document.return_value = current

    async def documents(**kwargs):
        return [other, unrelated] if kwargs.get("document_type") else [current]

    mock_paperless.list_documents.side_effect = documents
    source_db = MagicMock()
    source_db.list_sources.return_value = [
        SimpleNamespace(correspondent_id=1, category="Insurance"),
        SimpleNamespace(correspondent_id=2, category="Medical"),
    ]
    with eob_session() as session:
        session.add(EOBRecord(document_id=eob["id"], provider_name="Hospital"))
        session.commit()
    if not records_available:
        monkeypatch.setattr(
            intake_review, "load_medical_records", MagicMock(side_effect=OSError("unavailable"))
        )
    with patch(
        "doc_intelligence_hub.api.routers.document_sources._database", return_value=source_db
    ):
        response = client.get("/api/intake/documents/42/relationship-candidates?stage=quick")

    assert response.status_code == 200
    assert response.json()["medical_records_unavailable"] is not records_available
    assert {item["document"]["id"] for item in response.json()["candidates"]} == {77}
    candidate = response.json()["candidates"][0]
    assert candidate["document"]["id"] == 77
    assert candidate["medical_match"]["breakdown"]["date"] == 100
    assert candidate["medical_match"]["breakdown"]["amount"] == 100
    assert candidate["medical_match"]["breakdown"]["provider"] is None
    assert candidate["recommendation"]["relationship_type"] == "supports"
    assert candidate["recommendation"]["source_document_id"] == eob["id"]
    assert candidate["recommendation"]["auto_create"] is False
    with triage_session() as session:
        assert session.query(DocumentRelationship).count() == 0


@pytest.mark.asyncio
async def test_shared_analysis_context_retains_source_and_review_state(app):
    with eob_session() as session:
        session.add(
            MatchRecord(
                eob_document_id=42,
                bill_document_id=77,
                score=40,
                confidence="LOW",
                status="candidate",
                user_status="unreviewed",
            )
        )
        session.commit()
    with triage_session() as session:
        session.add(
            DocumentRelationship(
                source_document_id=42,
                target_document_id=78,
                relationship_type="supports",
                provenance="user",
            )
        )
        session.commit()
    with action_session() as session:
        session.add(
            DocumentPaymentEvidenceLink(
                document_id=42,
                transaction_ref="private",
                state="rejected",
                candidate={},
            )
        )
        session.commit()
    rule = RuleConfig(
        id="test",
        name="Test",
        tier=RuleTier.BASIC,
        trigger=RuleTrigger(type=TriggerType.MANUAL),
        context=["related_matches", "related_evidence"],
    )
    context = await build_context(rule, document_id=42)
    assert context.unavailable_evidence_sources == []
    assert context.related_matches[0]["status"] == "candidate"
    assert {item["source"] for item in context.related_evidence} == {
        "eob_matching",
        "document_relationship",
        "document_payment",
    }
    payment = next(
        item for item in context.related_evidence if item["source"] == "document_payment"
    )
    assert payment["status"] == "rejected"
    assert "transaction_ref" not in payment


@pytest.mark.asyncio
async def test_shared_payment_evidence_includes_active_obligation_document_links(app):
    with action_session() as session:
        session.add_all(
            [
                ObligationDocument(obligation_id="included", document_id=42, excluded=False),
                ObligationDocument(obligation_id="excluded", document_id=42, excluded=True),
                PaymentEvidence(
                    id="evidence",
                    source_system="test",
                    connector_ref="connector",
                    evidence_ref="private",
                    kind="payment",
                    source_state="active",
                    match_state="matched",
                    payment_status="paid",
                    source_generation="1",
                    source_as_of=datetime(2025, 1, 1),
                    payload_digest="digest",
                ),
                ObligationPaymentEdge(
                    id="included-edge", obligation_id="included", evidence_id="evidence"
                ),
                ObligationPaymentEdge(
                    id="excluded-edge", obligation_id="excluded", evidence_id="evidence"
                ),
            ]
        )
        session.commit()
    rule = RuleConfig(
        id="test",
        name="Test",
        tier=RuleTier.BASIC,
        trigger=RuleTrigger(type=TriggerType.MANUAL),
        context=["related_evidence"],
    )
    context = await build_context(rule, document_id=42)
    edges = [item for item in context.related_evidence if item["source"] == "obligation_payment"]
    assert len(edges) == 1
    assert edges[0]["id"] == "included-edge"
    assert edges[0]["match_state"] == "matched"
    assert "evidence_ref" not in edges[0]


@pytest.mark.asyncio
async def test_shared_evidence_reports_unavailable_sources(app):
    from doc_intelligence_hub.modules.analysis.related_evidence import get_related_evidence

    with patch(
        "doc_intelligence_hub.modules.analysis.related_evidence._medical_matches",
        side_effect=OSError("unavailable"),
    ):
        _, unavailable = get_related_evidence(42)
    assert unavailable == ["eob_matching"]
