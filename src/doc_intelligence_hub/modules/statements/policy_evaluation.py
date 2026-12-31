from __future__ import annotations

import hashlib
import hmac
import json
from datetime import date

from doc_intelligence_hub.core.paperless.metadata import ordinary_select_options
from doc_intelligence_hub.core.paperless.tags import (
    tag_ancestors,
    tag_full_name,
    tag_leaf_name,
)
from doc_intelligence_hub.modules.statements.correspondent_analysis import period_label
from doc_intelligence_hub.modules.statements.correspondent_models import (
    TITLE_VALUE_UNAVAILABLE,
    DocumentExpectation,
    DocumentMetadataSnapshot,
    ExpectationPolicyPreview,
    PaperlessDocumentPatch,
    PolicyPatchOperation,
    PolicyViolationCode,
    PolicyViolationPreview,
    TitleConvention,
    title_fields,
    title_parts,
)
from doc_intelligence_hub.modules.statements.models import DocumentRecord


def evaluate_expectation_policy(
    expectation: DocumentExpectation,
    correspondent_name: str,
    documents: list[DocumentRecord],
    *,
    tag_names: dict[int, str],
    document_type_names: dict[int, str],
    series_documents: dict[int, dict] | None = None,
    preview_signing_key: str | None = None,
    custom_field_definitions: dict[int, dict] | None = None,
) -> ExpectationPolicyPreview:
    """Evaluate a confirmed expectation without mutating Paperless or OWL state."""
    if expectation.status != "confirmed":
        raise ValueError("Only confirmed expectations can be evaluated")
    if expectation.expectation_mode == "not_expected":
        raise ValueError("Not-expected expectations cannot be evaluated")

    findings: list[PolicyViolationPreview] = []
    compliant = 0
    series_documents = series_documents or {}
    for document in sorted(documents, key=lambda item: item.id):
        finding = _evaluate_document(
            expectation,
            correspondent_name,
            document,
            tag_names=tag_names,
            document_type_names=document_type_names,
            series_document=series_documents.get(document.id),
            preview_signing_key=preview_signing_key,
            custom_field_definitions=custom_field_definitions,
        )
        if finding is None:
            compliant += 1
        else:
            findings.append(finding)
    return ExpectationPolicyPreview(
        expectation_id=expectation.id,
        correspondent_id=expectation.correspondent_id,
        matched_document_count=len(documents),
        compliant_document_count=compliant,
        findings=findings,
    )


def evaluate_expectation_titles(
    expectation: DocumentExpectation,
    correspondent_name: str,
    documents: list[DocumentRecord],
    *,
    tag_names: dict[int, str],
    document_type_names: dict[int, str],
    confirmed_periods: dict[int, object],
    preview_signing_key: str | None = None,
    custom_field_definitions: dict[int, dict] | None = None,
) -> ExpectationPolicyPreview:
    """Preview title changes without proposing or assuming metadata corrections."""
    if expectation.status != "confirmed" or expectation.expectation_mode == "not_expected":
        raise ValueError("Only confirmed, expected schedules can be evaluated")
    findings: list[PolicyViolationPreview] = []
    compliant = 0
    for document in sorted(documents, key=lambda item: item.id):
        period = confirmed_periods.get(document.id)
        finding = _evaluate_document(
            expectation,
            correspondent_name,
            document,
            tag_names=tag_names,
            document_type_names=document_type_names,
            series_document={"period_label": period} if period else {},
            preview_signing_key=preview_signing_key,
            title_only=True,
            custom_field_definitions=custom_field_definitions,
        )
        if finding is None:
            compliant += 1
        else:
            findings.append(finding)
    return ExpectationPolicyPreview(
        expectation_id=expectation.id,
        correspondent_id=expectation.correspondent_id,
        matched_document_count=len(documents),
        compliant_document_count=compliant,
        findings=findings,
    )


