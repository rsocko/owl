from __future__ import annotations

import asyncio
import logging
import mimetypes
import os
import signal
from contextlib import asynccontextmanager, suppress
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import AliasChoices, Field, SecretStr, field_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from doc_intelligence_hub.api.routers import (
    action_queue,
    admin,
    alerts,
    analysis,
    analysis_invalidation,
    check_extraction,
    check_writeback,
    correspondent_desk,
    covered_dates,
    dashboard,
    document_deletion,
    document_groups,
    document_sources,
    document_types,
    document_views,
    duplicates,
    eob,
    extraction,
    imports,
    insights,
    intake_review,
    investigations,
    mc_connector,
    metadata,
    metadata_extraction,
    monarch_delivery,
    ocr_quality,
    ocr_quality_candidates,
    payment_reconciliation,
    receipt_intake,
    relationships,
    series_tag_projection,
    statements,
    stats,
    system,
    triage,
    webhooks,
)
from doc_intelligence_hub.core.document_views import (
    DocumentViewCatalogConfig,
    load_document_view_catalog,
)
from doc_intelligence_hub.core.llm import get_llm_settings, validate_model_availability
from doc_intelligence_hub.core.logging_config import configure_logging
from doc_intelligence_hub.core.paths import default_statement_tracker_config
from doc_intelligence_hub.core.performance import PerformanceMiddleware, PerformanceTelemetry
from doc_intelligence_hub.core.scheduler import (
    DEFAULT_SCHEDULES,
    HubScheduler,
    load_payment_evidence_schedule,
    load_relationship_prefetch_schedule,
)
from doc_intelligence_hub.modules.statements.api import _STATIC_DIR as _STATEMENTS_STATIC_DIR
from doc_intelligence_hub.modules.statements.config import load_config

_HUB_STATIC_DIR = Path(__file__).resolve().parent / "static"


