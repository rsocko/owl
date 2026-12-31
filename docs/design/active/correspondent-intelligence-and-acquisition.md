---
title: "Correspondent Intelligence and Acquisition"
sidebar_label: Correspondent Intelligence
sidebar_position: 6
---

# Correspondent Intelligence and Acquisition

*Status: Active design*

*Date: 2026-08-22*

> **UX and replacement note (2026-10-19):**
> [Document Sources, Expectations, and Coverage](./document-sources-expectations-and-coverage.md)
> is authoritative for workspace structure, source dispositions, route intent,
> external-signal presentation, and replacement of the prior Correspondent
> Review and statement-only monitoring surfaces. This document remains
> reference for acquisition strategy and Tyrion projections only where they do
> not conflict with series-owned schedule policy. Its separate Document
> Expectations model and related persistence, route, and identity contracts are
> superseded by the newer design.

## Decision

OWL will add an advisory correspondent-review layer around Paperless:

1. an OWL-local **Document Source profile**, anchored to a Paperless
   correspondent, records reviewed policy and observations;
2. each reviewed document series can own one optional schedule policy; the
   series name is canonical;
3. Paperless history and optional Tyrion signals produce suggestions, not policy;
4. users explicitly confirm series policy and apply proposed Paperless metadata changes;
5. Paperless remains the document archive and normal metadata editor;
6. Tyrion/Monarch remains authoritative for financial accounts and recurring obligations;
7. acquisition uses Paperless mail ingestion and direct email/API connectors first; and
8. credentialed browser automation is deferred, although feasibility and manual portal
   instructions may be recorded.

This design extends statement review without turning OWL into a second document manager,
financial ledger, credential vault, or generic browser-automation platform.

## Why this belongs in OWL

Paperless correspondents provide a name and document-content matching rules. Paperless
custom fields apply to documents, not correspondents. Native workflows can assign titles,
tags, document types, and other metadata, but Paperless does not model:

- whether a correspondent is expected to produce documents;
- several independent series from one correspondent;
- learned or user-confirmed cadence;
- a conditional requirement such as "at least one `DOG:<name>` tag";
- reconciliation with external account or recurring-payment inventories; or
- where an absent document should be obtained.

OWL already analyzes documents across time and supports statement-series review. The new
layer generalizes that evidence into a small, reviewable policy while continuing to launch
ordinary document browsing and editing in Paperless.

## Source boundaries

| System | Authority | Not authoritative for |
|---|---|---|
| Paperless | Documents, correspondent assignment, tags, document type, title, archive history | Expected-but-absent documents, financial accounts, acquisition credentials |
| OWL | Reviewed correspondent policy, document expectations, series mappings, findings, review history | Financial balances or transactions, original document storage |
| Tyrion/Monarch | Active account and recurring-obligation facts | Statement availability, invoices, receipts, Paperless identity |
| Mission Control | Optional authenticated relay for Tyrion-originated projections | Candidate generation or document policy |
| n8n/connectors | Acquisition execution and connector health | Whether a document is required |

An external signal may identify something worth reviewing. Only Paperless evidence or an
explicit user decision can establish a document expectation.

If Mission Control mediates the Tyrion projection, it is transport only. It preserves
Tyrion provenance and must not add independently inferred candidates.

## Domain model

### Document Source profile

A profile is keyed by Paperless deployment identity and correspondent ID, never by display
name. Renaming preserves identity. If a correspondent is deleted or merged in Paperless,
OWL flags the profile as orphaned and requires an explicit relink or retirement decision.

| Field | Purpose |
|---|---|
| `correspondent_id` | Stable Paperless identity within a deployment |
| `review_state` | Workflow state such as `needs_review` or `resolved`; not the durable source outcome |
| `disposition` | `expectations_configured`, `no_series_expected`, `historical_only`, `waiting_for_history`, or `ignored_retired` |
| `aliases` | User-confirmed names used for matching external signals |
| `notes` | User guidance that is not document metadata |
| `profile_defaults` | Optional title and metadata defaults inherited by expectations |
| `observed_summary` | Counts, types, title patterns, tag families, and candidate series |
| `last_analyzed_at` / `last_reviewed_at` | Freshness and review state |

