from __future__ import annotations

import asyncio
import json
import sqlite3
import time
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, call

import httpx
import pytest
from fastapi import FastAPI

from doc_intelligence_hub.api.app import HubSettings, create_app
from doc_intelligence_hub.api.routers import investigations
from doc_intelligence_hub.modules.triage import database as triage_database


@pytest.fixture
def setup_investigations(tmp_path, monkeypatch):
    database = tmp_path / "investigations.db"
    monkeypatch.setenv("OWL_INVESTIGATIONS_DB_PATH", str(database))
    monkeypatch.setattr(
        triage_database, "_db_url", f"sqlite:///{(tmp_path / 'triage.db').as_posix()}"
    )
    monkeypatch.setattr(triage_database, "_engine", None)
    triage_database.init_db()
    triage_database.set_triage_setting("investigations_enabled", "true")
    paperless = AsyncMock()
    documents = {
        1: {"id": 1, "title": "Primary"},
        2: {"id": 2, "title": "Related"},
        3: {"id": 3, "title": "Unlinked"},
    }
    paperless.get_document.side_effect = lambda document_id: documents[document_id]
    paperless.get_document_content.side_effect = lambda document_id: {
        1: "A" * (investigations.OCR_LIMIT + 1),
        2: "",
        3: "unlinked",
    }[document_id]
    monkeypatch.setattr(investigations, "make_paperless_client", lambda *a, **kw: paperless)
    monkeypatch.setattr(
        investigations,
        "list_document_relationships",
        lambda _: [{"source_document_id": 1, "target_document_id": 2}],
    )
    completion = AsyncMock(
        return_value=SimpleNamespace(
            choices=[
                SimpleNamespace(
                    message=SimpleNamespace(
                        content=json.dumps(
                            {
                                "segments": [
                                    {"text": "The evidence is incomplete.", "source_ids": [1, 2]}
                                ]
                            }
                        ),
                        tool_calls=None,
                    )
                )
            ]
        )
    )
    monkeypatch.setattr(
        investigations,
        "get_llm_client",
        lambda: SimpleNamespace(
            chat=SimpleNamespace(completions=SimpleNamespace(create=completion))
        ),
    )
    monkeypatch.setattr(investigations, "get_llm_settings", lambda: SimpleNamespace(model="test"))
    app = FastAPI()
    app.include_router(investigations.router)
    return app, paperless, completion, database


async def finish(app):
    await asyncio.gather(*list(app.state.investigation_tasks))


@pytest.mark.asyncio
async def test_discovery_returns_only_bounded_candidate_metadata(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    paperless.list_documents.return_value = [
        {"id": 1, "title": "Bill", "created": "2026-01-01", "content": "private OCR"},
        {"id": 2, "title": "Notice", "created": "2025-12-01", "content": "other OCR"},
    ]
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations/discovery", json={"query": " energy ", "limit": 1}
        )
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    assert response.json() == {
        "candidates": [{"id": 1, "title": "Bill", "created": "2026-01-01"}],
        "limited": True,
    }
    paperless.list_documents.assert_awaited_once_with(query="energy", limit=2)
    paperless.get_document_content.assert_not_awaited()
    completion.assert_not_awaited()
    paperless.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_discovery_rejects_invalid_input_and_respects_feature_gate(setup_investigations):
    app, paperless, _, _ = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for body in [
            {"query": "  "},
            {"query": "energy", "limit": 0},
            {"query": "energy", "limit": 51},
            {"query": "energy", "limit": True},
            {"query": "energy", "extra": "unexpected"},
        ]:
            assert (
                await client.post("/api/investigations/discovery", json=body)
            ).status_code == 422
        triage_database.set_triage_setting("investigations_enabled", "false")
        response = await client.post("/api/investigations/discovery", json={"query": "energy"})
    assert response.status_code == 503
    assert response.headers["cache-control"] == "no-store"
    paperless.list_documents.assert_not_awaited()


@pytest.mark.asyncio
async def test_discovery_reports_source_errors_without_exposing_details(setup_investigations):
    app, paperless, _, _ = setup_investigations
    paperless.list_documents.side_effect = httpx.ConnectError("sensitive source details")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post("/api/investigations/discovery", json={"query": "energy"})
    assert response.status_code == 503
    assert response.headers["cache-control"] == "no-store"
    assert "sensitive" not in response.text
    paperless.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_discovery_rejects_malformed_paperless_metadata(setup_investigations):
    app, paperless, _, _ = setup_investigations
    paperless.list_documents.return_value = [{"title": "Missing document ID", "content": "secret"}]
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post("/api/investigations/discovery", json={"query": "energy"})
    assert response.status_code == 503
    assert "secret" not in response.text
    assert response.headers["cache-control"] == "no-store"
    paperless.aclose.assert_awaited_once()


