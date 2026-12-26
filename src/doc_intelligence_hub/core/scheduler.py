"""Built-in job scheduler for the Document Intelligence Hub.

Uses APScheduler (v3) to run each module's pipeline on a cron schedule.
Jobs call the hub's own API endpoints via httpx so that all request-level
middleware, error handling, and state management is exercised identically
to external callers.
"""

from __future__ import annotations

import logging
from datetime import date, datetime
from typing import Any

import httpx
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.triggers.cron import CronTrigger

logger = logging.getLogger("doc_intelligence_hub.scheduler")

# Default schedule definitions — mirrors _DEFAULT_SCHEDULES in admin.py
DEFAULT_SCHEDULES: dict[str, dict[str, Any]] = {
    "statement_discovery": {
        "cron": "0 9 * * *",
        "endpoint": "/api/statements/discovery/run",
        "method": "POST",
        "enabled": True,
    },
    "statement_gap_check": {
        "cron": "30 9 * * *",
        "endpoint": "/api/statements/recommendations/run",
        "method": "POST",
        "enabled": True,
    },
    "action_queue": {
        "cron": "0 8,14 * * *",
        "endpoint": "/api/queue/run",
        "method": "POST",
        "body": {"dry_run": False, "limit": 50},
        "limit": 50,
        "enabled": True,
    },
    "action_queue_reminders": {
        "cron": "* * * * *",
        "endpoint": "/api/queue/actions/resurface-expired",
        "method": "POST",
        "enabled": True,
    },
    "completion_note_projection": {
        "cron": "* * * * *",
        "endpoint": "/api/queue/completion-notes/drain",
        "method": "POST",
        "enabled": True,
    },
    "payment_tag_refresh": {
        "cron": "*/15 * * * *",
        "endpoint": "/api/queue/actions/refresh-payment-tags",
        "method": "POST",
        "enabled": True,
    },
    "relationship_suggestion_prefetch": {
        "cron": "*/15 * * * *",
        "endpoint": "/api/intake/relationship-suggestions/prefetch",
        "method": "POST",
        "body": {"limit": 4},
        "limit": 4,
        "enabled": True,
    },
    "payment_evidence_refresh": {
        "cron": "*/30 * * * *",
        "endpoint": "/api/payment-reconciliation/v2/background-checks",
        "method": "POST",
        "body": {"limit": 5},
        "enabled": False,
    },
    "payment_scan_drain": {
        "cron": "* * * * *",
        "endpoint": "/api/payment-reconciliation/v2/force-scans/drain",
        "method": "POST",
        "enabled": True,
    },
    "historical_payment_scan_drain": {
        "cron": "* * * * *",
        "endpoint": "/api/payment-reconciliation/v2/historical-scans/drain",
        "method": "POST",
        "enabled": True,
    },
    "eob_matching": {
        "cron": "0 10 * * *",
        "endpoint": "/api/eob/run",
        "method": "POST",
        "body": {
            "limit": 200,
            "tags": ["medical"],
            "since_last_run": True,
            "initial_lookback_days": 730,
        },
        "limit": 200,
        "enabled": True,
    },
    "analysis_daily": {
        "cron": "0 2 * * *",
        "endpoint": "/api/analysis/execute/scheduled/daily",
        "method": "POST",
        "enabled": True,
    },
    "analysis_reconciliation": {
        "cron": "*/15 * * * *",
        "endpoint": "/api/analysis-invalidation/reconcile",
        "method": "POST",
        "body": {"page_size": 100, "dry_run": False},
        "enabled": True,
    },
    "covered_date_analysis": {
        "cron": "*/15 * * * *",
        "endpoint": "/api/covered-date-evidence/background",
        "method": "POST",
        "enabled": True,
    },
    "targeted_reanalysis": {
        "cron": "* * * * *",
        "endpoint": "/api/intake/reanalysis/drain",
        "method": "POST",
        "enabled": True,
    },
    "analysis_weekly": {
        "cron": "0 3 * * 0",
        "endpoint": "/api/analysis/execute/scheduled/weekly",
        "method": "POST",
        "enabled": True,
    },
    "analysis_monthly": {
        "cron": "0 4 1 * *",
        "endpoint": "/api/analysis/execute/scheduled/monthly",
        "method": "POST",
        "enabled": True,
    },
    "eob_benchmark": {
        "cron": "0 6 * * 1",
        "endpoint": "/api/eob/benchmark",
        "method": "POST",
        "body": {
            "models": ["phi3:mini", "gpt-4o-mini", "gpt-4o"],
            "limit": 5,
            "trigger": "scheduled",
        },
        "enabled": True,
    },
    "eob_due_date_check": {
        "cron": "0 8 * * *",
        "endpoint": "/api/eob/check-due-dates",
        "method": "POST",
        "body": {"due_soon_days": 7},
        "enabled": True,
    },
}


