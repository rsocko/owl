"""SQLite persistence for the Triage Queue — queue items, correction events, and CRUD operations.

Mirrors the pattern used by the EOB Matching module (SQLAlchemy ORM + init_db).
"""

from __future__ import annotations

import contextlib
import json
import uuid
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import (
    Column,
    DateTime,
    Float,
    Index,
    Integer,
    String,
    Text,
    case,
    create_engine,
    func,
)
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

_DEFAULT_DB_URL = "sqlite:///data/triage.db"
_db_url: str = _DEFAULT_DB_URL
_ALL_NAMING_DEPLOYMENTS = object()


class Base(DeclarativeBase):
    pass


class TriageQueueItem(Base):
    """A single item in the triage queue awaiting human review."""

    __tablename__ = "triage_queue"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex[:12])
    item_type = Column(
        String, nullable=False, index=True
    )  # 'eob_match_review', 'grouping_anomaly', 'orphan_document'
    priority = Column(Integer, default=50)  # 0-100, higher = more urgent
    status = Column(
        String, default="pending", index=True
    )  # 'pending', 'deferred', 'resolved', 'dismissed'
    source = Column(String, nullable=False)  # 'auto_flag', 'user_request', 'scheduled_scan'
    target_type = Column(String, nullable=False)  # 'eob_match', 'statement_series', 'document'
    target_id = Column(String, nullable=False, index=True)
    reason = Column(Text, nullable=True)
    metadata_json = Column("metadata", Text, nullable=True)  # JSON blob
    deferred_until = Column(DateTime, nullable=True)
    resolved_at = Column(DateTime, nullable=True)
    resolved_action = Column(Text, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC))


class PaperlessImportTask(Base):
    __tablename__ = "paperless_import_tasks"

    deployment = Column(String, primary_key=True)
    task_id = Column(Integer, primary_key=True)
    item_id = Column(String, nullable=False, index=True)
    record_json = Column(Text, nullable=False)


class PaperlessImportSync(Base):
    __tablename__ = "paperless_import_sync"

    deployment = Column(String, primary_key=True)
    last_synced_at = Column(DateTime, nullable=True)
    available = Column(Integer, nullable=False, default=0)


class PaperlessImportEvent(Base):
    __tablename__ = "paperless_import_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    item_id = Column(String, nullable=False, index=True)
    action = Column(String, nullable=False)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC))


class DocumentDuplicate(Base):
    """A detected pair of potentially duplicate documents."""

    __tablename__ = "document_duplicates"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex[:12])
    doc_a_id = Column(Integer, nullable=False)
    doc_b_id = Column(Integer, nullable=False)
    similarity_score = Column(Float, nullable=False)
    breakdown_json = Column("breakdown", Text, nullable=True)  # JSON: per-signal scores
    status = Column(
        String, default="pending"
    )  # 'pending', 'true_duplicate', 'superseded', 'not_duplicate'
    primary_doc_id = Column(Integer, nullable=True)
    resolved_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC))


class DocumentRelationship(Base):
    """A typed, auditable relationship between two preserved documents."""

    __tablename__ = "document_relationships"
    __table_args__ = (
        Index("idx_relationship_source_active", "source_document_id", "removed_at"),
        Index("idx_relationship_target_active", "target_document_id", "removed_at"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex[:12])
    source_document_id = Column(Integer, nullable=False)
    target_document_id = Column(Integer, nullable=False)
    relationship_type = Column(String, nullable=False)
    provenance = Column(String, nullable=False)
    confidence = Column(Float, nullable=True)
    reason_codes_json = Column("reason_codes", Text, nullable=False, default="[]")
    priority_adjustment = Column(Integer, nullable=False, default=0)
    priority_explanation = Column(Text, nullable=False, default="")
    source_duplicate_pair_id = Column(String, nullable=True)
    paperless_projection_enabled = Column(Integer, nullable=False, default=1)
    paperless_synced = Column(Integer, nullable=False, default=0)
    projection_error = Column(Text, nullable=True)
    projection_error_code = Column(String, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC))
    removed_at = Column(DateTime, nullable=True)
    removed_by = Column(String, nullable=True)


class DismissedRelationshipSuggestion(Base):
    """A user-hidden suggestion for an unordered document pair."""

    __tablename__ = "dismissed_relationship_suggestions"

    document_low_id = Column(Integer, primary_key=True)
    document_high_id = Column(Integer, primary_key=True)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC))


class DismissedPaymentEvidenceSuggestion(Base):
    """A user-hidden payment-evidence suggestion for an unordered document pair."""

    __tablename__ = "dismissed_payment_evidence_suggestions"

    document_low_id = Column(Integer, primary_key=True)
    document_high_id = Column(Integer, primary_key=True)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC))


class ScopedRelationshipDismissal(Base):
    """A suggestion hidden in one review context by a bulk decision."""

    __tablename__ = "scoped_relationship_dismissals"

    document_low_id = Column(Integer, primary_key=True)
    document_high_id = Column(Integer, primary_key=True)
    scope = Column(String, primary_key=True)
    batch_id = Column(String, nullable=False, index=True)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC))


class RelationshipDismissalBatch(Base):
    """Durable identity and outcome for an atomic, undoable dismissal."""

    __tablename__ = "relationship_dismissal_batches"

    id = Column(String, primary_key=True)
    document_id = Column(Integer, nullable=False)
    scope = Column(String, nullable=False)
    requested_json = Column(Text, nullable=False)
    added_json = Column(Text, nullable=False)
    undone = Column(Integer, nullable=False, default=0)
    created_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC))


class RelationshipSuggestionSnapshot(Base):
    """Last successful, non-mutating discovery for a document and discovery stage."""

    __tablename__ = "relationship_suggestion_snapshots"

    document_id = Column(Integer, primary_key=True)
    stage = Column(String, primary_key=True)
    document_json = Column(Text, nullable=False)
    response_json = Column(Text, nullable=False)
    fetched_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC), index=True)


class RelationshipPrefetchState(Base):
    """Most recent background discovery attempt, including failures."""

    __tablename__ = "relationship_prefetch_state"

    document_id = Column(Integer, primary_key=True)
    attempted_at = Column(DateTime, nullable=False, index=True)
    last_error = Column(Text, nullable=True)


class RelationshipScanRun(Base):
    """Durable status and aggregate results for a historical relationship scan."""

    __tablename__ = "relationship_scan_runs"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    status = Column(String, nullable=False, default="queued", index=True)
    counts_json = Column("counts", Text, nullable=False, default="{}")
    errors_json = Column("errors", Text, nullable=False, default="[]")
    projection_json = Column("projection", Text, nullable=True)
    scope_key = Column(String, nullable=True)
    scope_kind = Column(String, nullable=True)
    active_slot = Column(String, nullable=True, unique=True)
    started_at = Column(DateTime, nullable=True)
    finished_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC), index=True)


class RelationshipSyncRun(Base):
    """Durable audit of a manual Paperless relationship sync."""

    __tablename__ = "relationship_sync_runs"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    started_at = Column(DateTime, nullable=False, default=lambda: datetime.now(UTC), index=True)
    finished_at = Column(DateTime, nullable=True)
    status = Column(String, nullable=False, default="running")
    items_json = Column("items", Text, nullable=False, default="[]")
    remaining = Column(Integer, nullable=True)


class CorrectionEvent(Base):
    """Audit trail entry for all user corrections."""

    __tablename__ = "correction_events"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex[:12])
    event_type = Column(String, nullable=False, index=True)
    target_type = Column(String, nullable=False, index=True)
    target_id = Column(String, nullable=False)
    payload_json = Column("payload", Text, nullable=False)
    paperless_synced = Column(Integer, default=0)  # 0=not synced, 1=synced
    paperless_synced_at = Column(DateTime, nullable=True)
    undone = Column(Integer, default=0)  # 0=active, 1=undone
    undone_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC))
    created_by = Column(String, default="user")


class NotificationConfig(Base):
    """Notification configuration for triage alerts and digests."""

    __tablename__ = "notification_config"

    id = Column(Integer, primary_key=True, autoincrement=True)
    channel = Column(String, nullable=False, unique=True)  # 'email_digest', 'mc_alerts', 'mc_badge'
    enabled = Column(Integer, default=1)  # 0=disabled, 1=enabled
    config_json = Column("config", Text, nullable=True)  # channel-specific config (e.g. schedule)
    updated_at = Column(DateTime, default=lambda: datetime.now(UTC))


