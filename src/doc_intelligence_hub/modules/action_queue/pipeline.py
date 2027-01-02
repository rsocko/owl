"""Main processing pipeline — orchestrates fetch → analyze → store → enrich."""

import asyncio
import io
import json
import logging
import re
import time
from datetime import date, datetime
from typing import Any

import httpx
from rich.console import Console

from doc_intelligence_hub.core.extractors.account_numbers import (
    extract_account_numbers,
    pick_best_account_identifier,
)
from doc_intelligence_hub.core.paperless import PaperlessClient
from doc_intelligence_hub.modules.analysis_invalidation.database import (
    init_db as init_freshness_db,
)
from doc_intelligence_hub.modules.analysis_invalidation.fingerprint import (
    document_content_identity,
    document_metadata_fields,
    stable_digest,
)
from doc_intelligence_hub.modules.analysis_invalidation.models import FreshnessStatus
from doc_intelligence_hub.modules.analysis_invalidation.service import AnalysisFreshnessService
from doc_intelligence_hub.modules.document_sources.covered_dates import (
    extract_covered_dates,
    validate_model_candidates,
)
from doc_intelligence_hub.modules.document_sources.covered_dates_store import (
    CoveredDatesStore,
    analysis_lease,
    source_revision,
)
from doc_intelligence_hub.modules.statements.config import load_config as load_statement_config
from doc_intelligence_hub.modules.statements.correspondent_models import (
    paperless_deployment_identity,
)

from .action_values import apply_inferred_values, propose_action_value
from .analyzer import (
    ANALYSIS_PROMPT,
    COVERED_PERIOD_FIELD,
    COVERED_PERIOD_INSTRUCTION,
    OllamaAnalyzer,
    is_non_actionable_receipt,
    received_check_classification_result,
    urgency_to_severity,
)
from .config import settings
from .database import Action, ProcessingHistory, get_session, init_db
from .enricher import PaperlessEnricher
from .fallback_analyzer import RuleBasedAnalyzer
from .lifecycle import (
    action_has_critical_details,
    action_has_human_classification,
    mark_action_ready,
    route_action_to_review,
    transition_action_status,
)
from .obligation_projection import (
    obligation_projection_document_ids,
    project_obligations_to_paperless,
)
from .obligations import (
    associate_pay_action,
    reconcile_deleted_source_documents,
    refresh_payment_obligation,
    suggest_receipt_match,
)
from .risk_scoring import compute_risk_score

logger = logging.getLogger(__name__)

# Use a file-based console to avoid Windows encoding issues when running under uvicorn
console = Console(file=io.StringIO(), force_terminal=False, highlight=False)

# Analysis-invalidation identity for this module (issue #114 reference
# integration). Bump the version string whenever a change to the
# analyzer/fallback-analyzer logic should make previously-computed actions
# be treated as stale even if the document content hasn't changed.
ACTION_QUEUE_ANALYSIS_MODULE_NAME = "action_queue"
ACTION_QUEUE_ANALYSIS_MODULE_VERSION = "action-queue-analyzer-v5"
ACTION_QUEUE_RULES_VERSION = "action-queue-rules-v1"


def _document_content_identity(doc: dict[str, Any]) -> str:
    return document_content_identity(doc)


def _document_metadata_fields(
    doc: dict[str, Any],
    *,
    governed_custom_field_ids: set[int] | None = None,
    ignored_tag_ids: set[int] | None = None,
) -> dict[str, Any]:
    return document_metadata_fields(
        doc,
        governed_custom_field_ids=governed_custom_field_ids or (),
        ignored_tag_ids=ignored_tag_ids or (),
    )


def _analysis_config_hash(model_name: str) -> str:
    """Digest of the configuration that affects Action Queue's analysis output."""
    payload = {
        "confidence_threshold": settings.confidence_threshold,
        "model": model_name,
        "prompt_hash": stable_digest(
            ANALYSIS_PROMPT + COVERED_PERIOD_FIELD + COVERED_PERIOD_INSTRUCTION
        ),
        "rules_version": ACTION_QUEUE_RULES_VERSION,
    }
    return stable_digest(payload)


def _serialize_cta(cta: dict | str | None) -> str | None:
    """Serialize a CTA dict to a JSON string for database storage, or None."""
    if cta is None:
        return None
    if isinstance(cta, str):
        return cta
    if isinstance(cta, dict):
        return json.dumps(cta)
    return None


def _action_analysis_identity(action_data: dict[str, Any]) -> str:
    """Return the model-owned identity used to match an inferred action across runs."""
    payload = {
        "action_type": str(action_data.get("action_type") or "").strip().upper(),
    }
    if action_data.get("item_identifier"):
        payload["item_identifier"] = re.sub(
            r"[^a-z0-9]", "", str(action_data["item_identifier"]).lower()
        )
    else:
        payload["title"] = " ".join(str(action_data.get("title") or "").lower().split())
    return stable_digest(payload)


# ---------------------------------------------------------------------------
# Progress tracking — read by the /api/queue/status endpoint while a run is
# in flight. Since the pipeline runs on the same asyncio event loop as the
# API server, other coroutines (like a concurrent status request) can read
# this module-level state at any `await` point during the run.
# ---------------------------------------------------------------------------
_progress: dict[str, Any] = {"current_step": "idle", "progress": None, "current_document": None}
_progress_start: float | None = None
_pipeline_run_lock = asyncio.Lock()
_last_pipeline_start: float | None = None


def get_pipeline_progress() -> dict[str, Any]:
    """Return a snapshot of the current/last pipeline run's progress."""
    snapshot = dict(_progress)
    if _progress_start is not None and snapshot.get("current_step") not in (None, "idle"):
        snapshot["elapsed_seconds"] = round(time.monotonic() - _progress_start, 1)
    else:
        snapshot["elapsed_seconds"] = None
    return snapshot


def _reset_progress() -> None:
    global _progress_start
    _progress.clear()
    _progress.update({"current_step": "starting", "progress": None, "current_document": None})
    _progress_start = time.monotonic()


def _set_progress(**kwargs: Any) -> None:
    _progress.update(kwargs)


def _with_run_outcomes(stats: dict[str, Any]) -> dict[str, Any]:
    """Add stable, per-run document outcome counts to a pipeline result."""
    result = dict(stats)
    no_action = int(result.pop("_no_action_determined", 0))
    needs_review = int(result.pop("_needs_review", 0))
    unreadable = int(result.pop("_unreadable", 0))
    outcomes = {
        "action_required": int(result.get("processed", 0)),
        "no_action": no_action,
        "needs_review": needs_review,
        "unreadable": unreadable,
        "failed": int(result.get("failed", 0)),
    }
    result["documents_scanned"] = sum(outcomes.values())
    result["outcomes"] = outcomes
    return result


def _make_paperless_client() -> PaperlessClient:
    """Create a PaperlessClient from action queue settings."""
    return PaperlessClient(base_url=settings.paperless_url, token=settings.paperless_api_token)


