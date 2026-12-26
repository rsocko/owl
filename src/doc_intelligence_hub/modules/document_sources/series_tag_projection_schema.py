"""Durable, opt-in tracking of membership changes for Paperless tag projection.

Pending rows must be retained: a consumer acknowledges a generation only if it
is still current, so an older delivery cannot consume a newer membership change.
"""

import sqlite3

SCHEMA = (
    """CREATE TABLE IF NOT EXISTS series_tag_projection_config (
           deployment_id TEXT PRIMARY KEY,
           enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
           tag_id INTEGER CHECK (tag_id IS NULL OR tag_id > 0),
           CHECK (enabled = 0 OR tag_id IS NOT NULL)
       )""",
    """CREATE TABLE IF NOT EXISTS series_tag_projection_pending (
           deployment_id TEXT NOT NULL,
           document_id INTEGER NOT NULL CHECK (document_id > 0),
           generation INTEGER NOT NULL DEFAULT 1,
           processed_generation INTEGER NOT NULL DEFAULT 0
               CHECK (processed_generation >= 0 AND processed_generation <= generation),
           updated_at TEXT NOT NULL,
           PRIMARY KEY (deployment_id, document_id)
       )""",
    """CREATE TABLE IF NOT EXISTS series_tag_projection_state (
           deployment_id TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           tag_id INTEGER NOT NULL,
           generation INTEGER NOT NULL,
           status TEXT NOT NULL,
           reason TEXT,
           origin TEXT NOT NULL DEFAULT 'none',
           operation TEXT,
           task_id TEXT,
           claim_id TEXT,
           accepted_member INTEGER,
           accepted_tagged INTEGER,
           observed_member INTEGER,
           observed_tagged INTEGER,
           updated_at TEXT NOT NULL,
           last_checked_at TEXT,
           PRIMARY KEY (deployment_id, document_id)
       )""",
    """CREATE TABLE IF NOT EXISTS series_tag_projection_previews (
           id TEXT PRIMARY KEY,
           deployment_id TEXT NOT NULL,
           tag_id INTEGER NOT NULL,
           documents_json TEXT NOT NULL,
           created_at TEXT NOT NULL
       )""",
    """CREATE TABLE IF NOT EXISTS series_tag_projection_backfill_intents (
           deployment_id TEXT NOT NULL,
           document_id INTEGER NOT NULL,
           generation INTEGER NOT NULL,
           expected_tagged INTEGER NOT NULL CHECK (expected_tagged IN (0, 1)),
           PRIMARY KEY (deployment_id, document_id, generation)
       )""",
    """CREATE TABLE IF NOT EXISTS series_tag_projection_health (
           deployment_id TEXT PRIMARY KEY,
           error TEXT,
           updated_at TEXT NOT NULL
       )""",
    """CREATE TRIGGER IF NOT EXISTS series_tag_projection_member_added
       AFTER INSERT ON document_series_members_v2
       BEGIN
           INSERT INTO series_tag_projection_pending
               (deployment_id, document_id, generation, updated_at)
           SELECT s.deployment_id, NEW.document_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM document_series_v2 s
           JOIN series_tag_projection_config c ON c.deployment_id = s.deployment_id
           WHERE s.id = NEW.series_id AND c.enabled = 1
           ON CONFLICT(deployment_id, document_id) DO UPDATE SET
               generation = generation + 1, updated_at = excluded.updated_at;
       END""",
    """CREATE TRIGGER IF NOT EXISTS series_tag_projection_member_removed
       BEFORE DELETE ON document_series_members_v2
       BEGIN
           INSERT INTO series_tag_projection_pending
               (deployment_id, document_id, generation, updated_at)
           SELECT s.deployment_id, OLD.document_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM document_series_v2 s
           JOIN series_tag_projection_config c ON c.deployment_id = s.deployment_id
           WHERE s.id = OLD.series_id AND c.enabled = 1
           ON CONFLICT(deployment_id, document_id) DO UPDATE SET
               generation = generation + 1, updated_at = excluded.updated_at;
       END""",
    """CREATE TRIGGER IF NOT EXISTS series_tag_projection_member_moved
       AFTER UPDATE OF series_id, document_id ON document_series_members_v2
       WHEN OLD.series_id != NEW.series_id OR OLD.document_id != NEW.document_id
       BEGIN
           INSERT INTO series_tag_projection_pending
               (deployment_id, document_id, generation, updated_at)
           SELECT s.deployment_id, OLD.document_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM document_series_v2 s
           JOIN series_tag_projection_config c ON c.deployment_id = s.deployment_id
           WHERE s.id = OLD.series_id AND c.enabled = 1
           ON CONFLICT(deployment_id, document_id) DO UPDATE SET
               generation = generation + 1, updated_at = excluded.updated_at;
           INSERT INTO series_tag_projection_pending
               (deployment_id, document_id, generation, updated_at)
           SELECT s.deployment_id, NEW.document_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM document_series_v2 s
           JOIN series_tag_projection_config c ON c.deployment_id = s.deployment_id
           WHERE s.id = NEW.series_id AND c.enabled = 1
           ON CONFLICT(deployment_id, document_id) DO UPDATE SET
               generation = generation + 1, updated_at = excluded.updated_at;
       END""",
    """CREATE TRIGGER IF NOT EXISTS series_tag_projection_series_deleted
       BEFORE DELETE ON document_series_v2
       BEGIN
           INSERT INTO series_tag_projection_pending
               (deployment_id, document_id, generation, updated_at)
           SELECT OLD.deployment_id, m.document_id, 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           FROM document_series_members_v2 m
           JOIN series_tag_projection_config c ON c.deployment_id = OLD.deployment_id
           WHERE m.series_id = OLD.id AND c.enabled = 1
           ON CONFLICT(deployment_id, document_id) DO UPDATE SET
               generation = generation + 1, updated_at = excluded.updated_at;
       END""",
)


def install_series_tag_projection_schema(conn: sqlite3.Connection) -> None:
    for statement in SCHEMA:
        conn.execute(statement)
