"""Tests for the OllamaAnalyzer prompt building — ensures integer tag IDs don't crash."""

from unittest.mock import AsyncMock, patch

import pytest

from doc_intelligence_hub.modules.action_queue.analyzer import (
    OllamaAnalyzer,
    normalize_extracted_data,
)


@pytest.mark.asyncio
async def test_multi_loan_extraction_uses_item_evidence_and_due_not_paid_dates():
    content = (
        "Loan TEST-A payment due USD 120 on 2026-12-10.\n"
        "Loan TEST-B payment due USD 180 on 2026-12-20.\nTotal due USD 300."
    )
    items = [
        {
            "action_type": "PAY",
            "title": "Pay installment",
            "item_type": "loan",
            "item_identifier": identifier,
            "amount": amount,
            "currency": "USD",
            "due_date": due,
            "paid_date": None,
            "item_evidence": {
                "item_identifier": line,
                "amount": line,
                "due_date": line,
            },
        }
        for identifier, amount, due, line in (
            ("TEST-A", 120, "2026-12-10", content.splitlines()[0]),
            ("TEST-B", 180, "2026-12-20", content.splitlines()[1]),
        )
    ]
    with patch(
        "doc_intelligence_hub.modules.action_queue.analyzer.chat_json",
        new_callable=AsyncMock,
        return_value={"actions": items, "document_assessment": {}},
    ) as chat:
        result = await OllamaAnalyzer().analyze_document({"id": 42, "content": content})
    assert len(result["actions"]) == 2
    assert [a["amount"] for a in result["actions"]] == [120, 180]
    assert all(a["paid_date"] is None and not a["item_review_reasons"] for a in result["actions"])
    assert "Do not create an additional action for the statement total" in chat.call_args.args[0]


def test_multi_payment_missing_or_duplicate_identifiers_requires_review():
    analyzer = OllamaAnalyzer()
    result = analyzer._validate_response(
        {
            "actions": [
                {"action_type": "PAY", "title": "First", "amount": 120},
                {"action_type": "PAY", "title": "Second", "amount": 180},
            ],
            "document_assessment": {},
        }
    )
    assert all(a["item_type"] and a["item_review_reasons"] for a in result["actions"])
    items = [
        {
            "action_type": "PAY",
            "title": title,
            "amount": 120,
            "currency": "USD",
            "item_type": "loan",
            "item_identifier": identifier,
            "due_date": "2026-12-10",
        }
        for title, identifier in (("First", "TEST-A"), ("Second", "test a"))
    ]
    result = analyzer._validate_response({"actions": items, "document_assessment": {}})
    assert all(
        "Duplicate or ambiguous item identifier" in a["item_review_reasons"]
        for a in result["actions"]
    )


