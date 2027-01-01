---
title: Configuration Reference
sidebar_label: Configuration
sidebar_position: 6
mockups:
  - "[rules-config.html](../../mockups/triage-correction/rules-config.html)"
---

# Configuration Reference

OWL is configured through environment variables, YAML config files, and runtime admin API endpoints.

:::info Interactive Mockup
Preview the rules configuration UI: [Rules Config](../../mockups/triage-correction/rules-config.html) — YAML/visual rule editor with trigger conditions and thresholds.
:::

## Environment Variables

### Required

| Variable | Description | Example |
|----------|-------------|---------|
| `PAPERLESS_URL` | Paperless-ngx base URL | `http://paperless:8000` |
| `PAPERLESS_BROWSER_URL` | Browser-reachable Paperless origin for Document Views links | `https://paperless.example.com` |
| `PAPERLESS_API_TOKEN` | Paperless API authentication token | `abc123...` |

#### Paperless connection reuse and caching

The hub reuses pooled Paperless connections and keeps tag, correspondent,
document type, and custom field lists in process memory for up to 30 seconds,
separately for each URL, token, and TLS setting. Changes made through OWL clear
the cache immediately. Changes made directly in Paperless, including revoked
taxonomy permissions, can take up to 30 seconds to appear. Write requests
(`POST`, `PUT`, `PATCH`, `DELETE`) always read live lists. To bypass the cache on
a read, add `?refresh=true` or send `Cache-Control: no-cache`. Documents are not
cached.

### LLM Configuration

| Variable | Description | Default |
|----------|-------------|---------|
| `LLM_BASE_URL` | OpenAI-compatible API base URL | `https://service-001.example.invalid/openai/v1` |
| `LLM_API_KEY` | API key for LLM endpoint | `bifrost` |
| `LLM_MODEL` | Model identifier | `azure/gpt-4o-mini` |

:::info
OWL uses an OpenAI-compatible API. Any endpoint that supports the chat completions format works — OpenAI direct, Azure OpenAI via Bifrost, local Ollama, or any compatible gateway.
:::

### Behavioral

| Variable | Description | Default |
|----------|-------------|---------|
| `WRITE_TO_PAPERLESS` | Allow OWL to write tags/custom fields back to Paperless | `true` |
| `LOG_FORMAT` | Logging format: `json` (structured) or `text` (human-readable) | `json` |
| `STATEMENT_TRACKER_CONFIG` | Path to statement tracker YAML config | `/app/config/config.docker.yaml` |
| `DOCUMENT_VIEWS_CONFIG` | Optional path to the grouped Document Views allowlist | unset |
| `OWL_LOGO_DEV_API_KEY` | Optional Logo.dev secret key for manual correspondent logo lookup; keep server-side | unset |

### Performance telemetry

Set `OTEL_EXPORTER_OTLP_ENDPOINT` to the reachable OTLP/HTTP collector base URL
to enable metrics; unset it to disable telemetry. The homelab integration
configures `http://alloy:4318` and `OTEL_SERVICE_NAME=owl`. The exporter
appends `/v1/metrics`, exports every 60 seconds, and runs in the background.
OWL does not expose a scrape endpoint or export logs or traces. Configure
collector access and retention in the monitoring deployment, not in OWL.
Instrumentation runs in the hub API process, not separate CLI job containers.

The `owl.performance` meter records HTTP duration, time to first body byte
(`owl.http.server.time_to_first_byte`) and body bytes sent
(`owl.http.server.response.body.size`) by route template and status
(excluding `/health`), Paperless attempt duration/status and cache outcomes,
event-loop lag, and selected SQLite operation and transaction durations. Metrics
use bounded operation/resource/database labels and exclude document content, identifiers,
URLs, SQL and parameters. Latency histograms also provide counts; SQLite
operation results distinguish busy and locked errors.

The Series page requests correspondent metadata first, then loads complete
OCR-derived account evidence in the background. HTTP metrics for
`/api/sources/{correspondent_id}/documents` have a bounded `mode` label:
`metadata` for `include_ocr=false` and `full` for the default OCR-enriched
request. Requests rejected before the route executes have no mode label.
These metrics do not measure browser rendering or page-load time.

