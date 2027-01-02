from __future__ import annotations

import re
from datetime import date, datetime
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StrictBool,
    StrictInt,
    StringConstraints,
    field_validator,
    model_validator,
)

from doc_intelligence_hub.modules.statements.correspondent_models import (
    AcquisitionChannel,
    AcquisitionSourceBase,
    AvailabilityWindow,
    Cadence,
    CalendarRule,
    CorrespondentAnalysisResult,
    DeliveryMode,
    DocumentMetadataSnapshot,
    EscalationPolicy,
    ExpectationEvidence,
    ExpectationPolicyPreview,
    FulfillmentRule,
    MetadataPolicy,
    PaperlessDocumentPatch,
    PolicyOperationResult,
    PolicyViolationCode,
    PolicyViolationPreview,
    TitleConvention,
    title_fields,
)

DocumentKind = Literal[
    "statement",
    "invoice",
    "bill",
    "receipt",
    "paycheck",
    "tax_document",
    "renewal",
    "record",
    "other",
]
SourceDisposition = Literal[
    "expectations_configured",
    "no_series_expected",
    "historical_only",
    "waiting_for_history",
    "ignored_retired",
]
SourceReviewState = Literal["needs_review", "resolved"]
SourceLifecycle = Literal["active", "orphaned", "retired"]
ReopenReason = Literal[
    "new_source",
    "new_document",
    "repeatable_pattern_detected",
    "external_relationship_proposed",
    "series_membership_changed",
    "metadata_changed",
    "correspondent_orphaned",
    "correspondent_relinked",
    "waiting_revisit_due",
    "manual",
]
ExpectationMode = Literal["recurring", "periodic", "one_off", "irregular", "not_expected"]
ExpectationStatus = Literal["suggested", "confirmed", "dismissed", "retired"]
ExpectationImportance = Literal["routine", "important", "critical"]
MonitoringMode = Literal["none", "presence", "deadline"]
CoverageState = Literal[
    "upcoming",
    "due_soon",
    "missing",
    "skipped",
    "unverified",
    "fulfilled",
    "fulfilled_late",
    "unmonitored",
    "cancelled",
]
ExternalResolution = Literal["unresolved", "linked", "not_expected", "deferred"]


class ContractModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


class NamingRuleInput(ContractModel):
    name: str = Field(min_length=1, max_length=120)
    correspondent_id: int | None = Field(default=None, gt=0)
    document_type_id: int | None = Field(default=None, gt=0)
    mode: Literal["matching", "manual"] = "matching"
    match_tag_id: int | None = Field(default=None, gt=0)
    match_tag_mode: Literal["exact", "descendant"] = "exact"
    convention: TitleConvention

    @model_validator(mode="after")
    def validate_scope_and_fields(self) -> NamingRuleInput:
        if (
            self.mode == "matching"
            and not any((self.correspondent_id, self.document_type_id, self.match_tag_id))
            and "queue_enabled" not in self.convention.model_fields_set
        ):
            self.convention = self.convention.model_copy(update={"queue_enabled": False})
        if self.mode == "manual" and any(
            (self.correspondent_id, self.document_type_id, self.match_tag_id)
        ):
            raise ValueError("Manual patterns cannot have matching conditions")
        allowed = {"correspondent", "document_type", "document_date"}
        fields = {field for field, _ in title_fields(self.convention.template)}
        unsupported = {
            field
            for field in fields
            if field not in allowed and not field.startswith(("tag_", "custom_"))
        }
        if unsupported:
            raise ValueError(
                f"These fields require a series schedule: {', '.join(sorted(unsupported))}"
            )
        return self


class NamingRuleUpdate(NamingRuleInput):
    expected_updated_at: str = Field(min_length=1)


class NamingRule(NamingRuleInput):
    id: str
    created_at: str
    updated_at: str


class NamingDraft(ContractModel):
    document_id: int = Field(gt=0)
    correspondent_id: int | None = Field(default=None, gt=0)
    document_type_id: int | None = Field(default=None, gt=0)
    document_date: date | None = None
    tag_ids: list[int] = Field(default_factory=list, max_length=500)
    custom_fields: list[dict[str, Any]] | None = None

    @field_validator("tag_ids")
    @classmethod
    def validate_tags(cls, value: list[int]) -> list[int]:
        if any(tag_id <= 0 for tag_id in value):
            raise ValueError("Tag IDs must be positive")
        return sorted(set(value))


