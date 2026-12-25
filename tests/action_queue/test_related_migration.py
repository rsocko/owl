from __future__ import annotations

from copy import deepcopy
from types import SimpleNamespace

import pytest

from doc_intelligence_hub.core.paperless import PaperlessRevisionConflict
from doc_intelligence_hub.modules.action_queue.config import settings
from doc_intelligence_hub.modules.action_queue.database import (
    Action,
    Obligation,
    ObligationDocument,
    get_session,
    init_db,
)
from doc_intelligence_hub.modules.triage.database import (
    init_db as init_triage_db,
)
from doc_intelligence_hub.modules.triage.database import (
    set_db_url as set_triage_db_url,
)
from doc_intelligence_hub.modules.triage.related_migration import (
    apply_related_migration,
    migration_ready,
    preview_related_migration,
)
from doc_intelligence_hub.modules.triage.relationship_projection import (
    project_relationships_to_paperless,
)
from doc_intelligence_hub.modules.triage.relationships import create_document_relationship


@pytest.fixture()
def db(tmp_path):
    original = settings.database_url
    settings.database_url = f"sqlite:///{tmp_path / 'actions.db'}"
    set_triage_db_url(f"sqlite:///{tmp_path / 'triage.db'}")
    init_db()
    init_triage_db()
    session = get_session()
    try:
        yield session
    finally:
        session.close()
        settings.database_url = original
        set_triage_db_url("sqlite:///data/triage.db")


class Paperless:
    base_url = "https://paperless.example"

    def __init__(self):
        self.fields = [
            {"id": 10, "name": "Related Documents", "data_type": "documentlink"},
            {"id": 11, "name": "OWL Related Documents", "data_type": "documentlink"},
        ]
        self.documents = {
            1: {
                "id": 1,
                "modified": "1",
                "custom_fields": [
                    {"field": 10, "value": [2, 3]},
                    {"field": 11, "value": [2]},
                ],
            },
            2: {"id": 2, "modified": "1", "custom_fields": []},
            3: {"id": 3, "modified": "1", "custom_fields": []},
        }
        self.writes = []
        self.fail_document = None
        self.reciprocal = False
        self.after_write = None

    async def list_custom_fields(self):
        return deepcopy(self.fields)

    async def get_document(self, document_id):
        return deepcopy(self.documents[document_id])

    async def create_custom_field(self, definition):
        self.fields.append({"id": 10, **definition})

    async def iter_document_pages(self, **_kwargs):
        yield SimpleNamespace(results=deepcopy(list(self.documents.values())))

    async def update_custom_fields_verified(self, document_id, updates, *, expected_modified=None):
        document = self.documents[document_id]
        if self.fail_document == document_id:
            raise RuntimeError("Paperless unavailable")
        if expected_modified is not None and document["modified"] != expected_modified:
            raise RuntimeError("Paperless revision changed")
        values = {item["field"]: item["value"] for item in document["custom_fields"]}
        previous = deepcopy(values)
        values.update({item["field"]: item["value"] for item in updates})
        document["custom_fields"] = [
            {"field": field, "value": value} for field, value in values.items()
        ]
        document["modified"] = str(int(document["modified"]) + 1)
        self.writes.append((document_id, deepcopy(updates)))
        if self.reciprocal:
            for update in updates:
                field = update["field"]
                before = set(previous.get(field) or [])
                after = set(update["value"] or [])
                for other in before ^ after:
                    linked = self.documents[other]
                    linked_values = {
                        item["field"]: item["value"] for item in linked["custom_fields"]
                    }
                    links = set(linked_values.get(field) or [])
                    if other in after:
                        links.add(document_id)
                    else:
                        links.discard(document_id)
                    linked_values[field] = sorted(links)
                    linked["custom_fields"] = [
                        {"field": key, "value": value} for key, value in linked_values.items()
                    ]
                    linked["modified"] = str(int(linked["modified"]) + 1)
        if self.after_write:
            self.after_write(document_id, self)
        return deepcopy(document)


