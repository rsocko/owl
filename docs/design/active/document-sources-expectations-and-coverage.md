---
title: "Document Sources, Expectations, and Coverage"
sidebar_label: Sources and Coverage
sidebar_position: 7
status: active
created: 2026-10-19
category: design
related:
  - "[Use Cases and Journeys](./use-case-catalog-and-user-journeys.md)"
  - "[Correspondent Intelligence and Acquisition](./correspondent-intelligence-and-acquisition.md)"
  - "[Document Relationships](./document-relationships.md)"
  - "[Persisted Mockups](../../mockups/index.html)"
---

# Document Sources, Expectations, and Coverage

## Current prototype direction

The approved [revised series detail mockup](../../../mockups/sources-expectations/series-detail-revised.html)
illustrates timeline selection, document review actions, and period review with
synthetic data.

The [Series and coverage timeline mockup](../../../mockups/sources-expectations/series-coverage-direction.html)
explores a global series inventory, a timeline within each series, and source
and coverage work alongside the existing document review queue. Its data is
synthetic. The `/series` inventory and series timeline use series-owned
schedules and coverage. `/needs-review` combines document triage
with derived correspondent, schedule and coverage reviews; each derived item
opens its existing workflow rather than creating a second triage task. Coverage
reviews there are limited to the last 12 months. The earlier
`/needs-review/series` route redirects to the unified queue. Timeline filters hide periods
without changing their decisions, and period links open the existing review
drawer.

Correspondent and series inventories render as soon as sources and series are
available. Coverage loads independently and remains explicitly pending until
evaluation and Paperless confirmation-evidence rechecks finish; pending coverage
must not imply that nothing needs attention. Document dates, acquisition details,
and obligation statuses load independently of coverage, without restarting when
coverage arrives. Concurrent inventory and coverage reads share in-flight requests,
but completed responses are not cached; explicit retries and post-edit refreshes
request fresh data. Blocking source/series reads and coverage evaluation run in
the API worker pool so they do not hold up unrelated async requests.

Member-period reviews in the series inventory, series detail and global queue
require the assignment-history APIs from the in-progress schedule cutover.
They distinguish stored associations needing renewed evidence review from
suggestions and membership hints, and report unavailable history rather than
calling a member unassigned. Occurrence-linked decisions already shown as
coverage reviews are not repeated as member-review tasks.

The connected mockups now present **one series** with documents and optional
series settings: schedule, alerts, recognition and where to obtain documents.
A series can start empty, and a one-time expected document uses the same
setup. Membership and matching a document to a period remain separate
decisions. Users do not create or edit a separate expectation.

The source implementation stores optional schedule policy inline on the series
record. There is no separate schedule/expectation record or independent schedule
name; the series name is canonical. A series may have no schedule, but cannot
have multiple schedules. The older decision and technical model below describe
the earlier separate expectation model and must not be read as the current
user-facing design.

**Breaking migration:** Existing statement expectations migrate into series-owned
schedule policy. The migration reuses a matching canonical series when it has no
schedule; otherwise it creates a series that preserves the legacy policy and
document membership. Legacy identifiers are retained only where required to
migrate existing relationships; they do not resolve through public routes and
are not persisted schedule records. Back up the SQLite database consistently
before upgrading. Existing signal-to-schedule links migrate to links to the
corresponding series.

Standalone statement expectation endpoints and legacy schedule/series URLs are
removed; they are not redirected or served as compatibility endpoints. Create
or update a series schedule with `POST` or `PATCH
/api/series/{series_id}/schedule`; eligibility and policy preview/apply are
under the same series-scoped path. Coverage responses identify the owning
`series_id` and series name. Occurrence details return `series`, whose optional
`schedule` contains the policy. Correspondent decision preconditions use
`schedules: [{series_id, updated_at}]`, with the revision from
`series.schedule_updated_at`.

`GET /api/series/assignments` returns every series with its all-history assignment
records, including empty series and historical nonmembers. The per-series
`GET /api/series/{series_id}/assignments` returns the same records for one series.
Confirmed associations, unverified candidates, legacy hints, and pending proposals
remain distinct; a confirmed association may still require policy review.
Pending proposals include their occurrence ID. Confirmed and candidate records
include an occurrence ID only when that period has a persisted occurrence.

A missing period becomes skipped only through an explicit, reversible user
decision. A skipped period remains visible, is not counted as received, and
does not raise a missing-document warning.

Membership correction previews affected period matches. Unaffected matches
remain intact, and the user resolves affected matches rather than having them
silently moved or deleted.

Existing shared period matches remain valid for the schedules they currently
fulfill. Future matches require confirmation for each schedule; adding a
schedule does not inherit a prior match. Recognition conflicts require review
and an explicit override. When required metadata cannot be verified, a
proposal remains an attention item rather than being presented as fulfilled
or missing. An operator may explicitly confirm the match as received; show it
as confirmed by the operator, not automatically verified. Record the evidence
shown and allow covered dates to be entered or corrected without requiring
them. Later contradictory evidence flags the confirmation for review without
silently removing it.