class NamingRuleReviewRequest(ContractModel):
    cursor: str | None = None


class TitleReviewPreview(ExpectationPolicyPreview):
    expectation_updated_at: datetime
    membership_revision: int
    writes_enabled: bool
    accepted_exceptions: list[PolicyViolationPreview] = Field(default_factory=list)


class TitleReviewSelection(ContractModel):
    document_id: int = Field(gt=0)
    preview_id: str = Field(pattern=r"^[a-f0-9]{64}$")
    title: str = Field(min_length=1, max_length=128)
    title_choices: dict[
        str, Annotated[str, StringConstraints(strip_whitespace=False, max_length=512)]
    ] = Field(default_factory=dict, max_length=5)


class NamingRuleReviewApply(ContractModel):
    expected_updated_at: str = Field(min_length=1)
    selections: list[TitleReviewSelection] = Field(min_length=1, max_length=100)


class TitleReviewApply(ContractModel):
    expectation_updated_at: datetime
    membership_revision: int = Field(ge=1)
    selections: list[TitleReviewSelection] = Field(min_length=1, max_length=100)


class SourceScheduleRevision(ContractModel):
    series_id: str
    updated_at: datetime


class SourceDispositionPrecondition(ContractModel):
    source_updated_at: datetime
    schedules: list[SourceScheduleRevision]