class HubSettings(BaseSettings):
    paperless_url: str | None = None
    paperless_browser_url: str | None = None
    paperless_token: str | None = None
    paperless_api_token: str | None = None
    statement_tracker_config: str = Field(default_factory=default_statement_tracker_config)
    document_views_config: str | None = None
    write_to_paperless: bool = True
    # LLM settings (used by admin UI status display; actual LLM config lives in LLM_* env vars)
    llm_base_url: str = "http://localhost:11434/v1"
    llm_model: str = "phi3:mini"
    covered_date_ai_enabled: bool = True
    # Legacy Ollama settings — kept for backwards compat with existing .env files
    ollama_url: str = "http://localhost:11434"
    ollama_model: str = "phi3:mini"
    cors_origins: str = "*"
    analyze_on_arrival: bool = Field(
        default=True,
        validation_alias=AliasChoices("analyze_on_arrival", "OWL_ANALYZE_ON_ARRIVAL"),
    )
    paperless_webhook_token: SecretStr | None = Field(
        default=None,
        validation_alias=AliasChoices("paperless_webhook_token", "OWL_PAPERLESS_WEBHOOK_TOKEN"),
    )
    mission_control_api_token: SecretStr | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "mission_control_api_token",
            "OWL_MISSION_CONTROL_API_TOKEN",
        ),
    )
    receipt_intake_api_token: SecretStr | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "receipt_intake_api_token",
            "OWL_RECEIPT_INTAKE_API_TOKEN",
        ),
    )
    tyrion_payee_connector_ref: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "tyrion_payee_connector_ref",
            "OWL_TYRION_PAYEE_CONNECTOR_REF",
        ),
    )
    tyrion_bill_matching_url: str | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "tyrion_bill_matching_url",
            "OWL_TYRION_BILL_MATCHING_URL",
        ),
    )
    tyrion_api_token: SecretStr | None = Field(
        default=None,
        validation_alias=AliasChoices(
            "tyrion_api_token",
            "OWL_TYRION_API_TOKEN",
        ),
    )
    tyrion_bill_matching_connector_ref: str = Field(
        default="tyrion-bill-matching-v2",
        validation_alias=AliasChoices(
            "tyrion_bill_matching_connector_ref",
            "OWL_TYRION_BILL_MATCHING_CONNECTOR_REF",
        ),
    )
    tyrion_check_writeback_enabled: bool = Field(
        default=False,
        validation_alias=AliasChoices(
            "tyrion_check_writeback_enabled",
            "OWL_TYRION_CHECK_WRITEBACK_ENABLED",
        ),
    )
    host: str = "0.0.0.0"
    port: int = 8001

    model_config = SettingsConfigDict(env_file=".env", env_file_encoding="utf-8", extra="ignore")

    @field_validator("document_views_config", "paperless_browser_url", mode="before")
    @classmethod
    def normalize_optional_setting(cls, value: Any) -> Any:
        if isinstance(value, str) and not value.strip():
            return None
        return value

    @field_validator("paperless_browser_url")
    @classmethod
    def validate_paperless_browser_url(cls, value: str | None) -> str | None:
        if value is None:
            return None
        parsed = urlsplit(value)
        if (
            parsed.scheme not in {"http", "https"}
            or not parsed.netloc
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("paperless_browser_url must be an absolute HTTP(S) URL")
        return value.rstrip("/")

    @property
    def resolved_paperless_token(self) -> str | None:
        return self.paperless_api_token or self.paperless_token


def _load_statement_tracker_config(path: str) -> Any | None:
    try:
        return load_config(path)
    except Exception:
        return None


def _redact_validation_input(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: (
                "[redacted]"
                if any(marker in str(key).lower() for marker in ("token", "password", "secret"))
                else _redact_validation_input(item)
            )
            for key, item in value.items()
        }
    if isinstance(value, list):
        return [_redact_validation_input(item) for item in value]
    return value


def _register_exception_handlers(app: FastAPI) -> None:
    @app.exception_handler(HTTPException)
    async def http_exception_handler(_: Request, exc: HTTPException) -> JSONResponse:
        detail = (
            exc.detail
            if isinstance(exc.detail, dict)
            else {"code": "http_error", "message": str(exc.detail)}
        )
        return JSONResponse(
            status_code=exc.status_code, content={"error": detail}, headers=exc.headers
        )

    @app.exception_handler(RequestValidationError)
    async def validation_exception_handler(_: Request, exc: RequestValidationError) -> JSONResponse:
        errors = [
            {
                **error,
                **({"input": _redact_validation_input(error["input"])} if "input" in error else {}),
            }
            for error in exc.errors()
        ]
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "validation_error",
                    "message": "Invalid request payload.",
                    "details": jsonable_encoder(errors, custom_encoder={ValueError: str}),
                }
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_exception_handler(_: Request, exc: Exception) -> JSONResponse:
        return JSONResponse(
            status_code=500,
            content={
                "error": {
                    "code": "internal_server_error",
                    "message": "An unexpected error occurred.",
                    "details": {"type": exc.__class__.__name__, "message": str(exc)},
                }
            },
        )