To benchmark chosen documents before and after a change, run the script from a
repository checkout. It reports sizes and timings, never document content:

```bash
python tools/measure_preview.py --owl-url https://owl.example.com 12 345 678
```

Set `PAPERLESS_API_TOKEN` and add `--paperless-url` to compare with Paperless
directly and check Range support. Add `--json` to keep a baseline.

SQLite coverage is **partial**. SQLAlchemy cursor execution and logical
transaction lifetimes are observed. Raw connection and cursor execute,
executemany, executescript, fetchone, fetchmany, fetchall, commit, rollback and
context-manager exit are observed for document sources (including covered dates
and standalone stores), statements, webhooks, receipt intake and Monarch
delivery. Cursor iteration and custom cursor factories are not timed. Other
raw connections, including investigations, naming observers, retention and
metadata migration, are not instrumented. SQLAlchemy fetches and DBAPI
commit/rollback duration are not timed. Raw transactions are timed only when
their start and end are observed while telemetry is enabled; SQL-driven and
context-manager endings are labelled `ended`, not inferred as commit or rollback.
SQLAlchemy transaction events describe logical boundaries and do not include
the DBAPI commit itself.

The bounded `database` label is assigned by role for instrumented raw
connections and by known default filename for SQLAlchemy. Custom SQLAlchemy
filenames and unrecognized databases are `other`; labels never contain paths.
Document sources, covered dates and standalone stores share the statement
tracker database and use the `statements` identity.
`owl.sqlite.wal.size` reports the sum of existing WAL file sizes in bytes for up
to eight observed file paths per known identity in this process, sampled at
export. Missing WAL files count as zero; databases not yet observed, URI and
in-memory databases, and `other` are omitted. Use changes in this gauge to
identify sustained growth; a WAL file can remain allocated after checkpointing,
so its size is not the amount of uncheckpointed data. Metrics do not expose
checkpoint progress. Even `PRAGMA wal_checkpoint(PASSIVE)` attempts a checkpoint,
so OWL does not run it for telemetry.

OWL explicitly requests WAL for actions, statement tracking and webhooks;
other databases use their existing SQLite journal mode, which can persist from
earlier configuration. No journal modes are changed by telemetry. SQLAlchemy
databases include actions, EOB matching, analysis, analysis invalidation, OCR
quality, triage and alerts. Raw stores include document sources, statements,
webhooks, receipt intake, Monarch delivery, investigations and metadata
migration; auxiliary connections also access those files. Configurations can
change paths or share a file.

Operation duration includes execution and potentially lock waiting, not a
separate lock-wait measurement; successful waits do not increment busy errors.
Python's standard SQLite interface does not expose a passive per-operation busy
wait timer. A custom native busy handler/VFS would require separate investigation
of compatibility, overhead and retry behavior before it could provide finer
visibility. Correlate these metrics with Paperless duration, event-loop lag and
HTTP latency rather than treating a slow operation as proof of lock contention.
Transaction duration includes time spent in application code and SQLAlchemy
timing ends before the DBAPI commit completes. WAL size, checkpoint behavior,
and individual database identity are not measured. These signals can help
identify contention alongside Paperless waits and event-loop stalls, but cannot
alone establish that SQLite or WAL is the bottleneck.

### Networking

| Variable | Description | Default |
|----------|-------------|---------|
| `STATEMENT_TRACKER_PORT` | Host port mapping for the hub | `8071` |
| `DOC_HUB_IMAGE_TAG` | Docker image tag | `latest` |

## YAML Configuration

### Document Views Catalog

Set `DOCUMENT_VIEWS_CONFIG` to a deployment-managed YAML file. Start from
`config/document-views.example.yaml`, replace its synthetic Paperless IDs, and
mount the resulting untracked file into the OWL container. Set
`PAPERLESS_BROWSER_URL` to the origin users open in a browser; do not use an
internal Docker service URL such as `http://paperless:8000`. When configured,
each selected saved view includes an **Open in Paperless** link.

```yaml
groups:
  - id: daily-review
    label: Daily Review
    default_expanded: true
    views:
      - id: inbox
        label: Inbox
        provider: paperless
        source_id: 17

      - id: needs-review
        label: Needs Review
        provider: owl
        source_id: triage.pending
```

