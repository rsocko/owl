import json
import sqlite3
from datetime import date

import pytest

from doc_intelligence_hub.modules.document_sources.database import SourceDatabase
from doc_intelligence_hub.modules.document_sources.models import (
    DocumentExpectationCreate,
    DocumentSeriesCreate,
    DocumentSeriesUpdate,
    DocumentSourceUpdate,
    ExternalSignalRelationshipUpdate,
    SeriesCorrection,
    SeriesMatchResolution,
    SourceReopenRequest,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    Cadence,
    ExpectationEvidence,
    FulfillmentRule,
)

DEPLOYMENT_ID = "paperless:test"


def _database(tmp_path) -> SourceDatabase:
    return SourceDatabase(tmp_path / "sources.db", DEPLOYMENT_ID)


def _sync_bank(database: SourceDatabase) -> None:
    database.sync_sources([{"id": 42, "name": "Example Bank"}])


def _series(database: SourceDatabase, *, kind: str = "statement"):
    return database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42,
            name="Checking 1234",
            kind=kind,
            document_ids=[101, 102],
        )
    )


def _expectation(
    database: SourceDatabase,
    series_id: str,
    *,
    kind: str = "statement",
    cadence_grace_period_days: int = 5,
    grace_period_days: int = 0,
):
    return database.create_expectation(
        DocumentExpectationCreate(
            source_correspondent_id=42,
            series_id=series_id,
            name="Monthly checking statement",
            kind=kind,
            expectation_mode="recurring",
            status="confirmed",
            cadence=Cadence(
                frequency="monthly",
                expected_day=5,
                grace_period_days=cadence_grace_period_days,
            ),
            monitoring_mode="presence",
            grace_period_days=grace_period_days,
            evidence=ExpectationEvidence(source="user"),
        )
    )


def test_dispositions_are_durable_and_waiting_reopens_only_for_evidence_or_due_date(
    tmp_path,
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        resolved = database.update_source(
            42,
            DocumentSourceUpdate(disposition="no_series_expected"),
        )
        assert resolved.review_state == "resolved"
        assert resolved.reopen_reasons == []

        database.sync_sources([{"id": 42, "name": "Example Bank"}])
        assert database.get_source(42).review_state == "resolved"

        reopened = database.reopen_source(
            42,
            SourceReopenRequest(reason="new_document", detail="Paperless document 99 arrived"),
        )
        assert reopened.review_state == "needs_review"
        assert reopened.reopen_reasons == ["new_document"]

        waiting = database.update_source(
            42,
            DocumentSourceUpdate(
                disposition="waiting_for_history",
                waiting_revisit_date=date(2026, 11, 1),
            ),
        )
        assert waiting.review_state == "resolved"
        assert database.reopen_due_waiting_sources(date(2026, 10, 31)) == 0
        assert database.reopen_due_waiting_sources(date(2026, 11, 1)) == 1
        assert database.get_source(42).reopen_reasons == ["waiting_revisit_due"]
    finally:
        database.close()


def test_source_and_expectation_external_links_are_independent(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source_only = database.set_external_relationship(
            "signal-1",
            ExternalSignalRelationshipUpdate(
                source_correspondent_id=42,
                resolution="linked",
                safe_label="Checking ending 1234",
            ),
        )
        assert source_only.expectation_ids == []
        assert database.list_expectations() == []

        series = _series(database)
        expectation = _expectation(database, series.id)
        linked = database.set_external_relationship(
            "signal-1",
            ExternalSignalRelationshipUpdate(
                source_correspondent_id=42,
                expectation_ids=[expectation.id],
                resolution="linked",
            ),
        )
        assert linked.expectation_ids == [expectation.id]

        database.sync_sources([{"id": 42, "name": "Example Bank"}, {"id": 84, "name": "Other"}])
        other_series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=84,
                name="Other",
                kind="statement",
            )
        )
        other_expectation = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=84,
                series_id=other_series.id,
                name="Other statement",
                kind="statement",
                expectation_mode="irregular",
                status="confirmed",
                evidence=ExpectationEvidence(source="user"),
            )
        )
        with pytest.raises(ValueError, match="selected source"):
            database.set_external_relationship(
                "signal-1",
                ExternalSignalRelationshipUpdate(
                    source_correspondent_id=42,
                    expectation_ids=[other_expectation.id],
                    resolution="linked",
                ),
            )
    finally:
        database.close()