Covered dates from structured metadata, local OCR and AI are suggestions, not
automatic membership or period decisions. Offer start-date, end-date and
ask-me cycle conventions per schedule, with individual corrections. Reuse
the app's trusted AI configuration and existing document analysis where
possible, without introducing another consent prompt for this extraction.
Background processing targets new documents by default; historical analysis
is explicitly requested with a selected set or filters. If series identity is
unclear, show ranked candidates for review rather than choosing an account.

Confirmed series membership may be projected to Paperless as a single
configurable membership tag. Future changes can be synchronized, while
existing documents require a separately requested previewed backfill.
Disagreements require review; OWL remains the source of truth. Do not write
cadence tags, series names or covered dates as part of this projection.

Analysis should offer an optional LLM-assisted mode alongside evidence-based
matching and user input. LLM output is advisory and requires review; it must
not automatically establish membership, account identity or period matches.

The directory shows older correspondents by default, after more recent ones
within each group. Correspondents explicitly marked no series expected or
historical only are hidden by default but remain discoverable by filter. Correspondent review
supports a note, revisit date, impact review and manual reopening. The Tyrion
relationships view illustrates account and obligation review, source-only or
multiple series links, deferral and no-relationship decisions.
Waiting for more history leaves existing monitored schedules active; an explicit
no-series-expected or historical-only decision stops their monitoring after impact confirmation.

The legacy All attention example defaults to actionable items; its Show filter also exposes the
illustrative coverage states, including matched, late, upcoming, unmonitored
and cancelled. Correspondent, kind and importance filters combine with Show.
Recovery shows where to obtain the document. Membership
correction has a contextual before/after preview; applying that new flow is
not implemented in the mockup. Candidate dismissal and a reversible
document-level not-recurring decision have different scopes. Wizard choices
last only while the workflow is open, including Back and retry.

## Decision

OWL will replace the current Correspondent Review and statement-only monitoring
experience with three connected concepts:

1. **Document Sources** reviews Paperless correspondents and records whether
   recurring document policy is relevant.
2. **Document Expectations** defines what should arrive, how it is recognized,
   and when absence matters.
3. **Document Coverage** monitors expected occurrences across statements,
   invoices, tax documents, renewals, records, and other recurring evidence.

Statement Series Detail remains the focused editor for document membership,
split, merge, and reassignment. It does not own expectation policy.

The approved interaction references are:

- [Document Sources](../../mockups/sources-expectations/index.html)
- [Expectation Setup](../../mockups/sources-expectations/expectation-setup.html)
- [Document Coverage](../../mockups/sources-expectations/document-coverage.html)

### Proposed simplified setup (not approved for production replacement)

The [guided expectation prototype](../../../mockups/sources-expectations/guided-series.html)
explores Describe, Review matches, and Confirm, with optional advanced policy
controls. Its separate **Feature map / change rationale** inventories the
existing source, signal, membership, policy, acquisition, and coverage
capabilities and explains what is retained, moved, or newly proposed.

The scenario selector is a design-review tool, not a product archive selector.
All documents, period assignments, saves, retrievals, and coverage outcomes are
synthetic; unfinished choices remain only while setup is open. No production code or
Paperless metadata changes. Natural-language descriptions do not call an LLM.
Candidates are newest-first within relevance tiers, with receipts below
statements and related records unless receipts are explicitly requested.
Account suffixes remain evidence, not unique identities; separate-series
proposals require individual review.

The guided setup also offers separate **new** series proposals for selected,
unassigned documents. Exact available account and document-type evidence can
suggest groups; incomplete or unrecognized evidence stays unassigned. Operators
can create and adjust groups manually, review each group, and confirm its
settings before creating it. Each save is independent: already created series
remain saved if another fails, and an uncertain save must be recovered or
retried with the same request before proceeding. Leaving setup discards any
unfinished proposals. Existing series membership changes remain in Series Detail.

Replacing the current setup navigation remains conditional on feature parity
and reliable period preservation, calendar evaluation, single-counted grace,
and recoverable series/policy/link mutations. The prototype does not repair or
prove those production behaviors. Focused membership editing and coverage
recovery remain separate workspaces.

### Proposed connected correspondent workspace