def _evaluate_document(
    expectation: DocumentExpectation,
    correspondent_name: str,
    document: DocumentRecord,
    *,
    tag_names: dict[int, str],
    document_type_names: dict[int, str],
    series_document: dict | None,
    preview_signing_key: str | None,
    title_only: bool = False,
    custom_field_definitions: dict[int, dict] | None = None,
) -> PolicyViolationPreview | None:
    policy = expectation.metadata_policy
    current_tags = set(document.tag_ids)
    violations: list[PolicyViolationCode] = []
    unresolved: list[PolicyViolationCode] = []

    missing_all = set() if title_only else set(policy.all_of) - current_tags
    if missing_all:
        violations.append("missing_all_of")
    missing_any = bool(not title_only and policy.any_of and not (set(policy.any_of) & current_tags))
    if missing_any:
        violations.append("missing_any_of")
    forbidden = set() if title_only else set(policy.none_of) & current_tags
    if forbidden:
        violations.append("forbidden_tags")

    proposed_tag_set = current_tags if title_only else current_tags | set(policy.all_of)
    if missing_any and len(policy.any_of) == 1:
        proposed_tag_set.add(policy.any_of[0])
    if not title_only:
        proposed_tag_set -= set(policy.none_of)
    proposed_tags = sorted(proposed_tag_set)
    if missing_any and not (set(policy.any_of) & proposed_tag_set):
        unresolved.append("missing_any_of")
    proposed_type = document.document_type_id
    if (
        not title_only
        and policy.required_document_type_id is not None
        and document.document_type_id != policy.required_document_type_id
    ):
        violations.append("wrong_document_type")
        proposed_type = policy.required_document_type_id

    proposed_title = document.title
    missing_title_fields: list[str] = []
    resolution = None
    if expectation.title_convention is not None:
        values = _title_values(
            expectation,
            correspondent_name,
            document,
            tag_names,
            series_document,
            proposed_tags,
            document_type_names,
            proposed_type,
            custom_field_definitions,
        )
        missing_title_fields = expectation.title_convention.missing_fields(values)
        if missing_title_fields:
            _, choices = title_tag_matches(expectation.title_convention, proposed_tags, tag_names)
            subject_binding = expectation.title_convention.subject_binding
            subject_ids = subject_binding.tag_ids if subject_binding else policy.any_of
            subject_matches = sorted(set(subject_ids) & set(proposed_tags))
            if (
                len(subject_matches) > 1
                and (not subject_binding or subject_binding.multiple == "ask")
                and all(tag_names.get(tag_id) for tag_id in subject_matches)
            ):
                choices["subject"] = sorted(
                    {tag_leaf_name(tag_names, tag_id) for tag_id in subject_matches},
                    key=lambda value: (value.casefold(), value),
                )
            resolution = title_resolution(expectation.title_convention, values, choices)
            violations.append("title_missing_fields")
            unresolved.append("title_missing_fields")
        else:
            try:
                proposed_title = expectation.title_convention.render(values)
            except ValueError as exc:
                if "cannot be empty" in str(exc):
                    missing_title_fields = sorted(
                        {
                            field
                            for field, _ in title_fields(expectation.title_convention.template)
                            if values.get(field) in (None, "")
                        }
                    )
                    violations.append("title_missing_fields")
                    unresolved.append("title_missing_fields")
                elif "128-character" in str(exc):
                    violations.append("title_too_long")
                    unresolved.append("title_too_long")
                else:
                    raise
            else:
                if proposed_title != document.title:
                    violations.append("title_mismatch")

    if not violations:
        return None

    current = _snapshot(
        document.title,
        sorted(current_tags),
        document.document_type_id,
        tag_names,
        document_type_names,
    )
    proposed = _snapshot(
        proposed_title,
        proposed_tags,
        proposed_type,
        tag_names,
        document_type_names,
    )
    patch = PaperlessDocumentPatch(
        title=proposed.title if proposed.title != current.title else None,
        tags=proposed.tag_ids if proposed.tag_ids != current.tag_ids else None,
        document_type=(
            proposed.document_type_id
            if proposed.document_type_id != current.document_type_id
            else None
        ),
    )
    operation = PolicyPatchOperation(
        expectation_id=expectation.id,
        document_id=document.id,
        expected=current,
        patch=patch,
        title_context=resolution,
    )
    preview_id = policy_operation_id(operation, signing_key=preview_signing_key)
    return PolicyViolationPreview(
        preview_id=preview_id,
        operation=operation,
        proposed=proposed,
        violations=violations,
        unresolved_violations=unresolved,
        missing_title_fields=missing_title_fields,
        title_resolution=resolution,
    )


