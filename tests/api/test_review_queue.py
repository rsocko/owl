"""Tests for the globally paged Needs Review queue."""

from __future__ import annotations

import asyncio
import json
from datetime import UTC, date, datetime
from types import SimpleNamespace

from doc_intelligence_hub.modules.action_queue.database import Action, IntakeQuickTriage
from doc_intelligence_hub.modules.action_queue.database import get_session as get_action_session
from doc_intelligence_hub.modules.triage.database import TriageQueueItem, get_session
from doc_intelligence_hub.modules.triage.review_queue import build_context_reviews, query_reviews


class Model:
    def __init__(self, value):
        self.value = value

    def model_dump(self, **_kwargs):
        return self.value


def install_context(monkeypatch, *, coverage_failure=False):
    from doc_intelligence_hub.api.routers import document_sources

    sources = [
        {
            "correspondent_id": 8,
            "current_name": "Example Bank",
            "review_state": "needs_review",
            "reopen_reasons": [],
        }
    ]
    series = [
        {
            "id": "series-1",
            "source_correspondent_id": 8,
            "name": "Statements",
            "document_ids": [99],
            "schedule": {"status": "confirmed"},
            "migration_review_required": False,
            "schedule_review_required": False,
        }
    ]
    occurrences = [
        {
            "id": "occ-1",
            "series_id": "series-1",
            "source_correspondent_id": 8,
            "source_name": "Example Bank",
            "series_name": "Statements",
            "period_key": "2026-01",
            "state": "unverified",
            "pending_document_id": 99,
            "confirmation_review_required": False,
        }
    ]
    history = [
        {
            "series_id": "series-1",
            "assignments": [
                {
                    "document_id": 99,
                    "is_member": True,
                    "legacy_period": None,
                    "confirmed": [],
                    "candidates": [],
                    "pending": [
                        {
                            "occurrence_id": "occ-1",
                            "period_key": "2026-01",
                            "schedule_status": "confirmed",
                        }
                    ],
                }
            ],
        }
    ]
    monkeypatch.setattr(
        document_sources, "list_document_sources", lambda *_a, **_k: [Model(s) for s in sources]
    )
    monkeypatch.setattr(
        document_sources, "list_document_series", lambda *_a, **_k: [Model(s) for s in series]
    )

    async def coverage(*_args):
        if coverage_failure:
            raise RuntimeError("offline")
        return [Model(item) for item in occurrences]

    async def assignments(*_args):
        return history

    monkeypatch.setattr(document_sources, "list_document_coverage", coverage)
    monkeypatch.setattr(document_sources, "list_all_series_assignments", assignments)
    return sources, series, occurrences, history


def test_context_reviews_deduplicate_covered_member_and_report_missing_history(monkeypatch):
    sources, series, occurrences, history = install_context(monkeypatch)
    rows, incomplete = build_context_reviews(sources, series, occurrences, history)
    assert {row["target_type"] for row in rows} == {"correspondent", "occurrence"}
    assert not incomplete
    rows, incomplete = build_context_reviews(sources, series, occurrences, [])
    assert incomplete
    assert len(rows) == 2


def test_context_reviews_preserve_old_member_review_and_migration_rules(monkeypatch):
    sources, series, occurrences, histories = install_context(monkeypatch)
    series[0]["document_ids"] = [1, 2, 99]
    histories[0]["assignments"].extend(
        [
            {
                "document_id": 1,
                "is_member": True,
                "legacy_period": None,
                "confirmed": [],
                "candidates": [],
                "pending": [],
            },
            {
                "document_id": 2,
                "is_member": True,
                "legacy_period": None,
                "confirmed": [],
                "candidates": [],
                "pending": [{"occurrence_id": "old-period"}],
            },
        ]
    )
    rows, incomplete = build_context_reviews(sources, series, occurrences, histories)
    member = next(row for row in rows if row["target_type"] == "member_review")
    assert member["reason"] == "2 series members need period review"
    assert member["contextReview"]["href"].endswith("?section=member-period-review")
    assert not incomplete
    series[0]["migration_review_required"] = True
    occurrences.append(
        {
            "id": "stale",
            "series_id": "series-1",
            "source_correspondent_id": 8,
            "source_name": "Example Bank",
            "series_name": "Statements",
            "period_key": "2025-01",
            "state": "missing",
            "pending_document_id": None,
            "confirmation_review_required": False,
        }
    )
    rows, _ = build_context_reviews(sources, series, occurrences, histories)
    assert any(row["target_type"] == "series" for row in rows)
    assert any(row["id"] == "context:occurrence:occ-1" for row in rows)
    assert all(row["id"] != "context:occurrence:stale" for row in rows)