The [Correspondents and Series mockup](../../../mockups/sources-expectations/correspondents.html)
extends that same wizard rather than introducing a competing setup pattern.
Correspondents is the landing view. Each correspondent shows its own actionable
attention items; the directory prototype links **Needs Review** to the unified
`series-coverage-direction.html#needs-review` destination. The legacy local
attention scenario remains reachable through older prototype links, not as a
second navigation entry. The live `/attention` route remains accessible from
Correspondents until queue parity, but is no longer a separate Browse entry.
Timelines appear only inside a correspondent, with monthly, quarterly, annual and one-time
scales. The previous Sources and Coverage mockups remain available for comparison.
Production also offers a real-data directory at `/correspondents-home` and an
initial coverage-and-review attention view at `/attention`. The existing Sources
and Coverage routes remain available; the new views do not yet replace them or
implement all prototype interactions. `/correspondents-home/:correspondentId`
provides a source workspace with series, individually reviewable schedules,
actual evaluated coverage periods, document previews and source evidence dates.

The live directory groups each correspondent's linked series into distinct subrows.
Series settings have one navigation link and one canonical name per series;
optional schedule status appears within that series. There are no separate
schedule names or records. Unavailable linked series are shown separately.
Search, category, grouping, current/older selection, status filters, sync and
navigation retain their existing scope. **Latest evidence recorded**
sorts by `last_evidence_at`; **Evidence recorded on or after** filters that same
correspondent-wide review/evidence timestamp inclusively. Neither describes the
latest document, payment event or activity within an individual series.

The live directory retains the four aggregate source, series, expectation and
coverage requests. The existing activity endpoint is per-correspondent, fetches
its Paperless documents and returns selected action/payment observations rather
than a comprehensive document/event feed with series linkage. Calling it for every
row would add N+1 remote document reads. A bounded aggregate event feed with
explicit event identities, occurrence dates, series IDs and assignment/freshness
states is a follow-up requirement, not implemented here. The directory explicitly
states this gap and shows source evidence separately rather than inventing activity.

The synthetic directory demonstrates that richer feed: only explicitly linked
events align beside a series. **Correspondent activity** separates an explicitly
unassigned receipt from unknown/incomplete historical or document linkage. Names,
dates and account signals never assign an event to a series. Latest activity is
the newest fixture event for that series; proposed event filters select
correspondents when the same event matches type and inclusive date range, and
retain surrounding context while labeling all matching events. These filters are
separate from the source evidence date filter and do not change sorting.
Payment evidence never automatically completes a PAY action.

Evidence-based analysis supports all, selected, or recent documents when the
scoped-analysis backend is installed. Optional AI analysis requires disclosure
and explicit consent. Both expose suggestions for review; selected unassigned
documents can be explicitly added to an existing same-kind series or used to
create a series through the idempotent setup endpoint, without a schedule.
Evidence-based suggestions can be dismissed independently of documents
marked not recurring; each saved decision can be restored. These decisions do
not alter reviewed membership or coverage. AI analysis rejects selected
documents marked not recurring until all applicable exclusions are restored
or those documents are deselected.
The workspace provides an explicit, reversible OWL-only category edit.
The directory can search, group and filter by category, including uncategorized
correspondents. Source decisions show their impact automatically and are saved
with correspondent settings; stale source or schedule revisions are rejected.
The decision, OWL metadata, and Paperless settings are separate writes, so a
later failure reports any earlier successful save. Waiting for history retains the
existing monitoring state, including one-time items; it does not restart
monitoring previously stopped by a no-series decision. Existing waiting records
retain their previous unmonitored state on migration. Clearing a no-series
decision reopens review but does not automatically restart monitoring.

The workspace also shows action updates and payment-check evidence for current
Paperless documents, scoped by document ID rather than correspondent or payee
names. Possible matches remain unconfirmed; recorded matches do not complete
actions. The latest shown is by update, observation or recording time, and
transaction dates are labeled separately. Direct document checks and PAY action
checks and cached Paperless PAID-tag observations are included, but check
availability and freshness are not evaluated; evidence may be stale. Other
actions, other payment sources and notification
activity may exist outside this view. Failure to load is shown explicitly.

Tyrion relationship review is exposed alongside the correspondent workspace and
uses the existing external-signal feed and relationship endpoint. A relationship
may link a Paperless correspondent and zero or more existing series.
Every `series_ids` entry must belong to the selected correspondent. Saving or
removing a link does not create, modify, or enable its series or schedule.
The preview names additions and removals before saving.
For a linked Tyrion account, an exact masked account-suffix match adds
correspondent-relationship evidence to matching source-series suggestions and
prioritizes those suggestions for review. The suffix alone is not correspondent
identity, and the relationship does not change cadence confidence or membership.
payment and completed-action summaries are not supplied by this signal feed.

The design interview selected:

- correspondent-first navigation, useful for setup and ongoing review;
- an actionable list, with timelines only inside a correspondent; and
- suggested matching plus reviewed rules and bulk decisions with impact preview.

