import asyncio
import io
import json
import sqlite3
import threading
from datetime import date
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import HTTPException
from PIL import Image

from doc_intelligence_hub.core.paperless.client import PaperlessPage
from doc_intelligence_hub.core.paperless.tags import TagNames
from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.document_sources.models import (
    DocumentSourceUpdate,
    SourceCategoryUpdate,
    SourceReopenRequest,
    SourceSeriesAnalysisResult,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)
from doc_intelligence_hub.modules.statements.database import Database


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["list_document_coverage", "evaluate_document_coverage"])
async def test_coverage_evaluation_does_not_block_the_event_loop(monkeypatch, endpoint):
    from doc_intelligence_hub.api.routers import document_sources

    released = threading.Event()
    event_loop_thread = threading.get_ident()

    def evaluate(*args):
        assert threading.get_ident() != event_loop_thread
        assert released.wait(timeout=5)
        return []

    database = SimpleNamespace(evaluate_coverage=evaluate, close=lambda: None)
    monkeypatch.setattr(document_sources, "_database", lambda request: database)
    monkeypatch.setattr(
        document_sources, "_refresh_confirmation_evidence", AsyncMock(return_value=False)
    )

    async def release_from_event_loop():
        await asyncio.sleep(0)
        released.set()

    if endpoint == "list_document_coverage":
        response = document_sources.list_document_coverage(None, date(2026, 12, 28))
    else:
        response = document_sources.evaluate_document_coverage(
            None, document_sources.CoverageEvaluationRequest(as_of=date(2026, 12, 28))
        )
    result, _ = await asyncio.gather(response, release_from_event_loop())
    assert result == []


@pytest.mark.asyncio
@pytest.mark.parametrize("changed", [False, True])
async def test_confirmation_rechecks_run_database_work_off_event_loop(monkeypatch, changed):
    from doc_intelligence_hub.api.routers import document_sources

    event_loop_thread = threading.get_ident()
    confirmation = {
        "document_id": 101,
        "review_required": False,
        "evidence_json": json.dumps({"review": {"evidence": {}}}),
    }
    observed = []

    def evidence(occurrence_id):
        assert threading.get_ident() != event_loop_thread
        return confirmation

    def observe(occurrence_id, expected, document, covered_dates):
        assert threading.get_ident() != event_loop_thread
        observed.append((occurrence_id, expected, document, covered_dates))
        return changed and occurrence_id == "one"

    database = SimpleNamespace(
        confirmation_evidence=evidence, observe_confirmation_evidence=observe
    )
    client = SimpleNamespace(
        get_document=AsyncMock(return_value={"id": 101}),
        aclose=AsyncMock(),
    )
    monkeypatch.setattr(document_sources, "make_paperless_client", lambda *args, **kwargs: client)
    occurrences = [
        SimpleNamespace(id="one", confirmed_by_user=True),
        SimpleNamespace(id="two", confirmed_by_user=True),
    ]

    assert (
        await document_sources._refresh_confirmation_evidence(None, database, occurrences)
        is changed
    )
    assert observed == [
        ("one", confirmation, {"id": 101}, None),
        ("two", confirmation, {"id": 101}, None),
    ]
    client.get_document.assert_awaited_once_with(101)
    client.aclose.assert_awaited_once()


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["list_document_coverage", "evaluate_document_coverage"])
@pytest.mark.parametrize("changed", [False, True])
async def test_coverage_only_reevaluates_when_confirmation_evidence_changed(
    monkeypatch, endpoint, changed
):
    from doc_intelligence_hub.api.routers import document_sources

    evaluations = []

    def evaluate(*args):
        evaluations.append(args)
        return []

    database = SimpleNamespace(
        evaluate_coverage=evaluate, series_period_documents=lambda *args: {}, close=lambda: None
    )
    monkeypatch.setattr(document_sources, "_database", lambda request: database)
    monkeypatch.setattr(
        document_sources, "_refresh_confirmation_evidence", AsyncMock(return_value=changed)
    )
    if endpoint == "list_document_coverage":
        result = await document_sources.list_document_coverage(None, date(2026, 12, 28))
    else:
        result = await document_sources.evaluate_document_coverage(
            None, document_sources.CoverageEvaluationRequest(as_of=date(2026, 12, 28))
        )
    assert result == []
    assert len(evaluations) == (2 if changed else 1)


@pytest.mark.asyncio
async def test_covered_date_snapshot_loads_store_off_event_loop(monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources

    event_loop_thread = threading.get_ident()
    calls = []

    class Store:
        def __init__(self, path, deployment_id):
            assert threading.get_ident() != event_loop_thread
            calls.append((path, deployment_id))

        def get(self, document_id):
            assert threading.get_ident() != event_loop_thread
            calls.append(document_id)
            return None

        def close(self):
            assert threading.get_ident() != event_loop_thread
            calls.append("closed")

    monkeypatch.setattr(document_sources, "CoveredDatesStore", Store)
    monkeypatch.setattr(
        document_sources,
        "load_statement_config_from_request",
        lambda request: SimpleNamespace(runtime=SimpleNamespace(database_path="sources.db")),
    )
    result = await document_sources._covered_date_snapshot(
        None, SimpleNamespace(deployment_id="deployment"), None, 101, None
    )
    assert result == {"input_revision": None, "freshness": "not_analyzed", "candidates": []}
    assert calls == [("sources.db", "deployment"), 101, "closed"]


@pytest.mark.asyncio
async def test_coverage_list_includes_assigned_documents_per_schedule(monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources
    from doc_intelligence_hub.modules.document_sources.models import CoverageOccurrence

    def occurrence(occurrence_id, period_key, expectation_id):
        return CoverageOccurrence(
            id=occurrence_id,
            series_id="series",
            expectation_id=expectation_id,
            source_correspondent_id=1,
            source_name="Source",
            series_name="Series",
            kind="statement",
            period_key=period_key,
            due_start=date(2026, 1, 1),
            due_end=date(2026, 1, 31),
            importance="routine",
            grace_period_days=0,
            state="missing",
            evaluated_at="2026-01-31T00:00:00Z",
        )

    occurrences = [
        occurrence("a", "2026-01", "schedule-a"),
        occurrence("b", "2026-02", "schedule-a"),
        occurrence("c", "2026-01", "schedule-b"),
    ]
    calls = []

    def documents(series_id, expectation_id):
        calls.append((series_id, expectation_id))
        return {"2026-01": [1, 2]} if expectation_id == "schedule-a" else {"2026-01": [3]}

    database = SimpleNamespace(
        evaluate_coverage=lambda *args: occurrences,
        series_period_documents=documents,
        close=lambda: None,
    )
    monkeypatch.setattr(document_sources, "_database", lambda request: database)
    monkeypatch.setattr(
        document_sources, "_refresh_confirmation_evidence", AsyncMock(return_value=False)
    )
    result = await document_sources.list_document_coverage(None, date(2026, 12, 28))
    assert [item.period_document_ids for item in result] == [[1, 2], [], [3]]
    assert calls == [("series", "schedule-a"), ("series", "schedule-b")]
    assert "expectation_id" not in result[0].model_dump()


@pytest.mark.asyncio
async def test_series_coverage_does_not_block_loop_or_reload_documents_per_period(monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources
    from doc_intelligence_hub.modules.document_sources.models import CoverageOccurrence

    released = threading.Event()
    event_loop_thread = threading.get_ident()
    calls = []

    def evaluate(*args, **kwargs):
        assert threading.get_ident() != event_loop_thread
        assert released.wait(timeout=5)
        return [
            CoverageOccurrence(
                id=f"period-{month}",
                series_id="series",
                expectation_id="schedule",
                source_correspondent_id=1,
                source_name="Source",
                series_name="Series",
                kind="statement",
                period_key=f"2026-{month:02}",
                due_start=date(2026, month, 1),
                due_end=date(2026, month, 28),
                importance="routine",
                grace_period_days=0,
                state="missing",
                evaluated_at="2026-03-01T00:00:00Z",
            )
            for month in range(1, 4)
        ]

    def documents(series_id, expectation_id):
        calls.append((series_id, expectation_id))
        return {"2026-01": [1], "2026-03": [3, 4]}

    database = SimpleNamespace(
        get_series=lambda _: object(),
        evaluate_coverage=evaluate,
        series_period_documents=documents,
        close=lambda: None,
    )
    monkeypatch.setattr(document_sources, "_database", lambda request: database)

    async def release():
        await asyncio.sleep(0)
        released.set()

    result, _ = await asyncio.gather(
        document_sources.series_coverage_periods(
            None, "series", date(2026, 3, 31), date(2026, 1, 1)
        ),
        release(),
    )
    assert [item.period_document_ids for item in result] == [[1], [], [3, 4]]
    assert calls == [("series", "schedule")]


def _post_series_schedule(client, *, json):
    policy = {
        key: value
        for key, value in json.items()
        if key not in {"source_correspondent_id", "series_id", "kind", "name"}
    }
    return client.post(f"/api/series/{json['series_id']}/schedule", json=policy)


def _ai_group(document_ids, *, kind="statement", evidence_ids=None):
    return {
        "name": "Possible series",
        "kind": kind,
        "document_ids": document_ids,
        "evidence": [
            {"document_ids": evidence_ids or document_ids, "observation": "Similar document type"}
        ],
        "uncertainty": "The account identity is not confirmed.",
    }


@pytest.fixture
def ai_source(client, app, mock_paperless, tmp_path, monkeypatch):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement", 4: "Receipt"},
    )
    mock_paperless.get_document.side_effect = lambda document_id: {
        "id": document_id,
        "correspondent": 99 if document_id == 9 else 42,
        "title": f"SECRET TITLE {document_id}",
        "document_type": 4 if document_id == 2 else 3,
        "tags": [7],
        "created": "2026-01-03",
    }
    mock_paperless.get_document_content.side_effect = lambda document_id: (
        f"Synthetic content {document_id} " + "x" * 2100
    )
    gateway = AsyncMock()
    monkeypatch.setattr(
        "doc_intelligence_hub.modules.statements.correspondent_ai.chat_json", gateway
    )
    assert client.post("/api/sources/sync").status_code == 200
    return gateway


def test_ai_series_analysis_is_scoped_disclosed_and_review_only(
    client, mock_paperless, ai_source
) -> None:
    ai_source.return_value = {"groups": [_ai_group([2], kind="receipt"), _ai_group([1])]}
    disclosure = client.get("/api/sources/series-analysis/ai-disclosure").json()["disclosure"]
    assert "external provider" in disclosure and "2,000" in disclosure
    before = client.get("/api/sources/42/series-analysis").json()

    response = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1, 2, 3], "consent_to_send": True},
    )

    assert response.status_code == 200, response.text
    result = response.json()
    assert [group["kind"] for group in result["groups"]] == ["statement", "receipt"]
    assert result["unassigned_document_ids"] == [3]
    assert result["truncated_document_ids"] == [1, 2, 3]
    assert result["review_required"] is True
    prompt = ai_source.await_args.args[0]
    sent = json.loads(prompt)["documents"]
    assert [document["id"] for document in sent] == [1, 2, 3]
    assert all(len(document["ocr_excerpt"]) == 2000 for document in sent)
    assert "SECRET TITLE" not in prompt
    assert [call.args[0] for call in mock_paperless.get_document_content.await_args_list] == [
        1,
        2,
        3,
    ]
    assert client.get("/api/sources/42/series-analysis").json() == before
    assert client.get("/api/series?correspondent_id=42").json() == []
    mock_paperless.update_document.assert_not_awaited()


def test_ai_series_analysis_requires_consent_and_source_scope(client, mock_paperless, ai_source):
    for payload in (
        {"document_ids": [1]},
        {"document_ids": [1], "consent_to_send": False},
        {"document_ids": [], "consent_to_send": True},
        {"document_ids": [1, 1], "consent_to_send": True},
        {"document_ids": list(range(1, 22)), "consent_to_send": True},
    ):
        assert client.post("/api/sources/42/series-analysis/ai", json=payload).status_code == 422
    result = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1, 9], "consent_to_send": True},
    )
    assert result.status_code == 400
    mock_paperless.get_document_content.assert_not_awaited()
    ai_source.assert_not_awaited()


@pytest.mark.parametrize(
    "proposal",
    [
        {"groups": [_ai_group([99])]},
        {"groups": [_ai_group([1], evidence_ids=[2])]},
        {"groups": [_ai_group([1]), _ai_group([1])]},
        {"groups": [{"name": "Incomplete"}]},
    ],
)
def test_ai_series_analysis_rejects_invalid_model_responses(client, ai_source, proposal):
    ai_source.return_value = proposal
    result = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1, 2], "consent_to_send": True},
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "invalid_ai_proposal"


def test_ai_series_analysis_reports_gateway_failure(client, ai_source):
    ai_source.return_value = None
    result = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1], "consent_to_send": True},
    )
    assert result.status_code == 503
    assert result.json()["error"]["code"] == "ai_analysis_unavailable"


def test_ai_series_analysis_allows_no_groups_and_deterministic_path_needs_no_ai(
    client, mock_paperless, ai_source
):
    mock_paperless.list_documents.return_value = []
    assert client.post("/api/sources/42/series-analysis").status_code == 200
    ai_source.assert_not_awaited()
    ai_source.return_value = {"groups": []}
    result = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1], "consent_to_send": True},
    )
    assert result.status_code == 200
    assert result.json()["groups"] == []
    assert result.json()["unassigned_document_ids"] == [1]


