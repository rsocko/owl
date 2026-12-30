from __future__ import annotations

import hashlib
import re
import statistics
from collections import Counter, defaultdict
from datetime import UTC, date, datetime

from doc_intelligence_hub.core.extractors.account_numbers import (
    normalize_masked_account_identifier,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    AccountIdentifierAnalysis,
    AcquisitionSuggestion,
    Cadence,
    CandidateOverride,
    CorrespondentAnalysisResult,
    DocumentKind,
    ExpectationEvidence,
    ExpectationPolicySuggestion,
    MetadataPolicy,
    MetadataPolicySuggestion,
    ObservedSummary,
    SuggestedExpectationMode,
    TitleConvention,
    TitleConventionSuggestion,
    TitleRenderExample,
)
from doc_intelligence_hub.modules.statements.models import DocumentRecord
from doc_intelligence_hub.modules.statements.utils import normalize_title

_KIND_KEYWORDS: tuple[tuple[DocumentKind, tuple[str, ...]], ...] = (
    ("statement", ("statement",)),
    ("invoice", ("invoice",)),
    ("bill", ("bill",)),
    ("receipt", ("receipt",)),
    ("paycheck", ("paycheck", "pay stub", "paystub", "pay slip", "payslip")),
    ("record", ("record", "eob", "explanation of benefits")),
)


