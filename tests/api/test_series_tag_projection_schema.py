import sqlite3

import pytest

from doc_intelligence_hub.modules.document_sources.database import (
    SOURCE_SCHEMA_VERSION,
    SourceDatabase,
)


@pytest.fixture
def db(tmp_path):
    database = SourceDatabase(tmp_path / "sources.db", "one")
    conn = database.connect()
    for deployment in ("one", "two"):
        conn.execute(
            """INSERT INTO document_sources
               (deployment_id, correspondent_id, current_name, review_state, created_at, updated_at)
               VALUES (?, 1, 'Synthetic', 'needs_review', 'now', 'now')""",
            (deployment,),
        )
        for suffix in ("a", "b"):
            conn.execute(
                """INSERT INTO document_series_v2
                   (id, deployment_id, source_correspondent_id, name, kind, created_at, updated_at)
                   VALUES (?, ?, 1, 'Synthetic', 'statement', 'now', 'now')""",
                (deployment + suffix, deployment),
            )
    conn.commit()
    yield database
    database.close()


def insert_member(conn, series_id, document_id):
    conn.execute(
        "INSERT INTO document_series_members_v2 (series_id, document_id, created_at) "
        "VALUES (?, ?, 'now')",
        (series_id, document_id),
    )


def pending(conn):
    return [
        tuple(row)
        for row in conn.execute(
            "SELECT deployment_id, document_id, generation "
            "FROM series_tag_projection_pending WHERE generation > processed_generation "
            "ORDER BY deployment_id, document_id"
        )
    ]


def enable(conn, deployment):
    conn.execute(
        "INSERT INTO series_tag_projection_config (deployment_id, enabled, tag_id) "
        "VALUES (?, 1, 17)",
        (deployment,),
    )


def test_tracking_is_opt_in_and_does_not_backfill(db):
    conn = db.connect()
    insert_member(conn, "onea", 1)
    enable(conn, "one")
    assert pending(conn) == []
    insert_member(conn, "onea", 2)
    insert_member(conn, "twoa", 3)
    assert pending(conn) == [("one", 2, 1)]
    with pytest.raises(sqlite3.IntegrityError):
        conn.execute(
            "INSERT INTO series_tag_projection_config (deployment_id, enabled) VALUES ('bad', 1)"
        )


def test_changes_are_transactional_and_scoped_and_ignore_period_edits(db):
    conn = db.connect()
    enable(conn, "one")
    enable(conn, "two")
    conn.commit()
    insert_member(conn, "onea", 1)
    insert_member(conn, "twoa", 1)
    conn.rollback()
    assert pending(conn) == []
    insert_member(conn, "onea", 1)
    insert_member(conn, "twoa", 1)
    conn.execute(
        "UPDATE document_series_members_v2 SET period_key = '2025' WHERE series_id = 'onea'"
    )
    assert pending(conn) == [("one", 1, 1), ("two", 1, 1)]
    conn.execute("DELETE FROM document_series_members_v2 WHERE series_id = 'onea'")
    assert pending(conn) == [("one", 1, 2), ("two", 1, 1)]


def test_moves_and_series_deletion_queue_members_for_reconciliation(db):
    conn = db.connect()
    enable(conn, "one")
    insert_member(conn, "onea", 1)
    conn.execute("UPDATE series_tag_projection_pending SET processed_generation = generation")
    conn.execute(
        "UPDATE document_series_members_v2 SET series_id = 'oneb' "
        "WHERE series_id = 'onea' AND document_id = 1"
    )
    assert pending(conn) == [("one", 1, 3)]
    conn.execute("UPDATE series_tag_projection_pending SET processed_generation = generation")
    conn.execute("DELETE FROM document_series_v2 WHERE id = 'oneb'")
    assert pending(conn) and pending(conn)[0][:2] == ("one", 1)
    assert not conn.execute("SELECT 1 FROM document_series_members_v2").fetchone()


def test_stale_acknowledgment_does_not_consume_a_new_change(db):
    conn = db.connect()
    enable(conn, "one")
    insert_member(conn, "onea", 1)
    conn.execute("DELETE FROM document_series_members_v2 WHERE series_id = 'onea'")
    updated = conn.execute(
        "UPDATE series_tag_projection_pending SET processed_generation = ? "
        "WHERE deployment_id = ? AND document_id = ? AND generation = ?",
        (1, "one", 1, 1),
    )
    assert updated.rowcount == 0
    assert pending(conn) == [("one", 1, 2)]


def test_schema_installation_is_idempotent(db):
    conn = db.connect()
    enable(conn, "one")
    insert_member(conn, "onea", 1)
    conn.commit()
    db.close()
    assert pending(db.connect()) == [("one", 1, 1)]
    assert (
        db.connect().execute("SELECT version FROM document_source_schema_version").fetchone()[0]
        == SOURCE_SCHEMA_VERSION
    )
