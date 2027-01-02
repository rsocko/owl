"""Tests for action queue endpoints (/api/queue/*)."""

from __future__ import annotations

from datetime import date, timedelta

import pytest


class TestTodoDocuments:
    def test_lists_tagged_documents_without_creating_actions(self, client, mock_paperless):
        mock_paperless.list_tags.return_value = [{"id": 8, "name": "Todo"}]
        mock_paperless.list_documents_by_tag_ids.return_value = [
            {"id": 42, "title": "Letter", "created": "2026-01-01", "correspondent": 3},
            {"id": 43, "title": "Unknown", "correspondent": 4},
            {"id": 44, "title": "Unset"},
        ]
        mock_paperless.list_correspondents.return_value = [{"id": 3, "name": "City Utilities"}]
        response = client.get("/api/queue/todo-documents")
        assert response.status_code == 200
        assert response.json()["documents"] == [
            {
                "id": 42,
                "title": "Letter",
                "created": "2026-01-01",
                "correspondent": "City Utilities",
                "correspondent_unavailable": False,
            },
            {
                "id": 43,
                "title": "Unknown",
                "created": None,
                "correspondent": None,
                "correspondent_unavailable": True,
            },
            {
                "id": 44,
                "title": "Unset",
                "created": None,
                "correspondent": None,
                "correspondent_unavailable": False,
            },
        ]
        mock_paperless.list_documents_by_tag_ids.assert_awaited_once_with([8])

    def test_no_todo_tag_is_an_empty_list(self, client, mock_paperless):
        response = client.get("/api/queue/todo-documents")
        assert response.status_code == 200
        assert response.json()["documents"] == []
        mock_paperless.list_documents_by_tag_ids.assert_not_awaited()

    def test_explicitly_removes_only_todo(self, client, mock_paperless):
        mock_paperless.list_tags.return_value = [
            {"id": 1, "name": "Inbox"},
            {"id": 8, "name": "TODO"},
        ]
        response = client.delete("/api/queue/todo-documents/42")
        assert response.status_code == 200, response.text
        mock_paperless.remove_tags_from_document.assert_awaited_once_with(42, ["TODO"])

    def test_paperless_failure_is_visible(self, client, mock_paperless):
        mock_paperless.list_tags.side_effect = RuntimeError("unavailable")
        assert client.get("/api/queue/todo-documents").status_code == 502

    def test_correspondent_lookup_failure_is_visible(self, client, mock_paperless):
        mock_paperless.list_tags.return_value = [{"id": 8, "name": "TODO"}]
        mock_paperless.list_documents_by_tag_ids.return_value = [{"id": 42, "correspondent": 3}]
        mock_paperless.list_correspondents.side_effect = RuntimeError("unavailable")
        assert client.get("/api/queue/todo-documents").status_code == 502

    def test_explicit_removal_requires_paperless_writes(self, client, mock_paperless):
        client.app.state.hub_settings.write_to_paperless = False
        response = client.delete("/api/queue/todo-documents/42")
        assert response.status_code == 403
        mock_paperless.remove_tags_from_document.assert_not_awaited()


