from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field, field_validator

from doc_intelligence_hub.api.document_access import (
    DOCUMENT_ACCESS_ERRORS,
    raise_document_access_error,
)
from doc_intelligence_hub.api.routers import get_loaded_statement_config, make_paperless_client
from doc_intelligence_hub.core.llm import (
    get_llm_settings,
    validate_model_availability,
)
from doc_intelligence_hub.core.llm import (
    health_check as llm_health_check,
)

router = APIRouter(prefix="/api", tags=["system"])


class LLMSettingsUpdate(BaseModel):
    llm_model: str | None = None
    llm_base_url: str | None = None
    write_to_paperless: bool | None = None
    covered_date_ai_enabled: bool | None = None
    investigations_enabled: bool | None = None


class LLMTestRequest(BaseModel):
    base_url: str
    model: str | None = None


class CurrencySettingsUpdate(BaseModel):
    default_currency: str = Field(pattern=r"^[A-Z]{3}$")


class ViewerSettingsUpdate(BaseModel):
    default_pdf_viewer: Literal["browser", "owl"]


class CorrespondentCategoryTagsUpdate(BaseModel):
    tag_ids: list[int] = Field(max_length=500)

    @field_validator("tag_ids")
    @classmethod
    def validate_tag_ids(cls, value: list[int]) -> list[int]:
        if any(tag_id <= 0 for tag_id in value) or len(value) != len(set(value)):
            raise ValueError("Tag IDs must be unique positive integers.")
        return value


def _correspondent_category_tag_ids() -> list[int]:
    import json

    from doc_intelligence_hub.modules.triage.database import get_triage_setting

    try:
        value = json.loads(get_triage_setting("correspondent_category_tag_ids", "[]") or "[]")
    except (TypeError, ValueError):
        return []
    return (
        value
        if isinstance(value, list) and all(type(item) is int and item > 0 for item in value)
        else []
    )


@router.get("/correspondent-category-tags")
async def get_correspondent_category_tags(request: Request) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=20.0)
    tag_ids = _correspondent_category_tag_ids()
    try:
        try:
            tags = await client.list_tags()
            return {"tag_ids": tag_ids, "tags": tags, "available": True}
        except Exception:
            return {
                "tag_ids": tag_ids,
                "tags": [],
                "available": False,
                "error": "Paperless tags are unavailable. Existing category links are unchanged.",
            }
    finally:
        await client.aclose()


@router.put("/correspondent-category-tags")
async def update_correspondent_category_tags(
    request: Request, body: CorrespondentCategoryTagsUpdate
) -> dict[str, Any]:
    import json

    from fastapi import HTTPException

    from doc_intelligence_hub.modules.triage.database import set_triage_setting

    client = make_paperless_client(request, timeout=20.0)
    try:
        try:
            tags = await client.list_tags()
        except Exception as exc:
            raise HTTPException(
                status_code=503,
                detail="Paperless tags are unavailable; curated choices were not changed.",
            ) from exc
        available_ids = {int(tag["id"]) for tag in tags}
        if not set(body.tag_ids).issubset(available_ids | set(_correspondent_category_tag_ids())):
            raise HTTPException(status_code=422, detail="Choose existing Paperless tags.")
        set_triage_setting("correspondent_category_tag_ids", json.dumps(body.tag_ids))
        return {"tag_ids": body.tag_ids, "tags": tags, "available": True}
    finally:
        await client.aclose()


@router.get("/currency-settings")
async def get_currency_settings() -> dict[str, str]:
    from doc_intelligence_hub.modules.triage.database import get_triage_setting

    return {"default_currency": get_triage_setting("default_currency", "USD") or "USD"}


@router.put("/currency-settings")
async def update_currency_settings(body: CurrencySettingsUpdate) -> dict[str, str]:
    from doc_intelligence_hub.modules.triage.database import set_triage_setting

    set_triage_setting("default_currency", body.default_currency)
    return {"default_currency": body.default_currency}


@router.get("/viewer-settings")
async def get_viewer_settings() -> dict[str, str]:
    from doc_intelligence_hub.modules.triage.database import get_triage_setting

    viewer = get_triage_setting("default_pdf_viewer", "browser")
    return {"default_pdf_viewer": "owl" if viewer == "owl" else "browser"}


@router.put("/viewer-settings")
async def update_viewer_settings(body: ViewerSettingsUpdate) -> dict[str, str]:
    from doc_intelligence_hub.modules.triage.database import set_triage_setting

    set_triage_setting("default_pdf_viewer", body.default_pdf_viewer)
    return {"default_pdf_viewer": body.default_pdf_viewer}


