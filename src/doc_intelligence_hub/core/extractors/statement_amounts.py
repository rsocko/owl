"""Conservative extraction of labeled credit card statement balances."""

import re

_CREDIT_CARD_SIGNAL = re.compile(
    r"\b(?:credit\s+card|card\s*member|card\s*holder)\b", re.IGNORECASE
)
_MINIMUM_PAYMENT_SIGNAL = re.compile(r"\bminimum\s+(?:payment|amount)\b", re.IGNORECASE)
_STATEMENT_BALANCE = re.compile(
    r"(?<!previous )(?<!prior )(?<!last )(?<!opening )"
    r"\b(?:new\s+balance|statement\s+(?:balance|amount)|balance\s+on\s+this\s+statement)"
    r"[ \t]*:?[ \t]*(?:\r?\n[ \t]*)?(?:\$[ \t]*)?"
    r"(?P<amount>(?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})"
    r"(?![\d.,])(?!(?:[ \t]*(?:CR|credit)\b))",
    re.IGNORECASE,
)

CREDIT_CARD_AMOUNT_INSTRUCTION = (
    "For a credit card statement, the document amount is the current statement balance "
    "(also called new balance), not the minimum payment due, previous balance, current "
    "account balance, or credit limit. Identify the document from its content or available "
    "metadata, and use the explicitly labeled statement or new balance. If it is missing, "
    "unclear, or conflicting, return null rather than substituting the minimum payment."
)


def credit_card_statement_amount(document: dict) -> tuple[bool, float | None]:
    """Identify card statements and extract an unambiguous labeled statement balance."""
    tags = document.get("tag_names", document.get("tags", [])) or []
    text = "\n".join(
        str(value or "")
        for value in (
            document.get("title"),
            document.get("document_type_name", document.get("document_type")),
            " ".join(str(tag) for tag in tags),
            document.get("content"),
        )
    )
    matches = list(_STATEMENT_BALANCE.finditer(text))
    is_card = bool(_CREDIT_CARD_SIGNAL.search(text)) or bool(
        matches and _MINIMUM_PAYMENT_SIGNAL.search(text)
    )
    if not is_card:
        return False, None
    amounts = {float(match.group("amount").replace(",", "")) for match in matches}
    return True, amounts.pop() if len(amounts) == 1 else None