def test_series_membership_changes_do_not_rewrite_expectation_policy(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        updated = database.update_series(
            series.id,
            DocumentSeriesUpdate(document_ids=[102, 103]),
        )
        persisted = database.get_expectation(expectation.id)

        assert updated.membership_revision == 2
        assert updated.document_ids == [102, 103]
        assert persisted.cadence == expectation.cadence
        assert persisted.monitoring_mode == "presence"
        assert database.get_source(42).reopen_reasons == ["series_membership_changed"]
    finally:
        database.close()


def test_membership_replacement_preserves_periods_and_rejects_removing_matches(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        database.record_series_member_period(series.id, 101, date(2026, 1, 31), "2026-01")
        database.update_series(series.id, DocumentSeriesUpdate(document_ids=[101, 103]))
        row = (
            database.connect()
            .execute(
                "SELECT document_date, period_key FROM document_series_members_v2 WHERE series_id = ? AND document_id = 101",
                (series.id,),
            )
            .fetchone()
        )
        assert tuple(row) == ("2026-01-31", "2026-01")
        with pytest.raises(ValueError, match="period match"):
            database.update_series(series.id, DocumentSeriesUpdate(document_ids=[103]))
        assert database.get_series(series.id).document_ids == [101, 103]
    finally:
        database.close()


def test_correction_previews_matches_and_rejects_stale_or_matched_changes(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        correction = SeriesCorrection(operation="remove", document_ids=[101])
        preview = database.preview_series_correction(series.id, correction)
        database.record_series_member_period(series.id, 101, date(2026, 1, 31), "2026-01")
        with pytest.raises(ValueError, match="changed"):
            database.apply_series_correction(series.id, correction, preview)
        preview = database.preview_series_correction(series.id, correction)
        assert preview["affected_matches"][0]["period_key"] == "2026-01"
        assert preview["can_apply"]
        with pytest.raises(ValueError, match="resolution"):
            database.apply_series_correction(series.id, correction, preview)
        assert database.get_series(series.id).document_ids == [101, 102]
        database.apply_series_correction(
            series.id,
            correction,
            preview,
            [SeriesMatchResolution(document_id=101, action="unmatch")],
        )
        assert database.get_series(series.id).document_ids == [102]
        journal = (
            database.connect()
            .execute("SELECT preview_json, resolutions_json FROM document_series_corrections")
            .fetchone()
        )
        assert json.loads(journal["preview_json"])["affected_matches"][0]["period_key"] == "2026-01"
        assert json.loads(journal["resolutions_json"]) == [
            {"document_id": 101, "action": "unmatch"}
        ]
    finally:
        database.close()


def test_move_matched_document_requires_explicit_resolution_and_rejects_occupied_period(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings",
                kind="statement",
                document_ids=[103],
            )
        )
        database.record_series_member_period(source.id, 101, date(2026, 1, 31), "2026-01")
        database.record_series_member_period(target.id, 103, date(2026, 1, 30), "2026-01")
        correction = SeriesCorrection(
            operation="move", document_ids=[101], target_series_id=target.id
        )
        preview = database.preview_series_correction(source.id, correction)
        with pytest.raises(ValueError, match="destination period"):
            database.apply_series_correction(
                source.id,
                correction,
                preview,
                [
                    SeriesMatchResolution(document_id=101, action="move"),
                ],
            )
        assert database.get_series(source.id).document_ids == [101, 102]
        assert database.get_series(target.id).document_ids == [103]
        database.apply_series_correction(
            source.id,
            correction,
            preview,
            [
                SeriesMatchResolution(document_id=101, action="unmatch"),
            ],
        )
        assert database.get_series(target.id).document_ids == [101, 103]
        assert database._member_periods(target.id)["2026-01"]["document_id"] == 103
    finally:
        database.close()


def test_move_period_match_to_free_target_preserves_match(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings",
                kind="statement",
                document_ids=[103],
            )
        )
        database.record_series_member_period(source.id, 101, date(2026, 1, 31), "2026-01")
        correction = SeriesCorrection(
            operation="move", document_ids=[101], target_series_id=target.id
        )
        preview = database.preview_series_correction(source.id, correction)
        database.apply_series_correction(
            source.id,
            correction,
            preview,
            [
                SeriesMatchResolution(document_id=101, action="move"),
            ],
        )
        matched = database._member_periods(target.id)["2026-01"]
        assert matched["document_id"] == 101
        assert matched["document_date"] == "2026-01-31"
    finally:
        database.close()


def test_merge_keeps_source_policy_and_unaffected_destination_matches(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings",
                kind="statement",
                document_ids=[103],
            )
        )
        policy = _expectation(database, source.id)
        database.record_series_member_period(source.id, 101, date(2026, 1, 31), "2026-01")
        database.record_series_member_period(target.id, 103, date(2026, 2, 28), "2026-02")
        correction = SeriesCorrection(
            operation="merge", document_ids=[101, 102], target_series_id=target.id
        )
        preview = database.preview_series_correction(source.id, correction)
        assert preview["expectations"][0]["id"] == policy.id
        database.apply_series_correction(
            source.id,
            correction,
            preview,
            [SeriesMatchResolution(document_id=101, action="move")],
        )
        assert database.get_series(source.id).document_ids == []
        assert database.get_expectation(policy.id).series_id == source.id
        assert set(database._member_periods(target.id)) == {"2026-01", "2026-02"}
    finally:
        database.close()


