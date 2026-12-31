from datetime import date

import pytest

from doc_intelligence_hub.core.paperless.tags import TagNames
from doc_intelligence_hub.modules.statements.correspondent_models import (
    Cadence,
    DocumentExpectation,
    ExpectationEvidence,
    MetadataPolicy,
    TitleConvention,
)
from doc_intelligence_hub.modules.statements.models import DocumentRecord
from doc_intelligence_hub.modules.statements.policy_evaluation import (
    evaluate_expectation_policy,
    evaluate_expectation_titles,
)


def _expectation(**overrides) -> DocumentExpectation:
    values = {
        "id": "expectation-1",
        "correspondent_id": 42,
        "kind": "statement",
        "statement_series_id": "checking",
        "series_discriminator": "Checking",
        "expectation_mode": "recurring",
        "status": "confirmed",
        "cadence": Cadence(frequency="monthly"),
        "evidence": ExpectationEvidence(source="user"),
        "title_convention": TitleConvention(
            template="{series} - {kind} - {period}",
            date_basis="period",
            example="Checking - Statement - 2026-07",
        ),
        "metadata_policy": MetadataPolicy(
            all_of=[7],
            any_of=[11, 12],
            none_of=[99],
            required_document_type_id=3,
        ),
    }
    values.update(overrides)
    return DocumentExpectation(**values)


def _document(**overrides) -> DocumentRecord:
    values = {
        "id": 101,
        "title": "Old title",
        "correspondent_id": 42,
        "correspondent_name": "Example Bank",
        "document_type_id": 4,
        "document_type": "Invoice",
        "created": date(2026, 7, 3),
        "tag_ids": [10, 99],
        "tags": ["DOG", "Forbidden"],
    }
    values.update(overrides)
    return DocumentRecord(**values)


def test_title_only_preview_never_assumes_other_policy_repairs() -> None:
    preview = evaluate_expectation_titles(
        _expectation(),
        "Example Bank",
        [_document()],
        tag_names={7: "Finance", 10: "DOG", 99: "Old"},
        document_type_names={3: "Statement", 4: "Invoice"},
        confirmed_periods={101: "2026-07"},
    )
    finding = preview.findings[0]
    assert finding.violations == ["title_mismatch"]
    assert finding.operation.patch.model_dump() == {"title": "Checking - Statement - 2026-07"}
    assert finding.proposed.tag_ids == [10, 99]
    assert finding.proposed.document_type_id == 4
    assert "title_context" not in finding.operation.model_dump()
    assert "title_resolution" not in finding.model_dump()


def test_legacy_tag_binding_serializes_without_new_defaults() -> None:
    convention = TitleConvention(
        template="{tag_form}",
        date_basis="document_date",
        example="W-2",
        tag_bindings=[{"name": "form", "parent": "Tax Form", "mode": "leaf"}],
    )
    serialized = convention.model_dump()
    assert serialized["tag_bindings"] == [{"name": "form", "parent": "Tax Form", "mode": "leaf"}]
    assert "subject_binding" not in serialized
    assert TitleConvention.model_validate(serialized).tag_bindings[0].multiple == "ask"


def test_title_review_custom_fields_and_ambiguous_optional_tags() -> None:
    convention = TitleConvention(
        template="{series}{custom_invoice| - %s}{tag_person| (%s)}",
        date_basis="document_date",
        example="Checking - 123 (Avery)",
        custom_field_bindings=[{"name": "invoice", "field_id": 12}],
        tag_bindings=[{"name": "person", "parent": "Family"}],
    )
    expectation = _expectation(title_convention=convention)
    tags = TagNames({1: "Family", 2: "Avery", 3: "Quinn"}, parents={2: 1, 3: 1})

    def preview(document):
        return evaluate_expectation_titles(
            expectation,
            "Bank",
            [document],
            tag_names=tags,
            document_type_names={},
            confirmed_periods={},
        ).findings[0]

    assert (
        preview(
            _document(tag_ids=[2], custom_fields=[{"field": 12, "value": "123"}])
        ).proposed.title
        == "Checking - 123 (Avery)"
    )
    assert preview(_document(tag_ids=[], custom_fields=[])).proposed.title == "Checking"
    assert preview(_document(tag_ids=[2, 3], custom_fields=[])).missing_title_fields == [
        "tag_person"
    ]
    assert preview(_document(tag_ids=[], custom_fields=None)).missing_title_fields == [
        "custom_invoice"
    ]
    assert preview(
        _document(tag_ids=[], custom_fields=[{"field": 12, "value": [1]}])
    ).missing_title_fields == ["custom_invoice"]