def test_ai_series_analysis_rejects_unavailable_content(client, mock_paperless, ai_source):
    mock_paperless.get_document_content.side_effect = None
    mock_paperless.get_document_content.return_value = None
    result = client.post(
        "/api/sources/42/series-analysis/ai",
        json={"document_ids": [1], "consent_to_send": True},
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "document_content_unavailable"
    ai_source.assert_not_awaited()


@pytest.mark.parametrize("origins", [("source",), ("legacy",), ("source", "legacy")])
def test_ai_series_analysis_rejects_exclusions_until_restored(
    client, tmp_path, mock_paperless, ai_source, origins
):
    deployment = paperless_deployment_identity("http://paperless.test")
    path = str(tmp_path / "document-sources.db")
    source_db = SourceDatabase(path, deployment)
    legacy_db = Database(path)
    try:
        series = client.post(
            "/api/series",
            json={
                "source_correspondent_id": 42,
                "name": "Reviewed series",
                "kind": "statement",
                "document_ids": [1],
            },
        ).json()
        if "source" in origins:
            source_db.set_source_document_exclusions(42, [1])
        if "legacy" in origins:
            legacy_db.set_candidate_overrides(
                deployment, 42, [1], group_key="reviewed", excluded=True
            )
        response = client.post(
            "/api/sources/42/series-analysis/ai",
            json={"document_ids": [2, 1], "consent_to_send": True},
        )
        assert response.status_code == 409
        error = response.json()["error"]
        assert error["code"] == "series_analysis_documents_excluded"
        assert "Restore all exclusions" in error["message"]
        assert error["details"]["exclusions"] == [
            {"document_id": 1, "origin": origin} for origin in origins
        ]
        mock_paperless.get_document.assert_not_awaited()
        mock_paperless.get_document_content.assert_not_awaited()
        mock_paperless.update_document.assert_not_awaited()
        ai_source.assert_not_awaited()
        assert client.get("/api/series?correspondent_id=42").json()[0]["document_ids"] == [1]
        assert client.get("/api/series?correspondent_id=42").json()[0]["id"] == series["id"]
        if "source" in origins:
            assert source_db.list_source_document_exclusions(42)[0]["document_id"] == 1
            source_db.restore_source_document_exclusions(42, [1])
        if "legacy" in origins:
            assert legacy_db.list_candidate_overrides(deployment, 42)[0].excluded
            if "source" in origins:
                still_excluded = client.post(
                    "/api/sources/42/series-analysis/ai",
                    json={"document_ids": [1], "consent_to_send": True},
                )
                assert still_excluded.status_code == 409
                assert still_excluded.json()["error"]["details"]["exclusions"] == [
                    {"document_id": 1, "origin": "legacy"}
                ]
                ai_source.assert_not_awaited()
            source_db.restore_legacy_document_exclusions(42, [1])
            assert not legacy_db.list_candidate_overrides(deployment, 42)[0].excluded
        ai_source.return_value = {"groups": []}
        response = client.post(
            "/api/sources/42/series-analysis/ai",
            json={"document_ids": [1], "consent_to_send": True},
        )
        assert response.status_code == 200
        assert client.get("/api/series?correspondent_id=42").json()[0]["document_ids"] == [1]
    finally:
        source_db.close()
        legacy_db.close()


def test_ai_series_analysis_ignores_unselected_or_other_source_exclusions(
    client, tmp_path, ai_source
):
    deployment = paperless_deployment_identity("http://paperless.test")
    path = str(tmp_path / "document-sources.db")
    source_db = SourceDatabase(path, deployment)
    legacy_db = Database(path)
    try:
        source_db.set_source_document_exclusions(42, [2])
        legacy_db.set_candidate_overrides(deployment, 43, [1], group_key=None, excluded=True)
        ai_source.return_value = {"groups": []}
        response = client.post(
            "/api/sources/42/series-analysis/ai",
            json={"document_ids": [1], "consent_to_send": True},
        )
        assert response.status_code == 200
        ai_source.assert_awaited_once()
    finally:
        source_db.close()
        legacy_db.close()


def test_ai_series_analysis_rechecks_exclusions_before_gateway(
    client, tmp_path, mock_paperless, ai_source
):
    deployment = paperless_deployment_identity("http://paperless.test")
    source_db = SourceDatabase(str(tmp_path / "document-sources.db"), deployment)

    def exclude_while_reading(document_id):
        source_db.set_source_document_exclusions(42, [document_id])
        return "Synthetic text"

    try:
        mock_paperless.get_document_content.side_effect = exclude_while_reading
        response = client.post(
            "/api/sources/42/series-analysis/ai",
            json={"document_ids": [1], "consent_to_send": True},
        )
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "series_analysis_documents_excluded"
        ai_source.assert_not_awaited()
    finally:
        source_db.close()


def _configure_database(app, tmp_path) -> str:
    database_path = str(tmp_path / "document-sources.db")
    config_path = tmp_path / "statements.yaml"
    config_path.write_text(
        "\n".join(
            [
                "source:",
                "  mode: paperless",
                "  paperless_url: http://paperless.test",
                "runtime:",
                f"  database_path: '{database_path}'",
            ]
        ),
        encoding="utf-8",
    )
    app.state.statement_tracker_config = str(config_path)
    app.state.statement_tracker_config_loaded = None
    return database_path


def test_series_payment_settings_validate_discovered_accounts(
    client, app, mock_paperless, tmp_path
):
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "Bills", "kind": "bill"},
    ).json()
    database = Database(database_path)
    with database.connect() as connection:
        for account_id, active, kind in [
            ("active", 1, "accountStatementCandidate"),
            ("inactive", 0, "accountStatementCandidate"),
            ("obligation", 1, "recurringDocumentCandidate"),
        ]:
            connection.execute(
                """INSERT INTO external_document_candidates (
                    id, deployment_id, connector_ref, series_ref, source_generation,
                    source_as_of, kind, active, display_hint, confidence, basis_json
                ) VALUES (?, ?, 'tyrion', ?, 'test', '2026-10-19T00:00:00Z', ?, ?, ?, 0.9, '[]')""",
                (
                    account_id,
                    paperless_deployment_identity("http://paperless.test"),
                    account_id,
                    kind,
                    active,
                    account_id,
                ),
            )
    database.close()
    url = f"/api/series/{series['id']}"
    for invalid in ("missing", "inactive", "obligation"):
        assert client.patch(url, json={"paid_from_account_id": invalid}).status_code == 409
    assert client.patch(url, json={"expected_payment_mode": "paid"}).status_code == 422
    manual = client.patch(url, json={"expected_payment_mode": "manual"})
    assert manual.status_code == 200, manual.text
    assert client.get("/api/series").json()[0]["expected_payment_mode"] == "manual"
    response = client.patch(
        url, json={"paid_from_account_id": "active", "expected_payment_mode": "not_applicable"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["paid_from_account_id"] == "active"
    assert client.get("/api/series").json()[0]["expected_payment_mode"] == "not_applicable"
    assert (
        client.patch(url, json={"paid_from_account_id": None}).json()["paid_from_account_id"]
        is None
    )
    assert client.patch(url, json={"tyrion_payee_ref": "unknown"}).status_code == 409
    assert client.patch(url, json={"tyrion_payee_name": "Typed"}).status_code == 409
    category = {"monarch_category_id": "c1", "monarch_category_name": "Power"}
    assert client.patch(url, json=category).status_code == 200
    saved = client.get("/api/series").json()[0]
    assert (saved["monarch_category_id"], saved["monarch_category_name"]) == ("c1", "Power")


def test_paid_from_suggestion_uses_only_recorded_posted_payments(
    client, app, mock_paperless, tmp_path
):
    from datetime import date, datetime

    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        DocumentPaymentEvidenceLink,
        Obligation,
        ObligationPaymentEdge,
        PaymentEvidence,
        get_session,
    )

    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Utility"}]
    mock_paperless.list_documents.return_value = [
        {"id": 101, "correspondent": 42},
        {"id": 102, "correspondent": 42},
    ]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "Bills", "kind": "bill"},
    ).json()
    assigned = client.post(f"/api/series/{series['id']}/members", json={"document_ids": [101, 102]})
    assert assigned.status_code == 200, assigned.text
    database = Database(database_path)
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO external_document_candidates (
                id, deployment_id, connector_ref, series_ref, source_generation,
                source_as_of, kind, active, display_hint, account_name, account_last_four,
                confidence, basis_json
            ) VALUES ('checking', ?, 'tyrion', 'checking', 'test', '2026-10-19T00:00:00Z',
                'accountStatementCandidate', 1, 'Checking', 'Checking', '1234', 0.9, '[]')""",
            (paperless_deployment_identity("http://paperless.test"),),
        )
    database.close()

    def link(ref, document_id, state="confirmed", posted="posted", name="Checking", four="1234"):
        return DocumentPaymentEvidenceLink(
            id=f"{ref}-{document_id}",
            document_id=document_id,
            transaction_ref=ref,
            state=state,
            candidate={
                "transactionState": posted,
                "transactionDate": "2026-01-05",
                "accountDisplayName": name,
                "accountLastFour": four,
            },
        )

    with get_session() as db:
        db.add(Obligation(id="obligation"))
        db.add(
            Action(
                id=1,
                document_id=101,
                document_title="Bill",
                title="Pay bill",
                action_type="PAY",
                status="pending",
                obligation_id="obligation",
            )
        )
        for ref, confirmed in [("shared", True), ("unconfirmed", False)]:
            db.add(
                PaymentEvidence(
                    id=ref,
                    source_system="tyrion_bill_match",
                    connector_ref="synthetic",
                    evidence_ref=ref,
                    kind="transaction",
                    source_state="available",
                    transaction_ref=ref,
                    match_state="matched",
                    payment_status="paid",
                    source_generation="run",
                    source_as_of=datetime(2026, 1, 6),
                    evidence_date=date(2026, 1, 5),
                    account_display_name="Checking",
                    account_last_four="1234",
                    payload_digest=ref,
                )
            )
            db.add(
                ObligationPaymentEdge(
                    id=ref,
                    obligation_id="obligation",
                    evidence_id=ref,
                    state="active",
                    manual_precedence=confirmed,
                )
            )
        db.add_all(
            [
                link("shared", 102),
                link("other", 102, name="Old Card", four=None),
                link("rejected", 101, state="rejected"),
                link("pending", 101, posted="pending"),
                link("elsewhere", 999),
            ]
        )
        db.commit()

    result = client.get(f"/api/series/{series['id']}/paid-from-suggestion")
    assert result.status_code == 200, result.text
    assert result.json() == {
        "accounts": [
            {
                "account_display_name": name,
                "account_last_four": four,
                "account_id": account_id,
                "transactions": [{"transaction_date": "2026-01-05", "document_ids": ids}],
            }
            for name, four, account_id, ids in [
                ("Checking", "1234", "checking", [101, 102]),
                ("Old Card", None, None, [102]),
            ]
        ],
        "unidentified_count": 0,
    }
    assert client.get("/api/series/missing/paid-from-suggestion").status_code == 404
    assert client.get("/api/series").json()[0]["paid_from_account_id"] is None


def test_source_activity_uses_current_document_ids_and_keeps_payment_states_distinct(
    client, app, mock_paperless, tmp_path
):
    from datetime import date, datetime

    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        DocumentPaymentCheck,
        DocumentPaymentEvidenceLink,
        Obligation,
        ObligationPaymentEdge,
        PaymentEvidence,
        PaymentTagEvidence,
        get_session,
    )

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.list_documents.return_value = [
        {"id": 101, "correspondent": 42},
        {"id": 102, "correspondent": 42},
        {"id": 999, "correspondent": 99},
    ]
    assert client.post("/api/sources/sync").status_code == 200
    with get_session() as db:
        db.add(Obligation(id="obligation"))
        db.add_all(
            [
                Action(
                    id=1,
                    document_id=101,
                    document_title="Bill",
                    title="Pay bill",
                    action_type="PAY",
                    status="pending",
                    obligation_id="obligation",
                    updated_at=datetime(2026, 1, 4),
                ),
                Action(
                    id=2,
                    document_id=102,
                    document_title="Notice",
                    title="Review notice",
                    action_type="REVIEW",
                    status="completed",
                    completed_at=datetime(2026, 1, 3),
                    updated_at=datetime(2026, 1, 5),
                ),
                Action(
                    id=3,
                    document_id=999,
                    document_title="Other",
                    title="Other action",
                    correspondent="Example Bank",
                    action_type="PAY",
                    status="completed",
                    completed_at=datetime(2026, 2, 1),
                    updated_at=datetime(2026, 2, 1),
                ),
                Action(
                    id=4,
                    document_id=101,
                    document_title="Bill",
                    title="Review notice",
                    action_type="REVIEW",
                    status="pending",
                    updated_at=datetime(2026, 1, 2),
                ),
            ]
        )
        for evidence_id, as_of, payment_status in [
            ("possible", datetime(2026, 1, 6), "pending"),
            ("recorded", datetime(2026, 1, 7), "paid"),
        ]:
            db.add(
                PaymentEvidence(
                    id=evidence_id,
                    source_system="tyrion_bill_match",
                    connector_ref="synthetic",
                    evidence_ref=evidence_id,
                    kind="transaction",
                    source_state="available",
                    transaction_ref=evidence_id,
                    match_state="ambiguous" if evidence_id == "possible" else "matched",
                    payment_status=payment_status,
                    source_generation="run",
                    source_as_of=as_of,
                    evidence_date=date(2026, 1, 2),
                    payload_digest=evidence_id,
                )
            )
        db.add_all(
            [
                ObligationPaymentEdge(
                    id="p",
                    obligation_id="obligation",
                    evidence_id="possible",
                    state="proposed",
                    manual_precedence=False,
                ),
                ObligationPaymentEdge(
                    id="r",
                    obligation_id="obligation",
                    evidence_id="recorded",
                    state="active",
                    manual_precedence=True,
                    updated_at=datetime(2026, 1, 8),
                ),
                DocumentPaymentCheck(
                    document_id=102,
                    status="completed",
                    checked_at=datetime(2026, 1, 9),
                    response_payload={
                        "candidates": [
                            {
                                "transactionRef": "candidate",
                                "transactionState": "posted",
                                "transactionDate": "2026-01-05",
                            },
                            {
                                "transactionRef": "rejected",
                                "transactionState": "posted",
                                "transactionDate": "2026-01-05",
                            },
                            {
                                "transactionRef": "candidate-2",
                                "transactionState": "posted",
                                "transactionDate": "2026-01-05",
                            },
                        ]
                    },
                ),
                DocumentPaymentEvidenceLink(
                    id="rejected",
                    document_id=102,
                    transaction_ref="rejected",
                    state="rejected",
                    candidate={},
                ),
                DocumentPaymentEvidenceLink(
                    id="confirmed",
                    document_id=102,
                    transaction_ref="confirmed",
                    state="confirmed",
                    candidate={"transactionState": "posted", "transactionDate": "2026-01-03"},
                    updated_at=datetime(2026, 1, 7),
                ),
                PaymentTagEvidence(
                    document_id=101,
                    paid=True,
                    checked_at=datetime(2026, 1, 3),
                    refresh_failed=True,
                ),
                PaymentTagEvidence(
                    document_id=999,
                    paid=True,
                    checked_at=datetime(2026, 2, 1),
                ),
            ]
        )
        db.commit()
    result = client.get("/api/sources/42/activity")
    assert result.status_code == 200, result.text
    activity = result.json()
    assert activity["action"]["title"] == "Review notice"
    assert activity["completed_action"]["action_id"] == 2
    assert activity["possible_payment"]["source"] == "document_payment_check"
    assert activity["possible_payment"]["document_id"] == 102
    assert activity["recorded_payment"]["status"] == "paid"
    assert activity["recorded_payment"]["action_id"] == 1
    assert activity["paid_tag"]["document_id"] == 101
    assert activity["paid_tag"]["refresh_failed"] is True
    assert [action["action_id"] for action in activity["pending_actions"]] == [1, 4]
    assert activity["payment_reviews"] == [
        {"action_id": 1, "document_id": 101, "candidate_count": 1},
        {"action_id": None, "document_id": 102, "candidate_count": 2},
    ]
    with get_session() as db:
        assert db.get(Action, 1).status == "pending"
        assert db.get(ObligationPaymentEdge, "p").state == "proposed"
        db.get(DocumentPaymentCheck, 102).status = "source_unavailable"
        db.get(DocumentPaymentEvidenceLink, "confirmed").updated_at = datetime(2026, 1, 10)
        db.commit()
    activity = client.get("/api/sources/42/activity").json()
    assert activity["possible_payment"]["action_id"] == 1
    assert activity["payment_reviews"] == [
        {"action_id": 1, "document_id": 101, "candidate_count": 1}
    ]
    assert activity["recorded_payment"]["source"] == "document_payment_check"
    assert activity["recorded_payment"]["status"] == "posted"
    assert [bill["action_id"] for bill in activity["bills"]] == [1]
    assert activity["bills"][0]["receipt_document_ids"] == []


def test_source_activity_bills_list_only_included_receipts(client, app, mock_paperless, tmp_path):
    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        Obligation,
        ObligationDocument,
        get_session,
    )

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.list_documents.return_value = [
        {"id": document_id, "correspondent": 42} for document_id in (101, 102, 103)
    ]
    assert client.post("/api/sources/sync").status_code == 200
    with get_session() as db:
        db.add(Obligation(id="obligation", currency="USD"))
        db.add(
            Action(
                id=1,
                document_id=101,
                document_title="Bill",
                title="Pay bill",
                action_type="PAY",
                status="completed",
                amount=12.5,
                obligation_id="obligation",
            )
        )
        db.add_all(
            [
                ObligationDocument(
                    obligation_id="obligation",
                    document_id=document_id,
                    role=role,
                    excluded=excluded,
                )
                for document_id, role, excluded in (
                    (101, "bill", False),
                    (102, "receipt", False),
                    (103, "receipt", True),
                )
            ]
        )
        db.commit()

    bill = client.get("/api/sources/42/activity").json()["bills"][0]

    assert (bill["status"], bill["amount"], bill["currency"]) == ("completed", 12.5, "USD")
    assert bill["receipt_document_ids"] == [102]


def test_desk_state_persists_standalone_documents_per_source(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200

    assert client.put("/api/sources/42/standalone-documents/101").status_code == 204
    assert client.put("/api/sources/42/standalone-documents/101").status_code == 204
    assert client.get("/api/sources/42/desk").json()["standalone_document_ids"] == [101]
    assert client.delete("/api/sources/42/standalone-documents/101").status_code == 204
    assert client.get("/api/sources/42/desk").json()["standalone_document_ids"] == []
    assert client.put("/api/sources/999/standalone-documents/101").status_code == 404


def test_desk_state_reports_which_documents_were_read(client, app, mock_paperless, tmp_path):
    import json
    from datetime import datetime

    from doc_intelligence_hub.modules.triage.database import (
        MetadataExtractionRun,
        get_session,
        init_db,
    )

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    init_db()
    amount = {"fields": [{"field_name": "document_amount", "proposed_value": 5}]}
    with get_session() as db:
        for document_id, correspondent_id, status, result in (
            (101, 42, "succeeded", amount),
            (102, 42, "no_suggestions", {"fields": []}),
            (103, 42, "failed", None),
            (104, 99, "succeeded", amount),
        ):
            db.merge(
                MetadataExtractionRun(
                    document_id=document_id,
                    correspondent_id=correspondent_id,
                    status=status,
                    attempted_at=datetime(2026, 1, 1),
                    result_json=json.dumps(result) if result else None,
                )
            )
        db.commit()

    states = client.get("/api/sources/42/desk").json()["amount_states"]

    assert states == {"101": "suggested", "102": "none"}


def test_source_activity_surfaces_paperless_failure(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    mock_paperless.list_documents.side_effect = RuntimeError("Paperless unavailable")
    assert client.get("/api/sources/42/activity").status_code != 200


def test_source_activity_deduplicates_payment_reviews_across_batches(app, tmp_path):
    from datetime import datetime

    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
        Obligation,
        ObligationPaymentEdge,
        PaymentEvidence,
        get_session,
    )
    from doc_intelligence_hub.modules.document_sources.activity import source_activity

    _configure_database(app, tmp_path)
    with get_session() as db:
        db.add(Obligation(id="shared"))
        db.add_all(
            [
                Action(
                    id=1,
                    document_id=1,
                    document_title="Bill",
                    title="Pay",
                    action_type="PAY",
                    status="pending",
                    obligation_id="shared",
                ),
                Action(
                    id=2,
                    document_id=501,
                    document_title="Bill",
                    title="Pay",
                    action_type="PAY",
                    status="pending",
                    obligation_id="shared",
                ),
                PaymentEvidence(
                    id="evidence",
                    source_system="tyrion_bill_match",
                    connector_ref="test",
                    evidence_ref="evidence",
                    kind="transaction",
                    source_state="available",
                    transaction_ref="transaction",
                    match_state="ambiguous",
                    payment_status="pending",
                    source_generation="run",
                    source_as_of=datetime(2026, 1, 1),
                    payload_digest="digest",
                ),
                ObligationPaymentEdge(
                    id="edge",
                    obligation_id="shared",
                    evidence_id="evidence",
                    state="proposed",
                    manual_precedence=False,
                ),
            ]
        )
        db.commit()
        result = source_activity(db, set(range(1, 502)))
    assert result["payment_reviews"] == [{"action_id": 1, "document_id": 1, "candidate_count": 1}]


def test_guided_series_setup_is_atomic_idempotent_and_recoverable(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.list_documents.return_value = [{"id": 1}, {"id": 2}]
    client.post("/api/sources/sync")
    body = {
        "request_id": "setup-1",
        "series": {
            "source_correspondent_id": 42,
            "name": "Tax forms",
            "kind": "tax_document",
            "document_ids": [2, 1],
        },
        "schedule": {
            "expectation_mode": "one_off",
            "status": "confirmed",
            "monitoring_mode": "deadline",
            "calendar_rule": {
                "rule_type": "one_off",
                "occurrence_id": "tax-2026",
                "due_start": "2026-03-01",
                "due_end": "2026-03-31",
                "occurrence_status": "pending",
            },
            "evidence": {"source": "user"},
        },
        "disposition": "expectations_configured",
    }
    created = client.post("/api/series/setup", json=body)
    assert created.status_code == 201, created.text
    result = created.json()
    assert result["series"]["document_ids"] == [1, 2]
    assert result["series"]["name"] == "Tax forms"
    assert "name" not in result["series"]["schedule"]
    assert "expectation" not in result
    assert client.get("/api/sources/42").json()["disposition"] == "expectations_configured"
    mock_paperless.list_documents.side_effect = RuntimeError("offline")
    assert client.post("/api/series/setup", json=body).json() == result
    assert client.get("/api/series/setup-requests/setup-1").json() == result
    reused = client.post("/api/series/setup", json={**body, "disposition": None})
    assert reused.status_code == 409
    assert reused.json()["error"]["code"] == "policy_conflict"
    assert client.get("/api/series/setup-requests/setup-1").json() == result
    assert client.post("/api/series/setup-requests/setup-1/check", json=body).json() == result
    wrong_check = client.post(
        "/api/series/setup-requests/setup-1/check", json={**body, "disposition": None}
    )
    assert wrong_check.status_code == 409
    assert wrong_check.json()["error"]["code"] == "policy_conflict"
    assert len(client.get("/api/series?correspondent_id=42").json()) == 1
    assert client.get("/api/series?correspondent_id=42").json()[0]["schedule"] is not None
    mock_paperless.list_documents.side_effect = None

    failed = client.post(
        "/api/series/setup",
        json={
            "request_id": "failed",
            "series": {"source_correspondent_id": 42, "name": "Empty", "kind": "record"},
            "schedule": {
                "expectation_mode": "irregular",
                "evidence": {"source": "user"},
                "acquisition_source_id": "missing",
            },
        },
    )
    assert failed.status_code == 404
    assert failed.json()["error"]["code"] == "series_setup_rejected"
    failed_recovery = client.get("/api/series/setup-requests/failed")
    assert failed_recovery.status_code == 404
    assert failed_recovery.json()["error"]["code"] == "series_setup_rejected"
    assert len(client.get("/api/series?correspondent_id=42").json()) == 1
    empty = client.post(
        "/api/series/setup",
        json={
            "request_id": "empty",
            "series": {"source_correspondent_id": 42, "name": "Empty", "kind": "record"},
        },
    )
    assert empty.status_code == 201
    assert empty.json()["series"]["schedule"] is None
    assert empty.json()["series"]["document_ids"] == []


def test_cancel_guided_setup_blocks_late_writes_and_preserves_saved_results(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    body = {
        "request_id": "cancel-me",
        "series": {"source_correspondent_id": 42, "name": "Invoices", "kind": "invoice"},
    }

    invalid = {
        **body,
        "schedule": {
            "expectation_mode": "irregular",
            "title_convention": {
                "template": "{invoice_number}",
                "date_basis": "period",
                "example": "INV-1",
            },
            "evidence": {"source": "user"},
        },
    }
    assert client.post("/api/series/setup", json=invalid).status_code == 422
    assert (
        client.post("/api/series/setup-requests/cancel-me/check", json=invalid).status_code == 422
    )
    cancel_url = "/api/series/setup-requests/cancel-me/cancel"
    assert client.post(cancel_url).status_code == 204
    assert client.post(cancel_url).status_code == 204
    assert client.post("/api/series/setup", json=body).status_code == 409
    assert client.get("/api/series?correspondent_id=42").json() == []

    created = client.post("/api/series/setup", json={**body, "request_id": "saved"})
    assert created.status_code == 201, created.text
    assert client.post("/api/series/setup-requests/saved/cancel").status_code == 409
    assert client.get("/api/series/setup-requests/saved").json() == created.json()


def test_account_guided_setup_links_atomically_and_recovers(client, app, mock_paperless, tmp_path):
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    deployment = paperless_deployment_identity("http://paperless.test")
    database = Database(database_path)
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO external_document_candidates (
                id, deployment_id, connector_ref, series_ref, source_generation,
                source_as_of, kind, active, display_hint, confidence, basis_json
            ) VALUES (?, ?, 'tyrion', 'account', 'test', '2026-10-19T00:00:00Z',
                      'accountStatementCandidate', 1, 'Account', 0.9, '[]')""",
            ("account", deployment),
        )
    database.close()
    relationship_url = "/api/external-signals/account/relationship"
    assert (
        client.put(
            relationship_url,
            json={"source_correspondent_id": 42, "resolution": "linked", "safe_label": "Checking"},
        ).status_code
        == 200
    )
    body = {
        "request_id": "account-setup",
        "series": {"source_correspondent_id": 42, "name": "Checking", "kind": "statement"},
        "signal_id": "account",
    }
    response = client.post("/api/series/setup", json=body)
    assert response.status_code == 201, response.text
    result = response.json()
    relationship = client.get("/api/external-signals").json()[0]["relationship"]
    assert relationship["series_ids"] == [result["series"]["id"]]
    assert relationship["safe_label"] == "Checking"
    assert client.post("/api/series/setup", json=body).json() == result
    assert client.get("/api/series/setup-requests/account-setup").json() == result
    second = client.post("/api/series/setup", json={**body, "request_id": "second"})
    assert second.status_code == 201
    assert set(client.get("/api/external-signals").json()[0]["relationship"]["series_ids"]) == {
        result["series"]["id"],
        second.json()["series"]["id"],
    }
    failed_schedule = client.post(
        "/api/series/setup",
        json={
            **body,
            "request_id": "failed-account-setup",
            "schedule": {
                "expectation_mode": "irregular",
                "evidence": {"source": "user"},
                "acquisition_source_id": "missing",
            },
        },
    )
    assert failed_schedule.status_code == 404
    assert len(client.get("/api/series?correspondent_id=42").json()) == 2
    assert len(client.get("/api/external-signals").json()[0]["relationship"]["series_ids"]) == 2
    assert (
        client.get("/api/series/setup-requests/failed-account-setup").json()["error"]["code"]
        == "series_setup_rejected"
    )

    database = Database(database_path)
    with database.connect() as connection:
        connection.execute(
            "UPDATE external_document_candidates SET active = 0 WHERE id = 'account'"
        )
    database.close()
    assert (
        client.post("/api/series/setup", json={**body, "request_id": "inactive"}).status_code == 409
    )
    database = Database(database_path)
    with database.connect() as connection:
        connection.execute(
            "UPDATE external_document_candidates SET active = 1 WHERE id = 'account'"
        )
    database.close()
    assert (
        client.put(
            relationship_url, json={"source_correspondent_id": 42, "resolution": "not_expected"}
        ).status_code
        == 200
    )
    failed = client.post("/api/series/setup", json={**body, "request_id": "stale"})
    assert failed.status_code == 409
    assert failed.json()["error"]["code"] == "series_setup_rejected"
    assert len(client.get("/api/series?correspondent_id=42").json()) == 2
    recovery = client.get("/api/series/setup-requests/stale")
    assert recovery.status_code == 409
    assert recovery.json()["error"]["code"] == "series_setup_rejected"


def test_guided_setup_rejection_is_durable_and_blocks_delayed_requests(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    mock_paperless.list_documents.return_value = []
    client.post("/api/sources/sync")
    body = {
        "request_id": "rejected-setup",
        "series": {
            "source_correspondent_id": 42,
            "name": "Statements",
            "kind": "statement",
            "document_ids": [1],
        },
    }
    rejected = client.post("/api/series/setup", json=body)
    assert rejected.status_code == 409
    assert rejected.json()["error"]["code"] == "series_setup_rejected"
    checked = client.post("/api/series/setup-requests/rejected-setup/check", json=body)
    assert checked.status_code == 409
    assert checked.json()["error"]["code"] == "series_setup_rejected"
    wrong_check = client.post(
        "/api/series/setup-requests/rejected-setup/check",
        json={**body, "series": {**body["series"], "name": "Other"}},
    )
    assert wrong_check.status_code == 409
    assert wrong_check.json()["error"]["code"] == "policy_conflict"
    assert client.get("/api/series?correspondent_id=42").json() == []
    mock_paperless.list_documents.return_value = [{"id": 1}]
    delayed = client.post("/api/series/setup", json=body)
    assert delayed.status_code == 409
    assert delayed.json()["error"]["code"] == "series_setup_rejected"
    reused = client.post(
        "/api/series/setup", json={**body, "series": {**body["series"], "name": "Other"}}
    )
    assert reused.status_code == 409
    assert reused.json()["error"]["code"] == "policy_conflict"
    assert client.get("/api/series?correspondent_id=42").json() == []
    assert (
        client.post("/api/series/setup", json={**body, "request_id": "corrected-setup"}).status_code
        == 201
    )


def test_guided_setup_accepts_legacy_null_expectation_retries(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    body = {
        "request_id": "legacy-analysis",
        "series": {"source_correspondent_id": 42, "name": "Records", "kind": "record"},
        "expectation": None,
    }
    created = client.post("/api/series/setup", json=body)
    assert created.status_code == 201
    assert client.post("/api/series/setup", json=body).json() == created.json()
    assert (
        client.post("/api/series/setup-requests/legacy-analysis/check", json=body).json()
        == created.json()
    )
    assert client.post("/api/series/setup", json={**body, "expectation": {}}).status_code == 422


def test_guided_setup_rolls_back_when_disposition_is_invalid(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    response = client.post(
        "/api/series/setup",
        json={
            "request_id": "invalid-disposition",
            "series": {"source_correspondent_id": 42, "name": "Empty", "kind": "record"},
            "disposition": "expectations_configured",
        },
    )
    assert response.status_code == 409
    assert client.get("/api/series?correspondent_id=42").json() == []
    assert client.get("/api/sources/42").json()["review_state"] == "needs_review"


def test_guided_setup_rejects_unreliable_cadence(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    body = {
        "request_id": "unsafe",
        "series": {"source_correspondent_id": 42, "name": "Policy", "kind": "record"},
        "schedule": {
            "expectation_mode": "recurring",
            "status": "confirmed",
            "monitoring_mode": "presence",
            "cadence": {"frequency": "quarterly"},
            "evidence": {"source": "user"},
        },
    }
    assert client.post("/api/series/setup", json=body).status_code == 409
    body["schedule"]["cadence"] = {"frequency": "annual"}
    assert client.post("/api/series/setup", json=body).status_code == 409
    body["schedule"]["cadence"] = {"frequency": "semi_annual"}
    assert client.post("/api/series/setup", json=body).status_code == 409
    body["schedule"]["monitoring_mode"] = "none"
    assert client.post("/api/series/setup", json=body).status_code == 409
    body["schedule"]["cadence"] = {"frequency": "quarterly"}
    assert client.post("/api/series/setup", json=body).status_code == 409
    body["schedule"]["monitoring_mode"] = "presence"
    body["schedule"]["cadence"] = {"frequency": "monthly", "grace_period_days": 5}
    body["schedule"]["grace_period_days"] = 5
    assert client.post("/api/series/setup", json=body).status_code == 422
    assert client.get("/api/series?correspondent_id=42").json() == []


def test_guided_setup_persists_explicit_quarterly_and_annual_anchors(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    for frequency, month in (("quarterly", 2), ("semi_annual", 5), ("annual", 11)):
        body = {
            "request_id": f"anchor-{frequency}",
            "series": {"source_correspondent_id": 42, "name": frequency, "kind": "record"},
            "schedule": {
                "expectation_mode": "recurring",
                "status": "confirmed",
                "monitoring_mode": "presence",
                "covered_period_convention": "start_date"
                if frequency == "quarterly"
                else "end_date",
                "cadence": {
                    "frequency": frequency,
                    "expected_day": 15,
                    "anchor": {"version": 1, "month": month},
                },
                "evidence": {"source": "user"},
            },
        }
        response = client.post("/api/series/setup", json=body)
        assert response.status_code == 201, response.text
        expectation = response.json()["series"]["schedule"]
        assert expectation["cadence"]["anchor"] == {"version": 1, "month": month}
        assert response.json()["series"]["schedule_review_required"] is False
        assert expectation["covered_period_convention"] == (
            "start_date" if frequency == "quarterly" else "end_date"
        )
        assert client.post("/api/series/setup", json=body).json() == response.json()
        stored = client.get("/api/series?correspondent_id=42").json()
        assert any(
            item["id"] == response.json()["series"]["id"]
            and item["schedule"]["cadence"]["anchor"] == {"version": 1, "month": month}
            for item in stored
        )
        updated = client.patch(
            f"/api/series/{response.json()['series']['id']}/schedule",
            json={"acquisition_notes": "Portal"},
        )
        assert updated.status_code == 200
        assert (
            updated.json()["schedule"]["covered_period_convention"]
            == expectation["covered_period_convention"]
        )
        assert updated.json()["schedule"]["cadence"]["anchor"] == expectation["cadence"]["anchor"]
        changed = client.patch(
            f"/api/series/{response.json()['series']['id']}/schedule",
            json={"covered_period_convention": "ask_me"},
        )
        assert changed.status_code == 200
        assert changed.json()["schedule"]["covered_period_convention"] == "ask_me"
        assert changed.json()["schedule"]["cadence"]["anchor"] == expectation["cadence"]["anchor"]
        assert (
            client.patch(
                f"/api/series/{response.json()['series']['id']}/schedule",
                json={"covered_period_convention": "invented"},
            ).status_code
            == 422
        )


def test_series_schedule_accepts_existing_unmonitored_cadence(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    for frequency in ("quarterly", "annual"):
        series = client.post(
            "/api/series", json={"source_correspondent_id": 42, "name": frequency, "kind": "record"}
        ).json()
        expectation = _post_series_schedule(
            client,
            json={
                "source_correspondent_id": 42,
                "series_id": series["id"],
                "kind": "record",
                "expectation_mode": "recurring",
                "status": "confirmed",
                "cadence": {"frequency": frequency},
                "monitoring_mode": "none",
                "fulfillment_rule": {"match_series": False},
                "evidence": {"source": "user"},
            },
        )
        assert expectation.status_code == 201
        updated = client.patch(
            f"/api/series/{series['id']}/schedule", json={"acquisition_notes": "Portal"}
        )
        assert updated.status_code == 200
        assert updated.json()["schedule"]["cadence"] == expectation.json()["schedule"]["cadence"]
    assert len(client.get("/api/series").json()) == 2
    assert all(item["schedule"] is not None for item in client.get("/api/series").json())


def test_guarded_series_schedule_api_rejects_stale_subsection_save(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series", json={"source_correspondent_id": 42, "name": "A", "kind": "record"}
    ).json()
    created = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "kind": "record",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly"},
            "monitoring_mode": "none",
            "fulfillment_rule": {"match_series": False},
            "evidence": {"source": "user"},
        },
    ).json()
    url = f"/api/series/{series['id']}/schedule/guarded"
    revision = created["schedule_updated_at"]
    first = client.patch(
        url, json={"expected_updated_at": revision, "update": {"importance": "important"}}
    )
    assert first.status_code == 200
    assert first.json()["schedule"]["cadence"] == created["schedule"]["cadence"]
    stale = client.patch(
        url, json={"expected_updated_at": revision, "update": {"acquisition_notes": "Old"}}
    )
    assert stale.status_code == 409
    assert client.get("/api/series").json()[0]["schedule"]["acquisition_notes"] is None


def test_annual_period_reset_requires_confirmation_and_fresh_preview(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "A", "kind": "record", "document_ids": [1]},
    ).json()
    created = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "kind": "record",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "annual", "anchor": {"version": 1, "month": 7}},
            "monitoring_mode": "presence",
            "evidence": {"source": "user"},
        },
    ).json()
    base = f"/api/series/{series['id']}"
    assert client.post(f"{base}/members/1/period-suggestions/2025/dismiss").status_code == 200
    update = {"cadence": {**created["schedule"]["cadence"], "annual_period_timing": "start"}}
    payload = {"expected_updated_at": created["schedule_updated_at"], "update": update}
    assert client.patch(f"{base}/schedule/guarded", json=payload).status_code == 409
    preview = client.get(f"{base}/schedule/annual-reset-preview").json()
    assert preview["dismissed_suggestions"] == 1
    assert client.post(f"{base}/members/1/period-suggestions/2024/dismiss").status_code == 200
    assert (
        client.patch(
            f"{base}/schedule/guarded",
            json={**payload, "annual_reset_revision": preview["revision"]},
        ).status_code
        == 409
    )
    preview = client.get(f"{base}/schedule/annual-reset-preview").json()
    assert preview["dismissed_suggestions"] == 2
    result = client.patch(
        f"{base}/schedule/guarded", json={**payload, "annual_reset_revision": preview["revision"]}
    )
    assert result.status_code == 200, result.text
    assert result.json()["schedule"]["cadence"]["annual_period_timing"] == "start"
    assert result.json()["document_ids"] == [1]
    assert client.get(f"{base}/assignments").json()[0]["dismissed_period_suggestions"] == []