def test_correction_moves_unmatched_members_atomically_and_preserves_other_matches(
    tmp_path,
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings",
                kind="statement",
                document_ids=[103],
            )
        )
        database.record_series_member_period(source.id, 101, date(2026, 1, 31), "2026-01")
        database.record_series_member_period(target.id, 103, date(2026, 2, 28), "2026-02")
        correction = SeriesCorrection(
            operation="move", document_ids=[102], target_series_id=target.id
        )
        preview = database.preview_series_correction(source.id, correction)
        database.apply_series_correction(source.id, correction, preview)
        assert database.get_series(source.id).document_ids == [101]
        assert database.get_series(target.id).document_ids == [102, 103]
        assert database._member_periods(source.id)["2026-01"]["document_id"] == 101
        assert database._member_periods(target.id)["2026-02"]["document_id"] == 103
        with pytest.raises(ValueError):
            database.apply_series_correction(source.id, correction, preview)
    finally:
        database.close()


def test_split_rolls_back_on_failure_and_can_be_retried(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        correction = SeriesCorrection(operation="split", document_ids=[102], new_series_name="New")
        preview = database.preview_series_correction(source.id, correction)
        conn = database.connect()
        conn.execute(
            """CREATE TRIGGER fail_member_move BEFORE UPDATE OF series_id ON document_series_members_v2
               BEGIN SELECT RAISE(ABORT, 'injected failure'); END"""
        )
        conn.commit()
        with pytest.raises(sqlite3.IntegrityError, match="injected failure"):
            database.apply_series_correction(source.id, correction, preview)
        assert len(database.list_series()) == 1
        assert database.get_series(source.id).document_ids == [101, 102]
        conn.execute("DROP TRIGGER fail_member_move")
        conn.commit()
        result = database.apply_series_correction(source.id, correction, preview)
        assert database.get_series(source.id).document_ids == [101]
        assert database.get_series(result["target_series_id"]).document_ids == [102]
    finally:
        database.close()


def test_correction_rejects_overlaps_and_cross_source_moves(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        with pytest.raises(ValueError, match="already belongs"):
            database.create_series(
                DocumentSeriesCreate(
                    source_correspondent_id=42,
                    name="Overlap",
                    kind="statement",
                    document_ids=[101],
                )
            )
        database.sync_sources([{"id": 42, "name": "Example Bank"}, {"id": 84, "name": "Other"}])
        target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=84,
                name="Other",
                kind="statement",
            )
        )
        with pytest.raises(ValueError, match="different document sources"):
            database.preview_series_correction(
                source.id,
                SeriesCorrection(operation="move", document_ids=[101], target_series_id=target.id),
            )
        assert database.get_series(source.id).document_ids == [101, 102]
    finally:
        database.close()