def test_title_joins_matching_tags_and_naming_only_subjects() -> None:
    convention = TitleConvention(
        template="{subject}{tag_form| - %s}",
        date_basis="document_date",
        example="Avery & Quinn - 1099, W-2",
        subject_binding={"tag_ids": [2, 3], "multiple": "join", "separator": " & "},
        tag_bindings=[
            {"name": "form", "parent": "Tax Form", "multiple": "join", "separator": ", "}
        ],
    )
    expectation = _expectation(
        title_convention=convention, metadata_policy=MetadataPolicy(any_of=[99])
    )
    tags = TagNames(
        {1: "Family", 2: "Quinn", 3: "Avery", 4: "Tax Form", 5: "W-2", 6: "1099"},
        parents={2: 1, 3: 1, 5: 4, 6: 4},
    )
    finding = evaluate_expectation_titles(
        expectation,
        "Bank",
        [_document(tag_ids=[2, 3, 5, 6])],
        tag_names=tags,
        document_type_names={},
        confirmed_periods={},
    ).findings[0]
    assert finding.proposed.title == "Avery & Quinn - 1099, W-2"
    assert convention.subject_binding.separator == " & "
    assert convention.tag_bindings[0].separator == ", "


@pytest.mark.parametrize(
    ("assigned", "expected", "missing"),
    [
        ([], "Checking", []),
        ([2], "Checking - W-2", []),
        ([3, 2], "Checking - 1099, W-2", []),
        ([2, 99], "Old title", ["tag_form"]),
    ],
)
def test_joined_optional_tag_requires_known_evidence(assigned, expected, missing) -> None:
    convention = TitleConvention(
        template="{series}{tag_form| - %s}",
        date_basis="document_date",
        example="Checking - W-2",
        tag_bindings=[
            {"name": "form", "parent": "Tax Form", "multiple": "join", "separator": ", "}
        ],
    )
    finding = evaluate_expectation_titles(
        _expectation(title_convention=convention),
        "Bank",
        [_document(tag_ids=assigned)],
        tag_names=TagNames({1: "Tax Form", 2: "W-2", 3: "1099"}, parents={2: 1, 3: 1}),
        document_type_names={},
        confirmed_periods={},
    ).findings[0]
    assert finding.proposed.title == expected
    assert finding.missing_title_fields == missing


def test_title_review_requires_review_when_optional_fields_render_empty() -> None:
    expectation = _expectation(
        title_convention=TitleConvention(
            template="{custom_invoice|%s}",
            date_basis="document_date",
            example="123",
            custom_field_bindings=[{"name": "invoice", "field_id": 12}],
        )
    )
    preview = evaluate_expectation_titles(
        expectation,
        "Bank",
        [_document(custom_fields=[])],
        tag_names={},
        document_type_names={},
        confirmed_periods={},
    )
    assert preview.findings[0].missing_title_fields == ["custom_invoice"]
    assert preview.findings[0].unresolved_violations == ["title_missing_fields"]


def test_title_only_preview_uses_confirmed_annual_year() -> None:
    preview = evaluate_expectation_titles(
        _expectation(cadence=Cadence(frequency="annual")),
        "Example Bank",
        [_document()],
        tag_names={},
        document_type_names={},
        confirmed_periods={101: "2025"},
    )
    assert preview.findings[0].operation.patch.title == "Checking - Statement - 2025"


