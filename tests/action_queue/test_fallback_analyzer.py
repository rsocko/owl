"""Tests for the expanded rule-based fallback analyzer."""

from datetime import date, timedelta

import pytest

from doc_intelligence_hub.modules.action_queue import fallback_analyzer
from doc_intelligence_hub.modules.action_queue.fallback_analyzer import RuleBasedAnalyzer


@pytest.fixture()
def analyzer():
    return RuleBasedAnalyzer()


class TestPayDetection:
    def test_multi_loan_statement_requires_review_without_item_extraction(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Synthetic loan statement",
                "content": (
                    "Loan number TEST-A payment due $120 on December 10.\n"
                    "Loan number TEST-B payment due $180 on December 20.\n"
                    "Total due $300."
                ),
            }
        )
        assert result["actions"][0]["action_type"] == "REVIEW"
        assert result["actions"][0]["amount"] is None
        assert result["document_assessment"]["overall_confidence"] < 70

    def test_received_check_is_not_inferred_as_pay(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Insurance statement",
                "content": "Check number 123. Please detach before depositing.",
                "tag_names": ["bill"],
            }
        )
        assert result["actions"] == []

    def test_direction_is_not_inferred_from_payee_or_page_language(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Invoice",
                "document_type": "Check - Paid",
                "content": "Check number 123. Please detach before depositing. Amount due $42.00",
            }
        )
        assert result["actions"][0]["action_type"] == "PAY"

    def test_deposit_instructions_with_balance_due_require_review(self, analyzer):
        result = analyzer.analyze_document(
            {"content": "Check number 123. Please detach before depositing. Balance due $42.00"}
        )
        assert result["actions"][0]["action_type"] == "REVIEW"

    @pytest.mark.parametrize(
        ("content", "expected"),
        [
            (
                "Minimum Payment Due: $25.00\nNew Balance: $1,234.56\nCredit Limit: $10,000.00",
                1234.56,
            ),
            (
                "Credit Limit: $10,000.00\nStatement Balance\n$ 480.00\nMinimum Payment: $25.00",
                480.00,
            ),
            ("Minimum Payment Due: $25.00\nCredit Limit: $10,000.00", None),
            ("New Balance: $480.00\nStatement Balance: $500.00\nMinimum Payment: $25.00", None),
            ("New Balance: $480.00 CR\nMinimum Payment: $0.00", None),
            ("New Balance: -$480.00\nMinimum Payment: $0.00", None),
            ("Previous Statement Balance: $400.00\nMinimum Payment: $25.00", None),
            (
                "Previous Statement Balance: $400.00\nStatement Amount: $200.00\nMinimum Payment: $25.00",
                200.00,
            ),
        ],
    )
    def test_credit_card_uses_statement_balance(self, analyzer, content, expected):
        result = analyzer.analyze_document(
            {"title": "Credit Card Statement", "content": content, "tag_names": ["bill"]}
        )

        assert result["actions"][0]["amount"] == expected

    def test_credit_card_detection_from_statement_labels(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Monthly statement",
                "content": "New Balance: $200.00\nMinimum Payment Due: $25.00\nCredit Limit: $5000.00",
                "tag_names": ["bill"],
            }
        )

        assert result["actions"][0]["amount"] == 200.00

    def test_credit_limit_alone_does_not_change_other_bills(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Business invoice",
                "content": "Amount due: $42.00\nCredit limit: $500.00",
                "tag_names": ["bill"],
            }
        )

        assert result["actions"][0]["amount"] == 500.00

    def test_invoice_detected_as_pay(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Electric Bill - July 2024",
                "content": "Amount Due: $142.50\nPayment Due By: 08/15/2025\nAccount Balance: $142.50",
                "tag_names": ["bill"],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "PAY"
        assert action["amount"] == 142.50
        assert result["document_assessment"]["requires_action"] is True

    def test_medical_copay_detected(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Statement from City Hospital",
                "content": "Copay: $50.00\nBalance Due: $50.00\nPay by: 09/01/2025",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "PAY"

    def test_mortgage_payment(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Monthly Mortgage Statement",
                "content": "Mortgage payment due: $1,850.00\nDue date: 08/01/2025",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "PAY"
        assert action["amount"] == 1850.00

    @pytest.mark.parametrize("date_format", ["%m/%d/%Y", "%Y-%m-%d", "%B %d, %Y"])
    def test_payment_due_date_takes_precedence_over_statement_date(self, analyzer, date_format):
        due_date = date.today() + timedelta(days=20)
        statement_date = date.today() - timedelta(days=10)
        result = analyzer.analyze_document(
            {
                "title": "Monthly statement",
                "content": (
                    f"Statement date: {statement_date:%m/%d/%Y}\n"
                    "Amount due: $42.00\n"
                    + (
                        "What to do if you think you found a mistake: "
                        "If you think there is an error, dispute the error. " * 12
                    )
                    + "Additional information. " * 120
                    + f"\nPayment due date: {due_date.strftime(date_format)}\n"
                ),
            }
        )

        assert result["actions"][0]["action_type"] == "PAY"
        assert result["actions"][0]["due_date"] == due_date.isoformat()

    def test_dispute_rights_alone_do_not_create_an_action(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Statement",
                "content": (
                    "What To Do If You Think You've Found A Mistake On Your Statement\n"
                    "If you think there is an error on your statement, write to us. "
                    "Billing Error Dispute. Describe the suspected error and the "
                    "dollar amount of the suspected error."
                ),
            }
        )

        assert result["actions"] == []

    def test_payment_url_becomes_quick_action(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Electric bill",
                "content": "Amount due: $42.00. Pay online at https://billing.example.com/pay?id=7",
                "tag_names": ["bill"],
            }
        )

        action = result["actions"][0]
        extracted = result["document_assessment"]["extracted_data"]
        assert action["recommended_cta"]["url"] == "https://billing.example.com/pay?id=7"
        assert extracted["links"] == [
            {
                "url": "https://billing.example.com/pay?id=7",
                "label": "Pay online",
                "purpose": "payment",
            }
        ]

    def test_extracts_non_payment_links_and_contact_email(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Appointment reminder",
                "content": (
                    "Confirm at www.example.com/schedule or contact care@example.com. "
                    "Your appointment is scheduled soon."
                ),
                "tag_names": [],
            }
        )

        extracted = result["document_assessment"]["extracted_data"]
        assert extracted["email"] == "care@example.com"
        assert extracted["links"][0]["url"] == "https://www.example.com/schedule"
        assert extracted["links"][0]["purpose"] == "other"