def _title_values(
    expectation: DocumentExpectation,
    correspondent_name: str,
    document: DocumentRecord,
    tag_names: dict[int, str],
    series_document: dict | None,
    proposed_tag_ids: list[int],
    document_type_names: dict[int, str],
    proposed_type: int | None,
    custom_field_definitions: dict[int, dict] | None,
) -> dict[str, object]:
    period = _document_period(document, expectation, series_document)
    subject_binding = (
        expectation.title_convention.subject_binding if expectation.title_convention else None
    )
    subject = _subject_from_any_of(
        subject_binding.tag_ids if subject_binding else expectation.metadata_policy.any_of,
        proposed_tag_ids,
        tag_names,
        multiple=subject_binding.multiple if subject_binding else "ask",
        separator=subject_binding.separator if subject_binding else " & ",
    )
    values = {
        "correspondent": correspondent_name,
        "series": expectation.series_discriminator,
        "kind": expectation.kind.replace("_", " ").title(),
        "document_type": document_type_names.get(proposed_type, TITLE_VALUE_UNAVAILABLE)
        if proposed_type
        else None,
        "period": period,
        "document_date": document.created,
        "subject": subject,
    }
    if expectation.title_convention:
        values.update(title_tag_values(expectation.title_convention, proposed_tag_ids, tag_names))
        values.update(
            title_custom_values(
                expectation.title_convention, document.custom_fields, custom_field_definitions
            )
        )
    return values


def title_custom_values(
    convention: TitleConvention,
    custom_fields: list[dict] | None,
    custom_field_definitions: dict[int, dict] | None = None,
) -> dict[str, object]:
    values: dict[str, object] = {}
    for binding in convention.custom_field_bindings:
        key = f"custom_{binding.name}"
        if (
            custom_fields is None
            or (
                custom_field_definitions is not None
                and binding.field_id not in custom_field_definitions
            )
            or any(
                not isinstance(item, dict)
                or not isinstance(item.get("field"), int)
                or isinstance(item["field"], bool)
                or "value" not in item
                for item in custom_fields
            )
        ):
            values[key] = TITLE_VALUE_UNAVAILABLE
            continue
        matches = [
            item.get("value") for item in custom_fields if item.get("field") == binding.field_id
        ]
        if len(matches) > 1:
            values[key] = TITLE_VALUE_UNAVAILABLE
        elif not matches or matches[0] is None or matches[0] == "":
            values[key] = None
        elif (
            custom_field_definitions
            and custom_field_definitions[binding.field_id].get("data_type") == "select"
        ):
            options = ordinary_select_options(custom_field_definitions[binding.field_id])
            labels = [option["label"] for option in options if str(option["id"]) == str(matches[0])]
            values[key] = labels[0] if len(labels) == 1 else TITLE_VALUE_UNAVAILABLE
        elif isinstance(matches[0], bool):
            values[key] = str(matches[0]).lower()
        elif isinstance(matches[0], (str, int, float)):
            values[key] = str(matches[0])
        else:
            values[key] = TITLE_VALUE_UNAVAILABLE
    return values


def title_tag_values(
    convention: TitleConvention, tag_ids: list[int], tag_names: dict[int, str]
) -> dict[str, object]:
    values, _ = title_tag_matches(convention, tag_ids, tag_names)
    return values


def title_tag_matches(
    convention: TitleConvention, tag_ids: list[int], tag_names: dict[int, str]
) -> tuple[dict[str, object], dict[str, list[str]]]:
    values: dict[str, object] = {}
    choices: dict[str, list[str]] = {}
    for binding in convention.tag_bindings:
        parent = binding.parent.strip().casefold()
        matches = []
        for tag_id in set(tag_ids):
            if not tag_names.get(tag_id):
                continue
            if any(
                tag_names.get(ancestor, "").strip().casefold() == parent
                for ancestor in tag_ancestors(tag_names, tag_id)
            ):
                matches.append(
                    tag_full_name(tag_names, tag_id)
                    if binding.mode == "full_path"
                    else tag_leaf_name(tag_names, tag_id)
                )
        if (
            (len(matches) > 1 and binding.multiple == "ask")
            or any(tag_id not in tag_names for tag_id in tag_ids)
            or not any(name.strip().casefold() == parent for name in tag_names.values())
        ):
            values[f"tag_{binding.name}"] = TITLE_VALUE_UNAVAILABLE
            if (
                len(matches) > 1
                and binding.multiple == "ask"
                and not any(tag_id not in tag_names for tag_id in tag_ids)
                and any(name.strip().casefold() == parent for name in tag_names.values())
            ):
                choices[f"tag_{binding.name}"] = sorted(
                    set(matches), key=lambda v: (v.casefold(), v)
                )
        else:
            ordered = sorted(matches, key=lambda value: (value.casefold(), value))
            values[f"tag_{binding.name}"] = binding.separator.join(ordered) if ordered else None
    return values, choices


