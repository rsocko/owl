from datetime import UTC, date, datetime

from doc_intelligence_hub.modules.statements.correspondent_analysis import (
    analyze_correspondent_policy,
    period_label,
)
from doc_intelligence_hub.modules.statements.correspondent_models import (
    Cadence,
    CadenceAnchor,
    CandidateOverride,
)
from doc_intelligence_hub.modules.statements.models import DocumentRecord


def test_six_month_period_labels_follow_anchor_across_years() -> None:
    cadence = Cadence(frequency="semi_annual", anchor=CadenceAnchor(version=1, month=11))
    assert period_label(date(2026, 1, 15), cadence) == "2026-H1"
    assert period_label(date(2026, 5, 15), cadence) == "2026-H1"
    assert period_label(date(2026, 11, 15), cadence) == "2026-H2"


def _document(
    document_id: int,
    title: str,
    created: date,
    *,
    document_type_id: int = 3,
    document_type: str = "Statement",
    tag_ids: list[int] | None = None,
    tags: list[str] | None = None,
    tag_parents: dict[int, str] | None = None,
) -> DocumentRecord:
    return DocumentRecord(
        id=document_id,
        title=title,
        correspondent_id=42,
        correspondent_name="Example Bank",
        document_type_id=document_type_id,
        document_type=document_type,
        created=created,
        tag_ids=tag_ids or [7],
        tags=tags or ["Finance"],
        tag_parents=tag_parents or {},
    )


def test_analyzes_monthly_series_with_explainable_policy() -> None:
    documents = [
        _document(
            month,
            f"Example Bank Checking Statement {date(2026, month, 1):%B %Y}",
            date(2026, month, 3),
        )
        for month in range(1, 5)
    ]

    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [
            {
                "id": "checking",
                "name": "Checking",
                "correspondent_id": 42,
                "correspondent_name": "Example Bank",
            }
        ],
        analyzed_at=datetime(2026, 5, 1, tzinfo=UTC),
    )

    assert result.observed_summary.document_count == 4
    assert result.observed_summary.candidate_series_count == 1
    suggestion = result.suggestions[0]
    assert suggestion.expectation_mode == "recurring"
    assert suggestion.cadence is not None
    assert suggestion.cadence.frequency == "monthly"
    assert suggestion.statement_series_id == "checking"
    assert suggestion.evidence.sample_size == 4
    assert suggestion.evidence.reason_codes == [
        "existing_statement_series",
        "monthly_cadence",
        "paperless_history",
    ]
    assert suggestion.title.convention is not None
    assert suggestion.title.coverage == 1
    assert len(suggestion.title.examples) == 3
    assert suggestion.metadata.policy.all_of == [7]
    assert suggestion.metadata.policy.required_document_type_id == 3
    assert suggestion.acquisition.channel == "unknown"
    assert suggestion.acquisition.reason_codes == ["ingestion_source_unavailable"]


def test_keeps_two_observations_unknown_instead_of_forcing_cadence() -> None:
    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        [
            _document(1, "Example Bank Notice January 2026", date(2026, 1, 10)),
            _document(2, "Example Bank Notice May 2026", date(2026, 5, 10)),
        ],
        [],
    )

    suggestion = result.suggestions[0]
    assert suggestion.expectation_mode == "unknown"
    assert suggestion.cadence is None
    assert suggestion.evidence.reason_codes == [
        "insufficient_cadence_evidence",
        "paperless_history",
    ]


def test_keeps_single_observation_unknown() -> None:
    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        [_document(1, "Example Bank Notice January 2026", date(2026, 1, 10))],
        [],
    )

    assert result.suggestions[0].expectation_mode == "unknown"
    assert result.suggestions[0].evidence.confidence == 0.15


def test_separates_numeric_account_candidates_without_exposing_identifiers() -> None:
    documents = []
    document_id = 1
    for account in (1234, 5678):
        for month in range(1, 4):
            documents.append(
                _document(
                    document_id,
                    f"Checking {account} Statement 2026-{month:02d}",
                    date(2026, month, 3),
                )
            )
            document_id += 1

    result = analyze_correspondent_policy(42, "Example Bank", documents, [])

    assert len(result.suggestions) == 2
    assert {item.series_discriminator for item in result.suggestions} == {
        "Checking (Candidate 1)",
        "Checking (Candidate 2)",
    }
    serialized = result.model_dump_json()
    assert "1234" not in serialized
    assert "5678" not in serialized


