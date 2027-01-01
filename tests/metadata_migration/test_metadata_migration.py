from __future__ import annotations

import json
from pathlib import Path

import pytest
from click.testing import CliRunner

from doc_intelligence_hub.core.paperless import (
    PAPERLESS_METADATA_REGISTRY,
    MetadataFieldKey,
    PaperlessPage,
    resolve_metadata_schema,
)
from doc_intelligence_hub.modules.metadata_migration.cli import cli
from doc_intelligence_hub.modules.metadata_migration.models import (
    FieldDisposition,
    FieldReviewState,
    MigrationAction,
    MigrationResult,
    ProtectedRecord,
    ReasonCode,
)
from doc_intelligence_hub.modules.metadata_migration.service import (
    MIGRATION_KEYS,
    MetadataMigrationService,
)
from doc_intelligence_hub.modules.metadata_migration.state import SQLiteMigrationStateStore


def _definitions(*, include_provider: bool = True) -> list[dict]:
    definitions: list[dict] = []
    field_id = 10
    for key in MIGRATION_KEYS:
        spec = PAPERLESS_METADATA_REGISTRY[key]
        if key is MetadataFieldKey.PROVIDER_NAME and not include_provider:
            field_id += 2
            continue
        data_type = spec.compatible_types[0].value
        definitions.append({"id": field_id, "name": spec.canonical_name, "data_type": data_type})
        if spec.aliases:
            definitions.append(
                {
                    "id": field_id + 1,
                    "name": spec.aliases[0],
                    "data_type": data_type,
                }
            )
        field_id += 2
    return definitions


class FakeClient:
    base_url = "https://private.example.invalid"

    def __init__(self, definitions: list[dict], documents: list[dict]):
        self.definitions = definitions
        self.documents = {int(item["id"]): item for item in documents}
        self.created: list[dict] = []
        self.updates: list[tuple[int, list[dict]]] = []
        self.deleted: list[int] = []
        self.saved_views: list[dict] = []
        self.document_types: list[dict] = []
        self.workflows: list[dict] = []

    async def list_custom_fields(self) -> list[dict]:
        return self.definitions

    async def create_custom_field(self, definition: dict) -> dict:
        created = {"id": 100 + len(self.created), **definition}
        self.created.append(created)
        self.definitions.append(created)
        return created

    async def update_custom_field(self, field_id: int, data: dict) -> dict:
        raise AssertionError("Migration must not rename or mutate legacy definitions")

    async def delete_custom_field(self, field_id: int) -> None:
        self.deleted.append(field_id)
        self.definitions = [
            definition for definition in self.definitions if definition.get("id") != field_id
        ]

    async def list_saved_views(self) -> list[dict]:
        return self.saved_views

    async def list_document_types(self) -> list[dict]:
        return self.document_types

    async def list_workflows(self) -> list[dict]:
        return self.workflows

    async def iter_document_pages(self, *, page_size: int, cursor: str | None = None):
        documents = list(self.documents.values())
        start = int(cursor or "1") - 1
        for offset in range(start, len(documents), page_size):
            page_number = offset // page_size + 1
            next_cursor = str(page_number + 1) if offset + page_size < len(documents) else None
            yield PaperlessPage(
                tuple(documents[offset : offset + page_size]),
                next_cursor,
                len(documents),
            )

    async def get_document(self, document_id: int) -> dict:
        return self.documents[document_id]

    async def update_custom_fields_verified(
        self,
        document_id: int,
        custom_fields: list[dict],
        *,
        numeric_field_ids: set[int] | None = None,
    ) -> dict:
        self.updates.append((document_id, custom_fields))
        document = self.documents[document_id]
        values = {int(item["field"]): item["value"] for item in document.get("custom_fields", [])}
        values.update({int(item["field"]): item["value"] for item in custom_fields})
        document["custom_fields"] = [
            {"field": field_id, "value": value} for field_id, value in values.items()
        ]
        return document


