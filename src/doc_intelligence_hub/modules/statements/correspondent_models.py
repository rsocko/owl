from __future__ import annotations

import hashlib
import re
from datetime import date, datetime
from typing import Annotated, Any, Literal
from urllib.parse import urlsplit

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    SecretStr,
    StringConstraints,
    field_validator,
    model_serializer,
    model_validator,
)

ProfileReviewStatus = Literal["unreviewed", "reviewed", "ignored"]
ProfileLifecycleStatus = Literal["active", "orphaned", "retired"]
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
ExpectationMode = Literal["recurring", "periodic", "one_off", "irregular", "not_expected"]
ExpectationStatus = Literal["suggested", "confirmed", "dismissed", "retired"]
ExpectationImportance = Literal["routine", "important", "critical"]
MonitoringMode = Literal["none", "presence", "deadline"]
CalendarRuleType = Literal["annual_month", "quarter", "tax_year", "one_off"]
OneOffStatus = Literal["pending", "fulfilled", "overdue", "cancelled"]
CadenceFrequency = Literal[
    "monthly", "semi_monthly", "biweekly", "quarterly", "semi_annual", "annual"
]
EvidenceSource = Literal["paperless", "user", "legacy_override"]
ExternalSignalKind = Literal["accountStatementCandidate", "recurringDocumentCandidate"]
ExternalCandidateOutcome = Literal[
    "unreviewed", "mapped", "suggested", "ambiguous", "not_applicable"
]
SuggestedExpectationMode = Literal[
    "recurring", "periodic", "one_off", "irregular", "not_expected", "unknown"
]
AcquisitionChannel = Literal[
    "paperless_mail",
    "email_manual",
    "direct_api",
    "portal_manual",
    "snail_mail",
    "linked_storage",
    "unknown",
]
DeliveryMode = Literal["push", "pull", "physical"]
AutomationState = Literal["not_applicable", "candidate", "available", "configured", "blocked"]
BrowserFeasibility = Literal["not_assessed", "likely", "mfa_or_captcha", "unsupported"]

TITLE_FIELDS = frozenset(
    {
        "correspondent",
        "series",
        "kind",
        "document_type",
        "period",
        "document_date",
        "subject",
    }
)


class PolicyModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True, populate_by_name=True)


class DocumentExpectationSignalV1(PolicyModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    series_ref: str = Field(
        min_length=1,
        max_length=200,
        validation_alias="seriesRef",
        serialization_alias="seriesRef",
    )
    kind: ExternalSignalKind
    active: bool
    display_hint: str = Field(
        min_length=1,
        max_length=200,
        validation_alias="displayHint",
        serialization_alias="displayHint",
    )
    cadence: None
    next_expected_date: None = Field(
        validation_alias="nextExpectedDate",
        serialization_alias="nextExpectedDate",
    )
    confidence: float = Field(ge=0, le=1)
    basis: list[str] = Field(min_length=1, max_length=20)
    account_name: str | None = Field(
        default=None,
        min_length=1,
        max_length=120,
        validation_alias="accountName",
        serialization_alias="accountName",
    )
    institution_name: str | None = Field(
        default=None,
        min_length=1,
        max_length=120,
        validation_alias="institutionName",
        serialization_alias="institutionName",
    )
    account_type: (
        Literal["checking", "savings", "credit", "cash", "loan", "investment", "other"] | None
    ) = Field(
        default=None,
        validation_alias="accountType",
        serialization_alias="accountType",
    )
    account_last_four: str | None = Field(
        default=None,
        pattern=r"^[0-9]{4}$",
        validation_alias="accountLastFour",
        serialization_alias="accountLastFour",
    )

    @field_validator("basis")
    @classmethod
    def normalize_basis(cls, value: list[str]) -> list[str]:
        normalized = []
        for reason in value:
            if not reason or len(reason) > 64 or not reason.replace("_", "").isalnum():
                raise ValueError("Signal basis values must be short alphanumeric identifiers")
            normalized.append(reason.lower())
        return sorted(set(normalized))

    @model_validator(mode="after")
    def validate_account_details(self) -> DocumentExpectationSignalV1:
        if self.kind == "recurringDocumentCandidate" and any(
            value is not None
            for value in (
                self.account_name,
                self.institution_name,
                self.account_type,
                self.account_last_four,
            )
        ):
            raise ValueError("Recurring document candidates cannot include account details")
        return self


class DocumentExpectationSignalsV1(PolicyModel):
    model_config = ConfigDict(
        extra="forbid",
        str_strip_whitespace=True,
        validate_by_alias=True,
        validate_by_name=False,
    )

    contract_version: Literal["1"] = Field(
        validation_alias="contractVersion",
        serialization_alias="contractVersion",
    )
    connector_ref: str = Field(
        min_length=1,
        max_length=200,
        validation_alias="connectorRef",
        serialization_alias="connectorRef",
    )
    source_generation: str = Field(
        min_length=1,
        max_length=200,
        validation_alias="sourceGeneration",
        serialization_alias="sourceGeneration",
    )
    source_as_of: datetime = Field(
        validation_alias="sourceAsOf",
        serialization_alias="sourceAsOf",
    )
    completeness: Literal["complete", "partial"]
    signals: list[DocumentExpectationSignalV1] = Field(max_length=6000)

    @model_validator(mode="after")
    def validate_unique_series_refs(self) -> DocumentExpectationSignalsV1:
        refs = [signal.series_ref for signal in self.signals]
        if len(refs) != len(set(refs)):
            raise ValueError("signals must contain unique seriesRef values")
        return self


class ExternalCandidateSnapshotResult(PolicyModel):
    source_generation: str
    idempotent: bool
    active_candidates: int = Field(ge=0)
    deactivated_candidates: int = Field(ge=0)


class ExternalCandidatePollRequest(PolicyModel):
    source_generation: str = Field(min_length=1, max_length=200)


class ExternalSignalSyncRequest(PolicyModel):
    source_generation: str = Field(min_length=1, max_length=200)


class ExternalSignalConnectionUpdate(PolicyModel):
    base_url: str = Field(min_length=1, max_length=2000)
    api_token: SecretStr | None = None
    clear_api_token: bool = False
    verify_ssl: bool = True
    timeout_seconds: int = Field(default=30, ge=1, le=300)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str) -> str:
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.netloc
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("base_url must be an absolute HTTP(S) URL without credentials")
        return value.rstrip("/")

    @model_validator(mode="after")
    def validate_token_change(self) -> ExternalSignalConnectionUpdate:
        if self.api_token is not None and self.clear_api_token:
            raise ValueError("api_token and clear_api_token cannot both be set")
        parsed = urlsplit(self.base_url)
        loopback = parsed.hostname in {"localhost", "127.0.0.1", "::1"}
        if self.api_token is not None and parsed.scheme != "https" and not loopback:
            raise ValueError("API tokens require HTTPS except for loopback development URLs")
        return self