class TestPaymentTagEvidence:
    def test_related_payment_evidence_includes_other_obligation_and_recorded_payment(
        self, client, seed_actions
    ):
        from datetime import date, datetime

        from doc_intelligence_hub.modules.action_queue.database import (
            Obligation,
            ObligationDocument,
            ObligationPaymentEdge,
            PaymentEvidence,
            get_session,
        )
        from doc_intelligence_hub.modules.triage.database import (
            DocumentRelationship,
        )
        from doc_intelligence_hub.modules.triage.database import (
            get_session as get_relationship_session,
        )

        assert (
            client.post(
                "/api/relationships",
                json={
                    "source_document_id": 1,
                    "target_document_id": 43,
                    "relationship_type": "related",
                    "project_to_paperless": False,
                },
            ).status_code
            == 200
        )
        db = get_session()
        db.add_all(
            [
                Obligation(id="other-obligation", status="settled"),
                ObligationDocument(
                    obligation_id="other-obligation",
                    document_id=43,
                    title="Prior invoice",
                    amount=30,
                ),
                PaymentEvidence(
                    id="related-payment",
                    source_system="tyrion_bill_match",
                    connector_ref="connector",
                    evidence_ref="related-payment",
                    kind="posted_transaction",
                    source_state="posted",
                    match_state="matched",
                    payment_status="paid",
                    evidence_date=date(2026, 10, 18),
                    source_generation="generation",
                    source_as_of=datetime(2026, 10, 18),
                    payload_digest="digest",
                ),
                ObligationPaymentEdge(
                    obligation_id="other-obligation",
                    evidence_id="related-payment",
                    state="active",
                    manual_precedence=True,
                    provenance="user",
                ),
            ]
        )
        db.commit()
        db.close()
        relationship_db = get_relationship_session()
        relationship = (
            relationship_db.query(DocumentRelationship)
            .filter_by(
                source_document_id=1,
                target_document_id=43,
            )
            .one()
        )
        relationship.provenance = "automatic"
        relationship_db.commit()
        relationship_db.close()
        evidence = client.get("/api/queue/actions/1").json()["related_payment_evidence"]
        assert evidence == []

        relationship_db = get_relationship_session()
        relationship = (
            relationship_db.query(DocumentRelationship)
            .filter_by(
                source_document_id=1,
                target_document_id=43,
            )
            .one()
        )
        relationship.provenance = "user"
        relationship_db.commit()
        relationship_db.close()
        evidence = client.get("/api/queue/actions/1").json()["related_payment_evidence"]
        assert len(evidence) == 1
        assert evidence[0]["title"] == "Prior invoice"
        assert evidence[0]["amount"] == 30
        assert evidence[0]["obligation_settled"] is True
        assert evidence[0]["recorded_payments"] == [{"status": "paid", "date": "2026-10-18"}]
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"

        for match_state, payment_status, expected in (
            ("matched", "pending", True),
            ("unmatched", "paid", False),
            ("matched", "unknown", False),
        ):
            db = get_session()
            db.get(Obligation, "other-obligation").status = "open"
            payment = db.get(PaymentEvidence, "related-payment")
            payment.match_state = match_state
            payment.payment_status = payment_status
            db.commit()
            db.close()
            evidence = client.get("/api/queue/actions/1").json()["related_payment_evidence"]
            assert bool(evidence) is expected

    def test_related_payment_evidence_uses_all_link_types_and_remains_advisory(
        self, client, seed_actions, mock_paperless
    ):
        from datetime import datetime

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        db.add_all(
            [
                Action(
                    document_id=41,
                    document_title="Related bill",
                    action_type="PAY",
                    title="Pay earlier bill",
                    amount=42.75,
                    status="completed",
                    completed_at=datetime(2026, 10, 18, 12),
                ),
                Action(
                    document_id=42,
                    document_title="No evidence",
                    action_type="PAY",
                    title="Other bill",
                    status="pending",
                ),
            ]
        )
        db.commit()
        db.close()
        for document_id in (41, 42):
            assert (
                client.post(
                    "/api/relationships",
                    json={
                        "source_document_id": 1,
                        "target_document_id": document_id,
                        "relationship_type": "related",
                        "project_to_paperless": False,
                    },
                ).status_code
                == 200
            )

        response = client.get("/api/queue/actions/1").json()
        assert response["status"] == "pending"
        assert response["related_duplicate_evidence"] == []
        assert len(response["related_payment_evidence"]) == 1
        evidence = response["related_payment_evidence"][0]
        assert (evidence["document_id"], evidence["title"], evidence["amount"]) == (
            41,
            "Related bill",
            42.75,
        )
        assert evidence["completed_actions"][0]["completed_at"] == "2026-10-18T12:00:00Z"
        assert evidence["completed_actions"][0]["amount"] == 42.75

        mock_paperless.list_tags.return_value = [{"id": 8, "name": "PAID"}]
        mock_paperless.get_document.side_effect = lambda doc_id: {
            "id": doc_id,
            "tags": [8] if doc_id == 42 else [],
        }
        refreshed = client.post("/api/queue/actions/1/payment-tag/refresh")
        assert refreshed.status_code == 200, refreshed.text
        related = refreshed.json()["related_payment_evidence"]
        assert [item["document_id"] for item in related] == [41, 42]
        assert related[1]["paid"] is True
        assert related[1]["open_action"] is True
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"

    def test_completed_related_inquiry_is_advisory_for_matching_type_only(
        self, client, seed_actions
    ):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        db.add_all(
            [
                Action(
                    document_id=50,
                    document_title="Inquiry",
                    action_type="RESPOND",
                    title="Reply",
                    status="pending",
                ),
                Action(
                    document_id=51,
                    document_title="Copy",
                    action_type="RESPOND",
                    title="Previously replied",
                    status="completed",
                ),
                Action(
                    document_id=51,
                    document_title="Copy",
                    action_type="SIGN",
                    title="Previously signed",
                    status="completed",
                ),
            ]
        )
        db.commit()
        current_id = db.query(Action).filter_by(document_id=50).one().id
        db.close()
        assert (
            client.get(f"/api/queue/actions/{current_id}").json()["related_duplicate_evidence"]
            == []
        )
        assert (
            client.post(
                "/api/relationships",
                json={
                    "source_document_id": 50,
                    "target_document_id": 51,
                    "relationship_type": "possible_duplicate",
                    "project_to_paperless": False,
                },
            ).status_code
            == 200
        )
        current = client.get(f"/api/queue/actions/{current_id}").json()
        assert current["status"] == "pending"
        assert [
            item["title"] for item in current["related_duplicate_evidence"][0]["completed_actions"]
        ] == ["Previously replied"]

    def test_confirmed_possible_duplicate_shows_paid_and_completed_without_completing(
        self, client, seed_actions, mock_paperless
    ):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        db.add(
            Action(
                document_id=40,
                document_title="Related bill",
                action_type="PAY",
                title="Pay earlier bill",
                status="completed",
            )
        )
        db.commit()
        db.close()
        linked = client.post(
            "/api/relationships",
            json={
                "source_document_id": 1,
                "target_document_id": 40,
                "relationship_type": "possible_duplicate",
                "project_to_paperless": False,
            },
        )
        assert linked.status_code == 200
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"
        mock_paperless.list_tags.return_value = [{"id": 8, "name": "PAID"}]
        mock_paperless.get_document.side_effect = lambda doc_id: {
            "id": doc_id,
            "tags": [8] if doc_id == 40 else [],
        }
        response = client.post("/api/queue/actions/1/payment-tag/refresh")
        assert response.status_code == 200, response.text
        evidence = response.json()["related_duplicate_evidence"]
        assert len(evidence) == 1
        assert evidence[0]["document_id"] == 40
        assert evidence[0]["paid"] is True
        assert evidence[0]["tag_state"] == "fresh"
        assert evidence[0]["completed_actions"][0]["title"] == "Pay earlier bill"
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"

        duplicate = client.post(
            "/api/relationships",
            json={
                "source_document_id": 40,
                "target_document_id": 1,
                "relationship_type": "possible_duplicate",
                "project_to_paperless": False,
            },
        )
        assert duplicate.json()["created"] is False
        assert (
            client.delete(
                f"/api/relationships/{linked.json()['relationship']['id']}?project_to_paperless=false"
            ).status_code
            == 200
        )
        assert client.get("/api/queue/actions/1").json()["related_duplicate_evidence"] == []

    def test_related_payment_refresh_failure_is_visible_without_losing_completed_evidence(
        self, client, seed_actions, mock_paperless
    ):
        import httpx

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        db.add(
            Action(
                document_id=40,
                document_title="Bill copy",
                action_type="PAY",
                title="Prior action",
                status="completed",
            )
        )
        db.commit()
        db.close()
        assert (
            client.post(
                "/api/relationships",
                json={
                    "source_document_id": 1,
                    "target_document_id": 40,
                    "relationship_type": "possible_duplicate",
                    "project_to_paperless": False,
                },
            ).status_code
            == 200
        )

        async def get_document(document_id):
            if document_id == 40:
                raise httpx.ConnectError("unavailable")
            return {"id": document_id, "tags": []}

        mock_paperless.get_document.side_effect = get_document
        response = client.post("/api/queue/actions/1/payment-tag/refresh")
        assert response.status_code == 200
        evidence = response.json()["related_duplicate_evidence"][0]
        assert evidence["tag_state"] == "unavailable"
        assert evidence["paid"] is False
        assert evidence["completed_actions"][0]["title"] == "Prior action"
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"

    def test_paid_tag_is_advisory_dismissible_and_reappears_after_removal(
        self, client, seed_actions, mock_paperless
    ):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        db.add(
            Action(
                document_id=1,
                document_title="Bill",
                action_type="SIGN",
                title="Sign",
                status="pending",
            )
        )
        db.commit()
        db.close()
        mock_paperless.list_tags.return_value = [{"id": 8, "name": " PAID "}]
        mock_paperless.get_document.return_value = {"id": 1, "tags": [8]}
        url = "/api/queue/actions/1/payment-tag/refresh"
        result = client.post(url)
        assert result.status_code == 200, result.text
        assert result.json()["payment_tag"]["suggested"] is True
        assert client.get("/api/queue/actions/1").json()["status"] == "pending"
        assert client.get("/api/queue/actions/4").json()["payment_tag"] is None
        assert (
            client.post("/api/queue/actions/1/payment-tag/dismiss").json()["payment_tag"][
                "suggested"
            ]
            is False
        )
        assert client.post(url).json()["payment_tag"]["suggested"] is False
        mock_paperless.get_document.return_value = {"id": 1, "tags": []}
        assert client.post(url).json()["payment_tag"]["suggested"] is False
        mock_paperless.get_document.return_value = {"id": 1, "tags": [8]}
        assert client.post(url).json()["payment_tag"]["suggested"] is True
        assert client.post("/api/queue/actions/3/payment-tag/refresh").status_code == 409

    def test_failure_retains_last_evidence_and_background_only_checks_open_payments(
        self, client, seed_actions, mock_paperless
    ):
        import httpx

        mock_paperless.list_tags.return_value = [{"id": 8, "name": "PAID"}]
        mock_paperless.get_document.return_value = {"id": 1, "tags": [8]}
        assert client.post("/api/queue/actions/refresh-payment-tags").json() == {
            "checked": 1,
            "failed": 0,
        }
        mock_paperless.get_document.side_effect = httpx.ConnectError("unavailable")
        assert client.post("/api/queue/actions/1/payment-tag/refresh").status_code == 503
        action = client.get("/api/queue/actions/1").json()
        assert action["status"] == "pending"
        assert action["payment_tag"]["suggested"] is True
        assert action["payment_tag"]["state"] == "unavailable"
        result = client.post("/api/queue/actions/refresh-payment-tags")
        assert result.status_code == 503
        assert result.json()["error"]["checked"] == 0
        assert result.json()["error"]["failed"] == 1