def test_confirmed_account_correspondent_link_supports_only_matching_account_groups() -> None:
    documents = [
        _document(1, "Checking 1234 statement", date(2026, 1, 3)).model_copy(
            update={"account_identifier": "ending 1234"}
        ),
        _document(2, "Checking 1234 statement", date(2026, 2, 3)).model_copy(
            update={"account_identifier": "ending 1234"}
        ),
        _document(3, "Savings 9876 statement", date(2026, 1, 3)).model_copy(
            update={"account_identifier": "ending 9876"}
        ),
        _document(4, "Savings 9876 statement", date(2026, 2, 3)).model_copy(
            update={"account_identifier": "ending 9876"}
        ),
    ]

    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [],
        metadata_first=True,
        confirmed_account_suffixes={"1234"},
    )

    mapped = next(
        item
        for item in result.suggestions
        if "confirmed_account_correspondent_match" in item.evidence.reason_codes
    )
    unmapped = next(
        item
        for item in result.suggestions
        if "confirmed_account_correspondent_match" not in item.evidence.reason_codes
    )
    assert mapped.document_ids == [1, 2]
    assert unmapped.document_ids == [3, 4]
    assert mapped.evidence.confidence == unmapped.evidence.confidence


def test_prefers_existing_masked_identifiers_over_title_grouping() -> None:
    documents = [
        _document(
            document_id,
            f"Checking ABC{account} Statement 2026-{month:02d}",
            date(2026, month, 3),
        ).model_copy(update={"account_identifier": f"ending {account}"})
        for document_id, account, month in (
            (1, 1234, 1),
            (2, 1234, 2),
            (3, 5678, 1),
            (4, 5678, 2),
        )
    ]

    result = analyze_correspondent_policy(42, "Example Bank", documents, [])

    assert len(result.suggestions) == 2
    assert {item.series_discriminator for item in result.suggestions} == {
        "Checking (Candidate 1)",
        "Checking (Candidate 2)",
    }
    serialized = result.model_dump_json()
    assert "1234" not in serialized
    assert "5678" not in serialized
    assert "ABC" not in serialized


def test_does_not_split_series_on_unique_document_numbers() -> None:
    documents = [
        _document(
            month,
            f"Utility Invoice {9000 + month} 2026-{month:02d}",
            date(2026, month, 3),
            document_type_id=4,
            document_type="Invoice",
        )
        for month in range(1, 4)
    ]

    result = analyze_correspondent_policy(42, "Utility Co", documents, [])

    assert len(result.suggestions) == 1
    assert result.suggestions[0].expectation_mode == "recurring"


def test_suggests_any_of_policy_for_consistent_tag_family() -> None:
    documents = [
        _document(
            month,
            f"West Street Vet Invoice {date(2026, month, 1):%B %Y}",
            date(2026, month, 15),
            document_type_id=8,
            document_type="Invoice",
            tag_ids=[10, animal_tag],
            tags=["Veterinary", animal_name],
            tag_parents={animal_tag: "DOG"},
        )
        for month, animal_tag, animal_name in (
            (1, 21, "DOG:Quinn"),
            (2, 22, "DOG:Avery"),
            (3, 21, "DOG:Quinn"),
        )
    ]

    result = analyze_correspondent_policy(42, "West Street Vet", documents, [])

    metadata = result.suggestions[0].metadata
    assert metadata.policy.all_of == [10]
    assert metadata.policy.any_of == [21, 22]
    assert metadata.tag_names == {
        10: "Veterinary",
        21: "DOG:Quinn",
        22: "DOG:Avery",
    }
    assert "tag_family_present_on_all_documents" in metadata.reason_codes


def test_curated_series_membership_overrides_title_grouping() -> None:
    documents = [
        _document(1, "Old Checking Label January 2026", date(2026, 1, 3)),
        _document(2, "Renamed Account February 2026", date(2026, 2, 3)),
        _document(3, "Checking 1234 March 2026", date(2026, 3, 3)),
    ]

    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [
            {
                "id": "checking",
                "name": "Household Checking",
                "correspondent_id": 42,
                "correspondent_name": "Example Bank",
                "document_ids": ["1", "2", "3"],
            }
        ],
    )

    assert len(result.suggestions) == 1
    assert result.suggestions[0].statement_series_id == "checking"
    assert result.suggestions[0].series_discriminator == "Household Checking"