class TriageSetting(Base):
    """Key-value settings for the triage subsystem (e.g. auto-detect toggles)."""

    __tablename__ = "triage_settings"

    key = Column(String, primary_key=True)
    value = Column(Text, nullable=False)
    updated_at = Column(DateTime, default=lambda: datetime.now(UTC))


class ExtractionCorrection(Base):
    """Tracks field-level corrections and confirmations for extracted document metadata."""

    __tablename__ = "extraction_corrections"
    __table_args__ = (
        Index("idx_corrections_field", "field_name", "correction_type"),
        Index("idx_corrections_document", "document_id"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex[:12])
    document_id = Column(Integer, nullable=False)
    field_name = Column(String, nullable=False)
    original_value = Column(Text, nullable=True)
    corrected_value = Column(Text, nullable=True)
    confidence = Column(Float, nullable=True)  # original extraction confidence 0-100
    correction_type = Column(String, nullable=False)  # 'confirmed', 'corrected', 'added'
    source_region_json = Column(
        "source_region", Text, nullable=True
    )  # bounding box / OCR region JSON
    # Resolved once (via Paperless) at correction-save time — see issue #171. Storing the
    # name here (rather than re-resolving document_id -> correspondent on every read) keeps
    # correspondent-keyed hint lookups a plain local DB query, with no Paperless calls, so
    # they're cheap enough to run on every document during rule-based extraction.
    correspondent = Column(String, nullable=True, index=True)
    # Short text snippet immediately preceding the corrected value in the document's source
    # content (e.g. "Total Due:"), derived once at correction-save time. Used to bias future
    # extraction toward the same textual context for this correspondent+field.
    label_anchor = Column(Text, nullable=True)
    notes = Column(Text, nullable=True)
    created_at = Column(DateTime, default=lambda: datetime.now(UTC))
    created_by = Column(String, default="user")


class MetadataExtractionRun(Base):
    """Latest metadata-only extraction attempt for a Paperless document."""

    __tablename__ = "metadata_extraction_runs"

    document_id = Column(Integer, primary_key=True)
    correspondent_id = Column(Integer, nullable=True)
    status = Column(String, nullable=False)
    attempted_at = Column(DateTime, nullable=False)
    completed_at = Column(DateTime, nullable=True)
    result_json = Column(Text, nullable=True)
    error = Column(Text, nullable=True)


class DocumentComparisonAnalysis(Base):
    """Saved AI comparison of a document pair, ordered by document ID."""

    __tablename__ = "document_comparison_analyses"

    low_id = Column(Integer, primary_key=True)
    high_id = Column(Integer, primary_key=True)
    low_hash = Column(String, nullable=False)
    high_hash = Column(String, nullable=False)
    model = Column(String, nullable=False)
    prompt_version = Column(String, nullable=False)
    result_json = Column(Text, nullable=False)
    page_counts_json = Column(Text, nullable=False)
    analyzed_at = Column(DateTime, nullable=False)


# ------------------------------------------------------------------
# Engine / session helpers
# ------------------------------------------------------------------

_engine = None


def set_db_url(url: str) -> None:
    global _db_url, _engine
    _db_url = url
    _engine = None


def configure(url: str) -> None:
    """Configure the database URL (alias for set_db_url, matching EOB module pattern)."""
    set_db_url(url)


def get_engine():
    global _engine
    if _engine is None:
        _engine = create_engine(_db_url, echo=False)
    return _engine


def get_session() -> Session:
    engine = get_engine()
    factory = sessionmaker(bind=engine)
    return factory()


def init_db():
    """Create all tables if they don't exist, and migrate missing columns."""
    engine = get_engine()
    Base.metadata.create_all(engine)
    _migrate_missing_columns(engine)


def _migrate_missing_columns(engine):
    """Add columns that were introduced after initial table creation.

    SQLAlchemy's ``create_all`` only creates tables — it never alters them.
    We inspect the live schema and issue ALTER TABLE for anything missing.
    """
    from sqlalchemy import inspect as sa_inspect
    from sqlalchemy import text

    inspector = sa_inspect(engine)

    _expected_additions: dict[str, list[tuple[str, str]]] = {
        "correction_events": [
            ("paperless_synced", "INTEGER DEFAULT 0"),
            ("paperless_synced_at", "DATETIME"),
            ("undone", "INTEGER DEFAULT 0"),
            ("undone_at", "DATETIME"),
        ],
        "extraction_corrections": [
            ("correspondent", "VARCHAR"),
            ("label_anchor", "TEXT"),
        ],
        "document_relationships": [
            ("paperless_projection_enabled", "INTEGER NOT NULL DEFAULT 1"),
            ("projection_error_code", "VARCHAR"),
        ],
        "relationship_scan_runs": [
            ("projection", "TEXT"),
            ("scope_key", "VARCHAR"),
            ("scope_kind", "VARCHAR"),
            ("active_slot", "VARCHAR"),
        ],
    }

    with engine.begin() as conn:
        for table, columns in _expected_additions.items():
            if not inspector.has_table(table):
                continue
            existing = {c["name"] for c in inspector.get_columns(table)}
            for col_name, col_ddl in columns:
                if col_name not in existing:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_ddl}"))
        if inspector.has_table("relationship_scan_runs"):
            conn.execute(
                text(
                    "CREATE UNIQUE INDEX IF NOT EXISTS "
                    "idx_relationship_scan_runs_active_slot "
                    "ON relationship_scan_runs (active_slot)"
                )
            )


# ------------------------------------------------------------------
# CRUD operations
# ------------------------------------------------------------------


def _naming_deployment_filter(deployment: str | None):
    if deployment is None:
        return TriageQueueItem.item_type.notin_(("naming_review", "paperless_import"))
    stored = case(
        (
            func.json_valid(TriageQueueItem.metadata_json),
            func.json_extract(TriageQueueItem.metadata_json, "$.deployment_id"),
        ),
        else_=None,
    )
    return TriageQueueItem.item_type.notin_(("naming_review", "paperless_import")) | (
        stored == deployment
    )


def clear_paperless_import_deferrals() -> int:
    """Migrate old Paperless snoozes to the last observed Paperless status."""
    session = get_session()
    try:
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "paperless_import",
                TriageQueueItem.status == "deferred",
            )
            .all()
        )
        for item in items:
            records = session.query(PaperlessImportTask).filter_by(item_id=item.id).all()
            if not records:
                continue
            acknowledged = all(json.loads(record.record_json)["acknowledged"] for record in records)
            item.status = "resolved" if acknowledged else "pending"
            item.deferred_until = None
            item.resolved_at = datetime.now(UTC).replace(tzinfo=None) if acknowledged else None
            item.resolved_action = "already_acknowledged" if acknowledged else None
            session.add(PaperlessImportEvent(item_id=item.id, action="snooze_removed"))
        if items:
            session.commit()
        return len(items)
    finally:
        session.close()


def list_queue_items(
    *,
    item_type: str | None = None,
    action_type: str | None = None,
    status: str | None = None,
    include_dismissed: bool = False,
    search: str | None = None,
    ocr_review_status: str | None = None,
    sort: str = "priority",
    limit: int | None = 50,
    offset: int = 0,
    naming_deployment: Any = _ALL_NAMING_DEPLOYMENTS,
) -> list[dict[str, Any]]:
    """List triage queue items with optional filters."""
    clear_paperless_import_deferrals()
    session = get_session()
    try:
        query = session.query(TriageQueueItem)
        if naming_deployment is not _ALL_NAMING_DEPLOYMENTS:
            query = query.filter(_naming_deployment_filter(naming_deployment))

        if item_type:
            query = query.filter(TriageQueueItem.item_type == item_type)
        if action_type:
            query = query.filter(
                TriageQueueItem.item_type == "action_classification",
                TriageQueueItem.metadata_json.like(f'%"action_type": "{action_type}"%'),
            )
        if status == "resolved" and include_dismissed:
            query = query.filter(TriageQueueItem.status.in_(("resolved", "dismissed")))
        elif status:
            query = query.filter(TriageQueueItem.status == status)
        else:
            query = query.filter(TriageQueueItem.status == "pending")
        if search:
            needle = f"%{search.strip()}%"
            query = query.filter(
                TriageQueueItem.reason.ilike(needle)
                | TriageQueueItem.target_id.ilike(needle)
                | TriageQueueItem.metadata_json.ilike(needle)
            )
        if ocr_review_status:
            query = query.filter(
                TriageQueueItem.item_type == "ocr_quality_review",
                TriageQueueItem.metadata_json.like(f'%"review_status": "{ocr_review_status}"%'),
            )

        if sort == "created_at":
            query = query.order_by(TriageQueueItem.created_at.asc(), TriageQueueItem.id.asc())
        elif sort == "type":
            query = query.order_by(
                TriageQueueItem.item_type.asc(),
                TriageQueueItem.priority.desc(),
                TriageQueueItem.id.asc(),
            )
        else:
            query = query.order_by(
                TriageQueueItem.priority.desc(),
                TriageQueueItem.created_at.asc(),
                TriageQueueItem.id.asc(),
            )

        query = query.offset(offset)
        if limit is not None:
            query = query.limit(limit)
        items = query.all()
        return [_item_to_dict(item) for item in items]
    finally:
        session.close()


