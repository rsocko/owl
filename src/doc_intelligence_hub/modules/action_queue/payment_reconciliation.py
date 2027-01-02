"""Action Queue-owned payment evidence, relationship, and review lifecycle."""

from __future__ import annotations

import hashlib
import json
import uuid
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from typing import Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator
from sqlalchemy import func, or_, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, aliased

from doc_intelligence_hub.core.datetime_utils import serialize_utc_datetime

from .database import (
    Action,
    DocumentPaymentCheck,
    DocumentPaymentEvidenceEvent,
    DocumentPaymentEvidenceLink,
    Obligation,
    ObligationDocument,
    ObligationPaymentEdge,
    PaymentActionReceipt,
    PaymentCheckRun,
    PaymentEvidence,
    PaymentEvidenceGeneration,
    PaymentEvidenceSource,
    PaymentReconciliationCase,
    PaymentRelationshipEvent,
)
from .match_context import category_names, protected_transaction_refs
from .match_policy import MatchPreferences, apply_match_policy, hidden_notice

EvidenceSource = Literal["tyrion_receipt", "tyrion_bill_match", "legacy_receipt"]
MatchState = Literal[
    "matched",
    "no_match",
    "ambiguous",
    "conflict",
    "source_unavailable",
    "projection_failed",
    "stale",
    "not_applicable",
]
PaymentStatus = Literal["paid", "pending", "unmatched", "ambiguous", "unknown"]
CaseAction = Literal[
    "confirm",
    "reject",
    "replace",
    "clear",
    "defer",
    "reopen",
    "mark_not_applicable",
    "deliver_attention",
    "acknowledge_attention",
]

_EXCEPTION_CASES = frozenset(
    {
        "unmatched",
        "ambiguous",
        "source_unavailable",
        "projection_failed",
        "stale",
        "conflict",
        "not_applicable",
        "partial_payment",
        "double_payment",
    }
)
_SOURCE_REFERENCE_PATTERN = r"^[A-Za-z0-9][A-Za-z0-9._:-]*$"
_RESERVED_SOURCE_REFERENCES = frozenset({"__proto__", "constructor", "prototype"})
TYRION_BILL_MATCH_TIMEOUT_SECONDS = 30.0
TYRION_CHECK_FINALIZATION_GRACE_SECONDS = 15.0
TYRION_CHECK_STALE_AFTER = timedelta(
    seconds=TYRION_BILL_MATCH_TIMEOUT_SECONDS + TYRION_CHECK_FINALIZATION_GRACE_SECONDS
)
TYRION_BILL_MATCH_CONNECTOR_REF = "tyrion-bill-matching-v2"
# Check mode asks for more candidates than it shows so that hidden ones do not use up slots.
DEFAULT_CHECK_CANDIDATE_LIMIT = 10
_CANDIDATE_POOL_SIZE = 25
BACKGROUND_CHECK_FRESH_FOR = timedelta(hours=24)
BACKGROUND_CHECK_RETRY_AFTER = timedelta(hours=6)


def recorded_posted_coverage(
    obligation: Obligation, active_evidence: list[tuple[PaymentEvidence, ObligationPaymentEdge]]
) -> dict | None:
    """Return coverage only for unambiguous, recorded posted transactions."""
    recorded_posted = [
        (evidence, edge)
        for evidence, edge in active_evidence
        if edge.manual_precedence and evidence.transaction_ref and evidence.payment_status == "paid"
    ]
    if not (
        recorded_posted
        and obligation.expected_amount_minor is not None
        and obligation.currency is not None
        and all(
            evidence.currency == obligation.currency
            and evidence.amount_minor is not None
            and evidence.match_state == "matched"
            for evidence, _edge in recorded_posted
        )
    ):
        return None
    total = sum(
        edge.allocated_amount_minor
        if edge.allocated_amount_minor is not None
        else evidence.amount_minor
        for evidence, edge in recorded_posted
    )
    return {
        "recorded_amount": total / 100,
        "expected_amount": obligation.expected_amount_minor / 100,
        "currency": obligation.currency,
        "covers_total": total >= obligation.expected_amount_minor,
    }


def _utcnow() -> datetime:
    return datetime.now(UTC).replace(tzinfo=None)


def _digest(payload: object) -> str:
    encoded = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(encoded).hexdigest()


def _stable_id(prefix: str, *parts: str) -> str:
    value = uuid.uuid5(uuid.NAMESPACE_URL, ":".join(("owl", prefix, *parts))).hex
    return f"{prefix}_{value}"


def _request_preferences(
    preferences: MatchPreferences | None,
    request_payload: dict,
    protected_refs: set[str],
) -> MatchPreferences:
    """Anchor ranking to the dates that were actually sent to TYRION."""

    def parsed(value: str | None) -> date | None:
        return date.fromisoformat(value) if value else None

    search = request_payload.get("search") or {}
    return replace(
        preferences or MatchPreferences(),
        bill_date=parsed(request_payload.get("billDate")),
        due_date=parsed(request_payload.get("dueDate")),
        explicit_start=parsed(search.get("startDate")),
        protected_refs=protected_refs,
    )


def _validate_source_reference(value: str | None) -> str | None:
    if value in _RESERVED_SOURCE_REFERENCES:
        raise ValueError("source reference contains a reserved value")
    return value


class NormalizedPaymentEvidence(BaseModel):
    """One bounded evidence row; content and raw source records are forbidden."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    evidence_ref: str = Field(min_length=8, max_length=200)
    canonical_document_ref: str | None = Field(default=None, min_length=8, max_length=200)
    transaction_ref: str | None = Field(default=None, min_length=8, max_length=200)
    receipt_ref: str | None = Field(default=None, min_length=8, max_length=200)
    kind: Literal["invoice", "bill", "receipt", "posted_transaction", "pending_transaction"]
    payee_hint: str | None = Field(default=None, max_length=120)
    account_display_name: str | None = Field(default=None, max_length=120)
    account_last_four: str | None = Field(default=None, pattern=r"^[0-9]{4}$")
    score_basis_points: int | None = Field(default=None, ge=0, le=10_000)
    rank: int | None = Field(default=None, ge=1, le=100)
    score_gap_basis_points: int | None = Field(default=None, ge=0, le=10_000)
    receipt_association: dict | None = None
    amount_minor: int | None = Field(default=None, ge=0, le=100_000_000_000)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    evidence_date: date | None = None
    reference_present: bool = False
    reference_digest: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")
    source_state: str = Field(min_length=1, max_length=64, pattern=r"^[a-z][a-z0-9_]*$")
    match_state: MatchState
    payment_status: PaymentStatus
    confidence: Literal["high", "medium", "low"] | None = None
    reason_codes: list[str] = Field(default_factory=list, max_length=20)
    source_revision: str | None = Field(default=None, min_length=1, max_length=200)

    @field_validator("reason_codes")
    @classmethod
    def validate_reason_codes(cls, value: list[str]) -> list[str]:
        normalized = list(dict.fromkeys(value))
        if any(
            not item
            or len(item) > 64
            or any(character not in "abcdefghijklmnopqrstuvwxyz0123456789._-" for character in item)
            for item in normalized
        ):
            raise ValueError("reason_codes must contain bounded lowercase identifiers")
        return normalized

    @model_validator(mode="after")
    def validate_amount(self) -> NormalizedPaymentEvidence:
        if (self.amount_minor is None) != (self.currency is None):
            raise ValueError("amount_minor and currency must be supplied together")
        return self


class PaymentEvidenceSnapshot(BaseModel):
    """Versioned source snapshot accepted by the OWL reconciliation aggregate."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    source_system: EvidenceSource
    connector_ref: str = Field(min_length=8, max_length=200)
    source_generation: str = Field(min_length=1, max_length=200)
    source_as_of: datetime
    completeness: Literal["complete", "partial"] = "partial"
    obligation_id: str = Field(min_length=1, max_length=200)
    evidence: list[NormalizedPaymentEvidence] = Field(max_length=100)

    @model_validator(mode="after")
    def validate_unique_evidence(self) -> PaymentEvidenceSnapshot:
        if self.source_as_of.tzinfo is None:
            raise ValueError("source_as_of must include a UTC offset")
        refs = [item.evidence_ref for item in self.evidence]
        if len(refs) != len(set(refs)):
            raise ValueError("evidence_ref values must be unique")
        return self


class TyrionIntakeResultV1(BaseModel):
    """Exact OWL intake result nested by Tyrion Receipt Evidence v1."""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    schema_version: Literal["1.0"]
    intake_ref: str = Field(min_length=1, max_length=160, pattern=_SOURCE_REFERENCE_PATTERN)
    outcome: Literal[
        "new_canonical",
        "source_occurrence_reused",
        "exact_hash_reused",
        "normalized_content_review",
        "semantic_review_candidate",
        "paperless_duplicate",
        "upload_outcome_unknown",
        "upload_retryable",
        "upload_failed",
    ]
    attempt_state: Literal[
        "pending", "accepted", "unknown", "retryable", "failed", "review_required"
    ]
    canonical_document_ref: str | None = Field(
        default=None, min_length=1, max_length=160, pattern=_SOURCE_REFERENCE_PATTERN
    )
    review_ref: str | None = Field(
        default=None, min_length=1, max_length=160, pattern=_SOURCE_REFERENCE_PATTERN
    )
    reason_codes: list[str] = Field(max_length=8)
    source_channel: Literal[
        "email_attachment",
        "email_body",
        "scanner_job",
        "phone_upload",
        "manual_upload",
        "provider_api",
        "monarch_recovery",
    ]
    source_occurrence_version: str = Field(
        min_length=1, max_length=32, pattern=r"^[a-z0-9][a-z0-9._-]*$"
    )
    source_as_of: datetime | None
    retry_safe: bool
    external_replica_eligible: bool

    _validate_refs = field_validator("intake_ref", "canonical_document_ref", "review_ref")(
        _validate_source_reference
    )


