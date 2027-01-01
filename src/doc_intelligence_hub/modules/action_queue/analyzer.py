"""Document analyzer — uses shared LLM client via Bifrost gateway."""

from __future__ import annotations

import asyncio
import logging
import re
import time
from datetime import date
from decimal import Decimal, InvalidOperation
from urllib.parse import urlsplit

from doc_intelligence_hub.core.extractors.statement_amounts import credit_card_statement_amount
from doc_intelligence_hub.core.llm import (
    chat_json,
    get_llm_settings,
)
from doc_intelligence_hub.core.llm import (
    health_check as llm_health_check,
)

from .config import settings

logger = logging.getLogger(__name__)

SYSTEM_PROMPT = """You are a document analysis assistant. You analyze documents and extract actionable items.
Respond with ONLY valid JSON — no markdown, no explanation."""

COVERED_PERIOD_FIELD = """  "covered_period": {
    "start_date": "YYYY-MM-DD",
    "end_date": "YYYY-MM-DD",
    "citation": "Exact text copied from the document identifying the covered period"
  } or null,
"""
COVERED_PERIOD_INSTRUCTION = """- When the document explicitly states the period it covers, return its start and end dates
  with an exact supporting quotation from the document content. Return null if either date
  or a supporting quotation is unclear. Never use the issue date, due date, payment date,
  or metadata date as a substitute for a covered period, and do not infer missing dates.
"""