async def _paperless_status(request: Request) -> dict[str, Any]:
    try:
        client = make_paperless_client(request, timeout=10.0)
        health = await client.health_check()
        return {"status": "ok", **health}
    except Exception as exc:
        return {"status": "error", "message": str(exc)}


async def _statement_status(request: Request) -> dict[str, Any]:
    config = get_loaded_statement_config(request)
    if config is None:
        return {
            "status": "error",
            "config_path": str(request.app.state.statement_tracker_config),
            "message": "Statement tracker config could not be loaded.",
        }
    return {
        "status": "ok",
        "config_path": str(request.app.state.statement_tracker_config),
        "source_mode": config.source.mode,
        "paperless_url": config.source.paperless_url,
    }


async def _queue_status(request: Request) -> dict[str, Any]:
    llm_settings = get_llm_settings()
    health = await llm_health_check()

    # Include model validation result if available from startup check
    model_validation = getattr(request.app.state, "llm_model_validation", None)

    result = {
        "status": "ok" if health.get("status") == "ok" else "degraded",
        "llm_base_url": llm_settings.base_url,
        "llm_model": llm_settings.model,
        "last_run": request.app.state.last_queue_status,
        "write_to_paperless": request.app.state.hub_settings.write_to_paperless,
    }

    if model_validation and model_validation.get("available") is False:
        result["status"] = "error"
        result["model_available"] = False
        result["model_warning"] = model_validation.get("message")
    elif model_validation:
        result["model_available"] = model_validation.get("available")

    return result


def _eob_status(request: Request) -> dict[str, Any]:
    return {
        "status": "ok",
        "read_only": True,
        "last_run_available": request.app.state.last_eob_results is not None,
    }


@router.get("/status")
async def api_status(request: Request) -> dict[str, Any]:
    paperless = await _paperless_status(request)
    statements = await _statement_status(request)
    queue = await _queue_status(request)
    eob = _eob_status(request)

    module_states = [paperless["status"], statements["status"], queue["status"], eob["status"]]
    overall = (
        "error" if "error" in module_states else "degraded" if "degraded" in module_states else "ok"
    )

    return {
        "status": overall,
        "service": "document-intelligence-hub",
        "modules": {
            "paperless": paperless,
            "statements": statements,
            "eob_matching": eob,
            "action_queue": queue,
        },
    }


@router.get("/paperless/health")
async def paperless_health(request: Request) -> dict[str, Any]:
    return await _paperless_status(request)


@router.get("/paperless/tags")
async def paperless_tags(request: Request) -> list[dict[str, Any]]:
    """Tag catalog shared by every tag display and picker."""
    client = make_paperless_client(request, timeout=20.0)
    try:
        tags = await client.list_tags()
    finally:
        await client.aclose()
    return [
        {key: item.get(key) for key in ("id", "name", "color", "text_color", "parent")}
        for item in tags
    ]


@router.get("/paperless/stats")
async def paperless_stats(request: Request) -> dict[str, Any]:
    client = make_paperless_client(request, timeout=20.0)
    health = await client.health_check()
    tags = await client.list_tags()
    correspondents = await client.list_correspondents()
    return {
        "status": "ok",
        "document_count": health.get("documents", 0),
        "tag_count": len(tags),
        "correspondent_count": len(correspondents),
        "tags": [{"id": item["id"], "name": item["name"]} for item in tags],
        "correspondents": [{"id": item["id"], "name": item["name"]} for item in correspondents],
    }


@router.get("/settings")
async def get_settings(request: Request) -> dict[str, Any]:
    """Get current runtime settings (safe subset)."""
    from doc_intelligence_hub.modules.triage.database import get_triage_setting

    hub = request.app.state.hub_settings
    llm = get_llm_settings()
    return {
        "llm_base_url": llm.base_url,
        "llm_model": llm.model,
        "write_to_paperless": hub.write_to_paperless,
        "covered_date_ai_enabled": hub.covered_date_ai_enabled,
        "investigations_enabled": get_triage_setting("investigations_enabled", "false") == "true",
        "paperless_url": hub.paperless_url,
        # Legacy fields for backwards compat with existing admin UI
        "ollama_url": llm.base_url,
        "ollama_model": llm.model,
    }