def _parse_cron(expr: str) -> dict[str, str]:
    """Parse a 5-field cron expression into APScheduler CronTrigger kwargs."""
    parts = expr.strip().split()
    if len(parts) != 5:
        raise ValueError(f"Expected 5-field cron expression, got: {expr!r}")
    return {
        "minute": parts[0],
        "hour": parts[1],
        "day": parts[2],
        "month": parts[3],
        "day_of_week": parts[4],
    }


def load_payment_evidence_schedule() -> dict[str, Any]:
    """Load persisted overrides from the Action Queue's durable database."""
    from doc_intelligence_hub.modules.action_queue.database import (
        PaymentEvidenceSchedule,
        get_session,
        init_db,
    )

    init_db()
    db = get_session()
    try:
        row = db.get(PaymentEvidenceSchedule, 1)
        if row is None:
            return {}
        return {"cron": row.cron, "enabled": row.enabled, "limit": row.limit}
    finally:
        db.close()


def save_payment_evidence_schedule(config: dict[str, Any]) -> None:
    """Persist only user-controlled settings, never endpoints or job state."""
    from doc_intelligence_hub.modules.action_queue.database import (
        PaymentEvidenceSchedule,
        get_session,
        init_db,
    )

    init_db()
    db = get_session()
    try:
        row = db.get(PaymentEvidenceSchedule, 1)
        if row is None:
            row = PaymentEvidenceSchedule(id=1)
            db.add(row)
        row.cron = config["cron"]
        row.enabled = config["enabled"]
        row.limit = config.get("limit", 5)
        db.commit()
    finally:
        db.close()


def load_relationship_prefetch_schedule() -> dict[str, Any]:
    """Load the durable settings for background document suggestions."""
    import json

    from doc_intelligence_hub.modules.triage.database import get_triage_setting, init_db

    init_db()
    value = get_triage_setting("relationship_prefetch_schedule", "")
    return json.loads(value) if value else {}


def save_relationship_prefetch_schedule(config: dict[str, Any]) -> None:
    """Persist only user-controlled schedule settings."""
    import json

    from doc_intelligence_hub.modules.triage.database import init_db, set_triage_setting

    init_db()
    set_triage_setting(
        "relationship_prefetch_schedule",
        json.dumps({key: config[key] for key in ("cron", "enabled", "limit")}),
    )


def _build_request_body(config: dict[str, Any]) -> dict[str, Any] | None:
    """Apply live schedule fields to the configured endpoint payload."""
    body = dict(config.get("body") or {})
    if config.get("limit") is not None:
        body["limit"] = config["limit"]
    return body or None