def test_title_only_uses_the_current_paperless_document_type() -> None:
    expectation = _expectation(
        title_convention=TitleConvention(
            template="{document_type} - {series}",
            date_basis="document_date",
            example="Invoice - Checking",
        ),
    )
    preview = evaluate_expectation_titles(
        expectation,
        "Example Bank",
        [_document()],
        tag_names={},
        document_type_names={3: "Statement", 4: "Invoice"},
        confirmed_periods={},
    )
    assert preview.findings[0].operation.patch.model_dump() == {"title": "Invoice - Checking"}


def test_title_only_preview_requires_confirmed_period_and_current_subject() -> None:
    expectation = _expectation(
        title_convention=TitleConvention(
            template="{period} - {subject}", date_basis="period", example="2026-07 - Quinn"
        ),
        metadata_policy=MetadataPolicy(any_of=[11]),
    )
    preview = evaluate_expectation_titles(
        expectation,
        "Example Bank",
        [_document(tag_ids=[10])],
        tag_names={10: "DOG", 11: "DOG:Quinn"},
        document_type_names={4: "Invoice"},
        confirmed_periods={},
    )
    finding = preview.findings[0]
    assert finding.missing_title_fields == ["period", "subject"]
    assert finding.operation.patch.model_dump() == {}


@pytest.mark.parametrize(
    ("tags", "expected", "missing"),
    [
        ([11, 12], "2026 - W-2 for Avery", []),
        ([11, 12, 13], None, ["tag_form"]),
        ([12], None, ["tag_form"]),
    ],
)
def test_title_tag_bindings_require_one_assigned_descendant(tags, expected, missing) -> None:
    expectation = _expectation(
        title_convention=TitleConvention(
            template="2026 - {tag_form} for {tag_person}",
            date_basis="document_date",
            example="2026 - W-2 for Avery",
            tag_bindings=[
                {"name": "form", "parent": "Tax Form", "mode": "leaf"},
                {"name": "person", "parent": "Family", "mode": "leaf"},
            ],
        ),
    )
    preview = evaluate_expectation_titles(
        expectation,
        "Example Bank",
        [_document(tag_ids=tags)],
        tag_names=TagNames(
            {10: "Tax Form", 11: "Tax Form: W-2", 12: "Avery", 13: "Tax Form: 1099", 14: "Family"},
            parents={11: 10, 13: 10, 12: 14},
        ),
        document_type_names={4: "Invoice"},
        confirmed_periods={},
    )
    finding = preview.findings[0]
    assert finding.missing_title_fields == missing
    assert finding.operation.patch.model_dump().get("title") == expected


def test_title_tag_binding_can_preserve_the_full_path() -> None:
    expectation = _expectation(
        title_convention=TitleConvention(
            template="{tag_form}",
            date_basis="document_date",
            example="Tax Form: W-2",
            tag_bindings=[{"name": "form", "parent": "Tax Form", "mode": "full_path"}],
        ),
    )
    preview = evaluate_expectation_titles(
        expectation,
        "Example Bank",
        [_document(tag_ids=[11])],
        tag_names=TagNames({10: "Tax Form", 11: "W-2"}, parents={11: 10}),
        document_type_names={4: "Invoice"},
        confirmed_periods={},
    )
    assert preview.findings[0].operation.patch.model_dump() == {"title": "Tax Form: W-2"}


def test_preview_is_exact_stable_and_does_not_treat_parent_as_any_of_child() -> None:
    expectation = _expectation()
    document = _document()
    kwargs = {
        "tag_names": {7: "Finance", 10: "DOG", 11: "DOG:Quinn", 12: "DOG:Avery", 99: "Old"},
        "document_type_names": {3: "Statement", 4: "Invoice"},
        "series_documents": {101: {"period_label": "2026-07"}},
    }

    first = evaluate_expectation_policy(expectation, "Example Bank", [document], **kwargs)
    second = evaluate_expectation_policy(expectation, "Example Bank", [document], **kwargs)

    assert first == second
    finding = first.findings[0]
    assert finding.violations == [
        "missing_all_of",
        "missing_any_of",
        "forbidden_tags",
        "wrong_document_type",
        "title_mismatch",
    ]
    assert finding.unresolved_violations == ["missing_any_of"]
    assert finding.operation.expected.tag_ids == [10, 99]
    assert finding.proposed.tag_ids == [7, 10]
    assert finding.operation.patch.model_dump() == {
        "title": "Checking - Statement - 2026-07",
        "tags": [7, 10],
        "document_type": 3,
    }