def analyze_correspondent_policy(
    correspondent_id: int,
    correspondent_name: str,
    documents: list[DocumentRecord],
    statement_series: list[dict],
    *,
    analyzed_at: datetime | None = None,
    account_identifier_extraction_requested: bool = False,
    candidate_overrides: dict[int, CandidateOverride] | None = None,
    metadata_first: bool = False,
    confirmed_account_suffixes: set[str] | None = None,
) -> CorrespondentAnalysisResult:
    """Build deterministic, explainable policy suggestions from Paperless metadata.

    ``candidate_overrides`` carries user-confirmed merge/split/noise decisions keyed
    by document ID. They take priority over automatic grouping (but not over an
    existing curated statement series) and persist across reanalysis so reviewed
    membership is never silently undone.
    """
    candidate_overrides = candidate_overrides or {}
    all_profile_documents = [
        document for document in documents if document.correspondent_id == correspondent_id
    ]
    matching_series = [
        series
        for series in statement_series
        if series.get("correspondent_id") == correspondent_id
        or (
            series.get("correspondent_id") is None
            and str(series.get("correspondent_name", "")).casefold()
            == correspondent_name.casefold()
        )
    ]
    series_by_document = {
        str(document_id): series
        for series in matching_series
        for document_id in series.get("document_ids", [])
    }
    profile_documents = [
        document
        for document in all_profile_documents
        if str(document.id) in series_by_document
        or not (
            (override := candidate_overrides.get(document.id)) is not None and override.excluded
        )
    ]
    excluded_document_count = len(all_profile_documents) - len(profile_documents)
    identifier_counts = Counter(
        identifier
        for document in profile_documents
        for identifier in _account_identifiers(document.title)
    )
    style_counts = Counter(
        style
        for document in profile_documents
        if (style := _classification_neutral_title(document))
    )
    groups: dict[str, list[DocumentRecord]] = defaultdict(list)
    group_series: dict[str, dict] = {}
    for document in profile_documents:
        series = series_by_document.get(str(document.id))
        kind = classify_document_kind(document)
        normalized = _normalized_document_title(document) or kind
        override = candidate_overrides.get(document.id)
        account_key = normalize_masked_account_identifier(
            document.account_identifier
        ) or _account_group_key(document.title, identifier_counts)
        family_key = _family_tag_group_key(document)
        style_key = _classification_neutral_title(document)
        if series:
            group_key = f"series:{series['id']}"
        elif override and override.group_key:
            group_key = f"manual:{override.group_key}"
        elif metadata_first:
            group_key = _source_candidate_group_key(document)
        elif account_key:
            group_key = f"account:{account_key}"
        elif document.document_type_id is not None and style_key and style_counts[style_key] >= 2:
            group_key = f"title:{style_key}"
        elif family_key:
            group_key = f"family:{family_key}"
        elif style_key and style_counts[style_key] >= 2:
            group_key = f"title:{style_key}"
        else:
            group_key = _metadata_group_key(document) or f"title:{normalized}"
        groups[group_key].append(document)
        if series:
            group_series[group_key] = series

    prepared_groups = [
        (
            "statement"
            if group_key in group_series
            else _dominant_document_kind(grouped_documents),
            group_key,
            _dominant_title_pattern(grouped_documents)
            or _dominant_document_kind(grouped_documents),
            grouped_documents,
        )
        for group_key, grouped_documents in sorted(groups.items(), key=lambda item: item[0])
    ]
    duplicate_counts = Counter(
        (kind, normalized_title) for kind, _, normalized_title, _ in prepared_groups
    )
    duplicate_indexes: Counter[tuple[DocumentKind, str]] = Counter()
    identity_counts = Counter(
        _suggestion_identity_group_key(group_key, grouped_documents)
        for _, group_key, _, grouped_documents in prepared_groups
    )
    suggestions = []
    for kind, group_key, normalized_title, grouped_documents in prepared_groups:
        duplicate_key = (kind, normalized_title)
        duplicate_indexes[duplicate_key] += 1
        candidate_number = (
            duplicate_indexes[duplicate_key] if duplicate_counts[duplicate_key] > 1 else None
        )
        suggestions.append(
            _build_suggestion(
                correspondent_id,
                correspondent_name,
                kind,
                group_key,
                normalized_title,
                grouped_documents,
                matching_series,
                bound_series=group_series.get(group_key),
                candidate_number=candidate_number,
                allow_name_match=not metadata_first,
                identity_key=(
                    group_key
                    if identity_counts[_suggestion_identity_group_key(group_key, grouped_documents)]
                    > 1
                    else None
                ),
                confirmed_account_suffixes=confirmed_account_suffixes or set(),
            )
        )

    if metadata_first:
        suggestions.sort(
            key=lambda item: (
                item.kind == "receipt",
                "confirmed_account_correspondent_match" not in item.evidence.reason_codes,
                item.expectation_mode not in {"recurring", "periodic"},
                item.kind != "statement",
                item.suggestion_key,
            )
        )

    observed_summary = ObservedSummary(
        document_count=len(profile_documents),
        document_type_counts=dict(
            sorted(
                Counter(
                    document.document_type or "Unknown" for document in profile_documents
                ).items()
            )
        ),
        title_pattern_count=len({normalize_title(item.title) for item in profile_documents}),
        tag_family_counts=_tag_family_counts(profile_documents),
        candidate_series_count=len(suggestions),
        excluded_document_count=excluded_document_count,
    )
    timestamp = (analyzed_at or datetime.now(UTC)).isoformat()
    return CorrespondentAnalysisResult(
        correspondent_id=correspondent_id,
        correspondent_name=correspondent_name,
        analyzed_at=timestamp,
        observed_summary=observed_summary,
        account_identifiers=AccountIdentifierAnalysis(
            extraction_requested=account_identifier_extraction_requested,
            stored_document_count=sum(
                document.account_identifier_source == "stored" for document in profile_documents
            ),
            extracted_document_count=sum(
                document.account_identifier_source == "extracted" for document in profile_documents
            ),
            unresolved_document_count=sum(
                document.account_identifier is None for document in profile_documents
            ),
            extraction_failed_document_count=sum(
                document.account_identifier_source == "extraction_failed"
                for document in profile_documents
            ),
        ),
        suggestions=suggestions,
    )