def test_standalone_attachment_endpoint_is_removed(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "Series", "kind": "record"},
    ).json()
    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "kind": "record",
            "expectation_mode": "irregular",
            "fulfillment_rule": {"match_series": False},
            "evidence": {"source": "user"},
        },
    ).json()
    url = f"/api/series/{series['id']}/attach-expectation"
    attached = client.post(url, json={"expectation_id": expectation["id"]})
    assert attached.status_code == 404
    assert client.get("/api/series").json()[0]["name"] == "Series"
    assert client.get("/api/expectations").status_code == 404
    assert client.post("/api/expectations", json={}).status_code == 404
    assert client.patch("/api/expectations/old", json={}).status_code == 404
    assert client.get("/api/expectations/old/coverage-eligibility").status_code == 404
    assert client.post("/api/expectations/old/policy-preview").status_code == 404
    assert client.post("/api/expectations/old/policy-apply", json={}).status_code == 404
    assert client.get("/api/series/resolve-id?series_id=legacy").status_code == 405


def test_guided_setup_creates_series_schedule_and_retry_is_idempotent(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    body = {
        "request_id": "attach-existing",
        "series": {"source_correspondent_id": 42, "name": "Series", "kind": "record"},
        "schedule": {
            "expectation_mode": "irregular",
            "status": "confirmed",
            "fulfillment_rule": {"match_series": False},
            "evidence": {"source": "user"},
            "acquisition_notes": "Preserve this",
        },
        "disposition": "expectations_configured",
    }
    response = client.post("/api/series/setup", json=body)
    assert response.status_code == 201, response.text
    result = response.json()
    assert result["series"]["name"] == "Series"
    assert "name" not in result["series"]["schedule"]
    assert result["series"]["schedule"]["acquisition_notes"] == "Preserve this"
    assert client.get("/api/sources/42").json()["disposition"] == "expectations_configured"
    assert client.post("/api/series/setup", json=body).json() == result
    assert client.get("/api/series/setup-requests/attach-existing").json() == result
    assert len(client.get("/api/series?correspondent_id=42").json()) == 1
    assert client.get("/api/series?correspondent_id=42").json()[0]["schedule"] is not None
    assert (
        client.post(
            "/api/series/setup", json={**body, "series": {**body["series"], "name": "Different"}}
        ).status_code
        == 409
    )
    assert (
        client.post(
            "/api/series/setup", json={**body, "standalone_expectation_id": "other"}
        ).status_code
        == 422
    )
    series_id = result["series"]["id"]
    preview = client.get(f"/api/series/{series_id}/deletion-preview").json()
    assert (
        client.post(
            f"/api/series/{series_id}/delete", json={"revision": preview["revision"]}
        ).status_code
        == 204
    )
    assert client.post("/api/series/setup", json=body).status_code == 409
    assert client.get("/api/series/setup-requests/attach-existing").status_code == 409
    assert client.get("/api/series?correspondent_id=42").json() == []
    recreated = client.post(
        "/api/series/setup", json={**body, "request_id": "deliberate-new-setup"}
    )
    assert recreated.status_code == 201
    assert recreated.json()["series"]["id"] != series_id


def test_guided_setup_rejects_moving_an_existing_schedule(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [
        {"id": 42, "name": "Bank"},
        {"id": 84, "name": "Other"},
    ]
    client.post("/api/sources/sync")
    original = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "Original", "kind": "record"},
    ).json()
    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": original["id"],
            "kind": "record",
            "expectation_mode": "irregular",
            "fulfillment_rule": {"match_series": False},
            "evidence": {"source": "user"},
        },
    ).json()
    body = {
        "request_id": "bad-attachment",
        "series": {"source_correspondent_id": 84, "name": "Series", "kind": "record"},
        "standalone_expectation_id": expectation["id"],
    }
    assert client.post("/api/series/setup", json=body).status_code == 422
    body["series"] = {"source_correspondent_id": 42, "name": "Series", "kind": "statement"}
    assert client.post("/api/series/setup", json=body).status_code == 422
    body["series"]["kind"] = "record"
    body["standalone_expectation_id"] = "missing"
    assert client.post("/api/series/setup", json=body).status_code == 422
    assert [item["id"] for item in client.get("/api/series").json()] == [original["id"]]
    assert client.get("/api/series/setup-requests/bad-attachment").status_code == 404
    assert client.get("/api/series").json()[0]["schedule"] == expectation["schedule"]
    assert (
        client.post(
            f"/api/series/{original['id']}/attach-expectation",
            json={"expectation_id": expectation["id"]},
        ).status_code
        == 404
    )
    body["standalone_expectation_id"] = expectation["id"]
    assert client.post("/api/series/setup", json=body).status_code == 422
    assert [item["id"] for item in client.get("/api/series").json()] == [original["id"]]


@pytest.mark.parametrize(
    ("disposition", "clear_field"),
    [
        ("no_series_expected", "clear_no_series_expected"),
        ("historical_only", "clear_historical_only"),
    ],
)
def test_source_waiting_preserves_monitoring_and_reopen_can_clear_no_series(
    client, app, mock_paperless, tmp_path, disposition, clear_field
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    recurring_series = client.post(
        "/api/series", json={"source_correspondent_id": 42, "name": "Monthly", "kind": "statement"}
    ).json()["id"]
    one_off_series = client.post(
        "/api/series", json={"source_correspondent_id": 42, "name": "One-time", "kind": "record"}
    ).json()["id"]
    recurring = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": recurring_series,
            "name": "Monthly",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "evidence": {"source": "user"},
            "fulfillment_rule": {"match_series": False},
        },
    )
    one_off = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": one_off_series,
            "name": "One-time",
            "kind": "record",
            "expectation_mode": "one_off",
            "status": "confirmed",
            "monitoring_mode": "deadline",
            "evidence": {"source": "user"},
            "fulfillment_rule": {"match_series": False},
            "calendar_rule": {
                "rule_type": "one_off",
                "occurrence_id": "notice",
                "due_start": "2026-10-01",
                "due_end": "2026-10-31",
                "occurrence_status": "pending",
            },
        },
    )
    assert recurring.status_code == 201, recurring.text
    assert one_off.status_code == 201, one_off.text
    ids = [recurring.json()["id"], one_off.json()["id"]]

    def eligible():
        return [
            client.get(f"/api/series/{item}/schedule/coverage-eligibility").json()["eligible"]
            for item in ids
        ]

    def coverage_states():
        response = client.post(
            "/api/coverage/evaluate",
            json={"as_of": "2026-10-20", "horizon_start": "2026-10-01"},
        )
        assert response.status_code == 200
        return {item["series_id"]: item["state"] for item in response.json()}

    assert (
        client.put(
            "/api/sources/42/disposition", json={"disposition": "expectations_configured"}
        ).status_code
        == 200
    )
    assert eligible() == [True, True]
    before_waiting = coverage_states()
    assert set(before_waiting) == set(ids)
    assert all(state != "unmonitored" for state in before_waiting.values())
    waiting = client.put(
        "/api/sources/42/disposition",
        json={
            "disposition": "waiting_for_history",
            "waiting_revisit_date": "2027-01-01",
            "notes": "Check again",
        },
    )
    assert waiting.status_code == 200
    assert waiting.json()["waiting_monitoring_enabled"] is True
    assert eligible() == [True, True]
    assert coverage_states() == before_waiting
    assert client.post("/api/sources/42/reopen", json={"reason": "manual"}).status_code == 200
    assert eligible() == [True, True]
    assert (
        client.put("/api/sources/42/disposition", json={"disposition": disposition}).status_code
        == 200
    )
    assert eligible() == [False, False]
    assert set(coverage_states().values()) == {"unmonitored"}
    rejected = client.post(
        "/api/sources/42/reopen",
        json={"reason": "new_document", clear_field: True},
    )
    assert rejected.status_code == 422
    assert client.get("/api/sources/42").json()["disposition"] == disposition
    reopened = client.post(
        "/api/sources/42/reopen",
        json={
            "reason": "manual",
            clear_field: True,
        },
    )
    assert reopened.json()["disposition"] is None
    assert reopened.json()["review_state"] == "needs_review"
    assert eligible() == [False, False]
    schedules = client.get("/api/series?correspondent_id=42").json()
    assert {item["id"]: item["schedule"]["monitoring_mode"] for item in schedules} == {
        ids[0]: "presence",
        ids[1]: "deadline",
    }
    assert (
        client.put(
            "/api/sources/42/disposition",
            json={
                "disposition": "waiting_for_history",
                "waiting_revisit_date": "2027-02-01",
            },
        ).json()["waiting_monitoring_enabled"]
        is False
    )
    assert eligible() == [False, False]


def test_historical_only_without_series_can_be_reopened_and_cleared(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Closed account"}]
    client.post("/api/sources/sync")
    saved = client.put(
        "/api/sources/42/disposition",
        json={"disposition": "historical_only", "notes": "Account closed"},
    )
    assert saved.status_code == 200
    assert saved.json()["notes"] == "Account closed"
    assert client.get("/api/series?correspondent_id=42").json() == []
    reopened = client.post("/api/sources/42/reopen", json={"reason": "new_document"})
    assert reopened.json()["review_state"] == "needs_review"
    assert reopened.json()["disposition"] == "historical_only"
    rejected = client.post(
        "/api/sources/42/reopen",
        json={"reason": "manual", "clear_no_series_expected": True},
    )
    assert rejected.status_code == 409
    cleared = client.post(
        "/api/sources/42/reopen", json={"reason": "manual", "clear_historical_only": True}
    )
    assert cleared.status_code == 200
    assert cleared.json()["disposition"] is None
    assert cleared.json()["notes"] == "Account closed"


def test_source_decision_rejects_stale_preview_without_changing_disposition(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series_id = client.post(
        "/api/series", json={"source_correspondent_id": 42, "name": "Monthly", "kind": "statement"}
    ).json()["id"]
    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series_id,
            "name": "Monthly",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "evidence": {"source": "user"},
            "fulfillment_rule": {"match_series": False},
        },
    ).json()
    configured = client.put(
        "/api/sources/42/disposition", json={"disposition": "expectations_configured"}
    ).json()
    condition = {
        "source_updated_at": configured["updated_at"],
        "schedules": [
            {"series_id": series_id, "updated_at": expectation["schedule_updated_at"]},
        ],
    }
    assert (
        client.patch(
            f"/api/series/{series_id}/schedule", json={"acquisition_notes": "Updated"}
        ).status_code
        == 200
    )
    stale = client.put(
        "/api/sources/42/disposition",
        json={
            "disposition": "no_series_expected",
            "if_unchanged": condition,
        },
    )
    assert stale.status_code == 409
    assert client.get("/api/sources/42").json()["disposition"] == "expectations_configured"
    current = client.get("/api/series").json()
    condition["schedules"] = [
        {"series_id": item["id"], "updated_at": item["schedule_updated_at"]}
        for item in current
        if item["schedule"] is not None
    ]
    assert (
        client.put(
            "/api/sources/42/disposition",
            json={
                "disposition": "no_series_expected",
                "if_unchanged": condition,
            },
        ).status_code
        == 200
    )


def test_legacy_waiting_keeps_monitoring_off_during_migration(tmp_path) -> None:
    path = tmp_path / "legacy-waiting.db"
    db = SourceDatabase(path, "deployment")
    db.sync_sources([{"id": 42, "name": "Existing"}])
    db.close()
    with sqlite3.connect(path) as connection:
        connection.execute(
            "UPDATE document_sources SET disposition = 'waiting_for_history' WHERE correspondent_id = 42"
        )
        connection.execute("ALTER TABLE document_sources DROP COLUMN waiting_monitoring_enabled")
    db = SourceDatabase(path, "deployment")
    try:
        source = db.get_source(42)
        assert source is not None
        assert source.disposition == "waiting_for_history"
        assert source.waiting_monitoring_enabled is False
    finally:
        db.close()


def test_source_decisions_do_not_commit_an_existing_transaction(tmp_path) -> None:
    db = SourceDatabase(tmp_path / "source-transaction.db", "deployment")
    try:
        db.sync_sources([{"id": 42, "name": "Existing"}])
        connection = db.connect()
        connection.execute("BEGIN IMMEDIATE")
        db.update_source(42, DocumentSourceUpdate(disposition="no_series_expected"))
        db.reopen_source(42, SourceReopenRequest(reason="manual", clear_no_series_expected=True))
        assert connection.in_transaction
        connection.rollback()
        source = db.get_source(42)
        assert source is not None
        assert source.disposition is None
        assert source.reopen_reasons == ["new_source"]
    finally:
        db.close()


def test_dismiss_date_period_suggestion_is_scoped_and_persistent(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    base = f"/api/series/{series['id']}"
    dismiss = f"{base}/members/1/period-suggestions/2026-01/dismiss"
    assert client.post(dismiss).status_code == 200
    assert client.post(dismiss).status_code == 200
    assignments = client.get(f"{base}/assignments").json()
    assert assignments[0]["dismissed_period_suggestions"] == ["2026-01"]
    assert assignments[1]["dismissed_period_suggestions"] == []
    assert assignments[0]["confirmed"] == []
    quarter = f"{base}/members/2/period-suggestions/2026-Q1/dismiss"
    assert client.post(quarter).status_code == 200
    assert client.post(quarter).status_code == 200
    assert client.get(f"{base}/assignments").json()[1]["dismissed_period_suggestions"] == [
        "2026-Q1"
    ]
    assert client.post(f"{base}/members/2/period-suggestions/2026-13/dismiss").status_code == 409
    assert client.post(f"{base}/members/2/period-suggestions/2026-Q5/dismiss").status_code == 409
    assert client.post(f"{base}/members/2/period-suggestions/0000-Q1/dismiss").status_code == 409
    assert client.post(f"{base}/members/3/period-suggestions/2026-01/dismiss").status_code == 404
    assert (
        client.post("/api/series/unknown/members/1/period-suggestions/2026-01/dismiss").status_code
        == 404
    )
    assert (
        client.put(
            f"{base}/members/1/period",
            json={"document_date": "2026-01-05", "period_key": "2026-01"},
        ).status_code
        == 204
    )
    assert client.post(dismiss).status_code == 409


def test_series_owned_schedule_api(client, app, mock_paperless, tmp_path):
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    assert series["schedule"] is None
    assert (
        client.get(f"/api/series/{series['id']}/schedule/coverage-eligibility").status_code == 404
    )
    assert client.get("/api/series/unknown/schedule/coverage-eligibility").status_code == 404
    assert (
        client.put(
            f"/api/series/{series['id']}/members/1/period",
            json={"document_date": "2020-01-05", "period_key": "2020-01"},
        ).status_code
        == 204
    )
    url = f"/api/series/{series['id']}/schedule"
    payload = {
        "expectation_mode": "recurring",
        "status": "confirmed",
        "cadence": {"frequency": "monthly", "expected_day": 5},
        "monitoring_mode": "presence",
        "evidence": {"source": "user"},
    }
    assert client.post(url, json={**payload, "name": "Separate schedule"}).status_code == 422
    created = client.post(url, json=payload)
    assert created.status_code == 201
    assert "name" not in created.json()["schedule"]
    assert client.get(f"{url}/coverage-eligibility").json() == {"eligible": False}
    assert (
        client.put(
            "/api/sources/42/disposition", json={"disposition": "expectations_configured"}
        ).status_code
        == 200
    )
    assert client.get(f"{url}/coverage-eligibility").json() == {"eligible": True}
    assert client.post(url, json=payload).status_code == 409
    updated = client.patch(url, json={"importance": "critical"})
    assert updated.status_code == 200
    assert updated.json()["schedule"]["importance"] == "critical"
    assert client.patch(url, json={"series_id": None}).status_code == 422
    assignments = client.get(f"/api/series/{series['id']}/assignments").json()
    assert assignments == [
        {
            "document_id": 1,
            "is_member": True,
            "legacy_period": {"period_key": "2020-01", "document_date": "2020-01-05"},
            "confirmed": [],
            "candidates": [],
            "pending": [],
            "dismissed_period_suggestions": [],
        }
    ]
    aggregate = client.get("/api/series/assignments")
    assert aggregate.status_code == 200
    assert aggregate.json() == [{"series_id": series["id"], "assignments": assignments}]
    assert client.get("/api/series/unknown/assignments").status_code == 404
    db = SourceDatabase(database_path, paperless_deployment_identity("http://paperless.test"))
    try:
        policy = db.get_series_expectation(series["id"])
        with db.connect() as conn:
            conn.execute(
                """INSERT INTO coverage_occurrences
                   (id, deployment_id, expectation_id, period_key, due_start, due_end, state,
                    evaluated_at) VALUES ('pending-occurrence', ?, ?, '2020-02', '2020-02-01',
                                          '2020-02-29', 'unverified', 'now')""",
                (db.deployment_id, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_recognition_pending
                   (occurrence_id, document_id, document_date, review_json, created_at, updated_at)
                   VALUES ('pending-occurrence', 1, '2020-02-05', '{}', 'now', 'now')"""
            )
    finally:
        db.close()
    aggregate = client.get("/api/series/assignments").json()
    assert aggregate[0]["assignments"][0]["pending"] == [
        {
            "period_key": "2020-02",
            "occurrence_id": "pending-occurrence",
            "document_date": "2020-02-05",
            "schedule_status": "confirmed",
        }
    ]


def test_series_schedule_status_transitions_preserve_policy(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [],
        },
    ).json()
    url = f"/api/series/{series['id']}/schedule"
    payload = {
        "expectation_mode": "recurring",
        "status": "suggested",
        "monitoring_mode": "presence",
        "acquisition_notes": "Portal",
        "evidence": {"source": "user"},
    }
    created = client.post(url, json=payload)
    assert created.status_code == 201
    invalid = client.patch(url, json={"status": "confirmed"})
    assert invalid.status_code == 409
    assert (
        client.get("/api/series?correspondent_id=42").json()[0]["schedule"]["status"] == "suggested"
    )
    confirmed = client.patch(url, json={"status": "confirmed", "cadence": {"frequency": "monthly"}})
    assert confirmed.status_code == 200
    assert confirmed.json()["schedule"]["acquisition_notes"] == "Portal"
    retired = client.patch(url, json={"status": "retired"})
    assert retired.status_code == 200
    reactivated = client.patch(url, json={"status": "confirmed"})
    assert reactivated.status_code == 200
    assert reactivated.json()["schedule"]["cadence"] == confirmed.json()["schedule"]["cadence"]
    assert reactivated.json()["schedule"]["acquisition_notes"] == "Portal"
    titled = client.patch(
        url,
        json={
            "title_convention": {
                "template": "{correspondent} - {period}",
                "date_basis": "document_date",
                "example": "Example Bank - 2026-01",
            }
        },
    )
    assert titled.status_code == 200
    assert titled.json()["schedule"]["title_convention"]["example"] == "Example Bank - 2026-01"

    one_off_series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Renewal",
            "kind": "other",
            "document_ids": [],
        },
    ).json()
    one_off_url = f"/api/series/{one_off_series['id']}/schedule"
    assert (
        client.post(
            one_off_url,
            json={
                "expectation_mode": "one_off",
                "status": "suggested",
                "evidence": {"source": "user"},
            },
        ).status_code
        == 201
    )
    one_off = client.patch(
        one_off_url,
        json={
            "status": "confirmed",
            "calendar_rule": {
                "rule_type": "one_off",
                "occurrence_id": f"{one_off_series['id']}-one-off",
                "due_start": "2026-03-01",
                "due_end": "2026-03-31",
                "occurrence_status": "pending",
            },
        },
    )
    assert one_off.status_code == 200


def test_series_schedule_policy_preview_and_apply(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance", 99: "Old"},
        {3: "Statement", 4: "Invoice"},
    )
    document = {
        "id": 101,
        "title": "Old title",
        "correspondent": 42,
        "document_type": 4,
        "created_date": "2026-07-03",
        "tags": [99],
    }
    mock_paperless.list_documents.return_value = [document]
    mock_paperless.get_document.return_value = document
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101],
        },
    ).json()
    url = f"/api/series/{series['id']}/schedule"
    assert client.post(f"{url}/policy-preview").status_code == 404
    assert (
        client.post(
            url,
            json={
                "expectation_mode": "recurring",
                "status": "confirmed",
                "cadence": {"frequency": "monthly"},
                "evidence": {"source": "user"},
                "metadata_policy": {"all_of": [7], "none_of": [99], "required_document_type_id": 3},
            },
        ).status_code
        == 201
    )
    preview = client.post(f"{url}/policy-preview")
    assert preview.status_code == 200, preview.text
    assert preview.json()["series_id"] == series["id"]
    assert "expectation_id" not in preview.json()
    finding = preview.json()["findings"][0]
    assert finding["operation"]["series_id"] == series["id"]
    assert "expectation_id" not in finding["operation"]
    selection = {"preview_id": finding["preview_id"], "operation": finding["operation"]}
    invalid = {**selection, "operation": {**selection["operation"], "series_id": "other"}}
    assert (
        client.post(
            f"{url}/policy-apply", json={"reason": "Correct policy", "operations": [invalid]}
        ).status_code
        == 409
    )
    assert mock_paperless.update_document.await_count == 0
    applied = client.post(
        f"{url}/policy-apply", json={"reason": "Correct policy", "operations": [selection]}
    )
    assert applied.status_code == 200, applied.text
    assert applied.json()["series_id"] == series["id"]
    assert applied.json()["results"][0]["status"] == "succeeded"
    assert mock_paperless.update_document.await_count == 1
    mock_paperless.get_document.return_value = {
        **document,
        "document_type": 3,
        "tags": [7],
    }
    undo = client.post(
        f"{url}/policy-corrections/{applied.json()['results'][0]['audit_event_id']}/undo",
        json={
            "reason": "Undo reviewed correction",
            "preview_id": finding["preview_id"],
            "operation": finding["operation"],
        },
    )
    assert undo.status_code == 200, undo.text
    assert undo.json()["status"] == "succeeded"
    assert mock_paperless.update_document.await_count == 2


def test_migration_cleanup_api_requires_review_state(client, app, mock_paperless, tmp_path):
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "Legacy", "kind": "statement"},
    ).json()
    url = f"/api/series/{series['id']}"
    assert (
        client.post(
            f"{url}/schedule",
            json={
                "expectation_mode": "irregular",
                "status": "confirmed",
                "evidence": {"source": "user"},
            },
        ).status_code
        == 201
    )
    assert client.delete(f"{url}/migration-review").status_code == 409
    deployment = paperless_deployment_identity("http://paperless.test")
    db = SourceDatabase(database_path, deployment)
    try:
        policy = db.get_series_expectation(series["id"])
        with db.connect() as conn:
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, reason)
                   VALUES (?, ?, ?, 'standalone_schedule')""",
                (deployment, series["id"], policy.id),
            )
    finally:
        db.close()
    assert client.delete(f"{url}/migration-review").status_code == 204
    assert client.get(f"{url}/assignments").status_code == 404


def test_document_source_expectation_and_coverage_api(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]

    synced = client.post("/api/sources/sync")
    assert synced.status_code == 200
    assert synced.json()["created"] == 1
    assert mock_paperless.aclose.await_count == 1

    source = client.get("/api/sources/42")
    assert source.status_code == 200
    assert source.json()["review_state"] == "needs_review"
    assert source.json()["reopen_reasons"] == ["new_source"]
    assert "deployment_id" not in source.json()

    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking 1234",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    )
    assert series.status_code == 201

    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series.json()["id"],
            "name": "Monthly checking statement",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "importance": "important",
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    )
    assert expectation.status_code == 201

    disposition = client.put(
        "/api/sources/42/disposition",
        json={"disposition": "expectations_configured"},
    )
    assert disposition.status_code == 200
    assert disposition.json()["review_state"] == "resolved"

    eligibility = client.get(f"/api/series/{series.json()['id']}/schedule/coverage-eligibility")
    assert eligibility.json() == {"eligible": True}

    recorded_period = client.put(
        f"/api/series/{series.json()['id']}/members/1/period",
        json={"document_date": "2026-09-04", "period_key": "2026-09"},
    )
    assert recorded_period.status_code == 409
    assert recorded_period.json()["error"]["code"] == "schedule_confirmation_required"

    relationship = client.put(
        "/api/external-signals/signal-1/relationship",
        json={
            "source_correspondent_id": 42,
            "resolution": "linked",
            "safe_label": "Checking ending 1234",
        },
    )
    assert relationship.status_code == 200
    assert relationship.json()["series_ids"] == []
    assert "expectation_ids" not in relationship.json()

    signals = client.get("/api/external-signals")
    assert signals.status_code == 200
    assert signals.json() == []

    coverage = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-10-01"},
    )
    assert coverage.status_code == 200
    assert coverage.json()[0]["kind"] == "statement"
    assert coverage.json()[0]["state"] == "missing"