def _provider_ids(definitions: list[dict]) -> tuple[int, int]:
    spec = PAPERLESS_METADATA_REGISTRY[MetadataFieldKey.PROVIDER_NAME]
    canonical = next(item["id"] for item in definitions if item["name"] == spec.canonical_name)
    alias = next(item["id"] for item in definitions if item["name"] == spec.aliases[0])
    return canonical, alias


@pytest.mark.asyncio
async def test_inventory_is_read_only_and_stdout_summary_is_redacted(tmp_path: Path):
    definitions = _definitions()
    canonical_id, alias_id = _provider_ids(definitions)
    client = FakeClient(
        definitions,
        [
            {
                "id": 7001,
                "title": "must-not-be-retained",
                "content": "must-not-be-retained",
                "custom_fields": [{"field": alias_id, "value": "Synthetic Provider"}],
            }
        ],
    )
    protected = tmp_path / "protected.json"

    summary = await MetadataMigrationService(client).inventory(
        batch_size=1, protected_output=protected
    )

    summary.started_at = "2026-01-01T05:52:10.270017+00:00"
    summary.finished_at = "2026-01-01T05:52:10.270017+00:00"
    serialized = summary.to_json()
    redacted_payload = json.loads(serialized)
    del redacted_payload["started_at"], redacted_payload["finished_at"]
    assert client.updates == []
    assert "7001" not in json.dumps(redacted_payload)
    assert "field_id" not in serialized
    assert "Synthetic Provider" not in serialized
    assert "private.example.invalid" not in serialized
    assert summary.redacted is True
    detailed = json.loads(protected.read_text(encoding="utf-8"))
    assert detailed["records"][2]["document_id"] == 7001
    assert "must-not-be-retained" not in protected.read_text(encoding="utf-8")


@pytest.mark.asyncio
async def test_backfill_is_dry_run_by_default_and_apply_is_canonical_only(tmp_path: Path):
    definitions = _definitions()
    canonical_id, alias_id = _provider_ids(definitions)
    document = {
        "id": 42,
        "custom_fields": [{"field": alias_id, "value": "Synthetic Provider"}],
    }
    client = FakeClient(definitions, [document])
    service = MetadataMigrationService(client)

    dry_run = await service.backfill(batch_size=10)
    assert dry_run.counts[MigrationResult.PROPOSED.value] == 1
    assert client.updates == []

    store = SQLiteMigrationStateStore(
        tmp_path / "migration.sqlite", allow_unverified_windows_permissions=True
    )
    applied = await service.backfill(
        apply=True,
        state_store=store,
        run_id="synthetic-run",
        batch_size=10,
    )

    assert applied.counts[MigrationResult.APPLIED.value] == 1
    assert client.updates == [(42, [{"field": canonical_id, "value": "Synthetic Provider"}])]
    assert {item["field"] for item in document["custom_fields"]} == {
        alias_id,
        canonical_id,
    }


@pytest.mark.asyncio
async def test_prepare_creates_only_unambiguous_missing_canonical_fields():
    definitions = _definitions(include_provider=False)
    client = FakeClient(definitions, [])

    await MetadataMigrationService(client).prepare(apply=True)

    assert [item["name"] for item in client.created] == ["Provider Name"]
    assert client.created[0]["data_type"] == "string"


@pytest.mark.asyncio
async def test_prepare_does_not_create_over_duplicate_canonical_fields():
    definitions = _definitions()
    spec = PAPERLESS_METADATA_REGISTRY[MetadataFieldKey.PROVIDER_NAME]
    definitions.append({"id": 999, "name": spec.canonical_name, "data_type": "string"})
    client = FakeClient(definitions, [])

    summary = await MetadataMigrationService(client).prepare(apply=True)

    assert client.created == []
    assert summary.counts[MigrationResult.REVIEW_REQUIRED.value] == 1


@pytest.mark.asyncio
async def test_inventory_marks_incompatible_schema_as_review_required():
    definitions = _definitions()
    spec = PAPERLESS_METADATA_REGISTRY[MetadataFieldKey.DATE_OF_SERVICE]
    definition = next(item for item in definitions if item["name"] == spec.canonical_name)
    definition["data_type"] = "integer"
    client = FakeClient(definitions, [])

    summary = await MetadataMigrationService(client).inventory()

    assert summary.counts[MigrationResult.REVIEW_REQUIRED.value] == 1
    assert summary.exit_status == 2