class TyrionNativeReceiptEvidenceV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    receipt_source: Literal["upload", "email"] = Field(alias="receiptSource")
    receipt_state: Literal["processing", "awaiting_match", "matched", "failed"] = Field(
        alias="receiptState"
    )
    transaction_ref: str | None = Field(
        alias="transactionRef",
        default=None,
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    attachment_count: int = Field(alias="attachmentCount", ge=0, le=8)
    source_as_of: datetime | None = Field(alias="sourceAsOf")
    observed_at: datetime = Field(alias="observedAt")

    _validate_transaction_ref = field_validator("transaction_ref")(_validate_source_reference)


class TyrionReceiptEvidenceV1(BaseModel):
    """Exact strict Tyrion ReceiptEvidenceResponseV1 contract."""

    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    receipt_contract_version: Literal["1.0"] = Field(alias="receiptContractVersion")
    intake: TyrionIntakeResultV1
    replica_ref: str | None = Field(
        alias="replicaRef",
        default=None,
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    replica_lifecycle: Literal[
        "not_submitted",
        "submitted",
        "processing",
        "matched",
        "awaiting_transaction",
        "ambiguous",
        "failed",
        "retryable",
        "review",
        "not_applicable",
        "verified",
        "settled",
        "deleted",
        "delete_unknown",
    ] = Field(alias="replicaLifecycle")
    revision: int = Field(ge=0)
    native_evidence: TyrionNativeReceiptEvidenceV1 | None = Field(alias="nativeEvidence")
    review_required: bool = Field(alias="reviewRequired")
    reason_codes: list[str] = Field(alias="reasonCodes", max_length=12)

    _validate_replica_ref = field_validator("replica_ref")(_validate_source_reference)


class TyrionReceiptEvidenceIngestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    obligation_id: str = Field(min_length=1, max_length=200)
    connector_ref: str = Field(min_length=8, max_length=200)
    evidence: TyrionReceiptEvidenceV1

    def to_snapshot(self) -> PaymentEvidenceSnapshot:
        native = self.evidence.native_evidence
        source_as_of = (
            native.source_as_of
            if native and native.source_as_of
            else native.observed_at
            if native
            else self.evidence.intake.source_as_of or datetime.now(UTC)
        )
        if self.evidence.replica_lifecycle == "ambiguous":
            match_state: MatchState = "ambiguous"
        elif self.evidence.replica_lifecycle in {"failed", "retryable", "delete_unknown"}:
            match_state = "source_unavailable"
        elif self.evidence.replica_lifecycle == "not_applicable":
            match_state = "not_applicable"
        elif native and native.receipt_state == "matched" and native.transaction_ref is not None:
            match_state = "matched"
        else:
            match_state = "no_match"
        evidence_ref = self.evidence.replica_ref or self.evidence.intake.intake_ref
        return PaymentEvidenceSnapshot(
            source_system="tyrion_receipt",
            connector_ref=self.connector_ref,
            source_generation=(f"{self.evidence.intake.intake_ref}:{self.evidence.revision}"),
            source_as_of=source_as_of,
            completeness="partial",
            obligation_id=self.obligation_id,
            evidence=[
                NormalizedPaymentEvidence(
                    evidence_ref=evidence_ref,
                    canonical_document_ref=self.evidence.intake.canonical_document_ref,
                    transaction_ref=native.transaction_ref if native else None,
                    receipt_ref=self.evidence.replica_ref,
                    kind="receipt",
                    source_state=self.evidence.replica_lifecycle,
                    match_state=match_state,
                    payment_status="unknown",
                    confidence="high" if match_state == "matched" else None,
                    reason_codes=list(dict.fromkeys(self.evidence.reason_codes))[:20],
                    source_revision=str(self.evidence.revision),
                )
            ],
        )


class TyrionBillMatchSignalV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    kind: Literal["amount", "date", "payee", "account"]
    strength: Literal["exact", "strong", "partial", "none", "notProvided"]
    contribution_basis_points: int = Field(alias="contributionBasisPoints", ge=0, le=5_500)


class TyrionBillMatchCandidateV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    transaction_ref: str = Field(
        alias="transactionRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    transaction_date: date = Field(alias="transactionDate")
    transaction_state: Literal["posted", "pending"] = Field(alias="transactionState")
    score_basis_points: int = Field(alias="scoreBasisPoints", ge=0, le=10_000)
    confidence: Literal["high", "medium", "low"]
    signals: list[TyrionBillMatchSignalV1] = Field(min_length=4, max_length=4)

    _validate_transaction_ref = field_validator("transaction_ref")(_validate_source_reference)


class TyrionBillMatchResponseV1(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    contract_version: Literal["1.0"] = Field(alias="contractVersion")
    bill_ref: str = Field(
        alias="billRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    match_status: Literal["matched", "noMatch", "ambiguous"] = Field(alias="matchStatus")
    payment_status: Literal["paid", "pending", "unmatched", "ambiguous"] = Field(
        alias="paymentStatus"
    )
    selected_transaction_ref: str | None = Field(
        alias="selectedTransactionRef",
        default=None,
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    candidates: list[TyrionBillMatchCandidateV1] = Field(max_length=10)

    _validate_refs = field_validator("bill_ref", "selected_transaction_ref")(
        _validate_source_reference
    )

    @model_validator(mode="after")
    def validate_decision(self) -> TyrionBillMatchResponseV1:
        refs = [candidate.transaction_ref for candidate in self.candidates]
        if len(refs) != len(set(refs)):
            raise ValueError("candidates must contain unique transactionRef values")
        if self.match_status == "matched":
            if (
                self.selected_transaction_ref is None
                or not self.candidates
                or self.candidates[0].transaction_ref != self.selected_transaction_ref
            ):
                raise ValueError("matched response must select the first candidate")
            expected_payment = (
                "paid" if self.candidates[0].transaction_state == "posted" else "pending"
            )
            if self.payment_status != expected_payment:
                raise ValueError("paymentStatus must agree with selected transaction state")
        elif self.selected_transaction_ref is not None:
            raise ValueError("selectedTransactionRef is only valid for matched responses")
        elif self.match_status == "noMatch" and self.payment_status != "unmatched":
            raise ValueError("noMatch requires paymentStatus unmatched")
        elif self.match_status == "ambiguous" and self.payment_status != "ambiguous":
            raise ValueError("ambiguous match requires paymentStatus ambiguous")
        return self


class TyrionBillMatchIngestRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    obligation_id: str = Field(min_length=1, max_length=200)
    connector_ref: str = Field(min_length=8, max_length=200)
    source_generation: str = Field(min_length=1, max_length=200)
    source_as_of: datetime
    canonical_document_ref: str | None = Field(default=None, min_length=8, max_length=200)
    expected_amount_minor: int = Field(ge=1, le=100_000_000_000)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    response: TyrionBillMatchResponseV1

    def to_snapshot(self) -> PaymentEvidenceSnapshot:
        selected = (
            self.response.candidates[0]
            if self.response.match_status == "matched" and self.response.candidates
            else None
        )
        match_state: MatchState = {
            "matched": "matched",
            "noMatch": "no_match",
            "ambiguous": "ambiguous",
        }[self.response.match_status]
        reason_codes = (
            [f"{signal.kind}_{signal.strength}".lower() for signal in selected.signals]
            if selected
            else [f"bill_match_{match_state}"]
        )
        evidence_ref = (
            self.response.selected_transaction_ref
            or f"{self.response.bill_ref}:{self.source_generation}"
        )
        return PaymentEvidenceSnapshot(
            source_system="tyrion_bill_match",
            connector_ref=self.connector_ref,
            source_generation=self.source_generation,
            source_as_of=self.source_as_of,
            completeness="partial",
            obligation_id=self.obligation_id,
            evidence=[
                NormalizedPaymentEvidence(
                    evidence_ref=evidence_ref,
                    canonical_document_ref=self.canonical_document_ref,
                    transaction_ref=self.response.selected_transaction_ref,
                    kind=(
                        "posted_transaction"
                        if selected and selected.transaction_state == "posted"
                        else "pending_transaction"
                        if selected
                        else "bill"
                    ),
                    score_basis_points=selected.score_basis_points if selected else None,
                    amount_minor=self.expected_amount_minor,
                    currency=self.currency,
                    evidence_date=selected.transaction_date if selected else None,
                    source_state=selected.transaction_state if selected else match_state,
                    match_state=match_state,
                    payment_status=self.response.payment_status,
                    confidence=selected.confidence if selected else None,
                    reason_codes=reason_codes,
                )
            ],
        )


class PaymentSnapshotResult(BaseModel):
    source_generation: str
    disposition: Literal["applied", "replayed", "stale"]
    evidence_count: int = Field(ge=0)
    active_edge_count: int = Field(ge=0)


class PaymentSourceAction(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: CaseAction
    method: Literal["POST"]
    url: str
    expected_revision: int = Field(ge=1)


class PaymentObligationSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    status: str
    revision: int = Field(ge=1)
    expected_amount_minor: int | None = Field(default=None, ge=0)
    currency: str | None = None
    completion_suggested: bool


class PaymentEvidenceSummary(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    kind: str
    payee_hint: str | None = None
    amount_minor: int | None = Field(default=None, ge=0)
    currency: str | None = None
    evidence_date: str | None = None
    source_system: EvidenceSource
    source_state: str
    match_state: MatchState
    payment_status: PaymentStatus
    confidence: Literal["high", "medium", "low"] | None = None
    reason_codes: list[str]
    source_as_of: str
    edge_state: str | None = None


class PaymentHistoryEvent(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str
    action: str
    actor: str
    previous_state: dict
    new_state: dict
    created_at: str


class PaymentReviewItem(BaseModel):
    model_config = ConfigDict(extra="forbid")

    contract_version: Literal["1.0"]
    id: str
    revision: int = Field(ge=1)
    case_kind: str
    state: str
    active: bool
    attention_state: Literal["pending", "delivered", "acknowledged", "settled"]
    source_as_of: str | None
    summary: dict
    obligation: PaymentObligationSummary
    evidence: PaymentEvidenceSummary | None
    owl_deep_link: str
    source_actions: list[PaymentSourceAction]
    history: list[PaymentHistoryEvent] | None = None


class PaymentActionResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    contract_version: Literal["1.0"]
    action: CaseAction
    case: PaymentReviewItem
    source_acknowledgement: Literal[
        "not_required", "acknowledged", "pending_verification", "failed"
    ]
    authoritative_read_back: bool
    idempotent: bool


class PaymentReviewAction(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    action: CaseAction
    expected_revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    evidence_id: str | None = Field(default=None, min_length=1, max_length=200)
    replacement_evidence_id: str | None = Field(default=None, min_length=1, max_length=200)
    allocated_amount_minor: int | None = Field(default=None, ge=0, le=100_000_000_000)
    defer_until: datetime | None = None
    attention_delivery_ref: str | None = Field(default=None, min_length=8, max_length=200)
    note: str | None = Field(default=None, max_length=500)

    @model_validator(mode="after")
    def validate_action_fields(self) -> PaymentReviewAction:
        if self.action in {"confirm", "reject", "clear", "mark_not_applicable"}:
            if not self.evidence_id:
                raise ValueError(f"{self.action} requires evidence_id")
        if self.action == "replace" and (not self.evidence_id or not self.replacement_evidence_id):
            raise ValueError("replace requires evidence_id and replacement_evidence_id")
        if self.action == "defer" and self.defer_until is None:
            raise ValueError("defer requires defer_until")
        if self.action == "deliver_attention" and not self.attention_delivery_ref:
            raise ValueError("deliver_attention requires attention_delivery_ref")
        return self


class PaymentSearchOptions(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    mode: Literal["check", "discovery"] = "check"
    start_date: date | None = None
    end_date: date | None = None
    amount_minor: int | None = Field(default=None, ge=1, le=100_000_000_000)
    amount_tolerance_minor: int | None = Field(default=None, ge=0, le=1_000_000)
    candidate_limit: int | None = Field(default=None, ge=1, le=50)

    @model_validator(mode="after")
    def validate_mode(self) -> PaymentSearchOptions:
        if self.mode == "check" and any(
            value is not None
            for value in (
                self.start_date,
                self.end_date,
                self.amount_minor,
                self.amount_tolerance_minor,
                self.candidate_limit,
            )
        ):
            raise ValueError("search overrides require discovery mode")
        if (
            self.start_date is not None
            and self.end_date is not None
            and self.start_date > self.end_date
        ):
            raise ValueError("search start_date must not be after end_date")
        if (
            self.start_date is not None
            and self.end_date is not None
            and (self.end_date - self.start_date).days >= 3660
        ):
            raise ValueError("discovery search cannot exceed 3660 inclusive days")
        if any(
            value is not None and value > date.today() for value in (self.start_date, self.end_date)
        ):
            raise ValueError("search dates cannot be in the future")
        return self


class PaymentCheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    revision: str = Field(min_length=3, max_length=100, pattern=r"^[A-Za-z0-9._:-]+$")
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    search: PaymentSearchOptions = Field(default_factory=PaymentSearchOptions)


class DocumentPaymentCheckRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    payee: str = Field(min_length=1, max_length=120)
    amount_minor: int = Field(ge=1, le=100_000_000_000)
    currency: str = Field(default="USD", pattern=r"^[A-Z]{3}$")
    bill_date: date | None = None
    due_date: date | None = None
    reference: str | None = Field(default=None, max_length=160)

    @model_validator(mode="after")
    def validate_anchor_date(self) -> DocumentPaymentCheckRequest:
        if self.bill_date is None and self.due_date is None:
            raise ValueError("bill_date or due_date is required")
        return self


class DocumentPaymentDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    action: Literal["confirm", "reject"]
    transaction_ref: str = Field(min_length=1, max_length=160, pattern=_SOURCE_REFERENCE_PATTERN)


class DocumentPaymentBatchDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    revision: int = Field(ge=1)
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    action: Literal["reject_all", "undo_reject"]
    transaction_refs: list[str] = Field(default_factory=list, max_length=25)
    rejection_key: str | None = Field(default=None, min_length=8, max_length=200)

    @model_validator(mode="after")
    def validate_batch(self) -> DocumentPaymentBatchDecisionRequest:
        if self.action == "reject_all" and (
            not self.transaction_refs
            or len(set(self.transaction_refs)) != len(self.transaction_refs)
            or self.rejection_key is not None
        ):
            raise ValueError("reject_all requires distinct transaction references")
        if self.action == "undo_reject" and (not self.rejection_key or self.transaction_refs):
            raise ValueError("undo_reject requires only a rejection key")
        return self


class TyrionBillCheckRequestV2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        populate_by_name=True,
    )

    contract_version: Literal["2.0"] = Field(default="2.0", alias="contractVersion")
    request_ref: str = Field(alias="requestRef", min_length=8, max_length=200)
    bill_ref: str = Field(alias="billRef", min_length=1, max_length=160)
    payee: str = Field(min_length=1, max_length=120)
    expected_amount_minor: int = Field(
        alias="expectedAmountMinor",
        ge=1,
        le=100_000_000_000,
    )
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    due_date: date | None = Field(default=None, alias="dueDate")
    bill_date: date | None = Field(default=None, alias="billDate")
    reference: str | None = Field(default=None, max_length=160)
    account_scope: Literal["configuredEligible"] = Field(
        default="configuredEligible",
        alias="accountScope",
    )
    date_window_days: int | None = Field(default=None, alias="dateWindowDays", ge=0, le=365)
    amount_tolerance_minor: int | None = Field(
        default=None,
        alias="amountToleranceMinor",
        ge=0,
        le=100_000_000,
    )
    candidate_limit: int | None = Field(default=10, alias="candidateLimit", ge=1, le=25)

    @model_validator(mode="after")
    def validate_anchor_date(self) -> TyrionBillCheckRequestV2:
        if self.due_date is None and self.bill_date is None:
            raise ValueError("dueDate or billDate is required")
        return self


class TyrionReceiptAssociationV2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    status: Literal["linked", "differentTransaction"]
    observed_at: datetime = Field(alias="observedAt")


class TyrionBillMatchCandidateV2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    rank: int = Field(ge=1, le=25)
    transaction_ref: str = Field(
        alias="transactionRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    transaction_date: date = Field(alias="transactionDate")
    transaction_state: Literal["posted", "pending"] = Field(alias="transactionState")
    payee: str = Field(min_length=1, max_length=120)
    amount_minor: int = Field(alias="amountMinor", ge=0, le=100_000_000_000)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    account_display_name: str = Field(alias="accountDisplayName", min_length=1, max_length=120)
    account_last_four: str | None = Field(
        default=None,
        alias="accountLastFour",
        pattern=r"^[0-9]{4}$",
    )
    score_basis_points: int = Field(alias="scoreBasisPoints", ge=0, le=10_000)
    confidence: Literal["high", "medium", "low"]
    score_gap_basis_points: int | None = Field(
        default=None,
        alias="scoreGapBasisPoints",
        ge=0,
        le=10_000,
    )
    signals: list[TyrionBillMatchSignalV1] = Field(min_length=4, max_length=4)
    receipt_association: TyrionReceiptAssociationV2 | None = Field(
        default=None,
        alias="receiptAssociation",
    )

    _validate_transaction_ref = field_validator("transaction_ref")(_validate_source_reference)


class TyrionBillMatchSearchContextV2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    anchor_date: date = Field(alias="anchorDate")
    window_start: date = Field(alias="windowStart")
    window_end: date = Field(alias="windowEnd")
    date_window_days: int = Field(alias="dateWindowDays", ge=0, le=365)
    amount_tolerance_minor: int = Field(alias="amountToleranceMinor", ge=0)
    source_as_of: datetime = Field(alias="sourceAsOf")
    searched_at: datetime = Field(alias="searchedAt")
    eligible_account_count: int = Field(alias="eligibleAccountCount", ge=0)
    candidate_pool_size: int = Field(alias="candidatePoolSize", ge=0)


class TyrionBillMatchResponseV2(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    contract_version: Literal["2.0"] = Field(alias="contractVersion")
    request_ref: str = Field(alias="requestRef", min_length=8, max_length=200)
    bill_ref: str = Field(
        alias="billRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    match_status: Literal["matched", "noMatch", "ambiguous"] = Field(alias="matchStatus")
    payment_status: Literal["paid", "pending", "unmatched", "ambiguous"] = Field(
        alias="paymentStatus"
    )
    selected_transaction_ref: str | None = Field(
        alias="selectedTransactionRef",
        default=None,
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    candidates: list[TyrionBillMatchCandidateV2] = Field(max_length=25)
    search_context: TyrionBillMatchSearchContextV2 = Field(alias="searchContext")

    @model_validator(mode="after")
    def validate_decision(self) -> TyrionBillMatchResponseV2:
        refs = [candidate.transaction_ref for candidate in self.candidates]
        if len(refs) != len(set(refs)):
            raise ValueError("candidates must contain unique transactionRef values")
        if [candidate.rank for candidate in self.candidates] != list(
            range(1, len(self.candidates) + 1)
        ):
            raise ValueError("candidate ranks must be contiguous and ordered")
        if self.match_status == "matched":
            if (
                self.selected_transaction_ref is None
                or not self.candidates
                or self.candidates[0].transaction_ref != self.selected_transaction_ref
            ):
                raise ValueError("matched response must select the first candidate")
            expected_payment = (
                "paid" if self.candidates[0].transaction_state == "posted" else "pending"
            )
            if self.payment_status != expected_payment:
                raise ValueError("paymentStatus must agree with selected transaction state")
        elif self.selected_transaction_ref is not None:
            raise ValueError("selectedTransactionRef is only valid for matched responses")
        elif self.match_status == "noMatch" and self.payment_status != "unmatched":
            raise ValueError("noMatch requires paymentStatus unmatched")
        elif self.match_status == "ambiguous" and self.payment_status != "ambiguous":
            raise ValueError("ambiguous match requires paymentStatus ambiguous")
        return self


class TyrionBillMatchCapabilities(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    contract_version: Literal["1.0"] = Field(alias="contractVersion")
    bill_match_versions: list[Literal["1.0", "2.0", "3.0", "4.0"]] = Field(
        alias="billMatchVersions",
        min_length=1,
    )
    unmapped_search_supported: bool = Field(
        default=False, alias="unmappedSearchSupported", strict=True
    )


class TyrionBillSearchV3(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    mode: Literal["check", "discovery"]
    candidate_limit: int = Field(default=20, alias="candidateLimit", ge=1, le=50)
    excluded_transaction_refs: list[str] = Field(
        default_factory=list,
        alias="excludedTransactionRefs",
        max_length=100,
    )
    start_date: date | None = Field(default=None, alias="startDate")
    end_date: date | None = Field(default=None, alias="endDate")
    amount_minor: int | None = Field(
        default=None,
        alias="amountMinor",
        ge=1,
        le=100_000_000_000,
    )
    amount_tolerance_minor: int | None = Field(
        default=None,
        alias="amountToleranceMinor",
        ge=0,
        le=1_000_000,
    )

    @field_validator("excluded_transaction_refs")
    @classmethod
    def validate_exclusions(cls, value: list[str]) -> list[str]:
        refs = [_validate_source_reference(ref) for ref in value]
        if len(refs) != len(set(refs)):
            raise ValueError("excludedTransactionRefs must be unique")
        return refs

    @model_validator(mode="after")
    def validate_discovery_bounds(self) -> TyrionBillSearchV3:
        if self.mode == "check" and any(
            value is not None
            for value in (
                self.start_date,
                self.end_date,
                self.amount_minor,
                self.amount_tolerance_minor,
            )
        ):
            raise ValueError("search overrides require discovery mode")
        if (
            self.start_date is not None
            and self.end_date is not None
            and self.start_date > self.end_date
        ):
            raise ValueError("search startDate must not be after endDate")
        if (
            self.start_date is not None
            and self.end_date is not None
            and (self.end_date - self.start_date).days >= 3660
        ):
            raise ValueError("discovery search cannot exceed 3660 inclusive days")
        if any(
            value is not None and value > date.today() for value in (self.start_date, self.end_date)
        ):
            raise ValueError("search dates cannot be in the future")
        return self


class TyrionBillCheckRequestV3(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        populate_by_name=True,
    )

    contract_version: Literal["3.0"] = Field(default="3.0", alias="contractVersion")
    request_ref: str = Field(alias="requestRef", min_length=8, max_length=200)
    bill_ref: str = Field(alias="billRef", min_length=1, max_length=160)
    payee: str = Field(min_length=1, max_length=120)
    expected_amount_minor: int = Field(
        alias="expectedAmountMinor",
        ge=1,
        le=100_000_000_000,
    )
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    due_date: date | None = Field(default=None, alias="dueDate")
    bill_date: date | None = Field(default=None, alias="billDate")
    reference: str | None = Field(default=None, max_length=160)
    account_scope: Literal["configuredEligible"] = Field(
        default="configuredEligible",
        alias="accountScope",
    )
    date_window_days: int | None = Field(default=None, alias="dateWindowDays", ge=0, le=30)
    amount_tolerance_minor: int | None = Field(
        default=None,
        alias="amountToleranceMinor",
        ge=0,
        le=1_000_000,
    )
    connector_ref: str | None = Field(
        default=None, alias="connectorRef", min_length=1, max_length=200
    )
    reviewed_payee_refs: list[str] = Field(
        default_factory=list,
        alias="reviewedPayeeRefs",
        max_length=50,
    )
    search: TyrionBillSearchV3

    @field_validator("reviewed_payee_refs")
    @classmethod
    def validate_reviewed_payee_refs(cls, value: list[str]) -> list[str]:
        refs = [_validate_source_reference(ref) for ref in value]
        if len(refs) != len(set(refs)):
            raise ValueError("reviewedPayeeRefs must be unique")
        return refs

    @model_validator(mode="after")
    def validate_anchor_date(self) -> TyrionBillCheckRequestV3:
        if self.due_date is None and self.bill_date is None:
            raise ValueError("dueDate or billDate is required")
        if self.reviewed_payee_refs and not self.connector_ref:
            raise ValueError("connectorRef is required with reviewedPayeeRefs")
        return self


class TyrionBillMatchCandidateV3(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    rank: int = Field(ge=1, le=50)
    transaction_ref: str = Field(
        alias="transactionRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    transaction_date: date = Field(alias="transactionDate")
    transaction_state: Literal["posted", "pending"] = Field(alias="transactionState")
    payee: str = Field(min_length=1, max_length=120)
    payee_ref: str | None = Field(alias="payeeRef", min_length=1, max_length=200)
    reviewed_payee_match: bool = Field(alias="reviewedPayeeMatch")
    amount_minor: int = Field(alias="amountMinor", ge=0, le=100_000_000_000)
    currency: str = Field(pattern=r"^[A-Z]{3}$")
    account_display_name: str = Field(alias="accountDisplayName", min_length=1, max_length=120)
    account_last_four: str | None = Field(
        default=None,
        alias="accountLastFour",
        pattern=r"^[0-9]{4}$",
    )
    score_basis_points: int = Field(alias="scoreBasisPoints", ge=0, le=10_000)
    confidence: Literal["high", "medium", "low"]
    score_gap_basis_points: int | None = Field(
        default=None,
        alias="scoreGapBasisPoints",
        ge=0,
        le=10_000,
    )
    signals: list[TyrionBillMatchSignalV1] = Field(min_length=4, max_length=4)
    receipt_association: TyrionReceiptAssociationV2 | None = Field(
        default=None,
        alias="receiptAssociation",
    )

    _validate_transaction_ref = field_validator("transaction_ref")(_validate_source_reference)

    @model_validator(mode="after")
    def validate_reviewed_identity(self) -> TyrionBillMatchCandidateV3:
        if self.reviewed_payee_match and self.payee_ref is None:
            raise ValueError("reviewedPayeeMatch requires payeeRef")
        return self


class TyrionBillCheckRequestV4(TyrionBillCheckRequestV3):
    contract_version: Literal["4.0"] = Field(default="4.0", alias="contractVersion")


class TyrionBillMatchCandidateV4(TyrionBillMatchCandidateV3):
    check_number_indicator: str | None = Field(
        alias="checkNumberIndicator", pattern=r"^[0-9]{1,12}$"
    )


class TyrionBillMatchSearchContextV3(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    anchor_date: date = Field(alias="anchorDate")
    window_start: date = Field(alias="windowStart")
    window_end: date = Field(alias="windowEnd")
    date_window_days: int = Field(alias="dateWindowDays", ge=0, le=3660)
    amount_tolerance_minor: int = Field(alias="amountToleranceMinor", ge=0)
    source_as_of: datetime = Field(alias="sourceAsOf")
    searched_at: datetime = Field(alias="searchedAt")
    eligible_account_count: int = Field(alias="eligibleAccountCount", ge=0)
    candidate_pool_size: int = Field(alias="candidatePoolSize", ge=0)
    mode: Literal["check", "discovery"]
    search_amount_minor: int = Field(alias="searchAmountMinor", ge=1)
    search_amount_tolerance_minor: int = Field(alias="searchAmountToleranceMinor", ge=0)
    scoring_amount_minor: int = Field(alias="scoringAmountMinor", ge=1)
    result_limit: int = Field(alias="resultLimit", ge=1, le=50)
    results_truncated: bool = Field(alias="resultsTruncated")


class TyrionBillMatchResponseV3(BaseModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    contract_version: Literal["3.0"] = Field(alias="contractVersion")
    request_ref: str = Field(alias="requestRef", min_length=8, max_length=200)
    bill_ref: str = Field(
        alias="billRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    disposition: Literal["noCandidates", "belowThreshold", "ambiguous", "suggested"]
    advisory_transaction_ref: str | None = Field(
        default=None,
        alias="advisoryTransactionRef",
        min_length=1,
        max_length=160,
        pattern=_SOURCE_REFERENCE_PATTERN,
    )
    candidates: list[TyrionBillMatchCandidateV3] = Field(max_length=50)
    search_context: TyrionBillMatchSearchContextV3 = Field(alias="searchContext")

    @model_validator(mode="after")
    def validate_advisory(self) -> TyrionBillMatchResponseV3:
        refs = [candidate.transaction_ref for candidate in self.candidates]
        if len(refs) != len(set(refs)):
            raise ValueError("candidates must contain unique transactionRef values")
        if [candidate.rank for candidate in self.candidates] != list(
            range(1, len(self.candidates) + 1)
        ):
            raise ValueError("candidate ranks must be contiguous and ordered")
        if self.disposition == "suggested":
            if self.advisory_transaction_ref not in refs:
                raise ValueError("suggested disposition requires an advisory candidate")
        elif self.advisory_transaction_ref is not None:
            raise ValueError("advisoryTransactionRef is only valid for suggested disposition")
        return self


class TyrionBillMatchResponseV4(TyrionBillMatchResponseV3):
    contract_version: Literal["4.0"] = Field(alias="contractVersion")
    candidates: list[TyrionBillMatchCandidateV4] = Field(max_length=50)


class PaymentCheckResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    contract_version: Literal["2.0"] = "2.0"
    run_id: str
    status: Literal["checking", "completed", "source_unavailable"]
    idempotent: bool
    payment: dict


class PaymentConfirmRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    revision: str = Field(min_length=3, max_length=100, pattern=r"^[A-Za-z0-9._:-]+$")
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")


class PaymentCandidateDecisionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    contract_version: Literal["1.0"] = "1.0"
    action: Literal["confirm", "reject", "reject_all", "undo_reject"]
    revision: str = Field(min_length=3, max_length=100, pattern=r"^[A-Za-z0-9._:-]+$")
    idempotency_key: str = Field(min_length=8, max_length=200, pattern=r"^[A-Za-z0-9._:-]+$")
    evidence_id: str | None = Field(default=None, min_length=1, max_length=200)
    rejection_key: str | None = Field(default=None, min_length=8, max_length=200)

    @model_validator(mode="after")
    def validate_candidate(self) -> PaymentCandidateDecisionRequest:
        if self.action in {"confirm", "reject"} and not self.evidence_id:
            raise ValueError(f"{self.action} requires evidence_id")
        if self.action == "undo_reject" and not self.rejection_key:
            raise ValueError("undo_reject requires rejection_key")
        return self


class RevisionConflictError(ValueError):
    pass


class IdempotencyConflictError(ValueError):
    pass


class PaymentCheckInProgressError(ValueError):
    pass


class TyrionInvalidResponseError(ValueError):
    pass


class PaymentSearchLimitError(ValueError):
    pass


def _validate_payee_identity_scope(
    request: TyrionBillCheckRequestV3, result: TyrionBillMatchResponseV3
) -> None:
    for candidate in result.candidates:
        if request.connector_ref is None:
            if candidate.payee_ref is not None or candidate.reviewed_payee_match:
                raise ValueError("Unmapped searches must not return payee identity")
        elif candidate.payee_ref is None:
            raise ValueError("Configured searches must return payee identity")


class TyrionBillMatchingClient:
    def __init__(
        self,
        *,
        url: str,
        api_token: str | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        verify_ssl: bool = True,
        timeout_seconds: float = TYRION_BILL_MATCH_TIMEOUT_SECONDS,
    ):
        self.url = url
        self.api_token = api_token
        self.transport = transport
        self.verify_ssl = verify_ssl
        self.timeout_seconds = timeout_seconds

    async def bill_match_capabilities(self) -> TyrionBillMatchCapabilities | None:
        headers = {"Accept": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        async with httpx.AsyncClient(
            timeout=self.timeout_seconds,
            verify=self.verify_ssl,
            transport=self.transport,
        ) as client:
            response = await client.get(self.url, headers=headers)
        if response.status_code == 405:
            try:
                payload = response.json()
            except ValueError as exc:
                raise TyrionInvalidResponseError("tyrion_capabilities_response_invalid") from exc
            if payload == {
                "error": {
                    "code": "method_not_allowed",
                    "message": "Method not allowed for this operation",
                }
            }:
                return None
            raise TyrionInvalidResponseError("tyrion_capabilities_response_invalid")
        response.raise_for_status()
        try:
            payload = response.json()
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_capabilities_response_invalid") from exc
        try:
            return TyrionBillMatchCapabilities.model_validate(payload)
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_capabilities_response_invalid") from exc

    async def check(self, request: TyrionBillCheckRequestV2) -> TyrionBillMatchResponseV2:
        response = await self._post(request)
        try:
            return TyrionBillMatchResponseV2.model_validate(response)
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_response_invalid") from exc

    async def check_v3(self, request: TyrionBillCheckRequestV3) -> TyrionBillMatchResponseV3:
        payload = request.model_dump(by_alias=True, mode="json", exclude_none=True)
        if len(json.dumps(payload, separators=(",", ":")).encode("utf-8")) > 32 * 1024:
            raise PaymentSearchLimitError("payment_v3_request_too_large")
        response = await self._post_payload(payload)
        try:
            result = TyrionBillMatchResponseV3.model_validate(response)
            _validate_payee_identity_scope(request, result)
            return result
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_v3_response_invalid") from exc

    async def check_v4(self, request: TyrionBillCheckRequestV4) -> TyrionBillMatchResponseV4:
        payload = request.model_dump(by_alias=True, mode="json", exclude_none=True)
        if len(json.dumps(payload, separators=(",", ":")).encode("utf-8")) > 32 * 1024:
            raise PaymentSearchLimitError("payment_v3_request_too_large")
        response = await self._post_payload(payload)
        try:
            result = TyrionBillMatchResponseV4.model_validate(response)
            _validate_payee_identity_scope(request, result)
            return result
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_v4_response_invalid") from exc

    async def _post(self, request: TyrionBillCheckRequestV2) -> dict:
        return await self._post_payload(
            request.model_dump(by_alias=True, mode="json", exclude_none=True)
        )

    async def _post_payload(self, payload: dict) -> dict:
        headers = {"Accept": "application/json"}
        if self.api_token:
            headers["Authorization"] = f"Bearer {self.api_token}"
        async with httpx.AsyncClient(
            timeout=self.timeout_seconds,
            verify=self.verify_ssl,
            transport=self.transport,
        ) as client:
            response = await client.post(self.url, headers=headers, json=payload)
            response.raise_for_status()
        try:
            body = response.json()
        except ValueError as exc:
            raise TyrionInvalidResponseError("tyrion_response_invalid") from exc
        if not isinstance(body, dict):
            raise TyrionInvalidResponseError("tyrion_response_invalid")
        return body


class DocumentPaymentReconciliationService:
    """Document-scoped transaction search and review without an Action or Obligation."""

    def __init__(
        self,
        db: Session,
        *,
        bill_matching_connector_ref: str = TYRION_BILL_MATCH_CONNECTOR_REF,
    ):
        self.db = db
        self.bill_matching_connector_ref = bill_matching_connector_ref

    def projection(self, document_id: int) -> dict:
        check = self.db.get(DocumentPaymentCheck, document_id)
        links = (
            self.db.query(DocumentPaymentEvidenceLink)
            .filter_by(document_id=document_id)
            .order_by(DocumentPaymentEvidenceLink.created_at, DocumentPaymentEvidenceLink.id)
            .all()
        )
        link_by_ref = {link.transaction_ref: link for link in links}
        response = check.response_payload if check and check.response_payload else {}
        raw_candidates = response.get("candidates") or []
        names = category_names(
            self.db,
            self.bill_matching_connector_ref,
            [raw["transactionRef"] for raw in raw_candidates],
        )
        candidates = []
        for raw in raw_candidates:
            transaction_ref = raw["transactionRef"]
            link = link_by_ref.get(transaction_ref)
            candidates.append(
                {
                    "id": transaction_ref,
                    "payee": raw["payee"],
                    "amount": raw["amountMinor"] / 100,
                    "currency": raw["currency"],
                    "transaction_date": raw["transactionDate"],
                    "status": raw["transactionState"],
                    "account_display_name": raw["accountDisplayName"],
                    "account_last_four": raw.get("accountLastFour"),
                    "confidence": raw["confidence"],
                    "score": raw["scoreBasisPoints"] / 100,
                    "rank": raw["rank"],
                    "score_gap_basis_points": raw.get("scoreGapBasisPoints"),
                    "match_reasons": [
                        f"{signal['kind']}_{signal['strength']}".lower()
                        for signal in raw["signals"]
                    ],
                    "recorded": bool(link and link.state == "confirmed"),
                    "rejected": bool(link and link.state == "rejected"),
                    "can_confirm": not link or link.state != "confirmed",
                    "can_reject": not link or link.state != "rejected",
                }
            )
            if transaction_ref in names:
                candidates[-1]["category_name"] = names[transaction_ref]
        match_status = response.get("matchStatus")
        selected = next(
            (item for item in candidates if item["id"] == response.get("selectedTransactionRef")),
            None,
        )
        if check is None:
            state = "unchecked"
        elif check.status == "checking":
            state = "checking"
        elif check.status == "source_unavailable":
            state = "source_unavailable"
        elif match_status == "ambiguous":
            state = "multiple_matches"
        elif match_status == "noMatch":
            state = "no_match"
        elif selected and selected["status"] == "posted":
            state = "posted_match"
        elif selected:
            state = "pending_match"
        else:
            state = "unchecked"
        return {
            "state": state,
            "revision": check.revision if check else 1,
            "criteria": (
                {
                    "payee": check.request_payload.get("payee"),
                    "amount_minor": check.request_payload.get("expectedAmountMinor"),
                    "currency": check.request_payload.get("currency"),
                    "bill_date": check.request_payload.get("billDate"),
                    "due_date": check.request_payload.get("dueDate"),
                    "reference": check.request_payload.get("reference"),
                }
                if check and check.request_payload
                else None
            ),
            "checked_at": check.checked_at.isoformat() if check and check.checked_at else None,
            "message": (check.error_code.replace("_", " ") if check and check.error_code else None),
            "candidates": candidates,
            "confirmed_evidence": [
                {
                    "id": link.id,
                    "transaction_ref": link.transaction_ref,
                    "candidate": link.candidate,
                    "state": link.state,
                    "updated_at": link.updated_at.isoformat() if link.updated_at else None,
                }
                for link in links
                if link.state == "confirmed"
            ],
            "search_context": response.get("searchContext"),
            **({"notice": response["owlNotice"]} if response.get("owlNotice") else {}),
        }

    def start_check(
        self,
        document_id: int,
        request: DocumentPaymentCheckRequest,
    ) -> tuple[DocumentPaymentCheck, TyrionBillCheckRequestV2, bool]:
        request_payload = request.model_dump(mode="json", exclude={"revision", "idempotency_key"})
        digest = _digest(request_payload)
        existing = self.db.get(DocumentPaymentCheck, document_id)
        if existing and existing.idempotency_key == request.idempotency_key:
            if existing.request_digest != digest:
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            return existing, TyrionBillCheckRequestV2.model_validate(existing.request_payload), True
        if existing and existing.status == "checking":
            raise PaymentCheckInProgressError("payment_check_in_progress")
        if (existing.revision if existing else 1) != request.revision:
            raise RevisionConflictError("document_payment_check_revision_conflict")

        run_id = _stable_id("document_payment_check", str(document_id), request.idempotency_key)
        tyrion_request = TyrionBillCheckRequestV2(
            requestRef=run_id,
            billRef=f"paperless:{document_id}",
            payee=request.payee,
            expectedAmountMinor=request.amount_minor,
            currency=request.currency,
            billDate=request.bill_date,
            dueDate=request.due_date,
            reference=request.reference,
            candidateLimit=_CANDIDATE_POOL_SIZE,
        )
        if existing is None:
            check = DocumentPaymentCheck(
                document_id=document_id,
                revision=2,
                status="checking",
                run_id=run_id,
                idempotency_key=request.idempotency_key,
                request_digest=digest,
                request_payload=tyrion_request.model_dump(by_alias=True, mode="json"),
            )
            self.db.add(check)
        else:
            claimed = (
                self.db.query(DocumentPaymentCheck)
                .filter(
                    DocumentPaymentCheck.document_id == document_id,
                    DocumentPaymentCheck.revision == request.revision,
                    DocumentPaymentCheck.status != "checking",
                )
                .update(
                    {
                        DocumentPaymentCheck.revision: request.revision + 1,
                        DocumentPaymentCheck.status: "checking",
                        DocumentPaymentCheck.run_id: run_id,
                        DocumentPaymentCheck.idempotency_key: request.idempotency_key,
                        DocumentPaymentCheck.request_digest: digest,
                        DocumentPaymentCheck.request_payload: tyrion_request.model_dump(
                            by_alias=True, mode="json"
                        ),
                        DocumentPaymentCheck.error_code: None,
                        DocumentPaymentCheck.response_payload: None,
                    },
                    synchronize_session=False,
                )
            )
            if claimed != 1:
                self.db.rollback()
                raise RevisionConflictError("document_payment_check_revision_conflict")
            check = existing
        try:
            self.db.commit()
        except IntegrityError as exc:
            self.db.rollback()
            raise RevisionConflictError("document_payment_check_revision_conflict") from exc
        self.db.refresh(check)
        return check, tyrion_request, False

    def finish_check(
        self,
        document_id: int,
        run_id: str,
        response: TyrionBillMatchResponseV2,
        *,
        preferences: MatchPreferences | None = None,
    ) -> dict:
        check = self.db.get(DocumentPaymentCheck, document_id)
        if not check or check.run_id != run_id or check.status != "checking":
            raise RevisionConflictError("document_payment_check_revision_conflict")
        if response.request_ref != run_id:
            raise ValueError("tyrion_request_ref_mismatch")
        if response.bill_ref != f"paperless:{document_id}":
            raise ValueError("tyrion_bill_ref_mismatch")
        response, hidden = apply_match_policy(
            response,
            _request_preferences(
                preferences,
                check.request_payload,
                protected_transaction_refs(self.db, document_id),
            ),
            limit=DEFAULT_CHECK_CANDIDATE_LIMIT,
        )
        payload = response.model_dump(by_alias=True, mode="json")
        if hidden:
            payload["owlNotice"] = hidden_notice(hidden)
        check.status = "completed"
        check.response_payload = payload
        check.error_code = None
        check.checked_at = response.search_context.searched_at.replace(tzinfo=None)
        self.db.commit()
        return self.projection(document_id)

    def fail_check(self, document_id: int, run_id: str, error_code: str) -> dict:
        check = self.db.get(DocumentPaymentCheck, document_id)
        if check and check.run_id == run_id and check.status == "checking":
            check.status = "source_unavailable"
            check.error_code = error_code
            check.checked_at = _utcnow()
            self.db.commit()
        return self.projection(document_id)

    def decide(
        self,
        document_id: int,
        request: DocumentPaymentDecisionRequest,
        *,
        actor: str,
    ) -> dict:
        payload = request.model_dump(mode="json")
        payload_digest = _digest(payload)
        prior = (
            self.db.query(DocumentPaymentEvidenceEvent)
            .filter_by(document_id=document_id, idempotency_key=request.idempotency_key)
            .first()
        )
        if prior:
            if prior.new_state.get("payload_digest") != payload_digest:
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            return {**self.projection(document_id), "idempotent": True}
        check = self.db.get(DocumentPaymentCheck, document_id)
        if not check or check.status != "completed":
            raise ValueError("document_payment_candidates_unavailable")
        if check.revision != request.revision:
            raise RevisionConflictError("document_payment_check_revision_conflict")
        response = check.response_payload or {}
        candidate = next(
            (
                item
                for item in response.get("candidates", [])
                if item["transactionRef"] == request.transaction_ref
            ),
            None,
        )
        self._claim_review_revision(document_id, request.revision)
        self.db.refresh(check)
        link = (
            self.db.query(DocumentPaymentEvidenceLink)
            .filter_by(document_id=document_id, transaction_ref=request.transaction_ref)
            .first()
        )
        if candidate is None:
            if request.action != "reject" or not link or link.state != "confirmed":
                self.db.rollback()
                raise ValueError("document_payment_candidate_not_found")
            candidate = link.candidate
        previous_state = {"state": link.state} if link else {}
        new_state = {
            "state": "confirmed" if request.action == "confirm" else "rejected",
            "payload_digest": payload_digest,
        }
        if link is None:
            link = DocumentPaymentEvidenceLink(
                id=_stable_id("document_payment_link", str(document_id), request.transaction_ref),
                document_id=document_id,
                transaction_ref=request.transaction_ref,
                state=new_state["state"],
                candidate=candidate,
            )
            self.db.add(link)
        else:
            link.state = new_state["state"]
            link.candidate = candidate
            link.revision += 1
        self.db.add(
            DocumentPaymentEvidenceEvent(
                id=_stable_id("document_payment_event", str(document_id), request.idempotency_key),
                document_id=document_id,
                transaction_ref=request.transaction_ref,
                action=request.action,
                actor=actor,
                idempotency_key=request.idempotency_key,
                previous_state=previous_state,
                new_state=new_state,
                revision=check.revision,
            )
        )
        self.db.commit()
        return {**self.projection(document_id), "idempotent": False}

    def _claim_review_revision(self, document_id: int, revision: int) -> None:
        claimed = self.db.execute(
            update(DocumentPaymentCheck)
            .where(
                DocumentPaymentCheck.document_id == document_id,
                DocumentPaymentCheck.status == "completed",
                DocumentPaymentCheck.revision == revision,
            )
            .values(revision=DocumentPaymentCheck.revision + 1)
            .execution_options(synchronize_session=False)
        ).rowcount
        if claimed != 1:
            self.db.rollback()
            raise RevisionConflictError("document_payment_check_revision_conflict")

    def decide_batch(
        self, document_id: int, request: DocumentPaymentBatchDecisionRequest, *, actor: str
    ) -> dict:
        digest = _digest(request.model_dump(mode="json"))
        prior = (
            self.db.query(DocumentPaymentEvidenceEvent)
            .filter_by(document_id=document_id, idempotency_key=request.idempotency_key)
            .first()
        )
        if prior:
            if prior.new_state.get("payload_digest") != digest:
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            return {**self.projection(document_id), "idempotent": True}
        check = self.db.get(DocumentPaymentCheck, document_id)
        if not check or check.status != "completed":
            raise ValueError("document_payment_candidates_unavailable")
        self._claim_review_revision(document_id, request.revision)
        self.db.refresh(check)
        snapshots = []
        if request.action == "reject_all":
            candidates = {
                item["transactionRef"]: item
                for item in (check.response_payload or {}).get("candidates", [])
            }
            for ref in request.transaction_refs:
                candidate = candidates.get(ref)
                if candidate is None:
                    self.db.rollback()
                    raise ValueError("document_payment_candidate_not_found")
                link = (
                    self.db.query(DocumentPaymentEvidenceLink)
                    .filter_by(document_id=document_id, transaction_ref=ref)
                    .first()
                )
                if link and link.state in {"confirmed", "rejected"}:
                    self.db.rollback()
                    raise ValueError("document_payment_candidate_not_reviewable")
                if link is None:
                    link = DocumentPaymentEvidenceLink(
                        id=_stable_id("document_payment_link", str(document_id), ref),
                        document_id=document_id,
                        transaction_ref=ref,
                        state="rejected",
                        candidate=candidate,
                        revision=1,
                    )
                    self.db.add(link)
                    snapshots.append({"ref": ref, "created": True, "revision": 1})
                else:
                    snapshots.append(
                        {
                            "ref": ref,
                            "created": False,
                            "state": link.state,
                            "candidate": link.candidate,
                            "revision": link.revision + 1,
                        }
                    )
                    link.state = "rejected"
                    link.candidate = candidate
                    link.revision += 1
        else:
            rejection = (
                self.db.query(DocumentPaymentEvidenceEvent)
                .filter_by(
                    document_id=document_id,
                    idempotency_key=request.rejection_key,
                    action="reject_all",
                )
                .first()
            )
            if not rejection:
                self.db.rollback()
                raise ValueError("document_payment_rejection_not_undoable")
            later_events = (
                self.db.query(DocumentPaymentEvidenceEvent)
                .filter(
                    DocumentPaymentEvidenceEvent.document_id == document_id,
                    DocumentPaymentEvidenceEvent.revision > rejection.revision,
                )
                .all()
            )
            changed_refs = {
                event.transaction_ref
                for event in later_events
                if event.action in {"confirm", "reject"}
            }
            changed_refs.update(
                item["ref"]
                for event in later_events
                if event.action in {"reject_all", "undo_reject"}
                for item in event.new_state.get("snapshots", [])
            )
            for snapshot in rejection.new_state.get("snapshots", []):
                if snapshot["ref"] in changed_refs:
                    continue
                link = (
                    self.db.query(DocumentPaymentEvidenceLink)
                    .filter_by(document_id=document_id, transaction_ref=snapshot["ref"])
                    .first()
                )
                if not link or link.state != "rejected" or link.revision != snapshot["revision"]:
                    continue
                if snapshot["created"]:
                    self.db.delete(link)
                else:
                    link.state = snapshot["state"]
                    link.candidate = snapshot["candidate"]
                    link.revision += 1
                snapshots.append({"ref": snapshot["ref"]})
        self.db.add(
            DocumentPaymentEvidenceEvent(
                id=_stable_id("document_payment_event", str(document_id), request.idempotency_key),
                document_id=document_id,
                transaction_ref="bulk",
                action=request.action,
                actor=actor,
                idempotency_key=request.idempotency_key,
                previous_state={},
                new_state={"payload_digest": digest, "snapshots": snapshots},
                revision=check.revision,
            )
        )
        self.db.commit()
        return {**self.projection(document_id), "idempotent": False}


class PaymentReconciliationService:
    def __init__(
        self,
        db: Session,
        *,
        bill_matching_connector_ref: str = TYRION_BILL_MATCH_CONNECTOR_REF,
    ):
        self.db = db
        self.bill_matching_connector_ref = bill_matching_connector_ref
        self._paused_background_obligation: str | None = None

    def _review_paused(self, obligation_id: str) -> bool:
        snoozed = (
            self.db.query(Action.id)
            .filter_by(obligation_id=obligation_id, status="snoozed")
            .first()
        )
        deferred = (
            self.db.query(PaymentReconciliationCase.id)
            .filter(
                PaymentReconciliationCase.obligation_id == obligation_id,
                PaymentReconciliationCase.active.is_(True),
                PaymentReconciliationCase.state == "deferred",
                or_(
                    PaymentReconciliationCase.deferred_until.is_(None),
                    PaymentReconciliationCase.deferred_until > _utcnow(),
                ),
            )
            .first()
        )
        return bool(snoozed or deferred)

    def _pause_background_review(self, run: PaymentCheckRun) -> None:
        started = self.db.get(PaymentRelationshipEvent, _stable_id("event", run.id, "checking"))
        self._paused_background_obligation = (
            run.obligation_id
            if started and started.actor == "system" and self._review_paused(run.obligation_id)
            else None
        )

    def resume_background_reviews(self, obligation_id: str) -> None:
        cases = (
            self.db.query(PaymentReconciliationCase)
            .filter_by(obligation_id=obligation_id, background_suppressed=True)
            .all()
        )
        if not cases or self._review_paused(obligation_id):
            return
        for case in cases:
            edge = (
                self.db.query(ObligationPaymentEdge)
                .filter_by(obligation_id=obligation_id, evidence_id=case.evidence_id)
                .first()
                if case.evidence_id
                else None
            )
            evidence = self.db.get(PaymentEvidence, case.evidence_id) if case.evidence_id else None
            case.active = case.evidence_id is None or bool(
                edge and edge.state in {"active", "proposed"} and evidence and evidence.active
            )
            case.state = "open" if case.active else "resolved"
            if case.active and case.attention_state == "settled":
                case.attention_state = "pending"
            case.background_suppressed = False
            case.revision += 1
        self.db.flush()

    @staticmethod
    def _action_revision(action: Action, obligation: Obligation) -> str:
        return f"v1:{action.version or 1}:{obligation.revision or 1}"

    def background_check_candidates(
        self,
        *,
        now: datetime,
        limit: int | None,
        action_id: int | None = None,
        ignore_freshness: bool = False,
    ):
        """Find open obligations with enough information and no active check."""
        recent_run = (
            self.db.query(PaymentCheckRun.id)
            .filter(
                PaymentCheckRun.obligation_id == Obligation.id,
                or_(
                    (PaymentCheckRun.status == "completed")
                    & (PaymentCheckRun.updated_at > now - BACKGROUND_CHECK_FRESH_FOR),
                    (PaymentCheckRun.status == "source_unavailable")
                    & (PaymentCheckRun.updated_at > now - BACKGROUND_CHECK_RETRY_AFTER),
                    (PaymentCheckRun.status == "checking")
                    & (PaymentCheckRun.updated_at > now - TYRION_CHECK_STALE_AFTER),
                ),
            )
            .exists()
        )
        active_run = (
            self.db.query(PaymentCheckRun.id)
            .filter(
                PaymentCheckRun.obligation_id == Obligation.id,
                PaymentCheckRun.status == "checking",
                PaymentCheckRun.updated_at > now - TYRION_CHECK_STALE_AFTER,
            )
            .exists()
        )
        last_attempt = (
            self.db.query(func.max(PaymentCheckRun.updated_at))
            .filter(PaymentCheckRun.obligation_id == Obligation.id)
            .correlate(Obligation)
            .scalar_subquery()
        )
        query = (
            self.db.query(Action, Obligation)
            .join(Obligation, Action.obligation_id == Obligation.id)
            .filter(
                func.upper(Action.action_type) == "PAY",
                Action.status.in_(("pending", "acknowledged", "snoozed")),
                Action.action_ready.is_(True),
                Action.is_confirmed,
                Action.superseded_by_action_id.is_(None),
                or_(
                    Obligation.primary_action_id == Action.id,
                    Obligation.primary_action_id.is_(None) & Action.is_primary.is_(True),
                ),
                Obligation.status.in_(("open", "payment_detected")),
                or_(Action.due_date.isnot(None), Action.document_date.isnot(None)),
                Action.amount >= 0.01,
                Action.amount <= 1_000_000_000,
                func.length(
                    func.trim(
                        func.coalesce(
                            func.nullif(Action.payee_or_owner, ""), Action.correspondent, ""
                        )
                    )
                )
                > 0,
                ~(active_run if ignore_freshness else recent_run),
            )
        )
        if action_id is not None:
            query = query.filter(Action.id == action_id)
        return (
            query.order_by(
                last_attempt.asc(),
                Action.due_date.is_(None),
                Action.due_date.asc(),
                Action.id.asc(),
            )
            .limit(limit)
            .all()
        )

    def payment_projection(self, action_id: int, *, finalize_expired: bool = True) -> dict:
        action = self.db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise KeyError("action_not_found")
        if (action.action_type or "").upper() != "PAY" or not action.obligation_id:
            raise ValueError("payment_check_not_eligible")
        obligation = self.db.query(Obligation).filter_by(id=action.obligation_id).one()
        revision = self._action_revision(action, obligation)
        latest_run = (
            self.db.query(PaymentCheckRun)
            .filter_by(obligation_id=obligation.id)
            .order_by(PaymentCheckRun.updated_at.desc(), PaymentCheckRun.created_at.desc())
            .first()
        )
        expired = bool(latest_run and self._is_stale_check(latest_run))
        if expired and finalize_expired:
            return self.fail_check(
                latest_run.id,
                connector_ref=self.bill_matching_connector_ref,
                error_code="tyrion_check_expired",
            )
        cases = (
            self.db.query(PaymentReconciliationCase)
            .filter_by(obligation_id=obligation.id, active=True)
            .order_by(
                PaymentReconciliationCase.updated_at.desc(),
                PaymentReconciliationCase.created_at.desc(),
            )
            .all()
        )
        evidence_rows = (
            self.db.query(PaymentEvidence, ObligationPaymentEdge)
            .join(
                ObligationPaymentEdge,
                ObligationPaymentEdge.evidence_id == PaymentEvidence.id,
            )
            .filter(
                ObligationPaymentEdge.obligation_id == obligation.id,
                ObligationPaymentEdge.state.in_(("active", "proposed")),
                PaymentEvidence.active.is_(True),
                PaymentEvidence.source_system == "tyrion_bill_match",
            )
            .order_by(PaymentEvidence.source_as_of.desc(), PaymentEvidence.id)
            .all()
        )
        latest_generation_rows = (
            self.db.query(PaymentEvidence, ObligationPaymentEdge)
            .join(
                ObligationPaymentEdge,
                ObligationPaymentEdge.evidence_id == PaymentEvidence.id,
            )
            .filter(
                ObligationPaymentEdge.obligation_id == obligation.id,
                PaymentEvidence.source_system == "tyrion_bill_match",
                PaymentEvidence.source_generation == latest_run.id,
            )
            .all()
            if latest_run
            else []
        )
        rejected_transaction_refs = set(self.dismissed_transaction_refs(obligation.id))
        latest_evidence = evidence_rows[0][0] if evidence_rows else None
        latest_response = latest_run.response_payload or {} if latest_run else {}
        selected_transaction_ref = latest_response.get(
            "selectedTransactionRef", latest_response.get("advisoryTransactionRef")
        )
        selected_evidence = next(
            (
                evidence
                for evidence, edge in latest_generation_rows
                if edge.state in {"active", "proposed"}
                and evidence.transaction_ref == selected_transaction_ref
            ),
            None,
        )
        primary_evidence = selected_evidence or latest_evidence
        state = "unchecked"
        if expired:
            state = "source_unavailable"
        elif latest_run and latest_run.status == "checking":
            state = "checking"
        else:
            blocking_case_states = {
                "partial_payment": "partial_payment",
                "source_unavailable": "source_unavailable",
                "projection_failed": "source_unavailable",
                "stale": "stale",
                "conflict": "conflict",
                "double_payment": "possible_double_payment",
            }
            exceptional = next(
                (
                    blocking_case_states[case.case_kind]
                    for case in cases
                    if case.case_kind in blocking_case_states
                ),
                None,
            )
            if exceptional:
                state = exceptional
            elif primary_evidence and primary_evidence.match_state == "matched":
                state = (
                    "posted_match"
                    if primary_evidence.payment_status == "paid"
                    else "pending_match"
                    if primary_evidence.payment_status == "pending"
                    else "no_match"
                )
            elif latest_response.get("disposition") == "suggested":
                advisory_candidate = next(
                    (
                        item
                        for item in latest_response.get("candidates", [])
                        if item.get("transactionRef") == selected_transaction_ref
                    ),
                    None,
                )
                state = (
                    "posted_match"
                    if advisory_candidate and advisory_candidate.get("transactionState") == "posted"
                    else "pending_match"
                    if advisory_candidate
                    and advisory_candidate.get("transactionState") == "pending"
                    else "multiple_matches"
                )
            elif latest_response.get("disposition") == "ambiguous":
                state = "multiple_matches"
            elif latest_response.get("disposition") in {"noCandidates", "belowThreshold"}:
                state = "no_match"
            elif any(case.case_kind == "ambiguous" for case in cases):
                state = "multiple_matches"
            elif primary_evidence and primary_evidence.match_state == "no_match":
                state = "no_match"
        if (
            action.status == "completed"
            and obligation.status == "settled"
            and any(
                edge.manual_precedence and evidence.payment_status == "paid"
                for evidence, edge in evidence_rows
            )
        ):
            state = "confirmed"

        checked_at = None
        raw_search_context = (
            (latest_run.response_payload or {}).get("searchContext")
            if latest_run and latest_run.response_payload
            else None
        )
        raw_run_result = latest_run.result or {} if latest_run else {}
        discovery_available = bool(
            latest_run
            and (latest_run.request_payload or {}).get("contractVersion") in {"3.0", "4.0"}
        )
        search_error_code = (
            latest_run.error_code
            if latest_run and latest_run.status == "source_unavailable"
            else None
        )
        if raw_search_context and raw_search_context.get("searchedAt"):
            checked_at = raw_search_context["searchedAt"]
        elif latest_run and latest_run.updated_at:
            checked_at = serialize_utc_datetime(latest_run.updated_at)
        elif latest_evidence:
            checked_at = serialize_utc_datetime(latest_evidence.source_as_of)
        stale_after = (
            serialize_utc_datetime(latest_evidence.source_as_of + timedelta(days=7))
            if latest_evidence
            else None
        )
        messages = {
            "unchecked": "Payment has not been checked.",
            "checking": "Checking all financial accounts except any configured exclusions.",
            "posted_match": "A posted payment candidate requires confirmation.",
            "pending_match": "A matching transaction is still pending.",
            "multiple_matches": "Multiple plausible payment candidates require review.",
            "no_match": "No matching transaction was found.",
            "partial_payment": "Posted evidence covers only part of the obligation.",
            "source_unavailable": "The payment source could not complete the check.",
            "stale": "The latest payment result is stale.",
            "conflict": "Payment evidence conflicts with another obligation.",
            "possible_double_payment": "Evidence indicates a possible additional payment.",
            "confirmed": "Payment was confirmed and the obligation was completed.",
        }
        raw_candidates = (
            (latest_run.response_payload or {}).get("candidates")
            if latest_run and latest_run.response_payload
            else None
        )
        names = category_names(
            self.db,
            self.bill_matching_connector_ref,
            [
                candidate.get("transactionRef")
                for candidate in (raw_candidates if isinstance(raw_candidates, list) else [])
            ],
        )
        visible_raw_candidates = (
            [
                candidate
                for candidate in raw_candidates
                if candidate.get("transactionRef") not in rejected_transaction_refs
            ]
            if isinstance(raw_candidates, list)
            else None
        )
        evidence_by_transaction = {
            evidence.transaction_ref: evidence
            for evidence, _edge in evidence_rows
            if evidence.transaction_ref
        }
        candidates = (
            [
                {
                    "id": (
                        evidence_by_transaction[candidate["transactionRef"]].id
                        if candidate["transactionRef"] in evidence_by_transaction
                        else _stable_id(
                            "evidence",
                            "tyrion_bill_match",
                            self.bill_matching_connector_ref,
                            candidate["transactionRef"],
                        )
                    ),
                    "payee": candidate.get("payee"),
                    **(
                        {"check_number_indicator": candidate["checkNumberIndicator"]}
                        if "checkNumberIndicator" in candidate
                        else {}
                    ),
                    "payee_ref": candidate.get("payeeRef"),
                    "reviewed_payee_match": candidate.get("reviewedPayeeMatch", False),
                    "advisory": candidate.get("transactionRef") == selected_transaction_ref
                    and latest_response.get("disposition") == "suggested",
                    "amount": (
                        candidate["amountMinor"] / 100
                        if candidate.get("amountMinor") is not None
                        else None
                    ),
                    "currency": candidate.get("currency"),
                    "transaction_date": candidate.get("transactionDate"),
                    "status": candidate.get("transactionState"),
                    "account_display_name": candidate.get("accountDisplayName"),
                    "account_last_four": candidate.get("accountLastFour"),
                    "confidence": candidate.get("confidence"),
                    "score": (
                        candidate["scoreBasisPoints"] / 100
                        if candidate.get("scoreBasisPoints") is not None
                        else None
                    ),
                    "rank": candidate.get("rank"),
                    "score_gap_basis_points": candidate.get("scoreGapBasisPoints"),
                    "match_reasons": list(
                        dict.fromkeys(
                            [
                                *[
                                    f"{signal['kind']}_{signal['strength']}".lower()
                                    for signal in candidate.get("signals", [])
                                ],
                                *(
                                    evidence_by_transaction[
                                        candidate["transactionRef"]
                                    ].reason_codes
                                    if candidate["transactionRef"] in evidence_by_transaction
                                    else []
                                ),
                                *(
                                    ["reviewed_payee_match"]
                                    if candidate.get("reviewedPayeeMatch")
                                    else []
                                ),
                            ]
                        )
                    ),
                    "receipt_association": candidate.get("receiptAssociation"),
                    **(
                        {"category_name": names[candidate["transactionRef"]]}
                        if candidate.get("transactionRef") in names
                        else {}
                    ),
                }
                for candidate in visible_raw_candidates
            ]
            if visible_raw_candidates is not None
            else [
                {
                    "id": evidence.id,
                    "payee": evidence.payee_hint,
                    "payee_ref": None,
                    "reviewed_payee_match": False,
                    "advisory": False,
                    "amount": (
                        evidence.amount_minor / 100 if evidence.amount_minor is not None else None
                    ),
                    "currency": evidence.currency,
                    "transaction_date": (
                        evidence.evidence_date.isoformat() if evidence.evidence_date else None
                    ),
                    "status": (
                        evidence.source_state
                        if evidence.source_state in {"posted", "pending"}
                        else (
                            "posted"
                            if evidence.payment_status == "paid"
                            else "pending"
                            if evidence.payment_status == "pending"
                            else None
                        )
                    ),
                    "account_display_name": evidence.account_display_name,
                    "account_last_four": evidence.account_last_four,
                    "confidence": evidence.confidence,
                    "score": (
                        evidence.score_basis_points / 100
                        if evidence.score_basis_points is not None
                        else None
                    ),
                    "rank": evidence.rank,
                    "score_gap_basis_points": evidence.score_gap_basis_points,
                    "match_reasons": evidence.reason_codes,
                    "receipt_association": evidence.receipt_association,
                }
                for evidence, _edge in evidence_rows
                if evidence.transaction_ref
            ]
        )
        if visible_raw_candidates is not None:
            visible_ids = {candidate["id"] for candidate in candidates}
            for evidence, edge in evidence_rows:
                if (
                    not evidence.transaction_ref
                    or edge.state != "active"
                    or not edge.manual_precedence
                    or evidence.id in visible_ids
                ):
                    continue
                candidates.append(
                    {
                        "id": evidence.id,
                        "payee": evidence.payee_hint,
                        "payee_ref": None,
                        "reviewed_payee_match": False,
                        "advisory": False,
                        "amount": evidence.amount_minor / 100
                        if evidence.amount_minor is not None
                        else None,
                        "currency": evidence.currency,
                        "transaction_date": evidence.evidence_date.isoformat()
                        if evidence.evidence_date
                        else None,
                        "status": evidence.source_state
                        if evidence.source_state in {"posted", "pending"}
                        else None,
                        "account_display_name": evidence.account_display_name,
                        "account_last_four": evidence.account_last_four,
                        "confidence": evidence.confidence,
                        "score": evidence.score_basis_points / 100
                        if evidence.score_basis_points is not None
                        else None,
                        "rank": evidence.rank,
                        "score_gap_basis_points": evidence.score_gap_basis_points,
                        "match_reasons": evidence.reason_codes,
                        "receipt_association": evidence.receipt_association,
                    }
                )
        reviewable_evidence_ids = {
            case.evidence_id
            for case in cases
            if case.case_kind in {"confirmation_required", "ambiguous", "unmatched", "conflict"}
        }
        candidate_ids = {candidate["id"] for candidate in candidates}
        allocated_elsewhere: dict[str, list[dict]] = {}
        if candidate_ids:
            for edge, other_action in (
                self.db.query(ObligationPaymentEdge, Action)
                .outerjoin(Action, Action.obligation_id == ObligationPaymentEdge.obligation_id)
                .filter(
                    ObligationPaymentEdge.evidence_id.in_(candidate_ids),
                    ObligationPaymentEdge.obligation_id != obligation.id,
                    ObligationPaymentEdge.state.in_(("active", "proposed")),
                )
                .all()
            ):
                entries = allocated_elsewhere.setdefault(edge.evidence_id, [])
                if other_action:
                    entries.append(
                        {
                            "action_id": other_action.id,
                            "document_id": other_action.document_id,
                            "document_title": other_action.document_title,
                            "action_title": other_action.title,
                            "edge_state": edge.state,
                        }
                    )
        active_edges = {
            edge.evidence_id: (evidence, edge)
            for evidence, edge in (
                self.db.query(PaymentEvidence, ObligationPaymentEdge)
                .join(
                    ObligationPaymentEdge, ObligationPaymentEdge.evidence_id == PaymentEvidence.id
                )
                .filter(
                    ObligationPaymentEdge.obligation_id == obligation.id,
                    ObligationPaymentEdge.state == "active",
                    PaymentEvidence.active.is_(True),
                )
                .all()
            )
        }
        receipt_document_ids = {}
        for evidence_id, (evidence, _edge) in active_edges.items():
            ref = (
                evidence.evidence_ref.removeprefix("legacy-receipt-")
                if evidence.source_system == "legacy_receipt"
                and evidence.evidence_ref.startswith("legacy-receipt-")
                else evidence.canonical_document_ref.removeprefix("paperless:")
                if evidence.source_system == "tyrion_receipt"
                and evidence.canonical_document_ref
                and evidence.canonical_document_ref.startswith("paperless:")
                else None
            )
            if ref and ref.isascii() and ref.isdecimal():
                receipt_document_ids[evidence_id] = int(ref)
        receipt_documents = {
            document.document_id: document
            for document in (
                self.db.query(ObligationDocument)
                .filter(
                    ObligationDocument.obligation_id == obligation.id,
                    ObligationDocument.document_id.in_(receipt_document_ids.values()),
                    ObligationDocument.excluded.is_(False),
                )
                .all()
            )
        }
        linked_evidence = []
        for evidence_id, (evidence, edge) in sorted(active_edges.items()):
            document_id = receipt_document_ids.get(evidence_id)
            document = receipt_documents.get(document_id)
            linked_evidence.append(
                {
                    "id": evidence_id,
                    "kind": (
                        "receipt"
                        if evidence.kind == "receipt"
                        else "transaction"
                        if evidence.transaction_ref
                        else "other"
                    ),
                    "payee": evidence.payee_hint,
                    "amount": (
                        evidence.amount_minor / 100 if evidence.amount_minor is not None else None
                    ),
                    "allocated_amount": (
                        edge.allocated_amount_minor / 100
                        if edge.allocated_amount_minor is not None
                        else None
                    ),
                    "currency": evidence.currency,
                    "date": evidence.evidence_date.isoformat() if evidence.evidence_date else None,
                    "status": evidence.payment_status,
                    "account_display_name": evidence.account_display_name,
                    "account_last_four": evidence.account_last_four,
                    "link_origin": (
                        "user"
                        if edge.provenance == "user"
                        else "automatic"
                        if document and document.source == "receipt_match"
                        else "imported"
                        if edge.provenance == "imported_legacy"
                        else "automatic"
                    ),
                    "document_id": document_id,
                    "document_title": document.title if document else None,
                }
            )
        coverage = recorded_posted_coverage(obligation, list(active_edges.values()))
        for candidate in candidates:
            other_confirmed = [
                (evidence, edge)
                for evidence_id, (evidence, edge) in active_edges.items()
                if evidence_id != candidate["id"]
                and edge.manual_precedence
                and evidence.payment_status == "paid"
                and evidence.transaction_ref
                and evidence.currency == obligation.currency
            ]
            confirmed_total = sum(
                edge.allocated_amount_minor
                if edge.allocated_amount_minor is not None
                else (evidence.amount_minor or 0)
                for evidence, edge in other_confirmed
            )
            amount_minor = (
                round(candidate["amount"] * 100) if candidate["amount"] is not None else None
            )
            candidate["covers_total"] = (
                candidate["status"] == "posted"
                and amount_minor is not None
                and obligation.expected_amount_minor is not None
                and confirmed_total + amount_minor >= obligation.expected_amount_minor
            )
            candidate["allocated_actions"] = allocated_elsewhere.get(candidate["id"], [])
            candidate["can_reject"] = (
                action.status in {"pending", "acknowledged", "snoozed"}
                and candidate["id"] in reviewable_evidence_ids
            )
            other_proposed_evidence = (
                self.db.query(ObligationPaymentEdge.id)
                .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                .filter(
                    ObligationPaymentEdge.obligation_id == obligation.id,
                    ObligationPaymentEdge.state == "proposed",
                    ObligationPaymentEdge.evidence_id != candidate["id"],
                    PaymentEvidence.active.is_(True),
                )
                .first()
                is not None
            )
            other_recorded_evidence = [
                evidence
                for evidence_id, (evidence, edge) in active_edges.items()
                if evidence_id != candidate["id"]
                and edge.manual_precedence
                and evidence.payment_status == "paid"
            ]
            recorded = (
                candidate["id"] in active_edges
                and active_edges[candidate["id"]][1].manual_precedence
            )
            candidate["recorded"] = recorded
            if recorded:
                candidate["can_reject"] = False
            candidate["can_confirm"] = (
                candidate["can_reject"]
                and not recorded
                and state
                in {
                    "posted_match",
                    "pending_match",
                    "multiple_matches",
                    "no_match",
                    "partial_payment",
                    "conflict",
                    "possible_double_payment",
                    "stale",
                }
                and candidate["status"] in {"posted", "pending"}
                and obligation.expected_amount_minor is not None
                and obligation.currency is not None
                and candidate["currency"] == obligation.currency
                and amount_minor is not None
                and amount_minor > 0
            )
            candidate["can_confirm_conflict"] = state == "conflict" and candidate["can_confirm"]
            confirm_warnings = []
            if candidate["id"] in allocated_elsewhere:
                if any(
                    item["edge_state"] == "active" for item in allocated_elsewhere[candidate["id"]]
                ):
                    confirm_warnings.append(
                        "This transaction is linked to another obligation. "
                        "Confirming here will link it to both obligations."
                    )
                else:
                    confirm_warnings.append(
                        "This transaction is suggested for another obligation. "
                        "Confirming here will link it to both obligations."
                    )
            if other_proposed_evidence:
                confirm_warnings.append("Another payment suggestion is awaiting review.")
            if any(evidence.currency is None for evidence in other_recorded_evidence):
                confirm_warnings.append(
                    "Linked evidence above has no currency recorded, so OWL cannot "
                    "compare it with this bill."
                )
            different_currencies = sorted(
                {
                    evidence.currency
                    for evidence in other_recorded_evidence
                    if evidence.currency is not None
                    and obligation.currency is not None
                    and evidence.currency != obligation.currency
                }
            )
            if different_currencies:
                confirm_warnings.append(
                    f"Linked evidence above uses {', '.join(different_currencies)}; "
                    f"this bill uses {obligation.currency}."
                )
            if any(evidence.amount_minor is None for evidence in other_recorded_evidence):
                confirm_warnings.append("Linked evidence above has no amount.")
            if any(evidence.match_state != "matched" for evidence in other_recorded_evidence):
                confirm_warnings.append("Linked evidence above is not marked as matched.")
            if state == "conflict" and candidate["id"] not in allocated_elsewhere:
                confirm_warnings.append("Other payment evidence conflicts with another obligation.")
            if state == "possible_double_payment":
                confirm_warnings.append("Payment evidence indicates a possible additional payment.")
            if state == "stale":
                confirm_warnings.append("These payment results are stale; check again if possible.")
            if "payee_none" in (candidate.get("match_reasons") or []):
                confirm_warnings.append("The transaction payee did not match the payment search.")
            candidate["confirm_warning"] = " ".join(confirm_warnings) or None
            if not candidate["can_confirm"] and not recorded:
                if action.status not in {"pending", "acknowledged", "snoozed"}:
                    candidate["confirm_block_reason"] = (
                        "This payment action is no longer open for review."
                    )
                elif candidate["id"] not in reviewable_evidence_ids:
                    candidate["confirm_block_reason"] = (
                        "OWL has no active review record for this transaction. "
                        "Check again to refresh the results."
                    )
                elif state not in {
                    "posted_match",
                    "pending_match",
                    "multiple_matches",
                    "no_match",
                    "partial_payment",
                    "conflict",
                    "possible_double_payment",
                    "stale",
                }:
                    candidate["confirm_block_reason"] = (
                        f"Payment results are {state.replace('_', ' ')} and cannot be confirmed."
                    )
                elif candidate["status"] not in {"posted", "pending"}:
                    candidate["confirm_block_reason"] = (
                        "Only posted or pending transactions can be confirmed."
                    )
                elif obligation.expected_amount_minor is None or obligation.currency is None:
                    candidate["confirm_block_reason"] = (
                        "Add an amount and currency to this payment action before confirming."
                    )
                elif candidate["currency"] != obligation.currency:
                    candidate["confirm_block_reason"] = (
                        f"Transaction currency {candidate['currency']} does not match "
                        f"action currency {obligation.currency}."
                    )
                elif amount_minor is None or amount_minor <= 0:
                    candidate["confirm_block_reason"] = (
                        "The transaction must have an amount greater than zero to confirm."
                    )
                else:
                    candidate["confirm_block_reason"] = (
                        "This transaction cannot be confirmed in its current state."
                    )
        message = messages[state]
        if state == "unchecked" and not action.due_date and not action.document_date:
            message = "Add a due date or document date before checking for payment."
        if (
            state == "posted_match"
            and coverage
            and not any(item["can_reject"] for item in candidates)
        ):
            message = "A posted payment has been recorded."
        if (
            state == "source_unavailable"
            and latest_run
            and latest_run.status == "source_unavailable"
        ):
            message = {
                "tyrion_not_configured": "Configure a Tyrion connection before checking for payment.",
                "tyrion_timeout": "The payment check timed out. Check Tyrion and try again.",
                "tyrion_transport_unavailable": "OWL could not reach the payment endpoint. Check the Tyrion connection and try again.",
                "tyrion_http_401": "Tyrion rejected the payment check credentials. Check the Tyrion API token.",
                "tyrion_http_403": "Tyrion denied the payment check. Check the Tyrion API token and permissions.",
                "tyrion_http_404": "Tyrion's payment endpoint was not found. Check the Tyrion version and URL.",
                "tyrion_http_500": "Tyrion could not complete the payment check. Check Tyrion logs and try again.",
                "tyrion_http_502": "Tyrion could not complete the payment check. Check its bridge and logs.",
                "tyrion_http_503": "Tyrion's payment service is unavailable. Check Tyrion and try again.",
                "tyrion_http_504": "Tyrion's payment check timed out. Check its bridge and try again.",
                "tyrion_bill_match_query_too_broad": (
                    "Tyrion could not complete this transaction search. "
                    "Its limits can apply to search criteria or incomplete source results."
                ),
                "tyrion_bill_match_search_limit_exceeded": (
                    "Tyrion reached its transaction search limit before it could return "
                    "complete results."
                ),
                "tyrion_response_invalid": "Tyrion returned an invalid payment response. Check its version and logs.",
                "tyrion_request_ref_mismatch": "Tyrion returned a mismatched payment response. Check its version and logs.",
                "tyrion_bill_ref_mismatch": "Tyrion returned a mismatched bill response. Check its version and logs.",
                "tyrion_check_expired": "The payment check did not finish. Check Tyrion and try again.",
            }.get(latest_run.error_code, message)
            if search_error_code in {
                "tyrion_bill_match_query_too_broad",
                "tyrion_bill_match_search_limit_exceeded",
            }:
                message += (
                    " Use Advanced search to try a shorter period or a more specific "
                    "amount and tolerance. If it still fails, check Tyrion logs."
                    if discovery_available
                    else " Check Tyrion's version and logs, then use Retry search. "
                    "Advanced search requires a supported Tyrion v3 deployment."
                )
        if (
            latest_run
            and latest_run.status == "completed"
            and isinstance(raw_candidates, list)
            and raw_candidates
            and not candidates
        ):
            state = "no_match"
            message = "You rejected all suggested transactions."
        confirmation_case = next(
            (
                case
                for case in cases
                if case.case_kind == "confirmation_required"
                and case.evidence_id
                and any(evidence.id == case.evidence_id for evidence, _edge in evidence_rows)
            ),
            None,
        )
        confirmable = state == "posted_match" and confirmation_case is not None
        search_context = None
        if raw_search_context:
            request_payload = latest_run.request_payload or {}
            search_context = {
                "due_date": request_payload.get("dueDate"),
                "bill_date": request_payload.get("billDate"),
                "anchor_date": raw_search_context.get("anchorDate"),
                "window_start": raw_search_context.get("windowStart"),
                "window_end": raw_search_context.get("windowEnd"),
                "amount_tolerance": (
                    raw_search_context["amountToleranceMinor"] / 100
                    if raw_search_context.get("amountToleranceMinor") is not None
                    else None
                ),
                "date_tolerance_days": raw_search_context.get("dateWindowDays"),
                "source_as_of": raw_search_context.get("sourceAsOf"),
                "searched_at": raw_search_context.get("searchedAt"),
                "eligible_account_count": raw_search_context.get("eligibleAccountCount"),
                "candidate_pool_size": raw_search_context.get("candidatePoolSize"),
                "mode": raw_search_context.get("mode"),
                "search_amount": (
                    raw_search_context["searchAmountMinor"] / 100
                    if raw_search_context.get("searchAmountMinor") is not None
                    else None
                ),
                "search_amount_tolerance": (
                    raw_search_context["searchAmountToleranceMinor"] / 100
                    if raw_search_context.get("searchAmountToleranceMinor") is not None
                    else None
                ),
                "scoring_amount": (
                    raw_search_context["scoringAmountMinor"] / 100
                    if raw_search_context.get("scoringAmountMinor") is not None
                    else None
                ),
                "result_limit": raw_search_context.get("resultLimit"),
                "results_truncated": raw_search_context.get("resultsTruncated"),
            }
        last_search = (latest_run.request_payload or {}).get("search", {}) if latest_run else {}
        return {
            "state": state,
            "checked_at": checked_at,
            "stale_after": stale_after,
            "confirmed_at": (
                action.completed_at.isoformat()
                if state == "confirmed" and action.completed_at
                else None
            ),
            "source": "tyrion_bill_match",
            "revision": revision,
            "message": message,
            "candidates": candidates,
            "linked_evidence": linked_evidence,
            "coverage": coverage,
            "search_context": search_context,
            "last_search": (
                {
                    key: last_search[source_key]
                    for key, source_key in (
                        ("mode", "mode"),
                        ("start_date", "startDate"),
                        ("end_date", "endDate"),
                        ("amount_minor", "amountMinor"),
                        ("amount_tolerance_minor", "amountToleranceMinor"),
                        ("candidate_limit", "candidateLimit"),
                    )
                    if last_search.get(source_key) is not None
                }
                if last_search.get("mode") == "discovery"
                else None
            ),
            "discovery_available": discovery_available,
            "search_error_code": search_error_code,
            "mapping_notice": raw_run_result.get("mapping_notice"),
            "dismissed_edits_notice": (
                "Dismissed transactions remain hidden. OWL cannot automatically detect "
                "changes to them; restore a dismissal to review it again."
                if rejected_transaction_refs
                else None
            ),
            "_confirmation_case_id": confirmation_case.id if confirmable else None,
            "_confirmation_case_revision": (confirmation_case.revision if confirmable else None),
        }

    def start_check(
        self,
        action_id: int,
        request: PaymentCheckRequest,
        *,
        actor: Literal["user", "system"] = "user",
        use_v3: bool = False,
        use_v4: bool = False,
        payee_connector_ref: str | None = None,
        reviewed_payee_refs: list[str] | None = None,
        mapping_notice: str | None = None,
        ignore_background_freshness: bool = False,
    ) -> tuple[PaymentCheckRun, TyrionBillCheckRequestV2 | TyrionBillCheckRequestV3, bool]:
        if use_v4:
            use_v3 = True
        action = self.db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise KeyError("action_not_found")
        if (action.action_type or "").upper() != "PAY" or not action.obligation_id:
            raise ValueError("payment_check_not_eligible")
        obligation = self.db.query(Obligation).filter_by(id=action.obligation_id).one()
        if actor == "system":
            eligible = self.background_check_candidates(
                now=_utcnow(),
                limit=1,
                action_id=action_id,
                ignore_freshness=ignore_background_freshness,
            )
            if not eligible:
                raise RevisionConflictError("background_payment_check_no_longer_eligible")
        if action.amount is None or action.amount <= 0:
            raise ValueError("payment_check_amount_required")
        payee = action.payee_or_owner or action.correspondent
        if not payee:
            raise ValueError("payment_check_payee_required")
        if request.search.mode == "discovery" and not use_v3:
            raise ValueError("payment_find_more_requires_tyrion_v3")
        if use_v3 and reviewed_payee_refs and not payee_connector_ref:
            raise ValueError("payment_payee_connector_not_configured")
        expected_amount_minor = round(action.amount * 100)
        run_id = _stable_id("payment_check", obligation.id, request.idempotency_key)
        if use_v3:
            excluded_refs = self.dismissed_transaction_refs(obligation.id)
            if len(excluded_refs) > 100:
                raise PaymentSearchLimitError("payment_too_many_dismissed_transactions")
            reviewed_refs = reviewed_payee_refs or []
            if len(reviewed_refs) > 50:
                raise PaymentSearchLimitError("payment_too_many_reviewed_payees")
            search = request.search
            request_type = TyrionBillCheckRequestV4 if use_v4 else TyrionBillCheckRequestV3
            tyrion_request = request_type(
                requestRef=run_id,
                billRef=f"paperless:{action.document_id}",
                payee=payee,
                expectedAmountMinor=expected_amount_minor,
                currency=obligation.currency or "USD",
                dueDate=action.due_date,
                billDate=action.document_date,
                reference=action.reference,
                connectorRef=payee_connector_ref,
                reviewedPayeeRefs=reviewed_refs,
                search=TyrionBillSearchV3(
                    mode=search.mode,
                    candidateLimit=(
                        search.candidate_limit or 50
                        if search.mode == "discovery"
                        else max(search.candidate_limit or 0, _CANDIDATE_POOL_SIZE)
                    ),
                    excludedTransactionRefs=excluded_refs,
                    startDate=search.start_date,
                    endDate=search.end_date,
                    amountMinor=search.amount_minor,
                    amountToleranceMinor=search.amount_tolerance_minor,
                ),
            )
            request_payload = tyrion_request.model_dump(
                by_alias=True, mode="json", exclude_none=True
            )
            if len(json.dumps(request_payload, separators=(",", ":")).encode("utf-8")) > 32 * 1024:
                raise PaymentSearchLimitError("payment_v3_request_too_large")
        else:
            tyrion_request = TyrionBillCheckRequestV2(
                requestRef=run_id,
                billRef=f"paperless:{action.document_id}",
                payee=payee,
                expectedAmountMinor=expected_amount_minor,
                currency=obligation.currency or "USD",
                dueDate=action.due_date,
                billDate=action.document_date,
                reference=action.reference,
                candidateLimit=_CANDIDATE_POOL_SIZE,
            )
            request_payload = tyrion_request.model_dump(by_alias=True, mode="json")
        request_digest = _digest(request_payload)
        existing = (
            self.db.query(PaymentCheckRun)
            .filter_by(
                obligation_id=obligation.id,
                idempotency_key=request.idempotency_key,
            )
            .first()
        )
        if existing:
            if existing.request_digest != request_digest:
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            stored_request = (
                (TyrionBillCheckRequestV4 if use_v4 else TyrionBillCheckRequestV3).model_validate(
                    existing.request_payload
                )
                if use_v3
                else TyrionBillCheckRequestV2.model_validate(existing.request_payload)
            )
            return existing, stored_request, True
        active_run = (
            self.db.query(PaymentCheckRun)
            .filter_by(obligation_id=obligation.id, status="checking")
            .order_by(PaymentCheckRun.updated_at.desc(), PaymentCheckRun.created_at.desc())
            .first()
        )
        if active_run and self._is_stale_check(active_run):
            self.fail_check(
                active_run.id,
                connector_ref=self.bill_matching_connector_ref,
                error_code="tyrion_check_expired",
            )
            active_run = None
        if active_run:
            raise PaymentCheckInProgressError("payment_check_in_progress")
        if request.revision != self._action_revision(action, obligation):
            raise RevisionConflictError("payment_check_revision_conflict")
        expected_obligation_revision = obligation.revision or 1
        claimed = (
            self.db.query(Obligation)
            .filter(
                Obligation.id == obligation.id,
                Obligation.revision == expected_obligation_revision,
            )
            .update(
                {Obligation.revision: expected_obligation_revision + 1},
                synchronize_session=False,
            )
        )
        if claimed != 1:
            self.db.rollback()
            raise RevisionConflictError("payment_check_revision_conflict")
        run = PaymentCheckRun(
            id=run_id,
            obligation_id=obligation.id,
            action_id=action.id,
            idempotency_key=request.idempotency_key,
            request_digest=request_digest,
            expected_revision=expected_obligation_revision,
            status="checking",
            request_payload=request_payload,
            result={"mapping_notice": mapping_notice} if mapping_notice else None,
        )
        self.db.add(run)
        self.db.add(
            PaymentRelationshipEvent(
                id=_stable_id("event", run.id, "checking"),
                action_scope=f"payment_check:{obligation.id}",
                idempotency_key=request.idempotency_key,
                obligation_id=obligation.id,
                action="check_started",
                actor=actor,
                provenance=actor,
                previous_state={},
                new_state={"state": "checking", "run_id": run.id},
                expected_revision=expected_obligation_revision,
            )
        )
        self.db.commit()
        return run, tyrion_request, False

    def dismissed_transaction_refs(self, obligation_id: str) -> list[str]:
        rows = (
            self.db.query(PaymentEvidence.transaction_ref)
            .join(
                ObligationPaymentEdge,
                ObligationPaymentEdge.evidence_id == PaymentEvidence.id,
            )
            .filter(
                ObligationPaymentEdge.obligation_id == obligation_id,
                ObligationPaymentEdge.state == "rejected",
                PaymentEvidence.source_system == "tyrion_bill_match",
                PaymentEvidence.transaction_ref.isnot(None),
            )
            .distinct()
            .order_by(PaymentEvidence.transaction_ref)
            .all()
        )
        return [row[0] for row in rows]

    def finish_check(
        self,
        run_id: str,
        response: TyrionBillMatchResponseV2 | TyrionBillMatchResponseV3,
        *,
        connector_ref: str,
        mapped_payee_hints: list[tuple[str, str | None, str | None]] | None = None,
        mapping_notice: str | None = None,
        preferences: MatchPreferences | None = None,
        candidate_limit: int | None = None,
    ) -> dict:
        run = self.db.query(PaymentCheckRun).filter_by(id=run_id).one()
        action = self.db.query(Action).filter_by(id=run.action_id).one()
        if response.request_ref != run.id:
            raise ValueError("tyrion_request_ref_mismatch")
        if response.bill_ref != f"paperless:{action.document_id}":
            raise ValueError("tyrion_bill_ref_mismatch")
        response, hidden = apply_match_policy(
            response,
            _request_preferences(
                preferences,
                run.request_payload,
                protected_transaction_refs(self.db, action.document_id),
            ),
            limit=candidate_limit,
        )
        mapping_notice = " ".join(filter(None, [mapping_notice, hidden_notice(hidden)])) or None
        snapshot = self._payment_check_snapshot(
            run,
            action,
            response,
            connector_ref=connector_ref,
            mapped_payee_hints=mapped_payee_hints or [],
        )
        run.status = "completed"
        run.response_payload = response.model_dump(by_alias=True, mode="json")
        self._pause_background_review(run)
        try:
            self._retire_prior_check_cases(run.obligation_id)
            self.ingest_snapshot(snapshot)
        finally:
            self._paused_background_obligation = None
        run = self.db.query(PaymentCheckRun).filter_by(id=run_id).one()
        projection = self.payment_projection(action.id)
        if mapping_notice:
            projection["mapping_notice"] = mapping_notice
        run.result = {key: value for key, value in projection.items() if not key.startswith("_")}
        self.db.commit()
        return projection

    def _payment_check_snapshot(
        self,
        run: PaymentCheckRun,
        action: Action,
        response: TyrionBillMatchResponseV2 | TyrionBillMatchResponseV3,
        *,
        connector_ref: str,
        mapped_payee_hints: list[tuple[str, str | None, str | None]] | None = None,
    ) -> PaymentEvidenceSnapshot:
        if isinstance(response, TyrionBillMatchResponseV3):
            match_state: MatchState = (
                "no_match"
                if response.disposition in {"noCandidates", "belowThreshold"}
                else "ambiguous"
            )
            payment_status: PaymentStatus = (
                "unmatched"
                if response.disposition in {"noCandidates", "belowThreshold"}
                else "ambiguous"
            )
        else:
            match_state = {
                "matched": "matched",
                "noMatch": "no_match",
                "ambiguous": "ambiguous",
            }[response.match_status]
            payment_status = response.payment_status
        candidates = response.candidates if response.candidates else [None]
        evidence: list[NormalizedPaymentEvidence] = []
        for candidate in candidates:
            if isinstance(response, TyrionBillMatchResponseV3):
                candidate_match_state = match_state
                candidate_payment_status = payment_status
            else:
                candidate_selected = bool(
                    candidate
                    and response.match_status == "matched"
                    and candidate.transaction_ref == response.selected_transaction_ref
                )
                candidate_match_state = (
                    match_state
                    if response.match_status != "matched" or candidate_selected
                    else "ambiguous"
                )
                candidate_payment_status = (
                    response.payment_status
                    if response.match_status != "matched" or candidate_selected
                    else "ambiguous"
                )
            if candidate and candidate.transaction_state in {"posted", "pending"}:
                manually_matched = (
                    self.db.query(ObligationPaymentEdge.id)
                    .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                    .filter(
                        ObligationPaymentEdge.state == "active",
                        ObligationPaymentEdge.manual_precedence.is_(True),
                        PaymentEvidence.source_system == "tyrion_bill_match",
                        PaymentEvidence.connector_ref == connector_ref,
                        PaymentEvidence.transaction_ref == candidate.transaction_ref,
                    )
                    .first()
                )
                if manually_matched:
                    candidate_match_state = "matched"
                    candidate_payment_status = (
                        "paid" if candidate.transaction_state == "posted" else "pending"
                    )
            reason_codes = (
                [f"{signal.kind}_{signal.strength}".lower() for signal in candidate.signals]
                if candidate
                else [f"bill_match_{candidate_match_state}"]
            )
            if candidate and any(
                " ".join(candidate.payee.casefold().split()) == " ".join(hint.casefold().split())
                and (account_last_four is None or candidate.account_last_four == account_last_four)
                and (
                    account_last_four is not None
                    or account_name is None
                    or " ".join(candidate.account_display_name.casefold().split())
                    == " ".join(account_name.casefold().split())
                )
                for hint, account_name, account_last_four in (mapped_payee_hints or [])
            ):
                reason_codes.append("correspondent_payee_mapping")
            if isinstance(candidate, TyrionBillMatchCandidateV3) and candidate.reviewed_payee_match:
                reason_codes.append("reviewed_payee_match")
            evidence.append(
                NormalizedPaymentEvidence(
                    evidence_ref=(
                        candidate.transaction_ref if candidate else f"{response.bill_ref}:{run.id}"
                    ),
                    canonical_document_ref=f"paperless:{action.document_id}",
                    transaction_ref=candidate.transaction_ref if candidate else None,
                    kind=(
                        "posted_transaction"
                        if candidate and candidate.transaction_state == "posted"
                        else "pending_transaction"
                        if candidate
                        else "bill"
                    ),
                    payee_hint=candidate.payee if candidate else action.payee_or_owner,
                    account_display_name=(candidate.account_display_name if candidate else None),
                    account_last_four=candidate.account_last_four if candidate else None,
                    score_basis_points=candidate.score_basis_points if candidate else None,
                    rank=candidate.rank if candidate else None,
                    score_gap_basis_points=(
                        candidate.score_gap_basis_points if candidate else None
                    ),
                    receipt_association=(
                        candidate.receipt_association.model_dump(
                            by_alias=True,
                            mode="json",
                        )
                        if candidate and candidate.receipt_association
                        else None
                    ),
                    amount_minor=(
                        candidate.amount_minor if candidate else round((action.amount or 0) * 100)
                    ),
                    currency=(
                        candidate.currency
                        if candidate
                        else self.db.query(Obligation)
                        .filter_by(id=run.obligation_id)
                        .one()
                        .currency
                        or "USD"
                    ),
                    evidence_date=candidate.transaction_date if candidate else None,
                    source_state=(
                        candidate.transaction_state if candidate else candidate_match_state
                    ),
                    match_state=candidate_match_state,
                    payment_status=candidate_payment_status,
                    confidence=candidate.confidence if candidate else None,
                    reason_codes=reason_codes,
                )
            )
        snapshot = PaymentEvidenceSnapshot(
            source_system="tyrion_bill_match",
            connector_ref=connector_ref,
            source_generation=run.id,
            source_as_of=response.search_context.source_as_of,
            completeness="complete",
            obligation_id=run.obligation_id,
            evidence=evidence,
        )
        return snapshot

    def _backfill_legacy_ranked_candidates(
        self,
        action: Action,
        obligation: Obligation,
    ) -> None:
        latest_run = (
            self.db.query(PaymentCheckRun)
            .filter_by(obligation_id=obligation.id, status="completed")
            .order_by(PaymentCheckRun.updated_at.desc(), PaymentCheckRun.created_at.desc())
            .first()
        )
        if not latest_run or not latest_run.response_payload:
            return
        response = (
            (
                TyrionBillMatchResponseV4
                if latest_run.response_payload.get("contractVersion") == "4.0"
                else TyrionBillMatchResponseV3
            ).model_validate(latest_run.response_payload)
            if latest_run.response_payload.get("contractVersion") in {"3.0", "4.0"}
            else TyrionBillMatchResponseV2.model_validate(latest_run.response_payload)
        )
        if len(response.candidates) <= 1:
            return
        snapshot = self._payment_check_snapshot(
            latest_run,
            action,
            response,
            connector_ref=self.bill_matching_connector_ref,
        )
        existing_refs = {
            evidence_ref
            for (evidence_ref,) in self.db.query(PaymentEvidence.evidence_ref)
            .filter_by(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                source_generation=snapshot.source_generation,
            )
            .all()
        }
        missing = [item for item in snapshot.evidence if item.evidence_ref not in existing_refs]
        if not missing:
            return

        snapshot_digest = _digest(snapshot.model_dump(mode="json"))
        generation = (
            self.db.query(PaymentEvidenceGeneration)
            .filter_by(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                obligation_id=snapshot.obligation_id,
                source_generation=snapshot.source_generation,
            )
            .one()
        )
        generation.payload_digest = snapshot_digest
        for item in missing:
            evidence = self._upsert_evidence(snapshot, item, snapshot_digest)
            self._reconcile_automatic_edge(obligation, evidence)
        self._recompute_obligation(obligation)
        self.db.flush()

    def fail_check(
        self,
        run_id: str,
        *,
        connector_ref: str,
        error_code: str,
    ) -> dict:
        run = self.db.query(PaymentCheckRun).filter_by(id=run_id).one()
        action = self.db.query(Action).filter_by(id=run.action_id).one()
        if run.status != "checking":
            return self.payment_projection(action.id)
        obligation = self.db.query(Obligation).filter_by(id=run.obligation_id).one()
        amount_minor = round(action.amount * 100) if action.amount and action.amount > 0 else None
        run.status = "source_unavailable"
        run.error_code = error_code
        self.db.add(
            PaymentRelationshipEvent(
                id=_stable_id("event", run.id, "source_unavailable"),
                action_scope=f"payment_check:{run.id}",
                idempotency_key=f"{run.id}:source_unavailable",
                obligation_id=run.obligation_id,
                action="check_failed",
                actor="system",
                provenance="tyrion_bill_match",
                previous_state={"state": "checking", "run_id": run.id},
                new_state={
                    "state": "source_unavailable",
                    "run_id": run.id,
                    "error_code": error_code,
                },
                source_generation=run.id,
                expected_revision=run.expected_revision,
            )
        )
        snapshot = PaymentEvidenceSnapshot(
            source_system="tyrion_bill_match",
            connector_ref=connector_ref,
            source_generation=f"{run.id}:source-unavailable",
            source_as_of=datetime.now(UTC),
            completeness="partial",
            obligation_id=obligation.id,
            evidence=[
                NormalizedPaymentEvidence(
                    evidence_ref=f"{run.id}:source-unavailable",
                    canonical_document_ref=f"paperless:{action.document_id}",
                    kind="bill",
                    payee_hint=action.payee_or_owner or action.correspondent,
                    amount_minor=amount_minor,
                    currency=(obligation.currency or "USD") if amount_minor is not None else None,
                    source_state="source_unavailable",
                    match_state="source_unavailable",
                    payment_status="unknown",
                    reason_codes=[error_code],
                )
            ],
        )
        self._pause_background_review(run)
        try:
            self._retire_prior_check_cases(run.obligation_id)
            self.ingest_snapshot(snapshot)
        finally:
            self._paused_background_obligation = None
        run = self.db.query(PaymentCheckRun).filter_by(id=run_id).one()
        projection = self.payment_projection(action.id)
        run.result = {key: value for key, value in projection.items() if not key.startswith("_")}
        self.db.commit()
        return projection

    @staticmethod
    def _is_stale_check(run: PaymentCheckRun) -> bool:
        if run.status != "checking":
            return False
        last_updated = run.updated_at or run.created_at
        return bool(last_updated and last_updated + TYRION_CHECK_STALE_AFTER <= _utcnow())

    def ingest_snapshot(self, snapshot: PaymentEvidenceSnapshot) -> PaymentSnapshotResult:
        obligation = self.db.query(Obligation).filter_by(id=snapshot.obligation_id).first()
        if obligation is None:
            raise KeyError("obligation_not_found")
        if snapshot.source_system == "tyrion_bill_match" and snapshot.evidence:
            normalized_bill = snapshot.evidence[0]
            primary = (
                self.db.get(Action, obligation.primary_action_id)
                if obligation.primary_action_id is not None
                else None
            )
            currency_owned = bool(primary and "currency" in (primary.human_corrected_fields or []))
            if (
                obligation.expected_amount_minor is None
                and normalized_bill.amount_minor is not None
            ):
                obligation.expected_amount_minor = normalized_bill.amount_minor
                if not currency_owned:
                    obligation.currency = normalized_bill.currency
            elif (
                obligation.currency is None
                and normalized_bill.currency is not None
                and not currency_owned
            ):
                obligation.currency = normalized_bill.currency

        payload = snapshot.model_dump(mode="json")
        payload_digest = _digest(payload)
        prior = (
            self.db.query(PaymentEvidenceGeneration)
            .filter_by(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                obligation_id=snapshot.obligation_id,
                source_generation=snapshot.source_generation,
            )
            .first()
        )
        if prior:
            if prior.payload_digest != payload_digest:
                raise ValueError("source_generation_payload_conflict")
            return self._snapshot_result(snapshot, "replayed")

        cursor = (
            self.db.query(PaymentEvidenceSource)
            .filter_by(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                obligation_id=snapshot.obligation_id,
            )
            .first()
        )
        stale = bool(cursor and snapshot.source_as_of < cursor.source_as_of.replace(tzinfo=UTC))
        generation = PaymentEvidenceGeneration(
            source_system=snapshot.source_system,
            connector_ref=snapshot.connector_ref,
            obligation_id=snapshot.obligation_id,
            source_generation=snapshot.source_generation,
            source_as_of=snapshot.source_as_of.replace(tzinfo=None),
            payload_digest=payload_digest,
            disposition="stale" if stale else "applied",
        )
        self.db.add(generation)
        if stale:
            self._upsert_case(
                obligation,
                None,
                "stale",
                {"source_generation": snapshot.source_generation},
                snapshot.source_as_of,
            )
            self.db.commit()
            return self._snapshot_result(snapshot, "stale")

        incoming_refs: set[str] = set()
        for item in snapshot.evidence:
            incoming_refs.add(item.evidence_ref)
            evidence = self._upsert_evidence(snapshot, item, payload_digest)
            self._reconcile_automatic_edge(obligation, evidence)

        if snapshot.completeness == "complete":
            missing = (
                self.db.query(PaymentEvidence, ObligationPaymentEdge)
                .join(
                    ObligationPaymentEdge,
                    ObligationPaymentEdge.evidence_id == PaymentEvidence.id,
                )
                .filter(
                    PaymentEvidence.source_system == snapshot.source_system,
                    PaymentEvidence.connector_ref == snapshot.connector_ref,
                    ObligationPaymentEdge.obligation_id == obligation.id,
                    ObligationPaymentEdge.state.in_(("proposed", "active")),
                )
                .all()
            )
            for evidence, edge in missing:
                if evidence.evidence_ref in incoming_refs:
                    continue
                if not edge.manual_precedence:
                    self._transition_edge(
                        edge,
                        "removed",
                        actor="source",
                        action="source_removed",
                        idempotency_key=f"source:{snapshot.source_generation}:{edge.id}",
                    )

        if cursor is None:
            cursor = PaymentEvidenceSource(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                obligation_id=snapshot.obligation_id,
                source_generation=snapshot.source_generation,
                source_as_of=snapshot.source_as_of.replace(tzinfo=None),
            )
            self.db.add(cursor)
        else:
            cursor.source_generation = snapshot.source_generation
            cursor.source_as_of = snapshot.source_as_of.replace(tzinfo=None)
        self._recompute_obligation(obligation)
        self.db.commit()
        return self._snapshot_result(snapshot, "applied")

    def list_cases(
        self,
        *,
        active_only: bool = True,
        limit: int = 100,
        offset: int = 0,
    ) -> list[dict]:
        deferred_case = aliased(PaymentReconciliationCase)
        snoozed = (
            self.db.query(Action.id)
            .filter(
                Action.obligation_id == PaymentReconciliationCase.obligation_id,
                Action.status == "snoozed",
            )
            .exists()
        )
        deferred = (
            self.db.query(deferred_case.id)
            .filter(
                deferred_case.obligation_id == PaymentReconciliationCase.obligation_id,
                deferred_case.active.is_(True),
                deferred_case.state == "deferred",
                or_(
                    deferred_case.deferred_until.is_(None),
                    deferred_case.deferred_until > _utcnow(),
                ),
            )
            .exists()
        )
        ready = (
            self.db.query(PaymentReconciliationCase.obligation_id)
            .filter(
                PaymentReconciliationCase.background_suppressed.is_(True),
                ~snoozed,
                ~deferred,
            )
            .distinct()
            .order_by(PaymentReconciliationCase.obligation_id)
            .limit(100)
            .all()
        )
        for (obligation_id,) in ready:
            self.resume_background_reviews(obligation_id)
        query = self.db.query(PaymentReconciliationCase)
        if active_only:
            query = query.filter_by(active=True)
        rows = (
            query.order_by(
                PaymentReconciliationCase.updated_at.desc(),
                PaymentReconciliationCase.id,
            )
            .offset(offset)
            .limit(limit)
            .all()
        )
        return [self._case_dict(row) for row in rows]

    def get_case(self, case_id: str) -> dict:
        case = self.db.query(PaymentReconciliationCase).filter_by(id=case_id).first()
        if case is None:
            raise KeyError("payment_reconciliation_case_not_found")
        return self._case_dict(case, include_history=True)

    def act(
        self,
        case_id: str,
        request: PaymentReviewAction,
        *,
        actor: str,
        undo_snapshot: list[dict] | None = None,
    ) -> dict:
        case = self.db.query(PaymentReconciliationCase).filter_by(id=case_id).first()
        if case is None:
            raise KeyError("payment_reconciliation_case_not_found")
        payload = request.model_dump(mode="json", exclude_none=True)
        payload_digest = _digest(payload)
        prior = (
            self.db.query(PaymentActionReceipt)
            .filter_by(case_id=case_id, idempotency_key=request.idempotency_key)
            .first()
        )
        if prior:
            if prior.payload_digest != payload_digest:
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            return {**prior.result, "idempotent": True}
        claimed = (
            self.db.query(PaymentReconciliationCase)
            .filter(
                PaymentReconciliationCase.id == case_id,
                PaymentReconciliationCase.revision == request.expected_revision,
            )
            .update(
                {PaymentReconciliationCase.revision: request.expected_revision + 1},
                synchronize_session=False,
            )
        )
        if claimed != 1:
            self.db.rollback()
            replay = (
                self.db.query(PaymentActionReceipt)
                .filter_by(case_id=case_id, idempotency_key=request.idempotency_key)
                .first()
            )
            if replay and replay.payload_digest == payload_digest:
                return {**replay.result, "idempotent": True}
            raise RevisionConflictError("payment_reconciliation_revision_conflict")
        self.db.expire_all()
        case = self.db.query(PaymentReconciliationCase).filter_by(id=case_id).one()

        obligation = self.db.query(Obligation).filter_by(id=case.obligation_id).one()
        if request.action in {
            "confirm",
            "reject",
            "clear",
            "mark_not_applicable",
            "replace",
            "defer",
            "reopen",
        }:
            case.background_suppressed = False
        if request.action in {
            "confirm",
            "reject",
            "clear",
            "mark_not_applicable",
            "replace",
        }:
            edge = self._edge_for_action(obligation.id, request.evidence_id)
            if request.action == "confirm":
                if edge.state == "rejected":
                    edge.state = "proposed"
                edge.allocated_amount_minor = request.allocated_amount_minor
                edge.manual_precedence = True
                edge.provenance = "user"
                self._transition_edge(
                    edge,
                    "active",
                    actor=actor,
                    action="confirmed",
                    idempotency_key=request.idempotency_key,
                    expected_revision=request.expected_revision,
                )
            elif request.action == "reject":
                edge.manual_precedence = True
                edge.provenance = "user"
                self._transition_edge(
                    edge,
                    "rejected",
                    actor=actor,
                    action="rejected",
                    idempotency_key=request.idempotency_key,
                    expected_revision=request.expected_revision,
                )
            elif request.action == "clear":
                edge.manual_precedence = True
                edge.provenance = "user"
                self._transition_edge(
                    edge,
                    "removed",
                    actor=actor,
                    action="cleared",
                    idempotency_key=request.idempotency_key,
                    expected_revision=request.expected_revision,
                )
            elif request.action == "mark_not_applicable":
                edge.manual_precedence = True
                edge.provenance = "user"
                self._transition_edge(
                    edge,
                    "rejected",
                    actor=actor,
                    action="not_applicable",
                    idempotency_key=request.idempotency_key,
                    expected_revision=request.expected_revision,
                )
                self.db.query(PaymentEvidence).filter_by(
                    id=edge.evidence_id
                ).one().match_state = "not_applicable"
            else:
                replacement = self._edge_for_action(obligation.id, request.replacement_evidence_id)
                edge.manual_precedence = True
                replacement.manual_precedence = True
                replacement.provenance = "user"
                self._transition_edge(
                    edge,
                    "replaced",
                    actor=actor,
                    action="replaced",
                    idempotency_key=request.idempotency_key,
                    expected_revision=request.expected_revision,
                )
                self._transition_edge(
                    replacement,
                    "active",
                    actor=actor,
                    action="confirmed",
                    idempotency_key=f"{request.idempotency_key}:replacement",
                    expected_revision=request.expected_revision,
                )
                edge.replaced_by_edge_id = replacement.id
            case.state = "resolved"
            case.active = False
            case.attention_state = "settled"
        elif request.action == "defer":
            case.state = "deferred"
            case.active = True
            case.deferred_until = request.defer_until.replace(tzinfo=None)
            self._append_case_event(case, request, actor)
        elif request.action == "reopen":
            case.state = "open"
            case.active = True
            case.deferred_until = None
            self._append_case_event(case, request, actor)
        elif request.action == "deliver_attention":
            case.attention_state = "delivered"
            case.attention_delivery_ref = request.attention_delivery_ref
            self._append_case_event(case, request, actor)
        elif request.action == "acknowledge_attention":
            case.attention_state = "acknowledged"
            self._append_case_event(case, request, actor)

        self._recompute_obligation(obligation)
        self.db.flush()
        authoritative = self._case_dict(case, include_history=True)
        result = {
            "contract_version": "1.0",
            "action": request.action,
            "case": authoritative,
            "source_acknowledgement": "not_required",
            "authoritative_read_back": True,
            "idempotent": False,
        }
        if undo_snapshot is not None:
            result["_undo_rejection"] = undo_snapshot
        self.db.add(
            PaymentActionReceipt(
                case_id=case_id,
                idempotency_key=request.idempotency_key,
                payload_digest=payload_digest,
                result=result,
            )
        )
        self.db.commit()
        return result

    def confirm_payment(
        self,
        action_id: int,
        request: PaymentConfirmRequest,
        *,
        actor: str,
    ) -> dict:
        action = self.db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise KeyError("action_not_found")
        if not action.obligation_id:
            raise ValueError("payment_check_not_eligible")
        obligation = self.db.query(Obligation).filter_by(id=action.obligation_id).one()
        obligation_case_ids = select(PaymentReconciliationCase.id).where(
            PaymentReconciliationCase.obligation_id == obligation.id
        )
        prior = (
            self.db.query(PaymentActionReceipt)
            .filter(
                PaymentActionReceipt.idempotency_key == request.idempotency_key,
                PaymentActionReceipt.case_id.in_(obligation_case_ids),
            )
            .first()
        )
        if prior:
            return {**prior.result, "idempotent": True}
        if request.revision != self._action_revision(action, obligation):
            raise RevisionConflictError("payment_check_revision_conflict")
        projection = self.payment_projection(action.id)
        case_id = projection.get("_confirmation_case_id")
        case_revision = projection.get("_confirmation_case_revision")
        posted = next(
            (
                candidate
                for candidate in projection["candidates"]
                if candidate["status"] == "posted"
            ),
            None,
        )
        if (
            projection["state"] != "posted_match"
            or not case_id
            or case_revision is None
            or posted is None
            or not posted.get("can_confirm")
        ):
            raise ValueError("payment_match_not_confirmable")
        return self.review_candidate(
            action_id,
            PaymentCandidateDecisionRequest(
                action="confirm",
                revision=request.revision,
                idempotency_key=request.idempotency_key,
                evidence_id=posted["id"],
            ),
            actor=actor,
        )

    def review_candidate(
        self,
        action_id: int,
        request: PaymentCandidateDecisionRequest,
        *,
        actor: str,
    ) -> dict:
        action = self.db.query(Action).filter_by(id=action_id).first()
        if action is None:
            raise KeyError("action_not_found")
        if not action.obligation_id:
            raise ValueError("payment_check_not_eligible")
        obligation = self.db.query(Obligation).filter_by(id=action.obligation_id).one()
        obligation_case_ids = select(PaymentReconciliationCase.id).where(
            PaymentReconciliationCase.obligation_id == obligation.id
        )
        prior = (
            self.db.query(PaymentActionReceipt)
            .filter(
                PaymentActionReceipt.idempotency_key == request.idempotency_key,
                PaymentActionReceipt.case_id.in_(obligation_case_ids),
            )
            .first()
        )
        if prior:
            if request.action == "undo_reject" and prior.payload_digest != _digest(
                request.model_dump(mode="json", exclude_none=True)
            ):
                raise IdempotencyConflictError("idempotency_key_payload_conflict")
            return {
                "payment_check": self.payment_projection(action.id),
                "idempotent": True,
            }
        if request.revision != self._action_revision(action, obligation):
            raise RevisionConflictError("payment_check_revision_conflict")

        if request.action == "undo_reject":
            receipt = (
                self.db.query(PaymentActionReceipt)
                .filter(
                    PaymentActionReceipt.idempotency_key == request.rejection_key,
                    PaymentActionReceipt.case_id.in_(obligation_case_ids),
                )
                .first()
            )
            snapshots = receipt.result.get("_undo_rejection") if receipt else None
            if not snapshots:
                raise ValueError("payment_rejection_not_undoable")
            for snapshot in snapshots:
                case = (
                    self.db.query(PaymentReconciliationCase)
                    .filter_by(id=snapshot["case_id"], obligation_id=obligation.id)
                    .one()
                )
                edge = self._edge_for_action(obligation.id, case.evidence_id)
                if (
                    case.active
                    or case.revision != snapshot["case_revision"] + 1
                    or edge.state != "rejected"
                    or edge.revision != snapshot["edge_revision"] + 1
                ):
                    raise RevisionConflictError("payment_check_revision_conflict")
            for snapshot in snapshots:
                case = (
                    self.db.query(PaymentReconciliationCase).filter_by(id=snapshot["case_id"]).one()
                )
                edge = self._edge_for_action(obligation.id, case.evidence_id)
                previous = self._edge_state(edge)
                edge.manual_precedence = snapshot["manual_precedence"]
                edge.provenance = snapshot["provenance"]
                self._transition_edge(
                    edge,
                    snapshot["edge_state"],
                    actor=actor,
                    action="rejection_undone",
                    idempotency_key=f"{request.idempotency_key}:{edge.id}",
                    previous_state=previous,
                )
                case.state = snapshot["case_state"]
                case.active = True
                case.attention_state = snapshot["attention_state"]
                case.revision += 1
            self._recompute_obligation(obligation)
            self.db.flush()
            self.db.add(
                PaymentActionReceipt(
                    case_id=receipt.case_id,
                    idempotency_key=request.idempotency_key,
                    payload_digest=_digest(request.model_dump(mode="json", exclude_none=True)),
                    result={"action": "undo_reject"},
                )
            )
            self.db.commit()
            return {"payment_check": self.payment_projection(action.id), "idempotent": False}

        self._backfill_legacy_ranked_candidates(action, obligation)
        projection = self.payment_projection(action.id)
        candidates = {candidate["id"]: candidate for candidate in projection["candidates"]}
        if request.action == "reject_all":
            target_ids = [
                candidate_id for candidate_id, item in candidates.items() if item["can_reject"]
            ]
        else:
            if request.evidence_id not in candidates:
                raise ValueError("payment_candidate_not_found")
            if not candidates[request.evidence_id]["can_reject"]:
                raise ValueError("payment_candidate_not_reviewable")
            target_ids = [request.evidence_id]
        if not target_ids:
            raise ValueError("payment_candidate_not_found")
        review_ids = (
            [
                candidate_id
                for candidate_id, candidate in candidates.items()
                if candidate["can_reject"]
            ]
            if request.action in {"confirm", "reject_all"}
            else target_ids
        )

        cases = (
            self.db.query(PaymentReconciliationCase)
            .filter(
                PaymentReconciliationCase.obligation_id == obligation.id,
                PaymentReconciliationCase.evidence_id.in_(review_ids),
                PaymentReconciliationCase.active.is_(True),
                PaymentReconciliationCase.case_kind.in_(
                    ("confirmation_required", "ambiguous", "unmatched", "conflict")
                ),
            )
            .all()
        )
        cases_by_evidence = {case.evidence_id: case for case in cases}
        if any(evidence_id not in cases_by_evidence for evidence_id in review_ids):
            raise ValueError("payment_candidate_not_reviewable")

        primary_id = request.evidence_id or target_ids[0]
        if primary_id not in cases_by_evidence:
            raise ValueError("payment_candidate_not_reviewable")
        primary_case = cases_by_evidence[primary_id]
        undo_snapshot = []
        if request.action != "confirm":
            for case in cases_by_evidence.values():
                edge = self._edge_for_action(obligation.id, case.evidence_id)
                undo_snapshot.append(
                    {
                        "case_id": case.id,
                        "case_revision": case.revision,
                        "case_state": case.state,
                        "attention_state": case.attention_state,
                        "edge_state": edge.state,
                        "edge_revision": edge.revision,
                        "manual_precedence": bool(edge.manual_precedence),
                        "provenance": edge.provenance,
                    }
                )

        def reject_case(case: PaymentReconciliationCase, key: str) -> None:
            edge = self._edge_for_action(obligation.id, case.evidence_id)
            edge.manual_precedence = True
            edge.provenance = "user"
            self._transition_edge(
                edge,
                "rejected",
                actor=actor,
                action="rejected",
                idempotency_key=key,
                expected_revision=case.revision,
            )
            case.revision += 1
            case.state = "resolved"
            case.active = False
            case.attention_state = "settled"

        if request.action == "confirm":
            candidate = candidates[primary_id]
            if not candidate["can_confirm"]:
                raise ValueError("payment_candidate_not_confirmable")
            evidence = self.db.query(PaymentEvidence).filter_by(id=primary_id).one()
            evidence.match_state = "matched"
            evidence.payment_status = "paid" if candidate["status"] == "posted" else "pending"
            for evidence_id in review_ids:
                if evidence_id == primary_id:
                    continue
                edge = self._edge_for_action(obligation.id, evidence_id)
                if edge.state == "active" and not edge.manual_precedence:
                    self._transition_edge(
                        edge,
                        "proposed",
                        actor=actor,
                        action="returned_to_review",
                        idempotency_key=f"{request.idempotency_key}:review:{evidence_id}",
                    )
            self.act(
                primary_case.id,
                PaymentReviewAction(
                    action="confirm",
                    expected_revision=primary_case.revision,
                    idempotency_key=request.idempotency_key,
                    evidence_id=primary_id,
                    allocated_amount_minor=(
                        round(candidate["amount"] * 100)
                        if candidate["amount"] is not None
                        else None
                    ),
                ),
                actor=actor,
            )
        else:
            for evidence_id, case in cases_by_evidence.items():
                if evidence_id != primary_id:
                    reject_case(case, f"{request.idempotency_key}:reject:{evidence_id}")
            self.act(
                primary_case.id,
                PaymentReviewAction(
                    action="reject",
                    expected_revision=primary_case.revision,
                    idempotency_key=request.idempotency_key,
                    evidence_id=primary_id,
                ),
                actor=actor,
                undo_snapshot=undo_snapshot,
            )

        return {
            "payment_check": self.payment_projection(action.id),
            "idempotent": False,
        }

    def _retire_prior_check_cases(self, obligation_id: str) -> None:
        for case in (
            self.db.query(PaymentReconciliationCase)
            .filter(
                PaymentReconciliationCase.obligation_id == obligation_id,
                or_(
                    PaymentReconciliationCase.active.is_(True),
                    PaymentReconciliationCase.background_suppressed.is_(True),
                ),
                PaymentReconciliationCase.case_kind.in_(
                    (
                        "confirmation_required",
                        "unmatched",
                        "ambiguous",
                        "source_unavailable",
                        "projection_failed",
                        "stale",
                    )
                ),
            )
            .all()
        ):
            if self._paused_background_obligation == obligation_id and case.state == "deferred":
                continue
            case.active = False
            case.background_suppressed = False
            case.state = "resolved"
            case.attention_state = "settled"
            case.revision += 1

    def record_legacy_receipt(
        self,
        obligation: Obligation,
        *,
        document_id: int,
        amount_minor: int | None,
        evidence_date: date | None,
        confidence: float,
        manual: bool,
        rejected: bool = False,
        explicit_user_link: bool = False,
    ) -> PaymentEvidence:
        """Idempotently project an existing receipt link into normalized evidence."""
        evidence_ref = f"legacy-receipt-{document_id}"
        evidence = (
            self.db.query(PaymentEvidence)
            .filter_by(
                source_system="legacy_receipt",
                connector_ref="owl-action-queue",
                evidence_ref=evidence_ref,
            )
            .first()
        )
        if evidence is None:
            evidence = PaymentEvidence(
                id=_stable_id("evidence", "legacy_receipt", evidence_ref),
                source_system="legacy_receipt",
                connector_ref="owl-action-queue",
                evidence_ref=evidence_ref,
                kind="receipt",
                amount_minor=amount_minor,
                evidence_date=evidence_date,
                reference_present=False,
                source_state="linked",
                match_state="matched",
                payment_status="paid",
                confidence="high" if confidence >= 0.75 else "medium",
                reason_codes=["legacy_receipt_link"],
                source_generation="legacy-backfill-v1",
                source_as_of=_utcnow(),
                active=not rejected,
                payload_digest=_digest(
                    {
                        "document_id": document_id,
                        "amount_minor": amount_minor,
                        "manual": manual,
                    }
                ),
            )
            self.db.add(evidence)
            self.db.flush()
        edge = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=obligation.id, evidence_id=evidence.id)
            .first()
        )
        if edge is None:
            edge = ObligationPaymentEdge(
                id=_stable_id("edge", obligation.id, evidence.id),
                obligation_id=obligation.id,
                evidence_id=evidence.id,
                state="rejected" if rejected else "active" if manual else "proposed",
                provenance="user" if manual else "imported_legacy",
                allocated_amount_minor=amount_minor,
                confidence=evidence.confidence,
                reason_codes=evidence.reason_codes,
                manual_precedence=manual or rejected,
                removed_at=_utcnow() if rejected else None,
            )
            self.db.add(edge)
            self.db.flush()
            self._append_event(
                edge,
                action="rejected" if rejected else "confirmed" if manual else "proposed",
                actor="migration" if not explicit_user_link else "user",
                idempotency_key=f"legacy:{obligation.id}:{document_id}",
                previous={},
            )
        elif rejected and (edge.state != "rejected" or not edge.manual_precedence):
            edge.manual_precedence = True
            edge.provenance = "user"
            evidence.active = False
            self._transition_edge(
                edge,
                "rejected",
                actor="migration",
                action="legacy_exclusion_applied",
                idempotency_key=f"legacy:{obligation.id}:{document_id}:excluded",
            )
        elif manual and (
            not edge.manual_precedence or (explicit_user_link and edge.state != "active")
        ):
            evidence.active = True
            edge.manual_precedence = True
            edge.provenance = "user"
            self._transition_edge(
                edge,
                "active",
                actor="user" if explicit_user_link else "migration",
                action="confirmed",
                idempotency_key=(
                    f"legacy:{obligation.id}:{document_id}:user-link"
                    if explicit_user_link
                    else f"legacy:{obligation.id}:{document_id}:historical-user-link"
                ),
            )
        elif (
            not manual
            and not edge.manual_precedence
            and edge.provenance != "user"
            and edge.state == "active"
        ):
            edge.provenance = "imported_legacy"
            self._transition_edge(
                edge,
                "proposed",
                actor="migration",
                action="existing_automatic_receipt_requires_review",
                idempotency_key=f"legacy:{obligation.id}:{document_id}:requires-review",
            )

        if edge.manual_precedence:
            self._resolve_evidence_cases(obligation.id, evidence.id, except_kind=None)
        elif edge.state == "proposed":
            case_kind = self._case_kind(evidence)
            if case_kind:
                self._upsert_case(
                    obligation,
                    evidence,
                    case_kind,
                    {"reason_codes": evidence.reason_codes, "legacy_receipt": document_id},
                    evidence.source_as_of,
                )
        return evidence

    def backfill_legacy_receipts(self) -> int:
        """Backfill receipt timeline rows without deleting or rewriting legacy records."""
        rows = self.db.query(ObligationDocument).filter_by(role="receipt").all()
        affected_obligations: set[str] = set()
        for row in rows:
            obligation = self.db.query(Obligation).filter_by(id=row.obligation_id).first()
            if obligation is None:
                continue
            evidence = (
                self.db.query(PaymentEvidence)
                .filter_by(
                    source_system="legacy_receipt",
                    connector_ref="owl-action-queue",
                    evidence_ref=f"legacy-receipt-{row.document_id}",
                )
                .first()
            )
            before_edge = (
                self.db.query(ObligationPaymentEdge)
                .filter_by(
                    obligation_id=obligation.id,
                    evidence_id=evidence.id,
                )
                .first()
                if evidence
                else None
            )
            previous_state = (
                (before_edge.state, before_edge.manual_precedence, before_edge.provenance)
                if before_edge
                else None
            )
            self.record_legacy_receipt(
                obligation,
                document_id=row.document_id,
                amount_minor=round(row.amount * 100) if row.amount is not None else None,
                evidence_date=row.document_date,
                confidence=row.confidence,
                manual=row.source == "user_link",
                rejected=bool(row.excluded),
            )
            updated_evidence = (
                self.db.query(PaymentEvidence)
                .filter_by(
                    source_system="legacy_receipt",
                    connector_ref="owl-action-queue",
                    evidence_ref=f"legacy-receipt-{row.document_id}",
                )
                .one()
            )
            edge = (
                self.db.query(ObligationPaymentEdge)
                .filter_by(obligation_id=obligation.id, evidence_id=updated_evidence.id)
                .one()
            )
            current_state = (edge.state, edge.manual_precedence, edge.provenance)
            if previous_state != current_state:
                affected_obligations.add(obligation.id)

        automatic_edges = (
            self.db.query(ObligationPaymentEdge, PaymentEvidence)
            .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
            .filter(
                ObligationPaymentEdge.state == "active",
                ObligationPaymentEdge.manual_precedence.is_(False),
                ObligationPaymentEdge.provenance.in_(("automatic", "imported_legacy")),
                PaymentEvidence.active.is_(True),
                PaymentEvidence.source_system != "legacy_receipt",
            )
            .all()
        )
        for edge, evidence in automatic_edges:
            obligation = self.db.query(Obligation).filter_by(id=edge.obligation_id).first()
            if obligation is None:
                continue
            self._transition_edge(
                edge,
                "proposed",
                actor="migration",
                action="existing_automatic_payment_requires_review",
                idempotency_key=f"migration:payment-review-v1:{edge.id}",
            )
            case_kind = self._case_kind(evidence)
            if case_kind:
                self._upsert_case(
                    obligation,
                    evidence,
                    case_kind,
                    {"reason_codes": evidence.reason_codes, "migrated_association": True},
                    evidence.source_as_of,
                )
            affected_obligations.add(obligation.id)

        for obligation_id in affected_obligations:
            obligation = self.db.query(Obligation).filter_by(id=obligation_id).first()
            if obligation:
                self._recompute_obligation(obligation)
        self.db.flush()
        return len(rows)

    def _upsert_evidence(
        self,
        snapshot: PaymentEvidenceSnapshot,
        item: NormalizedPaymentEvidence,
        snapshot_digest: str,
    ) -> PaymentEvidence:
        evidence = (
            self.db.query(PaymentEvidence)
            .filter_by(
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                evidence_ref=item.evidence_ref,
            )
            .first()
        )
        item_payload = item.model_dump(mode="json")
        item_digest = _digest(
            {
                "snapshot": snapshot_digest,
                "evidence": item_payload,
            }
        )
        values = {
            "canonical_document_ref": item.canonical_document_ref,
            "transaction_ref": item.transaction_ref,
            "receipt_ref": item.receipt_ref,
            "kind": item.kind,
            "payee_hint": item.payee_hint,
            "account_display_name": item.account_display_name,
            "account_last_four": item.account_last_four,
            "score_basis_points": item.score_basis_points,
            "rank": item.rank,
            "score_gap_basis_points": item.score_gap_basis_points,
            "receipt_association": item.receipt_association,
            "amount_minor": item.amount_minor,
            "currency": item.currency,
            "evidence_date": item.evidence_date,
            "reference_present": item.reference_present,
            "reference_digest": item.reference_digest,
            "source_state": item.source_state,
            "match_state": item.match_state,
            "payment_status": item.payment_status,
            "confidence": item.confidence,
            "reason_codes": item.reason_codes,
            "source_generation": snapshot.source_generation,
            "source_revision": item.source_revision,
            "source_as_of": snapshot.source_as_of.replace(tzinfo=None),
            "active": True,
            "payload_digest": item_digest,
        }
        if evidence is None:
            evidence = PaymentEvidence(
                id=_stable_id(
                    "evidence",
                    snapshot.source_system,
                    snapshot.connector_ref,
                    item.evidence_ref,
                ),
                source_system=snapshot.source_system,
                connector_ref=snapshot.connector_ref,
                evidence_ref=item.evidence_ref,
                **values,
            )
            self.db.add(evidence)
            self.db.flush()
        else:
            for name, value in values.items():
                setattr(evidence, name, value)
        return evidence

    def _reconcile_automatic_edge(self, obligation: Obligation, evidence: PaymentEvidence) -> None:
        edge = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=obligation.id, evidence_id=evidence.id)
            .first()
        )
        if edge and edge.manual_precedence:
            return
        conflicting_edge = (
            self.db.query(ObligationPaymentEdge)
            .filter(
                ObligationPaymentEdge.evidence_id == evidence.id,
                ObligationPaymentEdge.obligation_id != obligation.id,
                ObligationPaymentEdge.state.in_(("active", "proposed")),
            )
            .first()
        )
        desired = "proposed"
        if edge is None:
            edge = ObligationPaymentEdge(
                id=_stable_id("edge", obligation.id, evidence.id),
                obligation_id=obligation.id,
                evidence_id=evidence.id,
                state="proposed",
                provenance="automatic",
                allocated_amount_minor=evidence.amount_minor,
                confidence=evidence.confidence,
                reason_codes=evidence.reason_codes,
            )
            self.db.add(edge)
            self.db.flush()
            self._append_event(
                edge,
                action="proposed",
                actor="source",
                idempotency_key=f"source:{evidence.source_generation}:{edge.id}:proposed",
                previous={},
            )
        elif not edge.manual_precedence:
            edge.allocated_amount_minor = evidence.amount_minor
            edge.confidence = evidence.confidence
            edge.reason_codes = evidence.reason_codes
        if edge.state != desired:
            self._transition_edge(
                edge,
                desired,
                actor="source",
                action="source_verified" if desired == "active" else "proposed",
                idempotency_key=f"source:{evidence.source_generation}:{edge.id}:{desired}",
            )
        case_kind = "conflict" if conflicting_edge else self._case_kind(evidence)
        self._resolve_evidence_cases(
            obligation.id,
            evidence.id,
            except_kind=case_kind,
        )
        if case_kind:
            self._upsert_case(
                obligation,
                evidence,
                case_kind,
                {"reason_codes": evidence.reason_codes},
                evidence.source_as_of,
            )

    def _case_kind(self, evidence: PaymentEvidence) -> str | None:
        if evidence.match_state == "matched" and evidence.payment_status in {"paid", "pending"}:
            return "confirmation_required"
        mapping = {
            "no_match": "unmatched",
            "ambiguous": "ambiguous",
            "conflict": "conflict",
            "source_unavailable": "source_unavailable",
            "projection_failed": "projection_failed",
            "stale": "stale",
            "not_applicable": "not_applicable",
        }
        return mapping.get(evidence.match_state)

    def _recompute_obligation(self, obligation: Obligation) -> None:
        for derived_kind in ("partial_payment", "double_payment"):
            for existing in (
                self.db.query(PaymentReconciliationCase)
                .filter(
                    PaymentReconciliationCase.obligation_id == obligation.id,
                    PaymentReconciliationCase.case_kind == derived_kind,
                    or_(
                        PaymentReconciliationCase.active.is_(True),
                        PaymentReconciliationCase.background_suppressed.is_(True),
                    ),
                )
                .all()
            ):
                if (
                    self._paused_background_obligation == obligation.id
                    and existing.state == "deferred"
                ):
                    continue
                existing.active = False
                existing.background_suppressed = False
                existing.state = "resolved"
                existing.attention_state = "settled"
                existing.revision += 1
        active_edges = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=obligation.id, state="active")
            .all()
        )
        evidence = [
            self.db.query(PaymentEvidence).filter_by(id=edge.evidence_id).one()
            for edge in active_edges
        ]
        posted = [item for item in evidence if item.payment_status == "paid" and item.active]
        obligation.revision = (obligation.revision or 1) + 1
        if obligation.status != "settled":
            obligation.status = "payment_detected" if evidence else "open"

        currencies = {item.currency for item in posted if item.currency}
        total = sum(
            edge.allocated_amount_minor
            if edge.allocated_amount_minor is not None
            else (item.amount_minor or 0)
            for edge, item in zip(active_edges, evidence, strict=True)
            if item in posted
        )
        comparable = (
            obligation.expected_amount_minor is not None
            and obligation.currency is not None
            and currencies <= {obligation.currency}
            and all(item.amount_minor is not None for item in posted)
        )
        has_conflict = any(item.match_state != "matched" for item in evidence)
        if comparable and posted and total >= obligation.expected_amount_minor and not has_conflict:
            obligation.completion_suggested = obligation.status != "settled"
            obligation.suggestion_reason = (
                f"Posted payment evidence covers {total} minor units of the "
                f"{obligation.expected_amount_minor} {obligation.currency} obligation."
            )
        elif obligation.status != "settled" and (
            legacy_receipt := next(
                (
                    item
                    for edge, item in zip(active_edges, evidence, strict=True)
                    if edge.manual_precedence
                    and item.active
                    and item.source_system == "legacy_receipt"
                ),
                None,
            )
        ):
            obligation.completion_suggested = True
            receipt_document_id = legacy_receipt.evidence_ref.removeprefix("legacy-receipt-")
            obligation.suggestion_reason = (
                f"Payment receipt #{receipt_document_id} remains linked to this obligation."
            )
        else:
            obligation.completion_suggested = False
            obligation.suggestion_reason = None

        if comparable and posted and total < obligation.expected_amount_minor:
            self._upsert_case(
                obligation,
                posted[-1],
                "partial_payment",
                {
                    "expected_amount_minor": obligation.expected_amount_minor,
                    "allocated_amount_minor": total,
                    "currency": obligation.currency,
                },
                posted[-1].source_as_of,
            )
        if (
            obligation.status == "settled"
            and comparable
            and posted
            and total > obligation.expected_amount_minor
        ):
            self._upsert_case(
                obligation,
                posted[-1],
                "double_payment",
                {
                    "expected_amount_minor": obligation.expected_amount_minor,
                    "allocated_amount_minor": total,
                    "currency": obligation.currency,
                },
                posted[-1].source_as_of,
            )

    def recompute_obligation(self, obligation: Obligation) -> None:
        """Rebuild obligation payment projection from current normalized edges."""
        self._recompute_obligation(obligation)

    def _resolve_evidence_cases(
        self,
        obligation_id: str,
        evidence_id: str,
        *,
        except_kind: str | None,
    ) -> None:
        query = self.db.query(PaymentReconciliationCase).filter(
            PaymentReconciliationCase.obligation_id == obligation_id,
            PaymentReconciliationCase.evidence_id == evidence_id,
            or_(
                PaymentReconciliationCase.active.is_(True),
                PaymentReconciliationCase.background_suppressed.is_(True),
            ),
        )
        if except_kind:
            query = query.filter(PaymentReconciliationCase.case_kind != except_kind)
        for case in query.all():
            if self._paused_background_obligation == obligation_id and case.state == "deferred":
                continue
            case.active = False
            case.background_suppressed = False
            case.state = "resolved"
            case.attention_state = "settled"
            case.revision += 1

    def _upsert_case(
        self,
        obligation: Obligation,
        evidence: PaymentEvidence | None,
        kind: str,
        summary: dict,
        source_as_of: datetime | None,
    ) -> PaymentReconciliationCase:
        evidence_id = evidence.id if evidence else None
        case = (
            self.db.query(PaymentReconciliationCase)
            .filter_by(
                obligation_id=obligation.id,
                evidence_id=evidence_id,
                case_kind=kind,
            )
            .first()
        )
        if case is None:
            case = PaymentReconciliationCase(
                id=_stable_id("payment_review", obligation.id, evidence_id or "none", kind),
                obligation_id=obligation.id,
                evidence_id=evidence_id,
                case_kind=kind,
                summary=summary,
                source_as_of=source_as_of.replace(tzinfo=None) if source_as_of else None,
                active=self._paused_background_obligation != obligation.id,
                background_suppressed=self._paused_background_obligation == obligation.id,
            )
            self.db.add(case)
        else:
            if case.summary != summary:
                case.summary = summary
                case.revision += 1
            if self._paused_background_obligation == obligation.id and case.state != "deferred":
                case.active = False
                case.background_suppressed = True
            elif self._paused_background_obligation != obligation.id:
                case.active = True
                case.background_suppressed = False
                if case.state == "resolved":
                    case.state = "open"
            case.source_as_of = source_as_of.replace(tzinfo=None) if source_as_of else None
        return case

    def _edge_for_action(
        self, obligation_id: str, evidence_id: str | None
    ) -> ObligationPaymentEdge:
        edge = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=obligation_id, evidence_id=evidence_id)
            .first()
        )
        if edge is None:
            raise KeyError("payment_evidence_edge_not_found")
        return edge

    def _transition_edge(
        self,
        edge: ObligationPaymentEdge,
        state: str,
        *,
        actor: str,
        action: str,
        idempotency_key: str,
        expected_revision: int | None = None,
        previous_state: dict | None = None,
    ) -> None:
        if state == "active":
            evidence = self.db.query(PaymentEvidence).filter_by(id=edge.evidence_id).one()
            allocation = (
                edge.allocated_amount_minor
                if edge.allocated_amount_minor is not None
                else evidence.amount_minor
            )
            if allocation is not None and evidence.amount_minor is not None:
                same_payment = PaymentEvidence.id == evidence.id
                if evidence.transaction_ref:
                    same_payment = or_(
                        same_payment,
                        (PaymentEvidence.transaction_ref == evidence.transaction_ref)
                        & (PaymentEvidence.connector_ref == evidence.connector_ref)
                        & (PaymentEvidence.source_system == evidence.source_system),
                    )
                others = (
                    self.db.query(ObligationPaymentEdge, PaymentEvidence)
                    .join(PaymentEvidence, PaymentEvidence.id == ObligationPaymentEdge.evidence_id)
                    .filter(
                        ObligationPaymentEdge.id != edge.id,
                        ObligationPaymentEdge.state == "active",
                        PaymentEvidence.active.is_(True),
                        same_payment,
                    )
                    .all()
                )
                allocated = 0
                for other, other_evidence in others:
                    if other_evidence.currency != evidence.currency:
                        raise ValueError("payment_allocation_currency_conflict")
                    allocated += (
                        other.allocated_amount_minor
                        if other.allocated_amount_minor is not None
                        else other_evidence.amount_minor or 0
                    )
                if allocation < 0 or allocated + allocation > evidence.amount_minor:
                    raise ValueError("payment_allocation_exceeds_payment_amount")
        previous = previous_state if previous_state is not None else self._edge_state(edge)
        edge.state = state
        edge.revision += 1
        edge.removed_at = _utcnow() if state in {"removed", "rejected", "replaced"} else None
        self._append_event(
            edge,
            action=action,
            actor=actor,
            idempotency_key=idempotency_key,
            previous=previous,
            expected_revision=expected_revision,
        )

    def _append_event(
        self,
        edge: ObligationPaymentEdge,
        *,
        action: str,
        actor: str,
        idempotency_key: str,
        previous: dict,
        expected_revision: int | None = None,
    ) -> None:
        evidence = self.db.query(PaymentEvidence).filter_by(id=edge.evidence_id).first()
        self.db.add(
            PaymentRelationshipEvent(
                action_scope=f"obligation:{edge.obligation_id}",
                idempotency_key=idempotency_key,
                edge_id=edge.id,
                obligation_id=edge.obligation_id,
                evidence_id=edge.evidence_id,
                action=action,
                actor=actor,
                provenance=edge.provenance,
                previous_state=previous,
                new_state=self._edge_state(edge),
                source_generation=evidence.source_generation if evidence else None,
                source_revision=evidence.source_revision if evidence else None,
                expected_revision=expected_revision,
            )
        )

    def _append_case_event(
        self,
        case: PaymentReconciliationCase,
        request: PaymentReviewAction,
        actor: str,
    ) -> None:
        self.db.add(
            PaymentRelationshipEvent(
                action_scope=f"case:{case.id}",
                idempotency_key=request.idempotency_key,
                obligation_id=case.obligation_id,
                evidence_id=case.evidence_id,
                action=request.action,
                actor=actor,
                provenance="mission_control" if actor == "mission_control" else "user",
                previous_state={"revision": case.revision},
                new_state={
                    "state": case.state,
                    "attention_state": case.attention_state,
                    "deferred_until": (
                        case.deferred_until.isoformat() if case.deferred_until else None
                    ),
                },
                expected_revision=request.expected_revision,
            )
        )

    def _edge_state(self, edge: ObligationPaymentEdge) -> dict:
        return {
            "state": edge.state,
            "allocated_amount_minor": edge.allocated_amount_minor,
            "manual_precedence": bool(edge.manual_precedence),
            "revision": edge.revision,
            "replaced_by_edge_id": edge.replaced_by_edge_id,
        }

    def _snapshot_result(
        self,
        snapshot: PaymentEvidenceSnapshot,
        disposition: Literal["applied", "replayed", "stale"],
    ) -> PaymentSnapshotResult:
        evidence_count = (
            self.db.query(PaymentEvidence)
            .join(
                ObligationPaymentEdge,
                ObligationPaymentEdge.evidence_id == PaymentEvidence.id,
            )
            .filter(
                PaymentEvidence.source_system == snapshot.source_system,
                PaymentEvidence.connector_ref == snapshot.connector_ref,
                PaymentEvidence.active.is_(True),
                ObligationPaymentEdge.obligation_id == snapshot.obligation_id,
                ObligationPaymentEdge.state.in_(("proposed", "active")),
            )
            .count()
        )
        active_edge_count = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=snapshot.obligation_id, state="active")
            .count()
        )
        return PaymentSnapshotResult(
            source_generation=snapshot.source_generation,
            disposition=disposition,
            evidence_count=evidence_count,
            active_edge_count=active_edge_count,
        )

    def _case_dict(self, case: PaymentReconciliationCase, *, include_history: bool = False) -> dict:
        obligation = self.db.query(Obligation).filter_by(id=case.obligation_id).one()
        evidence = (
            self.db.query(PaymentEvidence).filter_by(id=case.evidence_id).first()
            if case.evidence_id
            else None
        )
        edge = (
            self.db.query(ObligationPaymentEdge)
            .filter_by(obligation_id=case.obligation_id, evidence_id=case.evidence_id)
            .first()
            if case.evidence_id
            else None
        )
        result = {
            "contract_version": "1.0",
            "id": case.id,
            "revision": case.revision,
            "case_kind": case.case_kind,
            "state": case.state,
            "active": bool(case.active),
            "attention_state": case.attention_state,
            "source_as_of": case.source_as_of.isoformat() if case.source_as_of else None,
            "summary": case.summary,
            "obligation": {
                "id": obligation.id,
                "status": obligation.status,
                "revision": obligation.revision,
                "expected_amount_minor": obligation.expected_amount_minor,
                "currency": obligation.currency,
                "completion_suggested": bool(obligation.completion_suggested),
            },
            "evidence": (
                {
                    "id": evidence.id,
                    "kind": evidence.kind,
                    "payee_hint": evidence.payee_hint,
                    "amount_minor": evidence.amount_minor,
                    "currency": evidence.currency,
                    "evidence_date": (
                        evidence.evidence_date.isoformat() if evidence.evidence_date else None
                    ),
                    "source_system": evidence.source_system,
                    "source_state": evidence.source_state,
                    "match_state": evidence.match_state,
                    "payment_status": evidence.payment_status,
                    "confidence": evidence.confidence,
                    "reason_codes": evidence.reason_codes,
                    "source_as_of": evidence.source_as_of.isoformat(),
                    "edge_state": edge.state if edge else None,
                }
                if evidence
                else None
            ),
            "owl_deep_link": f"#/actions?obligation={obligation.id}",
            "source_actions": self._source_actions(case, edge),
        }
        if include_history:
            events = (
                self.db.query(PaymentRelationshipEvent)
                .filter_by(obligation_id=case.obligation_id)
                .order_by(PaymentRelationshipEvent.created_at, PaymentRelationshipEvent.id)
                .all()
            )
            result["history"] = [
                {
                    "id": event.id,
                    "action": event.action,
                    "actor": event.actor,
                    "previous_state": event.previous_state,
                    "new_state": event.new_state,
                    "created_at": event.created_at.isoformat(),
                }
                for event in events
            ]
        return result

    def _source_actions(
        self,
        case: PaymentReconciliationCase,
        edge: ObligationPaymentEdge | None,
    ) -> list[dict]:
        actions: list[str] = []
        if edge:
            if edge.state == "proposed":
                actions.extend(("confirm", "reject"))
            elif edge.state == "active":
                actions.append("clear")
            elif edge.state in {"rejected", "removed"}:
                actions.append("confirm")
        if case.state == "deferred":
            actions.append("reopen")
        else:
            actions.append("defer")
        if case.attention_state == "pending":
            actions.append("deliver_attention")
        elif case.attention_state == "delivered":
            actions.append("acknowledge_attention")
        return [
            {
                "id": action,
                "method": "POST",
                "url": f"/api/mc/v1/payment-reconciliation-reviews/{case.id}/actions",
                "expected_revision": case.revision,
            }
            for action in actions
        ]
