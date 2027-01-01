"""Gather what OWL knows about a document to rank its TYRION candidates.

Everything here only affects ordering, so TYRION lookups are best-effort.
"""

from __future__ import annotations

import asyncio
import logging
import re
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from urllib.parse import quote

import httpx
from sqlalchemy import and_, or_
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.document_sources.paid_from import recorded_posted_payments

from .database import (
    Action,
    DocumentPaymentEvidenceLink,
    MonarchCategoryMapping,
    ObligationPaymentEdge,
    PaymentEvidence,
    TyrionTransactionFact,
)
from .match_policy import normalize_payee

logger = logging.getLogger(__name__)

_FACT_TTL = timedelta(days=7)
_FACT_CONCURRENCY = 5
_FACT_TIMEOUT_SECONDS = 5.0
_MAX_LEARNED_TRANSACTIONS = 25
_BILL_MATCH_SUFFIX = "/bill-matches"
_SOURCE_REF = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]*$")


@dataclass(frozen=True)
class SeriesLink:
    document_ids: tuple[int, ...]
    payee_ref: str | None = None
    payee_name: str | None = None
    category_id: str | None = None


def protected_transaction_refs(db: Session, document_id: int) -> set[str]:
    """Transactions the operator recorded; ranking must never hide them."""
    manual = (
        db.query(PaymentEvidence.transaction_ref)
        .join(ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id)
        .filter(
            ObligationPaymentEdge.state == "active",
            ObligationPaymentEdge.manual_precedence.is_(True),
            PaymentEvidence.transaction_ref.isnot(None),
        )
    )
    links = db.query(DocumentPaymentEvidenceLink.transaction_ref).filter(
        DocumentPaymentEvidenceLink.document_id == document_id,
        DocumentPaymentEvidenceLink.state == "confirmed",
    )
    return {row[0] for row in manual.all()} | {row[0] for row in links.all()}


def mapped_category_ids(db: Session, tag_ids: Iterable[int], type_id: int | None) -> set[str]:
    conditions = [
        and_(
            MonarchCategoryMapping.source_kind == "tag",
            MonarchCategoryMapping.source_id.in_(list(tag_ids)),
        )
    ]
    if type_id is not None:
        conditions.append(
            and_(
                MonarchCategoryMapping.source_kind == "document_type",
                MonarchCategoryMapping.source_id == type_id,
            )
        )
    rows = db.query(MonarchCategoryMapping.category_id).filter(or_(*conditions)).all()
    return {row[0] for row in rows}


def recorded_history(
    db: Session,
    *,
    document_id: int,
    series: list[SeriesLink],
    correspondent: str | None,
) -> tuple[list[str], set[str]]:
    """Return refs and payee names of recorded payments for sibling documents.

    Series membership is preferred; without it, the same correspondent is used.
    """
    document_ids = {item for link in series for item in link.document_ids}
    if not document_ids and correspondent:
        document_ids = {
            row[0]
            for row in db.query(Action.document_id)
            .filter(Action.correspondent == correspondent)
            .all()
        }
    document_ids.discard(document_id)
    if not document_ids:
        return [], set()
    refs: dict[str, str | None] = {}
    for ref, _document, paid_on, _account, _last_four in recorded_posted_payments(
        db, sorted(document_ids)
    ):
        refs[ref] = max(refs.get(ref) or "", paid_on or "")
    recent = sorted(refs, key=lambda ref: refs[ref] or "", reverse=True)
    recent = recent[:_MAX_LEARNED_TRANSACTIONS]
    if not recent:
        return [], set()
    names = {
        normalize_payee(row[0])
        for row in db.query(PaymentEvidence.payee_hint)
        .filter(PaymentEvidence.transaction_ref.in_(recent))
        .all()
        if row[0]
    }
    for link in (
        db.query(DocumentPaymentEvidenceLink)
        .filter(DocumentPaymentEvidenceLink.transaction_ref.in_(recent))
        .all()
    ):
        payee = (link.candidate or {}).get("payee")
        if payee:
            names.add(normalize_payee(payee))
    return recent, names


def gateway_base(bill_matching_url: str) -> str | None:
    url = bill_matching_url.rstrip("/")
    if not url.endswith(_BILL_MATCH_SUFFIX):
        return None
    return url[: -len(_BILL_MATCH_SUFFIX)]


