"""Database models and connection management."""

import uuid
from datetime import UTC, datetime

from sqlalchemy import (
    JSON,
    Boolean,
    Column,
    Date,
    DateTime,
    Float,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
    create_engine,
    event,
    text,
)
from sqlalchemy.ext.hybrid import hybrid_property
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker

from .config import settings

# Valid action statuses (lifecycle states)
VALID_STATUSES = {
    "pending",
    "acknowledged",
    "completed",
    "snoozed",
    "dismissed",
    "not_an_action",
    "source_deleted",
}

# 3-tier severity model (derived from urgency for display)
VALID_SEVERITIES = {"critical", "focus", "safe"}

# Action types that may be newly inferred or selected by a user.
ACTIONABLE_ACTION_TYPES = {
    "PAY",
    "RESPOND",
    "REVIEW",
    "SHARE",
    "SCHEDULE",
    "SIGN",
    "CANCEL",
    "RENEW",
    "DISPUTE",
    "TASK",
}
LEGACY_FILING_ACTION_TYPES = {"FILE", "ARCHIVE"}
VALID_ACTION_TYPES = ACTIONABLE_ACTION_TYPES | LEGACY_FILING_ACTION_TYPES


class Base(DeclarativeBase):
    pass


class Obligation(Base):
    """A real-world obligation represented by one Action Queue action and many documents."""

    __tablename__ = "obligations"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    identity_key = Column(String, nullable=True, index=True)
    primary_action_id = Column(Integer, nullable=True, index=True)
    authoritative_document_id = Column(Integer, nullable=True, index=True)
    relationship_explanation = Column(Text, nullable=True)
    relationship_rules = Column(JSON, nullable=True)
    status = Column(String, nullable=False, default="open", index=True)
    completion_suggested = Column(Boolean, nullable=False, default=False)
    suggestion_reason = Column(Text, nullable=True)
    expected_amount_minor = Column(Integer, nullable=True)
    currency = Column(String, nullable=True)
    revision = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class Action(Base):
    """An action recommendation extracted from a Paperless document."""

    __tablename__ = "actions"

    id = Column(Integer, primary_key=True, autoincrement=True)
    document_id = Column(Integer, nullable=False, index=True)
    document_title = Column(String, nullable=False)
    action_type = Column(String, nullable=False)
    title = Column(String, nullable=False)
    summary = Column(Text)
    due_date = Column(Date, nullable=True)
    amount = Column(Float, nullable=True)
    item_type = Column(String, nullable=True)
    item_identifier = Column(String, nullable=True)
    currency = Column(String, nullable=True)
    paid_date = Column(Date, nullable=True)
    document_amount = Column(Float, nullable=True)
    document_due_date = Column(Date, nullable=True)
    document_amount_overridden = Column(Boolean, nullable=False, default=False)
    document_due_date_overridden = Column(Boolean, nullable=False, default=False)
    urgency = Column(String, default="LOW")  # CRITICAL, HIGH, MEDIUM, LOW
    severity = Column(String, default="safe")  # critical, focus, safe (3-tier display bucket)
    confidence = Column(Integer, default=0)
    risk_score = Column(Integer, default=0)  # 0-100 composite risk score
    status = Column(
        String, default="pending", index=True
    )  # pending, acknowledged, completed, snoozed, dismissed, not_an_action
    last_synced_status = Column(String, nullable=True)  # What we last wrote to Paperless
    correspondent = Column(String, nullable=True)
    payee_or_owner = Column(String, nullable=True)
    reference = Column(String, nullable=True)
    origin = Column(String, nullable=False, default="inferred")
    document_date = Column(Date, nullable=True)  # Paperless "created" date (document date)
    document_type = Column(String, nullable=True)  # Paperless document type name
    tags = Column(JSON, nullable=True)  # Paperless tags as JSON array of strings
    extracted_data = Column(JSON, nullable=True)  # Full extraction payload from Ollama
    ai_reasoning = Column(Text, nullable=True)
    recommended_cta = Column(
        String, nullable=True
    )  # AI-recommended call-to-action (e.g., "pay-online", "open-document")
    action_ready = Column(Boolean, nullable=False, default=True, index=True)
    review_state = Column(String, nullable=False, default="ready", index=True)
    review_item_id = Column(String, nullable=True, index=True)
    action_confirmed = Column(Boolean, nullable=True)
    human_reviewed = Column(Boolean, nullable=False, default=False, index=True)
    human_corrected_fields = Column(JSON, nullable=False, default=list)
    field_suggestions = Column(JSON, nullable=False, default=list)
    analysis_identity = Column(String, nullable=True, index=True)
    action_index = Column(Integer, nullable=True)
    is_primary = Column(Boolean, nullable=False, default=True)
    parent_action_id = Column(Integer, nullable=True, index=True)
    superseded_by_action_id = Column(Integer, nullable=True, index=True)
    obligation_id = Column(String, nullable=True, index=True)
    relationship_base_snapshot = Column(JSON, nullable=True)
    version = Column(Integer, default=1, nullable=False)  # Optimistic locking
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)
    completed_at = Column(DateTime, nullable=True)
    acknowledged_at = Column(DateTime, nullable=True)
    snoozed_until = Column(DateTime, nullable=True)  # When snooze expires; null = not snoozed

    @hybrid_property
    def is_confirmed(self) -> bool:
        if self.action_confirmed is not None:
            return bool(self.action_confirmed)
        return self.origin != "analysis_proposal"

    @is_confirmed.expression
    def is_confirmed(cls):
        return (cls.action_confirmed.is_(True)) | (
            cls.action_confirmed.is_(None) & (cls.origin != "analysis_proposal")
        )