def test_series_deletion_api_requires_current_preview_and_replays(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    url = f"/api/series/{series['id']}"
    preview = client.get(f"{url}/deletion-preview").json()
    assert preview["member_document_ids"] == [1, 2]
    assert preview["impact"]["members"] == 2
    assert client.patch(url, json={"name": "Changed"}).status_code == 200
    assert client.post(f"{url}/delete", json={"revision": preview["revision"]}).status_code == 409
    preview = client.get(f"{url}/deletion-preview").json()
    assert client.post(f"{url}/delete", json={"revision": preview["revision"]}).status_code == 204
    assert client.post(f"{url}/delete", json={"revision": preview["revision"]}).status_code == 204
    assert client.get(f"{url}/deletion-preview").status_code == 404
    mock_paperless.update_document.assert_not_awaited()


def test_series_correction_api_requires_current_preview(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    correction = {"operation": "remove", "document_ids": [1]}
    preview = client.post(f"/api/series/{series['id']}/correction/preview", json=correction)
    assert preview.status_code == 200
    assert preview.json()["can_apply"]
    client.put(
        f"/api/series/{series['id']}/members/1/period",
        json={
            "document_date": "2026-01-31",
            "period_key": "2026-01",
        },
    )
    stale = client.post(
        f"/api/series/{series['id']}/correction/apply",
        json={
            "correction": correction,
            "preview": preview.json(),
        },
    )
    assert stale.status_code == 409
    refreshed = client.post(f"/api/series/{series['id']}/correction/preview", json=correction)
    assert refreshed.json()["affected_matches"][0]["period_key"] == "2026-01"
    assert refreshed.json()["can_apply"]
    without_resolution = client.post(
        f"/api/series/{series['id']}/correction/apply",
        json={"correction": correction, "preview": refreshed.json()},
    )
    assert without_resolution.status_code == 409
    assert client.get("/api/series").json()[0]["document_ids"] == [1, 2]
    applied = client.post(
        f"/api/series/{series['id']}/correction/apply",
        json={
            "correction": correction,
            "preview": refreshed.json(),
            "resolutions": [{"document_id": 1, "action": "unmatch"}],
        },
    )
    assert applied.status_code == 200
    assert client.get("/api/series").json()[0]["document_ids"] == [2]


@pytest.mark.parametrize("change", ["revision", "source"])
def test_series_correction_api_resolves_schedule_matches(
    client, app, mock_paperless, tmp_path, change
):
    from datetime import UTC, datetime

    from doc_intelligence_hub.modules.document_sources.covered_dates import CoveredDateResult
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
        CoveredDatesStore,
        source_revision,
    )

    path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Monthly",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "importance": "important",
            "fulfillment_rule": {"match_kind": False, "match_calendar_period": False},
            "evidence": {"source": "user"},
        },
    ).json()
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})
    occurrence = next(
        item
        for item in client.post(
            "/api/coverage/evaluate",
            json={"as_of": "2026-01-31", "horizon_start": "2026-01-01"},
        ).json()
        if item["series_id"] == series["id"]
    )
    mock_paperless.get_document.return_value = {
        "id": 1,
        "title": "Synthetic",
        "created_date": "2026-01-05",
        "correspondent": 42,
        "document_type": None,
        "content": "Synthetic covered period.",
    }
    mock_paperless.list_custom_fields.return_value = []
    review = client.get(
        f"/api/coverage/occurrences/{occurrence['id']}/recognition/1",
        params={"document_date": "2026-01-05"},
    ).json()
    assert review["conflicts"] == [] and review["unverified"] == []
    assert review["evidence"]["covered_dates"]["freshness"] == "not_analyzed"
    store = CoveredDatesStore(path, paperless_deployment_identity("http://paperless.test"))
    result = CoveredDateResult(
        document_id=1,
        status="conclusive",
        candidates=[
            {
                "start_date": "2025-12-01",
                "end_date": "2025-12-31",
                "source": "ocr",
                "confidence": "medium",
                "evidence": "Synthetic covered period.",
            }
        ],
        analyzed_at=datetime.now(UTC),
        input_revision="initial",
        source_revision=source_revision(mock_paperless.get_document.return_value, []),
        ai_status="not_needed",
        ocr_truncated=True,
    )
    store.save(result)
    stale_review = client.post(
        f"/api/coverage/occurrences/{occurrence['id']}/reassign",
        json={
            "document_id": 1,
            "document_date": "2026-01-05",
            "reviewed_recognition": review,
            "confirm_by_user": True,
        },
    )
    assert stale_review.status_code == 409
    review = client.get(
        f"/api/coverage/occurrences/{occurrence['id']}/recognition/1",
        params={"document_date": "2026-01-05"},
    ).json()
    assert review["evidence"]["covered_dates"]["freshness"] == "fresh"
    assert review["evidence"]["covered_dates"]["ocr_truncated"] is True
    assert (
        client.post(
            f"/api/coverage/occurrences/{occurrence['id']}/reassign",
            json={
                "document_id": 1,
                "document_date": "2026-01-05",
                "reviewed_recognition": review,
                "confirm_by_user": True,
                "covered_start": "2025-12-01",
                "covered_end": "2025-12-31",
            },
        ).status_code
        == 200
    )
    correction = {"operation": "remove", "document_ids": [1]}
    old_preview = client.post(
        f"/api/series/{series['id']}/correction/preview", json=correction
    ).json()
    if change == "revision":
        result.status = "ambiguous"
        store.save(result)
    else:
        mock_paperless.get_document.return_value["content"] = "Changed synthetic content."
    store.close()
    changed = client.get(
        "/api/coverage", params={"as_of": "2026-01-31", "horizon_start": "2026-01-01"}
    ).json()[0]
    assert changed["confirmed_by_user"] and changed["confirmation_review_required"]
    assert changed["fulfilled_document_id"] == 1
    detail = client.get(f"/api/coverage/occurrences/{occurrence['id']}").json()
    assert detail["human_confirmation"]["covered_start"] == "2025-12-01"
    assert (
        detail["human_confirmation"]["evidence"]["review"]["evidence"]["covered_dates"]["status"]
        == "conclusive"
    )
    assert (
        client.post(
            f"/api/series/{series['id']}/correction/apply",
            json={
                "correction": correction,
                "preview": old_preview,
                "resolutions": [
                    {
                        "document_id": 1,
                        "series_id": series["id"],
                        "period_key": occurrence["period_key"],
                        "action": "unmatch",
                    }
                ],
            },
        ).status_code
        == 409
    )
    preview = client.post(f"/api/series/{series['id']}/correction/preview", json=correction).json()
    assert preview["affected_schedule_matches"][0]["series_id"] == series["id"]
    assert preview["affected_schedule_matches"][0]["series_name"] == series["name"]
    assert "expectations" not in preview
    assert "expectation_id" not in preview["affected_schedule_matches"][0]
    assert preview["schedules"][0]["series_id"] == series["id"]
    assert preview["affected_schedule_matches"][0]["human_evidence_json"]
    assert (
        client.post(
            f"/api/series/{series['id']}/correction/apply",
            json={
                "correction": correction,
                "preview": preview,
            },
        ).status_code
        == 409
    )
    assert (
        client.post(
            f"/api/series/{series['id']}/correction/apply",
            json={
                "correction": correction,
                "preview": preview,
                "resolutions": [
                    {
                        "document_id": 1,
                        "series_id": series["id"],
                        "period_key": occurrence["period_key"],
                        "action": "unmatch",
                    }
                ],
            },
        ).status_code
        == 200
    )
    detail = client.get(f"/api/coverage/occurrences/{occurrence['id']}").json()
    assert detail["occurrence"]["fulfilled_document_id"] is None
    with sqlite3.connect(path) as connection:
        journal = json.loads(
            connection.execute("SELECT preview_json FROM document_series_corrections").fetchone()[0]
        )
    assert journal["affected_schedule_matches"][0]["human_evidence_json"]


def test_series_move_rechecks_source_at_apply(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    source = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    target = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Savings",
            "kind": "statement",
            "document_ids": [3],
        },
    ).json()
    correction = {"operation": "move", "document_ids": [1], "target_series_id": target["id"]}
    mock_paperless.list_documents.return_value = [{"id": 1}, {"id": 2}, {"id": 3}]
    preview = client.post(f"/api/series/{source['id']}/correction/preview", json=correction)
    assert preview.status_code == 200
    mock_paperless.list_documents.return_value = [{"id": 2}, {"id": 3}]
    rejected = client.post(
        f"/api/series/{source['id']}/correction/apply",
        json={
            "correction": correction,
            "preview": preview.json(),
        },
    )
    assert rejected.status_code == 409
    assert "no longer belongs" in rejected.text
    assert next(item for item in client.get("/api/series").json() if item["id"] == source["id"])[
        "document_ids"
    ] == [1, 2]


def test_document_source_series_analysis_returns_reviewable_candidates(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": month,
            "title": f"Example Bank Checking Statement 2026-{month:02d}",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": f"2026-{month:02d}-03",
        }
        for month in range(1, 5)
    ]
    client.post("/api/sources/sync")

    response = client.post("/api/sources/42/series-analysis")

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["observed_summary"]["document_count"] == 4
    assert payload["observed_summary"]["candidate_series_count"] == 1
    assert payload["suggestions"][0]["document_ids"] == [1, 2, 3, 4]
    assert [item["title"] for item in payload["documents"]] == [
        "Example Bank Checking Statement 2026-01",
        "Example Bank Checking Statement 2026-02",
        "Example Bank Checking Statement 2026-03",
        "Example Bank Checking Statement 2026-04",
    ]
    assert client.get("/api/sources/42/series-analysis").json() == payload
    legacy_payload = {
        key: value
        for key, value in payload.items()
        if key not in {"scope", "scope_document_ids", "recent_limit"}
    }
    restored = SourceSeriesAnalysisResult.model_validate(legacy_payload)
    assert restored.scope == "full"
    assert restored.scope_document_ids == [1, 2, 3, 4]
    assert client.get("/api/series?correspondent_id=42").json() == []


def test_source_series_analysis_groups_metadata_and_prioritizes_statements(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement", 4: "Receipt"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": index,
            "title": title,
            "correspondent": 42,
            "document_type": document_type,
            "tags": [7],
            "created": f"2026-{month:02d}-03",
        }
        for index, title, document_type, month in (
            (1, "Checking 1234 statement", 3, 1),
            (2, "Account ending 1234 download", 3, 2),
            (3, "Checking 9876 statement", 3, 1),
            (4, "Account ending 9876 portal copy", 3, 2),
            (5, "Receipt A", 4, 1),
            (6, "Receipt B", 4, 2),
        )
    ]
    client.post("/api/sources/sync")

    response = client.post("/api/sources/42/series-analysis")

    assert response.status_code == 200, response.text
    payload = response.json()
    assert {tuple(item["document_ids"]) for item in payload["suggestions"][:2]} == {(1, 2), (3, 4)}
    assert [item["kind"] for item in payload["suggestions"]] == [
        "statement",
        "statement",
        "receipt",
    ]
    assert payload["suggestions"][2]["document_ids"] == [5, 6]
    assert [item["title"] for item in payload["documents"]] == [
        item["title"] for item in mock_paperless.list_documents.return_value
    ]
    assert client.get("/api/series?correspondent_id=42").json() == []


def test_scoped_analysis_preserves_cache_selection_and_reviewed_membership(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    mock_paperless.list_documents.return_value = [
        {
            "id": document_id,
            "title": f"Document {document_id}",
            "correspondent": 42,
            "document_type": 3,
            "tags": [],
            "created": created,
            "content": "",
        }
        for document_id, created in (
            (1, "2026-01-03"),
            (2, "2026-02-03"),
            (3, "2026-03-03"),
            (4, "2026-03-03"),
            (5, "2026-04-03"),
        )
    ]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Reviewed",
            "kind": "statement",
            "document_ids": [1, 3, 5],
        },
    ).json()
    full = client.post("/api/sources/42/series-analysis").json()

    selected = client.post(
        "/api/sources/42/series-analysis",
        json={"scope": "selected", "document_ids": [1, 3, 1]},
    )
    assert selected.status_code == 200, selected.text
    result = selected.json()
    assert result["scope"] == "selected"
    assert result["recent_limit"] is None
    assert result["scope_document_ids"] == [3, 1]
    assert [item["id"] for item in result["documents"]] == [3, 1]
    assert result["suggestions"][0]["document_ids"] == [1, 3]
    assert result["suggestions"][0]["statement_series_id"] == series["id"]
    assert client.get("/api/series").json()[0]["document_ids"] == [1, 3, 5]
    assert client.get("/api/sources/42/series-analysis").json() == full

    recent = client.post(
        "/api/sources/42/series-analysis", json={"scope": "recent", "recent_limit": 3}
    )
    assert recent.status_code == 200, recent.text
    assert recent.json()["scope_document_ids"] == [5, 4, 3]
    assert recent.json()["recent_limit"] == 3
    assert client.get("/api/sources/42/series-analysis").json() == full


@pytest.mark.parametrize(
    "body",
    [
        {"scope": "selected"},
        {"scope": "selected", "document_ids": []},
        {"scope": "selected", "document_ids": [0]},
        {"scope": "selected", "document_ids": [True]},
        {"scope": "selected", "document_ids": ["1"]},
        {"scope": "selected", "document_ids": [1] * 5001},
        {"scope": "selected", "document_ids": [1], "recent_limit": 2},
        {"scope": "recent"},
        {"scope": "recent", "recent_limit": 0},
        {"scope": "recent", "recent_limit": 5001},
        {"scope": "recent", "recent_limit": True},
        {"scope": "recent", "recent_limit": 2, "document_ids": [1]},
        {"scope": "full", "document_ids": [1]},
        {"scope": "full", "recent_limit": 2},
        {"scope": "unexpected"},
    ],
)
def test_scoped_analysis_rejects_invalid_scope(client, body) -> None:
    assert client.post("/api/sources/42/series-analysis", json=body).status_code == 422


def test_scoped_analysis_rejects_missing_or_foreign_documents_without_changing_cache(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    mock_paperless.list_documents.return_value = [
        {
            "id": 1,
            "title": "Allowed",
            "correspondent": 42,
            "document_type": 3,
            "tags": [],
            "created": "2026-01-03",
            "content": "",
        },
        {
            "id": 2,
            "title": "Other source",
            "correspondent": 99,
            "document_type": 3,
            "tags": [],
            "created": "2026-02-03",
            "content": "",
        },
    ]
    client.post("/api/sources/sync")
    full = client.post("/api/sources/42/series-analysis").json()
    assert full["scope_document_ids"] == [1]
    recent = client.post(
        "/api/sources/42/series-analysis", json={"scope": "recent", "recent_limit": 50}
    )
    assert recent.json()["scope_document_ids"] == [1]
    for selected_id in (2, 999):
        response = client.post(
            "/api/sources/42/series-analysis",
            json={"scope": "selected", "document_ids": [1, selected_id]},
        )
        assert response.status_code == 409
        assert response.json()["error"]["code"] == "source_membership_conflict"
        assert client.get("/api/sources/42/series-analysis").json() == full


def test_scoped_analysis_only_enriches_selected_and_recent_documents(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    mock_paperless.list_documents.return_value = [
        {
            "id": item,
            "title": "Statement",
            "correspondent": 42,
            "document_type": 3,
            "tags": [],
            "created": f"2026-0{item}-03",
        }
        for item in (1, 2, 3)
    ]
    mock_paperless.get_document_content.side_effect = lambda document_id: (
        "" if document_id == 3 else (_ for _ in ()).throw(RuntimeError("unexpected document"))
    )
    client.post("/api/sources/sync")
    for body in (
        {"scope": "selected", "document_ids": [3]},
        {"scope": "recent", "recent_limit": 1},
    ):
        response = client.post("/api/sources/42/series-analysis", json=body)
        assert response.status_code == 200, response.text
        assert response.json()["scope_document_ids"] == [3]
    failure = client.post(
        "/api/sources/42/series-analysis",
        json={"scope": "selected", "document_ids": [1]},
    )
    assert failure.status_code == 500
    assert failure.json()["error"]["details"]["message"] == "unexpected document"
    assert client.get("/api/sources/42/series-analysis").json() is None


def test_source_discovery_uses_stored_accounts_and_existing_ocr_without_writeback(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Credit Card"},
        {3: "Statement"},
    )
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Document Amount", "data_type": "float"},
        {
            "id": 11,
            "name": "Currency",
            "data_type": "select",
            "extra_data": {"select_options": [{"id": 3, "label": "EUR"}]},
        },
    ]
    mock_paperless.list_documents.return_value = [
        {
            "id": 1,
            "title": "Download",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-01-03",
            "custom_fields": [
                {"field": 9, "value": "ending 1234"},
                {"field": 10, "value": "123.45"},
                {"field": 11, "value": 3},
            ],
            "content": "Card number: 5555666677779876",
        },
        {
            "id": 2,
            "title": "Portal copy",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-02-03",
            "custom_fields": [{"field": 10, "value": 0}],
            "content": "Card number: 5555666677771234. Account number: ****1234",
        },
        {
            "id": 3,
            "title": "Conflicting evidence",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-03-03",
            "custom_fields": [{"field": 10, "value": "invalid"}],
            "content": "Card ending in 1234. Bank account number: 9999999876",
        },
    ]
    client.post("/api/sources/sync")
    response = client.post("/api/sources/42/series-analysis")
    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["suggestions"][0]["document_ids"] == [1, 2]
    assert payload["account_identifiers"]["stored_document_count"] == 1
    assert payload["account_identifiers"]["extracted_document_count"] == 1
    assert payload["account_identifiers"]["unresolved_document_count"] == 1
    documents = payload["documents"]
    assert documents[0]["account_identifier_display"] == "ending 1234"
    assert float(documents[0]["document_amount"]) == 123.45
    assert documents[0]["document_currency"] == "EUR"
    assert float(documents[1]["document_amount"]) == 0
    assert documents[2]["document_amount"] is None
    assert documents[1]["account_identifier_source"] == "extracted"
    assert documents[2]["account_identifier_display"] is None
    assert "5555666677771234" not in response.text
    assert "9999999876" not in response.text
    mock_paperless.get_document_content.assert_not_awaited()
    mock_paperless.update_document.assert_not_awaited()
    assert client.get("/api/sources/42/documents").json() == documents
    mock_paperless.list_documents.reset_mock()
    lightweight = client.get("/api/sources/42/documents", params={"include_ocr": "false"})
    assert lightweight.status_code == 200
    assert [item["id"] for item in lightweight.json()] == [1, 2, 3]
    assert lightweight.json()[0]["account_identifier_display"] == "ending 1234"
    assert lightweight.json()[1]["account_identifier_display"] is None
    assert float(lightweight.json()[1]["document_amount"]) == 0
    mock_paperless.list_documents.assert_awaited_once_with(
        correspondent_id=42, include_content=False
    )
    mock_paperless.get_document_content.assert_not_awaited()


def test_source_document_dates_are_lightweight_and_scoped(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    mock_paperless.list_documents.return_value = [
        {"id": 1, "correspondent": 42, "created": "2021-05-01", "content": "private"},
        {"id": 2, "correspondent": 42},
        {"id": 3, "correspondent": 99, "created": "2026-01-01"},
    ]
    response = client.get("/api/sources/42/document-dates")
    assert response.status_code == 200
    assert response.json() == [
        {"id": 1, "created": "2021-05-01"},
        {"id": 2, "created": None},
    ]
    mock_paperless.list_documents.assert_awaited_once_with(
        correspondent_id=42, include_content=False
    )
    mock_paperless.get_document_content.assert_not_awaited()
    assert client.get("/api/sources/99/document-dates").status_code == 404


def test_document_series_suggestions_are_reviewable_and_candidate_dismissal_is_scoped(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.list_custom_fields.return_value = [
        {"id": 9, "name": "Account Identifier", "data_type": "string"},
        {"id": 10, "name": "Invoice Number", "data_type": "string"},
    ]
    documents = {
        1: {
            "id": 1,
            "title": "Checking statement 2026-03",
            "created": "2026-03-05",
            "correspondent": 42,
            "document_type": 3,
            "modified": "v1",
            "custom_fields": [
                {"field": 9, "value": "ending 1234"},
                {"field": 10, "value": "INV-42"},
            ],
        },
        2: {
            "id": 2,
            "title": "Checking statement 2026-02",
            "created": "2026-02-05",
            "correspondent": 42,
            "document_type": 3,
            "custom_fields": [
                {"field": 9, "value": "ending 1234"},
                {"field": 10, "value": "INV-42"},
            ],
        },
        3: {
            "id": 3,
            "title": "Checking statement 2026-02",
            "created": "2026-02-05",
            "correspondent": 42,
            "document_type": 3,
            "custom_fields": [{"field": 9, "value": "ending 9876"}],
        },
        4: {
            "id": 4,
            "title": "Checking statement 2026-01",
            "created": "2026-01-05",
            "correspondent": 42,
            "document_type": 3,
            "content": "",
        },
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]

    async def page(**kwargs):
        ids = [int(item) for item in kwargs["scope_params"]["id__in"].split(",")]
        return PaperlessPage(
            results=tuple(documents[item] for item in ids), next_cursor=None, total_count=len(ids)
        )

    mock_paperless.list_document_page.side_effect = page
    client.post("/api/sources/sync")
    series_ids = [
        client.post(
            "/api/series",
            json={
                "source_correspondent_id": 42,
                "name": str(member),
                "kind": "statement",
                "document_ids": [member],
            },
        ).json()["id"]
        for member in [2, 3, 4]
    ]
    response = client.get("/api/documents/1/series-suggestions")
    assert response.status_code == 200, response.text
    candidates = response.json()["candidates"]
    assert {item["series_id"] for item in candidates} == {series_ids[0], series_ids[2]}
    account_match = next(item for item in candidates if item["series_id"] == series_ids[0])
    assert account_match["reasons"] == ["Matching masked account identifier"]
    assert account_match["possible_overlap"] is True
    decision = client.get(
        "/api/documents/1/series-suggestions", params={"include_decision": True}
    ).json()
    fingerprint = decision["decision_fingerprint"]
    assert decision["not_series"] is False
    assert (
        client.put(
            "/api/documents/1/series-relevance", json={"fingerprint": fingerprint}
        ).status_code
        == 204
    )
    assert client.get("/api/documents/1/series-suggestions").json()["candidates"] == []
    assert (
        client.get("/api/documents/1/series-suggestions", params={"include_decision": True}).json()[
            "not_series"
        ]
        is True
    )
    documents[2]["modified"] = "new evidence"
    changed = client.get(
        "/api/documents/1/series-suggestions", params={"include_decision": True}
    ).json()
    assert changed["not_series"] is False
    assert len(changed["candidates"]) == 2
    assert (
        client.put(
            "/api/documents/1/series-relevance", json={"fingerprint": fingerprint}
        ).status_code
        == 409
    )
    assert (
        client.put(
            "/api/documents/1/series-relevance",
            json={"fingerprint": changed["decision_fingerprint"]},
        ).status_code
        == 204
    )
    assert (
        client.patch(
            f"/api/series/{series_ids[1]}", json={"discriminator": "updated account rule"}
        ).status_code
        == 200
    )
    assert (
        client.get("/api/documents/1/series-suggestions", params={"include_decision": True}).json()[
            "not_series"
        ]
        is False
    )
    assert client.delete("/api/documents/1/series-relevance").status_code == 204
    documents[2].pop("modified")
    assert (
        client.post(
            f"/api/documents/1/series-suggestions/{series_ids[0]}/dismiss",
            json={"fingerprint": account_match["fingerprint"]},
        ).status_code
        == 204
    )
    assert [
        item["series_id"]
        for item in client.get("/api/documents/1/series-suggestions").json()["candidates"]
    ] == [series_ids[2]]
    documents[1]["modified"] = "v2"
    refreshed = client.get("/api/documents/1/series-suggestions").json()["candidates"]
    assert {item["series_id"] for item in refreshed} == {series_ids[0], series_ids[2]}
    stale = client.post(
        f"/api/documents/1/series-suggestions/{series_ids[0]}/confirm",
        json={"fingerprint": account_match["fingerprint"]},
    )
    assert stale.status_code == 409
    mock_paperless.list_documents.return_value = list(documents.values())
    current_match = next(item for item in refreshed if item["series_id"] == series_ids[0])
    confirmed = client.post(
        f"/api/documents/1/series-suggestions/{series_ids[0]}/confirm",
        json={"fingerprint": current_match["fingerprint"]},
    )
    assert confirmed.status_code == 200
    assert confirmed.json()["document_ids"] == [1, 2]
    member_decision = client.get(
        "/api/documents/1/series-suggestions",
        params={"include_alternatives": True, "include_decision": True},
    ).json()
    assert member_decision["current_member"] is True
    assert (
        client.put(
            "/api/documents/1/series-relevance",
            json={"fingerprint": member_decision["decision_fingerprint"]},
        ).status_code
        == 409
    )
    assert client.get("/api/documents/2/series-suggestions").json()["candidates"] == []
    alternatives = client.get(
        "/api/documents/1/series-suggestions", params={"include_alternatives": True}
    ).json()["candidates"]
    assert [candidate["series_id"] for candidate in alternatives] == [series_ids[2]]
    alternative = alternatives[0]
    attempt = client.post(
        f"/api/documents/1/series-suggestions/{series_ids[2]}/confirm",
        json={"fingerprint": alternative["fingerprint"]},
    )
    assert attempt.status_code == 409
    assert (
        client.post(
            f"/api/documents/1/series-suggestions/{series_ids[2]}/dismiss",
            json={"fingerprint": alternative["fingerprint"]},
        ).status_code
        == 204
    )
    assert (
        client.get(
            "/api/documents/1/series-suggestions", params={"include_alternatives": True}
        ).json()["candidates"]
        == []
    )
    documents[4]["modified"] = "v2"
    assert (
        client.get(
            "/api/documents/1/series-suggestions", params={"include_alternatives": True}
        ).json()["candidates"][0]["series_id"]
        == series_ids[2]
    )


def test_document_series_suggestions_match_invoice_number_without_account_evidence(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Utility"}]
    mock_paperless.list_custom_fields.return_value = [
        {"id": 10, "name": "Invoice Number", "data_type": "string"},
    ]
    documents = {
        1: {
            "id": 1,
            "title": "October invoice",
            "created": "2026-10-05",
            "correspondent": 42,
            "document_type": 3,
            "modified": "v1",
            "custom_fields": [{"field": 10, "value": " INV-1042 "}],
        },
        2: {
            "id": 2,
            "title": "September invoice",
            "created": "2026-09-05",
            "correspondent": 42,
            "document_type": 3,
            "custom_fields": [{"field": 10, "value": "INV-1042"}],
        },
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]

    async def page(**kwargs):
        ids = [int(item) for item in kwargs["scope_params"]["id__in"].split(",")]
        return PaperlessPage(
            results=tuple(documents[item] for item in ids), next_cursor=None, total_count=len(ids)
        )

    mock_paperless.list_document_page.side_effect = page
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Monthly utility",
            "kind": "invoice",
            "document_ids": [2],
        },
    )
    assert series.status_code == 201

    candidates = client.get("/api/documents/1/series-suggestions").json()["candidates"]
    assert len(candidates) == 1
    assert candidates[0]["series_id"] == series.json()["id"]
    assert candidates[0]["reasons"] == ["Matching invoice number"]
    assert candidates[0]["possible_overlap"] is True


@pytest.mark.parametrize("legacy_occurrence_id", [False, True])
def test_period_confirmation_checks_source_membership_and_stale_primary(
    client, app, mock_paperless, tmp_path, legacy_occurrence_id
) -> None:
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Monthly",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Monthly",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "evidence": {"source": "user"},
        },
    )
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})
    documents = {
        1: {"id": 1, "correspondent": 42, "created": "2026-09-04"},
        2: {"id": 2, "correspondent": 42, "created": "2026-09-06"},
    }
    mock_paperless.get_document.side_effect = lambda document_id: documents[document_id]
    periods = client.get(
        f"/api/series/{series['id']}/coverage-periods",
        params={"horizon_start": "2026-09-01", "as_of": "2026-09-30"},
    ).json()
    occurrence = periods[0]
    if legacy_occurrence_id:
        with sqlite3.connect(database_path) as conn:
            conn.execute(
                "UPDATE coverage_occurrences SET id = ? WHERE id = ?",
                ("legacy-period-id", occurrence["id"]),
            )
        periods = client.get(
            f"/api/series/{series['id']}/coverage-periods",
            params={"horizon_start": "2026-09-01", "as_of": "2026-09-30"},
        ).json()
        occurrence = periods[0]
        assert occurrence["id"] == "legacy-period-id"
    assert occurrence["fulfilled_document_id"] is None
    path = f"/api/coverage/occurrences/{occurrence['id']}/confirm-period"

    def review(document_id):
        response = client.get(
            f"/api/coverage/occurrences/{occurrence['id']}/recognition/{document_id}",
            params={"use_document_date": "true"},
        )
        assert response.status_code == 200
        return response.json()

    initial_review = review(1)
    initial = client.post(
        path,
        json={
            "document_id": 1,
            "primary_document_id": 1,
            "expected_primary_document_id": None,
            "expected_period_document_ids": [],
            "reviewed_recognitions": {"1": initial_review},
            "acknowledged_conflicts": {"1": initial_review["conflicts"]},
        },
    )
    assert initial.status_code == 200, initial.text
    later = client.get(
        f"/api/series/{series['id']}/coverage-periods",
        params={
            "horizon_start": "2026-09-01",
            "as_of": "2026-12-31",
            "evaluation_date": "2026-09-01",
        },
    )
    assert later.status_code == 200
    assert (
        next(item for item in later.json() if item["period_key"] == "2026-12")["state"]
        == "upcoming"
    )
    second_review = review(2)
    body = {
        "document_id": 2,
        "primary_document_id": 1,
        "expected_primary_document_id": 1,
        "expected_period_document_ids": [1],
        "reviewed_recognitions": {"1": initial_review, "2": second_review},
        "acknowledged_conflicts": {
            "1": initial_review["conflicts"],
            "2": second_review["conflicts"],
        },
    }
    documents[2]["correspondent"] = 99
    assert client.post(path, json=body).status_code == 409
    documents[2]["correspondent"] = 42
    assert client.post(path, json={**body, "expected_primary_document_id": None}).status_code == 409
    assert client.post(path, json={**body, "expected_period_document_ids": []}).status_code == 409
    result = client.post(path, json=body)
    assert result.status_code == 200, result.text
    assert result.json()["fulfilled_document_id"] == 1
    saved_series = client.get("/api/series", params={"correspondent_id": 42}).json()
    assert next(item for item in saved_series if item["id"] == series["id"])["document_ids"] == [
        1,
        2,
    ]
    october = next(item for item in later.json() if item["period_key"] == "2026-10")
    new_review = client.get(
        f"/api/coverage/occurrences/{october['id']}/recognition/2",
        params={"use_document_date": "true"},
    ).json()
    move_body = {
        "document_id": 2,
        "primary_document_id": 2,
        "expected_primary_document_id": None,
        "expected_period_document_ids": [],
        "reviewed_recognitions": {"2": new_review},
        "acknowledged_conflicts": {"2": new_review["conflicts"]},
    }
    move_path = f"/api/coverage/occurrences/{october['id']}/confirm-period"
    assert client.post(move_path, json=move_body).status_code == 409
    moved = client.post(move_path, json={**move_body, "move_from_period_key": "2026-09"})
    assert moved.status_code == 200, moved.text
    assert moved.json()["fulfilled_document_id"] == 2
    refreshed = client.get(
        f"/api/series/{series['id']}/coverage-periods",
        params={"horizon_start": "2026-09-01", "as_of": "2026-10-31"},
    ).json()
    assert next(item for item in refreshed if item["period_key"] == "2026-09")[
        "period_document_ids"
    ] == [1]
    assert next(item for item in refreshed if item["period_key"] == "2026-10")[
        "period_document_ids"
    ] == [2]