def _client(credentials: dict, transport=None) -> httpx.AsyncClient:
    headers = {"Accept": "application/json"}
    if credentials.get("api_token"):
        headers["Authorization"] = f"Bearer {credentials['api_token']}"
    return httpx.AsyncClient(
        headers=headers,
        verify=credentials.get("verify_ssl", True),
        timeout=_FACT_TIMEOUT_SECONDS,
        transport=transport,
    )


async def fetch_categories(credentials: dict, *, transport=None) -> list[dict]:
    """Return TYRION's Monarch categories; raises ``httpx.HTTPError`` or ``ValueError``."""
    base = gateway_base(credentials.get("url") or "")
    if base is None:
        raise ValueError("tyrion_not_configured")
    async with _client(credentials, transport) as client:
        response = await client.get(f"{base}/categories")
        response.raise_for_status()
    payload = response.json()
    items = payload.get("categories") if isinstance(payload, dict) else None
    if not isinstance(items, list):
        raise ValueError("tyrion_categories_response_invalid")
    return sorted(
        (
            {
                "id": str(item["id"]),
                "name": str(item["name"]),
                "group": str(item.get("group") or ""),
            }
            for item in items
            if isinstance(item, dict)
            and item.get("id")
            and item.get("name")
            and item.get("isActive", True)
        ),
        key=lambda item: (item["group"].casefold(), item["name"].casefold()),
    )


async def transaction_categories(
    db: Session,
    credentials: dict,
    connector_ref: str,
    transaction_refs: Iterable[str],
    *,
    transport=None,
) -> dict[str, str]:
    """Map transaction refs to Monarch category IDs, filling the cache as needed."""
    refs = [ref for ref in dict.fromkeys(transaction_refs) if _SOURCE_REF.match(ref)]
    if not refs:
        return {}
    try:
        cached = {
            fact.transaction_ref: fact
            for fact in db.query(TyrionTransactionFact)
            .filter(
                TyrionTransactionFact.connector_ref == connector_ref,
                TyrionTransactionFact.transaction_ref.in_(refs),
            )
            .all()
        }
        result = {ref: fact.category_id for ref, fact in cached.items() if fact.category_id}
        now = datetime.now(UTC).replace(tzinfo=None)
        stale = [
            ref for ref in refs if ref not in cached or now - cached[ref].fetched_at > _FACT_TTL
        ]
        base = gateway_base(credentials.get("url") or "")
        if not stale or base is None:
            return result

        semaphore = asyncio.Semaphore(_FACT_CONCURRENCY)

        async with _client(credentials, transport) as client:

            async def fetch(ref: str) -> tuple[str, dict | None]:
                async with semaphore:
                    try:
                        response = await client.get(f"{base}/transactions/{quote(ref, safe='')}")
                        response.raise_for_status()
                        transaction = response.json()["transaction"]
                        if transaction["id"] != ref:
                            return ref, None
                        return ref, transaction.get("category") or {}
                    except (httpx.HTTPError, ValueError, KeyError, TypeError):
                        return ref, None

            fetched = await asyncio.gather(*(fetch(ref) for ref in stale))

        for ref, category in fetched:
            if category is None:
                continue
            db.merge(
                TyrionTransactionFact(
                    connector_ref=connector_ref,
                    transaction_ref=ref,
                    category_id=category.get("id"),
                    category_name=category.get("name"),
                    fetched_at=now,
                )
            )
            if category.get("id"):
                result[ref] = category["id"]
            else:
                result.pop(ref, None)
        db.commit()
        return result
    except SQLAlchemyError:
        db.rollback()
        logger.warning("Could not use the TYRION transaction category cache", exc_info=True)
        return {}


def category_names(db: Session, connector_ref: str, transaction_refs: Iterable[str]) -> dict:
    refs = list(transaction_refs)
    if not refs:
        return {}
    rows = (
        db.query(TyrionTransactionFact.transaction_ref, TyrionTransactionFact.category_name)
        .filter(
            TyrionTransactionFact.connector_ref == connector_ref,
            TyrionTransactionFact.transaction_ref.in_(refs),
        )
        .all()
    )
    return {ref: name for ref, name in rows if name}