def test_expectation_eligibility_requires_source_disposition_and_monitoring_policy(
    tmp_path,
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        recurring = _expectation(database, series.id)
        assert database.expectation_is_coverage_eligible(recurring.id) is False

        configured = database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )
        assert configured.review_state == "resolved"
        assert database.expectation_is_coverage_eligible(recurring.id) is True

        irregular = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=series.id,
                name="Recognized but not monitored",
                kind="statement",
                expectation_mode="irregular",
                status="confirmed",
                evidence=ExpectationEvidence(source="user"),
            )
        )
        assert database.expectation_is_coverage_eligible(irregular.id) is False
    finally:
        database.close()


def test_source_defined_expectation_can_monitor_and_be_fulfilled_without_series(
    tmp_path,
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        expectation = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=None,
                name="Annual account tax form",
                kind="tax_document",
                expectation_mode="periodic",
                status="confirmed",
                cadence=Cadence(frequency="annual", expected_day=15),
                monitoring_mode="presence",
                importance="important",
                fulfillment_rule=FulfillmentRule(match_series=False),
                evidence=ExpectationEvidence(
                    source="user",
                    reason_codes=["user_defined_without_series"],
                ),
                acquisition_notes="Download it from the account portal.",
            )
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        assert database.expectation_is_coverage_eligible(expectation.id) is True
        assert database.get_expectation(expectation.id).acquisition_notes == (
            "Download it from the account portal."
        )

        occurrence = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 10, 20),
                horizon_start=date(2026, 1, 1),
            )
            if item.expectation_id == expectation.id
        )
        assert occurrence.state == "missing"

        fulfilled = database.reassign_occurrence_document(
            occurrence.id,
            501,
            date(2026, 1, 14),
            as_of=date(2026, 10, 20),
        )
        assert fulfilled.state == "fulfilled"
        assert fulfilled.fulfilled_document_id == 501
        assert 501 in database.occurrence_assigned_document_ids()
        with pytest.raises(ValueError, match="confirmed document"):
            database.reassign_occurrence_document(
                occurrence.id,
                502,
                date(2026, 1, 14),
                as_of=date(2026, 10, 20),
            )
        assert database.get_occurrence_detail(occurrence.id).occurrence.fulfilled_document_id == 501
        replaced = database.reassign_occurrence_document(
            occurrence.id,
            502,
            date(2026, 1, 14),
            as_of=date(2026, 10, 20),
            replace_existing=True,
        )
        assert replaced.fulfilled_document_id == 502

        refreshed = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 10, 20),
                horizon_start=date(2026, 1, 1),
            )
            if item.expectation_id == expectation.id
        )
        assert refreshed.state == "fulfilled"
        assert refreshed.fulfilled_document_id == 502
        assert database.get_occurrence_detail(refreshed.id).recent_document_ids == [502]
    finally:
        database.close()


def test_skipping_coverage_is_explicit_reversible_and_never_fulfills(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        occurrence = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 10, 20),
                horizon_start=date(2026, 9, 1),
            )
            if item.period_key == "2026-09"
        )
        assert occurrence.expectation_id == expectation.id
        assert occurrence.state == "missing"

        assigned_before = database.occurrence_assigned_document_ids()
        skipped = database.set_occurrence_skipped(occurrence.id, True)
        assert skipped.state == "skipped"
        assert skipped.fulfilled_document_id is None
        assert database.occurrence_assigned_document_ids() == assigned_before
        assert database.set_occurrence_skipped(occurrence.id, True).state == "skipped"
        refreshed = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 10, 20),
                horizon_start=date(2026, 9, 1),
            )
            if item.id == occurrence.id
        )
        assert refreshed.state == "skipped"

        restored = database.set_occurrence_skipped(occurrence.id, False)
        assert restored.state == "missing"
        assert database.set_occurrence_skipped(occurrence.id, False).state == "missing"

        database.add_series_members(series.id, [501])
        fulfilled = database.reassign_occurrence_document(
            occurrence.id,
            501,
            date(2026, 9, 30),
            as_of=date(2026, 10, 20),
        )
        assert fulfilled.state == "fulfilled_late"
        with pytest.raises(ValueError, match="only missing occurrences can be skipped"):
            database.set_occurrence_skipped(occurrence.id, True)
    finally:
        database.close()


