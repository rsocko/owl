"""Tests for admin endpoints (/api/admin/*)."""

from __future__ import annotations

from fastapi.testclient import TestClient

from doc_intelligence_hub.api.app import create_app


class TestGetWeights:
    """Tests for GET /api/admin/weights."""

    def test_default_weights(self, client):
        resp = client.get("/api/admin/weights")
        assert resp.status_code == 200
        data = resp.json()
        assert data["date"] == 0.30
        assert data["provider"] == 0.25
        assert data["patient"] == 0.20
        assert data["amount"] == 0.15
        assert data["procedures"] == 0.10
        assert abs(sum(data.values()) - 1.0) < 0.01


class TestUpdateWeights:
    """Tests for PUT /api/admin/weights."""

    def test_update_weights(self, client):
        new_weights = {
            "date": 0.25,
            "provider": 0.25,
            "patient": 0.25,
            "amount": 0.15,
            "procedures": 0.10,
        }
        resp = client.put("/api/admin/weights", json=new_weights)
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["weights"]["date"] == 0.25

        # Verify persistence within session
        resp2 = client.get("/api/admin/weights")
        assert resp2.json()["date"] == 0.25

    def test_weights_must_sum_to_one(self, client):
        bad_weights = {
            "date": 0.50,
            "provider": 0.50,
            "patient": 0.50,
            "amount": 0.50,
            "procedures": 0.50,
        }
        resp = client.put("/api/admin/weights", json=bad_weights)
        assert resp.status_code == 422


class TestGetSchedules:
    """Tests for GET /api/admin/schedules."""

    def test_default_schedules(self, client):
        resp = client.get("/api/admin/schedules")
        assert resp.status_code == 200
        data = resp.json()
        assert "action_queue" in data
        assert "eob_matching" in data
        assert data["action_queue"]["enabled"] is True
        assert "cron" in data["action_queue"]


class TestUpdateSchedules:
    """Tests for PUT /api/admin/schedules."""

    def test_enable_payment_evidence_refresh(self, client):
        assert (
            client.get("/api/admin/schedules").json()["payment_evidence_refresh"]["enabled"]
            is False
        )
        response = client.put(
            "/api/admin/schedules",
            json={"payment_evidence_refresh": {"cron": "*/30 * * * *", "enabled": True}},
        )
        schedule = response.json()["schedules"]["payment_evidence_refresh"]
        assert response.status_code == 200
        assert schedule["enabled"] is True
        assert schedule["body"] == {"limit": 5}

    def test_payment_schedule_survives_restart_and_can_be_disabled(self, client, app):
        response = client.put(
            "/api/admin/schedules",
            json={"payment_evidence_refresh": {"cron": "15 * * * *", "enabled": True, "limit": 3}},
        )
        assert response.status_code == 200

        with TestClient(
            create_app(app.state.hub_settings), raise_server_exceptions=False
        ) as restarted:
            saved = restarted.get("/api/admin/schedules").json()["payment_evidence_refresh"]
            assert (saved["enabled"], saved["cron"], saved["limit"]) == (True, "15 * * * *", 3)
            assert (
                restarted.put(
                    "/api/admin/schedules",
                    json={"payment_evidence_refresh": {"enabled": False}},
                ).status_code
                == 200
            )

        with TestClient(
            create_app(app.state.hub_settings), raise_server_exceptions=False
        ) as restarted:
            saved = restarted.get("/api/admin/schedules").json()["payment_evidence_refresh"]
            assert (saved["enabled"], saved["cron"], saved["limit"]) == (False, "15 * * * *", 3)

    def test_relationship_prefetch_schedule_survives_restart(self, client, app):
        response = client.put(
            "/api/admin/schedules",
            json={
                "relationship_suggestion_prefetch": {
                    "cron": "10 * * * *",
                    "enabled": False,
                    "limit": 2,
                }
            },
        )
        assert response.status_code == 200
        with TestClient(
            create_app(app.state.hub_settings), raise_server_exceptions=False
        ) as restarted:
            saved = restarted.get("/api/admin/schedules").json()["relationship_suggestion_prefetch"]
            assert (saved["enabled"], saved["cron"], saved["limit"]) == (False, "10 * * * *", 2)

    def test_payment_schedule_rejects_invalid_values_without_saving(self, client):
        for update in ({"cron": "99 * * * *"}, {"limit": 6}):
            response = client.put("/api/admin/schedules", json={"payment_evidence_refresh": update})
            assert response.status_code == 422
        assert not client.get("/api/admin/schedules").json()["payment_evidence_refresh"]["enabled"]

    def test_payment_schedule_save_failure_is_not_reported_as_success(self, client, monkeypatch):
        def fail(_config):
            raise OSError("database unavailable")

        monkeypatch.setattr(
            "doc_intelligence_hub.api.routers.admin.save_payment_evidence_schedule", fail
        )
        response = client.put(
            "/api/admin/schedules", json={"payment_evidence_refresh": {"enabled": True}}
        )
        assert response.status_code == 500
        assert not client.get("/api/admin/schedules").json()["payment_evidence_refresh"]["enabled"]

    def test_update_schedules(self, client):
        update = {
            "action_queue": {
                "cron": "0 */4 * * *",
                "limit": 100,
                "enabled": False,
            },
        }
        resp = client.put("/api/admin/schedules", json=update)
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "ok"
        assert data["schedules"]["action_queue"]["cron"] == "0 */4 * * *"
        assert data["schedules"]["action_queue"]["enabled"] is False

        # eob_matching should retain defaults
        assert data["schedules"]["eob_matching"]["enabled"] is True

    def test_update_partial(self, client):
        """Updating only one schedule preserves the other."""
        resp = client.put(
            "/api/admin/schedules",
            json={"eob_matching": {"cron": "0 3 * * *", "limit": 100, "enabled": True}},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["schedules"]["eob_matching"]["cron"] == "0 3 * * *"
        assert "action_queue" in data["schedules"]