def test_quick_triage_followups_are_independent_revision_checked_and_revisitable(
    client, monkeypatch, mock_paperless
):
    install_context(monkeypatch)
    mock_paperless.get_document.side_effect = lambda document_id: {
        "id": document_id,
        "title": f"Document {document_id}",
        "tags": [] if document_id == 42 else [1],
    }
    session = get_action_session()
    try:
        action = Action(document_id=42, document_title="Bill", action_type="PAY", title="Pay bill")
        session.add(action)
        session.commit()
        action_id = action.id
    finally:
        session.close()
    for document_id, answers in ((42, ["pay", "statement"]), (43, ["group"])):
        saved = client.put(
            f"/api/intake/documents/{document_id}/quick-triage",
            json={"answers": answers, "note": "", "expected_revision": 0},
        )
        assert saved.status_code == 200
    queue_url = "/api/triage/review-queue?type=quick_triage"
    pending = client.get(queue_url).json()["items"]
    assert {(item["target_id"], item["metadata"]["decision"]) for item in pending} == {
        ("42", "actions"),
        ("42", "series"),
        ("42", "payment"),
        ("43", "group"),
    }
    grouped = client.get(f"{queue_url}&quick_view=document").json()
    assert grouped["total"] == 2
    document = next(item for item in grouped["items"] if item["target_id"] == "42")
    assert {item["decision"] for item in document["metadata"]["decisions"]} == {
        "actions",
        "series",
        "payment",
    }
    assert client.get("/api/triage/review-queue?quick_view=document").status_code == 400
    assert client.get("/api/triage/stats").json()["by_type_status"]["quick_triage"] == {
        "pending": 4
    }
    review_url = "/api/intake/documents/42/quick-triage/reviews/series"
    document_reviews = client.get("/api/intake/documents/42/quick-triage/reviews")
    assert document_reviews.status_code == 200
    assert {item["metadata"]["decision"] for item in document_reviews.json()} == {
        "actions",
        "series",
        "payment",
    }
    assert client.put(review_url, json={"expected_revision": 1}).status_code == 200
    assert (
        next(
            item
            for item in client.get("/api/intake/documents/42/quick-triage/reviews").json()
            if item["metadata"]["decision"] == "series"
        )["status"]
        == "resolved"
    )
    assert {item["metadata"]["decision"] for item in client.get(queue_url).json()["items"]} == {
        "actions",
        "payment",
        "group",
    }
    resolved = client.get(f"{queue_url}&status=resolved").json()["items"]
    assert [(item["target_id"], item["metadata"]["decision"]) for item in resolved] == [
        ("42", "series")
    ]
    assert (
        client.put(
            "/api/intake/documents/42/quick-triage",
            json={"answers": ["pay", "statement"], "note": "Note", "expected_revision": 1},
        ).status_code
        == 200
    )
    assert client.put(review_url, json={"expected_revision": 1}).status_code == 409
    assert len(client.get(f"{queue_url}&status=resolved").json()["items"]) == 1
    assert (
        client.put(
            "/api/intake/documents/42/quick-triage",
            json={"answers": ["pay"], "note": "Note", "expected_revision": 2},
        ).status_code
        == 200
    )
    assert (
        client.put(
            "/api/intake/documents/42/quick-triage",
            json={"answers": ["pay", "statement"], "note": "Note", "expected_revision": 3},
        ).status_code
        == 200
    )
    assert any(
        item["metadata"]["decision"] == "series" for item in client.get(queue_url).json()["items"]
    )
    session = get_action_session()
    try:
        assert session.get(Action, action_id).status == "pending"
    finally:
        session.close()
    mock_paperless.update_document.assert_not_awaited()