def test_idempotency_key_is_stable_across_numeric_write_representation():
    definitions = _definitions()
    spec = PAPERLESS_METADATA_REGISTRY[MetadataFieldKey.PATIENT_RESPONSIBILITY]
    canonical_id = next(item["id"] for item in definitions if item["name"] == spec.canonical_name)
    alias_id = next(item["id"] for item in definitions if item["name"] == spec.aliases[0])
    client = FakeClient(definitions, [])
    service = MetadataMigrationService(client)

    resolved = resolve_metadata_schema(definitions, MIGRATION_KEYS)
    proposed = next(
        item
        for item in service._plan_document(
            {"id": 9, "custom_fields": [{"field": alias_id, "value": "12.50"}]},
            resolved,
        )
        if item.stable_key == MetadataFieldKey.PATIENT_RESPONSIBILITY.value
    )
    after_write = next(
        item
        for item in service._plan_document(
            {
                "id": 9,
                "custom_fields": [
                    {"field": alias_id, "value": "12.50"},
                    {"field": canonical_id, "value": "12.500"},
                ],
            },
            resolved,
        )
        if item.stable_key == MetadataFieldKey.PATIENT_RESPONSIBILITY.value
    )

    assert proposed.idempotency_key == after_write.idempotency_key
    assert proposed.result is MigrationResult.PROPOSED
    assert after_write.result is MigrationResult.SKIPPED


def test_resume_refuses_changed_registry_or_configuration(tmp_path: Path):
    store = SQLiteMigrationStateStore(
        tmp_path / "migration.sqlite", allow_unverified_windows_permissions=True
    )
    store.start_run(
        "run-1",
        registry_digest="registry-a",
        config_digest="config-a",
        instance_digest="instance-a",
        mode="backfill",
    )
    record = ProtectedRecord(
        document_id=1,
        stable_key="provider_name",
        action=MigrationAction.BACKFILL_VALUE,
        result=MigrationResult.APPLIED,
        reason_code=ReasonCode.READY,
        idempotency_key="idempotent",
    )
    store.record_and_checkpoint("run-1", record, "2")
    assert (
        store.validate_resume(
            "run-1",
            registry_digest="registry-a",
            config_digest="config-a",
            instance_digest="instance-a",
            mode="backfill",
        )
        == "2"
    )
    with pytest.raises(ValueError, match="Resume refused"):
        store.validate_resume(
            "run-1",
            registry_digest="registry-b",
            config_digest="config-a",
            instance_digest="instance-a",
            mode="backfill",
        )
    with pytest.raises(ValueError, match="already exists"):
        store.start_run(
            "run-1",
            registry_digest="registry-a",
            config_digest="config-a",
            instance_digest="instance-a",
            mode="backfill",
        )


def test_latest_outcome_supersedes_review_in_reconciliation(tmp_path: Path):
    store = SQLiteMigrationStateStore(
        tmp_path / "migration.sqlite", allow_unverified_windows_permissions=True
    )
    store.start_run(
        "run-2",
        registry_digest="registry",
        config_digest="config",
        instance_digest="instance",
        mode="backfill",
    )
    review = ProtectedRecord(
        document_id=2,
        stable_key="provider_name",
        action=MigrationAction.REVIEW,
        result=MigrationResult.REVIEW_REQUIRED,
        reason_code=ReasonCode.VALUE_CONFLICT,
        idempotency_key="old-value",
    )
    applied = ProtectedRecord(
        document_id=2,
        stable_key="provider_name",
        action=MigrationAction.BACKFILL_VALUE,
        result=MigrationResult.APPLIED,
        reason_code=ReasonCode.READY,
        idempotency_key="corrected-value",
    )

    store.record_and_checkpoint("run-2", review, "1")
    store.record_and_checkpoint("run-2", applied, "1")

    totals, _ = store.sanitized_counts("run-2")
    assert totals == {MigrationResult.APPLIED.value: 1}
    assert (
        store.connection.execute(
            "SELECT COUNT(*) FROM migration_results WHERE run_id = 'run-2'"
        ).fetchone()[0]
        == 2
    )


