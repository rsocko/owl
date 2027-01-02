"""Tests for the action queue API router — preview_url and serialization."""

import json
from datetime import date, datetime

import httpx
import pytest
from fastapi.testclient import TestClient

from doc_intelligence_hub.api.app import HubSettings, create_app
from doc_intelligence_hub.modules.action_queue.config import settings as aq_settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    ObligationPaymentEdge,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.triage import database as triage_database


@pytest.fixture()
def client(tmp_path):
    """Create a test client with temp-file database and patched settings."""
    db_path = tmp_path / "test_actions.db"
    triage_db_path = tmp_path / "test_triage.db"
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
    """Client with pre-seeded action rows."""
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
                urgency="HIGH",
                confidence=85,
                status="pending",
                correspondent="Power Co",
                recommended_cta=json.dumps(
                    {
                        "id": "pay-online",
                        "label": "Pay online",
                        "url": "https://billing.example/pay",
                    }
                ),
                extracted_data={
                    "payment_url": "https://billing.example/pay",
                    "reference_number": "INV-42",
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
        db.add(
            Action(
                id=2,
                document_id=99,
                document_title="Insurance EOB",
                action_type="FILE",
                title="File insurance EOB",
                summary="EOB for dental visit",
                urgency="LOW",
                confidence=70,
                status="completed",
                correspondent="Blue Shield",
                completed_at=datetime(2026, 1, 20, 10, 0, 0),
            )
        )
        db.commit()
    finally:
        db.close()

    return client


def _add_second_payable() -> None:
    db = get_session()
    try:
        db.add(
            Action(
                id=3,
                document_id=43,
                document_title="Water bill",
                action_type="PAY",
                title="Pay water bill",
                status="pending",
            )
        )
        db.commit()
    finally:
        db.close()


def test_item_amount_edit_is_local_and_does_not_change_sibling_or_statement(client, monkeypatch):
    monkeypatch.setattr(client.app.state.hub_settings, "write_to_paperless", False)
    db = get_session()
    try:
        db.add_all(
            [
                Action(
                    id=index,
                    document_id=42,
                    document_title="Synthetic loans",
                    action_type="PAY",
                    title=f"Pay TEST-{index}",
                    item_type="loan",
                    item_identifier=f"TEST-{index}",
                    currency="USD",
                    amount=amount,
                    document_amount=300,
                    status="pending",
                )
                for index, amount in ((1, 120), (2, 180))
            ]
        )
        db.commit()
    finally:
        db.close()
    response = client.patch("/api/queue/actions/1", json={"amount": 125, "paid_date": "2026-12-09"})
    assert response.status_code == 200, response.text
    assert response.json()["amount"] == 125
    assert response.json()["item_identifier"] == "TEST-1"
    assert response.json()["paid_date"] == "2026-12-09"
    feedback = client.post(
        "/api/queue/actions/1/feedback",
        json={"feedback_type": "wrong_amount", "corrected_amount": 126},
    )
    assert feedback.status_code == 200, feedback.text
    merge = client.post(
        "/api/queue/actions/1/merge",
        json={"absorbed_action_ids": [2]},
    )
    assert merge.status_code == 409, merge.text
    db = get_session()
    try:
        assert db.get(Action, 1).document_amount == 300
        assert db.get(Action, 1).amount == 126
        assert db.get(Action, 2).amount == 180
        assert db.get(Action, 2).paid_date is None
        assert db.get(Action, 1).status == "pending"
    finally:
        db.close()


def test_paperless_amount_refresh_does_not_replace_item_amount():
    from doc_intelligence_hub.api.routers.action_queue import _replace_action_metadata
    from doc_intelligence_hub.core.paperless import resolve_metadata_schema

    schema = resolve_metadata_schema(
        [
            {"id": 20, "name": "Document Amount", "data_type": "float"},
            {"id": 21, "name": "Document Due Date", "data_type": "date"},
        ]
    )
    action = Action(
        document_id=42,
        document_title="Synthetic statement",
        action_type="PAY",
        title="Pay TEST-A",
        item_type="loan",
        item_identifier="TEST-A",
        amount=120,
        due_date=date(2026, 12, 10),
        paid_date=date(2026, 12, 9),
        document_amount=300,
    )
    _replace_action_metadata(
        action,
        {
            "id": 42,
            "custom_fields": [
                {"field": 20, "value": 350},
                {"field": 21, "value": "2026-12-31"},
            ],
        },
        {},
        {},
        {},
        schema,
    )
    assert action.amount == 120
    assert action.document_amount == 350
    assert action.due_date == date(2026, 12, 10)
    assert action.paid_date == date(2026, 12, 9)


class TestListActions:
    def test_metadata_schema_checks_and_creates_service_date_end(self, client):
        from unittest.mock import AsyncMock, MagicMock, patch

        from doc_intelligence_hub.core.paperless import (
            MetadataFieldKey,
            get_metadata_field_spec,
            provisioned_metadata_field_keys,
        )

        end_key = MetadataFieldKey.DATE_OF_SERVICE_END
        definitions = []
        for index, key in enumerate(provisioned_metadata_field_keys(), start=1):
            if key == end_key:
                continue
            definition = {"id": index, **get_metadata_field_spec(key).create_definition()}
            if definition["data_type"] == "select":
                definition["extra_data"]["select_options"] = [
                    {"id": option_id, **option}
                    for option_id, option in enumerate(
                        definition["extra_data"]["select_options"], start=1
                    )
                ]
            definitions.append(definition)

        async def create_field(definition):
            created = {"id": 1000, **definition}
            definitions.append(created)
            return created

        paperless = MagicMock()
        paperless.list_custom_fields = AsyncMock(side_effect=lambda: definitions)
        paperless.create_custom_field = AsyncMock(side_effect=create_field)
        paperless.update_custom_field = AsyncMock()
        paperless.aclose = AsyncMock()
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            checked = client.get("/api/queue/metadata/schema")
            assert checked.status_code == 200
            assert checked.json()["status"] == "missing"
            assert checked.json()["can_setup"] is True
            end_field = next(
                field for field in checked.json()["fields"] if field["key"] == end_key.value
            )
            assert (end_field["name"], end_field["type"], end_field["status"]) == (
                "Date of Service End",
                "date",
                "missing",
            )

            setup = client.post("/api/queue/metadata/schema/setup")
            assert setup.status_code == 200
            assert setup.json()["status"] == "ready"
            assert (
                next(field for field in setup.json()["fields"] if field["key"] == end_key.value)[
                    "status"
                ]
                == "ready"
            )
            paperless.create_custom_field.assert_awaited_once_with(
                {"name": "Date of Service End", "data_type": "date"}
            )
            paperless.update_custom_field.assert_not_awaited()

            assert client.post("/api/queue/metadata/schema/setup").json()["status"] == "ready"
            paperless.create_custom_field.assert_awaited_once()

    def test_metadata_schema_readiness_reports_all_missing_active_fields(self, client):
        from unittest.mock import AsyncMock, MagicMock, patch

        from doc_intelligence_hub.core.paperless import (
            provisioned_metadata_field_keys,
            resolve_metadata_schema,
        )

        paperless = MagicMock()
        paperless.aclose = AsyncMock()
        resolver = MagicMock()
        resolver.resolve = AsyncMock(
            return_value=resolve_metadata_schema(
                [],
                provisioned_metadata_field_keys(),
            )
        )
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
                return_value=paperless,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue.PaperlessMetadataResolver",
                return_value=resolver,
            ),
        ):
            response = client.get("/api/queue/metadata/schema")

        assert response.status_code == 200
        assert response.json()["status"] == "missing"
        assert response.json()["category"] == "paperless_schema_setup_required"
        assert response.json()["can_setup"] is True
        assert response.json()["ready_count"] == 0
        assert response.json()["total_count"] == len(provisioned_metadata_field_keys())
        assert {field["name"] for field in response.json()["fields"]} >= {
            "Patient Name",
            "Action Status",
            "Related Documents",
        }
        assert not {"Obligation ID", "Obligation Role", "Relationship Summary"} & {
            field["name"] for field in response.json()["fields"]
        }
        paperless.aclose.assert_awaited_once()

    def test_metadata_schema_setup_provisions_every_active_field(self, client):
        from unittest.mock import AsyncMock, MagicMock, patch

        from doc_intelligence_hub.core.paperless import (
            MetadataDiagnosticCode,
            provisioned_metadata_field_keys,
        )

        paperless = MagicMock()
        paperless.aclose = AsyncMock()
        missing_schema = MagicMock()
        missing_schema.diagnostics = []
        missing_schema.field.return_value = MagicMock(
            is_compatible=False,
            diagnostics=[MagicMock(code=MetadataDiagnosticCode.MISSING_FIELD)],
        )
        ready_schema = MagicMock()
        ready_schema.diagnostics = []
        ready_schema.field.return_value = MagicMock(is_compatible=True, diagnostics=[])
        resolver = MagicMock()
        resolver.resolve = AsyncMock(return_value=missing_schema)
        resolver.ensure = AsyncMock(return_value=ready_schema)
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
                return_value=paperless,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue.PaperlessMetadataResolver",
                return_value=resolver,
            ),
        ):
            response = client.post("/api/queue/metadata/schema/setup")

        assert response.status_code == 200
        assert response.json()["status"] == "ready"
        assert len(response.json()["fields"]) == len(provisioned_metadata_field_keys())
        assert response.json()["requeued_relationships"] == 0
        assert tuple(resolver.ensure.await_args.args[0]) == provisioned_metadata_field_keys()

    def test_metadata_setup_requeues_relationships_for_new_related_field(self, client):
        from unittest.mock import AsyncMock, MagicMock, patch

        from doc_intelligence_hub.core.paperless import MetadataDiagnosticCode

        paperless = MagicMock()
        paperless.aclose = AsyncMock()
        missing = MagicMock()
        missing.diagnostics = []
        missing.field.return_value = MagicMock(
            canonical_id=None,
            is_compatible=False,
            diagnostics=[MagicMock(code=MetadataDiagnosticCode.MISSING_FIELD)],
        )
        ready = MagicMock()
        ready.diagnostics = []
        ready.field.return_value = MagicMock(canonical_id=101, is_compatible=True, diagnostics=[])
        resolver = MagicMock()
        resolver.resolve = AsyncMock(return_value=missing)
        resolver.ensure = AsyncMock(return_value=ready)
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
                return_value=paperless,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue.PaperlessMetadataResolver",
                return_value=resolver,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue.requeue_active_relationship_projections",
                return_value=3,
            ) as requeue,
        ):
            response = client.post("/api/queue/metadata/schema/setup")

        assert response.status_code == 200
        assert response.json()["requeued_relationships"] == 3
        requeue.assert_called_once_with()

    def test_list_actions_returns_preview_url(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total"] == 1

        action = data["actions"][0]
        assert "preview_url" in action
        doc_id = action["document_id"]
        assert action["preview_url"] == f"http://paperless.test/documents/{doc_id}/details"

    def test_all_actions_have_preview_url(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions")
        for action in resp.json()["actions"]:
            assert action["preview_url"] is not None
            assert "/documents/" in action["preview_url"]
            assert action["preview_url"].endswith("/details")

    def test_list_actions_with_status_filter(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions?status=pending")
        data = resp.json()
        assert data["total"] == 1
        assert data["actions"][0]["status"] == "pending"
        assert data["actions"][0]["preview_url"] is not None

    def test_list_actions_filters_search_and_action_type_before_pagination(self, seeded_client):
        search = seeded_client.get("/api/queue/actions?search=blue%20shield&limit=1").json()
        assert search["total"] == 0
        assert search["actions"] == []

        action_type = seeded_client.get(
            "/api/queue/actions?action_type=file_archive&limit=1"
        ).json()
        assert action_type["total"] == 1
        assert action_type["actions"][0]["action_type"] == "FILE"

        no_match = seeded_client.get(
            "/api/queue/actions?status=pending&action_type=file_archive&search=electric"
        ).json()
        assert no_match["total"] == 0
        assert no_match["actions"] == []

    def test_list_actions_rejects_unbounded_page_sizes(self, seeded_client):
        response = seeded_client.get("/api/queue/actions?limit=201")
        assert response.status_code == 422

    def test_terminal_actions_are_paginated_by_latest_lifecycle_change(self, seeded_client):
        db = get_session()
        try:
            db.add(
                Action(
                    id=3,
                    document_id=100,
                    document_title="Recently completed older document",
                    action_type="TASK",
                    title="Recent completion",
                    status="completed",
                    created_at=datetime(2025, 1, 1, 10, 0, 0),
                    updated_at=datetime(2026, 7, 1, 10, 0, 0),
                    completed_at=datetime(2026, 7, 1, 10, 0, 0),
                )
            )
            db.commit()
        finally:
            db.close()

        data = seeded_client.get("/api/queue/actions?status=completed&limit=1").json()

        assert data["total"] == 1
        assert data["actions"][0]["id"] == 3

    def test_list_actions_empty(self, client):
        resp = client.get("/api/queue/actions")
        data = resp.json()
        assert data["total"] == 0
        assert data["actions"] == []

    def test_suggests_and_manually_links_related_pay_action(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            db.add(
                Action(
                    id=3,
                    document_id=43,
                    document_title="Second water billing copy",
                    action_type="PAY",
                    title="Pay electric bill",
                    amount=125.50,
                    urgency="HIGH",
                    confidence=85,
                    status="pending",
                    correspondent="Power Co",
                    extracted_data={"account_identifier": "0513"},
                )
            )
            original = db.query(Action).filter_by(id=1).one()
            original.extracted_data = {
                **(original.extracted_data or {}),
                "account_identifier": "0513",
            }
            db.commit()
        finally:
            db.close()

        candidates = seeded_client.get("/api/queue/actions/1/link-candidates").json()
        assert candidates["candidates"][0]["action"]["id"] == 3

        synchronized: list[tuple[int, str]] = []

        async def capture_sync(_db, action, status, **_kwargs):
            synchronized.append((action.id, status))

        sync_status = AsyncMock(side_effect=capture_sync)
        projection = AsyncMock(
            return_value={
                "synced": True,
                "attempted": 2,
                "succeeded": 2,
                "failed": 0,
                "documents": [42, 43],
                "errors": [],
                "error": None,
            }
        )
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.sync_action_status",
                sync_status,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
                projection,
            ),
        ):
            linked = seeded_client.post(
                "/api/queue/actions/1/link",
                json={"related_action_id": 3},
            )
        assert linked.status_code == 200
        assert linked.json()["linked_document_count"] == 2
        assert linked.json()["obligation_projection"]["synced"] is True
        assert synchronized == [(3, "pending")]
        ready = seeded_client.get("/api/queue/actions?status=pending").json()
        assert [action["id"] for action in ready["actions"]] == [1]

    def test_searches_and_links_receipt_without_an_action(self, seeded_client):
        from unittest.mock import AsyncMock, MagicMock, patch

        paperless = MagicMock()
        paperless.list_documents = AsyncMock(
            return_value=[
                {
                    "id": 77,
                    "title": "Power Co payment receipt",
                    "document_type_name": "Receipt",
                    "correspondent": 12,
                    "document_type": 4,
                    "created": "2026-02-10",
                    "custom_fields": [
                        {"field": 20, "value": 125.50},
                        {"field": 21, "value": "2026-02-15"},
                    ],
                }
            ]
        )
        paperless.fetch_all_metadata = AsyncMock(
            return_value=({12: "Power Co"}, {}, {4: "Receipt"})
        )
        paperless.list_custom_fields = AsyncMock(
            return_value=[
                {"id": 20, "name": "Document Amount", "data_type": "float"},
                {"id": 21, "name": "Document Due Date", "data_type": "date"},
            ]
        )
        paperless.get_document = AsyncMock(
            return_value={
                "id": 77,
                "title": "Power Co payment receipt",
                "document_type_name": "Receipt",
                "correspondent_name": "Power Co",
                "created": "2026-02-10",
                "content": "Payment received for invoice INV-42. Total $125.50.",
                "custom_fields": [{"field": 20, "value": 125.50}],
            }
        )

        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
                return_value=paperless,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
                new=AsyncMock(
                    return_value={
                        "synced": True,
                        "attempted": 2,
                        "succeeded": 2,
                        "failed": 0,
                        "documents": [42, 77],
                        "errors": [],
                        "error": None,
                    }
                ),
            ),
        ):
            candidates = seeded_client.get(
                "/api/queue/actions/1/link-candidates?q=payment%20receipt"
            ).json()
            linked = seeded_client.post(
                "/api/queue/actions/1/link",
                json={"related_document_id": 77},
            )

        assert candidates["candidates"][-1]["kind"] == "document"
        assert candidates["candidates"][-1]["document"]["id"] == 77
        assert candidates["candidates"][-1]["document"]["correspondent"] == "Power Co"
        assert candidates["candidates"][-1]["document"]["document_type"] == "Receipt"
        assert candidates["candidates"][-1]["document"]["amount"] == 125.5
        assert candidates["candidates"][-1]["document"]["due_date"] == "2026-02-15"
        assert candidates["candidates"][-1]["document"]["thumbnail_url"].endswith("/77/thumb")
        assert candidates["candidates"][-1]["document"]["paperless_url"].endswith(
            "/documents/77/details"
        )
        assert linked.status_code == 200
        assert linked.json()["linked_document_count"] == 2
        assert linked.json()["completion_suggestion"]["receipt_document_id"] == 77
        receipt = next(
            document
            for document in linked.json()["linked_documents"]
            if document["document_id"] == 77
        )
        assert receipt["document_type"] == "Receipt"
        assert receipt["correspondent"] == "Power Co"
        assert receipt["amount"] == 125.5

    def test_second_receipt_needs_distinct_payment_confirmation(self, seeded_client):
        from unittest.mock import AsyncMock, MagicMock, patch

        titles = {77: "Payment receipt", 78: "Second payment receipt"}
        paperless = MagicMock()
        paperless.get_document = AsyncMock(
            side_effect=lambda document_id: {"id": document_id, "title": titles[document_id]}
        )
        paperless.fetch_all_metadata = AsyncMock(return_value=({}, {}, {}))
        paperless.list_custom_fields = AsyncMock(return_value=[])

        def link(document_id, **extra):
            return seeded_client.post(
                "/api/queue/actions/1/link",
                json={"related_document_id": document_id, **extra},
            )

        def roles(response):
            return {
                item["document_id"]: item["role"] for item in response.json()["linked_documents"]
            }

        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
                return_value=paperless,
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
                new=AsyncMock(return_value={"synced": True}),
            ),
        ):
            assert link(77).status_code == 200
            titles[77] = "Bank screenshot"
            retry = link(77)
            assert retry.status_code == 200
            assert roles(retry)[77] == "receipt"

            rejected = link(78)
            assert rejected.status_code == 409
            detail = rejected.json()["error"]
            assert detail["code"] == "distinct_payment_confirmation_required"
            assert detail["existing_payment_document_ids"] == [77]
            assert 78 not in roles(link(77))

            confirmed = link(78, confirm_distinct_payment=True)
            assert confirmed.status_code == 200
            assert roles(confirmed)[78] == "receipt"
            assert link(78).status_code == 200

            _add_second_payable()
            elsewhere = seeded_client.post(
                "/api/queue/actions/3/link", json={"related_document_id": 78}
            )
            assert elsewhere.status_code == 409
            confirmed_elsewhere = seeded_client.post(
                "/api/queue/actions/3/link",
                json={"related_document_id": 78, "confirm_distinct_payment": True},
            )
            assert confirmed_elsewhere.status_code == 409

        db = get_session()
        try:
            assert db.query(ObligationPaymentEdge).filter_by(state="active").count() == 2
        finally:
            db.close()

    def test_concurrent_first_receipts_cannot_both_pass_the_guard(self, seeded_client):
        import time
        from concurrent.futures import ThreadPoolExecutor
        from unittest.mock import AsyncMock, MagicMock, patch

        from doc_intelligence_hub.modules.triage.payment_links import other_payment_proofs

        paperless = MagicMock()
        paperless.get_document = AsyncMock(
            side_effect=lambda document_id: {"id": document_id, "title": "Payment receipt"}
        )
        paperless.fetch_all_metadata = AsyncMock(return_value=({}, {}, {}))
        paperless.list_custom_fields = AsyncMock(return_value=[])

        def slow_check(*args):
            proofs = other_payment_proofs(*args)
            time.sleep(0.5)
            return proofs

        def link(document_id):
            return TestClient(seeded_client.app).post(
                "/api/queue/actions/1/link", json={"related_document_id": document_id}
            )

        # Seed first-run queue settings so only the link itself is concurrent.
        assert seeded_client.get("/api/queue/actions").status_code == 200
        router = "doc_intelligence_hub.api.routers.action_queue"
        with (
            patch(f"{router}.make_paperless_client", return_value=paperless),
            patch(f"{router}.other_payment_proofs", side_effect=slow_check),
            patch(
                f"{router}._project_obligation_documents",
                new=AsyncMock(return_value={"synced": True}),
            ),
            ThreadPoolExecutor(2) as pool,
        ):
            statuses = sorted(response.status_code for response in pool.map(link, (77, 78)))

        assert statuses == [200, 409]

    def test_merging_two_proven_payments_needs_confirmation(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.obligations import manually_link_document

        _add_second_payable()
        db = get_session()
        try:
            for action_id, document_id in ((1, 77), (3, 78)):
                manually_link_document(
                    db,
                    db.get(Action, action_id),
                    {"id": document_id, "title": "Payment receipt"},
                )
            db.commit()
        finally:
            db.close()

        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.sync_action_status",
                new=AsyncMock(),
            ),
            patch(
                "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
                new=AsyncMock(return_value={"synced": True}),
            ),
        ):
            rejected = seeded_client.post(
                "/api/queue/actions/1/link", json={"related_action_id": 3}
            )
            assert rejected.status_code == 409
            assert rejected.json()["error"]["existing_payment_document_ids"] == [77, 78]
            confirmed = seeded_client.post(
                "/api/queue/actions/1/link",
                json={"related_action_id": 3, "confirm_distinct_payment": True},
            )
            assert confirmed.status_code == 200

        db = get_session()
        try:
            obligation_id = db.get(Action, 1).obligation_id
            assert db.get(Action, 3).obligation_id == obligation_id
            assert (
                db.query(ObligationPaymentEdge)
                .filter_by(obligation_id=obligation_id, state="active")
                .count()
                == 2
            )
        finally:
            db.close()

    def test_merge_rejects_duplicate_evidence_without_losing_either_edge(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.obligations import (
            ensure_obligation,
            manually_link_document,
        )

        _add_second_payable()
        db = get_session()
        try:
            primary = db.get(Action, 1)
            related = db.get(Action, 3)
            manually_link_document(db, primary, {"id": 77, "title": "Payment receipt"})
            ensure_obligation(db, related)
            db.flush()
            edge = (
                db.query(ObligationPaymentEdge).filter_by(obligation_id=primary.obligation_id).one()
            )
            db.add(
                ObligationPaymentEdge(
                    obligation_id=related.obligation_id,
                    evidence_id=edge.evidence_id,
                    state="active",
                )
            )
            db.commit()
        finally:
            db.close()

        with patch(
            "doc_intelligence_hub.api.routers.action_queue.sync_action_status",
            new=AsyncMock(),
        ):
            response = seeded_client.post(
                "/api/queue/actions/1/link",
                json={"related_action_id": 3, "confirm_distinct_payment": True},
            )
        assert response.status_code == 409
        assert "share evidence" in response.json()["error"]["message"]
        db = get_session()
        try:
            assert db.get(Action, 1).obligation_id != db.get(Action, 3).obligation_id
            assert db.query(ObligationPaymentEdge).filter_by(state="active").count() == 2
        finally:
            db.close()

    def test_returns_paperless_advanced_query_diagnostics(self, seeded_client):
        from unittest.mock import AsyncMock, MagicMock, patch

        request = httpx.Request(
            "GET",
            "http://paperless.test/api/documents/?query=title%3A%5B",
        )
        response = httpx.Response(
            400,
            request=request,
            json={
                "query": [
                    "The query contains an unterminated range for field 'title'.",
                    "Double-quote the value to search it as literal text.",
                ]
            },
        )
        paperless = MagicMock()
        paperless.list_documents = AsyncMock(
            side_effect=httpx.HTTPStatusError(
                "Bad Request",
                request=request,
                response=response,
            )
        )
        paperless.fetch_all_metadata = AsyncMock(return_value=({}, {}, {}))
        paperless.list_custom_fields = AsyncMock(return_value=[])

        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            result = seeded_client.get(
                "/api/queue/actions/1/link-candidates",
                params={"q": "title:["},
            )

        assert result.status_code == 400
        assert result.json() == {
            "error": {
                "code": "invalid_paperless_query",
                "message": "Paperless rejected the advanced search query.",
                "details": {
                    "query": [
                        "The query contains an unterminated range for field 'title'.",
                        "Double-quote the value to search it as literal text.",
                    ]
                },
            }
        }

    def test_list_actions_resurfaces_expired_snoozes(self, seeded_client):
        seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2020-01-01T00:00:00"},
        )

        pending = seeded_client.get("/api/queue/actions?status=pending").json()
        snoozed = seeded_client.get("/api/queue/actions?status=snoozed").json()

        assert pending["total"] == 1
        assert pending["actions"][0]["id"] == 1
        assert pending["actions"][0]["status"] == "pending"
        assert pending["actions"][0]["snoozed_until"] is None
        assert snoozed["total"] == 0

    def test_action_serialization_fields(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]
        expected_fields = {
            "item_type",
            "item_identifier",
            "currency",
            "paid_date",
            "id",
            "document_id",
            "document_title",
            "action_type",
            "title",
            "summary",
            "due_date",
            "amount",
            "document_amount",
            "field_suggestions",
            "human_corrected_fields",
            "document_due_date",
            "corrected_fields",
            "urgency",
            "severity",
            "confidence",
            "risk_score",
            "status",
            "recommended_cta",
            "action_ready",
            "action_confirmed",
            "review_state",
            "needs_review_url",
            "action_url",
            "correspondent",
            "payee_or_owner",
            "reference",
            "origin",
            "document_date",
            "document_created_at",
            "document_type",
            "document_summary",
            "tags",
            "extracted_data",
            "ai_reasoning",
            "version",
            "action_index",
            "action_position",
            "sibling_count",
            "sibling_action_ids",
            "is_primary",
            "parent_action_id",
            "superseded_by_action_id",
            "obligation_id",
            "obligation_identity",
            "authoritative_document_id",
            "relationship_rules",
            "relationship_explanation",
            "linked_documents",
            "linked_document_count",
            "completion_suggestion",
            "related_duplicate_evidence",
            "related_payment_evidence",
            "preview_url",
            "created_at",
            "updated_at",
            "completed_at",
            "acknowledged_at",
            "snoozed_until",
            "history",
            "payment_tag",
        }
        assert set(action.keys()) == expected_fields
        assert action["action_confirmed"] is True
        assert action["action_url"] == "#/actions/1"

    def test_get_action_by_durable_identity_includes_canonical_url(self, seeded_client):
        response = seeded_client.get("/api/queue/actions/1")

        assert response.status_code == 200
        action = response.json()
        assert action["id"] == 1
        assert action["action_url"] == "#/actions/1"
        assert action["recommended_cta"]["url"] == "https://billing.example/pay"
        assert action["extracted_data"]["reference_number"] == "INV-42"

    def test_reads_and_appends_native_paperless_notes(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        paperless = AsyncMock()
        paperless.get_document_notes.return_value = [{"id": 7, "note": "Paid through mortgage"}]
        paperless.create_document_note.return_value = {
            "id": 8,
            "note": "Confirm escrow payment",
        }

        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            listed = seeded_client.get("/api/queue/actions/1/notes")
            created = seeded_client.post(
                "/api/queue/actions/1/notes",
                json={"note": "  Confirm escrow payment  "},
            )

        assert listed.status_code == 200
        assert listed.json()["notes"][0]["note"] == "Paid through mortgage"
        assert created.status_code == 200
        assert created.json()["note"]["id"] == 8
        paperless.get_document_notes.assert_awaited_once_with(42)
        paperless.create_document_note.assert_awaited_once_with(
            42,
            "Confirm escrow payment",
        )

    def test_document_history_combines_recorded_action_events_and_paperless_notes(
        self, seeded_client
    ):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import ActionLifecycleEvent

        db = get_session()
        db.add(
            ActionLifecycleEvent(
                action_id=1,
                event_type="status_changed",
                previous_status="pending",
                new_status="completed",
                action_version=2,
                actor="mission_control",
                created_at=datetime(2026, 2, 1),
            )
        )
        db.commit()
        db.close()
        paperless = AsyncMock()
        paperless.get_document_notes.return_value = [
            {"id": 8, "note": "Spoke to billing", "created": "2026-02-02T00:00:00Z"}
        ]
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            response = seeded_client.get("/api/queue/documents/42/history")
            created = seeded_client.post(
                "/api/queue/documents/42/notes", json={"note": "  Follow up  "}
            )
        assert response.status_code == 200
        assert [event["source"] for event in response.json()["events"]] == ["paperless", "owl"]
        assert response.json()["events"][1]["actor"] == "mission_control"
        assert created.status_code == 200
        paperless.create_document_note.assert_awaited_once_with(42, "Follow up")

    def test_document_history_tracks_source_replacement_without_misattributing_events(
        self, seeded_client
    ):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.database import ActionLifecycleEvent

        db = get_session()
        action = db.query(Action).filter_by(id=1).one()
        action.document_id = 43
        db.add_all(
            [
                ActionLifecycleEvent(action_id=1, event_type="old", action_version=1),
                ActionLifecycleEvent(
                    action_id=1,
                    event_type="source_replaced",
                    action_version=2,
                    details={"previous_document_id": 42, "document_id": 43},
                ),
                ActionLifecycleEvent(action_id=1, event_type="new", action_version=3),
            ]
        )
        db.commit()
        db.close()
        paperless = AsyncMock()
        paperless.get_document_notes.return_value = []
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            old = seeded_client.get("/api/queue/documents/42/history").json()
            new = seeded_client.get("/api/queue/documents/43/history").json()
        assert {event["event_type"] for event in old["events"]} == {"old", "source_replaced"}
        assert {event["event_type"] for event in new["events"]} == {"new", "source_replaced"}

    def test_unlinks_related_document_without_deleting_it(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        from doc_intelligence_hub.modules.action_queue.obligations import (
            manually_link_document,
        )

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            manually_link_document(
                db,
                action,
                {"id": 77, "title": "Incorrect receipt", "document_type_name": "Receipt"},
            )
            db.commit()
        finally:
            db.close()

        projection = AsyncMock(
            return_value={
                "synced": False,
                "attempted": 2,
                "succeeded": 1,
                "failed": 1,
                "documents": [42, 77],
                "errors": [{"document_id": 77, "message": "Document was deleted"}],
                "error": "One or more Paperless documents could not be updated",
            }
        )
        with patch(
            "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
            projection,
        ):
            response = seeded_client.delete("/api/queue/actions/1/links/77")

        assert response.status_code == 200
        assert response.json()["linked_document_count"] == 1
        assert response.json()["linked_documents"][0]["document_id"] == 42
        assert response.json()["obligation_projection"]["failed"] == 1

    def test_reconciles_all_obligation_projections(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            from doc_intelligence_hub.modules.action_queue.obligations import ensure_obligation

            ensure_obligation(db, action)
            db.commit()
        finally:
            db.close()

        projection = AsyncMock(
            return_value={
                "synced": True,
                "attempted": 0,
                "succeeded": 0,
                "failed": 0,
                "documents": [],
                "errors": [],
                "error": None,
            }
        )
        with patch(
            "doc_intelligence_hub.api.routers.action_queue._project_obligation_documents",
            projection,
        ):
            response = seeded_client.post("/api/queue/obligations/reconcile-projections")

        assert response.status_code == 200
        projection.assert_awaited_once()

    def test_daily_list_excludes_not_ready_actions(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_ready = False
            action.review_state = "needs_review"
            db.commit()
        finally:
            db.close()

        ready = seeded_client.get("/api/queue/actions?status=pending").json()
        review = seeded_client.get(
            "/api/queue/actions?status=pending&include_not_ready=true"
        ).json()
        assert ready["total"] == 0
        assert review["total"] == 1
        assert review["actions"][0]["review_state"] == "needs_review"

    def test_all_history_includes_no_action_but_excludes_needs_review(self, seeded_client):
        feedback = seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "not_an_action"},
        )
        assert feedback.status_code == 200
        db = get_session()
        try:
            db.add(
                Action(
                    id=3,
                    document_id=100,
                    document_title="Untrusted pending action",
                    action_type="TASK",
                    title="Needs review",
                    status="pending",
                    action_ready=False,
                    review_state="needs_review",
                )
            )
            db.commit()
        finally:
            db.close()

        data = seeded_client.get("/api/queue/actions?include_resolved_no_action=true").json()

        assert data["total"] == 1
        assert {action["id"] for action in data["actions"]} == {1}


class TestCanonicalCorrectionOverlay:
    """Correction history does not override the current Paperless amount snapshot."""

    def test_old_amount_correction_does_not_override_current_snapshot(
        self, seeded_client, monkeypatch
    ):
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(
            triage_db,
            "get_corrections_for_documents",
            lambda ids: {42: [{"field_name": "document_amount", "corrected_value": "999.99"}]},
        )

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["document_id"] == 42
        assert action["document_amount"] is None
        assert action["corrected_fields"] == {}

    def test_corrected_account_identifier_is_omitted_from_general_action_response(
        self, seeded_client, monkeypatch
    ):
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(
            triage_db,
            "get_corrections_for_documents",
            lambda ids: {
                42: [{"field_name": "account_identifier", "corrected_value": "1234567890"}]
            },
        )

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["corrected_fields"] == {}
        assert "account_identifier" not in action["extracted_data"]
        assert "1234567890" not in json.dumps(action)

    def test_no_correction_leaves_original_value_and_empty_flag_map(
        self, seeded_client, monkeypatch
    ):
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(triage_db, "get_corrections_for_documents", lambda ids: {})

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["document_amount"] is None
        assert action["corrected_fields"] == {}

    def test_cleared_document_amount_overlays_as_null_and_flagged(self, seeded_client, monkeypatch):
        """A correction recording an explicit clear (real None corrected_value,
        as produced by sync_document_amount(amount=None)) must overlay as a
        null document_amount with corrected_fields flagged True -- not
        silently fall back to a stale value with no flag."""
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(
            triage_db,
            "get_corrections_for_documents",
            lambda ids: {42: [{"field_name": "document_amount", "corrected_value": None}]},
        )

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["document_amount"] is None
        assert action["corrected_fields"] == {"document_amount": True}

    def test_cleared_document_due_date_overlays_as_null_and_flagged(
        self, seeded_client, monkeypatch
    ):
        """Same clearing behavior for document_due_date, kept consistent
        with the document_amount case above."""
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(
            triage_db,
            "get_corrections_for_documents",
            lambda ids: {42: [{"field_name": "document_due_date", "corrected_value": None}]},
        )

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["document_due_date"] is None
        assert action["corrected_fields"] == {"document_due_date": True}

    def test_newest_clear_correction_takes_precedence_over_older_value_correction(
        self, seeded_client, monkeypatch
    ):
        """get_corrections_for_documents returns newest-first; a later clear
        must win over an earlier non-null correction rather than being
        skipped because its corrected_value is None."""
        from doc_intelligence_hub.modules.triage import database as triage_db

        monkeypatch.setattr(
            triage_db,
            "get_corrections_for_documents",
            lambda ids: {
                42: [
                    {"field_name": "document_amount", "corrected_value": None},
                    {"field_name": "document_amount", "corrected_value": "50.0"},
                ]
            },
        )

        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]

        assert action["document_amount"] is None
        assert action["corrected_fields"] == {"document_amount": True}


class TestUpdateAction:
    def test_update_action_returns_preview_url(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "completed", "dry_run": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["preview_url"] == "http://paperless.test/documents/42/details"
        assert data["status"] == "completed"
        assert data["completed_at"] is not None

    def test_update_action_dismiss(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "dismissed", "dry_run": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "dismissed"
        assert data["preview_url"] is not None

    def test_update_action_reopen(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/2",
            json={"status": "pending", "dry_run": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "pending"
        assert data["completed_at"] is None
        assert data["preview_url"] is not None

    def test_update_reopens_no_action_record_as_ready(self, seeded_client):
        feedback = seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "not_an_action"},
        )
        assert feedback.status_code == 200

        reopened = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "pending", "dry_run": False},
        )

        assert reopened.status_code == 200
        assert reopened.json()["action_ready"] is True
        assert reopened.json()["review_state"] == "ready"
        pending = seeded_client.get("/api/queue/actions?status=pending").json()
        assert [action["id"] for action in pending["actions"]] == [1]

    def test_bulk_reopens_no_action_record_as_ready(self, seeded_client):
        feedback = seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "not_an_action"},
        )
        assert feedback.status_code == 200

        reopened = seeded_client.post(
            "/api/queue/actions/bulk",
            json={"action": "reopen", "action_ids": [1]},
        )

        assert reopened.status_code == 200
        pending = seeded_client.get("/api/queue/actions?status=pending").json()
        assert pending["total"] == 1
        assert pending["actions"][0]["id"] == 1
        assert pending["actions"][0]["action_ready"] is True

    def test_update_nonexistent_action(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/999",
            json={"status": "completed", "dry_run": False},
        )
        assert resp.status_code == 404

    def test_optimistic_locking_conflict(self, seeded_client):
        """Returns 409 when version doesn't match (concurrent modification)."""
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "completed", "dry_run": False, "version": 999},
        )
        assert resp.status_code == 409
        data = resp.json()
        detail = data["error"]
        assert detail["error"] == "version_conflict"
        assert detail["current_version"] == 1
        assert detail["expected_version"] == 999

    def test_optimistic_locking_success(self, seeded_client):
        """Succeeds when version matches and bumps the version."""
        # First get the current version
        list_resp = seeded_client.get("/api/queue/actions?status=pending")
        action = list_resp.json()["actions"][0]
        current_version = action["version"]

        # Update with correct version
        resp = seeded_client.patch(
            f"/api/queue/actions/{action['id']}",
            json={"status": "completed", "dry_run": False, "version": current_version},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["version"] == current_version + 1

    def test_type_correction_rejects_legacy_filing_types(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"action_type": "FILE", "version": 1},
        )
        assert resp.status_code == 422

    def test_correspondent_correction_writes_through_to_paperless(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        paperless = AsyncMock()
        paperless.resolve_correspondent_id.return_value = 74
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            response = seeded_client.patch(
                "/api/queue/actions/1",
                json={"correspondent": "University of Michigan", "version": 1},
            )

        assert response.status_code == 200
        assert response.json()["correspondent"] == "University of Michigan"
        paperless.update_document.assert_awaited_once_with(42, {"correspondent": 74})

    def test_correspondent_correction_keeps_local_value_when_paperless_fails(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        paperless = AsyncMock()
        paperless.resolve_correspondent_id.return_value = 74
        paperless.update_document.side_effect = RuntimeError("write failed")
        with patch(
            "doc_intelligence_hub.api.routers.action_queue.make_paperless_client",
            return_value=paperless,
        ):
            response = seeded_client.patch(
                "/api/queue/actions/1",
                json={"correspondent": "University of Michigan", "version": 1},
            )

        assert response.status_code == 502
        db = get_session()
        try:
            assert db.query(Action).filter_by(id=1).one().correspondent == "Power Co"
        finally:
            db.close()

    def test_file_action_completes_only_after_paperless_filing(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "FILE"
            db.commit()
        finally:
            db.close()

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = seeded_client.post("/api/queue/actions/1/file")

        assert resp.status_code == 200
        assert resp.json()["status"] == "completed"
        enricher.sync_status.assert_awaited_once_with(42, "completed")

    def test_file_action_surfaces_partial_failure_and_keeps_action_open(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "ARCHIVE"
            db.commit()
        finally:
            db.close()

        enricher = AsyncMock()
        enricher.sync_status.side_effect = RuntimeError("tag update failed")
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = seeded_client.post("/api/queue/actions/1/file")

        assert resp.status_code == 502
        db = get_session()
        try:
            assert db.query(Action).filter_by(id=1).one().status == "pending"
        finally:
            db.close()

    def test_file_action_rejects_read_only_mode_and_keeps_action_open(
        self, seeded_client, monkeypatch
    ):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "FILE"
            db.commit()
        finally:
            db.close()
        monkeypatch.setattr(seeded_client.app.state.hub_settings, "write_to_paperless", False)

        response = seeded_client.post("/api/queue/actions/1/file")

        assert response.status_code == 409
        assert "disabled" in response.json()["error"]["message"].lower()
        db = get_session()
        try:
            assert db.query(Action).filter_by(id=1).one().status == "pending"
        finally:
            db.close()

    def test_status_only_patch_does_not_publish_action_waiting_for_review(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_ready = False
            action.review_state = "needs_review"
            action.review_item_id = "review-1"
            db.commit()
        finally:
            db.close()

        response = seeded_client.patch("/api/queue/actions/1", json={"status": "pending"})

        assert response.status_code == 200
        assert response.json()["action_ready"] is False
        assert response.json()["review_state"] == "needs_review"
        assert (
            response.json()["needs_review_url"]
            == "#/needs-review?type=action_classification&item=review-1"
        )

    def test_file_action_cannot_use_generic_completion(self, seeded_client):
        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.action_type = "FILE"
            db.commit()
        finally:
            db.close()

        response = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "completed"},
        )

        assert response.status_code == 409
        assert "file action" in response.json()["error"]["message"]

    def test_document_stays_pending_while_a_sibling_action_is_open(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            db.add(
                Action(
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

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            response = seeded_client.patch(
                "/api/queue/actions/1",
                json={"status": "completed", "version": 1},
            )

        assert response.status_code == 200
        enricher.sync_status.assert_awaited_once_with(42, "pending")

    def test_incomplete_correction_clears_paperless_inference_and_routes_to_review(
        self, seeded_client
    ):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            db.add(
                Action(
                    document_id=42,
                    document_title="Electric Bill Jan 2026",
                    action_type="RESPOND",
                    title="Dispute late fee",
                    status="pending",
                    action_index=1,
                    is_primary=False,
                )
            )
            db.commit()
        finally:
            db.close()

        projection = AsyncMock()
        enricher = AsyncMock()
        with (
            patch(
                "doc_intelligence_hub.api.routers.action_queue.project_action_metadata",
                new=projection,
            ),
            patch(
                "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
                return_value=enricher,
            ),
        ):
            response = seeded_client.patch(
                "/api/queue/actions/1",
                json={"amount": None, "version": 1},
            )

        assert response.status_code == 200
        assert response.json()["action_ready"] is False
        assert response.json()["review_state"] == "needs_review"
        projection.assert_awaited_once()
        assert projection.await_args.kwargs["action_status"] is None
        enricher.sync_document_amount.assert_not_awaited()
        db = get_session()
        try:
            siblings = db.query(Action).filter_by(document_id=42).all()
            corrected = next(action for action in siblings if action.id == 1)
            untouched = next(action for action in siblings if action.id != 1)
            assert "amount" in corrected.human_corrected_fields
            assert "amount" not in untouched.human_corrected_fields
            assert untouched.amount is None
            assert untouched.document_amount_overridden is False
            assert untouched.version == 1
        finally:
            db.close()

    def test_split_creates_stable_sibling_identity(self, seeded_client):
        response = seeded_client.post(
            "/api/queue/actions/1/split",
            json={
                "action_type": "RESPOND",
                "title": "Dispute late fee",
                "summary": "Ask the provider to remove the fee",
                "due_date": "2026-03-18",
                "amount": 48.25,
                "payee_or_owner": "City Utilities",
                "reference": "INV-4421",
                "urgency": "HIGH",
            },
        )

        assert response.status_code == 200
        created = response.json()
        assert created["id"] != 1
        assert created["parent_action_id"] == 1
        assert created["is_primary"] is False
        assert created["sibling_count"] == 2
        assert set(created["sibling_action_ids"]) == {1, created["id"]}
        assert created["due_date"] == "2026-03-18"
        assert created["amount"] == 48.25
        assert created["payee_or_owner"] == "City Utilities"
        assert created["reference"] == "INV-4421"

    def test_merge_requires_explicit_conflict_resolution(self, seeded_client):
        created = seeded_client.post(
            "/api/queue/actions/1/split",
            json={"action_type": "RESPOND", "title": "Dispute fee", "urgency": "HIGH"},
        ).json()

        response = seeded_client.post(
            "/api/queue/actions/1/merge",
            json={"absorbed_action_ids": [created["id"]]},
        )

        assert response.status_code == 422
        assert set(response.json()["error"]["fields"]) >= {"action_type", "title"}

    def test_merge_preserves_survivor_and_marks_absorbed_action(self, seeded_client):
        created = seeded_client.post(
            "/api/queue/actions/1/split",
            json={"action_type": "RESPOND", "title": "Dispute fee", "urgency": "HIGH"},
        ).json()

        response = seeded_client.post(
            "/api/queue/actions/1/merge",
            json={
                "absorbed_action_ids": [created["id"]],
                "action_type": "PAY",
                "title": "Pay electric bill",
                "summary": "Monthly electric bill due",
                "due_date": "2026-02-15",
                "amount": 125.5,
                "urgency": "CRITICAL",
            },
        )

        assert response.status_code == 200
        assert response.json()["id"] == 1
        siblings = seeded_client.get("/api/queue/actions/1/siblings").json()["actions"]
        absorbed = next(action for action in siblings if action["id"] == created["id"])
        assert absorbed["superseded_by_action_id"] == 1
        assert absorbed["action_ready"] is False

    def test_status_counts_exclude_uncertain_pending_actions(self, seeded_client):
        db = get_session()
        try:
            db.add(
                Action(
                    document_id=101,
                    document_title="Uncertain document",
                    action_type="REVIEW",
                    title="Review uncertain document",
                    status="pending",
                    action_ready=False,
                    review_state="needs_review",
                )
            )
            db.commit()
        finally:
            db.close()

        counts = seeded_client.get("/api/queue/status").json()["database"]
        assert counts["pending"] == 1


class TestPreviewUrlEdgeCases:
    def test_preview_url_with_empty_paperless_url(self, tmp_path):
        """When both hub and action queue settings have empty paperless_url, preview_url is None."""
        db_path = tmp_path / "test_actions_edge.db"
        triage_db_path = tmp_path / "test_actions_edge_triage.db"
        hub_settings = HubSettings(
            paperless_url="",
            paperless_token="test-token",
            statement_tracker_config=str(tmp_path / "nonexistent.yaml"),
        )
        app = create_app(hub_settings)

        original_db_url = aq_settings.database_url
        original_paperless_url = aq_settings.paperless_url
        original_triage_db_url = triage_database._db_url
        aq_settings.database_url = f"sqlite:///{db_path}"
        aq_settings.paperless_url = ""
        triage_database.configure(f"sqlite:///{triage_db_path}")

        init_db()
        triage_database.init_db()
        db = get_session()
        try:
            db.add(
                Action(
                    document_id=42,
                    document_title="Test Doc",
                    action_type="PAY",
                    title="Test",
                    urgency="LOW",
                    status="pending",
                )
            )
            db.commit()
        finally:
            db.close()

        client = TestClient(app)
        resp = client.get("/api/queue/actions")
        for action in resp.json()["actions"]:
            assert action["preview_url"] is None

        aq_settings.database_url = original_db_url
        aq_settings.paperless_url = original_paperless_url
        triage_database.configure(original_triage_db_url)

    def test_preview_url_strips_trailing_slash(self, seeded_client):
        original = aq_settings.paperless_url
        aq_settings.paperless_url = "http://paperless.test/"
        try:
            resp = seeded_client.get("/api/queue/actions?status=pending")
            action = resp.json()["actions"][0]
            assert action["preview_url"] == "http://paperless.test/documents/42/details"
        finally:
            aq_settings.paperless_url = original


class TestAcknowledgeAction:
    def test_acknowledge_sets_status_and_timestamp(self, seeded_client):
        resp = seeded_client.post("/api/queue/actions/1/acknowledge")
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "acknowledged"
        assert data["acknowledged_at"] is not None

    def test_acknowledge_nonexistent_returns_404(self, seeded_client):
        resp = seeded_client.post("/api/queue/actions/999/acknowledge")
        assert resp.status_code == 404


class TestSnoozeAction:
    def test_snooze_sets_status_and_until(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2026-08-01T09:00:00"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "snoozed"
        assert "2026-08-01" in data["snoozed_until"]

    def test_snooze_invalid_timestamp_returns_422(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "not-a-date"},
        )
        assert resp.status_code == 422

    def test_snooze_nonexistent_returns_404(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/999/snooze",
            json={"until": "2026-08-01T09:00:00"},
        )
        assert resp.status_code == 404


class TestExpiredSnoozes:
    def test_expired_snoozes_returns_past_due(self, seeded_client):
        # First snooze to a past date
        seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2020-01-01T00:00:00"},
        )
        resp = seeded_client.get("/api/queue/actions/expired-snoozes")
        assert resp.status_code == 200
        data = resp.json()
        assert data["count"] == 1
        assert data["actions"][0]["id"] == 1

    def test_expired_snoozes_excludes_future(self, seeded_client):
        # Snooze to a future date
        seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2099-12-31T23:59:59"},
        )
        resp = seeded_client.get("/api/queue/actions/expired-snoozes")
        assert resp.status_code == 200
        assert resp.json()["count"] == 0

    def test_resurface_expired_snoozes_promotes_only_expired(self, seeded_client):
        seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2020-01-01T00:00:00"},
        )

        resp = seeded_client.post("/api/queue/actions/resurface-expired")

        assert resp.status_code == 200
        assert resp.json() == {"resurfaced": 1, "action_ids": [1]}
        action = seeded_client.get("/api/queue/actions?status=pending").json()["actions"][0]
        assert action["status"] == "pending"
        assert action["snoozed_until"] is None

    def test_resurface_expired_snooze_syncs_pending_to_paperless(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            action = db.query(Action).filter_by(id=1).one()
            action.status = "snoozed"
            action.snoozed_until = datetime(2020, 1, 1)
            action.last_synced_status = "snoozed"
            db.commit()
        finally:
            db.close()

        enricher = AsyncMock()
        with patch(
            "doc_intelligence_hub.modules.action_queue.enricher.PaperlessEnricher",
            return_value=enricher,
        ):
            resp = seeded_client.post("/api/queue/actions/resurface-expired")

        assert resp.status_code == 200
        enricher.sync_status.assert_awaited_once_with(42, "pending")


class TestFeedback:
    def test_submit_not_an_action_feedback(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "not_an_action", "reason": "Just an ad"},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["feedback_type"] == "not_an_action"
        assert data["action_status"] == "not_an_action"

    def test_submit_misclassified_feedback_rejects_legacy_type(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "misclassified", "corrected_action_type": "FILE"},
        )
        assert resp.status_code == 422

    def test_get_feedback_history(self, seeded_client):
        # Submit feedback
        seeded_client.post(
            "/api/queue/actions/1/feedback",
            json={"feedback_type": "wrong_urgency", "reason": "Not that urgent"},
        )
        # Retrieve feedback
        resp = seeded_client.get("/api/queue/actions/1/feedback")
        assert resp.status_code == 200
        data = resp.json()
        assert len(data["feedback"]) == 1
        assert data["feedback"][0]["feedback_type"] == "wrong_urgency"

    def test_feedback_nonexistent_action_returns_404(self, seeded_client):
        resp = seeded_client.post(
            "/api/queue/actions/999/feedback",
            json={"feedback_type": "not_an_action"},
        )
        assert resp.status_code == 404


class TestNewStatusesViaUpdate:
    def test_update_to_acknowledged(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "acknowledged", "dry_run": False},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "acknowledged"

    def test_update_to_snoozed_requires_until(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "snoozed", "dry_run": False},
        )
        assert resp.status_code == 422

    def test_update_to_snoozed_with_until(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "snoozed", "dry_run": False, "snoozed_until": "2026-09-01T00:00:00"},
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "snoozed"

    def test_update_snooze_deadline_without_resending_status(self, seeded_client):
        seeded_client.post(
            "/api/queue/actions/1/snooze",
            json={"until": "2026-09-01T00:00:00"},
        )
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"snoozed_until": "2026-10-01T00:00:00"},
        )
        assert resp.status_code == 200
        assert resp.json()["snoozed_until"] == "2026-10-01T00:00:00"

    def test_explicit_null_status_is_rejected(self, seeded_client):
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": None},
        )
        assert resp.status_code == 422

    def test_reopen_clears_timestamps(self, seeded_client):
        # Acknowledge first
        seeded_client.post("/api/queue/actions/1/acknowledge")
        # Reopen
        resp = seeded_client.patch(
            "/api/queue/actions/1",
            json={"status": "pending", "dry_run": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["status"] == "pending"
        assert data["acknowledged_at"] is None
        assert data["snoozed_until"] is None


class TestSeverityField:
    def test_severity_derived_from_urgency(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions?status=pending")
        action = resp.json()["actions"][0]
        # Action 1 has urgency=HIGH → severity should be "focus"
        assert action["severity"] == "focus"

    def test_severity_low_urgency(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions?status=completed&action_type=file_archive")
        action = resp.json()["actions"][0]
        # Action 2 has urgency=LOW → severity should be "safe"
        assert action["severity"] == "safe"


class TestRefreshMetadata:
    """Tests for POST /api/queue/actions/refresh-metadata."""

    def test_refresh_metadata_no_candidates(self, seeded_client):
        """When all actions already have metadata, nothing to refresh."""
        # Seed metadata on existing actions so they're not candidates
        db = get_session()
        try:
            for a in db.query(Action).all():
                a.document_date = date(2026, 1, 1)
                a.document_type = "Bill"
                a.tags = ["Inbox"]
            db.commit()
        finally:
            db.close()

        resp = seeded_client.post(
            "/api/queue/actions/refresh-metadata",
            json={"force": False},
        )
        assert resp.status_code == 200
        data = resp.json()
        assert data["updated"] == 0
        assert data["message"] == "No actions need metadata refresh."

    def test_refresh_metadata_finds_candidates(self, seeded_client):
        """Actions with null metadata fields are candidates for refresh."""
        # The seeded actions have no document_date/document_type/tags,
        # so they should be candidates. The endpoint will fail to reach
        # Paperless but we verify it finds them.
        from unittest.mock import AsyncMock, patch

        mock_fetch = AsyncMock(
            return_value=(
                {1: "Power Co"},  # correspondents
                {10: "Inbox", 11: "Todo"},  # tags
                {5: "Bill"},  # doc_types
            )
        )
        mock_get_doc = AsyncMock(
            side_effect=[
                {
                    "id": 42,
                    "created": "2026-01-10",
                    "document_type": 5,
                    "tags": [10, 11],
                    "correspondent": 1,
                },
                {
                    "id": 99,
                    "created": "2025-12-20",
                    "document_type": 5,
                    "tags": [10],
                    "correspondent": 1,
                },
            ]
        )

        with (
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.fetch_all_metadata",
                mock_fetch,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.get_document",
                mock_get_doc,
            ),
        ):
            resp = seeded_client.post(
                "/api/queue/actions/refresh-metadata",
                json={"force": False},
            )

        assert resp.status_code == 200
        data = resp.json()
        assert data["updated"] == 2
        assert data["failed"] == 0

        # Verify the metadata was written to the DB
        actions_resp = seeded_client.get("/api/queue/actions")
        for action in actions_resp.json()["actions"]:
            assert action["document_date"] is not None
            assert action["document_type"] == "Bill"
            assert action["tags"] is not None
            assert len(action["tags"]) > 0

    def test_force_refresh_replaces_and_clears_existing_metadata(self, seeded_client):
        """Forced refresh makes the current Paperless snapshot authoritative."""
        from unittest.mock import AsyncMock, patch

        db = get_session()
        try:
            for action in db.query(Action).all():
                action.document_date = date(2020, 1, 1)
                action.document_type = "Old type"
                action.tags = ["Old tag"]
                action.correspondent = "Old correspondent"
            db.commit()
        finally:
            db.close()

        mock_fetch = AsyncMock(return_value=({}, {}, {}))
        mock_get_doc = AsyncMock(
            side_effect=[
                {
                    "id": 42,
                    "title": "Corrected title 42",
                    "created": None,
                    "document_type": None,
                    "tags": [],
                    "correspondent": None,
                },
                {
                    "id": 99,
                    "title": "Corrected title 99",
                    "created": None,
                    "document_type": None,
                    "tags": [],
                    "correspondent": None,
                },
            ]
        )

        with (
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.fetch_all_metadata",
                mock_fetch,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.get_document",
                mock_get_doc,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.list_custom_fields",
                AsyncMock(return_value=[]),
            ),
        ):
            resp = seeded_client.post(
                "/api/queue/actions/refresh-metadata",
                json={"force": True},
            )

        assert resp.status_code == 200
        assert resp.json()["updated"] == 2

        db = get_session()
        try:
            for action in db.query(Action).all():
                assert action.document_title == f"Corrected title {action.document_id}"
                assert action.document_date is None
                assert action.document_type is None
                assert action.tags == []
                assert action.correspondent is None
        finally:
            db.close()


class TestRefreshAction:
    """Tests for GET /api/queue/actions/{id}/refresh."""

    def test_refresh_action_replaces_snapshot(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        mock_fetch = AsyncMock(
            return_value=(
                {2: "Updated Utility"},
                {12: "Reviewed"},
                {6: "Statement"},
            )
        )
        mock_get_doc = AsyncMock(
            return_value={
                "id": 42,
                "title": "Corrected Electric Statement",
                "created": "2026-02-03",
                "document_type": 6,
                "tags": [12],
                "correspondent": 2,
                "custom_fields": [
                    {"field": 20, "value": 123.45},
                    {"field": 21, "value": "2026-02-15"},
                ],
            }
        )
        mock_custom_fields = AsyncMock(
            return_value=[
                {"id": 20, "name": "Document Amount", "data_type": "float"},
                {"id": 21, "name": "Document Due Date", "data_type": "date"},
            ]
        )

        with (
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.fetch_all_metadata",
                mock_fetch,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.get_document",
                mock_get_doc,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.list_custom_fields",
                mock_custom_fields,
            ),
        ):
            resp = seeded_client.get("/api/queue/actions/1/refresh")
            mock_get_doc.return_value["custom_fields"][0]["value"] = 200.0
            latest_resp = seeded_client.get("/api/queue/actions/1/refresh")

        assert resp.status_code == 200
        action = resp.json()
        assert action["document_title"] == "Corrected Electric Statement"
        assert action["correspondent"] == "Updated Utility"
        assert action["document_date"] == "2026-02-03"
        assert action["document_type"] == "Statement"
        assert action["tags"] == ["Reviewed"]
        assert action["document_amount"] == 123.45
        assert action["document_due_date"] == "2026-02-15"
        assert action["version"] == 2
        assert latest_resp.status_code == 200
        assert latest_resp.json()["document_amount"] == 200.0
        assert action["amount"] == 125.5
        assert latest_resp.json()["amount"] == 125.5
        assert any(
            item["field"] == "amount" and item["value"] == 200.0
            for item in latest_resp.json()["field_suggestions"]
        )

    def test_refresh_action_clears_removed_metadata(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        mock_fetch = AsyncMock(return_value=({}, {}, {}))
        mock_get_doc = AsyncMock(
            return_value={
                "id": 42,
                "title": "Electric Bill",
                "created": None,
                "document_type": None,
                "tag_names": [],
                "correspondent": None,
                "custom_fields": [],
            }
        )
        mock_custom_fields = AsyncMock(
            return_value=[
                {"id": 20, "name": "Document Amount", "data_type": "float"},
                {"id": 21, "name": "Document Due Date", "data_type": "date"},
            ]
        )

        with (
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.fetch_all_metadata",
                mock_fetch,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.get_document",
                mock_get_doc,
            ),
            patch(
                "doc_intelligence_hub.core.paperless.PaperlessClient.list_custom_fields",
                mock_custom_fields,
            ),
        ):
            resp = seeded_client.get("/api/queue/actions/1/refresh")

        assert resp.status_code == 200
        action = resp.json()
        assert action["correspondent"] is None
        assert action["document_date"] is None
        assert action["document_type"] is None
        assert action["tags"] == []

    def test_refresh_action_not_found(self, seeded_client):
        resp = seeded_client.get("/api/queue/actions/999/refresh")
        assert resp.status_code == 404

    def test_refresh_action_surfaces_paperless_failure(self, seeded_client):
        from unittest.mock import AsyncMock, patch

        with patch(
            "doc_intelligence_hub.core.paperless.PaperlessClient.fetch_all_metadata",
            AsyncMock(side_effect=RuntimeError("Paperless unavailable")),
        ):
            resp = seeded_client.get("/api/queue/actions/1/refresh")

        assert resp.status_code == 502