class TestRespondDetection:
    def test_action_required_letter(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Important: Action Required",
                "content": "Please respond within 30 days. Verification needed for your account.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "RESPOND"

    def test_jury_duty(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Jury Duty Summons",
                "content": "You are summoned to appear for jury duty. Please confirm your attendance.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] in ("RESPOND", "SIGN")


class TestScheduleDetection:
    def test_appointment_reminder(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Appointment Reminder",
                "content": "Your appointment is scheduled for 09/15/2025. Please confirm.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] in ("SCHEDULE", "RESPOND")

    def test_license_renewal(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "License Renewal Notice",
                "content": "Your license expires 12/31/2025. Renew by the deadline to avoid late fees.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "SCHEDULE"


class TestReviewDetection:
    def test_eob_document(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Explanation of Benefits",
                "content": "This is not a bill. Review the claim summary for your recent visit.",
                "tag_names": ["medical", "eob"],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "REVIEW"

    def test_insurance_policy_change(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Policy Update Notice",
                "content": "Important information about your coverage change effective January 1.",
                "tag_names": ["insurance"],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "REVIEW"


class TestFileDetection:
    def test_receipt_document_type_is_not_a_pay_action(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Pay Utility Bill - $142.50",
                "content": ("City Utilities payment. Amount $142.50. Thank you for your payment."),
                "document_type_name": "Receipt",
                "tag_names": ["Inbox"],
            }
        )

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_receipt_tag_is_not_a_pay_action(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Utility payment",
                "content": "Utility payment received. Total $142.50.",
                "tag_names": ["Inbox", "Receipt"],
            }
        )

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_payment_confirmation_without_receipt_metadata_is_not_a_pay_action(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Payment confirmation",
                "content": "Your payment was processed successfully. Total $142.50.",
                "document_type_name": "Correspondence",
                "tag_names": ["Inbox"],
            }
        )

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_payment_confirmation_with_balance_due_remains_actionable(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Payment update",
                "content": "We received your payment. Remaining balance due: $42.00.",
                "document_type_name": "Correspondence",
                "tag_names": ["Inbox"],
            }
        )

        assert result["actions"][0]["action_type"] == "PAY"
        assert result["document_assessment"]["requires_action"] is True

    def test_receipt_with_balance_due_routes_to_review(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Payment receipt",
                "content": "We received your payment. Remaining balance due: $42.00.",
                "document_type_name": "Receipt",
                "tag_names": ["Inbox"],
            }
        )

        assert result["actions"][0]["action_type"] == "REVIEW"
        assert result["document_assessment"]["requires_action"] is True
        assert result["document_assessment"]["overall_confidence"] < 70

    def test_tax_form(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "2024 W-2 Wage and Tax Statement",
                "content": "W-2 form for tax year 2024. Keep for your records.",
                "tag_names": ["tax"],
            }
        )
        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_1099_form(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "1099-INT Interest Income",
                "content": "1099 form showing interest income for tax year 2024.",
                "tag_names": ["tax", "financial"],
            }
        )
        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_lab_results(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Lab Results - Blood Work",
                "content": "Lab results from your recent blood work. Diagnosis: normal ranges.",
                "tag_names": ["medical"],
            }
        )
        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False