def _link(left, right, *, enabled=True):
    return create_document_relationship(
        source_document_id=left,
        target_document_id=right,
        relationship_type="related",
        provenance="user",
        project_to_paperless=enabled,
        reconcile_action_queue=False,
    )[0]


def _value(client, document_id, field):
    return next(
        (
            item["value"]
            for item in client.documents[document_id]["custom_fields"]
            if item["field"] == field
        ),
        [],
    )


@pytest.mark.asyncio
async def test_migration_requires_review_then_projects_direct_links(db):
    action = Action(document_id=1, document_title="Bill", action_type="PAY", title="Pay")
    db.add(action)
    db.flush()
    obligation = Obligation(primary_action_id=action.id)
    db.add(obligation)
    db.flush()
    db.add(
        ObligationDocument(
            obligation_id=obligation.id,
            document_id=1,
            source="action_queue",
        )
    )
    manual = ObligationDocument(
        obligation_id=obligation.id,
        document_id=3,
        source="user_link",
    )
    db.add(manual)
    db.commit()
    _link(1, 2)
    client = Paperless()

    blocked = await project_relationships_to_paperless(client, {1})
    assert blocked["error_code"] == "related_documents_migration_required"
    assert client.writes == []
    preview = await preview_related_migration(client)
    assert preview["review_pairs"] == [[1, 3]]
    assert [item["membership_id"] for item in preview["manual_memberships"]] == [manual.id]
    with pytest.raises(ValueError, match="Every review pair"):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[],
            discard_pairs=[],
            retain_memberships=[],
            discard_memberships=[],
        )
    assert client.writes == []
    with pytest.raises(ValueError, match="needs a direct relationship"):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[],
            discard_pairs=[[1, 3]],
            retain_memberships=[manual.id],
            discard_memberships=[],
        )
    assert client.writes == []

    result = await apply_related_migration(
        client,
        snapshot=preview["snapshot"],
        retain_pairs=[[1, 3]],
        discard_pairs=[],
        retain_memberships=[manual.id],
        discard_memberships=[],
    )
    assert result["synced"] is True
    assert _value(client, 1, 10) == [2, 3]
    assert _value(client, 1, 11) == []
    assert _value(client, 2, 10) == [1]
    assert _value(client, 3, 10) == [1]
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_stale_preview_and_partial_failure_are_safe_to_retry(db):
    _link(1, 2)
    client = Paperless()
    preview = await preview_related_migration(client)
    client.documents[3]["modified"] = "2"
    with pytest.raises(ValueError, match="inventory changed"):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[],
            discard_pairs=[[1, 3]],
            retain_memberships=[],
            discard_memberships=[],
        )
    assert client.writes == []

    preview = await preview_related_migration(client)
    client.fail_document = 2
    with pytest.raises(RuntimeError, match="unavailable"):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[],
            discard_pairs=[[1, 3]],
            retain_memberships=[],
            discard_memberships=[],
        )
    assert not migration_ready(client, client.fields)
    assert _value(client, 1, 10) == [2]
    client.fail_document = None
    retry = await preview_related_migration(client)
    await apply_related_migration(
        client,
        snapshot=retry["snapshot"],
        retain_pairs=[],
        discard_pairs=[],
        retain_memberships=[],
        discard_memberships=[],
    )
    assert _value(client, 2, 10) == [1]
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_migration_accounts_for_reciprocal_paperless_updates(db):
    _link(1, 2)
    client = Paperless()
    client.reciprocal = True
    client.documents[2]["custom_fields"] = [
        {"field": 10, "value": [1]},
        {"field": 11, "value": [1]},
    ]
    client.documents[3]["custom_fields"] = [{"field": 10, "value": [1]}]
    preview = await preview_related_migration(client)

    await apply_related_migration(
        client,
        snapshot=preview["snapshot"],
        retain_pairs=[[1, 3]],
        discard_pairs=[],
        retain_memberships=[],
        discard_memberships=[],
    )

    assert _value(client, 1, 11) == []
    assert _value(client, 2, 11) == []
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_migration_handles_multiple_reciprocal_updates_to_same_document(db):
    _link(1, 2)
    _link(1, 3)
    _link(2, 3)
    client = Paperless()
    client.reciprocal = True
    for document_id, other_ids in ((1, [2, 3]), (2, [1, 3]), (3, [1, 2])):
        client.documents[document_id]["custom_fields"] = [{"field": 11, "value": other_ids}]
    preview = await preview_related_migration(client)

    await apply_related_migration(
        client,
        snapshot=preview["snapshot"],
        retain_pairs=[],
        discard_pairs=[],
        retain_memberships=[],
        discard_memberships=[],
    )

    for document_id, other_ids in ((1, [2, 3]), (2, [1, 3]), (3, [1, 2])):
        assert _value(client, document_id, 10) == other_ids
        assert _value(client, document_id, 11) == []
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_reciprocal_update_does_not_hide_unrelated_document_changes(db):
    _link(1, 2)
    client = Paperless()
    client.reciprocal = True
    client.documents[2]["custom_fields"] = [
        {"field": 10, "value": [1]},
        {"field": 11, "value": [1]},
    ]
    client.documents[3]["custom_fields"] = [{"field": 10, "value": [1]}]

    def change_title(document_id, paperless):
        if document_id == 1:
            paperless.documents[2]["title"] = "Changed externally"

    client.after_write = change_title
    preview = await preview_related_migration(client)
    with pytest.raises(PaperlessRevisionConflict):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[[1, 3]],
            discard_pairs=[],
            retain_memberships=[],
            discard_memberships=[],
        )
    assert not migration_ready(client, client.fields)
    assert [document_id for document_id, _ in client.writes] == [1]