def test_paperless_metadata_groups_inconsistent_titles() -> None:
    documents = [
        _document(1, "January download", date(2026, 1, 3)),
        _document(2, "Bank thing from February", date(2026, 2, 3)),
        _document(3, "statement-final-really-final", date(2026, 3, 3)),
    ]

    result = analyze_correspondent_policy(42, "Example Bank", documents, [])

    assert len(result.suggestions) == 1
    assert result.suggestions[0].document_ids == [1, 2, 3]


def test_suggestion_identity_does_not_change_when_titles_change() -> None:
    original = [
        _document(1, "Checking January", date(2026, 1, 3)),
        _document(2, "Checking February", date(2026, 2, 3)),
    ]
    renamed = [
        document.model_copy(update={"title": f"Ad hoc label {document.id}"})
        for document in original
    ]

    original_result = analyze_correspondent_policy(42, "Example Bank", original, [])
    renamed_result = analyze_correspondent_policy(42, "Example Bank", renamed, [])

    assert (
        original_result.suggestions[0].suggestion_key
        == renamed_result.suggestions[0].suggestion_key
    )


def test_document_type_takes_priority_over_conflicting_title_keyword() -> None:
    document = _document(
        1,
        "Invoice copied from portal",
        date(2026, 1, 3),
        document_type_id=3,
        document_type="Statement",
    )

    result = analyze_correspondent_policy(42, "Example Bank", [document], [])

    assert result.suggestions[0].kind == "statement"


def test_same_style_documents_are_grouped_across_document_type_mismatch() -> None:
    documents = [
        _document(1, "Utility Statement January 2026", date(2026, 1, 3)),
        _document(2, "Utility Statement February 2026", date(2026, 2, 3)),
        _document(
            3,
            "Utility Invoice March 2026",
            date(2026, 3, 3),
            document_type_id=4,
            document_type="Invoice",
        ),
    ]

    result = analyze_correspondent_policy(42, "Utility Co", documents, [])

    assert len(result.suggestions) == 1
    suggestion = result.suggestions[0]
    assert suggestion.kind == "statement"
    assert suggestion.document_ids == [1, 2, 3]
    assert suggestion.metadata.dominant_document_type_name == "Statement"
    assert suggestion.metadata.document_type_counts == {"Invoice": 1, "Statement": 2}
    assert suggestion.metadata.document_type_exception_ids == [3]
    assert "document_type_outliers" in suggestion.metadata.reason_codes


def test_curated_series_surfaces_document_type_exception_without_splitting() -> None:
    documents = [
        _document(1, "Old label", date(2026, 1, 3)),
        _document(2, "New label", date(2026, 2, 3)),
        _document(
            3,
            "Portal invoice label",
            date(2026, 3, 3),
            document_type_id=4,
            document_type="Invoice",
        ),
    ]

    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [
            {
                "id": "checking",
                "name": "Household Checking",
                "correspondent_id": 42,
                "correspondent_name": "Example Bank",
                "document_ids": ["1", "2", "3"],
            }
        ],
    )

    assert len(result.suggestions) == 1
    suggestion = result.suggestions[0]
    assert suggestion.statement_series_id == "checking"
    assert suggestion.document_ids == [1, 2, 3]
    assert suggestion.metadata.document_type_exception_ids == [3]


def test_curated_series_membership_overrides_ambiguous_document_kind() -> None:
    documents = [
        _document(
            month,
            f"Account Summary 2026-{month:02d}",
            date(2026, month, 3),
            document_type_id=9,
            document_type="Financial Document",
            tags=["Finance"],
        )
        for month in range(1, 4)
    ]

    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [
            {
                "id": "checking",
                "name": "Household Checking",
                "correspondent_id": 42,
                "correspondent_name": "Example Bank",
                "document_ids": ["1", "2", "3"],
            }
        ],
    )

    assert len(result.suggestions) == 1
    assert result.suggestions[0].kind == "statement"
    assert result.suggestions[0].statement_series_id == "checking"


def test_family_tag_grouping_used_when_no_document_type() -> None:
    documents = [
        _document(
            month,
            f"Vet visit {date(2026, month, 1):%B %Y}",
            date(2026, month, 15),
            document_type_id=None,
            document_type=None,
            tag_ids=[10, animal_tag],
            tags=["Veterinary", animal_name],
            tag_parents={animal_tag: "DOG"},
        )
        for month, animal_tag, animal_name in (
            (1, 21, "DOG:Quinn"),
            (2, 22, "DOG:Avery"),
            (3, 21, "DOG:Quinn"),
        )
    ]

    result = analyze_correspondent_policy(42, "West Street Vet", documents, [])

    assert len(result.suggestions) == 2
    grouped_ids = sorted(suggestion.document_ids for suggestion in result.suggestions)
    assert grouped_ids == [[1, 3], [2]]
    for suggestion in result.suggestions:
        assert "tag_family_match" in suggestion.evidence.reason_codes