@pytest.mark.asyncio
async def test_job_persists_bounded_sources_and_discloses_ocr(setup_investigations):
    app, paperless, completion, database = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "What happened?",
                "related_document_ids": [2],
                "provider_consent": True,
            },
        )
        assert response.status_code == 202
        assert response.headers["cache-control"] == "no-store"
        assert response.json()["status"] == "queued"
        job_id = response.json()["id"]
        await finish(app)
        result = await client.get(f"/api/investigations/{job_id}")
        assert result.headers["cache-control"] == "no-store"
        payload = result.json()
        assert payload["status"] == "completed"
        assert payload["sources"] == [{"id": 1, "title": "Primary"}, {"id": 2, "title": "Related"}]
        assert "[source:1] [source:2]" in payload["answer"]
        assert "Document #1: OCR truncated" in payload["answer"]
        assert "Document #2: no OCR text available" in payload["answer"]
        kwargs = completion.await_args.kwargs
        assert kwargs["extra_headers"] == {
            "x-bf-mcp-include-clients": "",
            "x-bf-mcp-include-tools": "",
        }
        data = json.loads(kwargs["messages"][1]["content"])
        assert len(data["documents"][0]["ocr"]) == investigations.OCR_LIMIT
        assert paperless.get_document_content.await_count == 2
        with sqlite3.connect(database) as conn:
            row = conn.execute("SELECT answer, document_ids FROM investigations").fetchone()
        assert "AAAAAA" not in row[0] and json.loads(row[1]) == [1, 2]


@pytest.mark.asyncio
async def test_followup_uses_original_scope_and_bounded_conversation_without_persisting(
    setup_investigations,
):
    app, paperless, completion, database = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        original = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "related_document_ids": [2],
                "question": "Original question",
                "provider_consent": True,
            },
        )
        await finish(app)
        original_id = original.json()["id"]
        answer = (await client.get(f"/api/investigations/{original_id}")).json()["answer"]
        completion.reset_mock()
        paperless.get_document_content.reset_mock()
        body = {
            "question": "What happened next?",
            "history": [{"question": "Original question", "answer": answer}],
            "provider_consent": True,
        }
        response = await client.post(f"/api/investigations/{original_id}/follow-ups", json=body)
        assert response.status_code == 202
        assert response.headers["cache-control"] == "no-store"
        await finish(app)
        followup_id = response.json()["id"]
        followup = await client.get(f"/api/investigations/{original_id}/follow-ups/{followup_id}")
        assert followup.status_code == 200 and followup.json()["status"] == "completed"
        sent = json.loads(completion.await_args.kwargs["messages"][1]["content"])
        assert sent["previous_exchanges"] == body["history"]
        assert sent["question"] == body["question"]
        assert [doc["id"] for doc in sent["documents"]] == [1, 2]
        assert paperless.get_document_content.await_args_list == [call(1), call(2)]
        assert (
            await client.get(f"/api/investigations/other/follow-ups/{followup_id}")
        ).status_code == 404
        with sqlite3.connect(database) as conn:
            assert conn.execute("SELECT COUNT(*) FROM investigations").fetchone()[0] == 1
            assert "What happened next?" not in str(
                conn.execute("SELECT * FROM investigations").fetchall()
            )


@pytest.mark.asyncio
async def test_followup_enforces_consent_history_limits_and_source_access(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        original = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "related_document_ids": [2],
                "question": "Original",
                "provider_consent": True,
            },
        )
        await finish(app)
        original_id = original.json()["id"]
        completion.reset_mock()
        paperless.get_document_content.reset_mock()
        url = f"/api/investigations/{original_id}/follow-ups"
        body = {"question": "Why?", "history": [{"question": "Original", "answer": "Answer"}]}
        for invalid in [
            body,
            {**body, "provider_consent": 1},
            {**body, "provider_consent": True, "history": []},
            {**body, "provider_consent": True, "history": body["history"] * 6},
            {**body, "provider_consent": True, "related_document_ids": [3]},
            {
                **body,
                "provider_consent": True,
                "history": [
                    {"question": "x", "answer": "a" * 13_000},
                    {"question": "x", "answer": "b" * 13_000},
                ],
            },
        ]:
            assert (await client.post(url, json=invalid)).status_code == 422
        paperless.get_document.side_effect = lambda document_id: {"id": 99}
        assert (await client.post(url, json={**body, "provider_consent": True})).status_code == 404
        paperless.get_document_content.assert_not_awaited()
        completion.assert_not_awaited()