def get_queue_item(item_id: str) -> dict[str, Any] | None:
    """Get a single triage queue item by ID."""
    session = get_session()
    try:
        item = session.query(TriageQueueItem).filter(TriageQueueItem.id == item_id).first()
        return _item_to_dict(item) if item else None
    finally:
        session.close()


def get_ocr_review_states(
    assessment_ids: dict[int, int],
) -> dict[int, dict[str, str | bool | None]]:
    """Return the current OCR review item state for each assessment."""
    if not assessment_ids:
        return {}

    session = get_session()
    try:
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "ocr_quality_review",
                TriageQueueItem.target_type == "document",
                TriageQueueItem.target_id.in_([str(document_id) for document_id in assessment_ids]),
            )
            .order_by(TriageQueueItem.created_at.desc())
            .all()
        )
        states: dict[int, dict[str, str | bool | None]] = {}
        seen: set[int] = set()
        for item in items:
            document_id = int(item.target_id)
            if document_id in seen:
                continue
            seen.add(document_id)

            metadata: dict[str, Any] = {}
            if item.metadata_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    parsed = json.loads(item.metadata_json)
                    if isinstance(parsed, dict):
                        metadata = parsed
            if metadata.get("assessment_id") != assessment_ids[document_id]:
                continue

            active_item_id = item.id if item.status in {"pending", "deferred"} else None
            states[document_id] = {
                "review_item_id": active_item_id,
                "review_cleared": (
                    item.status == "dismissed"
                    or (item.status == "resolved" and item.resolved_action == "mark_reviewed")
                ),
            }
        return states
    finally:
        session.close()


def create_action_classification_review(
    *,
    action_id: int,
    document_id: int,
    confidence: int,
    reason: str,
    metadata: dict[str, Any],
) -> dict[str, Any]:
    """Create or refresh the one open Needs Review item for an action guess."""
    session = get_session()
    try:
        item = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "action_classification",
                TriageQueueItem.target_type == "action",
                TriageQueueItem.target_id == str(action_id),
                TriageQueueItem.status.in_(("pending", "deferred")),
            )
            .first()
        )
        payload = {
            **metadata,
            "action_id": action_id,
            "document_id": document_id,
            "confidence": confidence,
        }
        if item is None:
            item = TriageQueueItem(
                item_type="action_classification",
                priority=max(40, min(90, 100 - confidence)),
                status="pending",
                source="action_analysis",
                target_type="action",
                target_id=str(action_id),
                reason=reason,
                metadata_json=json.dumps(payload),
            )
            session.add(item)
        else:
            item.status = "pending"
            item.deferred_until = None
            item.reason = reason
            item.metadata_json = json.dumps(payload)
        session.commit()
        return _item_to_dict(item)
    finally:
        session.close()


def resolve_queue_item(
    item_id: str, action: str, payload: dict | None = None
) -> dict[str, Any] | None:
    """Resolve a triage queue item with the given action."""
    import json

    session = get_session()
    try:
        item = session.query(TriageQueueItem).filter(TriageQueueItem.id == item_id).first()
        if not item:
            return None

        item.status = "resolved"
        item.resolved_at = datetime.now(UTC)
        item.resolved_action = action
        if item.item_type == "action_classification" and action == "correct" and payload:
            metadata = {}
            if item.metadata_json:
                try:
                    parsed = json.loads(item.metadata_json)
                    if isinstance(parsed, dict):
                        metadata = parsed
                except (json.JSONDecodeError, TypeError):
                    pass
            item.metadata_json = json.dumps({**metadata, **payload})

        # Record correction event
        event = CorrectionEvent(
            event_type=f"triage_{action}",
            target_type=item.target_type,
            target_id=item.target_id,
            payload_json=json.dumps(payload or {}),
        )
        session.add(event)
        session.commit()
        return _item_to_dict(item)
    finally:
        session.close()


def defer_queue_item(item_id: str, until: str | None = None) -> dict[str, Any] | None:
    """Defer a triage queue item until a given timestamp."""
    from datetime import timedelta

    session = get_session()
    try:
        item = session.query(TriageQueueItem).filter(TriageQueueItem.id == item_id).first()
        if not item:
            return None

        item.status = "deferred"
        if until:
            item.deferred_until = datetime.fromisoformat(until)
        else:
            item.deferred_until = datetime.now(UTC) + timedelta(days=7)

        session.commit()
        return _item_to_dict(item)
    finally:
        session.close()


def dismiss_queue_item(item_id: str) -> dict[str, Any] | None:
    """Dismiss a triage queue item (mark as not needing review)."""
    session = get_session()
    try:
        item = session.query(TriageQueueItem).filter(TriageQueueItem.id == item_id).first()
        if not item:
            return None

        item.status = "dismissed"
        item.resolved_at = datetime.now(UTC)
        item.resolved_action = "dismissed"
        session.commit()
        return _item_to_dict(item)
    finally:
        session.close()


def get_queue_stats(*, naming_deployment: Any = _ALL_NAMING_DEPLOYMENTS) -> dict[str, Any]:
    """Get counts of queue items by type and status."""
    clear_paperless_import_deferrals()
    session = get_session()
    try:
        query = session.query(
            TriageQueueItem.item_type,
            TriageQueueItem.status,
            func.count(TriageQueueItem.id),
        )
        if naming_deployment is not _ALL_NAMING_DEPLOYMENTS:
            query = query.filter(_naming_deployment_filter(naming_deployment))
        rows = query.group_by(TriageQueueItem.item_type, TriageQueueItem.status).all()

        by_type: dict[str, int] = {}
        by_status: dict[str, int] = {}
        by_type_status: dict[str, dict[str, int]] = {}
        total = 0

        for item_type, status, count in rows:
            by_type[item_type] = by_type.get(item_type, 0) + count
            by_status[status] = by_status.get(status, 0) + count
            by_type_status.setdefault(item_type, {})[status] = count
            total += count

        return {
            "total": total,
            "by_type": by_type,
            "by_status": by_status,
            "by_type_status": by_type_status,
            "pending": by_status.get("pending", 0),
        }
    finally:
        session.close()


def count_queue_items(
    *,
    item_type: str | None = None,
    action_type: str | None = None,
    status: str = "pending",
    include_dismissed: bool = False,
    search: str | None = None,
    ocr_review_status: str | None = None,
    naming_deployment: Any = _ALL_NAMING_DEPLOYMENTS,
) -> int:
    """Count queue items matching one exact OWL-native view contract."""
    clear_paperless_import_deferrals()
    session = get_session()
    try:
        query = session.query(func.count(TriageQueueItem.id))
        if status == "resolved" and include_dismissed:
            query = query.filter(TriageQueueItem.status.in_(("resolved", "dismissed")))
        else:
            query = query.filter(TriageQueueItem.status == status)
        if naming_deployment is not _ALL_NAMING_DEPLOYMENTS:
            query = query.filter(_naming_deployment_filter(naming_deployment))
        if item_type is not None:
            query = query.filter(TriageQueueItem.item_type == item_type)
        if action_type:
            query = query.filter(
                TriageQueueItem.item_type == "action_classification",
                TriageQueueItem.metadata_json.like(f'%"action_type": "{action_type}"%'),
            )
        if search:
            needle = f"%{search.strip()}%"
            query = query.filter(
                TriageQueueItem.reason.ilike(needle)
                | TriageQueueItem.target_id.ilike(needle)
                | TriageQueueItem.metadata_json.ilike(needle)
            )
        if ocr_review_status:
            query = query.filter(
                TriageQueueItem.item_type == "ocr_quality_review",
                TriageQueueItem.metadata_json.like(f'%"review_status": "{ocr_review_status}"%'),
            )
        return int(query.scalar() or 0)
    finally:
        session.close()