ANALYSIS_PROMPT = """Analyze the following document and extract ALL actionable items.

Return a JSON object with these fields:

{{
  "actions": [
    {{
      "action_type": "PAY|RESPOND|REVIEW|SHARE|SCHEDULE|SIGN|CANCEL|RENEW|DISPUTE|TASK",
      "title": "Short action title (e.g., 'Pay Electric Bill - $142.35')",
      "summary": "One sentence describing what needs to be done",
      "due_date": "YYYY-MM-DD or null if no deadline",
      "amount": 123.45 or null if no monetary amount,
      "item_type": "loan|account or null for a document-wide action",
      "item_identifier": "Exact loan or account identifier for THIS item, or null",
      "currency": "Three-letter currency code or null",
      "paid_date": "YYYY-MM-DD or null; only an actual completed payment date",
      "payment_schedule": "Explicit schedule for THIS item or null",
      "item_evidence": {{
        "item_identifier": "Exact supporting quotation",
        "amount": "Exact supporting quotation",
        "due_date": "Exact supporting quotation",
        "paid_date": "Exact supporting quotation or null"
      }},
      "urgency": "CRITICAL|HIGH|MEDIUM|LOW",
      "confidence": 0-100 (how confident you are in this specific action),
      "recommended_cta": {{
        "id": "pay-online|open-document|call-provider|email-provider|schedule-event|sign-document|share-document|archive|review-document|create-task",
        "label": "Human-readable button label (e.g., 'Pay Online', 'Call Billing')",
        "url": "https://... or null if no URL found in document",
        "phone": "phone number or null",
        "metadata": {{}}
      }}
    }}
  ],
{covered_period_field}\
  "document_assessment": {{
    "primary_action_index": 0,
    "correspondent": "Who sent this document (company/person name)",
    "overall_confidence": 0-100,
    "requires_action": true,
    "reasoning": "Brief explanation of your assessment",
    "text_quality": "good|fair|poor|unreadable",
    "extracted_data": {{
      "account_number": "if found, else null",
      "payment_url": "if found, else null",
      "phone": "if found, else null",
      "email": "actionable contact email if found, else null",
      "reference_number": "if found, else null",
      "links": [
        {{
          "url": "https://...",
          "label": "Short human-readable label",
          "purpose": "payment|portal|form|schedule|support|sign|upload|other"
        }}
      ]
    }}
  }}
}}

IMPORTANT:
{covered_period_instruction}\
- Extract one PAY action per account or loan with an unresolved payment on multi-item statements.
  Statements can contain any number of loans, each with its own loan number, required payment
  amount, payment schedule, and due date. Keep these details on the individual action.
  Never use the total statement amount, total loan balance, or another item's details as the
  required installment amount. Do not create an additional action for the statement total.
  A payment due date is not a paid date. Scheduled payments do not count as completed payments.
  An earlier paid installment does not resolve a newly due installment.
  Return exact supporting item_evidence quotations; missing or ambiguous item details are null.
- Other documents usually have one action; include multiple when they require separate tasks.
- If the document requires NO action (informational receipt, old statement, etc.), set "requires_action": false and return an empty actions array.
- Filing, retaining, or archiving a document is metadata/intake work, not an action. Statements, receipts, tax records, confirmations, reference documents, and "for your records" notices return no action unless the text explicitly requires a separate real-world task.
- PAY requires clear evidence of an unresolved obligation: an amount currently due, a payment request, or an unpaid balance.
- On a statement, assess payment information independently of other sections. If an unresolved payment is required, create a PAY action and use the explicitly stated payment due date as its deadline. A due date alone does not establish that payment is still owed.
- A check payable to the recipient is not a request to pay its issuer. A received check may need depositing, but do not assume it is still undeposited. If direction or a separate payment obligation is unclear, use REVIEW rather than PAY.
- For a credit card PAY action, use the statement balance (also called new balance) as the amount, not the minimum payment, current balance, or credit limit. If the statement balance is not clear, use null.
- DISPUTE requires document-specific evidence of an actual problem and a clear reason to challenge it. Generic billing-error rights, conditional instructions about what to do if a mistake is found, and contact details for disputes are not evidence of a dispute and must not create an action.
- If an actual discrepancy is uncertain or merely suspected, prefer REVIEW over DISPUTE. An unusual amount alone does not establish an error. Do not let dispute instructions obscure a separate payment obligation.
- Receipts, payment confirmations, and successful-transaction notices record completed payments. Return no action for them, even if they contain an amount, payment URL, provider name, or references to a bill or invoice.
- If receipt metadata conflicts with text indicating an outstanding balance or payment request, create a REVIEW action instead of PAY so a person can resolve the contradiction.
- When a receipt refers to a bill or invoice, treat the receipt as reconciliation evidence for that source document; never turn the receipt itself into a new PAY action.
- If the text is unreadable or too garbled, set text_quality to "unreadable" and requires_action to false.

Rules for urgency:
- CRITICAL: Legal threats, final notices, collection actions, expired deadlines
- HIGH: Due within 7 days, or overdue
- MEDIUM: Due within 30 days
- LOW: No deadline, or due in more than 30 days

Rules for action_type:
- PAY: Bills, invoices, payment requests
- RESPOND: Forms, surveys, letters requiring a reply or communication back
- REVIEW: Contracts, policies, notices requiring careful reading before deciding
- SHARE: Tax forms, documents to forward to accountant/lawyer/family
- SCHEDULE: Appointments, renewals, events to put on calendar
- SIGN: Documents requiring signature
- CANCEL: Cancellation notices, opt-outs, unsubscribes, service terminations requiring confirmation
- RENEW: Subscriptions, memberships, licenses, or registrations coming due for renewal
- DISPUTE: A specific, evidenced error, overcharge, or unauthorized transaction that needs to be challenged
- TASK: General to-do items that don't fit the above (create account, register, update info, etc.)

Rules for recommended_cta:
- Extract the MOST useful next action the user can take, including a URL or phone number from the document when available.
- CTA id should be one of: pay-online, open-document, call-provider, email-provider, schedule-event, sign-document, share-document, archive, review-document, create-task
- If the document contains a payment URL, use "pay-online" with the URL.
- If the document has a phone number for billing/support, use "call-provider" with the phone.
- For documents with no specific deep-link, use the most natural action (e.g., "review-document" for REVIEW type).
- Extract every useful HTTP(S) link in extracted_data.links, not just payment links. Prefer links
  that let the user complete the action: account portals, forms, scheduling, signing, uploads,
  support pages, and status pages. Give each a concise label and purpose.
- Do not invent, repair, or guess URLs. Only return links visibly present in the document.

Document metadata:
- Title: {title}
- Correspondent: {correspondent}
- Tags: {tags}
- Created: {created}
- Document type: {document_type}

Document content:
---
{content}
---"""

