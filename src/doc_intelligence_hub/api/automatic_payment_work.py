"""Durable search intent with bounded, cross-process leases and restart retry."""

from __future__ import annotations

import asyncio
import logging
import uuid
from datetime import timedelta

from fastapi import Request
from sqlalchemy import case, or_
from sqlalchemy.dialects.sqlite import insert
from sqlalchemy.orm import Session

from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    AutomaticPaymentWork,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.action_queue.payment_reconciliation import _utcnow

logger = logging.getLogger(__name__)
LEASE_FOR = timedelta(minutes=15)
RETRY_AFTER = timedelta(minutes=30)


def _enqueue(
    db: Session,
    work_id: str,
    *,
    document_id: int | None = None,
    action_ids: list[int] | None = None,
) -> str:
    now = _utcnow()
    statement = insert(AutomaticPaymentWork).values(
        id=work_id,
        document_id=document_id,
        action_ids=action_ids,
        generation=1,
        status="pending",
        available_at=now,
    )
    db.execute(statement.on_conflict_do_nothing(index_elements=["id"]))
    return work_id


def enqueue_arrival_payment_work(db: Session, document_id: int) -> str:
    """Queue an arrival in the caller's transaction."""
    work_id = f"arrival:{document_id}"
    statement = insert(AutomaticPaymentWork).values(
        id=work_id,
        document_id=document_id,
        generation=1,
        status="pending",
        available_at=_utcnow(),
    )
    db.execute(
        statement.on_conflict_do_update(
            index_elements=["id"],
            set_={
                "generation": AutomaticPaymentWork.generation + 1,
                "available_at": _utcnow(),
                "status": case(
                    (AutomaticPaymentWork.status == "running", "running"), else_="pending"
                ),
            },
        )
    )
    return work_id


def queue_arrival_payment_work(document_id: int) -> str:
    init_db()
    db = get_session()
    try:
        work_id = enqueue_arrival_payment_work(db, document_id)
        db.commit()
        return work_id
    finally:
        db.close()


def queue_review_payment_work(db: Session, action_ids: list[int]) -> list[str]:
    return [
        _enqueue(db, f"approval:{action.id}:{action.version or 1}", action_ids=[action.id])
        for action in db.query(Action).filter(Action.id.in_(action_ids)).all()
    ]


def _claim(work_ids: list[str] | None, limit: int) -> list[dict]:
    init_db()
    db = get_session()
    try:
        now = _utcnow()
        eligible = or_(
            (AutomaticPaymentWork.status == "pending") & (AutomaticPaymentWork.available_at <= now),
            (AutomaticPaymentWork.status == "running") & (AutomaticPaymentWork.lease_until <= now),
        )
        query = db.query(AutomaticPaymentWork).filter(eligible)
        if work_ids is not None:
            query = query.filter(AutomaticPaymentWork.id.in_(work_ids))
        claimed = []
        for job in query.order_by(AutomaticPaymentWork.available_at).limit(limit).all():
            token = uuid.uuid4().hex
            if (
                db.query(AutomaticPaymentWork)
                .filter(
                    AutomaticPaymentWork.id == job.id,
                    eligible,
                    AutomaticPaymentWork.generation == job.generation,
                )
                .update(
                    {"status": "running", "lease_token": token, "lease_until": now + LEASE_FOR},
                    synchronize_session=False,
                )
            ):
                claimed.append(
                    {
                        "id": job.id,
                        "document_id": job.document_id,
                        "action_ids": job.action_ids,
                        "generation": job.generation,
                        "token": token,
                    }
                )
        db.commit()
        return claimed
    finally:
        db.close()


def _release(job: dict, complete: bool, error: str | None) -> None:
    db = get_session()
    try:
        now = _utcnow()
        changed = AutomaticPaymentWork.generation != job["generation"]
        db.query(AutomaticPaymentWork).filter_by(id=job["id"], lease_token=job["token"]).update(
            {
                "status": case((changed, "pending"), else_="completed" if complete else "pending"),
                "available_at": case((changed, now), else_=now + RETRY_AFTER),
                "lease_until": None,
                "lease_token": None,
                "error_code": error,
            },
            synchronize_session=False,
        )
        db.commit()
    finally:
        db.close()


async def drain_payment_work(request: Request, work_ids: list[str] | None = None) -> None:
    from doc_intelligence_hub.api.arrival_payment_evidence import (
        _run_after_review,
        _run_arrival,
    )

    for job in _claim(work_ids, limit=1):
        try:
            async with asyncio.timeout(10 * 60):
                complete = (
                    await _run_arrival(request, job["document_id"])
                    if job["document_id"] is not None
                    else await _run_after_review(request, job["action_ids"])
                )
        except Exception:
            logger.exception("Automatic payment work failed for %s", job["id"])
            _release(job, False, "automatic_payment_work_failed")
        else:
            _release(job, complete, None if complete else "payment_search_incomplete")


async def payment_work_worker(app) -> None:
    request = Request(
        {
            "type": "http",
            "app": app,
            "method": "POST",
            "path": "/api/analysis/execute",
            "headers": [],
            "query_string": b"",
        }
    )
    from doc_intelligence_hub.api.proposal_payment_evidence import queue_changed_proposals

    while True:
        try:
            queue_changed_proposals()
        except Exception:
            logger.exception("Could not queue corrected payment proposals")
        try:
            await drain_payment_work(request)
        except Exception:
            logger.exception("Could not drain automatic payment work")
        await asyncio.sleep(30)