def create_queue_item(
    *,
    item_type: str,
    source: str,
    target_type: str,
    target_id: str,
    reason: str | None = None,
    metadata: dict | None = None,
    priority: int = 50,
) -> dict[str, Any]:
    """Create a new triage queue item."""
    import json

    session = get_session()
    try:
        item = TriageQueueItem(
            item_type=item_type,
            source=source,
            target_type=target_type,
            target_id=target_id,
            reason=reason,
            metadata_json=json.dumps(metadata) if metadata else None,
            priority=priority,
        )
        session.add(item)
        session.commit()
        session.refresh(item)
        return _item_to_dict(item)
    finally:
        session.close()


def create_or_refresh_ocr_quality_review(
    *,
    document_id: int,
    reason: str,
    priority: int,
    metadata: dict[str, Any],
) -> tuple[dict[str, Any], bool]:
    """Create or refresh the one open OCR review for a document assessment."""
    session = get_session()
    try:
        latest = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "ocr_quality_review",
                TriageQueueItem.target_type == "document",
                TriageQueueItem.target_id == str(document_id),
            )
            .order_by(TriageQueueItem.created_at.desc())
            .first()
        )
        if latest is not None and latest.status in {"resolved", "dismissed"}:
            latest_metadata: dict[str, Any] = {}
            if latest.metadata_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    parsed = json.loads(latest.metadata_json)
                    if isinstance(parsed, dict):
                        latest_metadata = parsed
            if latest_metadata.get("assessment_id") == metadata.get(
                "assessment_id"
            ) and latest_metadata.get("assessed_at") == metadata.get("assessed_at"):
                return _item_to_dict(latest), False

        item = latest if latest is not None and latest.status in {"pending", "deferred"} else None
        created = item is None
        if item is None:
            item = TriageQueueItem(
                item_type="ocr_quality_review",
                priority=priority,
                status="pending",
                source="ocr_quality_assessment",
                target_type="document",
                target_id=str(document_id),
                reason=reason,
                metadata_json=json.dumps(metadata),
            )
            session.add(item)
        else:
            item.priority = priority
            item.reason = reason
            item.metadata_json = json.dumps(metadata)
        session.commit()
        session.refresh(item)
        return _item_to_dict(item), created
    finally:
        session.close()


def bulk_resolve_items(item_ids: list[str], action: str, payload: dict | None = None) -> int:
    """Resolve multiple triage queue items in a single transaction. Returns count of affected items."""
    import json

    session = get_session()
    try:
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.id.in_(item_ids),
                TriageQueueItem.status == "pending",
            )
            .all()
        )

        now = datetime.now(UTC)
        for item in items:
            item.status = "resolved"
            item.resolved_at = now
            item.resolved_action = action
            session.add(
                CorrectionEvent(
                    event_type=f"triage_{action}",
                    target_type=item.target_type,
                    target_id=item.target_id,
                    payload_json=json.dumps(payload or {}),
                )
            )

        session.commit()
        return len(items)
    finally:
        session.close()


def bulk_defer_items(item_ids: list[str], until: str | None = None) -> int:
    """Defer multiple triage queue items in a single transaction. Returns count of affected items."""
    from datetime import timedelta

    session = get_session()
    try:
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.id.in_(item_ids),
                TriageQueueItem.status == "pending",
            )
            .all()
        )

        defer_until = (
            datetime.fromisoformat(until) if until else datetime.now(UTC) + timedelta(days=7)
        )
        for item in items:
            item.status = "deferred"
            item.deferred_until = defer_until

        session.commit()
        return len(items)
    finally:
        session.close()


def bulk_dismiss_items(item_ids: list[str]) -> int:
    """Dismiss multiple triage queue items in a single transaction. Returns count of affected items."""
    session = get_session()
    try:
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.id.in_(item_ids),
                TriageQueueItem.status == "pending",
            )
            .all()
        )

        now = datetime.now(UTC)
        for item in items:
            item.status = "dismissed"
            item.resolved_at = now
            item.resolved_action = "dismissed"

        session.commit()
        return len(items)
    finally:
        session.close()


def bulk_confirm_by_threshold(min_confidence: int) -> int:
    """Confirm all pending EOB match items with score_pct >= threshold. Returns count of affected items."""
    import json

    session = get_session()
    try:
        # Get all pending eob_match_review items
        items = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.item_type == "eob_match_review",
                TriageQueueItem.status == "pending",
            )
            .all()
        )

        now = datetime.now(UTC)
        count = 0
        for item in items:
            meta = {}
            if item.metadata_json:
                try:
                    parsed = json.loads(item.metadata_json)
                    if isinstance(parsed, dict):
                        meta = parsed
                except (json.JSONDecodeError, TypeError):
                    continue
            score = meta.get("score_pct")
            if isinstance(score, (int, float)) and score >= min_confidence:
                item.status = "resolved"
                item.resolved_at = now
                item.resolved_action = "confirm"
                session.add(
                    CorrectionEvent(
                        event_type="triage_bulk_confirm_threshold",
                        target_type=item.target_type,
                        target_id=item.target_id,
                        payload_json=json.dumps(
                            {"min_confidence": min_confidence, "score_pct": score}
                        ),
                    )
                )
                count += 1

        session.commit()
        return count
    finally:
        session.close()


def undo_resolution(item_id: str) -> dict[str, Any] | None:
    """Undo a resolve/dismiss action — reset item back to pending."""
    session = get_session()
    try:
        item = session.query(TriageQueueItem).filter(TriageQueueItem.id == item_id).first()
        if not item:
            return None

        item.status = "pending"
        item.resolved_at = None
        item.resolved_action = None
        item.deferred_until = None
        session.commit()
        return _item_to_dict(item)
    finally:
        session.close()


# ------------------------------------------------------------------
# Helpers
# ------------------------------------------------------------------


def _item_to_dict(item: TriageQueueItem) -> dict[str, Any]:
    """Convert a TriageQueueItem to a plain dict for JSON serialization."""
    import json

    metadata = None
    if item.metadata_json:
        try:
            metadata = json.loads(item.metadata_json)
        except (json.JSONDecodeError, TypeError):
            metadata = item.metadata_json

    return {
        "id": item.id,
        "item_type": item.item_type,
        "priority": item.priority,
        "status": item.status,
        "source": item.source,
        "target_type": item.target_type,
        "target_id": item.target_id,
        "reason": item.reason,
        "metadata": metadata,
        "deferred_until": item.deferred_until.isoformat() if item.deferred_until else None,
        "resolved_at": item.resolved_at.isoformat() if item.resolved_at else None,
        "resolved_action": item.resolved_action,
        "created_at": item.created_at.isoformat() if item.created_at else None,
    }


# ------------------------------------------------------------------
# DocumentDuplicate CRUD
# ------------------------------------------------------------------


def _duplicate_to_dict(dup: DocumentDuplicate) -> dict[str, Any]:
    """Convert a DocumentDuplicate to a plain dict for JSON serialization."""
    import json

    breakdown = None
    if dup.breakdown_json:
        try:
            breakdown = json.loads(dup.breakdown_json)
        except (json.JSONDecodeError, TypeError):
            breakdown = dup.breakdown_json

    return {
        "id": dup.id,
        "doc_a_id": dup.doc_a_id,
        "doc_b_id": dup.doc_b_id,
        "similarity_score": dup.similarity_score,
        "breakdown": breakdown,
        "status": dup.status,
        "primary_doc_id": dup.primary_doc_id,
        "resolved_at": dup.resolved_at.isoformat() if dup.resolved_at else None,
        "created_at": dup.created_at.isoformat() if dup.created_at else None,
    }