def test_cli_apply_requires_single_writer_preflight(monkeypatch):
    monkeypatch.setenv("WRITE_TO_PAPERLESS", "true")
    runner = CliRunner()
    result = runner.invoke(
        cli,
        [
            "backfill",
            "--paperless-url",
            "https://synthetic.invalid",
            "--paperless-token",
            "synthetic-token",
            "--apply",
            "--external-writers-disabled",
            "--state-db",
            "state.sqlite",
        ],
    )
    assert result.exit_code != 0
    assert "WRITE_TO_PAPERLESS" in result.output


@pytest.mark.asyncio
async def test_field_review_classifies_keep_retire_alias_and_unmanaged_fields():
    definitions = [
        {"id": 1, "name": "Provider Name", "data_type": "string"},
        {"id": 2, "name": "di_provider_name", "data_type": "string"},
        {"id": 3, "name": "Action Type", "data_type": "select"},
        {"id": 4, "name": "EOB Match Score", "data_type": "decimal"},
        {"id": 5, "name": "Personal Notes", "data_type": "string"},
    ]
    client = FakeClient(
        definitions,
        [{"id": 10, "custom_fields": [{"field": 4, "value": "0.75"}]}],
    )
    client.saved_views = [
        {
            "id": 7,
            "filter_rules": [
                {
                    "rule_type": 42,
                    "value": json.dumps([["di_provider_name", "exists", True]]),
                }
            ],
        }
    ]

    summary = await MetadataMigrationService(client).review_fields()
    by_name = {field.field_name: field for field in summary.fields if field.deployed_count}

    assert by_name["Provider Name"].disposition is FieldDisposition.KEEP
    assert by_name["Provider Name"].state is FieldReviewState.RETAINED
    assert by_name["di_provider_name"].disposition is FieldDisposition.MIGRATE_THEN_RETIRE
    assert by_name["di_provider_name"].state is FieldReviewState.BLOCKED_DEPENDENCY
    assert by_name["Action Type"].disposition is FieldDisposition.RETIRE_WHEN_EMPTY
    assert by_name["Action Type"].state is FieldReviewState.ELIGIBLE
    assert by_name["EOB Match Score"].state is FieldReviewState.BLOCKED_POPULATED
    assert summary.unmanaged_fields == 1
    assert client.deleted == []


@pytest.mark.asyncio
async def test_field_retirement_deletes_only_empty_dependency_free_candidates():
    client = FakeClient(
        [
            {"id": 1, "name": "Action Type", "data_type": "select"},
            {"id": 2, "name": "Action Due Date", "data_type": "date"},
            {"id": 3, "name": "EOB Match Score", "data_type": "decimal"},
        ],
        [{"id": 10, "custom_fields": [{"field": 3, "value": "0.80"}]}],
    )
    client.document_types = [{"id": 9, "name": "Bill", "custom_fields": [2]}]

    summary = await MetadataMigrationService(client).review_fields(apply=True)
    by_name = {field.field_name: field for field in summary.fields if field.deployed_count}

    assert client.deleted == [1]
    assert by_name["Action Type"].state is FieldReviewState.DELETED
    assert by_name["Action Due Date"].state is FieldReviewState.BLOCKED_DEPENDENCY
    assert by_name["EOB Match Score"].state is FieldReviewState.BLOCKED_POPULATED
    assert summary.deleted_fields == 1


@pytest.mark.asyncio
async def test_field_retirement_clears_owl_covered_values_before_deletion():
    document = {
        "id": 10,
        "custom_fields": [{"field": 1, "value": "PAY"}],
    }
    client = FakeClient(
        [{"id": 1, "name": "Action Type", "data_type": "select"}],
        [document],
    )
    service = MetadataMigrationService(
        client,
        owl_document_coverage={MetadataFieldKey.LEGACY_ACTION_TYPE: {10}},
    )

    summary = await service.review_fields(apply=True)
    action_type = next(
        field
        for field in summary.fields
        if field.stable_key == MetadataFieldKey.LEGACY_ACTION_TYPE.value
    )

    assert client.updates == [(10, [{"field": 1, "value": None}])]
    assert client.deleted == [1]
    assert action_type.state is FieldReviewState.DELETED
    assert summary.cleared_document_values == 1


