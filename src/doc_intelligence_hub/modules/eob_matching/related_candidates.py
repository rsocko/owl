"""Use the medical matcher for candidates in the general Related view."""

from __future__ import annotations

import json
import math
import re
from datetime import date
from typing import Any

from doc_intelligence_hub.modules.eob_matching.database import (
    BillRecord,
    EOBRecord,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.eob_matching.matcher import score_medical_pair
from doc_intelligence_hub.modules.eob_matching.models import (
    ExtractedBill,
    ExtractedEOB,
    ServiceLine,
)


def medical_role(metadata: dict[str, Any]) -> str | None:
    value = f"{metadata.get('document_type_name') or ''} {metadata.get('title') or ''}"
    if re.search(r"\b(?:eobs?|explanation of benefits)\b", value, re.I):
        return "eob"
    if re.search(r"\b(?:bills?|invoices?|statements?)\b", value, re.I):
        return "bill"
    return None


def load_medical_records(document_ids: set[int]) -> dict[tuple[int, str], dict[str, Any]]:
    """Load the newest extracted record per document and medical role."""
    records: dict[tuple[int, str], dict[str, Any]] = {}
    init_db()
    with get_session() as session:
        for model in (EOBRecord, BillRecord):
            ids = sorted(document_ids)
            rows = []
            for offset in range(0, len(ids), 500):
                rows.extend(
                    session.query(model)
                    .filter(model.document_id.in_(ids[offset : offset + 500]))
                    .order_by(model.id.desc())
                    .all()
                )
            for row in rows:
                record_key = (row.document_id, "eob" if isinstance(row, EOBRecord) else "bill")
                if record_key in records:
                    continue
                services = json.loads(row.services_json) if row.services_json else []
                records[record_key] = {
                    "provider_name": row.provider_name,
                    "patient_name": row.patient_name,
                    "date_of_service": row.date_of_service,
                    "date_of_service_end": row.date_of_service_end,
                    "patient_responsibility": (
                        row.total_patient_responsibility if isinstance(row, EOBRecord) else None
                    ),
                    "amount": (row.balance_due if row.balance_due is not None else row.total_amount)
                    if isinstance(row, BillRecord)
                    else None,
                    "services": services,
                }
    return records


def medical_pair_score(
    eob_metadata: dict[str, Any], bill_metadata: dict[str, Any]
) -> dict[str, Any]:
    def parsed_date(value: Any) -> date | None:
        if not value:
            return None
        try:
            return date.fromisoformat(str(value)[:10])
        except ValueError:
            return None

    def amount(value: Any) -> float | None:
        if value in (None, ""):
            return None
        try:
            parsed = float(str(value).replace("$", "").replace(",", ""))
            return parsed if math.isfinite(parsed) and parsed >= 0 else None
        except (ValueError, TypeError):
            return None

    def common(item: dict[str, Any]) -> dict[str, Any]:
        return {
            "document_id": str(item["document_id"]),
            "provider_name": item.get("provider_name"),
            "patient_name": item.get("patient_name"),
            "date_of_service": parsed_date(item.get("date_of_service")),
            "date_of_service_end": parsed_date(item.get("date_of_service_end")),
            "services": [ServiceLine.model_validate(line) for line in item.get("services", [])],
        }

    eob = ExtractedEOB(
        **common(eob_metadata),
        total_patient_responsibility=amount(eob_metadata.get("patient_responsibility")),
    )
    bill = ExtractedBill(**common(bill_metadata), balance_due=amount(bill_metadata.get("amount")))
    result = score_medical_pair(eob, bill)
    availability = {
        "date": bool(eob.date_of_service and bill.date_of_service),
        "provider": bool(eob.provider_name and bill.provider_name),
        "patient": bool(eob.patient_name and bill.patient_name),
        "amount": eob.total_patient_responsibility is not None and bill.balance_due is not None,
        "procedures": bool(eob.services and bill.services),
    }
    return {
        "score": result.score,
        "eob": {
            "provider_name": eob.provider_name,
            "date_of_service": eob.date_of_service.isoformat() if eob.date_of_service else None,
            "date_of_service_end": (
                eob.date_of_service_end.isoformat() if eob.date_of_service_end else None
            ),
        },
        "bill": {
            "provider_name": bill.provider_name,
            "date_of_service": bill.date_of_service.isoformat() if bill.date_of_service else None,
            "date_of_service_end": (
                bill.date_of_service_end.isoformat() if bill.date_of_service_end else None
            ),
        },
        "breakdown": {
            key: value if availability[key] else None
            for key, value in result.breakdown.model_dump().items()
        },
    }