@pytest.mark.asyncio
async def test_invalid_followup_does_not_echo_conversation_or_allow_caching(setup_investigations):
    app, _, _, _ = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations/original/follow-ups",
            json={
                "question": "confidential question",
                "history": [
                    {"question": "private context", "answer": "a" * 13_000},
                    {"question": "private context", "answer": "b" * 13_000},
                ],
                "provider_consent": True,
            },
        )
    assert response.status_code == 422
    assert response.headers["cache-control"] == "no-store"
    assert "confidential question" not in response.text
    assert "private context" not in response.text
    assert "Conversation context is too long" in response.text


@pytest.mark.asyncio
async def test_followup_expires_and_rechecks_source_access(setup_investigations, monkeypatch):
    app, paperless, _, _ = setup_investigations
    monkeypatch.setattr(investigations, "FOLLOWUP_RETENTION_SECONDS", 0.1)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        original = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "related_document_ids": [2],
                "question": "Original",
                "provider_consent": True,
            },
        )
        await finish(app)
        original_id = original.json()["id"]
        response = await client.post(
            f"/api/investigations/{original_id}/follow-ups",
            json={
                "question": "Why?",
                "history": [{"question": "Original", "answer": "Answer"}],
                "provider_consent": True,
            },
        )
        await finish(app)
        url = f"/api/investigations/{original_id}/follow-ups/{response.json()['id']}"
        paperless.get_document.side_effect = lambda document_id: {"id": 99}
        assert (await client.get(url)).status_code == 404
        paperless.get_document.side_effect = lambda document_id: {"id": document_id}
        await asyncio.sleep(0.15)
        expired = await client.get(url)
        assert expired.status_code == 404
        assert expired.headers["cache-control"] == "no-store"


@pytest.mark.asyncio
async def test_followup_fails_closed_if_source_access_changes_before_ocr(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        original = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "related_document_ids": [2],
                "question": "Original",
                "provider_consent": True,
            },
        )
        await finish(app)
        original_id = original.json()["id"]
        completion.reset_mock()
        paperless.get_document_content.reset_mock()
        paperless.get_document.side_effect = [
            {"id": 1},
            {"id": 2},
            {"id": 1},
            {"id": 99},
        ]
        response = await client.post(
            f"/api/investigations/{original_id}/follow-ups",
            json={
                "question": "Why?",
                "history": [{"question": "Original", "answer": "Answer"}],
                "provider_consent": True,
            },
        )
        await finish(app)
        paperless.get_document.side_effect = lambda document_id: {"id": document_id}
        result = await client.get(
            f"/api/investigations/{original_id}/follow-ups/{response.json()['id']}"
        )
        assert result.json()["status"] == "failed"
        paperless.get_document_content.assert_not_awaited()
        completion.assert_not_awaited()


@pytest.mark.asyncio
async def test_unlinked_and_unavailable_fail_closed(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [3],
                "provider_consent": True,
            },
        )
        await finish(app)
        assert (await client.get("/api/investigations/" + response.json()["id"])).json()[
            "status"
        ] == "failed"
        paperless.get_document_content.assert_not_awaited()
        completion.assert_not_awaited()
        paperless.get_document.side_effect = [{"id": 1}, RuntimeError("sensitive upstream detail")]
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [2],
                "provider_consent": True,
            },
        )
        await finish(app)
        paperless.get_document.side_effect = lambda document_id: {"id": document_id}
        job = (await client.get("/api/investigations/" + response.json()["id"])).json()
        assert job["status"] == "failed"
        assert "sensitive" not in job["error"]
        completion.assert_not_awaited()


@pytest.mark.asyncio
async def test_selected_scope_includes_accessible_unlinked_documents(
    setup_investigations, monkeypatch
):
    app, paperless, completion, _ = setup_investigations
    relationships = Mock(side_effect=AssertionError("Selected scope must not query relationships"))
    monkeypatch.setattr(investigations, "list_document_relationships", relationships)
    completion.return_value.choices[0].message.content = json.dumps(
        {"segments": [{"text": "Selected evidence.", "source_ids": [1, 3]}]}
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [3],
                "provider_consent": True,
                "evidence_scope": "selected",
            },
        )
        assert response.status_code == 202
        await finish(app)
        job = (await client.get("/api/investigations/" + response.json()["id"])).json()
    assert job["status"] == "completed"
    assert job["sources"] == [{"id": 1, "title": "Primary"}, {"id": 3, "title": "Unlinked"}]
    assert "[source:1] [source:3]" in job["answer"]
    sent = json.loads(completion.await_args.kwargs["messages"][1]["content"])
    assert [doc["id"] for doc in sent["documents"]] == [1, 3]
    assert sent["documents"][1]["ocr"] == "unlinked"
    assert paperless.get_document_content.await_args_list == [call(1), call(3)]
    relationships.assert_not_called()


