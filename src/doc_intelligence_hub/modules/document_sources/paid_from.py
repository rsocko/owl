"""Suggest a series Paid From account from payments the operator already recorded."""

from collections.abc import Sequence

from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    DocumentPaymentEvidenceLink,
    ObligationPaymentEdge,
    PaymentEvidence,
)


def _normalized(value: str) -> str:
    return " ".join(value.split()).casefold()


def _recorded_posted_payments(db: Session, document_ids: list[int]):
    """Yield (transaction_ref, document_id, date, account_name, last_four)."""
    for offset in range(0, len(document_ids), 500):
        batch = document_ids[offset : offset + 500]
        actions = (
            db.query(Action)
            .filter(
                Action.document_id.in_(batch),
                Action.obligation_id.isnot(None),
                Action.superseded_by_action_id.is_(None),
                Action.status != "not_an_action",
            )
            .order_by(Action.id)
            .all()
        )
        obligations = {
            action.obligation_id: action.document_id
            for action in actions
            if (action.action_type or "").upper() == "PAY"
        }
        if obligations:
            rows = (
                db.query(ObligationPaymentEdge, PaymentEvidence)
                .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                .filter(
                    ObligationPaymentEdge.obligation_id.in_(obligations),
                    ObligationPaymentEdge.state == "active",
                    ObligationPaymentEdge.manual_precedence.is_(True),
                    ObligationPaymentEdge.removed_at.is_(None),
                    PaymentEvidence.active.is_(True),
                    PaymentEvidence.payment_status == "paid",
                    PaymentEvidence.transaction_ref.isnot(None),
                )
                .order_by(ObligationPaymentEdge.id)
                .all()
            )
            for edge, evidence in rows:
                yield (
                    evidence.transaction_ref,
                    obligations[edge.obligation_id],
                    evidence.evidence_date.isoformat() if evidence.evidence_date else None,
                    evidence.account_display_name,
                    evidence.account_last_four,
                )

        links = (
            db.query(DocumentPaymentEvidenceLink)
            .filter(
                DocumentPaymentEvidenceLink.document_id.in_(batch),
                DocumentPaymentEvidenceLink.state == "confirmed",
            )
            .order_by(DocumentPaymentEvidenceLink.id)
            .all()
        )
        for link in links:
            candidate = link.candidate or {}
            if candidate.get("transactionState") != "posted":
                continue
            yield (
                link.transaction_ref,
                link.document_id,
                candidate.get("transactionDate"),
                candidate.get("accountDisplayName"),
                candidate.get("accountLastFour"),
            )


def suggest_paid_from(db: Session, document_ids: list[int], signals: Sequence) -> dict:
    """Group recorded posted transactions by account without changing any state.

    Payment records carry only an account name and masked suffix, so an account ID is
    returned only when those details identify exactly one signal and it is active.
    """
    transactions: dict[str, dict] = {}
    for ref, document_id, date, name, last_four in _recorded_posted_payments(db, document_ids):
        item = transactions.setdefault(
            ref, {"date": date, "documents": set(), "name": None, "last_four": None}
        )
        item["documents"].add(document_id)
        item["date"] = item["date"] or date
        # The same transaction can be recorded twice; keep the most complete details.
        if name and (not item["name"] or (last_four and not item["last_four"])):
            item["name"], item["last_four"] = name, last_four

    groups: dict[tuple[str, str | None], dict] = {}
    unidentified = 0
    for item in transactions.values():
        if not item["name"]:
            unidentified += 1
            continue
        group = groups.setdefault(
            (_normalized(item["name"]), item["last_four"]),
            {
                "account_display_name": item["name"],
                "account_last_four": item["last_four"],
                "transactions": [],
            },
        )
        group["transactions"].append(
            {"transaction_date": item["date"], "document_ids": sorted(item["documents"])}
        )

    accounts = [item for item in signals if item.kind == "accountStatementCandidate"]
    for (name, last_four), group in groups.items():
        matches = [
            account
            for account in accounts
            if last_four
            and account.account_last_four == last_four
            and account.account_name
            and _normalized(account.account_name) == name
        ]
        group["account_id"] = matches[0].id if len(matches) == 1 and matches[0].active else None
        group["transactions"].sort(key=lambda row: row["transaction_date"] or "", reverse=True)

    return {
        "accounts": sorted(
            groups.values(),
            key=lambda group: (
                len(group["transactions"]),
                group["transactions"][0]["transaction_date"] or "",
            ),
            reverse=True,
        ),
        "unidentified_count": unidentified,
    }