def test_late_ai_suggestions_are_durable_revisable_and_do_not_duplicate_saved_answers(
    client, monkeypatch, mock_paperless
):
    from doc_intelligence_hub.api.routers import intake_review

    install_context(monkeypatch)
    freshness = {
        42: "fresh",
        43: "fresh",
        47: "stale",
        48: "reanalyzing",
        49: "not_analyzed",
    }
    monkeypatch.setattr(
        intake_review,
        "_analysis_freshness_payload",
        lambda document, _taxonomies: {"status": freshness.get(document["id"], "fresh")},
    )

    def get_document(document_id):
        if document_id == 50:
            raise RuntimeError("Paperless unavailable")
        return {
            "id": document_id,
            "title": f"Document {document_id}",
            "tags": [] if document_id == 42 else [1],
        }

    def list_page(*, page_size, scope_params, **_kwargs):
        ids = [int(value) for value in scope_params["id__in"].split(",")]
        # Document 50 is missing from Paperless, so it can never be verified.
        return SimpleNamespace(results=tuple(get_document(value) for value in ids if value != 50))

    mock_paperless.get_document.side_effect = get_document
    mock_paperless.list_document_page.side_effect = list_page
    session = get_action_session()
    try:
        session.add_all(
            [
                Action(
                    document_id=42,
                    document_title="Unfiled bill",
                    action_type="PAY",
                    title="Pay electric bill",
                    confidence=91,
                    status="pending",
                    origin="inferred",
                    analysis_identity="electric-bill",
                    updated_at=datetime(2026, 1, 2),
                ),
                Action(
                    document_id=42,
                    document_title="Unfiled bill",
                    action_type="PAY",
                    title="Pay second bill",
                    confidence=82,
                    status="pending",
                    origin="inferred",
                    analysis_identity="second-bill",
                    updated_at=datetime(2026, 1, 3),
                ),
                Action(
                    document_id=43,
                    document_title="Filed bill",
                    action_type="PAY",
                    title="Pay filed bill",
                    confidence=88,
                    status="pending",
                    origin="inferred",
                    analysis_identity="filed-bill",
                ),
                Action(
                    document_id=44,
                    document_title="Low confidence",
                    action_type="PAY",
                    title="Possible payment",
                    confidence=69,
                    status="pending",
                    origin="inferred",
                ),
                Action(
                    document_id=45,
                    document_title="User action",
                    action_type="PAY",
                    title="Operator-added payment",
                    confidence=99,
                    status="pending",
                    origin="user",
                ),
                Action(
                    document_id=46,
                    document_title="Nothing selected",
                    action_type="PAY",
                    title="Conflicting inferred payment",
                    confidence=95,
                    status="pending",
                    origin="inferred",
                ),
                IntakeQuickTriage(
                    document_id=46,
                    answers=["nothing"],
                    touched_answers=["nothing"],
                    note="",
                    revision=1,
                ),
                Action(
                    document_id=47,
                    document_title="Stale action",
                    action_type="PAY",
                    title="Stale inferred payment",
                    confidence=95,
                    status="pending",
                    origin="inferred",
                ),
                Action(
                    document_id=48,
                    document_title="Running action",
                    action_type="PAY",
                    title="Reanalyzing inferred payment",
                    confidence=95,
                    status="pending",
                    origin="inferred",
                ),
                Action(
                    document_id=49,
                    document_title="Unknown action",
                    action_type="PAY",
                    title="Unverified inferred payment",
                    confidence=95,
                    status="pending",
                    origin="inferred",
                ),
                Action(
                    document_id=50,
                    document_title="Unavailable document",
                    action_type="PAY",
                    title="Unverified due to Paperless outage",
                    confidence=95,
                    status="pending",
                    origin="inferred",
                ),
            ]
        )
        session.commit()
        first_action = (
            session.query(Action)
            .filter(Action.document_id == 42, Action.title == "Pay electric bill")
            .one()
        )
        first_action_id = first_action.id
    finally:
        session.close()

    queue_url = "/api/triage/review-queue?type=quick_triage"
    response = client.get(queue_url)
    items = response.json()["items"]
    assert response.json()["errors"] == {}
    mock_paperless.get_document.assert_not_called()
    mock_paperless.list_document_page.assert_not_called()
    suggestions = [item for item in items if item["metadata"]["decision"] == "suggestions"]
    # Membership is stable: freshness never hides a candidate from the queue.
    assert {item["target_id"] for item in suggestions} == {"42", "43", "47", "48", "49", "50"}
    assert {item["metadata"]["freshness"] for item in suggestions} == {"unverified"}
    assert client.get(queue_url).json()["items"] == items
    assert client.get("/api/triage/stats").json()["by_type_status"]["quick_triage"] == {
        "pending": len(items)
    }
    assert len([item for item in suggestions if item["target_id"] == "42"]) == 1
    suggestion = next(item for item in suggestions if item["target_id"] == "42")
    assert suggestion["metadata"]["suggested_labels"] == ["Pay"]
    signature = suggestion["metadata"]["suggestion_signature"]
    grouped = client.get(f"{queue_url}&quick_view=document").json()["items"]
    grouped_suggestion = next(
        decision
        for decision in next(item for item in grouped if item["target_id"] == "42")["metadata"][
            "decisions"
        ]
        if decision["decision"] == "suggestions"
    )
    assert grouped_suggestion["suggestion_signature"] == signature

    reviewed = client.put(
        "/api/intake/documents/42/quick-triage/suggestions/review",
        json={"expected_signature": signature},
    )
    assert reviewed.status_code == 200
    assert (
        next(
            item
            for item in client.get(f"{queue_url}&status=resolved").json()["items"]
            if item["target_id"] == "42"
        )["metadata"]["decision"]
        == "suggestions"
    )

    session = get_action_session()
    try:
        session.add(
            IntakeQuickTriage(
                document_id=43,
                answers=["pay"],
                touched_answers=["pay"],
                note="",
                revision=1,
            )
        )
        session.get(Action, first_action_id).title = "Updated electric bill"
        session.commit()
    finally:
        session.close()

    pending = client.get(queue_url).json()["items"]
    doc_43_items = [item for item in pending if item["target_id"] == "43"]
    assert {item["metadata"]["decision"] for item in doc_43_items} == {"actions", "payment"}
    changed_suggestion = next(
        item
        for item in pending
        if item["target_id"] == "42" and item["metadata"]["decision"] == "suggestions"
    )
    assert changed_suggestion["metadata"]["suggestion_signature"] != signature
    assert (
        client.put(
            "/api/intake/documents/42/quick-triage/suggestions/review",
            json={"expected_signature": signature},
        ).status_code
        == 409
    )
    # Opening a document verifies it, without dropping the listed follow-up.
    for document_id, expected in ((43, None), (47, "stale"), (48, "stale"), (49, "stale")):
        opened = client.get(f"/api/intake/documents/{document_id}/quick-triage/reviews").json()
        found = [item for item in opened if item["metadata"]["decision"] == "suggestions"]
        assert [item["metadata"]["freshness"] for item in found] == ([expected] if expected else [])
    opened = client.get("/api/intake/documents/42/quick-triage/reviews").json()
    assert [item["metadata"]["freshness"] for item in opened] == ["fresh"]
    stale_signature = next(item for item in pending if item["target_id"] == "47")["metadata"][
        "suggestion_signature"
    ]
    assert (
        client.put(
            "/api/intake/documents/47/quick-triage/suggestions/review",
            json={"expected_signature": stale_signature},
        ).status_code
        == 409
    )
    assert client.get("/api/intake/documents/50/quick-triage/reviews").status_code == 502
    # Mutations keep the document existence check even with nothing to review.
    assert (
        client.put(
            "/api/intake/documents/50/quick-triage/suggestions/review",
            json={"expected_signature": stale_signature},
        ).status_code
        == 502
    )