class ExternalSignalConnection(PolicyModel):
    configured: bool
    source: Literal["saved", "configuration"] | None = None
    base_url: str | None = None
    token_configured: bool = False
    verify_ssl: bool = True
    timeout_seconds: int = 30
    last_source_generation: str | None = None
    last_source_as_of: datetime | None = None
    last_synced_at: datetime | None = None
    last_tested_at: datetime | None = None
    last_test_status: Literal["connected", "unverified", "failed"] | None = None


class ExternalSignalConnectionTest(PolicyModel):
    status: Literal["connected", "unverified"]
    message: str
    checked_at: datetime
    monarch_status: Literal[
        "authenticated", "authentication_required", "expired", "degraded", "unknown"
    ]
    monarch_message: str
    monarch_mode: Literal["live", "demo"] | None = None


class ExternalDocumentCandidate(PolicyModel):
    id: str
    kind: ExternalSignalKind
    active: bool
    display_hint: str
    cadence: CadenceFrequency | None = None
    next_expected_date: date | None = None
    confidence: float = Field(ge=0, le=1)
    basis: list[str]
    account_name: str | None = None
    institution_name: str | None = None
    account_type: (
        Literal["checking", "savings", "credit", "cash", "loan", "investment", "other"] | None
    ) = None
    account_last_four: str | None = Field(default=None, pattern=r"^[0-9]{4}$")
    source_as_of: str
    outcome: ExternalCandidateOutcome = "unreviewed"
    expectation_id: str | None = None
    expectation_ids: list[str] = Field(default_factory=list)
    identifier_match_expectation_ids: list[str] = Field(default_factory=list)
    correspondent_id: int | None = Field(default=None, gt=0)
    likely_multiple_statement_series: bool = False
    recurrence_evidence: Literal["high", "none"] = "none"
    review_finding: str | None = None
    reviewed_at: str | None = None


def paperless_deployment_identity(base_url: str) -> str:
    """Return a stable, non-reversible identity for one Paperless deployment."""
    parsed = urlsplit(base_url)
    if parsed.scheme not in {"http", "https"} or not parsed.hostname:
        raise ValueError("Paperless deployment URL must be an absolute HTTP(S) URL")
    port = f":{parsed.port}" if parsed.port is not None else ""
    path = parsed.path.rstrip("/")
    canonical = f"{parsed.scheme.lower()}://{parsed.hostname.lower()}{port}{path}"
    digest = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    return f"paperless:{digest[:24]}"