class DocumentSourceUpdate(ContractModel):
    disposition: SourceDisposition
    waiting_revisit_date: date | None = None
    aliases: list[str] | None = None
    notes: str | None = Field(default=None, max_length=4000)
    if_unchanged: SourceDispositionPrecondition | None = None

    @field_validator("aliases")
    @classmethod
    def normalize_aliases(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        aliases = sorted({item.strip() for item in value if item.strip()}, key=str.casefold)
        if len(aliases) > 50 or any(len(item) > 200 for item in aliases):
            raise ValueError("aliases may contain at most 50 names of 200 characters each")
        return aliases

    @model_validator(mode="after")
    def validate_waiting_date(self) -> DocumentSourceUpdate:
        if self.disposition == "waiting_for_history" and self.waiting_revisit_date is None:
            raise ValueError("waiting_for_history requires waiting_revisit_date")
        if self.disposition != "waiting_for_history" and self.waiting_revisit_date is not None:
            raise ValueError("waiting_revisit_date is only valid for waiting_for_history")
        return self


class SourceCategoryUpdate(ContractModel):
    category: str | None = Field(max_length=80, min_length=1)


class SourceMetadataUpdate(ContractModel):
    category: str | None = Field(max_length=80, min_length=1)
    category_tag_id: int | None = Field(default=None, gt=0)
    website_url: str | None = Field(max_length=2048, min_length=1)
    icon: str | None = Field(max_length=120, min_length=1)
    expected_updated_at: datetime

    @field_validator("website_url")
    @classmethod
    def validate_website(cls, value: str | None) -> str | None:
        if value is None:
            return None
        try:
            parsed = urlsplit(value)
            if (
                parsed.scheme not in {"http", "https"}
                or not parsed.hostname
                or parsed.username
                or parsed.password
                or any(ord(char) < 33 for char in value)
            ):
                raise ValueError
            _ = parsed.port
        except ValueError as exc:
            raise ValueError(
                "Website must be a complete HTTP or HTTPS URL without credentials."
            ) from exc
        return value

    @field_validator("icon")
    @classmethod
    def validate_icon(cls, value: str | None) -> str | None:
        if value is None:
            return None
        if value == "upload":
            return value
        if re.fullmatch(
            r"(?:lucide|mdi|ph|si):[a-zA-Z0-9][a-zA-Z0-9._-]*(?:@#[0-9a-fA-F]{6})?", value
        ):
            return value
        if re.fullmatch(r"dash:[a-zA-Z0-9][a-zA-Z0-9._-]*", value):
            return value
        if any(ord(char) > 127 for char in value) and all(
            (ord(char) > 127 and not char.isspace()) or char in "0123456789#*" for char in value
        ):
            return value
        raise ValueError("Choose an icon from a supported provider or an emoji.")


class WebsiteLookupSettingUpdate(ContractModel):
    enabled: bool = Field(strict=True)


class WebsiteLookupApply(ContractModel):
    lookup_id: str = Field(min_length=1, max_length=100)
    expected_updated_at: datetime
    use_category: bool = Field(default=False, strict=True)
    use_icon: bool = Field(default=False, strict=True)

    @model_validator(mode="after")
    def require_selection(self) -> WebsiteLookupApply:
        if not self.use_category and not self.use_icon:
            raise ValueError("Select a suggestion to apply.")
        return self


class SourcePayeeSuggestionConfirm(ContractModel):
    source_as_of: str = Field(min_length=1, max_length=100)
    reviewed_at: str | None = Field(default=None, max_length=100)
    source_updated_at: datetime
    basis: Literal["linked_account", "name_only"]
    document_decision: Literal["documents_expected", "no_documents_expected"] | None = None


class SourcePayeeSuggestionDismiss(ContractModel):
    basis: Literal["linked_account", "name_only"]


class PaperlessCorrespondentFields(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(min_length=1, max_length=500, pattern=r".*\S.*")
    match: str = Field(max_length=255)
    matching_algorithm: StrictInt = Field(ge=0, le=6)
    is_insensitive: StrictBool


class PaperlessCorrespondentUpdate(PaperlessCorrespondentFields):
    expected_revision: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]+$")


class PaperlessCorrespondentSettings(PaperlessCorrespondentFields):
    revision: str
    writes_enabled: bool


class DocumentSource(ContractModel):
    correspondent_id: int = Field(gt=0)
    current_name: str = Field(min_length=1, max_length=500)
    review_state: SourceReviewState
    disposition: SourceDisposition | None = None
    lifecycle: SourceLifecycle = "active"
    reopen_reasons: list[ReopenReason] = Field(default_factory=list)
    waiting_revisit_date: date | None = None
    aliases: list[str] = Field(default_factory=list)
    category: str | None = None
    category_tag_id: int | None = None
    website_url: str | None = None
    icon: str | None = None
    waiting_monitoring_enabled: bool = False
    notes: str | None = None
    last_evidence_at: datetime | None = None
    last_reviewed_at: datetime | None = None
    orphaned_at: datetime | None = None
    created_at: datetime
    updated_at: datetime


class SourceReopenRequest(ContractModel):
    reason: ReopenReason
    evidence_at: datetime | None = None
    detail: str | None = Field(default=None, max_length=500)
    clear_no_series_expected: bool = False
    clear_historical_only: bool = False

    @model_validator(mode="after")
    def validate_clear_decision(self) -> SourceReopenRequest:
        if self.clear_no_series_expected and self.clear_historical_only:
            raise ValueError("only one correspondent decision can be cleared")
        if (
            self.clear_no_series_expected or self.clear_historical_only
        ) and self.reason != "manual":
            raise ValueError("clearing a correspondent decision requires a manual review decision")
        return self


class DocumentSeriesCreate(ContractModel):
    source_correspondent_id: int = Field(gt=0)
    name: str = Field(min_length=1, max_length=200)
    kind: DocumentKind
    discriminator: str | None = Field(default=None, max_length=200)
    document_ids: list[int] = Field(default_factory=list, max_length=5000)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        if any(item <= 0 for item in value):
            raise ValueError("Paperless document IDs must be positive")
        return sorted(set(value))


class DocumentSeriesUpdate(ContractModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    kind: DocumentKind | None = None
    discriminator: str | None = Field(default=None, max_length=200)
    icon: str | None = Field(default=None, min_length=1, max_length=120)
    document_ids: list[int] | None = Field(default=None, max_length=5000)
    paid_from_account_id: str | None = Field(default=None, min_length=1, max_length=200)
    expected_payment_mode: Literal["autopay", "manual", "not_applicable"] | None = None
    tyrion_payee_ref: str | None = Field(default=None, min_length=1, max_length=200)
    # Derived by the API from the reviewed TYRION payee projection.
    tyrion_payee_name: str | None = Field(default=None, max_length=200)
    monarch_category_id: str | None = Field(default=None, min_length=1, max_length=200)
    monarch_category_name: str | None = Field(default=None, max_length=200)

    _validate_icon = field_validator("icon")(SourceMetadataUpdate.validate_icon.__func__)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int] | None) -> list[int] | None:
        return None if value is None else DocumentSeriesCreate.normalize_document_ids(value)


class TitleAdditionOutcome(ContractModel):
    renamed: int = Field(ge=0)
    review_needed: int = Field(ge=0)
    message: str


