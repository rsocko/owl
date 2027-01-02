import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from datetime import date
from threading import Barrier

import pytest

from doc_intelligence_hub.modules.document_sources import database as source_database_module
from doc_intelligence_hub.modules.document_sources.database import (
    CoverageAssignmentConflict,
    GuidedSetupRejected,
    SourceDatabase,
)
from doc_intelligence_hub.modules.document_sources.models import (
    DocumentExpectationCreate,
    DocumentExpectationUpdate,
    DocumentSeriesCreate,
    DocumentSeriesUpdate,
    DocumentSourceUpdate,
    ExternalSignalRelationshipUpdate,
    GuidedSeriesSetup,
    GuidedSeriesSetupResult,
    RecognitionConflict,
    SeriesCorrection,
    SeriesMatchResolution,
    SourceReopenRequest,
)
from doc_intelligence_hub.modules.document_sources.recognition import review_recognition
from doc_intelligence_hub.modules.statements.correspondent_models import (
    Cadence,
    CadenceAnchor,
    CalendarRule,
    ExpectationEvidence,
    FulfillmentRule,
)

DEPLOYMENT_ID = "paperless:test"


@pytest.mark.parametrize(
    "scope_check", ["", ", CHECK (correspondent_id IS NOT NULL OR document_type_id IS NOT NULL)"]
)
def test_naming_rule_migration_preserves_existing_rules_and_exceptions(tmp_path, scope_check):
    path = tmp_path / "sources.db"
    with sqlite3.connect(path) as conn:
        conn.executescript(f"""
            CREATE TABLE document_title_rules (
                id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, name TEXT NOT NULL,
                correspondent_id INTEGER, document_type_id INTEGER, convention_json TEXT NOT NULL,
                created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                {scope_check}
            );
            CREATE UNIQUE INDEX idx_document_title_rules_scope
                ON document_title_rules(deployment_id, COALESCE(correspondent_id, 0), COALESCE(document_type_id, 0));
            CREATE TABLE document_title_rule_exceptions (
                deployment_id TEXT NOT NULL, rule_id TEXT NOT NULL REFERENCES document_title_rules(id) ON DELETE CASCADE,
                document_id INTEGER NOT NULL, preview_id TEXT NOT NULL,
                PRIMARY KEY (deployment_id, rule_id, document_id)
            );
            INSERT INTO document_title_rules VALUES ('r', 'paperless:test', 'Old', 42, NULL, '{{}}', 'now', 'now');
            INSERT INTO document_title_rule_exceptions VALUES ('paperless:test', 'r', 101, 'evidence');
        """)
    database = SourceDatabase(path, DEPLOYMENT_ID)
    conn = database.connect()
    rule = conn.execute("SELECT * FROM document_title_rules WHERE id = 'r'").fetchone()
    assert rule["mode"] == "matching"
    assert rule["correspondent_id"] == 42
    assert (
        conn.execute("SELECT preview_id FROM document_title_rule_exceptions").fetchone()[0]
        == "evidence"
    )
    assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    database.close()


def test_global_naming_migration_preserves_tag_rules_manual_patterns_and_exceptions(tmp_path):
    path = tmp_path / "sources.db"
    with sqlite3.connect(path) as conn:
        conn.executescript("""
            CREATE TABLE document_title_rules (
                id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, name TEXT NOT NULL,
                correspondent_id INTEGER, document_type_id INTEGER,
                mode TEXT NOT NULL DEFAULT 'matching', match_tag_id INTEGER,
                match_tag_mode TEXT NOT NULL DEFAULT 'exact',
                convention_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                CHECK (mode = 'manual' OR correspondent_id IS NOT NULL
                       OR document_type_id IS NOT NULL OR match_tag_id IS NOT NULL)
            );
            CREATE TABLE document_title_rule_exceptions (
                deployment_id TEXT NOT NULL, rule_id TEXT NOT NULL REFERENCES document_title_rules(id) ON DELETE CASCADE,
                document_id INTEGER NOT NULL, preview_id TEXT NOT NULL, rule_updated_at TEXT,
                PRIMARY KEY (deployment_id, rule_id, document_id)
            );
            INSERT INTO document_title_rules VALUES
                ('tag', 'paperless:test', 'Tag', NULL, 3, 'matching', 5, 'descendant', '{}', 'created', 'updated'),
                ('manual', 'paperless:test', 'Manual', NULL, NULL, 'manual', NULL, 'exact', '{}', 'created', 'updated');
            INSERT INTO document_title_rule_exceptions VALUES ('paperless:test', 'tag', 101, 'evidence', 'updated');
        """)
    database = SourceDatabase(path, DEPLOYMENT_ID)
    conn = database.connect()
    assert tuple(
        conn.execute("SELECT * FROM document_title_rules WHERE id = 'tag'").fetchone()
    ) == (
        "tag",
        DEPLOYMENT_ID,
        "Tag",
        None,
        3,
        "matching",
        5,
        "descendant",
        "{}",
        "created",
        "updated",
    )
    assert (
        conn.execute("SELECT mode FROM document_title_rules WHERE id = 'manual'").fetchone()[0]
        == "manual"
    )
    assert tuple(conn.execute("SELECT * FROM document_title_rule_exceptions").fetchone()) == (
        DEPLOYMENT_ID,
        "tag",
        101,
        "evidence",
        "updated",
    )
    with conn:
        conn.execute("""INSERT INTO document_title_rules
            (id, deployment_id, name, convention_json, created_at, updated_at)
            VALUES ('global', 'paperless:test', 'Everything else', '{}', 'now', 'now')""")
    with pytest.raises(sqlite3.IntegrityError), conn:
        conn.execute("""INSERT INTO document_title_rules
            (id, deployment_id, name, convention_json, created_at, updated_at)
            VALUES ('duplicate', 'paperless:test', 'Duplicate', '{}', 'now', 'now')""")
    assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    database.close()
    database = SourceDatabase(path, DEPLOYMENT_ID)
    assert (
        database.connect().execute("SELECT COUNT(*) FROM document_title_rules").fetchone()[0] == 3
    )
    database.close()


def _database(tmp_path) -> SourceDatabase:
    return SourceDatabase(tmp_path / "sources.db", DEPLOYMENT_ID)


def _confirm(database, occurrence_id, document_id, document_date, **kwargs):
    return database.reassign_occurrence_document(
        occurrence_id,
        document_id,
        document_date,
        document={
            "id": document_id,
            "correspondent": 42,
            "created": document_date.isoformat(),
            "tags": [],
            "document_type": None,
        },
        **kwargs,
    )


def _confirm_period(
    database,
    occurrence_id,
    document_id,
    document_date,
    primary_id,
    expected_primary,
    expected_ids,
    **kwargs,
):
    detail = database.get_occurrence_detail(occurrence_id)
    ids = {document_id, primary_id}
    documents = {
        item: {"id": item, "correspondent": 42, "created": document_date.isoformat(), "tags": []}
        for item in ids
    }
    return database.confirm_occurrence_document(
        occurrence_id,
        document_id,
        primary_id,
        expected_primary,
        expected_ids,
        documents=documents,
        document_dates={item: document_date for item in ids},
        reviewed_recognitions={
            item: review_recognition(detail.expectation, documents[item], document_date)
            for item in ids
        },
        acknowledged_conflicts={item: [] for item in ids},
        covered_dates={item: None for item in ids},
        **kwargs,
    )


def _sync_bank(database: SourceDatabase) -> None:
    database.sync_sources([{"id": 42, "name": "Example Bank"}])


def test_historical_disposition_migrates_existing_sources_and_references(tmp_path, monkeypatch):
    schema = source_database_module._SCHEMA
    monkeypatch.setattr(
        source_database_module, "_SCHEMA", schema.replace(", 'historical_only'", "")
    )
    migrate_source_dispositions = SourceDatabase._migrate_source_dispositions
    monkeypatch.setattr(
        SourceDatabase, "_migrate_source_dispositions", staticmethod(lambda conn: None)
    )
    database = _database(tmp_path)
    _sync_bank(database)
    database.update_source(42, DocumentSourceUpdate(disposition="no_series_expected", notes="Old"))
    series = _series(database)
    database.close()
    monkeypatch.setattr(
        SourceDatabase, "_migrate_source_dispositions", staticmethod(migrate_source_dispositions)
    )
    monkeypatch.setattr(source_database_module, "_SCHEMA", schema)

    database = _database(tmp_path)
    try:
        conn = database.connect()
        assert database.get_source(42).notes == "Old"
        assert database.get_series(series.id).source_correspondent_id == 42
        assert conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
        assert conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_document_sources_queue'"
        ).fetchone()
        assert conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'document_expectations_insert'"
        ).fetchone()
        assert (
            database.update_source(
                42, DocumentSourceUpdate(disposition="historical_only", notes="Closed")
            ).disposition
            == "historical_only"
        )
    finally:
        database.close()


def _use_legacy_expectation_table(conn: sqlite3.Connection) -> dict[str, str]:
    conn.execute("CREATE TABLE source_expectations_legacy AS SELECT * FROM source_expectations")
    conn.execute("DROP VIEW source_expectations")
    conn.execute("ALTER TABLE source_expectations_legacy RENAME TO source_expectations")
    return {
        row["id"]: row["id"]
        for row in conn.execute("SELECT id FROM source_expectations").fetchall()
    }


def _create_legacy_signal_expectation_links(conn: sqlite3.Connection) -> None:
    conn.execute(
        """CREATE TABLE external_signal_expectation_links (
               deployment_id TEXT NOT NULL, signal_id TEXT NOT NULL,
               expectation_id TEXT NOT NULL, created_at TEXT NOT NULL,
               PRIMARY KEY (deployment_id, signal_id, expectation_id)
           )"""
    )


def test_series_schedule_convention_persists_without_inference(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    _expectation(database, series.id, frequency="annual", anchor_month=3)
    database.close()

    database = _database(tmp_path)
    restored_series = database.get_series(series.id)
    assert restored_series.schedule is not None
    assert restored_series.schedule.covered_period_convention is None
    assert restored_series.schedule.cadence.anchor.month == 3
    updated = database.update_expectation(
        series.id, DocumentExpectationUpdate(acquisition_notes="Portal")
    )
    assert updated.covered_period_convention is None
    assert updated.cadence.anchor.month == 3
    assert updated.acquisition_notes == "Portal"
    database.close()

    database = _database(tmp_path)
    try:
        restored = database.get_series(series.id).schedule
        assert restored is not None
        assert restored.acquisition_notes == "Portal"
        assert restored.covered_period_convention is None
    finally:
        database.close()


def test_legacy_acquisition_is_copied_per_series_and_stays_independent(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    first = _empty_series(database, "Checking")
    second = _empty_series(database, "Savings")
    _expectation(database, first.id)
    _expectation(database, second.id)
    conn = database.connect()
    with conn:
        conn.execute("""CREATE TABLE acquisition_sources (
            id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, channel TEXT,
            delivery_mode TEXT, instructions TEXT, portal_url TEXT
        )""")
        conn.execute(
            "INSERT INTO acquisition_sources VALUES (?, ?, ?, ?, ?, ?)",
            (
                "portal",
                DEPLOYMENT_ID,
                "portal_manual",
                "pull",
                "Shared instructions",
                "https://bank.example",
            ),
        )
        conn.execute(
            """UPDATE document_series_v2 SET schedule_json = json_set(
                json_remove(schedule_json, '$.acquisition'), '$.acquisition_source_id', 'portal',
                '$.acquisition_notes', name) WHERE id IN (?, ?)""",
            (first.id, second.id),
        )
    database.close()

    database = _database(tmp_path)
    checking = database.get_series(first.id).schedule
    savings = database.get_series(second.id).schedule
    assert checking.acquisition.portal_url == "https://bank.example"
    assert checking.acquisition.instructions == "Shared instructions"
    assert checking.acquisition_notes == "Checking"
    assert savings.acquisition_notes == "Savings"
    with database.connect() as conn:
        conn.execute(
            "UPDATE document_expectations SET importance = 'important' WHERE id = ?",
            (second.id,),
        )
    assert database.get_series(second.id).schedule.acquisition.portal_url == "https://bank.example"
    database.update_expectation(
        first.id,
        DocumentExpectationUpdate(
            acquisition={"channel": "email_manual", "delivery_mode": "pull"},
            acquisition_source_id=None,
        ),
    )
    with database.connect() as conn:
        conn.execute("UPDATE acquisition_sources SET portal_url = 'https://changed.example'")
    database.close()

    database = _database(tmp_path)
    try:
        assert database.get_series(first.id).schedule.acquisition.channel == "email_manual"
        assert (
            database.get_series(second.id).schedule.acquisition.portal_url == "https://bank.example"
        )
    finally:
        database.close()


def test_reopening_source_database_does_not_change_schema_on_each_connection(tmp_path):
    database = _database(tmp_path)
    with database.connect() as conn:
        conn.execute("""CREATE TABLE acquisition_sources (
            id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, channel TEXT,
            delivery_mode TEXT, instructions TEXT, portal_url TEXT
        )""")
    observer = sqlite3.connect(database.path)
    version = observer.execute("PRAGMA data_version").fetchone()[0]
    other = _database(tmp_path)
    try:
        other.connect()
        assert observer.execute("PRAGMA data_version").fetchone()[0] == version
    finally:
        other.close()
        observer.close()
        database.close()


def test_series_acquisition_rejects_credential_bearing_portal_url():
    with pytest.raises(ValueError, match="portal_url"):
        DocumentExpectationUpdate(
            acquisition={
                "channel": "portal_manual",
                "delivery_mode": "pull",
                "portal_url": "https://bank.example/login?token=secret",
            }
        )


def test_missing_legacy_acquisition_remains_visible_without_blocking_note_edits(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _empty_series(database, "Checking")
    _expectation(database, series.id)
    with database.connect() as conn:
        conn.execute(
            """UPDATE document_series_v2 SET schedule_json = json_set(
                json_remove(schedule_json, '$.acquisition'), '$.acquisition_source_id', 'missing')
               WHERE id = ?""",
            (series.id,),
        )
    updated = database.update_expectation(
        series.id, DocumentExpectationUpdate(acquisition_notes="Preserved guidance")
    )
    assert updated.acquisition is None
    assert updated.acquisition_source_id == "missing"
    assert updated.acquisition_notes == "Preserved guidance"
    database.close()


def _series(database: SourceDatabase, *, kind: str = "statement"):
    return database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42,
            name="Checking 1234",
            kind=kind,
            document_ids=[101, 102],
        )
    )


def _empty_series(database: SourceDatabase, name: str):
    return database.create_series(
        DocumentSeriesCreate(
            source_correspondent_id=42,
            name=name,
            kind="statement",
            document_ids=[],
        )
    )


def _expectation(
    database: SourceDatabase,
    series_id: str,
    *,
    kind: str = "statement",
    frequency: str = "monthly",
    anchor_month: int | None = None,
    calendar_rule: CalendarRule | None = None,
    cadence_grace_period_days: int = 5,
    grace_period_days: int = 0,
    expected_days: list[int] | None = None,
    start_date: date | None = None,
):
    return database.create_expectation(
        DocumentExpectationCreate(
            source_correspondent_id=42,
            series_id=series_id,
            kind=kind,
            expectation_mode="recurring",
            status="confirmed",
            cadence=Cadence(
                frequency=frequency,
                expected_day=5,
                expected_days=expected_days,
                start_date=start_date,
                grace_period_days=cadence_grace_period_days,
                anchor=(
                    CadenceAnchor(version=1, month=anchor_month)
                    if anchor_month is not None
                    else None
                ),
            ),
            calendar_rule=calendar_rule,
            monitoring_mode="presence",
            grace_period_days=grace_period_days,
            fulfillment_rule=FulfillmentRule(match_kind=False, match_calendar_period=False),
            evidence=ExpectationEvidence(source="user"),
        )
    )


def test_twice_monthly_paycheck_periods_follow_two_configured_days(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Paycheck",
                kind="paycheck",
                document_ids=[],
            )
        )
        expectation = _expectation(
            database,
            series.id,
            kind="paycheck",
            frequency="semi_monthly",
            expected_days=[1, 15],
        )

        periods = database._periods(expectation, date(2026, 1, 1), date(2026, 2, 28))

        assert [period[0] for period in periods] == [
            "2026-01-01",
            "2026-01-15",
            "2026-02-01",
            "2026-02-15",
        ]
    finally:
        database.close()