def _build_suggestion(
    correspondent_id: int,
    correspondent_name: str,
    kind: DocumentKind,
    group_key: str,
    normalized_title: str,
    documents: list[DocumentRecord],
    statement_series: list[dict],
    *,
    bound_series: dict | None = None,
    candidate_number: int | None = None,
    identity_key: str | None = None,
    allow_name_match: bool = True,
    confirmed_account_suffixes: set[str] | None = None,
) -> ExpectationPolicySuggestion:
    ordered = sorted(documents, key=lambda item: (item.created, item.id))
    mode, cadence, cadence_confidence, cadence_reason = _suggest_cadence(ordered)
    base_discriminator = (
        str(bound_series["name"])
        if bound_series
        else _series_discriminator(normalized_title, kind, correspondent_name)
    )
    discriminator = (
        f"{base_discriminator} (Candidate {candidate_number})"
        if candidate_number is not None and bound_series is None
        else base_discriminator
    )
    bound_series_id = str(bound_series["id"]) if bound_series else None
    if bound_series is None and allow_name_match:
        bound_series_id = _match_statement_series(discriminator, normalized_title, statement_series)
    reason_codes = ["paperless_history", cadence_reason]
    signal_reason_code = _group_signal_reason_code(group_key)
    type_ids = {
        document.document_type_id for document in ordered if document.document_type_id is not None
    }
    if signal_reason_code == "title_pattern_match" and len(type_ids) == 1:
        signal_reason_code = None
    if signal_reason_code:
        reason_codes.append(signal_reason_code)
    if group_key.startswith("metadata:") and ":account:" in group_key:
        if ":account:unknown:" not in group_key:
            reason_codes.append("account_identifier_match")
    if confirmed_account_suffixes and any(
        _document_matches_account_suffix(document, confirmed_account_suffixes)
        for document in ordered
    ):
        reason_codes.append("confirmed_account_correspondent_match")
    if bound_series_id:
        reason_codes.append("existing_statement_series")
    if group_key.startswith("title:") and len(ordered) == 1:
        reason_codes.append("single_document_low_evidence")

    return ExpectationPolicySuggestion(
        suggestion_key=_suggestion_key(
            correspondent_id,
            kind,
            identity_key or _suggestion_identity_group_key(group_key, ordered),
        ),
        kind=kind,
        series_discriminator=discriminator,
        statement_series_id=bound_series_id if kind == "statement" else None,
        expectation_mode=mode,
        cadence=cadence,
        evidence=ExpectationEvidence(
            source="paperless",
            reason_codes=reason_codes,
            confidence=cadence_confidence,
            sample_size=len(ordered),
            observed_from=ordered[0].created,
            observed_to=ordered[-1].created,
        ),
        title=_suggest_title_convention(
            correspondent_name, discriminator, kind, normalized_title, ordered, cadence
        ),
        metadata=_suggest_metadata_policy(ordered),
        acquisition=AcquisitionSuggestion(
            channel="unknown",
            reason_codes=["ingestion_source_unavailable"],
        ),
        document_ids=[document.id for document in ordered],
        sample_document_ids=[document.id for document in ordered[-3:]],
    )


def _document_matches_account_suffix(
    document: DocumentRecord, confirmed_account_suffixes: set[str]
) -> bool:
    identifier = normalize_masked_account_identifier(document.account_identifier)
    return bool(identifier and identifier.rsplit(" ", 1)[-1] in confirmed_account_suffixes)


def _suggestion_key(correspondent_id: int, kind: DocumentKind, group_key: str) -> str:
    identity = f"{correspondent_id}:{kind}:{group_key}".encode()
    return f"{correspondent_id}-{kind}-{hashlib.sha256(identity).hexdigest()[:16]}"


def _suggestion_identity_group_key(group_key: str, documents: list[DocumentRecord]) -> str:
    if not group_key.startswith("title:"):
        return group_key
    type_ids = {
        document.document_type_id for document in documents if document.document_type_id is not None
    }
    if len(type_ids) == 1:
        return f"document-type-id:{next(iter(type_ids))}"
    type_names = {
        normalize_title(document.document_type or "")
        for document in documents
        if document.document_type
    }
    if len(type_names) == 1:
        return f"document-type:{next(iter(type_names))}"
    return group_key