def test_series_suggestions_report_sampled_members_as_limited(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    client.post("/api/sources/sync")
    client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Monthly",
            "kind": "statement",
            "document_ids": [2, 3, 4, 5, 6],
        },
    )
    mock_paperless.get_document.return_value = {
        "id": 1,
        "title": "Different",
        "created": "2026-03-05",
        "correspondent": 42,
        "document_type": 3,
        "content": "",
    }
    mock_paperless.list_document_page.return_value = PaperlessPage(
        results=tuple(
            {
                "id": item,
                "title": "Statement",
                "created": "2026-02-05",
                "correspondent": 42,
                "document_type": 3,
                "content": "",
            }
            for item in [2, 3, 4, 5]
        ),
        next_cursor="2",
        total_count=5,
    )
    result = client.get("/api/documents/1/series-suggestions")
    assert result.status_code == 200
    assert result.json() == {"candidates": [], "limited": True}


def test_add_series_members_is_idempotent_source_scoped_and_preserves_policy(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.list_documents.return_value = [
        {"id": document_id, "correspondent": 42} for document_id in [1, 2, 3, 4]
    ]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Card history",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    policy = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Card",
            "kind": "statement",
            "expectation_mode": "irregular",
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    ).json()
    path = f"/api/series/{series['id']}/members"
    assert client.post(path, json={"document_ids": [2, 2]}).json()["document_ids"] == [1, 2]
    revision = client.get("/api/series").json()[0]["membership_revision"]
    assert client.post(path, json={"document_ids": [2]}).json()["membership_revision"] == revision
    assert client.post(path, json={"document_ids": [3]}).json()["document_ids"] == [1, 2, 3]
    assert client.post(path, json={"document_ids": [999]}).status_code == 409
    assert client.post(path, json={"document_ids": [-1]}).status_code == 422
    assert client.post(path, json={"document_ids": []}).status_code == 422
    client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Another account",
            "kind": "statement",
            "document_ids": [4],
        },
    )
    assert client.post(path, json={"document_ids": [4]}).status_code == 409
    assert (
        next(item for item in client.get("/api/series").json() if item["id"] == series["id"])[
            "schedule"
        ]
        == policy["schedule"]
    )
    assert client.get("/api/sources/42").json()["reopen_reasons"] == [
        "new_source",
        "series_membership_changed",
    ]


def test_title_review_supports_empty_irregular_series(
    client, app, mock_paperless, tmp_path
) -> None:
    path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Health"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Health"}, {}, {})
    mock_paperless.list_documents.return_value = []
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={"source_correspondent_id": 42, "name": "EOB", "kind": "other"},
    ).json()
    schedule = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "irregular",
            "status": "confirmed",
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{series}",
                "date_basis": "document_date",
                "example": "EOB",
            },
        },
    )
    assert schedule.status_code == 201, schedule.text

    review = client.post(f"/api/series/{series['id']}/title-review")

    assert review.status_code == 200, review.text
    assert review.json()["findings"] == []
    database = Database(path)
    try:
        stored = database.list_document_expectations(
            paperless_deployment_identity("http://paperless.test"), 42
        )
    finally:
        database.close()
    assert [item.document_ids for item in stored] == [[]]


def test_title_only_preview_uses_confirmed_period_without_other_policy_changes(
    client, app, mock_paperless, tmp_path
) -> None:
    path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance", 99: "Old"},
        {3: "Statement", 4: "Invoice"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": 101,
            "correspondent": 42,
            "title": "Old title",
            "created": "2026-07-03",
            "document_type": 4,
            "tags": [99],
        }
    ]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101],
            "discriminator": "default",
        },
    ).json()
    expectation = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly"},
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{period} - {series}",
                "date_basis": "period",
                "example": "2026-07 - Checking",
            },
            "metadata_policy": {"all_of": [7], "none_of": [99], "required_document_type_id": 3},
        },
    )
    assert expectation.status_code == 201, expectation.text
    with sqlite3.connect(path) as conn:
        expectation_id = conn.execute(
            "SELECT id FROM source_expectations WHERE series_id = ?", (series["id"],)
        ).fetchone()[0]
    url = f"/api/series/{series['id']}/title-review"
    missing = client.post(url)
    assert missing.status_code == 200
    assert missing.json()["findings"][0]["missing_title_fields"] == ["period"]
    with sqlite3.connect(path) as conn:
        conn.execute(
            """INSERT INTO coverage_schedule_matches
               (expectation_id, period_key, document_id, provenance, updated_at)
               VALUES (?, '2026-07', 101, 'user', '2026-07-04T00:00:00Z')""",
            (expectation_id,),
        )
        conn.execute(
            """INSERT INTO coverage_human_confirmations
               (expectation_id, period_key, document_id, evidence_json, updated_at)
               VALUES (?, '2026-07', 101, '{}', '2026-07-04T00:00:00Z')""",
            (expectation_id,),
        )
    result = client.post(url)
    assert result.status_code == 200
    finding = result.json()["findings"][0]
    assert finding["violations"] == ["title_mismatch"]
    assert finding["operation"]["patch"] == {"title": "2026-07 - Checking"}
    assert finding["proposed"]["tag_ids"] == [99]
    assert finding["proposed"]["document_type_id"] == 4
    with sqlite3.connect(path) as conn:
        conn.execute(
            """INSERT INTO coverage_schedule_matches
               (expectation_id, period_key, document_id, provenance, updated_at)
               VALUES (?, '2026-08', 101, 'user', '2026-08-04T00:00:00Z')""",
            (expectation_id,),
        )
        conn.execute(
            """INSERT INTO coverage_human_confirmations
               (expectation_id, period_key, document_id, evidence_json, updated_at)
               VALUES (?, '2026-08', 101, '{}', '2026-08-04T00:00:00Z')""",
            (expectation_id,),
        )
    assert client.post(url).json()["findings"][0]["missing_title_fields"] == ["period"]
    with sqlite3.connect(path) as conn:
        conn.execute(
            "DELETE FROM coverage_human_confirmations WHERE expectation_id = ? AND period_key = '2026-08'",
            (expectation_id,),
        )
    mock_paperless.update_document.assert_not_awaited()
    document = mock_paperless.list_documents.return_value[0]
    mock_paperless.get_document.return_value = document
    app.state.hub_settings.write_to_paperless = False
    review_url = f"/api/series/{series['id']}/title-review"
    apply_url = f"/api/series/{series['id']}/title-apply"
    review = client.post(review_url).json()
    item = review["findings"][0]
    body = {
        "expectation_updated_at": review["expectation_updated_at"],
        "membership_revision": review["membership_revision"],
        "selections": [
            {"document_id": 101, "preview_id": item["preview_id"], "title": "Old title"}
        ],
    }
    bad = {
        **body,
        "selections": [{"document_id": 101, "preview_id": "0" * 64, "title": "Old title"}],
    }
    assert client.post(apply_url, json=bad).status_code == 409
    duplicate = {**body, "selections": body["selections"] * 2}
    assert client.post(apply_url, json=duplicate).status_code == 422
    blank = {**body, "selections": [{**body["selections"][0], "title": "  "}]}
    assert client.post(apply_url, json=blank).status_code == 422
    mock_paperless.get_document.return_value = {**document, "title": "Modified after preview"}
    stale = client.post(apply_url, json=body)
    assert stale.json()["results"][0]["error_code"] == "stale_document"
    assert client.post(review_url).json()["accepted_exceptions"] == []
    mock_paperless.get_document.return_value = document
    kept = client.post(apply_url, json=body)
    assert kept.status_code == 200, kept.text
    assert kept.json()["results"][0]["status"] == "succeeded"
    assert len(client.post(review_url).json()["accepted_exceptions"]) == 1
    assert client.post("/api/triage/queue/naming-scan").json()["items_created"] == 0
    convention = {**expectation.json()["schedule"]["title_convention"], "queue_enabled": False}
    toggled = client.patch(
        f"/api/series/{series['id']}/schedule", json={"title_convention": convention}
    )
    assert toggled.status_code == 200, toggled.text
    assert len(client.post(review_url).json()["accepted_exceptions"]) == 1
    body["expectation_updated_at"] = toggled.json()["schedule_updated_at"]
    mock_paperless.update_document.assert_not_awaited()
    assert client.delete(f"/api/series/{series['id']}/title-exceptions/101").status_code == 204
    review = client.post(review_url).json()
    body["selections"][0].update(
        preview_id=review["findings"][0]["preview_id"], title="Custom title"
    )
    assert client.post(apply_url, json=body).status_code == 403
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.update_document.side_effect = httpx.ConnectError("Paperless unavailable")
    failed = client.post(apply_url, json=body)
    assert failed.json()["results"][0]["error_code"] == "paperless_patch_failed"
    assert client.post(review_url).json()["accepted_exceptions"] == []
    mock_paperless.update_document.reset_mock(side_effect=True)
    renamed = client.post(apply_url, json=body)
    assert renamed.status_code == 200, renamed.text
    assert renamed.json()["results"][0]["status"] == "succeeded", renamed.text
    mock_paperless.update_document.assert_awaited_once_with(101, {"title": "Custom title"})
    mock_paperless.list_documents.return_value = [{**document, "title": "Custom title"}]
    accepted = client.post(review_url).json()
    assert len(accepted["accepted_exceptions"]) == 1
    assert accepted["findings"] == []
    with sqlite3.connect(path) as conn:
        conn.execute(
            "UPDATE document_series_v2 SET membership_revision = membership_revision + 1 WHERE id = ?",
            (series["id"],),
        )
    assert len(client.post(review_url).json()["accepted_exceptions"]) == 1
    assert client.post(apply_url, json=body).status_code == 409
    mock_paperless.list_documents.return_value = [
        {**document, "title": "Custom title", "tags": [7, 99]}
    ]
    assert len(client.post(review_url).json()["findings"]) == 1
    mock_paperless.list_documents.return_value = [{**document, "title": "Changed elsewhere"}]
    changed = client.post(review_url).json()
    assert len(changed["findings"]) == 1
    with sqlite3.connect(path) as conn:
        conn.execute(
            """INSERT INTO series_schedule_migration_review
               (deployment_id, series_id, expectation_id, reason) VALUES (?, ?, ?, ?)""",
            (
                paperless_deployment_identity("http://paperless.test"),
                series["id"],
                expectation_id,
                "conflict",
            ),
        )
    conflict = client.post(
        apply_url,
        json={
            "expectation_updated_at": changed["expectation_updated_at"],
            "membership_revision": changed["membership_revision"],
            "selections": [
                {
                    "document_id": 101,
                    "preview_id": changed["findings"][0]["preview_id"],
                    "title": "2026-07 - Checking",
                }
            ],
        },
    )
    assert conflict.status_code == 409
    assert mock_paperless.update_document.await_count == 1


@pytest.mark.parametrize(
    "mode,write_fails", [("review", False), ("automatic", False), ("automatic", True)]
)
def test_title_automation_only_runs_after_new_membership(
    client, app, mock_paperless, tmp_path, mode, write_fails
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    documents = [
        {
            "id": 101,
            "correspondent": 42,
            "title": "Original",
            "created": "2026-07-01",
            "document_type": 3,
            "tags": [],
        },
        {
            "id": 102,
            "correspondent": 42,
            "title": "New",
            "created": "2026-08-01",
            "document_type": 3,
            "tags": [],
        },
    ]
    mock_paperless.list_documents.return_value = documents
    mock_paperless.get_document.return_value = documents[1]
    if write_fails:
        mock_paperless.update_document.side_effect = httpx.ConnectError("unavailable")
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101],
        },
    ).json()
    expectation = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "irregular",
            "status": "confirmed",
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{document_date} - {series}",
                "date_basis": "document_date",
                "example": "2026-08-01 - Checking",
                "on_add": mode,
            },
        },
    )
    assert expectation.status_code == 201, expectation.text
    response = client.post(f"/api/series/{series['id']}/members", json={"document_ids": [102]})
    assert response.status_code == 200, response.text
    assert 102 in response.json()["document_ids"]
    if mode == "review":
        mock_paperless.update_document.assert_not_awaited()
    else:
        mock_paperless.update_document.assert_awaited_once_with(
            102, {"title": "2026-08-01 - Checking"}
        )
        outcome = response.json()["title_addition"]
        assert outcome["renamed"] == (0 if write_fails else 1)
        assert outcome["review_needed"] == (1 if write_fails else 0)
    assert 102 in client.get("/api/series").json()[0]["document_ids"]
    mock_paperless.update_document.reset_mock()
    assert (
        client.post(f"/api/series/{series['id']}/members", json={"document_ids": [102]}).status_code
        == 200
    )
    mock_paperless.update_document.assert_not_awaited()


