"""Arrival contract tests without external services or application startup."""

import asyncio
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from pydantic import SecretStr

from doc_intelligence_hub.api.app import HubSettings
from doc_intelligence_hub.api.routers import analysis
from doc_intelligence_hub.modules.action_queue.fast_path import FastPathCoordinator, FastPathResult
from doc_intelligence_hub.modules.analysis import rule_executor, rule_registry
from doc_intelligence_hub.modules.analysis.models import (
    ContextData,
    RuleConfig,
    RuleTrigger,
    TriggerFilter,
    TriggerType,
)
from doc_intelligence_hub.modules.analysis.rules import action_queue_rule

HEADERS = {"Authorization": "Bearer test-arrival-secret"}
PAYLOAD = {"trigger_type": "document_added", "document_id": "42", "dry_run": False}


@pytest.fixture(autouse=True)
def recovery_stubs(monkeypatch):
    monkeypatch.setattr(analysis, "begin_arrival_analysis", lambda _: {"id": "recovery"})
    monkeypatch.setattr(analysis, "finish_arrival_analysis", lambda *args: True)


@pytest.fixture
def arrival_client(monkeypatch):
    app = FastAPI()
    app.state.hub_settings = HubSettings(
        _env_file=None,
        paperless_webhook_token="test-arrival-secret",
        analyze_on_arrival=True,
    )
    app.include_router(analysis.router)
    execute = AsyncMock(
        return_value={
            "rules_executed": 1,
            "insights_created": 0,
            "errors": [],
            "results": [{"success": True}],
        }
    )
    monkeypatch.setattr(analysis, "execute_trigger", execute)
    monkeypatch.setattr(analysis, "check_payment_evidence_on_arrival", AsyncMock())
    monkeypatch.setattr(analysis, "queue_arrival_payment_work", lambda _: None)
    with TestClient(app) as client:
        yield client, execute


@pytest.mark.parametrize(
    "headers",
    [{}, {"Authorization": "Bearer wrong"}, {"Authorization": "Basic test-arrival-secret"}],
)
@pytest.mark.parametrize("trigger_type", ["document_added", "manual"])
def test_execute_requires_authentication(arrival_client, headers, trigger_type):
    client, execute = arrival_client
    response = client.post(
        "/api/analysis/execute", json={**PAYLOAD, "trigger_type": trigger_type}, headers=headers
    )
    assert response.status_code == 401
    assert response.headers["www-authenticate"] == "Bearer"
    execute.assert_not_awaited()


@pytest.mark.parametrize("token", [None, "", "   "])
def test_unconfigured_token_fails_closed(arrival_client, token):
    client, execute = arrival_client
    client.app.state.hub_settings.paperless_webhook_token = (
        SecretStr(token) if token is not None else None
    )
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 503
    execute.assert_not_awaited()


def test_workflow_payload_runs_only_action_queue(arrival_client):
    client, execute = arrival_client
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 200
    execute.assert_awaited_once_with(
        trigger_type=TriggerType.DOCUMENT_ADDED,
        document_id=42,
        rule_ids=["action-queue-trigger"],
        dry_run=False,
    )


def test_off_switch_skips_arrival_but_not_manual_execution(arrival_client):
    client, execute = arrival_client
    client.app.state.hub_settings.analyze_on_arrival = False
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 200
    assert response.json()["rules_executed"] == 0
    assert response.json()["results"][0]["reason"] == "arrival_analysis_disabled"
    execute.assert_not_awaited()
    response = client.post(
        "/api/analysis/execute",
        json={**PAYLOAD, "trigger_type": "manual"},
        headers=HEADERS,
    )
    assert response.status_code == 200
    execute.assert_awaited_once()


@pytest.mark.parametrize("document_id", [None, 0, -1, True, "not-an-id"])
def test_invalid_document_id_never_executes(arrival_client, document_id):
    client, execute = arrival_client
    response = client.post(
        "/api/analysis/execute", json={**PAYLOAD, "document_id": document_id}, headers=HEADERS
    )
    assert response.status_code == 422
    execute.assert_not_awaited()


@pytest.mark.parametrize(
    "rule_ids", [[], ["document-classification"], ["action-queue-trigger"] * 2]
)
def test_arrival_cannot_select_other_rules(arrival_client, rule_ids):
    client, execute = arrival_client
    response = client.post(
        "/api/analysis/execute", json={**PAYLOAD, "rule_ids": rule_ids}, headers=HEADERS
    )
    assert response.status_code == 422
    execute.assert_not_awaited()