@router.put("/settings")
async def update_settings(request: Request, body: LLMSettingsUpdate) -> dict[str, Any]:
    """Update runtime settings (persists for this server session)."""
    from doc_intelligence_hub.modules.triage.database import (
        get_triage_setting,
        set_triage_setting,
    )

    hub = request.app.state.hub_settings
    changed = []
    if body.llm_model is not None:
        hub.llm_model = body.llm_model
        changed.append("llm_model")
    if body.llm_base_url is not None:
        hub.llm_base_url = body.llm_base_url
        changed.append("llm_base_url")
    if body.write_to_paperless is not None:
        hub.write_to_paperless = body.write_to_paperless
        changed.append("write_to_paperless")
    if body.covered_date_ai_enabled is not None:
        hub.covered_date_ai_enabled = body.covered_date_ai_enabled
        changed.append("covered_date_ai_enabled")
    if body.investigations_enabled is not None:
        set_triage_setting(
            "investigations_enabled", "true" if body.investigations_enabled else "false"
        )
        changed.append("investigations_enabled")
    llm = get_llm_settings()
    return {
        "status": "ok",
        "changed": changed,
        "settings": {
            "llm_base_url": hub.llm_base_url or llm.base_url,
            "llm_model": hub.llm_model or llm.model,
            "write_to_paperless": hub.write_to_paperless,
            "covered_date_ai_enabled": hub.covered_date_ai_enabled,
            "investigations_enabled": get_triage_setting("investigations_enabled", "false")
            == "true",
        },
    }


@router.post("/llm/test")
async def test_llm_connection(body: LLMTestRequest) -> dict[str, Any]:
    """Test LLM connectivity using the provided URL (not the server-side default).

    This is used by the settings UI 'Test Connection' button so users can verify
    their entered Bifrost/Ollama URL before saving.
    """
    from openai import AsyncOpenAI

    base_url = body.base_url.strip().rstrip("/")
    model = body.model or get_llm_settings().model

    client = AsyncOpenAI(base_url=base_url, api_key="bifrost", timeout=15.0)
    try:
        response = await client.chat.completions.create(
            model=model,
            messages=[{"role": "user", "content": "ping"}],
            max_tokens=5,
        )
        return {
            "status": "ok",
            "base_url": base_url,
            "model": model,
            "response": response.choices[0].message.content,
        }
    except Exception as e:
        return {
            "status": "error",
            "base_url": base_url,
            "model": model,
            "message": str(e),
        }


@router.get("/llm/models")
async def list_available_models() -> dict[str, Any]:
    """Check which models the LLM gateway reports as available.

    Queries Bifrost/Ollama's /models endpoint and indicates whether the
    currently configured model is in the list. Use this to detect
    misconfiguration before the first LLM call fails.
    """
    return await validate_model_availability()


@router.get("/documents/{document_id}/metadata")
async def document_metadata(request: Request, document_id: int) -> dict[str, Any]:
    """Get document metadata and text content for inline preview."""
    client = make_paperless_client(request, timeout=15.0)
    try:
        doc = await client.get_document(document_id)
        content = await client.get_document_content(document_id)
    except DOCUMENT_ACCESS_ERRORS as exc:
        raise_document_access_error(exc, document_id)

    # Build Paperless deep link
    settings = request.app.state.hub_settings
    paperless_url = (settings.paperless_browser_url or settings.paperless_url or "").rstrip("/")
    paperless_doc_url = (
        f"{paperless_url}/documents/{document_id}/details" if paperless_url else None
    )

    return {
        "id": doc["id"],
        "title": doc.get("title", ""),
        "original_file_name": doc.get("original_file_name", doc.get("title", "")),
        "correspondent": doc.get("correspondent"),
        "tags": doc.get("tags", []),
        "page_count": doc.get("page_count"),
        "created": doc.get("created"),
        "added": doc.get("added"),
        "content": content[:3000],
        "content_length": len(content),
        "paperless_url": paperless_doc_url,
        "thumbnail_url": f"/api/statements/documents/{document_id}/thumb",
        "preview_url": f"/api/statements/documents/{document_id}/preview",
        "download_url": f"/api/documents/{document_id}/download",
    }


@router.get("/documents/{document_id}/download")
async def document_download(request: Request, document_id: int) -> Response:
    """Proxy the document PDF/file from Paperless for viewing."""
    client = make_paperless_client(request, timeout=30.0)
    import httpx

    async with httpx.AsyncClient(
        base_url=client.base_url,
        headers={"Authorization": f"Token {client.token}"},
        timeout=30.0,
    ) as http:
        resp = await http.get(f"/api/documents/{document_id}/download/")
        resp.raise_for_status()
        content_type = resp.headers.get("content-type", "application/pdf")
        filename = resp.headers.get("content-disposition", f"doc-{document_id}.pdf")
        return Response(
            content=resp.content,
            media_type=content_type,
            headers={"Content-Disposition": filename},
        )
