"""Rule-based fallback analyzer for when Ollama is unavailable.

Creates basic action items from document metadata (title, correspondent, tags)
using keyword matching and heuristics. Less accurate than LLM analysis but
ensures the pipeline still produces useful results without AI.
"""

import re
from datetime import date, datetime, timedelta

from doc_intelligence_hub.core.extractors.correction_hints import pick_nearest_to_anchor

from .analyzer import (
    _OUTSTANDING_PAYMENT_REQUEST,
    _normalize_cta,
    credit_card_statement_amount,
    normalize_extracted_data,
    receipt_classification_result,
    received_check_classification_result,
)

# Field name used for stored correction hints on the extracted dollar amount. Matches
# the field name the companion metadata-correction allowlist (issue #172) is expected
# to use once it adds amount corrections.
_AMOUNT_HINT_FIELD = "document_amount"


def _get_amount_hint_anchor(correspondent: str) -> str | None:
    """Best-effort lookup of a stored correspondent+field label anchor.

    Wrapped in a broad except so a database hiccup (or the triage DB not being
    configured in this process) never breaks rule-based extraction, which must
    always be able to run standalone.
    """
    if not correspondent:
        return None
    try:
        from doc_intelligence_hub.modules.triage.database import get_latest_label_anchor

        return get_latest_label_anchor(correspondent, _AMOUNT_HINT_FIELD)
    except Exception:
        return None


# Keyword patterns for action type detection
_PAY_KEYWORDS = re.compile(
    r"\b(invoice|bill|payment\s*due|balance\s*due|amount\s*due|"
    r"pay\s*by|remit|overdue|past\s*due|total\s*due|account\s*balance|"
    r"minimum\s*payment|autopay|payment\s*plan|installment|"
    r"copay|co[\s-]?pay|deductible|premium\s*due|"
    r"utility|electric|gas|water|sewer|trash|internet|cable|"
    r"mortgage|rent|loan\s*payment|tuition|assessment)\b",
    re.IGNORECASE,
)
_RESPOND_KEYWORDS = re.compile(
    r"\b(respond|reply|action\s*required|rsvp|confirm|"
    r"please\s*call|contact\s*us|follow[\s-]?up|signature\s*required|"
    r"verification\s*needed|verify\s*your|update\s*your\s*information|"
    r"authorization\s*required|"
    r"jury\s*duty|summons|subpoena|citation)\b",
    re.IGNORECASE,
)
_SCHEDULE_KEYWORDS = re.compile(
    r"\b(appointment|renewal|schedule|expires?|expir(ation|ing)|"
    r"renew\s*by|deadline|due\s*date|"
    r"annual\s*review|open\s*enrollment|re[\s-]?enroll|"
    r"registration|license\s*renewal|inspection\s*due|"
    r"maintenance|service\s*due|recall|warranty)\b",
    re.IGNORECASE,
)
_REVIEW_KEYWORDS = re.compile(
    r"\b(notice|policy|contract|agreement|terms|"
    r"important\s*information|review|update|change|"
    r"explanation\s*of\s*benefits|eob|claim\s*summary|"
    r"coverage\s*change|benefit\s*change|rate\s*change|"
    r"privacy\s*notice|hipaa|disclosure|amendment|"
    r"tax\s*assessment|property\s*assessment|zoning)\b",
    re.IGNORECASE,
)
_INFORMATIONAL_KEYWORDS = re.compile(
    r"\b(receipt|confirmation|summary|record|tax\s*form|"
    r"w[\-\s]?2|1099|w[\-\s]?4|1098|k[\-\s]?1|"
    r"statement\s*of|proof\s*of|certificate|"
    r"annual\s*statement|year[\s-]?end|quarterly\s*report|"
    r"closing\s*disclosure|settlement\s*statement|title\s*report|"
    r"vaccination|immunization|lab\s*results?|diagnosis|"
    r"prescription|referral|discharge\s*summary|"
    r"for\s*your\s*records|keep\s*for|retain|archive|"
    r"no\s*action\s*needed|informational\s*only|fyi)\b",
    re.IGNORECASE,
)
_SIGN_KEYWORDS = re.compile(
    r"\b(sign\s*here|signature\s*required|notarize|witness|"
    r"consent\s*form|authorization\s*form|power\s*of\s*attorney|"
    r"affidavit|declaration|acknowledgment)\b",
    re.IGNORECASE,
)
_TASK_KEYWORDS = re.compile(
    r"\b(create\s*(an?\s*)?account|register|enroll|activate|set\s*up|"
    r"log\s*in|go\s*online|download|install|update\s*your|"
    r"transfer|submit|complete\s*form)\b",
    re.IGNORECASE,
)
_CANCEL_KEYWORDS = re.compile(
    r"\b(cancel|cancellation|opt[\s-]?out|unsubscribe|terminate|"
    r"discontinue|close\s*(my\s*)?account|end\s*service|"
    r"stop\s*auto[\s-]?pay|withdrawal|do\s*not\s*renew)\b",
    re.IGNORECASE,
)
_RENEW_KEYWORDS = re.compile(
    r"\b(renew(al)?|subscription\s*(due|expir)|membership\s*(due|expir)|"
    r"auto[\s-]?renew|annual\s*fee\s*due|license\s*renewal|"
    r"re[\s-]?enroll|re[\s-]?register|reinstate|continuation)\b",
    re.IGNORECASE,
)
# Amount extraction
_AMOUNT_PATTERN = re.compile(r"\$\s*([\d,]+\.?\d{0,2})")

