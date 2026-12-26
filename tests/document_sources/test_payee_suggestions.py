from datetime import UTC, datetime
from types import SimpleNamespace
from unittest.mock import Mock

from doc_intelligence_hub.modules.document_sources.models import DocumentSource
from doc_intelligence_hub.modules.document_sources.payee_suggestions import payee_suggestions


def _item(identifier, name, *, active=True, account=None, correspondent=99):
    return SimpleNamespace(
        id=identifier,
        display_hint=name,
        active=active,
        mappings=[SimpleNamespace(correspondent_id=correspondent, account_candidate_id=account)],
        classification="regular",
        source_as_of="2026-01-01",
        reviewed_at=None,
        document_decision="unknown",
    )


def test_suggestions_rank_account_evidence_and_resurface_stronger_basis():
    source = DocumentSource(
        correspondent_id=42,
        current_name="Harbor Bank",
        review_state="needs_review",
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    items = [
        _item("name", "Harbor Bank Credit Card"),
        _item("account", "Different merchant", account="linked"),
        _item("inactive", "Harbor Bank", active=False),
        _item("already", "Harbor Bank", correspondent=42),
    ]
    service = SimpleNamespace(list_queue=Mock(side_effect=lambda **kw: items[kw["offset"] :]))
    result = payee_suggestions(service, source, {"linked"}, {("account", "name_only")})
    assert [(item["id"], item["basis"]) for item in result["suggestions"]] == [
        ("account", "linked_account"),
        ("name", "name_only"),
    ]
    assert (
        payee_suggestions(service, source, {"linked"}, {("account", "linked_account")})[
            "suggestions"
        ][0]["id"]
        == "name"
    )


def test_suggestions_scan_pages_before_capping_and_apply_dismissals_first():
    source = DocumentSource(
        correspondent_id=42,
        current_name="Harbor Bank",
        review_state="needs_review",
        created_at=datetime.now(UTC),
        updated_at=datetime.now(UTC),
    )
    items = [_item(str(i), "Harbor Bank") for i in range(510)]
    service = SimpleNamespace(
        list_queue=Mock(side_effect=lambda **kw: items[kw["offset"] : kw["offset"] + kw["limit"]])
    )
    dismissed = {(str(i), "name_only") for i in range(500)}
    result = payee_suggestions(service, source, set(), dismissed)
    assert len(result["suggestions"]) == 10
    assert not result["limited"]
    assert service.list_queue.call_count == 2