_RECEIPT_NAME = re.compile(r"\breceipts?\b", re.IGNORECASE)
_PAYMENT_CONFIRMATION = re.compile(
    r"\b(thank you for (?:your )?payment|payment (?:has been )?(?:received|processed|"
    r"successful|completed|confirmed)|paid(?:\s+in\s+full)?|transaction (?:approved|"
    r"successful|completed)|payment receipt|receipt number|payment confirmation|"
    r"transaction confirmation|we received your payment)\b",
    re.IGNORECASE,
)
_OUTSTANDING_PAYMENT_REQUEST = re.compile(
    r"\b(amount|balance|payment|minimum payment|total)\s+(?:is\s+)?due\b|"
    r"\b(?:pay|payment|remit)\s+by\b|\b(?:past|over)\s*due\b|"
    r"\bpayment\s+required\b",
    re.IGNORECASE,
)
_PAYMENT_CONTEXT = re.compile(
    r"\b(?:amount\s+due|balance\s+due|payment\s+due|due\s+date|pay\s+by|"
    r"statement\s+balance|new\s+balance)\b",
    re.IGNORECASE,
)
_CHECK_IDENTIFIER = re.compile(
    r"\b(?:check|cheque)\s*(?:number|no\.?|#|date|amount)\b|"
    r"\bpay\s+to\s+the\s+order\s+of\b",
    re.IGNORECASE,
)
_RECEIVED_CHECK_INSTRUCTION = re.compile(
    r"\bplease\s+detach\s+(?:this\s+check\s+)?before\s+depositing\b|"
    r"\bdetach\s+this\s+(?:check|cheque)\s+before\s+depositing\b|"
    r"\b(?:please\s+)?deposit\s+this\s+(?:check|cheque)\b",
    re.IGNORECASE,
)


def received_check_classification_result(document: dict) -> dict | None:
    """Avoid treating identified incoming checks as payment requests."""
    document_type = document.get("document_type_name") or document.get("document_type")
    document_type = str(document_type or "").strip().casefold()
    text = f"{document.get('title', '')}\n{document.get('content', '')[:20000]}"
    explicit_type = document_type == "check - received"
    instruction = (
        document_type != "check - paid"
        and bool(_CHECK_IDENTIFIER.search(text))
        and bool(_RECEIVED_CHECK_INSTRUCTION.search(text))
        and not re.search(r"\b(?:do not|don't|never)\s+deposit\b", text, re.IGNORECASE)
    )
    if not (explicit_type or instruction):
        return None

    conflict = bool(_OUTSTANDING_PAYMENT_REQUEST.search(text))
    reasoning = (
        "A received check appears alongside outstanding-payment language; review the document."
        if conflict
        else "A received check is not a payment request; its deposit status is unknown."
    )
    actions = (
        [
            {
                "action_type": "REVIEW",
                "title": "Review received check and payment request",
                "summary": reasoning,
                "due_date": None,
                "amount": None,
                "urgency": "MEDIUM",
                "confidence": 50,
                "recommended_cta": {
                    "id": "review-document",
                    "label": "Review document",
                    "url": None,
                    "phone": None,
                    "metadata": {},
                },
            }
        ]
        if conflict
        else []
    )
    return {
        "actions": actions,
        "document_assessment": {
            "primary_action_index": 0,
            "correspondent": document.get("correspondent_name", document.get("correspondent")),
            "overall_confidence": 50 if conflict else 90,
            "requires_action": conflict,
            "reasoning": reasoning,
            "text_quality": "fair",
            "extracted_data": {},
        },
    }


def _receipt_signals(document: dict) -> tuple[bool, bool, bool]:
    """Return receipt metadata, confirmation text, and outstanding-payment signals."""
    document_type = document.get("document_type_name")
    if not document_type:
        raw_document_type = document.get("document_type")
        if isinstance(raw_document_type, str) and not raw_document_type.isdigit():
            document_type = raw_document_type

    tags = document.get("tag_names", document.get("tags", []))
    receipt_metadata = bool(_RECEIPT_NAME.search(str(document_type or ""))) or any(
        bool(_RECEIPT_NAME.fullmatch(str(tag).strip())) for tag in tags
    )
    text = f"{document.get('title', '')}\n{document.get('content', '')[:2000]}"
    payment_confirmation = bool(_PAYMENT_CONFIRMATION.search(text))
    outstanding_payment = bool(_OUTSTANDING_PAYMENT_REQUEST.search(text))
    return receipt_metadata, payment_confirmation, outstanding_payment


