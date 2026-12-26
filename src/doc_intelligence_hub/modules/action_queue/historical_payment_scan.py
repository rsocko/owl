"""Bounded Paperless discovery for explicit historical payment searches."""

from __future__ import annotations

from datetime import date
from decimal import Decimal, InvalidOperation
from typing import Any

from sqlalchemy import func, or_, select
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.triage.relationship_discovery import normalize_paperless_document
from doc_intelligence_hub.modules.triage.relationships import classify_document_role

from .database import Action, DocumentPaymentCheck, ObligationDocument

HISTORICAL_PAGE_SIZE = 100


def has_open_payment(db: Session, document_id: int) -> bool:
    relevant_obligations = select(ObligationDocument.obligation_id).where(
        ObligationDocument.document_id == document_id,
        ObligationDocument.excluded.is_(False),
    )
    return bool(
        db.query(Action.id)
        .filter(
            func.upper(Action.action_type) == "PAY",
            Action.status.in_(("pending", "acknowledged", "snoozed")),
            Action.superseded_by_action_id.is_(None),
            or_(Action.document_id == document_id, Action.obligation_id.in_(relevant_obligations)),
        )
        .first()
    )


async def discover_historical_payments(
    client: Any,
    db: Session,
    *,
    created_after: date,
    created_before: date,
    currency: str,
    after_id: int | None,
) -> dict:
    documents = await client.list_documents(
        created_after=created_after.isoformat(),
        created_before=created_before.isoformat(),
        id_after=after_id + 1 if after_id is not None else None,
        ordering="id",
        limit=HISTORICAL_PAGE_SIZE + 1,
    )
    has_more = len(documents) > HISTORICAL_PAGE_SIZE
    documents = documents[:HISTORICAL_PAGE_SIZE]
    ids = [row["id"] for row in documents if isinstance(row.get("id"), int)]
    relevant_obligations = select(ObligationDocument.obligation_id).where(
        ObligationDocument.document_id.in_(ids),
        ObligationDocument.excluded.is_(False),
    )
    open_actions = (
        db.query(Action)
        .filter(
            func.upper(Action.action_type) == "PAY",
            Action.status.in_(("pending", "acknowledged", "snoozed")),
            Action.superseded_by_action_id.is_(None),
            or_(Action.document_id.in_(ids), Action.obligation_id.in_(relevant_obligations)),
        )
        .all()
    )
    open_document_ids = {action.document_id for action in open_actions}
    obligation_ids = {action.obligation_id for action in open_actions if action.obligation_id}
    open_document_ids.update(
        row.document_id
        for row in (
            db.query(ObligationDocument)
            .filter(
                ObligationDocument.obligation_id.in_(obligation_ids),
                ObligationDocument.document_id.in_(ids),
                ObligationDocument.excluded.is_(False),
            )
            .all()
        )
    )
    checks = {
        row.document_id: row
        for row in db.query(DocumentPaymentCheck)
        .filter(DocumentPaymentCheck.document_id.in_(ids))
        .all()
    }
    correspondents, _, document_types = await client.fetch_all_metadata()
    fields = await client.list_custom_fields()
    field_names = {
        item["id"]: item["name"]
        for item in fields
        if isinstance(item, dict)
        and isinstance(item.get("id"), int)
        and isinstance(item.get("name"), str)
    }
    candidates = []
    skipped = {"open_payment": 0, "checking": 0, "previous_check": 0, "insufficient_metadata": 0}
    for document in documents:
        normalized = normalize_paperless_document(
            document,
            correspondents=correspondents,
            document_types=document_types,
            field_names=field_names,
        )
        if normalized is None:
            skipped["insufficient_metadata"] += 1
            continue
        document_id = normalized["document_id"]
        if document_id in open_document_ids:
            skipped["open_payment"] += 1
            continue
        check = checks.get(document_id)
        if check and check.status == "checking":
            skipped["checking"] += 1
            continue
        if check and (check.status == "completed" or check.response_payload):
            skipped["previous_check"] += 1
            continue
        payee = normalized.get("correspondent")
        modified = document.get("modified")
        try:
            amount = Decimal(str(normalized.get("amount")))
            amount_minor = amount * 100
            bill_date = date.fromisoformat(str(normalized.get("document_date"))[:10])
            if (
                not amount.is_finite()
                or amount_minor != amount_minor.to_integral_value()
                or not 1 <= amount_minor <= 100_000_000_000
            ):
                raise ValueError("invalid amount")
        except (InvalidOperation, ValueError, TypeError):
            skipped["insufficient_metadata"] += 1
            continue
        if (
            classify_document_role(normalized) not in {"invoice", "receipt"}
            or not isinstance(payee, str)
            or not payee.strip()
            or len(payee.strip()) > 120
            or not isinstance(modified, str)
            or not modified
        ):
            skipped["insufficient_metadata"] += 1
            continue
        candidates.append(
            {
                "document_id": document_id,
                "title": normalized.get("title"),
                "document_modified": modified,
                "criteria": {
                    "payee": payee.strip(),
                    "amount_minor": int(amount_minor),
                    "currency": currency,
                    "bill_date": bill_date.isoformat(),
                },
            }
        )
    return {
        "candidates": candidates,
        "examined_count": len(documents),
        "skipped": skipped,
        "has_more": has_more,
        "next_after_id": ids[-1] if has_more and ids else None,
    }
