"""Tests for Triage Queue API endpoints (/api/triage/*)."""

from __future__ import annotations

import pytest

from doc_intelligence_hub.modules.action_queue.database import Action
from doc_intelligence_hub.modules.action_queue.database import get_session as get_action_session
from doc_intelligence_hub.modules.triage.database import (
    TriageQueueItem,
    create_action_classification_review,
    create_queue_item,
    get_session,
)


def test_default_currency_setting_is_persistent_and_validated(client):
    assert client.get("/api/currency-settings").json()["default_currency"] == "USD"
    assert client.put("/api/currency-settings", json={"default_currency": "EUR"}).json() == {
        "default_currency": "EUR"
    }
    assert client.get("/api/currency-settings").json()["default_currency"] == "EUR"
    assert client.put("/api/currency-settings", json={"default_currency": "EU"}).status_code == 422
    assert client.get("/api/currency-settings").json()["default_currency"] == "EUR"


def test_default_pdf_viewer_setting_is_persistent_and_validated(client):
    assert client.get("/api/viewer-settings").json() == {"default_pdf_viewer": "browser"}
    assert client.put("/api/viewer-settings", json={"default_pdf_viewer": "owl"}).status_code == 200
    assert client.put("/api/viewer-settings", json={"default_pdf_viewer": "x"}).status_code == 422
    assert client.get("/api/viewer-settings").json() == {"default_pdf_viewer": "owl"}


# ---------------------------------------------------------------------------
# Seeding helper
# ---------------------------------------------------------------------------


@pytest.fixture()
def seed_triage():
    """Seed the triage database with sample queue items."""
    items = [
        create_queue_item(
            item_type="eob_match_review",
            source="auto_flag",
            target_type="eob_match",
            target_id="101",
            reason="Low confidence match (55%)",
            priority=80,
            metadata={"score_pct": 55, "eob_document_id": 100, "bill_document_id": 200},
        ),
        create_queue_item(
            item_type="eob_match_review",
            source="auto_flag",
            target_type="eob_match",
            target_id="102",
            reason="Multiple close candidates",
            priority=65,
            metadata={"score_pct": 72, "candidate_count": 3},
        ),
        create_queue_item(
            item_type="orphan_document",
            source="auto_flag",
            target_type="document",
            target_id="eob-50",
            reason="EOB with no matching bill",
            priority=40,
        ),
    ]
    return items


@pytest.fixture()
def action_review(client):
    from doc_intelligence_hub.modules.action_queue.database import (
        Action,
    )
    from doc_intelligence_hub.modules.action_queue.database import (
        get_session as get_action_session,
    )

    session = get_action_session()
    try:
        action = Action(
            document_id=779,
            document_title="Uncertain notice",
            action_type="RESPOND",
            title="Respond to notice",
            confidence=55,
            action_ready=False,
            review_state="needs_review",
        )
        session.add(action)
        session.commit()
        item = create_action_classification_review(
            action_id=action.id,
            document_id=action.document_id,
            confidence=55,
            reason="Below configured threshold",
            metadata={"title": action.title, "action_type": action.action_type},
        )
        action.review_item_id = item["id"]
        session.commit()
        return {"action_id": action.id, "item_id": item["id"]}
    finally:
        session.close()