class TestSourceRecovery:
    def test_replaces_only_selected_action_and_preserves_work_and_history(
        self, client, seed_actions, mock_paperless
    ):
        from doc_intelligence_hub.modules.action_queue.database import (
            Action,
            Obligation,
            get_session,
        )

        db = get_session()
        try:
            original = db.get(Action, 1)
            original.amount = 45
            original.due_date = date(2026, 12, 31)
            db.add(
                Action(
                    document_id=1,
                    document_title="Electric Bill",
                    action_type="TASK",
                    title="Other work",
                    status="pending",
                )
            )
            db.commit()
        finally:
            db.close()
        mock_paperless.get_document.return_value = {
            "id": 99,
            "title": "Replacement bill",
            "correspondent": 2,
            "document_type": 2,
            "created": "2026-12-01",
            "tags": [1],
        }
        response = client.post(
            "/api/queue/actions/1/replace-source", json={"document_id": 99, "version": 1}
        )
        assert response.status_code == 200, response.text
        action = response.json()
        assert action["document_id"] == 99
        assert action["document_title"] == "Replacement bill"
        assert action["title"] == "Pay electric bill"
        assert action["status"] == "pending"
        assert action["amount"] == 45
        assert action["due_date"] == "2026-12-31"
        assert action["version"] == 2
        event = next(
            event for event in action["history"] if event["event_type"] == "source_replaced"
        )
        assert event["details"]["previous_document_id"] == 1
        assert event["details"]["document_id"] == 99
        assert {doc["document_id"] for doc in action["linked_documents"]} >= {1}
        db = get_session()
        try:
            assert db.get(Action, 4).document_id == 1
            obligation = db.get(Obligation, action["obligation_id"])
            assert not obligation.completion_suggested
            assert obligation.authoritative_document_id == 99
        finally:
            db.close()

    def test_replacement_rejects_stale_version_and_same_document(
        self, client, seed_actions, mock_paperless
    ):
        response = client.post(
            "/api/queue/actions/1/replace-source", json={"document_id": 99, "version": 2}
        )
        assert response.status_code == 409
        mock_paperless.get_document.assert_not_awaited()
        response = client.post(
            "/api/queue/actions/1/replace-source", json={"document_id": 1, "version": 1}
        )
        assert response.status_code == 422

    def test_inaccessible_replacement_leaves_source_unchanged(
        self, client, seed_actions, mock_paperless
    ):
        import httpx

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        request = httpx.Request("GET", "http://paperless.test/api/documents/99/")
        mock_paperless.get_document.side_effect = httpx.HTTPStatusError(
            "No access",
            request=request,
            response=httpx.Response(403, request=request),
        )
        response = client.post(
            "/api/queue/actions/1/replace-source", json={"document_id": 99, "version": 1}
        )
        assert response.status_code == 403
        db = get_session()
        try:
            assert db.get(Action, 1).document_id == 1
            assert db.get(Action, 1).version == 1
        finally:
            db.close()

    def test_source_removal_dismisses_only_pending_actions_and_records_reason(
        self, client, seed_actions
    ):
        from doc_intelligence_hub.modules.action_queue.database import (
            Action,
            ActionLifecycleEvent,
            get_session,
        )

        db = get_session()
        try:
            db.get(Action, 3).document_id = 1
            for status in ("acknowledged", "snoozed", "dismissed"):
                db.add(
                    Action(
                        document_id=1,
                        document_title="Bill",
                        action_type="TASK",
                        title=status,
                        status=status,
                    )
                )
            db.commit()
        finally:
            db.close()
        response = client.post(
            "/api/queue/actions/bulk",
            json={
                "action": "dismiss",
                "action_ids": [1, 2, 3, 4, 5, 6],
                "source_removed_document_id": 1,
            },
        )
        assert response.status_code == 200, response.text
        assert response.json()["affected"] == 2
        db = get_session()
        try:
            assert [db.get(Action, id).status for id in range(1, 7)] == [
                "dismissed",
                "pending",
                "completed",
                "dismissed",
                "snoozed",
                "dismissed",
            ]
            events = db.query(ActionLifecycleEvent).all()
            assert {event.action_id for event in events} == {1, 4}
            assert all(
                event.details["reason"] == "Source document removed; work no longer needed."
                for event in events
            )
        finally:
            db.close()

    def test_source_removal_cannot_complete_actions(self, client, seed_actions):
        response = client.post(
            "/api/queue/actions/bulk",
            json={
                "action": "complete",
                "action_ids": [1],
                "source_removed_document_id": 1,
            },
        )
        assert response.status_code == 422