def _group_signal_reason_code(group_key: str) -> str | None:
    """Explain which signal established candidate identity, for review transparency."""
    if group_key.startswith("manual:"):
        return "manual_candidate_override"
    if group_key.startswith("series:"):
        return "existing_statement_series"
    if group_key.startswith("account:"):
        return "account_identifier_match"
    if group_key.startswith("family:"):
        return "tag_family_match"
    if group_key.startswith("title:"):
        return "title_pattern_match"
    if group_key.startswith("metadata:"):
        return "document_metadata_match"
    return None


def _document_purpose(document: DocumentRecord) -> str:
    title = _classification_neutral_title(document)
    for marker in ("annual summary", "annual", "dispute", "fraud", "notice", "credit limit"):
        if marker in title:
            return marker
    return "regular"


def _source_candidate_group_key(document: DocumentRecord) -> str:
    """Group unreviewed source documents by metadata, never by title similarity."""
    stored = normalize_masked_account_identifier(document.account_identifier)
    title_suffixes = set(
        re.findall(
            r"(?:\b(?:account|acct|card|checking|savings)\s*"
            r"(?:number|no\.?|#|ending(?:\s+in)?)?\s*[:#-]?\s*[*xX.-]*"
            r"(\d{4,19})\b|[*xX]{4,}\s*(\d{4})\b|"
            r"\b(?:ending\s+(?:in\s+)?|last\s*4\s*[:#-]?\s*)(\d{4})\b)",
            document.title,
            flags=re.IGNORECASE,
        )
    )
    identifiers = {next(value for value in match if value) for match in title_suffixes}
    suffixes = {identifier[-4:] for identifier in identifiers}
    full_identifiers = {identifier for identifier in identifiers if len(identifier) > 4}
    stored_suffix = stored.rsplit(" ", 1)[-1] if stored else None
    if (
        len(suffixes) > 1
        or len(full_identifiers) > 1
        or (stored_suffix and suffixes and stored_suffix[-4:] not in suffixes)
    ):
        return f"metadata:conflicting-account:{document.id}"
    if full_identifiers:
        account = "full-" + hashlib.sha256(next(iter(full_identifiers)).encode()).hexdigest()
    else:
        account = stored or (f"ending {next(iter(suffixes))}" if suffixes else "unknown")
    if document.document_type_id is not None:
        metadata_key = f"document-type-id:{document.document_type_id}"
    elif document.document_type:
        metadata_key = f"document-type:{normalize_title(document.document_type)}"
    else:
        metadata_key = _metadata_group_key(document) or f"document:{document.id}"
    return f"metadata:{metadata_key}:account:{account}:purpose:{_document_purpose(document)}"


def _metadata_group_key(document: DocumentRecord) -> str | None:
    family_key = _family_tag_group_key(document)
    if family_key:
        return f"family:{family_key}"
    if document.tag_ids:
        return "tags:" + ",".join(str(tag_id) for tag_id in sorted(set(document.tag_ids)))
    if document.document_type_id is not None:
        return f"document-type-id:{document.document_type_id}"
    document_type = normalize_title(document.document_type or "")
    if document_type:
        return f"document-type:{document_type}"
    return None


def _family_tag_group_key(document: DocumentRecord) -> str | None:
    """Group by child tags (a Paperless tag with a parent, e.g. ``DOG > Quinn``).

    This is independent of title text and of unrelated one-off tags, so a
    correspondent without a configured document type still groups reliably
    when tagging conventions like this are present.
    """
    family_tags = sorted(
        {
            tag.strip().casefold()
            for tag_id, tag in zip(document.tag_ids, document.tags, strict=False)
            if tag_id in document.tag_parents
        }
    )
    return "|".join(family_tags) or None