@pytest.mark.parametrize(
    "condition", ["writes_disabled", "missing_period", "migration_review", "ambiguous_tag"]
)
def test_title_automation_does_not_guess_when_evidence_is_incomplete(
    client, app, mock_paperless, tmp_path, condition
):
    path = _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = condition != "writes_disabled"
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {})
    documents = [
        {"id": 101, "correspondent": 42, "title": "Original", "created": "2026-07-01", "tags": []},
        {"id": 102, "correspondent": 42, "title": "New", "created": "2026-08-01", "tags": []},
    ]
    if condition == "ambiguous_tag":
        mock_paperless.fetch_all_metadata.return_value = (
            {42: "Example Bank"},
            TagNames({1: "Family", 2: "Avery", 3: "Quinn"}, parents={2: 1, 3: 1}),
            {},
        )
        documents[1]["tags"] = [2, 3]
    mock_paperless.list_documents.return_value = documents
    mock_paperless.get_document.return_value = documents[1]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101],
        },
    ).json()
    expectation = {
        "expectation_mode": "irregular",
        "status": "confirmed",
        "evidence": {"source": "user"},
        "title_convention": {
            "template": "{period}" if condition == "missing_period" else "{document_date}",
            "date_basis": "period" if condition == "missing_period" else "document_date",
            "example": "2026-08",
            "on_add": "automatic",
        },
    }
    if condition == "ambiguous_tag":
        expectation["title_convention"].update(
            template="{tag_person}",
            tag_bindings=[{"name": "person", "parent": "Family"}],
        )
    assert client.post(f"/api/series/{series['id']}/schedule", json=expectation).status_code == 201
    if condition == "migration_review":
        with sqlite3.connect(path) as conn:
            expectation_id = conn.execute(
                "SELECT id FROM source_expectations WHERE series_id = ?", (series["id"],)
            ).fetchone()[0]
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, reason) VALUES (?, ?, ?, ?)""",
                (
                    paperless_deployment_identity("http://paperless.test"),
                    series["id"],
                    expectation_id,
                    "conflict",
                ),
            )
    response = client.post(f"/api/series/{series['id']}/members", json={"document_ids": [102]})
    assert response.status_code == 200
    assert 102 in response.json()["document_ids"]
    mock_paperless.update_document.assert_not_awaited()
    assert response.json()["title_addition"]["review_needed"] == 1
    if condition == "migration_review":
        scan = client.post("/api/triage/queue/naming-scan")
        assert scan.status_code == 200, scan.text
        assert scan.json()["incomplete_groups"] == 1
        item = client.get("/api/triage/queue?type=naming_review").json()["items"][0]
        assert item["target_id"] == series["id"]
        assert item["metadata"]["incomplete"] is True
        assert "migration" in item["reason"].lower()
        mock_paperless.update_document.assert_not_awaited()


def test_reusable_naming_rules_resolve_scope_conflicts_and_draft_metadata(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        TagNames({7: "Family: Avery", 8: "Family: Quinn", 9: "Family"}, parents={7: 9, 8: 9}),
        {3: "Statement"},
    )
    payload = {
        "name": "Statements",
        "document_type_id": 3,
        "convention": {
            "template": "{document_date} - {document_type}",
            "date_basis": "document_date",
            "example": "2026-01-01 - Statement",
        },
    }
    created = client.post("/api/title-rules", json=payload)
    assert created.status_code == 201, created.text
    rule = created.json()
    assert client.post("/api/title-rules", json=payload).status_code == 409
    draft = {
        "document_id": 101,
        "correspondent_id": 42,
        "document_type_id": 3,
        "document_date": "2026-07-03",
        "tag_ids": [7],
    }
    preview = client.post("/api/title-rules/preview", json=draft)
    assert preview.json()["title"] == "2026-07-03 - Statement"
    assert client.post("/api/title-rules/preview", json={**draft, "document_date": None}).json()[
        "missing_fields"
    ] == ["document_date"]
    correspondent = {**payload, "name": "Bank", "document_type_id": None, "correspondent_id": 42}
    assert client.post("/api/title-rules", json=correspondent).status_code == 201
    assert client.post("/api/title-rules/preview", json=draft).json()["rule_name"] == "Bank"
    combined = {
        **payload,
        "name": "Bank statement",
        "correspondent_id": 42,
        "convention": {
            "template": "{tag_person}",
            "date_basis": "document_date",
            "example": "Avery",
            "tag_bindings": [{"name": "person", "parent": "Family", "mode": "leaf"}],
        },
    }
    assert client.post("/api/title-rules", json=combined).status_code == 201
    assert client.post("/api/title-rules/preview", json=draft).json()["title"] == "Avery"
    assert client.post("/api/title-rules/preview", json={**draft, "tag_ids": [7, 8]}).json()[
        "missing_fields"
    ] == ["tag_person"]
    assert (
        client.post("/api/title-rules/preview", json={**draft, "tag_ids": []}).json()["status"]
        == "missing"
    )
    invalid = {
        **payload,
        "document_type_id": 4,
        "convention": {"template": "{period}", "date_basis": "period", "example": "2026"},
    }
    assert client.post("/api/title-rules", json=invalid).status_code == 422
    update = {**payload, "name": "Updated", "expected_updated_at": rule["updated_at"]}
    updated = client.put(f"/api/title-rules/{rule['id']}", json=update)
    assert updated.status_code == 200
    assert client.put(f"/api/title-rules/{rule['id']}", json=update).status_code == 409
    assert (
        client.delete(
            f"/api/title-rules/{rule['id']}", params={"expected_updated_at": rule["updated_at"]}
        ).status_code
        == 409
    )
    assert (
        client.delete(
            f"/api/title-rules/{rule['id']}",
            params={"expected_updated_at": updated.json()["updated_at"]},
        ).status_code
        == 204
    )
    mock_paperless.update_document.assert_not_awaited()


def test_global_naming_fallback_precedence_and_review(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Bank"},
        TagNames({5: "Family", 6: "Avery", 7: "Tax", 8: "Records"}, parents={6: 5, 8: 6}),
        {3: "Statement"},
    )
    convention = {
        "template": "{document_date}",
        "date_basis": "document_date",
        "example": "2026-07-03",
    }
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [6, 7, 8],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = document
    draft = {
        "document_id": 101,
        "correspondent_id": 42,
        "document_type_id": 3,
        "document_date": "2026-07-03",
        "tag_ids": [6, 7, 8],
    }
    payload = {"name": "Everything else", "convention": convention}
    created = client.post("/api/title-rules", json=payload)
    assert created.status_code == 201, created.text
    fallback = created.json()
    assert fallback["convention"]["queue_enabled"] is False
    assert client.post("/api/title-rules", json=payload).status_code == 409
    assert client.post("/api/title-rules/preview", json=draft).json()["rule_id"] == fallback["id"]
    assert client.post("/api/triage/queue/naming-scan").json()["items_created"] == 0
    review = client.post(f"/api/title-rules/{fallback['id']}/title-review", json={}).json()
    assert review["findings"][0]["status"] == "ready"
    mock_paperless.list_document_page.assert_awaited_with(
        page_size=100, cursor=None, scope_params={}
    )
    scopes = [
        {"match_tag_id": 6},
        {"document_type_id": 3},
        {"document_type_id": 3, "match_tag_id": 6},
        {"correspondent_id": 42},
        {"correspondent_id": 42, "match_tag_id": 6},
        {"correspondent_id": 42, "document_type_id": 3},
        {
            "correspondent_id": 42,
            "document_type_id": 3,
            "match_tag_id": 5,
            "match_tag_mode": "descendant",
        },
        {
            "correspondent_id": 42,
            "document_type_id": 3,
            "match_tag_id": 6,
            "match_tag_mode": "descendant",
        },
        {"correspondent_id": 42, "document_type_id": 3, "match_tag_id": 6},
    ]
    rules = [fallback]
    for i, scope in enumerate(scopes):
        result = client.post(
            "/api/title-rules", json={"name": f"Rule {i}", **scope, "convention": convention}
        )
        assert result.status_code == 201, result.text
        rules.append(result.json())
        assert (
            client.post("/api/title-rules/preview", json=draft).json()["rule_id"] == rules[-1]["id"]
        )
    assert (
        client.post(
            "/api/title-rules/preview",
            json={
                **draft,
                "correspondent_id": None,
                "document_type_id": None,
                "tag_ids": [],
            },
        ).json()["rule_id"]
        == fallback["id"]
    )
    assert client.get("/api/title-rules").json()[-1]["id"] == fallback["id"]
    # Required values on the winner cannot be supplied by falling back.
    missing = client.post("/api/title-rules/preview", json={**draft, "document_date": None}).json()
    assert missing["status"] == "missing"
    assert missing["rule_id"] == rules[-1]["id"]
    unrelated = client.post(
        "/api/title-rules",
        json={
            "name": "Tax statements",
            "correspondent_id": 42,
            "document_type_id": 3,
            "match_tag_id": 7,
            "convention": convention,
        },
    ).json()
    conflict = client.post("/api/title-rules/preview", json=draft).json()
    assert conflict["status"] == "conflict"
    assert set(conflict["rule_ids"]) == {rules[-1]["id"], unrelated["id"]}
    body = {
        "expected_updated_at": fallback["updated_at"],
        "selections": [
            {
                "document_id": 101,
                "preview_id": review["findings"][0]["preview_id"],
                "title": "2026-07-03",
            }
        ],
    }
    assert (
        client.post(f"/api/title-rules/{fallback['id']}/title-apply", json=body).json()["results"][
            0
        ]["status"]
        == "failed"
    )
    for rule in reversed([*rules[1:], unrelated]):
        assert (
            client.delete(
                f"/api/title-rules/{rule['id']}",
                params={"expected_updated_at": rule["updated_at"]},
            ).status_code
            == 204
        )
    updated = client.put(
        f"/api/title-rules/{fallback['id']}",
        json={
            **payload,
            "expected_updated_at": fallback["updated_at"],
            "convention": {**convention, "queue_enabled": True},
        },
    )
    assert updated.status_code == 200, updated.text
    assert updated.json()["convention"]["queue_enabled"] is True
    mock_paperless.update_document.assert_not_awaited()


def test_naming_rule_preview_uses_custom_draft_and_optional_values(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = ({42: "Bank"}, {}, {3: "Invoice"})
    mock_paperless.list_custom_fields.return_value = [{"id": 12, "name": "Invoice number"}]
    created = client.post(
        "/api/title-rules",
        json={
            "name": "Invoices",
            "document_type_id": 3,
            "convention": {
                "template": "{document_type}{custom_invoice| - %s}",
                "date_basis": "document_date",
                "example": "Invoice - 123",
                "custom_field_bindings": [{"name": "invoice", "field_id": 12}],
            },
        },
    )
    assert created.status_code == 201, created.text
    draft = {"document_id": 101, "document_type_id": 3, "tag_ids": []}
    assert (
        client.post(
            "/api/title-rules/preview",
            json={**draft, "custom_fields": [{"field": 12, "value": "456"}]},
        ).json()["title"]
        == "Invoice - 456"
    )
    assert (
        client.post("/api/title-rules/preview", json={**draft, "custom_fields": []}).json()["title"]
        == "Invoice"
    )
    assert client.post("/api/title-rules/preview", json=draft).json()["missing_fields"] == [
        "custom_invoice"
    ]
    mock_paperless.list_custom_fields.return_value = [
        {
            "id": 12,
            "name": "Status",
            "data_type": "select",
            "extra_data": {"select_options": [{"id": 7, "label": "Approved"}]},
        }
    ]
    assert (
        client.post(
            "/api/title-rules/preview",
            json={
                **draft,
                "custom_fields": [{"field": 12, "value": "7"}],
            },
        ).json()["title"]
        == "Invoice - Approved"
    )
    assert client.post(
        "/api/title-rules/preview",
        json={
            **draft,
            "custom_fields": [{"field": 12, "value": 8}],
        },
    ).json()["missing_fields"] == ["custom_invoice"]
    mock_paperless.list_custom_fields.return_value = []
    assert client.post("/api/title-rules/preview", json={**draft, "custom_fields": []}).json()[
        "missing_fields"
    ] == ["custom_invoice"]


def test_naming_rule_review_rechecks_custom_fields_before_apply(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = ({42: "Bank"}, {}, {3: "Invoice"})
    mock_paperless.list_custom_fields.return_value = [{"id": 12, "name": "Invoice number"}]
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-01-01",
        "title": "Original",
        "tags": [],
        "custom_fields": [{"field": 12, "value": "123"}],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = {
        **document,
        "custom_fields": [{"field": 12, "value": "456"}],
    }
    response = client.post(
        "/api/title-rules",
        json={
            "name": "Invoices",
            "document_type_id": 3,
            "convention": {
                "template": "{document_type}{custom_invoice| - %s}",
                "date_basis": "document_date",
                "example": "Invoice - 123",
                "custom_field_bindings": [{"name": "invoice", "field_id": 12}],
            },
        },
    )
    assert response.status_code == 201, response.text
    rule = response.json()
    finding = client.post(f"/api/title-rules/{rule['id']}/title-review", json={}).json()[
        "findings"
    ][0]
    assert finding["proposed_title"] == "Invoice - 123"
    result = client.post(
        f"/api/title-rules/{rule['id']}/title-apply",
        json={
            "expected_updated_at": rule["updated_at"],
            "selections": [
                {
                    "document_id": 101,
                    "preview_id": finding["preview_id"],
                    "title": finding["proposed_title"],
                }
            ],
        },
    ).json()["results"][0]
    assert result["status"] == "failed"
    mock_paperless.update_document.assert_not_awaited()


def test_reusable_naming_rule_bulk_review_rechecks_evidence_and_records_variations(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = document
    rule = client.post(
        "/api/title-rules",
        json={
            "name": "Bank",
            "correspondent_id": 42,
            "convention": {
                "template": "{document_date} - {document_type}",
                "date_basis": "document_date",
                "example": "2026-07-03 - Statement",
            },
        },
    ).json()
    review_url = f"/api/title-rules/{rule['id']}/title-review"
    apply_url = f"/api/title-rules/{rule['id']}/title-apply"
    review = client.post(review_url, json={}).json()
    finding = review["findings"][0]
    assert finding["status"] == "ready"
    assert finding["proposed_title"] == "2026-07-03 - Statement"
    selection = {"document_id": 101, "preview_id": finding["preview_id"], "title": "Original"}
    body = {"expected_updated_at": rule["updated_at"], "selections": [selection]}
    mock_paperless.get_document.return_value = {**document, "created": "2026-07-04"}
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "failed"
    mock_paperless.update_document.assert_not_awaited()
    mock_paperless.get_document.return_value = document
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "succeeded"
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "accepted"
    change = {
        key: value for key, value in rule.items() if key not in {"id", "created_at", "updated_at"}
    }
    change["expected_updated_at"] = rule["updated_at"]
    change["convention"]["queue_enabled"] = False
    toggled = client.put(f"/api/title-rules/{rule['id']}", json=change)
    assert toggled.status_code == 200, toggled.text
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "accepted"
    change["expected_updated_at"] = toggled.json()["updated_at"]
    change["convention"]["queue_enabled"] = True
    toggled = client.put(f"/api/title-rules/{rule['id']}", json=change)
    assert toggled.status_code == 200
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "accepted"
    body["expected_updated_at"] = toggled.json()["updated_at"]
    mock_paperless.update_document.assert_not_awaited()
    assert client.delete(f"/api/title-rules/{rule['id']}/title-exceptions/101").status_code == 204
    selection["preview_id"] = client.post(review_url, json={}).json()["findings"][0]["preview_id"]
    selection["title"] = "2026-07-03 - Statement"
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "succeeded"
    mock_paperless.update_document.assert_awaited_once_with(101, {"title": selection["title"]})


def test_naming_review_queue_lifecycle_and_deployment_isolation(
    client, app, mock_paperless, tmp_path, monkeypatch
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = document
    rule = client.post(
        "/api/title-rules",
        json={
            "name": "Bank",
            "correspondent_id": 42,
            "convention": {
                "template": "{document_date} - {document_type}",
                "date_basis": "document_date",
                "example": "2026-07-03 - Statement",
            },
        },
    ).json()

    scan = client.post("/api/triage/queue/naming-scan")
    assert scan.status_code == 200, scan.text
    assert scan.json() == {"items_created": 1, "incomplete_groups": 0}
    item = client.get("/api/triage/queue?type=naming_review").json()["items"][0]
    assert item["target_id"] == rule["id"]
    assert client.post("/api/triage/queue/naming-scan").json()["items_created"] == 0
    assert (
        client.post(
            f"/api/triage/queue/{item['id']}/resolve", json={"action": "confirm"}
        ).status_code
        == 422
    )
    assert client.post(f"/api/triage/queue/{item['id']}/dismiss").status_code == 422
    assert (
        client.post(
            "/api/triage/queue/bulk", json={"item_ids": [item["id"]], "action": "confirm"}
        ).status_code
        == 422
    )
    assert client.post(f"/api/triage/queue/{item['id']}/defer").status_code == 200
    assert client.post("/api/triage/queue/naming-scan").status_code == 200
    assert client.get("/api/triage/queue?type=naming_review&status=deferred").json()["count"] == 1
    from doc_intelligence_hub.api.routers import document_sources

    original_review = document_sources.review_naming_rule

    async def unavailable(*args, **kwargs):
        raise HTTPException(status_code=503, detail="Paperless unavailable")

    monkeypatch.setattr(document_sources, "review_naming_rule", unavailable)
    assert client.post("/api/triage/queue/naming-scan").json()["incomplete_groups"] == 1
    assert client.get("/api/triage/queue?type=naming_review&status=deferred").json()["count"] == 1
    monkeypatch.setattr(document_sources, "review_naming_rule", original_review)

    finding = client.post(f"/api/title-rules/{rule['id']}/title-review", json={}).json()[
        "findings"
    ][0]
    response = client.post(
        f"/api/title-rules/{rule['id']}/title-apply",
        json={
            "expected_updated_at": rule["updated_at"],
            "selections": [
                {"document_id": 101, "preview_id": finding["preview_id"], "title": "Original"}
            ],
        },
    )
    assert response.json()["results"][0]["status"] == "succeeded"
    assert client.post("/api/triage/queue/naming-scan").status_code == 200
    assert client.get("/api/triage/queue?type=naming_review&status=deferred").json()["count"] == 0
    assert client.get("/api/triage/queue?type=naming_review&status=resolved").json()["count"] == 1

    app.state.hub_settings.paperless_url = "http://different-paperless.test"
    assert client.get("/api/triage/queue?type=naming_review&status=resolved").json()["count"] == 0
    assert client.get("/api/triage/stats").json()["by_type"].get("naming_review", 0) == 0
    assert client.get(f"/api/triage/queue/{item['id']}").status_code == 404
    assert client.post(f"/api/triage/queue/{item['id']}/undo").status_code == 404
    assert client.post(f"/api/triage/queue/{item['id']}/defer").status_code == 404


def test_naming_scan_does_not_reconcile_when_source_changes(
    client, app, mock_paperless, tmp_path, monkeypatch
):
    database_path = _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    rule = client.post(
        "/api/title-rules",
        json={
            "name": "Bank",
            "correspondent_id": 42,
            "convention": {
                "template": "{document_date} - {document_type}",
                "date_basis": "document_date",
                "example": "2026-07-03 - Statement",
            },
        },
    ).json()
    assert client.post("/api/triage/queue/naming-scan").status_code == 200
    from doc_intelligence_hub.api.routers import document_sources

    original_review = document_sources.review_naming_rule

    async def change_during_scan(*args, **kwargs):
        result = await original_review(*args, **kwargs)
        with sqlite3.connect(database_path) as connection:
            connection.execute(
                "UPDATE document_title_rules SET name = ? WHERE id = ?", ("Changed", rule["id"])
            )
        return result

    monkeypatch.setattr(document_sources, "review_naming_rule", change_during_scan)
    assert client.post("/api/triage/queue/naming-scan").status_code == 409
    assert client.get("/api/triage/queue?type=naming_review").json()["count"] == 1


def test_reusable_naming_review_paginates_and_blocks_competing_rules(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), "next", 101)
    mock_paperless.get_document.return_value = document
    convention = {
        "template": "{document_date}",
        "date_basis": "document_date",
        "example": "2026-07-03",
    }
    rule = client.post(
        "/api/title-rules", json={"name": "Bank", "correspondent_id": 42, "convention": convention}
    ).json()
    review_url = f"/api/title-rules/{rule['id']}/title-review"
    result = client.post(review_url, json={"cursor": "page"}).json()
    assert result["total"] == 101
    assert result["next_cursor"] == "next"
    mock_paperless.list_document_page.assert_awaited_once_with(
        page_size=100, cursor="page", scope_params={"correspondent__id": 42}
    )
    selection = {
        "document_id": 101,
        "preview_id": result["findings"][0]["preview_id"],
        "title": "2026-07-03",
    }
    assert (
        client.post(
            "/api/title-rules",
            json={
                "name": "Bank statements",
                "correspondent_id": 42,
                "document_type_id": 3,
                "convention": convention,
            },
        ).status_code
        == 201
    )
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "overridden"
    body = {"expected_updated_at": rule["updated_at"], "selections": [selection]}
    assert (
        client.post(f"/api/title-rules/{rule['id']}/title-apply", json=body).json()["results"][0][
            "status"
        ]
        == "failed"
    )
    assert (
        client.post(
            f"/api/title-rules/{rule['id']}/title-apply",
            json={**body, "selections": [selection, selection]},
        ).status_code
        == 422
    )
    mock_paperless.update_document.assert_not_awaited()


def test_naming_tag_conditions_and_manual_override(client, app, mock_paperless, tmp_path):
    database_path = _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Bank"},
        TagNames({5: "Family", 6: "Family: Avery", 7: "Other"}, parents={6: 5}),
        {3: "Statement"},
    )
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Original",
        "tags": [6],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = document
    convention = {
        "template": "{document_date}",
        "date_basis": "document_date",
        "example": "2026-07-03",
    }
    base = client.post(
        "/api/title-rules", json={"name": "Type", "document_type_id": 3, "convention": convention}
    ).json()
    scoped = client.post(
        "/api/title-rules",
        json={
            "name": "Family statements",
            "document_type_id": 3,
            "match_tag_id": 5,
            "match_tag_mode": "descendant",
            "convention": convention,
        },
    )
    assert scoped.status_code == 201, scoped.text
    scoped = scoped.json()
    draft = {
        "document_id": 101,
        "correspondent_id": 42,
        "document_type_id": 3,
        "document_date": "2026-07-03",
        "tag_ids": [6],
    }
    assert client.post("/api/title-rules/preview", json=draft).json()["rule_id"] == scoped["id"]
    assert (
        client.post("/api/title-rules/preview", json={**draft, "tag_ids": [5]}).json()["rule_id"]
        == base["id"]
    )
    assert (
        client.post("/api/title-rules/preview", json={**draft, "tag_ids": [999]}).json()["status"]
        == "conflict"
    )
    equal = client.post(
        "/api/title-rules",
        json={
            "name": "Exact",
            "document_type_id": 3,
            "match_tag_id": 6,
            "convention": convention,
        },
    )
    assert equal.status_code == 201
    assert (
        client.post("/api/title-rules/preview", json=draft).json()["rule_id"] == equal.json()["id"]
    )
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    mock_paperless.list_documents.return_value = [document]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101],
        },
    ).json()
    assert (
        client.post(
            f"/api/series/{series['id']}/schedule",
            json={
                "expectation_mode": "irregular",
                "status": "confirmed",
                "evidence": {"source": "user"},
                "title_convention": convention,
            },
        ).status_code
        == 201
    )
    assert client.post("/api/title-rules/preview", json=draft).json()["status"] == "series"
    manual = client.post(
        "/api/title-rules",
        json={
            "name": "One time",
            "mode": "manual",
            "convention": convention,
        },
    )
    assert manual.status_code == 201
    manual = manual.json()
    review = client.post(f"/api/title-rules/{manual['id']}/title-review", json={}).json()
    finding = review["findings"][0]
    assert finding["status"] == "ready"
    body = {
        "expected_updated_at": manual["updated_at"],
        "selections": [
            {
                "document_id": 101,
                "preview_id": finding["preview_id"],
                "title": "Custom",
            }
        ],
    }
    assert (
        client.post(f"/api/title-rules/{manual['id']}/title-apply", json=body).json()["results"][0][
            "status"
        ]
        == "succeeded"
    )
    mock_paperless.update_document.assert_awaited_once_with(101, {"title": "Custom"})
    with sqlite3.connect(database_path) as conn:
        assert (
            conn.execute(
                "SELECT COUNT(*) FROM document_title_rule_exceptions WHERE rule_id = ?",
                (manual["id"],),
            ).fetchone()[0]
            == 0
        )
    assert (
        client.post(f"/api/title-rules/{manual['id']}/title-review", json={}).json()["findings"][0][
            "status"
        ]
        == "ready"
    )
    assert client.post("/api/title-rules/preview", json=draft).json()["status"] == "series"


def test_tag_rule_apply_rechecks_changed_tag_membership(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Bank"},
        TagNames({5: "Family", 6: "Family: Avery"}, parents={6: 5}),
        {3: "Statement"},
    )
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-07-03",
        "title": "Old",
        "tags": [6],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = {**document, "tags": []}
    rule = client.post(
        "/api/title-rules",
        json={
            "name": "Family",
            "document_type_id": 3,
            "match_tag_id": 5,
            "match_tag_mode": "descendant",
            "convention": {
                "template": "{document_date}",
                "date_basis": "document_date",
                "example": "2026-07-03",
            },
        },
    ).json()
    finding = client.post(f"/api/title-rules/{rule['id']}/title-review", json={}).json()[
        "findings"
    ][0]
    response = client.post(
        f"/api/title-rules/{rule['id']}/title-apply",
        json={
            "expected_updated_at": rule["updated_at"],
            "selections": [
                {
                    "document_id": 101,
                    "preview_id": finding["preview_id"],
                    "title": finding["proposed_title"],
                }
            ],
        },
    )
    assert response.json()["results"][0]["status"] == "failed"
    mock_paperless.update_document.assert_not_awaited()


def test_reusable_naming_rules_are_isolated_by_paperless_deployment(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {})
    payload = {
        "name": "Bank",
        "correspondent_id": 42,
        "convention": {
            "template": "{correspondent}",
            "date_basis": "document_date",
            "example": "Example Bank",
        },
    }
    original = client.post("/api/title-rules", json=payload).json()
    app.state.hub_settings.paperless_url = "http://other-paperless.test"
    assert client.get("/api/title-rules").json() == []
    assert client.post("/api/title-rules", json=payload).status_code == 201
    assert (
        client.delete(
            f"/api/title-rules/{original['id']}",
            params={"expected_updated_at": original["updated_at"]},
        ).status_code
        == 409
    )
    app.state.hub_settings.paperless_url = "http://paperless.test"
    assert [rule["id"] for rule in client.get("/api/title-rules").json()] == [original["id"]]


def test_ambiguous_naming_rule_requires_current_per_field_choices(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Bank"},
        TagNames({1: "Family", 2: "Avery", 3: "Quinn"}, parents={2: 1, 3: 1}),
        {3: "Invoice"},
    )
    mock_paperless.list_custom_fields.return_value = [{"id": 12, "name": "Invoice"}]
    document = {
        "id": 101,
        "correspondent": 42,
        "document_type": 3,
        "created": "2026-01-01",
        "title": "Original",
        "tags": [2, 3],
        "custom_fields": [{"field": 12, "value": "123"}],
    }
    mock_paperless.list_document_page.return_value = PaperlessPage((document,), None, 1)
    mock_paperless.get_document.return_value = document
    rule = client.post(
        "/api/title-rules",
        json={
            "name": "Invoices",
            "document_type_id": 3,
            "convention": {
                "template": "{tag_person}{custom_invoice| - %s}",
                "date_basis": "document_date",
                "example": "Avery - 123",
                "tag_bindings": [{"name": "person", "parent": "Family"}],
                "custom_field_bindings": [{"name": "invoice", "field_id": 12}],
            },
        },
    ).json()
    review_url = f"/api/title-rules/{rule['id']}/title-review"
    apply_url = f"/api/title-rules/{rule['id']}/title-apply"
    finding = client.post(review_url, json={}).json()["findings"][0]
    assert finding["status"] == "needs_choice"
    assert finding["title_resolution"]["choices"] == {"tag_person": ["Avery", "Quinn"]}
    selected = {
        "document_id": 101,
        "preview_id": finding["preview_id"],
        "title": "Avery - 123",
        "title_choices": {"tag_person": "Avery"},
    }
    body = {"expected_updated_at": rule["updated_at"], "selections": [selected]}
    mock_paperless.get_document.return_value = {
        **document,
        "custom_fields": [{"field": 12, "value": "456"}],
    }
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "failed"
    mock_paperless.update_document.assert_not_awaited()
    mock_paperless.get_document.return_value = document
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "succeeded"
    mock_paperless.update_document.assert_awaited_once_with(101, {"title": "Avery - 123"})
    changed = {**document, "title": "Avery - 123"}
    mock_paperless.list_document_page.return_value = PaperlessPage((changed,), None, 1)
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "accepted"
    changed["custom_fields"] = [{"field": 12, "value": "456"}]
    assert client.post(review_url, json={}).json()["findings"][0]["status"] == "needs_choice"


def test_series_subject_choices_do_not_change_metadata_policy(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Bank"},
        TagNames(
            {1: "Family", 2: "Avery", 3: "Quinn", 4: "Forms", 5: "W-2", 6: "1099", 9: "Other"},
            parents={2: 1, 3: 1, 5: 4, 6: 4},
        ),
        {},
    )
    document = {
        "id": 101,
        "correspondent": 42,
        "title": "Old",
        "created": "2026-07-03",
        "tags": [2, 3, 5, 6],
    }
    mock_paperless.list_documents.return_value = [document]
    mock_paperless.get_document.return_value = document
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Taxes",
            "kind": "tax_document",
            "document_ids": [101],
        },
    ).json()
    response = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "irregular",
            "status": "confirmed",
            "evidence": {"source": "user"},
            "metadata_policy": {"any_of": [9]},
            "title_convention": {
                "template": "{subject} - {tag_form}",
                "date_basis": "document_date",
                "example": "Avery - W-2",
                "subject_binding": {"tag_ids": [2, 3]},
                "tag_bindings": [{"name": "form", "parent": "Forms"}],
            },
        },
    )
    assert response.status_code == 201, response.text
    assert response.json()["schedule"]["metadata_policy"]["any_of"] == [9]
    review_url, apply_url = (
        f"/api/series/{series['id']}/title-review",
        f"/api/series/{series['id']}/title-apply",
    )
    review = client.post(review_url).json()
    finding = review["findings"][0]
    assert finding["title_resolution"]["choices"] == {
        "subject": ["Avery", "Quinn"],
        "tag_form": ["1099", "W-2"],
    }
    selection = {
        "document_id": 101,
        "preview_id": finding["preview_id"],
        "title": "Avery - W-2",
        "title_choices": {"subject": "Avery", "tag_form": "W-2"},
    }
    body = {
        "expectation_updated_at": review["expectation_updated_at"],
        "membership_revision": review["membership_revision"],
        "selections": [selection],
    }
    invalid = {
        **body,
        "selections": [{**selection, "title_choices": {"subject": "Avery", "tag_form": "Other"}}],
    }
    assert client.post(apply_url, json=invalid).status_code == 409
    app.state.hub_settings.write_to_paperless = False
    assert client.post(apply_url, json=body).status_code == 403
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.list_documents.return_value = [{**document, "tags": [2, 5, 6]}]
    assert client.post(apply_url, json=body).status_code == 409
    mock_paperless.update_document.assert_not_awaited()
    mock_paperless.list_documents.return_value = [document]
    assert client.post(apply_url, json=body).json()["results"][0]["status"] == "succeeded"
    mock_paperless.update_document.assert_awaited_once_with(101, {"title": "Avery - W-2"})
    mock_paperless.list_documents.return_value = [{**document, "title": "Avery - W-2"}]
    assert len(client.post(review_url).json()["accepted_exceptions"]) == 1


def test_series_custom_title_placeholder_persists_and_previews(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {})
    mock_paperless.list_custom_fields.return_value = [{"id": 12, "name": "Invoice number"}]
    document = {
        "id": 101,
        "correspondent": 42,
        "title": "Old",
        "created": "2026-07-03",
        "tags": [],
        "custom_fields": [{"field": 12, "value": "123"}],
    }
    mock_paperless.list_documents.return_value = [document]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Bills",
            "kind": "bill",
            "document_ids": [101],
        },
    ).json()
    result = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "irregular",
            "status": "confirmed",
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{series}{custom_invoice| - %s}",
                "date_basis": "document_date",
                "example": "Bills - 123",
                "custom_field_bindings": [{"name": "invoice", "field_id": 12}],
            },
        },
    )
    assert result.status_code == 201, result.text
    url = f"/api/series/{series['id']}/title-review"
    response = client.post(url)
    assert response.status_code == 200, response.text
    assert response.json()["findings"][0]["proposed"]["title"] == "Bills - 123"
    document["custom_fields"] = []
    assert client.post(url).json()["findings"][0]["proposed"]["title"] == "Bills"
    mock_paperless.list_custom_fields.return_value = []
    assert client.post(url).json()["findings"][0]["missing_title_fields"] == ["custom_invoice"]


def test_series_tag_title_placeholder_persists_and_previews(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        TagNames({6: "Tax Form", 7: "Tax Form: W-2"}, parents={7: 6}),
        {},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": 101,
            "correspondent": 42,
            "title": "Old",
            "created": "2026-07-03",
            "tags": [7],
        }
    ]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Taxes",
            "kind": "tax_document",
            "document_ids": [101],
        },
    ).json()
    expectation = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "irregular",
            "status": "confirmed",
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{tag_form} - {series}",
                "date_basis": "document_date",
                "example": "W-2 - Taxes",
                "tag_bindings": [{"name": "form", "parent": "Tax Form", "mode": "leaf"}],
            },
        },
    )
    assert expectation.status_code == 201, expectation.text
    binding = expectation.json()["schedule"]["title_convention"]["tag_bindings"][0]
    assert binding == {"name": "form", "parent": "Tax Form", "mode": "leaf"}
    preview = client.post(f"/api/series/{series['id']}/title-review")
    assert preview.status_code == 200, preview.text
    assert preview.json()["findings"][0]["proposed"]["title"] == "W-2 - Taxes"
    inherited = client.post(
        "/api/title-rules/preview",
        json={
            "document_id": 101,
            "correspondent_id": 42,
            "tag_ids": [7],
        },
    ).json()
    assert inherited["status"] == "series"
    assert inherited["series_id"] == series["id"]


def test_title_review_reports_a_refresh_failure_after_an_earlier_acceptance(
    client, app, mock_paperless, tmp_path, monkeypatch
) -> None:
    from doc_intelligence_hub.api.routers import document_sources

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {})
    documents = [
        {"id": 101, "correspondent": 42, "title": "First", "created": "2026-07-03", "tags": []},
        {"id": 102, "correspondent": 42, "title": "Second", "created": "2026-07-04", "tags": []},
    ]
    mock_paperless.list_documents.return_value = documents
    mock_paperless.get_document.side_effect = lambda document_id: next(
        document for document in documents if document["id"] == document_id
    )
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking",
            "kind": "statement",
            "document_ids": [101, 102],
        },
    ).json()
    expectation = client.post(
        f"/api/series/{series['id']}/schedule",
        json={
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly"},
            "evidence": {"source": "user"},
            "title_convention": {
                "template": "{document_date} - {series}",
                "date_basis": "document_date",
                "example": "2026-07-03 - Checking",
            },
        },
    )
    assert expectation.status_code == 201
    review_url = f"/api/series/{series['id']}/title-review"
    apply_url = f"/api/series/{series['id']}/title-apply"
    review = client.post(review_url).json()
    titles = {document["id"]: document["title"] for document in documents}
    selections = [
        {
            "document_id": item["operation"]["document_id"],
            "preview_id": item["preview_id"],
            "title": titles[item["operation"]["document_id"]],
        }
        for item in review["findings"]
    ]
    original = document_sources.preview_title_review
    calls = 0

    async def fail_second_refresh(*args, **kwargs):
        nonlocal calls
        calls += 1
        if calls == 3:
            raise HTTPException(status_code=503, detail="Paperless unavailable")
        return await original(*args, **kwargs)

    monkeypatch.setattr(document_sources, "preview_title_review", fail_second_refresh)
    response = client.post(
        apply_url,
        json={
            "expectation_updated_at": review["expectation_updated_at"],
            "membership_revision": review["membership_revision"],
            "selections": selections,
        },
    )
    assert response.status_code == 200
    results = response.json()["results"]
    assert [item["status"] for item in results] == ["succeeded", "failed"]
    assert results[1]["error_code"] == "title_review_unavailable"
    accepted = client.post(review_url).json()["accepted_exceptions"]
    assert [item["operation"]["document_id"] for item in accepted] == [results[0]["document_id"]]
    mock_paperless.update_document.assert_not_awaited()


def test_document_series_context_is_source_scoped(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [
        {"id": 42, "name": "Example Bank"},
        {"id": 43, "name": "Other Bank"},
    ]
    assert client.post("/api/sources/sync").status_code == 200
    for source_id in (42, 43):
        assert (
            client.post(
                "/api/series",
                json={
                    "source_correspondent_id": source_id,
                    "name": f"Series {source_id}",
                    "kind": "statement",
                    "document_ids": [source_id],
                },
            ).status_code
            == 201
        )
    mock_paperless.get_document.return_value = {"id": 1, "correspondent": 42}
    response = client.get("/api/documents/1/series-context")
    assert response.status_code == 200
    assert response.json()["correspondent_id"] == 42
    assert [series["name"] for series in response.json()["series"]] == ["Series 42"]
    mock_paperless.get_document.return_value = {"id": 1, "correspondent": None}
    assert client.get("/api/documents/1/series-context").json() == {
        "correspondent_id": None,
        "series": [],
    }


def test_recent_series_documents_are_bounded_and_sorted_across_member_batches(
    client, app, mock_paperless, tmp_path
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "History",
            "kind": "statement",
            "document_ids": list(range(1, 206)),
        },
    ).json()

    async def page(*, page_size, ordering, scope_params):
        assert page_size == 4
        assert ordering == "-created,-id"
        ids = [int(value) for value in scope_params["id__in"].split(",")]
        assert len(ids) <= 200
        documents = [
            {"id": item, "title": f"Statement {item}", "created": f"2026-{item % 12 + 1:02}-01"}
            for item in ids
        ]
        documents.sort(key=lambda item: (item["created"], item["id"]), reverse=True)
        return PaperlessPage(results=tuple(documents[:4]), next_cursor=None, total_count=len(ids))

    mock_paperless.list_document_page.side_effect = page
    response = client.get(f"/api/series/{series['id']}/recent-documents")
    assert response.status_code == 200
    assert [item["id"] for item in response.json()] == [203, 191, 179, 167]
    assert mock_paperless.list_document_page.await_count == 2
    assert client.get("/api/series/missing/recent-documents").status_code == 404


def test_combined_confirmation_stays_together_after_reanalysis(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Credit Card"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": month,
            "title": f"Label {month}",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": f"2026-{month:02d}-03",
            "content": f"Card ending in {1234 if month <= 2 else 9876}",
        }
        for month in range(1, 5)
    ]
    client.post("/api/sources/sync")
    before = client.post("/api/sources/42/series-analysis").json()
    assert len(before["suggestions"]) == 2
    confirmed = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Replacement card history",
            "kind": "statement",
            "document_ids": [1, 2, 3, 4],
        },
    ).json()
    assert client.get("/api/sources/42/series-analysis").json() is None
    after = client.post("/api/sources/42/series-analysis").json()
    assert len(after["suggestions"]) == 1
    assert after["suggestions"][0]["document_ids"] == [1, 2, 3, 4]
    assert after["suggestions"][0]["statement_series_id"] == confirmed["id"]


def test_series_analysis_can_target_a_linked_tyrion_account(
    client, app, mock_paperless, tmp_path
) -> None:
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": 1,
            "title": "Example Bank Checking 1234 January",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-01-03",
        },
        {
            "id": 2,
            "title": "Example Bank Checking 1234 February",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-02-03",
        },
        {
            "id": 3,
            "title": "Example Bank Savings 9876 January",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-01-04",
        },
        {
            "id": 4,
            "title": "Portal download",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-03-03",
            "content": "Card ending in 1234",
        },
        {
            "id": 5,
            "title": "Old misleading title 1234",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": "2026-03-03",
            "content": "Card ending in 9876",
        },
    ]
    client.post("/api/sources/sync")

    deployment_id = paperless_deployment_identity("http://paperless.test")
    database = Database(database_path)
    with database.connect() as connection:
        connection.execute(
            """INSERT INTO external_document_candidates (
                   id, deployment_id, connector_ref, series_ref, source_generation,
                   source_as_of, kind, active, display_hint, confidence, basis_json,
                   account_name, institution_name, account_type, account_last_four
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (
                "account-1234",
                deployment_id,
                "tyrion",
                "checking-1234",
                "test",
                "2026-10-19T00:00:00Z",
                "accountStatementCandidate",
                1,
                "Example Bank checking Ã¢â‚¬Â¢Ã¢â‚¬Â¢Ã¢â‚¬Â¢Ã¢â‚¬Â¢ 1234",
                0.9,
                json.dumps(["account_suffix"]),
                "Checking",
                "Example Bank",
                "checking",
                "1234",
            ),
        )
    database.close()

    response = client.post(
        "/api/sources/42/series-analysis",
        json={"signal_id": "account-1234"},
    )

    assert response.status_code == 200, response.text
    payload = response.json()
    assert payload["signal_id"] == "account-1234"
    assert payload["signal_label"] == "Example Bank checking Ã¢â‚¬Â¢Ã¢â‚¬Â¢Ã¢â‚¬Â¢Ã¢â‚¬Â¢ 1234"
    assert [item["id"] for item in payload["documents"]] == [1, 2, 4]
    relationship = client.put(
        "/api/external-signals/account-1234/relationship",
        json={"source_correspondent_id": 42, "resolution": "linked"},
    )
    assert relationship.status_code == 200
    related = client.post("/api/sources/42/series-analysis")
    assert related.status_code == 200, related.text
    linked_suggestion = next(
        item
        for item in related.json()["suggestions"]
        if "confirmed_account_correspondent_match" in item["evidence"]["reason_codes"]
    )
    assert set(linked_suggestion["document_ids"]) == {1, 2, 4}
    assert client.get("/api/sources/42/series-analysis?signal_id=account-1234").json() == payload
    selected = client.post(
        "/api/sources/42/series-analysis",
        json={"signal_id": "account-1234", "scope": "selected", "document_ids": [1, 5]},
    )
    assert selected.status_code == 409
    assert selected.json()["error"]["code"] == "series_analysis_scope_conflict"
    recent = client.post(
        "/api/sources/42/series-analysis",
        json={"signal_id": "account-1234", "scope": "recent", "recent_limit": 2},
    )
    assert recent.status_code == 200
    assert recent.json()["scope_document_ids"] == [4, 2]
    assert client.get("/api/sources/42/series-analysis?signal_id=account-1234").json() == payload