@pytest.mark.asyncio
async def test_action_analyzed_retirement_clears_action_queue_documents_before_deletion():
    document = {
        "id": 10,
        "custom_fields": [{"field": 1, "value": "2026-08-15"}],
    }
    client = FakeClient(
        [{"id": 1, "name": "Action Analyzed", "data_type": "date"}],
        [document],
    )
    service = MetadataMigrationService(
        client,
        owl_document_coverage={MetadataFieldKey.ACTION_ANALYZED: {10}},
    )

    summary = await service.review_fields(apply=True)
    action_analyzed = next(
        field
        for field in summary.fields
        if field.stable_key == MetadataFieldKey.ACTION_ANALYZED.value
    )

    assert client.updates == [(10, [{"field": 1, "value": None}])]
    assert client.deleted == [1]
    assert action_analyzed.state is FieldReviewState.DELETED
    assert summary.cleared_document_values == 1


@pytest.mark.asyncio
async def test_field_retirement_keeps_uncovered_values_without_explicit_discard():
    client = FakeClient(
        [{"id": 1, "name": "Action Type", "data_type": "select"}],
        [
            {"id": 10, "custom_fields": [{"field": 1, "value": "PAY"}]},
            {"id": 11, "custom_fields": [{"field": 1, "value": "RESPOND"}]},
        ],
    )
    service = MetadataMigrationService(
        client,
        owl_document_coverage={MetadataFieldKey.LEGACY_ACTION_TYPE: {10}},
    )

    summary = await service.review_fields(apply=True)
    action_type = next(
        field
        for field in summary.fields
        if field.stable_key == MetadataFieldKey.LEGACY_ACTION_TYPE.value
    )

    assert client.updates == [(10, [{"field": 1, "value": None}])]
    assert client.deleted == []
    assert action_type.state is FieldReviewState.BLOCKED_POPULATED
    assert action_type.non_empty_documents == 1
    assert action_type.uncovered_documents == 1


@pytest.mark.asyncio
async def test_explicit_discard_clears_uncovered_retired_values():
    client = FakeClient(
        [{"id": 1, "name": "Action Type", "data_type": "select"}],
        [{"id": 11, "custom_fields": [{"field": 1, "value": "RESPOND"}]}],
    )

    summary = await MetadataMigrationService(client).review_fields(
        apply=True,
        discard_retired_values=True,
    )

    assert client.updates == [(11, [{"field": 1, "value": None}])]
    assert client.deleted == [1]
    assert summary.cleared_document_values == 1


@pytest.mark.asyncio
async def test_field_review_reports_missing_required_select_options():
    client = FakeClient(
        [
            {
                "id": 1,
                "name": "Action Status",
                "data_type": "select",
                "extra_data": {
                    "select_options": [
                        {"id": 1, "label": "pending"},
                        {"id": 2, "label": "completed"},
                    ]
                },
            }
        ],
        [],
    )

    summary = await MetadataMigrationService(client).review_fields()
    action_status = next(
        field
        for field in summary.fields
        if field.stable_key == MetadataFieldKey.ACTION_STATUS.value
    )

    assert action_status.state is FieldReviewState.INCOMPATIBLE
    assert action_status.disposition is FieldDisposition.REVIEW_REQUIRED
    assert "missing_select_option" in action_status.diagnostic_codes
    assert summary.exit_status == 2


def test_retire_cli_apply_requires_protected_output(monkeypatch):
    monkeypatch.delenv("WRITE_TO_PAPERLESS", raising=False)
    runner = CliRunner()

    result = runner.invoke(
        cli,
        [
            "retire-fields",
            "--paperless-url",
            "https://synthetic.invalid",
            "--paperless-token",
            "synthetic-token",
            "--apply",
            "--external-writers-disabled",
        ],
    )

    assert result.exit_code != 0
    assert "--apply requires --protected-output" in result.output