def test_candidate_override_merges_documents_across_title_groups() -> None:
    documents = [
        DocumentRecord(
            id=1,
            title="January download",
            correspondent_id=42,
            correspondent_name="Example Bank",
            document_type_id=None,
            document_type=None,
            created=date(2026, 1, 3),
            tag_ids=[],
            tags=[],
        ),
        DocumentRecord(
            id=2,
            title="Completely different label",
            correspondent_id=42,
            correspondent_name="Example Bank",
            document_type_id=None,
            document_type=None,
            created=date(2026, 2, 3),
            tag_ids=[],
            tags=[],
        ),
    ]

    unmerged = analyze_correspondent_policy(42, "Example Bank", documents, [])
    assert len(unmerged.suggestions) == 2

    overrides = {
        1: CandidateOverride(document_id=1, group_key="household-bills"),
        2: CandidateOverride(document_id=2, group_key="household-bills"),
    }
    merged = analyze_correspondent_policy(
        42, "Example Bank", documents, [], candidate_overrides=overrides
    )

    assert len(merged.suggestions) == 1
    suggestion = merged.suggestions[0]
    assert suggestion.document_ids == [1, 2]
    assert "manual_candidate_override" in suggestion.evidence.reason_codes
    assert merged.observed_summary.excluded_document_count == 0


def test_candidate_override_excludes_document_from_suggestions() -> None:
    documents = [
        _document(1, "Checking January", date(2026, 1, 3)),
        _document(2, "Checking February", date(2026, 2, 3)),
        _document(3, "Unrelated junk mail", date(2026, 3, 3)),
    ]
    overrides = {3: CandidateOverride(document_id=3, excluded=True)}

    result = analyze_correspondent_policy(
        42, "Example Bank", documents, [], candidate_overrides=overrides
    )

    assert result.observed_summary.document_count == 2
    assert result.observed_summary.excluded_document_count == 1
    all_document_ids = {
        document_id for suggestion in result.suggestions for document_id in suggestion.document_ids
    }
    assert 3 not in all_document_ids


def test_single_document_title_only_group_flags_low_evidence() -> None:
    document = DocumentRecord(
        id=1,
        title="One-off note",
        correspondent_id=42,
        correspondent_name="Example Bank",
        document_type_id=None,
        document_type=None,
        created=date(2026, 1, 3),
        tag_ids=[],
        tags=[],
    )

    result = analyze_correspondent_policy(42, "Example Bank", [document], [])

    suggestion = result.suggestions[0]
    assert "title_pattern_match" in suggestion.evidence.reason_codes
    assert "single_document_low_evidence" in suggestion.evidence.reason_codes


def test_source_metadata_groups_generic_card_title_variants_but_not_annual_summaries() -> None:
    documents = [
        _document(index, title, date(2026, index, 3), tags=["Credit Card"])
        for index, title in enumerate(
            [
                "Credit Card",
                "Credit Card Stmt",
                "Example Bank Statement",
                "Credit Card Annual Summary",
                "Credit Card Annual Summary",
            ],
            start=1,
        )
    ]
    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [],
        metadata_first=True,
    )
    assert sorted(suggestion.document_ids for suggestion in result.suggestions) == [
        [1, 2, 3],
        [4, 5],
    ]
    assert len({suggestion.suggestion_key for suggestion in result.suggestions}) == 2


def test_account_evidence_does_not_merge_annual_summaries_into_monthly_statements() -> None:
    documents = [
        _document(index, title, date(2026, index, 3)).model_copy(
            update={"account_identifier": "ending 1234"}
        )
        for index, title in enumerate(
            [
                "Card statement",
                "Downloaded statement",
                "Annual summary",
                "Annual summary",
            ],
            start=1,
        )
    ]
    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [],
        metadata_first=True,
    )
    assert sorted(suggestion.document_ids for suggestion in result.suggestions) == [
        [1, 2],
        [3, 4],
    ]