Profiles remain OWL-local. OWL must not create synthetic Paperless tags or document custom
fields merely to serialize correspondent configuration.

`needs_review` is reopened by material evidence changes or an explicit waiting
date. It is not a durable disposition. Source-level `no_series_expected`
applies to the Paperless correspondent as a whole and is distinct from an
expectation-level `not_expected` decision for one specific candidate or signal.
`historical_only` records that past documents may form a series but no further
documents are expected from the correspondent. It needs no historical series to
be created, stops active monitoring without deleting documents or schedules, and
can be explicitly cleared when circumstances change.

### Document Expectation

Policy is scoped below the correspondent because a vet may send invoices and medical
records for several animals, while one bank may issue statements for several accounts.

| Field | Values or purpose |
|---|---|
| `expectation_id` | Stable OWL identity |
| `correspondent_id` | Parent profile |
| `kind` | `statement`, `invoice`, `bill`, `receipt`, `record`, `other` |
| `document_type_id` | Optional Paperless type |
| `series_discriminator` | Account, subject, policy, or other non-secret series distinction |
| `expectation_mode` | `recurring`, `periodic`, `one_off`, `irregular`, `not_expected` |
| `cadence` | Frequency and availability window, when applicable |
| `status` | `suggested`, `confirmed`, `dismissed`, `retired` |
| `evidence` | Source, reason codes, confidence, sample size, observed range |
| `title_convention` | Reviewable title template or pattern |
| `metadata_policy` | Required and forbidden metadata |
| `acquisition_source_id` | How and where the document is obtained |

Expectation mode and expectation status answer different questions:

| Choice | Meaning | Durable policy | Missing-document monitoring |
|---|---|---:|---:|
| `recurring` | A document is expected on a regular monthly cadence | Yes | Yes |
| `periodic` | A document is expected on a less frequent or calendar-specific cadence | Yes | Yes |
| `one_off` | One identified document is expected by a specific due window | Yes, until fulfilled or cancelled | Yes, for that occurrence only |
| `irregular` | This is a recognized document series, but absence is not meaningful | Yes | No |
| `not_expected` | OWL has an explicit negative policy that this source signal or candidate does not imply a document | Yes | No |
| `dismissed` status | Reject this generated suggestion as noise; do not create active policy | No | No |
| `retired` status | Preserve historical policy but stop using it | Historical only | No |

`dismissed` must not be presented as another expectation mode. It is a decision about one
suggestion and should suppress the same evidence fingerprint until materially new evidence
appears. `not_expected` is intentionally durable so an external recurring-obligation signal
does not repeatedly ask whether a document should exist. `irregular` remains useful for
classification, metadata validation, title policy, and acquisition guidance when documents
appear.

For the V1 Tyrion reconciliation, **documentless / not applicable** creates a confirmed
`not_expected` expectation bound to the candidate's opaque connector and series references.
Replaying unchanged generations keeps that association and does not prompt again. The user
must explicitly retire the negative policy before remapping the signal. Candidate deactivation
does not retire or delete it.

Deterministic evidence fingerprints for locally generated Paperless suggestions belong to the
separately tracked candidate-curation lifecycle, where merge/split/membership decisions can
define material evidence changes. Until that lifecycle lands, dismissed suggestion records
remain non-policy review history and must not be interpreted as durable `not_expected` policy.

A one-off expectation requires an occurrence identity, due window, and occurrence status.
`pending` and `overdue` occurrences remain eligible for deadline monitoring; `fulfilled` and
`cancelled` occurrences cannot recur or emit another missing-item alert.

### Importance and monitoring policy

Cadence alone is insufficient for documents such as tax forms, insurance renewals, legal
notices, or annual compliance records. A confirmed expectation may additionally define:

| Field | Purpose |
|---|---|
| `importance` | `routine`, `important`, or `critical`; affects prioritization, never inference |
| `monitoring_mode` | `none`, `presence`, or `deadline` |
| `calendar_rule` | Expected month, quarter, tax year, or explicit one-off due window |
| `availability_window` | Earliest/latest reasonable arrival relative to the covered period |
| `grace_period_days` | Delay before an absent document becomes missing |
| `escalation_policy` | Reminder and escalation timing appropriate to importance |
| `fulfillment_rule` | Which series, kind, period, and metadata satisfy the expectation |

The review UI must let the user edit these fields rather than requiring enough historical
documents to infer them. Suggested values remain advisory. For example, a user can define an
important annual tax form expected each February even when Paperless contains only one prior
year.

The persisted/API contract uses explicit, typed policy objects:

- `calendar_rule.rule_type` is `annual_month`, `quarter`, `tax_year`, or `one_off`;
- tax-year rules store both `expected_month` and a bounded `tax_year_offset`;
- one-off rules store `occurrence_id`, `due_start`, `due_end`, `occurrence_status`, and
  `fulfilled_at` when fulfilled;
- `availability_window` stores bounded earliest/latest day offsets;
- `escalation_policy` stores pre-due reminder offsets plus optional bounded overdue repeats;
- `fulfillment_rule` records the required series, kind, calendar-period, document type, and
  tags.

Only an active profile's confirmed expectation with `monitoring_mode` other than `none` is
eligible for missing-document analysis. Recurring and periodic expectations additionally need
cadence. One-off expectations additionally need deadline monitoring and a pending or overdue
occurrence. Importance is deliberately absent from this eligibility decision.

Schema version 12 adds these policy fields without inventing calendar data. Existing rows
migrate to `routine` importance and empty calendar, availability, escalation, and fulfillment
policy. Previously alertable confirmed recurring or periodic rows migrate to `presence`
monitoring; every other existing row migrates to `none`.

### Metadata Policy

The first version supports only rules that are easy to explain and preview:

- `all_of`: every listed tag is required;
- `any_of`: at least one listed tag is required;
- `none_of`: listed tags are forbidden;
- optional required document type; and
- optional title convention.

For West St. Vet, an invoice expectation could require `any_of` the configured
`DOG:<name>` tags. Paperless nested tags may provide a `DOG` parent for roll-up, but the
parent alone does not satisfy the child requirement.

Rules produce findings and exact proposed patches. They do not continuously enforce or
silently repair metadata.

### Title Convention

Title policy is defined per **correspondent + expectation/series**, not merely per
correspondent. This allows one bank to use different formats for checking and credit-card
statements and one vet to distinguish invoices from animal records.

A convention contains:

- a user-confirmed template;
- a small allowlist of fields;
- the date or period basis;
- an example rendered from a real or synthetic document; and
- evidence showing how closely existing titles follow the suggestion.

The initial field allowlist is:

| Field | Meaning |
|---|---|
| `{correspondent}` | Current Paperless correspondent name |
| `{series}` | Confirmed non-secret series label, such as `Checking 1234` |
| `{kind}` | User-facing document kind, such as `Statement` or `Invoice` |
| `{period}` | Covered period, such as `2026-07` or `2026 Q2` |
| `{document_date}` | Issued/document date in ISO format |
| `{subject}` | Confirmed subject label, such as a pet name |

Examples:

```text
Chase - Checking 1234 - Statement - 2026-07
Chase - Credit Card 9876 - Statement - 2026-07
West St. Vet - Quinn - Invoice - 2026-08-15
West St. Vet - Avery - Vaccination Record - 2026-08-15
```

The user may choose a shorter template if the correspondent is redundant in Paperless's UI,
for example `{series} - {kind} - {period}`. OWL does not impose one global convention.

OWL infers a suggestion by comparing normalized historical titles and identifying which
stable tokens and date/period tokens vary by document. A suggestion must show coverage,
exceptions, and at least three representative before/after examples. It is never accepted
solely because an LLM proposed it.