def create_duplicate_pair(
    *,
    doc_a_id: int,
    doc_b_id: int,
    similarity_score: float,
    breakdown: dict | None = None,
) -> dict[str, Any]:
    """Create a new duplicate pair record."""
    import json

    if doc_a_id == doc_b_id:
        raise ValueError(
            f"Cannot create duplicate pair: doc_a_id and doc_b_id are the same ({doc_a_id})"
        )

    session = get_session()
    try:
        dup = DocumentDuplicate(
            doc_a_id=doc_a_id,
            doc_b_id=doc_b_id,
            similarity_score=similarity_score,
            breakdown_json=json.dumps(breakdown) if breakdown else None,
        )
        session.add(dup)
        session.commit()
        session.refresh(dup)
        return _duplicate_to_dict(dup)
    finally:
        session.close()


def list_duplicate_pairs(
    *,
    status: str | None = None,
    limit: int = 50,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """List duplicate pairs with optional status filter."""
    session = get_session()
    try:
        query = session.query(DocumentDuplicate)
        if status:
            query = query.filter(DocumentDuplicate.status == status)
        else:
            query = query.filter(DocumentDuplicate.status == "pending")
        query = query.order_by(DocumentDuplicate.similarity_score.desc())
        pairs = query.offset(offset).limit(limit).all()
        return [_duplicate_to_dict(p) for p in pairs]
    finally:
        session.close()


def get_duplicate_pair(pair_id: str) -> dict[str, Any] | None:
    """Get a single duplicate pair by ID."""
    session = get_session()
    try:
        dup = session.query(DocumentDuplicate).filter(DocumentDuplicate.id == pair_id).first()
        return _duplicate_to_dict(dup) if dup else None
    finally:
        session.close()


def resolve_duplicate_pair(
    pair_id: str,
    resolution: str,
    primary_doc_id: int | None = None,
) -> dict[str, Any] | None:
    """Resolve a duplicate pair with the given resolution status."""
    import json

    session = get_session()
    try:
        dup = session.query(DocumentDuplicate).filter(DocumentDuplicate.id == pair_id).first()
        if not dup:
            return None

        dup.status = resolution
        dup.primary_doc_id = primary_doc_id
        dup.resolved_at = datetime.now(UTC)

        # Record correction event
        event = CorrectionEvent(
            event_type=f"duplicate_{resolution}",
            target_type="document_duplicate",
            target_id=pair_id,
            payload_json=json.dumps(
                {
                    "resolution": resolution,
                    "primary_doc_id": primary_doc_id,
                    "doc_a_id": dup.doc_a_id,
                    "doc_b_id": dup.doc_b_id,
                }
            ),
        )
        session.add(event)
        session.commit()
        return _duplicate_to_dict(dup)
    finally:
        session.close()


def start_document_deletion(
    document_id: int, deployment_id: str, impact: dict[str, Any], origin: str
) -> str:
    """Persist an attempt before making the destructive Paperless request."""
    session = get_session()
    try:
        event = CorrectionEvent(
            event_type="document_deleted",
            target_type="paperless_document",
            target_id=str(document_id),
            payload_json=json.dumps(
                {
                    "source": "owl",
                    "deployment_id": deployment_id,
                    "status": "started",
                    "origin": origin,
                    **impact,
                }
            ),
        )
        session.add(event)
        session.commit()
        return event.id
    finally:
        session.close()


def update_document_deletion(event_id: str, **changes: Any) -> None:
    session = get_session()
    try:
        event = session.query(CorrectionEvent).filter_by(id=event_id).one()
        payload = json.loads(event.payload_json)
        payload.update(changes)
        now = datetime.now(UTC).isoformat()
        payload["updated_at"] = now
        if "status" in changes:
            payload[f"{changes['status']}_at"] = now
        event.payload_json = json.dumps(payload, sort_keys=True)
        session.commit()
    finally:
        session.close()


def claim_document_restore(event_id: str, deployment_id: str) -> int:
    """Claim the current completed deletion, once, for its original deployment."""
    session = get_session()
    try:
        event = (
            session.query(CorrectionEvent)
            .filter_by(id=event_id, event_type="document_deleted", target_type="paperless_document")
            .first()
        )
        if not event:
            raise ValueError("Deletion history entry not found.")
        payload = json.loads(event.payload_json)
        restorable = payload.get("status") == "completed" or (
            payload.get("status") == "cleanup_failed" and "paperless_deleted_at" in payload
        )
        if payload.get("deployment_id") != deployment_id or not restorable:
            raise ValueError("This deletion is not available for automatic restoration.")
        newer = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.event_type == "document_deleted",
                CorrectionEvent.target_type == "paperless_document",
                CorrectionEvent.target_id == event.target_id,
                CorrectionEvent.created_at > event.created_at,
            )
            .all()
        )
        if any(
            (data := json.loads(item.payload_json)).get("deployment_id") in (None, deployment_id)
            and data.get("status") not in {"already_missing", "blocked"}
            for item in newer
        ):
            raise ValueError("A newer deletion exists. Review the most recent history entry.")
        old_payload = event.payload_json
        now = datetime.now(UTC).isoformat()
        payload.update(status="restoring", restoring_at=now, updated_at=now)
        changed = (
            session.query(CorrectionEvent)
            .filter(CorrectionEvent.id == event_id, CorrectionEvent.payload_json == old_payload)
            .update({CorrectionEvent.payload_json: json.dumps(payload, sort_keys=True)})
        )
        if changed != 1:
            raise ValueError("This deletion is already being restored. Refresh history.")
        session.commit()
        return int(event.target_id)
    finally:
        session.close()


def record_document_deletion(
    document_id: int,
    payload: dict[str, Any],
    action_ids: list[int],
    event_id: str | None = None,
) -> None:
    """Drop open review work for a deleted document and record the deletion.

    Resolved duplicate decisions and relationships are kept, since the document can be restored.
    """
    session = get_session()
    try:
        pairs = (
            session.query(DocumentDuplicate)
            .filter(
                (DocumentDuplicate.doc_a_id == document_id)
                | (DocumentDuplicate.doc_b_id == document_id),
                DocumentDuplicate.status == "pending",
            )
            .all()
        )
        pair_ids = [pair.id for pair in pairs]
        session.query(TriageQueueItem).filter(
            TriageQueueItem.status.in_(["pending", "deferred"]),
            (
                (TriageQueueItem.target_type == "document_duplicate")
                & TriageQueueItem.target_id.in_(pair_ids)
            )
            | (
                (TriageQueueItem.target_type == "document")
                & (TriageQueueItem.target_id == str(document_id))
            )
            | (
                (TriageQueueItem.target_type == "action")
                & TriageQueueItem.target_id.in_([str(action_id) for action_id in action_ids])
            ),
        ).update(
            {
                "status": "dismissed",
                "resolved_at": datetime.now(UTC),
                "resolved_action": "document_deleted",
            },
            synchronize_session=False,
        )
        for pair in pairs:
            session.delete(pair)
        session.query(DocumentComparisonAnalysis).filter(
            (DocumentComparisonAnalysis.low_id == document_id)
            | (DocumentComparisonAnalysis.high_id == document_id)
        ).delete(synchronize_session=False)
        for model in (RelationshipSuggestionSnapshot, RelationshipPrefetchState):
            session.query(model).filter(model.document_id == document_id).delete(
                synchronize_session=False
            )
        if event_id:
            event = session.query(CorrectionEvent).filter_by(id=event_id).one()
            data = json.loads(event.payload_json)
            now = datetime.now(UTC).isoformat()
            data.update(payload, updated_at=now)
            data[f"{payload['status']}_at"] = now
            event.payload_json = json.dumps(data, sort_keys=True)
            event.paperless_synced = 1
            event.paperless_synced_at = datetime.now(UTC)
        else:
            session.add(
                CorrectionEvent(
                    event_type="document_deleted",
                    target_type="paperless_document",
                    target_id=str(document_id),
                    payload_json=json.dumps(payload, sort_keys=True),
                    paperless_synced=1,
                    paperless_synced_at=datetime.now(UTC),
                )
            )
        session.commit()
    finally:
        session.close()


