"""Read relationship evidence for analysis without changing its source records."""

from __future__ import annotations

import logging
from typing import Any

logger = logging.getLogger(__name__)


def _medical_matches(document_id: int) -> list[dict[str, Any]]:
    from doc_intelligence_hub.modules.eob_matching.database import MatchRecord, get_session, init_db

    init_db()
    with get_session() as session:
        rows = (
            session.query(MatchRecord)
            .filter(
                (MatchRecord.eob_document_id == document_id)
                | (MatchRecord.bill_document_id == document_id)
            )
            .order_by(MatchRecord.id.desc())
            .all()
        )
        return [
            {
                "source": "eob_matching",
                "id": row.id,
                "eob_document_id": row.eob_document_id,
                "bill_document_id": row.bill_document_id,
                "score": row.score,
                "confidence": row.confidence,
                "status": row.status,
                "user_status": row.user_status,
                "run_id": row.run_id,
            }
            for row in rows
        ]


def _document_relationships(document_id: int) -> list[dict[str, Any]]:
    from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

    return [
        {
            "source": "document_relationship",
            **item,
            "status": "removed" if item["removed_at"] else "active",
        }
        for item in list_document_relationships(document_id, include_removed=True)
    ]


def _payment_evidence(document_id: int) -> list[dict[str, Any]]:
    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        DocumentPaymentEvidenceLink,
        ObligationDocument,
        ObligationPaymentEdge,
        PaymentEvidence,
        get_session,
    )

    with get_session() as session:
        obligations = session.query(Action.obligation_id).filter(
            Action.document_id == document_id, Action.obligation_id.isnot(None)
        )
        document_obligations = session.query(ObligationDocument.obligation_id).filter(
            ObligationDocument.document_id == document_id, ObligationDocument.excluded.is_(False)
        )
        edges = (
            session.query(ObligationPaymentEdge, PaymentEvidence)
            .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
            .filter(
                ObligationPaymentEdge.obligation_id.in_(obligations)
                | ObligationPaymentEdge.obligation_id.in_(document_obligations)
            )
            .all()
        )
        standalone = (
            session.query(DocumentPaymentEvidenceLink)
            .filter(DocumentPaymentEvidenceLink.document_id == document_id)
            .all()
        )
        return [
            {
                "source": "obligation_payment",
                "id": edge.id,
                "status": edge.state,
                "provenance": edge.provenance,
                "amount_minor": evidence.amount_minor,
                "currency": evidence.currency,
                "payment_status": evidence.payment_status,
                "match_state": evidence.match_state,
                "source_state": evidence.source_state,
                "active": evidence.active,
            }
            for edge, evidence in edges
        ] + [
            {
                "source": "document_payment",
                "id": link.id,
                "status": link.state,
                "provenance": "user",
            }
            for link in standalone
        ]


def get_related_evidence(document_id: int) -> tuple[list[dict[str, Any]], list[str]]:
    """Return source-tagged evidence and explicit names of unavailable sources."""
    evidence: list[dict[str, Any]] = []
    unavailable: list[str] = []
    for name, reader in (
        ("eob_matching", _medical_matches),
        ("document_relationship", _document_relationships),
        ("payment_evidence", _payment_evidence),
    ):
        try:
            evidence.extend(reader(document_id))
        except Exception:
            logger.exception("Could not read %s evidence for document %s", name, document_id)
            unavailable.append(name)
    return evidence, unavailable