def _dominant_title_pattern(documents: list[DocumentRecord]) -> str:
    patterns = Counter(_normalized_document_title(document) for document in documents)
    patterns.pop("", None)
    return patterns.most_common(1)[0][0] if patterns else ""


def _classification_neutral_title(document: DocumentRecord) -> str:
    normalized = re.sub(r"\bstmt\b", "statement", _normalized_document_title(document))
    classification_words = {
        keyword for _, keywords in _KIND_KEYWORDS for keyword in keywords if " " not in keyword
    }
    return " ".join(word for word in normalized.split() if word not in classification_words)


def _dominant_document_kind(documents: list[DocumentRecord]) -> DocumentKind:
    counts = Counter(classify_document_kind(document) for document in documents)
    order: tuple[DocumentKind, ...] = (
        "statement",
        "invoice",
        "bill",
        "receipt",
        "paycheck",
        "record",
        "other",
    )
    return min(order, key=lambda kind: (-counts[kind], order.index(kind)))


def _account_group_key(title: str, identifier_counts: Counter[str]) -> str | None:
    identifiers = [
        identifier
        for identifier in _account_identifiers(title)
        if identifier_counts[identifier] >= 2
    ]
    normalized = [
        normalize_masked_account_identifier(f"ending {identifier}") for identifier in identifiers
    ]
    return "|".join(identifier for identifier in normalized if identifier) or None


def _account_identifiers(title: str) -> list[str]:
    without_dates = re.sub(
        r"\b(?:19|20)\d{2}(?:[-/]\d{1,2}(?:[-/]\d{1,2})?)?\b",
        " ",
        title,
    )
    return re.findall(r"\b\d{3,19}\b", without_dates)


def _normalized_document_title(document: DocumentRecord) -> str:
    return normalize_title(
        _redact_account_identifiers(document.title, document.account_identifier, replacement=" ")
    )


def _redact_account_identifiers(
    title: str,
    account_identifier: str | None = None,
    *,
    replacement: str = "[redacted]",
) -> str:
    redacted = title
    normalized_identifier = normalize_masked_account_identifier(account_identifier)
    if normalized_identifier:
        suffix = normalized_identifier.rsplit(" ", 1)[-1]
        redacted = re.sub(
            rf"(?<![A-Za-z0-9])[A-Za-z0-9*Xx.-]*{re.escape(suffix)}(?![A-Za-z0-9])",
            replacement,
            redacted,
            flags=re.IGNORECASE,
        )
    for identifier in _account_identifiers(redacted):
        redacted = re.sub(rf"\b{re.escape(identifier)}\b", replacement, redacted)
    return redacted


def classify_document_kind(document: DocumentRecord) -> DocumentKind:
    for evidence in (document.document_type or "", " ".join(document.tags), document.title):
        normalized_evidence = evidence.casefold()
        for kind, keywords in _KIND_KEYWORDS:
            if any(keyword in normalized_evidence for keyword in keywords):
                return kind
    return "other"