class TestQueueCheck:
    """Tests for GET /api/queue/check."""

    def test_check_returns_status(self, client, mock_paperless):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.api.routers.action_queue.OllamaAnalyzer"
        ) as mock_analyzer_cls:
            mock_analyzer = mock_analyzer_cls.return_value
            mock_analyzer.health_check = AsyncMock(return_value=True)
            mock_analyzer.base_url = "http://llm.test"
            mock_analyzer.model = "test-model"

            resp = client.get("/api/queue/check")
            assert resp.status_code == 200
            data = resp.json()
            assert data["module"] == "action-queue"
            assert "paperless" in data


class TestQueueStatus:
    """Tests for GET /api/queue/status."""

    def test_status_idle(self, client):
        resp = client.get("/api/queue/status")
        assert resp.status_code == 200
        data = resp.json()
        assert "status" in data
        assert "database" in data
        assert "progress" in data

    def test_status_database_counts(self, client, seed_actions):
        resp = client.get("/api/queue/status")
        assert resp.status_code == 200
        data = resp.json()
        assert data["database"]["pending"] == 2
        assert data["database"]["completed"] == 1


class TestQueueRunSettings:
    def test_run_uses_persisted_document_limit(self, client, mock_paperless):
        from unittest.mock import AsyncMock, patch

        settings_resp = client.put(
            "/api/queue/settings",
            json={"document_limit": 12},
        )
        assert settings_resp.status_code == 200

        mock_run = AsyncMock(return_value={"processed": 0})
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.run_pipeline",
            mock_run,
        ):
            resp = client.post("/api/queue/run", json={"dry_run": True})

        assert resp.status_code == 200
        body = resp.json()
        assert body["limit"] == 12
        assert body["started_at"].endswith("Z")
        assert body["finished_at"].endswith("Z")
        assert mock_run.await_args.kwargs["limit"] == 12

    def test_default_run_applies_configured_action_lookback(self, client, mock_paperless):
        from unittest.mock import AsyncMock, patch

        settings_resp = client.put(
            "/api/queue/settings",
            json={"lookback_days": 90},
        )
        assert settings_resp.status_code == 200

        mock_run = AsyncMock(return_value={"processed": 0})
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.run_pipeline",
            mock_run,
        ):
            response = client.post("/api/queue/run", json={"dry_run": True})

        assert response.status_code == 200
        assert (
            mock_run.await_args.kwargs["added_after"]
            == (date.today() - timedelta(days=90)).isoformat()
        )

    def test_all_documents_bypasses_persisted_saved_view(self, client, mock_paperless):
        from unittest.mock import AsyncMock, patch

        settings_resp = client.put(
            "/api/queue/settings",
            json={"scan_mode": "saved_view", "saved_view_id": 5},
        )
        assert settings_resp.status_code == 200

        mock_run = AsyncMock(return_value={"processed": 0})
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.run_pipeline",
            mock_run,
        ):
            resp = client.post(
                "/api/queue/run",
                json={"dry_run": False, "force": True, "all_documents": True},
            )

        assert resp.status_code == 200
        assert mock_run.await_args.kwargs["all_documents"] is True
        assert mock_run.await_args.kwargs["saved_view_id"] is None
        assert mock_run.await_args.kwargs["limit"] is None

    def test_all_documents_rejects_another_primary_source(self, client):
        resp = client.post(
            "/api/queue/run",
            json={"all_documents": True, "saved_view_id": 5},
        )

        assert resp.status_code == 422