def test_unverifiable_suggestions_stay_listed_but_cannot_be_reviewed(
    client, monkeypatch, mock_paperless
):
    from doc_intelligence_hub.api.routers import intake_review

    install_context(monkeypatch)

    def fail(_document, _taxonomies):
        raise RuntimeError("freshness unavailable")

    monkeypatch.setattr(intake_review, "_analysis_freshness_payload", fail)
    mock_paperless.get_document.side_effect = lambda document_id: {"id": document_id}
    session = get_action_session()
    try:
        session.add_all(
            [
                Action(
                    document_id=61,
                    document_title="Bill",
                    action_type="PAY",
                    title="Pay bill",
                    confidence=90,
                    status="pending",
                    origin="inferred",
                ),
                IntakeQuickTriage(
                    document_id=61, answers=["tax_record"], touched_answers=[], note=""
                ),
            ]
        )
        session.commit()
    finally:
        session.close()

    opened = client.get("/api/intake/documents/61/quick-triage/reviews")
    assert opened.status_code == 200
    reviews = {item["metadata"]["decision"]: item for item in opened.json()}
    assert set(reviews) == {"tax", "suggestions"}
    suggestion = reviews["suggestions"]["metadata"]
    assert suggestion["freshness"] == "unverified"
    assert (
        client.put(
            "/api/intake/documents/61/quick-triage/suggestions/review",
            json={"expected_signature": suggestion["suggestion_signature"]},
        ).status_code
        == 503
    )
    assert (
        client.put(
            "/api/intake/documents/61/quick-triage/reviews/tax",
            json={"expected_revision": reviews["tax"]["metadata"]["triage_revision"]},
        ).status_code
        == 200
    )