class TitleTagBinding(PolicyModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")
    parent: str = Field(min_length=1, max_length=128)
    mode: Literal["leaf", "full_path"] = "leaf"
    multiple: Literal["ask", "join"] = "ask"
    separator: Annotated[str, StringConstraints(strip_whitespace=False, max_length=32)] = " & "

    @model_serializer(mode="wrap")
    def serialize_binding(self, handler: Any) -> dict[str, Any]:
        value = handler(self)
        if "multiple" not in self.model_fields_set:
            value.pop("multiple", None)
        if "separator" not in self.model_fields_set:
            value.pop("separator", None)
        return value


class TitleSubjectBinding(PolicyModel):
    tag_ids: list[int] = Field(min_length=1, max_length=100)
    multiple: Literal["ask", "join"] = "ask"
    separator: Annotated[str, StringConstraints(strip_whitespace=False, max_length=32)] = " & "

    @field_validator("tag_ids")
    @classmethod
    def valid_tag_ids(cls, value: list[int]) -> list[int]:
        if any(tag_id <= 0 for tag_id in value):
            raise ValueError("Subject tag IDs must be positive")
        return sorted(set(value))


class TitleCustomFieldBinding(PolicyModel):
    name: str = Field(pattern=r"^[a-z][a-z0-9_]{0,31}$")
    field_id: int = Field(gt=0)


TITLE_VALUE_UNAVAILABLE = object()


def title_parts(template: str) -> list[tuple[str, str | None]]:
    parts: list[tuple[str, str | None]] = []
    literal = ""
    index = 0
    while index < len(template):
        char = template[index]
        if char in "{}" and template[index : index + 2] == char * 2:
            literal += char
            index += 2
        elif char == "{":
            end = template.find("}", index + 1)
            if end < 0 or "{" in template[index + 1 : end]:
                raise ValueError("Unmatched title placeholder braces")
            parts.append((literal, template[index + 1 : end]))
            literal = ""
            index = end + 1
        elif char == "}":
            raise ValueError("Unmatched title placeholder braces")
        else:
            literal += char
            index += 1
    parts.append((literal, None))
    return parts


def title_fields(template: str) -> list[tuple[str, str | None]]:
    fields = []
    for _, field in title_parts(template):
        if field is not None:
            name, separator, optional_format = field.partition("|")
            if separator and (optional_format.count("%s") != 1 or "|" in optional_format):
                raise ValueError("Optional title fields need exactly one %s value marker")
            fields.append((name, optional_format if separator else None))
    return fields


class TitleConvention(PolicyModel):
    template: str = Field(min_length=1, max_length=256)
    date_basis: Literal["period", "document_date"]
    example: str = Field(min_length=1, max_length=128)
    tag_bindings: list[TitleTagBinding] = Field(default_factory=list, max_length=4)
    custom_field_bindings: list[TitleCustomFieldBinding] = Field(
        default_factory=list, max_length=20
    )
    subject_binding: TitleSubjectBinding | None = None
    on_add: Literal["review", "automatic"] = "review"
    queue_enabled: bool = True

    @model_serializer(mode="wrap")
    def serialize_convention(self, handler: Any) -> dict[str, Any]:
        value = handler(self)
        if self.subject_binding is None:
            value.pop("subject_binding", None)
        return value

    @field_validator("template")
    @classmethod
    def validate_template(cls, value: str) -> str:
        fields: set[str] = set()
        try:
            for field_name, _ in title_fields(value):
                if field_name not in TITLE_FIELDS and not re.fullmatch(
                    r"(?:tag|custom)_[a-z][a-z0-9_]{0,31}", field_name
                ):
                    raise ValueError(f"Unsupported title field: {field_name}")
                fields.add(field_name)
        except ValueError:
            raise
        if not fields:
            raise ValueError("Title convention must contain at least one allowed field")
        return value

    @model_validator(mode="after")
    def validate_tag_bindings(self) -> TitleConvention:
        names = [binding.name for binding in self.tag_bindings]
        if len(set(names)) != len(names):
            raise ValueError("Tag placeholder names must be unique")
        used = {
            field_name.removeprefix("tag_")
            for field_name, _ in title_fields(self.template)
            if field_name.startswith("tag_")
        }
        missing = used - set(names)
        if missing:
            raise ValueError(f"Configure tag placeholders: {', '.join(sorted(missing))}")
        custom_names = [binding.name for binding in self.custom_field_bindings]
        if len(set(custom_names)) != len(custom_names):
            raise ValueError("Custom field placeholder names must be unique")
        used_custom = {
            field.removeprefix("custom_")
            for field, _ in title_fields(self.template)
            if field.startswith("custom_")
        }
        missing_custom = used_custom - set(custom_names)
        if missing_custom:
            raise ValueError(
                f"Configure custom field placeholders: {', '.join(sorted(missing_custom))}"
            )
        return self

    def missing_fields(self, values: dict[str, object]) -> list[str]:
        return sorted(
            {
                field
                for field, optional in title_fields(self.template)
                if values.get(field) is TITLE_VALUE_UNAVAILABLE
                or (optional is None and values.get(field) in (None, ""))
            }
        )

    def render(self, values: dict[str, object]) -> str:
        missing = self.missing_fields(values)
        if missing:
            raise ValueError(f"Missing required title fields: {', '.join(missing)}")
        parts = []
        for literal, field in title_parts(self.template):
            parts.append(literal)
            if field is None:
                continue
            name, separator, optional = field.partition("|")
            value = values.get(name)
            if value is None or value == "":
                continue
            text = value.isoformat() if isinstance(value, date) else str(value)
            parts.append(optional.replace("%s", text) if separator else text)
        rendered = "".join(parts)
        if not rendered.strip():
            raise ValueError("Rendered title cannot be empty")
        if len(rendered) > 128:
            raise ValueError("Rendered title exceeds Paperless's 128-character limit")
        return rendered


class MetadataPolicy(PolicyModel):
    all_of: list[int] = Field(default_factory=list)
    any_of: list[int] = Field(default_factory=list)
    none_of: list[int] = Field(default_factory=list)
    required_document_type_id: int | None = Field(default=None, gt=0)

    @field_validator("all_of", "any_of", "none_of")
    @classmethod
    def normalize_tag_ids(cls, value: list[int]) -> list[int]:
        if any(tag_id <= 0 for tag_id in value):
            raise ValueError("Paperless tag IDs must be positive")
        return sorted(set(value))

    @model_validator(mode="after")
    def validate_no_conflicts(self) -> MetadataPolicy:
        required = set(self.all_of) | set(self.any_of)
        conflicts = required & set(self.none_of)
        if conflicts:
            raise ValueError(f"Tag IDs cannot be both required and forbidden: {sorted(conflicts)}")
        return self

    def tags_satisfy(self, tag_ids: list[int]) -> bool:
        assigned = set(tag_ids)
        return (
            set(self.all_of) <= assigned
            and (not self.any_of or bool(set(self.any_of) & assigned))
            and not bool(set(self.none_of) & assigned)
        )


class ProfileDefaults(PolicyModel):
    title_convention: TitleConvention | None = None
    metadata_policy: MetadataPolicy | None = None


class ObservedSummary(PolicyModel):
    document_count: int = Field(default=0, ge=0)
    document_type_counts: dict[str, int] = Field(default_factory=dict)
    title_pattern_count: int = Field(default=0, ge=0)
    tag_family_counts: dict[str, int] = Field(default_factory=dict)
    candidate_series_count: int = Field(default=0, ge=0)
    excluded_document_count: int = Field(default=0, ge=0)


class CadenceAnchor(PolicyModel):
    version: Literal[1]
    month: int = Field(ge=1, le=12)


class Cadence(PolicyModel):
    frequency: CadenceFrequency
    annual_period_timing: Literal["after", "start"] = "after"
    expected_day: int | None = Field(default=None, ge=1, le=31)
    expected_days: list[int] | None = Field(default=None, min_length=2, max_length=2)
    availability_delay_days: int = Field(default=0, ge=0, le=365)
    grace_period_days: int = Field(default=5, ge=0, le=90)
    anchor: CadenceAnchor | None = None
    start_date: date | None = None
    end_date: date | None = None

    @model_validator(mode="after")
    def validate_cadence(self) -> Cadence:
        if self.frequency == "monthly" and self.anchor is not None:
            raise ValueError("monthly cadence does not use a schedule anchor")
        if self.frequency == "semi_monthly":
            if (
                self.expected_days is None
                or any(day < 1 or day > 31 for day in self.expected_days)
                or self.expected_days[0] == self.expected_days[1]
            ):
                raise ValueError("semi-monthly cadence requires two different expected days")
            if self.anchor is not None:
                raise ValueError("semi-monthly cadence does not use a month anchor")
        elif self.expected_days is not None:
            raise ValueError("expected_days are only valid for semi-monthly cadence")
        if self.frequency == "biweekly":
            if self.start_date is None:
                raise ValueError("biweekly cadence requires a first expected payday")
            if self.anchor is not None:
                raise ValueError("biweekly cadence does not use a month anchor")
        if self.frequency != "annual" and self.annual_period_timing == "start":
            raise ValueError("annual period timing requires an annual cadence")
        if self.start_date and self.end_date and self.start_date > self.end_date:
            raise ValueError("cadence start date must be on or before its end date")
        return self


class CalendarRule(PolicyModel):
    rule_type: CalendarRuleType
    expected_month: int | None = Field(default=None, ge=1, le=12)
    expected_quarter: int | None = Field(default=None, ge=1, le=4)
    tax_year_offset: int | None = Field(default=None, ge=-10, le=10)
    occurrence_id: str | None = Field(default=None, min_length=1, max_length=200)
    due_start: date | None = None
    due_end: date | None = None
    occurrence_status: OneOffStatus | None = None
    fulfilled_at: datetime | None = None

    @model_validator(mode="after")
    def validate_rule_shape(self) -> CalendarRule:
        fields_by_type = {
            "annual_month": {"expected_month"},
            "quarter": {"expected_quarter"},
            "tax_year": {"expected_month", "tax_year_offset"},
            "one_off": {"occurrence_id", "due_start", "due_end", "occurrence_status"},
        }
        values = {
            "expected_month": self.expected_month,
            "expected_quarter": self.expected_quarter,
            "tax_year_offset": self.tax_year_offset,
            "occurrence_id": self.occurrence_id,
            "due_start": self.due_start,
            "due_end": self.due_end,
            "occurrence_status": self.occurrence_status,
        }
        required = fields_by_type[self.rule_type]
        missing = sorted(field for field in required if values[field] is None)
        if missing:
            raise ValueError(f"{self.rule_type} calendar rules require {', '.join(missing)}")
        unexpected = sorted(
            field for field, value in values.items() if value is not None and field not in required
        )
        if unexpected:
            raise ValueError(
                f"{self.rule_type} calendar rules cannot define {', '.join(unexpected)}"
            )
        if self.due_start and self.due_end and self.due_start > self.due_end:
            raise ValueError("due_start must not be after due_end")
        if self.fulfilled_at is not None and self.occurrence_status != "fulfilled":
            raise ValueError("fulfilled_at requires a fulfilled one-off occurrence")
        if self.occurrence_status == "fulfilled" and self.fulfilled_at is None:
            raise ValueError("fulfilled one-off occurrences require fulfilled_at")
        return self


class AvailabilityWindow(PolicyModel):
    earliest_days: int = Field(default=0, ge=-365, le=365)
    latest_days: int = Field(default=0, ge=-365, le=365)

    @model_validator(mode="after")
    def validate_window(self) -> AvailabilityWindow:
        if self.earliest_days > self.latest_days:
            raise ValueError("earliest_days must not be after latest_days")
        return self


class EscalationPolicy(PolicyModel):
    reminder_days_before_due: list[int] = Field(default_factory=list, max_length=20)
    overdue_reminder_interval_days: int | None = Field(default=None, ge=1, le=365)
    max_overdue_reminders: int = Field(default=0, ge=0, le=100)

    @field_validator("reminder_days_before_due")
    @classmethod
    def normalize_reminders(cls, value: list[int]) -> list[int]:
        if any(day < 0 or day > 365 for day in value):
            raise ValueError("reminder days must be between 0 and 365")
        return sorted(set(value), reverse=True)

    @model_validator(mode="after")
    def validate_overdue_reminders(self) -> EscalationPolicy:
        if self.max_overdue_reminders and self.overdue_reminder_interval_days is None:
            raise ValueError("max_overdue_reminders requires overdue_reminder_interval_days")
        return self


class FulfillmentRule(PolicyModel):
    match_series: bool = True
    match_kind: bool = True
    match_calendar_period: bool = True
    required_tag_ids: list[int] = Field(default_factory=list, max_length=100)
    required_document_type_id: int | None = Field(default=None, gt=0)

    @field_validator("required_tag_ids")
    @classmethod
    def normalize_required_tag_ids(cls, value: list[int]) -> list[int]:
        if any(tag_id <= 0 for tag_id in value):
            raise ValueError("Paperless tag IDs must be positive")
        return sorted(set(value))


class ExpectationEvidence(PolicyModel):
    source: EvidenceSource
    reason_codes: list[str] = Field(default_factory=list, max_length=20)
    confidence: float | None = Field(default=None, ge=0, le=1)
    sample_size: int = Field(default=0, ge=0)
    observed_from: date | None = None
    observed_to: date | None = None

    @field_validator("reason_codes")
    @classmethod
    def normalize_reason_codes(cls, value: list[str]) -> list[str]:
        normalized = []
        for reason in value:
            if not reason or len(reason) > 64 or not reason.replace("_", "").isalnum():
                raise ValueError("Evidence reason codes must be short alphanumeric identifiers")
            normalized.append(reason.lower())
        return sorted(set(normalized))

    @model_validator(mode="after")
    def validate_observed_range(self) -> ExpectationEvidence:
        if self.observed_from and self.observed_to and self.observed_from > self.observed_to:
            raise ValueError("observed_from must not be after observed_to")
        return self


class AcquisitionSourceBase(PolicyModel):
    channel: AcquisitionChannel
    delivery_mode: DeliveryMode
    instructions: str | None = Field(default=None, max_length=2000)
    portal_url: str | None = Field(default=None, max_length=2048)
    automation_state: AutomationState = "not_applicable"
    connector_type: str | None = Field(default=None, max_length=100)
    connector_ref: str | None = Field(default=None, max_length=200)
    availability_delay_days: int | None = Field(default=None, ge=0, le=365)
    last_success_at: str | None = None
    browser_feasibility: BrowserFeasibility = "not_assessed"

    @field_validator("portal_url")
    @classmethod
    def validate_safe_portal_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.netloc
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError(
                "portal_url must be an absolute HTTP(S) URL without credentials, query, or fragment"
            )
        return value.rstrip("/")


class AcquisitionSourceCreate(AcquisitionSourceBase):
    pass


class AcquisitionSourceUpdate(PolicyModel):
    channel: AcquisitionChannel | None = None
    delivery_mode: DeliveryMode | None = None
    instructions: str | None = Field(default=None, max_length=2000)
    portal_url: str | None = Field(default=None, max_length=2048)
    automation_state: AutomationState | None = None
    connector_type: str | None = Field(default=None, max_length=100)
    connector_ref: str | None = Field(default=None, max_length=200)
    availability_delay_days: int | None = Field(default=None, ge=0, le=365)
    last_success_at: str | None = None
    browser_feasibility: BrowserFeasibility | None = None

    @field_validator("portal_url")
    @classmethod
    def validate_safe_portal_url(cls, value: str | None) -> str | None:
        return AcquisitionSourceBase.validate_safe_portal_url(value)


class AcquisitionSource(AcquisitionSourceBase):
    id: str
    created_at: str | None = None
    updated_at: str | None = None


class CorrespondentProfileUpdate(PolicyModel):
    review_status: ProfileReviewStatus | None = None
    lifecycle_status: Literal["retired"] | None = None
    aliases: list[str] | None = None
    notes: str | None = Field(default=None, max_length=4000)
    profile_defaults: ProfileDefaults | None = None
    observed_summary: ObservedSummary | None = None
    last_analyzed_at: str | None = None
    last_reviewed_at: str | None = None

    @field_validator("aliases")
    @classmethod
    def normalize_aliases(cls, value: list[str] | None) -> list[str] | None:
        if value is None:
            return None
        aliases = sorted({alias.strip() for alias in value if alias.strip()}, key=str.casefold)
        if len(aliases) > 50 or any(len(alias) > 200 for alias in aliases):
            raise ValueError("aliases may contain at most 50 names of 200 characters each")
        return aliases


class CorrespondentProfile(PolicyModel):
    correspondent_id: int = Field(gt=0)
    current_name: str = Field(min_length=1, max_length=500)
    review_status: ProfileReviewStatus = "unreviewed"
    lifecycle_status: ProfileLifecycleStatus = "active"
    aliases: list[str] = Field(default_factory=list)
    notes: str | None = None
    profile_defaults: ProfileDefaults = Field(default_factory=ProfileDefaults)
    observed_summary: ObservedSummary = Field(default_factory=ObservedSummary)
    last_analyzed_at: str | None = None
    last_reviewed_at: str | None = None
    orphaned_at: str | None = None
    relinked_from_correspondent_id: int | None = None
    created_at: str | None = None
    updated_at: str | None = None


class DocumentExpectationBase(PolicyModel):
    kind: DocumentKind
    document_type_id: int | None = Field(default=None, gt=0)
    statement_series_id: str | None = Field(default=None, min_length=1, max_length=200)
    document_ids: list[int] = Field(default_factory=list)
    series_discriminator: str | None = Field(default=None, max_length=200)
    expectation_mode: ExpectationMode
    status: ExpectationStatus = "suggested"
    cadence: Cadence | None = None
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
    acquisition_source_id: str | None = None

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int]) -> list[int]:
        if any(document_id <= 0 for document_id in value):
            raise ValueError("Paperless document IDs must be positive")
        return sorted(set(value))

    @model_validator(mode="after")
    def validate_policy_shape(self) -> DocumentExpectationBase:
        if (
            "monitoring_mode" not in self.model_fields_set
            and self.status == "confirmed"
            and self.expectation_mode in {"recurring", "periodic"}
        ):
            self.monitoring_mode = "presence"
        if (
            self.kind == "statement"
            and self.expectation_mode != "not_expected"
            and self.statement_series_id is None
        ):
            raise ValueError("Statement expectations must bind to a StatementSeries")
        if self.expectation_mode in {"one_off", "irregular", "not_expected"} and self.cadence:
            raise ValueError(f"{self.expectation_mode} expectations cannot define cadence")
        if self.status == "confirmed" and self.expectation_mode in {"recurring", "periodic"}:
            if self.cadence is None:
                raise ValueError("Confirmed recurring or periodic expectations require cadence")
        if (
            self.expectation_mode in {"irregular", "not_expected"}
            and self.monitoring_mode != "none"
        ):
            raise ValueError(f"{self.expectation_mode} expectations cannot enable monitoring")
        if self.expectation_mode == "one_off":
            if self.status == "confirmed" and (
                self.calendar_rule is None or self.calendar_rule.rule_type != "one_off"
            ):
                raise ValueError("One-off expectations require a one_off calendar rule")
            if self.monitoring_mode == "presence":
                raise ValueError("One-off expectations use deadline monitoring, not presence")
        elif self.calendar_rule and self.calendar_rule.rule_type == "one_off":
            raise ValueError("Only one-off expectations can use a one_off calendar rule")
        if self.monitoring_mode == "deadline" and self.calendar_rule is None:
            raise ValueError("Deadline monitoring requires a calendar rule")
        return self

    def can_emit_missing_alert(self, profile_lifecycle: ProfileLifecycleStatus = "active") -> bool:
        return (
            profile_lifecycle == "active"
            and self.status == "confirmed"
            and self.monitoring_mode != "none"
            and (
                (self.expectation_mode in {"recurring", "periodic"} and self.cadence is not None)
                or (
                    self.expectation_mode == "one_off"
                    and self.monitoring_mode == "deadline"
                    and self.calendar_rule is not None
                    and self.calendar_rule.rule_type == "one_off"
                    and self.calendar_rule.occurrence_status in {"pending", "overdue"}
                )
            )
        )