def find_existing_duplicate_pair(doc_a_id: int, doc_b_id: int) -> dict[str, Any] | None:
    """Check if a duplicate pair already exists for the two document IDs (in either order)."""
    session = get_session()
    try:
        dup = (
            session.query(DocumentDuplicate)
            .filter(
                (
                    (DocumentDuplicate.doc_a_id == doc_a_id)
                    & (DocumentDuplicate.doc_b_id == doc_b_id)
                )
                | (
                    (DocumentDuplicate.doc_a_id == doc_b_id)
                    & (DocumentDuplicate.doc_b_id == doc_a_id)
                )
            )
            .first()
        )
        return _duplicate_to_dict(dup) if dup else None
    finally:
        session.close()


def _correction_to_dict(c: ExtractionCorrection) -> dict[str, Any]:
    """Convert an ExtractionCorrection to a plain dict for JSON serialization."""
    import json

    source_region = None
    if c.source_region_json:
        try:
            source_region = json.loads(c.source_region_json)
        except (json.JSONDecodeError, TypeError):
            source_region = c.source_region_json

    return {
        "id": c.id,
        "document_id": c.document_id,
        "field_name": c.field_name,
        "original_value": c.original_value,
        "corrected_value": c.corrected_value,
        "confidence": c.confidence,
        "correction_type": c.correction_type,
        "source_region": source_region,
        "correspondent": c.correspondent,
        "label_anchor": c.label_anchor,
        "notes": c.notes,
        "created_at": c.created_at.isoformat() if c.created_at else None,
        "created_by": c.created_by,
    }


# ------------------------------------------------------------------
# Extraction Correction CRUD
# ------------------------------------------------------------------


def create_extraction_correction(
    *,
    document_id: int,
    field_name: str,
    original_value: str | None = None,
    corrected_value: str | None = None,
    confidence: float | None = None,
    correction_type: str,
    source_region: dict | None = None,
    correspondent: str | None = None,
    label_anchor: str | None = None,
    notes: str | None = None,
) -> dict[str, Any]:
    """Create an extraction correction record.

    ``correspondent`` and ``label_anchor`` are resolved/derived by the caller (typically
    the metadata correction API, which has Paperless access) — see issue #171. Passing
    them lets later correspondent+field hint lookups stay pure local DB reads.
    """
    import json

    session = get_session()
    try:
        correction = ExtractionCorrection(
            document_id=document_id,
            field_name=field_name,
            original_value=original_value,
            corrected_value=corrected_value,
            confidence=confidence,
            correction_type=correction_type,
            source_region_json=json.dumps(source_region) if source_region else None,
            correspondent=correspondent,
            label_anchor=label_anchor,
            notes=notes,
        )
        session.add(correction)
        session.commit()
        session.refresh(correction)
        return _correction_to_dict(correction)
    finally:
        session.close()


def get_corrections_for_documents(document_ids: set[int]) -> dict[int, list[dict[str, Any]]]:
    """Get extraction corrections for several documents in one query, newest first."""
    grouped: dict[int, list[dict[str, Any]]] = {}
    if not document_ids:
        return grouped
    session = get_session()
    try:
        rows = (
            session.query(ExtractionCorrection)
            .filter(ExtractionCorrection.document_id.in_(document_ids))
            .order_by(ExtractionCorrection.created_at.desc())
        )
        for row in rows:
            grouped.setdefault(row.document_id, []).append(_correction_to_dict(row))
        return grouped
    finally:
        session.close()


def get_corrections_for_document(document_id: int) -> list[dict[str, Any]]:
    """Get all extraction corrections for a document, newest first."""
    session = get_session()
    try:
        rows = (
            session.query(ExtractionCorrection)
            .filter(ExtractionCorrection.document_id == document_id)
            .order_by(ExtractionCorrection.created_at.desc())
            .all()
        )
        return [_correction_to_dict(c) for c in rows]
    finally:
        session.close()


def has_correction_for_field(document_id: int, field_name: str) -> bool:
    """Return True if any correction/confirmation exists for document_id+field_name.

    Used to guard automated writeback pipelines (Paperless enrichment, account
    number extraction, etc.) from clobbering a user-submitted correction —
    once a field has been corrected or confirmed it is authoritative and
    automated passes should skip it.
    """
    session = get_session()
    try:
        exists = (
            session.query(ExtractionCorrection.id)
            .filter(
                ExtractionCorrection.document_id == document_id,
                ExtractionCorrection.field_name == field_name,
            )
            .first()
        )
        return exists is not None
    finally:
        session.close()


def save_metadata_extraction_run(
    *,
    document_id: int,
    correspondent_id: int | None,
    status: str,
    attempted_at: datetime,
    completed_at: datetime | None,
    result_json: str | None,
    error: str | None = None,
) -> None:
    """Replace the latest metadata-only extraction status and result for a document."""
    session = get_session()
    try:
        run = session.get(MetadataExtractionRun, document_id)
        if run is None:
            run = MetadataExtractionRun(document_id=document_id)
            session.add(run)
        run.correspondent_id = correspondent_id
        run.status = status
        run.attempted_at = attempted_at
        run.completed_at = completed_at
        run.result_json = result_json
        run.error = error
        session.commit()
    finally:
        session.close()


def get_metadata_extraction_run(document_id: int) -> dict[str, Any] | None:
    """Return the latest metadata-only extraction status and stored result."""
    session = get_session()
    try:
        run = session.get(MetadataExtractionRun, document_id)
        if run is None:
            return None
        return {
            "document_id": run.document_id,
            "correspondent_id": run.correspondent_id,
            "status": run.status,
            "attempted_at": run.attempted_at.isoformat() if run.attempted_at else None,
            "completed_at": run.completed_at.isoformat() if run.completed_at else None,
            "result_json": run.result_json,
            "error": run.error,
        }
    finally:
        session.close()


def list_recent_corrections(
    *,
    limit: int = 100,
    offset: int = 0,
    correction_type: str | None = None,
    field_name: str | None = None,
) -> list[dict[str, Any]]:
    """List recent extraction corrections for training data export."""
    session = get_session()
    try:
        query = session.query(ExtractionCorrection)
        if correction_type:
            query = query.filter(ExtractionCorrection.correction_type == correction_type)
        if field_name:
            query = query.filter(ExtractionCorrection.field_name == field_name)
        query = query.order_by(ExtractionCorrection.created_at.desc())
        rows = query.offset(offset).limit(limit).all()
        return [_correction_to_dict(c) for c in rows]
    finally:
        session.close()


# ------------------------------------------------------------------
# Correspondent-keyed correction hints (issue #171)
# ------------------------------------------------------------------

# Correction types that represent a human-confirmed-correct value, safe to use as a
# basis for biasing future extraction. 'added' (fully-automated writes with no human
# review) is deliberately excluded.
_HINT_CORRECTION_TYPES = ("corrected", "confirmed")


def list_corrections_for_correspondent(
    correspondent: str,
    field_name: str,
    *,
    correction_type: tuple[str, ...] = _HINT_CORRECTION_TYPES,
    limit: int = 100,
) -> list[dict[str, Any]]:
    """List corrections for a specific correspondent + field, newest first."""
    session = get_session()
    try:
        query = session.query(ExtractionCorrection).filter(
            ExtractionCorrection.field_name == field_name,
            ExtractionCorrection.correspondent == correspondent,
        )
        if correction_type:
            query = query.filter(ExtractionCorrection.correction_type.in_(correction_type))
        rows = query.order_by(ExtractionCorrection.created_at.desc()).limit(limit).all()
        return [_correction_to_dict(c) for c in rows]
    finally:
        session.close()


def group_corrections_by_correspondent(
    field_name: str,
    *,
    correction_type: tuple[str, ...] = _HINT_CORRECTION_TYPES,
    limit: int = 1000,
) -> dict[str, list[dict[str, Any]]]:
    """Group stored corrections for ``field_name`` by resolved correspondent name.

    Only rows with a resolved ``correspondent`` (captured at correction-save time via
    Paperless — see ``create_extraction_correction``) are included; corrections saved
    before that lookup existed, or where resolution failed, are excluded.
    """
    session = get_session()
    try:
        rows = (
            session.query(ExtractionCorrection)
            .filter(
                ExtractionCorrection.field_name == field_name,
                ExtractionCorrection.correction_type.in_(correction_type),
                ExtractionCorrection.correspondent.isnot(None),
            )
            .order_by(ExtractionCorrection.created_at.desc())
            .limit(limit)
            .all()
        )
        grouped: dict[str, list[dict[str, Any]]] = {}
        for row in rows:
            grouped.setdefault(row.correspondent, []).append(_correction_to_dict(row))
        return grouped
    finally:
        session.close()