class TestListActions:
    """Tests for GET /api/queue/actions."""

    def test_empty_actions(self, client):
        resp = client.get("/api/queue/actions")
        assert resp.status_code == 200
        data = resp.json()
        assert data["actions"] == []
        assert data["total"] == 0

    def test_list_actions_with_data(self, client, seed_actions):
        resp = client.get("/api/queue/actions")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 2
        assert len(data["actions"]) == 2

    def test_list_actions_filter_by_status(self, client, seed_actions):
        resp = client.get("/api/queue/actions?status=pending")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 1
        for action in data["actions"]:
            assert action["status"] == "pending"

    def test_list_actions_pagination(self, client, seed_actions):
        resp = client.get("/api/queue/actions?limit=1&offset=0")
        assert resp.status_code == 200
        data = resp.json()
        assert len(data["actions"]) == 1
        assert data["total"] == 2

    def test_list_actions_structure(self, client, seed_actions):
        resp = client.get("/api/queue/actions?limit=1")
        data = resp.json()
        action = data["actions"][0]
        assert "id" in action
        assert "document_id" in action
        assert "document_title" in action
        assert "action_type" in action
        assert "title" in action
        assert "status" in action
        assert "preview_url" in action

    def test_list_batches_siblings_and_history_without_changing_details(self, client, seed_actions):
        from unittest.mock import patch

        from sqlalchemy import event
        from sqlalchemy.orm import Session

        from doc_intelligence_hub.modules.action_queue.database import (
            Action,
            ActionLifecycleEvent,
            get_session,
        )

        db = get_session()
        db.add_all(
            [
                Action(
                    document_id=1,
                    document_title="Electric Bill",
                    action_type="SIGN",
                    title="Sign",
                    status="pending",
                    action_index=2,
                ),
                ActionLifecycleEvent(
                    action_id=1, event_type="created", action_version=1, actor="user"
                ),
                ActionLifecycleEvent(
                    action_id=1, event_type="updated", action_version=2, actor="user"
                ),
            ]
        )
        db.commit()
        engine = db.get_bind()
        db.close()
        history_queries = []

        def capture_history_queries(_conn, _cursor, statement, _parameters, _context, _many):
            if "FROM action_lifecycle_events" in statement:
                history_queries.append(statement)

        event.listen(engine, "before_cursor_execute", capture_history_queries)
        try:
            with patch(
                "doc_intelligence_hub.api.routers.action_queue.get_session",
                side_effect=lambda: Session(engine),
            ):
                response = client.get("/api/queue/actions?status=pending")
        finally:
            event.remove(engine, "before_cursor_execute", capture_history_queries)

        assert response.status_code == 200
        listed = response.json()["actions"]
        assert len(listed) == 2
        assert len(history_queries) == 1
        for action in listed:
            detail = client.get(f"/api/queue/actions/{action['id']}").json()
            for key in (
                "sibling_count",
                "sibling_action_ids",
                "action_position",
                "history",
                "linked_documents",
                "completion_suggestion",
                "payment_tag",
                "related_duplicate_evidence",
                "related_payment_evidence",
            ):
                assert action[key] == detail[key]
            assert action["sibling_count"] == 2
        assert [
            event["event_type"] for event in next(a for a in listed if a["id"] == 1)["history"]
        ] == [
            "created",
            "updated",
        ]

    def test_list_query_count_does_not_grow_with_page_size(self, client, seed_actions):
        from sqlalchemy import event
        from sqlalchemy.engine import Engine

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        statements: list[str] = []

        def capture(_conn, _cursor, statement, _parameters, _context, _many):
            statements.append(statement)

        def warm_page():
            client.get("/api/queue/actions?status=pending")  # one-time backfill
            event.listen(Engine, "before_cursor_execute", capture)
            try:
                statements.clear()
                listed = client.get("/api/queue/actions?status=pending").json()["actions"]
            finally:
                event.remove(Engine, "before_cursor_execute", capture)
            return len(listed), len(statements)

        small_size, small_queries = warm_page()
        db = get_session()
        db.add_all(
            Action(
                document_id=100 + index,
                document_title=f"Bill {index}",
                action_type="PAY",
                title="Pay",
                status="pending",
            )
            for index in range(20)
        )
        db.commit()
        db.close()
        large_size, large_queries = warm_page()

        assert large_size == small_size + 20
        assert large_queries == small_queries