def test_biweekly_paycheck_periods_follow_first_payday_anchor(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Paycheck",
                kind="paycheck",
                document_ids=[],
            )
        )
        expectation = _expectation(
            database,
            series.id,
            kind="paycheck",
            frequency="biweekly",
            start_date=date(2026, 1, 2),
        )

        periods = database._periods(expectation, date(2026, 1, 10), date(2026, 2, 1))
        overlapping_window = database._periods(expectation, date(2026, 1, 5), date(2026, 1, 17))

        assert [period[0] for period in periods] == ["2026-01-16", "2026-01-30"]
        assert [period[0] for period in overlapping_window] == ["2026-01-02", "2026-01-16"]
    finally:
        database.close()


def test_series_exposes_one_schedule_and_rejects_another(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        assert database.get_series(series.id).schedule is None
        policy = _expectation(database, series.id)
        schedule = database.get_series(series.id).schedule
        assert schedule is not None
        assert schedule.expectation_mode == policy.expectation_mode
        assert schedule.cadence == policy.cadence
        assert database.get_expectation(series.id).name == series.name
        with pytest.raises(ValueError, match="already has a schedule"):
            _expectation(database, series.id)
        assert "series_id" not in DocumentExpectationUpdate.model_fields
    finally:
        database.close()


def test_series_schedule_is_inline_and_history_references_series(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        _expectation(database, series.id)
        conn = database.connect()
        expectation_schema = conn.execute(
            "SELECT type FROM sqlite_master WHERE name = 'source_expectations'"
        ).fetchone()
        assert expectation_schema["type"] == "view"
        assert conn.execute(
            "SELECT schedule_json FROM document_series_v2 WHERE id = ?", (series.id,)
        ).fetchone()["schedule_json"]
        assert (
            conn.execute(
                "SELECT \"table\" FROM pragma_foreign_key_list('coverage_occurrences') "
                "WHERE \"from\" = 'expectation_id'"
            ).fetchone()[0]
            == "document_series_v2"
        )
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        database.close()


def test_series_schedule_migration_rolls_back_on_failure(tmp_path, monkeypatch):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    _expectation(database, series.id)
    with database.connect() as conn:
        conn.execute("UPDATE document_source_schema_version SET version = 7")
    database.close()

    def fail(conn):
        conn.execute("UPDATE document_series_v2 SET name = 'unfinished'")
        raise RuntimeError("migration interrupted")

    monkeypatch.setattr(SourceDatabase, "_migrate_series_policy_into_series", staticmethod(fail))
    database = _database(tmp_path)
    with pytest.raises(RuntimeError, match="migration interrupted"):
        database.connect()
    conn = sqlite3.connect(database.path)
    try:
        assert conn.execute("SELECT version FROM document_source_schema_version").fetchone()[0] == 7
        assert conn.execute("SELECT name FROM document_series_v2").fetchone()[0] == "Checking 1234"
    finally:
        conn.close()
        database.close()


@pytest.mark.parametrize("legacy_table", ["source_expectations", "document_expectations"])
@pytest.mark.parametrize("with_history", [True, False])
@pytest.mark.parametrize("interrupt", [True, False])
def test_schedule_migration_rebuilds_coverage_tables_with_match_triggers(
    tmp_path, legacy_table, with_history, interrupt, monkeypatch
):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    _expectation(database, series.id)
    conn = database.connect()
    with conn:
        conn.execute(
            """INSERT INTO coverage_schedule_matches
               (expectation_id, period_key, document_id, document_date, provenance, updated_at)
               VALUES (?, '2026-01', 101, '2026-01-05', 'confirmed', 'now')""",
            (series.id,),
        )
    database.close()

    with sqlite3.connect(database.path) as conn:
        conn.execute("PRAGMA foreign_keys = OFF")
        trigger_sql = [
            row[0]
            for row in conn.execute(
                """SELECT sql FROM sqlite_master WHERE type = 'trigger'
                   AND name IN ('coverage_schedule_match_document_insert',
                                'coverage_schedule_match_document_update')"""
            )
        ]
        assert len(trigger_sql) == 2
        conn.execute("DROP TRIGGER coverage_schedule_match_document_insert")
        conn.execute("DROP TRIGGER coverage_schedule_match_document_update")
        conn.execute(f"CREATE TABLE legacy_expectations AS SELECT * FROM {legacy_table}")
        if with_history:
            conn.execute("UPDATE legacy_expectations SET id = 'legacy-schedule'")
        else:
            conn.execute("DELETE FROM legacy_expectations")
        conn.execute(f"DROP VIEW {legacy_table}")
        conn.execute(f"ALTER TABLE legacy_expectations RENAME TO {legacy_table}")
        for table in ("coverage_schedule_matches", "coverage_schedule_documents"):
            sql = conn.execute(
                "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", (table,)
            ).fetchone()[0]
            rows = conn.execute(f"SELECT * FROM {table}").fetchall() if with_history else []
            rows = [("legacy-schedule", *row[1:]) for row in rows]
            legacy_sql = sql.replace(
                "REFERENCES document_series_v2(id)", f"REFERENCES {legacy_table}(id)"
            )
            conn.execute(f"DROP TABLE {table}")
            conn.execute(legacy_sql)
            if rows:
                placeholders = ", ".join("?" for _ in rows[0])
                conn.executemany(f"INSERT INTO {table} VALUES ({placeholders})", rows)
        for sql in trigger_sql:
            conn.execute(sql)
        if legacy_table == "source_expectations":
            conn.execute("UPDATE document_source_schema_version SET version = 8")
        else:
            conn.execute(
                "CREATE TABLE correspondent_profiles "
                "(deployment_id TEXT, correspondent_id INTEGER, current_name TEXT)"
            )
            if with_history:
                conn.execute(
                    "UPDATE document_series_v2 SET schedule_json = NULL WHERE id = ?",
                    (series.id,),
                )

    database = _database(tmp_path)
    try:
        if interrupt:
            original = source_database_module._drop_match_document_triggers

            def fail_after_dropping_triggers(conn):
                original(conn)
                raise RuntimeError("migration interrupted")

            with monkeypatch.context() as patch:
                patch.setattr(
                    source_database_module,
                    "_drop_match_document_triggers",
                    fail_after_dropping_triggers,
                )
                with pytest.raises(RuntimeError, match="migration interrupted"):
                    database.connect()
            database.close()
            with sqlite3.connect(database.path) as conn:
                assert (
                    conn.execute(
                        "SELECT count(*) FROM sqlite_master WHERE type = 'trigger' "
                        "AND name IN ('coverage_schedule_match_document_insert', "
                        "'coverage_schedule_match_document_update')"
                    ).fetchone()[0]
                    == 2
                )
                assert conn.execute(f"SELECT count(*) FROM {legacy_table}").fetchone()[0] == int(
                    with_history
                )
                assert conn.execute("SELECT count(*) FROM coverage_schedule_documents").fetchone()[
                    0
                ] == int(with_history)
            database = _database(tmp_path)
        conn = database.connect()
        assert database.list_sources()[0].correspondent_id == 42
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
        if with_history:
            assert (
                conn.execute(
                    "SELECT document_id FROM coverage_schedule_documents WHERE expectation_id = ?",
                    (series.id,),
                ).fetchone()[0]
                == 101
            )
        with conn:
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, provenance, updated_at)
                   VALUES (?, '2026-02', 102, 'confirmed', 'now')""",
                (series.id,),
            )
        assert (
            conn.execute(
                """SELECT document_id FROM coverage_schedule_documents
               WHERE expectation_id = ? AND period_key = '2026-02'""",
                (series.id,),
            ).fetchone()[0]
            == 102
        )
        with conn:
            conn.execute(
                """UPDATE coverage_schedule_matches SET document_id = 103
                   WHERE expectation_id = ? AND period_key = '2026-02'""",
                (series.id,),
            )
        assert (
            conn.execute(
                """SELECT document_id FROM coverage_schedule_documents
               WHERE expectation_id = ? AND document_id = 103""",
                (series.id,),
            ).fetchone()[0]
            == 103
        )
    finally:
        database.close()


def test_migration_review_pauses_monitoring_and_rejects_nonmember_matches(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        policy = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        with database.connect() as conn:
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, reason)
                   VALUES (?, ?, ?, 'multiple_schedules')""",
                (DEPLOYMENT_ID, series.id, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                   VALUES (?, '2020-01', 999, '2020-01-05', 'confirmed', 'now')""",
                (policy.id,),
            )
        assert not database.expectation_is_coverage_eligible(policy.id)
        with pytest.raises(ValueError, match="not series members"):
            database.complete_series_migration_review(series.id)
        database.add_series_members(series.id, [999])
        assert not database.complete_series_migration_review(series.id).migration_review_required
        assert database.expectation_is_coverage_eligible(policy.id)
    finally:
        database.close()


def test_discard_migrated_series_removes_only_its_history(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        kept = _series(database)
        migrated = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Legacy",
                kind="statement",
            )
        )
        policy = _expectation(database, migrated.id)
        conn = database.connect()
        with conn:
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, reason)
                   VALUES (?, ?, ?, 'standalone_schedule')""",
                (DEPLOYMENT_ID, migrated.id, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_occurrences
                   (id, deployment_id, expectation_id, period_key, due_start, due_end, state,
                    evaluated_at) VALUES ('old-occurrence', ?, ?, '2020-01', '2020-01-01',
                                          '2020-01-31', 'unverified', 'now')""",
                (DEPLOYMENT_ID, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_recognition_events
                   (id, occurrence_id, document_id, event_type, decision_json, created_at)
                   VALUES ('old-event', 'old-occurrence', 100, 'pending', '{}', 'now')"""
            )
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, provenance, updated_at)
                   VALUES (?, '2020-01', 100, 'confirmed', 'now')""",
                (policy.id,),
            )
        with pytest.raises(ValueError, match="awaiting migration review"):
            database.discard_migrated_series(kept.id)
        database.add_series_members(migrated.id, [999])
        with pytest.raises(ValueError, match="Remove or move"):
            database.discard_migrated_series(migrated.id)
        database.update_series(migrated.id, DocumentSeriesUpdate(document_ids=[]))
        database.discard_migrated_series(migrated.id)
        assert database.get_series(migrated.id) is None
        assert database.get_expectation(policy.id) is None
        assert database.get_series(kept.id).document_ids == [101, 102]
        assert conn.execute("SELECT COUNT(*) FROM coverage_recognition_events").fetchone()[0] == 0
        assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
    finally:
        database.close()


def test_series_deletion_is_guarded_atomic_and_replayable(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        other = _empty_series(database, "Other")
        _expectation(database, series.id)
        conn = database.connect()
        with conn:
            conn.execute("""CREATE TABLE external_document_candidates (
                id TEXT PRIMARY KEY, deployment_id TEXT, expectation_id TEXT,
                outcome TEXT, reviewed_at TEXT, reviewed_source_generation TEXT,
                FOREIGN KEY (expectation_id) REFERENCES document_series_v2(id) ON DELETE RESTRICT
            )""")
            conn.execute("""CREATE TABLE external_candidate_expectations (
                deployment_id TEXT, candidate_id TEXT, expectation_id TEXT, sort_order INTEGER,
                FOREIGN KEY (expectation_id) REFERENCES document_series_v2(id) ON DELETE RESTRICT
            )""")
            conn.execute(
                "INSERT INTO external_document_candidates VALUES ('candidate', ?, ?, 'mapped', 'now', 'v1')",
                (DEPLOYMENT_ID, series.id),
            )
            conn.executemany(
                "INSERT INTO external_candidate_expectations VALUES (?, 'candidate', ?, ?)",
                [(DEPLOYMENT_ID, series.id, 0), (DEPLOYMENT_ID, other.id, 1)],
            )
            conn.execute(
                "INSERT INTO document_series_members_v2 (series_id, document_id, created_at) VALUES (?, 101, 'now')",
                (other.id,),
            )
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, reason)
                   VALUES (?, ?, ?, 'standalone_schedule')""",
                (DEPLOYMENT_ID, series.id, series.id),
            )
            conn.execute(
                """INSERT INTO document_series_legacy_aliases
                   (deployment_id, legacy_id, series_id, created_at) VALUES (?, 'legacy', ?, 'now')""",
                (DEPLOYMENT_ID, series.id),
            )
            conn.execute(
                """INSERT INTO coverage_occurrences
                   (id, deployment_id, expectation_id, period_key, due_start, due_end, state, evaluated_at)
                   VALUES ('delete-occurrence', ?, ?, '2020-01', '2020-01-01', '2020-01-31', 'unverified', 'now')""",
                (DEPLOYMENT_ID, series.id),
            )
            conn.execute(
                """INSERT INTO coverage_recognition_events
                   (id, occurrence_id, document_id, event_type, decision_json, created_at)
                   VALUES ('delete-event', 'delete-occurrence', 101, 'pending', '{}', 'now')"""
            )
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, provenance, updated_at)
                   VALUES (?, '2020-01', 101, 'confirmed', 'now')""",
                (series.id,),
            )
        preview = database.preview_series_deletion(series.id)
        assert preview["member_document_ids"] == [101, 102]
        assert preview["impact"]["members"] == 2
        assert preview["impact"]["recognition_events"] == 1
        assert preview["impact"]["aliases"] == 1
        database.add_series_members(series.id, [103])
        with pytest.raises(ValueError, match="Preview deletion again"):
            database.delete_series(series.id, preview["revision"])
        preview = database.preview_series_deletion(series.id)
        with conn:
            conn.execute("""CREATE TRIGGER prevent_test_deletion BEFORE DELETE ON document_series_v2
                            BEGIN SELECT RAISE(ABORT, 'test rollback'); END""")
        with pytest.raises(sqlite3.IntegrityError, match="test rollback"):
            database.delete_series(series.id, preview["revision"])
        assert database.get_series(series.id).document_ids == [101, 102, 103]
        with conn:
            conn.execute("DROP TRIGGER prevent_test_deletion")
        database.delete_series(series.id, preview["revision"])
        database.delete_series(series.id, preview["revision"])
        assert database.get_series(series.id) is None
        assert database.get_series(other.id).document_ids == [101]
        candidate = conn.execute("SELECT * FROM external_document_candidates").fetchone()
        assert candidate["expectation_id"] == other.id
        assert candidate["outcome"] == "mapped"
        assert (
            conn.execute("SELECT COUNT(*) FROM external_candidate_expectations").fetchone()[0] == 1
        )
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    finally:
        database.close()


def test_deleted_setup_cannot_be_replayed_but_a_new_setup_can_use_its_documents(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        setup = GuidedSeriesSetup(
            request_id="old-setup",
            series=DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Checking",
                kind="record",
                document_ids=[101],
            ),
        )
        original = database.create_guided_setup(setup)
        preview = database.preview_series_deletion(original.series.id)
        database.delete_series(original.series.id, preview["revision"])
        for retry in (
            lambda: database.create_guided_setup(setup),
            lambda: database.find_guided_setup(setup),
            lambda: database.get_guided_setup(setup.request_id),
        ):
            with pytest.raises(ValueError, match="deleted series"):
                retry()
        assert database.list_series() == []
        replacement = database.create_guided_setup(
            setup.model_copy(update={"request_id": "new-setup"})
        )
        assert replacement.series.id != original.series.id
        assert replacement.series.document_ids == [101]
    finally:
        database.close()


def test_add_members_checks_only_requested_documents_without_materializing_other_series(
    tmp_path, monkeypatch
):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        _empty_series(database, "Other")
        monkeypatch.setattr(
            database,
            "list_series",
            lambda *args: pytest.fail("Membership checks must not load all series"),
        )
        assert database.add_series_members(series.id, [103]).document_ids == [101, 102, 103]
    finally:
        database.close()


def test_cross_correspondent_membership_guard_and_legacy_overlap_removal(tmp_path):
    database = _database(tmp_path)
    try:
        database.sync_sources([{"id": 42, "name": "A"}, {"id": 43, "name": "B"}])
        source = _series(database)
        target = database.create_series(
            DocumentSeriesCreate(source_correspondent_id=43, name="B", kind="statement")
        )
        with pytest.raises(ValueError, match="another reviewed series"):
            database.add_series_members(target.id, [101])
        conn = database.connect()
        with conn:
            conn.execute(
                "INSERT INTO document_series_members_v2 (series_id, document_id, created_at) VALUES (?, 101, 'now')",
                (target.id,),
            )
        assert database.get_series(source.id).overlapping_document_ids == [101]
        assert database.get_series(target.id).overlapping_document_ids == [101]
        correction = SeriesCorrection(operation="remove", document_ids=[101])
        preview = database.preview_series_correction(source.id, correction)
        database.apply_series_correction(source.id, correction, preview)
        assert database.get_series(source.id).document_ids == [102]
        assert database.get_series(target.id).document_ids == [101]
        assert database.get_series(target.id).overlapping_document_ids == []
    finally:
        database.close()


def test_series_membership_uniqueness_is_scoped_to_deployment(tmp_path):
    database = _database(tmp_path)
    other_deployment = SourceDatabase(database.path, "paperless:other")
    try:
        _sync_bank(database)
        _sync_bank(other_deployment)
        _series(database)
        other = _series(other_deployment)
        assert other.document_ids == [101, 102]
        assert other.overlapping_document_ids == []
    finally:
        database.close()
        other_deployment.close()


def test_series_queue_cleanup_preserves_shared_members_evidence_and_other_deployments(tmp_path):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore

    database = _database(tmp_path)
    other_deployment = SourceDatabase(database.path, "paperless:other")
    store = CoveredDatesStore(database.path, DEPLOYMENT_ID)
    try:
        _sync_bank(database)
        _sync_bank(other_deployment)
        source = _series(database)
        other = _empty_series(database, "Other")
        _series(other_deployment)
        conn = database.connect()
        with conn:
            conn.execute(
                "INSERT INTO document_series_members_v2 VALUES (?, 101, NULL, NULL, 'now')",
                (other.id,),
            )
            conn.execute(
                "INSERT INTO covered_date_evidence VALUES (?, 101, '{}')", (DEPLOYMENT_ID,)
            )
            conn.execute(
                "INSERT INTO covered_date_background_retry VALUES (?, 101, 3, NULL, 'failed', 'token')",
                (DEPLOYMENT_ID,),
            )
        database.update_series(source.id, DocumentSeriesUpdate(document_ids=[101]))
        assert (
            conn.execute(
                "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 102",
                (DEPLOYMENT_ID,),
            ).fetchone()
            is None
        )
        assert conn.execute(
            "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 102",
            ("paperless:other",),
        ).fetchone()
        preview = database.preview_series_deletion(source.id)
        database.delete_series(source.id, preview["revision"])
        assert conn.execute(
            "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 101",
            (DEPLOYMENT_ID,),
        ).fetchone()
        with pytest.raises(RuntimeError, match="rollback"):
            with conn:
                conn.execute(
                    "DELETE FROM document_series_members_v2 WHERE series_id = ?", (other.id,)
                )
                raise RuntimeError("rollback")
        assert conn.execute(
            "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 101",
            (DEPLOYMENT_ID,),
        ).fetchone()
        database.delete_series(other.id, database.preview_series_deletion(other.id)["revision"])
        assert (
            conn.execute(
                "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 101",
                (DEPLOYMENT_ID,),
            ).fetchone()
            is None
        )
        assert conn.execute(
            "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 101",
            ("paperless:other",),
        ).fetchone()
        assert conn.execute("SELECT COUNT(*) FROM covered_date_evidence").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM covered_date_background_retry").fetchone()[0] == 1
        with conn:
            conn.execute(
                "INSERT INTO covered_date_series_queue (deployment_id, document_id) VALUES (?, 999)",
                (DEPLOYMENT_ID,),
            )
        store.queue_series_backlog()
        assert (
            conn.execute(
                "SELECT 1 FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 999",
                (DEPLOYMENT_ID,),
            ).fetchone()
            is None
        )
    finally:
        store.close()
        database.close()
        other_deployment.close()


def test_removed_and_readded_member_cannot_be_completed_by_an_old_analysis(tmp_path):
    from doc_intelligence_hub.modules.document_sources.covered_dates_store import CoveredDatesStore

    database = _database(tmp_path)
    store = CoveredDatesStore(database.path, DEPLOYMENT_ID)
    try:
        _sync_bank(database)
        series = _series(database)
        old_generation = next(
            item[1] for item in store.pending_series_documents() if item[0] == 101
        )
        assert store.claim_lease("test", 60)
        database.update_series(series.id, DocumentSeriesUpdate(document_ids=[102]))
        with pytest.raises(ValueError, match="no longer members"):
            store.enqueue_series_documents([101], force=True, series_id=series.id)
        database.add_series_members(series.id, [101])
        store.finish_series_document(101, old_generation, "test")
        pending = {item[0]: item[1] for item in store.pending_series_documents()}
        assert pending[101] > old_generation
        store.release_lease("test")
    finally:
        store.close()
        database.close()


def test_series_queue_sequence_migrates_existing_generations(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    conn = database.connect()
    with conn:
        conn.execute("DROP TRIGGER covered_date_series_member_added_v2")
        conn.execute("DROP TABLE covered_date_series_queue_sequence")
        conn.execute("UPDATE covered_date_series_queue SET generation = 50 WHERE document_id = 101")
        conn.execute("""CREATE TRIGGER covered_date_series_member_added
                        AFTER INSERT ON document_series_members_v2 BEGIN
                            UPDATE covered_date_series_queue SET generation = generation + 1
                            WHERE document_id = NEW.document_id;
                        END""")
    database.close()
    database = _database(tmp_path)
    try:
        database.update_series(series.id, DocumentSeriesUpdate(document_ids=[102]))
        database.add_series_members(series.id, [101])
        row = (
            database.connect()
            .execute(
                "SELECT generation FROM covered_date_series_queue WHERE deployment_id = ? AND document_id = 101",
                (DEPLOYMENT_ID,),
            )
            .fetchone()
        )
        assert row[0] > 50
        assert (
            database.connect()
            .execute(
                "SELECT 1 FROM sqlite_master WHERE type = 'trigger' AND name = 'covered_date_series_member_added'"
            )
            .fetchone()
            is None
        )
    finally:
        database.close()


def test_guarded_schedule_update_preserves_other_fields_and_rejects_stale(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        schedule = _expectation(database, series.id)
        updated = database.update_expectation(
            schedule.id,
            DocumentExpectationUpdate(importance="important"),
            expected_updated_at=schedule.updated_at,
        )
        assert updated.importance == "important"
        assert updated.cadence == schedule.cadence
        with pytest.raises(ValueError, match="schedule changed"):
            database.update_expectation(
                schedule.id,
                DocumentExpectationUpdate(grace_period_days=3),
                expected_updated_at=schedule.updated_at,
            )
        assert database.get_expectation(schedule.id) == updated
    finally:
        database.close()


def test_series_assignments_distinguish_all_history_and_unverified_candidates(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        database.record_series_member_period(series.id, 101, date(2020, 1, 4), "2020-01")
        policy = _expectation(database, series.id)
        conn = database.connect()
        with conn:
            conn.execute(
                """UPDATE document_series_v2
                   SET schedule_json = json_set(schedule_json, '$.status', 'retired')
                   WHERE id = ?""",
                (policy.id,),
            )
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                   VALUES (?, '2021-01', 101, '2021-01-05', 'confirmed', 'now')""",
                (policy.id,),
            )
            conn.execute(
                """INSERT INTO coverage_schedule_documents
                   (expectation_id, period_key, document_id, document_date, updated_at)
                   VALUES (?, '2021-01', 102, '2021-01-05', 'now')""",
                (policy.id,),
            )
            conn.execute(
                """INSERT INTO coverage_schedule_documents
                   (expectation_id, period_key, document_id, document_date, updated_at)
                   VALUES (?, '2023-01', 999, '2023-01-05', 'now')""",
                (policy.id,),
            )
            conn.execute(
                """INSERT INTO coverage_occurrences
                   (id, deployment_id, expectation_id, period_key, due_start, due_end, state,
                    evaluated_at) VALUES ('matched', ?, ?, '2021-01', '2021-01-01',
                                         '2021-01-31', 'fulfilled', 'now')""",
                (DEPLOYMENT_ID, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_occurrences
                   (id, deployment_id, expectation_id, period_key, due_start, due_end, state,
                    evaluated_at) VALUES ('pending', ?, ?, '2022-01', '2022-01-01',
                                          '2022-01-31', 'unverified', 'now')""",
                (DEPLOYMENT_ID, policy.id),
            )
            conn.execute(
                """INSERT INTO coverage_recognition_pending
                   (occurrence_id, document_id, document_date, review_json, created_at, updated_at)
                   VALUES ('pending', 102, '2022-01-05', '{}', 'now', 'now')"""
            )
        assignments = database.series_assignments(series.id)
        first, second, nonmember = assignments
        assert first["legacy_period"]["period_key"] == "2020-01"
        assert first["confirmed"][0]["period_key"] == "2021-01"
        assert first["confirmed"][0]["occurrence_id"] == "matched"
        assert first["confirmed"][0]["schedule_status"] == "retired"
        assert second["confirmed"] == []
        assert second["candidates"][0]["period_key"] == "2021-01"
        assert second["candidates"][0]["occurrence_id"] == "matched"
        assert second["pending"][0]["period_key"] == "2022-01"
        assert second["pending"][0]["occurrence_id"] == "pending"
        assert not nonmember["is_member"]
        assert nonmember["candidates"][0]["occurrence_id"] is None
        empty = _empty_series(database, "Empty")
        queries = []
        conn.set_trace_callback(queries.append)
        try:
            aggregate = {
                group["series_id"]: group["assignments"]
                for group in database.all_series_assignments()
            }
        finally:
            conn.set_trace_callback(None)
        assert aggregate == {series.id: assignments, empty.id: []}
        assert sum(query.lstrip().upper().startswith("SELECT") for query in queries) == 5
        other = SourceDatabase(database.path, "other-deployment")
        try:
            other.sync_sources([{"id": 42, "name": "Other"}])
            other_series = _empty_series(other, "Other")
            assert other.all_series_assignments() == [
                {"series_id": other_series.id, "assignments": []}
            ]
            assert {group["series_id"] for group in database.all_series_assignments()} == {
                series.id,
                empty.id,
            }
        finally:
            other.close()
    finally:
        database.close()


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


def test_source_and_series_external_links_are_independent(tmp_path) -> None:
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
        assert source_only.series_ids == []
        assert database.list_expectations() == []

        series = _series(database)
        second_series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Savings statements",
                kind="statement",
            )
        )
        _expectation(database, series.id)
        linked = database.set_external_relationship(
            "signal-1",
            ExternalSignalRelationshipUpdate(
                source_correspondent_id=42,
                series_ids=[series.id, second_series.id],
                resolution="linked",
            ),
        )
        assert set(linked.series_ids) == {series.id, second_series.id}
        assert set(database.get_external_relationship("signal-1").series_ids) == {
            series.id,
            second_series.id,
        }

        database.sync_sources([{"id": 42, "name": "Example Bank"}, {"id": 84, "name": "Other"}])
        other_series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=84,
                name="Other",
                kind="statement",
            )
        )
        database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=84,
                series_id=other_series.id,
                kind="statement",
                expectation_mode="irregular",
                status="confirmed",
                evidence=ExpectationEvidence(source="user"),
            )
        )
        with pytest.raises(ValueError, match="series links"):
            database.set_external_relationship(
                "signal-1",
                ExternalSignalRelationshipUpdate(
                    source_correspondent_id=42,
                    series_ids=[other_series.id],
                    resolution="linked",
                ),
            )
    finally:
        database.close()


def test_series_payment_settings_persist_without_changing_membership(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    updated = database.update_series(
        series.id,
        DocumentSeriesUpdate(paid_from_account_id="account-1", expected_payment_mode="autopay"),
    )
    assert updated.membership_revision == series.membership_revision
    assert updated.document_ids == series.document_ids
    database.close()
    database = _database(tmp_path)
    try:
        persisted = database.get_series(series.id)
        assert persisted.paid_from_account_id == "account-1"
        assert persisted.expected_payment_mode == "autopay"
        updated = database.update_series(
            series.id, DocumentSeriesUpdate(expected_payment_mode="not_applicable")
        )
        assert updated.paid_from_account_id == "account-1"
        assert updated.expected_payment_mode == "not_applicable"
        kind_updated = database.update_series(series.id, DocumentSeriesUpdate(kind="invoice"))
        assert kind_updated.kind == "invoice"
        assert database.get_series(series.id).kind == "invoice"
        database.close()
        database = _database(tmp_path)
        assert database.get_series(series.id).expected_payment_mode == "not_applicable"
        cleared = database.update_series(
            series.id, DocumentSeriesUpdate(paid_from_account_id=None, expected_payment_mode=None)
        )
        assert cleared.paid_from_account_id is None
        assert cleared.expected_payment_mode is None
    finally:
        database.close()


def test_series_payment_settings_migrate_existing_database(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    with database.connect() as conn:
        conn.execute("ALTER TABLE document_series_v2 DROP COLUMN paid_from_account_id")
        conn.execute("ALTER TABLE document_series_v2 DROP COLUMN expected_payment_mode")
    database.close()
    database = _database(tmp_path)
    try:
        migrated = database.get_series(series.id)
        assert migrated.document_ids == series.document_ids
        assert migrated.paid_from_account_id is None
        assert migrated.expected_payment_mode is None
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
        database.record_series_member_period(source.id, 101, date(2026, 1, 31), "2026-01")
        database.record_series_member_period(target.id, 103, date(2026, 2, 28), "2026-02")
        policy = _expectation(database, source.id)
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
        database.dismiss_period_suggestion(source.id, 102, "2026-01")
        preview = database.preview_series_correction(source.id, correction)
        database.apply_series_correction(source.id, correction, preview)
        assert database.get_series(source.id).document_ids == [101]
        assert database.get_series(target.id).document_ids == [102, 103]
        assert database.series_assignments(target.id)[0]["dismissed_period_suggestions"] == []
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


def test_correction_rejects_overlaps_and_cross_source_moves_but_allows_cross_kind_moves(
    tmp_path,
) -> None:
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
        same_source_target = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Tax documents",
                kind="tax_document",
            )
        )
        preview = database.preview_series_correction(
            source.id,
            SeriesCorrection(
                operation="move",
                document_ids=[101],
                target_series_id=same_source_target.id,
            ),
        )
        assert preview["can_apply"]
        assert database.get_series(source.id).document_ids == [101, 102]
    finally:
        database.close()


@pytest.mark.parametrize("member", [True, False])
def test_removing_a_deleted_document_clears_its_periods(tmp_path, member):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        document_id = 101 if member else 999
        conn = database.connect()
        with conn:
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                   VALUES (?, '2026-01', ?, '2026-01-05', 'confirmed', 'v1')""",
                (expectation.id, document_id),
            )

        removed = database.remove_deleted_document(document_id)

        assert removed["periods"] == [
            {
                "series_name": "Checking 1234",
                "period_key": "2026-01",
                "is_primary": True,
                "is_only": True,
            }
        ]
        assert database.get_series(series.id).document_ids == ([102] if member else [101, 102])
        for table in ("coverage_schedule_matches", "coverage_schedule_documents"):
            assert conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0
        assert database.remove_deleted_document(document_id) == {"series": [], "periods": []}
    finally:
        database.close()


@pytest.mark.parametrize("operation", ["remove", "move", "split", "merge"])
def test_correction_resolves_schedule_matches_and_preserves_others(tmp_path, operation):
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
        first = _expectation(database, source.id)
        other = _expectation(database, target.id)
        conn = database.connect()
        with conn:
            conn.executemany(
                """INSERT INTO coverage_schedule_matches
                   (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                   VALUES (?, ?, ?, ?, 'confirmed', ?)""",
                [
                    (first.id, "2026-01", 101, "2026-01-05", "v1"),
                    (first.id, "2026-02", 102, "2026-02-05", "v1"),
                    (other.id, "2026-01", 103, "2026-01-05", "v1"),
                ],
            )
        correction = SeriesCorrection(
            operation=operation,
            document_ids=[101, 102] if operation == "merge" else [101],
            target_series_id=target.id if operation in {"move", "merge"} else None,
            new_series_name="New" if operation == "split" else None,
        )
        preview = database.preview_series_correction(source.id, correction)
        assert {item["expectation_id"] for item in preview["affected_schedule_matches"]} == {
            first.id
        }
        resolutions = [
            SeriesMatchResolution(
                document_id=101, expectation_id=first.id, period_key="2026-01", action="unmatch"
            ),
        ]
        if operation == "merge":
            resolutions.append(
                SeriesMatchResolution(
                    document_id=102, expectation_id=first.id, period_key="2026-02", action="unmatch"
                )
            )
        with pytest.raises(ValueError, match="every affected"):
            database.apply_series_correction(source.id, correction, preview, resolutions[:-1])
        invalid = [item.model_copy(update={"action": "move"}) for item in resolutions]
        with pytest.raises(ValueError, match="cannot be moved"):
            database.apply_series_correction(source.id, correction, preview, invalid)
        result = database.apply_series_correction(source.id, correction, preview, resolutions)
        remaining = conn.execute(
            "SELECT expectation_id, period_key, document_id FROM coverage_schedule_matches"
        ).fetchall()
        assert (other.id, "2026-01", 103) in [tuple(row) for row in remaining]
        assert ((first.id, "2026-02", 102) in [tuple(row) for row in remaining]) == (
            operation != "merge"
        )
        events = conn.execute(
            "SELECT event_type, expectation_id FROM coverage_schedule_match_events"
        ).fetchall()
        assert len(events) == len(resolutions)
        assert all(row["event_type"] == "unmatched" for row in events)
        journal = conn.execute(
            "SELECT preview_json, resolutions_json FROM document_series_corrections"
        ).fetchone()
        assert len(json.loads(journal["preview_json"])["affected_schedule_matches"]) == len(
            resolutions
        )
        assert len(json.loads(journal["resolutions_json"])) == len(resolutions)
        assert database.get_expectation(first.id).series_id == source.id
        if operation != "remove":
            assert 101 in database.get_series(result["target_series_id"]).document_ids
    finally:
        database.close()


def test_schedule_match_changes_invalidate_preview_and_failure_rolls_back(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        source = _series(database)
        policy = _expectation(database, source.id)
        correction = SeriesCorrection(operation="remove", document_ids=[101])
        initial = database.preview_series_correction(source.id, correction)
        conn = database.connect()
        with conn:
            conn.execute(
                """INSERT INTO coverage_schedule_matches VALUES (?, ?, ?, ?, ?, ?)""",
                (policy.id, "2026-01", 101, "2026-01-05", "confirmed", "v1"),
            )
        with pytest.raises(ValueError, match="changed"):
            database.apply_series_correction(source.id, correction, initial)
        preview = database.preview_series_correction(source.id, correction)
        conn.execute("""CREATE TRIGGER fail_unmatch BEFORE INSERT ON coverage_schedule_match_events
                        BEGIN SELECT RAISE(ABORT, 'injected'); END""")
        conn.commit()
        resolution = [
            SeriesMatchResolution(
                document_id=101, expectation_id=policy.id, period_key="2026-01", action="unmatch"
            )
        ]
        with pytest.raises(sqlite3.IntegrityError, match="injected"):
            database.apply_series_correction(source.id, correction, preview, resolution)
        assert database.get_series(source.id).document_ids == [101, 102]
        assert conn.execute("SELECT COUNT(*) FROM coverage_schedule_matches").fetchone()[0] == 1
        assert conn.execute("SELECT COUNT(*) FROM document_series_corrections").fetchone()[0] == 0
    finally:
        database.close()


def test_pending_recognition_blocks_correction_and_direct_removal(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        policy = _expectation(database, series.id)
        occurrence = next(
            item
            for item in database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
            if item.expectation_id == policy.id
        )
        correction = SeriesCorrection(operation="remove", document_ids=[101])
        preview = database.preview_series_correction(series.id, correction)
        pending = database.reassign_occurrence_document(
            occurrence.id, 101, date(2026, 1, 5), document=None
        )
        assert pending.pending_document_id == 101
        with pytest.raises(ValueError, match="pending schedule recognition"):
            database.preview_series_correction(series.id, correction)
        with pytest.raises(ValueError, match="pending schedule recognition"):
            database.apply_series_correction(series.id, correction, preview)
        with pytest.raises(ValueError, match="pending schedule recognition"):
            database.update_series(series.id, DocumentSeriesUpdate(document_ids=[102]))
        assert database.get_series(series.id).document_ids == [101, 102]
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
                series_id=_empty_series(database, "Irregular").id,
                kind="statement",
                expectation_mode="irregular",
                status="confirmed",
                evidence=ExpectationEvidence(source="user"),
            )
        )
        assert database.expectation_is_coverage_eligible(irregular.id) is False
    finally:
        database.close()


def test_empty_series_can_monitor_before_documents_arrive(
    tmp_path,
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Annual account tax form",
                kind="tax_document",
                document_ids=[],
            )
        )
        expectation = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=series.id,
                kind="tax_document",
                expectation_mode="periodic",
                status="confirmed",
                cadence=Cadence(frequency="annual", expected_day=15),
                monitoring_mode="presence",
                importance="important",
                fulfillment_rule=FulfillmentRule(
                    match_series=False, match_kind=False, match_calendar_period=False
                ),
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

        database.update_series(series.id, DocumentSeriesUpdate(document_ids=[501, 502]))
        fulfilled = _confirm(
            database,
            occurrence.id,
            501,
            date(2026, 1, 14),
            as_of=date(2026, 10, 20),
        )
        assert fulfilled.state == "fulfilled"
        assert fulfilled.fulfilled_document_id == 501
        assert 501 in database.occurrence_assigned_document_ids()
        with pytest.raises(ValueError, match="confirmed document"):
            _confirm(
                database,
                occurrence.id,
                502,
                date(2026, 1, 14),
                as_of=date(2026, 10, 20),
            )
        assert database.get_occurrence_detail(occurrence.id).occurrence.fulfilled_document_id == 501
        replaced = _confirm(
            database,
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
        assert set(database.get_occurrence_detail(refreshed.id).recent_document_ids) == {501, 502}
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
        fulfilled = _confirm(
            database,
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
            _confirm(
                database,
                occurrence.id,
                501,
                date(2026, 9, 30),
                as_of=date(2026, 10, 20),
            )

        assert 501 in database.get_series(existing_series.id).document_ids
        assert 501 not in database.get_series(target_series.id).document_ids
        member = (
            database.connect()
            .execute(
                """SELECT period_key FROM document_series_members_v2
               WHERE series_id = ? AND document_id = ?""",
                (existing_series.id, 501),
            )
            .fetchone()
        )
        assert member["period_key"] == "2026-08"
    finally:
        database.close()


@pytest.mark.parametrize(
    ("frequency", "anchor_month", "expected"),
    [
        (
            "quarterly",
            2,
            [
                ("2025-Q4", date(2025, 11, 5)),
                ("2026-Q1", date(2026, 2, 5)),
                ("2026-Q2", date(2026, 5, 5)),
                ("2026-Q3", date(2026, 8, 5)),
                ("2026-Q4", date(2026, 11, 5)),
                ("2027-Q1", date(2027, 2, 5)),
            ],
        ),
        (
            "quarterly",
            12,
            [
                ("2025-Q4", date(2025, 12, 5)),
                ("2026-Q1", date(2026, 3, 5)),
                ("2026-Q2", date(2026, 6, 5)),
                ("2026-Q3", date(2026, 9, 5)),
                ("2026-Q4", date(2026, 12, 5)),
            ],
        ),
        (
            "semi_annual",
            11,
            [
                ("2025-H2", date(2025, 11, 5)),
                ("2026-H1", date(2026, 5, 5)),
                ("2026-H2", date(2026, 11, 5)),
            ],
        ),
        ("annual", 1, [("2025", date(2026, 1, 5)), ("2026", date(2027, 1, 5))]),
        ("annual", 12, [("2025", date(2025, 12, 5)), ("2026", date(2026, 12, 5))]),
    ],
)
def test_anchored_occurrence_keys_follow_due_cycle_across_years(
    tmp_path, frequency, anchor_month, expected
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(
            database, series.id, frequency=frequency, anchor_month=anchor_month
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrences = database.evaluate_coverage(date(2027, 2, 28), horizon_start=date(2025, 11, 1))
        assert [
            (item.period_key, item.due_start)
            for item in occurrences
            if item.expectation_id == expectation.id
        ] == expected
    finally:
        database.close()


def test_annual_subscription_periods_start_in_expected_month(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        database.update_expectation(expectation.id, DocumentExpectationUpdate(cadence=cadence))
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        periods = database.evaluate_coverage(date(2027, 12, 31), horizon_start=date(2026, 1, 1))
        assert [
            (p.period_key, p.due_start) for p in periods if p.expectation_id == expectation.id
        ] == [
            ("2026", date(2026, 7, 5)),
            ("2027", date(2027, 7, 5)),
        ]
    finally:
        database.close()


def test_annual_period_change_does_not_reinterpret_existing_assignments(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        database.record_series_member_period(series.id, 101, date(2026, 7, 5), "2025")
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        with pytest.raises(ValueError, match="Existing period assignments"):
            database.update_expectation(expectation.id, DocumentExpectationUpdate(cadence=cadence))
        assert database.get_expectation(expectation.id).cadence.annual_period_timing == "after"
    finally:
        database.close()


def test_annual_period_change_blocks_confirmed_schedule_match(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        period = next(
            p
            for p in database.evaluate_coverage(date(2026, 12, 31), horizon_start=date(2026, 1, 1))
            if p.expectation_id == expectation.id
        )
        _confirm_period(database, period.id, 101, date(2026, 7, 5), 101, None, [])
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        with pytest.raises(ValueError, match="Existing period assignments"):
            database.update_expectation(expectation.id, DocumentExpectationUpdate(cadence=cadence))
        assert database.series_assignments(series.id)[0]["confirmed"][0]["period_key"] == "2025"
    finally:
        database.close()


def test_annual_period_change_blocks_dismissed_suggestions(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        database.dismiss_period_suggestion(series.id, 101, "2025")
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        with pytest.raises(ValueError, match="dismissed suggestions"):
            database.update_expectation(expectation.id, DocumentExpectationUpdate(cadence=cadence))
        assert database.series_assignments(series.id)[0]["dismissed_period_suggestions"] == ["2025"]
    finally:
        database.close()


def test_annual_period_reset_requires_current_preview_and_preserves_members(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        database.record_series_member_period(series.id, 101, date(2026, 7, 5), "2025")
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        period = next(
            p
            for p in database.evaluate_coverage(date(2026, 12, 31), horizon_start=date(2026, 1, 1))
            if p.expectation_id == expectation.id
        )
        _confirm_period(database, period.id, 101, date(2026, 7, 5), 101, None, [])
        database.dismiss_period_suggestion(series.id, 102, "2024")
        preview = database.annual_period_reset_preview(series.id)
        assert (
            preview["schedule_assignments"],
            preview["legacy_assignments"],
            preview["dismissed_suggestions"],
        ) == (1, 1, 1)
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        update = DocumentExpectationUpdate(cadence=cadence)
        database.dismiss_period_suggestion(series.id, 102, "2023")
        with pytest.raises(ValueError, match="Period history changed"):
            database.update_expectation(
                expectation.id, update, annual_reset_revision=preview["revision"]
            )
        assert database.series_assignments(series.id)[0]["confirmed"]
        preview = database.annual_period_reset_preview(series.id)
        database.update_expectation(
            expectation.id, update, annual_reset_revision=preview["revision"]
        )
        assignments = database.series_assignments(series.id)
        assert database.get_series(series.id).document_ids == [101, 102]
        assert all(
            not item["confirmed"]
            and not item["legacy_period"]
            and not item["dismissed_period_suggestions"]
            for item in assignments
        )
        assert database.get_expectation(expectation.id).cadence.annual_period_timing == "start"
        assert (
            database.connect()
            .execute(
                "SELECT count(*) FROM coverage_human_confirmations WHERE expectation_id = ?",
                (expectation.id,),
            )
            .fetchone()[0]
            == 0
        )
    finally:
        database.close()


def test_annual_period_reset_does_not_reinterpret_skipped_periods(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="annual", anchor_month=7)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        period = database.evaluate_coverage(date(2026, 12, 31), horizon_start=date(2026, 1, 1))[0]
        with database.connect() as conn:
            conn.execute(
                "INSERT INTO coverage_occurrence_skips (occurrence_id, skipped_at) VALUES (?, ?)",
                (period.id, "2026-12-01"),
            )
        preview = database.annual_period_reset_preview(series.id)
        assert preview["blocked"]
        cadence = expectation.cadence.model_copy(update={"annual_period_timing": "start"})
        with pytest.raises(ValueError, match="Resolve skipped periods"):
            database.update_expectation(
                expectation.id,
                DocumentExpectationUpdate(cadence=cadence),
                annual_reset_revision=preview["revision"],
            )
        assert database.get_expectation(expectation.id).cadence.annual_period_timing == "after"
    finally:
        database.close()


def test_quarter_end_schedule_uses_last_day_of_q3(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="quarterly", anchor_month=3)
        database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                cadence=Cadence(
                    frequency="quarterly",
                    expected_day=31,
                    grace_period_days=0,
                    anchor=CadenceAnchor(version=1, month=3),
                )
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrences = database.evaluate_coverage(date(2026, 12, 31), horizon_start=date(2026, 1, 1))
        q3 = next(
            item
            for item in occurrences
            if item.expectation_id == expectation.id and item.period_key == "2026-Q3"
        )
        assert q3.due_start == q3.due_end == date(2026, 9, 30)
    finally:
        database.close()


def test_anchored_cadences_are_horizon_invariant_and_persisted(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        quarterly = _expectation(
            database,
            series.id,
            frequency="quarterly",
            anchor_month=2,
        )
        annual = _expectation(
            database,
            _empty_series(database, "Annual").id,
            frequency="annual",
            anchor_month=7,
        )
        semi_annual = _expectation(
            database,
            _empty_series(database, "Six monthly").id,
            frequency="semi_annual",
            anchor_month=11,
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        broad = database.evaluate_coverage(
            date(2027, 12, 31),
            horizon_start=date(2026, 1, 1),
        )
        narrow = database.evaluate_coverage(
            date(2027, 12, 31),
            horizon_start=date(2026, 6, 1),
        )
        for expectation in (quarterly, annual, semi_annual):
            broad_periods = {
                item.period_key: (item.due_start, item.due_end)
                for item in broad
                if item.expectation_id == expectation.id
            }
            narrow_periods = {
                item.period_key: (item.due_start, item.due_end)
                for item in narrow
                if item.expectation_id == expectation.id
            }
            for period_key in broad_periods.keys() & narrow_periods.keys():
                assert broad_periods[period_key] == narrow_periods[period_key]
            assert all(
                not item.schedule_review_required
                for item in narrow
                if item.expectation_id == expectation.id
            )

        assert next(
            item for item in broad if item.expectation_id == quarterly.id
        ).due_start == date(2026, 2, 5)
        assert next(item for item in broad if item.expectation_id == annual.id).due_start == date(
            2026, 7, 5
        )
        assert database.get_expectation(quarterly.id).cadence.anchor.version == 1
        assert database.get_expectation(quarterly.id).cadence.anchor.month == 2
    finally:
        database.close()


def test_six_month_occurrences_respect_date_bounds_and_month_end(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id, frequency="semi_annual", anchor_month=8)
        database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                cadence=Cadence(
                    frequency="semi_annual",
                    expected_day=31,
                    anchor=CadenceAnchor(version=1, month=8),
                    start_date=date(2024, 3, 1),
                    end_date=date(2025, 3, 1),
                )
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrences = database.evaluate_coverage(date(2025, 12, 31), horizon_start=date(2024, 1, 1))
        assert [(item.period_key, item.due_start) for item in occurrences] == [
            ("2024-H2", date(2024, 8, 31)),
            ("2025-H1", date(2025, 2, 28)),
        ]
    finally:
        database.close()


def test_six_month_schedule_does_not_inherit_monthly_matches(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        monthly = database.evaluate_coverage(date(2026, 1, 31), horizon_start=date(2026, 1, 1))[0]
        _confirm(database, monthly.id, 101, date(2026, 1, 5), as_of=date(2026, 1, 31))
        database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                cadence=Cadence(
                    frequency="semi_annual",
                    expected_day=5,
                    anchor=CadenceAnchor(version=1, month=1),
                )
            ),
        )
        six_month = database.evaluate_coverage(date(2026, 1, 31), horizon_start=date(2026, 1, 1))[0]
        assert six_month.period_key == "2026-H1"
        assert six_month.fulfilled_document_id is None
        assert six_month.state == "missing"
        _confirm(database, six_month.id, 102, date(2026, 1, 5), as_of=date(2026, 1, 31))
        assert (
            database.evaluate_coverage(date(2026, 1, 31), horizon_start=date(2026, 1, 1))[
                0
            ].fulfilled_document_id
            == 102
        )
    finally:
        database.close()


def test_unanchored_legacy_cadences_keep_horizon_phase_and_review_signal(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        quarterly = _expectation(database, series.id, frequency="quarterly")
        annual = _expectation(database, _empty_series(database, "Annual").id, frequency="annual")
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        january = database.evaluate_coverage(
            date(2026, 12, 31),
            horizon_start=date(2026, 1, 1),
        )
        february = database.evaluate_coverage(
            date(2026, 12, 31),
            horizon_start=date(2026, 2, 1),
        )
        for expectation in (quarterly, annual):
            january_item = next(item for item in january if item.expectation_id == expectation.id)
            february_item = next(item for item in february if item.expectation_id == expectation.id)
            assert january_item.due_start == date(2026, 1, 5)
            assert february_item.due_start == date(2026, 2, 5)
            assert january_item.schedule_review_required is True
            assert february_item.schedule_review_required is True

        no_current_occurrences = database.evaluate_coverage(
            date(2026, 12, 31),
            horizon_start=date(2027, 1, 1),
        )
        assert not no_current_occurrences
        assert database.get_expectation(quarterly.id).schedule_review_required is True
        assert database.get_expectation(annual.id).schedule_review_required is True
    finally:
        database.close()


def test_calendar_rules_keep_their_existing_schedule_and_review_status(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        annual = _expectation(
            database,
            series.id,
            frequency="annual",
            anchor_month=9,
            calendar_rule=CalendarRule(rule_type="annual_month", expected_month=6),
        )
        tax = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=_empty_series(database, "Tax").id,
                kind="statement",
                expectation_mode="periodic",
                status="confirmed",
                cadence=Cadence(frequency="annual", expected_day=5),
                calendar_rule=CalendarRule(
                    rule_type="tax_year",
                    expected_month=4,
                    tax_year_offset=-1,
                ),
                monitoring_mode="presence",
                evidence=ExpectationEvidence(source="user"),
            )
        )
        quarter_rule = _expectation(
            database,
            _empty_series(database, "Quarterly").id,
            frequency="quarterly",
            anchor_month=8,
            calendar_rule=CalendarRule(rule_type="quarter", expected_quarter=2),
        )
        database.update_source(
            42,
            DocumentSourceUpdate(disposition="expectations_configured"),
        )

        coverage = database.evaluate_coverage(
            date(2026, 12, 31),
            horizon_start=date(2026, 1, 1),
        )
        by_expectation = {
            item.expectation_id: item
            for item in coverage
            if item.period_key in {"2026", "2025", "2026-Q1"}
        }
        assert by_expectation[annual.id].due_start == date(2026, 6, 1)
        assert by_expectation[annual.id].schedule_review_required is False
        assert by_expectation[tax.id].due_start == date(2026, 4, 1)
        assert by_expectation[tax.id].schedule_review_required is False
        assert by_expectation[quarter_rule.id].due_start == date(2026, 1, 5)
        assert by_expectation[quarter_rule.id].schedule_review_required is True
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
        coverage = database.evaluate_coverage(
            date(2026, 10, 20),
            horizon_start=date(2026, 9, 1),
        )
        september = next(
            item
            for item in coverage
            if item.expectation_id == statement.id and item.period_key == "2026-09"
        )
        _confirm(database, september.id, 101, date(2026, 9, 4), as_of=date(2026, 10, 20))
        coverage = database.evaluate_coverage(date(2026, 10, 20), date(2026, 9, 1))
        by_key = {(item.expectation_id, item.period_key): item for item in coverage}

        assert by_key[(statement.id, "2026-09")].state == "fulfilled"
        assert by_key[(statement.id, "2026-10")].state == "missing"
        assert by_key[(tax.id, "2026")].state == "unmonitored"
        assert {item.kind for item in coverage} == {"statement", "tax_document"}
    finally:
        database.close()


def test_coverage_loads_large_series_once_per_schedule(tmp_path, monkeypatch) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Long monthly history",
                kind="statement",
                document_ids=list(range(1, 325)),
            )
        )
        _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        original = database.get_series
        calls = []

        def get_series(series_id):
            calls.append(series_id)
            return original(series_id)

        monkeypatch.setattr(database, "get_series", get_series)
        periods = database.evaluate_coverage(
            date(2026, 12, 31), date(2024, 1, 1), series_id=series.id
        )
        assert len(periods) == 36
        assert all(period.series_name == "Long monthly history" for period in periods)
        assert calls == [series.id]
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
            _empty_series(database, "Distinct grace").id,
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


def test_guided_setup_rolls_back_after_disposition_failure(tmp_path, monkeypatch) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        setup = GuidedSeriesSetup.model_validate(
            {
                "request_id": "atomic",
                "series": {"source_correspondent_id": 42, "name": "New", "kind": "record"},
                "expectation": {
                    "expectation_mode": "irregular",
                    "status": "confirmed",
                    "evidence": {"source": "user"},
                },
                "disposition": "expectations_configured",
            }
        )
        original_event = database._event

        def fail_event(*args, **kwargs):
            raise RuntimeError("event write failed")

        monkeypatch.setattr(database, "_event", fail_event)
        with pytest.raises(RuntimeError, match="event write failed"):
            database.create_guided_setup(setup)
        assert database.list_series() == []
        assert database.list_expectations() == []
        assert database.get_source(42).review_state == "needs_review"
        assert database.get_guided_setup("atomic") is None
        monkeypatch.setattr(database, "_event", original_event)
        assert database.create_guided_setup(setup).expectation is not None
    finally:
        database.close()


def test_concurrent_guided_setup_retries_create_one_result(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    database.close()
    setup = GuidedSeriesSetup.model_validate(
        {
            "request_id": "concurrent",
            "series": {"source_correspondent_id": 42, "name": "New", "kind": "record"},
        }
    )
    barrier = Barrier(2)

    def create():
        db = _database(tmp_path)
        try:
            db.connect()
            barrier.wait(timeout=10)
            return db.create_guided_setup(setup)
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda _: create(), range(2)))
    assert results[0] == results[1]
    database = _database(tmp_path)
    try:
        assert len(database.list_series()) == 1
    finally:
        database.close()


def test_guided_setup_rejection_serializes_with_concurrent_creation(tmp_path) -> None:
    database = _database(tmp_path)
    _sync_bank(database)
    database.close()
    setup = GuidedSeriesSetup.model_validate(
        {
            "request_id": "concurrent-rejection",
            "series": {"source_correspondent_id": 42, "name": "New", "kind": "record"},
        }
    )
    barrier = Barrier(2)

    def create():
        db = _database(tmp_path)
        try:
            db.connect()
            barrier.wait(timeout=10)
            try:
                return db.create_guided_setup(setup)
            except GuidedSetupRejected:
                return None
        finally:
            db.close()

    def reject():
        db = _database(tmp_path)
        try:
            db.connect()
            barrier.wait(timeout=10)
            return db.reject_guided_setup(setup, "Membership changed", 409)
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=2) as pool:
        create_future = pool.submit(create)
        reject_future = pool.submit(reject)
        created, existing = create_future.result(), reject_future.result()
    database = _database(tmp_path)
    try:
        if created is None:
            assert existing is None
            assert database.list_series() == []
            with pytest.raises(GuidedSetupRejected):
                database.create_guided_setup(setup)
        else:
            assert existing == created
            assert len(database.list_series()) == 1
            assert database.get_guided_setup(setup.request_id) == created
    finally:
        database.close()


def test_guided_setup_rejects_standalone_schedule_identity(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        policy = _expectation(database, series.id)
        assert "standalone_expectation_id" not in GuidedSeriesSetup.model_fields
        with pytest.raises(ValueError, match="Extra inputs are not permitted"):
            GuidedSeriesSetup.model_validate(
                {
                    "request_id": "attach-atomic",
                    "series": {"source_correspondent_id": 42, "name": "New", "kind": "statement"},
                    "standalone_expectation_id": policy.id,
                }
            )
        assert [item.id for item in database.list_series()] == [series.id]
        assert database.get_expectation(policy.id) == policy
        assert database.get_guided_setup("attach-atomic") is None
    finally:
        database.close()


@pytest.mark.parametrize("frequency", ["quarterly", "annual"])
@pytest.mark.parametrize("monitoring_mode", ["none", "presence"])
def test_standalone_migration_preserves_existing_cadence_and_evaluated_history(
    tmp_path, frequency, monitoring_mode
) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Legacy",
                kind="statement",
                document_ids=[501],
            )
        )
        standalone = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=series.id,
                kind="statement",
                expectation_mode="recurring",
                status="confirmed",
                cadence=Cadence(frequency=frequency, expected_day=15),
                monitoring_mode=monitoring_mode,
                fulfillment_rule=FulfillmentRule(
                    match_series=False, match_kind=False, match_calendar_period=False
                ),
                evidence=ExpectationEvidence(source="user"),
                acquisition_notes="Preserve these settings",
            )
        )
        database.set_external_relationship(
            "signal",
            ExternalSignalRelationshipUpdate(
                source_correspondent_id=42,
                resolution="linked",
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        start, as_of = date(2025, 1, 1), date(2026, 12, 1)
        occurrences = database.evaluate_coverage(as_of, start)
        assert len(occurrences) >= 2
        _confirm(database, occurrences[0].id, 501, date(2025, 1, 15), as_of=as_of)
        before = database.evaluate_coverage(as_of, start)
        conn = database.connect()
        with conn:
            legacy_ids = _use_legacy_expectation_table(conn)
            _create_legacy_signal_expectation_links(conn)
            conn.execute(
                "INSERT INTO external_signal_expectation_links VALUES (?, ?, ?, ?)",
                (database.deployment_id, "signal", legacy_ids[standalone.id], "2026-01-01"),
            )
            conn.execute(
                "UPDATE source_expectations SET series_id = NULL WHERE id = ?",
                (legacy_ids[standalone.id],),
            )
            conn.execute("UPDATE document_source_schema_version SET version = 6")
        database.close()
        database = _database(tmp_path)
        migrated_series = next(
            item for item in database.list_series(42) if item.migration_review_required
        )
        migrated = database.get_expectation(migrated_series.id)
        assert migrated.model_dump(exclude={"id", "series_id", "updated_at"}) == (
            standalone.model_dump(exclude={"id", "series_id", "updated_at"})
        )
        assert migrated_series.id == migrated.series_id
        assert database.get_external_relationship("signal").series_ids == [migrated_series.id]
        migrated_occurrences = [
            database.get_occurrence_detail(item.id).occurrence for item in before
        ]
        assert [
            (
                item.id,
                item.period_key,
                item.due_start,
                item.due_end,
                item.fulfilled_document_id,
                item.fulfilled_at,
            )
            for item in migrated_occurrences
        ] == [
            (
                item.id,
                item.period_key,
                item.due_start,
                item.due_end,
                item.fulfilled_document_id,
                item.fulfilled_at,
            )
            for item in before
        ]
        assert not database.expectation_is_coverage_eligible(migrated_series.id)
    finally:
        database.close()


def test_guided_setup_retry_accepts_request_saved_before_attachment_field(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        setup = GuidedSeriesSetup.model_validate(
            {
                "request_id": "old-request",
                "series": {"source_correspondent_id": 42, "name": "New", "kind": "record"},
            }
        )
        result = database.create_guided_setup(setup)
        old_request = setup.model_dump(mode="json")
        with database.connect() as conn:
            conn.execute(
                "UPDATE guided_series_setup_requests SET request_json = ? WHERE request_id = ?",
                (json.dumps(old_request), setup.request_id),
            )
        assert database.create_guided_setup(setup) == result
        assert len(database.list_series()) == 1
    finally:
        database.close()


def test_guided_setup_replays_previously_committed_unmonitored_annual_policy(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        setup = GuidedSeriesSetup.model_validate(
            {
                "request_id": "previous-annual",
                "series": {"source_correspondent_id": 42, "name": "Annual", "kind": "record"},
                "expectation": {
                    "expectation_mode": "recurring",
                    "status": "confirmed",
                    "cadence": {"frequency": "annual"},
                    "monitoring_mode": "none",
                    "evidence": {"source": "user"},
                },
            }
        )
        series = database.create_series(setup.series)
        expectation = database.create_expectation(
            DocumentExpectationCreate(
                **setup.expectation.model_dump(),
                source_correspondent_id=42,
                series_id=series.id,
                kind="record",
            )
        )
        result = GuidedSeriesSetupResult(series=series, expectation=expectation)
        with database.connect() as conn:
            conn.execute(
                """INSERT INTO guided_series_setup_requests
                   (deployment_id, request_id, request_json, result_json) VALUES (?, ?, ?, ?)""",
                (
                    DEPLOYMENT_ID,
                    setup.request_id,
                    setup.model_dump_json(),
                    result.model_dump_json(),
                ),
            )
        assert database.create_guided_setup(setup) == result
        assert database.get_guided_setup(setup.request_id) == result
        assert len(database.list_series()) == 1
    finally:
        database.close()


def test_series_schedule_preserves_policy_links_and_coverage_history(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = database.create_series(
            DocumentSeriesCreate(
                source_correspondent_id=42,
                name="Tax",
                kind="tax_document",
                document_ids=[101, 102, 501],
            )
        )
        standalone = database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=series.id,
                kind="tax_document",
                expectation_mode="periodic",
                status="confirmed",
                cadence=Cadence(frequency="annual", expected_day=15),
                monitoring_mode="presence",
                fulfillment_rule=FulfillmentRule(
                    match_series=False, match_kind=False, match_calendar_period=False
                ),
                evidence=ExpectationEvidence(source="user"),
                acquisition_notes="Keep this note",
            )
        )
        database.set_external_relationship(
            "signal",
            ExternalSignalRelationshipUpdate(
                source_correspondent_id=42,
                series_ids=[series.id],
                resolution="linked",
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrences = database.evaluate_coverage(
            as_of=date(2026, 12, 1), horizon_start=date(2026, 1, 1)
        )
        assert occurrences
        fulfilled = _confirm(
            database, occurrences[0].id, 501, date(2026, 1, 15), as_of=date(2026, 12, 1)
        )
        assert standalone.id == series.id
        assert database.get_series(series.id).name == series.name
        assert database.get_external_relationship("signal").series_ids == [series.id]
        assert database.get_occurrence_detail(fulfilled.id).occurrence == fulfilled
        reevaluated = database.evaluate_coverage(
            as_of=date(2026, 12, 1), horizon_start=date(2026, 1, 1)
        )
        assert (
            next(item for item in reevaluated if item.id == fulfilled.id).fulfilled_document_id
            == 501
        )
        assert database.connect().execute(
            "SELECT period_key, document_date FROM document_series_members_v2 WHERE series_id = ?",
            (series.id,),
        ).fetchall()[0][:] == (None, None)
        with pytest.raises(ValueError, match="confirmed document"):
            _confirm(database, fulfilled.id, 102, date(2026, 1, 17), as_of=date(2026, 12, 1))
        reassigned = _confirm(
            database,
            fulfilled.id,
            102,
            date(2026, 1, 17),
            as_of=date(2026, 12, 1),
            replace_existing=True,
        )
        assert reassigned.fulfilled_document_id == 102

        with pytest.raises(ValueError, match="already has a schedule"):
            _expectation(database, series.id, kind="tax_document")
    finally:
        database.close()


@pytest.mark.parametrize(
    ("document", "document_date", "unverified"),
    [
        (
            None,
            date(2026, 1, 5),
            {"paperless_document", "document_date", "required_tags", "document_type"},
        ),
        (
            {
                "id": 101,
                "correspondent": 42,
                "created": "invalid",
                "tags": [True],
                "document_type": "7",
            },
            date(2026, 1, 5),
            {"document_date", "required_tags", "document_type"},
        ),
        (
            {
                "id": 101,
                "correspondent": 42,
                "created": "2026-01-05",
                "tags": [3],
                "document_type": 7,
            },
            date(2026, 1, 6),
            {"document_date"},
        ),
        (
            {
                "id": 101,
                "correspondent": 42,
                "created": "2026-01-05",
                "tags": [3],
                "document_type": 7,
            },
            date(2026, 1, 5),
            set(),
        ),
    ],
)
def test_recognition_requires_authoritative_metadata(tmp_path, document, document_date, unverified):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        expectation = database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                fulfillment_rule=FulfillmentRule(
                    match_kind=False,
                    match_calendar_period=False,
                    required_tag_ids=[3],
                    required_document_type_id=7,
                )
            ),
        )
        review = review_recognition(expectation, document, document_date)
        assert set(review.unverified) == unverified
        assert not review.conflicts
        expectation = database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                fulfillment_rule=FulfillmentRule(match_kind=True, match_calendar_period=True)
            ),
        )
        assert {"document_kind", "covered_period"}.issubset(
            review_recognition(expectation, document, document_date).unverified
        )
    finally:
        database.close()


def test_recognition_conflicts_require_fresh_explicit_override_and_are_audited(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_expectation(
            expectation.id,
            DocumentExpectationUpdate(
                fulfillment_rule=FulfillmentRule(
                    match_kind=False,
                    match_calendar_period=False,
                    required_tag_ids=[3],
                    required_document_type_id=7,
                )
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        document = {
            "id": 101,
            "correspondent": 42,
            "created": "2026-01-05",
            "tags": [4],
            "document_type": 8,
        }
        conflicts = [
            RecognitionConflict(code="required_tags", expected=[3], actual=[4]),
            RecognitionConflict(code="document_type", expected=7, actual=8),
        ]
        with pytest.raises(ValueError, match="explicitly overridden"):
            database.reassign_occurrence_document(
                occurrence.id, 101, date(2026, 1, 5), document=document
            )
        with pytest.raises(ValueError, match="explicitly overridden"):
            database.reassign_occurrence_document(
                occurrence.id,
                101,
                date(2026, 1, 5),
                document={**document, "document_type": 9},
                acknowledged_conflicts=conflicts,
            )
        result = database.reassign_occurrence_document(
            occurrence.id,
            101,
            date(2026, 1, 5),
            document=document,
            acknowledged_conflicts=conflicts,
            as_of=date(2026, 1, 31),
        )
        assert result.fulfilled_document_id == 101
        event = (
            database.connect()
            .execute(
                "SELECT decision_json FROM coverage_recognition_events WHERE event_type = 'confirmed'"
            )
            .fetchone()
        )
        decision = json.loads(event["decision_json"])
        assert decision["acknowledged_conflicts"] == [item.model_dump() for item in conflicts]
        assert decision["paperless"]["created"] == "2026-01-05"
    finally:
        database.close()


def test_unverified_pending_preserves_confirmations_and_guards_membership(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        pending = database.reassign_occurrence_document(
            occurrence.id, 101, date(2026, 1, 5), as_of=date(2026, 1, 31)
        )
        assert pending.state == "unverified"
        assert pending.fulfilled_document_id is None
        assert (
            database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0].state == "unverified"
        )
        assert database.get_occurrence_detail(occurrence.id).pending_match.document_id == 101
        with pytest.raises(ValueError, match="pending.*recognition"):
            database.preview_series_correction(
                series.id, SeriesCorrection(operation="remove", document_ids=[101])
            )
        with pytest.raises(ValueError, match="pending.*recognition"):
            database.update_series(series.id, DocumentSeriesUpdate(document_ids=[102]))
        with pytest.raises(ValueError, match="pending recognition"):
            database.update_expectation(
                expectation.id,
                DocumentExpectationUpdate(cadence=Cadence(frequency="annual")),
            )
        connection = database.connect()
        stored_review = json.loads(
            connection.execute(
                "SELECT review_json FROM coverage_recognition_pending WHERE occurrence_id = ?",
                (occurrence.id,),
            ).fetchone()[0]
        )
        stored_review.pop("evidence")
        connection.execute(
            "UPDATE coverage_recognition_pending SET review_json = ? WHERE occurrence_id = ?",
            (json.dumps(stored_review), occurrence.id),
        )
        connection.commit()
        stale_review = database.get_occurrence_detail(occurrence.id).pending_match.recognition
        assert stale_review.evidence == {}
        with pytest.raises(ValueError, match="evidence changed"):
            _confirm(
                database,
                occurrence.id,
                101,
                date(2026, 1, 5),
                reviewed_recognition=stale_review,
            )
        assert database.get_occurrence_detail(occurrence.id).pending_match is not None
        assert database._schedule_fulfillment(expectation.id, "2026-01") is None
        database.close()
        database = _database(tmp_path)
        assert database.get_occurrence_detail(occurrence.id).pending_match.document_id == 101
        confirmed = _confirm(database, occurrence.id, 101, date(2026, 1, 5))
        assert confirmed.fulfilled_document_id == 101
        assert database.get_occurrence_detail(occurrence.id).pending_match is None
        proposed = database.reassign_occurrence_document(
            occurrence.id, 102, date(2026, 1, 6), replace_existing=True
        )
        assert proposed.fulfilled_document_id == 101
        assert proposed.pending_document_id == 102
        discarded = database.discard_pending_recognition(occurrence.id)
        assert discarded.fulfilled_document_id == 101
        assert discarded.pending_document_id is None
        events = (
            database.connect()
            .execute("SELECT event_type FROM coverage_recognition_events ORDER BY rowid")
            .fetchall()
        )
        assert [event["event_type"] for event in events] == [
            "pending",
            "confirmed",
            "pending",
            "discarded",
        ]
    finally:
        database.close()


def test_human_confirmation_preserves_missing_evidence_and_flags_changes(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        review = review_recognition(expectation, None, None)
        database.reassign_occurrence_document(occurrence.id, 101, None)
        with pytest.raises(ValueError, match="requires a recognition review"):
            database.reassign_occurrence_document(occurrence.id, 101, None, confirm_by_user=True)
        confirmed = database.reassign_occurrence_document(
            occurrence.id,
            101,
            None,
            confirm_by_user=True,
            reviewed_recognition=review,
            covered_start=date(2025, 12, 1),
            covered_end=date(2025, 12, 31),
            as_of=date(2026, 1, 31),
        )
        assert confirmed.fulfilled_document_id == 101
        assert confirmed.confirmed_by_user and not confirmed.confirmation_review_required
        assert confirmed.state == "fulfilled" and confirmed.fulfilled_at is None
        assert database.get_occurrence_detail(occurrence.id).pending_match is None
        stored = database.confirmation_evidence(occurrence.id)
        assert stored["covered_start"] == "2025-12-01"
        assert stored["covered_end"] == "2025-12-31"
        assert json.loads(stored["evidence_json"])["review"]["unverified"]
        assert not database.observe_confirmation_evidence(occurrence.id, stored, None)
        document = {"id": 101, "correspondent": 42, "created": "2026-01-05"}
        assert database.observe_confirmation_evidence(occurrence.id, stored, document)
        assert database.observe_confirmation_evidence(occurrence.id, stored, document)
        result = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        assert result.fulfilled_document_id == 101 and result.confirmation_review_required
        assert result.state == "fulfilled"
        assert database.confirmation_evidence(occurrence.id)["review_required"] == 1
        correction = database.preview_series_correction(
            series.id, SeriesCorrection(operation="remove", document_ids=[101])
        )
        assert correction["affected_schedule_matches"][0]["human_evidence_json"]
    finally:
        database.close()


def test_human_confirmation_requires_current_review_and_acknowledges_conflicts(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        first = _expectation(database, series.id)
        second = _expectation(database, _empty_series(database, "Other").id)
        first = database.update_expectation(
            first.id,
            DocumentExpectationUpdate(
                fulfillment_rule=FulfillmentRule(
                    match_kind=True,
                    match_calendar_period=True,
                    required_document_type_id=7,
                )
            ),
        )
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        periods = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
        occurrence = next(row for row in periods if row.expectation_id == first.id)
        document = {"id": 101, "correspondent": 42, "created": "2026-01-05", "document_type": 8}
        review = review_recognition(first, document, date(2026, 1, 5))
        with pytest.raises(ValueError, match="explicitly overridden"):
            database.reassign_occurrence_document(
                occurrence.id,
                101,
                date(2026, 1, 5),
                document=document,
                confirm_by_user=True,
                reviewed_recognition=review,
            )
        with pytest.raises(ValueError, match="evidence changed"):
            database.reassign_occurrence_document(
                occurrence.id,
                101,
                date(2026, 1, 5),
                document={**document, "document_type": 9},
                confirm_by_user=True,
                reviewed_recognition=review,
                acknowledged_conflicts=review.conflicts,
            )
        confirmed = database.reassign_occurrence_document(
            occurrence.id,
            101,
            date(2026, 1, 5),
            document=document,
            confirm_by_user=True,
            reviewed_recognition=review,
            acknowledged_conflicts=review.conflicts,
            as_of=date(2026, 1, 31),
        )
        assert confirmed.confirmed_by_user and confirmed.fulfilled_document_id == 101
        other = next(
            row
            for row in database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
            if row.expectation_id == second.id
        )
        assert other.fulfilled_document_id is None and other.state == "missing"
        decision = json.loads(
            database.connect()
            .execute(
                "SELECT decision_json FROM coverage_recognition_events WHERE event_type = 'human_confirmed'"
            )
            .fetchone()[0]
        )
        assert decision["acknowledged_conflicts"] == [
            item.model_dump() for item in review.conflicts
        ]
        assert set(decision["review"]["unverified"]) == {"document_kind", "covered_period"}
    finally:
        database.close()


def test_human_confirmation_rechecks_extraction_revision_under_write_lock(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        document = {"id": 101, "correspondent": 42, "created": "2026-01-05"}
        evidence = {"input_revision": "old", "freshness": "fresh", "candidates": []}
        review = review_recognition(
            expectation,
            document,
            date(2026, 1, 5),
            covered_dates=evidence,
        )
        conn = database.connect()
        conn.execute(
            "CREATE TABLE covered_date_evidence (deployment_id TEXT, document_id INTEGER, result_json TEXT)"
        )
        conn.execute(
            "INSERT INTO covered_date_evidence VALUES (?, ?, ?)",
            (database.deployment_id, 101, json.dumps({"input_revision": "new"})),
        )
        conn.commit()
        with pytest.raises(ValueError, match="Covered-date evidence changed"):
            database.reassign_occurrence_document(
                occurrence.id,
                101,
                date(2026, 1, 5),
                document=document,
                confirm_by_user=True,
                reviewed_recognition=review,
                covered_dates=evidence,
            )
        assert database._schedule_fulfillment(expectation.id, "2026-01") is None
    finally:
        database.close()


@pytest.mark.parametrize("version", [2, 3])
def test_recognition_schema_migration_is_transactional(tmp_path, monkeypatch, version):
    from doc_intelligence_hub.modules.document_sources import database as database_module

    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    expectation = _expectation(database, series.id)
    database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
    occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
    _confirm(database, occurrence.id, 101, date(2026, 1, 5))
    database.close()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        conn.execute("DROP TABLE coverage_human_confirmations")
        if version == 2:
            conn.execute("DROP TABLE coverage_recognition_events")
            conn.execute("DROP TABLE coverage_recognition_pending")
        conn.execute("UPDATE document_source_schema_version SET version = ?", (version,))

    original_schema = database_module._RECOGNITION_SCHEMA
    with monkeypatch.context() as patch:
        patch.setattr(database_module, "_RECOGNITION_SCHEMA", (*original_schema, "INVALID SQL"))
        with pytest.raises(sqlite3.OperationalError):
            _database(tmp_path).connect()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        assert (
            conn.execute("SELECT version FROM document_source_schema_version").fetchone()[0]
            == version
        )
        assert (
            conn.execute(
                "SELECT count(*) FROM sqlite_master WHERE name = 'coverage_human_confirmations'"
            ).fetchone()[0]
            == 0
        )
    database = _database(tmp_path)
    try:
        assert (
            database.connect()
            .execute("SELECT version FROM document_source_schema_version")
            .fetchone()[0]
            == database_module.SOURCE_SCHEMA_VERSION
        )
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == 101
    finally:
        database.close()


def test_legacy_period_snapshot_does_not_inherit_matches_from_another_series(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    database.record_series_member_period(series.id, 101, date(2026, 1, 5), "2026-01")
    first = _expectation(database, series.id)
    database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
    database.close()

    with sqlite3.connect(tmp_path / "sources.db") as conn:
        conn.row_factory = sqlite3.Row
        _use_legacy_expectation_table(conn)
        conn.execute("UPDATE document_source_schema_version SET version = 1")
        conn.execute("DROP TABLE coverage_schedule_match_events")
        conn.execute("DROP TABLE coverage_schedule_matches")

    database = _database(tmp_path)
    try:
        coverage = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
        assert {item.expectation_id: item.fulfilled_document_id for item in coverage} == {
            first.id: 101
        }
        added_series = _empty_series(database, "New")
        added = _expectation(database, added_series.id)
        coverage = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
        new_occurrence = next(item for item in coverage if item.expectation_id == added.id)
        assert new_occurrence.state == "missing"
        assert new_occurrence.fulfilled_document_id is None

        correction_preview = database.preview_series_correction(
            series.id, SeriesCorrection(operation="remove", document_ids=[101])
        )
        assert {
            item["expectation_id"] for item in correction_preview["affected_schedule_matches"]
        } == {first.id}
        with pytest.raises(ValueError, match="confirmed schedule match"):
            database.update_series(series.id, DocumentSeriesUpdate(document_ids=[102]))

        events = (
            database.connect()
            .execute("SELECT event_type FROM coverage_schedule_match_events ORDER BY event_type")
            .fetchall()
        )
        assert [row["event_type"] for row in events] == ["legacy_series"]
    finally:
        database.close()
    database = _database(tmp_path)
    try:
        assert (
            database.connect()
            .execute("SELECT COUNT(*) FROM coverage_schedule_match_events")
            .fetchone()[0]
            == 1
        )
    finally:
        database.close()


def test_legacy_snapshot_rolls_back_and_retries_after_failure(tmp_path, monkeypatch):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    database.record_series_member_period(series.id, 101, date(2026, 1, 5), "2026-01")
    expectation = _expectation(database, series.id)
    database.close()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        conn.execute("UPDATE document_source_schema_version SET version = 1")
        conn.execute("DROP TABLE coverage_schedule_match_events")
        conn.execute("DROP TABLE coverage_schedule_matches")

    original = SourceDatabase._snapshot_legacy_matches

    def fail_after_snapshot(conn):
        original(conn)
        raise RuntimeError("simulated interruption")

    database = _database(tmp_path)
    with monkeypatch.context() as patch:
        patch.setattr(SourceDatabase, "_snapshot_legacy_matches", staticmethod(fail_after_snapshot))
        with pytest.raises(RuntimeError, match="simulated interruption"):
            database.connect()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        assert conn.execute("SELECT version FROM document_source_schema_version").fetchone()[0] == 1
        assert (
            conn.execute(
                """SELECT COUNT(*) FROM sqlite_master WHERE type = 'table'
               AND name IN ('coverage_schedule_matches', 'coverage_schedule_match_events')"""
            ).fetchone()[0]
            == 0
        )
    try:
        assert (
            database.connect()
            .execute(
                "SELECT document_id FROM coverage_schedule_matches WHERE expectation_id = ?",
                (expectation.id,),
            )
            .fetchone()[0]
            == 101
        )
    finally:
        database.close()


def test_legacy_snapshot_preserves_existing_duplicate_period_selection(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    with database.connect() as conn:
        conn.execute(
            """UPDATE document_series_members_v2 SET period_key = '2026-01',
               document_date = '2026-01-05' WHERE series_id = ?""",
            (series.id,),
        )
    expectation = _expectation(database, series.id)
    selected = database._member_periods(series.id)["2026-01"]["document_id"]
    with database.connect() as conn:
        conn.execute(
            """INSERT INTO coverage_period_primaries
               (deployment_id, expectation_id, period_key, document_id)
               VALUES (?, ?, '2026-01', ?)""",
            (DEPLOYMENT_ID, expectation.id, selected),
        )
    database.close()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        conn.execute("UPDATE document_source_schema_version SET version = 1")
    database = _database(tmp_path)
    try:
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == selected
        assert len(database._member_periods(series.id)) == 1
        assert len(database.get_series(series.id).document_ids) == 2
    finally:
        database.close()


def test_legacy_snapshot_preserves_standalone_and_attached_occurrence_precedence(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    database.record_series_member_period(series.id, 101, date(2026, 1, 5), "2026-01")

    def policy(series_id):
        return database.create_expectation(
            DocumentExpectationCreate(
                source_correspondent_id=42,
                series_id=series_id,
                kind="statement",
                expectation_mode="recurring",
                status="confirmed",
                cadence=Cadence(frequency="monthly", expected_day=5),
                monitoring_mode="presence",
                fulfillment_rule=FulfillmentRule(
                    match_series=False, match_kind=False, match_calendar_period=False
                ),
                evidence=ExpectationEvidence(source="user"),
            )
        )

    attached = policy(series.id)
    separate = policy(_empty_series(database, "Separate").id)
    database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
    occurrences = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
    with database.connect() as conn:
        for occurrence in occurrences:
            conn.execute(
                """UPDATE coverage_occurrences SET fulfilled_document_id = ?, fulfilled_at = ?,
                   state = 'fulfilled' WHERE id = ?""",
                (
                    201 if occurrence.expectation_id == attached.id else 202,
                    "2026-01-05",
                    occurrence.id,
                ),
            )
        attached_occurrence = next(
            item for item in occurrences if item.expectation_id == attached.id
        )
        conn.execute(
            "INSERT INTO standalone_occurrence_attachments (occurrence_id, series_id) VALUES (?, ?)",
            (attached_occurrence.id, series.id),
        )
        legacy_ids = _use_legacy_expectation_table(conn)
        conn.execute(
            "UPDATE source_expectations SET series_id = NULL WHERE id = ?",
            (legacy_ids[separate.id],),
        )
    database.close()
    with sqlite3.connect(tmp_path / "sources.db") as conn:
        conn.execute("UPDATE document_source_schema_version SET version = 1")
    database = _database(tmp_path)
    try:
        migrated_separate = next(
            item for item in database.list_series(42) if item.migration_review_required
        )
        assert database._schedule_fulfillment(attached.id, "2026-01")["document_id"] == 201
        assert database._schedule_fulfillment(migrated_separate.id, "2026-01")["document_id"] == 202
        assert migrated_separate.id != separate.id
        assert database._member_periods(series.id)["2026-01"]["document_id"] == 101
        assert {
            row["provenance"]
            for row in database.connect().execute(
                "SELECT provenance FROM coverage_schedule_matches"
            )
        } == {"legacy_occurrence"}
    finally:
        database.close()


def test_schedule_confirmation_and_occurrence_update_rollback_together(tmp_path, monkeypatch):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = next(
            item
            for item in database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
            if item.expectation_id == expectation.id
        )

        def fail_recalculation(*_args):
            raise RuntimeError("simulated failure")

        with monkeypatch.context() as patch:
            patch.setattr(database, "_recalculate_occurrence_locked", fail_recalculation)
            with pytest.raises(RuntimeError, match="simulated failure"):
                _confirm(database, occurrence.id, 101, date(2026, 1, 5))
        assert database._schedule_fulfillment(expectation.id, "2026-01") is None
        assert database.get_occurrence_detail(occurrence.id).occurrence == occurrence
        assert (
            database.connect()
            .execute("SELECT COUNT(*) FROM coverage_schedule_match_events")
            .fetchone()[0]
            == 0
        )
    finally:
        database.close()


def test_period_confirmation_keeps_both_and_requires_current_primary(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = next(
            item
            for item in database.evaluate_coverage(date(2026, 9, 30), date(2026, 9, 1))
            if item.expectation_id == expectation.id and item.period_key == "2026-09"
        )
        _confirm(database, occurrence.id, 101, date(2026, 9, 4))
        retained = _confirm_period(database, occurrence.id, 102, date(2026, 9, 6), 101, 101, [101])
        assert retained.fulfilled_document_id == 101
        assert database.get_series(series.id).document_ids == [101, 102]
        with pytest.raises(ValueError, match="fulfillment changed"):
            _confirm_period(database, occurrence.id, 102, date(2026, 9, 6), 102, None, [101, 102])
        with pytest.raises(ValueError, match="period documents changed"):
            _confirm_period(database, occurrence.id, 102, date(2026, 9, 6), 102, 101, [101])
        changed = _confirm_period(
            database, occurrence.id, 102, date(2026, 9, 6), 102, 101, [101, 102]
        )
        assert changed.fulfilled_document_id == 102
        reevaluated = next(
            item
            for item in database.evaluate_coverage(date(2026, 9, 30), date(2026, 9, 1))
            if item.id == occurrence.id
        )
        assert reevaluated.fulfilled_document_id == 102
    finally:
        database.close()


def test_concurrent_schedule_confirmations_do_not_overwrite_each_other(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    _expectation(database, series.id)
    database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
    occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
    database.close()
    barrier = Barrier(2)

    def confirm(document_id):
        worker = _database(tmp_path)
        try:
            worker.connect()
            barrier.wait(timeout=10)
            try:
                _confirm(
                    worker, occurrence.id, document_id, date(2026, 1, 5), as_of=date(2026, 1, 31)
                )
                return "confirmed"
            except ValueError:
                return "conflict"
        finally:
            worker.close()

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(confirm, [101, 102]))
    assert sorted(results) == ["confirmed", "conflict"]
    database = _database(tmp_path)
    try:
        assert (
            database.connect()
            .execute("SELECT COUNT(*) FROM coverage_schedule_match_events")
            .fetchone()[0]
            == 1
        )
        assert database.get_occurrence_detail(occurrence.id).occurrence.fulfilled_document_id in {
            101,
            102,
        }
    finally:
        database.close()


def test_ambiguous_legacy_period_needs_primary_confirmation(tmp_path) -> None:
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        with database.connect() as conn:
            conn.executemany(
                """INSERT INTO coverage_schedule_documents
                   (expectation_id, period_key, document_id, document_date, updated_at)
                   VALUES (?, '2026-09', ?, '2026-09-06', 'now')""",
                [(expectation.id, 101), (expectation.id, 102)],
            )
        occurrence = next(
            item
            for item in database.evaluate_coverage(date(2026, 9, 30), date(2026, 9, 1))
            if item.expectation_id == expectation.id and item.period_key == "2026-09"
        )
        assert occurrence.fulfilled_document_id is None
        assert database.series_period_documents(series.id, expectation.id)["2026-09"] == [101, 102]
        with pytest.raises(ValueError, match="primary document"):
            _confirm_period(database, occurrence.id, 102, date(2026, 9, 6), 999, None, [101, 102])
        confirmed = _confirm_period(
            database, occurrence.id, 102, date(2026, 9, 6), 102, None, [101, 102]
        )
        assert confirmed.fulfilled_document_id == 102
    finally:
        database.close()


def test_v1_ambiguous_period_migration_keeps_candidates_without_guessing(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    database.record_series_member_period(series.id, 101, date(2026, 9, 4), "2026-09")
    with database.connect() as conn:
        conn.execute(
            """UPDATE document_series_members_v2 SET document_date='2026-09-06',
               period_key='2026-09' WHERE series_id=? AND document_id=102""",
            (series.id,),
        )
    expectation = _expectation(database, series.id)
    with database.connect() as conn:
        conn.execute("UPDATE document_source_schema_version SET version=1")
    database.close()

    database = _database(tmp_path)
    try:
        assert database.series_period_documents(series.id, expectation.id)["2026-09"] == [101, 102]
        assert database._schedule_fulfillment(expectation.id, "2026-09") is None
        later_series = _empty_series(database, "Later")
        later = _expectation(database, later_series.id)
        assert database.series_period_documents(later_series.id, later.id) == {}
    finally:
        database.close()


def test_v4_migration_preserves_human_confirmation_evidence(tmp_path):
    database = _database(tmp_path)
    _sync_bank(database)
    series = _series(database)
    expectation = _expectation(database, series.id)
    database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
    occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
    review = review_recognition(expectation, None, None)
    database.reassign_occurrence_document(
        occurrence.id,
        101,
        None,
        confirm_by_user=True,
        reviewed_recognition=review,
        covered_start=date(2025, 12, 1),
        covered_end=date(2025, 12, 31),
    )
    with database.connect() as conn:
        conn.execute("DELETE FROM coverage_schedule_documents")
        conn.execute("UPDATE document_source_schema_version SET version=4")
    database.close()

    database = _database(tmp_path)
    try:
        saved = (
            database.connect()
            .execute(
                "SELECT evidence_json FROM coverage_schedule_documents WHERE expectation_id=?",
                (expectation.id,),
            )
            .fetchone()
        )
        assert json.loads(saved["evidence_json"])["covered_start"] == "2025-12-01"
        assert database.confirmation_evidence(occurrence.id)["covered_end"] == "2025-12-31"
    finally:
        database.close()


def test_period_confirmation_moves_only_a_tentative_assignment(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        january, february = database.evaluate_coverage(date(2026, 2, 28), date(2026, 1, 1))[:2]
        _confirm(database, january.id, 101, date(2026, 1, 5))
        with database.connect() as conn:
            conn.execute(
                """INSERT INTO coverage_schedule_documents
                       (expectation_id, period_key, document_id, document_date, updated_at)
                   VALUES (?, '2026-01', 102, '2026-02-01', '2026-02-01')""",
                (expectation.id,),
            )

        with pytest.raises(CoverageAssignmentConflict, match="already assigned to 2026-01"):
            _confirm_period(database, february.id, 102, date(2026, 2, 1), 102, None, [])
        _confirm_period(
            database,
            february.id,
            102,
            date(2026, 2, 1),
            102,
            None,
            [],
            move_from_period_key="2026-01",
        )

        assert database.series_period_documents(series.id, expectation.id) == {
            "2026-01": [101],
            "2026-02": [102],
        }
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == 101

        with pytest.raises(CoverageAssignmentConflict, match="already assigned to 2026-02"):
            _confirm_period(database, january.id, 102, date(2026, 2, 1), 101, 101, [101])
    finally:
        database.close()


def test_explicit_move_of_confirmed_nonprimary_preserves_old_primary(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        january, february, march = database.evaluate_coverage(date(2026, 3, 31), date(2026, 1, 1))[
            :3
        ]
        _confirm_period(database, january.id, 101, date(2026, 1, 5), 101, None, [])
        _confirm_period(database, january.id, 102, date(2026, 2, 1), 101, 101, [101])
        with database.connect() as conn:
            conn.execute(
                """UPDATE document_series_members_v2 SET period_key = '2026-01'
                   WHERE series_id = ? AND document_id = 102""",
                (series.id,),
            )
            review = review_recognition(expectation, None, None)
            conn.execute(
                """INSERT INTO coverage_recognition_pending
                   (occurrence_id, document_id, document_date, review_json, created_at, updated_at)
                   VALUES (?, 102, '2026-02-01', ?, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')""",
                (january.id, review.model_dump_json()),
            )

        with pytest.raises(CoverageAssignmentConflict, match="already assigned to 2026-01"):
            _confirm_period(database, february.id, 102, date(2026, 2, 1), 102, None, [])
        with pytest.raises(CoverageAssignmentConflict, match="previous period changed"):
            _confirm_period(
                database,
                february.id,
                102,
                date(2026, 2, 1),
                102,
                None,
                [],
                move_from_period_key="2025-12",
            )
        with pytest.raises(CoverageAssignmentConflict, match="already assigned to 2026-01"):
            _confirm_period(database, february.id, 101, date(2026, 1, 5), 101, None, [])

        _confirm_period(
            database,
            february.id,
            102,
            date(2026, 2, 1),
            102,
            None,
            [],
            move_from_period_key="2026-01",
        )
        assert database.series_period_documents(series.id, expectation.id) == {
            "2026-01": [101],
            "2026-02": [102],
        }
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == 101
        assert database.confirmation_evidence(january.id)["document_id"] == 101
        assert database._schedule_fulfillment(expectation.id, "2026-02")["document_id"] == 102
        assert database.get_occurrence_detail(january.id).pending_match is None
        assignment = next(
            item for item in database.series_assignments(series.id) if item["document_id"] == 102
        )
        assert assignment["legacy_period"] is None
        assert [item["period_key"] for item in assignment["confirmed"]] == ["2026-02"]
        with database.connect() as conn:
            assert (
                conn.execute(
                    """SELECT COUNT(*) FROM coverage_schedule_match_events
                   WHERE expectation_id = ? AND period_key = '2026-01'
                     AND document_id = 102 AND event_type = 'unmatched'""",
                    (expectation.id,),
                ).fetchone()[0]
                == 1
            )
            assert (
                conn.execute(
                    """SELECT COUNT(*) FROM coverage_recognition_events
                   WHERE occurrence_id = ? AND document_id = 102 AND event_type = 'discarded'""",
                    (january.id,),
                ).fetchone()[0]
                == 1
            )
        with pytest.raises(CoverageAssignmentConflict, match="previous period changed"):
            _confirm_period(
                database,
                march.id,
                102,
                date(2026, 2, 1),
                102,
                None,
                [],
                move_from_period_key="2026-01",
            )
        assert database._schedule_fulfillment(expectation.id, "2026-02")["document_id"] == 102
    finally:
        database.close()


def test_explicit_move_of_confirmed_primary_clears_previous_fulfillment(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        january, february = database.evaluate_coverage(date(2026, 2, 28), date(2026, 1, 1))[:2]
        _confirm_period(database, january.id, 101, date(2026, 1, 5), 101, None, [])

        _confirm_period(
            database,
            february.id,
            101,
            date(2026, 1, 5),
            101,
            None,
            [],
            move_from_period_key="2026-01",
        )

        assert database._schedule_fulfillment(expectation.id, "2026-01") is None
        assert database._schedule_fulfillment(expectation.id, "2026-02")["document_id"] == 101
        assert database.series_period_documents(series.id, expectation.id) == {"2026-02": [101]}
        assignment = next(
            item for item in database.series_assignments(series.id) if item["document_id"] == 101
        )
        assert [item["period_key"] for item in assignment["confirmed"]] == ["2026-02"]
        with database.connect() as conn:
            assert (
                conn.execute(
                    """SELECT event_type FROM coverage_schedule_match_events
                   WHERE expectation_id = ? AND period_key = '2026-01' AND document_id = 101
                   ORDER BY created_at DESC LIMIT 1""",
                    (expectation.id,),
                ).fetchone()["event_type"]
                == "unmatched"
            )
    finally:
        database.close()


def test_move_rolls_back_if_destination_primary_review_is_stale(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        database.add_series_members(series.id, [103])
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        january, february = database.evaluate_coverage(date(2026, 2, 28), date(2026, 1, 1))[:2]
        _confirm_period(database, january.id, 101, date(2026, 1, 5), 101, None, [])
        _confirm_period(database, january.id, 102, date(2026, 2, 1), 101, 101, [101])
        _confirm_period(database, february.id, 103, date(2026, 2, 5), 103, None, [])
        documents = {
            102: {"id": 102, "correspondent": 42, "created": "2026-02-01"},
            103: {"id": 103, "correspondent": 42, "created": "2026-02-05"},
        }
        dates = {102: date(2026, 2, 1), 103: date(2026, 2, 5)}
        with pytest.raises(CoverageAssignmentConflict, match="evidence changed"):
            database.confirm_occurrence_document(
                february.id,
                102,
                103,
                103,
                [103],
                move_from_period_key="2026-01",
                documents=documents,
                document_dates=dates,
                reviewed_recognitions={
                    102: review_recognition(expectation, documents[102], dates[102]),
                    103: review_recognition(expectation, None, None),
                },
                acknowledged_conflicts={102: [], 103: []},
                covered_dates={102: None, 103: None},
            )
        assert database.series_period_documents(series.id, expectation.id) == {
            "2026-01": [101, 102],
            "2026-02": [103],
        }
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == 101
        assert database._schedule_fulfillment(expectation.id, "2026-02")["document_id"] == 103
    finally:
        database.close()


def test_period_confirmation_rolls_back_if_primary_review_is_stale(tmp_path):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        occurrence = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))[0]
        _confirm(database, occurrence.id, 101, date(2026, 1, 5))
        documents = {
            101: {"id": 101, "correspondent": 42, "created": "2026-01-05"},
            102: {"id": 102, "correspondent": 42, "created": "2026-01-05"},
        }
        review = review_recognition(expectation, documents[102], date(2026, 1, 5))
        stale = review_recognition(expectation, None, None)
        conn = database.connect()
        events_before = conn.execute("SELECT COUNT(*) FROM coverage_recognition_events").fetchone()[
            0
        ]
        with pytest.raises(ValueError, match="evidence changed"):
            database.confirm_occurrence_document(
                occurrence.id,
                102,
                101,
                101,
                [101],
                documents=documents,
                document_dates={101: date(2026, 1, 5), 102: date(2026, 1, 5)},
                reviewed_recognitions={101: stale, 102: review},
                acknowledged_conflicts={},
                covered_dates={},
            )
        assert database.series_period_documents(series.id, expectation.id)["2026-01"] == [101]
        assert database._schedule_fulfillment(expectation.id, "2026-01")["document_id"] == 101
        assert (
            conn.execute("SELECT COUNT(*) FROM coverage_recognition_events").fetchone()[0]
            == events_before
        )
    finally:
        database.close()


@pytest.mark.parametrize("removed,remaining_primary", [(101, None), (102, 101)])
def test_correction_unmatches_only_selected_document_in_multi_document_period(
    tmp_path, removed, remaining_primary
):
    database = _database(tmp_path)
    try:
        _sync_bank(database)
        series = _series(database)
        expectation = _expectation(database, series.id)
        other_series = _empty_series(database, "Other")
        other = _expectation(database, other_series.id)
        database.update_source(42, DocumentSourceUpdate(disposition="expectations_configured"))
        rows = database.evaluate_coverage(date(2026, 1, 31), date(2026, 1, 1))
        occurrence = next(row for row in rows if row.expectation_id == expectation.id)
        _confirm(database, occurrence.id, 101, date(2026, 1, 5))
        _confirm_period(database, occurrence.id, 102, date(2026, 1, 5), 101, 101, [101])
        correction = SeriesCorrection(operation="remove", document_ids=[removed])
        preview = database.preview_series_correction(series.id, correction)
        assert [row["document_id"] for row in preview["affected_schedule_matches"]] == [removed]
        resolution = SeriesMatchResolution(
            document_id=removed,
            expectation_id=expectation.id,
            period_key="2026-01",
            action="unmatch",
        )
        database.apply_series_correction(series.id, correction, preview, [resolution])
        primary = database._schedule_fulfillment(expectation.id, "2026-01")
        assert (primary["document_id"] if primary else None) == remaining_primary
        assert database.series_period_documents(series.id, expectation.id)["2026-01"] == [
            102 if removed == 101 else 101
        ]
        assert database.series_period_documents(other_series.id, other.id) == {}
    finally:
        database.close()