def test_dismissed_series_candidate_stays_excluded_from_analysis(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = (
        {42: "Example Bank"},
        {7: "Finance"},
        {3: "Statement"},
    )
    mock_paperless.list_documents.return_value = [
        {
            "id": month,
            "title": f"Example Bank Checking Statement 2026-{month:02d}",
            "correspondent": 42,
            "document_type": 3,
            "tags": [7],
            "created": f"2026-{month:02d}-03",
        }
        for month in range(1, 5)
    ]
    client.post("/api/sources/sync")
    first = client.post("/api/sources/42/series-analysis").json()
    document_ids = first["suggestions"][0]["document_ids"]

    dismissed = client.post(
        "/api/sources/42/series-analysis/dismiss",
        json={"document_ids": document_ids},
    )
    second = client.post("/api/sources/42/series-analysis")

    assert dismissed.status_code == 204
    assert second.status_code == 200
    assert second.json()["suggestions"] == []
    assert second.json()["observed_summary"]["excluded_document_count"] == 4


def test_candidate_dismissal_and_document_exclusions_are_independent_and_reversible(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    mock_paperless.list_documents.return_value = [
        {
            "id": document_id,
            "title": f"Checking {account}",
            "correspondent": 42,
            "document_type": 3,
            "tags": [],
            "created": f"2026-0{month}-03",
            "content": "",
        }
        for document_id, account, month in (
            (1, 1234, 1),
            (2, 1234, 2),
            (3, 5678, 1),
            (4, 5678, 2),
            (5, 5678, 3),
            (6, 9876, 1),
            (7, 9876, 2),
        )
    ]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Reviewed",
            "kind": "statement",
            "document_ids": [6, 7],
        },
    ).json()
    full = client.post("/api/sources/42/series-analysis").json()
    candidate = next(item for item in full["suggestions"] if item["document_ids"] == [1, 2])
    key = candidate["suggestion_key"]
    path = "/api/sources/42/series-analysis"
    dismissed = client.post(
        f"{path}/candidate-dismissals",
        json={"suggestion_key": key, "scope": "selected", "document_ids": [1, 2]},
    )
    assert dismissed.status_code == 204, dismissed.text
    assert client.get(path).json() is None
    saved = client.get(f"{path}/candidate-dismissals").json()
    assert len(saved) == 1
    assert saved[0]["suggestion_key"] == key
    assert saved[0]["document_ids"] == [1, 2]
    assert (
        client.post(f"{path}/document-exclusions", json={"document_ids": [3, 6]}).status_code == 204
    )
    exclusions = client.get(f"{path}/document-exclusions").json()
    assert {(item["document_id"], item["origin"]) for item in exclusions} == {
        (3, "source"),
        (6, "source"),
    }

    refreshed = client.post(path).json()
    assert {tuple(item["document_ids"]) for item in refreshed["suggestions"]} == {(4, 5), (6, 7)}
    reviewed = next(item for item in refreshed["suggestions"] if item["document_ids"] == [6, 7])
    assert reviewed["statement_series_id"] == series["id"]
    assert refreshed["observed_summary"]["excluded_document_count"] == 1
    assert client.get("/api/series").json()[0]["document_ids"] == [6, 7]

    assert client.request(
        "DELETE", f"{path}/document-exclusions", json={"document_ids": [3], "origin": "legacy"}
    ).json() == {"restored": 0}
    assert len(client.get(f"{path}/candidate-dismissals").json()) == 1
    restored = client.delete(f"{path}/candidate-dismissals/{key}")
    assert restored.json() == {"restored": 1}
    assert client.get(path).json() is None
    refreshed = client.post(path).json()
    assert {tuple(item["document_ids"]) for item in refreshed["suggestions"]} == {
        (1, 2),
        (4, 5),
        (6, 7),
    }
    restore_documents = client.request(
        "DELETE", f"{path}/document-exclusions", json={"document_ids": [3], "origin": "source"}
    )
    assert restore_documents.json() == {"restored": 1}
    assert [item["document_id"] for item in client.get(f"{path}/document-exclusions").json()] == [6]
    assert {tuple(item["document_ids"]) for item in client.post(path).json()["suggestions"]} == {
        (1, 2),
        (3, 4, 5),
        (6, 7),
    }

    stale = client.post(f"{path}/candidate-dismissals", json={"suggestion_key": "unknown"})
    assert stale.status_code == 409
    assert stale.json()["error"]["code"] == "series_candidate_changed"
    reviewed_key = reviewed["suggestion_key"]
    assert (
        client.post(
            f"{path}/candidate-dismissals", json={"suggestion_key": reviewed_key}
        ).status_code
        == 409
    )
    assert (
        client.post(f"{path}/document-exclusions", json={"document_ids": [1, 999]}).status_code
        == 409
    )
    assert client.get(f"{path}/candidate-dismissals").json() == []


def test_not_recurring_rules_suggest_future_matches_without_excluding_them(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    mock_paperless.list_documents.return_value = [
        {
            "id": 1,
            "title": "Annual notice 2025",
            "correspondent": 42,
            "document_type": 3,
            "added": "2020-01-01T00:00:00Z",
        },
        {
            "id": 2,
            "title": "Annual notice 2026",
            "correspondent": 42,
            "document_type": 3,
            "added": "2099-01-01T00:00:00Z",
        },
        {
            "id": 3,
            "title": "Annual notice 2024",
            "correspondent": 42,
            "document_type": 3,
            "added": "2020-01-01T00:00:00Z",
        },
        {
            "id": 4,
            "title": "Annual notice 2027",
            "correspondent": 42,
            "document_type": 4,
            "added": "2099-01-01T00:00:00Z",
        },
        {"id": 5, "title": "Annual notice 2028", "correspondent": 42, "document_type": 3},
    ]
    client.post("/api/sources/sync")
    base = "/api/sources/42/series-analysis"
    assert (
        client.post(
            f"{base}/document-exclusions", json={"document_ids": [1], "create_rule": True}
        ).status_code
        == 204
    )
    result = client.get(f"{base}/exclusion-rules").json()
    assert len(result["rules"]) == 1
    assert result["missing_added"] is True
    assert [(item["document_id"], item["example_title"]) for item in result["suggestions"]] == [
        (2, "Annual notice 2025")
    ]
    assert [item["document_id"] for item in client.get(f"{base}/document-exclusions").json()] == [1]
    rule_id = result["rules"][0]["id"]
    dismissal = f"{base}/exclusion-rules/{rule_id}/dismiss/2"
    assert client.post(dismissal).status_code == 204
    dismissed = client.get(f"{base}/exclusion-rules").json()
    assert dismissed["suggestions"] == []
    assert dismissed["dismissed"][0]["document_id"] == 2
    assert [item["document_id"] for item in client.get(f"{base}/document-exclusions").json()] == [1]
    assert client.delete(dismissal).json() == {"restored": 1}
    assert client.get(f"{base}/exclusion-rules").json()["suggestions"][0]["document_id"] == 2
    assert client.post(f"{base}/exclusion-rules/{rule_id}/dismiss/4").status_code == 409
    assert client.post(dismissal).status_code == 204
    assert client.delete(f"{base}/exclusion-rules/{rule_id}").json() == {"deleted": 1}
    after_delete = client.get(f"{base}/exclusion-rules").json()
    assert after_delete["suggestions"] == []
    assert after_delete["dismissed"] == []
    assert [item["document_id"] for item in client.get(f"{base}/document-exclusions").json()] == [1]


def test_rule_creation_rejects_missing_evidence_without_saving_exclusion(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    mock_paperless.list_documents.return_value = [
        {"id": 1, "title": "Notice", "correspondent": 42, "document_type": None},
    ]
    client.post("/api/sources/sync")
    base = "/api/sources/42/series-analysis"
    assert (
        client.post(
            f"{base}/document-exclusions", json={"document_ids": [1], "create_rule": True}
        ).status_code
        == 422
    )
    assert client.get(f"{base}/document-exclusions").json() == []


def test_source_additive_tables_are_created_on_existing_schema_restart(tmp_path) -> None:
    path = tmp_path / "source-upgrade.sqlite"
    original = SourceDatabase(path, "deployment")
    connection = original.connect()
    with connection:
        connection.execute("DROP TABLE source_exclusion_rule_dismissals")
        connection.execute("DROP TABLE source_exclusion_rules")
        connection.execute("DROP TABLE source_custom_icons")
        connection.execute("DROP TABLE source_website_lookups")
        connection.execute("DROP TABLE source_website_lookup_settings")
        connection.execute("DROP TABLE source_payee_suggestion_dismissals")
    original.close()

    reopened = SourceDatabase(path, "deployment")
    try:
        tables = {
            row["name"]
            for row in reopened.connect().execute(
                "SELECT name FROM sqlite_master WHERE type='table'"
            )
        }
        assert {
            "source_exclusion_rules",
            "source_exclusion_rule_dismissals",
            "source_custom_icons",
            "source_website_lookups",
            "source_website_lookup_settings",
            "source_payee_suggestion_dismissals",
        } <= tables
    finally:
        reopened.close()


def test_website_lookup_is_opt_in_reviewed_and_preserves_existing_icons(
    client, app, mock_paperless, tmp_path, monkeypatch
) -> None:
    from doc_intelligence_hub.modules.document_sources.website_lookup import WebsiteSuggestion

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    client.post("/api/sources/sync")
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, format="PNG")
    lookup = AsyncMock(return_value=WebsiteSuggestion("Example", "Finance", image.getvalue(), None))
    monkeypatch.setattr("doc_intelligence_hub.api.routers.document_sources.lookup_website", lookup)
    settings_url = "/api/sources/website-lookup/settings"
    assert client.get(settings_url).json() == {"enabled": False}
    source = client.get("/api/sources/42").json()

    def save_website(url, icon=None):
        nonlocal source
        response = client.put(
            "/api/sources/42/metadata",
            json={
                "category": source["category"],
                "website_url": url,
                "icon": icon,
                "expected_updated_at": source["updated_at"],
            },
        )
        assert response.status_code == 200, response.text
        source = response.json()

    save_website("https://example.com")
    lookup.assert_not_awaited()
    assert client.put(settings_url, json={"enabled": True}).json() == {"enabled": True}
    save_website("https://example.org")
    lookup.assert_awaited_once_with("https://example.org", include_icon=True)
    suggestion = client.get("/api/sources/42/website-lookup").json()
    assert suggestion["status"] == "ready" and suggestion["has_icon"]
    assert source["icon"] is None and source["category"] is None
    applied = client.post(
        "/api/sources/42/website-lookup/apply",
        json={
            "lookup_id": suggestion["id"],
            "expected_updated_at": source["updated_at"],
            "use_category": True,
            "use_icon": True,
        },
    )
    assert applied.status_code == 200, applied.text
    source = applied.json()
    assert source["icon"] == "upload" and source["category"] == "Finance"
    assert client.get("/api/sources/42/custom-icon").content == image.getvalue()
    save_website("https://example.net", icon="upload")
    lookup.assert_awaited_once()
    assert client.get("/api/sources/42/website-lookup").json() is None
    manual = client.post("/api/sources/42/website-lookup")
    assert manual.status_code == 202
    lookup.assert_awaited_with("https://example.net", include_icon=False)
    suggestion = client.get("/api/sources/42/website-lookup").json()
    rejected = client.post(
        "/api/sources/42/website-lookup/apply",
        json={
            "lookup_id": suggestion["id"],
            "expected_updated_at": source["updated_at"],
            "use_icon": True,
        },
    )
    assert rejected.status_code == 409
    assert client.get("/api/sources/42/custom-icon").content == image.getvalue()


def test_website_lookup_failure_is_persisted_for_retry(
    client, app, mock_paperless, tmp_path, monkeypatch
):
    from doc_intelligence_hub.modules.document_sources.website_lookup import WebsiteLookupError

    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    client.post("/api/sources/sync")
    source = client.get("/api/sources/42").json()
    client.put(
        "/api/sources/42/metadata",
        json={
            "category": None,
            "website_url": "http://127.0.0.1",
            "icon": None,
            "expected_updated_at": source["updated_at"],
        },
    )
    monkeypatch.setattr(
        "doc_intelligence_hub.api.routers.document_sources.lookup_website",
        AsyncMock(side_effect=WebsiteLookupError("Public address required.")),
    )
    assert client.post("/api/sources/42/website-lookup").status_code == 202
    result = client.get("/api/sources/42/website-lookup").json()
    assert result["status"] == "failed" and result["error"] == "Public address required."


def test_logo_lookup_is_manual_and_uses_saved_website(
    client, app, mock_paperless, tmp_path, monkeypatch
):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    client.post("/api/sources/sync")
    source = client.get("/api/sources/42").json()
    assert client.post("/api/sources/42/logo-lookup").status_code == 422
    response = client.put(
        "/api/sources/42/metadata",
        json={
            "category": None,
            "website_url": "https://example.com",
            "icon": None,
            "expected_updated_at": source["updated_at"],
        },
    )
    source = response.json()
    monkeypatch.setenv("OWL_LOGO_DEV_API_KEY", "test-secret")
    lookup = AsyncMock(return_value=b"image")
    monkeypatch.setattr("doc_intelligence_hub.api.routers.document_sources.lookup_logo", lookup)
    result = client.post("/api/sources/42/logo-lookup")
    assert result.status_code == 200 and result.json() == {"image": "aW1hZ2U="}
    lookup.assert_awaited_once_with("https://example.com", "test-secret")
    assert client.get("/api/sources/42").json()["icon"] is None
    assert client.get("/api/sources/42/custom-icon").status_code == 404
    assert client.post("/api/sources/99/logo-lookup").status_code == 404


def test_custom_icon_upload_is_validated_scoped_and_removed_with_icon(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [
        {"id": 42, "name": "Example"},
        {"id": 43, "name": "Other"},
    ]
    client.post("/api/sources/sync")
    source = client.get("/api/sources/42").json()
    url = "/api/sources/42/custom-icon"
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, format="PNG")
    query = {"expected_updated_at": source["updated_at"]}
    assert client.put(url, params=query, content=b"<svg/>").status_code == 422
    assert client.put(url, params=query, content=b"x" * (1024 * 1024 + 1)).status_code == 413
    saved = client.put(url, params=query, content=image.getvalue())
    assert saved.status_code == 200, saved.text
    assert saved.json()["icon"] == "upload"
    response = client.get(url)
    assert response.status_code == 200 and response.headers["content-type"] == "image/png"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert client.put(url, params=query, content=image.getvalue()).status_code == 409
    assert client.get(url).content == response.content
    assert client.get("/api/sources/43/custom-icon").status_code == 404
    updated = saved.json()
    cleared = client.put(
        "/api/sources/42/metadata",
        json={
            "category": None,
            "website_url": None,
            "icon": None,
            "expected_updated_at": updated["updated_at"],
        },
    )
    assert cleared.status_code == 200, cleared.text
    assert client.get(url).status_code == 404


def test_series_icons_are_independent_validated_and_persisted(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    client.post("/api/sources/sync")
    payload = {"source_correspondent_id": 42, "name": "Mortgage", "kind": "statement"}
    first = client.post("/api/series", json=payload).json()
    second = client.post("/api/series", json={**payload, "name": "Card"}).json()
    url = f"/api/series/{first['id']}/custom-icon"
    assert first["icon"] is None
    assert (
        client.patch(
            f"/api/series/{first['id']}", json={"icon": "https://example.com/a"}
        ).status_code
        == 422
    )
    assert client.patch(f"/api/series/{first['id']}", json={"icon": "upload"}).status_code == 409
    selected = client.patch(f"/api/series/{first['id']}", json={"icon": "lucide:house@#123456"})
    assert selected.status_code == 200 and selected.json()["icon"] == "lucide:house@#123456"
    query = {"expected_updated_at": selected.json()["updated_at"]}
    image = io.BytesIO()
    Image.new("RGB", (4, 4), "red").save(image, format="PNG")
    assert client.put(url, params=query, content=b"<svg/>").status_code == 422
    assert client.put(url, params=query, content=b"x" * (1024 * 1024 + 1)).status_code == 413
    saved = client.put(url, params=query, content=image.getvalue())
    assert saved.status_code == 200 and saved.json()["icon"] == "upload"
    response = client.get(url)
    assert response.status_code == 200 and response.headers["content-type"] == "image/png"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert client.put(url, params=query, content=image.getvalue()).status_code == 409
    assert client.get(f"/api/series/{second['id']}/custom-icon").status_code == 404
    assert client.get("/api/sources/42/custom-icon").status_code == 404
    assert (
        client.patch(f"/api/series/{first['id']}", json={"name": "Home"}).json()["icon"] == "upload"
    )
    assert client.get(url).content == response.content
    listed = {item["id"]: item for item in client.get("/api/series").json()}
    assert listed[first["id"]]["icon"] == "upload" and listed[second["id"]]["icon"] is None
    assert client.patch(f"/api/series/{first['id']}", json={"icon": None}).json()["icon"] is None
    assert client.get(url).status_code == 404


def test_series_icon_columns_are_added_to_existing_database(tmp_path) -> None:
    path = tmp_path / "series-icon-upgrade.sqlite"
    original = SourceDatabase(path, "deployment")
    conn = original.connect()
    with conn:
        conn.execute("ALTER TABLE document_series_v2 DROP COLUMN icon")
        conn.execute("ALTER TABLE document_series_v2 DROP COLUMN icon_image")
    original.close()
    reopened = SourceDatabase(path, "deployment")
    try:
        columns = {
            row["name"]
            for row in reopened.connect().execute("PRAGMA table_info(document_series_v2)")
        }
        assert {"icon", "icon_image"} <= columns
    finally:
        reopened.close()


@pytest.mark.parametrize("kind", ["truncated", "animated", "dimensions", "gif"])
def test_custom_icon_rejects_unsafe_or_unsupported_images(
    client, app, mock_paperless, tmp_path, kind
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example"}]
    client.post("/api/sources/sync")
    source = client.get("/api/sources/42").json()
    image = io.BytesIO()
    if kind == "truncated":
        image.write(b"\x89PNG\r\n\x1a\n")
    elif kind == "animated":
        first = Image.new("RGB", (4, 4), "red")
        first.save(
            image, format="PNG", save_all=True, append_images=[Image.new("RGB", (4, 4), "blue")]
        )
    elif kind == "dimensions":
        Image.new("RGB", (2001, 2000), "red").save(image, format="PNG")
    else:
        Image.new("RGB", (4, 4), "red").save(image, format="GIF")
    result = client.put(
        "/api/sources/42/custom-icon",
        params={"expected_updated_at": source["updated_at"]},
        content=image.getvalue(),
    )
    assert result.status_code == 422, result.text
    assert client.get("/api/sources/42").json()["icon"] is None
    assert client.get("/api/sources/42/custom-icon").status_code == 404


def test_candidate_dismissal_never_suppresses_later_confirmed_membership(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {3: "Statement"})
    mock_paperless.list_documents.return_value = [
        {
            "id": item,
            "title": "Account statement",
            "correspondent": 42,
            "document_type": 3,
            "tags": [],
            "created": f"2026-0{item}-03",
            "content": "",
        }
        for item in (1, 2)
    ]
    client.post("/api/sources/sync")
    path = "/api/sources/42/series-analysis"
    key = client.post(path).json()["suggestions"][0]["suggestion_key"]
    assert (
        client.post(f"{path}/candidate-dismissals", json={"suggestion_key": key}).status_code == 204
    )
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Confirmed",
            "kind": "statement",
            "document_ids": [1, 2],
        },
    ).json()
    suggestion = client.post(path).json()["suggestions"][0]
    assert suggestion["statement_series_id"] == series["id"]
    assert suggestion["document_ids"] == [1, 2]
    assert client.delete(f"{path}/candidate-dismissals/{key}").json() == {"restored": 1}
    assert client.get("/api/series").json()[0]["document_ids"] == [1, 2]


def test_restore_legacy_exclusions_preserves_manual_group_and_other_decisions(
    client, app, mock_paperless, tmp_path
) -> None:
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    deployment = paperless_deployment_identity("http://paperless.test")
    legacy = Database(database_path)
    legacy.set_candidate_overrides(deployment, 42, [1], group_key="manual", excluded=True)
    legacy.set_candidate_overrides(deployment, 42, [2], group_key=None, excluded=True)
    legacy.set_candidate_overrides(deployment, 42, [3], group_key="other", excluded=False)
    legacy.close()
    path = "/api/sources/42/series-analysis/document-exclusions"
    assert {(item["document_id"], item["origin"]) for item in client.get(path).json()} == {
        (1, "legacy"),
        (2, "legacy"),
    }
    response = client.request("DELETE", path, json={"document_ids": [1, 3], "origin": "legacy"})
    assert response.json() == {"restored": 1}
    legacy = Database(database_path)
    overrides = {item.document_id: item for item in legacy.list_candidate_overrides(deployment, 42)}
    legacy.close()
    assert overrides[1].group_key == "manual" and not overrides[1].excluded
    assert overrides[2].excluded
    assert overrides[3].group_key == "other" and not overrides[3].excluded
    assert [item["document_id"] for item in client.get(path).json()] == [2]


def test_series_schedule_does_not_require_existing_documents(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Annual account tax form",
            "kind": "tax_document",
            "document_ids": [],
        },
    ).json()

    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Annual account tax form",
            "kind": "tax_document",
            "expectation_mode": "periodic",
            "status": "confirmed",
            "cadence": {"frequency": "annual", "expected_day": 15},
            "monitoring_mode": "presence",
            "importance": "important",
            "fulfillment_rule": {
                "match_series": False,
                "match_kind": True,
                "match_calendar_period": True,
                "required_tag_ids": [],
                "required_document_type_id": None,
            },
            "evidence": {
                "source": "user",
                "reason_codes": ["user_defined_without_series"],
            },
            "acquisition_notes": "Download it from the account portal.",
        },
    )

    assert expectation.status_code == 201, expectation.text
    assert expectation.json()["id"] == series["id"]
    assert (
        expectation.json()["schedule"]["acquisition_notes"]
        == "Download it from the account portal."
    )
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})
    assert client.get(f"/api/series/{series['id']}/schedule/coverage-eligibility").json() == {
        "eligible": True
    }

    coverage = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-01-01"},
    ).json()
    occurrence = next(item for item in coverage if item["series_id"] == series["id"])
    assert occurrence["state"] == "missing"


