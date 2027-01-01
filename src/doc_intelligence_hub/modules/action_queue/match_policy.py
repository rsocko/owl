"""OWL's ranking policy for TYRION transaction candidates.

A payment for a bill cannot predate the bill, so earlier transactions are hidden.
The remaining candidates are ordered by TYRION's score adjusted for payment timing,
Monarch category, and linked payee.
"""

from __future__ import annotations

from collections.abc import Collection, Mapping
from dataclasses import dataclass, field
from datetime import date, timedelta

# Used only when a document has a due date but no document date.
FALLBACK_LOOKBACK_DAYS = 45

_CONFIGURED_CATEGORY_BOOST = 800
_LEARNED_CATEGORY_BOOST = 500
_LINKED_PAYEE_BOOST = 1200
_LEARNED_PAYEE_BOOST = 300


def normalize_payee(value: str) -> str:
    return " ".join(value.split()).casefold()


@dataclass(frozen=True)
class MatchPreferences:
    bill_date: date | None = None
    due_date: date | None = None
    # A start date the operator typed into Find more; it may widen the search backwards.
    explicit_start: date | None = None
    # Transactions the operator already recorded are never hidden.
    protected_refs: Collection[str] = field(default_factory=frozenset)
    category_ids: Collection[str] = field(default_factory=frozenset)
    learned_category_ids: Collection[str] = field(default_factory=frozenset)
    category_by_ref: Mapping[str, str] = field(default_factory=dict)
    payee_refs: Collection[str] = field(default_factory=frozenset)
    payee_names: Collection[str] = field(default_factory=frozenset)
    learned_payee_names: Collection[str] = field(default_factory=frozenset)

    @property
    def earliest_date(self) -> date | None:
        floor = self.bill_date
        if floor is None and self.due_date is not None:
            floor = self.due_date - timedelta(days=FALLBACK_LOOKBACK_DAYS)
        if floor is not None and self.explicit_start is not None:
            return min(floor, self.explicit_start)
        return floor


def _timing_points(transaction_date: date, preferences: MatchPreferences) -> int:
    due = preferences.due_date
    if due is not None:
        if transaction_date <= due:
            return 1500 - 10 * min((due - transaction_date).days, 30)
        return max(1000 - 40 * (transaction_date - due).days, -1500)
    if preferences.bill_date is None:
        return 0
    return max(1500 - 30 * abs((transaction_date - preferences.bill_date).days), -1500)


def _relevance(candidate, preferences: MatchPreferences) -> int:
    score = candidate.score_basis_points + _timing_points(candidate.transaction_date, preferences)
    category = preferences.category_by_ref.get(candidate.transaction_ref)
    if category in preferences.category_ids:
        score += _CONFIGURED_CATEGORY_BOOST
    elif category in preferences.learned_category_ids:
        score += _LEARNED_CATEGORY_BOOST
    payee = normalize_payee(candidate.payee)
    if (
        getattr(candidate, "payee_ref", None) in preferences.payee_refs
        or payee in preferences.payee_names
    ):
        score += _LINKED_PAYEE_BOOST
    elif payee in preferences.learned_payee_names:
        score += _LEARNED_PAYEE_BOOST
    return score


def apply_match_policy(response, preferences: MatchPreferences, *, limit: int | None = None):
    """Return ``(response, hidden_count)`` with candidates filtered and re-ranked."""
    floor = preferences.earliest_date
    eligible = [
        candidate
        for candidate in response.candidates
        if floor is None
        or candidate.transaction_date >= floor
        or candidate.transaction_ref in preferences.protected_refs
    ]
    hidden = len(response.candidates) - len(eligible)
    ordered = sorted(
        eligible,
        key=lambda candidate: (-_relevance(candidate, preferences), candidate.rank),
    )
    if limit is not None:
        protected = [
            candidate
            for candidate in ordered[limit:]
            if candidate.transaction_ref in preferences.protected_refs
        ]
        ordered = ordered[: max(limit - len(protected), 0)] + protected
    if [item.transaction_ref for item in ordered] == [
        item.transaction_ref for item in response.candidates
    ]:
        return response, hidden

    payload = response.model_dump(by_alias=True, mode="json")
    by_ref = {item["transactionRef"]: item for item in payload["candidates"]}
    payload["candidates"] = [
        {**by_ref[item.transaction_ref], "rank": rank, "scoreGapBasisPoints": None}
        for rank, item in enumerate(ordered, start=1)
    ]
    top_ref = ordered[0].transaction_ref if ordered else None

    # A suggestion that is filtered out, or no longer first, is no longer a suggestion.
    if "disposition" in payload:
        if not ordered:
            payload["disposition"] = "noCandidates"
            payload["advisoryTransactionRef"] = None
        elif payload["disposition"] == "suggested" and payload["advisoryTransactionRef"] != top_ref:
            payload["disposition"] = "ambiguous"
            payload["advisoryTransactionRef"] = None
        if len(ordered) < len(eligible):
            payload["searchContext"]["resultsTruncated"] = True
    elif not ordered:
        payload.update(matchStatus="noMatch", paymentStatus="unmatched")
        payload["selectedTransactionRef"] = None
    elif payload["matchStatus"] == "matched" and payload["selectedTransactionRef"] != top_ref:
        payload.update(matchStatus="ambiguous", paymentStatus="ambiguous")
        payload["selectedTransactionRef"] = None
    return type(response).model_validate(payload), hidden


def hidden_notice(hidden: int) -> str | None:
    if not hidden:
        return None
    plural = "transaction" if hidden == 1 else "transactions"
    return f"{hidden} {plural} dated before this document could be paid were hidden."