def is_non_actionable_receipt(document: dict) -> bool:
    """Return whether metadata/content identifies an unambiguous completed-payment receipt."""
    if received_check_classification_result(document):
        return False
    receipt_metadata, payment_confirmation, outstanding_payment = _receipt_signals(document)
    return (receipt_metadata or payment_confirmation) and not outstanding_payment


def receipt_classification_result(document: dict) -> dict | None:
    """Return a deterministic result for completed or internally contradictory receipts."""
    receipt_metadata, payment_confirmation, outstanding_payment = _receipt_signals(document)
    if receipt_metadata and outstanding_payment:
        return {
            "actions": [
                {
                    "action_type": "REVIEW",
                    "title": "Review receipt with outstanding balance",
                    "summary": (
                        "Receipt metadata conflicts with text indicating an unresolved "
                        "payment obligation."
                    ),
                    "due_date": None,
                    "amount": None,
                    "urgency": "MEDIUM",
                    "confidence": 50,
                    "recommended_cta": {
                        "id": "review-document",
                        "label": "Review document",
                        "url": None,
                        "phone": None,
                        "metadata": {},
                    },
                }
            ],
            "document_assessment": {
                "primary_action_index": 0,
                "correspondent": document.get("correspondent_name", document.get("correspondent")),
                "overall_confidence": 50,
                "requires_action": True,
                "reasoning": (
                    "Receipt metadata conflicts with outstanding-payment language; "
                    "manual review is required before creating or dismissing an obligation."
                ),
                "text_quality": "good",
                "extracted_data": {},
            },
        }
    if not (receipt_metadata or (payment_confirmation and not outstanding_payment)):
        return None
    return {
        "actions": [],
        "document_assessment": {
            "primary_action_index": 0,
            "correspondent": document.get("correspondent_name", document.get("correspondent")),
            "overall_confidence": 98,
            "requires_action": False,
            "reasoning": "Receipt or payment-confirmation evidence records a completed payment.",
            "text_quality": "good",
            "extracted_data": {},
        },
    }


def receipt_no_action_result(document: dict) -> dict | None:
    """Build a deterministic no-action result for completed-payment receipts."""
    result = receipt_classification_result(document)
    return result if result and not result["actions"] else None


# ------------------------------------------------------------------
# CTA (Call-to-Action) normalization — extensible registry pattern
# ------------------------------------------------------------------

VALID_CTA_IDS = {
    "pay-online",
    "open-document",
    "call-provider",
    "email-provider",
    "schedule-event",
    "sign-document",
    "share-document",
    "archive",
    "review-document",
    "create-task",
}

# Default CTA mapping by action type (fallback when AI doesn't provide one)
_DEFAULT_CTA_BY_ACTION_TYPE: dict[str, dict] = {
    "PAY": {"id": "pay-online", "label": "Pay Online"},
    "RESPOND": {"id": "email-provider", "label": "Draft Response"},
    "FILE": {"id": "archive", "label": "File Document"},
    "REVIEW": {"id": "review-document", "label": "Open & Review"},
    "SHARE": {"id": "share-document", "label": "Share Document"},
    "SCHEDULE": {"id": "schedule-event", "label": "Add to Calendar"},
    "SIGN": {"id": "sign-document", "label": "Sign Document"},
    "ARCHIVE": {"id": "archive", "label": "Archive"},
    "TASK": {"id": "create-task", "label": "Create Task"},
}


def _normalize_web_url(value: object) -> str | None:
    """Return a safe HTTP(S) URL suitable for rendering, or None."""
    if not isinstance(value, str):
        return None
    url = value.strip().rstrip(".,;:!?)\"]}'")
    if url.lower().startswith("www."):
        url = f"https://{url}"
    try:
        parsed = urlsplit(url)
    except ValueError:
        return None
    if parsed.scheme.lower() not in {"http", "https"} or not parsed.netloc:
        return None
    return url