def test_document_source_contract_uses_stable_deployment_identity(
    client, app, mock_paperless, tmp_path
) -> None:
    database_path = _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Original Name"}]
    client.post("/api/sources/sync")
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Renamed Bank"}]
    client.post("/api/sources/sync")

    source = client.get("/api/sources/42").json()
    assert source["current_name"] == "Renamed Bank"
    assert source["correspondent_id"] == 42
    assert paperless_deployment_identity("http://paperless.test").startswith("paperless:")
    assert database_path


def test_occurrence_recovery_is_scoped_idempotent_and_preserves_policy(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking 1234",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Monthly checking statement",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "importance": "critical",
            "grace_period_days": 2,
            "fulfillment_rule": {"match_kind": False, "match_calendar_period": False},
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    ).json()
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})
    occurrences = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-09-01"},
    ).json()
    september = next(item for item in occurrences if item["period_key"] == "2026-09")
    october = next(item for item in occurrences if item["period_key"] == "2026-10")
    assert september["state"] == "missing"
    original_policy = client.get("/api/series").json()[0]["schedule"]

    first_extension = client.post(
        f"/api/coverage/occurrences/{september['id']}/extend-grace",
        json={"extend_until": "2026-11-01"},
    )
    second_extension = client.post(
        f"/api/coverage/occurrences/{september['id']}/extend-grace",
        json={"extend_until": "2026-11-01"},
    )
    assert first_extension.status_code == second_extension.status_code == 200
    assert first_extension.json()["grace_extended_until"] == "2026-11-01"
    assert second_extension.json()["grace_extended_until"] == "2026-11-01"

    mock_paperless.list_documents.return_value = [
        {
            "id": 99,
            "title": "September checking statement",
            "created_date": "2026-09-30",
            "correspondent": 42,
            "document_type": None,
        }
    ]
    mock_paperless.get_document.return_value = mock_paperless.list_documents.return_value[0]
    membership = client.post(
        f"/api/series/{series['id']}/members",
        json={"document_ids": [99]},
    )
    assert membership.status_code == 200
    reassigned = client.post(
        f"/api/coverage/occurrences/{september['id']}/reassign",
        json={"document_id": 99, "document_date": "2026-09-30"},
    )
    repeated = client.post(
        f"/api/coverage/occurrences/{september['id']}/reassign",
        json={"document_id": 99, "document_date": "2026-09-30"},
    )
    assert reassigned.status_code == repeated.status_code == 200
    assert reassigned.json()["state"] == repeated.json()["state"] == "fulfilled_late"
    assert reassigned.json()["fulfilled_document_id"] == 99

    period_conflict = client.post(
        f"/api/coverage/occurrences/{october['id']}/reassign",
        json={"document_id": 99, "document_date": "2026-09-30"},
    )
    assert period_conflict.status_code == 409
    assert period_conflict.json()["error"]["code"] == "series_period_conflict"

    unconfirmed_period_change = client.put(
        f"/api/series/{series['id']}/members/99/period",
        json={"document_date": "2026-09-30", "period_key": "2026-10"},
    )
    assert unconfirmed_period_change.status_code == 409
    assert unconfirmed_period_change.json()["error"]["code"] == "schedule_confirmation_required"

    explicit_period_change = client.put(
        f"/api/series/{series['id']}/members/99/period",
        json={
            "document_date": "2026-09-30",
            "period_key": "2026-10",
            "replace_existing": True,
        },
    )
    assert explicit_period_change.status_code == 409
    assert explicit_period_change.json()["error"]["code"] == "schedule_confirmation_required"

    mock_paperless.get_document.side_effect = httpx.ConnectError("offline")
    preview = client.get(
        f"/api/coverage/occurrences/{october['id']}/recognition/1",
        params={"document_date": "2026-10-05"},
    )
    assert preview.status_code == 200
    assert "paperless_document" in preview.json()["unverified"]
    pending = client.post(
        f"/api/coverage/occurrences/{october['id']}/reassign",
        json={"document_id": 1, "document_date": "2026-10-05"},
    )
    assert pending.status_code == 200
    assert pending.json()["state"] == "unverified"
    assert pending.json()["fulfilled_document_id"] is None
    detail = client.get(f"/api/coverage/occurrences/{october['id']}").json()
    assert detail["pending_match"]["document_id"] == 1
    discarded = client.delete(f"/api/coverage/occurrences/{october['id']}/recognition")
    assert discarded.status_code == 200
    assert discarded.json()["pending_document_id"] is None

    refreshed = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-09-01"},
    ).json()
    refreshed_september = next(item for item in refreshed if item["id"] == september["id"])
    refreshed_october = next(item for item in refreshed if item["id"] == october["id"])
    assert refreshed_september["fulfilled_document_id"] == 99
    assert refreshed_october["fulfilled_document_id"] is None
    assert client.get("/api/series").json()[0]["schedule"] == original_policy
    detail = client.get(f"/api/coverage/occurrences/{september['id']}").json()
    assert detail["series"]["id"] == series["id"]
    assert detail["series"]["name"] == series["name"]
    assert "name" not in detail["series"]["schedule"]
    assert "expectation" not in detail
    assert "expectation_id" not in detail["occurrence"]
    assert "expectation_name" not in detail["occurrence"]
    assert "schedule_name" not in detail["occurrence"]
    assert detail["occurrence"]["series_name"] == series["name"]


def test_coverage_respects_recurring_series_date_bounds(client, app, mock_paperless, tmp_path):
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Monthly checking",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    schedule = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Monthly checking",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {
                "frequency": "monthly",
                "expected_day": 5,
                "start_date": "2026-03-10",
                "end_date": "2026-04-05",
            },
            "monitoring_mode": "presence",
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    )
    assert schedule.status_code == 201, schedule.text
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})

    coverage = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-06-30", "horizon_start": "2026-01-01"},
    )
    assert coverage.status_code == 200, coverage.text
    assert [item["period_key"] for item in coverage.json()] == ["2026-04"]

    invalid_bounds = client.patch(
        f"/api/series/{series['id']}/schedule",
        json={
            "cadence": {
                "frequency": "monthly",
                "expected_day": 5,
                "start_date": "2026-04-06",
                "end_date": "2026-04-05",
            }
        },
    )
    assert invalid_bounds.status_code == 422


def test_coverage_skip_api_is_reversible_and_rejects_nonmissing_occurrences(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Checking 1234",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    expectation = _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Monthly checking statement",
            "kind": "statement",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "importance": "critical",
            "fulfillment_rule": {"match_kind": False, "match_calendar_period": False},
            "evidence": {"source": "user"},
        },
    ).json()
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})

    occurrences = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-09-01"},
    ).json()
    september = next(item for item in occurrences if item["period_key"] == "2026-09")
    assert september["state"] == "missing"

    skipped = client.post(f"/api/coverage/occurrences/{september['id']}/skip")
    repeated = client.post(f"/api/coverage/occurrences/{september['id']}/skip")
    assert expectation["id"] == series["id"]
    assert skipped.status_code == repeated.status_code == 200
    assert skipped.json()["state"] == repeated.json()["state"] == "skipped"
    assert skipped.json()["fulfilled_document_id"] is None
    assert skipped.json()["series_id"] == series["id"]
    assert "expectation_id" not in skipped.json()
    assert (
        client.get(f"/api/coverage/occurrences/{september['id']}").json()["occurrence"]["state"]
        == "skipped"
    )

    refreshed = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-09-01"},
    ).json()
    assert next(item for item in refreshed if item["id"] == september["id"])["state"] == "skipped"

    restored = client.delete(f"/api/coverage/occurrences/{september['id']}/skip")
    repeated_restore = client.delete(f"/api/coverage/occurrences/{september['id']}/skip")
    assert restored.status_code == repeated_restore.status_code == 200
    assert restored.json()["state"] == repeated_restore.json()["state"] == "missing"

    mock_paperless.list_documents.return_value = [
        {
            "id": 99,
            "title": "September checking statement",
            "created_date": "2026-09-30",
            "correspondent": 42,
            "document_type": None,
        }
    ]
    mock_paperless.get_document.return_value = mock_paperless.list_documents.return_value[0]
    membership = client.post(
        f"/api/series/{series['id']}/members",
        json={"document_ids": [99]},
    )
    assert membership.status_code == 200
    fulfilled = client.post(
        f"/api/coverage/occurrences/{september['id']}/reassign",
        json={"document_id": 99, "document_date": "2026-09-30"},
    )
    assert fulfilled.status_code == 200
    assert fulfilled.json()["state"] == "fulfilled_late"
    conflict = client.post(f"/api/coverage/occurrences/{september['id']}/skip")
    assert conflict.status_code == 409
    assert conflict.json()["error"]["code"] == "policy_conflict"


def test_occurrence_near_matches_are_source_scoped(client, app, mock_paperless, tmp_path) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    client.post("/api/sources/sync")
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Annual tax form",
            "kind": "tax_document",
            "document_ids": [77],
        },
    ).json()
    _post_series_schedule(
        client,
        json={
            "source_correspondent_id": 42,
            "series_id": series["id"],
            "name": "Annual tax form",
            "kind": "tax_document",
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "annual", "expected_day": 15},
            "monitoring_mode": "presence",
            "importance": "important",
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    )
    client.put("/api/sources/42/disposition", json={"disposition": "expectations_configured"})
    occurrence = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-10-20", "horizon_start": "2026-01-01"},
    ).json()[0]
    mock_paperless.fetch_all_metadata.return_value = ({42: "Example Bank"}, {}, {7: "Tax form"})
    mock_paperless.list_documents.return_value = [
        {
            "id": 77,
            "title": "2026 tax statement",
            "created_date": "2026-01-18",
            "correspondent": 42,
            "document_type": 7,
        }
    ]

    response = client.get(f"/api/coverage/occurrences/{occurrence['id']}/near-matches")

    assert response.status_code == 200
    assert response.json() == [
        {
            "document_id": 77,
            "title": "2026 tax statement",
            "document_date": "2026-01-18",
            "correspondent_id": 42,
            "document_type": "Tax form",
            "already_assigned": False,
        }
    ]
    assert mock_paperless.list_documents.await_args.kwargs["correspondent_id"] == 42


def test_cadence_anchor_api_create_patch_and_legacy_review_signal(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 42,
            "name": "Quarterly reports",
            "kind": "statement",
            "document_ids": [1],
        },
    ).json()
    create_payload = {
        "source_correspondent_id": 42,
        "series_id": series["id"],
        "name": "Quarterly report",
        "kind": "statement",
        "expectation_mode": "recurring",
        "status": "confirmed",
        "cadence": {"frequency": "quarterly", "expected_day": 5},
        "monitoring_mode": "presence",
        "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
    }
    legacy = _post_series_schedule(client, json=create_payload)
    assert legacy.status_code == 201
    assert legacy.json()["schedule_review_required"] is True
    assert client.get("/api/series").json()[0]["schedule_review_required"] is True
    assert (
        client.put(
            "/api/sources/42/disposition",
            json={"disposition": "expectations_configured"},
        ).status_code
        == 200
    )

    no_current_occurrences = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-12-31", "horizon_start": "2027-01-01"},
    )
    assert no_current_occurrences.status_code == 200
    assert no_current_occurrences.json() == []
    assert client.get("/api/series").json()[0]["schedule_review_required"] is True

    anchored = client.patch(
        f"/api/series/{legacy.json()['id']}/schedule",
        json={
            "cadence": {
                "frequency": "quarterly",
                "expected_day": 5,
                "anchor": {"version": 1, "month": 2},
            }
        },
    )
    assert anchored.status_code == 200, anchored.text
    assert anchored.json()["schedule"]["cadence"]["anchor"] == {"version": 1, "month": 2}
    assert anchored.json()["schedule_review_required"] is False
    coverage = client.post(
        "/api/coverage/evaluate",
        json={"as_of": "2026-12-31", "horizon_start": "2026-01-01"},
    )
    assert coverage.status_code == 200
    assert coverage.json()[0]["due_start"] == "2026-02-05"
    assert coverage.json()[0]["schedule_review_required"] is False

    invalid_monthly_anchor = _post_series_schedule(
        client,
        json={
            **create_payload,
            "name": "Invalid monthly anchor",
            "cadence": {
                "frequency": "monthly",
                "expected_day": 5,
                "anchor": {"version": 1, "month": 1},
            },
        },
    )
    assert invalid_monthly_anchor.status_code == 422

    invalid_anchor_month = _post_series_schedule(
        client,
        json={
            **create_payload,
            "name": "Invalid anchor month",
            "cadence": {
                "frequency": "quarterly",
                "expected_day": 5,
                "anchor": {"version": 1, "month": 13},
            },
        },
    )
    assert invalid_anchor_month.status_code == 422


def test_source_category_is_local_reversible_and_preserves_source(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    before = client.get("/api/sources/42").json()
    assert before["category"] is None
    mock_paperless.reset_mock()

    updated = client.put("/api/sources/42/category", json={"category": "  Financial  "})
    assert updated.status_code == 200
    assert updated.json()["category"] == "Financial"
    assert {k: v for k, v in updated.json().items() if k not in {"category", "updated_at"}} == {
        k: v for k, v in before.items() if k not in {"category", "updated_at"}
    }
    assert client.get("/api/sources").json()[0]["category"] == "Financial"
    assert client.put("/api/sources/42/category", json={"category": "  "}).status_code == 422
    assert client.put("/api/sources/42/category", json={"category": "x" * 81}).status_code == 422
    assert (
        client.put("/api/sources/999/category", json={"category": "Financial"}).status_code == 404
    )
    assert (
        client.put("/api/sources/42/category", json={"category": None}).json()["category"] is None
    )
    assert client.get("/api/sources/42").json()["category"] is None
    assert not mock_paperless.mock_calls


def test_category_migrates_existing_source_without_losing_review_data(tmp_path) -> None:
    path = tmp_path / "legacy.db"
    db = SourceDatabase(path, "deployment-a")
    db.sync_sources([{"id": 42, "name": "Existing"}])
    db.close()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE document_sources DROP COLUMN category")
        connection.execute("ALTER TABLE document_sources DROP COLUMN category_tag_id")
    db = SourceDatabase(path, "deployment-a")
    try:
        source = db.get_source(42)
        assert source is not None
        assert source.category is None
        assert source.category_tag_id is None
        assert source.current_name == "Existing"
        assert source.reopen_reasons == ["new_source"]
        db.update_source_category(42, SourceCategoryUpdate(category="Utilities"))
        db.sync_sources([{"id": 42, "name": "Renamed"}])
        assert db.get_source(42).category == "Utilities"
    finally:
        db.close()
    other = SourceDatabase(path, "deployment-b")
    try:
        other.sync_sources([{"id": 42, "name": "Other"}])
        assert other.get_source(42).category is None
    finally:
        other.close()


def test_correspondent_metadata_is_local_validated_and_rejects_stale_updates(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    before = client.get("/api/sources/42").json()
    mock_paperless.reset_mock()
    payload = {
        "category": "Financial",
        "category_tag_id": 2,
        "website_url": "https://example.test/",
        "icon": "lucide:landmark",
        "expected_updated_at": before["updated_at"],
    }
    saved = client.put("/api/sources/42/metadata", json=payload)
    assert saved.status_code == 200
    assert saved.json()["website_url"] == "https://example.test/"
    assert saved.json()["icon"] == "lucide:landmark"
    assert saved.json()["category"] == "Financial"
    assert saved.json()["category_tag_id"] == 2
    legacy_payload = {key: value for key, value in payload.items() if key != "category_tag_id"}
    legacy_payload["expected_updated_at"] = saved.json()["updated_at"]
    legacy_saved = client.put("/api/sources/42/metadata", json=legacy_payload)
    assert legacy_saved.status_code == 200
    assert legacy_saved.json()["category_tag_id"] == 2
    saved = legacy_saved
    stale = client.put("/api/sources/42/metadata", json={**payload, "category": "Other"})
    assert stale.status_code == 409
    assert client.get("/api/sources/42").json()["category"] == "Financial"
    for url in (
        "javascript:alert(1)",
        "https://user:password@example.test/",
        "https://exa mple.test",
    ):
        assert (
            client.put("/api/sources/42/metadata", json={**payload, "website_url": url}).status_code
            == 422
        )
    for icon in (
        "https://example.test/icon.svg",
        "si:../github",
        "mdi:home@#nothex",
        "dash:nextcloud@#3b82f6",
    ):
        assert (
            client.put("/api/sources/42/metadata", json={**payload, "icon": icon}).status_code
            == 422
        )
    for icon in ("si:github@#3b82f6", "mdi:home", "ph:house", "dash:nextcloud"):
        payload.update(icon=icon, expected_updated_at=saved.json()["updated_at"])
        saved = client.put("/api/sources/42/metadata", json=payload)
        assert saved.status_code == 200
        assert client.get("/api/sources/42").json()["icon"] == icon
    assert not mock_paperless.mock_calls


def test_correspondent_metadata_migrates_existing_sources(tmp_path) -> None:
    path = tmp_path / "legacy-metadata.db"
    db = SourceDatabase(path, "deployment-a")
    db.sync_sources([{"id": 42, "name": "Existing"}])
    db.close()
    with sqlite3.connect(path) as connection:
        connection.execute("ALTER TABLE document_sources DROP COLUMN website_url")
        connection.execute("ALTER TABLE document_sources DROP COLUMN icon")
        connection.execute("UPDATE document_source_schema_version SET version = 5")
    db = SourceDatabase(path, "deployment-a")
    try:
        source = db.get_source(42)
        assert source is not None
        assert source.website_url is None and source.icon is None
        assert source.current_name == "Existing"
    finally:
        db.close()


def test_paperless_correspondent_settings_check_revision_and_write_gate(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    fields = {
        "id": 42,
        "name": "Example Bank",
        "match": "bank",
        "matching_algorithm": 1,
        "is_insensitive": True,
    }
    mock_paperless.get_correspondent.return_value = fields
    app.state.hub_settings.write_to_paperless = False
    response = client.get("/api/sources/42/paperless-settings")
    assert response.status_code == 200
    assert response.json()["writes_enabled"] is False
    payload = {
        key: fields[key] for key in ("name", "match", "matching_algorithm", "is_insensitive")
    }
    payload.update(name="New Name", expected_revision=response.json()["revision"])
    assert client.put("/api/sources/42/paperless-settings", json=payload).status_code == 403
    mock_paperless.update_correspondent.assert_not_awaited()
    app.state.hub_settings.write_to_paperless = True
    mock_paperless.get_correspondent.return_value = {**fields, "match": "changed elsewhere"}
    assert client.put("/api/sources/42/paperless-settings", json=payload).status_code == 409
    mock_paperless.update_correspondent.assert_not_awaited()
    mock_paperless.get_correspondent.return_value = fields
    mock_paperless.update_correspondent.return_value = {**fields, "name": "New Name"}
    saved = client.put("/api/sources/42/paperless-settings", json=payload)
    assert saved.status_code == 200, saved.text
    mock_paperless.update_correspondent.assert_awaited_once_with(42, {"name": "New Name"})
    assert client.get("/api/sources/42").json()["current_name"] == "New Name"


def test_paperless_correspondent_reports_uncertain_write_and_invalid_response(
    client, app, mock_paperless, tmp_path
) -> None:
    _configure_database(app, tmp_path)
    mock_paperless.list_correspondents.return_value = [{"id": 42, "name": "Example Bank"}]
    assert client.post("/api/sources/sync").status_code == 200
    app.state.hub_settings.write_to_paperless = True
    fields = {
        "id": 42,
        "name": "Example Bank",
        "match": "",
        "matching_algorithm": 6,
        "is_insensitive": True,
    }
    mock_paperless.get_correspondent.return_value = fields
    revision = client.get("/api/sources/42/paperless-settings").json()["revision"]
    mock_paperless.update_correspondent.side_effect = httpx.ReadTimeout("timeout")
    result = client.put(
        "/api/sources/42/paperless-settings",
        json={
            "name": "Changed",
            "match": "",
            "matching_algorithm": 6,
            "is_insensitive": True,
            "expected_revision": revision,
        },
    )
    assert result.status_code == 502
    assert result.json()["error"]["code"] == "paperless_write_unconfirmed"
    assert client.get("/api/sources/42").json()["current_name"] == "Example Bank"
    mock_paperless.get_correspondent.return_value = {"id": 42, "name": "Incomplete"}
    assert client.get("/api/sources/42/paperless-settings").status_code == 502