class TestUpdateAction:
    """Tests for PATCH /api/queue/actions/{id}."""

    def test_confirm_saves_edits_without_completing_and_rejects_stale_version(self, client):
        from unittest.mock import patch

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        action = Action(
            document_id=987,
            document_title="Bill",
            action_type="PAY",
            title="Suggested payment",
            amount=40,
            status="pending",
            origin="analysis_proposal",
            action_confirmed=False,
            action_ready=False,
            review_state="needs_review",
            version=1,
        )
        db.add(action)
        db.commit()
        action_id = action.id
        db.close()
        with patch(
            "doc_intelligence_hub.api.arrival_payment_evidence.prepare_review_payment_checks",
            return_value=[],
        ):
            response = client.patch(
                f"/api/queue/actions/{action_id}",
                json={"version": 1, "confirm_action": True, "title": "Pay bill"},
            )
        assert response.status_code == 200, response.text
        assert response.json()["action_confirmed"] is True
        assert response.json()["title"] == "Pay bill"
        assert response.json()["status"] == "pending"
        assert response.json()["action_ready"] is True
        assert response.json()["version"] == 2
        stale = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"version": 1, "confirm_action": True, "status": "completed"},
        )
        assert stale.status_code == 409
        assert client.get(f"/api/queue/actions/{action_id}").json()["status"] == "pending"

    def test_confirm_requires_version_and_critical_payment_details(self, client):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        action = Action(
            document_id=988,
            document_title="Bill",
            action_type="PAY",
            title="Suggested payment",
            status="pending",
            origin="analysis_proposal",
            action_confirmed=False,
            action_ready=False,
            review_state="needs_review",
            version=1,
        )
        db.add(action)
        db.commit()
        action_id = action.id
        db.close()
        assert (
            client.patch(
                f"/api/queue/actions/{action_id}", json={"confirm_action": True}
            ).status_code
            == 422
        )
        response = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"version": 1, "confirm_action": True, "title": "Changed"},
        )
        assert response.status_code == 422
        current = client.get(f"/api/queue/actions/{action_id}").json()
        assert current["title"] == "Suggested payment"
        assert current["version"] == 1
        assert current["action_confirmed"] is False

    def test_confirm_and_complete_reports_review_resolution_failure(self, client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        action = Action(
            document_id=989,
            document_title="Bill",
            action_type="TASK",
            title="Suggested task",
            status="pending",
            origin="analysis_proposal",
            action_confirmed=False,
            action_ready=False,
            review_state="needs_review",
            review_item_id="review-989",
            version=1,
        )
        db.add(action)
        db.commit()
        action_id = action.id
        db.close()
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.project_action_metadata",
                new_callable=AsyncMock,
            ),
            patch(
                "doc_intelligence_hub.modules.triage.database.resolve_queue_item",
                return_value=False,
            ),
        ):
            response = client.patch(
                f"/api/queue/actions/{action_id}",
                json={"version": 1, "confirm_action": True, "status": "completed"},
            )
        assert response.status_code == 200, response.text
        assert response.json()["action_confirmed"] is True
        assert response.json()["status"] == "completed"
        assert "review item could not be found" in response.json()["confirmation_warning"]
        assert client.get(f"/api/queue/actions/{action_id}").json()["status"] == "completed"

    @pytest.mark.parametrize("failure", ["projection", "resolution"])
    def test_confirm_hides_internal_errors(self, client, failure):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        action = Action(
            document_id=990,
            document_title="Bill",
            action_type="TASK",
            title="Suggested task",
            status="pending",
            origin="analysis_proposal",
            action_confirmed=False,
            action_ready=False,
            review_state="needs_review",
            review_item_id="review-990",
            version=1,
        )
        db.add(action)
        db.commit()
        action_id = action.id
        db.close()
        secret = "internal traceback detail"
        with (
            patch("doc_intelligence_hub.api.routers.action_queue.logger.exception") as log_error,
            patch(
                "doc_intelligence_hub.api.routers.action_queue.project_action_metadata",
                new_callable=AsyncMock,
                side_effect=RuntimeError(secret) if failure == "projection" else None,
            ),
            patch(
                "doc_intelligence_hub.modules.triage.database.resolve_queue_item",
                side_effect=RuntimeError(secret) if failure == "resolution" else None,
            ),
        ):
            response = client.patch(
                f"/api/queue/actions/{action_id}",
                json={"version": 1, "confirm_action": True, "title": "Confirmed task"},
            )
        assert secret not in response.text
        if failure == "projection":
            assert response.status_code == 502, response.text
            assert "confirmation was not saved" in response.text
            assert client.get(f"/api/queue/actions/{action_id}").json()["action_confirmed"] is False
        else:
            assert response.status_code == 200, response.text
            assert "review item could not be resolved" in response.json()["confirmation_warning"]
            assert response.json()["action_confirmed"] is True
        log_error.assert_called_once()

    def test_complete_action(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        action_id = next(
            action["id"]
            for action in actions["actions"]
            if action["action_type"] not in {"FILE", "ARCHIVE"}
        )

        resp = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"status": "completed", "dry_run": True},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "completed"
        assert data["completed_at"] is not None

    def test_dismiss_action(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        action_id = actions["actions"][0]["id"]

        resp = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"status": "dismissed", "dry_run": True},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "dismissed"

    def test_reopen_action(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=completed").json()
        action_id = actions["actions"][0]["id"]

        resp = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"status": "pending", "dry_run": True},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "pending"
        assert data["completed_at"] is None
        assert data["history"][-1]["event_type"] == "completion_undone"
        assert data["history"][-1]["previous_status"] == "completed"
        assert data["history"][-1]["new_status"] == "pending"

    def test_update_action_not_found(self, client):
        resp = client.patch(
            "/api/queue/actions/99999",
            json={"status": "completed", "dry_run": True},
        )
        assert resp.status_code == 404

    def test_update_action_invalid_status(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        action_id = actions["actions"][0]["id"]

        resp = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"status": "invalid_status", "dry_run": True},
        )
        assert resp.status_code == 422

    def test_update_action_details(self, client, seed_actions):
        from unittest.mock import AsyncMock, patch

        actions = client.get("/api/queue/actions?status=pending").json()
        action = actions["actions"][0]
        action_id = action["id"]

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = client.patch(
                f"/api/queue/actions/{action_id}",
                json={
                    "version": action["version"],
                    "action_type": "task",
                    "title": "Call utility company",
                    "summary": "Confirm the latest balance",
                    "due_date": "2026-08-15",
                    "amount": 123.45,
                    "urgency": "HIGH",
                    "correspondent": "Utility Co",
                    "payee_or_owner": "Accounts Payable",
                    "reference": "INV-4821",
                },
            )
        assert resp.status_code == 200
        enricher.sync_document_amount.assert_not_awaited()
        data = resp.json()
        assert data["status"] == "pending"
        assert data["action_type"] == "TASK"
        assert data["title"] == "Call utility company"
        assert data["summary"] == "Confirm the latest balance"
        assert data["due_date"] == "2026-08-15"
        assert data["amount"] == 123.45
        assert data["urgency"] == "HIGH"
        assert data["correspondent"] == "Utility Co"
        assert data["payee_or_owner"] == "Accounts Payable"
        assert data["reference"] == "INV-4821"
        assert data["version"] == action["version"] + 1

    def test_update_action_allows_clearing_optional_fields(self, client, seed_actions):
        from unittest.mock import AsyncMock, patch

        actions = client.get("/api/queue/actions?status=pending").json()
        action = actions["actions"][0]
        action_id = action["id"]

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = client.patch(
                f"/api/queue/actions/{action_id}",
                json={
                    "version": action["version"],
                    "summary": None,
                    "due_date": None,
                    "amount": None,
                    "correspondent": None,
                },
            )
        assert resp.status_code == 200
        enricher.sync_document_amount.assert_not_awaited()
        data = resp.json()
        assert data["summary"] is None
        assert data["due_date"] is None
        assert data["amount"] is None
        assert data["correspondent"] is None

    def test_update_action_invalid_action_type(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        action_id = actions["actions"][0]["id"]

        resp = client.patch(
            f"/api/queue/actions/{action_id}",
            json={"action_type": "invalid"},
        )
        assert resp.status_code == 422


class TestActionFeedbackSync:
    def test_not_an_action_feedback_updates_paperless(self, client, seed_actions):
        from unittest.mock import AsyncMock, patch

        action = client.get("/api/queue/actions?status=pending").json()["actions"][0]
        action_id = action["id"]
        mock_enricher = AsyncMock()
        mock_enricher.sync_status = AsyncMock()

        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=mock_enricher,
        ):
            resp = client.post(
                f"/api/queue/actions/{action_id}/feedback",
                json={"feedback_type": "not_an_action", "reason": "Informational only"},
            )

        assert resp.status_code == 200
        assert resp.json()["action_status"] == "not_an_action"
        mock_enricher.sync_status.assert_awaited_once_with(action["document_id"], "not_an_action")