class Pipeline:
    """Orchestrates the document analysis pipeline."""

    def __init__(
        self, covered_dates_config_path: str | None = None, covered_date_ai_enabled: bool = False
    ):
        self.paperless = _make_paperless_client()
        self.analyzer = OllamaAnalyzer()
        self.analyzer.covered_date_ai_enabled = (
            covered_date_ai_enabled and covered_dates_config_path is not None
        )
        self.fallback_analyzer = RuleBasedAnalyzer()
        self.enricher = PaperlessEnricher()
        self.freshness = AnalysisFreshnessService()
        self._ollama_available: bool | None = None
        self._enrichment_available: bool = True
        self._covered_dates_config_path = covered_dates_config_path
        self._covered_date_ai_enabled = self.analyzer.covered_date_ai_enabled

    async def _analyze_with_evidence(self, doc: dict) -> tuple[dict | None, bool]:
        if not self._covered_date_ai_enabled or not self._covered_dates_config_path:
            return await self.analyzer.analyze_document(doc), False
        try:
            config = load_statement_config(self._covered_dates_config_path)
            store = CoveredDatesStore(
                config.runtime.database_path, paperless_deployment_identity(settings.paperless_url)
            )
        except Exception:
            logger.exception("Could not open covered-date evidence store for doc_id=%s", doc["id"])
            self.analyzer.covered_date_ai_enabled = False
            try:
                return await self.analyzer.analyze_document(doc), True
            finally:
                self.analyzer.covered_date_ai_enabled = self._covered_date_ai_enabled

        started = False
        completed = False
        extraction = None
        evidence_error = False
        try:
            try:
                async with analysis_lease(store) as owner:
                    if owner is None:
                        logger.info(
                            "Covered-date analysis already running; skipping combined evidence for doc_id=%s",
                            doc["id"],
                        )
                    self.analyzer.covered_date_ai_enabled = owner is not None
                    started = True
                    extraction = await self.analyzer.analyze_document(doc)
                    completed = True
                    if owner and extraction:
                        try:
                            await self._save_covered_date_evidence(doc, extraction, store, owner)
                        except Exception:
                            logger.exception(
                                "Could not save covered-date evidence for doc_id=%s", doc["id"]
                            )
                            evidence_error = True
            except Exception:
                if started and not completed:
                    raise
                logger.exception("Covered-date lease failed for doc_id=%s", doc["id"])
                evidence_error = True
                if not started:
                    self.analyzer.covered_date_ai_enabled = False
                    extraction = await self.analyzer.analyze_document(doc)
        finally:
            self.analyzer.covered_date_ai_enabled = self._covered_date_ai_enabled
            store.close()
        return extraction, evidence_error

    async def _save_covered_date_evidence(
        self, doc: dict, extraction: dict, store: CoveredDatesStore, owner: str
    ) -> None:
        period = extraction.get("covered_period")
        if (
            not self.analyzer.covered_date_ai_enabled
            or not self._covered_dates_config_path
            or not isinstance(period, dict)
        ):
            return
        start, end, quote = (
            period.get("start_date"),
            period.get("end_date"),
            period.get("citation"),
        )
        if not all(isinstance(value, str) and value for value in (start, end, quote)):
            return
        content = doc.get("content")
        if not isinstance(content, str):
            return
        model_response = {"candidates": [{"start_date": start, "end_date": end, "evidence": quote}]}
        visible_text = self.analyzer._truncate_content(content)
        validated = validate_model_candidates(model_response, content, visible_text)
        if not validated:
            logger.warning("Covered-date citation was invalid for doc_id=%s", doc["id"])
            return
        current = await self.paperless.get_document(doc["id"])
        if current.get("id") != doc["id"] or current.get("content") != content:
            logger.warning("Covered-date source changed or is unavailable for doc_id=%s", doc["id"])
            return
        definitions = await self.paperless.list_custom_fields()
        result = await extract_covered_dates(
            current,
            definitions,
            content,
            source_revision(current, definitions),
            model_response=model_response,
            model_visible_text=visible_text,
        )
        if result.ai_status == "invalid" or not result.candidates:
            logger.warning("Covered-date evidence was invalid for doc_id=%s", doc["id"])
            return
        suggestion = validated[0]
        if result.ai_status == "not_needed" and any(
            (item.start_date, item.end_date) != (suggestion.start_date, suggestion.end_date)
            for item in result.candidates
        ):
            result.candidates.append(suggestion)
            result.ai_status = "used"
            result.status = "ambiguous"
            result.model_input_truncated = visible_text != content
        store.save(result, lease_owner=owner)

    async def _reconcile_deleted_sources(self, visible_document_ids: set[int]) -> int:
        """Confirm absent action sources with Paperless and tombstone actual deletions."""
        init_db()
        db = get_session()
        try:
            candidate_ids = {
                document_id
                for (document_id,) in db.query(Action.document_id)
                .filter(
                    Action.document_id.notin_(visible_document_ids),
                    Action.status != "source_deleted",
                )
                .distinct()
                .all()
            }
        finally:
            db.close()
        if not candidate_ids:
            return 0

        semaphore = asyncio.Semaphore(10)

        async def check_deleted(document_id: int) -> int | None:
            async with semaphore:
                try:
                    await self.paperless.get_document(document_id)
                except httpx.HTTPStatusError as exc:
                    if exc.response.status_code == 404:
                        return document_id
                    logger.warning(
                        "Could not verify Paperless document %s (HTTP %s); preserving its action",
                        document_id,
                        exc.response.status_code,
                    )
                except (httpx.TimeoutException, httpx.ConnectError, OSError) as exc:
                    logger.warning(
                        "Could not verify Paperless document %s; preserving its action: %s",
                        document_id,
                        exc,
                    )
                except Exception:
                    logger.exception(
                        "Unexpected error verifying Paperless document %s; preserving its action",
                        document_id,
                    )
                return None

        results = await asyncio.gather(
            *(check_deleted(document_id) for document_id in sorted(candidate_ids))
        )
        deleted_ids = {document_id for document_id in results if document_id is not None}
        if not deleted_ids:
            return 0

        db = get_session()
        try:
            reconciled = reconcile_deleted_source_documents(db, deleted_ids)
            db.query(ProcessingHistory).filter(
                ProcessingHistory.document_id.in_(deleted_ids)
            ).delete(synchronize_session=False)
            db.commit()
        finally:
            db.close()
        logger.info(
            "Reconciled %d deleted Paperless source document(s): %s",
            reconciled,
            sorted(deleted_ids),
        )
        return reconciled

    async def run(
        self,
        force: bool = False,
        limit: int | None = None,
        document_id: int | None = None,
        tag_override: str | None = None,
        saved_view_id: int | None = None,
        all_documents: bool = False,
        created_after: str | None = None,
        created_before: str | None = None,
        added_after: str | None = None,
        added_before: str | None = None,
        correspondent: str | None = None,
        document_type: str | None = None,
        dry_run: bool = False,
    ) -> dict:
        """Execute a full pipeline run.

        Args:
            force: Re-analyze documents even if already processed.
            limit: Max number of documents to process.
            document_id: Analyze only this specific document.
            tag_override: Override the configured tags to scan.
            saved_view_id: Use a Paperless saved view as document source.
            created_after: Filter by document creation date (YYYY-MM-DD).
            created_before: Filter by document creation date (YYYY-MM-DD).
            added_after: Filter by date added to Paperless (YYYY-MM-DD).
            added_before: Filter by date added to Paperless (YYYY-MM-DD).
            correspondent: Filter by correspondent name.
            document_type: Filter by document type name.
            dry_run: List documents but don't call Ollama.

        Returns:
            Summary dict with counts of processed/skipped/failed documents.
        """
        console.print("\n[bold blue]═══ Paperless Action Queue Pipeline ═══[/bold blue]\n")

        run_start = time.monotonic()
        _reset_progress()
        _set_progress(current_step="fetching_documents")
        logger.info(
            "Pipeline run starting: limit=%s dry_run=%s force=%s read_only=%s document_id=%s",
            limit,
            dry_run,
            force,
            not settings.write_to_paperless,
            document_id,
        )

        # Build a correspondent ID→name cache
        self._correspondent_cache: dict[int, str] = {}
        try:
            correspondents = await self.paperless.list_correspondents()
            self._correspondent_cache = {c["id"]: c["name"] for c in correspondents}
        except (httpx.TimeoutException, httpx.ConnectError, OSError) as exc:
            logger.info("Could not load correspondent cache (will use IDs): %s", exc)
        except Exception as exc:
            logger.warning("Unexpected error loading correspondent cache: %s", exc)

        # Build tag and document type ID→name caches
        self._tag_cache: dict[int, str] = {}
        self._doc_type_cache: dict[int, str] = {}
        self._tag_cache: dict[int, str] = {}
        try:
            _, tags, doc_types = await self.paperless.fetch_all_metadata()
            self._tag_cache = tags
            self._doc_type_cache = doc_types
        except (httpx.TimeoutException, httpx.ConnectError, OSError) as exc:
            logger.info("Could not load tag and document type caches (will use IDs): %s", exc)
        except Exception as exc:
            logger.warning("Unexpected error loading tag and document type caches: %s", exc)

        self._ignored_analysis_tag_ids = {
            tag_id for tag_id, name in self._tag_cache.items() if name.strip().casefold() == "inbox"
        }
        self._governed_custom_field_ids: set[int] = set()
        try:
            custom_fields = await self.paperless.list_custom_fields()
            governed_names = {
                "account identifier",
                "document amount",
                "document due date",
            }
            self._governed_custom_field_ids = {
                int(field["id"])
                for field in custom_fields
                if isinstance(field, dict)
                and field.get("id")
                and str(field.get("name") or "").strip().casefold() in governed_names
            }
        except (httpx.TimeoutException, httpx.ConnectError, OSError) as exc:
            logger.info("Could not load analysis custom fields (will use core metadata): %s", exc)
        except Exception as exc:
            logger.warning("Unexpected error loading analysis custom fields: %s", exc)

        # Step 1: Ensure custom fields exist (skip in dry-run or read-only mode)
        self._enrichment_available = True
        if not dry_run and settings.write_to_paperless:
            console.print("[dim]Checking custom fields...[/dim]")
            try:
                await self.enricher.ensure_custom_fields_exist()
                console.print("[green]✓[/green] Custom fields ready\n")
                logger.info("Custom fields verified/created in Paperless")
            except Exception as e:
                console.print(
                    f"[yellow]⚠[/yellow] Custom fields check failed: {e}\n"
                    "[yellow]  Pipeline will continue — actions stored locally but not written to Paperless[/yellow]\n"
                )
                logger.warning(
                    "Custom fields check failed: %s — writes to Paperless disabled for this run", e
                )
                self._enrichment_available = False

        # Step 2: Fetch documents based on provided filters.
        # When a `limit` is given we push it down to the Paperless query so we
        # don't walk the full (potentially thousands-strong) result set just to
        # keep a handful of documents. When `force` is False we still need to
        # filter out already-processed documents afterwards, so we fetch a
        # small multiple of `limit` as a buffer rather than an unbounded set —
        # a large buffer (e.g. limit*10) defeats the point of a small limit
        # since it still has to be requested/paginated as a single page.
        fetch_limit: int | None = None
        if limit is not None and not document_id:
            fetch_limit = limit if force else limit * 3

        fetch_start = time.monotonic()
        try:
            documents = await asyncio.wait_for(
                self._fetch_documents(
                    document_id=document_id,
                    saved_view_id=saved_view_id,
                    tag_override=tag_override,
                    all_documents=all_documents,
                    created_after=created_after,
                    created_before=created_before,
                    added_after=added_after,
                    added_before=added_before,
                    correspondent=correspondent,
                    document_type=document_type,
                    fetch_limit=fetch_limit,
                ),
                timeout=settings.pipeline_fetch_timeout_seconds,
            )
        except TimeoutError:
            fetch_duration = time.monotonic() - fetch_start
            console.print(
                f"[red]✗[/red] Document fetch timed out after {settings.pipeline_fetch_timeout_seconds:.0f}s"
            )
            logger.error(
                "Document fetch exceeded fetch timeout (%.0fs) — aborting run after %.2fs",
                settings.pipeline_fetch_timeout_seconds,
                fetch_duration,
            )
            _set_progress(
                current_step="complete", progress="0/0 documents processed (fetch timed out)"
            )
            return {
                "processed": 0,
                "skipped": 0,
                "failed": 0,
                "fetch_timed_out": True,
                "duration_seconds": round(time.monotonic() - run_start, 2),
            }

        fetch_duration = time.monotonic() - fetch_start
        console.print(f"[green]✓[/green] Found {len(documents)} documents")
        logger.info(
            "Document fetch: found %d documents matching filters (fetch_limit=%s, duration=%.2fs)",
            len(documents),
            fetch_limit,
            fetch_duration,
        )

        console.print()

        deleted_sources = 0
        is_full_source_run = (
            not dry_run
            and limit is None
            and document_id is None
            and tag_override is None
            and saved_view_id is None
            and created_after is None
            and created_before is None
            and added_after is None
            and added_before is None
            and correspondent is None
            and document_type is None
        )
        if is_full_source_run:
            deleted_sources = await self._reconcile_deleted_sources(
                {int(document["id"]) for document in documents}
            )

        if not documents:
            console.print("[yellow]No documents to process.[/yellow]")
            _set_progress(current_step="complete", progress="0/0 documents processed")
            return _with_run_outcomes(
                {
                    "processed": 0,
                    "skipped": 0,
                    "failed": 0,
                    "no_action": 0,
                    "deleted_sources": deleted_sources,
                }
            )

        # Filter out already-processed documents (unless force re-scan).
        # "Already processed" now also requires the cached analysis to still
        # be fresh (issue #114): a document whose checksum, relevant
        # metadata, the analyzer's config, or the analyzer module version
        # itself has changed since the last successful run is treated as
        # new-to-analyze even without --force, so normal runs self-heal
        # after an accepted OCR version change instead of silently keeping
        # stale actions forever.
        skipped_count = 0
        stale_count = 0
        if not force:
            init_db()
            init_freshness_db()
            db_check = get_session()
            try:
                processed_ids = {
                    row.document_id
                    for row in db_check.query(ProcessingHistory.document_id)
                    .filter(ProcessingHistory.success == 1)
                    .all()
                }
            finally:
                db_check.close()

            config_hash = _analysis_config_hash(self.analyzer.model)
            unprocessed = []
            for d in documents:
                if d["id"] not in processed_ids:
                    unprocessed.append(d)
                    continue
                freshness = self.freshness.check_freshness(
                    document_id=d["id"],
                    module_name=ACTION_QUEUE_ANALYSIS_MODULE_NAME,
                    module_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
                    config_hash=config_hash,
                    current_checksum=_document_content_identity(d),
                    metadata_fields=self._analysis_metadata_fields(d),
                )
                if freshness.status == FreshnessStatus.STALE:
                    stale_count += 1
                    unprocessed.append(d)
            skipped_count = len(documents) - len(unprocessed)
            documents = unprocessed
            console.print(
                f"[dim]  {skipped_count} already processed & fresh, {len(documents)} to analyze "
                f"({stale_count} stale — reprocessing)[/dim]"
            )
            logger.info(
                "Document filter: %d already processed & fresh (skipped), %d to analyze "
                "(%d stale documents reprocessing)",
                skipped_count,
                len(documents),
                stale_count,
            )

        # Apply limit AFTER filtering (limit means "analyze up to N new docs")
        if limit and len(documents) > limit:
            documents = documents[:limit]
            console.print(f"[dim]  (limited to {limit})[/dim]")
            logger.info("Document limit applied: analyzing %d of the new documents", limit)

        if not documents:
            console.print("[yellow]No new documents to process.[/yellow]")
            _set_progress(current_step="complete", progress="0/0 documents processed")
            return _with_run_outcomes(
                {
                    "processed": 0,
                    "skipped": skipped_count if not force else 0,
                    "failed": 0,
                    "no_action": 0,
                    "deleted_sources": deleted_sources,
                }
            )

        # Dry-run: just list what would be processed
        if dry_run:
            console.print("[bold yellow]DRY RUN — no analysis will be performed[/bold yellow]\n")
            from rich.table import Table

            table = Table(show_header=True)
            table.add_column("ID", style="dim")
            table.add_column("Title")
            table.add_column("Tags")
            table.add_column("Added")
            for doc in documents:
                table.add_row(
                    str(doc["id"]),
                    doc.get("title", "")[:60],
                    ", ".join(str(t) for t in doc.get("tag_names", doc.get("tags", []))),
                    doc.get("added", "")[:10],
                )
            console.print(table)
            console.print(f"\n[dim]{len(documents)} documents would be processed.[/dim]")
            logger.info(
                "Dry run: %d documents would be processed (no analysis performed)", len(documents)
            )
            _set_progress(
                current_step="complete",
                progress=f"0/{len(documents)} documents processed (dry run)",
            )
            return _with_run_outcomes(
                {
                    "processed": 0,
                    "skipped": 0,
                    "failed": 0,
                    "no_action": 0,
                    "would_process": len(documents),
                }
            )

        # Step 3: Process each document
        init_db()
        init_freshness_db()
        db = get_session()
        stats: dict[str, Any] = {
            "processed": 0,
            "skipped": 0,
            "failed": 0,
            "no_action": 0,
            "_no_action_determined": 0,
            "_needs_review": 0,
            "_unreadable": 0,
            "enrichment_failed": 0,
            "deleted_sources": deleted_sources,
            "errors": [],
            "timed_out": False,
        }
        max_duration = settings.pipeline_max_duration_seconds
        total_docs = len(documents)

        _set_progress(current_step="analyzing", progress=f"0/{total_docs} documents processed")
        logger.info(
            "Beginning analysis of %d documents (pipeline timeout=%.0fs)", total_docs, max_duration
        )

        for index, doc in enumerate(documents):
            doc_id = doc["id"]
            doc_title = doc.get("title", f"Document #{doc_id}")
            doc_title_short = doc_title[:50]

            # Overall pipeline timeout — stop processing remaining documents.
            elapsed = time.monotonic() - run_start
            if elapsed > max_duration:
                remaining = total_docs - index
                logger.warning(
                    "Pipeline max duration exceeded (%.0fs > %.0fs limit) — stopping with %d/%d "
                    "documents processed, %d document(s) skipped due to timeout",
                    elapsed,
                    max_duration,
                    index,
                    total_docs,
                    remaining,
                )
                stats["timed_out"] = True
                stats["skipped"] += remaining
                break

            _set_progress(
                current_step="analyzing",
                progress=f"{index}/{total_docs} documents processed",
                current_document=doc_title_short,
            )

            try:
                console.print(f"  [dim]Analyzing:[/dim] {doc_title[:60]}...")
                logger.info(
                    "Processing document: doc_id=%s title=%r (%d/%d)",
                    doc_id,
                    doc_title_short,
                    index + 1,
                    total_docs,
                )

                # Fetch full content if not already present
                if "content" not in doc or not doc["content"]:
                    doc["content"] = await self.paperless.get_document_content(doc_id)
                self._resolve_document_metadata(doc)

                # Compute basic text quality metrics
                content = doc.get("content", "")
                text_metrics = self._compute_text_quality(content)

                # Check if content is too short/empty to analyze
                if text_metrics["content_length"] < 20:
                    console.print(
                        "  [yellow]⚠[/yellow] No/minimal text content — marking unreadable"
                    )
                    logger.info("doc_id=%s: minimal/no text content — marking unreadable", doc_id)
                    self._record_history(
                        db,
                        doc_id,
                        success=True,
                        disposition="unreadable",
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    stats["no_action"] += 1
                    stats["_unreadable"] += 1
                    continue

                # Analyze with Ollama (or fallback to rules if unavailable)
                if self._ollama_available is None:
                    self._ollama_available = await self.analyzer.health_check()
                    if not self._ollama_available:
                        console.print(
                            "[yellow]⚠ Ollama unavailable — using rule-based fallback[/yellow]\n"
                        )
                        logger.warning(
                            "LLM gateway unavailable — using rule-based fallback for all documents"
                        )

                extraction = None
                if self._ollama_available:
                    logger.info(
                        "doc_id=%s: entering LLM analysis step (model=%s)",
                        doc_id,
                        self.analyzer.model,
                    )
                    extraction, evidence_error = await self._analyze_with_evidence(doc)
                    if evidence_error:
                        stats["covered_date_evidence_errors"] = (
                            stats.get("covered_date_evidence_errors", 0) + 1
                        )
                    if not extraction:
                        # Ollama returned nothing — try fallback for this doc
                        logger.warning(
                            "doc_id=%s: LLM analysis failed — falling back to rule-based analyzer",
                            doc_id,
                        )
                        extraction = self.fallback_analyzer.analyze_document(doc)
                else:
                    extraction = self.fallback_analyzer.analyze_document(doc)

                if not extraction:
                    console.print(f"  [red]✗[/red] Analysis failed for document {doc_id}")
                    logger.error(
                        "doc_id=%s: analysis failed (LLM and fallback both returned no result)",
                        doc_id,
                    )
                    self._record_history(
                        db,
                        doc_id,
                        success=False,
                        error="Ollama returned no result",
                        disposition="low_confidence",
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    stats["failed"] += 1
                    stats["errors"].append(
                        {
                            "document_id": doc_id,
                            "title": doc_title_short,
                            "error": "Analysis failed — LLM and fallback both returned no result",
                        }
                    )
                    continue

                assessment = extraction.get("document_assessment", {})
                actions = extraction.get("actions", [])
                overall_confidence = assessment.get("overall_confidence", 0)
                text_quality = assessment.get("text_quality", "fair")
                extracted_data = assessment.get("extracted_data")
                if not isinstance(extracted_data, dict):
                    extracted_data = {}
                account_identifier = (
                    None
                    if any(a.get("item_type") for a in actions)
                    else pick_best_account_identifier(
                        extract_account_numbers(content),
                        text=content,
                        anchor=self._get_account_hint_anchor(doc.get("correspondent_name")),
                    )
                )
                if any(a.get("item_type") for a in actions):
                    extracted_data.pop("account_identifier", None)
                if account_identifier:
                    extracted_data["account_identifier"] = account_identifier
                extracted_data.pop("account_number", None)
                assessment["extracted_data"] = extracted_data

                # Handle unreadable text
                if text_quality == "unreadable":
                    console.print("  [yellow]⚠[/yellow] Text quality: unreadable")
                    logger.info("doc_id=%s: text quality unreadable", doc_id)
                    self._record_history(
                        db,
                        doc_id,
                        success=True,
                        disposition="unreadable",
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    stats["no_action"] += 1
                    stats["_unreadable"] += 1
                    continue

                existing_actions = (
                    db.query(Action)
                    .filter(
                        Action.document_id == doc_id,
                        Action.superseded_by_action_id.is_(None),
                    )
                    .order_by(Action.is_primary.desc(), Action.id.asc())
                    .all()
                )
                in_inbox = any(str(tag).strip().casefold() == "inbox" for tag in doc["tag_names"])
                proposal_only = not in_inbox or any(
                    action.origin in {"user", "analysis_proposal"}
                    or action_has_human_classification(action)
                    for action in existing_actions
                )
                if proposal_only:
                    self._store_proposals(db, doc, assessment, actions, existing_actions)
                    has_actions = bool(existing_actions or actions)
                    self._record_history(
                        db,
                        doc_id,
                        success=True,
                        disposition="action_created" if has_actions else "no_action_needed",
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    db.commit()
                    if not assessment.get("requires_action", True) or not actions:
                        stats["no_action"] += 1
                        stats["_no_action_determined"] += 1
                    else:
                        stats["processed"] += 1
                    continue

                # Handle "no action needed" documents
                if not assessment.get("requires_action", True) or not actions:
                    console.print(
                        f"  [dim]  ○ No action needed[/dim] (confidence: {overall_confidence}%)"
                    )
                    logger.info(
                        "doc_id=%s: no action needed (confidence=%s%%)", doc_id, overall_confidence
                    )
                    existing_actions = (
                        db.query(Action)
                        .filter(
                            Action.document_id == doc_id,
                            Action.superseded_by_action_id.is_(None),
                        )
                        .all()
                    )
                    protected_actions = [
                        action
                        for action in existing_actions
                        if action_has_human_classification(action)
                    ]
                    if protected_actions:
                        logger.info(
                            "doc_id=%s: preserving %d human-corrected classification(s) despite "
                            "automated no-action result; demoting %d unreviewed sibling(s)",
                            doc_id,
                            len(protected_actions),
                            len(existing_actions) - len(protected_actions),
                        )
                        for existing_action in existing_actions:
                            if existing_action in protected_actions:
                                continue
                            previous_state = (
                                existing_action.status,
                                existing_action.action_ready,
                                existing_action.review_state,
                                existing_action.review_item_id,
                            )
                            lifecycle_changed = transition_action_status(
                                existing_action, "not_an_action"
                            )
                            existing_action.action_ready = False
                            existing_action.review_state = "resolved_no_action"
                            existing_action.review_item_id = None
                            current_state = (
                                existing_action.status,
                                existing_action.action_ready,
                                existing_action.review_state,
                                existing_action.review_item_id,
                            )
                            if lifecycle_changed or current_state != previous_state:
                                existing_action.version = (existing_action.version or 1) + 1
                        self._record_history(
                            db,
                            doc_id,
                            success=True,
                            disposition="action_created",
                            text_metrics=text_metrics,
                            doc=doc,
                        )
                        db.commit()
                        stats["processed"] += 1
                        continue
                    for existing_action in existing_actions:
                        previous_state = (
                            existing_action.status,
                            existing_action.action_ready,
                            existing_action.review_state,
                            existing_action.review_item_id,
                        )
                        lifecycle_changed = transition_action_status(
                            existing_action, "not_an_action"
                        )
                        existing_action.action_ready = False
                        existing_action.review_state = "resolved_no_action"
                        existing_action.review_item_id = None
                        current_state = (
                            existing_action.status,
                            existing_action.action_ready,
                            existing_action.review_state,
                            existing_action.review_item_id,
                        )
                        if lifecycle_changed or current_state != previous_state:
                            existing_action.version = (existing_action.version or 1) + 1
                    receipt_match = None
                    if is_non_actionable_receipt(doc):
                        receipt_match = suggest_receipt_match(db, doc, content)
                        if receipt_match:
                            matched_action, match_confidence = receipt_match
                            logger.info(
                                "doc_id=%s: suggested receipt match to action %s at %.1f%% confidence",
                                doc_id,
                                matched_action.id,
                                match_confidence * 100,
                            )
                    sync_error: Exception | None = None
                    if settings.write_to_paperless:
                        if self._enrichment_available:
                            try:
                                # Never retain a SQLite write lock during network I/O.
                                db.commit()
                                await self.enricher.sync_status(doc_id, "not_an_action")
                                for existing_action in existing_actions:
                                    existing_action.last_synced_status = "not_an_action"
                            except Exception as exc:
                                sync_error = exc
                                logger.warning(
                                    "doc_id=%s: no-action resolution stored but Paperless sync failed: %s",
                                    doc_id,
                                    exc,
                                )
                        else:
                            sync_error = RuntimeError(
                                "Paperless custom-field enrichment is unavailable"
                            )
                        if sync_error is not None:
                            stats["enrichment_failed"] += 1
                    self._record_history(
                        db,
                        doc_id,
                        success=sync_error is None,
                        disposition=(
                            "no_action_needed" if sync_error is None else "no_action_sync_failed"
                        ),
                        error=str(sync_error) if sync_error is not None else None,
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    stats["no_action"] += 1
                    stats["_no_action_determined"] += 1
                    continue

                # Store ALL actions in internal DB
                primary_idx = assessment.get("primary_action_index", 0)
                primary_action_data = (
                    actions[primary_idx] if primary_idx < len(actions) else actions[0]
                )
                existing_document_action = (
                    db.query(Action)
                    .filter(
                        Action.document_id == doc["id"],
                        Action.superseded_by_action_id.is_(None),
                    )
                    .order_by(Action.is_primary.desc(), Action.id.asc())
                    .first()
                )
                actions = sorted(
                    actions,
                    key=lambda item: (
                        str(item.get("action_type") or ""),
                        str(item.get("title") or ""),
                        str(item.get("due_date") or ""),
                        str(item.get("summary") or ""),
                    ),
                )
                for prior_action in (
                    db.query(Action)
                    .filter(
                        Action.document_id == doc["id"],
                        Action.parent_action_id.is_(None),
                        Action.superseded_by_action_id.is_(None),
                    )
                    .all()
                ):
                    if not action_has_human_classification(prior_action) and not (
                        prior_action.item_type and prior_action.status != "pending"
                    ):
                        prior_action.is_primary = False
                stored_actions = []
                active_existing_actions = (
                    db.query(Action)
                    .filter(
                        Action.document_id == doc["id"],
                        Action.parent_action_id.is_(None),
                        Action.superseded_by_action_id.is_(None),
                    )
                    .all()
                )
                allow_single_protected_match = (
                    len(active_existing_actions) == 1
                    and len(actions) == 1
                    and action_has_human_classification(active_existing_actions[0])
                )
                for i, action_data in enumerate(actions):
                    if action_data.get("item_type") and any(
                        existing.action_type == "PAY"
                        and not existing.item_type
                        and action_has_human_classification(existing)
                        for existing in active_existing_actions
                    ):
                        action_data.setdefault("item_review_reasons", []).append(
                            "A reviewed document-wide payment exists; confirm item-level replacement"
                        )
                    action = self._store_action(
                        db,
                        doc,
                        action_data,
                        assessment,
                        action_index=i,
                        is_primary=(action_data is primary_action_data),
                        allow_protected_index_match=allow_single_protected_match,
                    )
                    stored_actions.append(action)
                if received_check_classification_result(doc):
                    for existing_action in active_existing_actions:
                        if (
                            existing_action not in stored_actions
                            and (existing_action.action_type or "").upper() == "PAY"
                            and not action_has_human_classification(existing_action)
                        ):
                            changed = transition_action_status(existing_action, "not_an_action")
                            previous_review = (
                                existing_action.action_ready,
                                existing_action.review_state,
                                existing_action.review_item_id,
                            )
                            existing_action.action_ready = False
                            existing_action.review_state = "resolved_no_action"
                            existing_action.review_item_id = None
                            if changed or previous_review != (False, "resolved_no_action", None):
                                existing_action.version = (existing_action.version or 1) + 1
                for existing_action in active_existing_actions:
                    if (
                        action_has_human_classification(existing_action)
                        or (existing_action.item_type and existing_action.status != "pending")
                    ) and existing_action not in stored_actions:
                        stored_actions.append(existing_action)
                if any(a.get("item_type") for a in actions):
                    for existing_action in active_existing_actions:
                        if (
                            existing_action in stored_actions
                            or existing_action.action_type != "PAY"
                        ):
                            continue
                        if (
                            action_has_human_classification(existing_action)
                            or existing_action.status != "pending"
                        ):
                            continue
                        transition_action_status(existing_action, "not_an_action")
                        existing_action.action_ready = False
                        existing_action.review_state = "resolved_no_action"
                        existing_action.version = (existing_action.version or 1) + 1
                document_amount_overridden = bool(
                    existing_document_action and existing_document_action.document_amount_overridden
                )
                document_due_date_overridden = bool(
                    existing_document_action
                    and existing_document_action.document_due_date_overridden
                )
                document_amount = (
                    existing_document_action.document_amount
                    if document_amount_overridden
                    else (
                        None
                        if any(a.get("item_type") for a in actions)
                        else primary_action_data.get("amount")
                    )
                )
                document_due_date = (
                    existing_document_action.document_due_date
                    if document_due_date_overridden
                    else (
                        None
                        if any(a.get("item_type") for a in actions)
                        else self._parse_date(primary_action_data.get("due_date"))
                    )
                )
                document_actions = (
                    db.query(Action)
                    .filter(
                        Action.document_id == doc["id"],
                        Action.superseded_by_action_id.is_(None),
                    )
                    .all()
                )
                for document_action in document_actions:
                    if document_action.item_type and (
                        action_has_human_classification(document_action)
                        or document_action.status != "pending"
                    ):
                        continue
                    document_action.document_amount = document_amount
                    document_action.document_due_date = document_due_date
                    document_action.document_amount_overridden = document_amount_overridden
                    document_action.document_due_date_overridden = document_due_date_overridden
                db.flush()

                all_review_reasons: list[str] = []
                for stored_action in stored_actions:
                    if stored_action.item_type and (
                        action_has_human_classification(stored_action)
                        or stored_action.status != "pending"
                    ):
                        continue
                    review_reasons: list[str] = []
                    if not action_has_human_classification(stored_action):
                        review_reasons.extend(
                            (stored_action.extracted_data or {}).get("item_review_reasons", [])
                        )
                    if (
                        not action_has_human_classification(stored_action)
                        and overall_confidence < settings.confidence_threshold
                    ):
                        review_reasons.append(
                            f"Confidence {overall_confidence}% is below the configured "
                            f"{settings.confidence_threshold}% threshold"
                        )
                    if not action_has_critical_details(stored_action):
                        review_reasons.append(
                            f"{stored_action.action_type} is missing critical action details"
                        )
                    if review_reasons:
                        reason = "; ".join(dict.fromkeys(review_reasons))
                        route_action_to_review(db, stored_action, reason=reason)
                        all_review_reasons.extend(review_reasons)
                    else:
                        previous_review_item_id = stored_action.review_item_id
                        mark_action_ready(stored_action)
                        if previous_review_item_id:
                            from doc_intelligence_hub.modules.triage.database import (
                                resolve_queue_item,
                            )

                            resolve_queue_item(
                                previous_review_item_id,
                                "re_evaluated",
                            )
                actions_requiring_review = [
                    action for action in stored_actions if action.review_state == "needs_review"
                ]
                for stored_action in stored_actions:
                    if stored_action.review_state != "needs_review":
                        if not action_has_human_classification(stored_action):
                            mark_action_ready(stored_action)
                        associate_pay_action(db, stored_action, doc)
                        refresh_payment_obligation(db, stored_action)
                if actions_requiring_review:
                    reason = "; ".join(dict.fromkeys(all_review_reasons))
                    db.commit()
                    if settings.write_to_paperless and self._enrichment_available:
                        primary_action = (
                            actions[primary_idx] if primary_idx < len(actions) else actions[0]
                        )
                        await self.enricher.enrich_document(
                            doc_id,
                            {
                                **primary_action,
                                **assessment,
                                "amount": document_amount,
                                "document_due_date": (
                                    document_due_date.isoformat() if document_due_date else None
                                ),
                            },
                            action_status=None,
                            clear_action_inference=True,
                        )
                    self._record_history(
                        db,
                        doc_id,
                        success=True,
                        disposition="low_confidence",
                        error=reason,
                        text_metrics=text_metrics,
                        doc=doc,
                    )
                    stats["no_action"] += 1
                    stats["_needs_review"] += 1
                    continue
                # Emit alerts inline for high-risk actions (best-effort)
                # Flush to ensure action IDs are assigned before emitting
                db.flush()
                self._emit_inline_alerts(stored_actions)

                # Enrich Paperless with PRIMARY action's data (only if writes enabled and available)
                primary_action = primary_action_data
                enrichment_error: Exception | None = None
                if settings.write_to_paperless and self._enrichment_available:
                    enrichment_data = {
                        **primary_action,
                        **assessment,
                        "amount": document_amount,
                        "document_due_date": (
                            document_due_date.isoformat() if document_due_date else None
                        ),
                    }
                    logger.info(
                        "doc_id=%s: enriching Paperless — action_type=%s urgency=%s fields=%s",
                        doc_id,
                        primary_action.get("action_type"),
                        primary_action.get("urgency"),
                        list(enrichment_data.keys()),
                    )
                    try:
                        # Make local analysis visible and release the writer before Paperless I/O.
                        db.commit()
                        await self.enricher.enrich_document(doc_id, enrichment_data)
                        obligation_ids = {
                            action.obligation_id
                            for action in stored_actions
                            if action.obligation_id is not None
                        }
                        projection_ids = obligation_projection_document_ids(db, obligation_ids)
                        projection = await project_obligations_to_paperless(
                            db,
                            self.paperless,
                            document_ids=projection_ids,
                        )
                        if not projection["synced"]:
                            raise RuntimeError(projection["error"])
                        logger.info("doc_id=%s: enrichment succeeded", doc_id)
                        # Track what we wrote so bidirectional sync knows our last state
                        for a in stored_actions:
                            a.last_synced_status = "pending"
                    except Exception as e:
                        enrichment_error = e
                        console.print(f"  [yellow]⚠[/yellow] Stored but enrichment failed: {e}")
                        logger.warning(
                            "doc_id=%s: stored locally but enrichment to Paperless failed: %s",
                            doc_id,
                            e,
                        )
                        stats["enrichment_failed"] += 1
                elif settings.write_to_paperless:
                    enrichment_error = RuntimeError(
                        "Paperless custom-field enrichment is unavailable"
                    )
                    stats["enrichment_failed"] += 1

                action_summary = f"{primary_action['action_type']} — {primary_action['title'][:50]}"
                if len(actions) > 1:
                    action_summary += f" (+{len(actions) - 1} more)"
                console.print(
                    f"  [green]✓[/green] {action_summary} (confidence: {overall_confidence}%)"
                )
                logger.info(
                    "doc_id=%s: processed successfully — action_count=%d", doc_id, len(actions)
                )

                self._record_history(
                    db,
                    doc_id,
                    success=enrichment_error is None,
                    disposition=(
                        "action_created" if enrichment_error is None else "action_enrichment_failed"
                    ),
                    error=str(enrichment_error) if enrichment_error is not None else None,
                    text_metrics=text_metrics,
                    doc=doc,
                )
                stats["processed"] += 1

            except Exception as e:
                # Isolate per-document failures so one bad document can't kill the whole run.
                db.rollback()
                console.print(f"  [red]✗[/red] Unexpected error processing document {doc_id}: {e}")
                logger.exception(
                    "doc_id=%s title=%r: unexpected error during processing — continuing to next document",
                    doc_id,
                    doc_title_short,
                )
                stats["failed"] += 1
                stats["errors"].append(
                    {
                        "document_id": doc_id,
                        "title": doc_title_short,
                        "error": str(e),
                    }
                )
                continue
            finally:
                # Bound transactions to one document, including early-continue branches.
                if db.in_transaction():
                    db.commit()

        db.close()

        total_duration = time.monotonic() - run_start
        _set_progress(
            current_step="complete",
            progress=f"{stats['processed']}/{total_docs} documents processed",
            current_document=None,
        )

        # Summary
        console.print("\n[bold green]Done![/bold green]")
        console.print(
            f"  Processed: {stats['processed']} | "
            f"No action: {stats['no_action']} | "
            f"Skipped: {stats['skipped']} | "
            f"Failed: {stats['failed']}"
        )
        logger.info(
            "Pipeline run complete: processed=%d no_action=%d skipped=%d failed=%d timed_out=%s duration=%.2fs",
            stats["processed"],
            stats["no_action"],
            stats["skipped"],
            stats["failed"],
            stats["timed_out"],
            total_duration,
        )
        stats["duration_seconds"] = round(total_duration, 2)
        return _with_run_outcomes(stats)

    async def _fetch_documents(
        self,
        *,
        document_id: int | None,
        saved_view_id: int | None,
        tag_override: str | None,
        all_documents: bool,
        created_after: str | None,
        created_before: str | None,
        added_after: str | None,
        added_before: str | None,
        correspondent: str | None,
        document_type: str | None,
        fetch_limit: int | None,
    ) -> list[dict]:
        """Fetch the candidate document set for this run, applying server-side
        filtering (tags/dates/correspondent) and — when possible — a limit so
        we don't paginate through the entire Paperless collection.
        """
        if document_id:
            console.print(f"[dim]Fetching document #{document_id}...[/dim]")
            doc = await self.paperless.get_document(document_id)
            return [doc] if doc else []

        if saved_view_id:
            console.print(f"[dim]Fetching documents from saved view #{saved_view_id}...[/dim]")
            return await self.paperless.list_documents(
                saved_view=saved_view_id,
                created_after=created_after,
                created_before=created_before,
                added_after=added_after,
                added_before=added_before,
                correspondent=correspondent,
                document_type=document_type,
                limit=fetch_limit,
            )

        if all_documents:
            console.print("[dim]Fetching all Paperless documents in the selected scope...[/dim]")
            return await self.paperless.list_documents(
                created_after=created_after,
                created_before=created_before,
                added_after=added_after,
                added_before=added_before,
                correspondent=correspondent,
                document_type=document_type,
                limit=fetch_limit,
            )

        if any(
            [created_after, created_before, added_after, added_before, correspondent, document_type]
        ):
            # Use flexible query with date/correspondent/type filters
            tags = (
                [tag.strip() for tag in tag_override.split(",") if tag.strip()]
                if tag_override
                else None
            )
            console.print("[dim]Fetching documents with custom filters...[/dim]")
            return await self.paperless.list_documents(
                tags=tags,
                created_after=created_after,
                created_before=created_before,
                added_after=added_after,
                added_before=added_before,
                correspondent=correspondent,
                document_type=document_type,
                limit=fetch_limit,
            )

        # Default: use configured intake tags.
        tags = (
            [tag.strip() for tag in tag_override.split(",") if tag.strip()]
            if tag_override
            else settings.monitor_tags
        )
        console.print(f"[dim]Fetching documents tagged: {tags}[/dim]")
        return await self.paperless.list_documents(tags=tags, limit=fetch_limit)

    def _store_proposals(
        self,
        db,
        document: dict,
        assessment: dict,
        actions: list[dict],
        existing_actions: list[Action],
    ) -> None:
        """Record reviewable inference without changing authoritative actions or projections."""
        reason = assessment.get("reasoning") or "Later analysis of this document."
        if not assessment.get("requires_action", True) or not actions:
            from doc_intelligence_hub.modules.triage.database import (
                create_action_classification_review,
            )
            from doc_intelligence_hub.modules.triage.database import init_db as init_triage_db

            if existing_actions:
                init_triage_db()
            for action in existing_actions:
                if action.status == "not_an_action":
                    continue
                create_action_classification_review(
                    action_id=action.id,
                    document_id=action.document_id,
                    confidence=assessment.get("overall_confidence", 0) or 0,
                    reason="Later analysis suggests no action is needed. Review before changing this action.",
                    metadata={
                        "document_title": action.document_title,
                        "title": action.title,
                        "summary": action.summary,
                        "action_type": action.action_type,
                        "due_date": action.due_date.isoformat() if action.due_date else None,
                        "amount": action.amount,
                        "analysis_reasoning": reason,
                        "proposed_no_action": True,
                    },
                )
            return

        unmatched = list(existing_actions)
        seen_identities: set[str] = set()
        for index, proposed in enumerate(actions):
            identity = _action_analysis_identity(proposed)
            if identity in seen_identities:
                continue
            seen_identities.add(identity)
            existing = next(
                (action for action in unmatched if action.analysis_identity == identity), None
            )
            if existing is None and not proposed.get("item_type"):
                candidates = [
                    action
                    for action in unmatched
                    if not action.item_type and action.title == proposed.get("title")
                ]
                if len(candidates) == 1:
                    existing = candidates[0]
            if (
                existing is None
                and len(actions) == 1
                and len(unmatched) == 1
                and not proposed.get("item_type")
                and not unmatched[0].item_type
                and unmatched[0].action_type == proposed.get("action_type")
            ):
                existing = unmatched[0]
            if existing is None:
                candidate = self._store_action(
                    db,
                    document,
                    proposed,
                    assessment,
                    action_index=index,
                    is_primary=False,
                    force_new=True,
                )
                candidate.origin = "analysis_proposal"
                candidate.action_confirmed = False
                route_action_to_review(
                    db,
                    candidate,
                    reason="Later analysis suggested a new action. Review it before adding it to the queue.",
                )
                continue
            unmatched.remove(existing)
            fields = (
                "action_type",
                "title",
                "summary",
                "due_date",
                "amount",
                "urgency",
                "payee_or_owner",
                "reference",
                "currency",
                "paid_date",
            )
            for field in fields:
                if field not in proposed:
                    continue
                value = proposed[field]
                if field in {"due_date", "paid_date"}:
                    value = self._parse_date(value)
                propose_action_value(existing, field, value, source="analysis", reason=reason)

    def _store_action(
        self,
        db,
        document: dict,
        action_data: dict,
        assessment: dict,
        action_index: int = 0,
        is_primary: bool = True,
        allow_protected_index_match: bool = False,
        force_new: bool = False,
    ) -> Action:
        """Store or update an action in the internal database.

        Match item actions by document, item identifier, and inferred type.
        Never use title or position to match different items. Legacy document-wide
        actions retain their compatibility fallbacks.
        """
        doc_id = document["id"]

        # Resolve correspondent name from cache
        corr_raw = assessment.get("correspondent") or document.get("correspondent")
        if isinstance(corr_raw, int):
            correspondent_name = self._correspondent_cache.get(corr_raw, str(corr_raw))
        elif corr_raw and str(corr_raw).isdigit():
            correspondent_name = self._correspondent_cache.get(int(corr_raw), str(corr_raw))
        else:
            correspondent_name = str(corr_raw) if corr_raw else None

        # Resolve document type name from cache
        doc_type_raw = document.get("document_type")
        if isinstance(doc_type_raw, int):
            document_type_name = self._doc_type_cache.get(doc_type_raw, str(doc_type_raw))
        elif doc_type_raw and str(doc_type_raw).isdigit():
            document_type_name = self._doc_type_cache.get(int(doc_type_raw), str(doc_type_raw))
        else:
            document_type_name = str(doc_type_raw) if doc_type_raw else None

        # Prefer names supplied by Paperless, otherwise resolve its numeric tag IDs.
        raw_tags = document.get("tag_names")
        if not isinstance(raw_tags, list):
            raw_tags = document.get("tags", [])
        tag_names = [
            self._tag_cache.get(int(tag), str(tag))
            if isinstance(tag, int) or (isinstance(tag, str) and tag.isdigit())
            else str(tag)
            for tag in raw_tags
        ]

        # Extract document date (Paperless "created" field)
        document_date = self._parse_date(document.get("created"))

        analysis_identity = _action_analysis_identity(action_data)
        is_item = bool(action_data.get("item_type"))
        extracted_data = dict(assessment.get("extracted_data") or {})
        if is_item:
            extracted_data.pop("account_number", None)
            extracted_data.pop("account_identifier", None)
            if action_data.get("item_identifier"):
                extracted_data["account_identifier"] = action_data["item_identifier"]
            for field in ("payment_schedule", "item_evidence", "item_review_reasons"):
                extracted_data[field] = action_data.get(field)
        existing = (
            None
            if force_new
            else (
                db.query(Action)
                .filter_by(document_id=doc_id, analysis_identity=analysis_identity)
                .filter(
                    Action.parent_action_id.is_(None),
                    Action.superseded_by_action_id.is_(None),
                )
                .first()
            )
        )

        # Compatibility fallback for rows created before semantic identities existed.
        if not force_new and not existing and not is_item:
            indexed = (
                db.query(Action)
                .filter_by(document_id=doc_id, action_index=action_index)
                .filter(
                    Action.parent_action_id.is_(None),
                    Action.superseded_by_action_id.is_(None),
                    Action.item_type.is_(None),
                )
                .first()
            )
            if indexed and (
                not action_has_human_classification(indexed)
                or allow_protected_index_match
                or (
                    indexed.action_type == action_data["action_type"]
                    and indexed.title == action_data["title"]
                )
            ):
                existing = indexed

        if not force_new and not existing and not is_item:
            existing = (
                db.query(Action)
                .filter_by(document_id=doc_id, title=action_data["title"])
                .filter(
                    Action.parent_action_id.is_(None),
                    Action.superseded_by_action_id.is_(None),
                    Action.item_type.is_(None),
                )
                .first()
            )

        # Re-evaluation may legitimately change both title and type. Reuse a
        # single pending review action so its deep link and audit trail survive.
        if not force_new and not existing and not is_item:
            review_candidates = (
                db.query(Action)
                .filter_by(document_id=doc_id, status="pending", review_state="needs_review")
                .filter(Action.item_type.is_(None))
                .all()
            )
            if len(review_candidates) == 1:
                existing = review_candidates[0]

        # Compute composite risk score
        risk = compute_risk_score(
            urgency=action_data["urgency"],
            due_date=self._parse_date(action_data.get("due_date")),
            amount=action_data.get("amount"),
            confidence=action_data.get("confidence", 0),
            action_type=action_data["action_type"],
        )

        if existing:
            if is_item and (
                action_has_human_classification(existing) or existing.status != "pending"
            ):
                for field in ("title", "summary", "amount", "currency", "due_date", "paid_date"):
                    propose_action_value(
                        existing,
                        field,
                        self._parse_date(action_data.get(field))
                        if field in {"due_date", "paid_date"}
                        else action_data.get(field),
                        source="analysis",
                        reason=assessment.get("reasoning") or "Later analysis of this item.",
                    )
                return existing
            if document.get("title") is not None:
                existing.document_title = str(document["title"])
            if existing.status == "source_deleted":
                existing.status = "pending"
                existing.action_ready = True
                existing.review_state = "ready"
                existing.superseded_by_action_id = None
            inferred_values = {
                "action_type": action_data["action_type"],
                "title": action_data["title"],
                "summary": action_data.get("summary"),
                "due_date": self._parse_date(action_data.get("due_date")),
                "amount": action_data.get("amount"),
                "urgency": action_data["urgency"],
            }
            for field in ("payee_or_owner", "reference", "currency"):
                if field in action_data:
                    inferred_values[field] = action_data[field]
            if is_item:
                inferred_values.update(
                    item_type=action_data.get("item_type"),
                    item_identifier=action_data.get("item_identifier"),
                    currency=action_data.get("currency"),
                    paid_date=self._parse_date(action_data.get("paid_date")),
                )
            apply_inferred_values(
                existing,
                inferred_values,
                source="analysis",
                reason=assessment.get("reasoning") or "Later analysis of this document.",
            )
            existing.severity = urgency_to_severity(existing.urgency)
            existing.confidence = action_data.get("confidence", 0)
            existing.risk_score = compute_risk_score(
                urgency=existing.urgency,
                due_date=existing.due_date,
                amount=existing.amount,
                confidence=action_data.get("confidence", 0),
                action_type=existing.action_type,
            )
            if "correspondent" not in (existing.human_corrected_fields or []):
                existing.correspondent = correspondent_name
            existing.document_date = document_date
            existing.document_type = document_type_name
            existing.tags = tag_names or None
            existing.extracted_data = extracted_data
            existing.ai_reasoning = assessment.get("reasoning")
            existing.recommended_cta = _serialize_cta(action_data.get("recommended_cta"))
            if not is_item and existing.origin != "user":
                existing.action_index = action_index
            else:
                existing.version = (existing.version or 1) + 1
            if existing.origin != "user" and (existing.analysis_identity is None or is_item):
                existing.analysis_identity = analysis_identity
            existing.is_primary = is_primary
            existing.updated_at = datetime.utcnow()
            return existing
        else:
            occupied_index = (
                db.query(Action.id)
                .filter(
                    Action.document_id == doc_id,
                    Action.action_index == action_index,
                    Action.parent_action_id.is_(None),
                    Action.superseded_by_action_id.is_(None),
                )
                .first()
            )
            if occupied_index:
                maximum_index = (
                    db.query(Action.action_index)
                    .filter(
                        Action.document_id == doc_id,
                        Action.parent_action_id.is_(None),
                        Action.superseded_by_action_id.is_(None),
                    )
                    .order_by(Action.action_index.desc())
                    .first()
                )
                action_index = ((maximum_index or (action_index,))[0] or 0) + 1
            action = Action(
                document_id=doc_id,
                document_title=document.get("title", f"Document #{doc_id}"),
                action_type=action_data["action_type"],
                title=action_data["title"],
                summary=action_data.get("summary"),
                due_date=self._parse_date(action_data.get("due_date")),
                amount=action_data.get("amount"),
                item_type=action_data.get("item_type"),
                item_identifier=action_data.get("item_identifier"),
                currency=action_data.get("currency"),
                paid_date=self._parse_date(action_data.get("paid_date")),
                urgency=action_data["urgency"],
                severity=urgency_to_severity(action_data["urgency"]),
                confidence=action_data.get("confidence", 0),
                risk_score=risk,
                correspondent=correspondent_name,
                document_date=document_date,
                document_type=document_type_name,
                tags=tag_names or None,
                extracted_data=extracted_data,
                ai_reasoning=assessment.get("reasoning"),
                recommended_cta=_serialize_cta(action_data.get("recommended_cta")),
                action_index=action_index,
                analysis_identity=analysis_identity,
                is_primary=is_primary,
                action_ready=True,
                review_state="ready",
            )
            db.add(action)
            return action

    def _resolve_document_metadata(self, document: dict) -> None:
        """Add resolved Paperless metadata names used by both analyzers."""
        correspondent = document.get("correspondent")
        if isinstance(correspondent, int):
            document["correspondent_name"] = self._correspondent_cache.get(
                correspondent, str(correspondent)
            )
        elif correspondent and str(correspondent).isdigit():
            document["correspondent_name"] = self._correspondent_cache.get(
                int(correspondent), str(correspondent)
            )

        document_type = document.get("document_type")
        if isinstance(document_type, int):
            document["document_type_name"] = self._doc_type_cache.get(
                document_type, str(document_type)
            )
        elif document_type and str(document_type).isdigit():
            document["document_type_name"] = self._doc_type_cache.get(
                int(document_type), str(document_type)
            )
        elif document_type:
            document["document_type_name"] = str(document_type)

        resolved_tags = []
        tags = document.get("tag_names")
        if not isinstance(tags, list):
            tags = document.get("tags")
        for tag in tags if isinstance(tags, list) else []:
            if isinstance(tag, int):
                resolved_tags.append(self._tag_cache.get(tag, str(tag)))
            elif str(tag).isdigit():
                resolved_tags.append(self._tag_cache.get(int(tag), str(tag)))
            else:
                resolved_tags.append(str(tag))
        document["tag_names"] = resolved_tags

    def _get_account_hint_anchor(self, correspondent: str | None) -> str | None:
        """Best-effort lookup of a stored correspondent+"account_identifier" hint.

        See issue #171. Wrapped in a broad except so a database hiccup never breaks
        the pipeline's account-number extraction step.
        """
        if not correspondent:
            return None
        try:
            from doc_intelligence_hub.modules.triage.database import get_latest_label_anchor

            return get_latest_label_anchor(correspondent, "account_identifier")
        except Exception:
            return None

    def _record_history(
        self,
        db,
        document_id: int,
        success: bool,
        disposition: str = "action_created",
        error: str | None = None,
        text_metrics: dict[str, Any] | None = None,
        doc: dict[str, Any] | None = None,
    ):
        """Record processing attempt in history table.

        When ``doc`` is provided and ``success`` is true, also records a
        fresh analysis fingerprint (issue #114) so a future run's staleness
        check can tell whether this document needs reprocessing again.
        """
        metrics = text_metrics or {}
        checksum = _document_content_identity(doc) if doc is not None else None
        existing = db.query(ProcessingHistory).filter_by(document_id=document_id).first()
        if existing:
            existing.processed_at = datetime.utcnow()
            existing.ollama_model = settings.ollama_model
            existing.success = 1 if success else 0
            existing.error_message = error
            existing.disposition = disposition
            existing.content_length = metrics.get("content_length")
            existing.word_count = metrics.get("word_count")
            existing.text_quality_score = metrics.get("text_quality_score")
            if checksum is not None:
                existing.document_checksum = checksum
        else:
            record = ProcessingHistory(
                document_id=document_id,
                ollama_model=settings.ollama_model,
                success=1 if success else 0,
                error_message=error,
                disposition=disposition,
                content_length=metrics.get("content_length"),
                word_count=metrics.get("word_count"),
                text_quality_score=metrics.get("text_quality_score"),
                document_checksum=checksum,
            )
            db.add(record)

        if success and doc is not None:
            self.freshness.record_fingerprint(
                document_id=document_id,
                module_name=ACTION_QUEUE_ANALYSIS_MODULE_NAME,
                module_version=ACTION_QUEUE_ANALYSIS_MODULE_VERSION,
                config_hash=_analysis_config_hash(self.analyzer.model),
                current_checksum=checksum,
                metadata_fields=self._analysis_metadata_fields(doc),
            )

    def _analysis_metadata_fields(self, doc: dict[str, Any]) -> dict[str, Any]:
        return _document_metadata_fields(
            doc,
            governed_custom_field_ids=getattr(self, "_governed_custom_field_ids", set()),
            ignored_tag_ids=getattr(self, "_ignored_analysis_tag_ids", set()),
        )

    @staticmethod
    def _compute_text_quality(content: str) -> dict:
        """Compute basic text quality heuristics (free data for OCR pipeline)."""
        if not content:
            return {"content_length": 0, "word_count": 0, "text_quality_score": 0}

        words = content.split()
        word_count = len(words)
        content_length = len(content)

        # Simple heuristic score (0-100):
        # - Penalize very short content
        # - Penalize high ratio of non-alpha characters (garbled OCR)
        # - Penalize very short average word length (broken words)
        score = 100

        if content_length < 50:
            score -= 40
        elif content_length < 200:
            score -= 20

        if word_count > 0:
            avg_word_len = content_length / word_count
            if avg_word_len < 3:
                score -= 30  # Words too short (broken OCR)
            elif avg_word_len > 15:
                score -= 20  # Words too long (no spaces detected)

            # Ratio of alphabetic characters
            alpha_chars = sum(1 for c in content if c.isalpha())
            alpha_ratio = alpha_chars / content_length if content_length > 0 else 0
            if alpha_ratio < 0.4:
                score -= 25  # Too much noise

        return {
            "content_length": content_length,
            "word_count": word_count,
            "text_quality_score": max(0, min(100, score)),
        }

    @staticmethod
    def _emit_inline_alerts(stored_actions: list[Action]) -> None:
        """Emit alerts for high-risk actions created during pipeline run.

        Only emits for CRITICAL/HIGH urgency or high risk_score actions to
        avoid flooding the alert system during bulk processing.
        """
        try:
            from doc_intelligence_hub.core.alerts import emit_alert

            for action in stored_actions:
                urgency = (action.urgency or "LOW").upper()
                if urgency == "CRITICAL" or action.risk_score >= 70:
                    emit_alert(
                        alert_type="high_risk_action_created",
                        severity="high" if urgency == "CRITICAL" else "medium",
                        module="action_queue",
                        title=f"High-risk action: {action.title[:80]}",
                        description=(
                            f"Action created with risk score {action.risk_score}/100 "
                            f"(urgency: {urgency}, type: {action.action_type})."
                        ),
                        metadata={
                            "action_id": action.id,
                            "document_id": action.document_id,
                            "risk_score": action.risk_score,
                            "urgency": urgency,
                            "action_type": action.action_type,
                            "due_date": action.due_date.isoformat() if action.due_date else None,
                            "amount": action.amount,
                        },
                    )
        except Exception:
            logger.debug(
                "Alert emission skipped (best-effort): circuit may be open or alert system unavailable"
            )

    @staticmethod
    def _parse_date(date_str: str | None) -> date | None:
        """Parse a date string, returning None on failure."""
        if not date_str:
            return None
        try:
            from dateutil.parser import parse

            return parse(date_str).date()
        except (ValueError, TypeError):
            return None


async def run_pipeline(
    force: bool = False,
    limit: int | None = None,
    document_id: int | None = None,
    tag_override: str | None = None,
    saved_view_id: int | None = None,
    all_documents: bool = False,
    created_after: str | None = None,
    created_before: str | None = None,
    added_after: str | None = None,
    added_before: str | None = None,
    correspondent: str | None = None,
    document_type: str | None = None,
    dry_run: bool = False,
    min_start_interval_seconds: float = 0,
    covered_dates_config_path: str | None = None,
    covered_date_ai_enabled: bool = False,
) -> dict:
    """Entry point for serialized scheduled, manual, and fast-path runs."""
    global _last_pipeline_start

    async with _pipeline_run_lock:
        if min_start_interval_seconds > 0 and _last_pipeline_start is not None:
            elapsed = time.monotonic() - _last_pipeline_start
            delay = min_start_interval_seconds - elapsed
            if delay > 0:
                await asyncio.sleep(delay)
        _last_pipeline_start = time.monotonic()

        pipeline = Pipeline(
            covered_dates_config_path=covered_dates_config_path,
            covered_date_ai_enabled=covered_date_ai_enabled,
        )
        return await pipeline.run(
            force=force,
            limit=limit,
            document_id=document_id,
            tag_override=tag_override,
            saved_view_id=saved_view_id,
            all_documents=all_documents,
            created_after=created_after,
            created_before=created_before,
            added_after=added_after,
            added_before=added_before,
            correspondent=correspondent,
            document_type=document_type,
            dry_run=dry_run,
        )