@pytest.mark.parametrize(
    "result",
    [
        {"errors": [{"rule_id": "action-queue-trigger", "error": "capacity"}], "results": []},
        {"errors": [], "results": [{"success": False, "error": "pipeline failed"}]},
    ],
)
def test_failed_delivery_is_not_acknowledged_as_success(arrival_client, result):
    client, execute = arrival_client
    execute.return_value = result
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 503


def test_arrival_recovery_is_leased_before_analysis_and_completed_after_search_enqueue(
    arrival_client, monkeypatch
):
    client, execute = arrival_client
    events = []
    monkeypatch.setattr(
        analysis, "begin_arrival_analysis", lambda _: events.append("persist") or {"id": "recovery"}
    )

    async def analyze(**kwargs):
        events.append("analyze")
        return {"errors": [], "results": [{"success": True}]}

    execute.side_effect = analyze
    monkeypatch.setattr(
        analysis, "queue_arrival_payment_work", lambda _: events.append("search") or "arrival:42"
    )
    monkeypatch.setattr(
        analysis, "finish_arrival_analysis", lambda _, complete: events.append(complete) or True
    )
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 200
    assert events == ["persist", "analyze", "search", True]


def test_leased_arrival_returns_retry_without_analyzing(arrival_client, monkeypatch):
    client, execute = arrival_client
    monkeypatch.setattr(analysis, "begin_arrival_analysis", lambda _: None)
    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == 503
    execute.assert_not_awaited()


def test_lost_arrival_lease_is_not_acknowledged_as_success(arrival_client, monkeypatch):
    client, _ = arrival_client
    monkeypatch.setattr(analysis, "finish_arrival_analysis", lambda *_: False)

    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "arrival_analysis_lease_lost"


def test_dry_run_never_persists_recovery(arrival_client, monkeypatch):
    client, _ = arrival_client

    def persist(_):
        pytest.fail("Dry run must not persist arrival recovery")

    monkeypatch.setattr(analysis, "begin_arrival_analysis", persist)
    response = client.post(
        "/api/analysis/execute", json={**PAYLOAD, "dry_run": True}, headers=HEADERS
    )
    assert response.status_code == 200


def test_in_flight_duplicate_is_not_acknowledged_as_success(arrival_client):
    client, execute = arrival_client
    execute.return_value = {
        "rules_executed": 1,
        "insights_created": 0,
        "errors": [],
        "results": [{"success": True, "skipped": True, "reason": "already_pending"}],
    }

    response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)

    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "arrival_analysis_pending"
    response = client.post(
        "/api/analysis/execute", json={**PAYLOAD, "trigger_type": "manual"}, headers=HEADERS
    )
    assert response.status_code == 200


@pytest.mark.asyncio
async def test_pending_duplicate_can_retry_after_first_run_fails(monkeypatch):
    started = asyncio.Event()
    release = asyncio.Event()
    calls = 0

    async def runner(**kwargs):
        nonlocal calls
        calls += 1
        if calls == 1:
            started.set()
            await release.wait()
            return {"failed": 1}
        return {"processed": 1}

    coordinator = FastPathCoordinator(runner=runner, min_interval_seconds=0)
    monkeypatch.setattr(action_queue_rule, "trigger_fast_path_analysis", coordinator.trigger)
    rule = RuleConfig(
        id="action-queue-trigger",
        name="Arrival",
        analyzer="builtin:action_queue_trigger",
        trigger=RuleTrigger(type=TriggerType.DOCUMENT_ADDED, filter=TriggerFilter(tags=["Inbox"])),
    )
    monkeypatch.setattr(rule_registry, "_rules", {rule.id: rule})
    monkeypatch.setattr(
        rule_executor,
        "build_context",
        AsyncMock(return_value=ContextData(current_document={"id": 42, "tag_names": ["Inbox"]})),
    )
    monkeypatch.setattr(rule_executor.db, "upsert_rule_state", lambda *args, **kwargs: None)
    monkeypatch.setattr(rule_executor, "route_result", lambda *args: {"insight_id": "test"})
    app = FastAPI()
    app.state.hub_settings = HubSettings(
        _env_file=None, paperless_webhook_token="test-arrival-secret", analyze_on_arrival=True
    )
    app.include_router(analysis.router)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        first = asyncio.create_task(
            client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
        )
        await started.wait()
        duplicate = await client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
        release.set()
        failed = await first
        retry = await client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)

    assert duplicate.status_code == 503
    assert duplicate.json()["detail"]["code"] == "arrival_analysis_pending"
    assert failed.status_code == 503
    assert retry.status_code == 200
    assert calls == 2