class TestBulkAction:
    """Tests for POST /api/queue/actions/bulk."""

    def test_bulk_complete(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        ids = [
            action["id"]
            for action in actions["actions"]
            if action["action_type"] not in {"FILE", "ARCHIVE"}
        ]
        assert len(ids) == 1

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "complete", "action_ids": ids},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["affected"] == 1
        assert data["action"] == "complete"

        # Verify the actionable queue is now empty.
        check = client.get("/api/queue/actions?status=pending").json()
        assert check["total"] == 0

    def test_bulk_complete_rejects_source_filing_action(self, client, seed_actions):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        actions = client.get("/api/queue/actions?status=pending").json()["actions"]
        action_id = actions[0]["id"]
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=action_id).one()
            action.action_type = "ARCHIVE"
            db.commit()
        finally:
            db.close()

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "complete", "action_ids": [action_id]},
        )

        assert resp.status_code == 409
        assert "source filing action" in resp.json()["error"]["message"]

    def test_bulk_dismiss(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        ids = [a["id"] for a in actions["actions"]]

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "dismiss", "action_ids": ids},
        )
        assert resp.status_code == 200
        assert resp.json()["affected"] == len(ids)

    def test_bulk_snooze_requires_and_persists_reminder_time(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        ids = [a["id"] for a in actions["actions"]]

        missing_time = client.post(
            "/api/queue/actions/bulk",
            json={"action": "snooze", "action_ids": ids},
        )
        assert missing_time.status_code == 422

        snoozed_until = "2099-08-18T09:00:00"
        resp = client.post(
            "/api/queue/actions/bulk",
            json={
                "action": "snooze",
                "action_ids": ids,
                "snoozed_until": snoozed_until,
            },
        )
        assert resp.status_code == 200
        assert resp.json()["affected"] == len(ids)

        snoozed = client.get("/api/queue/actions?status=snoozed").json()
        assert snoozed["total"] == len(ids)
        assert {action["snoozed_until"] for action in snoozed["actions"]} == {snoozed_until}

    def test_bulk_no_action_needed_records_feedback(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=pending").json()
        ids = [a["id"] for a in actions["actions"]]

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "not_an_action", "action_ids": ids},
        )
        assert resp.status_code == 200
        assert resp.json()["affected"] == len(ids)

        no_action = client.get(
            "/api/queue/actions?status=not_an_action&include_not_ready=true"
        ).json()
        assert no_action["total"] == len(ids)
        for action_id in ids:
            feedback = client.get(f"/api/queue/actions/{action_id}/feedback").json()
            assert feedback["feedback"][0]["feedback_type"] == "not_an_action"

    def test_bulk_reopen(self, client, seed_actions):
        actions = client.get("/api/queue/actions?status=completed").json()
        ids = [a["id"] for a in actions["actions"]]

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "reopen", "action_ids": ids},
        )
        assert resp.status_code == 200
        assert resp.json()["affected"] == 1

    def test_bulk_skips_already_in_target_status(self, client, seed_actions):
        """Items already in the target status should not be counted as affected."""
        actions = client.get("/api/queue/actions?status=completed").json()
        completed_id = actions["actions"][0]["id"]

        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "complete", "action_ids": [completed_id]},
        )
        assert resp.status_code == 200
        assert resp.json()["affected"] == 0

    def test_bulk_retries_unsynced_target_status(self, client, seed_actions):
        from unittest.mock import AsyncMock, patch

        action = client.get("/api/queue/actions?status=completed").json()["actions"][0]
        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = client.post(
                "/api/queue/actions/bulk",
                json={"action": "complete", "action_ids": [action["id"]]},
            )

        assert resp.status_code == 200
        assert resp.json()["affected"] == 0
        enricher.sync_status.assert_awaited_once_with(action["document_id"], "completed")

    def test_bulk_invalid_action(self, client, seed_actions):
        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "invalid", "action_ids": [1]},
        )
        assert resp.status_code == 422

    def test_bulk_empty_ids(self, client):
        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "complete", "action_ids": []},
        )
        assert resp.status_code == 422

    def test_bulk_nonexistent_ids(self, client):
        resp = client.post(
            "/api/queue/actions/bulk",
            json={"action": "complete", "action_ids": [99999]},
        )
        assert resp.status_code == 404


class TestFeedback:
    def test_no_action_feedback_syncs_paperless_disposition(self, client, seed_actions):
        from unittest.mock import AsyncMock, patch

        action = client.get("/api/queue/actions?status=pending&limit=1").json()["actions"][0]
        enricher = AsyncMock()

        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = client.post(
                f"/api/queue/actions/{action['id']}/feedback",
                json={"feedback_type": "not_an_action"},
            )

        assert resp.status_code == 200
        enricher.sync_status.assert_awaited_once_with(action["document_id"], "not_an_action")


class TestBackfill:
    """Tests for POST /api/queue/actions/backfill."""

    def test_backfill_dry_run(self, client, seed_actions):
        """Dry run returns list of unsynced actions without modifying Paperless."""
        resp = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["dry_run"] is True
        assert "would_sync" in data
        # All seed actions have last_synced_status=None, so all should be candidates
        assert data["would_sync"] == 3
        assert len(data["actions"]) == 3

    def test_backfill_dry_run_with_status_filter(self, client, seed_actions):
        """Status filter limits candidates to only that status."""
        resp = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True, "status_filter": "pending"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["would_sync"] == 2
        for action in data["actions"]:
            assert action["status"] == "pending"

    def test_backfill_dry_run_with_limit(self, client, seed_actions):
        """Limit caps the number of candidates."""
        resp = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True, "limit": 1},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["would_sync"] == 1

    def test_backfill_live_run(self, client, seed_actions):
        """Live backfill writes to Paperless and updates last_synced_status."""
        from unittest.mock import AsyncMock, patch

        mock_enricher = AsyncMock()
        mock_enricher.ensure_custom_fields_exist = AsyncMock()
        mock_enricher.enrich_document = AsyncMock()
        mock_enricher.sync_status = AsyncMock()

        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=mock_enricher,
        ):
            resp = client.post(
                "/api/queue/actions/backfill",
                json={"dry_run": False},
            )
            assert resp.status_code == 200
            data = resp.json()
            assert data["dry_run"] is False
            assert data["synced"] == 3
            assert data["failed"] == 0

        # Verify that running dry_run again shows 0 candidates (all now synced)
        resp2 = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True},
        )
        assert resp2.json()["would_sync"] == 0

    def test_backfill_rejects_when_writes_disabled(self, client, seed_actions):
        """Should return 400 when write_to_paperless is disabled and not dry_run."""
        client.app.state.hub_settings.write_to_paperless = False
        try:
            resp = client.post(
                "/api/queue/actions/backfill",
                json={"dry_run": False},
            )
            assert resp.status_code == 400
            assert "write_to_paperless" in resp.json()["error"]["message"]
        finally:
            client.app.state.hub_settings.write_to_paperless = True

    def test_backfill_includes_actions_with_unsynced_status(self, client, seed_actions):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        try:
            actions = db.query(Action).all()
            for action in actions:
                action.last_synced_status = action.status
            target = actions[0]
            target.status = "not_an_action"
            db.commit()
        finally:
            db.close()

        resp = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True},
        )

        assert resp.status_code == 200
        assert resp.json()["would_sync"] == 1

    def test_forced_backfill_includes_already_synced_actions(self, client, seed_actions):
        from doc_intelligence_hub.modules.action_queue.database import Action, get_session

        db = get_session()
        try:
            for action in db.query(Action).all():
                action.last_synced_status = action.status
            db.commit()
        finally:
            db.close()

        resp = client.post(
            "/api/queue/actions/backfill",
            json={"dry_run": True, "force": True},
        )

        assert resp.status_code == 200
        assert resp.json()["would_sync"] == 3