def test_subject_template_requires_one_exact_configured_child_tag() -> None:
    expectation = _expectation(
        kind="invoice",
        statement_series_id=None,
        document_ids=[101],
        cadence=None,
        expectation_mode="irregular",
        title_convention=TitleConvention(
            template="{correspondent} - {subject} - {document_date}",
            date_basis="document_date",
            example="West St. Vet - Quinn - 2026-07-03",
        ),
    )
    document = _document(
        title="West St. Vet invoice",
        correspondent_name="West St. Vet",
        document_type_id=3,
        tag_ids=[10],
        tags=["DOG"],
    )

    preview = evaluate_expectation_policy(
        expectation,
        "West St. Vet",
        [document],
        tag_names={10: "DOG", 11: "DOG:Quinn", 12: "DOG:Avery"},
        document_type_names={3: "Invoice"},
    )

    finding = preview.findings[0]
    assert finding.missing_title_fields == ["subject"]
    assert finding.operation.patch.model_dump() == {"tags": [7, 10]}
    assert "title_missing_fields" in finding.unresolved_violations


def test_overlong_render_is_reported_without_a_title_patch() -> None:
    expectation = _expectation(
        series_discriminator="X" * 120,
        title_convention=TitleConvention(
            template="{series} - {document_date}",
            date_basis="document_date",
            example="Short example",
        ),
        metadata_policy=MetadataPolicy(),
    )
    preview = evaluate_expectation_policy(
        expectation,
        "Example Bank",
        [_document(document_type_id=3, tag_ids=[])],
        tag_names={},
        document_type_names={3: "Statement"},
    )

    finding = preview.findings[0]
    assert finding.violations == ["title_too_long"]
    assert finding.operation.patch.model_dump() == {}


def test_single_any_of_option_is_an_exact_repair() -> None:
    expectation = _expectation(
        title_convention=None,
        metadata_policy=MetadataPolicy(any_of=[11]),
    )
    preview = evaluate_expectation_policy(
        expectation,
        "Example Bank",
        [_document(document_type_id=3, tag_ids=[10])],
        tag_names={10: "DOG", 11: "DOG:Quinn"},
        document_type_names={3: "Statement"},
    )

    finding = preview.findings[0]
    assert finding.violations == ["missing_any_of"]
    assert finding.unresolved_violations == []
    assert finding.operation.patch.model_dump() == {"tags": [10, 11]}


def test_not_expected_policy_cannot_be_evaluated() -> None:
    expectation = _expectation(
        kind="invoice",
        statement_series_id=None,
        document_ids=[101],
        cadence=None,
        expectation_mode="not_expected",
    )

    with pytest.raises(ValueError, match="Not-expected expectations cannot be evaluated"):
        evaluate_expectation_policy(
            expectation,
            "Example Bank",
            [_document()],
            tag_names={},
            document_type_names={},
        )


def test_series_period_uses_statement_date_with_canonical_quarter_format() -> None:
    expectation = _expectation(
        cadence=Cadence(frequency="quarterly"),
        title_convention=TitleConvention(
            template="{series} - {period}",
            date_basis="period",
            example="Checking - 2026-Q4",
        ),
        metadata_policy=MetadataPolicy(),
    )
    preview = evaluate_expectation_policy(
        expectation,
        "Example Bank",
        [_document(title="Old", document_type_id=3, created=date(2027, 1, 5), tag_ids=[])],
        tag_names={},
        document_type_names={3: "Statement"},
        series_documents={101: {"statement_date": "2026-12-31", "period_label": None}},
    )

    assert preview.findings[0].operation.patch.model_dump() == {"title": "Checking - 2026-Q4"}