def title_resolution(
    convention: TitleConvention, values: dict[str, object], choices: dict[str, list[str]]
) -> dict | None:
    missing = convention.missing_fields(values)
    if not missing or any(field not in choices for field in missing):
        return None
    used = {field for field, _ in title_fields(convention.template)}
    return {
        "template": convention.template,
        "values": {
            key: value.isoformat()
            if isinstance(value, date)
            else str(value)
            if value is not None
            else None
            for key, value in values.items()
            if key in used and key not in choices
        },
        "choices": {key: choices[key] for key in missing},
    }


def resolved_title(resolution: dict, selected: dict[str, str]) -> str:
    choices = resolution["choices"]
    if set(selected) != set(choices) or any(selected[key] not in choices[key] for key in choices):
        raise ValueError("Choose one available value for each field")
    values = {**resolution["values"], **selected}
    parts = []
    for literal, field in title_parts(resolution["template"]):
        parts.append(literal)
        if field is None:
            continue
        name, separator, optional = field.partition("|")
        value = values.get(name)
        if value is not None and value != "":
            parts.append(optional.replace("%s", str(value)) if separator else str(value))
    result = "".join(parts)
    if not result.strip() or len(result) > 128:
        raise ValueError("Resolved title must contain 1 to 128 characters")
    return result


def _document_period(
    document: DocumentRecord,
    expectation: DocumentExpectation,
    series_document: dict | None,
) -> object:
    if series_document is not None:
        if series_document.get("period_label"):
            if series_document["period_label"] is TITLE_VALUE_UNAVAILABLE:
                return TITLE_VALUE_UNAVAILABLE
            return str(series_document["period_label"])
        if series_document.get("statement_date"):
            return period_label(
                date.fromisoformat(str(series_document["statement_date"])),
                expectation.cadence,
            )
        return None
    if expectation.cadence is not None:
        return period_label(document.created, expectation.cadence)
    return None


def _subject_from_any_of(
    allowed_tag_ids: list[int],
    assigned_tag_ids: list[int],
    tag_names: dict[int, str],
    *,
    multiple: str = "ask",
    separator: str = " & ",
) -> object:
    matches = sorted(set(allowed_tag_ids) & set(assigned_tag_ids))
    if not matches:
        return None
    if (len(matches) != 1 and multiple == "ask") or any(
        not tag_names.get(tag_id) for tag_id in matches
    ):
        return TITLE_VALUE_UNAVAILABLE
    names = sorted(
        (tag_leaf_name(tag_names, tag_id) for tag_id in matches),
        key=lambda value: (value.casefold(), value),
    )
    return separator.join(names)


def _snapshot(
    title: str,
    tag_ids: list[int],
    document_type_id: int | None,
    tag_names: dict[int, str],
    document_type_names: dict[int, str],
) -> DocumentMetadataSnapshot:
    return DocumentMetadataSnapshot(
        title=title,
        tag_ids=tag_ids,
        tag_names=[tag_names.get(tag_id, str(tag_id)) for tag_id in tag_ids],
        document_type_id=document_type_id,
        document_type_name=(
            document_type_names.get(document_type_id) if document_type_id is not None else None
        ),
    )


def policy_operation_id(
    operation: PolicyPatchOperation,
    *,
    signing_key: str | None = None,
) -> str:
    """Return the stable integrity identifier for an exact preview operation."""
    canonical = json.dumps(operation.model_dump(mode="json"), sort_keys=True, separators=(",", ":"))
    if signing_key is not None:
        return hmac.new(
            signing_key.encode("utf-8"),
            canonical.encode("utf-8"),
            hashlib.sha256,
        ).hexdigest()
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()