Rendering is deterministic. Required fields that are unavailable produce a review finding;
OWL does not silently remove a segment and create an ambiguous title. Rendered titles must
fit Paperless's 128-character title limit. The preview shows the exact old and new titles,
and only selected documents are patched.

Paperless workflows may apply a confirmed convention to future documents when their trigger
can identify the expectation unambiguously. Otherwise OWL continues to suggest corrections
after ingestion. `PAPERLESS_FILENAME_FORMAT` remains a separate archive-file concern and
must not be changed merely to enforce document titles.

### Acquisition

The current series schedule stores the acquisition channel, delivery mode, optional
portal URL and retrieval instructions directly on the series. Legacy shared sources
are copied into each referencing series, while existing series-specific guidance is
preserved. These settings record manual guidance; they do not enable retrieval.

The following describes the earlier shared-source concept and potential future
connector metadata, not a commitment to an automation model:

| Field | Values or purpose |
|---|---|
| `channel` | `paperless_mail`, `email_manual`, `direct_api`, `portal_manual`, `snail_mail`, `linked_storage`, `unknown` |
| `delivery_mode` | `push`, `pull`, or `physical` |
| `instructions` | Safe user-facing retrieval guidance |
| `portal_url` | Optional provider landing page without sensitive query data |
| `automation_state` | `not_applicable`, `candidate`, `available`, `configured`, `blocked` |
| `connector_type` / `connector_ref` | Non-secret external connector reference |
| `availability_delay` | Typical delay after the covered period |
| `last_success_at` | Acquisition health evidence |
| `browser_feasibility` | `not_assessed`, `likely`, `mfa_or_captcha`, `unsupported` |

OWL never stores passwords, tokens, cookies, MFA seeds, or credential-bearing URLs.
Connectors refer to an external secret store or n8n credential ID.

## Inference rules

### From Paperless

OWL may suggest:

- recurring, periodic, or irregular behavior from document dates;
- separate series from existing curated membership, document type, stable tag families,
  stored masked account identifiers, account hints, subject tags, normalized title similarity,
  and user corrections;
- dominant title conventions;
- common and missing tag families;
- document-type consistency; and
- probable acquisition channel from ingestion source or configured mail rule.

Each suggestion retains its basis and confidence. Too little or contradictory evidence
remains unknown rather than being forced into a category.

Normalized title must not be the primary candidate identity. Candidate generation uses a
weighted evidence model and exposes the contribution of each signal. Exact-title grouping is
only a fallback signal. Unique or low-support titles remain ungrouped unless another stable
signal supports them.

Users can curate candidates before confirming policy:

- create a named series from selected documents;
- add or remove documents from a candidate;
- merge candidates that represent the same series;
- split a mixed candidate;
- mark documents as unrelated/noise; and
- define an expectation directly when history is incomplete.

These operations reuse statement-series correction history where applicable. Non-statement
expectations receive equivalent reviewed membership rather than relying indefinitely on title
heuristics. Reanalysis preserves user-confirmed membership and never silently recreates a
dismissed evidence fingerprint.

### Analysis lifecycle

Correspondent analysis is deterministic and local after Paperless metadata and documents are
retrieved; it does not require Azure AI or an LLM. The potentially expensive operation is
bounded Paperless retrieval, especially for bulk analysis.

After correspondent synchronization, OWL should queue analysis for new or stale active
profiles and persist a versioned analysis snapshot. Selecting a profile displays the latest
snapshot immediately. The user-facing action is **Reanalyze**, with its reason and snapshot
age visible, rather than a required first-run **Analyze** gate. Manual reanalysis remains
available after Paperless history or grouping corrections change.

Normal analysis reads existing masked `Account Identifier` document metadata. A user may
request OCR extraction for documents where that value is absent; this extraction is scoped to
the selected correspondent and remains non-persistent unless the user separately confirms a
Paperless writeback. Candidate groups aggregate document-level identifiers, while the parent
correspondent never receives a single account identifier.

