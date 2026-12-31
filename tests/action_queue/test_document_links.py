"""Tests for the single link between two documents set from the comparison view."""

from unittest.mock import patch

import pytest

from doc_intelligence_hub.modules.action_queue.obligations import associate_pay_action
from doc_intelligence_hub.modules.triage.document_links import get_document_link, set_document_link
from doc_intelligence_hub.modules.triage.relationships import list_document_relationships

from .test_obligations import _pay_action, db  # noqa: F401

MODULE = "doc_intelligence_hub.modules.triage"


@pytest.fixture()
def tags():
    with (
        patch(f"{MODULE}.duplicates.set_duplicate_tag") as merged,
        patch(f"{MODULE}.document_links.set_duplicate_tag") as unlinked,
        patch(f"{MODULE}.duplicates.get_document_metadata", return_value=None),
        patch(f"{MODULE}.document_links.get_document_metadata", return_value=None),
        patch(f"{MODULE}.duplicates._transfer_eob_links"),
    ):
        yield merged, unlinked


def _two_bills(session):
    original = _pay_action(1, "Utility invoice")
    copy = _pay_action(2, "Utility invoice scan", amount=104.0)
    for action in (original, copy):
        session.add(action)
        session.flush()
        associate_pay_action(session, action, {"id": action.document_id, "title": action.title})
    session.commit()
    return original, copy


def test_duplicate_folds_the_copys_bill_and_undo_restores_it(db, tags):  # noqa: F811
    merged, unlinked = tags
    original, copy = _two_bills(db)

    link = set_document_link(1, 2, "duplicate", 1)

    assert (link["link_type"], link["source_document_id"]) == ("duplicate", 1)
    merged.assert_called_once_with(2, 1)
    db.expire_all()
    assert copy.superseded_by_action_id == original.id
    assert copy.action_ready is False
    assert (original.status, copy.status) == ("pending", "pending")

    link = set_document_link(1, 2, "none")

    assert link["link_type"] == "none"
    assert link["pair"]["status"] == "not_duplicate"
    unlinked.assert_called_once_with(2, 1, present=False)
    db.expire_all()
    assert copy.superseded_by_action_id is None
    assert copy.obligation_id != original.obligation_id


def test_changing_the_link_type_replaces_the_previous_one(db, tags):  # noqa: F811
    set_document_link(1, 2, "follows", 2)
    set_document_link(1, 2, "duplicate", 2)

    assert list_document_relationships(1) == []
    assert get_document_link(2, 1)["link_type"] == "duplicate"

    link = set_document_link(1, 2, "supersedes", 1)

    assert (link["link_type"], link["source_document_id"]) == ("supersedes", 1)
    assert [row["relationship_type"] for row in list_document_relationships(1)] == ["supersedes"]


def test_link_rejects_a_primary_outside_the_pair(db, tags):  # noqa: F811
    with pytest.raises(ValueError):
        set_document_link(1, 2, "duplicate", 3)
    with pytest.raises(ValueError):
        set_document_link(1, 1, "related")