def test_coverage_reassignment_preserves_membership_in_other_series(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        existing_series = _series(database)
        target_series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings 5678",
                kind="statement",
                document_ids=[],
            )
        )
        expectation = _expectation(database, target_series.id)
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )
        database.add_series_members(existing_series.id, [501])
        database.record_series_member_period(
            existing_series.id,
            501,
            date(2026, 8, 31),
            "2026-08",
        )
        occurrence = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 10, 20),
                horizon_start=date(2026, 9, 1),
            )
            if item.expectation_id == expectation.id and item.period_key == "2026-09"
        )

        with pytest.raises(ValueError, match="belongs to another series"):
            database.reassign_occurrence_document(
                occurrence.id,
                501,
                date(2026, 9, 30),
                as_of=date(2026, 10, 20),
            )

        assert 501 in database.get_series(existing_series.id).document_ids
        assert 501 not in database.get_series(target_series.id).document_ids
        member = database.connect().execute(
            """SELECT period_key FROM document_series_members_v2
               WHERE series_id = ? AND document_id = ?""",
            (existing_series.id, 501),
        ).fetchone()
        assert member["period_key"] == "2026-08"
    finally:
        database.close()


def test_cross_kind_coverage_evaluates_missing_fulfilled_and_unmonitored(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        statement_series = _series(database)
        statement = _expectation(database, statement_series.id)
        tax_series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Annual tax form",
                kind="tax_document",
                document_ids=[201],
            )
        )
        tax = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=tax_series.id,
                name="Annual tax form",
                kind="tax_document",
                expectation_mode="periodic",
                status="confirmed",
                cadence=Cadence(frequency="annual", expected_day=15),
                evidence=ExpectationEvidence(source="user"),
            )
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )
        database.record_series_member_period(
            statement_series.id,
            101,
            date(2026, 9, 4),
            "2026-09",
        )

        coverage = database.evaluate_coverage(
            date(2026, 10, 20),
            horizon_start=date(2026, 9, 1),
        )
        by_key = {(item.expectation_id, item.period_key): item for item in coverage}

        assert by_key[(statement.id, "2026-09")].state == "fulfilled"
        assert by_key[(statement.id, "2026-10")].state == "missing"
        assert by_key[(tax.id, "2026")].state == "unmonitored"
        assert {item.kind for item in coverage} == {"statement", "tax_document"}
    finally:
        database.close()


def test_equal_grace_values_preserve_additive_legacy_semantics(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        equal_windows = _expectation(
            database,
            series.id,
            cadence_grace_period_days=7,
            grace_period_days=7,
        )
        distinct = _expectation(
            database,
            series.id,
            cadence_grace_period_days=2,
            grace_period_days=5,
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        grace_end = {
            item.expectation_id: item
            for item in database.evaluate_coverage(
                date(2026, 9, 19),
                horizon_start=date(2026, 9, 1),
            )
        }
        assert grace_end[equal_windows.id].due_end == date(2026, 9, 12)
        assert grace_end[equal_windows.id].state == "due_soon"

        distinct_grace_end = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 9, 12),
                horizon_start=date(2026, 9, 1),
            )
            if item.expectation_id == distinct.id
        )
        assert grace_end[distinct.id].due_end == date(2026, 9, 7)
        assert distinct_grace_end.state == "due_soon"

        after_grace = {
            item.expectation_id: item
            for item in database.evaluate_coverage(
                date(2026, 9, 20),
                horizon_start=date(2026, 9, 1),
            )
        }
        assert after_grace[equal_windows.id].state == "missing"
        assert after_grace[distinct.id].state == "missing"
        stored = database.get_expectation(equal_windows.id)
        assert stored.cadence.grace_period_days == 7
        assert stored.grace_period_days == 7
    finally:
        database.close()


def test_new_policy_uses_one_grace_field_without_double_counting(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(
            database,
            series.id,
            cadence_grace_period_days=0,
            grace_period_days=7,
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        grace_end = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 9, 12),
                horizon_start=date(2026, 9, 1),
            )
            if item.expectation_id == expectation.id
        )
        assert grace_end.due_end == date(2026, 9, 5)
        assert grace_end.state == "due_soon"
        after_grace = next(
            item
            for item in database.evaluate_coverage(
                date(2026, 9, 13),
                horizon_start=date(2026, 9, 1),
            )
            if item.expectation_id == expectation.id
        )
        assert after_grace.state == "missing"
        stored = database.get_expectation(expectation.id)
        assert stored.cadence.grace_period_days == 0
        assert stored.grace_period_days == 7
    finally:
        database.close()
