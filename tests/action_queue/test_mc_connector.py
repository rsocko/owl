"""Tests for the Mission Control connector endpoints — /api/action-queue/actions.

Regression coverage for a bug where the MC-format action list omitted
`title`/`confidence` entirely and returned `action_type`/`urgency` in
UPPERCASE, silently breaking Mission Control's `isTaskAction()` filter
(which expects lowercase values per INTEGRATION-API-CONTRACT.md).
"""

import json
from datetime import date, datetime

import pytest
from fastapi.testclient import TestClient

from doc_intelligence_hub.api.app import HubSettings, create_app
from doc_intelligence_hub.modules.action_queue.config import settings as aq_settings
from doc_intelligence_hub.modules.action_queue.database import Action, get_session, init_db
from doc_intelligence_hub.modules.triage import database as triage_database


@pytest.fixture()
def client(tmp_path):
    db_path = tmp_path / "test_mc_actions.db"
    triage_db_path = tmp_path / "test_mc_triage.db"
    hub_settings = HubSettings(
        paperless_url="http://paperless.test",
        paperless_token="test-token",
    )
    app = create_app(hub_settings)

    original_db_url = aq_settings.database_url
    original_paperless_url = aq_settings.paperless_url
    original_triage_db_url = triage_database._db_url
    aq_settings.database_url = f"sqlite:///{db_path}"
    aq_settings.paperless_url = "http://paperless.test"
    triage_database.configure(f"sqlite:///{triage_db_path}")

    init_db()
    triage_database.init_db()

    yield TestClient(app)

    aq_settings.database_url = original_db_url
    aq_settings.paperless_url = original_paperless_url
    triage_database.configure(original_triage_db_url)


@pytest.fixture()
def seeded_client(client):
    db = get_session()
    try:
        db.add(
            Action(
                id=1,
                document_id=42,
                document_title="Electric Bill Jan 2026",
                action_type="PAY",
                title="Pay electric bill",
                summary="Monthly electric bill due",
                due_date=date(2026, 2, 15),
                amount=125.50,
                urgency="CRITICAL",
                confidence=85,
                status="pending",
                correspondent="Power Co",
                document_date=date(2026, 1, 24),
                recommended_cta=json.dumps(
                    {
                        "id": "pay-online",
                        "label": "Pay online",
                        "url": "https://billing.example/pay",
                    }
                ),
                extracted_data={
                    "account_identifier": "ending 1234",
                    "reference_number": "INV-42",
                    "email": "billing@example.com",
                    "links": [
                        {
                            "url": "https://billing.example/pay",
                            "label": "Pay online",
                            "purpose": "payment",
                        }
                    ],
                },
            )
        )
        db.commit()
    finally:
        db.close()
    return client