def test_set_aside_suggestions_stay_unaccepted_and_resurface_on_new_evidence(
    client, monkeypatch, mock_paperless
):
    from doc_intelligence_hub.api.routers import intake_review
    from doc_intelligence_hub.modules.triage import quick_triage_reviews

    install_context(monkeypatch)
    evidence = {"source_fingerprint": "original"}
    monkeypatch.setattr(
        quick_triage_reviews.AnalysisFreshnessService,
        "get_latest_fingerprint",
        lambda self, **_kwargs: evidence,
    )
    freshness = {"status": "stale"}
    monkeypatch.setattr(
        intake_review, "_analysis_freshness_payload", lambda _document, _taxonomies: freshness
    )
    mock_paperless.get_document.side_effect = lambda document_id: {"id": document_id}
    session = get_action_session()
    try:
        session.add(
            Action(
                document_id=71,
                document_title="Bill",
                action_type="PAY",
                title="Pay bill",
                confidence=90,
                status="pending",
                origin="inferred",
            )
        )
        session.commit()
    finally:
        session.close()

    queue_url = "/api/triage/review-queue?type=quick_triage"
    review_url = "/api/intake/documents/71/quick-triage/suggestions/review"
    signature = client.get(queue_url).json()["items"][0]["metadata"]["suggestion_signature"]
    body = {"expected_signature": signature, "outcome": "set_aside"}

    # Access and signature checks still apply, without needing a fresh analysis.
    mock_paperless.get_document.side_effect = RuntimeError("Paperless unavailable")
    assert client.put(review_url, json=body).status_code == 502
    mock_paperless.get_document.side_effect = lambda document_id: {"id": document_id}
    assert client.put(review_url, json={**body, "expected_signature": "0" * 64}).status_code == 409
    assert client.put(review_url, json={"expected_signature": signature}).status_code == 409
    assert client.put(review_url, json=body).status_code == 200

    assert client.get(queue_url).json()["items"] == []
    resolved = client.get(f"{queue_url}&status=resolved").json()["items"]
    assert [(item["resolved_action"], item["metadata"]["outcome"]) for item in resolved] == [
        ("set_aside", "set_aside")
    ]
    assert client.get("/api/intake/documents/71/quick-triage").json()["answers"] == []

    assert client.delete(f"{review_url}?expected_signature={'0' * 64}").status_code == 409
    assert client.delete(f"{review_url}?expected_signature={signature}").status_code == 200
    assert len(client.get(queue_url).json()["items"]) == 1
    assert client.put(review_url, json=body).status_code == 200

    # Re-analysis of a changed document resurfaces even an identical action.
    evidence = {"source_fingerprint": "changed"}
    freshness["status"] = "fresh"
    reopened = client.get(queue_url).json()["items"]
    assert len(reopened) == 1
    assert reopened[0]["metadata"]["suggestion_signature"] != signature
    assert client.put(review_url, json=body).status_code == 409