class TestQueueSettings:
    """Tests for GET/PUT /api/queue/settings."""

    def test_get_default_settings(self, client, mock_paperless):
        resp = client.get("/api/queue/settings")
        assert resp.status_code == 200
        data = resp.json()
        assert data["scan_mode"] == "tags"
        assert "monitor_tags" in data
        assert isinstance(data["monitor_tags"], list)
        assert data["confidence_threshold"] >= 1
        assert data["remove_source_tag_on_resolve"] is True
        assert data["lookback_days"] == 548

    def test_update_settings_tags(self, client, mock_paperless):
        resp = client.put(
            "/api/queue/settings",
            json={"monitor_tags": ["Bills", "Medical"]},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert "monitor_tags" in data["changed"]
        assert data["settings"]["monitor_tags"] == ["Bills", "Medical"]

    def test_update_settings_scan_mode(self, client, mock_paperless):
        resp = client.put(
            "/api/queue/settings",
            json={"scan_mode": "saved_view", "saved_view_id": 5},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["settings"]["scan_mode"] == "saved_view"
        assert data["settings"]["saved_view_id"] == 5

    def test_update_settings_lookback(self, client, mock_paperless):
        response = client.put(
            "/api/queue/settings",
            json={"lookback_days": 365},
        )

        assert response.status_code == 200
        assert response.json()["settings"]["lookback_days"] == 365

    def test_update_settings_clear_saved_view(self, client, mock_paperless):
        # Set a saved view first
        client.put("/api/queue/settings", json={"saved_view_id": 5})
        # Clear it by sending 0
        resp = client.put("/api/queue/settings", json={"saved_view_id": 0})
        assert resp.status_code == 200
        assert resp.json()["settings"]["saved_view_id"] is None

    def test_update_settings_clear_document_limit_with_null(self, client, mock_paperless):
        client.put("/api/queue/settings", json={"document_limit": 25})

        resp = client.put("/api/queue/settings", json={"document_limit": None})

        assert resp.status_code == 200
        assert resp.json()["settings"]["document_limit"] is None

    def test_update_settings_invalid_scan_mode(self, client, mock_paperless):
        resp = client.put(
            "/api/queue/settings",
            json={"scan_mode": "invalid"},
        )
        assert resp.status_code == 422

    def test_tag_scan_mode_requires_at_least_one_tag(self, client, mock_paperless):
        resp = client.put(
            "/api/queue/settings",
            json={"scan_mode": "tags", "monitor_tags": []},
        )
        assert resp.status_code == 422

    def test_settings_are_reloaded_from_database(self, client, mock_paperless):
        from doc_intelligence_hub.modules.action_queue.config import settings

        resp = client.put(
            "/api/queue/settings",
            json={
                "monitor_tags": ["Bills"],
                "remove_source_tag_on_resolve": False,
            },
        )
        assert resp.status_code == 200

        settings.tags_to_monitor = "Temporary"
        settings.remove_source_tag_on_resolve = True

        persisted = client.get("/api/queue/settings").json()
        assert persisted["monitor_tags"] == ["Bills"]
        assert persisted["remove_source_tag_on_resolve"] is False
        assert settings.monitor_tags == ["Bills"]
        assert settings.remove_source_tag_on_resolve is False

    def test_update_remove_source_tag_setting(self, client, mock_paperless):
        resp = client.put(
            "/api/queue/settings",
            json={"remove_source_tag_on_resolve": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert "remove_source_tag_on_resolve" in data["changed"]
        assert data["settings"]["remove_source_tag_on_resolve"] is False


class TestQueueMetadata:
    """Tests for GET /api/queue/metadata/* endpoints."""

    def test_list_tags(self, client, mock_paperless):
        resp = client.get("/api/queue/metadata/tags")
        assert resp.status_code == 200
        data = resp.json()
        assert "tags" in data
        assert len(data["tags"]) == 2
        assert data["tags"][0]["name"] == "Inbox"
        assert data["tags"][0]["colour"] == "#1f6feb"

    def test_list_saved_views(self, client, mock_paperless):
        resp = client.get("/api/queue/metadata/saved-views")
        assert resp.status_code == 200
        data = resp.json()
        assert "saved_views" in data
        assert len(data["saved_views"]) == 2

    def test_list_correspondents(self, client, mock_paperless):
        resp = client.get("/api/queue/metadata/correspondents")
        assert resp.status_code == 200
        data = resp.json()
        assert "correspondents" in data
        assert len(data["correspondents"]) == 2

    def test_list_correspondents_prioritizes_document_suggestions(self, client, mock_paperless):
        resp = client.get("/api/queue/metadata/correspondents?document_id=42")

        assert resp.status_code == 200
        assert resp.json()["correspondents"] == [
            {"id": 2, "name": "Aetna", "suggested": True},
            {"id": 1, "name": "UnitedHealth", "suggested": False},
        ]
        mock_paperless.get_document_suggestions.assert_awaited_once_with(42)

    def test_list_document_types(self, client, mock_paperless):
        resp = client.get("/api/queue/metadata/document-types")
        assert resp.status_code == 200
        data = resp.json()
        assert "document_types" in data
        assert len(data["document_types"]) == 3