The directory groups by category, review state or recent activity, and filters
by category, review or monitoring, activity type and activity date. Warnings
include source and series issues, pending setup and due-soon periods;
correspondent review and at-least-one-monitored-series are separate filters.
Received documents may be assigned, suggested or unassigned. In the prototype,
type and date must match the same shown event, using the synthetic as-of date;
the filters select correspondents rather than individual series. Archive document counts are not
reviewed-member counts. Each correspondent lists its series directly, with
series-specific missing, overlap, match and monitoring/setup statuses. A
correspondent-level review remains distinct. "No issues shown" means only
that this prototype has no shown issue, not that coverage has been verified.
Latest document arrivals, possible payments, posted
payment evidence and operator-confirmed paid actions are separate signals.
Payment matching never completes a PAY action or fulfills a document period.
Unknown payment or notification evidence must not be presented as absent.

One **Analyze documents** action offers all shown fixture documents, selected
documents (including hidden selections), or recent documents. Optional account
OCR belongs in that same scoped action. Analysis produces reviewed suggestions,
not automatic series membership, account identity, metadata writes or policy
confirmation. Failure preserves the scope for retry. Existing members remain
intact; account/type/period conflicts block confident assignment. All analysis
is synthetic, including rules and acquisition outcomes. Document titles are
displayed and searchable but do not influence this prototype's suggestions.
The proposed implementation should likewise exclude titles from matching, or
give them negligible weight if a justified use emerges; production behavior
has not been established by this prototype.