def test_global_filter_sort_and_paging_includes_context_and_items_past_200(client, monkeypatch):
    install_context(monkeypatch)
    session = get_session()
    try:
        session.add_all(
            [
                TriageQueueItem(
                    id=f"row-{i:03}",
                    item_type="orphan_document",
                    priority=50,
                    status="pending",
                    source="auto_flag",
                    target_type="document",
                    target_id=str(i),
                    reason="Review",
                    created_at=datetime(2026, 1, 1, tzinfo=UTC),
                )
                for i in range(205)
            ]
        )
        session.add(
            TriageQueueItem(
                id="urgent",
                item_type="action_classification",
                priority=40,
                status="pending",
                source="action_analysis",
                target_type="action",
                target_id="1",
                reason="Review action",
                metadata_json='{"title": "Urgent", "due_date": "2025-01-01"}',
                created_at=datetime(2026, 1, 2, tzinfo=UTC),
            )
        )
        session.commit()
    finally:
        session.close()
    result = client.get("/api/triage/review-queue?today=2026-12-30&limit=50").json()
    assert result["total"] == 208
    assert len(result["items"]) == 50
    assert result["items"][0]["id"] == "urgent"
    assert result["context_count"] == 2
    assert not result["errors"]
    pages = [result]
    pages.extend(
        client.get(f"/api/triage/review-queue?today=2026-12-30&limit=50&page={page}").json()
        for page in range(1, 5)
    )
    ids = [row["id"] for page in pages for row in page["items"]]
    assert len(ids) == len(set(ids)) == 208
    assert "context:occurrence:occ-1" in ids
    assert (
        client.get("/api/triage/review-queue?quick=overdue&today=2026-12-30").json()["total"] == 1
    )
    assert (
        client.get("/api/triage/review-queue?quick=act-now&today=9999-12-31").json()["total"] == 1
    )
    assert (
        client.get("/api/triage/review-queue?type=source_coverage&search=Bank").json()["total"] == 2
    )
    assert (
        client.get("/api/triage/review-queue?item=context:occurrence:occ-1&limit=1").json()[
            "items"
        ][0]["id"]
        == "context:occurrence:occ-1"
    )
    assert client.get("/api/triage/review-queue?sort=confidence").status_code == 400


def test_partial_coverage_failure_keeps_available_reviews_and_reports_incomplete(
    client, monkeypatch
):
    install_context(monkeypatch, coverage_failure=True)
    result = client.get("/api/triage/review-queue").json()
    assert "coverage" in result["errors"]
    assert any(row["target_type"] == "correspondent" for row in result["items"])


def test_malformed_stored_metadata_does_not_hide_other_reviews(client, monkeypatch):
    install_context(monkeypatch)
    session = get_session()
    try:
        session.add(
            TriageQueueItem(
                id="malformed",
                item_type="orphan_document",
                priority=50,
                status="pending",
                source="auto_flag",
                target_type="document",
                target_id="9",
                metadata_json="{bad",
            )
        )
        session.commit()
    finally:
        session.close()
    result = client.get("/api/triage/review-queue").json()
    assert "triage_metadata" in result["errors"]
    assert any(row["id"] == "malformed" and row["metadata"] is None for row in result["items"])
    assert any(row["target_type"] == "correspondent" for row in result["items"])