### From Tyrion

Tyrion can seed two candidate kinds:

- one `account_statement_candidate` per active, non-cash account; and
- one `recurring_document_candidate` per active recurring obligation.

Accounts use an opaque, consumer-scoped source reference. Two accounts at the same
institution remain two candidates even if their display names are similar. A recurring
obligation uses its stable recurring reference rather than merchant text.

These candidates do **not** prove:

- that a statement, invoice, bill, or receipt exists;
- its cadence or availability date;
- electronic delivery enrollment;
- a Paperless correspondent mapping; or
- that an absent document is missing.

A recurring expense may be documentless, and recurring income is not a bill. A transaction
may help reconcile an existing invoice or receipt but must not create an expected receipt.

Reconciliation begins in a separate deployment-wide **External signals**
queue. Each Tyrion signal appears once. The user may assign it to zero or one
existing Paperless-anchored Document Source, then relate zero or more document
expectations owned by that source. One mortgage account can therefore relate
to a monthly statement expectation and a separate annual tax-form expectation
without duplicating either the Tyrion account or the Paperless correspondent.
A source relationship provides context and never creates an expectation
automatically.

```mermaid
flowchart TD
    T[Tyrion account or obligation signal] --> C{Existing Document Source match?}
    C -->|Yes| M[Link source context]
    C -->|No document relationship| N[Record durable scoped not-expected result]
    C -->|Unclear| U[Leave unresolved or defer]
    M --> E{Related expectation?}
    E -->|None| S[Keep source link only]
    E -->|One| O[Link one expectation]
    E -->|Several| X[Link monthly, annual, or other expectations]
```

When Tyrion supplies `accountLastFour`, OWL may compare that suffix with an existing masked
Paperless `Account Identifier` or statement-series identifier. A suffix match is an advisory
ranking hint only; it never creates a mapping automatically. OWL reads already stored Paperless
custom-field values first. If those values are absent, the user may run correspondent-scoped OCR
extraction. OCR-derived identifiers remain analysis-only unless the user separately confirms a
Paperless metadata writeback. Full account numbers are neither required nor accepted by the V1
Tyrion projection.

## Tyrion integration contract

Introduce a private, pull-only, versioned `DocumentExpectationSignalsV1` projection
mediated by Tyrion or Mission Control:

```json
{
  "contractVersion": "1",
  "connectorRef": "opaque-connector",
  "sourceGeneration": "opaque-generation",
  "sourceAsOf": "2026-08-22T20:00:00Z",
  "completeness": "complete",
  "signals": [
    {
      "seriesRef": "consumer-scoped-opaque-ref",
      "kind": "accountStatementCandidate",
      "active": true,
      "displayHint": "Credit account ending 1234",
      "cadence": null,
      "nextExpectedDate": null,
      "confidence": 0.6,
      "basis": ["active_non_cash_account"]
    }
  ]
}
```

The projection excludes balances, transaction lists, notes, credentials, ownership, URLs,
document content, and raw account identifiers. OWL polls by generation and replaces each
bounded snapshot idempotently. Deactivating a source candidate does not delete a confirmed
OWL expectation; it creates a review finding.

The V1 payload is advisory evidence only. Account and recurring signals never establish
document existence, cadence, importance, monitoring mode, or deadline. Recurring income is not
a bill. Importance and calendar policy can be added to confirmed expectations without changing
this finalized signal contract. Tyrion's fixed `0.60` confidence is source
classification confidence only, and `cadence` / `nextExpectedDate` remain required `null`.

An unseen generation older than the connector's current `sourceAsOf` is recorded as processed
but cannot overwrite newer candidate state. Two active account signals remain distinct even
when they share an institution; OWL rejects mapping both to one expectation and leaves the
second mapping in review. One account signal may link several expectations, but every linked
expectation must belong to that signal's selected correspondent.

The Tyrion V1 pull endpoints use Tyrion's authenticated connector gateway:

```text
GET /api/connector/v1/document-expectation-signals
GET /api/connector/v1/document-expectation-signals/{sourceGeneration}
```

OWL normally configures the source from **Settings → Tyrion insights connection**. The saved
token remains server-side in OWL's local application database and is never returned to the
browser. Tyrion authenticates the request with the same bearer-token pattern as its other
server-to-server connector routes and resolves the connector from that authentication. YAML and
environment configuration under `external_signals` remains an advanced
deployment alternative. In **Settings → Tyrion insights connection**, the user
selects **Sync document signals**. OWL requests the latest projection and stores its opaque source generation
internally. The generation-addressed endpoint remains available for replay and diagnostics, but
the implementation detail is not exposed in the UI. OWL accepts at most 6,000 signals per
response. A repeated generation is a no-op.
Omitted candidates are deactivated only for a `complete` projection; `partial` omissions leave
the previous snapshot
active. Explicit `active: false` is retained as a review finding. OWL exposes only a derived
candidate ID to the browser and never uses `displayHint` as an identity or match key.

## Relationship to existing statement models

This is a generalized policy layer that reuses reviewed statement-series
membership while replacing the statement-only overview and monitoring model:

- `ProviderCandidate` remains discovery evidence and is not durable policy.
- `StatementSeries` and its split/merge/reassign history remain the document grouping model.
- A statement `DocumentExpectation` binds to one `StatementSeries` and adds confirmed
  expectation, title, metadata, acquisition, and external-signal policy.
- `series_discriminator` reuses the confirmed series name/account hint rather than introducing
  a second grouping mechanism.
- Existing provider overrides may migrate into the bound expectation where an
  unambiguous series exists. Because the prior workspace was not fully
  operational, a clean policy-data reset is also acceptable; ambiguous or
  partial rows must never be copied as trusted policy.

The current display-name-derived `provider_key` remains a compatibility identifier only.
New webhook and dedup state should use `expectation_id` plus expected period. During migration,
`statement-found` may accept either identity, resolve a legacy `provider_key` to exactly one
expectation, and reject ambiguous resolution. Existing statement-series history is preserved.

## Review workflow

1. **Triage sources:** use Needs review for new or materially changed sources
   and All correspondents for the complete Paperless directory.
2. **Inspect:** show representative Paperless documents, observed title/tag/type patterns,
   candidate series, cadence evidence, and known acquisition sources.
3. **Dispose:** record expectations configured, no series expected, waiting for
   more history, or ignored/retired.
4. **Reconcile signals:** from the separate External signals mode, select a
   Tyrion signal once, assign zero or one existing Document Source, link zero or
   more expectations under that source, leave it unresolved, or mark it
   documentless/not applicable.
5. **Configure:** confirm expectation mode, cadence, title convention, metadata policy, and
   acquisition source.
6. **Preview:** identify existing violations and display exact title/tag/type changes,
   including representative title renders and missing template fields.
7. **Apply:** explicitly selected changes are patched through the shared Paperless client.
8. **Monitor:** only confirmed expectations with an applicable monitoring
   policy feed Document Coverage.

The workspace supports large inventories without making the browser document list the unit of
work:

- independently scrollable inventory and detail panes with sticky headers;
- search within the selected mode and a compact filter popover for review
  reason, source disposition, evidence, and system relationship;
- collapsed candidate summaries with expand-on-review detail;
- candidate pagination or virtualization;
- unresolved-candidate counts, next-unreviewed navigation, and progress;
- explicit distinction between profile actions, suggestion decisions, expectation modes, and
  expectation lifecycle actions; and
- localized loading indicators that preserve the inventory, profile context, and prior
  analysis while refresh or reanalysis is in progress.

Completing source review must either resolve current source-level evidence or
offer an explicit acknowledgement that unresolved suggestions remain. Source
`no_series_expected`, source `ignored_retired`, suggestion `dismiss`,
expectation `not_expected`, and expectation `retire` must never be presented as
interchangeable choices.