class TestMcListActions:
    def test_response_includes_title_and_confidence(self, seeded_client):
        resp = seeded_client.get("/api/action-queue/actions")
        assert resp.status_code == 200
        action = resp.json()[0]
        assert action["title"] == "Pay electric bill"
        assert action["confidence"] == 85

    def test_action_type_and_urgency_are_lowercase(self, seeded_client):
        """Mission Control's connector filters on lowercase enum values —
        uppercase values are silently dropped by isTaskAction()."""
        resp = seeded_client.get("/api/action-queue/actions")
        action = resp.json()[0]
        assert action["action_type"] == "pay"
        assert action["urgency"] == "critical"
        assert action["action_type"] == action["action_type"].lower()
        assert action["urgency"] == action["urgency"].lower()

    def test_response_exposes_authoritative_paperless_created_date(self, seeded_client):
        action = seeded_client.get("/api/action-queue/actions?include_not_ready=true").json()[0]

        assert action["document_created_at"] == "2026-01-24"
        assert action["document_created_at"] != action["created_at"]

    def test_category_field_present(self, seeded_client):
        resp = seeded_client.get("/api/action-queue/actions")
        action = resp.json()[0]
        assert action["category"] == "pay"

    def test_no_fields_are_blank_for_populated_action(self, seeded_client):
        resp = seeded_client.get("/api/action-queue/actions")
        action = resp.json()[0]
        assert action["category"] != ""
        assert action["title"] != ""
        assert action["confidence"] not in (None, "")

    def test_response_preserves_action_helpers(self, seeded_client):
        action = seeded_client.get("/api/action-queue/actions?include_not_ready=true").json()[0]

        assert action["recommended_cta"] == {
            "id": "pay-online",
            "label": "Pay online",
            "url": "https://billing.example/pay",
        }
        assert "account_identifier" not in action["extracted_data"]
        assert action["extracted_data"]["reference_number"] == "INV-42"
        assert action["extracted_data"]["links"][0]["purpose"] == "payment"

    def test_response_uses_null_for_missing_action_helpers(self, client):
        db = get_session()
        try:
            db.add(
                Action(
                    id=2,
                    document_id=99,
                    document_title="Legacy notice",
                    action_type="REVIEW",
                    title="Review notice",
                    urgency="LOW",
                    status="pending",
                )
            )
            db.commit()
        finally:
            db.close()

        action = client.get("/api/action-queue/actions").json()[0]
        assert action["recommended_cta"] is None
        assert action["extracted_data"] is None
        assert action["document_created_at"] is None

    def test_default_list_excludes_not_ready_actions_and_opt_in_exposes_review(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_ready = False
            action.review_state = "needs_review"
            action.review_item_id = "review-123"
            db.commit()
        finally:
            db.close()

        assert seeded_client.get("/api/action-queue/actions").json() == []
        action = seeded_client.get("/api/action-queue/actions?include_not_ready=true").json()[0]
        assert action["action_ready"] is False
        assert action["review_state"] == "needs_review"
        assert (
            action["needs_review_url"]
            == "#/needs-review?type=action_classification&item=review-123"
        )
        assert action["action_url"] == "#/actions/1"
        assert action["source_actions"] == []

    def test_connector_exposes_document_group_and_sibling_context(self, seeded_client):
        db = get_session()
        try:
            db.add(
                Action(
                    id=2,
                    document_id=42,
                    document_title="Electric Bill Jan 2026",
                    action_type="RESPOND",
                    title="Dispute late fee",
                    urgency="HIGH",
                    status="pending",
                    action_index=1,
                    is_primary=False,
                )
            )
            db.commit()
        finally:
            db.close()

        actions = seeded_client.get("/api/action-queue/actions").json()

        assert {action["document_group_id"] for action in actions} == {"paperless:42"}
        assert all(action["sibling_count"] == 2 for action in actions)
        assert all(set(action["sibling_action_ids"]) == {"1", "2"} for action in actions)

    def test_connector_exposes_merged_non_ready_action_as_tombstone(self, seeded_client):
        db = get_session()
        try:
            db.add(
                Action(
                    id=2,
                    document_id=42,
                    document_title="Electric Bill Jan 2026",
                    action_type="RESPOND",
                    title="Absorbed action",
                    urgency="LOW",
                    status="dismissed",
                    action_ready=False,
                    review_state="resolved_no_action",
                    superseded_by_action_id=1,
                )
            )
            db.commit()
        finally:
            db.close()

        actions = seeded_client.get("/api/action-queue/actions").json()
        tombstone = next(action for action in actions if action["id"] == "2")

        assert tombstone["status"] == "dismissed"
        assert tombstone["superseded_by_action_id"] == "1"
        assert tombstone["action_ready"] is False

    def test_superseded_actions_are_reconciled_as_dismissed_without_changing_owl(
        self, seeded_client
    ):
        db = get_session()
        try:
            db.add_all(
                [
                    Action(
                        id=2,
                        document_id=43,
                        document_title="Related bill",
                        action_type="PAY",
                        title="Superseded pending action",
                        status="pending",
                        action_ready=False,
                        review_state="linked_document",
                        superseded_by_action_id=1,
                    ),
                    Action(
                        id=3,
                        document_id=44,
                        document_title="Related reminder",
                        action_type="RESPOND",
                        title="Superseded snoozed action",
                        status="snoozed",
                        snoozed_until=datetime(2099, 1, 1),
                        action_ready=True,
                        superseded_by_action_id=1,
                    ),
                ]
            )
            db.commit()
        finally:
            db.close()

        for suffix in ("", "&include_not_ready=true"):
            response = seeded_client.get(
                f"/api/action-queue/actions?updated_since=2000-01-01T00:00:00{suffix}"
            )
            actions = {action["id"]: action for action in response.json()}
            assert response.headers["x-total-count"] == "3"
            assert actions["1"]["status"] == "pending"
            for action_id in ("2", "3"):
                assert actions[action_id]["status"] == "dismissed"
                assert actions[action_id]["action_ready"] is False
                assert actions[action_id]["superseded_by_action_id"] == "1"
                assert actions[action_id]["source_actions"] == []
                assert actions[action_id]["snoozed_until"] is None

        pending = seeded_client.get("/api/action-queue/actions?status=pending").json()
        snoozed = seeded_client.get("/api/action-queue/actions?status=snoozed").json()
        dismissed = seeded_client.get("/api/action-queue/actions?status=dismissed").json()
        assert [action["id"] for action in pending] == ["1"]
        assert snoozed == []
        assert {action["id"] for action in dismissed} == {"2", "3"}

        db = get_session()
        try:
            pending_action = db.query(Action).filter_by(id=2).one()
            snoozed_action = db.query(Action).filter_by(id=3).one()
            assert pending_action.status == "pending"
            assert snoozed_action.status == "snoozed"
            assert snoozed_action.snoozed_until == datetime(2099, 1, 1)
            pending_action.superseded_by_action_id = None
            pending_action.action_ready = True
            pending_action.review_state = "ready"
            db.commit()
        finally:
            db.close()

        reopened = seeded_client.get("/api/action-queue/actions?status=pending").json()
        assert {action["id"] for action in reopened} == {"1", "2"}
        assert next(action for action in reopened if action["id"] == "2")["action_ready"] is True

    def test_amount_feedback_can_clear_paperless_document_amount(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            response = seeded_client.post(
                "/api/action-queue/actions/1/feedback",
                json={"feedback_type": "wrong_amount", "corrected_amount": None},
            )

        assert response.status_code == 200
        assert response.json()["amount"] is None
        enricher.sync_document_amount.assert_awaited_once_with(42, None, source="action_queue")

    def test_connector_preserves_additive_cta_shape_and_file_source_action(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "FILE"
            action.recommended_cta = json.dumps(
                {
                    "id": "call-provider",
                    "label": "Call records",
                    "phone": "555-0100",
                    "metadata": {"department": "records"},
                }
            )
            db.commit()
        finally:
            db.close()

        action = seeded_client.get("/api/action-queue/actions?include_not_ready=true").json()[0]
        assert action["recommended_cta"]["phone"] == "555-0100"
        assert action["recommended_cta"]["metadata"] == {"department": "records"}
        assert {source["id"] for source in action["source_actions"]} == {
            "send_to_review",
            "file_document",
        }

    def test_read_only_connector_omits_file_source_action(self, tmp_path):
        db_path = tmp_path / "readonly_mc_actions.db"
        triage_db_path = tmp_path / "readonly_mc_triage.db"
        app = create_app(
            HubSettings(
                paperless_url="http://paperless.test",
                paperless_token="test-token",
                write_to_paperless=False,
            )
        )
        original_db_url = aq_settings.database_url
        original_triage_db_url = triage_database._db_url
        aq_settings.database_url = f"sqlite:///{db_path}"
        triage_database.configure(f"sqlite:///{triage_db_path}")
        try:
            init_db()
            triage_database.init_db()
            db = get_session()
            try:
                db.add(
                    Action(
                        document_id=42,
                        document_title="Annual statement",
                        action_type="FILE",
                        title="File statement",
                        status="pending",
                        action_ready=True,
                    )
                )
                db.commit()
            finally:
                db.close()

            action = (
                TestClient(app).get("/api/action-queue/actions?include_not_ready=true").json()[0]
            )
            assert {source["id"] for source in action["source_actions"]} == {"send_to_review"}
        finally:
            aq_settings.database_url = original_db_url
            triage_database.configure(original_triage_db_url)

    def test_connector_never_exposes_account_identifiers(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.extracted_data = {
                "account_number": "123456789",
                "account_identifier": "ending 6789",
            }
            db.commit()
        finally:
            db.close()

        extracted = seeded_client.get("/api/action-queue/actions").json()[0]["extracted_data"]
        assert "account_number" not in extracted
        assert "account_identifier" not in extracted

    def test_default_connector_excludes_legacy_filing_actions(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "ARCHIVE"
            db.commit()
        finally:
            db.close()

        assert seeded_client.get("/api/action-queue/actions").json() == []
        diagnostic = seeded_client.get("/api/action-queue/actions?include_not_ready=true").json()
        assert diagnostic[0]["action_type"] == "archive"

    def test_incomplete_mc_type_correction_routes_to_review_and_returns_current_cta(
        self, seeded_client
    ):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "FILE"
            action.amount = None
            action.recommended_cta = json.dumps({"id": "archive", "label": "File document"})
            db.commit()
        finally:
            db.close()

        with patch(
            "doc_intelligence_hub.api.routers.mc_connector.project_action_metadata",
            new=AsyncMock(),
        ):
            response = seeded_client.post(
                "/api/action-queue/actions/1/feedback",
                json={
                    "feedback_type": "misclassified",
                    "corrected_action_type": "PAY",
                },
            )

        assert response.status_code == 200
        body = response.json()
        assert body["action_type"] == "PAY"
        assert body["recommended_cta"]["id"] == "pay-online"
        assert body["action_ready"] is False
        assert body["review_state"] == "needs_review"
        assert body["needs_review_url"]
        assert body["action_url"] == "#/actions/1"