def _suggest_cadence(
    documents: list[DocumentRecord],
) -> tuple[SuggestedExpectationMode, Cadence | None, float, str]:
    if len(documents) == 1:
        return "unknown", None, 0.15, "insufficient_cadence_evidence"
    if len(documents) == 2:
        return "unknown", None, 0.25, "insufficient_cadence_evidence"

    dates = [document.created for document in documents]
    candidates = (
        ("monthly", _period_metrics(dates, lambda value: value.year * 12 + value.month), 0.6, 1.5),
        (
            "quarterly",
            _period_metrics(dates, lambda value: value.year * 4 + ((value.month - 1) // 3) + 1),
            0.6,
            1.5,
        ),
        ("annual", _period_metrics(dates, lambda value: value.year), 0.8, 1.2),
    )
    for frequency, (coverage, density), minimum_coverage, maximum_density in candidates:
        if coverage >= minimum_coverage and density <= maximum_density:
            days = [value.day for value in dates]
            expected_day = round(statistics.median(days))
            confidence = round(min(0.99, max(0.5, coverage / max(density, 1))), 2)
            mode: SuggestedExpectationMode = "recurring" if frequency == "monthly" else "periodic"
            return (
                mode,
                Cadence(frequency=frequency, expected_day=expected_day),
                confidence,
                f"{frequency}_cadence",
            )
    return "irregular", None, 0.55, "cadence_not_supported"


def _period_metrics(dates: list[date], indexer) -> tuple[float, float]:
    indices = sorted(indexer(value) for value in dates)
    span = indices[-1] - indices[0] + 1
    covered = len(set(indices))
    return covered / span, len(indices) / covered


def _series_discriminator(
    normalized_title: str, kind: DocumentKind, correspondent_name: str
) -> str:
    words = normalized_title.split()
    kind_words = {
        keyword
        for candidate_kind, keywords in _KIND_KEYWORDS
        if candidate_kind == kind
        for keyword in keywords
        if " " not in keyword
    }
    filtered = [word for word in words if word not in kind_words]
    correspondent_words = set(normalize_title(correspondent_name).split())
    without_correspondent = [word for word in filtered if word not in correspondent_words]
    selected = without_correspondent or filtered or words or [kind]
    return " ".join(selected).title()


def _match_statement_series(
    discriminator: str, normalized_title: str, statement_series: list[dict]
) -> str | None:
    exact = [
        str(series["id"])
        for series in statement_series
        if normalize_title(str(series.get("name", "")))
        in {normalize_title(discriminator), normalized_title}
    ]
    return exact[0] if len(exact) == 1 else None


def _suggest_title_convention(
    correspondent_name: str,
    discriminator: str,
    kind: DocumentKind,
    normalized_title: str,
    documents: list[DocumentRecord],
    cadence: Cadence | None,
) -> TitleConventionSuggestion:
    date_field = "period" if cadence is not None else "document_date"
    template = f"{{correspondent}} - {{series}} - {{kind}} - {{{date_field}}}"
    examples: list[TitleRenderExample] = []
    exceptions: list[int] = []
    successful = 0
    convention: TitleConvention | None = None

    values_by_document = [
        (
            document,
            {
                "correspondent": correspondent_name,
                "series": discriminator,
                "kind": kind.replace("_", " ").title(),
                date_field: period_label(document.created, cadence),
            },
        )
        for document in documents
    ]
    try:
        first_render = TitleConvention(
            template=template,
            date_basis=date_field,
            example="pending",
        ).render(values_by_document[-1][1])
        convention = TitleConvention(
            template=template,
            date_basis=date_field,
            example=first_render,
        )
    except ValueError:
        return TitleConventionSuggestion(
            coverage=0,
            exception_document_ids=[document.id for document in documents],
            reason_codes=["title_render_invalid"],
        )

    for document, values in values_by_document:
        missing_fields: list[str] = []
        rendered: str | None = None
        try:
            rendered = convention.render(values)
            rendered_pattern = normalize_title(rendered)
            if normalized_title in rendered_pattern or rendered_pattern in normalized_title:
                successful += 1
            else:
                exceptions.append(document.id)
        except ValueError as exc:
            exceptions.append(document.id)
            missing_fields = _missing_fields(str(exc))
        if len(examples) < 3:
            examples.append(
                TitleRenderExample(
                    document_id=document.id,
                    before=_redact_account_identifiers(document.title, document.account_identifier)[
                        :128
                    ],
                    after=rendered,
                    missing_fields=missing_fields,
                )
            )
    return TitleConventionSuggestion(
        convention=convention,
        coverage=round(successful / len(documents), 2),
        exception_document_ids=exceptions,
        examples=examples,
        reason_codes=["deterministic_template", "normalized_title_pattern"],
    )


def period_label(value: date, cadence: Cadence | None) -> str:
    if cadence is None or cadence.frequency == "monthly":
        return value.strftime("%Y-%m") if cadence else value.isoformat()
    if cadence.frequency == "quarterly":
        return f"{value.year}-Q{((value.month - 1) // 3) + 1}"
    if cadence.frequency == "semi_annual":
        return f"{value.year}-H{1 if value.month <= 6 else 2}"
    return str(value.year)


def _missing_fields(message: str) -> list[str]:
    prefix = "Missing required title fields: "
    if not message.startswith(prefix):
        return []
    return [field.strip() for field in message.removeprefix(prefix).split(",")]


def _suggest_metadata_policy(documents: list[DocumentRecord]) -> MetadataPolicySuggestion:
    tag_names = {
        tag_id: tag_name
        for document in documents
        for tag_id, tag_name in zip(document.tag_ids, document.tags, strict=False)
    }
    tag_sets = [set(document.tag_ids) for document in documents]
    all_of = set.intersection(*tag_sets) if tag_sets else set()
    any_of: set[int] = set()
    family_members: dict[str, set[int]] = defaultdict(set)
    for document in documents:
        for tag_id, parent in document.tag_parents.items():
            family_members[parent].add(tag_id)
    for members in family_members.values():
        if len(members) > 1 and all(members & assigned for assigned in tag_sets):
            any_of.update(members)
            all_of.difference_update(members)

    type_counts = Counter(
        document.document_type_id for document in documents if document.document_type_id is not None
    )
    required_type_id: int | None = None
    required_type_name: str | None = None
    dominant_type_id: int | None = None
    dominant_type_name: str | None = None
    type_exception_ids: list[int] = []
    type_coverage = 0.0
    if type_counts:
        candidate, count = type_counts.most_common(1)[0]
        type_coverage = count / len(documents)
        next_count = type_counts.most_common(2)[1][1] if len(type_counts) > 1 else 0
        if count >= 2 and count > next_count:
            dominant_type_id = candidate
            dominant_type_name = next(
                (
                    document.document_type
                    for document in documents
                    if document.document_type_id == candidate
                ),
                None,
            )
            type_exception_ids = [
                document.id
                for document in documents
                if document.document_type_id != dominant_type_id
            ]
        if type_coverage >= 0.8:
            required_type_id = candidate
            required_type_name = dominant_type_name

    reason_codes = []
    if all_of:
        reason_codes.append("tags_present_on_all_documents")
    if any_of:
        reason_codes.append("tag_family_present_on_all_documents")
    if required_type_id:
        reason_codes.append("consistent_document_type")
    elif type_exception_ids:
        reason_codes.append("document_type_outliers")
    elif len(type_counts) > 1:
        reason_codes.append("mixed_document_types")
    if not reason_codes:
        reason_codes.append("metadata_inconsistent_or_unavailable")
    document_type_counts = dict(
        sorted(
            Counter(document.document_type or "Unknown" for document in documents).items(),
            key=lambda item: item[0].casefold(),
        )
    )
    return MetadataPolicySuggestion(
        policy=MetadataPolicy(
            all_of=sorted(all_of),
            any_of=sorted(any_of),
            required_document_type_id=required_type_id,
        ),
        tag_names={tag_id: tag_names[tag_id] for tag_id in sorted(all_of | any_of)},
        required_document_type_name=required_type_name,
        dominant_document_type_name=dominant_type_name,
        document_type_counts=document_type_counts,
        document_type_exception_ids=type_exception_ids,
        confidence=round(
            max(
                len(all_of | any_of) > 0 and 1.0 or 0.0,
                type_coverage,
            ),
            2,
        ),
        reason_codes=reason_codes,
    )


def _tag_family_counts(documents: list[DocumentRecord]) -> dict[str, int]:
    counts: Counter[str] = Counter()
    for document in documents:
        parents = {
            tag: document.tag_parents.get(tag_id)
            for tag_id, tag in zip(document.tag_ids, document.tags, strict=False)
        }
        for tag in document.tags:
            counts[parents.get(tag) or tag] += 1
    return dict(sorted(counts.items(), key=lambda item: item[0].casefold()))