@pytest.mark.asyncio
async def test_selected_scope_requires_explicit_consent(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    body = {
        "document_id": 1,
        "question": "Explain",
        "related_document_ids": [3],
        "evidence_scope": "selected",
    }
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for consent in ({}, {"provider_consent": False}, {"provider_consent": 1}):
            assert (
                await client.post("/api/investigations", json={**body, **consent})
            ).status_code == 422
    paperless.get_document.assert_not_awaited()
    paperless.get_document_content.assert_not_awaited()
    completion.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("unavailable", ["forbidden", "wrong_id"])
async def test_selected_scope_rejects_inaccessible_documents_before_ocr(
    setup_investigations, unavailable
):
    app, paperless, completion, _ = setup_investigations

    def get_document(document_id):
        if document_id == 1:
            return {"id": 1}
        if unavailable == "wrong_id":
            return {"id": 4}
        raise httpx.HTTPStatusError(
            "private upstream detail",
            request=httpx.Request("GET", "http://paperless"),
            response=httpx.Response(403),
        )

    paperless.get_document.side_effect = get_document
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [3],
                "provider_consent": True,
                "evidence_scope": "selected",
            },
        )
        assert response.status_code == 202
        await finish(app)
        paperless.get_document.side_effect = lambda document_id: {"id": document_id}
        job = (await client.get("/api/investigations/" + response.json()["id"])).json()
    assert job["status"] == "failed"
    assert "private" not in job["error"]
    assert "accessible" in job["error"] and "linked" not in job["error"]
    paperless.get_document_content.assert_not_awaited()
    completion.assert_not_awaited()


@pytest.mark.asyncio
@pytest.mark.parametrize("scope", [{}, {"evidence_scope": "linked"}])
async def test_linked_scope_rechecks_relationships_before_provider(
    setup_investigations, monkeypatch, scope
):
    app, paperless, completion, _ = setup_investigations
    relationships = Mock(side_effect=[[{"source_document_id": 1, "target_document_id": 2}], []])
    monkeypatch.setattr(investigations, "list_document_relationships", relationships)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [2],
                "provider_consent": True,
                **scope,
            },
        )
        await finish(app)
        job = (await client.get("/api/investigations/" + response.json()["id"])).json()
    assert job["status"] == "failed"
    assert relationships.call_count == 2
    assert paperless.get_document_content.await_count == 2
    completion.assert_not_awaited()


@pytest.mark.asyncio
async def test_revoked_access_and_invalid_citations(setup_investigations):
    app, paperless, completion, _ = setup_investigations
    completion.return_value.choices[0].message.content = json.dumps(
        {"segments": [{"text": "Claim.", "source_ids": [999]}]}
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [2],
                "provider_consent": True,
            },
        )
        job_id = response.json()["id"]
        await finish(app)
        assert (await client.get(f"/api/investigations/{job_id}")).json()["status"] == "failed"
        paperless.get_document.side_effect = httpx.ConnectError("private upstream error")
        denied = await client.get(f"/api/investigations/{job_id}")
        assert denied.status_code == 503
        assert denied.headers["cache-control"] == "no-store"
        assert "private" not in denied.text and "sources" not in denied.text


@pytest.mark.asyncio
async def test_access_rechecked_before_and_after_completion(setup_investigations):
    app, paperless, _, _ = setup_investigations
    gate = asyncio.Event()

    async def content(document_id):
        await gate.wait()
        return "OCR"

    paperless.get_document_content.side_effect = content
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "Explain",
                "related_document_ids": [2],
                "provider_consent": True,
            },
        )
        job_id = response.json()["id"]
        await asyncio.sleep(0)
        paperless.get_document.side_effect = httpx.HTTPStatusError(
            "access revoked",
            request=httpx.Request("GET", "http://paperless"),
            response=httpx.Response(403),
        )
        denied = await client.get(f"/api/investigations/{job_id}")
        assert denied.status_code == 404 and "Primary" not in denied.text
        paperless.get_document.side_effect = lambda document_id: {
            "id": document_id,
            "title": f"Document {document_id}",
        }
        gate.set()
        await finish(app)
        assert (await client.get(f"/api/investigations/{job_id}")).json()["status"] == "completed"
        paperless.get_document.side_effect = httpx.HTTPStatusError(
            "access revoked",
            request=httpx.Request("GET", "http://paperless"),
            response=httpx.Response(404),
        )
        denied = await client.get(f"/api/investigations/{job_id}")
        assert denied.status_code == 404
        assert "evidence" not in denied.text and "Document 1" not in denied.text