def normalize_extracted_data(raw: object) -> dict:
    """Normalize useful extracted metadata and deduplicate safe document links."""
    extracted = dict(raw) if isinstance(raw, dict) else {}
    normalized_links: list[dict[str, str]] = []
    seen: set[str] = set()

    candidates: list[object] = []
    payment_url = _normalize_web_url(extracted.get("payment_url"))
    if payment_url:
        extracted["payment_url"] = payment_url
        candidates.append({"url": payment_url, "label": "Pay online", "purpose": "payment"})
    else:
        extracted["payment_url"] = None

    links = extracted.get("links")
    if isinstance(links, list):
        candidates.extend(links)

    for candidate in candidates:
        if isinstance(candidate, str):
            candidate = {"url": candidate}
        if not isinstance(candidate, dict):
            continue
        url = _normalize_web_url(candidate.get("url"))
        if not url or url in seen:
            continue
        seen.add(url)
        purpose = str(candidate.get("purpose") or "other").strip().lower()
        label = str(candidate.get("label") or purpose.replace("-", " ").title()).strip()
        normalized_links.append(
            {"url": url, "label": label[:80] or "Open link", "purpose": purpose[:30]}
        )
        if len(normalized_links) == 8:
            break

    extracted["links"] = normalized_links
    return extracted


def _normalize_cta(raw_cta: dict | str | None, action: dict, assessment: dict) -> dict:
    """Normalize a CTA from LLM response into a consistent structure.

    Falls back to a sensible default based on action_type if the AI didn't
    provide a valid CTA. Enriches with URLs/phone from extracted_data when available.
    """

    action_type = action.get("action_type", "REVIEW")
    extracted = assessment.get("extracted_data", {}) or {}

    # Start with a default CTA for this action type
    default = _DEFAULT_CTA_BY_ACTION_TYPE.get(
        action_type, {"id": "review-document", "label": "Review"}
    )
    result = {**default, "url": None, "phone": None, "metadata": {}}

    # If the AI returned a structured CTA, merge it
    if isinstance(raw_cta, dict):
        cta_id = raw_cta.get("id", "").lower().strip()
        if cta_id in VALID_CTA_IDS:
            result["id"] = cta_id
        if raw_cta.get("label"):
            result["label"] = raw_cta["label"]
        if raw_cta.get("url"):
            result["url"] = _normalize_web_url(raw_cta["url"])
        if raw_cta.get("phone"):
            result["phone"] = raw_cta["phone"]
        if isinstance(raw_cta.get("metadata"), dict):
            result["metadata"] = raw_cta["metadata"]
    elif isinstance(raw_cta, str) and raw_cta.lower().strip() in VALID_CTA_IDS:
        result["id"] = raw_cta.lower().strip()

    # Enrich from extracted_data if CTA doesn't already have a URL/phone
    if not result["url"] and extracted.get("payment_url"):
        result["url"] = extracted["payment_url"]
    if not result["url"] and extracted.get("links"):
        result["url"] = extracted["links"][0]["url"]
    if not result["phone"] and extracted.get("phone"):
        result["phone"] = extracted["phone"]

    return result


def urgency_to_severity(urgency: str | None) -> str:
    """Map 4-tier urgency to 3-tier severity for consistent display."""
    mapping = {"CRITICAL": "critical", "HIGH": "focus", "MEDIUM": "focus", "LOW": "safe"}
    return mapping.get((urgency or "LOW").upper(), "safe")