Paperless view names are presentation labels, not identifiers. The Documents
page uses Paperless entries for saved-view count metadata.
OWL-native entries remain supported by the catalog API but do not appear on the
Documents page. Open **Needs Review** from the main navigation to access the
pending queue and filter it to EOB, Groups, or Orphans. See
[Document Views and Metadata Quality](../design/active/document-views-and-metadata-quality.md)
for provider semantics, permissions, freshness, and extension rules.

### Statement Tracker Config

Located at the path specified by `STATEMENT_TRACKER_CONFIG`:

```yaml
source:
  paperless_url: http://paperless:8000
  api_token_env: PAPERLESS_API_TOKEN   # reads from this env var
  # Or specify token directly (not recommended):
  # api_token: abc123

runtime:
  database_path: /app/data/statements.db
  log_level: INFO

detection:
  min_documents: 3          # Minimum docs to recognize a provider
  confidence_threshold: 0.7 # Minimum confidence to include in results
  lookback_months: 24       # How far back to scan for patterns

grace_periods:
  monthly: 10      # Days past expected date before alerting
  quarterly: 15
  semi_annual: 20
  annual: 30

provider_hints:
  - correspondent: "State Farm"
    frequency: semi_annual
    expected_months: [1, 7]
    grace_period_days: 14
  - correspondent: "County Tax Office"
    frequency: annual
    expected_month: 11
```

### Analysis Rules Config

Used by the Action Queue's rule-based fallback classifier:

```yaml
# config/analysis_rules.yaml
rules:
  - match:
      correspondent_contains: "Electric"
      tags_include: ["bill"]
    action: PAY
    urgency: 6

  - match:
      document_type: "Invoice"
    action: PAY
    urgency: 7

  - match:
      tags_include: ["insurance", "policy"]
    action: REVIEW
    urgency: 2
```

## Admin API Endpoints

Runtime configuration can be adjusted without restarting the container.

### Schedules

```bash
# Get all schedules
curl http://service-005.example.invalid/api/admin/schedules

# Update action queue schedule
curl -X PUT http://service-005.example.invalid/api/admin/schedules/action_queue \
  -H "Content-Type: application/json" \
  -d '{"enabled": true, "cron": "0 6 * * *"}'

# Update statement discovery schedule
curl -X PUT http://service-005.example.invalid/api/admin/schedules/statement_discovery \
  -H "Content-Type: application/json" \
  -d '{"enabled": true, "cron": "0 3 * * 0"}'
```

### EOB Matching Weights

```bash
curl -X PUT http://service-005.example.invalid/api/admin/weights/eob \
  -H "Content-Type: application/json" \
  -d '{
    "date": 0.30,
    "provider": 0.25,
    "patient": 0.20,
    "amount": 0.15,
    "procedures": 0.10
  }'
```

:::warning
Weights must sum to 1.0. The API validates this and returns a 422 error if they don't.
:::

### Hub Settings

In OWL, open **Settings** and use the grouped navigation or **Find a setting**
search to jump to a configuration section. The navigation also works on smaller
screens; changing sections does not discard unsaved edits.

```bash
curl http://service-005.example.invalid/api/admin/settings
```

Returns current runtime settings including write mode, connected services, and module status.

## Docker Compose Profiles

The default `docker compose up` starts the hub with all modules enabled. Profiles allow selective deployment:

```yaml
# Full stack (default)
docker compose up -d

# Hub only (no separate workers)
docker compose up -d hub
```

### Volumes

| Volume | Purpose |
|--------|---------|
| `owl-data` | SQLite databases, extraction cache, processing history, saved retention policy |

### Networks

| Network | Purpose |
|---------|---------|
| `doc-intelligence` | Internal communication between hub services |

:::tip
For production, the hub runs behind Traefik with the hostname `service-005.example.invalid`. In development, access directly on port 8071.
:::

## Health Check

```bash
curl http://service-005.example.invalid/health
```

Returns overall system health and per-module status. Use this for Docker health checks and monitoring.

```json
{
  "status": "healthy",
  "version": "0.2.0",
  "modules": {
    "action_queue": "ok",
    "statements": "ok",
    "eob_matching": "ok",
    "alerts": "ok"
  }
}
```