def get_latest_label_anchor(correspondent: str | None, field_name: str) -> str | None:
    """Return the most recent label anchor recorded for correspondent + field, if any.

    This is the read path used by the extraction bias heuristics — a plain indexed DB
    query with no Paperless calls, so it's cheap enough to run per document.
    """
    if not correspondent:
        return None
    session = get_session()
    try:
        row = (
            session.query(ExtractionCorrection)
            .filter(
                ExtractionCorrection.field_name == field_name,
                ExtractionCorrection.correspondent == correspondent,
                ExtractionCorrection.correction_type.in_(_HINT_CORRECTION_TYPES),
                ExtractionCorrection.label_anchor.isnot(None),
            )
            .order_by(ExtractionCorrection.created_at.desc())
            .first()
        )
        return row.label_anchor if row else None
    finally:
        session.close()


# ------------------------------------------------------------------
# Dashboard stats helpers
# ------------------------------------------------------------------


def get_dashboard_stats(*, naming_deployment: Any = _ALL_NAMING_DEPLOYMENTS) -> dict[str, Any]:
    """Aggregate dashboard metrics: key stats, queue breakdown, and activity summary."""
    from datetime import timedelta

    session = get_session()
    try:
        now = datetime.now(UTC)
        month_ago = now - timedelta(days=30)

        visibility = (
            _naming_deployment_filter(naming_deployment)
            if naming_deployment is not _ALL_NAMING_DEPLOYMENTS
            else True
        )
        # Pending count
        pending = (
            session.query(TriageQueueItem)
            .filter(TriageQueueItem.status == "pending", visibility)
            .count()
        )

        # Triaged this month (resolved items)
        triaged_this_month = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.status == "resolved",
                TriageQueueItem.resolved_at >= month_ago,
                visibility,
            )
            .count()
        )

        # Queue breakdown by type (pending only)
        type_rows = (
            session.query(TriageQueueItem.item_type, func.count(TriageQueueItem.id))
            .filter(TriageQueueItem.status == "pending", visibility)
            .group_by(TriageQueueItem.item_type)
            .all()
        )
        queue_breakdown = [{"type": t, "count": c} for t, c in type_rows]

        # Status breakdown
        status_rows = (
            session.query(TriageQueueItem.status, func.count(TriageQueueItem.id))
            .filter(visibility)
            .group_by(TriageQueueItem.status)
            .all()
        )
        by_status = dict(status_rows)

        # Correction events count (for accuracy calculation)
        total_corrections = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.undone == 0,
            )
            .count()
        )

        confirmed_corrections = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.event_type.in_(["triage_confirm", "triage_bulk_confirm_threshold"]),
                CorrectionEvent.undone == 0,
            )
            .count()
        )

        return {
            "pending_count": pending,
            "triaged_this_month": triaged_this_month,
            "queue_breakdown": queue_breakdown,
            "by_status": by_status,
            "total_corrections": total_corrections,
            "confirmed_corrections": confirmed_corrections,
        }
    finally:
        session.close()


def get_activity_feed(limit: int = 20) -> list[dict[str, Any]]:
    """Get recent correction events for the activity feed."""
    import json

    session = get_session()
    try:
        events = (
            session.query(CorrectionEvent)
            .filter(CorrectionEvent.undone == 0)
            .order_by(CorrectionEvent.created_at.desc())
            .limit(limit)
            .all()
        )
        result = []
        for e in events:
            payload = {}
            if e.payload_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    payload = json.loads(e.payload_json)
            result.append(
                {
                    "id": e.id,
                    "event_type": e.event_type,
                    "target_type": e.target_type,
                    "target_id": e.target_id,
                    "payload": payload,
                    "paperless_synced": bool(e.paperless_synced),
                    "created_at": e.created_at.isoformat() if e.created_at else None,
                    "created_by": e.created_by,
                }
            )
        return result
    finally:
        session.close()


def get_match_rate_trend(months: int = 6) -> list[dict[str, Any]]:
    """Calculate match rate trend by month from correction events.

    Uses a single query with in-Python bucketing to avoid N+1 query overhead.
    """
    from datetime import timedelta

    session = get_session()
    try:
        now = datetime.now(UTC)
        earliest = now - timedelta(days=30 * months)

        # Single query: fetch all relevant events in the time window
        events = (
            session.query(CorrectionEvent.event_type, CorrectionEvent.created_at)
            .filter(
                CorrectionEvent.created_at >= earliest,
                CorrectionEvent.event_type.in_(
                    [
                        "triage_confirm",
                        "triage_reject",
                        "triage_bulk_confirm_threshold",
                    ]
                ),
                CorrectionEvent.undone == 0,
            )
            .all()
        )

        # Build month buckets
        confirm_types = {"triage_confirm", "triage_bulk_confirm_threshold"}
        buckets: dict[int, dict[str, int]] = {}
        for i in range(months):
            buckets[i] = {"total": 0, "confirmed": 0}

        for event_type, created_at in events:
            if created_at is None:
                continue
            days_ago = (now - created_at).days
            bucket_idx = months - 1 - (days_ago // 30)
            if 0 <= bucket_idx < months:
                buckets[bucket_idx]["total"] += 1
                if event_type in confirm_types:
                    buckets[bucket_idx]["confirmed"] += 1

        trend = []
        for i in range(months):
            month_start = now - timedelta(days=30 * (months - i))
            total = buckets[i]["total"]
            confirmed = buckets[i]["confirmed"]
            rate = round((confirmed / total * 100) if total > 0 else 0)
            trend.append(
                {
                    "month": month_start.strftime("%b"),
                    "rate": rate,
                    "confirmed": confirmed,
                    "total": total,
                }
            )
        return trend
    finally:
        session.close()


# ------------------------------------------------------------------
# Correction history CRUD
# ------------------------------------------------------------------


def list_correction_events(
    *,
    limit: int = 50,
    offset: int = 0,
    event_type: str | None = None,
    target_type: str | None = None,
    include_undone: bool = False,
) -> list[dict[str, Any]]:
    """List correction events for the history view."""
    import json

    session = get_session()
    try:
        query = session.query(CorrectionEvent)
        if not include_undone:
            query = query.filter(CorrectionEvent.undone == 0)
        if event_type:
            # Match related event types (e.g. triage_confirm also matches bulk_confirm_threshold)
            if event_type == "triage_confirm":
                query = query.filter(
                    CorrectionEvent.event_type.in_(
                        ["triage_confirm", "triage_bulk_confirm_threshold"]
                    )
                )
            else:
                query = query.filter(CorrectionEvent.event_type == event_type)
        if target_type:
            query = query.filter(CorrectionEvent.target_type == target_type)
        query = query.order_by(CorrectionEvent.created_at.desc())
        events = query.offset(offset).limit(limit).all()

        result = []
        for e in events:
            payload = {}
            if e.payload_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    payload = json.loads(e.payload_json)
            result.append(
                {
                    "id": e.id,
                    "event_type": e.event_type,
                    "target_type": e.target_type,
                    "target_id": e.target_id,
                    "payload": payload,
                    "paperless_synced": bool(e.paperless_synced),
                    "paperless_synced_at": e.paperless_synced_at.isoformat()
                    if e.paperless_synced_at
                    else None,
                    "undone": bool(e.undone),
                    "undone_at": e.undone_at.isoformat() if e.undone_at else None,
                    "created_at": e.created_at.isoformat() if e.created_at else None,
                    "created_by": e.created_by,
                }
            )
        return result
    finally:
        session.close()


def undo_correction_event(event_id: str) -> dict[str, Any] | None:
    """Mark a correction event as undone and revert the corresponding queue item to pending."""
    import json

    session = get_session()
    try:
        event = session.query(CorrectionEvent).filter(CorrectionEvent.id == event_id).first()
        if not event:
            return None
        if event.event_type == "document_deleted":
            raise ValueError(
                "A document deletion must be restored in Paperless, not marked undone."
            )

        # Guard: already undone
        if event.undone:
            payload = {}
            if event.payload_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    payload = json.loads(event.payload_json)
            return {
                "id": event.id,
                "event_type": event.event_type,
                "target_type": event.target_type,
                "target_id": event.target_id,
                "payload": payload,
                "undone": True,
                "undone_at": event.undone_at.isoformat() if event.undone_at else None,
                "created_at": event.created_at.isoformat() if event.created_at else None,
                "already_undone": True,
            }

        event.undone = 1
        event.undone_at = datetime.now(UTC)

        # Revert the corresponding triage queue item back to pending
        queue_item = (
            session.query(TriageQueueItem)
            .filter(
                TriageQueueItem.target_type == event.target_type,
                TriageQueueItem.target_id == event.target_id,
                TriageQueueItem.status.in_(["resolved", "dismissed"]),
            )
            .first()
        )
        if queue_item:
            queue_item.status = "pending"
            queue_item.resolved_at = None
            queue_item.resolved_action = None

        session.commit()

        payload = {}
        if event.payload_json:
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                payload = json.loads(event.payload_json)

        return {
            "id": event.id,
            "event_type": event.event_type,
            "target_type": event.target_type,
            "target_id": event.target_id,
            "payload": payload,
            "undone": True,
            "undone_at": event.undone_at.isoformat() if event.undone_at else None,
            "created_at": event.created_at.isoformat() if event.created_at else None,
            "queue_item_reverted": queue_item is not None,
        }
    finally:
        session.close()


def mark_correction_synced(event_id: str) -> bool:
    """Mark a correction event as synced to Paperless. Returns True if found."""
    session = get_session()
    try:
        event = session.query(CorrectionEvent).filter(CorrectionEvent.id == event_id).first()
        if not event:
            return False
        event.paperless_synced = 1
        event.paperless_synced_at = datetime.now(UTC)
        session.commit()
        return True
    finally:
        session.close()


def create_policy_correction_event(
    *,
    document_id: int,
    actor: str,
    payload: dict[str, Any],
) -> str:
    """Create a pending policy-correction audit event before mutating Paperless."""
    session = get_session()
    try:
        event = CorrectionEvent(
            event_type="paperless_policy_correction",
            target_type="paperless_document",
            target_id=str(document_id),
            payload_json=json.dumps(payload, sort_keys=True, separators=(",", ":")),
            created_by=actor,
        )
        session.add(event)
        session.commit()
        return event.id
    finally:
        session.close()


def get_policy_correction_event(event_id: str) -> dict[str, Any] | None:
    """Return one successful policy correction eligible for bounded undo."""
    session = get_session()
    try:
        event = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.id == event_id,
                CorrectionEvent.event_type == "paperless_policy_correction",
            )
            .first()
        )
        if event is None:
            return None
        return {
            "id": event.id,
            "target_id": event.target_id,
            "payload": json.loads(event.payload_json),
            "paperless_synced": bool(event.paperless_synced),
            "undone": bool(event.undone),
        }
    finally:
        session.close()