class DocumentSeries(ContractModel):
    id: str
    source_correspondent_id: int
    name: str
    kind: DocumentKind
    discriminator: str | None = None
    icon: str | None = None
    paid_from_account_id: str | None = None
    expected_payment_mode: Literal["autopay", "manual", "not_applicable"] | None = None
    tyrion_payee_ref: str | None = None
    tyrion_payee_name: str | None = None
    monarch_category_id: str | None = None
    monarch_category_name: str | None = None
    schedule: DocumentExpectationPolicy | None = None
    schedule_updated_at: datetime | None = None
    schedule_review_required: bool = False
    migration_review_required: bool = False
    document_ids: list[int] = Field(default_factory=list)
    overlapping_document_ids: list[int] = Field(default_factory=list)
    membership_revision: int = Field(ge=1)
    created_at: datetime
    updated_at: datetime
    title_addition: TitleAdditionOutcome | None = None


class SeriesLegacyPeriod(ContractModel):
    period_key: str
    document_date: date | None = None


class SeriesAssignmentMatch(ContractModel):
    period_key: str
    occurrence_id: str | None = None
    document_date: date | None = None
    schedule_status: ExpectationStatus
    is_primary: bool
    provenance: str | None = None
    review_required: bool


class SeriesAssignmentPending(ContractModel):
    period_key: str
    occurrence_id: str
    document_date: date | None = None
    schedule_status: ExpectationStatus


class SeriesDocumentAssignment(ContractModel):
    document_id: int
    is_member: bool
    legacy_period: SeriesLegacyPeriod | None = None
    confirmed: list[SeriesAssignmentMatch]
    candidates: list[SeriesAssignmentMatch]
    pending: list[SeriesAssignmentPending]
    dismissed_period_suggestions: list[str] = Field(default_factory=list)


class SeriesAssignmentGroup(ContractModel):
    series_id: str
    assignments: list[SeriesDocumentAssignment]


class SeriesCorrection(ContractModel):
    operation: Literal["remove", "move", "split", "merge"]
    document_ids: list[int] = Field(min_length=1, max_length=5000)
    target_series_id: str | None = None
    new_series_name: str | None = Field(default=None, min_length=1, max_length=200)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        return DocumentSeriesCreate.normalize_document_ids(value)


class SeriesMatchResolution(ContractModel):
    document_id: int = Field(gt=0)
    action: Literal["unmatch", "move"]
    expectation_id: str | None = None
    period_key: str | None = None


class SeriesCorrectionResolution(ContractModel):
    document_id: int = Field(gt=0)
    action: Literal["unmatch", "move"]
    series_id: str | None = None
    period_key: str | None = None


class SeriesCorrectionApply(ContractModel):
    correction: SeriesCorrection
    preview: dict
    resolutions: list[SeriesCorrectionResolution] = Field(default_factory=list, max_length=50000)


class SeriesPolicyOperation(ContractModel):
    series_id: str
    document_id: int = Field(gt=0)
    expected: DocumentMetadataSnapshot
    patch: PaperlessDocumentPatch


class SeriesPolicyFinding(ContractModel):
    preview_id: str
    operation: SeriesPolicyOperation
    proposed: DocumentMetadataSnapshot
    violations: list[PolicyViolationCode]
    unresolved_violations: list[PolicyViolationCode] = Field(default_factory=list)
    missing_title_fields: list[str] = Field(default_factory=list)


class SeriesPolicyPreview(ContractModel):
    series_id: str
    correspondent_id: int = Field(gt=0)
    matched_document_count: int = Field(ge=0)
    compliant_document_count: int = Field(ge=0)
    findings: list[SeriesPolicyFinding] = Field(default_factory=list)


class SeriesSelectedPolicyOperation(ContractModel):
    preview_id: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$")
    operation: SeriesPolicyOperation


class SeriesPolicyApply(ContractModel):
    actor: str = Field(default="user", min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)
    operations: list[SeriesSelectedPolicyOperation] = Field(min_length=1, max_length=100)


class SeriesPolicyUndo(ContractModel):
    actor: str = Field(default="user", min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)
    preview_id: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$")
    operation: SeriesPolicyOperation


class SeriesPolicyApplyResponse(ContractModel):
    series_id: str
    results: list[PolicyOperationResult]


class SeriesMemberPeriod(ContractModel):
    document_date: date
    period_key: str = Field(min_length=1, max_length=100)
    replace_existing: bool = False