class DocumentExpectationCreate(DocumentExpectationBase):
    # Input-only: a stored series can legitimately be empty, so reads must not enforce this.
    @model_validator(mode="after")
    def require_document_membership(self) -> DocumentExpectationCreate:
        if (
            self.status == "confirmed"
            and self.kind != "statement"
            and self.expectation_mode != "not_expected"
            and not self.document_ids
        ):
            raise ValueError(
                "Confirmed non-statement expectations require durable document membership"
            )
        return self


class DocumentExpectationUpdate(PolicyModel):
    document_type_id: int | None = Field(default=None, gt=0)
    document_ids: list[int] | None = None
    series_discriminator: str | None = Field(default=None, max_length=200)
    expectation_mode: ExpectationMode | None = None
    status: ExpectationStatus | None = None
    cadence: Cadence | None = None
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
    acquisition_source_id: str | None = None

    @field_validator("document_ids")
    @classmethod
    def normalize_document_ids(cls, value: list[int] | None) -> list[int] | None:
        if value is None:
            return None
        return DocumentExpectationBase.normalize_document_ids(value)


class ExternalCandidateReview(PolicyModel):
    outcome: Literal["mapped", "suggested", "ambiguous", "not_applicable"]
    expectation_id: str | None = None
    expectation_ids: list[str] = Field(default_factory=list, max_length=100)
    correspondent_id: int | None = Field(default=None, gt=0)
    expectation: DocumentExpectationCreate | None = None

    @model_validator(mode="after")
    def validate_review_action(self) -> ExternalCandidateReview:
        if self.expectation_id and self.expectation_id not in self.expectation_ids:
            self.expectation_ids.insert(0, self.expectation_id)
        self.expectation_ids = list(dict.fromkeys(self.expectation_ids))
        if self.outcome == "mapped" and self.correspondent_id is None and not self.expectation_ids:
            raise ValueError("mapped reviews require correspondent_id or expectation_ids")
        if self.outcome == "suggested":
            if self.correspondent_id is None:
                raise ValueError("suggested reviews require correspondent_id")
            if self.expectation is not None and self.expectation.status != "suggested":
                raise ValueError("candidate-created expectations must remain suggested")
        if self.outcome == "not_applicable" and self.correspondent_id is None:
            raise ValueError("not_applicable reviews require correspondent_id")
        if self.outcome in {"ambiguous", "not_applicable"} and (
            self.expectation_ids or self.expectation is not None
        ):
            raise ValueError(f"{self.outcome} reviews cannot bind an expectation")
        return self