class HubScheduler:
    """Manages cron-based job scheduling for all DI Hub modules."""

    def __init__(self, port: int = 8001) -> None:
        self._scheduler = AsyncIOScheduler()
        self._port = port
        self._schedules: dict[str, dict[str, Any]] = {}
        # Track last run results for the admin API
        self.last_runs: dict[str, dict[str, Any]] = {}

    @property
    def running(self) -> bool:
        return self._scheduler.running

    def get_schedules(self) -> dict[str, dict[str, Any]]:
        """Return current schedule configs with next_run times."""
        result = {}
        for key, config in self._schedules.items():
            entry = dict(config)
            job = self._scheduler.get_job(key)
            next_run_time = getattr(job, "next_run_time", None)
            if next_run_time:
                entry["next_run"] = next_run_time.isoformat()
            if key in self.last_runs:
                entry["last_run"] = self.last_runs[key]
            result[key] = entry
        return result

    def configure(self, schedules: dict[str, dict[str, Any]] | None = None) -> None:
        """Load schedule configs and add/update jobs on the scheduler."""
        self._schedules = {k: dict(v) for k, v in (schedules or DEFAULT_SCHEDULES).items()}
        for key, config in self._schedules.items():
            self._upsert_job(key, config)

    def update_schedule(self, key: str, config: dict[str, Any]) -> None:
        """Update a single schedule and reschedule its job."""
        current = self._schedules.get(key, {})
        merged = {**current, **config}
        self._schedules[key] = merged
        self._upsert_job(key, merged)

    def _upsert_job(self, key: str, config: dict[str, Any]) -> None:
        """Add or replace a scheduled job."""
        # Remove existing job if present
        if self._scheduler.get_job(key):
            self._scheduler.remove_job(key)

        if not config.get("enabled", True):
            logger.info("Schedule '%s' is disabled — skipping.", key)
            return

        cron_expr = config.get("cron", "0 0 * * *")
        try:
            trigger_kwargs = _parse_cron(cron_expr)
        except ValueError:
            logger.error("Invalid cron for '%s': %s", key, cron_expr)
            return

        self._scheduler.add_job(
            self._execute_job,
            trigger=CronTrigger(**trigger_kwargs),
            id=key,
            name=f"di-hub-{key}",
            kwargs={"job_key": key, "config": config},
            replace_existing=True,
        )
        logger.info("Scheduled '%s' with cron '%s'.", key, cron_expr)

    async def _execute_job(self, job_key: str, config: dict[str, Any]) -> None:
        """Execute a scheduled job by calling the hub's own API."""
        endpoint = config.get("endpoint", "")
        method = config.get("method", "POST").upper()
        body = _build_request_body(config)
        base_url = f"http://127.0.0.1:{self._port}"

        # For gap check, inject today's date as query param
        url = f"{base_url}{endpoint}"
        if job_key == "statement_gap_check":
            today = date.today().isoformat()
            url = f"{url}?as_of={today}"

        started_at = datetime.utcnow().isoformat()
        logger.info("▶ Running scheduled job '%s': %s %s", job_key, method, endpoint)

        try:
            async with httpx.AsyncClient(timeout=300) as client:
                if method == "POST":
                    resp = await client.post(url, json=body)
                else:
                    resp = await client.get(url)

            finished_at = datetime.utcnow().isoformat()
            status = "ok" if resp.status_code < 400 else "error"

            self.last_runs[job_key] = {
                "status": status,
                "started_at": started_at,
                "finished_at": finished_at,
                "http_status": resp.status_code,
            }

            if status == "ok":
                logger.info(
                    "✓ Job '%s' completed (HTTP %d) in %s→%s.",
                    job_key,
                    resp.status_code,
                    started_at,
                    finished_at,
                )
            else:
                logger.warning(
                    "⚠ Job '%s' returned HTTP %d: %s",
                    job_key,
                    resp.status_code,
                    resp.text[:200],
                )

        except Exception as exc:
            finished_at = datetime.utcnow().isoformat()
            self.last_runs[job_key] = {
                "status": "error",
                "started_at": started_at,
                "finished_at": finished_at,
                "error": str(exc),
            }
            logger.error("✗ Job '%s' failed: %s", job_key, exc)

    def start(self) -> None:
        """Start the scheduler."""
        if not self._scheduler.running:
            self._scheduler.start()
            logger.info("Scheduler started with %d jobs.", len(self._scheduler.get_jobs()))

    def shutdown(self) -> None:
        """Gracefully shut down the scheduler."""
        if self._scheduler.running:
            self._scheduler.shutdown(wait=False)
            logger.info("Scheduler shut down.")