def test_malformed_assignment_history_does_not_hide_other_reviews(client, monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources

    install_context(monkeypatch)

    async def invalid(*_args):
        return [{"series_id": "series-1", "assignments": [{"document_id": 99}]}]

    monkeypatch.setattr(document_sources, "list_all_series_assignments", invalid)
    result = client.get("/api/triage/review-queue").json()
    assert "assignments" in result["errors"]
    assert any(row["target_type"] == "correspondent" for row in result["items"])


def test_slow_source_times_out_without_losing_other_reviews(client, monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources, triage

    install_context(monkeypatch)
    monkeypatch.setattr(triage, "_REVIEW_SOURCE_TIMEOUT_SECONDS", 0.2)

    async def stalled(*_args):
        await asyncio.sleep(10)

    monkeypatch.setattr(document_sources, "list_document_coverage", stalled)
    result = client.get("/api/triage/review-queue").json()
    assert "coverage" in result["errors"]
    assert any(row["target_type"] == "correspondent" for row in result["items"])


def test_deployment_visibility_resolved_status_and_coverage_window(client, monkeypatch):
    from doc_intelligence_hub.api.routers import document_sources, triage

    install_context(monkeypatch)
    monkeypatch.setattr(triage, "_naming_deployment", lambda _request: "deployment-a")
    seen_dates = []

    async def coverage(_request, as_of, horizon):
        seen_dates.append((as_of, horizon))
        return []

    monkeypatch.setattr(document_sources, "list_document_coverage", coverage)
    session = get_session()
    try:
        for item_type in ("naming_review", "paperless_import"):
            for deployment in ("deployment-a", "deployment-b"):
                session.add(
                    TriageQueueItem(
                        id=f"{item_type}-{deployment}",
                        item_type=item_type,
                        priority=50,
                        status="resolved" if deployment == "deployment-a" else "dismissed",
                        source="auto_flag",
                        target_type="other",
                        target_id=deployment,
                        metadata_json=json.dumps({"deployment_id": deployment}),
                    )
                )
        session.add(
            TriageQueueItem(
                id="dismissed",
                item_type="orphan_document",
                priority=50,
                status="dismissed",
                source="auto_flag",
                target_type="document",
                target_id="9",
            )
        )
        session.commit()
    finally:
        session.close()
    result = client.get("/api/triage/review-queue?status=resolved&page=99&today=2000-01-01").json()
    assert {row["id"] for row in result["items"]} == {
        "naming_review-deployment-a",
        "paperless_import-deployment-a",
        "dismissed",
    }
    assert result["total"] == 3 and result["page"] == 0
    as_of, horizon = seen_dates[0]
    assert as_of == datetime.now(UTC).date()
    assert horizon.year == as_of.year - 1
    assert (horizon.month, horizon.day) == (as_of.month, as_of.day) or (as_of.month, as_of.day) == (
        2,
        29,
    )


def test_review_filters_dates_age_and_type_specific_confidence():
    def row(
        id, kind="action_classification", status="pending", due=None, created=None, confidence=None
    ):
        return {
            "id": id,
            "item_type": kind,
            "status": status,
            "priority": 50,
            "target_id": id,
            "reason": "reason",
            "created_at": created,
            "metadata": {"due_date": due, "confidence": confidence},
        }

    rows = [
        row("late", due="2026-01-09", created="2026-01-03T00:00:00Z", confidence=0.2),
        row("soon", due="2026-01-17", created="2025-12-12T00:00:00Z", confidence=0.1),
        row("invalid", due="2026-02-31"),
        row("compact", due="20260101"),
        row("closed", status="resolved", due="2026-01-01"),
        row("other", kind="orphan_document"),
    ]

    def query(**overrides):
        options = {
            "today": date(2026, 1, 10),
            "now": datetime(2026, 1, 10, tzinfo=UTC),
            "types": [],
            "search": "",
            "quick": [],
            "priorities": [],
            "dates": [],
            "ages": [],
            "correspondents": [],
            "action_type": "",
            "ocr_status": "",
            "sort": "priority",
        }
        return query_reviews(rows, **(options | overrides))[0]

    assert [item["id"] for item in query(quick=["act-now"])] == ["late", "soon"]
    assert {item["id"] for item in query(dates=["unknown"])} == {"compact", "invalid"}
    assert [item["id"] for item in query(ages=["month"])] == ["late", "soon"]
    assert [item["id"] for item in query(types=["action_classification"], sort="confidence")][
        :2
    ] == ["soon", "late"]


def test_real_sources_can_be_queried_together(client, monkeypatch, tmp_path, mock_paperless):
    from doc_intelligence_hub.api.routers import document_sources
    from doc_intelligence_hub.modules.document_sources.database import SourceDatabase

    path = tmp_path / "sources.db"
    database = SourceDatabase(path, "test")
    database.connect()
    database.close()
    monkeypatch.setattr(
        document_sources, "_database", lambda _request: SourceDatabase(path, "test")
    )
    assert client.post("/api/sources/sync").status_code == 200
    series = client.post(
        "/api/series",
        json={
            "source_correspondent_id": 1,
            "name": "Statements",
            "kind": "statement",
            "document_ids": [1],
        },
    )
    assert series.status_code == 201
    schedule = client.post(
        f"/api/series/{series.json()['id']}/schedule",
        json={
            "expectation_mode": "recurring",
            "status": "confirmed",
            "cadence": {"frequency": "monthly", "expected_day": 5},
            "monitoring_mode": "presence",
            "importance": "important",
            "evidence": {"source": "user", "reason_codes": ["user_confirmed"]},
        },
    )
    assert schedule.status_code == 201
    assert (
        client.put(
            "/api/sources/1/disposition", json={"disposition": "expectations_configured"}
        ).status_code
        == 200
    )
    result = client.get("/api/triage/review-queue")
    assert result.status_code == 200
    assert result.json()["errors"] == {}
    assert result.json()["context_count"] > 0
    assert any(item["target_type"] == "occurrence" for item in result.json()["items"])