class DocumentExpectation(DocumentExpectationBase):
    id: str
    correspondent_id: int = Field(gt=0)
    legacy_provider_key: str | None = None
    created_at: str | None = None
    updated_at: str | None = None


PolicyViolationCode = Literal[
    "missing_all_of",
    "missing_any_of",
    "forbidden_tags",
    "wrong_document_type",
    "title_mismatch",
    "title_missing_fields",
    "title_too_long",
]


class DocumentMetadataSnapshot(PolicyModel):
    title: str = Field(max_length=128)
    tag_ids: list[int] = Field(default_factory=list)
    tag_names: list[str] = Field(default_factory=list)
    document_type_id: int | None = None
    document_type_name: str | None = None


class PaperlessDocumentPatch(PolicyModel):
    title: str | None = Field(default=None, max_length=128)
    tags: list[int] | None = None
    document_type: int | None = Field(default=None, gt=0)

    @model_serializer
    def serialize_patch(self) -> dict[str, str | int | list[int]]:
        return {
            key: value
            for key, value in {
                "title": self.title,
                "tags": self.tags,
                "document_type": self.document_type,
            }.items()
            if value is not None
        }


class PolicyPatchOperation(PolicyModel):
    expectation_id: str
    document_id: int = Field(gt=0)
    expected: DocumentMetadataSnapshot
    patch: PaperlessDocumentPatch
    title_context: dict[str, Any] | None = None

    @model_serializer(mode="wrap")
    def serialize_operation(self, handler: Any) -> dict[str, Any]:
        value = handler(self)
        if value.get("title_context") is None:
            value.pop("title_context", None)
        return value