@pytest.mark.asyncio
async def test_opted_out_pair_cannot_be_reintroduced_by_migration(db):
    _link(1, 2, enabled=False)
    client = Paperless()
    preview = await preview_related_migration(client)
    with pytest.raises(ValueError, match="projection disabled"):
        await apply_related_migration(
            client,
            snapshot=preview["snapshot"],
            retain_pairs=[[1, 2]],
            discard_pairs=[[1, 3]],
            retain_memberships=[],
            discard_memberships=[],
        )
    assert client.writes == []
    assert not migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_new_installation_can_provision_without_a_migration(db):
    _link(1, 2)
    client = Paperless()
    client.fields = []
    for document in client.documents.values():
        document["custom_fields"] = []

    result = await project_relationships_to_paperless(client, {1, 2})

    assert result["synced"] is True
    assert _value(client, 1, 10) == [2]
    assert _value(client, 2, 10) == [1]
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_retiring_legacy_field_does_not_invalidate_migration(db):
    _link(1, 2)
    client = Paperless()
    preview = await preview_related_migration(client)
    await apply_related_migration(
        client,
        snapshot=preview["snapshot"],
        retain_pairs=[],
        discard_pairs=[[1, 3]],
        retain_memberships=[],
        discard_memberships=[],
    )
    client.fields = [field for field in client.fields if field["id"] != 11]
    assert migration_ready(client, client.fields)


@pytest.mark.asyncio
async def test_existing_target_field_requires_review_even_without_legacy_field(db):
    client = Paperless()
    client.fields = [client.fields[0]]
    for document in client.documents.values():
        document["custom_fields"] = [
            item for item in document["custom_fields"] if item["field"] != 11
        ]
    result = await project_relationships_to_paperless(client, {1})
    assert result["error_code"] == "related_documents_migration_required"
    assert client.writes == []
    preview = await preview_related_migration(client)
    assert preview["review_pairs"] == [[1, 2], [1, 3]]