class PaymentTagEvidence(Base):
    """Last observed Paperless payment tag for a document."""

    __tablename__ = "payment_tag_evidence"

    document_id = Column(Integer, primary_key=True)
    paid = Column(Boolean, nullable=False, default=False)
    paid_since = Column(DateTime, nullable=True)
    checked_at = Column(DateTime, nullable=True)
    attempted_at = Column(DateTime, nullable=True)
    refresh_failed = Column(Boolean, nullable=False, default=False)


class PaymentTagDismissal(Base):
    __tablename__ = "payment_tag_dismissals"

    action_id = Column(Integer, primary_key=True)
    document_id = Column(Integer, nullable=False)
    paid_since = Column(DateTime, nullable=False)


class ActionLifecycleEvent(Base):
    """Append-only action history, including corrective undo transitions."""

    __tablename__ = "action_lifecycle_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    action_id = Column(Integer, nullable=False, index=True)
    event_type = Column(String, nullable=False, index=True)
    previous_status = Column(String, nullable=True)
    new_status = Column(String, nullable=True)
    action_version = Column(Integer, nullable=False)
    actor = Column(String, nullable=False, default="user")
    details = Column(JSON, nullable=False, default=dict)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class CompletionNoteProjection(Base):
    """Durable intent to append one completion note to Paperless."""

    __tablename__ = "completion_note_projections"
    __table_args__ = (
        UniqueConstraint("action_id", "transition_version", name="uq_completion_note_transition"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    action_id = Column(Integer, nullable=False, index=True)
    transition_version = Column(Integer, nullable=False)
    document_id = Column(Integer, nullable=False, index=True)
    action_title = Column(Text, nullable=False)
    completed_at = Column(DateTime, nullable=False)
    state = Column(String, nullable=False, default="pending", index=True)
    updated_at = Column(DateTime, nullable=False, default=datetime.utcnow)
    last_error = Column(Text, nullable=True)


class IntakeSuggestionSnapshot(Base):
    """Cached Paperless suggestions for one source document revision."""

    __tablename__ = "intake_suggestion_snapshots"

    document_id = Column(Integer, primary_key=True)
    source_modified = Column(String, nullable=False)
    suggestions = Column(JSON, nullable=False, default=list)
    source_states = Column(JSON, nullable=False, default=dict)
    fetched_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class IntakeSuggestionDismissal(Base):
    """Dismissed suggestion identities, separate from document metadata."""

    __tablename__ = "intake_suggestion_dismissals"

    document_id = Column(Integer, primary_key=True)
    suggestion_key = Column(Text, primary_key=True)


class IntakeQuickTriage(Base):
    """Operator-selected triage answers, independent of Paperless metadata."""

    __tablename__ = "intake_quick_triage"

    document_id = Column(Integer, primary_key=True)
    answers = Column(JSON, nullable=False, default=list)
    touched_answers = Column(JSON, nullable=False, default=list)
    note = Column(Text, nullable=False, default="")
    revision = Column(Integer, nullable=False, default=1)
    updated_at = Column(
        DateTime,
        nullable=False,
        default=lambda: datetime.now(UTC).replace(tzinfo=None),
        onupdate=lambda: datetime.now(UTC).replace(tzinfo=None),
    )


class IntakeQuickTriageReview(Base):
    """A reviewed quick-triage decision for a specific set of answers."""

    __tablename__ = "intake_quick_triage_reviews"

    document_id = Column(Integer, primary_key=True)
    decision = Column(String, primary_key=True)
    answer_signature = Column(Text, nullable=False)
    reviewed_at = Column(DateTime, nullable=False)


class IntakeQuickTriageSuggestionReview(Base):
    """A reviewed or set-aside AI quick-triage suggestion set for one document."""

    __tablename__ = "intake_quick_triage_suggestion_reviews"

    document_id = Column(Integer, primary_key=True)
    suggestion_signature = Column(Text, nullable=False)
    outcome = Column(String, nullable=False, default="reviewed")  # reviewed, set_aside
    reviewed_at = Column(DateTime, nullable=False)


class CheckExtractionSnapshot(Base):
    """Review-only check suggestions for one source document revision."""

    __tablename__ = "check_extraction_snapshots"

    document_id = Column(Integer, primary_key=True)
    source_modified = Column(String, nullable=False)
    result = Column(JSON, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class ObligationDocument(Base):
    """A document attached to an obligation timeline."""

    __tablename__ = "obligation_documents"
    __table_args__ = (
        UniqueConstraint("obligation_id", "document_id", name="uq_obligation_document"),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    obligation_id = Column(String, nullable=False, index=True)
    document_id = Column(Integer, nullable=False, index=True)
    role = Column(String, nullable=False, default="supporting")
    title = Column(String, nullable=True)
    document_type = Column(String, nullable=True)
    correspondent = Column(String, nullable=True)
    document_date = Column(Date, nullable=True)
    amount = Column(Float, nullable=True)
    reference_number = Column(String, nullable=True)
    confidence = Column(Float, nullable=False, default=1.0)
    source = Column(String, nullable=False, default="action_queue")
    excluded = Column(Boolean, nullable=False, default=False)
    excluded_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)


class ManualRelationshipIntent(Base):
    """Durable cross-store request to update a manually assigned document link."""

    __tablename__ = "manual_relationship_intents"

    id = Column(Integer, primary_key=True, autoincrement=True)
    source_document_id = Column(Integer, nullable=False)
    target_document_id = Column(Integer, nullable=False)
    operation = Column(String, nullable=False)
    relationship_type = Column(String, nullable=False)
    processed = Column(Boolean, nullable=False, default=False, index=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class PaymentEvidence(Base):
    """Privacy-bounded payment evidence owned by the Action Queue aggregate."""

    __tablename__ = "payment_evidence"
    __table_args__ = (
        UniqueConstraint(
            "source_system",
            "connector_ref",
            "evidence_ref",
            name="uq_payment_evidence_source_identity",
        ),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    source_system = Column(String, nullable=False, index=True)
    connector_ref = Column(String, nullable=False)
    evidence_ref = Column(String, nullable=False)
    canonical_document_ref = Column(String, nullable=True, index=True)
    transaction_ref = Column(String, nullable=True)
    receipt_ref = Column(String, nullable=True)
    kind = Column(String, nullable=False)
    payee_hint = Column(String, nullable=True)
    account_display_name = Column(String, nullable=True)
    account_last_four = Column(String, nullable=True)
    score_basis_points = Column(Integer, nullable=True)
    rank = Column(Integer, nullable=True)
    score_gap_basis_points = Column(Integer, nullable=True)
    receipt_association = Column(JSON, nullable=True)
    amount_minor = Column(Integer, nullable=True)
    currency = Column(String, nullable=True)
    evidence_date = Column(Date, nullable=True)
    reference_present = Column(Boolean, nullable=False, default=False)
    reference_digest = Column(String, nullable=True)
    source_state = Column(String, nullable=False)
    match_state = Column(String, nullable=False)
    payment_status = Column(String, nullable=False)
    confidence = Column(String, nullable=True)
    reason_codes = Column(JSON, nullable=False, default=list)
    source_generation = Column(String, nullable=False)
    source_revision = Column(String, nullable=True)
    source_as_of = Column(DateTime, nullable=False, index=True)
    active = Column(Boolean, nullable=False, default=True, index=True)
    payload_digest = Column(String, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class ObligationPaymentEdge(Base):
    """Current and historical association between an obligation and payment evidence."""

    __tablename__ = "obligation_payment_edges"
    __table_args__ = (
        UniqueConstraint("obligation_id", "evidence_id", name="uq_obligation_payment_evidence"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    obligation_id = Column(String, nullable=False, index=True)
    evidence_id = Column(String, nullable=False, index=True)
    state = Column(String, nullable=False, default="proposed", index=True)
    provenance = Column(String, nullable=False, default="automatic")
    allocated_amount_minor = Column(Integer, nullable=True)
    confidence = Column(String, nullable=True)
    reason_codes = Column(JSON, nullable=False, default=list)
    manual_precedence = Column(Boolean, nullable=False, default=False)
    revision = Column(Integer, nullable=False, default=1)
    replaced_by_edge_id = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)
    removed_at = Column(DateTime, nullable=True)


class PaymentRelationshipEvent(Base):
    """Immutable audit event for one payment reconciliation transition."""

    __tablename__ = "payment_relationship_events"
    __table_args__ = (
        UniqueConstraint(
            "action_scope",
            "idempotency_key",
            name="uq_payment_event_idempotency",
        ),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    action_scope = Column(String, nullable=False)
    idempotency_key = Column(String, nullable=False)
    edge_id = Column(String, nullable=True, index=True)
    obligation_id = Column(String, nullable=False, index=True)
    evidence_id = Column(String, nullable=True, index=True)
    action = Column(String, nullable=False)
    actor = Column(String, nullable=False)
    provenance = Column(String, nullable=False)
    previous_state = Column(JSON, nullable=False, default=dict)
    new_state = Column(JSON, nullable=False, default=dict)
    source_generation = Column(String, nullable=True)
    source_revision = Column(String, nullable=True)
    expected_revision = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class CheckWritebackOperation(Base):
    """Durable, privacy-bounded record of a reviewed transaction write."""

    __tablename__ = "check_writeback_operations"
    __table_args__ = (
        Index(
            "uq_check_writeback_unresolved",
            "connector_ref",
            "transaction_ref",
            "kind",
            unique=True,
            sqlite_where=text("state IN ('preparing', 'submitting', 'unknown')"),
            postgresql_where=text("state IN ('preparing', 'submitting', 'unknown')"),
        ),
        Index(
            "uq_check_writeback_attachment",
            "connector_ref",
            "transaction_ref",
            "document_id",
            unique=True,
            sqlite_where=text(
                "kind = 'attachment' AND state IN "
                "('preparing', 'submitting', 'unknown', 'succeeded', 'asserted_attached')"
            ),
            postgresql_where=text(
                "kind = 'attachment' AND state IN "
                "('preparing', 'submitting', 'unknown', 'succeeded', 'asserted_attached')"
            ),
        ),
    )

    id = Column(String, primary_key=True)
    action_id = Column(Integer, nullable=False, index=True)
    evidence_id = Column(String, nullable=False)
    document_id = Column(Integer, nullable=False)
    connector_ref = Column(String, nullable=False)
    transaction_ref = Column(String, nullable=False)
    authority_digest = Column(String, nullable=False)
    request_digest = Column(String, nullable=False)
    kind = Column(String, nullable=False)
    state = Column(String, nullable=False)
    error_code = Column(String, nullable=True)
    reconciliation_outcome = Column(String, nullable=True)
    reconciliation_basis = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class PaymentEvidenceGeneration(Base):
    """Processed source generation used for replay and payload-collision protection."""

    __tablename__ = "payment_evidence_generations"
    __table_args__ = (
        UniqueConstraint(
            "source_system",
            "connector_ref",
            "obligation_id",
            "source_generation",
            name="uq_payment_evidence_generation",
        ),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    source_system = Column(String, nullable=False)
    connector_ref = Column(String, nullable=False)
    obligation_id = Column(String, nullable=False, index=True)
    source_generation = Column(String, nullable=False)
    source_as_of = Column(DateTime, nullable=False)
    payload_digest = Column(String, nullable=False)
    disposition = Column(String, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class PaymentEvidenceSource(Base):
    """Latest accepted cursor for one payment-evidence source."""

    __tablename__ = "payment_evidence_sources"
    __table_args__ = (
        UniqueConstraint(
            "source_system",
            "connector_ref",
            "obligation_id",
            name="uq_payment_evidence_source",
        ),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    source_system = Column(String, nullable=False)
    connector_ref = Column(String, nullable=False)
    obligation_id = Column(String, nullable=False, index=True)
    source_generation = Column(String, nullable=False)
    source_as_of = Column(DateTime, nullable=False)
    source_revision = Column(String, nullable=True)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class PaymentReconciliationCase(Base):
    """Revisioned review aggregate exposed to specialist and Mission Control APIs."""

    __tablename__ = "payment_reconciliation_cases"
    __table_args__ = (
        UniqueConstraint(
            "obligation_id",
            "evidence_id",
            "case_kind",
            name="uq_payment_reconciliation_case",
        ),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    obligation_id = Column(String, nullable=False, index=True)
    evidence_id = Column(String, nullable=True, index=True)
    case_kind = Column(String, nullable=False, index=True)
    state = Column(String, nullable=False, default="open", index=True)
    active = Column(Boolean, nullable=False, default=True, index=True)
    background_suppressed = Column(Boolean, nullable=False, default=False)
    revision = Column(Integer, nullable=False, default=1)
    summary = Column(JSON, nullable=False, default=dict)
    attention_state = Column(String, nullable=False, default="pending", index=True)
    attention_delivery_ref = Column(String, nullable=True)
    deferred_until = Column(DateTime, nullable=True)
    source_as_of = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class PaymentActionReceipt(Base):
    """Durable idempotency receipt for externally invoked aggregate actions."""

    __tablename__ = "payment_action_receipts"
    __table_args__ = (
        UniqueConstraint("case_id", "idempotency_key", name="uq_payment_case_action_key"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    case_id = Column(String, nullable=False, index=True)
    idempotency_key = Column(String, nullable=False)
    payload_digest = Column(String, nullable=False)
    result = Column(JSON, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class PaymentCheckRun(Base):
    """Durable active-check command state and bounded Tyrion exchange."""

    __tablename__ = "payment_check_runs"
    __table_args__ = (
        UniqueConstraint(
            "obligation_id",
            "idempotency_key",
            name="uq_payment_check_obligation_key",
        ),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    obligation_id = Column(String, nullable=False, index=True)
    action_id = Column(Integer, nullable=False, index=True)
    idempotency_key = Column(String, nullable=False)
    request_digest = Column(String, nullable=False)
    expected_revision = Column(Integer, nullable=False)
    status = Column(String, nullable=False, default="checking", index=True)
    request_payload = Column(JSON, nullable=False)
    response_payload = Column(JSON, nullable=True)
    error_code = Column(String, nullable=True)
    result = Column(JSON, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class PaymentScanRun(Base):
    """Durable, operator-requested payment scan."""

    __tablename__ = "payment_scan_runs"

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    kind = Column(String, nullable=False)
    status = Column(String, nullable=False, default="queued", index=True)
    scope_digest = Column(String, nullable=False)
    scope = Column(JSON, nullable=False, default=dict)
    active_slot = Column(String, nullable=True, unique=True)
    retry_after = Column(DateTime, nullable=True)
    lease_token = Column(String, nullable=True)
    lease_until = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)
    finished_at = Column(DateTime, nullable=True)


class PaymentScanItem(Base):
    """One bounded work item in an operator-requested payment scan."""

    __tablename__ = "payment_scan_items"
    __table_args__ = (UniqueConstraint("run_id", "action_id", name="uq_payment_scan_action"),)

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    run_id = Column(String, nullable=False, index=True)
    action_id = Column(Integer, nullable=False, index=True)
    status = Column(String, nullable=False, default="pending", index=True)
    error_code = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class HistoricalPaymentScanItem(Base):
    """Previewed document criteria for one explicit historical scan."""

    __tablename__ = "historical_payment_scan_items"
    __table_args__ = (
        UniqueConstraint("run_id", "document_id", name="uq_historical_payment_scan_document"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    run_id = Column(String, nullable=False, index=True)
    document_id = Column(Integer, nullable=False, index=True)
    document_modified = Column(String, nullable=False)
    criteria = Column(JSON, nullable=False)
    status = Column(String, nullable=False, default="pending", index=True)
    error_code = Column(String, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow, nullable=False)


class DocumentPaymentCheck(Base):
    """Latest transaction search for a document that has no payable obligation."""

    __tablename__ = "document_payment_checks"

    document_id = Column(Integer, primary_key=True)
    revision = Column(Integer, nullable=False, default=1)
    status = Column(String, nullable=False, default="unchecked", index=True)
    run_id = Column(String, nullable=True)
    idempotency_key = Column(String, nullable=True)
    request_digest = Column(String, nullable=True)
    request_payload = Column(JSON, nullable=True)
    response_payload = Column(JSON, nullable=True)
    error_code = Column(String, nullable=True)
    checked_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class ProposalPaymentCheck(Base):
    """Read-only transaction evidence for one unaccepted PAY proposal."""

    __tablename__ = "proposal_payment_checks"

    action_id = Column(Integer, primary_key=True)
    document_id = Column(Integer, nullable=False, index=True)
    input_digest = Column(String, nullable=False)
    status = Column(String, nullable=False, default="unchecked")
    run_id = Column(String, nullable=True)
    request_payload = Column(JSON, nullable=True)
    response_payload = Column(JSON, nullable=True)
    error_code = Column(String, nullable=True)
    checked_at = Column(DateTime, nullable=True)
    updated_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class AutomaticPaymentWork(Base):
    """Restart-recoverable automatic search intent; never a payment command."""

    __tablename__ = "automatic_payment_work"

    id = Column(String, primary_key=True)
    document_id = Column(Integer, nullable=True)
    action_ids = Column(JSON, nullable=True)
    generation = Column(Integer, nullable=False, default=1)
    status = Column(String, nullable=False, default="pending", index=True)
    available_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    lease_until = Column(DateTime, nullable=True)
    lease_token = Column(String, nullable=True)
    error_code = Column(String, nullable=True)


class TyrionTransactionFact(Base):
    """Cached Monarch category of a TYRION transaction, used only to rank candidates."""

    __tablename__ = "tyrion_transaction_facts"

    connector_ref = Column(String, primary_key=True)
    transaction_ref = Column(String, primary_key=True)
    category_id = Column(String, nullable=True)
    category_name = Column(String, nullable=True)
    fetched_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class MonarchCategoryMapping(Base):
    """Operator rule linking a Paperless tag or document type to a Monarch category."""

    __tablename__ = "monarch_category_mappings"

    source_kind = Column(String, primary_key=True)  # tag | document_type
    source_id = Column(Integer, primary_key=True)
    category_id = Column(String, primary_key=True)
    category_name = Column(String, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class DocumentPaymentEvidenceLink(Base):
    """User-confirmed or rejected transaction association for a standalone document."""

    __tablename__ = "document_payment_evidence_links"
    __table_args__ = (
        UniqueConstraint("document_id", "transaction_ref", name="uq_document_payment_transaction"),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    document_id = Column(Integer, nullable=False, index=True)
    transaction_ref = Column(String, nullable=False, index=True)
    state = Column(String, nullable=False, default="confirmed", index=True)
    candidate = Column(JSON, nullable=False)
    revision = Column(Integer, nullable=False, default=1)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class DocumentPaymentEvidenceEvent(Base):
    """Append-only audit of standalone document transaction decisions."""

    __tablename__ = "document_payment_evidence_events"
    __table_args__ = (
        UniqueConstraint(
            "document_id",
            "idempotency_key",
            name="uq_document_payment_evidence_event_key",
        ),
    )

    id = Column(String, primary_key=True, default=lambda: uuid.uuid4().hex)
    document_id = Column(Integer, nullable=False, index=True)
    transaction_ref = Column(String, nullable=False, index=True)
    action = Column(String, nullable=False)
    actor = Column(String, nullable=False)
    idempotency_key = Column(String, nullable=False)
    previous_state = Column(JSON, nullable=False, default=dict)
    new_state = Column(JSON, nullable=False, default=dict)
    revision = Column(Integer, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow, nullable=False)


class ObligationEvent(Base):
    """Auditable history for relationship-driven obligation recalculation."""

    __tablename__ = "obligation_events"

    id = Column(Integer, primary_key=True, autoincrement=True)
    obligation_id = Column(String, nullable=False, index=True)
    event_type = Column(String, nullable=False, index=True)
    relationship_id = Column(String, nullable=True, index=True)
    payload = Column(JSON, nullable=False)
    created_at = Column(DateTime, default=datetime.utcnow)


class ActionFeedback(Base):
    """User feedback on action items — trains the classifier over time.

    Records false positives, misclassifications, and other correction signals
    that can be used to tune confidence thresholds and retrain models.
    """

    __tablename__ = "action_feedback"

    id = Column(Integer, primary_key=True, autoincrement=True)
    action_id = Column(Integer, nullable=False, index=True)
    feedback_type = Column(
        String, nullable=False
    )  # not_an_action, misclassified, wrong_urgency, wrong_amount
    original_action_type = Column(String, nullable=True)  # What it was classified as
    corrected_action_type = Column(
        String, nullable=True
    )  # What user says it should be (if misclassified)
    original_urgency = Column(String, nullable=True)
    corrected_urgency = Column(String, nullable=True)
    original_amount = Column(Float, nullable=True)
    corrected_amount = Column(Float, nullable=True)
    reason = Column(Text, nullable=True)  # Optional user explanation
    created_at = Column(DateTime, default=datetime.utcnow)


class ProcessingHistory(Base):
    """Tracks which documents have been processed to avoid duplicates."""

    __tablename__ = "processing_history"

    id = Column(Integer, primary_key=True, autoincrement=True)
    document_id = Column(Integer, nullable=False, unique=True, index=True)
    document_checksum = Column(String, nullable=True)  # Detect content changes
    processed_at = Column(DateTime, default=datetime.utcnow)
    ollama_model = Column(String, nullable=True)
    success = Column(Integer, default=1)  # 1=success, 0=failed
    error_message = Column(Text, nullable=True)

    # Disposition: what happened when we processed this document
    # action_created | no_action_needed | no_action_sync_failed | unreadable | low_confidence
    disposition = Column(String, default="action_created")

    # Basic text quality metrics (free data for future OCR quality pipeline)
    content_length = Column(Integer, nullable=True)  # chars in OCR text
    word_count = Column(Integer, nullable=True)
    text_quality_score = Column(Integer, nullable=True)  # 0-100 heuristic


class QueueConfiguration(Base):
    """Durable user configuration for Action Queue intake and resolution."""

    __tablename__ = "action_queue_configuration"

    id = Column(Integer, primary_key=True, default=1)
    scan_mode = Column(String, nullable=False, default="tags")
    monitor_tags = Column(JSON, nullable=False, default=lambda: ["Inbox"])
    saved_view_id = Column(Integer, nullable=True)
    lookback_days = Column(Integer, nullable=False, default=548)
    confidence_threshold = Column(Integer, nullable=False, default=70)
    document_limit = Column(Integer, nullable=True)
    rate_limit_delay = Column(Float, nullable=False, default=0.25)
    remove_source_tag_on_resolve = Column(Boolean, nullable=False, default=True)
    updated_at = Column(DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)


class PaymentEvidenceSchedule(Base):
    """Persistent settings for background Tyrion payment checks."""

    __tablename__ = "payment_evidence_schedule"

    id = Column(Integer, primary_key=True, default=1)
    cron = Column(String, nullable=False, default="*/30 * * * *")
    enabled = Column(Boolean, nullable=False, default=False)
    limit = Column(Integer, nullable=False, default=5)


def get_engine():
    engine_kwargs = {"echo": False}
    if settings.database_url.startswith("sqlite"):
        engine_kwargs["connect_args"] = {"timeout": 30}

    engine = create_engine(settings.database_url, **engine_kwargs)
    if settings.database_url.startswith("sqlite"):

        @event.listens_for(engine, "connect")
        def configure_sqlite_connection(dbapi_connection, _connection_record):
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("PRAGMA journal_mode=WAL")
                cursor.execute("PRAGMA busy_timeout=30000")
            finally:
                cursor.close()

    return engine


def get_session() -> Session:
    engine = get_engine()
    SessionLocal = sessionmaker(bind=engine)
    return SessionLocal()


def init_db():
    """Create all tables if they don't exist, and migrate missing columns."""
    engine = get_engine()
    Base.metadata.create_all(engine)
    _migrate_missing_columns(engine)
    from .payment_reconciliation import PaymentReconciliationService

    with Session(engine) as session:
        PaymentReconciliationService(session).backfill_legacy_receipts()
        session.commit()


def _migrate_missing_columns(engine):
    """Add columns that were introduced after initial table creation.

    SQLAlchemy's ``create_all`` only creates tables — it never alters them.
    We inspect the live schema and issue ALTER TABLE for anything missing.
    """
    from sqlalchemy import inspect as sa_inspect
    from sqlalchemy import text

    inspector = sa_inspect(engine)

    _expected_additions: dict[str, list[tuple[str, str]]] = {
        "intake_quick_triage": [
            ("touched_answers", "JSON DEFAULT '[]' NOT NULL"),
        ],
        "intake_quick_triage_suggestion_reviews": [
            ("outcome", "TEXT DEFAULT 'reviewed' NOT NULL"),
        ],
        "check_writeback_operations": [
            ("authority_digest", "TEXT"),
        ],
        "obligations": [
            ("expected_amount_minor", "INTEGER"),
            ("currency", "TEXT"),
            ("revision", "INTEGER DEFAULT 1 NOT NULL"),
            ("identity_key", "TEXT"),
            ("authoritative_document_id", "INTEGER"),
            ("relationship_explanation", "TEXT"),
            ("relationship_rules", "TEXT"),
        ],
        "actions": [
            ("risk_score", "INTEGER DEFAULT 0"),
            ("version", "INTEGER DEFAULT 1 NOT NULL"),
            ("severity", "TEXT DEFAULT 'safe'"),
            ("recommended_cta", "TEXT"),
            ("action_ready", "BOOLEAN DEFAULT 1 NOT NULL"),
            ("review_state", "TEXT DEFAULT 'ready' NOT NULL"),
            ("review_item_id", "TEXT"),
            ("action_confirmed", "BOOLEAN"),
            ("human_reviewed", "BOOLEAN DEFAULT 0 NOT NULL"),
            ("human_corrected_fields", "TEXT DEFAULT '[]' NOT NULL"),
            ("field_suggestions", "TEXT DEFAULT '[]' NOT NULL"),
            ("analysis_identity", "TEXT"),
            ("acknowledged_at", "TIMESTAMP"),
            ("snoozed_until", "TIMESTAMP"),
            ("document_date", "DATE"),
            ("document_type", "TEXT"),
            ("tags", "TEXT"),  # JSON array stored as TEXT in SQLite
            ("document_amount", "REAL"),
            ("document_due_date", "DATE"),
            ("document_amount_overridden", "BOOLEAN DEFAULT 0 NOT NULL"),
            ("document_due_date_overridden", "BOOLEAN DEFAULT 0 NOT NULL"),
            ("action_index", "INTEGER"),
            ("is_primary", "BOOLEAN DEFAULT 1 NOT NULL"),
            ("parent_action_id", "INTEGER"),
            ("superseded_by_action_id", "INTEGER"),
            ("obligation_id", "TEXT"),
            ("relationship_base_snapshot", "TEXT"),
            ("payee_or_owner", "TEXT"),
            ("reference", "TEXT"),
            ("item_type", "TEXT"),
            ("item_identifier", "TEXT"),
            ("currency", "TEXT"),
            ("paid_date", "DATE"),
            ("origin", "TEXT DEFAULT 'inferred' NOT NULL"),
        ],
        "action_feedback": [
            ("original_urgency", "TEXT"),
            ("corrected_urgency", "TEXT"),
            ("original_amount", "REAL"),
            ("corrected_amount", "REAL"),
        ],
        "obligation_documents": [
            ("excluded", "BOOLEAN DEFAULT 0 NOT NULL"),
            ("excluded_at", "TIMESTAMP"),
        ],
        "payment_evidence": [
            ("account_display_name", "TEXT"),
            ("account_last_four", "TEXT"),
            ("score_basis_points", "INTEGER"),
            ("rank", "INTEGER"),
            ("score_gap_basis_points", "INTEGER"),
            ("receipt_association", "TEXT"),
        ],
        "payment_reconciliation_cases": [
            ("background_suppressed", "BOOLEAN DEFAULT 0 NOT NULL"),
        ],
        "payment_scan_runs": [
            ("scope", "JSON DEFAULT '{}' NOT NULL"),
        ],
        "action_queue_configuration": [
            ("lookback_days", "INTEGER DEFAULT 548 NOT NULL"),
        ],
    }

    with engine.begin() as conn:
        for table, columns in _expected_additions.items():
            if not inspector.has_table(table):
                continue
            existing = {c["name"] for c in inspector.get_columns(table)}
            adding_action_identity = table == "actions" and "action_index" not in existing
            for col_name, col_ddl in columns:
                if col_name not in existing:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {col_name} {col_ddl}"))
            if adding_action_identity:
                conn.execute(
                    text(
                        """
                        UPDATE actions
                        SET action_index = (
                            SELECT COUNT(*)
                            FROM actions AS older
                            WHERE older.document_id = actions.document_id
                              AND older.id < actions.id
                        )
                        WHERE action_index IS NULL
                        """
                    )
                )
                conn.execute(
                    text(
                        """
                        UPDATE actions
                        SET is_primary = CASE WHEN action_index = 0 THEN 1 ELSE 0 END
                        """
                    )
                )
                conn.execute(
                    text(
                        """
                        UPDATE actions
                        SET document_amount = (
                            SELECT chosen.amount
                            FROM actions AS chosen
                            WHERE chosen.document_id = actions.document_id
                            ORDER BY chosen.action_index, chosen.id
                            LIMIT 1
                        ),
                        document_due_date = (
                            SELECT chosen.due_date
                            FROM actions AS chosen
                            WHERE chosen.document_id = actions.document_id
                            ORDER BY chosen.action_index, chosen.id
                            LIMIT 1
                        )
                        """
                    )
                )