class PolicyViolationPreview(PolicyModel):
    preview_id: str
    operation: PolicyPatchOperation
    proposed: DocumentMetadataSnapshot
    violations: list[PolicyViolationCode]
    unresolved_violations: list[PolicyViolationCode] = Field(default_factory=list)
    missing_title_fields: list[str] = Field(default_factory=list)
    title_resolution: dict[str, Any] | None = None

    @model_serializer(mode="wrap")
    def serialize_finding(self, handler: Any) -> dict[str, Any]:
        value = handler(self)
        if self.title_resolution is None:
            value.pop("title_resolution", None)
        return value


class ExpectationPolicyPreview(PolicyModel):
    expectation_id: str
    correspondent_id: int = Field(gt=0)
    matched_document_count: int = Field(ge=0)
    compliant_document_count: int = Field(ge=0)
    findings: list[PolicyViolationPreview] = Field(default_factory=list)


class SelectedPolicyOperation(PolicyModel):
    preview_id: str = Field(min_length=64, max_length=64, pattern=r"^[a-f0-9]{64}$")
    operation: PolicyPatchOperation


class PolicyApplyRequest(PolicyModel):
    actor: str = Field(default="user", min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)
    operations: list[SelectedPolicyOperation] = Field(min_length=1, max_length=100)


