from __future__ import annotations

import json
import re
import sqlite3
import uuid
from calendar import monthrange
from contextlib import contextmanager, nullcontext
from datetime import UTC, date, datetime, timedelta
from pathlib import Path
from typing import Any

from doc_intelligence_hub.core.performance import ObservedSourceConnection
from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import stable_digest
from doc_intelligence_hub.modules.document_sources.models import (
    Cadence,
    CalendarRule,
    CoverageHumanConfirmation,
    CoverageOccurrence,
    CoverageOccurrenceDetail,
    CoveragePendingMatch,
    DocumentExpectation,
    DocumentExpectationCreate,
    DocumentExpectationPolicy,
    DocumentExpectationUpdate,
    DocumentSeries,
    DocumentSeriesCreate,
    DocumentSeriesUpdate,
    DocumentSource,
    DocumentSourceUpdate,
    ExternalSignalRelationship,
    ExternalSignalRelationshipUpdate,
    GuidedSeriesSetup,
    GuidedSeriesSetupResult,
    RecognitionConflict,
    RecognitionReview,
    SeriesCorrection,
    SeriesMatchResolution,
    SourceCategoryUpdate,
    SourceMetadataUpdate,
    SourceReopenRequest,
    SourceSeriesAnalysisResult,
    requires_schedule_review,
)
from doc_intelligence_hub.modules.document_sources.recognition import review_recognition
from doc_intelligence_hub.modules.document_sources.series_tag_projection_schema import (
    install_series_tag_projection_schema,
)
from doc_intelligence_hub.modules.statements.correspondent_models import ExpectationPolicySuggestion

SOURCE_SCHEMA_VERSION = 9

_SCHEMA = """
CREATE TABLE IF NOT EXISTS document_source_schema_version (
    version INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS document_sources (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    current_name TEXT NOT NULL,
    review_state TEXT NOT NULL CHECK (review_state IN ('needs_review', 'resolved')),
    disposition TEXT CHECK (disposition IN (
        'expectations_configured', 'no_series_expected', 'historical_only',
        'waiting_for_history', 'ignored_retired'
    )),
    lifecycle TEXT NOT NULL DEFAULT 'active'
        CHECK (lifecycle IN ('active', 'orphaned', 'retired')),
    reopen_reasons_json TEXT NOT NULL DEFAULT '["new_source"]',
    waiting_revisit_date TEXT,
    aliases_json TEXT NOT NULL DEFAULT '[]',
    category TEXT,
    category_tag_id INTEGER CHECK (category_tag_id IS NULL OR category_tag_id > 0),
    website_url TEXT,
    icon TEXT,
    waiting_monitoring_enabled INTEGER NOT NULL DEFAULT 0,
    notes TEXT,
    last_evidence_at TEXT,
    last_reviewed_at TEXT,
    orphaned_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id)
);

CREATE INDEX IF NOT EXISTS idx_document_sources_queue
    ON document_sources(deployment_id, review_state, disposition, lifecycle);

CREATE TABLE IF NOT EXISTS document_groups (
    deployment_id TEXT NOT NULL,
    tag_id INTEGER NOT NULL CHECK (tag_id > 0),
    status TEXT NOT NULL CHECK (status IN ('open', 'closed')),
    revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, tag_id)
);

CREATE TABLE IF NOT EXISTS document_group_settings (
    deployment_id TEXT PRIMARY KEY,
    root_tag_id INTEGER CHECK (root_tag_id IS NULL OR root_tag_id > 0)
);

CREATE TABLE IF NOT EXISTS document_group_events (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    tag_id INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_source_events (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_series_v2 (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    source_correspondent_id INTEGER NOT NULL,
    name TEXT NOT NULL,
    kind TEXT NOT NULL,
    discriminator TEXT,
    icon TEXT,
    icon_image BLOB,
    paid_from_account_id TEXT,
    expected_payment_mode TEXT,
    tyrion_payee_ref TEXT,
    tyrion_payee_name TEXT,
    monarch_category_id TEXT,
    monarch_category_name TEXT,
    schedule_json TEXT,
    membership_revision INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    FOREIGN KEY (deployment_id, source_correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS document_series_members_v2 (
    series_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL,
    document_date TEXT,
    period_key TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (series_id, document_id)
);
CREATE INDEX IF NOT EXISTS idx_series_members_document
    ON document_series_members_v2(document_id, series_id);

CREATE TABLE IF NOT EXISTS guided_series_setup_tombstones (
    deployment_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    PRIMARY KEY (deployment_id, request_id)
);

CREATE TABLE IF NOT EXISTS guided_series_setup_cancellations (
    deployment_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    PRIMARY KEY (deployment_id, request_id)
);

CREATE TABLE IF NOT EXISTS covered_date_series_queue (
    deployment_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    generation INTEGER NOT NULL DEFAULT 1,
    state TEXT NOT NULL DEFAULT 'pending',
    force INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    PRIMARY KEY (deployment_id, document_id)
);

CREATE TABLE IF NOT EXISTS covered_date_series_queue_sequence (
    deployment_id TEXT PRIMARY KEY,
    generation INTEGER NOT NULL
);

BEGIN IMMEDIATE;
INSERT INTO covered_date_series_queue_sequence (deployment_id, generation)
SELECT deployment_id, MAX(generation) FROM covered_date_series_queue GROUP BY deployment_id
ON CONFLICT(deployment_id) DO UPDATE SET generation = excluded.generation
WHERE excluded.generation > covered_date_series_queue_sequence.generation;

CREATE TRIGGER IF NOT EXISTS covered_date_series_member_added_v2
AFTER INSERT ON document_series_members_v2
BEGIN
    INSERT INTO covered_date_series_queue_sequence (deployment_id, generation)
    SELECT deployment_id, 1 FROM document_series_v2 WHERE id = NEW.series_id
    ON CONFLICT(deployment_id) DO UPDATE SET generation = generation + 1;
    INSERT INTO covered_date_series_queue (deployment_id, document_id, generation)
    SELECT s.deployment_id, NEW.document_id, q.generation FROM document_series_v2 s
    JOIN covered_date_series_queue_sequence q ON q.deployment_id = s.deployment_id
    WHERE s.id = NEW.series_id
    ON CONFLICT(deployment_id, document_id) DO UPDATE SET
        generation = excluded.generation, state = 'pending', last_error = NULL;
END;
DROP TRIGGER IF EXISTS covered_date_series_member_added;
COMMIT;

CREATE TRIGGER IF NOT EXISTS covered_date_series_member_removed
AFTER DELETE ON document_series_members_v2
BEGIN
    DELETE FROM covered_date_series_queue
    WHERE document_id = OLD.document_id
      AND deployment_id = (SELECT deployment_id FROM document_series_v2 WHERE id = OLD.series_id)
      AND NOT EXISTS (
          SELECT 1 FROM document_series_members_v2 m
          JOIN document_series_v2 s ON s.id = m.series_id
          WHERE s.deployment_id = covered_date_series_queue.deployment_id
            AND m.document_id = OLD.document_id
      );
END;

CREATE TRIGGER IF NOT EXISTS covered_date_series_member_moved
AFTER UPDATE OF series_id, document_id ON document_series_members_v2
WHEN OLD.series_id != NEW.series_id OR OLD.document_id != NEW.document_id
BEGIN
    DELETE FROM covered_date_series_queue
    WHERE document_id = OLD.document_id
      AND deployment_id = (SELECT deployment_id FROM document_series_v2 WHERE id = OLD.series_id)
      AND NOT EXISTS (
          SELECT 1 FROM document_series_members_v2 m
          JOIN document_series_v2 s ON s.id = m.series_id
          WHERE s.deployment_id = covered_date_series_queue.deployment_id
            AND m.document_id = OLD.document_id
      );
    INSERT INTO covered_date_series_queue_sequence (deployment_id, generation)
    SELECT deployment_id, 1 FROM document_series_v2 WHERE id = NEW.series_id
    ON CONFLICT(deployment_id) DO UPDATE SET generation = generation + 1;
    INSERT OR IGNORE INTO covered_date_series_queue (deployment_id, document_id, generation)
    SELECT s.deployment_id, NEW.document_id, q.generation FROM document_series_v2 s
    JOIN covered_date_series_queue_sequence q ON q.deployment_id = s.deployment_id
    WHERE s.id = NEW.series_id;
END;

CREATE TRIGGER IF NOT EXISTS covered_date_series_deleted
BEFORE DELETE ON document_series_v2
BEGIN
    DELETE FROM covered_date_series_queue
    WHERE deployment_id = OLD.deployment_id
      AND document_id IN (
          SELECT document_id FROM document_series_members_v2 WHERE series_id = OLD.id
      )
      AND NOT EXISTS (
          SELECT 1 FROM document_series_members_v2 m
          JOIN document_series_v2 s ON s.id = m.series_id
          WHERE s.deployment_id = OLD.deployment_id AND s.id != OLD.id
            AND m.document_id = covered_date_series_queue.document_id
      );
END;

CREATE TABLE IF NOT EXISTS document_series_period_suggestion_dismissals (
    series_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    period_key TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (series_id, document_id, period_key),
    FOREIGN KEY (series_id, document_id)
        REFERENCES document_series_members_v2(series_id, document_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS document_series_corrections (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    source_series_id TEXT NOT NULL,
    target_series_id TEXT,
    preview_json TEXT NOT NULL,
    resolutions_json TEXT NOT NULL,
    created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS document_title_rules (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    name TEXT NOT NULL,
    correspondent_id INTEGER,
    document_type_id INTEGER,
    mode TEXT NOT NULL DEFAULT 'matching',
    match_tag_id INTEGER,
    match_tag_mode TEXT NOT NULL DEFAULT 'exact',
    convention_json TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK (mode = 'manual' OR correspondent_id IS NOT NULL OR document_type_id IS NOT NULL OR match_tag_id IS NOT NULL)
);

CREATE TABLE IF NOT EXISTS document_title_rule_exceptions (
    deployment_id TEXT NOT NULL,
    rule_id TEXT NOT NULL REFERENCES document_title_rules(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL,
    preview_id TEXT NOT NULL,
    rule_updated_at TEXT,
    PRIMARY KEY (deployment_id, rule_id, document_id)
);

CREATE TABLE IF NOT EXISTS source_title_exceptions (
    deployment_id TEXT NOT NULL,
    expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    document_id INTEGER NOT NULL,
    title TEXT NOT NULL,
    preview_id TEXT NOT NULL,
    expectation_updated_at TEXT NOT NULL,
    membership_revision INTEGER NOT NULL,
    member_created_at TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, expectation_id, document_id)
);

CREATE TABLE IF NOT EXISTS series_schedule_migration_review (
    deployment_id TEXT NOT NULL,
    series_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    previous_series_id TEXT,
    reason TEXT NOT NULL,
    PRIMARY KEY (deployment_id, series_id)
);

CREATE TABLE IF NOT EXISTS document_series_legacy_aliases (
    deployment_id TEXT NOT NULL,
    legacy_id TEXT NOT NULL,
    series_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    provider_key TEXT,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, legacy_id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_series_legacy_provider_key
    ON document_series_legacy_aliases(deployment_id, provider_key)
    WHERE provider_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS guided_series_setup_requests (
    deployment_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    result_json TEXT NOT NULL,
    PRIMARY KEY (deployment_id, request_id)
);

CREATE TABLE IF NOT EXISTS guided_series_setup_rejections (
    deployment_id TEXT NOT NULL,
    request_id TEXT NOT NULL,
    request_json TEXT NOT NULL,
    message TEXT NOT NULL,
    status_code INTEGER NOT NULL,
    PRIMARY KEY (deployment_id, request_id)
);

CREATE TABLE IF NOT EXISTS document_series_deletion_receipts (
    deployment_id TEXT NOT NULL,
    series_id TEXT NOT NULL,
    revision TEXT NOT NULL,
    PRIMARY KEY (deployment_id, series_id, revision)
);

CREATE TABLE IF NOT EXISTS standalone_occurrence_attachments (
    occurrence_id TEXT PRIMARY KEY REFERENCES coverage_occurrences(id) ON DELETE CASCADE,
    series_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS external_signal_relationships (
    deployment_id TEXT NOT NULL,
    signal_id TEXT NOT NULL,
    source_correspondent_id INTEGER,
    resolution TEXT NOT NULL,
    safe_label TEXT,
    revisit_date TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, signal_id),
    FOREIGN KEY (deployment_id, source_correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS external_signal_series_links (
    deployment_id TEXT NOT NULL,
    signal_id TEXT NOT NULL,
    series_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, signal_id, series_id),
    FOREIGN KEY (series_id) REFERENCES document_series_v2(id) ON DELETE RESTRICT
);

CREATE TABLE IF NOT EXISTS coverage_occurrences (
    id TEXT PRIMARY KEY,
    deployment_id TEXT NOT NULL,
    expectation_id TEXT NOT NULL,
    period_key TEXT NOT NULL,
    due_start TEXT NOT NULL,
    due_end TEXT NOT NULL,
    state TEXT NOT NULL,
    fulfilled_document_id INTEGER,
    fulfilled_at TEXT,
    evaluated_at TEXT NOT NULL,
    UNIQUE (deployment_id, expectation_id, period_key),
    FOREIGN KEY (expectation_id) REFERENCES document_series_v2(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS coverage_occurrence_overrides (
    occurrence_id TEXT PRIMARY KEY REFERENCES coverage_occurrences(id) ON DELETE CASCADE,
    grace_extended_until TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coverage_occurrence_skips (
    occurrence_id TEXT PRIMARY KEY REFERENCES coverage_occurrences(id) ON DELETE CASCADE,
    skipped_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS coverage_period_primaries (
    deployment_id TEXT NOT NULL,
    expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    period_key TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    PRIMARY KEY (deployment_id, expectation_id, period_key)
);

CREATE TABLE IF NOT EXISTS document_series_suggestion_dismissals (
    deployment_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    series_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, document_id, series_id)
);

CREATE TABLE IF NOT EXISTS document_series_relevance_decisions (
    deployment_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    fingerprint TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, document_id)
);

CREATE TABLE IF NOT EXISTS source_series_analysis (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    signal_id TEXT NOT NULL DEFAULT '',
    result_json TEXT NOT NULL,
    analyzed_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, signal_id),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_candidate_dismissals (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    suggestion_key TEXT NOT NULL,
    document_ids_json TEXT NOT NULL,
    kind TEXT NOT NULL,
    series_discriminator TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, suggestion_key),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_document_exclusions (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    document_id INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, document_id),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_exclusion_rules (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    example_document_id INTEGER NOT NULL,
    example_title TEXT NOT NULL,
    normalized_title TEXT NOT NULL,
    document_type_id INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, id),
    UNIQUE (deployment_id, correspondent_id, normalized_title, document_type_id),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_custom_icons (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    image BLOB NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_exclusion_rule_dismissals (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    rule_id TEXT NOT NULL,
    document_id INTEGER NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, rule_id, document_id),
    FOREIGN KEY (deployment_id, correspondent_id, rule_id)
        REFERENCES source_exclusion_rules(deployment_id, correspondent_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_website_lookup_settings (
    deployment_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS source_website_lookups (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    id TEXT NOT NULL,
    website_url TEXT NOT NULL,
    status TEXT NOT NULL,
    site_title TEXT,
    category TEXT,
    icon BLOB,
    warning TEXT,
    error TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS source_payee_suggestion_dismissals (
    deployment_id TEXT NOT NULL,
    correspondent_id INTEGER NOT NULL,
    candidate_id TEXT NOT NULL,
    basis TEXT NOT NULL,
    display_hint TEXT NOT NULL,
    PRIMARY KEY (deployment_id, correspondent_id, candidate_id, basis),
    FOREIGN KEY (deployment_id, correspondent_id)
        REFERENCES document_sources(deployment_id, correspondent_id) ON DELETE CASCADE
);
"""