@pytest.mark.parametrize(
    ("document", "expected_success"),
    [
        ({"id": 42, "tag_names": ["Filed"]}, True),
        (None, False),
        ({"id": 42, "tags": [1]}, False),
    ],
)
def test_arrival_never_analyzes_non_inbox_or_missing_document(
    monkeypatch, document, expected_success
):
    rule = RuleConfig(
        id="action-queue-trigger",
        name="Arrival",
        trigger=RuleTrigger(type=TriggerType.DOCUMENT_ADDED, filter=TriggerFilter(tags=["Inbox"])),
    )
    monkeypatch.setattr(rule_registry, "_rules", {rule.id: rule})
    monkeypatch.setattr(
        rule_executor,
        "build_context",
        AsyncMock(return_value=ContextData(current_document=document)),
    )
    run = AsyncMock()
    monkeypatch.setattr(rule_executor, "_execute_rule_with_context", run)
    app = FastAPI()
    app.state.hub_settings = HubSettings(
        _env_file=None, paperless_webhook_token="test-arrival-secret"
    )
    app.include_router(analysis.router)
    with TestClient(app) as client:
        response = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert response.status_code == (200 if expected_success else 503)
    run.assert_not_awaited()


def test_environment_off_switch(monkeypatch):
    monkeypatch.setenv("OWL_ANALYZE_ON_ARRIVAL", "false")
    assert HubSettings(_env_file=None).analyze_on_arrival is False


@pytest.mark.parametrize("enabled", [True, False])
def test_authenticated_arrival_reaches_existing_pipeline_only_when_rule_enabled(
    monkeypatch, enabled
):
    rule = RuleConfig(
        id="action-queue-trigger",
        name="Arrival",
        enabled=enabled,
        analyzer="builtin:action_queue_trigger",
        trigger=RuleTrigger(type=TriggerType.DOCUMENT_ADDED, filter=TriggerFilter(tags=["Inbox"])),
    )
    monkeypatch.setattr(rule_registry, "_rules", {rule.id: rule})
    monkeypatch.setattr(
        rule_executor,
        "build_context",
        AsyncMock(return_value=ContextData(current_document={"id": 42, "tag_names": ["Inbox"]})),
    )
    pipeline = AsyncMock(
        side_effect=[
            FastPathResult(status="completed", document_id=42, pipeline_result={"processed": 1}),
            FastPathResult(
                status="completed",
                document_id=42,
                pipeline_result={"processed": 0, "skipped": 1},
            ),
        ]
    )
    monkeypatch.setattr(action_queue_rule, "trigger_fast_path_analysis", pipeline)
    routed = []

    def route_result(*args):
        routed.append(args)
        return {"insight_id": "test-insight"}

    monkeypatch.setattr(rule_executor, "route_result", route_result)
    payment_evidence = AsyncMock()
    monkeypatch.setattr(analysis, "check_payment_evidence_on_arrival", payment_evidence)
    monkeypatch.setattr(analysis, "queue_arrival_payment_work", lambda _: None)
    app = FastAPI()
    app.state.hub_settings = HubSettings(
        _env_file=None, paperless_webhook_token="test-arrival-secret", analyze_on_arrival=True
    )
    app.include_router(analysis.router)
    with TestClient(app) as client:
        first = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
        second = client.post("/api/analysis/execute", json=PAYLOAD, headers=HEADERS)
    assert first.status_code == second.status_code == 200
    # Analyzed and redelivered documents look for payment evidence; skipped rules do not.
    assert payment_evidence.await_count == (2 if enabled else 0)
    if enabled:
        assert first.json()["insights_created"] == 1
        assert second.json()["results"][0]["reason"] == "already_processed"
        assert len(routed) == 1
        assert pipeline.await_count == 2
        pipeline.assert_awaited_with(42, force=False, dry_run=False)
    else:
        assert first.json()["rules_executed"] == 0
        pipeline.assert_not_awaited()
        assert routed == []