class TestTriageQueueList:
    """Tests for GET /api/triage/queue."""

    def test_list_empty(self, client):
        resp = client.get("/api/triage/queue")
        assert resp.status_code == 200
        data = resp.json()
        assert data["items"] == []
        assert data["count"] == 0

    def test_list_with_items(self, client, seed_triage):
        resp = client.get("/api/triage/queue")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 3
        # Default sort is priority desc — highest priority first
        assert data["items"][0]["priority"] >= data["items"][1]["priority"]

    def test_filter_by_type(self, client, seed_triage):
        resp = client.get("/api/triage/queue?type=orphan_document")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["items"][0]["item_type"] == "orphan_document"

    def test_filter_accepts_duplicate_document_type(self, client):
        resp = client.get("/api/triage/queue?type=duplicate_document")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0

    def test_filter_action_classification_by_action_subtype(self, client, action_review):
        resp = client.get("/api/triage/queue?type=action_classification&action_type=RESPOND")
        assert resp.status_code == 200
        assert resp.json()["count"] == 1
        assert resp.json()["items"][0]["item_type"] == "action_classification"
        assert resp.json()["items"][0]["metadata"]["action_type"] == "RESPOND"

    def test_invalid_type_returns_400(self, client):
        resp = client.get("/api/triage/queue?type=invalid_type")
        assert resp.status_code == 400

    def test_invalid_status_returns_400(self, client):
        resp = client.get("/api/triage/queue?status=invalid")
        assert resp.status_code == 400

    def test_invalid_sort_returns_400(self, client):
        resp = client.get("/api/triage/queue?sort=invalid")
        assert resp.status_code == 400

    def test_pagination(self, client, seed_triage):
        resp = client.get("/api/triage/queue?limit=1&offset=0")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["limit"] == 1
        assert data["offset"] == 0

    def test_resolved_snapshot_includes_dismissed_in_one_query(self, client, seed_triage):
        session = get_session()
        try:
            session.get(TriageQueueItem, seed_triage[0]["id"]).status = "resolved"
            session.get(TriageQueueItem, seed_triage[1]["id"]).status = "dismissed"
            session.commit()
        finally:
            session.close()
        response = client.get("/api/triage/queue?status=resolved&include_dismissed=true")
        assert response.status_code == 200
        assert {item["status"] for item in response.json()["items"]} == {"resolved", "dismissed"}
        assert response.json()["total"] == 2
        assert (
            client.get("/api/triage/queue?status=pending&include_dismissed=true").status_code == 400
        )

    def test_filter_and_search_ocr_reviews_with_privacy_safe_summary(self, client):
        create_queue_item(
            item_type="ocr_quality_review",
            source="ocr_quality_assessment",
            target_type="document",
            target_id="777",
            reason="Overlay alignment is unreliable.",
            priority=90,
            metadata={
                "document_id": 777,
                "review_status": "FAILED",
                "weakest_dimension": "overlay",
                "weakest_score": 12,
                "candidate_state": "ready",
            },
        )
        create_queue_item(
            item_type="ocr_quality_review",
            source="ocr_quality_assessment",
            target_type="document",
            target_id="778",
            reason="Machine extraction is uncertain.",
            priority=65,
            metadata={
                "document_id": 778,
                "review_status": "UNCERTAIN",
                "weakest_dimension": "machine",
                "weakest_score": 55,
                "candidate_state": "none",
            },
        )

        response = client.get(
            "/api/triage/queue?type=ocr_quality_review&ocr_review_status=FAILED&search=alignment"
        )

        assert response.status_code == 200
        payload = response.json()
        assert payload["count"] == 1
        assert payload["total"] == 1
        assert payload["items"][0]["target_id"] == "777"
        assert "content" not in str(payload["items"][0]["metadata"]).lower()

    def test_stats_include_type_counts_by_status(self, client):
        item = create_queue_item(
            item_type="ocr_quality_review",
            source="ocr_quality_assessment",
            target_type="document",
            target_id="777",
        )
        client.post(
            f"/api/triage/queue/{item['id']}/resolve",
            json={"action": "mark_reviewed"},
        )

        response = client.get("/api/triage/stats")

        assert response.status_code == 200
        assert response.json()["by_type_status"]["ocr_quality_review"]["resolved"] == 1