class CoveragePeriodConfirmation(ContractModel):
    document_id: int = Field(gt=0)
    primary_document_id: int = Field(gt=0)
    expected_primary_document_id: int | None = Field(default=None, gt=0)
    expected_period_document_ids: list[int] = Field(max_length=5000)
    move_from_period_key: str | None = Field(default=None, min_length=1, max_length=100)
    reviewed_recognitions: dict[int, RecognitionReview]
    acknowledged_conflicts: dict[int, list[RecognitionConflict]] = Field(default_factory=dict)


class SeriesAnalysisDismiss(ContractModel):
    document_ids: list[int] = Field(min_length=1, max_length=500)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        if any(item <= 0 for item in value):
            raise ValueError("Paperless document IDs must be positive")
        return sorted(set(value))


class SeriesSuggestionDismiss(ContractModel):
    fingerprint: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$")


class SourceSeriesAnalysisRequest(ContractModel):
    signal_id: str | None = Field(default=None, min_length=1, max_length=200)
    scope: Literal["full", "selected", "recent"] = "full"
    document_ids: list[int] | None = Field(default=None, min_length=1, max_length=5000)
    recent_limit: int | None = Field(default=None, strict=True, ge=1, le=5000)

    @field_validator("document_ids", mode="before")
    @classmethod
    def validate_selected_ids(cls, value: object) -> object:
        if value is not None and (
            not isinstance(value, list) or any(type(item) is not int or item <= 0 for item in value)
        ):
            raise ValueError("document_ids must contain positive integer Paperless IDs")
        return value

    @model_validator(mode="after")
    def validate_scope(self) -> SourceSeriesAnalysisRequest:
        if self.scope == "selected":
            if self.document_ids is None or self.recent_limit is not None:
                raise ValueError("selected scope requires document_ids and no recent_limit")
            self.document_ids = sorted(set(self.document_ids))
        elif self.scope == "recent":
            if self.recent_limit is None or self.document_ids is not None:
                raise ValueError("recent scope requires recent_limit and no document_ids")
        elif self.document_ids is not None or self.recent_limit is not None:
            raise ValueError("full scope does not accept document_ids or recent_limit")
        return self


class SourceSeriesAIRequest(ContractModel):
    document_ids: list[int] = Field(min_length=1, max_length=20)
    consent_to_send: Literal[True]

    @field_validator("document_ids")
    @classmethod
    def validate_document_ids(cls, value: list[int]) -> list[int]:
        if any(item <= 0 for item in value) or len(set(value)) != len(value):
            raise ValueError("document IDs must be positive and unique")
        return value


class SourceSeriesAIEvidence(ContractModel):
    document_ids: list[int] = Field(min_length=1, max_length=20)
    observation: str = Field(min_length=1, max_length=500)


class SourceSeriesAIGroup(ContractModel):
    name: str = Field(min_length=1, max_length=200)
    kind: DocumentKind
    document_ids: list[int] = Field(min_length=1, max_length=20)
    evidence: list[SourceSeriesAIEvidence] = Field(min_length=1, max_length=10)
    uncertainty: str = Field(min_length=1, max_length=500)


class SourceSeriesAIResult(ContractModel):
    groups: list[SourceSeriesAIGroup] = Field(max_length=20)
    unassigned_document_ids: list[int] = Field(max_length=20)
    truncated_document_ids: list[int] = Field(max_length=20)
    review_required: Literal[True] = True


class SourceCandidateDismissRequest(SourceSeriesAnalysisRequest):
    suggestion_key: str = Field(min_length=1, max_length=200)


class SourceCandidateDismissal(ContractModel):
    suggestion_key: str
    document_ids: list[int]
    kind: str
    series_discriminator: str
    created_at: str


class SourceDocumentExclusionRequest(ContractModel):
    document_ids: list[int] = Field(min_length=1, max_length=500)

    @field_validator("document_ids", mode="before")
    @classmethod
    def validate_document_ids(cls, value: object) -> object:
        return SourceSeriesAnalysisRequest.validate_selected_ids(value)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        return sorted(set(value))


class SourceDocumentExclusionCreateRequest(SourceDocumentExclusionRequest):
    create_rule: bool = False

    @model_validator(mode="after")
    def validate_rule_selection(self):
        if self.create_rule and len(self.document_ids) != 1:
            raise ValueError("A reusable rule requires exactly one example document.")
        return self


class SourceDocumentExclusionRestoreRequest(SourceDocumentExclusionRequest):
    origin: Literal["source", "legacy"]


class SourceDocumentExclusion(ContractModel):
    document_id: int
    origin: Literal["source", "legacy"]
    updated_at: str