@pytest.mark.parametrize(
    "content",
    [
        '{"segments":[{"text":"See [source:999]","source_ids":[1]}]}',
        '{"segments":[{"text":"See [ SOURCE :999]","source_ids":[1]}]}',
        '{"segments":[{"text":"Claim","source_ids":[]}]}',
        '{"segments":[{"text":"Claim","source_ids":[true]}]}',
    ],
)
def test_rejects_untrusted_citations(content):
    with pytest.raises(ValueError):
        investigations._render_answer(content, {1, 2})


def test_normal_numbers_are_not_mistaken_for_citations():
    text = "Paid 2 bills; valid 30 days; account #123."
    payload = json.dumps({"segments": [{"text": text, "source_ids": [1]}]})
    assert investigations._render_answer(payload, {1}) == f"{text} [source:1]"


@pytest.mark.asyncio
async def test_opt_in_and_explicit_provider_consent(setup_investigations, monkeypatch):
    app, paperless, completion, _ = setup_investigations
    body = {"document_id": 1, "question": "private", "related_document_ids": []}
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        assert (await client.post("/api/investigations", json=body)).status_code == 422
        assert (
            await client.post("/api/investigations", json={**body, "provider_consent": False})
        ).status_code == 422
        assert (
            await client.post("/api/investigations", json={**body, "provider_consent": 1})
        ).status_code == 422
        triage_database.set_triage_setting("investigations_enabled", "false")
        disabled = await client.post("/api/investigations", json={**body, "provider_consent": True})
        assert disabled.status_code == 503
        assert disabled.headers["cache-control"] == "no-store"
        assert (await client.get("/api/investigations/any")).status_code == 503
        paperless.get_document.assert_not_awaited()
        completion.assert_not_awaited()


@pytest.mark.asyncio
async def test_audit_logs_only_safe_metadata(setup_investigations, caplog):
    import logging

    app, _, _, _ = setup_investigations
    caplog.set_level(logging.INFO, logger=investigations.__name__)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/api/investigations",
            json={
                "document_id": 1,
                "question": "sensitive question",
                "related_document_ids": [2],
                "provider_consent": True,
            },
        )
        await finish(app)
    assert response.json()["id"] in caplog.text
    assert "documents=[1, 2]" in caplog.text and "status=completed" in caplog.text
    assert "sensitive question" not in caplog.text
    assert "AAAAAA" not in caplog.text and "evidence is incomplete" not in caplog.text


@pytest.mark.asyncio
async def test_stale_job_expiry_retention_and_input_bounds(setup_investigations):
    app, _, _, database = setup_investigations
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        for body in [
            {"document_id": 1, "question": " ", "related_document_ids": []},
            {"document_id": 1, "question": "x" * 2001, "related_document_ids": []},
            {"document_id": 1, "question": "x", "related_document_ids": [2, 3, 4, 5, 6]},
            {"document_id": 1, "question": "x", "related_document_ids": [1]},
            {"document_id": True, "question": "x", "related_document_ids": []},
            {
                "document_id": 1,
                "question": "x",
                "related_document_ids": [3, 3],
                "evidence_scope": "selected",
            },
            {
                "document_id": 1,
                "question": "x",
                "related_document_ids": [2, 3, 4, 5, 6],
                "evidence_scope": "selected",
            },
            {
                "document_id": 1,
                "question": "x",
                "related_document_ids": [],
                "evidence_scope": "all",
            },
        ]:
            assert (
                await client.post("/api/investigations", json={**body, "provider_consent": True})
            ).status_code == 422
        investigations._save(investigations.Investigation(id="stale", status="running"), [1])
        investigations._save(investigations.Investigation(id="old", status="completed"), [1])
        with sqlite3.connect(database) as conn:
            conn.execute(
                "UPDATE investigations SET updated=? WHERE id='stale'", (time.time() - 301,)
            )
            conn.execute(
                "UPDATE investigations SET updated=? WHERE id='old'",
                (time.time() - investigations.RETENTION_SECONDS - 1,),
            )
        assert (await client.get("/api/investigations/stale")).json()["status"] == "failed"
        assert (await client.get("/api/investigations/old")).status_code == 404


@pytest.mark.asyncio
async def test_registered_app_preserves_no_store_on_errors(setup_investigations):
    app = create_app(HubSettings())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get("/api/investigations/missing")
    assert response.status_code == 404
    assert response.headers["cache-control"] == "no-store"