def create_app(settings: HubSettings | None = None) -> FastAPI:
    configure_logging()
    settings = settings or HubSettings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        """Manage startup/shutdown lifecycle."""
        logger = logging.getLogger("doc_intelligence_hub.lifecycle")

        telemetry = None
        remove_sqlite_observers = None
        remove_paperless_observer = None
        lag_task = None
        if os.getenv("OTEL_EXPORTER_OTLP_ENDPOINT", "").strip():
            from doc_intelligence_hub.core.paperless.client import add_paperless_observer

            try:
                telemetry = PerformanceTelemetry()
                remove_sqlite_observers = telemetry.install_sqlite_observers()
                remove_paperless_observer = add_paperless_observer(telemetry.paperless_observer)
                lag_task = asyncio.create_task(telemetry.observe_loop())
                app.state.performance_telemetry = telemetry
            except Exception:
                logger.warning("Performance telemetry could not be initialized")
                if remove_paperless_observer is not None:
                    remove_paperless_observer()
                    remove_paperless_observer = None
                if remove_sqlite_observers is not None:
                    remove_sqlite_observers()
                    remove_sqlite_observers = None
                if telemetry is not None:
                    try:
                        await asyncio.wait_for(
                            asyncio.to_thread(telemetry.provider.shutdown, timeout_millis=2000),
                            timeout=3,
                        )
                    except Exception:
                        logger.warning("Performance metrics shutdown failed after initialization")
                    telemetry = None

        # --- Startup ---
        # Validate LLM model availability
        llm_settings = get_llm_settings()
        logger.info("LLM config: model=%s base_url=%s", llm_settings.model, llm_settings.base_url)

        result = await validate_model_availability()
        app.state.llm_model_validation = result

        if result.get("available") is False:
            logger.warning(
                "LLM MODEL NOT AVAILABLE: %s — %s",
                llm_settings.model,
                result.get("message", "Model not found in gateway"),
            )
        elif result.get("available") is None:
            logger.warning(
                "Could not verify model availability: %s",
                result.get("message", "Gateway unreachable"),
            )
        else:
            logger.info("LLM model '%s' confirmed available via gateway.", llm_settings.model)

        # Initialize alerts database
        try:
            from doc_intelligence_hub.core.alerts import (
                cleanup_old_alerts,
            )
            from doc_intelligence_hub.core.alerts import (
                init_db as alerts_init_db,
            )

            alerts_init_db()
            resolved = cleanup_old_alerts(days=30)
            logger.info("Alerts DB initialized. Auto-resolved %d stale alerts.", resolved)
        except Exception as exc:
            logger.warning("Could not initialize alerts DB: %s", exc)

        # Initialize triage queue database
        try:
            from doc_intelligence_hub.modules.triage.database import init_db as triage_init_db

            triage_init_db()
            logger.info("Triage queue DB initialized.")
        except Exception as exc:
            logger.warning("Could not initialize triage DB: %s", exc)

        # Initialize analysis engine database and rule registry
        try:
            from doc_intelligence_hub.modules.analysis.database import init_db as analysis_init_db
            from doc_intelligence_hub.modules.analysis.rule_registry import load_rules

            analysis_init_db()
            rules = load_rules()
            logger.info("Analysis engine initialized: %d rules loaded.", len(rules))
        except Exception as exc:
            logger.warning("Could not initialize analysis engine: %s", exc)

        # Initialize analysis invalidation / staleness database (issue #114)
        try:
            from doc_intelligence_hub.modules.analysis_invalidation.database import (
                init_db as analysis_invalidation_init_db,
            )

            analysis_invalidation_init_db()
            logger.info("Analysis invalidation DB initialized.")
        except Exception as exc:
            logger.warning("Could not initialize analysis invalidation DB: %s", exc)

        try:
            from doc_intelligence_hub.modules.monarch_delivery.database import (
                init_db as monarch_delivery_init_db,
            )
            from doc_intelligence_hub.modules.monarch_delivery.database import (
                recover_interrupted_submissions,
            )

            monarch_delivery_init_db()
            recovered = recover_interrupted_submissions()
            logger.info(
                "Monarch delivery ledger initialized; %d interrupted sends require reconciliation.",
                recovered,
            )
        except Exception as exc:
            logger.warning("Could not initialize Monarch delivery ledger: %s", exc)

        # Start the built-in job scheduler
        scheduler: HubScheduler = app.state.scheduler
        try:
            schedules = {key: dict(value) for key, value in DEFAULT_SCHEDULES.items()}
            schedules["payment_evidence_refresh"].update(load_payment_evidence_schedule())
            schedules["relationship_suggestion_prefetch"].update(
                load_relationship_prefetch_schedule()
            )
            scheduler.configure(schedules)
            scheduler.start()
            logger.info("Built-in scheduler started with %d jobs.", len(scheduler.get_schedules()))
        except Exception as exc:
            logger.warning("Could not start scheduler: %s", exc)

        logger.info("OWL Document IQ started successfully.")

        projection_task = asyncio.create_task(series_tag_projection.projection_worker(app))
        imports_task = asyncio.create_task(imports.sync_worker(app))
        from doc_intelligence_hub.api.automatic_payment_work import payment_work_worker

        payment_task = asyncio.create_task(payment_work_worker(app))
        try:
            yield
        finally:
            # --- Shutdown ---
            logger.info("Shutting down OWL Document IQ gracefully...")
            projection_task.cancel()
            with suppress(asyncio.CancelledError):
                await projection_task
            imports_task.cancel()
            with suppress(asyncio.CancelledError):
                await imports_task
            payment_task.cancel()
            with suppress(asyncio.CancelledError):
                await payment_task
            scheduler.shutdown()
            from doc_intelligence_hub.core.paperless.client import close_shared_paperless_clients

            try:
                await close_shared_paperless_clients()
            finally:
                if lag_task is not None:
                    lag_task.cancel()
                    with suppress(asyncio.CancelledError):
                        await lag_task
                if remove_paperless_observer is not None:
                    remove_paperless_observer()
                if remove_sqlite_observers is not None:
                    remove_sqlite_observers()
                app.state.performance_telemetry = None
                if telemetry is not None:
                    try:
                        await asyncio.wait_for(
                            asyncio.to_thread(telemetry.provider.shutdown, timeout_millis=2000),
                            timeout=3,
                        )
                    except TimeoutError:
                        logger.warning("Performance metrics shutdown timed out")
                    except Exception:
                        logger.warning("Performance metrics shutdown failed")

    app = FastAPI(
        title="OWL Document IQ",
        summary="Unified API for statements, EOB matching, and action queue workflows.",
        version="0.2.0",
        openapi_tags=[
            {
                "name": "system",
                "description": "Service health, connectivity, and shared Paperless metadata.",
            },
            {
                "name": "statement-tracker",
                "description": "Statement discovery, recommendations, and provider overrides.",
            },
            {
                "name": "document-sources",
                "description": (
                    "Paperless-anchored document sources, reviewed series, expectations, "
                    "external relationships, and cross-kind coverage."
                ),
            },
            {
                "name": "eob-matching",
                "description": "EOB classification, extraction, matching, and Paperless linking.",
            },
            {
                "name": "action-queue",
                "description": "Action Queue connectivity, dry-runs, and pipeline status.",
            },
            {"name": "alerts", "description": "Unified alerts feed across all DI modules."},
            {
                "name": "admin",
                "description": "Admin configuration: scoring weights, schedules, and debugging.",
            },
            {
                "name": "triage",
                "description": "Triage queue for human review of automated decisions.",
            },
            {
                "name": "analysis",
                "description": "Analysis engine — configurable rules, execution, and management.",
            },
            {
                "name": "insights",
                "description": "Browsable insights produced by the analysis engine.",
            },
            {
                "name": "extraction",
                "description": "Account number and entity extraction pipelines.",
            },
            {
                "name": "webhooks",
                "description": "Webhook subscriptions and n8n automation integration.",
            },
            {
                "name": "stats",
                "description": "Aggregate statistics across all DI modules for MC integration.",
            },
            {
                "name": "document-views",
                "description": "Allowlisted Paperless and OWL review-view launcher.",
            },
            {
                "name": "ocr-quality",
                "description": "Read-only OCR baseline inventory run status and aggregate reports.",
            },
            {
                "name": "ocr-quality-candidates",
                "description": (
                    "OCR candidate generation, comparison, and review staging (issue #18, "
                    "slice 1). Never writes to Paperless."
                ),
            },
            {
                "name": "receipt-intake",
                "description": "Canonical Paperless receipt intake and byte-free provenance.",
            },
            {
                "name": "monarch-delivery",
                "description": (
                    "Confirmed canonical Paperless document delivery through private Tyrion."
                ),
            },
        ],
        lifespan=lifespan,
    )

    app.state.performance_telemetry = None
    app.state.hub_settings = settings
    app.state.statement_tracker_config = settings.statement_tracker_config
    app.state.statement_tracker_config_loaded = _load_statement_tracker_config(
        settings.statement_tracker_config
    )
    app.state.document_views_configured = settings.document_views_config is not None
    app.state.document_views_config = (
        load_document_view_catalog(settings.document_views_config)
        if settings.document_views_config is not None
        else DocumentViewCatalogConfig()
    )
    app.state.last_queue_status = {
        "status": "idle",
        "message": "Action queue has not been run yet.",
    }
    app.state.last_eob_results = None
    app.state.eob_weights = None
    app.state.admin_schedules = None
    app.state.scheduler = HubScheduler(port=settings.port)

    # CORS — allow Mission Control (and other local services) to reach the API
    origins = [o.strip() for o in settings.cors_origins.split(",") if o.strip()]
    app.add_middleware(
        CORSMiddleware,
        allow_origins=origins,
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )
    app.add_middleware(PerformanceMiddleware)

    _register_exception_handlers(app)

    app.include_router(system.router)
    app.include_router(document_sources.router)
    app.include_router(document_groups.router)
    app.include_router(correspondent_desk.router)
    app.include_router(series_tag_projection.router)
    app.include_router(statements.router, prefix="/api/statements")
    app.include_router(eob.router)
    app.include_router(action_queue.router)
    app.include_router(alerts.router)
    app.include_router(admin.router)
    app.include_router(document_types.router)
    app.include_router(document_views.router)
    app.include_router(stats.router)
    app.include_router(mc_connector.router)
    app.include_router(triage.router)
    app.include_router(imports.router)
    app.include_router(dashboard.router)
    app.include_router(duplicates.router)
    app.include_router(relationships.router)
    app.include_router(metadata.router)
    app.include_router(metadata_extraction.router)
    app.include_router(monarch_delivery.router)
    app.include_router(document_deletion.router)
    app.include_router(analysis.router)
    app.include_router(insights.router)
    app.include_router(intake_review.router)
    app.include_router(investigations.router)
    app.include_router(check_extraction.router)
    app.include_router(extraction.router)
    app.include_router(webhooks.router)
    app.include_router(ocr_quality.router)
    app.include_router(ocr_quality_candidates.router)
    app.include_router(analysis_invalidation.router)
    app.include_router(covered_dates.router)
    app.include_router(receipt_intake.router)
    app.include_router(payment_reconciliation.router)
    app.include_router(check_writeback.router)

    @app.get("/", include_in_schema=False)
    async def index() -> FileResponse:
        return FileResponse(_HUB_STATIC_DIR / "index.html")

    # Built React/Vite assets (hashed JS/CSS bundles). The app itself uses
    # HashRouter, so no server-side catch-all route is needed for deep links.
    _assets_dir = _HUB_STATIC_DIR / "assets"
    if _assets_dir.exists():
        # Browsers refuse to start the PDF.js module worker unless .mjs is served as
        # JavaScript, and the OS type table doesn't always know these extensions.
        mimetypes.add_type("text/javascript", ".mjs")
        mimetypes.add_type("application/wasm", ".wasm")
        app.mount("/assets", StaticFiles(directory=str(_assets_dir)), name="hub-assets")

    @app.get("/favicon.svg", include_in_schema=False, response_model=None)
    async def favicon() -> FileResponse | JSONResponse:
        favicon_path = _HUB_STATIC_DIR / "favicon.svg"
        if not favicon_path.exists():
            return JSONResponse(
                status_code=404,
                content={"error": {"code": "not_found", "message": "favicon.svg not found"}},
            )
        return FileResponse(favicon_path)

    @app.get("/icons.svg", include_in_schema=False, response_model=None)
    async def icons() -> FileResponse | JSONResponse:
        icons_path = _HUB_STATIC_DIR / "icons.svg"
        if not icons_path.exists():
            return JSONResponse(
                status_code=404,
                content={"error": {"code": "not_found", "message": "icons.svg not found"}},
            )
        return FileResponse(icons_path)

    # Admin dashboard — redirect to main hub UI (admin features merged into Settings)
    @app.get("/admin", include_in_schema=False)
    @app.get("/admin/", include_in_schema=False)
    @app.get("/admin/{path:path}", include_in_schema=False)
    async def admin_redirect(path: str = "") -> RedirectResponse:
        return RedirectResponse(url="/#/settings", status_code=301)

    # Legacy statement tracker dashboard at /statements/
    app.mount(
        "/statements",
        StaticFiles(directory=str(_STATEMENTS_STATIC_DIR), html=True),
        name="statements-static",
    )

    @app.get("/health", tags=["system"])
    async def health(request: Request) -> dict[str, Any]:
        return {
            "status": "ok",
            "service": "document-intelligence-hub",
            "version": app.version,
            "statement_tracker_config": request.app.state.statement_tracker_config,
            "modules": {
                "statements": "loaded",
                "eob_matching": "loaded",
                "action_queue": "loaded",
            },
        }

    return app


def main() -> None:
    configure_logging()
    logger = logging.getLogger("doc_intelligence_hub.main")
    settings = HubSettings()

    # Graceful shutdown: translate SIGTERM (Docker stop) into clean Uvicorn exit
    def _handle_signal(signum: int, _frame: object) -> None:
        sig_name = signal.Signals(signum).name
        logger.info("Received %s, initiating graceful shutdown...", sig_name)
        raise SystemExit(0)

    signal.signal(signal.SIGTERM, _handle_signal)

    logger.info("Starting OWL Document IQ on %s:%d", settings.host, settings.port)
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port)


__all__ = ["HubSettings", "create_app", "main"]