class SourceSeriesAnalysisDocument(ContractModel):
    id: int = Field(gt=0)
    title: str
    created: date
    document_type: str | None = None
    tags: list[str] = Field(default_factory=list)
    account_identifier_display: str | None = None
    account_identifier_source: Literal["stored", "extracted", "extraction_failed"] | None = None
    document_amount: str | None = None
    document_currency: str | None = None


class SeriesMembersAdd(ContractModel):
    document_ids: list[int] = Field(min_length=1, max_length=5000)

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        return DocumentSeriesCreate.normalize_document_ids(value)


class SourceSeriesAnalysisResult(CorrespondentAnalysisResult):
    signal_id: str | None = None
    signal_label: str | None = None
    scope: Literal["full", "selected", "recent"] = "full"
    low_evidence_document_count: int = Field(default=0, ge=0)
    documents: list[SourceSeriesAnalysisDocument] = Field(default_factory=list)
    scope_document_ids: list[int] = Field(
        default_factory=lambda data: [document.id for document in data["documents"]]
    )
    recent_limit: int | None = None


class SeriesAcquisition(ContractModel):
    channel: AcquisitionChannel
    delivery_mode: DeliveryMode
    instructions: str | None = Field(default=None, max_length=2000)
    portal_url: str | None = Field(default=None, max_length=2048)

    @field_validator("portal_url")
    @classmethod
    def validate_portal_url(cls, value: str | None) -> str | None:
        return AcquisitionSourceBase.validate_safe_portal_url(value)


class DocumentExpectationPolicy(ContractModel):
    expectation_mode: ExpectationMode
    status: ExpectationStatus = "suggested"
    document_type_id: int | None = Field(default=None, gt=0)
    cadence: Cadence | None = None
    covered_period_convention: Literal["start_date", "end_date", "ask_me"] | None = None
    importance: ExpectationImportance = "routine"
    monitoring_mode: MonitoringMode = "none"
    calendar_rule: CalendarRule | None = None
    availability_window: AvailabilityWindow | None = None
    grace_period_days: int = Field(default=0, ge=0, le=365)
    escalation_policy: EscalationPolicy = Field(default_factory=EscalationPolicy)
    fulfillment_rule: FulfillmentRule = Field(default_factory=FulfillmentRule)
    evidence: ExpectationEvidence
    title_convention: TitleConvention | None = None
    metadata_policy: MetadataPolicy = Field(default_factory=MetadataPolicy)
    acquisition: SeriesAcquisition | None = None
    acquisition_source_id: str | None = None
    acquisition_notes: str | None = Field(default=None, max_length=4000)

    @model_validator(mode="after")
    def validate_policy(self) -> DocumentExpectationPolicy:
        if (
            self.cadence
            and self.cadence.frequency == "annual"
            and self.cadence.annual_period_timing == "start"
        ):
            if self.cadence.anchor is None or self.calendar_rule is not None:
                raise ValueError(
                    "annual periods starting in the expected month require an anchored schedule without a calendar rule"
                )
        if self.expectation_mode in {"irregular", "not_expected"}:
            if self.monitoring_mode != "none":
                raise ValueError(f"{self.expectation_mode} expectations cannot enable monitoring")
            if self.cadence is not None:
                raise ValueError(f"{self.expectation_mode} expectations cannot define cadence")
        if self.expectation_mode in {"recurring", "periodic"}:
            if self.status == "confirmed" and self.cadence is None:
                raise ValueError("confirmed recurring or periodic expectations require cadence")
        if self.expectation_mode == "one_off":
            if self.monitoring_mode not in {"none", "deadline"}:
                raise ValueError("one_off expectations use deadline monitoring")
            if self.status == "confirmed" and (
                self.calendar_rule is None or self.calendar_rule.rule_type != "one_off"
            ):
                raise ValueError("confirmed one_off expectations require a one_off calendar rule")
        elif self.calendar_rule is not None and self.calendar_rule.rule_type == "one_off":
            raise ValueError("only one_off expectations can use a one_off calendar rule")
        if self.monitoring_mode == "deadline" and self.calendar_rule is None:
            raise ValueError("deadline monitoring requires a calendar rule")
        return self