class TestSignDetection:
    def test_consent_form(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Consent Form",
                "content": "Please sign here to authorize the procedure. Signature required.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "SIGN"


class TestArchiveDetection:
    def test_informational_notice(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Account Update Notification",
                "content": "For your records. No action needed. This is informational only.",
                "tag_names": [],
            }
        )
        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False


class TestEdgeCases:
    def test_empty_document(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "",
                "content": "",
                "tag_names": [],
            }
        )
        assert result["document_assessment"]["requires_action"] is False

    def test_tag_boost_with_bill_tag(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Document",
                "content": "Some generic content with amount $50.00",
                "tag_names": ["bill"],
            }
        )
        action = result["actions"][0]
        assert action["action_type"] == "PAY"

    def test_urgency_critical_for_overdue(self, analyzer):
        result = analyzer.analyze_document(
            {
                "title": "Final Notice - Past Due",
                "content": "Your account is overdue. Final notice before collection action.",
                "tag_names": [],
            }
        )
        action = result["actions"][0]
        assert action["urgency"] == "CRITICAL"


class TestCorrespondentHintBiasedAmountExtraction:
    """Issue #171: bias amount extraction using stored correspondent+field hints."""

    def test_falls_back_to_largest_amount_when_no_hint_exists(self, analyzer, monkeypatch):
        monkeypatch.setattr(
            fallback_analyzer, "_get_amount_hint_anchor", lambda correspondent: None
        )
        result = analyzer.analyze_document(
            {
                "title": "City Utilities Bill",
                "content": "Subtotal: $10.00\nTotal Due: $42.00\nTax: $5.00",
                "correspondent_name": "City Utilities",
                "tag_names": ["bill"],
            }
        )
        assert result["actions"][0]["amount"] == 42.00

    def test_prefers_anchor_adjacent_amount_over_largest_when_hint_exists(
        self, analyzer, monkeypatch
    ):
        # A prior correction taught us that "Total Due:" is where the true total lives
        # for this correspondent — even though $250.00 (a subtotal) is numerically larger.
        monkeypatch.setattr(
            fallback_analyzer,
            "_get_amount_hint_anchor",
            lambda correspondent: "Total Due:" if correspondent == "City Utilities" else None,
        )
        result = analyzer.analyze_document(
            {
                "title": "City Utilities Bill",
                "content": "Prior Balance: $250.00\nTotal Due: $42.00\nLate Fee: $5.00",
                "correspondent_name": "City Utilities",
                "tag_names": ["bill"],
            }
        )
        assert result["actions"][0]["amount"] == 42.00

    def test_hint_ignored_for_a_different_correspondent(self, analyzer, monkeypatch):
        monkeypatch.setattr(
            fallback_analyzer,
            "_get_amount_hint_anchor",
            lambda correspondent: "Total Due:" if correspondent == "City Utilities" else None,
        )
        result = analyzer.analyze_document(
            {
                "title": "Other Co Invoice",
                "content": "Prior Balance: $250.00\nTotal Due: $42.00\nLate Fee: $5.00",
                "correspondent_name": "Other Co",
                "tag_names": ["bill"],
            }
        )
        # No hint for "Other Co" — naive largest-amount heuristic applies.
        assert result["actions"][0]["amount"] == 250.00

    def test_single_amount_candidate_skips_hint_lookup(self, analyzer, monkeypatch):
        calls = []
        monkeypatch.setattr(
            fallback_analyzer,
            "_get_amount_hint_anchor",
            lambda correspondent: calls.append(correspondent) or "Total Due:",
        )
        result = analyzer.analyze_document(
            {
                "title": "City Utilities Bill",
                "content": "Amount Due: $42.00",
                "correspondent_name": "City Utilities",
                "tag_names": ["bill"],
            }
        )
        assert result["actions"][0]["amount"] == 42.00
        assert calls == []  # no need to consult the hint with only one candidate

    def test_anchor_not_found_in_text_falls_back_to_largest(self, analyzer, monkeypatch):
        monkeypatch.setattr(
            fallback_analyzer, "_get_amount_hint_anchor", lambda correspondent: "Grand Total:"
        )
        result = analyzer.analyze_document(
            {
                "title": "City Utilities Bill",
                "content": "Subtotal: $250.00\nTotal Due: $42.00",
                "correspondent_name": "City Utilities",
                "tag_names": ["bill"],
            }
        )
        # "Grand Total:" never appears in the text, so the anchor can't be located —
        # fall back to today's naive "largest amount" behavior.
        assert result["actions"][0]["amount"] == 250.00