Issue coverage is documented in the mockup's **Design decisions** view:
[#477](https://github.com/rsocko/owl/issues/477) visual series/evidence,
[#476](https://github.com/rsocko/owl/issues/476) scoped cleanup and renewed activity,
[#475](https://github.com/rsocko/owl/issues/475) cadence timelines,
[#474](https://github.com/rsocko/owl/issues/474) invoice matching suggestions,
[#455](https://github.com/rsocko/owl/issues/455) readable names,
[#454](https://github.com/rsocko/owl/issues/454) user-led setup,
[#453](https://github.com/rsocko/owl/issues/453) delivery metadata, and
[#439](https://github.com/rsocko/owl/issues/439) correspondent category.
The production correspondent category affects OWL grouping only. Paperless tag
writeback is not available in the production workspace; the prototype only
simulates an optional preview of that operation. A category does not establish
a payment/payee relationship.

Starting from a Tyrion financial account proposes an account-to-Paperless
correspondent relationship for review before expectation setup. A separately
reviewed Tyrion payee-to-correspondent mapping can corroborate a payment
candidate when its payee matches and, for account-scoped mappings, its account
also matches. This relationship is supporting evidence only: it does not change
Tyrion's transaction score or make a candidate confirmed.

Production gates remain: preserve period metadata on membership edits, validate
calendar evaluation and single-counted grace, define durable rule and
delivery metadata storage, integrate real Action Review/payment evidence, and
make multi-series/policy/link mutations recoverable. Navigation links prefill
the existing wizard but do not share mutable prototype state between pages.

The Inbox/document-first assignment study and this source-first study share
**Confirm membership** for accepting a suggested series assignment.
**Choose another** selects a destination for an unassigned document;
**Reassign** changes an existing membership; **Dismiss suggestion** is
candidate-scoped, not a declaration that no series is relevant.
Membership confirmation does not fulfill coverage. A separate **Confirm period
match** step chooses a confirmed qualifying member as primary evidence for one
occurrence. Overlapping evidence can remain, while the period counts once.
Primary designation and multi-document coverage are stored per schedule.
Document-first and multi-document review remain different entry points, with
shared verbs and consequences.

## Why the current model must change

The existing Correspondent Review page combines directory browsing, analysis,
series grouping, expectation configuration, metadata policy, and external
signal mapping. The existing Statements page combines discovery, membership,
and absence monitoring while naming the entire capability after one document
kind.

Those combinations create three recurring problems:

- most Paperless correspondents do not need recurring-document policy;
- a Tyrion account or obligation is evidence, not another document source; and
- documents can belong to a series even when their absence should not be
  monitored.

The replacement separates the decisions and gives each one a clear completion
state.

## Concept model

```mermaid
flowchart LR
    Correspondent[Paperless correspondent] --> Source[OWL Document Source]
    Source --> Series[Reviewed document series]
    Source --> Disposition[Source disposition]
    Series --> Expectation[Document expectation]
    Expectation --> Occurrence[Expected occurrence]
    Occurrence --> Coverage[Coverage state]

    Tyrion[Tyrion account or obligation signal] --> Signal[External signal review]
    Signal -->|Optional context| Source
    Signal -->|Optional scoped context| Expectation
    Signal -->|No document relationship| Negative[Resolved without expectation]
```

### Document Source

A Document Source is an OWL review record anchored to one stable Paperless
correspondent identity. It summarizes observed documents, candidate series,
review history, policy, and optional external relationships.

It is not:

- a generic source from any system;
- a Tyrion account;
- proof that a recurring series exists; or
- a requirement to create an expectation.

The UI may continue to use the familiar word **Correspondents** when showing
the complete Paperless directory. **Document Sources** names the broader OWL
workspace and the reviewed policy record.

### External signal

An External Signal is advisory evidence from Tyrion or another approved
integration. It appears in a separate reconciliation queue until the user:

- links it to a Document Source;
- links it to a specific expectation;
- records that no document relationship is expected; or
- defers it because the evidence is insufficient.

External signals never appear as peer rows in the Paperless correspondent
directory and never create expectations automatically.

### Series

A series answers:

> Which observed documents belong together?

Series membership can be suggested from Paperless history, but user-confirmed
split, merge, add, remove, and reassignment decisions are authoritative. The
focused Statement Series Detail pattern remains appropriate for this job and
should be generalized only as needed for non-statement kinds.

### Expectation

An expectation answers:

> What document should arrive, when does absence matter, how should it be filed,
> and how can it be obtained?

An expectation may refer to a reviewed series, but series membership does not
imply monitoring. Irregular series can remain useful for classification and
filing without generating missing-document findings.

#### Guided setup API

`POST /api/series/setup` accepts `request_id`, `series` (the existing series
create shape), optional `schedule` (policy fields without
`source_correspondent_id`, `kind`, or `series_id`), and optional `disposition`
(`expectations_configured` or null). It returns 201 with `{series}`.
The source and kind are inherited from the series. Series, policy, and any
requested disposition commit together; source disposition is otherwise unchanged.
Document membership does not confirm a coverage period.

Use a unique, stable request ID for each submission. Repeating the normalized
request returns the original response; reusing the ID for different data returns
409. `GET /api/series/setup-requests/{request_id}` recovers the original response,
or returns 404 if no submission committed. IDs are scoped to a Paperless
deployment. Selected documents must still belong to the source and cannot
already belong to another reviewed series.

Guided setup defaults quarterly schedules to the last month of each calendar quarter
and six-month schedules to June and December. The operator can change these expected
months; annual schedules require an explicit choice. These months set the expected
window used in monitoring and document-date comparisons, not a payment due date
or a covered-period mapping. The setup API requires an anchor
for all three (`cadence.anchor = {version: 1, month: 1..12}`),
and rejects monitored cadence policies with both cadence and expectation grace
set (422). Unanchored
legacy schedules retain their timing and show that schedule review is needed;
editing other settings does not infer a month. Legacy quarter calendar rules
require separate policy review. Previously completed setup requests remain
retryable and recoverable. The evaluator currently applies both grace fields.

Each schedule can record `covered_period_convention` as `start_date`,
`end_date`, or `ask_me`. This choice is optional in guided setup; existing
schedules retain their convention. The convention only suggests
a period from a manually entered complete covered-date range, never from the
Paperless document date, and never confirms a match. Suggestions are currently
limited to monthly cadences without a separate calendar rule, and ranges
shorter than one cadence cycle. Quarterly, six-month, and annual occurrence keys
identify the anchored due cycle, but the schedule does not specify how that cycle
maps to covered dates; an operator must select the period manually. Separately,
a document date can suggest its calendar month, or the prior month for monthly
statement series when the date is on the first, or its calendar quarter for an
anchored quarterly schedule. This is advisory and does not confirm coverage;
six-month and annual schedules and calendar rules do not get quarterly date
suggestions. In series review, selecting members loads their saved covered-date evidence;
users can preview and analyze selected members. Fresh conclusive covered-date
evidence takes precedence over the date hint when the existing monthly
covered-period convention supports a suggestion. The review flags potential
overlaps and gaps among loaded evidence without confirming coverage or declaring
duplicates.

The guided UI is available at `/sources/:correspondentId/series/new`, and
individual series settings at `/coverage/series/:seriesId/settings`. The submitted request
is retained in the browser tab only while its result is uncertain; unsubmitted
wizard choices are not saved. Source activation is explicit because it may
enable other existing schedules. Recognition choices are stored, but the
current coverage evaluator does not enforce their flags.

Series settings provide section jumps and a series-name editor. Renaming a
series does not rename its separately stored schedules. Use a short name that
distinguishes the stream within its correspondent, such as a product or safe
account nickname; include the document type when needed for clarity.

The guided transaction checks for existing same-source document membership at
save time. It does not impose global exclusivity: legacy split and merge
currently depend on temporary overlap across separate calls, and other legacy
membership mutations can introduce later conflicts. Replacing those operations
requires a separate atomic correction workflow that preserves period history.

### Coverage

Coverage is the evaluated state of expected occurrences. It answers whether a
qualifying document arrived for a period or deadline and what needs attention.
**Statements** becomes a category filter within Document Coverage rather than
the name of the overall monitoring product.

A missing occurrence can be skipped only by an explicit user action.
`POST /coverage/occurrences/{id}/skip` records that decision; repeating the
request is safe. The occurrence remains in coverage with state `skipped`, which
suppresses only its missing-document warning and never represents received
evidence. `DELETE /coverage/occurrences/{id}/skip` reverses the decision and
recalculates the occurrence. Skipping any state other than `missing` conflicts;
existing document fulfillment, schedules, series membership and grace
extensions remain independent and unchanged.

Period matching does not add, move, or remove series membership. A coverage
match requires the document to already be a member of the expectation's
series; cross-series membership conflicts require separate membership review.
Each schedule requires its own period confirmation. The migration snapshots
legacy shared series-period matches only for schedules that existed at migration,
without changing membership, occurrence history, or policy. Schema version 5
stores all period documents per schedule and preserves existing primary choices
and human-confirmation evidence. If legacy records contain multiple candidates
without a recorded primary, they remain available for review without choosing one.
Schedules added later do not inherit those matches. Stop all older OWL instances before upgrading;
an already-running older instance does not understand the new match storage.
Replacing a schedule's confirmed document
requires `replace_existing: true` on coverage reassignment; the confirmation
history remains recorded. The series-period endpoint cannot confirm a schedule,
and membership correction requires explicit resolution of each affected schedule
match, including additional documents that are not primary. Removing a primary
does not automatically promote another document. Moving a document between
periods of the same schedule is also blocked pending that workflow.

New period confirmations review current Paperless metadata. Required tag and
document type IDs are compared directly; known conflicts require explicit
acknowledgment of the specific observed conflicts. A changed conflict must be
reviewed again. The decision and available evidence are recorded in an audit
event. A missing or invalid document, correspondent, date, required tag or
type is unverified. Document kind and covered period remain unverified when
their matching flags are enabled because no authoritative mapping exists.
Unverified proposals are retained for review, not counted as fulfilled or
missing. A prior confirmation remains intact while a replacement is pending.
Rechecking or discarding a proposal is explicit, and membership changes
cannot silently remove a document with a pending proposal. An operator may
instead explicitly confirm receipt for one schedule and period even when
evidence is unavailable. This is labeled "Confirmed by you", not verified.
Optional covered dates and the recognition evidence are saved with the
decision; they are not inferred from the Paperless document date. Known
conflicts still require acknowledgment. On a subsequent coverage refresh,
changes or unavailability in the captured Paperless metadata, rule, or
covered-date extraction snapshot flag the confirmation for review without
removing it. Extraction candidates are advisory, not verified; stale or
unavailable results cannot be selected. A changed extraction revision requires
a fresh review before confirmation; truncation warnings remain part of the
snapshot and are shown during review. The drawer summarizes the saved
evidence as it appeared at confirmation and offers an optional document
preview; opening the preview does not confirm a match. Existing confirmations
are not reinterpreted. Schema version 4 adds human-confirmation storage.
When adding another document or changing the primary, review and explicitly
confirm each selected document for that schedule; acknowledge its conflicts
separately. The period still counts only once.

Recurring policies may carry grace in both the cadence window and the
expectation-level field. Existing policies keep their additive evaluation,
including equal values: the stored data has no provenance to distinguish a
duplicated value from two independently intended windows, so no automatic
deduplication or migration is safe. New setup should write a chosen grace to
only one field (for example, `cadence.grace_period_days = 0` and the chosen
value in `grace_period_days`). Distinct windows remain additive, and no stored
policy values or history are rewritten.

Quarterly, six-month, and annual cadence anchors use the versioned
`cadence.anchor = { "version": 1, "month": 1..12 }` contract. The month is the
selected expected month; the cadence repeats every three, six, or twelve months, respectively,
using `expected_day` in each period. Monthly cadences do not take an anchor.
New anchored schedules retain the same period dates when the evaluation
horizon changes.
Six-month occurrence keys use the due month (`YYYY-SMM`, such as `2026-S05`),
so both occurrences in a year remain distinct from each other and from monthly
matches.

Legacy quarterly and annual cadences without an anchor retain their existing
horizon-relative evaluation and expose `schedule_review_required: true` on the
expectation and its coverage occurrences. The expectation signal remains
available even when no occurrence is in the current horizon. Explicit
`annual_month` and `tax_year` calendar rules continue to use their existing
calendar month and are not flagged for review; a `quarter` calendar rule is not
interpreted as a cadence anchor and remains review-required. The evaluator does
not infer an anchor or rewrite historical schedules.

## Source review model

### Queue modes

The left rail has three stable modes:

| Mode | Purpose |
|---|---|
| **Needs review** | Sources reopened by new evidence or sources that do not yet have a durable disposition |
| **External signals** | Unresolved Tyrion account or recurring-obligation candidates |
| **All correspondents** | Complete Paperless correspondent directory, including one-off and intentionally inactive sources |

Search applies within the selected mode. A compact filter popover provides
review reason, disposition, evidence, and system-relationship filters without
permanently consuming rail width.

### Source dispositions

Every reviewed source receives one durable disposition:

| Disposition | Meaning | Monitoring effect |
|---|---|---|
| **Expectations configured** | One or more active expectations intentionally exist | Eligible expectations appear in Coverage |
| **No series expected** | Documents from this source are one-off or recurrence is not meaningful | No source-level recurring review until evidence changes |
| **Historical only** | Past documents may form a series, but no further documents are expected | Monitoring stops; no historical series is required |
| **Waiting for more history** | Evidence is too sparse to make a durable decision | Revisit on a chosen date or material new evidence |
| **Ignored or retired** | The source should not participate in active source intelligence | No analysis or monitoring until explicitly restored |

**Needs review** is a workflow state, not a durable disposition. It means a
source requires a decision because it is new, its evidence changed, or a prior
waiting condition matured.

Source-level **No series expected** is distinct from expectation-level
`not_expected`:

- source-level disposition says the correspondent currently has no meaningful
  recurring document series;
- expectation-level `not_expected` resolves one specific candidate or external
  signal as not implying a document.

### Reopening rules

Reviewed sources should reopen because evidence changed, not merely because
time passed:

- a new Paperless document arrives;
- a repeatable pattern becomes detectable;
- a new Tyrion relationship is proposed;
- confirmed series membership or metadata materially changes;
- the Paperless correspondent is merged, deleted, or relinked; or
- an optional revisit date for **Waiting for more history** arrives.

An unchanged **No series expected** source must not return to Needs Review on a
generic periodic schedule.

## Tyrion relationship model

OWL supports two independent optional relationships:

1. **Account or obligation → Document Source** provides institution, payee, or
   ownership context for the Paperless correspondent.
2. **Account or obligation → Document Expectation** identifies which specific
   expected series the external signal supports.

A source link must not automatically create or choose an expectation. One
Paperless correspondent can relate to several Tyrion accounts, one account can
support several document expectations, and many correspondents have no Tyrion
relationship.

The relationship stores opaque Tyrion references and user-safe account labels.
Tyrion remains authoritative for account and obligation facts. OWL remains
authoritative for the reviewed mapping and document policy.

## Primary workflows

### Review a Paperless correspondent

1. Open **Needs review** or find a correspondent in **All correspondents**.
2. Run **Analyze history** when no reviewed series exists, then confirm any
   candidate grouping that represents real document membership or dismiss a
   false candidate so it remains excluded from future analysis.
3. Review representative documents and current external relationships, and
   correct series membership when needed.
4. Choose **Configure expectations**, **No series expected**,
   **Waiting for more history**, or **Ignore / retire**.
5. Record the decision and advance to the next source.

### Correct detected and reviewed membership

Source discovery reads stored account metadata and extracts masked account suffixes
from existing Paperless OCR text without running individual document analysis,
invoking an LLM, or writing metadata back to Paperless. Conflicting OCR identifiers
remain unresolved. Discovery groups by document type and available account
evidence rather than title similarity. A recognizable account suffix in a title
is evidence, not proof of identity; conflicting suffixes and documents with
unknown accounts remain separate. Annual summaries and notices remain distinct
from regular statements. Likely recurring series, especially statements, appear
before receipts; receipts are still candidates.

The confidence shown on a detected group describes **cadence**, not account
identity. Inspect the document evidence before confirming a relationship.

Select multiple detected groups of the same kind with **Include in combined
review**, inspect the combined documents, uncheck outliers, and name the reviewed
series. Alternatively choose a **Destination series** to append the selected
documents to an existing reviewed series. Confirmed membership survives later
analysis, including deliberate grouping across replacement-card suffixes.
Different suffixes are never automatically inferred to be the same account.

Source analysis accepts full history, an explicit selection of document IDs, or
a requested number of recent documents. Recent selection orders document dates
descending, then IDs descending to break ties. If an external signal is supplied,
recent selection is applied after signal filtering; selected IDs outside the
source or signal are rejected. Scoped results do not replace the cached
full-history analysis or modify reviewed membership.

Dismiss a suggested candidate to suppress that candidate identity without
excluding its documents from other candidates. Separately, mark a document as
not recurring or not in a series to exclude it from future suggestions. Both
decisions can be listed and restored independently; reviewed membership takes
precedence over either decision. Existing legacy document exclusions remain
in effect and can be restored without erasing manual grouping decisions.
The older analysis dismissal endpoint retains its legacy document-exclusion
behavior for existing clients.

Both source review and the membership editor show document titles, dates, types,
tags, masked account evidence, and uncropped 96-by-116-pixel thumbnails. **Open**
uses a right-side preview with previous/next navigation; **New tab** remains an
explicit alternative. The preview fills the viewport width on narrow screens.

On series details, select members in period rows or the period-review section
to preview removal, split, or move; selections persist when navigating between
period windows. The collapsed **Add documents from this correspondent** section
searches unassigned documents by title, date, type, tag, account suffix, or ID.
Appending is transactional and idempotent, preserves
existing members, rejects documents from another source or reviewed series,
invalidates cached detection, and does not change expectation policy.

Membership corrections preview each affected schedule match, including matches
on retired schedules. Each must be explicitly cleared; a match cannot move to
another schedule, where confirmation is a separate decision. Legacy member period
metadata is reviewed separately and can be cleared or moved to an unoccupied
destination. Pending recognition reviews block correction until resolved.
Remove, move, split, and membership merge apply atomically; a stale preview is
rejected. Original details and resolutions remain in correction history, and
unaffected matches are preserved. A membership merge leaves the source series
and its expectation policy in place.

### Reconcile an external signal

1. Open **External signals** and inspect Tyrion provenance.
2. Search for a Paperless correspondent using advisory names and known aliases.
3. Link the signal to the source, and optionally to a specific expectation.
4. If no document should exist, record that durable scoped result.
5. If evidence is insufficient, defer without inventing a match.

### Configure an expectation

1. Name the expected document and optionally select a reviewed series. A user
   may define policy before any document exists or while OWL has not identified
   existing documents as a series.
2. Choose recurring, periodic, one-off, irregular, or not expected.
3. Define schedule, availability window, importance, and missing-document
   behavior only when absence is meaningful.
4. Define recognition and filing policy.
5. Record acquisition guidance and an optional Tyrion relationship.
6. Review the plain-language policy summary, then save a draft or confirm the
   active policy.

### Monitor coverage

1. Open Document Coverage and filter by state, importance, source, or document
   kind.
2. Review missing, late, due-soon, fulfilled, or intentionally unmonitored
   occurrences.
3. Inspect the expectation and recent documents.
4. Retrieve the document, explicitly skip a missing period, extend the grace
   period, reassign a near match, correct policy, or retire the expectation.
5. Verify that a newly ingested Paperless document fulfills the occurrence.

## Navigation and route intent

| Intended surface | Route intent | Replaces or absorbs |
|---|---|---|
| Document Sources | `/sources`, with optional source deep link | Current `/correspondents` workspace |
| Expectation Setup | Source or series scoped flow under `/sources` | Expectation controls scattered across correspondent and statement pages |
| Document Coverage | `/coverage`, with statement and other kind filters | Current `/statements` overview |
| Series Detail | Series-scoped detail under `/coverage` or `/sources` | Retired `/statements/:seriesId`, retaining membership correction |

Legacy schedule and series-detail URLs are removed rather than redirected.
The `/statements` overview remains a route to the canonical Coverage workspace.
Old components, CSS, data contracts, and duplicate navigation entries must be
removed once the replacement is active.

## Replacement and migration guidance

The prior Correspondent Review implementation was never fully operational.
Preserving its data shape is not a product requirement. Implementation may
reset or rebuild local correspondent review, candidate, expectation, and
coverage data where that produces a clearer contract.

The replacement must:

- use stable Paperless correspondent identity rather than display-name joins;
- model source disposition separately from expectation mode and status;
- keep source and expectation Tyrion links separate;
- preserve reviewed series membership decisions;
- remove statement-only assumptions from coverage evaluation;
- delete unused routes, components, CSS, APIs, and schema paths rather than
  leaving dormant compatibility code; and
- retain auditability for new user decisions even if legacy review data is
  intentionally discarded.

## Non-goals

- Treating every Paperless correspondent as recurring.
- Treating Tyrion entities as document sources.
- Automatically creating expectations from transaction or account data.
- Turning Document Sources into another general document browser.
- Moving Paperless-native metadata authority into OWL.
- Generalizing series membership so aggressively that statement correction
  becomes less precise.

## Validation scenarios

Implementation is not complete until these cases are clear:

1. A one-document Venmo correspondent can be marked **No series expected** and
   disappears from Needs Review.
2. A later repeated document or new Tyrion signal reopens that source with a
   specific reason.
3. A bank correspondent can link to multiple Tyrion accounts without creating
   expectations automatically.
4. One bank account can be linked to a checking-statement expectation while a
   separate tax-document expectation remains unlinked.
5. An irregular series remains available for recognition and filing but never
   emits a missing occurrence.
6. A statement, annual tax form, and insurance renewal appear together in
   Document Coverage with kind-specific filters.
7. Correcting series membership updates coverage without silently rewriting
   the expectation policy.
8. A user can confirm an expectation with no reviewed series, see missing or
   upcoming coverage, manually assign a qualifying Paperless document, and
   attach a reviewed series later without recreating policy.