The general document list opens in Paperless. OWL owns the profile and policy review because
the workflow depends on cross-document and cross-system evidence.

### Policy preview contract

`POST /api/series/{series_id}/schedule/policy-preview` evaluates the confirmed schedule
policy owned by that series. It reads current Paperless metadata and returns deterministic
findings; it does not update Paperless or persist evaluation state.

Each finding contains a stable `preview_id` and an apply-ready `operation`:

- `operation.document_id` identifies the exact Paperless document;
- `operation.expected` is the full title, ordered tag IDs/names, and document type observed
  during evaluation for optimistic concurrency checks;
- `operation.patch` contains only changed Paperless fields (`title`, `tags`, `document_type`);
- `proposed` is the complete post-patch display snapshot; and
- `unresolved_violations` identifies findings that require a user decision and therefore are
  deliberately absent from the patch.

Required `all_of` tags are added and `none_of` tags are removed while unrelated tags are
preserved. An unsatisfied multi-value `any_of` rule is reported but never resolved by guessing
a child tag. Title templates likewise produce no title patch when a required field is missing
or the deterministic render exceeds 128 characters. Issue #71 can submit the returned
`operation` without re-evaluating policy; it must reject the operation if current metadata no
longer matches `expected`.

### Policy apply and undo contract

`POST /api/series/{series_id}/schedule/policy-apply` accepts a reason and one or more
user-selected `{preview_id, operation}` pairs from the preview response. OWL verifies the
deployment-authenticated stable operation identifier, series policy, and complete current Paperless metadata before
passing the sparse patch unchanged to the shared Paperless client. Results are returned per
document, so one stale, invalid, or failed operation does not hide sibling outcomes.

Each successful patch creates a bounded `paperless_policy_correction` event with actor,
series policy, reason, Paperless document ID, redacted old/new display values, integrity digests,
and only the tag/type identifiers required for conflict-aware undo. Exact title values are not
persisted in the audit record. `POST
/api/series/{series_id}/schedule/policy-corrections/{event_id}/undo` therefore requires the
original preview operation, verifies it against the audit digests, and restores only the fields
and tag deltas changed by that operation. It rejects later edits to policy-managed values while
preserving unrelated tags added after apply. Neither endpoint schedules or silently enforces
future corrections.

Schedule policy is stored on its owning document series. Policy previews use that series'
reviewed membership rather than reclassifying documents by their current title or document type,
so a policy cannot propose changes for a sibling series. Legacy expectation records migrate
their policy and document membership into series-owned schedules; there is no independent
expectation record.

## Acquisition strategy

Use the least brittle channel available:

1. **Paperless mail rules:** preferred for emailed attachments and supported push delivery.
2. **Direct email/API connector:** a narrow provider connector orchestrated by n8n, with
   credentials held outside OWL.
3. **Linked storage or consume folder:** useful when another trusted system already downloads
   the file.
4. **Manual portal:** provide a safe portal link and retrieval instructions.
5. **Snail mail:** track expected physical delivery and manual scan/import.

A successful connector uploads through the Paperless API, lets Paperless perform normal OCR
and workflow assignment, and then calls OWL's existing `statement-found` endpoint with the
Paperless document ID. Acquisition must be idempotent and duplicate-safe before reporting
success.

Browser-local tools demonstrate that user-assisted MFA-compatible collection is possible,
but provider-specific browser flows are brittle. This phase records feasibility only.
Do not build a generic Playwright/Puppeteer framework until direct email/API work proves a
shared connector contract and at least two real providers require browser automation.

## Rollout

### Phase 1: Read-only review

- Add correspondent inventory and detail analysis.
- Generate title-template, tag, document-type, cadence, and acquisition suggestions.
- Show title-template coverage, exceptions, and representative rendered examples.
- Confirm profiles and expectations.
- Show findings and Paperless deep links; perform no writes.

### Phase 1b: Review quality and scale