def complete_policy_correction_undo(
    event_id: str,
    *,
    actor: str,
    payload: dict[str, Any],
) -> str:
    """Mark a policy correction undone and append its explicit undo audit event."""
    session = get_session()
    try:
        event = (
            session.query(CorrectionEvent)
            .filter(
                CorrectionEvent.id == event_id,
                CorrectionEvent.event_type == "paperless_policy_correction",
            )
            .first()
        )
        if event is None:
            raise KeyError("policy_correction_not_found")
        if event.undone:
            raise ValueError("policy_correction_already_undone")
        event.undone = 1
        event.undone_at = datetime.now(UTC)
        undo_event = CorrectionEvent(
            event_type="paperless_policy_correction_undo",
            target_type=event.target_type,
            target_id=event.target_id,
            payload_json=json.dumps(payload, sort_keys=True, separators=(",", ":")),
            paperless_synced=1,
            paperless_synced_at=datetime.now(UTC),
            created_by=actor,
        )
        session.add(undo_event)
        session.commit()
        return undo_event.id
    finally:
        session.close()


# ------------------------------------------------------------------
# Notification config CRUD
# ------------------------------------------------------------------


def get_notification_configs() -> list[dict[str, Any]]:
    """Get all notification channel configurations."""
    import json

    session = get_session()
    try:
        rows = session.query(NotificationConfig).all()
        result = []
        for r in rows:
            config = {}
            if r.config_json:
                with contextlib.suppress(json.JSONDecodeError, TypeError):
                    config = json.loads(r.config_json)
            result.append(
                {
                    "id": r.id,
                    "channel": r.channel,
                    "enabled": bool(r.enabled),
                    "config": config,
                    "updated_at": r.updated_at.isoformat() if r.updated_at else None,
                }
            )
        return result
    finally:
        session.close()


def upsert_notification_config(
    channel: str, *, enabled: bool = True, config: dict | None = None
) -> dict[str, Any]:
    """Create or update a notification channel configuration."""
    import json

    session = get_session()
    try:
        row = (
            session.query(NotificationConfig).filter(NotificationConfig.channel == channel).first()
        )
        if row:
            row.enabled = 1 if enabled else 0
            if config is not None:
                row.config_json = json.dumps(config)
            row.updated_at = datetime.now(UTC)
        else:
            row = NotificationConfig(
                channel=channel,
                enabled=1 if enabled else 0,
                config_json=json.dumps(config) if config else None,
            )
            session.add(row)
        session.commit()
        session.refresh(row)

        parsed_config = {}
        if row.config_json:
            with contextlib.suppress(json.JSONDecodeError, TypeError):
                parsed_config = json.loads(row.config_json)

        return {
            "id": row.id,
            "channel": row.channel,
            "enabled": bool(row.enabled),
            "config": parsed_config,
            "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        }
    finally:
        session.close()


# ------------------------------------------------------------------
# Triage settings CRUD
# ------------------------------------------------------------------


def get_triage_setting(key: str, default: str | None = None) -> str | None:
    """Read a single triage setting by key. Returns *default* if not set."""
    session = get_session()
    try:
        row = session.query(TriageSetting).filter(TriageSetting.key == key).first()
        return row.value if row else default
    finally:
        session.close()


def get_comparison_analysis(low_id: int, high_id: int) -> dict[str, Any] | None:
    """Return the saved AI comparison for an ordered document pair."""
    session = get_session()
    try:
        row = session.get(DocumentComparisonAnalysis, (low_id, high_id))
        if row is None:
            return None
        return {
            "low_hash": row.low_hash,
            "high_hash": row.high_hash,
            "model": row.model,
            "prompt_version": row.prompt_version,
            "result": json.loads(row.result_json),
            "page_counts": json.loads(row.page_counts_json),
            "analyzed_at": row.analyzed_at.replace(tzinfo=UTC).isoformat(),
        }
    finally:
        session.close()


def save_comparison_analysis(
    *,
    low_id: int,
    high_id: int,
    low_hash: str,
    high_hash: str,
    model: str,
    prompt_version: str,
    result: dict[str, Any],
    page_counts: list[int],
) -> None:
    """Replace the saved AI comparison for an ordered document pair."""
    session = get_session()
    try:
        row = session.get(DocumentComparisonAnalysis, (low_id, high_id))
        if row is None:
            row = DocumentComparisonAnalysis(low_id=low_id, high_id=high_id)
            session.add(row)
        row.low_hash = low_hash
        row.high_hash = high_hash
        row.model = model
        row.prompt_version = prompt_version
        row.result_json = json.dumps(result)
        row.page_counts_json = json.dumps(page_counts)
        row.analyzed_at = datetime.now(UTC)
        session.commit()
    finally:
        session.close()


def set_triage_setting(key: str, value: str) -> dict[str, Any]:
    """Create or update a triage setting. Returns the saved key/value pair."""
    session = get_session()
    try:
        row = session.query(TriageSetting).filter(TriageSetting.key == key).first()
        if row:
            row.value = value
            row.updated_at = datetime.now(UTC)
        else:
            row = TriageSetting(key=key, value=value)
            session.add(row)
        session.commit()
        return {
            "key": row.key,
            "value": row.value,
            "updated_at": row.updated_at.isoformat() if row.updated_at else None,
        }
    finally:
        session.close()


def get_all_triage_settings() -> dict[str, str]:
    """Return all triage settings as a plain dict."""
    session = get_session()
    try:
        rows = session.query(TriageSetting).all()
        return {r.key: r.value for r in rows}
    finally:
        session.close()