class TestPromptBuildingWithIntegerTags:
    """Regression tests for the TypeError when Paperless returns integer tag IDs."""

    @pytest.fixture()
    def analyzer(self):
        with patch("doc_intelligence_hub.modules.action_queue.analyzer.get_llm_settings") as mock:
            mock.return_value.model = "test-model"
            mock.return_value.base_url = "http://localhost"
            return OllamaAnalyzer()

    @pytest.mark.asyncio
    async def test_requests_covered_period_in_existing_analysis_call(self, analyzer):
        analyzer.covered_date_ai_enabled = True
        response = {
            "actions": [],
            "covered_period": {
                "start_date": "2026-01-01",
                "end_date": "2026-01-31",
                "citation": "Statement period: January 1, 2026 to January 31, 2026",
            },
            "document_assessment": {"requires_action": False},
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = response
            result = await analyzer.analyze_document(
                {
                    "id": 17,
                    "title": "Synthetic statement",
                    "content": response["covered_period"]["citation"],
                }
            )
        mock_chat.assert_awaited_once()
        assert '"covered_period"' in mock_chat.await_args.args[0]
        assert result["covered_period"] == response["covered_period"]
        assert result["actions"] == []

    @pytest.mark.asyncio
    async def test_omits_covered_period_prompt_when_disabled(self, analyzer):
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {"actions": [], "document_assessment": {}}
            await analyzer.analyze_document({"id": 18, "content": "Synthetic document text"})
        assert "covered_period" not in mock_chat.await_args.args[0]

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        ("content", "expected"),
        [
            ("Minimum Payment Due: $25.00\nNew Balance: $200.00", 200.00),
            ("Minimum Payment Due: $25.00\nCredit Limit: $5000.00", None),
        ],
    )
    async def test_credit_card_corrects_llm_minimum_payment(self, analyzer, content, expected):
        document = {"title": "Credit Card Statement", "content": content}
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [
                    {
                        "action_type": "PAY",
                        "title": "Pay $25.00",
                        "summary": "Pay $25.00 by the due date.",
                        "amount": 25.00,
                    }
                ],
                "document_assessment": {"requires_action": True},
            }
            result = await analyzer.analyze_document(document)

        action = result["actions"][0]
        assert action["amount"] == expected
        assert "$25.00" not in action["title"]
        assert "$25.00" not in action["summary"]
        assert "statement balance" in mock_chat.call_args[0][0]

    @pytest.mark.asyncio
    async def test_integer_tag_ids_do_not_raise(self, analyzer):
        """Tags from Paperless API are integers — joining them must not TypeError."""
        document = {
            "title": "Electric Bill",
            "content": "Amount due: $50",
            "tags": [3, 7, 12],  # Paperless returns tag IDs as ints
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            # Should not raise TypeError: sequence item 0: expected str instance, int found
            result = await analyzer.analyze_document(document)
            assert result is not None
            # Verify the prompt was built with stringified tags
            call_args = mock_chat.call_args
            prompt_sent = call_args[0][0]
            assert "3, 7, 12" in prompt_sent

    @pytest.mark.asyncio
    async def test_string_tag_names_still_work(self, analyzer):
        """When tag_names are present (strings), they should work as before."""
        document = {
            "title": "Electric Bill",
            "content": "Amount due: $50",
            "tag_names": ["bills", "utilities"],
            "tags": [3, 7],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            result = await analyzer.analyze_document(document)
            assert result is not None
            prompt_sent = mock_chat.call_args[0][0]
            assert "bills, utilities" in prompt_sent

    @pytest.mark.asyncio
    async def test_empty_tags_do_not_raise(self, analyzer):
        """Empty tag lists should produce an empty string, not crash."""
        document = {
            "title": "Receipt",
            "content": "Thank you for your payment",
            "tags": [],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            result = await analyzer.analyze_document(document)
            assert result is not None

    @pytest.mark.asyncio
    async def test_mixed_types_in_tags(self, analyzer):
        """Handle edge case where tags might contain mixed types."""
        document = {
            "title": "Doc",
            "content": "Some content",
            "tags": [1, "manual-tag", 99],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            result = await analyzer.analyze_document(document)
            assert result is not None
            prompt_sent = mock_chat.call_args[0][0]
            assert "1, manual-tag, 99" in prompt_sent

    @pytest.mark.asyncio
    async def test_receipt_document_type_skips_llm_and_pay_action(self, analyzer):
        document = {
            "title": "Utility payment",
            "content": "Utility bill payment $142.50. Thank you for your payment.",
            "document_type_name": "Receipt",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            result = await analyzer.analyze_document(document)

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False
        mock_chat.assert_not_awaited()

    @pytest.mark.asyncio
    @pytest.mark.parametrize(
        "document",
        [
            {"document_type_name": "Check - Received", "content": "Check amount: $45.00"},
            {
                "document_type_name": "Letter",
                "content": "Check number 123. Please detach before depositing.",
            },
        ],
    )
    async def test_received_check_does_not_create_payment_action(self, analyzer, document):
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            result = await analyzer.analyze_document(document)
        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False
        mock_chat.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_received_check_with_payment_request_is_reviewed(self, analyzer):
        result = await analyzer.analyze_document(
            {"document_type_name": "Check - Received", "content": "Balance due: $42.00"}
        )
        assert result["actions"][0]["action_type"] == "REVIEW"
        assert result["document_assessment"]["overall_confidence"] == 50

    @pytest.mark.asyncio
    async def test_payment_confirmation_without_receipt_metadata_skips_llm(self, analyzer):
        document = {
            "title": "Payment confirmation",
            "content": "Your payment was processed successfully. Total $142.50.",
            "document_type_name": "Correspondence",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            result = await analyzer.analyze_document(document)

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False
        mock_chat.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_confirmation_with_outstanding_balance_still_uses_llm(self, analyzer):
        document = {
            "title": "Payment update",
            "content": "We received your payment. Remaining balance due: $42.00.",
            "document_type_name": "Correspondence",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [{"action_type": "PAY"}],
                "document_assessment": {"requires_action": True},
            }
            await analyzer.analyze_document(document)

        mock_chat.assert_awaited_once()

    @pytest.mark.asyncio
    async def test_receipt_with_outstanding_balance_routes_to_review(self, analyzer):
        document = {
            "title": "Payment receipt",
            "content": "We received your payment. Remaining balance due: $42.00.",
            "document_type_name": "Receipt",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            result = await analyzer.analyze_document(document)

        assert result["actions"][0]["action_type"] == "REVIEW"
        assert result["document_assessment"]["requires_action"] is True
        assert result["document_assessment"]["overall_confidence"] < 70
        mock_chat.assert_not_awaited()

    @pytest.mark.asyncio
    async def test_document_type_is_included_in_prompt(self, analyzer):
        document = {
            "title": "Policy notice",
            "content": "Please review this policy notice.",
            "document_type_name": "Correspondence",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            await analyzer.analyze_document(document)

        assert "- Document type: Correspondence" in mock_chat.call_args[0][0]

    @pytest.mark.asyncio
    async def test_prompt_requires_an_unresolved_obligation_for_pay(self, analyzer):
        document = {
            "title": "Account notice",
            "content": "Please review this notice.",
            "document_type_name": "Correspondence",
            "tag_names": ["Inbox"],
        }
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {
                "actions": [],
                "document_assessment": {"requires_action": False},
            }
            await analyzer.analyze_document(document)

        prompt_sent = mock_chat.call_args[0][0]
        assert "PAY requires clear evidence of an unresolved obligation" in prompt_sent
        assert "use the explicitly stated payment due date" in prompt_sent
        assert "A due date alone does not establish" in prompt_sent
        assert "Generic billing-error rights" in prompt_sent
        assert "prefer REVIEW over DISPUTE" in prompt_sent
        assert (
            "Do not let dispute instructions obscure a separate payment obligation" in prompt_sent
        )
        assert "treat the receipt as reconciliation evidence" in prompt_sent
        assert "PAY|RESPOND|FILE" not in prompt_sent
        assert "- FILE:" not in prompt_sent
        assert "- ARCHIVE:" not in prompt_sent

    @pytest.mark.asyncio
    async def test_prompt_includes_payment_details_from_middle_of_long_document(self, analyzer):
        content = (
            "Beginning of statement. " * 120
            + "\nAmount due: $42.00. Payment due date: January 15, 2027.\n"
            + "Billing rights and other information. " * 120
        )
        with patch(
            "doc_intelligence_hub.modules.action_queue.analyzer.chat_json", new_callable=AsyncMock
        ) as mock_chat:
            mock_chat.return_value = {"actions": [], "document_assessment": {}}
            await analyzer.analyze_document({"title": "Statement", "content": content})

        assert (
            "Amount due: $42.00. Payment due date: January 15, 2027."
            in (mock_chat.await_args.args[0])
        )
        assert len(analyzer._truncate_content(content)) <= 4000

    def test_legacy_filing_result_becomes_no_action(self, analyzer):
        result = analyzer._validate_response(
            {
                "actions": [
                    {
                        "action_type": "ARCHIVE",
                        "title": "Archive statement",
                        "urgency": "LOW",
                    }
                ],
                "document_assessment": {
                    "requires_action": True,
                    "overall_confidence": 90,
                    "text_quality": "good",
                },
            }
        )

        assert result["actions"] == []
        assert result["document_assessment"]["requires_action"] is False

    def test_mixed_result_drops_filing_but_keeps_real_action(self, analyzer):
        result = analyzer._validate_response(
            {
                "actions": [
                    {"action_type": "FILE", "title": "File notice", "urgency": "LOW"},
                    {"action_type": "RESPOND", "title": "Reply to notice", "urgency": "HIGH"},
                ],
                "document_assessment": {
                    "requires_action": True,
                    "overall_confidence": 88,
                    "primary_action_index": 1,
                    "text_quality": "good",
                },
            }
        )

        assert [action["action_type"] for action in result["actions"]] == ["RESPOND"]
        assert result["document_assessment"]["requires_action"] is True
        assert result["document_assessment"]["primary_action_index"] == 0


def test_normalize_extracted_data_keeps_safe_links_and_rejects_unsafe_urls():
    extracted = normalize_extracted_data(
        {
            "payment_url": "https://billing.example/pay",
            "links": [
                {"url": "https://billing.example/pay", "label": "Duplicate", "purpose": "payment"},
                {"url": "www.example.com/form", "label": "Complete form", "purpose": "form"},
                {"url": "javascript:alert(1)", "label": "Unsafe", "purpose": "other"},
            ],
        }
    )

    assert extracted["links"] == [
        {"url": "https://billing.example/pay", "label": "Pay online", "purpose": "payment"},
        {"url": "https://www.example.com/form", "label": "Complete form", "purpose": "form"},
    ]