- Persist analysis snapshots and analyze new/stale profiles without a mandatory first-click.
- Add user-defined, merge, split, add/remove, and noise decisions for candidate membership.
- Replace title-primary grouping with explainable multi-signal candidate generation.
- Add importance, calendar, one-off occurrence, fulfillment, and escalation policy. (Complete)
- Make the large review workspace searchable, independently scrollable, collapsible, and
  progress-oriented.

### Phase 2: Explicit correction

- Preview title, tag, and document-type patches.
- Apply only user-selected changes.
- Reuse existing metadata-correction audit and undo conventions.

### Phase 3: Tyrion reconciliation

- Add the versioned candidate-signal projection.
- Reconcile account and recurring candidates from one account-first inbox.
- Map each signal to zero or one Paperless correspondent and zero or more document expectations.
- Use masked account-identifier suffixes as advisory matching evidence.
- Support multiple document series per account, such as monthly statements and annual tax forms.
- Keep ambiguous mappings in review.

### Phase 4: Acquisition

- Configure Paperless mail rules and direct email/API connectors.
- Orchestrate with n8n and reuse `statement-found`.
- Track acquisition health and last success.
- Retain manual portal retrieval as the fallback.

## Non-goals

- Extending Paperless correspondent records with unsupported metadata.
- Automatic enforcement or unreviewed metadata writes.
- Treating every account or recurring transaction as a required document.
- Expecting a receipt for every transaction.
- Copying balances or raw transactions into OWL.
- Storing acquisition credentials in OWL.
- Building a generic browser scraper, graph database, or new workflow engine.
- Replacing Paperless document lists, metadata editing, mail ingestion, workflows, or matching.

## Implementation validation

- One correspondent can own multiple independent expectations and acquisition sources.
- A one-off correspondent can be marked `no_series_expected` without creating
  an expectation and remains resolved until material evidence changes.
- A Tyrion relationship to a source does not create or select an expectation.
- An `any_of` animal-tag rule distinguishes a valid child tag from a parent-only assignment.
- Suggested and irregular expectations cannot emit missing-document alerts.
- Two accounts at one institution remain separate candidate series.
- A recurring transaction alone cannot create an invoice or receipt requirement.
- Source deactivation does not silently delete confirmed policy.
- A Paperless patch preview exactly matches the applied operation and audit record.
- Each confirmed title template renders deterministically for its expectation and rejects
  documents missing required fields.
- Legacy provider overrides and webhook keys resolve to at most one expectation.
- Acquisition retries cannot create duplicate Paperless documents or false success callbacks.
- APIs, logs, and profiles contain no connector credentials or sensitive URLs.

## Legacy initial persistence contract

The first implementation stored this policy in statement-tracker schema version
4. This section records that historical contract; it is not a requirement to
preserve the prior data shape during the Document Sources and Coverage
replacement. A clean local policy-data reset is acceptable, while stable
Paperless identity and newly reviewed decisions remain required.

- profile rows use a composite key of a non-reversible Paperless deployment fingerprint and
  numeric correspondent ID; the fingerprint is deployment scope and is not returned by APIs;
- correspondent synchronization updates names for stable IDs, marks absent IDs orphaned, and
  creates a separate unreviewed profile for a new ID even when its display name matches;
- orphan relinking is explicit and carries expectations to the selected current correspondent;
- statement expectations reference the existing `statement_series.id`; series merge operations
  rebind a sole expectation or retire a duplicate policy while retaining its review event;
- legacy provider overrides remain intact and receive a recorded `migrated`, `review_required`,
  or `unmigrated` outcome; only an exactly-one-series result receives a compatibility key; and
- `statement-found` accepts an expectation ID or an unambiguous legacy key, while unmapped keys
  remain backward-compatible and ambiguous keys fail closed for explicit review.

Acquisition sources accept only credential-free portal landing pages without query strings or
fragments. Evidence APIs expose bounded reason codes and aggregate counts, never raw documents,
OCR text, account identifiers, or external-system payloads.
