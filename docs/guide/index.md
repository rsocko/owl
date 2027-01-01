---
title: OWL Document IQ
sidebar_label: User Guide
sidebar_position: 1
---

# OWL Document IQ — Organize. Watch. Learn.

OWL is a document intelligence application that turns your [Paperless-ngx](https://docs.paperless-ngx.com/) archive into an actionable system. It provides a built-in dashboard for triage, tracking, and matching workflows, and also feeds alerts into [Mission Control](https://service-004.example.invalid) for cross-service visibility. It classifies incoming documents, detects missing recurring statements, matches medical EOBs to bills, and surfaces alerts.

## Search OWL

Open Search OWL in the navigation (or press Ctrl+K / ⌘K) to search with at least two characters. Suggestions are grouped by documents, correspondents, reviewed series, and actions; the type buttons filter the suggestions. Use the arrow keys and Enter to open a suggestion, or Escape to close search. Submit without selecting a suggestion to open results for the current search and type; each “View all” link opens matching results of that type. Each category has independent pagination and can be retried if its source is unavailable.

Document matching uses Paperless search. Correspondents come from OWL's source catalog, series match their name or discriminator, and actions use the Action Queue's searchable fields. Counts are returned or calculated for each category's current search; they are snapshots and may change as underlying data changes. The Action Queue excludes legacy file/archive action types. Results reflect the underlying services and may change between pages.

Use **Browse → Documents** to open all documents. Hover over Documents or use its shortcut button to open pinned Paperless views; on mobile, use the button to expand them. Series, Document groups, and Correspondents are separate entries under Browse.

## PDF previews

Previews use your browser's PDF viewer by default. Choose **Use OWL viewer** on
a preview for OWL's own viewer, with page navigation, zoom, rotation, find,
download and print (opens in a new tab). Use the toolbar's **Fit width** and
**Fit page** buttons to switch views quickly. Zoom by pinching on a trackpad or
touch screen, holding Ctrl (or ⌘) while scrolling, or double-tapping a touch
screen. Ctrl/⌘ with F, +, − or 0 works while the viewer has focus, which you can
give it by clicking the page. Use the **Hand tool** button or press **H** while
the viewer has focus to toggle between dragging the document and selecting text.
Set the default for all devices under
**Admin → PDF viewer**; switching on a preview affects only that view. If the OWL
viewer cannot open a file, OWL says so and shows the browser viewer.

## Document groups

Use **Browse → Document groups** to create a Paperless tag as a group or explicitly
register an existing tag. An optional parent organizes tags but does not make its
children groups automatically. Group detail includes documents tagged directly or
with descendant tags, including documents from other correspondents. Select documents
across searches to add them; removing a direct tag does not remove child tags.
Groups are independent of series and direct document relationships.

Closing a group hides it from default OWL group lists; documents and Paperless tags
remain unchanged. Reopen it from the group list after selecting **Show closed**.
Adding documents from the group page warns when the group is closed and does not
reopen it. Other Paperless tag-editing workflows, including external changes, may
still apply the tag without that warning. Disabling Paperless tag matching is a
separate confirmed action and does not stop other workflows from applying the tag.

## Core Capabilities

| Module | What It Does |
|--------|-------------|
| [Inbox Review](./intake-review-guide.md) | Review Paperless metadata, actions, and OCR together before filing |
| [Action Queue](./action-queue-guide.md) | Inbox-zero workflow — classifies documents and recommends next actions |
| [Statement Tracking](./statement-tracking-guide.md) | Detects missing recurring statements (bank, utilities, insurance) |
| [EOB Matching](./eob-matching-guide.md) | Matches insurance Explanations of Benefit to medical bills |
| [Alerts](./alerts-guide.md) | Unified alert inbox across all modules |
| [Mission Control Integration](./mission-control-integration.md) | Bidirectional Action Queue reconciliation and source corrections |
| OCR Quality | Scores and remediates poor OCR (planned) |

## Architecture

```mermaid
graph LR
    subgraph Sources
        paperless["Paperless-ngx<br/>Document Archive"]
    end

    subgraph OWL["OWL API (service-005.example.invalid)"]
        api["FastAPI Server"]
        aq["Action Queue"]
        st["Statement Tracker"]
        eob["EOB Matcher"]
        alerts["Alert Engine"]
    end

    subgraph Consumers
        mc["Mission Control<br/>(service-004.example.invalid)"]
    end

    subgraph AI
        llm["LLM via Bifrost<br/>(GPT-4o-mini)"]
    end

    paperless -->|REST API| api
    api --> aq
    api --> st
    api --> eob
    aq --> alerts
    st --> alerts
    eob --> alerts
    aq -->|classification| llm
    eob -->|extraction| llm
    api -->|JSON API| mc
```

## Quick Start

### Prerequisites

- Docker & Docker Compose
- A running Paperless-ngx instance with API access
- Paperless-ngx 3.0 or later for Imports and Paperless task attention (API v10)
- LLM access (Bifrost gateway or direct OpenAI-compatible endpoint)

### Environment Variables

```bash
# Required
PAPERLESS_URL=http://paperless:8000
PAPERLESS_API_TOKEN=your-paperless-token

# LLM (via Bifrost or direct)
LLM_BASE_URL=https://service-001.example.invalid/openai/v1
LLM_API_KEY=bifrost
LLM_MODEL=azure/gpt-4o-mini

# Optional
WRITE_TO_PAPERLESS=true        # Allow OWL to write tags/fields back
LOG_FORMAT=json                 # Structured logging for production
```

### Docker Compose

```bash
cd owl
docker compose up -d --build
```

The hub starts on port **8071** by default. Verify it's running:

```bash
curl http://localhost:8071/health
```

:::tip
OWL is designed as a headless API. For the full user experience, access it through Mission Control's Document Intelligence panel at `service-004.example.invalid`.
:::

## API Base URL

All endpoints are served under `http://service-005.example.invalid` (or `localhost:8071` in development).

| Prefix | Module |
|--------|--------|
| `/api/intake/*` | Inbox Review |
| `/api/queue/*` | Action Queue |
| `/api/statements/*` | Statement Tracking |
| `/api/eob/*` | EOB Matching |
| `/api/insights/alerts/*` | Unified Alerts |
| `/api/admin/*` | Admin & Configuration |

## What's Next

- **New to OWL?** Start with the [Action Queue Guide](./action-queue-guide.md) — it's the most impactful module for daily use.
- **Tracking bills?** See [Statement Tracking](./statement-tracking-guide.md) for missing statement detection.
- **Medical documents?** The [EOB Matching Guide](./eob-matching-guide.md) covers insurance/bill reconciliation.
- **Configuration?** See the [Configuration Reference](./configuration.md) for all environment variables and YAML options.