class TestTriageQueueItem:
    """Tests for GET /api/triage/queue/{id}."""

    def test_get_item(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.get(f"/api/triage/queue/{item_id}")
        assert resp.status_code == 200
        data = resp.json()
        assert data["id"] == item_id
        assert data["item_type"] == "eob_match_review"

    def test_get_nonexistent_returns_404(self, client):
        resp = client.get("/api/triage/queue/nonexistent")
        assert resp.status_code == 404


class TestTriageResolve:
    """Tests for POST /api/triage/queue/{id}/resolve."""

    def test_resolve_item(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(
            f"/api/triage/queue/{item_id}/resolve",
            json={"action": "confirm"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "resolved"
        assert data["resolved_action"] == "confirm"

    def test_resolve_with_payload(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(
            f"/api/triage/queue/{item_id}/resolve",
            json={"action": "reject", "payload": {"reason": "wrong match"}},
        )
        assert resp.status_code == 200
        assert resp.json()["resolved_action"] == "reject"

    def test_resolve_nonexistent_returns_404(self, client):
        resp = client.post(
            "/api/triage/queue/nonexistent/resolve",
            json={"action": "confirm"},
        )
        assert resp.status_code == 404

    def test_resolve_missing_action_returns_422(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(
            f"/api/triage/queue/{item_id}/resolve",
            json={},
        )
        assert resp.status_code == 422

    def test_ocr_review_resolution_only_resolves_the_review_item(self, client):
        item = create_queue_item(
            item_type="ocr_quality_review",
            source="ocr_quality_assessment",
            target_type="document",
            target_id="777",
            reason="OCR quality needs review",
            metadata={"document_id": 777, "candidate_state": "ready"},
        )

        invalid = client.post(
            f"/api/triage/queue/{item['id']}/resolve",
            json={"action": "confirm"},
        )
        resolved = client.post(
            f"/api/triage/queue/{item['id']}/resolve",
            json={"action": "mark_reviewed"},
        )

        assert invalid.status_code == 422
        assert resolved.status_code == 200
        assert resolved.json()["status"] == "resolved"
        assert resolved.json()["resolved_action"] == "mark_reviewed"
        assert resolved.json()["metadata"]["candidate_state"] == "ready"

    @pytest.mark.parametrize("action", ["confirm", "reject", "defer", "dismiss"])
    def test_ocr_reviews_are_excluded_from_generic_bulk_actions(self, client, action):
        item = create_queue_item(
            item_type="ocr_quality_review",
            source="ocr_quality_assessment",
            target_type="document",
            target_id="777",
        )

        response = client.post(
            "/api/triage/queue/bulk",
            json={"action": action, "item_ids": [item["id"]]},
        )

        assert response.status_code == 422
        assert client.get(f"/api/triage/queue/{item['id']}").json()["status"] == "pending"

    def test_action_classification_confirm_makes_source_ready(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import (
            Action,
        )
        from doc_intelligence_hub.modules.action_queue.database import (
            get_session as get_action_session,
        )

        session = get_action_session()
        try:
            action = Action(
                document_id=777,
                document_title="Uncertain bill",
                action_type="PAY",
                title="Pay bill",
                amount=25.0,
                confidence=55,
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            item = create_action_classification_review(
                action_id=action.id,
                document_id=777,
                confidence=55,
                reason="Below configured threshold",
                metadata={"title": action.title, "action_type": "PAY"},
            )
            action.review_item_id = item["id"]
            session.commit()
            action_id = action.id
        finally:
            session.close()

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            resp = client.post(
                f"/api/triage/queue/{item['id']}/resolve",
                json={"action": "confirm"},
            )
        assert resp.status_code == 200
        assert resp.json()["action_ready"] is True
        session = get_action_session()
        try:
            action = session.query(Action).filter_by(id=action_id).one()
            assert action.review_state == "ready"
            assert action.review_item_id is None
        finally:
            session.close()

    def test_confirming_held_payment_proposal_creates_its_obligation(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        with get_session() as session:
            action = Action(
                document_id=778,
                document_title="Filed bill",
                action_type="PAY",
                title="Pay bill",
                amount=25.0,
                confidence=90,
                origin="analysis_proposal",
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            action_id = action.id
        item = create_action_classification_review(
            action_id=action_id,
            document_id=778,
            confidence=90,
            reason="Review the new action",
            metadata={"title": "Pay bill", "action_type": "PAY"},
        )
        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            response = client.post(
                f"/api/triage/queue/{item['id']}/resolve",
                json={"action": "confirm"},
            )
        assert response.status_code == 200
        with get_session() as session:
            action = session.get(Action, action_id)
            assert action.origin == "inferred"
            assert action.action_ready is True
            assert action.obligation_id is not None
            assert action.status == "pending"

    def test_incomplete_correction_keeps_payment_proposal_held(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        with get_session() as session:
            action = Action(
                document_id=779,
                document_title="Filed bill",
                action_type="PAY",
                title="Pay bill",
                amount=None,
                confidence=90,
                origin="analysis_proposal",
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            action_id = action.id
        item = create_action_classification_review(
            action_id=action_id,
            document_id=779,
            confidence=90,
            reason="Review the new action",
            metadata={"title": "Pay bill", "action_type": "PAY"},
        )
        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            response = client.post(
                f"/api/triage/queue/{item['id']}/resolve",
                json={"action": "correct", "payload": {"title": "Pay the bill"}},
            )
        assert response.status_code == 200
        with get_session() as session:
            action = session.get(Action, action_id)
            assert action.origin == "analysis_proposal"
            assert action.action_ready is False
            assert action.obligation_id is None

    def test_action_classification_confirm_keeps_incomplete_source_in_review(self, client):
        from doc_intelligence_hub.modules.action_queue.database import (
            Action,
        )
        from doc_intelligence_hub.modules.action_queue.database import (
            get_session as get_action_session,
        )

        session = get_action_session()
        try:
            action = Action(
                document_id=778,
                document_title="Uncertain bill",
                action_type="PAY",
                title="Pay bill",
                amount=None,
                confidence=55,
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            item = create_action_classification_review(
                action_id=action.id,
                document_id=778,
                confidence=55,
                reason="Missing critical amount",
                metadata={"title": action.title, "action_type": "PAY"},
            )
            action.review_item_id = item["id"]
            session.commit()
            action_id = action.id
        finally:
            session.close()

        response = client.post(
            f"/api/triage/queue/{item['id']}/resolve",
            json={"action": "confirm"},
        )

        assert response.status_code == 200, response.text
        assert response.json()["action_ready"] is False
        assert response.json()["review_state"] == "needs_review"
        session = get_action_session()
        try:
            action = session.get(Action, action_id)
            assert action is not None
            assert action.action_ready is False
            assert action.review_state == "needs_review"
        finally:
            session.close()

    def test_incomplete_correction_refreshes_existing_review_metadata(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action
        from doc_intelligence_hub.modules.action_queue.database import (
            get_session as get_action_session,
        )

        session = get_action_session()
        try:
            action = Action(
                document_id=779,
                document_title="Uncertain bill",
                action_type="PAY",
                title="Original guess",
                amount=None,
                confidence=55,
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            item = create_action_classification_review(
                action_id=action.id,
                document_id=779,
                confidence=55,
                reason="Missing critical amount",
                metadata={},
            )
            action.review_item_id = item["id"]
            session.commit()
        finally:
            session.close()

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            response = client.post(
                f"/api/triage/queue/{item['id']}/resolve",
                json={
                    "action": "correct",
                    "payload": {"title": "Corrected payment"},
                },
            )

        assert response.status_code == 200
        payload = response.json()
        assert payload["action_ready"] is False
        assert payload["status"] == "pending"
        assert payload["metadata"]["title"] == "Corrected payment"
        assert "critical details" in payload["reason"]
        refreshed = client.get(f"/api/triage/queue/{item['id']}").json()
        assert refreshed["metadata"]["title"] == "Corrected payment"
        assert "critical details" in refreshed["reason"]

    def test_complete_correction_is_persisted_and_visible_in_action_queue(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action
        from doc_intelligence_hub.modules.action_queue.database import (
            get_session as get_action_session,
        )

        session = get_action_session()
        try:
            action = Action(
                document_id=780,
                document_title="Electrician invoice",
                action_type="PAY",
                title="Pay electrician",
                amount=None,
                confidence=80,
                status="pending",
                action_ready=False,
                review_state="needs_review",
            )
            session.add(action)
            session.commit()
            item = create_action_classification_review(
                action_id=action.id,
                document_id=780,
                confidence=80,
                reason="Missing critical amount",
                metadata={
                    "action_type": "PAY",
                    "title": action.title,
                    "amount": None,
                },
            )
            action.review_item_id = item["id"]
            session.commit()
            action_id = action.id
        finally:
            session.close()

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            response = client.post(
                f"/api/triage/queue/{item['id']}/resolve",
                json={
                    "action": "correct",
                    "payload": {
                        "action_type": "PAY",
                        "title": "Pay electrician",
                        "summary": "Pay for EV charger installation.",
                        "due_date": None,
                        "amount": 395.0,
                    },
                },
            )

        assert response.status_code == 200
        resolved = response.json()
        assert resolved["status"] == "resolved"
        assert resolved["action_id"] == action_id
        assert resolved["action_ready"] is True
        assert resolved["metadata"]["amount"] == 395.0

        saved_review = client.get(f"/api/triage/queue/{item['id']}").json()
        assert saved_review["metadata"]["amount"] == 395.0
        queue = client.get("/api/queue/actions?status=pending").json()
        promoted = next(candidate for candidate in queue["actions"] if candidate["id"] == action_id)
        assert promoted["amount"] == 395.0
        assert promoted["action_url"] == f"#/actions/{action_id}"
        session = get_action_session()
        try:
            accepted = session.get(Action, action_id)
            assert accepted is not None
            assert accepted.human_reviewed is True
            assert set(accepted.human_corrected_fields) >= {
                "action_type",
                "title",
                "summary",
                "due_date",
                "amount",
            }
        finally:
            session.close()

    def test_resolved_action_classification_cannot_be_resolved_again(self, client, action_review):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            first = client.post(
                f"/api/triage/queue/{action_review['item_id']}/resolve",
                json={"action": "confirm"},
            )
        assert first.status_code == 200

        second = client.post(
            f"/api/triage/queue/{action_review['item_id']}/resolve",
            json={"action": "no_action"},
        )
        assert second.status_code == 409
        assert "already resolved" in second.json()["error"]["message"]

    def test_action_classification_re_evaluate_stays_open_when_still_uncertain(
        self, client, action_review
    ):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.modules.action_queue.pipeline.run_pipeline",
            new=AsyncMock(return_value={"processed": 0, "no_action": 1}),
        ):
            response = client.post(
                f"/api/triage/queue/{action_review['item_id']}/resolve",
                json={"action": "re_evaluate"},
            )

        assert response.status_code == 200
        assert response.json()["action_ready"] is False
        assert response.json()["review_state"] == "needs_review"
        item = client.get(f"/api/triage/queue/{action_review['item_id']}").json()
        assert item["status"] == "pending"

    def test_action_classification_rejects_generic_bulk_and_dismiss(self, client, action_review):
        bulk_response = client.post(
            "/api/triage/queue/bulk",
            json={"action": "confirm", "item_ids": [action_review["item_id"]]},
        )
        dismiss_response = client.post(f"/api/triage/queue/{action_review['item_id']}/dismiss")

        assert bulk_response.status_code == 422
        assert dismiss_response.status_code == 422
        item = client.get(f"/api/triage/queue/{action_review['item_id']}").json()
        assert item["status"] == "pending"

    def test_action_classification_can_be_reopened_for_revision(self, client, action_review):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            confirm_response = client.post(
                f"/api/triage/queue/{action_review['item_id']}/resolve",
                json={"action": "confirm"},
            )
            undo_response = client.post(f"/api/triage/queue/{action_review['item_id']}/undo")

        assert confirm_response.status_code == 200
        assert undo_response.status_code == 200
        assert undo_response.json()["status"] == "pending"
        session = get_action_session()
        try:
            action = session.get(Action, action_review["action_id"])
            assert action is not None
            assert action.action_ready is False
            assert action.review_state == "needs_review"
            assert action.review_item_id == action_review["item_id"]
        finally:
            session.close()

    def test_action_classification_accepts_multiple_actions_atomically(self, client, action_review):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=AsyncMock(),
        ):
            response = client.post(
                f"/api/triage/queue/{action_review['item_id']}/resolve",
                json={
                    "action": "correct",
                    "payload": {
                        "actions": [
                            {
                                "action_type": "PAY",
                                "title": "Pay renewal invoice",
                                "summary": "Pay the current renewal balance",
                                "amount": 125.5,
                                "due_date": "2026-11-01",
                            },
                            {
                                "action_type": "SIGN",
                                "title": "Sign renewal authorization",
                                "summary": "Return the signed authorization",
                                "amount": None,
                                "due_date": "2026-10-28",
                            },
                        ]
                    },
                },
            )

        assert response.status_code == 200, response.text
        assert len(response.json()["action_ids"]) == 2
        session = get_action_session()
        try:
            actions = (
                session.query(Action)
                .filter_by(document_id=779)
                .order_by(Action.action_index.asc())
                .all()
            )
            assert [action.action_type for action in actions] == ["PAY", "SIGN"]
            assert [action.title for action in actions] == [
                "Pay renewal invoice",
                "Sign renewal authorization",
            ]
            assert all(action.action_ready for action in actions)
            assert actions[1].parent_action_id == actions[0].id
            assert actions[1].is_primary is False
        finally:
            session.close()

    def test_invalid_multi_action_review_does_not_partially_update(self, client, action_review):
        response = client.post(
            f"/api/triage/queue/{action_review['item_id']}/resolve",
            json={
                "action": "correct",
                "payload": {
                    "actions": [
                        {
                            "action_type": "PAY",
                            "title": "Pay renewal invoice",
                            "amount": 125.5,
                        },
                        {
                            "action_type": "SIGN",
                            "title": "",
                        },
                    ]
                },
            },
        )

        assert response.status_code == 422
        session = get_action_session()
        try:
            actions = session.query(Action).filter_by(document_id=779).all()
            assert len(actions) == 1
            assert actions[0].action_type == "RESPOND"
            assert actions[0].title == "Respond to notice"
            assert actions[0].action_ready is False
        finally:
            session.close()

    def test_action_classification_confirm_projects_pending_metadata(self, client, action_review):
        from unittest.mock import AsyncMock, patch

        projection = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.lifecycle.project_action_metadata",
            new=projection,
        ):
            response = client.post(
                f"/api/triage/queue/{action_review['item_id']}/resolve",
                json={"action": "confirm"},
            )

        assert response.status_code == 200
        projection.assert_awaited_once()
        assert projection.await_args.kwargs["action_status"] == "pending"


class TestTriageDefer:
    """Tests for POST /api/triage/queue/{id}/defer."""

    def test_defer_item_default(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(f"/api/triage/queue/{item_id}/defer")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "deferred"
        assert data["deferred_until"] is not None

    def test_defer_with_custom_date(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(
            f"/api/triage/queue/{item_id}/defer",
            json={"until": "2026-12-25T00:00:00"},
        )
        assert resp.status_code == 200
        assert "2026-12-25" in resp.json()["deferred_until"]

    def test_defer_nonexistent_returns_404(self, client):
        resp = client.post("/api/triage/queue/nonexistent/defer")
        assert resp.status_code == 404


class TestTriageDismiss:
    """Tests for POST /api/triage/queue/{id}/dismiss."""

    def test_dismiss_item(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        resp = client.post(f"/api/triage/queue/{item_id}/dismiss")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "dismissed"

    def test_dismiss_nonexistent_returns_404(self, client):
        resp = client.post("/api/triage/queue/nonexistent/dismiss")
        assert resp.status_code == 404


class TestTriageUndo:
    """Tests for POST /api/triage/queue/{id}/undo."""

    def test_undo_resolved_item(self, client, seed_triage):
        item_id = seed_triage[0]["id"]
        # First resolve
        client.post(f"/api/triage/queue/{item_id}/resolve", json={"action": "confirm"})
        # Then undo
        resp = client.post(f"/api/triage/queue/{item_id}/undo")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "pending"
        assert data["resolved_at"] is None

    def test_undo_nonexistent_returns_404(self, client):
        resp = client.post("/api/triage/queue/nonexistent/undo")
        assert resp.status_code == 404


class TestTriageStats:
    """Tests for GET /api/triage/stats."""

    def test_empty_stats(self, client):
        resp = client.get("/api/triage/stats")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 0
        assert data["pending"] == 0

    def test_stats_with_items(self, client, seed_triage):
        resp = client.get("/api/triage/stats")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 3
        assert data["pending"] == 3
        assert data["by_type"]["eob_match_review"] == 2
        assert data["by_type"]["orphan_document"] == 1


class TestTriagePopulate:
    """Tests for POST /api/triage/queue/populate."""

    def test_populate_empty_db(self, client):
        resp = client.post("/api/triage/queue/populate")
        assert resp.status_code == 200
        data = resp.json()
        assert "items_created" in data
        assert data["items_created"] >= 0

    def test_populate_with_eob_data(self, client, seed_eob):
        """Populate should flag the low-confidence EOB match from seed data."""
        resp = client.post("/api/triage/queue/populate")
        assert resp.status_code == 200
        data = resp.json()
        # seed_eob has a 0.65 score candidate match — should be flagged
        assert data["items_created"] >= 1

    def test_populate_idempotent(self, client, seed_eob):
        """Running populate twice should not create duplicates."""
        resp1 = client.post("/api/triage/queue/populate")
        _count1 = resp1.json()["items_created"]
        resp2 = client.post("/api/triage/queue/populate")
        count2 = resp2.json()["items_created"]
        assert count2 == 0  # No new items on second run

    def test_populate_route_not_captured_by_item_id(self, client):
        """Ensure /queue/populate is not matched as /queue/{item_id}."""
        # GET to /queue/populate should 404 (no item with id "populate")
        resp = client.get("/api/triage/queue/populate")
        assert resp.status_code == 404