_MATCH_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS coverage_schedule_matches (
           expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE RESTRICT,
           period_key TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           document_date TEXT,
           provenance TEXT NOT NULL,
           updated_at TEXT NOT NULL,
           PRIMARY KEY (expectation_id, period_key)
       )""",
    """CREATE TABLE IF NOT EXISTS coverage_schedule_match_events (
           id TEXT PRIMARY KEY,
           expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE RESTRICT,
           period_key TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           document_date TEXT,
           event_type TEXT NOT NULL,
           created_at TEXT NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS coverage_schedule_documents (
           expectation_id TEXT NOT NULL REFERENCES document_series_v2(id) ON DELETE RESTRICT,
           period_key TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           document_date TEXT,
           evidence_json TEXT,
           updated_at TEXT NOT NULL,
           PRIMARY KEY (expectation_id, period_key, document_id),
           UNIQUE (expectation_id, document_id)
       )""",
    """CREATE TRIGGER IF NOT EXISTS coverage_schedule_match_document_insert
       AFTER INSERT ON coverage_schedule_matches BEGIN
           INSERT INTO coverage_schedule_documents
             (expectation_id, period_key, document_id, document_date, updated_at)
           SELECT NEW.expectation_id, NEW.period_key, NEW.document_id,
                  NEW.document_date, NEW.updated_at
           WHERE NOT EXISTS (SELECT 1 FROM coverage_schedule_documents
                             WHERE expectation_id=NEW.expectation_id
                               AND document_id=NEW.document_id);
       END""",
    """CREATE TRIGGER IF NOT EXISTS coverage_schedule_match_document_update
       AFTER UPDATE ON coverage_schedule_matches BEGIN
           INSERT INTO coverage_schedule_documents
             (expectation_id, period_key, document_id, document_date, updated_at)
           SELECT NEW.expectation_id, NEW.period_key, NEW.document_id,
                  NEW.document_date, NEW.updated_at
           WHERE NOT EXISTS (SELECT 1 FROM coverage_schedule_documents
                             WHERE expectation_id=NEW.expectation_id
                               AND document_id=NEW.document_id);
       END""",
)

_RECOGNITION_SCHEMA = (
    """CREATE TABLE IF NOT EXISTS coverage_recognition_pending (
           occurrence_id TEXT PRIMARY KEY REFERENCES coverage_occurrences(id) ON DELETE RESTRICT,
           document_id INTEGER NOT NULL,
           document_date TEXT,
           review_json TEXT NOT NULL,
           created_at TEXT NOT NULL,
           updated_at TEXT NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS coverage_recognition_events (
           id TEXT PRIMARY KEY,
           occurrence_id TEXT NOT NULL REFERENCES coverage_occurrences(id) ON DELETE RESTRICT,
           document_id INTEGER NOT NULL,
           event_type TEXT NOT NULL,
           decision_json TEXT NOT NULL,
           created_at TEXT NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS coverage_human_confirmations (
           expectation_id TEXT NOT NULL,
           period_key TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           covered_start TEXT,
           covered_end TEXT,
           evidence_json TEXT NOT NULL,
           review_required INTEGER NOT NULL DEFAULT 0,
           updated_at TEXT NOT NULL,
           PRIMARY KEY (expectation_id, period_key),
           FOREIGN KEY (expectation_id, period_key)
             REFERENCES coverage_schedule_matches(expectation_id, period_key) ON DELETE CASCADE
       )""",
)


def _now() -> str:
    return datetime.now(UTC).isoformat()


class CoverageAssignmentConflict(ValueError):
    def __init__(self, code: str, message: str) -> None:
        self.code = code
        super().__init__(message)


@contextmanager
def _attachment_transaction(conn: sqlite3.Connection):
    if not conn.in_transaction:
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            yield
    else:
        conn.execute("SAVEPOINT attach_standalone")
        try:
            yield
        except BaseException:
            conn.execute("ROLLBACK TO SAVEPOINT attach_standalone")
            conn.execute("RELEASE SAVEPOINT attach_standalone")
            raise
        else:
            conn.execute("RELEASE SAVEPOINT attach_standalone")


def _drop_match_document_triggers(conn: sqlite3.Connection) -> list[str]:
    triggers = conn.execute(
        """SELECT name, sql FROM sqlite_master
           WHERE type = 'trigger'
             AND name IN ('coverage_schedule_match_document_insert',
                          'coverage_schedule_match_document_update')"""
    ).fetchall()
    for trigger in triggers:
        conn.execute(f'DROP TRIGGER "{trigger["name"]}"')
    return [trigger["sql"] for trigger in triggers]


class GuidedSetupRejected(Exception):
    """A setup request was rejected and cannot subsequently create a series."""

    def __init__(self, message: str, status_code: int) -> None:
        super().__init__(message)
        self.status_code = status_code


class SourceDatabase:
    def __init__(self, path: str | Path, deployment_id: str) -> None:
        self.path = str(path)
        self.deployment_id = deployment_id
        self._connection: sqlite3.Connection | None = None

    def connect(self) -> sqlite3.Connection:
        if self._connection is None:
            self._connection = sqlite3.connect(
                self.path, check_same_thread=False, factory=ObservedSourceConnection
            )
            self._connection.row_factory = sqlite3.Row
            self._connection.execute("PRAGMA foreign_keys = ON")
            self._connection.executescript(_SCHEMA)
            self._migrate_naming_rules()
            exception_rule_columns = {
                row["name"]
                for row in self._connection.execute(
                    "PRAGMA table_info(document_title_rule_exceptions)"
                )
            }
            if "rule_updated_at" not in exception_rule_columns:
                self._connection.execute("BEGIN IMMEDIATE")
                exception_rule_columns = {
                    row["name"]
                    for row in self._connection.execute(
                        "PRAGMA table_info(document_title_rule_exceptions)"
                    )
                }
                if "rule_updated_at" not in exception_rule_columns:
                    self._connection.execute(
                        "ALTER TABLE document_title_rule_exceptions ADD COLUMN rule_updated_at TEXT"
                    )
                self._connection.commit()
            self._connection.execute("""CREATE UNIQUE INDEX IF NOT EXISTS idx_title_rules_conditions
                ON document_title_rules(deployment_id, COALESCE(correspondent_id, 0),
                    COALESCE(document_type_id, 0), COALESCE(match_tag_id, 0),
                    CASE WHEN match_tag_id IS NULL THEN '' ELSE match_tag_mode END)
                WHERE mode = 'matching'""")
            exception_columns = {
                row["name"]
                for row in self._connection.execute(
                    "PRAGMA table_info(source_title_exceptions)"
                ).fetchall()
            }
            if "member_created_at" not in exception_columns:
                self._connection.execute("BEGIN IMMEDIATE")
                exception_columns = {
                    row["name"]
                    for row in self._connection.execute(
                        "PRAGMA table_info(source_title_exceptions)"
                    ).fetchall()
                }
                if "member_created_at" not in exception_columns:
                    self._connection.execute(
                        "ALTER TABLE source_title_exceptions ADD COLUMN member_created_at TEXT"
                    )
                self._connection.commit()
            source_columns = {
                row["name"]
                for row in self._connection.execute(
                    "PRAGMA table_info(document_sources)"
                ).fetchall()
            }
            if not {
                "category",
                "category_tag_id",
                "waiting_monitoring_enabled",
                "website_url",
                "icon",
            }.issubset(source_columns):
                self._connection.execute("BEGIN IMMEDIATE")
                source_columns = {
                    row["name"]
                    for row in self._connection.execute(
                        "PRAGMA table_info(document_sources)"
                    ).fetchall()
                }
                if "category" not in source_columns:
                    self._connection.execute(
                        "ALTER TABLE document_sources ADD COLUMN category TEXT"
                    )
                if "category_tag_id" not in source_columns:
                    self._connection.execute(
                        "ALTER TABLE document_sources ADD COLUMN "
                        "category_tag_id INTEGER CHECK (category_tag_id IS NULL OR category_tag_id > 0)"
                    )
                if "waiting_monitoring_enabled" not in source_columns:
                    self._connection.execute(
                        "ALTER TABLE document_sources ADD COLUMN "
                        "waiting_monitoring_enabled INTEGER NOT NULL DEFAULT 0"
                    )
                if "website_url" not in source_columns:
                    self._connection.execute(
                        "ALTER TABLE document_sources ADD COLUMN website_url TEXT"
                    )
                if "icon" not in source_columns:
                    self._connection.execute("ALTER TABLE document_sources ADD COLUMN icon TEXT")
            expectation_columns = {
                row["name"]
                for row in self._connection.execute(
                    "PRAGMA table_info(source_expectations)"
                ).fetchall()
            }
            if expectation_columns and not {
                "acquisition_notes",
                "covered_period_convention",
            }.issubset(expectation_columns):
                if not self._connection.in_transaction:
                    self._connection.execute("BEGIN IMMEDIATE")
                expectation_columns = {
                    row["name"]
                    for row in self._connection.execute(
                        "PRAGMA table_info(source_expectations)"
                    ).fetchall()
                }
                if "acquisition_notes" not in expectation_columns:
                    self._connection.execute(
                        "ALTER TABLE source_expectations ADD COLUMN acquisition_notes TEXT"
                    )
                if "covered_period_convention" not in expectation_columns:
                    self._connection.execute(
                        "ALTER TABLE source_expectations ADD COLUMN covered_period_convention TEXT"
                    )
            series_columns = {
                row["name"]
                for row in self._connection.execute(
                    "PRAGMA table_info(document_series_v2)"
                ).fetchall()
            }
            added_series_columns = (
                "paid_from_account_id",
                "expected_payment_mode",
                "tyrion_payee_ref",
                "tyrion_payee_name",
                "monarch_category_id",
                "monarch_category_name",
                "schedule_json",
                "icon",
                "icon_image",
            )
            if not set(added_series_columns).issubset(series_columns):
                if not self._connection.in_transaction:
                    self._connection.execute("BEGIN IMMEDIATE")
                series_columns = {
                    row["name"]
                    for row in self._connection.execute(
                        "PRAGMA table_info(document_series_v2)"
                    ).fetchall()
                }
                for column in added_series_columns:
                    if column not in series_columns:
                        self._connection.execute(
                            f"ALTER TABLE document_series_v2 ADD COLUMN {column} {'BLOB' if column == 'icon_image' else 'TEXT'}"
                        )
            self._connection.commit()
            try:
                self._migrate_source_dispositions(self._connection)
                with self._connection:
                    self._connection.execute("BEGIN IMMEDIATE")
                    row = self._connection.execute(
                        "SELECT version FROM document_source_schema_version LIMIT 1"
                    ).fetchone()
                    if row is not None and row["version"] not in {
                        1,
                        2,
                        3,
                        4,
                        5,
                        6,
                        7,
                        8,
                        SOURCE_SCHEMA_VERSION,
                    }:
                        raise RuntimeError(
                            f"Document source schema {row['version']} is not supported"
                        )
                    for statement in (*_MATCH_SCHEMA, *_RECOGNITION_SCHEMA):
                        self._connection.execute(statement)
                    install_series_tag_projection_schema(self._connection)
                    if row is None:
                        self._connection.execute(
                            "INSERT INTO document_source_schema_version(version) VALUES (?)",
                            (SOURCE_SCHEMA_VERSION,),
                        )
                    elif row["version"] == 1:
                        self._snapshot_legacy_matches(self._connection)
                        self._snapshot_schedule_documents(self._connection, include_legacy=True)
                        self._connection.execute(
                            "UPDATE document_source_schema_version SET version = ?",
                            (SOURCE_SCHEMA_VERSION,),
                        )
                    elif row["version"] in {2, 3, 4}:
                        self._snapshot_schedule_documents(self._connection, include_legacy=False)
                        self._connection.execute(
                            "UPDATE document_source_schema_version SET version = ?",
                            (SOURCE_SCHEMA_VERSION,),
                        )
                    elif row["version"] == 5:
                        self._connection.execute(
                            "UPDATE document_source_schema_version SET version = ?",
                            (SOURCE_SCHEMA_VERSION,),
                        )
                    if row is not None and row["version"] < 7:
                        self._migrate_series_schedules(self._connection)
                        self._connection.execute(
                            "UPDATE document_source_schema_version SET version = ?",
                            (SOURCE_SCHEMA_VERSION,),
                        )
            except BaseException:
                self._connection.close()
                self._connection = None
                raise
            if row is not None and row["version"] < SOURCE_SCHEMA_VERSION:
                self._migrate_series_policy_into_series(self._connection)
            self._migrate_statement_expectations_into_series(self._connection)
            self._snapshot_acquisition_sources(self._connection)
            columns = {
                item["name"]
                for item in self._connection.execute("PRAGMA table_info(source_expectations)")
            }
            if columns and "acquisition_json" not in columns:
                with self._connection:
                    self._connection.execute("BEGIN IMMEDIATE")
                    columns = {
                        item["name"]
                        for item in self._connection.execute(
                            "PRAGMA table_info(source_expectations)"
                        )
                    }
                    if "acquisition_json" not in columns:
                        self._connection.execute("DROP VIEW source_expectations")
                    self._create_series_schedule_view(self._connection)
            else:
                self._create_series_schedule_view(self._connection)
            self._create_document_expectations_compatibility_view(self._connection)
        return self._connection

    @staticmethod
    def _snapshot_acquisition_sources(conn: sqlite3.Connection) -> None:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'acquisition_sources'"
        ).fetchone():
            return
        with conn:
            conn.execute(
                """UPDATE document_series_v2 AS series
                   SET schedule_json = json_set(schedule_json, '$.acquisition', json((
                       SELECT json_object('channel', source.channel,
                           'delivery_mode', source.delivery_mode,
                           'instructions', source.instructions, 'portal_url', source.portal_url)
                       FROM acquisition_sources AS source
                       WHERE source.deployment_id = series.deployment_id
                         AND source.id = json_extract(series.schedule_json, '$.acquisition_source_id')
                   )))
                   WHERE json_extract(schedule_json, '$.acquisition_source_id') IS NOT NULL
                     AND json_extract(schedule_json, '$.acquisition') IS NULL
                     AND EXISTS (
                       SELECT 1 FROM acquisition_sources AS source
                       WHERE source.deployment_id = series.deployment_id
                         AND source.id = json_extract(series.schedule_json, '$.acquisition_source_id')
                     )"""
            )

    @staticmethod
    def _migrate_source_dispositions(conn: sqlite3.Connection) -> None:
        sql = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'document_sources'"
        ).fetchone()["sql"]
        if "'historical_only'" in sql:
            return
        conn.execute("PRAGMA foreign_keys = OFF")
        try:
            with conn:
                conn.execute("BEGIN IMMEDIATE")
                sql = conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'document_sources'"
                ).fetchone()["sql"]
                if "'historical_only'" in sql:
                    return
                compatibility_view = conn.execute(
                    "SELECT type FROM sqlite_master WHERE name = 'document_expectations'"
                ).fetchone()
                if compatibility_view is not None and compatibility_view["type"] == "view":
                    # Its insert trigger references document_sources during the table rebuild.
                    conn.execute("DROP VIEW document_expectations")
                updated = sql.replace(
                    "CREATE TABLE document_sources", "CREATE TABLE document_sources_migrated", 1
                ).replace("'no_series_expected'", "'no_series_expected', 'historical_only'", 1)
                if (
                    updated == sql
                    or "CREATE TABLE document_sources_migrated" not in updated
                    or "'historical_only'" not in updated
                ):
                    raise RuntimeError("Cannot migrate the document source disposition constraint")
                objects = conn.execute(
                    """SELECT sql FROM sqlite_master WHERE tbl_name = 'document_sources'
                       AND type IN ('index', 'trigger') AND sql IS NOT NULL"""
                ).fetchall()
                conn.execute(updated)
                conn.execute("INSERT INTO document_sources_migrated SELECT * FROM document_sources")
                conn.execute("DROP TABLE document_sources")
                conn.execute("ALTER TABLE document_sources_migrated RENAME TO document_sources")
                for obj in objects:
                    conn.execute(obj["sql"])
                if conn.execute("PRAGMA foreign_key_check").fetchone():
                    raise RuntimeError(
                        "Document source disposition migration failed foreign key validation"
                    )
        finally:
            conn.execute("PRAGMA foreign_keys = ON")

    @staticmethod
    def _create_series_schedule_view(conn: sqlite3.Connection) -> None:
        conn.execute(
            """CREATE VIEW IF NOT EXISTS source_expectations AS
               SELECT s.id, s.deployment_id, s.source_correspondent_id,
                      s.id AS series_id, s.name, s.kind,
                      json_extract(s.schedule_json, '$.expectation_mode') AS expectation_mode,
                      json_extract(s.schedule_json, '$.status') AS status,
                      json_extract(s.schedule_json, '$.document_type_id') AS document_type_id,
                      json_extract(s.schedule_json, '$.cadence') AS cadence_json,
                      json_extract(s.schedule_json, '$.covered_period_convention')
                          AS covered_period_convention,
                      json_extract(s.schedule_json, '$.importance') AS importance,
                      json_extract(s.schedule_json, '$.monitoring_mode') AS monitoring_mode,
                      json_extract(s.schedule_json, '$.calendar_rule') AS calendar_rule_json,
                      json_extract(s.schedule_json, '$.availability_window')
                          AS availability_window_json,
                      json_extract(s.schedule_json, '$.grace_period_days') AS grace_period_days,
                      json_extract(s.schedule_json, '$.escalation_policy')
                          AS escalation_policy_json,
                      json_extract(s.schedule_json, '$.fulfillment_rule') AS fulfillment_rule_json,
                      json_extract(s.schedule_json, '$.evidence') AS evidence_json,
                      json_extract(s.schedule_json, '$.title_convention')
                          AS title_convention_json,
                      json_extract(s.schedule_json, '$.metadata_policy') AS metadata_policy_json,
                      json_extract(s.schedule_json, '$.acquisition_source_id')
                          AS acquisition_source_id,
                      json_extract(s.schedule_json, '$.acquisition') AS acquisition_json,
                      json_extract(s.schedule_json, '$.acquisition_notes') AS acquisition_notes,
                      json_extract(s.schedule_json, '$.created_at') AS created_at,
                      json_extract(s.schedule_json, '$.updated_at') AS updated_at
               FROM document_series_v2 s
               WHERE s.schedule_json IS NOT NULL"""
        )

    @staticmethod
    def _create_document_expectations_compatibility_view(conn: sqlite3.Connection) -> None:
        trigger = conn.execute(
            "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'document_expectations_update'"
        ).fetchone()
        if trigger and "'acquisition', json_extract(schedule_json" not in trigger["sql"]:
            conn.execute("DROP TRIGGER document_expectations_update")
        conn.execute(
            """CREATE VIEW IF NOT EXISTS document_expectations AS
               SELECT s.id, s.deployment_id,
                      s.source_correspondent_id AS correspondent_id,
                      s.kind,
                      json_extract(s.schedule_json, '$.document_type_id') AS document_type_id,
                      s.id AS statement_series_id,
                      COALESCE(
                          (SELECT json_group_array(m.document_id)
                           FROM document_series_members_v2 m
                           WHERE m.series_id = s.id),
                          '[]'
                      ) AS document_ids_json,
                      s.discriminator AS series_discriminator,
                      json_extract(s.schedule_json, '$.expectation_mode') AS expectation_mode,
                      json_extract(s.schedule_json, '$.status') AS status,
                      json_extract(s.schedule_json, '$.cadence') AS cadence_json,
                      json_extract(s.schedule_json, '$.covered_period_convention')
                          AS covered_period_convention,
                      json_extract(s.schedule_json, '$.importance') AS importance,
                      json_extract(s.schedule_json, '$.monitoring_mode') AS monitoring_mode,
                      json_extract(s.schedule_json, '$.calendar_rule') AS calendar_rule_json,
                      json_extract(s.schedule_json, '$.availability_window')
                          AS availability_window_json,
                      json_extract(s.schedule_json, '$.grace_period_days') AS grace_period_days,
                      json_extract(s.schedule_json, '$.escalation_policy')
                          AS escalation_policy_json,
                      json_extract(s.schedule_json, '$.fulfillment_rule') AS fulfillment_rule_json,
                      json_extract(s.schedule_json, '$.evidence') AS evidence_json,
                      json_extract(s.schedule_json, '$.title_convention')
                          AS title_convention_json,
                      json_extract(s.schedule_json, '$.metadata_policy') AS metadata_policy_json,
                      json_extract(s.schedule_json, '$.acquisition_source_id')
                          AS acquisition_source_id,
                      json_extract(s.schedule_json, '$.acquisition_notes') AS acquisition_notes,
                      (SELECT a.provider_key
                       FROM document_series_legacy_aliases a
                       WHERE a.deployment_id = s.deployment_id AND a.series_id = s.id
                         AND a.provider_key IS NOT NULL
                       ORDER BY a.legacy_id LIMIT 1) AS legacy_provider_key,
                      json_extract(s.schedule_json, '$.created_at') AS created_at,
                      json_extract(s.schedule_json, '$.updated_at') AS updated_at
               FROM document_series_v2 s
               WHERE s.schedule_json IS NOT NULL"""
        )
        conn.executescript(
            """
            CREATE TRIGGER IF NOT EXISTS document_expectations_insert
            INSTEAD OF INSERT ON document_expectations
            BEGIN
                INSERT OR IGNORE INTO document_sources (
                    deployment_id, correspondent_id, current_name, review_state,
                    lifecycle, reopen_reasons_json, created_at, updated_at
                )
                SELECT NEW.deployment_id, NEW.correspondent_id,
                       COALESCE(
                           (SELECT current_name FROM document_sources
                            WHERE deployment_id = NEW.deployment_id
                              AND correspondent_id = NEW.correspondent_id),
                           'Correspondent ' || NEW.correspondent_id
                       ),
                       'needs_review', 'active', '["new_source"]',
                       datetime('now'), datetime('now');

                INSERT OR IGNORE INTO document_series_v2 (
                    id, deployment_id, source_correspondent_id, name, kind,
                    discriminator, membership_revision, created_at, updated_at
                )
                SELECT COALESCE(
                           (SELECT series_id FROM document_series_legacy_aliases
                            WHERE deployment_id = NEW.deployment_id
                              AND legacy_id = NEW.statement_series_id),
                           NEW.statement_series_id,
                           NEW.id
                       ),
                       NEW.deployment_id, NEW.correspondent_id,
                       COALESCE(
                           (SELECT current_name FROM document_sources
                            WHERE deployment_id = NEW.deployment_id
                              AND correspondent_id = NEW.correspondent_id),
                           'Correspondent ' || NEW.correspondent_id
                       ),
                       NEW.kind, NEW.series_discriminator, 1,
                       COALESCE(NEW.created_at, datetime('now')),
                       COALESCE(NEW.updated_at, datetime('now'));

                SELECT CASE WHEN EXISTS (
                    SELECT 1 FROM document_series_v2
                    WHERE id = COALESCE(
                        (SELECT series_id FROM document_series_legacy_aliases
                         WHERE deployment_id = NEW.deployment_id
                           AND legacy_id = NEW.statement_series_id),
                        NEW.statement_series_id,
                        NEW.id
                    ) AND schedule_json IS NOT NULL
                ) THEN RAISE(ABORT, 'This series already has a schedule') END;

                INSERT OR IGNORE INTO document_series_members_v2 (
                    series_id, document_id, created_at
                )
                SELECT COALESCE(
                           (SELECT series_id FROM document_series_legacy_aliases
                            WHERE deployment_id = NEW.deployment_id
                              AND legacy_id = NEW.statement_series_id),
                           NEW.statement_series_id,
                           NEW.id
                       ),
                       CAST(value AS INTEGER), datetime('now')
                FROM json_each(COALESCE(NEW.document_ids_json, '[]'))
                WHERE CAST(value AS INTEGER) > 0;

                UPDATE document_series_v2
                SET schedule_json = json_object(
                    'expectation_mode', NEW.expectation_mode,
                    'status', NEW.status,
                    'document_type_id', NEW.document_type_id,
                    'cadence', CASE WHEN NEW.cadence_json IS NULL THEN NULL
                                    ELSE json(NEW.cadence_json) END,
                    'covered_period_convention', NEW.covered_period_convention,
                    'importance', NEW.importance,
                    'monitoring_mode', NEW.monitoring_mode,
                    'calendar_rule', CASE WHEN NEW.calendar_rule_json IS NULL THEN NULL
                                          ELSE json(NEW.calendar_rule_json) END,
                    'availability_window',
                        CASE WHEN NEW.availability_window_json IS NULL THEN NULL
                             ELSE json(NEW.availability_window_json) END,
                    'grace_period_days', NEW.grace_period_days,
                    'escalation_policy', json(NEW.escalation_policy_json),
                    'fulfillment_rule', json(NEW.fulfillment_rule_json),
                    'evidence', json(NEW.evidence_json),
                    'title_convention',
                        CASE WHEN NEW.title_convention_json IS NULL THEN NULL
                             ELSE json(NEW.title_convention_json) END,
                    'metadata_policy', json(NEW.metadata_policy_json),
                    'acquisition_source_id', NEW.acquisition_source_id,
                    'acquisition_notes', NEW.acquisition_notes,
                    'created_at', COALESCE(NEW.created_at, datetime('now')),
                    'updated_at', COALESCE(NEW.updated_at, datetime('now'))
                ),
                updated_at = COALESCE(NEW.updated_at, datetime('now'))
                WHERE id = COALESCE(
                    (SELECT series_id FROM document_series_legacy_aliases
                     WHERE deployment_id = NEW.deployment_id
                       AND legacy_id = NEW.statement_series_id),
                    NEW.statement_series_id,
                    NEW.id
                );

                INSERT OR IGNORE INTO document_series_legacy_aliases (
                    deployment_id, legacy_id, series_id, created_at
                )
                SELECT NEW.deployment_id, NEW.id, id, datetime('now')
                FROM document_series_v2
                WHERE id = COALESCE(
                    (SELECT series_id FROM document_series_legacy_aliases
                     WHERE deployment_id = NEW.deployment_id
                       AND legacy_id = NEW.statement_series_id),
                    NEW.statement_series_id,
                    NEW.id
                );

                INSERT OR IGNORE INTO document_series_legacy_aliases (
                    deployment_id, legacy_id, series_id, created_at
                )
                SELECT NEW.deployment_id, NEW.statement_series_id, id, datetime('now')
                FROM document_series_v2
                WHERE NEW.statement_series_id IS NOT NULL
                  AND id = COALESCE(
                      (SELECT series_id FROM document_series_legacy_aliases
                       WHERE deployment_id = NEW.deployment_id
                         AND legacy_id = NEW.statement_series_id),
                      NEW.statement_series_id,
                      NEW.id
                  );

                UPDATE document_series_legacy_aliases
                SET provider_key = NEW.legacy_provider_key
                WHERE deployment_id = NEW.deployment_id AND legacy_id = NEW.id
                  AND NEW.legacy_provider_key IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1 FROM document_series_legacy_aliases
                      WHERE deployment_id = NEW.deployment_id
                        AND provider_key = NEW.legacy_provider_key
                  );
            END;

            CREATE TRIGGER IF NOT EXISTS document_expectations_update
            INSTEAD OF UPDATE ON document_expectations
            BEGIN
                UPDATE document_series_v2
                SET discriminator = NEW.series_discriminator,
                    schedule_json = json_object(
                        'expectation_mode', NEW.expectation_mode,
                        'status', NEW.status,
                        'document_type_id', NEW.document_type_id,
                        'cadence', CASE WHEN NEW.cadence_json IS NULL THEN NULL
                                        ELSE json(NEW.cadence_json) END,
                        'covered_period_convention', NEW.covered_period_convention,
                        'importance', NEW.importance,
                        'monitoring_mode', NEW.monitoring_mode,
                        'calendar_rule', CASE WHEN NEW.calendar_rule_json IS NULL THEN NULL
                                              ELSE json(NEW.calendar_rule_json) END,
                        'availability_window',
                            CASE WHEN NEW.availability_window_json IS NULL THEN NULL
                                 ELSE json(NEW.availability_window_json) END,
                        'grace_period_days', NEW.grace_period_days,
                        'escalation_policy', json(NEW.escalation_policy_json),
                        'fulfillment_rule', json(NEW.fulfillment_rule_json),
                        'evidence', json(NEW.evidence_json),
                        'title_convention',
                            CASE WHEN NEW.title_convention_json IS NULL THEN NULL
                                 ELSE json(NEW.title_convention_json) END,
                        'metadata_policy', json(NEW.metadata_policy_json),
                        'acquisition', json_extract(schedule_json, '$.acquisition'),
                        'acquisition_source_id', NEW.acquisition_source_id,
                        'acquisition_notes', NEW.acquisition_notes,
                        'created_at', NEW.created_at,
                        'updated_at', COALESCE(NEW.updated_at, datetime('now'))
                    ),
                    updated_at = COALESCE(NEW.updated_at, datetime('now'))
                WHERE deployment_id = NEW.deployment_id AND id = NEW.id;

                DELETE FROM document_series_members_v2
                WHERE series_id = NEW.id
                  AND NEW.document_ids_json IS NOT OLD.document_ids_json;
                INSERT OR IGNORE INTO document_series_members_v2 (
                    series_id, document_id, created_at
                )
                SELECT NEW.id, CAST(value AS INTEGER), datetime('now')
                FROM json_each(COALESCE(NEW.document_ids_json, '[]'))
                WHERE CAST(value AS INTEGER) > 0
                  AND NEW.document_ids_json IS NOT OLD.document_ids_json;

                UPDATE document_series_legacy_aliases
                SET provider_key = NEW.legacy_provider_key
                WHERE deployment_id = NEW.deployment_id AND series_id = NEW.id
                  AND legacy_id = OLD.id
                  AND NEW.legacy_provider_key IS NOT OLD.legacy_provider_key;
            END;
            """
        )

    def resolve_series_id(self, series_id_or_legacy_id: str) -> str | None:
        if self.get_series(series_id_or_legacy_id) is not None:
            return series_id_or_legacy_id
        row = (
            self.connect()
            .execute(
                """SELECT a.series_id
               FROM document_series_legacy_aliases a
               JOIN document_series_v2 s
                 ON s.deployment_id = a.deployment_id AND s.id = a.series_id
               WHERE a.deployment_id = ? AND a.legacy_id = ?""",
                (self.deployment_id, series_id_or_legacy_id),
            )
            .fetchone()
        )
        return row["series_id"] if row else None

    @staticmethod
    def _migrate_statement_expectations_into_series(conn: sqlite3.Connection) -> None:
        legacy = conn.execute(
            """SELECT type FROM sqlite_master
               WHERE name = 'document_expectations'"""
        ).fetchone()
        if legacy is None or legacy["type"] != "table":
            return

        conn.execute("PRAGMA foreign_keys = OFF")
        try:
            conn.execute("BEGIN IMMEDIATE")
            match_document_triggers = _drop_match_document_triggers(conn)
            rows = conn.execute(
                """SELECT * FROM document_expectations
                   ORDER BY CASE status WHEN 'confirmed' THEN 0
                                        WHEN 'suggested' THEN 1 ELSE 2 END,
                            updated_at DESC, id"""
            ).fetchall()
            old_to_series: dict[str, str] = {}
            statement_series_exists = (
                conn.execute(
                    """SELECT 1 FROM sqlite_master
                   WHERE type = 'table' AND name = 'statement_series'"""
                ).fetchone()
                is not None
            )
            series_documents_exists = (
                conn.execute(
                    """SELECT 1 FROM sqlite_master
                   WHERE type = 'table' AND name = 'series_documents'"""
                ).fetchone()
                is not None
            )

            for row in rows:
                deployment_id = row["deployment_id"]
                correspondent_id = row["correspondent_id"]
                legacy_series = None
                member_ids: list[int] = []
                if row["statement_series_id"] and statement_series_exists:
                    legacy_series = conn.execute(
                        "SELECT * FROM statement_series WHERE id = ?",
                        (row["statement_series_id"],),
                    ).fetchone()
                    if legacy_series and series_documents_exists:
                        member_ids = [
                            int(item["document_id"])
                            for item in conn.execute(
                                """SELECT document_id FROM series_documents
                                   WHERE series_id = ? ORDER BY document_id""",
                                (row["statement_series_id"],),
                            ).fetchall()
                            if str(item["document_id"]).isdigit() and int(item["document_id"]) > 0
                        ]
                if not member_ids:
                    try:
                        member_ids = sorted(
                            {
                                int(item)
                                for item in json.loads(row["document_ids_json"] or "[]")
                                if str(item).isdigit() and int(item) > 0
                            }
                        )
                    except (TypeError, ValueError, json.JSONDecodeError):
                        member_ids = []

                source = conn.execute(
                    """SELECT current_name FROM document_sources
                       WHERE deployment_id = ? AND correspondent_id = ?""",
                    (deployment_id, correspondent_id),
                ).fetchone()
                profile = conn.execute(
                    """SELECT current_name FROM correspondent_profiles
                       WHERE deployment_id = ? AND correspondent_id = ?""",
                    (deployment_id, correspondent_id),
                ).fetchone()
                source_name = (
                    source["current_name"]
                    if source
                    else profile["current_name"]
                    if profile
                    else legacy_series["correspondent_name"]
                    if legacy_series
                    else f"Correspondent {correspondent_id}"
                )
                now = _now()
                conn.execute(
                    """INSERT OR IGNORE INTO document_sources (
                           deployment_id, correspondent_id, current_name, review_state,
                           disposition, lifecycle, reopen_reasons_json, created_at, updated_at
                       ) VALUES (?, ?, ?, 'needs_review', NULL, 'active', '["new_source"]', ?, ?)""",
                    (deployment_id, correspondent_id, source_name, now, now),
                )

                series_id = None
                candidates = conn.execute(
                    """SELECT id, name, discriminator, schedule_json
                       FROM document_series_v2
                       WHERE deployment_id = ? AND source_correspondent_id = ? AND kind = ?
                       ORDER BY id""",
                    (deployment_id, correspondent_id, row["kind"]),
                ).fetchall()
                if row["statement_series_id"]:
                    series_id = next(
                        (
                            item["id"]
                            for item in candidates
                            if item["id"] == row["statement_series_id"]
                            and item["schedule_json"] is None
                        ),
                        None,
                    )
                if series_id is None and member_ids:
                    expected_members = set(member_ids)
                    exact_matches = []
                    for candidate in candidates:
                        if candidate["schedule_json"] is not None:
                            continue
                        candidate_members = {
                            item["document_id"]
                            for item in conn.execute(
                                """SELECT document_id FROM document_series_members_v2
                                   WHERE series_id = ?""",
                                (candidate["id"],),
                            ).fetchall()
                        }
                        if candidate_members == expected_members:
                            exact_matches.append(candidate)
                    if len(exact_matches) == 1:
                        series_id = exact_matches[0]["id"]
                if series_id is None and not member_ids and legacy_series:
                    legacy_name = legacy_series["name"]
                    discriminator = (
                        row["series_discriminator"] or legacy_series["account_identifier"]
                    )
                    named_matches = [
                        item
                        for item in candidates
                        if item["name"] == legacy_name
                        and item["discriminator"] == discriminator
                        and item["schedule_json"] is None
                    ]
                    if len(named_matches) == 1:
                        series_id = named_matches[0]["id"]

                if series_id is None:
                    series_id = uuid.uuid4().hex
                    series_name = (
                        legacy_series["name"]
                        if legacy_series and legacy_series["name"]
                        else row["series_discriminator"]
                        or f"{source_name} {row['kind'].replace('_', ' ').title()}"
                    )
                    discriminator = row["series_discriminator"] or (
                        legacy_series["account_identifier"] if legacy_series else None
                    )
                    created_at = (
                        legacy_series["created_at"] if legacy_series else row["created_at"]
                    ) or now
                    conn.execute(
                        """INSERT INTO document_series_v2 (
                               id, deployment_id, source_correspondent_id, name, kind,
                               discriminator, membership_revision, created_at, updated_at
                           ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)""",
                        (
                            series_id,
                            deployment_id,
                            correspondent_id,
                            str(series_name)[:200],
                            row["kind"],
                            discriminator,
                            created_at,
                            row["updated_at"] or now,
                        ),
                    )
                    conn.executemany(
                        """INSERT OR IGNORE INTO document_series_members_v2 (
                               series_id, document_id, created_at
                           ) VALUES (?, ?, ?)""",
                        [(series_id, document_id, now) for document_id in member_ids],
                    )

                json_fields = (
                    "cadence",
                    "calendar_rule",
                    "availability_window",
                    "escalation_policy",
                    "fulfillment_rule",
                    "evidence",
                    "title_convention",
                    "metadata_policy",
                )
                policy: dict[str, Any] = {
                    "expectation_mode": row["expectation_mode"],
                    "status": row["status"],
                    "covered_period_convention": None,
                    "importance": row["importance"],
                    "monitoring_mode": row["monitoring_mode"],
                    "grace_period_days": row["grace_period_days"],
                    "acquisition_source_id": row["acquisition_source_id"],
                    "acquisition_notes": None,
                    "document_type_id": row["document_type_id"],
                    "created_at": row["created_at"] or now,
                    "updated_at": row["updated_at"] or now,
                }
                for field in json_fields:
                    raw = row[f"{field}_json"]
                    policy[field] = json.loads(raw) if raw else None
                if policy["escalation_policy"] is None:
                    policy["escalation_policy"] = {}
                if policy["fulfillment_rule"] is None:
                    policy["fulfillment_rule"] = {}
                if policy["evidence"] is None:
                    policy["evidence"] = {}
                if policy["metadata_policy"] is None:
                    policy["metadata_policy"] = {}

                existing = conn.execute(
                    "SELECT schedule_json FROM document_series_v2 WHERE id = ?",
                    (series_id,),
                ).fetchone()
                if existing is None:
                    raise sqlite3.IntegrityError("Legacy expectation target series disappeared.")
                if existing["schedule_json"] is None:
                    conn.execute(
                        """UPDATE document_series_v2 SET schedule_json = ?, updated_at = ?
                           WHERE id = ?""",
                        (json.dumps(policy), policy["updated_at"], series_id),
                    )
                old_to_series[row["id"]] = series_id
                if row["statement_series_id"]:
                    conn.execute(
                        """INSERT OR IGNORE INTO document_series_legacy_aliases (
                               deployment_id, legacy_id, series_id, created_at
                           ) VALUES (?, ?, ?, ?)""",
                        (
                            deployment_id,
                            row["statement_series_id"],
                            series_id,
                            now,
                        ),
                    )
                conn.execute(
                    """INSERT OR IGNORE INTO document_series_legacy_aliases (
                           deployment_id, legacy_id, series_id, created_at
                       ) VALUES (?, ?, ?, ?)""",
                    (row["deployment_id"], row["id"], series_id, _now()),
                )
                if row["legacy_provider_key"]:
                    conn.execute(
                        """UPDATE document_series_legacy_aliases SET provider_key = ?
                           WHERE deployment_id = ? AND legacy_id = ?
                             AND NOT EXISTS (
                                 SELECT 1 FROM document_series_legacy_aliases
                                 WHERE deployment_id = ? AND provider_key = ?
                             )""",
                        (
                            row["legacy_provider_key"],
                            deployment_id,
                            row["id"],
                            deployment_id,
                            row["legacy_provider_key"],
                        ),
                    )

            if old_to_series:
                conn.execute(
                    """CREATE TEMP TABLE legacy_statement_expectation_map (
                           legacy_id TEXT PRIMARY KEY, series_id TEXT NOT NULL
                       )"""
                )
                conn.executemany(
                    "INSERT INTO legacy_statement_expectation_map VALUES (?, ?)",
                    list(old_to_series.items()),
                )
            child_tables = []
            for table_row in conn.execute(
                """SELECT name, sql FROM sqlite_master
                   WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"""
            ).fetchall():
                table = table_row["name"]
                if table == "document_expectations":
                    continue
                columns = {
                    item["name"]
                    for item in conn.execute(f'PRAGMA table_info("{table}")').fetchall()
                }
                foreign_keys = conn.execute(f'PRAGMA foreign_key_list("{table}")').fetchall()
                if old_to_series and "expectation_id" in columns:
                    conn.execute(
                        f"""UPDATE "{table}" SET expectation_id =
                               (SELECT series_id FROM legacy_statement_expectation_map
                                WHERE legacy_id = "{table}".expectation_id)
                           WHERE expectation_id IN
                               (SELECT legacy_id FROM legacy_statement_expectation_map)"""
                    )
                if any(item["table"] == "document_expectations" for item in foreign_keys):
                    child_tables.append((table, table_row["sql"]))

            for table, create_sql in child_tables:
                if not create_sql:
                    continue
                indexes = conn.execute(
                    """SELECT sql FROM sqlite_master
                       WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL""",
                    (table,),
                ).fetchall()
                triggers = conn.execute(
                    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = ?",
                    (table,),
                ).fetchall()
                temporary = f"{table}_series_schedule_new"
                rebuilt_sql = create_sql.replace(
                    f"CREATE TABLE {table}", f"CREATE TABLE {temporary}", 1
                ).replace(
                    "REFERENCES document_expectations(id)",
                    "REFERENCES document_series_v2(id)",
                )
                conn.execute(rebuilt_sql)
                conn.execute(f'INSERT OR IGNORE INTO "{temporary}" SELECT * FROM "{table}"')
                conn.execute(f'DROP TABLE "{table}"')
                conn.execute(f'ALTER TABLE "{temporary}" RENAME TO "{table}"')
                for index in indexes:
                    conn.execute(index["sql"])
                for trigger in triggers:
                    conn.execute(trigger["sql"])

            conn.execute("DROP TABLE document_expectations")
            conn.execute("DROP TABLE IF EXISTS legacy_statement_expectation_map")
            for trigger_sql in match_document_triggers:
                conn.execute(trigger_sql)
            violations = conn.execute("PRAGMA foreign_key_check").fetchall()
            if violations:
                raise sqlite3.IntegrityError(
                    f"Statement schedule migration left {len(violations)} foreign-key violation(s)."
                )
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.execute("PRAGMA foreign_keys = ON")

    @staticmethod
    def _migrate_series_policy_into_series(conn: sqlite3.Connection) -> None:
        if not conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'source_expectations'"
        ).fetchone():
            conn.execute(
                "UPDATE document_source_schema_version SET version = ?",
                (SOURCE_SCHEMA_VERSION,),
            )
            conn.commit()
            return

        conn.execute("PRAGMA foreign_keys = OFF")
        try:
            conn.execute("BEGIN IMMEDIATE")
            match_document_triggers = _drop_match_document_triggers(conn)
            policy_rows = conn.execute("SELECT * FROM source_expectations ORDER BY id").fetchall()
            # Older schema versions can contain schedules without a series; the preceding
            # series migration must have converted those before policies are folded in.
            if conn.execute(
                "SELECT 1 FROM source_expectations WHERE series_id IS NULL LIMIT 1"
            ).fetchone():
                raise sqlite3.IntegrityError("A schedule without a series cannot be folded.")

            policy_fields = (
                "expectation_mode",
                "status",
                "cadence",
                "covered_period_convention",
                "importance",
                "monitoring_mode",
                "calendar_rule",
                "availability_window",
                "grace_period_days",
                "escalation_policy",
                "fulfillment_rule",
                "evidence",
                "title_convention",
                "metadata_policy",
                "acquisition_source_id",
                "acquisition_notes",
            )
            json_fields = {
                "cadence",
                "calendar_rule",
                "availability_window",
                "escalation_policy",
                "fulfillment_rule",
                "evidence",
                "title_convention",
                "metadata_policy",
            }
            old_to_series: dict[str, str] = {}
            for row in policy_rows:
                series_id = row["series_id"]
                if (
                    conn.execute(
                        "SELECT 1 FROM document_series_v2 WHERE id = ?", (series_id,)
                    ).fetchone()
                    is None
                ):
                    raise sqlite3.IntegrityError(
                        f"Schedule {row['id']} refers to missing series {series_id}."
                    )
                policy = {}
                for field in policy_fields:
                    column = f"{field}_json" if field in json_fields else field
                    value = row[column]
                    policy[field] = json.loads(value) if field in json_fields and value else value
                policy["created_at"] = row["created_at"]
                policy["updated_at"] = row["updated_at"]
                conn.execute(
                    "UPDATE document_series_v2 SET schedule_json = ? WHERE id = ?",
                    (json.dumps(policy), series_id),
                )
                old_to_series[row["id"]] = series_id
                conn.execute(
                    """INSERT OR IGNORE INTO document_series_legacy_aliases (
                           deployment_id, legacy_id, series_id, created_at
                       ) VALUES (?, ?, ?, ?)""",
                    (row["deployment_id"], row["id"], series_id, _now()),
                )

            if old_to_series:
                for table_row in conn.execute(
                    """SELECT name FROM sqlite_master
                       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"""
                ).fetchall():
                    table = table_row["name"]
                    if table in {"source_expectations", "external_signal_expectation_links"}:
                        continue
                    columns = {
                        item["name"]
                        for item in conn.execute(f'PRAGMA table_info("{table}")').fetchall()
                    }
                    if "expectation_id" not in columns:
                        continue
                    conn.execute(
                        f"""UPDATE "{table}" SET expectation_id =
                               (SELECT series_id FROM source_expectations
                                WHERE source_expectations.id = "{table}".expectation_id)
                           WHERE expectation_id IN
                               (SELECT id FROM source_expectations)"""
                    )
            child_tables = []
            for table_row in conn.execute(
                """SELECT name, sql FROM sqlite_master
                   WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"""
            ).fetchall():
                table = table_row["name"]
                if table == "source_expectations":
                    continue
                if any(
                    foreign_key["table"] == "source_expectations"
                    for foreign_key in conn.execute(
                        f'PRAGMA foreign_key_list("{table}")'
                    ).fetchall()
                ):
                    child_tables.append((table, table_row["sql"]))
            for table, create_sql in child_tables:
                if not create_sql:
                    continue
                indexes = conn.execute(
                    """SELECT sql FROM sqlite_master
                       WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL""",
                    (table,),
                ).fetchall()
                triggers = conn.execute(
                    """SELECT sql FROM sqlite_master
                       WHERE type = 'trigger' AND tbl_name = ?""",
                    (table,),
                ).fetchall()
                temporary = f"{table}_series_policy_new"
                rebuilt_sql = create_sql.replace(
                    f"CREATE TABLE {table}", f"CREATE TABLE {temporary}", 1
                ).replace(
                    "REFERENCES source_expectations(id)",
                    "REFERENCES document_series_v2(id)",
                )
                conn.execute(rebuilt_sql)
                conn.execute(f'INSERT INTO "{temporary}" SELECT * FROM "{table}"')
                conn.execute(f'DROP TABLE "{table}"')
                conn.execute(f'ALTER TABLE "{temporary}" RENAME TO "{table}"')
                for index in indexes:
                    conn.execute(index["sql"])
                for trigger in triggers:
                    conn.execute(trigger["sql"])

            conn.execute("DROP TABLE IF EXISTS external_signal_expectation_links")
            conn.execute("DROP TABLE source_expectations")
            for trigger_sql in match_document_triggers:
                conn.execute(trigger_sql)
            conn.execute(
                "UPDATE document_source_schema_version SET version = ?",
                (SOURCE_SCHEMA_VERSION,),
            )
            violations = conn.execute("PRAGMA foreign_key_check").fetchall()
            if violations:
                raise sqlite3.IntegrityError(
                    f"Series policy migration left {len(violations)} foreign-key violation(s)."
                )
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.execute("PRAGMA foreign_keys = ON")

    def _migrate_naming_rules(self) -> None:
        assert self._connection is not None
        conn = self._connection
        if "mode" in {
            row["name"] for row in conn.execute("PRAGMA table_info(document_title_rules)")
        }:
            return
        conn.execute("PRAGMA foreign_keys = OFF")
        try:
            conn.execute("BEGIN IMMEDIATE")
            if "mode" not in {
                row["name"] for row in conn.execute("PRAGMA table_info(document_title_rules)")
            }:
                conn.execute("""CREATE TABLE document_title_rules_new (
                    id TEXT PRIMARY KEY, deployment_id TEXT NOT NULL, name TEXT NOT NULL,
                    correspondent_id INTEGER, document_type_id INTEGER,
                    mode TEXT NOT NULL DEFAULT 'matching', match_tag_id INTEGER,
                    match_tag_mode TEXT NOT NULL DEFAULT 'exact',
                    convention_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    CHECK (mode = 'manual' OR correspondent_id IS NOT NULL
                           OR document_type_id IS NOT NULL OR match_tag_id IS NOT NULL)
                )""")
                conn.execute("""INSERT INTO document_title_rules_new
                    (id, deployment_id, name, correspondent_id, document_type_id,
                     convention_json, created_at, updated_at)
                    SELECT id, deployment_id, name, correspondent_id, document_type_id,
                           convention_json, created_at, updated_at FROM document_title_rules""")
                conn.execute("DROP TABLE document_title_rules")
                conn.execute("ALTER TABLE document_title_rules_new RENAME TO document_title_rules")
                if conn.execute("PRAGMA foreign_key_check").fetchone():
                    raise sqlite3.IntegrityError(
                        "Naming rule migration failed foreign key validation"
                    )
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.execute("PRAGMA foreign_keys = ON")

    @staticmethod
    def _migrate_series_schedules(conn: sqlite3.Connection) -> None:
        rows = conn.execute(
            """SELECT e.*, s.discriminator, s.paid_from_account_id, s.expected_payment_mode
               FROM source_expectations e
               LEFT JOIN document_series_v2 s ON s.id = e.series_id
               WHERE e.series_id IS NULL OR
                     (SELECT COUNT(*) FROM source_expectations other
                      WHERE other.series_id = e.series_id) > 1
               ORDER BY e.deployment_id, e.id"""
        ).fetchall()
        for row in rows:
            previous_series_id = row["series_id"]
            series_id = uuid.uuid4().hex
            reason = "multiple_schedules" if previous_series_id else "standalone_schedule"
            conn.execute(
                """INSERT INTO document_series_v2
                   (id, deployment_id, source_correspondent_id, name, kind, discriminator,
                    paid_from_account_id, expected_payment_mode, created_at, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    series_id,
                    row["deployment_id"],
                    row["source_correspondent_id"],
                    row["name"],
                    row["kind"],
                    row["discriminator"],
                    row["paid_from_account_id"],
                    row["expected_payment_mode"],
                    row["created_at"],
                    row["updated_at"],
                ),
            )
            conn.execute(
                "UPDATE source_expectations SET series_id = ? WHERE id = ?",
                (series_id, row["id"]),
            )
            conn.execute(
                """INSERT INTO series_schedule_migration_review
                   (deployment_id, series_id, expectation_id, previous_series_id, reason)
                   VALUES (?, ?, ?, ?, ?)""",
                (row["deployment_id"], series_id, row["id"], previous_series_id, reason),
            )
        if conn.execute(
            """SELECT 1 FROM sqlite_master
               WHERE type = 'table' AND name = 'external_signal_expectation_links'"""
        ).fetchone():
            conn.execute(
                """INSERT OR IGNORE INTO external_signal_series_links
                       (deployment_id, signal_id, series_id, created_at)
                   SELECT l.deployment_id, l.signal_id, e.series_id, l.created_at
                   FROM external_signal_expectation_links l
                   JOIN source_expectations e
                     ON e.id = l.expectation_id AND e.deployment_id = l.deployment_id"""
            )
            conn.execute("DELETE FROM external_signal_expectation_links")

    @staticmethod
    def _snapshot_legacy_matches(conn: sqlite3.Connection) -> None:
        now = _now()
        expectations = conn.execute(
            "SELECT id, deployment_id, series_id FROM source_expectations WHERE series_id IS NOT NULL"
        ).fetchall()
        for expectation in expectations:
            members = conn.execute(
                """SELECT * FROM document_series_members_v2
                   WHERE series_id = ? AND period_key IS NOT NULL""",
                (expectation["series_id"],),
            ).fetchall()
            by_period: dict[str, list[sqlite3.Row]] = {}
            for member in members:
                by_period.setdefault(member["period_key"], []).append(member)
            for period_key, candidates in by_period.items():
                recorded = conn.execute(
                    """SELECT COALESCE(p.document_id, o.fulfilled_document_id) AS document_id
                       FROM source_expectations e
                       LEFT JOIN coverage_period_primaries p
                         ON p.deployment_id = e.deployment_id AND p.expectation_id = e.id
                         AND p.period_key = ?
                       LEFT JOIN coverage_occurrences o
                         ON o.deployment_id = e.deployment_id AND o.expectation_id = e.id
                         AND o.period_key = ?
                       WHERE e.id = ?""",
                    (period_key, period_key, expectation["id"]),
                ).fetchone()
                recorded_id = recorded["document_id"] if recorded else None
                member = next(
                    (item for item in candidates if item["document_id"] == recorded_id), None
                )
                if member is None and recorded_id is None and len(candidates) == 1:
                    member = candidates[0]
                if member is None:
                    continue
                conn.execute(
                    """INSERT INTO coverage_schedule_matches
                           (expectation_id, period_key, document_id, document_date,
                            provenance, updated_at)
                       VALUES (?, ?, ?, ?, 'legacy_series', ?)""",
                    (
                        expectation["id"],
                        period_key,
                        member["document_id"],
                        member["document_date"],
                        now,
                    ),
                )
        stored = conn.execute(
            """SELECT o.expectation_id, o.period_key, o.fulfilled_document_id, o.fulfilled_at
               FROM coverage_occurrences o JOIN source_expectations e ON e.id = o.expectation_id
               LEFT JOIN standalone_occurrence_attachments a ON a.occurrence_id = o.id
                   AND a.series_id = e.series_id
               WHERE o.fulfilled_document_id IS NOT NULL AND o.fulfilled_at IS NOT NULL
                   AND (e.series_id IS NULL OR a.occurrence_id IS NOT NULL)"""
        ).fetchall()
        for occurrence in stored:
            conn.execute(
                """INSERT INTO coverage_schedule_matches
                       (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                   VALUES (?, ?, ?, ?, 'legacy_occurrence', ?)
                   ON CONFLICT(expectation_id, period_key) DO UPDATE SET
                       document_id = excluded.document_id, document_date = excluded.document_date,
                       provenance = excluded.provenance""",
                (
                    occurrence["expectation_id"],
                    occurrence["period_key"],
                    occurrence["fulfilled_document_id"],
                    occurrence["fulfilled_at"],
                    now,
                ),
            )
        for match in conn.execute("SELECT * FROM coverage_schedule_matches").fetchall():
            conn.execute(
                """INSERT INTO coverage_schedule_match_events
                       (id, expectation_id, period_key, document_id, document_date, event_type, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (
                    uuid.uuid4().hex,
                    match["expectation_id"],
                    match["period_key"],
                    match["document_id"],
                    match["document_date"],
                    match["provenance"],
                    now,
                ),
            )

    @staticmethod
    def _snapshot_schedule_documents(conn: sqlite3.Connection, *, include_legacy: bool) -> None:
        now = _now()
        if include_legacy:
            conn.execute(
                """INSERT OR IGNORE INTO coverage_schedule_documents
                       (expectation_id, period_key, document_id, document_date, updated_at)
                   SELECT e.id, m.period_key, m.document_id, m.document_date, ?
                   FROM source_expectations e
                   JOIN document_series_members_v2 m ON m.series_id = e.series_id
                   WHERE m.period_key IS NOT NULL""",
                (now,),
            )
        conn.execute(
            """INSERT OR IGNORE INTO coverage_schedule_documents
                   (expectation_id, period_key, document_id, document_date, evidence_json, updated_at)
               SELECT m.expectation_id, m.period_key, m.document_id, m.document_date,
                      h.evidence_json, m.updated_at
               FROM coverage_schedule_matches m
               LEFT JOIN coverage_human_confirmations h
                 ON h.expectation_id = m.expectation_id AND h.period_key = m.period_key
                 AND h.document_id = m.document_id"""
        )
        conn.execute(
            """UPDATE coverage_schedule_documents AS d SET evidence_json = (
                   SELECT h.evidence_json FROM coverage_human_confirmations h
                   WHERE h.expectation_id = d.expectation_id
                     AND h.period_key = d.period_key AND h.document_id = d.document_id
               )
               WHERE d.evidence_json IS NULL AND EXISTS (
                   SELECT 1 FROM coverage_human_confirmations h
                   WHERE h.expectation_id = d.expectation_id
                     AND h.period_key = d.period_key AND h.document_id = d.document_id
               )"""
        )

    def close(self) -> None:
        if self._connection is not None:
            self._connection.close()
            self._connection = None

    def list_source_candidate_dismissals(self, correspondent_id: int) -> list[dict]:
        rows = (
            self.connect()
            .execute(
                """SELECT suggestion_key, document_ids_json, kind, series_discriminator, created_at
               FROM source_candidate_dismissals
               WHERE deployment_id = ? AND correspondent_id = ?
               ORDER BY created_at, suggestion_key""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return [
            {
                "suggestion_key": row["suggestion_key"],
                "document_ids": json.loads(row["document_ids_json"]),
                "kind": row["kind"],
                "series_discriminator": row["series_discriminator"],
                "created_at": row["created_at"],
            }
            for row in rows
        ]

    def dismiss_source_candidate(
        self, correspondent_id: int, suggestion: ExpectationPolicySuggestion
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO source_candidate_dismissals
                   (deployment_id, correspondent_id, suggestion_key, document_ids_json,
                    kind, series_discriminator, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (deployment_id, correspondent_id, suggestion_key) DO NOTHING""",
                (
                    self.deployment_id,
                    correspondent_id,
                    suggestion.suggestion_key,
                    json.dumps(suggestion.document_ids),
                    suggestion.kind,
                    suggestion.series_discriminator,
                    _now(),
                ),
            )
            conn.execute(
                "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                (self.deployment_id, correspondent_id),
            )

    def restore_source_candidate(self, correspondent_id: int, suggestion_key: str) -> int:
        with self.connect() as conn:
            cursor = conn.execute(
                """DELETE FROM source_candidate_dismissals
                   WHERE deployment_id = ? AND correspondent_id = ? AND suggestion_key = ?""",
                (self.deployment_id, correspondent_id, suggestion_key),
            )
            if cursor.rowcount:
                conn.execute(
                    "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                )
            return cursor.rowcount

    def list_source_document_exclusions(self, correspondent_id: int) -> list[dict]:
        rows = (
            self.connect()
            .execute(
                """SELECT document_id, updated_at FROM source_document_exclusions
               WHERE deployment_id = ? AND correspondent_id = ? ORDER BY document_id""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return [
            {"document_id": row["document_id"], "updated_at": row["updated_at"], "origin": "source"}
            for row in rows
        ]

    def set_source_document_exclusions(
        self, correspondent_id: int, document_ids: list[int], rule: dict | None = None
    ) -> None:
        with self.connect() as conn:
            conn.executemany(
                """INSERT INTO source_document_exclusions
                   (deployment_id, correspondent_id, document_id, updated_at) VALUES (?, ?, ?, ?)
                   ON CONFLICT (deployment_id, correspondent_id, document_id) DO NOTHING""",
                [
                    (self.deployment_id, correspondent_id, document_id, _now())
                    for document_id in document_ids
                ],
            )
            if rule is not None:
                conn.execute(
                    """INSERT INTO source_exclusion_rules
                       (deployment_id, correspondent_id, id, example_document_id, example_title,
                        normalized_title, document_type_id, created_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                       ON CONFLICT (deployment_id, correspondent_id, normalized_title, document_type_id)
                       DO NOTHING""",
                    (
                        self.deployment_id,
                        correspondent_id,
                        str(uuid.uuid4()),
                        rule["example_document_id"],
                        rule["example_title"],
                        rule["normalized_title"],
                        rule["document_type_id"],
                        _now(),
                    ),
                )
            conn.execute(
                "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                (self.deployment_id, correspondent_id),
            )

    def list_source_exclusion_rules(self, correspondent_id: int) -> list[dict]:
        rows = (
            self.connect()
            .execute(
                """SELECT id, example_document_id, example_title, normalized_title,
                      document_type_id, created_at
               FROM source_exclusion_rules
               WHERE deployment_id = ? AND correspondent_id = ? ORDER BY created_at, id""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return [dict(row) for row in rows]

    def delete_source_exclusion_rule(self, correspondent_id: int, rule_id: str) -> int:
        with self.connect() as conn:
            result = conn.execute(
                """DELETE FROM source_exclusion_rules
                   WHERE deployment_id = ? AND correspondent_id = ? AND id = ?""",
                (self.deployment_id, correspondent_id, rule_id),
            )
            return result.rowcount

    def list_source_exclusion_rule_dismissals(self, correspondent_id: int) -> list[dict]:
        rows = (
            self.connect()
            .execute(
                """SELECT d.rule_id, d.document_id, r.example_title
               FROM source_exclusion_rule_dismissals d JOIN source_exclusion_rules r
                 ON r.deployment_id = d.deployment_id AND r.correspondent_id = d.correspondent_id
                 AND r.id = d.rule_id
               WHERE d.deployment_id = ? AND d.correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return [dict(row) for row in rows]

    def list_payee_suggestion_dismissals(self, correspondent_id: int) -> list[dict]:
        rows = (
            self.connect()
            .execute(
                """SELECT candidate_id, basis, display_hint FROM source_payee_suggestion_dismissals
               WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return [dict(row) for row in rows]

    def set_payee_suggestion_dismissal(
        self, correspondent_id: int, candidate_id: str, basis: str, display_hint: str
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO source_payee_suggestion_dismissals
                   (deployment_id, correspondent_id, candidate_id, basis, display_hint)
                   VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING""",
                (self.deployment_id, correspondent_id, candidate_id, basis, display_hint),
            )

    def restore_payee_suggestion(self, correspondent_id: int, candidate_id: str, basis: str) -> int:
        with self.connect() as conn:
            result = conn.execute(
                """DELETE FROM source_payee_suggestion_dismissals
                   WHERE deployment_id = ? AND correspondent_id = ? AND candidate_id = ? AND basis = ?""",
                (self.deployment_id, correspondent_id, candidate_id, basis),
            )
            return result.rowcount

    def dismiss_source_exclusion_rule(
        self, correspondent_id: int, rule_id: str, document_id: int
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO source_exclusion_rule_dismissals
                   (deployment_id, correspondent_id, rule_id, document_id)
                   VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING""",
                (self.deployment_id, correspondent_id, rule_id, document_id),
            )

    def restore_source_exclusion_rule_suggestion(
        self, correspondent_id: int, rule_id: str, document_id: int
    ) -> int:
        with self.connect() as conn:
            result = conn.execute(
                """DELETE FROM source_exclusion_rule_dismissals
                   WHERE deployment_id = ? AND correspondent_id = ? AND rule_id = ? AND document_id = ?""",
                (self.deployment_id, correspondent_id, rule_id, document_id),
            )
            return result.rowcount

    def restore_source_document_exclusions(
        self, correspondent_id: int, document_ids: list[int]
    ) -> int:
        placeholders = ",".join("?" for _ in document_ids)
        with self.connect() as conn:
            cursor = conn.execute(
                f"""DELETE FROM source_document_exclusions
                    WHERE deployment_id = ? AND correspondent_id = ?
                      AND document_id IN ({placeholders})""",
                (self.deployment_id, correspondent_id, *document_ids),
            )
            if cursor.rowcount:
                conn.execute(
                    "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                )
            return cursor.rowcount

    def restore_legacy_document_exclusions(
        self, correspondent_id: int, document_ids: list[int]
    ) -> int:
        placeholders = ",".join("?" for _ in document_ids)
        params = (self.deployment_id, correspondent_id, *document_ids)
        with self.connect() as conn:
            deleted = conn.execute(
                f"""DELETE FROM correspondent_candidate_overrides
                    WHERE deployment_id = ? AND correspondent_id = ? AND is_excluded = 1
                      AND group_key IS NULL AND document_id IN ({placeholders})""",
                params,
            ).rowcount
            updated = conn.execute(
                f"""UPDATE correspondent_candidate_overrides
                    SET is_excluded = 0, updated_at = datetime('now')
                    WHERE deployment_id = ? AND correspondent_id = ? AND is_excluded = 1
                      AND group_key IS NOT NULL AND document_id IN ({placeholders})""",
                params,
            ).rowcount
            restored = deleted + updated
            if restored:
                conn.execute(
                    "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                )
            return restored

    def dismissed_series_suggestions(self, document_id: int) -> dict[str, str]:
        rows = (
            self.connect()
            .execute(
                """SELECT series_id, fingerprint FROM document_series_suggestion_dismissals
               WHERE deployment_id = ? AND document_id = ?""",
                (self.deployment_id, document_id),
            )
            .fetchall()
        )
        return {row["series_id"]: row["fingerprint"] for row in rows}

    def dismiss_series_suggestion(self, document_id: int, series_id: str, fingerprint: str) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO document_series_suggestion_dismissals
                       (deployment_id, document_id, series_id, fingerprint, created_at)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT (deployment_id, document_id, series_id) DO UPDATE SET
                       fingerprint = excluded.fingerprint, created_at = excluded.created_at""",
                (self.deployment_id, document_id, series_id, fingerprint, _now()),
            )

    def series_relevance_fingerprint(self, document_id: int) -> str | None:
        row = (
            self.connect()
            .execute(
                """SELECT fingerprint FROM document_series_relevance_decisions
               WHERE deployment_id = ? AND document_id = ?""",
                (self.deployment_id, document_id),
            )
            .fetchone()
        )
        return row["fingerprint"] if row else None

    def set_series_relevance_fingerprint(self, document_id: int, fingerprint: str) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO document_series_relevance_decisions
                       (deployment_id, document_id, fingerprint, updated_at)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT (deployment_id, document_id) DO UPDATE SET
                       fingerprint = excluded.fingerprint, updated_at = excluded.updated_at""",
                (self.deployment_id, document_id, fingerprint, _now()),
            )

    def clear_series_relevance_fingerprint(self, document_id: int) -> None:
        with self.connect() as conn:
            conn.execute(
                """DELETE FROM document_series_relevance_decisions
                   WHERE deployment_id = ? AND document_id = ?""",
                (self.deployment_id, document_id),
            )

    @staticmethod
    def _source(row: sqlite3.Row) -> DocumentSource:
        return DocumentSource(
            correspondent_id=row["correspondent_id"],
            current_name=row["current_name"],
            review_state=row["review_state"],
            disposition=row["disposition"],
            lifecycle=row["lifecycle"],
            reopen_reasons=json.loads(row["reopen_reasons_json"]),
            waiting_revisit_date=row["waiting_revisit_date"],
            aliases=json.loads(row["aliases_json"]),
            category=row["category"],
            category_tag_id=row["category_tag_id"],
            website_url=row["website_url"],
            icon=row["icon"],
            waiting_monitoring_enabled=bool(row["waiting_monitoring_enabled"]),
            notes=row["notes"],
            last_evidence_at=row["last_evidence_at"],
            last_reviewed_at=row["last_reviewed_at"],
            orphaned_at=row["orphaned_at"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def sync_sources(self, correspondents: list[dict[str, Any]]) -> dict[str, int]:
        conn = self.connect()
        current = {int(item["id"]): str(item["name"]).strip() for item in correspondents}
        if any(item <= 0 or not name for item, name in current.items()):
            raise ValueError("Paperless correspondents require a positive ID and non-empty name")
        rows = conn.execute(
            "SELECT * FROM document_sources WHERE deployment_id = ?",
            (self.deployment_id,),
        ).fetchall()
        existing = {row["correspondent_id"]: row for row in rows}
        created = updated = orphaned = restored = 0
        now = _now()
        with conn:
            for correspondent_id, name in current.items():
                row = existing.get(correspondent_id)
                if row is None:
                    conn.execute(
                        """INSERT INTO document_sources (
                               deployment_id, correspondent_id, current_name,
                               review_state, reopen_reasons_json, created_at, updated_at
                           ) VALUES (?, ?, ?, 'needs_review', '["new_source"]', ?, ?)""",
                        (self.deployment_id, correspondent_id, name, now, now),
                    )
                    created += 1
                    continue
                next_lifecycle = "active" if row["lifecycle"] == "orphaned" else row["lifecycle"]
                reasons = json.loads(row["reopen_reasons_json"])
                if row["lifecycle"] == "orphaned":
                    reasons = list(dict.fromkeys([*reasons, "correspondent_relinked"]))
                    restored += 1
                if row["current_name"] != name or next_lifecycle != row["lifecycle"]:
                    conn.execute(
                        """UPDATE document_sources
                           SET current_name = ?, lifecycle = ?, orphaned_at = NULL,
                               review_state = 'needs_review', reopen_reasons_json = ?,
                               updated_at = ?
                           WHERE deployment_id = ? AND correspondent_id = ?""",
                        (
                            name,
                            next_lifecycle,
                            json.dumps(reasons),
                            now,
                            self.deployment_id,
                            correspondent_id,
                        ),
                    )
                    updated += 1
            for correspondent_id, row in existing.items():
                if correspondent_id not in current and row["lifecycle"] == "active":
                    reasons = list(
                        dict.fromkeys(
                            [*json.loads(row["reopen_reasons_json"]), "correspondent_orphaned"]
                        )
                    )
                    conn.execute(
                        """UPDATE document_sources
                           SET lifecycle = 'orphaned', orphaned_at = ?,
                               review_state = 'needs_review', reopen_reasons_json = ?,
                               updated_at = ?
                           WHERE deployment_id = ? AND correspondent_id = ?""",
                        (now, json.dumps(reasons), now, self.deployment_id, correspondent_id),
                    )
                    orphaned += 1
        return {
            "created": created,
            "updated": updated,
            "orphaned": orphaned,
            "restored": restored,
        }

    def list_sources(
        self,
        *,
        review_state: str | None = None,
        disposition: str | None = None,
        search: str | None = None,
    ) -> list[DocumentSource]:
        conn = self.connect()
        sql = "SELECT * FROM document_sources WHERE deployment_id = ?"
        params: list[Any] = [self.deployment_id]
        if review_state:
            sql += " AND review_state = ?"
            params.append(review_state)
        if disposition:
            sql += " AND disposition = ?"
            params.append(disposition)
        if search:
            sql += " AND (current_name LIKE ? OR aliases_json LIKE ?)"
            term = f"%{search}%"
            params.extend([term, term])
        sql += " ORDER BY current_name COLLATE NOCASE, correspondent_id"
        return [self._source(row) for row in conn.execute(sql, params).fetchall()]

    def get_source(self, correspondent_id: int) -> DocumentSource | None:
        row = (
            self.connect()
            .execute(
                """SELECT * FROM document_sources
               WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )
            .fetchone()
        )
        return self._source(row) if row else None

    def save_series_analysis(self, result: SourceSeriesAnalysisResult) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO source_series_analysis (
                       deployment_id, correspondent_id, signal_id, result_json, analyzed_at
                   ) VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(deployment_id, correspondent_id, signal_id) DO UPDATE SET
                       result_json = excluded.result_json,
                       analyzed_at = excluded.analyzed_at""",
                (
                    self.deployment_id,
                    result.correspondent_id,
                    result.signal_id or "",
                    result.model_dump_json(),
                    result.analyzed_at,
                ),
            )

    def get_series_analysis(
        self, correspondent_id: int, signal_id: str | None = None
    ) -> SourceSeriesAnalysisResult | None:
        row = (
            self.connect()
            .execute(
                """SELECT result_json FROM source_series_analysis
                   WHERE deployment_id = ? AND correspondent_id = ? AND signal_id = ?""",
                (self.deployment_id, correspondent_id, signal_id or ""),
            )
            .fetchone()
        )
        return SourceSeriesAnalysisResult.model_validate_json(row["result_json"]) if row else None

    def clear_series_analysis(self, correspondent_id: int) -> None:
        with self.connect() as conn:
            conn.execute(
                """DELETE FROM source_series_analysis
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )

    def update_source(self, correspondent_id: int, update: DocumentSourceUpdate) -> DocumentSource:
        conn = self.connect()
        with conn if not conn.in_transaction else nullcontext(conn):
            if update.if_unchanged is not None and not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            if update.if_unchanged is not None:
                rows = conn.execute(
                    """SELECT series_id, updated_at FROM source_expectations
                       WHERE deployment_id = ? AND source_correspondent_id = ?""",
                    (self.deployment_id, correspondent_id),
                ).fetchall()
                actual = {
                    row["series_id"]: datetime.fromisoformat(row["updated_at"]) for row in rows
                }
                expected = {
                    item.series_id: item.updated_at for item in update.if_unchanged.schedules
                }
                if (
                    source.updated_at != update.if_unchanged.source_updated_at
                    or len(expected) != len(update.if_unchanged.schedules)
                    or actual != expected
                ):
                    raise ValueError("Source or schedules changed since preview. Preview again.")
            if update.disposition == "expectations_configured":
                count = conn.execute(
                    """SELECT COUNT(*) FROM source_expectations
                   WHERE deployment_id = ? AND source_correspondent_id = ?
                     AND status = 'confirmed' AND expectation_mode != 'not_expected'""",
                    (self.deployment_id, correspondent_id),
                ).fetchone()[0]
                if count == 0:
                    raise ValueError(
                        "expectations_configured requires at least one confirmed expectation"
                    )
            now = _now()
            aliases = source.aliases if update.aliases is None else update.aliases
            notes = source.notes if "notes" not in update.model_fields_set else update.notes
            waiting_monitoring = update.disposition == "waiting_for_history" and (
                source.disposition == "expectations_configured"
                or (
                    source.disposition == "waiting_for_history"
                    and source.waiting_monitoring_enabled
                )
            )
            conn.execute(
                """UPDATE document_sources
                   SET disposition = ?, review_state = 'resolved',
                       reopen_reasons_json = '[]', waiting_revisit_date = ?,
                       aliases_json = ?, notes = ?, last_reviewed_at = ?, updated_at = ?,
                       waiting_monitoring_enabled = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (
                    update.disposition,
                    update.waiting_revisit_date.isoformat()
                    if update.waiting_revisit_date
                    else None,
                    json.dumps(aliases),
                    notes,
                    now,
                    now,
                    int(waiting_monitoring),
                    self.deployment_id,
                    correspondent_id,
                ),
            )
            self._event(conn, correspondent_id, "source_disposition_recorded", update.disposition)
        result = self.get_source(correspondent_id)
        assert result is not None
        return result

    def update_source_category(
        self, correspondent_id: int, update: SourceCategoryUpdate
    ) -> DocumentSource:
        with self.connect() as conn:
            cursor = conn.execute(
                """UPDATE document_sources SET category = ?, updated_at = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (update.category, _now(), self.deployment_id, correspondent_id),
            )
            if cursor.rowcount == 0:
                raise KeyError("document_source_not_found")
            self._event(conn, correspondent_id, "source_category_updated", detail=update.category)
        result = self.get_source(correspondent_id)
        assert result is not None
        return result

    def update_source_metadata(
        self, correspondent_id: int, update: SourceMetadataUpdate
    ) -> tuple[DocumentSource, str | None]:
        conn = self.connect()
        lookup_id = None
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            if source.updated_at != update.expected_updated_at:
                raise ValueError("Correspondent settings changed; reload them before saving.")
            if (
                update.icon == "upload"
                and not conn.execute(
                    "SELECT 1 FROM source_custom_icons WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                ).fetchone()
            ):
                raise ValueError("The uploaded icon is unavailable; reload the correspondent.")
            conn.execute(
                """UPDATE document_sources SET category = ?, category_tag_id = ?,
                   website_url = ?, icon = ?, updated_at = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (
                    update.category,
                    (
                        update.category_tag_id
                        if "category_tag_id" in update.model_fields_set
                        else source.category_tag_id
                    ),
                    update.website_url,
                    update.icon,
                    _now(),
                    self.deployment_id,
                    correspondent_id,
                ),
            )
            if update.icon != "upload":
                conn.execute(
                    "DELETE FROM source_custom_icons WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                )
            if source.website_url != update.website_url:
                conn.execute(
                    "DELETE FROM source_website_lookups WHERE deployment_id = ? AND correspondent_id = ?",
                    (self.deployment_id, correspondent_id),
                )
                if update.website_url and not update.icon and self.website_lookup_enabled():
                    lookup_id = self._start_website_lookup(
                        conn, correspondent_id, update.website_url
                    )
            self._event(conn, correspondent_id, "source_metadata_updated")
        result = self.get_source(correspondent_id)
        assert result is not None
        return result, lookup_id

    def website_lookup_enabled(self) -> bool:
        row = (
            self.connect()
            .execute(
                "SELECT enabled FROM source_website_lookup_settings WHERE deployment_id = ?",
                (self.deployment_id,),
            )
            .fetchone()
        )
        return bool(row and row["enabled"])

    def set_website_lookup_enabled(self, enabled: bool) -> None:
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO source_website_lookup_settings (deployment_id, enabled) VALUES (?, ?)
                   ON CONFLICT (deployment_id) DO UPDATE SET enabled = excluded.enabled""",
                (self.deployment_id, int(enabled)),
            )

    def _start_website_lookup(
        self, conn: sqlite3.Connection, correspondent_id: int, website_url: str
    ) -> str:
        lookup_id = uuid.uuid4().hex
        conn.execute(
            """INSERT INTO source_website_lookups
               (deployment_id, correspondent_id, id, website_url, status, updated_at)
               VALUES (?, ?, ?, ?, 'pending', ?)
               ON CONFLICT (deployment_id, correspondent_id) DO UPDATE SET
                 id = excluded.id, website_url = excluded.website_url, status = 'pending',
                 site_title = NULL, category = NULL, icon = NULL, warning = NULL, error = NULL,
                 updated_at = excluded.updated_at""",
            (self.deployment_id, correspondent_id, lookup_id, website_url, _now()),
        )
        return lookup_id

    def start_website_lookup(self, correspondent_id: int) -> tuple[str, str, bool]:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            if not source.website_url:
                raise ValueError("Save a website before looking up metadata.")
            return (
                self._start_website_lookup(conn, correspondent_id, source.website_url),
                source.website_url,
                not bool(source.icon),
            )

    def finish_website_lookup(
        self,
        correspondent_id: int,
        lookup_id: str,
        *,
        title: str | None = None,
        category: str | None = None,
        icon: bytes | None = None,
        warning: str | None = None,
        error: str | None = None,
    ) -> None:
        with self.connect() as conn:
            conn.execute(
                """UPDATE source_website_lookups SET status = ?, site_title = ?, category = ?,
                   icon = ?, warning = ?, error = ?, updated_at = ?
                   WHERE deployment_id = ? AND correspondent_id = ? AND id = ?""",
                (
                    "failed" if error else "ready",
                    title,
                    category,
                    icon,
                    warning,
                    error,
                    _now(),
                    self.deployment_id,
                    correspondent_id,
                    lookup_id,
                ),
            )

    def get_website_lookup(self, correspondent_id: int) -> dict | None:
        row = (
            self.connect()
            .execute(
                """SELECT id, website_url, status, site_title, category, icon IS NOT NULL AS has_icon,
                      warning, error, updated_at
               FROM source_website_lookups WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )
            .fetchone()
        )
        return dict(row) if row else None

    def get_website_lookup_icon(self, correspondent_id: int, lookup_id: str) -> bytes | None:
        row = (
            self.connect()
            .execute(
                """SELECT icon FROM source_website_lookups
               WHERE deployment_id = ? AND correspondent_id = ? AND id = ? AND status = 'ready'""",
                (self.deployment_id, correspondent_id, lookup_id),
            )
            .fetchone()
        )
        return bytes(row["icon"]) if row and row["icon"] else None

    def apply_website_lookup(
        self,
        correspondent_id: int,
        lookup_id: str,
        expected_updated_at: datetime,
        *,
        use_category: bool,
        use_icon: bool,
    ) -> DocumentSource:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            row = conn.execute(
                """SELECT * FROM source_website_lookups
                   WHERE deployment_id = ? AND correspondent_id = ? AND id = ? AND status = 'ready'""",
                (self.deployment_id, correspondent_id, lookup_id),
            ).fetchone()
            if (
                source.updated_at != expected_updated_at
                or not row
                or source.website_url != row["website_url"]
            ):
                raise ValueError("The correspondent or suggestion changed; reload before applying.")
            if use_icon and (source.icon or not row["icon"]):
                raise ValueError("An existing icon cannot be replaced by website lookup.")
            if use_category and not row["category"]:
                raise ValueError("This lookup has no category suggestion.")
            if use_icon:
                conn.execute(
                    """INSERT INTO source_custom_icons (deployment_id, correspondent_id, image)
                       VALUES (?, ?, ?) ON CONFLICT (deployment_id, correspondent_id)
                       DO UPDATE SET image = excluded.image""",
                    (self.deployment_id, correspondent_id, row["icon"]),
                )
            conn.execute(
                """UPDATE document_sources SET category = ?, icon = ?, updated_at = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (
                    row["category"] if use_category else source.category,
                    "upload" if use_icon else source.icon,
                    _now(),
                    self.deployment_id,
                    correspondent_id,
                ),
            )
            self._event(conn, correspondent_id, "source_metadata_updated")
        result = self.get_source(correspondent_id)
        assert result is not None
        return result

    def save_custom_icon(
        self, correspondent_id: int, expected_updated_at: datetime, image: bytes
    ) -> DocumentSource:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            if source.updated_at != expected_updated_at:
                raise ValueError("Correspondent settings changed; reload them before uploading.")
            conn.execute(
                """INSERT INTO source_custom_icons (deployment_id, correspondent_id, image)
                   VALUES (?, ?, ?)
                   ON CONFLICT (deployment_id, correspondent_id) DO UPDATE SET image = excluded.image""",
                (self.deployment_id, correspondent_id, image),
            )
            conn.execute(
                """UPDATE document_sources SET icon = 'upload', updated_at = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (_now(), self.deployment_id, correspondent_id),
            )
            self._event(conn, correspondent_id, "source_metadata_updated")
        result = self.get_source(correspondent_id)
        assert result is not None
        return result

    def get_custom_icon(self, correspondent_id: int) -> bytes | None:
        row = (
            self.connect()
            .execute(
                """SELECT image FROM source_custom_icons
               WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, correspondent_id),
            )
            .fetchone()
        )
        return bytes(row["image"]) if row else None

    def update_source_name_from_paperless(self, correspondent_id: int, name: str) -> None:
        with self.connect() as conn:
            cursor = conn.execute(
                """UPDATE document_sources SET current_name = ?, review_state = 'needs_review',
                   updated_at = ? WHERE deployment_id = ? AND correspondent_id = ?
                   AND current_name != ?""",
                (name, _now(), self.deployment_id, correspondent_id, name),
            )
            if cursor.rowcount:
                self._event(conn, correspondent_id, "source_name_updated")

    def reopen_source(self, correspondent_id: int, request: SourceReopenRequest) -> DocumentSource:
        conn = self.connect()
        with conn if not conn.in_transaction else nullcontext(conn):
            if not conn.in_transaction:
                conn.execute("BEGIN IMMEDIATE")
            source = self.get_source(correspondent_id)
            if source is None:
                raise KeyError("document_source_not_found")
            if request.clear_no_series_expected and source.disposition != "no_series_expected":
                raise ValueError("The no-series-expected decision has changed; refresh the source.")
            if request.clear_historical_only and source.disposition != "historical_only":
                raise ValueError("The historical-only decision has changed; refresh the source.")
            reasons = list(dict.fromkeys([*source.reopen_reasons, request.reason]))
            evidence_at = request.evidence_at.isoformat() if request.evidence_at else _now()
            conn.execute(
                """UPDATE document_sources
                   SET review_state = 'needs_review', reopen_reasons_json = ?,
                       last_evidence_at = ?, updated_at = ?, disposition = ?
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (
                    json.dumps(reasons),
                    evidence_at,
                    _now(),
                    None
                    if request.clear_no_series_expected or request.clear_historical_only
                    else source.disposition,
                    self.deployment_id,
                    correspondent_id,
                ),
            )
            self._event(conn, correspondent_id, "source_reopened", request.reason, request.detail)
        result = self.get_source(correspondent_id)
        assert result is not None
        return result

    def reopen_due_waiting_sources(self, as_of: date) -> int:
        rows = (
            self.connect()
            .execute(
                """SELECT correspondent_id FROM document_sources
               WHERE deployment_id = ? AND lifecycle = 'active'
                 AND disposition = 'waiting_for_history'
                 AND review_state = 'resolved'
                 AND waiting_revisit_date <= ?""",
                (self.deployment_id, as_of.isoformat()),
            )
            .fetchall()
        )
        for row in rows:
            self.reopen_source(
                row["correspondent_id"],
                SourceReopenRequest(reason="waiting_revisit_due"),
            )
        return len(rows)

    def _event(
        self,
        conn: sqlite3.Connection,
        correspondent_id: int,
        event_type: str,
        reason: str | None = None,
        detail: str | None = None,
    ) -> None:
        conn.execute(
            """INSERT INTO document_source_events (
                   id, deployment_id, correspondent_id, event_type, reason, detail, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?)""",
            (
                uuid.uuid4().hex,
                self.deployment_id,
                correspondent_id,
                event_type,
                reason,
                detail,
                _now(),
            ),
        )

    @staticmethod
    def _series(conn: sqlite3.Connection, row: sqlite3.Row) -> DocumentSeries:
        members = conn.execute(
            """SELECT document_id FROM document_series_members_v2
               WHERE series_id = ? ORDER BY document_id""",
            (row["id"],),
        ).fetchall()
        policy_row = conn.execute(
            "SELECT * FROM source_expectations WHERE series_id = ?", (row["id"],)
        ).fetchone()
        schedule = None
        if policy_row:
            policy = SourceDatabase._expectation(policy_row)
            schedule = {
                name: getattr(policy, name) for name in DocumentExpectationPolicy.model_fields
            }
        return DocumentSeries(
            id=row["id"],
            source_correspondent_id=row["source_correspondent_id"],
            name=row["name"],
            kind=row["kind"],
            discriminator=row["discriminator"],
            icon=row["icon"],
            paid_from_account_id=row["paid_from_account_id"],
            expected_payment_mode=row["expected_payment_mode"],
            tyrion_payee_ref=row["tyrion_payee_ref"],
            tyrion_payee_name=row["tyrion_payee_name"],
            monarch_category_id=row["monarch_category_id"],
            monarch_category_name=row["monarch_category_name"],
            schedule=schedule,
            schedule_updated_at=policy.updated_at if policy_row else None,
            schedule_review_required=policy.schedule_review_required if policy_row else False,
            migration_review_required=bool(
                conn.execute(
                    """SELECT 1 FROM series_schedule_migration_review
                   WHERE deployment_id = ? AND series_id = ?""",
                    (row["deployment_id"], row["id"]),
                ).fetchone()
            ),
            document_ids=[item["document_id"] for item in members],
            overlapping_document_ids=[
                item["document_id"]
                for item in conn.execute(
                    """SELECT DISTINCT m.document_id
                       FROM document_series_members_v2 m
                       JOIN document_series_members_v2 other ON other.document_id = m.document_id
                           AND other.series_id != m.series_id
                       JOIN document_series_v2 s ON s.id = other.series_id
                       WHERE m.series_id = ? AND s.deployment_id = ?
                       ORDER BY m.document_id""",
                    (row["id"], row["deployment_id"]),
                )
            ],
            membership_revision=row["membership_revision"],
            created_at=row["created_at"],
            updated_at=row["updated_at"],
        )

    def create_series(self, create: DocumentSeriesCreate) -> DocumentSeries:
        if self.get_source(create.source_correspondent_id) is None:
            raise KeyError("document_source_not_found")
        conn = self.connect()
        series_id = uuid.uuid4().hex
        now = _now()
        with conn if not conn.in_transaction else nullcontext(conn):
            conn.execute(
                """INSERT INTO document_series_v2 (
                       id, deployment_id, source_correspondent_id, name, kind,
                       discriminator, created_at, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)""",
                (
                    series_id,
                    self.deployment_id,
                    create.source_correspondent_id,
                    create.name,
                    create.kind,
                    create.discriminator,
                    now,
                    now,
                ),
            )
            self._replace_members(conn, series_id, create.document_ids)
            conn.execute(
                """DELETE FROM source_series_analysis
                   WHERE deployment_id = ? AND correspondent_id = ?""",
                (self.deployment_id, create.source_correspondent_id),
            )
        result = self.get_series(series_id)
        assert result is not None
        return result

    def get_series(self, series_id: str) -> DocumentSeries | None:
        conn = self.connect()
        row = conn.execute(
            "SELECT * FROM document_series_v2 WHERE deployment_id = ? AND id = ?",
            (self.deployment_id, series_id),
        ).fetchone()
        return self._series(conn, row) if row else None

    def list_series(self, correspondent_id: int | None = None) -> list[DocumentSeries]:
        conn = self.connect()
        sql = "SELECT * FROM document_series_v2 WHERE deployment_id = ?"
        params: list[Any] = [self.deployment_id]
        if correspondent_id is not None:
            sql += " AND source_correspondent_id = ?"
            params.append(correspondent_id)
        sql += " ORDER BY name COLLATE NOCASE, id"
        return [self._series(conn, row) for row in conn.execute(sql, params).fetchall()]

    def update_series(self, series_id: str, update: DocumentSeriesUpdate) -> DocumentSeries:
        current = self.get_series(series_id)
        if current is None:
            raise KeyError("document_series_not_found")
        name = current.name if update.name is None else update.name
        kind = current.kind if update.kind is None else update.kind
        discriminator = (
            current.discriminator
            if "discriminator" not in update.model_fields_set
            else update.discriminator
        )
        paid_from_account_id = (
            update.paid_from_account_id
            if "paid_from_account_id" in update.model_fields_set
            else current.paid_from_account_id
        )
        expected_payment_mode = (
            update.expected_payment_mode
            if "expected_payment_mode" in update.model_fields_set
            else current.expected_payment_mode
        )
        tyrion_links = [
            getattr(update if name in update.model_fields_set else current, name)
            for name in (
                "tyrion_payee_ref",
                "tyrion_payee_name",
                "monarch_category_id",
                "monarch_category_name",
            )
        ]
        icon_changed = "icon" in update.model_fields_set
        membership_changed = (
            update.document_ids is not None and update.document_ids != current.document_ids
        )
        with self.connect() as conn:
            if (
                icon_changed
                and update.icon == "upload"
                and not conn.execute(
                    "SELECT 1 FROM document_series_v2 WHERE deployment_id = ? AND id = ? AND icon_image IS NOT NULL",
                    (self.deployment_id, series_id),
                ).fetchone()
            ):
                raise ValueError("The uploaded icon is unavailable; reload the series.")
            conn.execute(
                """UPDATE document_series_v2
                   SET name = ?, kind = ?, discriminator = ?, paid_from_account_id = ?,
                       expected_payment_mode = ?, tyrion_payee_ref = ?, tyrion_payee_name = ?,
                       monarch_category_id = ?, monarch_category_name = ?,
                       icon = CASE WHEN ? THEN ? ELSE icon END,
                       icon_image = CASE WHEN ? AND (? IS NULL OR ? != 'upload') THEN NULL ELSE icon_image END,
                       membership_revision = membership_revision + ?,
                       updated_at = ?
                   WHERE deployment_id = ? AND id = ?""",
                (
                    name,
                    kind,
                    discriminator,
                    paid_from_account_id,
                    expected_payment_mode,
                    *tyrion_links,
                    icon_changed,
                    update.icon,
                    icon_changed,
                    update.icon,
                    update.icon,
                    int(membership_changed),
                    _now(),
                    self.deployment_id,
                    series_id,
                ),
            )
            if update.document_ids is not None:
                self._replace_members(conn, series_id, update.document_ids)
            if membership_changed:
                conn.execute(
                    """DELETE FROM source_series_analysis
                       WHERE deployment_id = ? AND correspondent_id = ?""",
                    (self.deployment_id, current.source_correspondent_id),
                )
                self._event(
                    conn,
                    current.source_correspondent_id,
                    "series_membership_changed",
                    "series_membership_changed",
                    series_id,
                )
        if membership_changed:
            self.reopen_source(
                current.source_correspondent_id,
                SourceReopenRequest(
                    reason="series_membership_changed",
                    detail=f"Series {series_id} membership changed",
                ),
            )
        result = self.get_series(series_id)
        assert result is not None
        return result

    def save_series_icon(
        self, series_id: str, expected_updated_at: datetime, image: bytes
    ) -> DocumentSeries:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = self.get_series(series_id)
            if current is None:
                raise KeyError("document_series_not_found")
            if current.updated_at != expected_updated_at:
                raise ValueError("Series settings changed; reload them before uploading.")
            conn.execute(
                "UPDATE document_series_v2 SET icon = 'upload', icon_image = ?, updated_at = ? WHERE deployment_id = ? AND id = ?",
                (image, _now(), self.deployment_id, series_id),
            )
        result = self.get_series(series_id)
        assert result is not None
        return result

    def get_series_icon(self, series_id: str) -> bytes | None:
        row = (
            self.connect()
            .execute(
                "SELECT icon_image FROM document_series_v2 WHERE deployment_id = ? AND id = ? AND icon = 'upload'",
                (self.deployment_id, series_id),
            )
            .fetchone()
        )
        return bytes(row["icon_image"]) if row and row["icon_image"] else None

    def add_series_members(self, series_id: str, document_ids: list[int]) -> DocumentSeries:
        result, _ = self.add_series_members_with_added(series_id, document_ids)
        return result

    def add_series_members_with_added(
        self, series_id: str, document_ids: list[int]
    ) -> tuple[DocumentSeries, set[int]]:
        conn = self.connect()
        with conn:
            # Read and append under one write lock so concurrent additions are retained.
            conn.execute("BEGIN IMMEDIATE")
            current = self.get_series(series_id)
            if current is None:
                raise KeyError("document_series_not_found")
            self._guard_membership_overlap(conn, self.deployment_id, series_id, document_ids)
            added = set(document_ids) - set(current.document_ids)
            merged = sorted(set(current.document_ids).union(document_ids))
            if merged != current.document_ids:
                conn.executemany(
                    """INSERT OR IGNORE INTO document_series_members_v2
                       (series_id, document_id, created_at) VALUES (?, ?, ?)""",
                    [(series_id, document_id, _now()) for document_id in document_ids],
                )
                conn.execute(
                    """UPDATE document_series_v2 SET membership_revision = membership_revision + 1,
                       updated_at = ? WHERE deployment_id = ? AND id = ?""",
                    (_now(), self.deployment_id, series_id),
                )
                conn.execute(
                    """DELETE FROM source_series_analysis
                       WHERE deployment_id = ? AND correspondent_id = ?""",
                    (self.deployment_id, current.source_correspondent_id),
                )
                self._event(
                    conn,
                    current.source_correspondent_id,
                    "series_membership_changed",
                    "series_membership_changed",
                    series_id,
                )
        if merged != current.document_ids:
            self.reopen_source(
                current.source_correspondent_id,
                SourceReopenRequest(reason="series_membership_changed", detail=series_id),
            )
        result = self.get_series(series_id)
        assert result is not None
        return result, added

    def preview_series_correction(self, series_id: str, correction: SeriesCorrection) -> dict:
        """Describe a correction using the same snapshot checked at apply time."""
        conn = self.connect()
        source = self.get_series(series_id)
        if source is None:
            raise KeyError("document_series_not_found")
        selected = set(correction.document_ids)
        if not selected or not selected.issubset(source.document_ids):
            raise ValueError("Selected documents are no longer members of this series.")
        self._guard_pending_recognition(conn, source.id, selected)
        if correction.operation == "merge" and selected != set(source.document_ids):
            raise ValueError("A merge must include every source member.")
        target = None
        if correction.operation in {"move", "merge"}:
            target = self.get_series(correction.target_series_id or "")
            if target is None or target.id == source.id:
                raise ValueError("Choose a different target series.")
            if target.source_correspondent_id != source.source_correspondent_id:
                raise ValueError("Series from different document sources cannot be combined.")
            if (
                source.discriminator
                and target.discriminator
                and source.discriminator != target.discriminator
            ):
                raise ValueError(
                    "The series have conflicting discriminators; resolve them before combining membership."
                )
        elif correction.target_series_id:
            raise ValueError("This operation does not accept a target series.")
        if correction.operation == "split":
            if not correction.new_series_name or not correction.new_series_name.strip():
                raise ValueError("Enter a name for the new series.")
            if selected == set(source.document_ids):
                raise ValueError("A split must leave at least one member in the original series.")
        elif correction.new_series_name is not None:
            raise ValueError("This operation does not accept a new series name.")

        def members(id: str) -> list[dict]:
            return [
                dict(row)
                for row in conn.execute(
                    """SELECT document_id, document_date, period_key, created_at
                   FROM document_series_members_v2 WHERE series_id = ? ORDER BY document_id""",
                    (id,),
                )
            ]

        source_members = members(source.id)
        target_members = members(target.id) if target else []
        placeholders = ",".join("?" for _ in selected)
        schedule_matches = [
            dict(row)
            for row in conn.execute(
                f"""SELECT d.expectation_id, s.name AS series_name,
                    e.status AS expectation_status, d.period_key, d.document_id,
                    d.document_date, COALESCE(m.provenance, 'additional') AS provenance,
                    d.updated_at, m.document_id IS NOT NULL AS is_primary,
                    h.covered_start, h.covered_end,
                    COALESCE(h.evidence_json, d.evidence_json) AS human_evidence_json,
                    h.review_required AS human_review_required, h.updated_at AS human_updated_at
                FROM coverage_schedule_documents d
                JOIN source_expectations e ON e.id = d.expectation_id
                JOIN document_series_v2 s ON s.id = e.series_id
                LEFT JOIN coverage_schedule_matches m
                  ON m.expectation_id = d.expectation_id AND m.period_key = d.period_key
                  AND m.document_id = d.document_id
                LEFT JOIN coverage_human_confirmations h
                  ON h.expectation_id = m.expectation_id AND h.period_key = m.period_key
                WHERE e.deployment_id = ? AND e.series_id = ?
                  AND d.document_id IN ({placeholders})
                ORDER BY d.expectation_id, d.period_key, d.document_id""",
                (self.deployment_id, source.id, *sorted(selected)),
            )
        ]
        expectations = [
            dict(row)
            for row in conn.execute(
                """SELECT e.id, e.series_id, s.name AS series_name, e.status, e.updated_at
                   FROM source_expectations e
                   JOIN document_series_v2 s ON s.id = e.series_id
                   WHERE e.deployment_id = ? AND e.series_id IN (?, ?)
                   ORDER BY e.id""",
                (self.deployment_id, source.id, target.id if target else ""),
            )
        ]
        overlapping = conn.execute(
            """SELECT m.series_id, m.document_id FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               WHERE s.deployment_id = ? AND m.series_id != ?""",
            (self.deployment_id, source.id),
        ).fetchall()
        if correction.operation != "remove" and any(
            row["document_id"] in selected for row in overlapping
        ):
            raise ValueError(
                "A selected document also belongs to another series; resolve the overlap first."
            )
        affected = [
            row for row in source_members if row["document_id"] in selected and row["period_key"]
        ]
        return {
            "correction": correction.model_dump(mode="json"),
            "source": source.model_dump(mode="json"),
            "target": target.model_dump(mode="json") if target else None,
            "source_members": source_members,
            "target_members": target_members,
            "expectations": expectations,
            "affected_matches": affected,
            "affected_schedule_matches": schedule_matches,
            "can_apply": True,
        }

    def _unmatch_schedule_document_locked(self, match: dict | sqlite3.Row, now: str) -> None:
        conn = self.connect()
        key = (match["expectation_id"], match["period_key"], match["document_id"])
        for table in ("coverage_schedule_documents", "coverage_schedule_matches"):
            conn.execute(
                f"""DELETE FROM {table}
                    WHERE expectation_id = ? AND period_key = ? AND document_id = ?""",
                key,
            )
        conn.execute(
            """INSERT INTO coverage_schedule_match_events
               (id, expectation_id, period_key, document_id, document_date,
                event_type, created_at) VALUES (?, ?, ?, ?, ?, 'unmatched', ?)""",
            (uuid.uuid4().hex, *key, match["document_date"], now),
        )
        occurrence = conn.execute(
            """SELECT id FROM coverage_occurrences
               WHERE deployment_id = ? AND expectation_id = ? AND period_key = ?""",
            (self.deployment_id, match["expectation_id"], match["period_key"]),
        ).fetchone()
        if occurrence:
            self._recalculate_occurrence_locked(occurrence["id"], date.today())

    def document_deletion_impact(self, document_id: int) -> dict:
        """Describe the series and periods that deleting a document would change."""
        conn = self.connect()
        series = conn.execute(
            """SELECT s.id, s.name FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               WHERE s.deployment_id = ? AND m.document_id = ? ORDER BY s.name""",
            (self.deployment_id, document_id),
        ).fetchall()
        scheduled = conn.execute(
            """SELECT s.name AS series_name, d.period_key,
                   EXISTS (SELECT 1 FROM coverage_schedule_matches m
                           WHERE m.expectation_id = d.expectation_id
                             AND m.period_key = d.period_key
                             AND m.document_id = d.document_id) AS is_primary,
                   (SELECT COUNT(*) FROM coverage_schedule_documents other
                    WHERE other.expectation_id = d.expectation_id
                      AND other.period_key = d.period_key) = 1 AS is_only
               FROM coverage_schedule_documents d
               JOIN source_expectations e ON e.id = d.expectation_id
               JOIN document_series_v2 s ON s.id = e.series_id
               WHERE e.deployment_id = ? AND d.document_id = ?
               ORDER BY s.name, d.period_key""",
            (self.deployment_id, document_id),
        ).fetchall()
        return {
            "series": [row["name"] for row in series],
            "periods": [
                {
                    "series_name": row["series_name"],
                    "period_key": row["period_key"],
                    "is_primary": bool(row["is_primary"]),
                    "is_only": bool(row["is_only"]),
                }
                for row in scheduled
            ],
        }

    def remove_deleted_document(self, document_id: int) -> dict:
        """Remove a deleted document from every series and period. Safe to repeat."""
        conn = self.connect()
        for row in conn.execute(
            """SELECT p.occurrence_id FROM coverage_recognition_pending p
               JOIN coverage_occurrences o ON o.id = p.occurrence_id
               WHERE o.deployment_id = ? AND p.document_id = ?""",
            (self.deployment_id, document_id),
        ).fetchall():
            self.discard_pending_recognition(row["occurrence_id"])
        impact = self.document_deletion_impact(document_id)
        series_ids = [
            row["series_id"]
            for row in conn.execute(
                """SELECT m.series_id FROM document_series_members_v2 m
                   JOIN document_series_v2 s ON s.id = m.series_id
                   WHERE s.deployment_id = ? AND m.document_id = ?""",
                (self.deployment_id, document_id),
            ).fetchall()
        ]
        for series_id in series_ids:
            correction = SeriesCorrection(operation="remove", document_ids=[document_id])
            preview = self.preview_series_correction(series_id, correction)
            resolutions = [
                SeriesMatchResolution(document_id=document_id, action="unmatch")
                for _ in preview["affected_matches"]
            ] + [
                SeriesMatchResolution(
                    document_id=document_id,
                    action="unmatch",
                    expectation_id=match["expectation_id"],
                    period_key=match["period_key"],
                )
                for match in preview["affected_schedule_matches"]
            ]
            self.apply_series_correction(series_id, correction, preview, resolutions)
        # Period evidence can exist without series membership.
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            for match in conn.execute(
                """SELECT d.* FROM coverage_schedule_documents d
                   JOIN source_expectations e ON e.id = d.expectation_id
                   WHERE e.deployment_id = ? AND d.document_id = ?""",
                (self.deployment_id, document_id),
            ).fetchall():
                self._unmatch_schedule_document_locked(match, _now())
            conn.execute(
                "DELETE FROM coverage_period_primaries WHERE deployment_id = ? AND document_id = ?",
                (self.deployment_id, document_id),
            )
        return impact

    def apply_series_correction(
        self,
        series_id: str,
        correction: SeriesCorrection,
        preview: dict,
        resolutions: list[SeriesMatchResolution] | None = None,
    ) -> dict:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = self.preview_series_correction(series_id, correction)
            if current != preview:
                raise ValueError(
                    "The series or its period matches changed. Preview the correction again."
                )
            resolutions = resolutions or []
            choices = {
                (item.document_id, item.expectation_id, item.period_key): item.action
                for item in resolutions
            }
            affected = {item["document_id"]: item for item in current["affected_matches"]}
            affected_schedule = {
                (item["document_id"], item["expectation_id"], item["period_key"]): item
                for item in current["affected_schedule_matches"]
            }
            expected = {(document_id, None, None) for document_id in affected} | set(
                affected_schedule
            )
            if len(choices) != len(resolutions) or set(choices) != expected:
                raise ValueError("Choose a resolution for every affected period match.")
            if any(choices[key] != "unmatch" for key in affected_schedule):
                raise ValueError(
                    "A schedule match cannot be moved to another schedule. "
                    "Clear it explicitly and confirm a new match separately."
                )
            moving_periods = [
                affected[document_id]["period_key"]
                for (document_id, expectation_id, _), action in choices.items()
                if expectation_id is None and action == "move"
            ]
            if moving_periods and correction.operation == "remove":
                raise ValueError("A removed document cannot retain a series period match.")
            occupied_periods = {
                member["period_key"] for member in current["target_members"] if member["period_key"]
            }
            if len(moving_periods) != len(set(moving_periods)) or occupied_periods.intersection(
                moving_periods
            ):
                raise ValueError(
                    "A destination period already has a match. Choose another resolution."
                )
            source = self.get_series(series_id)
            assert source is not None
            target_id = correction.target_series_id
            now = _now()
            if correction.operation == "split":
                target_id = uuid.uuid4().hex
                conn.execute(
                    """INSERT INTO document_series_v2
                       (id, deployment_id, source_correspondent_id, name, kind, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?)""",
                    (
                        target_id,
                        self.deployment_id,
                        source.source_correspondent_id,
                        correction.new_series_name.strip(),
                        source.kind,
                        now,
                        now,
                    ),
                )
            for match in affected_schedule.values():
                self._unmatch_schedule_document_locked(match, now)
            for document_id in correction.document_ids:
                if target_id:
                    conn.execute(
                        """DELETE FROM document_series_period_suggestion_dismissals
                           WHERE series_id = ? AND document_id = ?""",
                        (series_id, document_id),
                    )
                    conn.execute(
                        """UPDATE document_series_members_v2 SET series_id = ?,
                           period_key = CASE WHEN ? = 'unmatch' THEN NULL ELSE period_key END
                           WHERE series_id = ? AND document_id = ?""",
                        (target_id, choices.get((document_id, None, None)), series_id, document_id),
                    )
                else:
                    conn.execute(
                        "DELETE FROM document_series_members_v2 WHERE series_id = ? AND document_id = ?",
                        (series_id, document_id),
                    )
            for changed_id in [
                series_id,
                *([target_id] if target_id and correction.operation != "split" else []),
            ]:
                conn.execute(
                    """UPDATE document_series_v2 SET membership_revision = membership_revision + 1,
                       updated_at = ? WHERE deployment_id = ? AND id = ?""",
                    (now, self.deployment_id, changed_id),
                )
            conn.execute(
                "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                (self.deployment_id, source.source_correspondent_id),
            )
            source_row = self.get_source(source.source_correspondent_id)
            assert source_row is not None
            reasons = list(dict.fromkeys([*source_row.reopen_reasons, "series_membership_changed"]))
            conn.execute(
                """UPDATE document_sources SET review_state = 'needs_review', reopen_reasons_json = ?,
                   last_evidence_at = ?, updated_at = ? WHERE deployment_id = ? AND correspondent_id = ?""",
                (json.dumps(reasons), now, now, self.deployment_id, source.source_correspondent_id),
            )
            self._event(
                conn,
                source.source_correspondent_id,
                "series_membership_changed",
                "series_membership_changed",
                f"{correction.operation}: {series_id}",
            )
            conn.execute(
                """INSERT INTO document_series_corrections
                   (id, deployment_id, source_series_id, target_series_id, preview_json,
                    resolutions_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)""",
                (
                    uuid.uuid4().hex,
                    self.deployment_id,
                    series_id,
                    target_id,
                    json.dumps(current),
                    json.dumps(
                        [item.model_dump(mode="json", exclude_none=True) for item in resolutions]
                    ),
                    now,
                ),
            )
        return {"source_series_id": series_id, "target_series_id": target_id}

    @staticmethod
    def _guard_pending_recognition(
        conn: sqlite3.Connection, series_id: str, document_ids: set[int]
    ) -> None:
        if not document_ids:
            return
        placeholders = ",".join("?" for _ in document_ids)
        if conn.execute(
            f"""SELECT 1 FROM coverage_recognition_pending p
                JOIN coverage_occurrences o ON o.id = p.occurrence_id
                JOIN source_expectations e ON e.id = o.expectation_id
                JOIN document_series_v2 s ON s.id = ? AND s.deployment_id = e.deployment_id
                WHERE p.document_id IN ({placeholders}) LIMIT 1""",
            (series_id, *sorted(document_ids)),
        ).fetchone():
            raise ValueError(
                "A selected document has a pending schedule recognition review. "
                "Resolve that review before changing membership."
            )

    @staticmethod
    def _guard_membership_overlap(
        conn: sqlite3.Connection, deployment_id: str, series_id: str, document_ids: list[int]
    ) -> None:
        ids = sorted(set(document_ids))
        for start in range(0, len(ids), 500):
            batch = ids[start : start + 500]
            placeholders = ",".join("?" for _ in batch)
            if conn.execute(
                f"""SELECT 1 FROM document_series_members_v2 m
                    JOIN document_series_v2 s ON s.id = m.series_id
                    WHERE s.deployment_id = ? AND m.series_id != ?
                      AND m.document_id IN ({placeholders}) LIMIT 1""",
                (deployment_id, series_id, *batch),
            ).fetchone():
                raise ValueError(
                    "A selected document already belongs to another reviewed series. "
                    "Use the membership editor to move or merge it."
                )

    @staticmethod
    def _replace_members(conn: sqlite3.Connection, series_id: str, document_ids: list[int]) -> None:
        existing = {
            row["document_id"]: row
            for row in conn.execute(
                "SELECT * FROM document_series_members_v2 WHERE series_id = ?", (series_id,)
            )
        }
        added = set(document_ids) - set(existing)
        if added:
            owner = conn.execute(
                "SELECT deployment_id FROM document_series_v2 WHERE id = ?", (series_id,)
            ).fetchone()
            SourceDatabase._guard_membership_overlap(
                conn, owner["deployment_id"], series_id, list(added)
            )
        removed = set(existing) - set(document_ids)
        SourceDatabase._guard_pending_recognition(conn, series_id, removed)
        if removed:
            placeholders = ",".join("?" for _ in removed)
            if conn.execute(
                f"""SELECT 1 FROM coverage_schedule_documents m
                    JOIN source_expectations e ON e.id = m.expectation_id
                    WHERE e.series_id = ? AND m.document_id IN ({placeholders}) LIMIT 1""",
                (series_id, *sorted(removed)),
            ).fetchone():
                raise ValueError(
                    "A removed document has a confirmed schedule match. "
                    "Schedule-match correction is not yet available."
                )
        if any(existing[document_id]["period_key"] is not None for document_id in removed):
            raise ValueError(
                "A removed document has a period match. Review and resolve that match before "
                "changing its membership."
            )
        conn.executemany(
            "DELETE FROM document_series_members_v2 WHERE series_id = ? AND document_id = ?",
            [(series_id, document_id) for document_id in removed],
        )
        now = _now()
        conn.executemany(
            """INSERT INTO document_series_members_v2 (
                   series_id, document_id, created_at
               ) VALUES (?, ?, ?)""",
            [
                (series_id, document_id, now)
                for document_id in document_ids
                if document_id not in existing
            ],
        )

    @staticmethod
    def _expectation(row: sqlite3.Row) -> DocumentExpectation:
        cadence = (
            Cadence.model_validate(json.loads(row["cadence_json"])) if row["cadence_json"] else None
        )
        calendar_rule = (
            CalendarRule.model_validate(json.loads(row["calendar_rule_json"]))
            if row["calendar_rule_json"]
            else None
        )
        payload = {
            "id": row["series_id"],
            "source_correspondent_id": row["source_correspondent_id"],
            "series_id": row["series_id"],
            "name": row["name"],
            "kind": row["kind"],
            "expectation_mode": row["expectation_mode"],
            "status": row["status"],
            "document_type_id": row["document_type_id"],
            "cadence": cadence,
            "covered_period_convention": row["covered_period_convention"],
            "importance": row["importance"],
            "monitoring_mode": row["monitoring_mode"],
            "calendar_rule": calendar_rule,
            "availability_window": json.loads(row["availability_window_json"])
            if row["availability_window_json"]
            else None,
            "grace_period_days": row["grace_period_days"],
            "escalation_policy": json.loads(row["escalation_policy_json"]),
            "fulfillment_rule": json.loads(row["fulfillment_rule_json"]),
            "evidence": json.loads(row["evidence_json"]),
            "title_convention": json.loads(row["title_convention_json"])
            if row["title_convention_json"]
            else None,
            "metadata_policy": json.loads(row["metadata_policy_json"]),
            "acquisition": json.loads(row["acquisition_json"]) if row["acquisition_json"] else None,
            "acquisition_source_id": row["acquisition_source_id"],
            "acquisition_notes": row["acquisition_notes"],
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "schedule_review_required": requires_schedule_review(cadence, calendar_rule),
        }
        return DocumentExpectation.model_validate(payload)

    def create_expectation(self, create: DocumentExpectationCreate) -> DocumentExpectation:
        if create.series_id is None:
            raise ValueError("A schedule must belong to a series.")
        source = self.get_source(create.source_correspondent_id)
        if source is None:
            raise KeyError("document_source_not_found")
        if create.series_id:
            series = self.get_series(create.series_id)
            if series is None:
                raise KeyError("document_series_not_found")
            if series.source_correspondent_id != create.source_correspondent_id:
                raise ValueError("series belongs to a different document source")
            if series.kind != create.kind:
                raise ValueError("expectation kind must match its reviewed series")
            if series.schedule is not None:
                raise ValueError("This series already has a schedule.")
        if create.acquisition_source_id and not self._acquisition_source_exists(
            create.acquisition_source_id
        ):
            raise KeyError("acquisition_source_not_found")
        now = _now()
        conn = self.connect()
        with _attachment_transaction(conn):
            if conn.execute(
                """SELECT 1 FROM document_series_v2
                   WHERE deployment_id = ? AND id = ? AND schedule_json IS NOT NULL""",
                (self.deployment_id, create.series_id),
            ).fetchone():
                raise ValueError("This series already has a schedule.")
            schedule = create.model_dump(
                mode="json",
                exclude={"source_correspondent_id", "series_id", "kind"},
            )
            self._copy_legacy_acquisition(schedule)
            schedule["created_at"] = now
            schedule["updated_at"] = now
            conn.execute(
                """UPDATE document_series_v2 SET schedule_json = ?, updated_at = ?
                   WHERE deployment_id = ? AND id = ? AND schedule_json IS NULL""",
                (
                    json.dumps(schedule),
                    now,
                    self.deployment_id,
                    create.series_id,
                ),
            )
        result = self.get_expectation(create.series_id)
        assert result is not None
        return result

    def get_series_expectation(self, series_id: str) -> DocumentExpectation | None:
        row = (
            self.connect()
            .execute(
                """SELECT * FROM source_expectations
               WHERE deployment_id = ? AND series_id = ?""",
                (self.deployment_id, series_id),
            )
            .fetchone()
        )
        return self._expectation(row) if row else None

    def series_assignments(self, series_id: str) -> list[dict[str, Any]]:
        groups = self._series_assignment_groups(series_id)
        if not groups:
            raise KeyError("document_series_not_found")
        return groups[0]["assignments"]

    def all_series_assignments(self) -> list[dict[str, Any]]:
        return self._series_assignment_groups(None)

    def dismiss_period_suggestion(self, series_id: str, document_id: int, period_key: str) -> None:
        if not (
            re.fullmatch(
                r"[0-9]{4}(?:-(?:0[1-9]|1[0-2]|Q[1-4]|H[1-2]|S(?:0[1-9]|1[0-2])))?", period_key
            )
            and period_key[:4] != "0000"
        ):
            raise ValueError("Invalid period key.")
        conn = self.connect()
        with _attachment_transaction(conn):
            assignments = self.series_assignments(series_id)
            member = next(
                (
                    item
                    for item in assignments
                    if item["document_id"] == document_id and item["is_member"]
                ),
                None,
            )
            if member is None:
                raise KeyError("series_member_not_found")
            if (
                member["legacy_period"]
                or member["confirmed"]
                or member["candidates"]
                or member["pending"]
            ):
                raise ValueError(
                    "The document's assignment history changed. Refresh before dismissing."
                )
            conn.execute(
                """INSERT OR IGNORE INTO document_series_period_suggestion_dismissals
                   (series_id, document_id, period_key, created_at) VALUES (?, ?, ?, ?)""",
                (series_id, document_id, period_key, datetime.now(UTC).isoformat()),
            )

    def _series_assignment_groups(self, series_id: str | None) -> list[dict[str, Any]]:
        conn = self.connect()
        if conn.in_transaction:
            return self._read_series_assignment_groups(conn, series_id)
        with conn:
            conn.execute("BEGIN")
            return self._read_series_assignment_groups(conn, series_id)

    def _read_series_assignment_groups(
        self, conn: sqlite3.Connection, series_id: str | None
    ) -> list[dict[str, Any]]:
        series_rows = conn.execute(
            """SELECT id FROM document_series_v2
               WHERE deployment_id = ? AND (? IS NULL OR id = ?) ORDER BY id""",
            (self.deployment_id, series_id, series_id),
        ).fetchall()
        groups: dict[str, dict[int, dict[str, Any]]] = {row["id"]: {} for row in series_rows}
        members = conn.execute(
            """SELECT m.series_id, m.document_id, m.document_date, m.period_key
               FROM document_series_members_v2 m
               JOIN document_series_v2 s ON s.id = m.series_id
               WHERE s.deployment_id = ? AND (? IS NULL OR s.id = ?)
               ORDER BY m.series_id, m.document_id""",
            (self.deployment_id, series_id, series_id),
        ).fetchall()
        for row in members:
            groups[row["series_id"]][row["document_id"]] = {
                "document_id": row["document_id"],
                "is_member": True,
                "legacy_period": (
                    {"period_key": row["period_key"], "document_date": row["document_date"]}
                    if row["period_key"]
                    else None
                ),
                "confirmed": [],
                "candidates": [],
                "pending": [],
                "dismissed_period_suggestions": [],
            }

        def entry(owner: str, document_id: int) -> dict[str, Any]:
            return groups[owner].setdefault(
                document_id,
                {
                    "document_id": document_id,
                    "is_member": False,
                    "legacy_period": None,
                    "confirmed": [],
                    "candidates": [],
                    "pending": [],
                    "dismissed_period_suggestions": [],
                },
            )

        dismissals = conn.execute(
            """SELECT d.series_id, d.document_id, d.period_key
               FROM document_series_period_suggestion_dismissals d
               JOIN document_series_v2 s ON s.id = d.series_id
               WHERE s.deployment_id = ? AND (? IS NULL OR s.id = ?)
               ORDER BY d.period_key""",
            (self.deployment_id, series_id, series_id),
        ).fetchall()
        for row in dismissals:
            entry(row["series_id"], row["document_id"])["dismissed_period_suggestions"].append(
                row["period_key"]
            )

        matches = conn.execute(
            """SELECT e.series_id, d.document_id, d.period_key, d.document_date, d.evidence_json, e.status,
                      o.id AS occurrence_id,
                      m.document_id = d.document_id AS is_primary,
                      m.provenance, h.review_required
               FROM coverage_schedule_documents d
               JOIN source_expectations e ON e.id = d.expectation_id
               LEFT JOIN coverage_schedule_matches m
                 ON m.expectation_id = d.expectation_id AND m.period_key = d.period_key
               LEFT JOIN coverage_human_confirmations h
                 ON h.expectation_id = d.expectation_id AND h.period_key = d.period_key
                 AND h.document_id = d.document_id
               LEFT JOIN coverage_occurrences o
                 ON o.deployment_id = e.deployment_id AND o.expectation_id = d.expectation_id
                 AND o.period_key = d.period_key
               WHERE e.deployment_id = ? AND (? IS NULL OR e.series_id = ?)
               ORDER BY e.series_id, d.document_id, d.period_key""",
            (self.deployment_id, series_id, series_id),
        ).fetchall()
        for row in matches:
            category = "confirmed" if row["is_primary"] or row["evidence_json"] else "candidates"
            entry(row["series_id"], row["document_id"])[category].append(
                {
                    "period_key": row["period_key"],
                    "occurrence_id": row["occurrence_id"],
                    "document_date": row["document_date"],
                    "schedule_status": row["status"],
                    "is_primary": bool(row["is_primary"]),
                    "provenance": row["provenance"] if row["is_primary"] else "additional",
                    "review_required": bool(row["review_required"]),
                }
            )
        pending = conn.execute(
            """SELECT e.series_id, p.document_id, p.document_date, p.occurrence_id, o.period_key, e.status
               FROM coverage_recognition_pending p
               JOIN coverage_occurrences o ON o.id = p.occurrence_id
               JOIN source_expectations e ON e.id = o.expectation_id
               WHERE e.deployment_id = ? AND (? IS NULL OR e.series_id = ?)
               ORDER BY e.series_id, p.document_id, o.period_key""",
            (self.deployment_id, series_id, series_id),
        ).fetchall()
        for row in pending:
            entry(row["series_id"], row["document_id"])["pending"].append(
                {
                    "period_key": row["period_key"],
                    "occurrence_id": row["occurrence_id"],
                    "document_date": row["document_date"],
                    "schedule_status": row["status"],
                }
            )
        return [
            {"series_id": key, "assignments": [items[document_id] for document_id in sorted(items)]}
            for key, items in groups.items()
        ]

    def complete_series_migration_review(self, series_id: str) -> DocumentSeries:
        conn = self.connect()
        with _attachment_transaction(conn):
            series = self.get_series(series_id)
            if series is None:
                raise KeyError("document_series_not_found")
            if not series.migration_review_required:
                raise ValueError("This series does not need migration review.")
            if series.overlapping_document_ids:
                raise ValueError("Resolve shared series memberships before completing review.")
            if any(not item["is_member"] for item in self.series_assignments(series_id)):
                raise ValueError(
                    "Some historical matches or proposals are not series members. "
                    "Resolve them before completing review."
                )
            conn.execute(
                "DELETE FROM series_schedule_migration_review WHERE deployment_id = ? AND series_id = ?",
                (self.deployment_id, series_id),
            )
        result = self.get_series(series_id)
        assert result is not None
        return result

    def discard_migrated_series(self, series_id: str) -> None:
        conn = self.connect()
        with _attachment_transaction(conn):
            series = self.get_series(series_id)
            if series is None:
                raise KeyError("document_series_not_found")
            if not series.migration_review_required:
                raise ValueError("Only a series awaiting migration review can be discarded here.")
            if series.document_ids:
                raise ValueError("Remove or move this series' members before discarding it.")
            expectation = self.get_series_expectation(series_id)
            if expectation is None:
                raise ValueError("The migrated schedule is missing; reload before discarding.")
            occurrence_ids = [
                row["id"]
                for row in conn.execute(
                    "SELECT id FROM coverage_occurrences WHERE expectation_id = ?",
                    (expectation.id,),
                )
            ]
            for occurrence_id in occurrence_ids:
                conn.execute(
                    "DELETE FROM coverage_recognition_events WHERE occurrence_id = ?",
                    (occurrence_id,),
                )
                conn.execute(
                    "DELETE FROM coverage_recognition_pending WHERE occurrence_id = ?",
                    (occurrence_id,),
                )
            conn.execute(
                "DELETE FROM coverage_occurrences WHERE expectation_id = ?", (expectation.id,)
            )
            conn.execute(
                "DELETE FROM coverage_schedule_matches WHERE expectation_id = ?", (expectation.id,)
            )
            conn.execute(
                "DELETE FROM coverage_schedule_documents WHERE expectation_id = ?",
                (expectation.id,),
            )
            conn.execute(
                "DELETE FROM coverage_schedule_match_events WHERE expectation_id = ?",
                (expectation.id,),
            )
            conn.execute(
                "DELETE FROM external_signal_series_links WHERE series_id = ?", (series_id,)
            )
            conn.execute(
                "DELETE FROM document_series_v2 WHERE deployment_id = ? AND id = ?",
                (self.deployment_id, series_id),
            )

    def preview_series_deletion(self, series_id: str) -> dict:
        conn = self.connect()
        with _attachment_transaction(conn):
            return self._preview_series_deletion_locked(series_id)

    def _preview_series_deletion_locked(self, series_id: str) -> dict:
        conn = self.connect()
        series = self.get_series(series_id)
        if series is None:
            raise KeyError("document_series_not_found")
        # Include the exact affected rows, not just counts, in the concurrency token.
        queries = {
            "members": ("document_series_members_v2", "series_id = ?", (series_id,)),
            "occurrences": ("coverage_occurrences", "expectation_id = ?", (series_id,)),
            "recognition_pending": (
                "coverage_recognition_pending",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
                (series_id,),
            ),
            "recognition_events": (
                "coverage_recognition_events",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
                (series_id,),
            ),
            "occurrence_overrides": (
                "coverage_occurrence_overrides",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
                (series_id,),
            ),
            "occurrence_skips": (
                "coverage_occurrence_skips",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
                (series_id,),
            ),
            "attachments": (
                "standalone_occurrence_attachments",
                "series_id = ? OR occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
                (series_id, series_id),
            ),
            "matches": ("coverage_schedule_matches", "expectation_id = ?", (series_id,)),
            "match_documents": ("coverage_schedule_documents", "expectation_id = ?", (series_id,)),
            "match_events": ("coverage_schedule_match_events", "expectation_id = ?", (series_id,)),
            "confirmations": ("coverage_human_confirmations", "expectation_id = ?", (series_id,)),
            "primaries": ("coverage_period_primaries", "expectation_id = ?", (series_id,)),
            "signal_links": ("external_signal_series_links", "series_id = ?", (series_id,)),
            "aliases": ("document_series_legacy_aliases", "series_id = ?", (series_id,)),
            "migration_review": ("series_schedule_migration_review", "series_id = ?", (series_id,)),
            "title_exceptions": ("source_title_exceptions", "expectation_id = ?", (series_id,)),
            "suggestion_dismissals": (
                "document_series_suggestion_dismissals",
                "series_id = ?",
                (series_id,),
            ),
            "period_dismissals": (
                "document_series_period_suggestion_dismissals",
                "series_id = ?",
                (series_id,),
            ),
            "corrections": (
                "document_series_corrections",
                "deployment_id = ? AND (source_series_id = ? OR target_series_id = ?)",
                (self.deployment_id, series_id, series_id),
            ),
            "setup_requests": (
                "guided_series_setup_requests",
                "deployment_id = ? AND json_extract(result_json, '$.series.id') = ?",
                (self.deployment_id, series_id),
            ),
            "external_candidates": (
                "external_document_candidates",
                """deployment_id = ? AND (expectation_id = ? OR id IN (
                   SELECT candidate_id FROM external_candidate_expectations
                   WHERE deployment_id = ? AND expectation_id = ?))""",
                (self.deployment_id, series_id, self.deployment_id, series_id),
            ),
            "external_candidate_links": (
                "external_candidate_expectations",
                "deployment_id = ? AND expectation_id = ?",
                (self.deployment_id, series_id),
            ),
            "external_candidate_related_links": (
                "external_candidate_expectations",
                """deployment_id = ? AND candidate_id IN (
                   SELECT candidate_id FROM external_candidate_expectations
                   WHERE deployment_id = ? AND expectation_id = ?) AND expectation_id != ?""",
                (self.deployment_id, self.deployment_id, series_id, series_id),
            ),
            "payee_links": (
                "tyrion_payee_expectations",
                "deployment_id = ? AND expectation_id = ?",
                (self.deployment_id, series_id),
            ),
        }
        tables = {
            row["name"]
            for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
        }
        snapshot = {}
        for key, (table, where, params) in queries.items():
            rows = (
                [
                    dict(row)
                    for row in conn.execute(f'SELECT * FROM "{table}" WHERE {where}', params)
                ]
                if table in tables
                else []
            )
            snapshot[key] = sorted(
                rows, key=lambda row: json.dumps(row, sort_keys=True, default=str)
            )
        return {
            "series_id": series_id,
            "member_document_ids": series.document_ids,
            "impact": {key: len(rows) for key, rows in snapshot.items()},
            "revision": stable_digest({"series": series.model_dump(mode="json"), "rows": snapshot}),
        }

    def delete_series(self, series_id: str, revision: str) -> None:
        conn = self.connect()
        with _attachment_transaction(conn):
            receipt = conn.execute(
                """SELECT 1 FROM document_series_deletion_receipts
                   WHERE deployment_id = ? AND series_id = ? AND revision = ?""",
                (self.deployment_id, series_id, revision),
            ).fetchone()
            if receipt:
                return
            preview = self.preview_series_deletion(series_id)
            if preview["revision"] != revision:
                raise ValueError(
                    "The series or its dependent records changed. Preview deletion again."
                )
            series = self.get_series(series_id)
            assert series is not None
            occurrence_query = "SELECT id FROM coverage_occurrences WHERE expectation_id = ?"
            for table in ("coverage_recognition_events", "coverage_recognition_pending"):
                conn.execute(
                    f"DELETE FROM {table} WHERE occurrence_id IN ({occurrence_query})", (series_id,)
                )
            conn.execute(
                "DELETE FROM standalone_occurrence_attachments WHERE series_id = ?", (series_id,)
            )
            conn.execute("DELETE FROM coverage_occurrences WHERE expectation_id = ?", (series_id,))
            for table in (
                "coverage_schedule_matches",
                "coverage_schedule_documents",
                "coverage_schedule_match_events",
            ):
                conn.execute(f"DELETE FROM {table} WHERE expectation_id = ?", (series_id,))
            conn.execute(
                "DELETE FROM external_signal_series_links WHERE series_id = ?", (series_id,)
            )
            tables = {
                row["name"]
                for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
            }
            for table in ("external_candidate_expectations", "tyrion_payee_expectations"):
                if table in tables:
                    conn.execute(
                        f"DELETE FROM {table} WHERE deployment_id = ? AND expectation_id = ?",
                        (self.deployment_id, series_id),
                    )
            if "external_document_candidates" in tables:
                conn.execute(
                    """UPDATE external_document_candidates
                       SET expectation_id = (
                           SELECT expectation_id FROM external_candidate_expectations links
                           WHERE links.deployment_id = external_document_candidates.deployment_id
                             AND links.candidate_id = external_document_candidates.id
                           ORDER BY sort_order, expectation_id LIMIT 1
                       ),
                       outcome = CASE WHEN EXISTS (
                           SELECT 1 FROM external_candidate_expectations links
                           WHERE links.deployment_id = external_document_candidates.deployment_id
                             AND links.candidate_id = external_document_candidates.id
                       ) THEN outcome ELSE 'unreviewed' END,
                       reviewed_at = CASE WHEN EXISTS (
                           SELECT 1 FROM external_candidate_expectations links
                           WHERE links.deployment_id = external_document_candidates.deployment_id
                             AND links.candidate_id = external_document_candidates.id
                       ) THEN reviewed_at ELSE NULL END,
                       reviewed_source_generation = CASE WHEN EXISTS (
                           SELECT 1 FROM external_candidate_expectations links
                           WHERE links.deployment_id = external_document_candidates.deployment_id
                             AND links.candidate_id = external_document_candidates.id
                       ) THEN reviewed_source_generation ELSE NULL END
                       WHERE deployment_id = ? AND expectation_id = ?""",
                    (self.deployment_id, series_id),
                )
            conn.execute(
                """DELETE FROM document_series_corrections WHERE deployment_id = ?
                   AND (source_series_id = ? OR target_series_id = ?)""",
                (self.deployment_id, series_id, series_id),
            )
            conn.execute(
                """INSERT OR IGNORE INTO guided_series_setup_tombstones (deployment_id, request_id)
                   SELECT deployment_id, request_id FROM guided_series_setup_requests
                   WHERE deployment_id = ? AND json_extract(result_json, '$.series.id') = ?""",
                (self.deployment_id, series_id),
            )
            conn.execute(
                """DELETE FROM guided_series_setup_requests WHERE deployment_id = ?
                   AND json_extract(result_json, '$.series.id') = ?""",
                (self.deployment_id, series_id),
            )
            conn.execute(
                "DELETE FROM source_series_analysis WHERE deployment_id = ? AND correspondent_id = ?",
                (self.deployment_id, series.source_correspondent_id),
            )
            conn.execute(
                "DELETE FROM document_series_v2 WHERE deployment_id = ? AND id = ?",
                (self.deployment_id, series_id),
            )
            conn.execute(
                "INSERT INTO document_series_deletion_receipts VALUES (?, ?, ?)",
                (self.deployment_id, series_id, revision),
            )

    def get_guided_setup(self, request_id: str) -> GuidedSeriesSetupResult | None:
        self._guard_deleted_setup(request_id)
        rejection = self._guided_setup_rejection(request_id)
        if rejection:
            raise GuidedSetupRejected(rejection["message"], rejection["status_code"])
        row = (
            self.connect()
            .execute(
                """SELECT result_json FROM guided_series_setup_requests
               WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            )
            .fetchone()
        )
        return GuidedSeriesSetupResult.model_validate_json(row["result_json"]) if row else None

    def find_guided_setup(self, setup: GuidedSeriesSetup) -> GuidedSeriesSetupResult | None:
        self._guard_deleted_setup(setup.request_id)
        rejection = self._guided_setup_rejection(setup.request_id)
        if rejection:
            if GuidedSeriesSetup.model_validate_json(rejection["request_json"]) != setup:
                raise ValueError("request_id was already used for a different setup")
            raise GuidedSetupRejected(rejection["message"], rejection["status_code"])
        row = (
            self.connect()
            .execute(
                """SELECT request_json, result_json FROM guided_series_setup_requests
               WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, setup.request_id),
            )
            .fetchone()
        )
        if row is None:
            return None
        if GuidedSeriesSetup.model_validate_json(row["request_json"]) != setup:
            raise ValueError("request_id was already used for a different setup")
        return GuidedSeriesSetupResult.model_validate_json(row["result_json"])

    def _guided_setup_rejection(self, request_id: str) -> sqlite3.Row | None:
        return (
            self.connect()
            .execute(
                """SELECT request_json, message, status_code FROM guided_series_setup_rejections
               WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            )
            .fetchone()
        )

    def reject_guided_setup(
        self, setup: GuidedSeriesSetup, message: str, status_code: int
    ) -> GuidedSeriesSetupResult | None:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = self.find_guided_setup(setup)
            if existing is not None:
                return existing
            conn.execute(
                """INSERT INTO guided_series_setup_rejections
                   (deployment_id, request_id, request_json, message, status_code)
                   VALUES (?, ?, ?, ?, ?)""",
                (
                    self.deployment_id,
                    setup.request_id,
                    setup.model_dump_json(),
                    message,
                    status_code,
                ),
            )
        return None

    def _guard_deleted_setup(self, request_id: str) -> None:
        if (
            self.connect()
            .execute(
                """SELECT 1 FROM guided_series_setup_cancellations
               WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            )
            .fetchone()
        ):
            raise ValueError("This setup request was canceled. Start a new setup.")
        if (
            self.connect()
            .execute(
                """SELECT 1 FROM guided_series_setup_tombstones
               WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            )
            .fetchone()
        ):
            raise ValueError(
                "This setup request belongs to a deleted series. "
                "Start a new setup to create a new series."
            )

    def cancel_guided_setup(self, request_id: str) -> None:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute(
                """SELECT 1 FROM guided_series_setup_requests
                   WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            ).fetchone():
                raise ValueError("This setup was already saved. Check its result instead.")
            if self._guided_setup_rejection(request_id):
                raise ValueError("This setup was rejected. Check its result instead.")
            if conn.execute(
                """SELECT 1 FROM guided_series_setup_tombstones
                   WHERE deployment_id = ? AND request_id = ?""",
                (self.deployment_id, request_id),
            ).fetchone():
                raise ValueError("This setup belongs to a deleted series.")
            conn.execute(
                """INSERT OR IGNORE INTO guided_series_setup_cancellations
                   (deployment_id, request_id) VALUES (?, ?)""",
                (self.deployment_id, request_id),
            )

    def create_guided_setup(self, setup: GuidedSeriesSetup) -> GuidedSeriesSetupResult:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = self.find_guided_setup(setup)
            if existing is not None:
                return existing
            if setup.signal_id is not None:
                candidate = conn.execute(
                    """SELECT 1 FROM external_document_candidates
                       WHERE deployment_id = ? AND id = ? AND active = 1
                         AND kind = 'accountStatementCandidate'""",
                    (self.deployment_id, setup.signal_id),
                ).fetchone()
                source = self.get_source(setup.series.source_correspondent_id)
                try:
                    relationship = self.get_external_relationship(setup.signal_id)
                except KeyError:
                    relationship = None
                if (
                    candidate is None
                    or source is None
                    or source.lifecycle != "active"
                    or source.disposition
                    in {"no_series_expected", "historical_only", "ignored_retired"}
                    or relationship is None
                    or relationship.resolution != "linked"
                    or relationship.source_correspondent_id != setup.series.source_correspondent_id
                ):
                    raise ValueError("Tyrion account is no longer available for series setup")
            policy = setup.expectation
            if (
                policy
                and policy.cadence
                and policy.cadence.frequency in {"quarterly", "semi_annual", "annual"}
                and not getattr(policy.cadence, "anchor", None)
            ):
                raise ValueError(
                    "guided quarterly, semi-annual, and annual schedules require a confirmed first due month"
                )
            series = self.create_series(setup.series)
            if setup.signal_id is not None:
                now = _now()
                conn.execute(
                    """INSERT INTO external_signal_series_links
                       (deployment_id, signal_id, series_id, created_at) VALUES (?, ?, ?, ?)""",
                    (self.deployment_id, setup.signal_id, series.id, now),
                )
                conn.execute(
                    """UPDATE external_signal_relationships SET updated_at = ?
                       WHERE deployment_id = ? AND signal_id = ?""",
                    (now, self.deployment_id, setup.signal_id),
                )
            expectation = None
            if setup.expectation is not None:
                policy = DocumentExpectationCreate(
                    **setup.expectation.model_dump(),
                    source_correspondent_id=series.source_correspondent_id,
                    series_id=series.id,
                    kind=series.kind,
                )
                expectation = self.create_expectation(policy)
            if setup.disposition is not None:
                self.update_source(
                    series.source_correspondent_id,
                    DocumentSourceUpdate(disposition=setup.disposition),
                )
            series = self.get_series(series.id)
            assert series is not None
            result = GuidedSeriesSetupResult(series=series, expectation=expectation)
            conn.execute(
                """INSERT INTO guided_series_setup_requests
                   (deployment_id, request_id, request_json, result_json) VALUES (?, ?, ?, ?)""",
                (
                    self.deployment_id,
                    setup.request_id,
                    setup.model_dump_json(),
                    result.model_dump_json(),
                ),
            )
        return result

    def get_expectation(self, expectation_id: str) -> DocumentExpectation | None:
        row = (
            self.connect()
            .execute(
                "SELECT * FROM source_expectations WHERE deployment_id = ? AND id = ?",
                (self.deployment_id, expectation_id),
            )
            .fetchone()
        )
        return self._expectation(row) if row else None

    def list_expectations(self, correspondent_id: int | None = None) -> list[DocumentExpectation]:
        sql = "SELECT * FROM source_expectations WHERE deployment_id = ?"
        params: list[Any] = [self.deployment_id]
        if correspondent_id is not None:
            sql += " AND source_correspondent_id = ?"
            params.append(correspondent_id)
        sql += " ORDER BY created_at, id"
        return [self._expectation(row) for row in self.connect().execute(sql, params).fetchall()]

    def update_expectation(
        self,
        expectation_id: str,
        update: DocumentExpectationUpdate,
        *,
        expected_updated_at: datetime | None = None,
        annual_reset_revision: str | None = None,
    ) -> DocumentExpectation:
        current = self.get_expectation(expectation_id)
        if current is None:
            raise KeyError("document_expectation_not_found")
        data = {name: getattr(current, name) for name in DocumentExpectationPolicy.model_fields}
        data.update(update.model_dump(exclude_unset=True))
        if (
            "acquisition_source_id" in update.model_fields_set
            and "acquisition" not in update.model_fields_set
        ):
            data["acquisition"] = None
            self._copy_legacy_acquisition(data)
        validated = DocumentExpectationPolicy.model_validate(data)
        previous = DocumentExpectationPolicy.model_validate(
            {name: getattr(current, name) for name in DocumentExpectationPolicy.model_fields}
        ).model_dump()
        updated = validated.model_dump()
        queue_only = False
        if previous.get("title_convention") and updated.get("title_convention"):
            previous_queue = previous["title_convention"].pop("queue_enabled")
            updated_queue = updated["title_convention"].pop("queue_enabled")
            queue_only = previous_queue != updated_queue and previous == updated
        series = self.get_series(current.series_id or "")
        if series is None:
            raise KeyError("document_series_not_found")
        if series.source_correspondent_id != current.source_correspondent_id:
            raise ValueError("series belongs to a different document source")
        if series.kind != current.kind:
            raise ValueError("expectation kind must match its reviewed series")
        if (
            validated.acquisition_source_id
            and validated.acquisition_source_id != current.acquisition_source_id
            and validated.acquisition is None
            and not self._acquisition_source_exists(validated.acquisition_source_id)
        ):
            raise KeyError("acquisition_source_not_found")
        with self.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            if self.get_expectation(expectation_id) != current:
                raise ValueError("The schedule changed. Refresh and try again.")
            if expected_updated_at is not None and current.updated_at != expected_updated_at:
                raise ValueError("The schedule changed. Refresh and try again.")
            old_cadence, new_cadence = current.cadence, validated.cadence
            old_start = bool(
                old_cadence
                and old_cadence.frequency == "annual"
                and old_cadence.annual_period_timing == "start"
            )
            new_start = bool(
                new_cadence
                and new_cadence.frequency == "annual"
                and new_cadence.annual_period_timing == "start"
            )
            changes_annual_periods = old_start != new_start or (
                old_start and new_start and old_cadence.anchor != new_cadence.anchor
            )
            annual_preview = (
                self._annual_period_reset_preview_locked(current.series_id)
                if changes_annual_periods
                else None
            )
            has_annual_history = annual_preview and any(
                annual_preview[key]
                for key in (
                    "schedule_assignments",
                    "legacy_assignments",
                    "dismissed_suggestions",
                    "period_selections",
                )
            )
            if has_annual_history and annual_reset_revision is None:
                raise ValueError(
                    "Existing period assignments or dismissed suggestions must be reviewed before "
                    "changing annual period timing. This change cannot safely reinterpret them."
                )
            changes_periods = (
                validated.expectation_mode != current.expectation_mode
                or validated.cadence != current.cadence
                or validated.calendar_rule != current.calendar_rule
            )
            if (
                changes_periods
                and conn.execute(
                    """SELECT 1 FROM coverage_recognition_pending p
                   JOIN coverage_occurrences o ON o.id = p.occurrence_id
                   WHERE o.expectation_id = ? LIMIT 1""",
                    (expectation_id,),
                ).fetchone()
            ):
                raise ValueError(
                    "Resolve the pending recognition review before changing the schedule periods."
                )
            if annual_preview and annual_preview["blocked"]:
                raise ValueError(
                    "Resolve skipped periods, grace extensions, pending recognition, or standalone "
                    "attachments before changing annual period timing."
                )
            if annual_reset_revision is not None:
                if not changes_annual_periods:
                    raise ValueError(
                        "The annual period timing has not changed. Refresh and try again."
                    )
                preview = annual_preview
                assert preview is not None
                if preview["revision"] != annual_reset_revision:
                    raise ValueError(
                        "Period history changed. Review the updated counts before saving."
                    )
                if preview["blocked"]:
                    raise ValueError(
                        "Resolve skipped periods, grace extensions, pending recognition, or standalone "
                        "attachments before changing annual period timing."
                    )
                now = _now()
                matches = conn.execute(
                    "SELECT * FROM coverage_schedule_documents WHERE expectation_id = ?",
                    (expectation_id,),
                ).fetchall()
                for match in matches:
                    self._unmatch_schedule_document_locked(match, now)
                for match in conn.execute(
                    "SELECT * FROM coverage_schedule_matches WHERE expectation_id = ?",
                    (expectation_id,),
                ).fetchall():
                    self._unmatch_schedule_document_locked(match, now)
                conn.execute(
                    "DELETE FROM coverage_period_primaries WHERE deployment_id = ? AND expectation_id = ?",
                    (self.deployment_id, expectation_id),
                )
                conn.execute(
                    "UPDATE document_series_members_v2 SET period_key = NULL WHERE series_id = ?",
                    (current.series_id,),
                )
                conn.execute(
                    "DELETE FROM document_series_period_suggestion_dismissals WHERE series_id = ?",
                    (current.series_id,),
                )
            updated_at = _now()
            schedule = validated.model_dump(mode="json")
            schedule["created_at"] = current.created_at.isoformat()
            schedule["updated_at"] = updated_at
            conn.execute(
                """UPDATE document_series_v2 SET schedule_json = ?, updated_at = ?
                   WHERE deployment_id = ? AND id = ?""",
                (
                    json.dumps(schedule),
                    updated_at,
                    self.deployment_id,
                    current.series_id,
                ),
            )
            if queue_only:
                conn.execute(
                    """UPDATE source_title_exceptions SET expectation_updated_at = ?
                       WHERE deployment_id = ? AND expectation_id = ?
                       AND expectation_updated_at = ?""",
                    (
                        updated_at,
                        self.deployment_id,
                        expectation_id,
                        current.updated_at.isoformat(),
                    ),
                )
        result = self.get_expectation(expectation_id)
        assert result is not None
        return result

    def annual_period_reset_preview(self, series_id: str) -> dict:
        conn = self.connect()
        with _attachment_transaction(conn):
            return self._annual_period_reset_preview_locked(series_id)

    def _annual_period_reset_preview_locked(self, series_id: str) -> dict:
        series = self.get_series(series_id)
        if series is None:
            raise KeyError("document_series_not_found")
        conn = self.connect()
        queries = {
            "legacy_assignments": (
                "document_series_members_v2",
                "series_id = ? AND period_key IS NOT NULL",
            ),
            "schedule_assignments": ("coverage_schedule_documents", "expectation_id = ?"),
            "matches": ("coverage_schedule_matches", "expectation_id = ?"),
            "confirmations": ("coverage_human_confirmations", "expectation_id = ?"),
            "primaries": ("coverage_period_primaries", "expectation_id = ?"),
            "dismissed_suggestions": (
                "document_series_period_suggestion_dismissals",
                "series_id = ?",
            ),
            "recognition_pending": (
                "coverage_recognition_pending",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
            ),
            "skips": (
                "coverage_occurrence_skips",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
            ),
            "overrides": (
                "coverage_occurrence_overrides",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
            ),
            "attachments": (
                "standalone_occurrence_attachments",
                "occurrence_id IN (SELECT id FROM coverage_occurrences WHERE expectation_id = ?)",
            ),
        }
        snapshot = {
            key: sorted(
                (
                    dict(row)
                    for row in conn.execute(f'SELECT * FROM "{table}" WHERE {where}', (series_id,))
                ),
                key=lambda row: json.dumps(row, sort_keys=True, default=str),
            )
            for key, (table, where) in queries.items()
        }
        return {
            "revision": stable_digest(
                {
                    "series_id": series_id,
                    "schedule_updated_at": series.schedule_updated_at,
                    "rows": snapshot,
                }
            ),
            "schedule_assignments": len(
                {
                    (row["period_key"], row["document_id"])
                    for row in snapshot["schedule_assignments"] + snapshot["matches"]
                }
            ),
            "legacy_assignments": len(snapshot["legacy_assignments"]),
            "dismissed_suggestions": len(snapshot["dismissed_suggestions"]),
            "period_selections": len(snapshot["primaries"]),
            "blocked": any(
                snapshot[key]
                for key in ("recognition_pending", "skips", "overrides", "attachments")
            ),
        }

    def _acquisition_source_exists(self, source_id: str) -> bool:
        conn = self.connect()
        table = conn.execute(
            """SELECT 1 FROM sqlite_master
               WHERE type = 'table' AND name = 'acquisition_sources'"""
        ).fetchone()
        if table is None:
            return False
        return (
            conn.execute(
                """SELECT 1 FROM acquisition_sources
                   WHERE deployment_id = ? AND id = ?""",
                (self.deployment_id, source_id),
            ).fetchone()
            is not None
        )

    def _copy_legacy_acquisition(self, schedule: dict[str, Any]) -> None:
        source_id = schedule.get("acquisition_source_id")
        if not source_id or schedule.get("acquisition") is not None:
            return
        row = (
            self.connect()
            .execute(
                """SELECT channel, delivery_mode, instructions, portal_url
               FROM acquisition_sources WHERE deployment_id = ? AND id = ?""",
                (self.deployment_id, source_id),
            )
            .fetchone()
        )
        if row is not None:
            schedule["acquisition"] = dict(row)

    def expectation_is_coverage_eligible(self, expectation_id: str) -> bool:
        expectation = self.get_expectation(expectation_id)
        if expectation is None:
            raise KeyError("document_expectation_not_found")
        source = self.get_source(expectation.source_correspondent_id)
        assert source is not None
        if (
            source.lifecycle != "active"
            or bool(
                self.connect()
                .execute(
                    """SELECT 1 FROM series_schedule_migration_review
                   WHERE deployment_id = ? AND expectation_id = ?""",
                    (self.deployment_id, expectation_id),
                )
                .fetchone()
            )
            or not (
                source.disposition == "expectations_configured"
                or (
                    source.disposition == "waiting_for_history"
                    and source.waiting_monitoring_enabled
                )
            )
            or expectation.status != "confirmed"
            or expectation.monitoring_mode == "none"
        ):
            return False
        if expectation.expectation_mode in {"recurring", "periodic"}:
            return expectation.cadence is not None
        if expectation.expectation_mode == "one_off":
            return (
                expectation.monitoring_mode == "deadline"
                and expectation.calendar_rule is not None
                and expectation.calendar_rule.rule_type == "one_off"
                and expectation.calendar_rule.occurrence_status in {"pending", "overdue"}
            )
        return False

    def set_external_relationship(
        self, signal_id: str, update: ExternalSignalRelationshipUpdate
    ) -> ExternalSignalRelationship:
        conn = self.connect()
        if update.source_correspondent_id is not None:
            if self.get_source(update.source_correspondent_id) is None:
                raise KeyError("document_source_not_found")
        for series_id in update.series_ids:
            series = self.get_series(series_id)
            if series is None:
                raise KeyError("document_series_not_found")
            if series.source_correspondent_id != update.source_correspondent_id:
                raise ValueError("all series links must belong to the selected source")
        now = _now()
        with conn:
            conn.execute(
                """INSERT INTO external_signal_relationships (
                       deployment_id, signal_id, source_correspondent_id, resolution,
                       safe_label, revisit_date, updated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (deployment_id, signal_id) DO UPDATE SET
                       source_correspondent_id = excluded.source_correspondent_id,
                       resolution = excluded.resolution,
                       safe_label = excluded.safe_label,
                       revisit_date = excluded.revisit_date,
                       updated_at = excluded.updated_at""",
                (
                    self.deployment_id,
                    signal_id,
                    update.source_correspondent_id,
                    update.resolution,
                    update.safe_label,
                    update.revisit_date.isoformat() if update.revisit_date else None,
                    now,
                ),
            )
            conn.execute(
                """DELETE FROM external_signal_series_links
                   WHERE deployment_id = ? AND signal_id = ?""",
                (self.deployment_id, signal_id),
            )
            conn.executemany(
                """INSERT INTO external_signal_series_links (
                       deployment_id, signal_id, series_id, created_at
                   ) VALUES (?, ?, ?, ?)""",
                [
                    (self.deployment_id, signal_id, series_id, now)
                    for series_id in update.series_ids
                ],
            )
        if update.source_correspondent_id is not None:
            self.reopen_source(
                update.source_correspondent_id,
                SourceReopenRequest(
                    reason="external_relationship_proposed",
                    detail=f"External signal {signal_id} relationship changed",
                ),
            )
        return self.get_external_relationship(signal_id)

    def get_external_relationship(self, signal_id: str) -> ExternalSignalRelationship:
        conn = self.connect()
        row = conn.execute(
            """SELECT * FROM external_signal_relationships
               WHERE deployment_id = ? AND signal_id = ?""",
            (self.deployment_id, signal_id),
        ).fetchone()
        if row is None:
            raise KeyError("external_signal_relationship_not_found")
        series_links = conn.execute(
            """SELECT series_id FROM external_signal_series_links
               WHERE deployment_id = ? AND signal_id = ?
               ORDER BY created_at, series_id""",
            (self.deployment_id, signal_id),
        ).fetchall()
        return ExternalSignalRelationship(
            signal_id=signal_id,
            source_correspondent_id=row["source_correspondent_id"],
            series_ids=[item["series_id"] for item in series_links],
            resolution=row["resolution"],
            safe_label=row["safe_label"],
            revisit_date=row["revisit_date"],
            updated_at=row["updated_at"],
        )

    def list_linked_external_signal_ids(self, correspondent_id: int) -> set[str]:
        rows = (
            self.connect()
            .execute(
                """SELECT signal_id FROM external_signal_relationships
               WHERE deployment_id = ? AND source_correspondent_id = ?
                 AND resolution = 'linked'""",
                (self.deployment_id, correspondent_id),
            )
            .fetchall()
        )
        return {row["signal_id"] for row in rows}

    def evaluate_coverage(
        self,
        as_of: date,
        horizon_start: date | None = None,
        *,
        series_id: str | None = None,
        horizon_end: date | None = None,
    ) -> list[CoverageOccurrence]:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            return self._evaluate_coverage(
                as_of, horizon_start, series_id=series_id, horizon_end=horizon_end
            )

    def _evaluate_coverage(
        self,
        as_of: date,
        horizon_start: date | None = None,
        *,
        series_id: str | None = None,
        horizon_end: date | None = None,
    ) -> list[CoverageOccurrence]:
        return self._evaluate_coverage_locked(
            as_of, horizon_start, series_id=series_id, horizon_end=horizon_end
        )

    def _evaluate_coverage_locked(
        self,
        as_of: date,
        horizon_start: date | None = None,
        *,
        series_id: str | None = None,
        horizon_end: date | None = None,
    ) -> list[CoverageOccurrence]:
        horizon_start = horizon_start or date(as_of.year - 1, as_of.month, 1)
        results: list[CoverageOccurrence] = []
        for expectation in self.list_expectations():
            if series_id is not None and expectation.series_id != series_id:
                continue
            source = self.get_source(expectation.source_correspondent_id)
            assert source is not None
            periods = self._periods(expectation, horizon_start, horizon_end or as_of)
            if not periods:
                continue
            eligible = self.expectation_is_coverage_eligible(expectation.id)
            if expectation.series_id is None:
                raise ValueError("Coverage schedule has no series")
            series = self.get_series(expectation.series_id)
            assert series is not None
            for period_key, due_start, due_end in periods:
                fulfilled = self._schedule_fulfillment(expectation.id, period_key)
                occurrence_id = self._occurrence_id(expectation.id, period_key)
                pending = self._pending_match(occurrence_id)
                grace_extended_until = self._grace_extended_until(occurrence_id)
                effective_due_end = max(
                    due_end + timedelta(days=expectation.grace_period_days),
                    grace_extended_until or due_end,
                )
                if not eligible:
                    state = "unmonitored"
                elif expectation.calendar_rule and expectation.calendar_rule.rule_type == "one_off":
                    status = expectation.calendar_rule.occurrence_status
                    if status == "cancelled":
                        state = "cancelled"
                    elif fulfilled:
                        document_date = (
                            date.fromisoformat(fulfilled["document_date"])
                            if fulfilled["document_date"]
                            else None
                        )
                        state = (
                            "fulfilled_late"
                            if document_date and document_date > due_end
                            else "fulfilled"
                        )
                    elif status == "fulfilled":
                        state = "fulfilled"
                    elif pending:
                        state = "unverified"
                    elif self._occurrence_is_skipped(occurrence_id):
                        state = "skipped"
                    elif as_of > effective_due_end:
                        state = "missing"
                    elif as_of >= due_start:
                        state = "due_soon"
                    else:
                        state = "upcoming"
                elif fulfilled:
                    document_date = (
                        date.fromisoformat(fulfilled["document_date"])
                        if fulfilled["document_date"]
                        else None
                    )
                    state = (
                        "fulfilled_late"
                        if document_date and document_date > due_end
                        else "fulfilled"
                    )
                elif pending:
                    state = "unverified"
                elif self._occurrence_is_skipped(occurrence_id):
                    state = "skipped"
                elif as_of > effective_due_end:
                    state = "missing"
                elif as_of >= due_start:
                    state = "due_soon"
                else:
                    state = "upcoming"
                occurrence = self._upsert_occurrence(
                    expectation,
                    source.current_name,
                    period_key,
                    due_start,
                    due_end,
                    state,
                    fulfilled,
                    grace_extended_until,
                    series_name=series.name,
                )
                results.append(occurrence)
        return sorted(results, key=lambda item: (item.due_end, item.series_name, item.id))

    def _schedule_fulfillment(self, expectation_id: str, period_key: str) -> sqlite3.Row | None:
        return (
            self.connect()
            .execute(
                """SELECT m.document_id, m.document_date, h.document_id IS NOT NULL AS confirmed_by_user,
                          COALESCE(h.review_required, 0) AS confirmation_review_required
                   FROM coverage_schedule_matches m
                   LEFT JOIN coverage_human_confirmations h
                     ON h.expectation_id = m.expectation_id AND h.period_key = m.period_key
                   WHERE m.expectation_id = ? AND m.period_key = ?""",
                (expectation_id, period_key),
            )
            .fetchone()
        )

    def _member_periods(
        self, series_id: str | None, expectation_id: str | None = None
    ) -> dict[str, sqlite3.Row]:
        if series_id is None:
            return {}
        if expectation_id is None:
            rows = (
                self.connect()
                .execute(
                    """SELECT * FROM document_series_members_v2
                   WHERE series_id = ? AND period_key IS NOT NULL ORDER BY document_id""",
                    (series_id,),
                )
                .fetchall()
            )
            return {row["period_key"]: row for row in rows}
        rows = (
            self.connect()
            .execute(
                """SELECT members.*,
                          COALESCE(primaries.document_id, occurrences.fulfilled_document_id)
                            AS recorded_primary
                   FROM document_series_members_v2 members
                   LEFT JOIN coverage_occurrences occurrences
                     ON occurrences.deployment_id = ?
                     AND occurrences.expectation_id = ?
                     AND occurrences.period_key = members.period_key
                   LEFT JOIN coverage_period_primaries primaries
                     ON primaries.deployment_id = ?
                     AND primaries.expectation_id = ?
                     AND primaries.period_key = members.period_key
                   WHERE members.series_id = ? AND members.period_key IS NOT NULL
                   ORDER BY members.document_id""",
                (self.deployment_id, expectation_id, self.deployment_id, expectation_id, series_id),
            )
            .fetchall()
        )
        grouped: dict[str, list[sqlite3.Row]] = {}
        for row in rows:
            grouped.setdefault(row["period_key"], []).append(row)
        result = {}
        for period, members in grouped.items():
            primary = next(
                (
                    member
                    for member in members
                    if member["document_id"] == member["recorded_primary"]
                ),
                None,
            )
            if primary is not None:
                result[period] = primary
            elif len(members) == 1 and members[0]["recorded_primary"] is None:
                result[period] = members[0]
        return result

    def series_period_documents(self, series_id: str, expectation_id: str) -> dict[str, list[int]]:
        rows = (
            self.connect()
            .execute(
                """SELECT d.period_key, d.document_id FROM coverage_schedule_documents d
                   JOIN source_expectations e ON e.id = d.expectation_id
                   WHERE e.deployment_id = ? AND e.series_id = ? AND e.id = ?
                   ORDER BY d.period_key, d.document_id""",
                (self.deployment_id, series_id, expectation_id),
            )
            .fetchall()
        )
        result: dict[str, list[int]] = {}
        for row in rows:
            result.setdefault(row["period_key"], []).append(row["document_id"])
        return result

    @staticmethod
    def _periods(
        expectation: DocumentExpectation, start: date, end: date
    ) -> list[tuple[str, date, date]]:
        rule = expectation.calendar_rule
        if rule and rule.rule_type == "one_off":
            assert rule.occurrence_id and rule.due_start and rule.due_end
            return [(rule.occurrence_id, rule.due_start, rule.due_end)]
        if rule and rule.rule_type in {"annual_month", "tax_year"}:
            assert rule.expected_month is not None
            periods = []
            for year in range(start.year, end.year + 1):
                month = rule.expected_month
                due_start = date(year, month, 1)
                due_end = date(year, month, monthrange(year, month)[1])
                cadence = expectation.cadence
                if cadence and cadence.start_date and due_start < cadence.start_date:
                    continue
                if cadence and cadence.end_date and due_start > cadence.end_date:
                    continue
                periods.append((str(year + (rule.tax_year_offset or 0)), due_start, due_end))
            return periods
        cadence = expectation.cadence
        if cadence is None:
            return []
        periods = []
        if cadence.frequency == "biweekly":
            assert cadence.start_date is not None
            days_from_anchor = (start - cadence.start_date).days
            step_count = max(0, days_from_anchor // 14)
            due_date = cadence.start_date + timedelta(days=step_count * 14)
            while due_date <= end:
                due_start = due_date + timedelta(days=cadence.availability_delay_days)
                due_end = due_start + timedelta(days=cadence.grace_period_days)
                if cadence.end_date and due_start > cadence.end_date:
                    break
                if due_end >= start:
                    periods.append(
                        (
                            due_date.isoformat(),
                            due_start,
                            due_end,
                        )
                    )
                due_date += timedelta(days=14)
            return periods
        if cadence.frequency == "semi_monthly":
            assert cadence.expected_days is not None
            cursor = date(start.year, start.month, 1)
            while cursor <= end:
                last_day = monthrange(cursor.year, cursor.month)[1]
                seen_due_dates: set[date] = set()
                for expected_day in sorted(cadence.expected_days):
                    due_date = date(cursor.year, cursor.month, min(expected_day, last_day))
                    if due_date in seen_due_dates:
                        continue
                    seen_due_dates.add(due_date)
                    due_start = due_date + timedelta(days=cadence.availability_delay_days)
                    if cadence.start_date and due_start < cadence.start_date:
                        continue
                    if cadence.end_date and due_start > cadence.end_date:
                        continue
                    periods.append(
                        (
                            due_date.isoformat(),
                            due_start,
                            due_start + timedelta(days=cadence.grace_period_days),
                        )
                    )
                month_index = cursor.year * 12 + cursor.month
                cursor = date(month_index // 12, month_index % 12 + 1, 1)
            return periods
        step = {"monthly": 1, "quarterly": 3, "semi_annual": 6, "annual": 12}[cadence.frequency]
        if cadence.anchor and not (rule and rule.rule_type == "quarter"):
            start_month_index = start.year * 12 + start.month - 1
            anchor_month_index = cadence.anchor.month - 1
            steps_from_anchor = max(
                0,
                (start_month_index - anchor_month_index + step - 1) // step,
            )
            first_month_index = anchor_month_index + steps_from_anchor * step
            cursor = date(first_month_index // 12, first_month_index % 12 + 1, 1)
        else:
            cursor = date(start.year, start.month, 1)
        while cursor <= end:
            day = min(
                cadence.expected_day or monthrange(cursor.year, cursor.month)[1],
                monthrange(cursor.year, cursor.month)[1],
            )
            due_start = date(cursor.year, cursor.month, day) + timedelta(
                days=cadence.availability_delay_days
            )
            due_end = due_start + timedelta(days=cadence.grace_period_days)
            if cadence.start_date and due_start < cadence.start_date:
                month_index = cursor.year * 12 + cursor.month - 1 + step
                cursor = date(month_index // 12, month_index % 12 + 1, 1)
                continue
            if cadence.end_date and due_start > cadence.end_date:
                break
            if cadence.frequency == "monthly":
                period_key = f"{cursor.year:04d}-{cursor.month:02d}"
            elif cadence.frequency == "quarterly":
                period_key = f"{cursor.year:04d}-Q{((cursor.month - 1) // 3) + 1}"
            elif cadence.frequency == "semi_annual":
                period_key = f"{cursor.year:04d}-H{1 if cursor.month <= 6 else 2}"
            else:
                # Legacy annual periods follow the calendar year except in December.
                follows_year = (
                    cadence.annual_period_timing != "start"
                    and (cadence.anchor and not (rule and rule.rule_type == "quarter"))
                    and cursor.month != 12
                )
                period_key = f"{cursor.year - int(bool(follows_year)):04d}"
            periods.append((period_key, due_start, due_end))
            month_index = cursor.year * 12 + cursor.month - 1 + step
            cursor = date(month_index // 12, month_index % 12 + 1, 1)
        return periods

    def record_series_member_period(
        self,
        series_id: str,
        document_id: int,
        document_date: date,
        period_key: str,
        *,
        replace_existing: bool = False,
    ) -> None:
        series = self.get_series(series_id)
        if series is None:
            raise KeyError("document_series_not_found")
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            if conn.execute(
                "SELECT 1 FROM source_expectations WHERE deployment_id = ? AND series_id = ? LIMIT 1",
                (self.deployment_id, series_id),
            ).fetchone():
                raise CoverageAssignmentConflict(
                    "schedule_confirmation_required",
                    "Confirm the period separately for each schedule in Document Coverage.",
                )
            member = conn.execute(
                """SELECT period_key FROM document_series_members_v2
                   WHERE series_id = ? AND document_id = ?""",
                (series_id, document_id),
            ).fetchone()
            if member is None:
                raise CoverageAssignmentConflict(
                    "series_membership_required",
                    "Confirm this document's series membership before assigning its period.",
                )
            if member["period_key"] == period_key:
                return
            if member["period_key"] is not None and not replace_existing:
                raise CoverageAssignmentConflict(
                    "series_period_conflict",
                    "This document already has a confirmed period assignment.",
                )
            competing = conn.execute(
                """SELECT document_id FROM document_series_members_v2
                   WHERE series_id = ? AND period_key = ? AND document_id != ?""",
                (series_id, period_key, document_id),
            ).fetchall()
            if competing and not replace_existing:
                raise CoverageAssignmentConflict(
                    "series_period_conflict",
                    "This period already has a confirmed document assignment.",
                )
            if replace_existing:
                conn.execute(
                    """UPDATE document_series_members_v2 SET period_key = NULL
                       WHERE series_id = ? AND period_key = ? AND document_id != ?""",
                    (series_id, period_key, document_id),
                )
            conn.execute(
                """UPDATE document_series_members_v2
                   SET document_date = ?, period_key = ?
                   WHERE series_id = ? AND document_id = ?""",
                (document_date.isoformat(), period_key, series_id, document_id),
            )

    def get_occurrence_detail(self, occurrence_id: str) -> CoverageOccurrenceDetail:
        row = self._occurrence_row(occurrence_id)
        expectation = self.get_expectation(row["expectation_id"])
        if expectation is None:
            raise KeyError("document_expectation_not_found")
        occurrence = self._coverage_occurrence(row, expectation)
        series = self.get_series(expectation.series_id) if expectation.series_id else None
        confirmation = self.confirmation_evidence(occurrence_id)
        return CoverageOccurrenceDetail(
            occurrence=occurrence,
            expectation=expectation,
            series=series,
            recent_document_ids=(
                list(reversed(series.document_ids[-5:]))
                if series
                else [occurrence.fulfilled_document_id]
                if occurrence.fulfilled_document_id
                else []
            ),
            pending_match=self._pending_match(occurrence_id),
            human_confirmation=(
                CoverageHumanConfirmation(
                    document_id=confirmation["document_id"],
                    covered_start=confirmation["covered_start"],
                    covered_end=confirmation["covered_end"],
                    evidence=json.loads(confirmation["evidence_json"]),
                    review_required=bool(confirmation["review_required"]),
                    updated_at=confirmation["updated_at"],
                )
                if confirmation
                else None
            ),
        )

    def _pending_match(self, occurrence_id: str) -> CoveragePendingMatch | None:
        row = (
            self.connect()
            .execute(
                "SELECT * FROM coverage_recognition_pending WHERE occurrence_id = ?",
                (occurrence_id,),
            )
            .fetchone()
        )
        if row is None:
            return None
        return CoveragePendingMatch(
            document_id=row["document_id"],
            document_date=row["document_date"],
            recognition=RecognitionReview.model_validate_json(row["review_json"]),
            updated_at=row["updated_at"],
        )

    def confirmation_evidence(self, occurrence_id: str) -> dict[str, Any] | None:
        row = self._occurrence_row(occurrence_id)
        confirmation = (
            self.connect()
            .execute(
                """SELECT * FROM coverage_human_confirmations
               WHERE expectation_id = ? AND period_key = ?""",
                (row["expectation_id"], row["period_key"]),
            )
            .fetchone()
        )
        return dict(confirmation) if confirmation else None

    def observe_confirmation_evidence(
        self,
        occurrence_id: str,
        expected: dict[str, Any],
        document: dict[str, Any] | None,
        covered_dates: dict[str, Any] | None = None,
    ) -> bool:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            current = self.confirmation_evidence(occurrence_id)
            if current is None or current != expected or current["review_required"]:
                return True
            row = self._occurrence_row(occurrence_id)
            expectation = self.get_expectation(row["expectation_id"])
            if expectation is None:
                raise KeyError("document_expectation_not_found")
            match = self._schedule_fulfillment(expectation.id, row["period_key"])
            document_date = (
                date.fromisoformat(match["document_date"])
                if match and match["document_date"]
                else None
            )
            saved = json.loads(current["evidence_json"])
            latest = review_recognition(
                expectation,
                document,
                document_date,
                covered_dates=covered_dates
                if "covered_dates" in saved["review"]["evidence"]
                else None,
            )
            if latest.evidence == saved["review"]["evidence"]:
                return False
            now = _now()
            conn.execute(
                """UPDATE coverage_human_confirmations SET review_required = 1, updated_at = ?
                   WHERE expectation_id = ? AND period_key = ?""",
                (now, expectation.id, row["period_key"]),
            )
            conn.execute(
                """INSERT INTO coverage_recognition_events
                   (id, occurrence_id, document_id, event_type, decision_json, created_at)
                   VALUES (?, ?, ?, 'evidence_changed', ?, ?)""",
                (
                    uuid.uuid4().hex,
                    occurrence_id,
                    current["document_id"],
                    latest.model_dump_json(),
                    now,
                ),
            )
            return True

    def extend_occurrence_grace(self, occurrence_id: str, extend_until: date) -> CoverageOccurrence:
        row = self._occurrence_row(occurrence_id)
        current = (
            date.fromisoformat(row["grace_extended_until"]) if row["grace_extended_until"] else None
        )
        if current and extend_until < current:
            raise ValueError("grace extension cannot shorten an existing occurrence extension")
        if extend_until < date.fromisoformat(row["due_end"]):
            raise ValueError("grace extension must end on or after the occurrence due date")
        with self.connect() as conn:
            conn.execute(
                """INSERT INTO coverage_occurrence_overrides (
                       occurrence_id, grace_extended_until, updated_at
                   ) VALUES (?, ?, ?)
                   ON CONFLICT (occurrence_id) DO UPDATE SET
                       grace_extended_until = excluded.grace_extended_until,
                       updated_at = excluded.updated_at""",
                (occurrence_id, extend_until.isoformat(), _now()),
            )
        return self._recalculate_occurrence(occurrence_id, date.today())

    def set_occurrence_skipped(self, occurrence_id: str, skipped: bool) -> CoverageOccurrence:
        row = self._occurrence_row(occurrence_id)
        if skipped:
            if not self._occurrence_is_skipped(occurrence_id):
                if row["state"] != "missing":
                    raise ValueError("only missing occurrences can be skipped")
                with self.connect() as conn:
                    conn.execute(
                        """INSERT OR IGNORE INTO coverage_occurrence_skips (
                               occurrence_id, skipped_at
                           ) VALUES (?, ?)""",
                        (occurrence_id, _now()),
                    )
        else:
            with self.connect() as conn:
                conn.execute(
                    "DELETE FROM coverage_occurrence_skips WHERE occurrence_id = ?",
                    (occurrence_id,),
                )
        return self._recalculate_occurrence(occurrence_id, date.today())

    def reassign_occurrence_document(
        self,
        occurrence_id: str,
        document_id: int,
        document_date: date | None,
        *,
        as_of: date | None = None,
        replace_existing: bool = False,
        document: dict[str, Any] | None = None,
        acknowledged_conflicts: list[RecognitionConflict] | None = None,
        reviewed_recognition: RecognitionReview | None = None,
        confirm_by_user: bool = False,
        covered_start: date | None = None,
        covered_end: date | None = None,
        covered_dates: dict[str, Any] | None = None,
        move_from_period_key: str | None = None,
        require_move_confirmation: bool = False,
    ) -> CoverageOccurrence:
        if confirm_by_user and reviewed_recognition is None:
            raise ValueError("Human confirmation requires a recognition review.")
        if not confirm_by_user and (covered_start or covered_end):
            raise ValueError("Covered dates require explicit human confirmation.")
        if covered_start and covered_end and covered_start > covered_end:
            raise ValueError("Covered start must not be after covered end.")
        row = self._occurrence_row(occurrence_id)
        expectation = self.get_expectation(row["expectation_id"])
        if expectation is None:
            raise KeyError("document_expectation_not_found")
        conn = self.connect()
        with _attachment_transaction(conn):
            row = self._occurrence_row(occurrence_id)
            expectation = self.get_expectation(row["expectation_id"])
            if expectation is None:
                raise KeyError("document_expectation_not_found")
            pending = self._pending_match(occurrence_id)
            if pending is not None and pending.document_id != document_id:
                raise CoverageAssignmentConflict(
                    "recognition_pending",
                    "Discard the existing unverified proposal before reviewing another document.",
                )
            if document is not None:
                if document.get("id") != document_id:
                    raise CoverageAssignmentConflict(
                        "recognition_document_changed",
                        "Paperless returned a different document. Refresh and retry.",
                    )
                correspondent = document.get("correspondent")
                if (
                    type(correspondent) is int
                    and correspondent != expectation.source_correspondent_id
                ):
                    raise CoverageAssignmentConflict(
                        "coverage_document_not_eligible",
                        "The selected Paperless document belongs to a different source.",
                    )
            if covered_dates is not None:
                cached = conn.execute(
                    """SELECT result_json FROM covered_date_evidence
                       WHERE deployment_id = ? AND document_id = ?""",
                    (self.deployment_id, document_id),
                ).fetchone()
                current_revision = (
                    json.loads(cached["result_json"])["input_revision"] if cached else None
                )
                if current_revision != covered_dates.get("input_revision"):
                    raise CoverageAssignmentConflict(
                        "recognition_review_changed",
                        "Covered-date evidence changed. Review the document again.",
                    )
            review = review_recognition(
                expectation,
                document,
                document_date,
                covered_dates=covered_dates,
            )
            if reviewed_recognition is not None and review != reviewed_recognition:
                raise CoverageAssignmentConflict(
                    "recognition_review_changed",
                    "Recognition evidence changed. Review the document again.",
                )
            if review.conflicts != (acknowledged_conflicts or []):
                raise CoverageAssignmentConflict(
                    "recognition_review_required",
                    "Recognition conflicts changed or were not explicitly overridden. Review again.",
                )
            current = conn.execute(
                """SELECT document_id, document_date FROM coverage_schedule_matches
                   WHERE expectation_id = ? AND period_key = ?""",
                (expectation.id, row["period_key"]),
            ).fetchone()
            if (
                current is not None
                and (
                    current["document_id"] != document_id
                    or current["document_date"]
                    != (document_date.isoformat() if document_date else None)
                )
                and not replace_existing
            ):
                raise CoverageAssignmentConflict(
                    "coverage_occurrence_fulfilled",
                    "This occurrence already has a confirmed document; resolve it before replacing it.",
                )
            if expectation.series_id is not None:
                member = conn.execute(
                    """SELECT 1 FROM document_series_members_v2
                       WHERE series_id = ? AND document_id = ?""",
                    (expectation.series_id, document_id),
                ).fetchone()
                other_membership = conn.execute(
                    """SELECT 1 FROM document_series_members_v2 members
                       JOIN document_series_v2 series ON series.id = members.series_id
                       WHERE series.deployment_id = ? AND members.document_id = ?
                         AND members.series_id != ? LIMIT 1""",
                    (self.deployment_id, document_id, expectation.series_id),
                ).fetchone()
                if other_membership:
                    raise CoverageAssignmentConflict(
                        "series_membership_conflict",
                        "This document belongs to another series; resolve membership separately.",
                    )
                if member is None:
                    raise CoverageAssignmentConflict(
                        "series_membership_required",
                        "Confirm this document's series membership before matching a period.",
                    )
            elsewhere = conn.execute(
                """SELECT d.*, m.document_id IS NOT NULL AS is_primary
                   FROM coverage_schedule_documents d
                   LEFT JOIN coverage_schedule_matches m
                     ON m.expectation_id = d.expectation_id AND m.period_key = d.period_key
                     AND m.document_id = d.document_id
                   WHERE d.expectation_id = ? AND d.document_id = ? AND d.period_key != ?""",
                (expectation.id, document_id, row["period_key"]),
            ).fetchone()
            if move_from_period_key is not None and (
                not elsewhere or elsewhere["period_key"] != move_from_period_key
            ):
                raise CoverageAssignmentConflict(
                    "series_period_conflict",
                    "The document's previous period changed; refresh and review it again.",
                )
            if elsewhere and require_move_confirmation and move_from_period_key is None:
                raise CoverageAssignmentConflict(
                    "series_period_conflict",
                    f"This document is already assigned to {elsewhere['period_key']} "
                    "in this schedule. Refresh and confirm the move.",
                )
            if (
                elsewhere
                and move_from_period_key is None
                and (elsewhere["is_primary"] or elsewhere["evidence_json"] is not None)
            ):
                raise CoverageAssignmentConflict(
                    "series_period_conflict",
                    f"This document is already confirmed for {elsewhere['period_key']} "
                    "in this schedule. Refresh and explicitly confirm the move.",
                )
            now = _now()
            evidence = {
                "rule": expectation.fulfillment_rule.model_dump(mode="json"),
                "review": review.model_dump(mode="json"),
                "acknowledged_conflicts": [
                    item.model_dump(mode="json") for item in (acknowledged_conflicts or [])
                ],
                "paperless": (
                    {
                        key: document[key]
                        for key in (
                            "id",
                            "correspondent",
                            "created_date",
                            "created",
                            "tags",
                            "document_type",
                        )
                        if key in document
                    }
                    if document is not None
                    else None
                ),
            }
            if confirm_by_user:
                evidence["covered_start"] = covered_start.isoformat() if covered_start else None
                evidence["covered_end"] = covered_end.isoformat() if covered_end else None
            if review.unverified and not confirm_by_user:
                conn.execute(
                    """INSERT INTO coverage_recognition_pending
                           (occurrence_id, document_id, document_date, review_json, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?)
                       ON CONFLICT(occurrence_id) DO UPDATE SET
                           document_id = excluded.document_id, document_date = excluded.document_date,
                           review_json = excluded.review_json, updated_at = excluded.updated_at""",
                    (
                        occurrence_id,
                        document_id,
                        document_date.isoformat() if document_date else None,
                        review.model_dump_json(),
                        now,
                        now,
                    ),
                )
                event_type = "pending"
            else:
                conn.execute(
                    "DELETE FROM coverage_recognition_pending WHERE occurrence_id = ?",
                    (occurrence_id,),
                )
                event_type = "human_confirmed" if confirm_by_user else "confirmed"
            conn.execute(
                """INSERT INTO coverage_recognition_events
                       (id, occurrence_id, document_id, event_type, decision_json, created_at)
                   VALUES (?, ?, ?, ?, ?, ?)""",
                (
                    uuid.uuid4().hex,
                    occurrence_id,
                    document_id,
                    event_type,
                    json.dumps(evidence),
                    now,
                ),
            )
            if review.unverified and not confirm_by_user:
                return self._recalculate_occurrence(occurrence_id, as_of or date.today())
            date_value = document_date.isoformat() if document_date else None
            if elsewhere:
                self._unmatch_schedule_document_locked(elsewhere, now)
                if expectation.series_id:
                    conn.execute(
                        """UPDATE document_series_members_v2 SET period_key = NULL
                           WHERE series_id = ? AND document_id = ? AND period_key = ?""",
                        (expectation.series_id, document_id, elsewhere["period_key"]),
                    )
                previous = conn.execute(
                    """SELECT p.* FROM coverage_recognition_pending p
                       JOIN coverage_occurrences o ON o.id = p.occurrence_id
                       WHERE o.deployment_id = ? AND o.expectation_id = ?
                         AND o.period_key = ? AND p.document_id = ?""",
                    (self.deployment_id, expectation.id, elsewhere["period_key"], document_id),
                ).fetchone()
                if previous:
                    conn.execute(
                        "DELETE FROM coverage_recognition_pending WHERE occurrence_id = ?",
                        (previous["occurrence_id"],),
                    )
                    conn.execute(
                        """INSERT INTO coverage_recognition_events
                           (id, occurrence_id, document_id, event_type, decision_json, created_at)
                           VALUES (?, ?, ?, 'discarded', ?, ?)""",
                        (
                            uuid.uuid4().hex,
                            previous["occurrence_id"],
                            document_id,
                            previous["review_json"],
                            now,
                        ),
                    )
                    self._recalculate_occurrence_locked(
                        previous["occurrence_id"], as_of or date.today()
                    )
            conn.execute(
                """INSERT INTO coverage_schedule_documents
                       (expectation_id, period_key, document_id, document_date, evidence_json, updated_at)
                   VALUES (?, ?, ?, ?, ?, ?)
                   ON CONFLICT(expectation_id, period_key, document_id) DO UPDATE SET
                       document_date=excluded.document_date, evidence_json=excluded.evidence_json,
                       updated_at=excluded.updated_at""",
                (
                    expectation.id,
                    row["period_key"],
                    document_id,
                    date_value,
                    json.dumps(evidence),
                    now,
                ),
            )
            if current is None or (
                current["document_id"] != document_id or current["document_date"] != date_value
            ):
                conn.execute(
                    "DELETE FROM coverage_human_confirmations WHERE expectation_id = ? AND period_key = ?",
                    (expectation.id, row["period_key"]),
                )
                conn.execute(
                    """INSERT INTO coverage_schedule_matches
                           (expectation_id, period_key, document_id, document_date, provenance, updated_at)
                       VALUES (?, ?, ?, ?, 'confirmed', ?)
                       ON CONFLICT(expectation_id, period_key) DO UPDATE SET
                           document_id = excluded.document_id, document_date = excluded.document_date,
                           provenance = excluded.provenance, updated_at = excluded.updated_at""",
                    (
                        expectation.id,
                        row["period_key"],
                        document_id,
                        date_value,
                        now,
                    ),
                )
                conn.execute(
                    """INSERT INTO coverage_schedule_match_events
                           (id, expectation_id, period_key, document_id, document_date, event_type, created_at)
                       VALUES (?, ?, ?, ?, ?, 'confirmed', ?)""",
                    (
                        uuid.uuid4().hex,
                        expectation.id,
                        row["period_key"],
                        document_id,
                        date_value,
                        now,
                    ),
                )
            if confirm_by_user:
                conn.execute(
                    """INSERT INTO coverage_human_confirmations
                       (expectation_id, period_key, document_id, covered_start, covered_end,
                        evidence_json, review_required, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, 0, ?)
                       ON CONFLICT(expectation_id, period_key) DO UPDATE SET
                         document_id=excluded.document_id, covered_start=excluded.covered_start,
                         covered_end=excluded.covered_end, evidence_json=excluded.evidence_json,
                         review_required=0, updated_at=excluded.updated_at""",
                    (
                        expectation.id,
                        row["period_key"],
                        document_id,
                        evidence["covered_start"],
                        evidence["covered_end"],
                        json.dumps(evidence),
                        now,
                    ),
                )
            return self._recalculate_occurrence(occurrence_id, as_of or date.today())

    def discard_pending_recognition(self, occurrence_id: str) -> CoverageOccurrence:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            self._occurrence_row(occurrence_id)
            pending = self._pending_match(occurrence_id)
            if pending is not None:
                conn.execute(
                    "DELETE FROM coverage_recognition_pending WHERE occurrence_id = ?",
                    (occurrence_id,),
                )
                conn.execute(
                    """INSERT INTO coverage_recognition_events
                           (id, occurrence_id, document_id, event_type, decision_json, created_at)
                       VALUES (?, ?, ?, 'discarded', ?, ?)""",
                    (
                        uuid.uuid4().hex,
                        occurrence_id,
                        pending.document_id,
                        pending.recognition.model_dump_json(),
                        _now(),
                    ),
                )
            return self._recalculate_occurrence(occurrence_id, date.today())

    def confirm_occurrence_document(
        self,
        occurrence_id: str,
        document_id: int,
        primary_document_id: int,
        expected_primary_document_id: int | None,
        expected_period_document_ids: list[int],
        *,
        move_from_period_key: str | None = None,
        documents: dict[int, dict[str, Any] | None],
        document_dates: dict[int, date | None],
        reviewed_recognitions: dict[int, RecognitionReview],
        acknowledged_conflicts: dict[int, list[RecognitionConflict]],
        covered_dates: dict[int, dict[str, Any] | None],
    ) -> CoverageOccurrence:
        conn = self.connect()
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            occurrence = self._occurrence_row(occurrence_id)
            expectation = self.get_expectation(occurrence["expectation_id"])
            if expectation is None:
                raise KeyError("document_expectation_not_found")
            if not expectation.series_id or not self.expectation_is_coverage_eligible(
                expectation.id
            ):
                raise ValueError("period confirmation requires a monitored series expectation")
            series_id = expectation.series_id
            current = self._schedule_fulfillment(expectation.id, occurrence["period_key"])
            current_primary = current["document_id"] if current else None
            if current_primary != expected_primary_document_id:
                raise ValueError("period fulfillment changed; refresh and review it again")
            assigned_ids = self.series_period_documents(series_id, expectation.id).get(
                occurrence["period_key"], []
            )
            if assigned_ids != sorted(set(expected_period_document_ids)):
                raise ValueError("period documents changed; refresh and review them again")
            if primary_document_id not in {*assigned_ids, document_id}:
                raise ValueError("primary document must be a member assigned to this period")
            required_ids = list(dict.fromkeys([document_id, primary_document_id]))
            if any(
                item not in documents or item not in reviewed_recognitions for item in required_ids
            ):
                raise ValueError("Review every selected document before confirming.")
            for item in required_ids:
                previous = conn.execute(
                    """SELECT evidence_json FROM coverage_schedule_documents
                       WHERE expectation_id=? AND period_key=? AND document_id=?""",
                    (expectation.id, occurrence["period_key"], item),
                ).fetchone()
                evidence = (
                    json.loads(previous["evidence_json"])
                    if previous and previous["evidence_json"]
                    else {}
                )
                self.reassign_occurrence_document(
                    occurrence_id,
                    item,
                    document_dates.get(item),
                    replace_existing=True,
                    document=documents[item],
                    reviewed_recognition=reviewed_recognitions[item],
                    acknowledged_conflicts=acknowledged_conflicts.get(item, []),
                    confirm_by_user=True,
                    covered_start=date.fromisoformat(evidence["covered_start"])
                    if evidence.get("covered_start")
                    else None,
                    covered_end=date.fromisoformat(evidence["covered_end"])
                    if evidence.get("covered_end")
                    else None,
                    covered_dates=covered_dates.get(item),
                    move_from_period_key=move_from_period_key if item == document_id else None,
                    require_move_confirmation=True,
                )
            return self._recalculate_occurrence_locked(occurrence_id, date.today())

    def occurrence_assigned_document_ids(self) -> set[int]:
        conn = self.connect()
        rows = conn.execute(
            """SELECT document_id FROM document_series_members_v2 members
               JOIN document_series_v2 series ON series.id = members.series_id
               WHERE series.deployment_id = ?""",
            (self.deployment_id,),
        ).fetchall()
        occurrence_rows = conn.execute(
            """SELECT fulfilled_document_id FROM coverage_occurrences
               WHERE deployment_id = ? AND fulfilled_document_id IS NOT NULL""",
            (self.deployment_id,),
        ).fetchall()
        return {
            *[row["document_id"] for row in rows],
            *[row["fulfilled_document_id"] for row in occurrence_rows],
        }

    def other_series_document_ids(self, series_id: str) -> set[int]:
        rows = (
            self.connect()
            .execute(
                """SELECT members.document_id FROM document_series_members_v2 members
               JOIN document_series_v2 series ON series.id = members.series_id
               WHERE series.deployment_id = ? AND members.series_id != ?""",
                (self.deployment_id, series_id),
            )
            .fetchall()
        )
        return {row["document_id"] for row in rows}

    def _occurrence_row(self, occurrence_id: str) -> sqlite3.Row:
        row = (
            self.connect()
            .execute(
                """SELECT occurrences.*, overrides.grace_extended_until
               FROM coverage_occurrences occurrences
               LEFT JOIN coverage_occurrence_overrides overrides
                 ON overrides.occurrence_id = occurrences.id
               WHERE occurrences.deployment_id = ? AND occurrences.id = ?""",
                (self.deployment_id, occurrence_id),
            )
            .fetchone()
        )
        if row is None:
            raise KeyError("coverage_occurrence_not_found")
        return row

    def _recalculate_occurrence(self, occurrence_id: str, as_of: date) -> CoverageOccurrence:
        conn = self.connect()
        if conn.in_transaction:
            return self._recalculate_occurrence_locked(occurrence_id, as_of)
        with conn:
            conn.execute("BEGIN IMMEDIATE")
            return self._recalculate_occurrence_locked(occurrence_id, as_of)

    def _recalculate_occurrence_locked(self, occurrence_id: str, as_of: date) -> CoverageOccurrence:
        row = self._occurrence_row(occurrence_id)
        expectation = self.get_expectation(row["expectation_id"])
        if expectation is None:
            raise KeyError("document_expectation_not_found")
        source = self.get_source(expectation.source_correspondent_id)
        assert source is not None
        fulfilled = self._schedule_fulfillment(expectation.id, row["period_key"])
        pending = self._pending_match(occurrence_id)
        due_start = date.fromisoformat(row["due_start"])
        due_end = date.fromisoformat(row["due_end"])
        grace_extended_until = self._grace_extended_until(occurrence_id)
        effective_due_end = max(
            due_end + timedelta(days=expectation.grace_period_days),
            grace_extended_until or due_end,
        )
        if not self.expectation_is_coverage_eligible(expectation.id):
            state = "unmonitored"
        elif (
            expectation.calendar_rule
            and expectation.calendar_rule.rule_type == "one_off"
            and expectation.calendar_rule.occurrence_status == "cancelled"
        ):
            state = "cancelled"
        elif fulfilled:
            document_date = (
                date.fromisoformat(fulfilled["document_date"])
                if fulfilled["document_date"]
                else None
            )
            state = "fulfilled_late" if document_date and document_date > due_end else "fulfilled"
        elif (
            expectation.calendar_rule
            and expectation.calendar_rule.rule_type == "one_off"
            and expectation.calendar_rule.occurrence_status == "fulfilled"
        ):
            state = "fulfilled"
        elif pending:
            state = "unverified"
        elif self._occurrence_is_skipped(occurrence_id):
            state = "skipped"
        elif as_of > effective_due_end:
            state = "missing"
        elif as_of >= due_start:
            state = "due_soon"
        else:
            state = "upcoming"
        return self._upsert_occurrence(
            expectation,
            source.current_name,
            row["period_key"],
            due_start,
            due_end,
            state,
            fulfilled,
            grace_extended_until,
        )

    def _occurrence_is_skipped(self, occurrence_id: str) -> bool:
        return (
            self.connect()
            .execute(
                "SELECT 1 FROM coverage_occurrence_skips WHERE occurrence_id = ?",
                (occurrence_id,),
            )
            .fetchone()
            is not None
        )

    def _grace_extended_until(self, occurrence_id: str) -> date | None:
        row = (
            self.connect()
            .execute(
                """SELECT grace_extended_until FROM coverage_occurrence_overrides
               WHERE occurrence_id = ?""",
                (occurrence_id,),
            )
            .fetchone()
        )
        return date.fromisoformat(row["grace_extended_until"]) if row else None

    def _occurrence_id(self, expectation_id: str, period_key: str) -> str:
        existing = (
            self.connect()
            .execute(
                """SELECT id FROM coverage_occurrences
               WHERE deployment_id = ? AND expectation_id = ? AND period_key = ?""",
                (self.deployment_id, expectation_id, period_key),
            )
            .fetchone()
        )
        if existing is not None:
            return existing["id"]
        return uuid.uuid5(
            uuid.NAMESPACE_URL,
            f"{self.deployment_id}:{expectation_id}:{period_key}",
        ).hex

    def _coverage_occurrence(
        self, row: sqlite3.Row, expectation: DocumentExpectation
    ) -> CoverageOccurrence:
        source = self.get_source(expectation.source_correspondent_id)
        assert source is not None
        if expectation.series_id is None:
            raise ValueError("Coverage schedule has no series")
        series = self.get_series(expectation.series_id)
        assert series is not None
        return CoverageOccurrence(
            id=row["id"],
            expectation_id=expectation.id,
            series_id=expectation.series_id,
            source_correspondent_id=expectation.source_correspondent_id,
            source_name=source.current_name,
            series_name=series.name,
            kind=expectation.kind,
            period_key=row["period_key"],
            due_start=row["due_start"],
            due_end=row["due_end"],
            importance=expectation.importance,
            grace_period_days=expectation.grace_period_days,
            grace_extended_until=row["grace_extended_until"],
            state=row["state"],
            fulfilled_document_id=row["fulfilled_document_id"],
            fulfilled_at=row["fulfilled_at"],
            pending_document_id=(
                pending.document_id if (pending := self._pending_match(row["id"])) else None
            ),
            confirmed_by_user=bool(fulfillment["confirmed_by_user"])
            if (fulfillment := self._schedule_fulfillment(expectation.id, row["period_key"]))
            else False,
            confirmation_review_required=bool(fulfillment["confirmation_review_required"])
            if fulfillment
            else False,
            evaluated_at=row["evaluated_at"],
            schedule_review_required=requires_schedule_review(
                expectation.cadence,
                expectation.calendar_rule,
            ),
        )

    def _upsert_occurrence(
        self,
        expectation: DocumentExpectation,
        source_name: str,
        period_key: str,
        due_start: date,
        due_end: date,
        state: str,
        fulfilled: sqlite3.Row | dict[str, Any] | None,
        grace_extended_until: date | None = None,
        *,
        series_name: str | None = None,
    ) -> CoverageOccurrence:
        conn = self.connect()
        if expectation.series_id is None:
            raise ValueError("Coverage schedule has no series")
        if series_name is None:
            series = self.get_series(expectation.series_id)
            assert series is not None
            series_name = series.name
        occurrence_id = self._occurrence_id(expectation.id, period_key)
        evaluated_at = _now()
        fulfilled_document_id = fulfilled["document_id"] if fulfilled else None
        fulfilled_at = fulfilled["document_date"] if fulfilled else None
        with conn if not conn.in_transaction else nullcontext(conn):
            conn.execute(
                """INSERT INTO coverage_occurrences (
                       id, deployment_id, expectation_id, period_key, due_start, due_end,
                       state, fulfilled_document_id, fulfilled_at, evaluated_at
                   ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                   ON CONFLICT (deployment_id, expectation_id, period_key) DO UPDATE SET
                       due_start = excluded.due_start, due_end = excluded.due_end,
                       state = excluded.state,
                       fulfilled_document_id = excluded.fulfilled_document_id,
                       fulfilled_at = excluded.fulfilled_at,
                       evaluated_at = excluded.evaluated_at""",
                (
                    occurrence_id,
                    self.deployment_id,
                    expectation.id,
                    period_key,
                    due_start.isoformat(),
                    due_end.isoformat(),
                    state,
                    fulfilled_document_id,
                    fulfilled_at,
                    evaluated_at,
                ),
            )
        return CoverageOccurrence(
            id=occurrence_id,
            expectation_id=expectation.id,
            series_id=expectation.series_id,
            source_correspondent_id=expectation.source_correspondent_id,
            source_name=source_name,
            series_name=series_name,
            kind=expectation.kind,
            period_key=period_key,
            due_start=due_start,
            due_end=due_end,
            importance=expectation.importance,
            grace_period_days=expectation.grace_period_days,
            grace_extended_until=grace_extended_until,
            state=state,
            fulfilled_document_id=fulfilled_document_id,
            fulfilled_at=fulfilled_at,
            pending_document_id=(
                pending.document_id if (pending := self._pending_match(occurrence_id)) else None
            ),
            confirmed_by_user=bool(fulfilled["confirmed_by_user"]) if fulfilled else False,
            confirmation_review_required=bool(fulfilled["confirmation_review_required"])
            if fulfilled
            else False,
            evaluated_at=evaluated_at,
            schedule_review_required=requires_schedule_review(
                expectation.cadence,
                expectation.calendar_rule,
            ),
        )