def test_distinct_title_candidates_of_same_type_have_distinct_keys() -> None:
    documents = [
        _document(index, title, date(2026, index, 3))
        for index, title in enumerate(
            [
                "Checking statement",
                "Checking statement",
                "Savings statement",
                "Savings statement",
            ],
            start=1,
        )
    ]
    result = analyze_correspondent_policy(42, "Example Bank", documents, [])
    assert len(result.suggestions) == 2
    assert len({suggestion.suggestion_key for suggestion in result.suggestions}) == 2


def test_source_name_match_is_not_reviewed_membership_and_curated_members_override_noise() -> None:
    documents = [
        _document(index, "Checking statement", date(2026, index, 3)) for index in range(1, 5)
    ]
    result = analyze_correspondent_policy(
        42,
        "Example Bank",
        documents,
        [{"id": "checking", "name": "Checking", "correspondent_id": 42, "document_ids": [1, 2]}],
        metadata_first=True,
        candidate_overrides={1: CandidateOverride(document_id=1, excluded=True)},
    )
    assert result.observed_summary.excluded_document_count == 0
    curated = next(item for item in result.suggestions if item.statement_series_id)
    unreviewed = next(item for item in result.suggestions if not item.statement_series_id)
    assert curated.document_ids == [1, 2]
    assert unreviewed.document_ids == [3, 4]


def test_source_detection_groups_by_type_not_repeated_title_styles() -> None:
    documents = [
        _document(index, title, date(2026, index, 3))
        for index, title in enumerate(
            ["Checking statement", "Checking statement", "Portal download", "Portal download"],
            start=1,
        )
    ]
    result = analyze_correspondent_policy(42, "Example Bank", documents, [], metadata_first=True)
    renamed = [document.model_copy(update={"title": "Arbitrary label"}) for document in documents]
    renamed_result = analyze_correspondent_policy(
        42, "Example Bank", renamed, [], metadata_first=True
    )

    assert len(result.suggestions) == 1
    assert result.suggestions[0].document_ids == [1, 2, 3, 4]
    assert result.suggestions[0].cadence.frequency == "monthly"
    assert result.suggestions[0].suggestion_key == renamed_result.suggestions[0].suggestion_key


def test_source_detection_keeps_distinct_and_conflicting_account_evidence_apart() -> None:
    documents = [
        _document(1, "Checking 1234 statement", date(2026, 1, 3)),
        _document(2, "Download", date(2026, 2, 3)).model_copy(
            update={"account_identifier": "ending 1234"}
        ),
        _document(3, "Checking 9876 statement", date(2026, 1, 3)),
        _document(4, "Checking 9876 statement", date(2026, 2, 3)),
        _document(5, "Checking 9876 statement", date(2026, 3, 3)).model_copy(
            update={"account_identifier": "ending 1234"}
        ),
        _document(6, "Download", date(2026, 3, 3)),
        _document(7, "Portal copy", date(2026, 4, 3)),
        _document(8, "Checking 1234 card 9876", date(2026, 4, 3)),
    ]

    result = analyze_correspondent_policy(42, "Example Bank", documents, [], metadata_first=True)

    assert sorted(item.document_ids for item in result.suggestions) == [
        [1, 2],
        [3, 4],
        [5],
        [6, 7],
        [8],
    ]
    assert "1234" not in result.model_dump_json()
    assert "9876" not in result.model_dump_json()


def test_source_detection_prioritizes_statements_but_keeps_receipts() -> None:
    documents = [
        _document(1, "Receipt A", date(2026, 1, 3), document_type_id=4, document_type="Receipt"),
        _document(2, "Receipt B", date(2026, 2, 3), document_type_id=4, document_type="Receipt"),
        _document(3, "Download", date(2026, 1, 3)),
        _document(4, "Different label", date(2026, 2, 3)),
    ]

    result = analyze_correspondent_policy(42, "Example Bank", documents, [], metadata_first=True)

    assert [(item.kind, item.document_ids) for item in result.suggestions] == [
        ("statement", [3, 4]),
        ("receipt", [1, 2]),
    ]


def test_source_detection_does_not_conflate_full_identifiers_with_same_suffix() -> None:
    documents = [
        _document(1, "Account 1111111111111234", date(2026, 1, 3)),
        _document(2, "Account 2222222222221234", date(2026, 2, 3)),
        _document(3, "Account 1111111111111234", date(2026, 3, 3)),
    ]

    result = analyze_correspondent_policy(42, "Example Bank", documents, [], metadata_first=True)

    assert sorted(item.document_ids for item in result.suggestions) == [[1, 3], [2]]
    assert "1111111111111234" not in result.model_dump_json()
    assert "2222222222221234" not in result.model_dump_json()
