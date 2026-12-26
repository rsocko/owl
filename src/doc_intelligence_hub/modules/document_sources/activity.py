"""Read-only activity derived from documents currently owned by a correspondent."""

from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentCheck,
    DocumentPaymentEvidenceLink,
    ObligationPaymentEdge,
    PaymentEvidence,
    PaymentTagEvidence,
)


def source_activity(db: Session, document_ids: set[int]) -> dict:
    latest: dict[str, dict | None] = {
        "action": None,
        "completed_action": None,
        "possible_payment": None,
        "recorded_payment": None,
        "paid_tag": None,
    }

    def consider(kind: str, item: dict) -> None:
        current = latest[kind]
        if current is None or (item["observed_at"] or "", item["sort_id"]) > (
            current["observed_at"] or "",
            current["sort_id"],
        ):
            latest[kind] = item

    ids = sorted(document_ids)
    for offset in range(0, len(ids), 500):
        batch = ids[offset : offset + 500]
        actions = (
            db.query(Action)
            .filter(
                Action.document_id.in_(batch),
                Action.superseded_by_action_id.is_(None),
                Action.status != "not_an_action",
                Action.action_ready.is_(True),
            )
            .order_by(Action.id)
            .all()
        )
        obligation_actions = {}
        for action in actions:
            if action.obligation_id and (action.action_type or "").upper() == "PAY":
                obligation_actions.setdefault(action.obligation_id, action)
            observed = action.updated_at
            item = {
                "action_id": action.id,
                "document_id": action.document_id,
                "title": action.title,
                "action_type": action.action_type,
                "status": action.status,
                "observed_at": observed.isoformat() if observed else None,
                "sort_id": str(action.id),
            }
            consider("action", item)
            if action.status == "completed" and action.completed_at:
                consider(
                    "completed_action", {**item, "observed_at": action.completed_at.isoformat()}
                )

        if obligation_actions:
            rows = (
                db.query(ObligationPaymentEdge, PaymentEvidence)
                .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                .filter(
                    ObligationPaymentEdge.obligation_id.in_(obligation_actions),
                    ObligationPaymentEdge.state.in_(("active", "proposed")),
                    ObligationPaymentEdge.removed_at.is_(None),
                    PaymentEvidence.active.is_(True),
                    PaymentEvidence.source_system == "tyrion_bill_match",
                    PaymentEvidence.match_state.in_(("matched", "ambiguous")),
                    PaymentEvidence.transaction_ref.isnot(None),
                )
                .all()
            )
            for edge, evidence in rows:
                action = obligation_actions[edge.obligation_id]
                recorded = edge.state == "active" and edge.manual_precedence
                observed = edge.updated_at if recorded else evidence.source_as_of
                consider(
                    "recorded_payment" if recorded else "possible_payment",
                    {
                        "action_id": action.id,
                        "document_id": action.document_id,
                        "status": evidence.payment_status,
                        "transaction_date": evidence.evidence_date.isoformat()
                        if evidence.evidence_date
                        else None,
                        "observed_at": observed.isoformat() if observed else None,
                        "source": "action_payment_check",
                        "sort_id": str(edge.id),
                    },
                )

        links = (
            db.query(DocumentPaymentEvidenceLink)
            .filter(DocumentPaymentEvidenceLink.document_id.in_(batch))
            .all()
        )
        link_by_key = {(link.document_id, link.transaction_ref): link for link in links}
        for link in links:
            if link.state != "confirmed":
                continue
            candidate = link.candidate
            consider(
                "recorded_payment",
                {
                    "action_id": None,
                    "document_id": link.document_id,
                    "status": candidate.get("transactionState"),
                    "transaction_date": candidate.get("transactionDate"),
                    "observed_at": link.updated_at.isoformat() if link.updated_at else None,
                    "source": "document_payment_check",
                    "sort_id": str(link.id),
                },
            )
        checks = (
            db.query(DocumentPaymentCheck)
            .filter(
                DocumentPaymentCheck.document_id.in_(batch),
                DocumentPaymentCheck.status == "completed",
            )
            .all()
        )
        for check in checks:
            for candidate in (check.response_payload or {}).get("candidates", []):
                link = link_by_key.get((check.document_id, candidate.get("transactionRef")))
                if link and link.state in ("confirmed", "rejected"):
                    continue
                consider(
                    "possible_payment",
                    {
                        "action_id": None,
                        "document_id": check.document_id,
                        "status": candidate.get("transactionState"),
                        "transaction_date": candidate.get("transactionDate"),
                        "observed_at": check.checked_at.isoformat() if check.checked_at else None,
                        "source": "document_payment_check",
                        "sort_id": str(candidate.get("transactionRef", "")),
                    },
                )

        tags = (
            db.query(PaymentTagEvidence)
            .filter(PaymentTagEvidence.document_id.in_(batch), PaymentTagEvidence.paid.is_(True))
            .all()
        )
        for tag in tags:
            consider(
                "paid_tag",
                {
                    "document_id": tag.document_id,
                    "observed_at": tag.checked_at.isoformat() if tag.checked_at else None,
                    "refresh_failed": bool(tag.refresh_failed),
                    "sort_id": str(tag.document_id),
                },
            )

    for item in latest.values():
        if item is not None:
            del item["sort_id"]
    return latest