# Date extraction (simple patterns)
_DATE_PATTERN = re.compile(r"\b(\d{1,2})[/\-](\d{1,2})[/\-](20\d{2})\b")
_LABELED_DUE_DATE = re.compile(
    r"\b(?:payment\s+due(?:\s+date|\s+by)?|due\s+date|pay\s+by)\s*[:\-]?\s*"
    r"(?P<date>\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/\-]\d{1,2}[/\-]\d{4}|"
    r"(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|"
    r"Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|"
    r"Dec(?:ember)?)\s+\d{1,2},?\s+\d{4})\b",
    re.IGNORECASE,
)
_URL_PATTERN = re.compile(r"(?i)\b(?:https?://|www\.)[^\s<>{}\[\]\"']+")
_EMAIL_PATTERN = re.compile(r"\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b", re.IGNORECASE)


class RuleBasedAnalyzer:
    """Fallback analyzer using keyword matching and heuristics."""

    def analyze_document(self, document: dict) -> dict | None:
        """Analyze a document using rules only (no LLM needed).

        Returns the same format as OllamaAnalyzer for compatibility.
        """
        receipt_result = received_check_classification_result(
            document
        ) or receipt_classification_result(document)
        if receipt_result:
            return receipt_result

        title = document.get("title", "")
        content = document.get("content", "")
        correspondent = str(document.get("correspondent_name", document.get("correspondent", "")))
        tags = document.get("tag_names", document.get("tags", []))

        # Combine title and first 2000 chars of content for analysis
        text = f"{title}\n{correspondent}\n{content[:2000]}"

        # Detect action type
        action_type, confidence = self._detect_action_type(text, tags)
        loan_identifiers = {
            identifier.lower()
            for identifier in re.findall(
                r"\bloan\s*(?:number|no\.?|#|id)\s*[:#]?\s*([A-Z0-9][\w-]+)",
                content,
                re.IGNORECASE,
            )
        }
        if len(loan_identifiers) > 1:
            # This fallback cannot associate installment details with individual loans.
            action_type, confidence = "REVIEW", 50

        if action_type is None:
            return {
                "actions": [],
                "document_assessment": {
                    "primary_action_index": 0,
                    "correspondent": correspondent or None,
                    "overall_confidence": confidence,
                    "requires_action": False,
                    "reasoning": (
                        "Rule-based: informational document or no clear real-world action found"
                    ),
                    "text_quality": "fair",
                    "extracted_data": {},
                },
            }

        # Extract amount if it looks like a bill
        amount = None
        if action_type == "PAY":
            is_card, statement_amount = credit_card_statement_amount(document)
            amount = statement_amount if is_card else self._extract_amount(text, correspondent)

        # Extract due date
        due_date = self._extract_due_date(f"{title}\n{content}")

        # Determine urgency
        urgency = self._determine_urgency(text, due_date)

        # Build action title
        action_title = self._build_title(action_type, title, correspondent, amount)
        urls = self._extract_urls(text)
        extracted_data = normalize_extracted_data(
            {
                "account_number": None,
                "payment_url": urls[0] if action_type == "PAY" and urls else None,
                "phone": None,
                "email": self._extract_email(text),
                "reference_number": None,
                "links": [
                    {
                        "url": url,
                        "label": "Pay online"
                        if action_type == "PAY" and index == 0
                        else "Open document link",
                        "purpose": "payment" if action_type == "PAY" and index == 0 else "other",
                    }
                    for index, url in enumerate(urls)
                ],
            }
        )
        action_payload = {
            "action_type": action_type,
            "title": action_title,
            "summary": f"Auto-detected from document metadata (rule-based, no AI). Correspondent: {correspondent or 'unknown'}",
            "due_date": due_date.isoformat() if due_date else None,
            "amount": amount,
            "urgency": urgency,
            "confidence": confidence,
        }
        action_payload["recommended_cta"] = _normalize_cta(
            None, action_payload, {"extracted_data": extracted_data}
        )

        return {
            "actions": [action_payload],
            "document_assessment": {
                "primary_action_index": 0,
                "correspondent": correspondent or None,
                "overall_confidence": confidence,
                "requires_action": True,
                "reasoning": f"Rule-based fallback (Ollama unavailable). Detected {action_type} from keywords.",
                "text_quality": "fair",
                "extracted_data": extracted_data,
            },
        }

    def _extract_urls(self, text: str) -> list[str]:
        """Extract up to eight distinct web URLs from OCR text."""
        urls: list[str] = []
        for match in _URL_PATTERN.findall(text):
            url = match.rstrip(".,;:!?)\"]}'")
            if url not in urls:
                urls.append(url)
            if len(urls) == 8:
                break
        return urls

    def _extract_email(self, text: str) -> str | None:
        """Extract the first contact email address."""
        match = _EMAIL_PATTERN.search(text)
        return match.group(0) if match else None

    def _detect_action_type(self, text: str, tags: list) -> tuple[str | None, int]:
        """Return (action_type, confidence) based on keyword matching."""
        scores = {
            "PAY": len(_PAY_KEYWORDS.findall(text)) * 20,
            "RESPOND": len(_RESPOND_KEYWORDS.findall(text)) * 18,
            "SCHEDULE": len(_SCHEDULE_KEYWORDS.findall(text)) * 15,
            "REVIEW": len(_REVIEW_KEYWORDS.findall(text)) * 12,
            "SIGN": len(_SIGN_KEYWORDS.findall(text)) * 18,
            "TASK": len(_TASK_KEYWORDS.findall(text)) * 15,
            "CANCEL": len(_CANCEL_KEYWORDS.findall(text)) * 18,
            "RENEW": len(_RENEW_KEYWORDS.findall(text)) * 17,
        }
        if _OUTSTANDING_PAYMENT_REQUEST.search(text):
            scores["PAY"] += 25

        # Boost from tags
        tag_str = " ".join(str(t) for t in tags).lower()
        if "bill" in tag_str or "invoice" in tag_str:
            scores["PAY"] += 30
        if "inbox" in tag_str or "todo" in tag_str:
            scores["REVIEW"] += 15
        if "medical" in tag_str or "health" in tag_str or "eob" in tag_str:
            scores["REVIEW"] += 20
        if "legal" in tag_str or "contract" in tag_str:
            scores["SIGN"] += 15
        if "insurance" in tag_str:
            scores["REVIEW"] += 15
            scores["PAY"] += 10

        # Find best match
        best_type = max(scores, key=scores.get)
        best_score = scores[best_type]
        informational_score = len(_INFORMATIONAL_KEYWORDS.findall(text)) * 12

        # Confidence is capped at 70 for rule-based (always less certain than AI)
        confidence = min(70, max(15, best_score))

        if best_score == 0 or (
            informational_score >= best_score and not _OUTSTANDING_PAYMENT_REQUEST.search(text)
        ):
            return None, min(70, max(15, informational_score))

        return best_type, confidence

    def _extract_amount(self, text: str, correspondent: str = "") -> float | None:
        """Extract a dollar amount from text.

        Prefers the candidate positioned nearest a stored correspondent+field label
        anchor (from past corrections/confirmations — see issue #171) when one exists
        and there's more than one candidate to choose from. Otherwise falls back to
        the naive "largest amount" heuristic (likely the total due).
        """
        matches = list(_AMOUNT_PATTERN.finditer(text))
        if not matches:
            return None

        amounts: list[float] = []
        candidates: list[tuple[int, float]] = []
        for m in matches:
            try:
                value = float(m.group(1).replace(",", ""))
            except ValueError:
                continue
            amounts.append(value)
            candidates.append((m.start(), value))
        if not amounts:
            return None

        if len(candidates) > 1:
            anchor = self._get_amount_hint_anchor(correspondent)
            if anchor:
                biased = pick_nearest_to_anchor(text, candidates, anchor)
                if biased is not None:
                    return biased

        # Naive fallback: return the largest amount (likely the total due)
        return max(amounts)

    def _get_amount_hint_anchor(self, correspondent: str) -> str | None:
        return _get_amount_hint_anchor(correspondent)

    def _extract_due_date(self, text: str) -> date | None:
        """Prefer an explicitly labeled due date over other document dates."""
        for match in _LABELED_DUE_DATE.finditer(text):
            value = match.group("date").replace(",", "")
            for date_format in ("%Y-%m-%d", "%m/%d/%Y", "%m-%d-%Y", "%B %d %Y", "%b %d %Y"):
                try:
                    return datetime.strptime(value, date_format).date()
                except ValueError:
                    continue

        matches = _DATE_PATTERN.findall(text)
        today = date.today()
        for month, day, year in matches:
            try:
                d = date(int(year), int(month), int(day))
                # Only consider dates within reasonable range
                if today - timedelta(days=90) <= d <= today + timedelta(days=365):
                    return d
            except ValueError:
                continue
        return None

    def _determine_urgency(self, text: str, due_date: date | None) -> str:
        """Determine urgency from keywords and due date."""
        text_lower = text.lower()
        if any(
            w in text_lower for w in ["final notice", "collection", "legal", "immediate", "overdue"]
        ):
            return "CRITICAL"
        if due_date:
            days_until = (due_date - date.today()).days
            if days_until < 0:
                return "CRITICAL"
            if days_until <= 7:
                return "HIGH"
            if days_until <= 30:
                return "MEDIUM"
            return "LOW"
        if any(w in text_lower for w in ["urgent", "asap", "immediately"]):
            return "HIGH"
        return "MEDIUM"

    def _build_title(
        self, action_type: str, title: str, correspondent: str, amount: float | None
    ) -> str:
        """Build a concise action title."""
        correspondent = str(correspondent) if correspondent else ""
        # If correspondent is just a numeric ID, prefer the title instead
        is_name = correspondent and not correspondent.isdigit()
        parts = []
        if action_type == "PAY":
            parts.append("Pay")
            if is_name:
                parts.append(correspondent)
            elif title:
                parts.append(title[:40])
            if amount:
                parts.append(f"— ${amount:,.2f}")
        elif action_type == "RESPOND":
            parts.append("Respond to")
            parts.append(correspondent if is_name else title[:40])
        elif action_type == "SCHEDULE":
            parts.append("Schedule/Renew:")
            parts.append(title[:50] if title else correspondent or "Unknown")
        else:
            parts.append(f"{action_type}:")
            parts.append(title[:50] if title else correspondent or "Unknown document")

        return " ".join(parts)