class OllamaAnalyzer:
    """Analyzes documents using LLM via Bifrost gateway.

    Named OllamaAnalyzer for backwards compatibility, but now routes through
    the shared LLM client (Bifrost → any provider).
    """

    def __init__(self):
        llm_settings = get_llm_settings()
        # Allow action-queue config to override model if set
        self.model = settings.llm_model or llm_settings.model
        self.base_url = llm_settings.base_url
        self.covered_date_ai_enabled = False

    async def analyze_document(self, document: dict) -> dict | None:
        """Send document text to LLM and parse the structured response.

        Applies a configurable timeout (``settings.llm_timeout_seconds``). If the
        first attempt times out or errors, retries once with a shorter timeout
        before giving up and letting the caller fall back to the rule-based
        analyzer.

        Args:
            document: Paperless document dict with 'content', 'title', etc.

        Returns:
            Parsed extraction dict, or None if analysis failed.
        """
        doc_id = document.get("id")
        receipt_result = received_check_classification_result(
            document
        ) or receipt_classification_result(document)
        if receipt_result:
            return receipt_result

        prompt = ANALYSIS_PROMPT.format(
            covered_period_field=COVERED_PERIOD_FIELD if self.covered_date_ai_enabled else "",
            covered_period_instruction=(
                COVERED_PERIOD_INSTRUCTION if self.covered_date_ai_enabled else ""
            ),
            title=document.get("title", "Unknown"),
            correspondent=document.get(
                "correspondent_name", document.get("correspondent", "Unknown")
            ),
            tags=", ".join(str(t) for t in document.get("tag_names", document.get("tags", []))),
            created=document.get("created", "Unknown"),
            document_type=document.get(
                "document_type_name", document.get("document_type", "Unknown")
            ),
            content=self._truncate_content(document.get("content", ""), max_chars=20000),
        )

        est_prompt_tokens = (len(prompt) + len(SYSTEM_PROMPT)) // 4
        timeout = settings.llm_timeout_seconds
        logger.info(
            "LLM call starting: doc_id=%s model=%s est_prompt_tokens=%d timeout=%.0fs",
            doc_id,
            self.model,
            est_prompt_tokens,
            timeout,
        )

        data = await self._call_with_timeout(prompt, doc_id, timeout)
        if data is None:
            retry_timeout = max(1.0, timeout / 2)
            logger.warning(
                "LLM call failed/timed out for doc_id=%s — retrying once with %.0fs timeout",
                doc_id,
                retry_timeout,
            )
            data = await self._call_with_timeout(prompt, doc_id, retry_timeout)

        if data is None:
            logger.error(
                "LLM call failed after retry for doc_id=%s — caller should fall back to rule-based analyzer",
                doc_id,
            )
            return None

        result = self._validate_response(data)
        if result:
            for action in result["actions"]:
                if not action.get("item_type"):
                    continue
                reasons = action.setdefault("item_review_reasons", [])
                evidence = action.get("item_evidence") or {}
                for field in ("item_identifier", "amount", "due_date", "paid_date"):
                    if action.get(field) is None:
                        continue
                    quote = evidence.get(field)
                    if (
                        not isinstance(quote, str)
                        or not quote.strip()
                        or quote not in document.get("content", "")
                    ):
                        reasons.append(f"Item {field} lacks a supporting document quotation")
        is_card, amount = credit_card_statement_amount(document)
        if result and is_card:
            actions = result["actions"]
            primary_index = result["document_assessment"].get("primary_action_index", 0)
            if actions and 0 <= primary_index < len(actions):
                action = actions[primary_index]
                if action["action_type"] == "PAY" and not action.get("item_type"):
                    if action.get("amount") != amount:
                        action["title"] = "Pay credit card statement"
                        action["summary"] = "Review and pay the credit card statement."
                    action["amount"] = amount
        return result

    async def _call_with_timeout(self, prompt: str, doc_id, timeout: float) -> dict | None:
        """Run a single LLM call bounded by ``timeout`` seconds, logging duration/outcome."""
        start = time.monotonic()
        try:
            data = await asyncio.wait_for(
                chat_json(prompt, system=SYSTEM_PROMPT, model=self.model, max_tokens=8192),
                timeout=timeout,
            )
            elapsed = time.monotonic() - start
            if data is None:
                logger.warning(
                    "LLM call for doc_id=%s returned no parsable data after %.2fs", doc_id, elapsed
                )
            else:
                logger.info("LLM call for doc_id=%s succeeded in %.2fs", doc_id, elapsed)
            return data
        except TimeoutError:
            elapsed = time.monotonic() - start
            logger.warning(
                "LLM call for doc_id=%s timed out after %.2fs (limit %.0fs)",
                doc_id,
                elapsed,
                timeout,
            )
            return None
        except Exception:
            elapsed = time.monotonic() - start
            logger.exception(
                "LLM call for doc_id=%s raised an exception after %.2fs",
                doc_id,
                elapsed,
            )
            return None

    def _validate_response(self, data: dict) -> dict | None:
        """Validate and normalize the LLM response."""
        # Handle new multi-action format
        if "actions" in data and "document_assessment" in data:
            return self._validate_multi_action(data)

        # Handle legacy single-action format (backwards compat)
        if "action_type" in data:
            return self._convert_legacy_to_multi(data)

        return None

    def _validate_multi_action(self, data: dict) -> dict | None:
        """Validate the multi-action response format."""
        assessment = data.get("document_assessment", {})
        assessment["extracted_data"] = normalize_extracted_data(assessment.get("extracted_data"))

        valid_types = {
            "PAY",
            "RESPOND",
            "REVIEW",
            "SHARE",
            "SCHEDULE",
            "SIGN",
            "CANCEL",
            "RENEW",
            "DISPUTE",
            "TASK",
        }
        valid_urgency = {"CRITICAL", "HIGH", "MEDIUM", "LOW"}

        validated_actions = []
        informational_actions = 0
        multi_payment = (
            sum(str(a.get("action_type") or "").upper() == "PAY" for a in data.get("actions", []))
            > 1
        )
        for action in data.get("actions", []):
            if not action.get("action_type") or not action.get("title"):
                continue
            action["action_type"] = action["action_type"].upper()
            if action["action_type"] in {"FILE", "ARCHIVE"}:
                informational_actions += 1
                continue
            if action["action_type"] not in valid_types:
                action["action_type"] = "TASK"
            action["urgency"] = action.get("urgency", "MEDIUM").upper()
            if action["urgency"] not in valid_urgency:
                action["urgency"] = "MEDIUM"
            if (
                action.get("item_type")
                or action.get("item_identifier")
                or (multi_payment and action["action_type"] == "PAY")
            ):
                reasons = []
                if action.get("item_type") not in {"loan", "account"}:
                    action["item_type"] = "account"
                    reasons.append("Item type is missing or invalid")
                identifier = action.get("item_identifier")
                if not isinstance(identifier, str) or not re.sub(
                    r"[^a-z0-9]", "", identifier.lower()
                ):
                    action["item_identifier"] = None
                    reasons.append("Item identifier is missing or ambiguous")
                else:
                    action["item_identifier"] = identifier.strip()
                currency = action.get("currency")
                if not isinstance(currency, str) or not re.fullmatch(r"[A-Z]{3}", currency):
                    action["currency"] = None
                    reasons.append("Item currency is missing or invalid")
                for field in ("due_date", "paid_date"):
                    value = action.get(field)
                    if value is not None:
                        try:
                            date.fromisoformat(value)
                        except (ValueError, TypeError):
                            action[field] = None
                            reasons.append(f"Item {field} is invalid")
                try:
                    amount = Decimal(str(action.get("amount")))
                    if not amount.is_finite() or amount <= 0:
                        raise ValueError
                    action["amount"] = float(amount)
                except (InvalidOperation, ValueError, TypeError):
                    action["amount"] = None
                    reasons.append("Item payment amount is missing or invalid")
                if action.get("due_date") is None:
                    reasons.append("Item payment due date is missing")
                if not isinstance(action.get("item_evidence"), dict):
                    action["item_evidence"] = {}
                action["item_review_reasons"] = reasons
                if reasons:
                    logger.warning("Extracted payment item requires review: %s", "; ".join(reasons))
            # Normalize CTA if present
            action["recommended_cta"] = _normalize_cta(
                action.get("recommended_cta"), action, assessment
            )
            validated_actions.append(action)

        item_groups: dict[str, list[dict]] = {}
        for action in validated_actions:
            if action.get("item_identifier"):
                key = re.sub(r"[^a-z0-9]", "", action["item_identifier"].lower())
                item_groups.setdefault(key, []).append(action)
        for group in item_groups.values():
            if len(group) > 1:
                for action in group:
                    action["item_review_reasons"].append("Duplicate or ambiguous item identifier")

        data["actions"] = validated_actions
        if informational_actions and not validated_actions:
            assessment["requires_action"] = False
            assessment["primary_action_index"] = 0
            assessment["reasoning"] = (
                "Informational filing or archival outcome; no real-world action is required."
            )
        elif validated_actions:
            assessment["requires_action"] = True
            assessment["primary_action_index"] = min(
                int(assessment.get("primary_action_index", 0) or 0),
                len(validated_actions) - 1,
            )

        valid_quality = {"good", "fair", "poor", "unreadable"}
        if assessment.get("text_quality", "").lower() not in valid_quality:
            assessment["text_quality"] = "fair"
        else:
            assessment["text_quality"] = assessment["text_quality"].lower()

        data["document_assessment"] = assessment
        return data

    def _convert_legacy_to_multi(self, data: dict) -> dict:
        """Convert old single-action format to multi-action format."""
        valid_types = {
            "PAY",
            "RESPOND",
            "REVIEW",
            "SHARE",
            "SCHEDULE",
            "SIGN",
            "CANCEL",
            "RENEW",
            "DISPUTE",
            "TASK",
        }
        valid_urgency = {"CRITICAL", "HIGH", "MEDIUM", "LOW"}

        action_type = data.get("action_type", "TASK").upper()
        if action_type in {"FILE", "ARCHIVE"}:
            return {
                "actions": [],
                "document_assessment": {
                    "primary_action_index": 0,
                    "correspondent": data.get("correspondent"),
                    "overall_confidence": data.get("confidence", 50),
                    "requires_action": False,
                    "reasoning": (
                        "Informational filing or archival outcome; "
                        "no real-world action is required."
                    ),
                    "text_quality": data.get("text_quality", "fair"),
                    "extracted_data": normalize_extracted_data(data.get("extracted_data")),
                },
            }
        if action_type not in valid_types:
            action_type = "TASK"

        urgency = data.get("urgency", "MEDIUM").upper()
        if urgency not in valid_urgency:
            urgency = "MEDIUM"

        return {
            "actions": [
                {
                    "action_type": action_type,
                    "title": data.get("title", "Unknown action"),
                    "summary": data.get("summary"),
                    "due_date": data.get("due_date"),
                    "amount": data.get("amount"),
                    "urgency": urgency,
                    "confidence": data.get("confidence", 50),
                }
            ],
            "document_assessment": {
                "primary_action_index": 0,
                "correspondent": data.get("correspondent"),
                "overall_confidence": data.get("confidence", 50),
                "requires_action": True,
                "reasoning": data.get("reasoning"),
                "text_quality": "fair",
                "extracted_data": data.get("extracted_data"),
            },
        }

    def _truncate_content(self, content: str, max_chars: int = 4000) -> str:
        """Truncate document content to fit within model context."""
        if len(content) <= max_chars:
            return content
        # Preserve a few payment passages that would otherwise fall in the omitted middle.
        if max_chars >= 1000:
            edge = max_chars * 3 // 8
            middle = content[edge:-edge]
            excerpts = []
            last_end = 0
            for match in _PAYMENT_CONTEXT.finditer(middle):
                if match.start() < last_end:
                    continue
                start = max(last_end, match.start() - 80)
                end = min(len(middle), match.end() + 160)
                if start >= end:
                    continue
                excerpts.append(middle[start:end])
                last_end = end
                if len(excerpts) == 3:
                    break
            if excerpts:
                marker = "\n\n[...content truncated...]\n\n"
                budget = max_chars - 2 * edge - 4 * len(marker)
                snippets = marker.join(excerpts)[:budget]
                return content[:edge] + marker + snippets + marker + content[-edge:]
        half = max_chars // 2
        return content[:half] + "\n\n[...content truncated...]\n\n" + content[-half:]

    async def health_check(self) -> bool:
        """Verify LLM gateway is running and responsive."""
        result = await llm_health_check()
        return result.get("status") == "ok"