class PolicyOperationResult(PolicyModel):
    preview_id: str
    document_id: int = Field(gt=0)
    status: Literal["succeeded", "failed"]
    audit_event_id: str | None = None
    error_code: str | None = None
    message: str


class PolicyApplyResponse(PolicyModel):
    expectation_id: str
    results: list[PolicyOperationResult]


class PolicyUndoRequest(SelectedPolicyOperation):
    actor: str = Field(default="user", min_length=1, max_length=64)
    reason: str = Field(min_length=1, max_length=200)


class CorrespondentSyncResult(PolicyModel):
    created: int
    updated: int
    orphaned: int
    restored: int
    legacy_migrated: int = 0
    legacy_review_required: int = 0


class RelinkProfileRequest(PolicyModel):
    correspondent_id: int = Field(gt=0)


class CandidateOverride(PolicyModel):
    """A user-confirmed candidate-membership decision for one document.

    Persists across reanalysis so merges, splits, and noise markers are not
    silently undone when candidate generation reruns.
    """

    document_id: int = Field(gt=0)
    group_key: str | None = Field(default=None, max_length=200)
    excluded: bool = False
    updated_at: str | None = None


class CandidateOverrideRequest(PolicyModel):
    """Assign one or more documents to an explicit candidate group, or mark noise."""

    document_ids: list[int] = Field(min_length=1, max_length=500)
    group_key: str | None = Field(default=None, min_length=1, max_length=200)
    excluded: bool = False

    @model_validator(mode="after")
    def validate_target(self) -> CandidateOverrideRequest:
        if not self.excluded and not self.group_key:
            raise ValueError("group_key is required unless excluded is true")
        return self