class DocumentExpectationCreate(DocumentExpectationPolicy):
    source_correspondent_id: int = Field(gt=0)
    series_id: str | None = Field(default=None, min_length=1, max_length=64)
    kind: DocumentKind

    @model_validator(mode="after")
    def validate_series_matching(self) -> DocumentExpectationCreate:
        if self.series_id is None and self.fulfillment_rule.match_series:
            raise ValueError(
                "expectations without a reviewed series cannot require series matching"
            )
        return self


class DocumentExpectationUpdate(ContractModel):
    expectation_mode: ExpectationMode | None = None
    status: ExpectationStatus | None = None
    cadence: Cadence | None = None
    covered_period_convention: Literal["start_date", "end_date", "ask_me"] | None = None
    importance: ExpectationImportance | None = None
    monitoring_mode: MonitoringMode | None = None
    calendar_rule: CalendarRule | None = None
    availability_window: AvailabilityWindow | None = None
    grace_period_days: int | None = Field(default=None, ge=0, le=365)
    escalation_policy: EscalationPolicy | None = None
    fulfillment_rule: FulfillmentRule | None = None
    evidence: ExpectationEvidence | None = None
    title_convention: TitleConvention | None = None
    metadata_policy: MetadataPolicy | None = None
    acquisition: SeriesAcquisition | None = None
    acquisition_source_id: str | None = None
    acquisition_notes: str | None = Field(default=None, max_length=4000)


class GuardedScheduleUpdate(ContractModel):
    expected_updated_at: datetime
    update: DocumentExpectationUpdate
    annual_reset_revision: str | None = Field(default=None, pattern=r"^[a-f0-9]{64}$")


class SeriesDeletionRequest(ContractModel):
    revision: str = Field(pattern=r"^[a-f0-9]{64}$")


class DocumentExpectation(DocumentExpectationCreate):
    id: str
    name: str
    created_at: datetime
    updated_at: datetime
    schedule_review_required: bool = False


def requires_schedule_review(
    cadence: Cadence | None,
    calendar_rule: CalendarRule | None,
) -> bool:
    if calendar_rule:
        if calendar_rule.rule_type in {"annual_month", "tax_year"}:
            return False
        if calendar_rule.rule_type in {"one_off", "quarter"}:
            return calendar_rule.rule_type == "quarter"
    return bool(
        cadence
        and cadence.frequency in {"quarterly", "semi_annual", "annual"}
        and cadence.anchor is None
    )


class GuidedSeriesSetup(ContractModel):
    request_id: str = Field(min_length=1, max_length=128)
    series: DocumentSeriesCreate
    expectation: DocumentExpectationPolicy | None = None
    disposition: Literal["expectations_configured"] | None = None
    signal_id: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def validate_supported_monitoring(self) -> GuidedSeriesSetup:
        policy = self.expectation
        if policy and policy.monitoring_mode != "none" and policy.cadence:
            if policy.cadence.grace_period_days and policy.grace_period_days:
                raise ValueError("guided monitoring requires grace in only one policy field")
        return self


class GuidedSeriesSetupResult(ContractModel):
    series: DocumentSeries
    expectation: DocumentExpectation | None = None


class SeriesSetupRequest(ContractModel):
    request_id: str = Field(min_length=1, max_length=128)
    series: DocumentSeriesCreate
    schedule: DocumentExpectationPolicy | None = None
    # Older correspondent-analysis recovery records sent this null-only field.
    expectation: None = None
    disposition: Literal["expectations_configured"] | None = None
    signal_id: str | None = Field(default=None, min_length=1)

    @model_validator(mode="after")
    def validate_supported_monitoring(self) -> SeriesSetupRequest:
        GuidedSeriesSetup(
            request_id=self.request_id,
            series=self.series,
            expectation=self.schedule,
            disposition=self.disposition,
            signal_id=self.signal_id,
        )
        return self


class SeriesSetupResult(ContractModel):
    series: DocumentSeries


class ExternalSignalRelationshipUpdate(ContractModel):
    source_correspondent_id: int | None = Field(default=None, gt=0)
    series_ids: list[str] = Field(default_factory=list, max_length=100)
    resolution: ExternalResolution
    safe_label: str | None = Field(default=None, max_length=200)
    revisit_date: date | None = None

    @model_validator(mode="after")
    def validate_relationship(self) -> ExternalSignalRelationshipUpdate:
        self.series_ids = list(dict.fromkeys(self.series_ids))
        if self.series_ids and self.source_correspondent_id is None:
            raise ValueError("series links require a source link")
        if self.resolution == "linked" and self.source_correspondent_id is None:
            raise ValueError("linked relationships require a source")
        if self.resolution in {"not_expected", "unresolved"} and (self.series_ids):
            raise ValueError(f"{self.resolution} relationships cannot link series")
        if self.resolution == "deferred" and self.revisit_date is None:
            raise ValueError("deferred relationships require revisit_date")
        return self