class CandidateOverrideClearRequest(PolicyModel):
    """Revert one or more documents to automatic candidate grouping."""

    document_ids: list[int] = Field(min_length=1, max_length=500)


class LegacyOverrideReviewItem(PolicyModel):
    provider_key: str
    resolution_status: Literal["migrated", "review_required", "unmigrated"]
    reason_code: str
    expectation_id: str | None = None


class IdentityResolution(PolicyModel):
    status: Literal["resolved", "ambiguous", "unmapped"]
    canonical_key: str | None = None
    expectation: DocumentExpectation | None = None


class TitleRenderExample(PolicyModel):
    document_id: int = Field(gt=0)
    before: str = Field(max_length=128)
    after: str | None = Field(default=None, max_length=128)
    missing_fields: list[str] = Field(default_factory=list)


class TitleConventionSuggestion(PolicyModel):
    convention: TitleConvention | None = None
    coverage: float = Field(ge=0, le=1)
    exception_document_ids: list[int] = Field(default_factory=list)
    examples: list[TitleRenderExample] = Field(default_factory=list, max_length=3)
    reason_codes: list[str] = Field(default_factory=list)


class MetadataPolicySuggestion(PolicyModel):
    policy: MetadataPolicy = Field(default_factory=MetadataPolicy)
    tag_names: dict[int, str] = Field(default_factory=dict)
    required_document_type_name: str | None = None
    dominant_document_type_name: str | None = None
    document_type_counts: dict[str, int] = Field(default_factory=dict)
    document_type_exception_ids: list[int] = Field(default_factory=list)
    confidence: float | None = Field(default=None, ge=0, le=1)
    reason_codes: list[str] = Field(default_factory=list)


class AcquisitionSuggestion(PolicyModel):
    channel: AcquisitionChannel = "unknown"
    confidence: float | None = Field(default=None, ge=0, le=1)
    reason_codes: list[str] = Field(default_factory=list)


class ExpectationPolicySuggestion(PolicyModel):
    suggestion_key: str
    kind: DocumentKind
    series_discriminator: str
    statement_series_id: str | None = None
    expectation_mode: SuggestedExpectationMode
    cadence: Cadence | None = None
    evidence: ExpectationEvidence
    title: TitleConventionSuggestion
    metadata: MetadataPolicySuggestion
    acquisition: AcquisitionSuggestion
    document_ids: list[int] = Field(default_factory=list)
    sample_document_ids: list[int] = Field(default_factory=list, max_length=3)


class AccountIdentifierAnalysis(PolicyModel):
    extraction_requested: bool = False
    stored_document_count: int = Field(default=0, ge=0)
    extracted_document_count: int = Field(default=0, ge=0)
    unresolved_document_count: int = Field(default=0, ge=0)
    extraction_failed_document_count: int = Field(default=0, ge=0)


class CorrespondentAnalysisResult(PolicyModel):
    correspondent_id: int = Field(gt=0)
    correspondent_name: str
    analyzed_at: str
    observed_summary: ObservedSummary
    account_identifiers: AccountIdentifierAnalysis = Field(
        default_factory=AccountIdentifierAnalysis
    )
    suggestions: list[ExpectationPolicySuggestion] = Field(default_factory=list)


def json_model(model_type: type[PolicyModel], value: str | None, default: Any) -> Any:
    if not value:
        return default
    return model_type.model_validate_json(value)