class ExternalSignalRelationship(ExternalSignalRelationshipUpdate):
    signal_id: str
    updated_at: datetime


class ExternalSignalQueueItem(ContractModel):
    id: str
    kind: Literal["accountStatementCandidate", "recurringDocumentCandidate"]
    active: bool
    display_hint: str
    confidence: float = Field(ge=0, le=1)
    basis: list[str]
    source_as_of: datetime
    account_name: str | None = None
    institution_name: str | None = None
    account_type: str | None = None
    account_last_four: str | None = None
    relationship: ExternalSignalRelationship | None = None


class SeriesCoverageOccurrence(ContractModel):
    id: str
    series_id: str
    source_correspondent_id: int
    source_name: str
    series_name: str
    kind: DocumentKind
    period_key: str
    due_start: date
    due_end: date
    importance: ExpectationImportance
    grace_period_days: int = Field(ge=0)
    grace_extended_until: date | None = None
    state: CoverageState
    fulfilled_document_id: int | None = None
    fulfilled_at: datetime | None = None
    pending_document_id: int | None = None
    confirmed_by_user: bool = False
    confirmation_review_required: bool = False
    evaluated_at: datetime
    schedule_review_required: bool = False


class CoverageOccurrence(SeriesCoverageOccurrence):
    expectation_id: str = Field(exclude=True)


class SeriesCoveragePeriodReview(SeriesCoverageOccurrence):
    period_document_ids: list[int]


class CoveragePeriodReview(SeriesCoveragePeriodReview):
    pass


class CoverageEvaluationRequest(ContractModel):
    as_of: date
    horizon_start: date | None = None


class CoverageGraceExtension(ContractModel):
    extend_until: date


class RecognitionConflict(ContractModel):
    code: Literal["required_tags", "document_type"]
    expected: int | list[int]
    actual: int | list[int] | None


class RecognitionReview(ContractModel):
    conflicts: list[RecognitionConflict] = Field(default_factory=list)
    unverified: list[str] = Field(default_factory=list)
    evidence: dict[str, Any] = Field(default_factory=dict)


class CoveragePendingMatch(ContractModel):
    document_id: int = Field(gt=0)
    document_date: date | None
    recognition: RecognitionReview
    updated_at: datetime


class CoverageHumanConfirmation(ContractModel):
    document_id: int
    covered_start: date | None
    covered_end: date | None
    evidence: dict[str, Any]
    review_required: bool
    updated_at: datetime


class CoverageNearMatch(ContractModel):
    document_id: int = Field(gt=0)
    title: str
    document_date: date | None = None
    correspondent_id: int | None = None
    document_type: str | None = None
    already_assigned: bool = False


class CoverageOccurrenceDetail(ContractModel):
    occurrence: CoverageOccurrence
    expectation: DocumentExpectation
    series: DocumentSeries | None = None
    recent_document_ids: list[int] = Field(default_factory=list)
    pending_match: CoveragePendingMatch | None = None
    human_confirmation: CoverageHumanConfirmation | None = None


class SeriesCoverageOccurrenceDetail(ContractModel):
    occurrence: SeriesCoverageOccurrence
    series: DocumentSeries
    recent_document_ids: list[int] = Field(default_factory=list)
    pending_match: CoveragePendingMatch | None = None
    human_confirmation: CoverageHumanConfirmation | None = None


class CoverageReassignment(ContractModel):
    document_id: int = Field(gt=0)
    document_date: date | None = None
    replace_existing: bool = False
    acknowledged_conflicts: list[RecognitionConflict] = Field(default_factory=list)
    reviewed_recognition: RecognitionReview | None = None
    confirm_by_user: bool = False
    covered_start: date | None = None
    covered_end: date | None = None

    @model_validator(mode="after")
    def validate_covered_dates(self):
        if self.covered_start and self.covered_end and self.covered_start > self.covered_end:
            raise ValueError("covered start must not be after covered end")
        if not self.confirm_by_user and (self.covered_start or self.covered_end):
            raise ValueError("covered dates require explicit human confirmation")
        if self.confirm_by_user and self.reviewed_recognition is None:
            raise ValueError("human confirmation requires a recognition review")
        return self
