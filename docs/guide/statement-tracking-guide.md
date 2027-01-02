---
title: Statement Tracking User Guide
sidebar_label: Statement Tracking
sidebar_position: 3
mockups:
  - "[statement-series-detail.html](../../mockups/triage-correction/statement-series-detail.html)"
---

# Statement Tracking — Never Miss a Recurring Statement

The Statement Tracker analyzes your Paperless-ngx archive to identify recurring document providers (banks, credit cards, utilities, insurance) and alerts you when expected statements are overdue or missing.

:::info Interactive Mockup
Preview the statement series detail view: [Statement Series Detail](../../mockups/triage-correction/statement-series-detail.html) — Provider timeline, gap visualization, and override controls.
:::

## How It Works

```mermaid
sequenceDiagram
    participant P as Paperless-ngx
    participant OWL as OWL Statement Tracker
    participant DB as SQLite Database
    participant MC as Mission Control

    OWL->>P: Fetch all documents with correspondents
    OWL->>OWL: Group by correspondent + date patterns
    OWL->>OWL: Infer recurrence frequency (monthly, quarterly, etc.)
    OWL->>DB: Store discovered provider series
    Note over OWL: Recommendations phase
    OWL->>DB: Compare expected vs actual arrival dates
    OWL->>OWL: Identify gaps (missing/overdue statements)
    OWL-->>MC: Surface overdue providers via API
```

### What It Detects

| Frequency | Examples |
|-----------|----------|
| Monthly | Bank statements, credit card statements, utility bills |
| Quarterly | Investment reports, insurance summaries |
| Annually | Tax documents, policy renewals |
| Semi-annual | Property tax, HOA assessments |

## User Flow

### 1. Run Discovery

Discovery scans your Paperless archive and identifies providers that send recurring documents:

```bash
curl -X POST http://service-005.example.invalid/api/statements/discovery/run
```

This returns a Server-Sent Events (SSE) stream with progress updates. Discovery groups documents by correspondent and normalized statement title, assigns a human-readable `statement_name`, and then infers the sending frequency. The statement name is distinct from the shared correspondent (for example, "Chase Sapphire Statement" versus "Chase") and can be corrected with the series rename action for Paperless write-back.

:::info
Discovery requires **sufficient document history** to detect patterns. A provider needs at least 3 documents with recognizable date spacing to be identified. For monthly statements, that means ~3 months of history minimum.
:::

### 2. Review Discovered Providers

```bash
curl http://service-005.example.invalid/api/statements/providers
```

Response:

```json
{
  "providers": [
    {
      "provider_key": "chase-visa",
      "provider_name": "Chase",
      "statement_name": "Chase Visa Statement",
      "frequency": "monthly",
      "last_document_date": "2026-06-15",
      "document_count": 14,
      "confidence": 0.92
    }
  ],
  "analyzed_documents": 847,
  "run_at": "2026-07-20T06:00:00Z"
}
```

### 3. Run Recommendations

Check which providers are overdue:

```bash
curl -X POST http://service-005.example.invalid/api/statements/recommendations/run
```

This compares expected arrival dates against actual documents and identifies gaps.

### 4. View Overdue Statements

Recommendations surface in the unified alerts system and through the statements API. Mission Control displays these as actionable items with links to the provider's portal (if configured).

### 5. Override Detection with Hints

If auto-detection gets a provider wrong, you can supply manual hints:

```bash
curl -X PUT http://service-005.example.invalid/api/statements/providers/chase-visa/override \
  -H "Content-Type: application/json" \
  -d '{
    "frequency": "monthly",
    "expected_day": 15,
    "grace_period_days": 10
  }'
```

### Confirming a series period

The Series list shows each correspondent alongside the series name, with the
configured cadence and acquisition source, member count, and the date range of
available member documents. Document dates are not confirmed covered periods,
and the range does not imply continuous coverage. An incomplete range means
some members or their dates were unavailable. Coverage indicators reflect the
past 12 months; schedule start and end dates are not the stored date range.

In series settings, Monitoring suggests the earliest and latest available
member document dates for the schedule bounds. Select a suggestion and save to
use it; document dates are not confirmed boundaries, and the latest document
does not mean the series has ended. A start or end date filters occurrences by
when their expected window starts. For a biweekly schedule, the first expected
payday also anchors its two-week cycle.

The Series list summarizes distinct obligations linked to its member documents.
Settled, payment detected, and open are separate statuses; detected payment does
not automatically complete the PAY action. A missing summary does not establish
that a document has no payment due.

When choosing documents to add to a series, tap the checkbox or the document
row to select or deselect it. The thumbnail and, where available, **View**
open a preview without changing the selection.

Adding a document to a series does not assign it to a period. On the series
page, **Period review** opens **Series documents** with its review filter applied.
Choose **Assign period** beside a member needing period review, or
inspect a period and choose a series member. Period matching requires an active
monitoring schedule. If migration review is required, follow **Review migrated
series** to expand the migration signals and complete the review above the
workspace tabs first; monitoring and period matching remain paused until then.
Quarterly setup defaults to March,
June, September and December;
six-month setup defaults to June and December. Choose a different expected month
if the document dates follow another cycle. These months set the expected window
used for monitoring and document-date comparisons, not a payment due date or a
covered-period assignment. With day 31, Q3's expected window starts September 30.
You can change the expected month in setup or schedule settings. Extra days before
an alert do not extend that window. Select each covered period manually for
six-month schedules.
For monthly statement schedules, OWL suggests the previous month
when the document date is on the first; otherwise it suggests the calendar
month. Other monthly series use the document's calendar month. For anchored
quarterly schedules it suggests the calendar quarter containing the date. Quarterly labels
use calendar quarters (Q1 is January–March), independently of the due month.
By default, each annual period covers one calendar year, and the expected month follows it:
January–November means that month after the year ends (a January schedule expects
the 2025 document in January 2026); December means December of that year. OWL
suggests annual periods from the document date the same way. For an annual
subscription, choose **A year starting in the expected month** instead. A
July 2026 invoice is then suggested for the period July 2026–June 2027, labeled
2026. These month-level ranges are not exact subscription renewal dates. The
expected document date and missing alert remain separate from the covered dates.
Existing annual schedules retain their previous behavior. When changing the timing
or a subscription's expected month, review the counts and confirm clearing existing
period assignments and dismissed suggestions. Documents remain in the series and
need to be assigned again. Resolve any skipped periods, grace extensions, pending
recognition or standalone attachments first.
This is only a hint, not proof of the covered dates or an assignment. No
background scan is required to show these hints.

The coverage timeline pages six months at a time. Annual and tax-year schedules
page three calendar years at a time, so each window includes several periods.

The status strip and migration explanation remain available across all tabs.
Series documents includes assignment history, suggestions, overlaps and
review-required confirmations; Coverage retains only period-specific document
rows. Use its filters and top or bottom pager to review the full membership.
List and grid layouts use the shared document browser and do not reload the page
of metadata.

Select series documents in **Series documents** or a period review to load their
saved covered-date evidence or preview and analyze up to 50 selected documents. Fresh, conclusive
covered dates can suggest a month when the monthly schedule has a supported
covered-period convention; otherwise the date hint remains advisory. The review
shows possible overlaps and gaps among loaded, conclusive ranges and warns when
other members suggest or already cover the same month. Other documents may fill
an apparent gap, and an overlap does not establish a duplicate.

The optional covered-range labeling setting is for monthly periods: a range
January 12–February 11 can suggest January using its start or February using its
end. It does not choose whether an invoice is paid in advance and does not
change annual period suggestions. OWL can extract explicit covered dates from
recognized Paperless date fields or document OCR, with optional AI assistance.
Evidence may be absent, ambiguous, or stale and never confirms a match by itself.

Coverage timelines use the period's status color; a hatched line marks a possible
match or multiple documents needing review. The correspondent view shows known
assignments and pending matches; the series and document views can also show
available date suggestions. Hatching does not establish a duplicate.

The timeline counts documents assigned or suggested for a period. Review each
suggestion and compare its date, amount and type with another document when
available; matching details do not establish a duplicate. The document date is
also compared with the expected arrival window, which does not establish which
dates the document covers. Choose a period, select a primary if it already
has other documents, and review the automatically loaded evidence before
confirming the match. Acknowledge any conflicts for each document separately.
All documents remain attached; choosing a primary does not resolve duplicates,
and the period counts only once. The same review is available in the document
workspace. A series has at most one schedule, and membership alone never confirms
a period.

To move a non-primary document to another period, acknowledge that its previous
assignment will be removed, then confirm the new period. The previous period's
primary and other documents remain in place. A document that is primary for
another period cannot be moved this way.

For a later invoice that belongs to the same quarterly or six-month period,
choose that original period manually. Keep both documents and choose the newer
one as primary only if it should be the main evidence for that period; otherwise
keep the existing primary. A later date alone does not establish either choice.

If older records contain several documents without a recorded primary, choose
one after review. Removing a primary match does not automatically promote
another document.

### Optional Paperless series tag

In Settings, choose an existing Paperless tag and enable series tag projection.
OWL remains authoritative: the tag denotes confirmed series membership, not a
matched period or payment. Enabling projection does not alter existing
documents. To include those documents, preview the optional backfill and confirm
it separately. The preview also shows accessible tagged documents outside a
confirmed series; those are queued for review, not automatic removal.

Future membership changes are queued automatically when Paperless writeback is
enabled. OWL waits for the specific Paperless task to succeed and then verifies
the document's tag. Existing or externally changed tags are reviewable
conflicts. A successful OWL addition does not prove exclusive ownership, so
removing a tag always requires explicit review and confirmation. Unrelated tags
are not changed.

The status list shows pending tasks, errors and conflicts. A failed operation
can be retried after OWL rechecks the document. An uncertain submission cannot
be retried automatically: check Paperless tasks because the original operation
may still complete. There is currently no automated resolution for an
uncertain submission without its task ID. Disabling projection stops new
submissions but does not cancel already queued Paperless tasks. Once projection
history exists, changing the selected tag is not supported; disabling
projection does not remove any tags.

### Series workspace

The Series page opens on **Coverage**. **Series documents** lists complete
stored membership, including IDs whose Paperless metadata is unavailable. Use
search, sorting, period-review, title-review, and availability filters, then
select a page or keep a selection while moving between pages and filters.
Shift-click selects or deselects a range on the current page; Ctrl-click
(Command-click on macOS) a thumbnail toggles one document without previewing it.
Counts describe the full matching set. Adding a member does not assign a
covered period or confirm a match.
In **Series documents** and **Add from correspondent**, use **Compare
selected** with at least two selected IDs to compare them side by side. With
more than two selected, choose either side in the comparison.
Click a comparison field to edit a value, including one the AI did not find.
Selected values are written only when you choose **Save to Paperless**.
Document pages load on demand rather than preloading the entire series.
Paperless lookups are restricted to member IDs in bounded batches, not a scan
of every document in the deployment. Coverage loads only the metadata needed
for its visible periods. Cross-period member review belongs in Series documents.

**Add from correspondent** searches documents from the series' correspondent.
Documents already assigned to another series are hidden by default. Show them
and select any to move them into this series; a correction preview lets you
review and apply the change (one preview per owning series). Series with a
different document kind cannot be moved from. Moving does not apply automatic
title changes. Account evidence is advisory, and search or filter criteria
never become automatic membership rules.

From Coverage or Series documents, use **Manage selected** for **Move selected**,
**Split selected**, or **Preview removal**. Move and Split display their forms
without changing tabs, then open a correction preview before applying membership
changes. Review affected period matches and legacy period metadata and choose
the requested resolutions; cancellation leaves the series unchanged. Merging
uses the separate **Merge entire series** action: it previews the entire source
series regardless of the current selection. The emptied source series and its policy remain available until
explicitly deleted.

**Schedule & settings** embeds General, Icon, Payment, Monitoring, Recognition,
Acquisition & retrieval, and Naming & filing. One section is visible at a time.
Save or discard each section independently; unsaved drafts in other sections
remain local, including when switching to another main Series tab.
Schedule saves use a revision guard. If another change makes the saved schedule
stale, choose **Reload saved schedule; keep drafts**. This updates the saved
revision and unchanged fields while retaining edits in every schedule section.
Review the latest saved policy and your retained edits before saving again;
nothing is automatically resubmitted. Renaming a series or changing its policy does
not rewrite membership, period assignments, or history.
In **Acquisition & retrieval**, choose how this series arrives and optionally
record its portal URL and retrieval guidance. These details belong to the
series; changing them does not affect other series. Existing shared source
details are copied to each series, including any separate retrieval guidance.
This records guidance only; it does not configure automatic downloads.

For statement series, covered-date evidence is shown as a concise status.
Select up to 50 members and choose **Re-scan selected covered dates** to queue
work, or re-scan one member from its row. Pending, found, review, and failed
states are evidence only: they do not confirm a covered period. Review
supporting evidence and uncertainty in **Assign period** or **Review match**.
Pending status continues refreshing while work remains queued. Saved evidence
loads for the visible documents and refreshes when their background work completes.

If a migrated series needs review, the page identifies known blocking member
IDs and links to their review. Completing the review removes only the migration
hold; it does not change members or period assignments. Deletion requires a
fresh preview of every stored member ID and related-record impact, including
unavailable members. Confirming the preview removes series records and
membership, but never deletes the underlying Paperless documents.
A minimal setup-request tombstone prevents a delayed retry of an old setup from
recreating the deleted series. Deliberately starting a new setup uses a new request
ID and can reuse the documents; it is not blocked by that tombstone.

## API Reference

| Endpoint | Method | Description |
|----------|--------|-------------|
| `/api/statements/providers` | GET | List all discovered providers |
| `/api/statements/discovery/run` | POST | Trigger a new discovery scan (SSE) |
| `/api/statements/recommendations/run` | POST | Check for missing/overdue statements (SSE) |
| `/api/statements/providers/{key}/override` | PUT | Set manual frequency/grace overrides |
| `/api/statements/series/{id}/rename` | POST | Rename a detected series |
| `/api/statements/series/{id}/merge` | POST | Merge two series that represent the same provider |
| `/api/statements/series/{id}/split` | POST | Split a series that was incorrectly grouped |
| `/api/document-views/browse/documents?series={id}&page={n}&page_size=100` | GET | Page through complete Series membership, including unavailable IDs |
| `/api/series/{id}/correction/preview` | POST | Preview a selected-member move, split, or removal |
| `/api/series/{id}/correction/apply` | POST | Apply a reviewed membership correction |
| `/api/series/{id}/schedule/guarded` | PATCH | Save schedule fields against the current `schedule_updated_at` revision |
| `/api/series/{id}/migration-review` | POST | Remove the migration review hold without changing members or period assignments |
| `/api/series/{id}/deletion-preview` | GET | Preview all member IDs and related deletion impact |
| `/api/series/{id}/delete` | POST | Delete the series using the preview revision; Paperless documents remain untouched |
| `/api/covered-date-evidence/series/{id}/status` | POST | Read covered-date status for 1–50 current members |
| `/api/covered-date-evidence/series/{id}/rescan` | POST | Queue a covered-date re-scan for 1–50 current members |

### Optional AI series proposals

The source-series API supports transient AI suggestions independently of the
existing evidence-based analysis. A client must show the disclosure from
`GET /api/sources/series-analysis/ai-disclosure` and obtain consent before
calling `POST /api/sources/{correspondent_id}/series-analysis/ai` with
`{"document_ids": [1, 2], "consent_to_send": true}`. Select 1–20 unique
documents belonging to that source. Only their IDs, dates, types, tags, and up
to the first 2,000 characters of each OCR text are sent to the configured LLM
gateway; titles are not sent. OCR may include sensitive information, and the
gateway may route it externally.

The response contains `groups` with proposed document IDs, evidence and
uncertainty, `unassigned_document_ids`, `truncated_document_ids`, and
`review_required: true`. Proposals are unverified, not saved, and do not
change membership, accounts, periods, or Paperless metadata. Review each
proposal; a shared account suffix is not proof of identity. An unavailable
gateway returns 503 (`ai_analysis_unavailable`); an invalid model proposal
returns 502 (`invalid_ai_proposal`). The deterministic path remains available.
If any selected document is marked not recurring or not in a series, AI analysis
returns 409 (`series_analysis_documents_excluded`) with the affected IDs and
exclusion origins. Restore all exclusions for that document or deselect it.
This also applies to an excluded document in a confirmed series: unlike
deterministic analysis, AI cannot constrain proposals to its existing series.
Neither rejection nor restoration changes confirmed membership.

At the end of **Series** on a correspondent's overview, **Documents not
assigned to a series** lets you filter separately for **Unassigned** and
**Marked not recurring**, preview documents, add selected documents to an existing series, or mark
them not recurring. You can undo each saved decision, including earlier
source-review decisions, from the same panel. A not-recurring decision is
specific to the document; it does not automatically exclude similar future
documents. Optionally save a rule from one document with a title and document
type. OWL suggests later arrivals with the same normalized title pattern and
document type for review; it does not mark them not recurring. Dismiss an
individual suggestion or restore it in **Manage not-recurring rules**.
Documents without an arrival date cannot be checked. Remove a rule separately
from undoing document decisions. Assigning a document does not confirm a covered period. Review
coverage separately, and restore all applicable exclusions before using that
document in AI analysis. Select one document and choose **Check possible
series** to review suggestions against existing series. Preview the compared
document and confirm or dismiss each suggestion; a limited check may not
include every match. After assigning documents, use **Review period** to
open each document's related-workflow view; period confirmation remains
optional and separate.

The correspondent workspace is a single page for day-to-day work: **To do**,
then **Filed here** (**Series** beside **Loose documents**), then settings,
Tyrion relationships and recent activity. On narrow screens everything stacks.

**Filed here** has three views. **Desk** shows each series as a stack with its
recent periods, **Ledger** shows one slot per period, and **Amounts** charts the
amounts read from statements. **Show amounts** overlays them on documents.
**Amount not extracted** means there is no saved amount and no successful metadata
extraction result recorded for the document; an earlier attempt may have failed.
It does not mean you haven't opened the document. These amounts are left out
of averages. Use **Extract amount** to open metadata review with that document
selected, or the bulk extraction controls to select several. Other metadata can
also be suggested; nothing runs or saves until you choose to proceed. Close an
open review before opening another. Paper stacks animate while loading and stop
on success or failure; reduced-motion settings keep them still. Period colors
are red for missing, amber for due or unverified, blue for upcoming, green for
matched and grey when not evaluated; hatching marks a possible match that still
needs confirmation.

Unpaid bills from the Action Queue appear in **To do**, on the series and above
the matching month. **Mark paid** completes the action (with **Undo**) and only
then stamps the document **Paid**. **Link to a bill** attaches a receipt as
evidence; it does not mark anything paid. A matching amount is shown only as a
hint. If another receipt or transaction is already counted, first check whether
it describes the same payment. In **Loose documents**, confirm a separate
payment only when the receipts really represent different payments. When a
statement is expected and the series records how you get it, a
prompt such as **Ready to download** shows the saved instructions. OWL does not
download statements for you.

**Loose documents** lists documents outside every series, six per page, with
search, type and receipt filters. **Mark standalone** stops a receipt being
offered for matching. **Suggest where these go** checks for series candidates;
review each suggestion before adding it.

Opening a document from a series or correspondent shows the centered document
preview. Use **Previous** and **Next** to browse the current preview list, or
**View side by side** to inspect a document while selecting or reviewing
records. The preview opens OWL in a new tab by default so the current review
stays in place; the alternate menu can open it in the current tab.
Payment indicators link to review and distinguish possible matches from
recorded matches; the activity feed is limited and may be stale, so no indicator
does not establish that no payment exists. **View all documents** opens the
correspondent-filtered document browser, including its paging and filters.
A series page shows
the past year's evaluated periods and their associated document counts; open
a period in Coverage to inspect evidence and confirm it. Series membership
alone is not a period confirmation. A series filter cannot be saved as a
Paperless view because Paperless does not store OWL series membership.

On a series page, **Document titles** shows conventions from confirmed
schedules. **Preview title differences** compares current and proposed titles
side by side. Select the documents to change, and edit a proposed title when
needed. Unselected drafts remain visible but are not applied. The review reports
unavailable members and requires one confirmed schedule period when the
convention uses it. Applying changes writes only titles to Paperless and requires
Paperless writes to be enabled. Changing a title may also change the stored
filename if the Paperless storage path uses the title.

An edited title, including the current title, is recorded as an accepted
variation after a successful review. You can reopen it for review later; changes
to relevant evidence, convention, title, or membership can also invalidate
the acceptance. By default, adding a series member does not rename it.
When you confirm or choose a series from a document's Related tab, OWL shows
the document's proposed series title when its confirmed convention has enough
evidence. Follow the title review link to apply it; missing information, such as
an unconfirmed period, must be resolved first.

In series setup, Series settings, and document naming rules, type `{` or use
the **+** button to choose a field and its settings. Place the cursor on a
placeholder to edit its settings. A manually typed tag or custom field must
be configured before saving; use the **Configure** button beside its warning.
In Series settings, add, edit or remove a schedule's convention.
New conventions default to `{period} - {series}`. The illustrative example
updates as you edit the template; you can also edit the example in settings.
If a series setup save has an unknown result, check the result or cancel the
pending request to return to editing. Cancellation cannot discard a completed
setup, and prevents a delayed request from creating a series.
Saving settings does not rename documents. You can explicitly opt in to
automatic title updates when newly confirmed members join a series. OWL only
updates titles with complete, unambiguous evidence and Paperless writes enabled;
membership remains saved if a title cannot be checked or changed.
Choose **Tag** and pick a parent tag (for example `Tax Form`); OWL inserts a
placeholder such as `{tag_tax_form}`. Its settings belong only to that
convention or naming rule. Repeated uses of the same placeholder share its
tag settings, although optional text can differ for each occurrence.
Choose either the descendant's leaf name (`W-2`) or its full tag path
(`Tax Form: W-2`). Hierarchy comes only from the parent set on each tag in
Paperless; `:` or `/` in a tag name is never read as a path. The parent itself
is not a match. If multiple descendants are assigned, choose **Ask me** to
select a value during title review, or **Join all** to use all matching
values in sorted order with your separator. If none are assigned, a required
field needs review; an optional field is omitted. Tag names included in titles can also appear in
downloads and storage paths.

Choose a Paperless custom field from the same picker to insert a placeholder
such as `{custom_invoice}`. Field IDs
keep bindings stable across renames. Scalar values are supported; unavailable,
deleted, ambiguous, or complex values require review. Values in titles can
also appear in downloads and storage paths.

For a series, choose **Subject** and select the tags it may use for naming.
This selection is separate from the series metadata policy. When multiple
subject tags match, choose a value during review or join them, as with tags.
Older conventions without a naming-specific Subject selection continue to use
the series metadata policy.

To make a placeholder optional, use **Only include when present** and specify
the text to include around it. The resulting format contains one `%s` marker:
`{custom_invoice| - Invoice: %s}` adds ` - Invoice: 123` when the field is
`123`, and nothing when it is missing. This syntax works with other
placeholders too. Unavailable evidence still requires review; ambiguous tags
can be selected or joined as described above.

For documents that are not in a series, use **Settings → Documents &
automation → Document naming rules** to create a rule for a correspondent, a
Paperless document type, tag, or a combination. All specified conditions must
match. With no conditions, a rule is the global fallback for **Everything else**;
only one fallback is allowed per Paperless deployment. Its Needs Review checks
default to off because they scan the whole archive. A tag condition can require
an exact tag or any descendant under a selected parent (not the parent itself).
Available fields are `{document_date}`,
`{correspondent}`, `{document_type}`, and named tag and custom field placeholders. In Inbox,
OWL checks the current metadata draft and offers a complete, unambiguous
suggestion. Choosing it changes the draft only; save or file to write it.
Manual title edits are never replaced unless you choose the suggestion.
Use **Review matching titles** on a rule to compare current and proposed titles
for existing documents, one page of up to 100 at a time. The scope count is a
Paperless page count before tag and precedence checks, not a count of matches.
Click a current title
to preview the document, or click a proposed title to edit it. A custom title
(including the current title) becomes an accepted variation, which can later
be reopened. Apply or discard page edits before moving to another page.

A confirmed series convention takes precedence; Inbox links to series title
review instead of applying a broader suggestion. Otherwise a more-specific
matching rule wins in this order: correspondent and document type together,
correspondent, document type, tag only, then the global fallback.
Within each level, a tag condition beats no tag condition, a deeper tag beats
its ancestor, and an exact tag beats a descendant condition for the same parent.
Unrelated tag conditions at the same level require review. Missing evidence on
the winning rule does not cause a fallback to a broader rule.
If a required value is missing or ambiguous, OWL asks for review instead of
guessing. A manual-only pattern has no matching conditions and is excluded from
Inbox suggestions. Choose **Choose documents**, select one or more documents,
and review the titles to apply it once—even for series members. It does not
assign a pattern or save accepted variations; other conventions still apply.
Needs Review checks enabled series conventions and matching rules when opened.
Title findings are grouped by series or rule at low priority; open a group to
review the current titles, or defer it for later. Accepted variations are not
flagged. Use **Refresh title checks** to scan again; a warning means some
checks could not finish and should be retried. Disable these checks per
convention in its settings. Manual-only patterns are not scanned, and reusable
rules do not automatically rename documents.

Use **Sync Paperless** in the Correspondents directory. Review correspondent
decisions and possible series in the workspace, and edit supported schedule
settings from the series. To triage correspondents without a recorded
correspondent-wide decision, choose **Show correspondents → Correspondent
decision not set**. This decision is separate from individual series and their
schedules, so the filter includes correspondents with confirmed series and
excludes recorded decisions such as waiting for more history. Irregular series
are not monitored and have no expected periods. Confirm suggested schedules or reactivate retired
ones explicitly in Series settings; confirming can resume monitoring when the
correspondent is eligible. A migrated series remains paused until its separate
migration review is complete. Guided policy setup is also available for
selected schedule fields; it preserves other stored policy. Tyrion links are
visible and editable from the correspondent workspace.

**To do** shows five cards at a time. By default, actions and payment reviews
come first in due-date order, with undated items last; coverage and other
reviews follow. Urgent actions come first when dates match. Missing or due
coverage comes before other coverage. Coverage dates describe expected periods,
not payment deadlines.
Sort by due date or type within each group, and expand **Preview evidence** on
an item to inspect its documents. On-demand payee suggestions are under
**Tyrion relationships**, separate from the attention count.

Open **Documents → Tyrion relationships** to review all signals, including
unassociated accounts and obligations. Choose an existing Paperless correspondent
explicitly when linking; a suggested name is not a confirmed match. Filter the
list to see reviewed or inactive evidence.

From a correspondent, open a Tyrion relationship by its account or obligation label. Reviewed series
and schedules are linked only from saved relationship records. An active,
reviewed account without a linked series or applicable no-document decision can
offer **Start series**. The wizard shows the selected account and can prioritize
documents with the same masked ending; that ending does not identify an account.
Document selection and monitoring require separate confirmation. Series setup
links each created series to the selected account. This account describes the
documents and is separate from the **Paid From** funding account in series
settings.

The setup wizard displays loaded, unassigned candidates in pages of 25, 50, or
100. **Select this page** and **Deselect this page** affect only that page;
selections on other pages or hidden by filters remain selected. Use **Review
selected** to inspect selected eligible documents across filters, or **Clear
all** to start over. A series accepts at most 5,000 documents; an operation
that would exceed the limit leaves the selection unchanged. Changing pages or
filters does not replace the required review acknowledgement.

If OWL confirms a setup was rejected without creating a series, the wizard
restores the draft so you can correct it and submit a new request. An
interrupted or otherwise uncertain save stays in recovery: check its result or
retry the same request before starting another setup. Recovery checks compare
the saved request, not just its ID. Rejected request IDs are retained so a
delayed retry cannot create a series after the rejection. Older recovery records
without a saved request cannot be verified automatically.

The correspondent workspace shows all associated relationships. **Add account
relationships** finds Tyrion accounts, showing accounts without a Paperless
correspondent first, and lets you associate multiple unreviewed accounts without
creating a series or schedule. Accounts already assigned to another correspondent
show its name and must be changed through relationship review: a signal has only
one correspondent.

Timing suggestions are advisory and are applied only when you choose **Use timing
suggestion**. Suggested extra days include a seven-day minimum buffer, which you
can change, including to zero. Extra days are saved even if monitoring is off.
Coverage shows the expected window without schedule grace; grace delays a missing
alert until after that window and any occurrence-specific extension.

To opt out for one signal, open it and save **No document relationship**. This
does not change the correspondent's overall disposition or delete any series or
schedules. A correspondent-wide **No series expected** decision separately
suppresses account setup prompts for that correspondent.

For a closed account or another correspondent whose past documents may form a
series but from which nothing further is expected, choose **Historical only —
no future series expected** in correspondent settings. You do not need to
create a historical series. Existing documents and schedules remain intact,
but monitoring stops. You can add a review note and later clear the decision;
monitoring stays off until explicitly configured. Find reviewed historical
correspondents using the **Historical only** directory filter.

Correspondent settings combine OWL's category, website, and icon with
Paperless's name and automatic-matching settings. Paperless changes require
write access and a fresh settings revision; another writer can still change
Paperless between OWL's check and the update. If a save cannot be confirmed,
reload the affected settings before trying again. **Choose icon** opens the
picker directly. Search can send terms to public icon providers; do not enter
private data. Select a preset color or use Auto for icons that support
tinting. Auto uses the brand color for Brands and the theme color for other
tintable icons. Emoji and Dashboard Icons retain their original colors.
Selected icons and colors are applied when you save settings. PNG, JPEG, or
WebP images up to 1 MB can also be uploaded. Uploading an icon saves it
immediately; other settings remain drafts until saved.
The save and cancel actions stay visible while scrolling. Saving closes the
settings dialog; closing, cancelling, or pressing Escape warns before
discarding a draft. Immediate uploads and Paperless tag creation are not
undone. Upload or clear a selected image before saving the other settings.
Correspondent categories remain OWL-owned text, with an optional link to a
Paperless tag. Configure the available tag choices under **Settings →
Documents & automation → Correspondent categories**; an empty curated list
offers all Paperless tags. In correspondent settings, the single **Category**
field is a hierarchical tag picker; search also matches parent names. Select an
existing tag to link it, or type a new name and press Enter to keep an OWL-only
category without creating a tag. The linked tag pill shows its parent, with the
full path in its tooltip, only when that hierarchy exists in Paperless.
**No category** clears both the category and its link.
For a new category, **Create in Paperless** creates the tag immediately; save
settings to keep the link. Changing the category removes the previous link
unless the new category matches another tag. OWL never creates a tag silently.
During document review, a linked tag is a suggestion only; apply
it explicitly to add it alongside existing tags. OWL does not automatically
tag documents, remove tags, or backfill existing documents. Renaming or
deleting a linked Paperless tag does not erase the OWL category text.
Website metadata lookup is off by default and can
be enabled in correspondent settings. When enabled, saving or changing a website
may start a lookup; you can also run one manually. Lookup contacts the public
website and any advertised icon provider. Review and explicitly apply suggested
metadata. A selected or uploaded icon is never replaced by lookup, and an
automatic lookup is skipped when an icon is already set. Save or discard the
current draft before using lookup actions, which can take effect immediately.

For an alternative logo, configure `OWL_LOGO_DEV_API_KEY` with a Logo.dev
secret API key, save the company's website, and choose **Search Logo.dev**.
OWL sends the website domain to Logo.dev; the lookup can consume API credits.
Review the result before selecting it. OWL stores the approved image locally
and does not replace an existing icon. Logo.dev may return an indexing or
not-found response; website lookup and manual upload remain available.

The overview groups coverage, action, saved series-analysis, and possible
payment reviews by urgency. Counts may be partial while data loads or a source
is unavailable; review each item in its linked workflow. Payment suggestions
do not complete actions. The optional Tyrion payee review uses the payee snapshot
previously synchronized into OWL. Name-only matches are low
confidence; account-linked matches also require confirmation. Choose whether
documents are expected if that decision is unknown. Dismiss false matches or
restore them later; new linked-account evidence can resurface a previously
dismissed name-only suggestion. Linking does not assign documents or periods.

### Covered-date evidence

OWL can extract advisory covered dates from Paperless date custom fields named
`Statement Period Start` / `Statement Period End` or `Covered Period Start` /
`Covered Period End`, and from labeled date ranges in existing OCR. Document
creation dates and titles are not covered-period evidence. Ambiguous numeric
dates are not interpreted as certain. Conflicting and incomplete candidates
remain visible for review.

When local evidence is inconclusive, OWL automatically sends up to 12,000
characters of existing OCR to the configured LLM gateway, which may route the
text to an external provider. The model's low-confidence suggestions are
advisory. OWL does not send PDFs or images through this path and never assigns
membership or confirms a covered period. An unavailable gateway or invalid
response is recorded rather than presented as a successful extraction. The
gateway and model are those used by OWL's shared `LLM_*` client. Changing
`llm_base_url` or `llm_model` through the current runtime settings endpoint
does not reconfigure that client. Set
`COVERED_DATE_AI_ENABLED=false` to disable this feature's model calls while
retaining local extraction. The `covered_date_ai_enabled` runtime setting can
also be changed through `/api/settings`, for the current server session.
OCR labels, validated short model quotations, or field names may be retained
as evidence in the local database.

When covered-date AI is enabled, API-triggered Action Queue analysis can collect
cited covered-date suggestions in the same model request, including for documents
without actions. OWL checks the citation against the OCR actually sent and the
current Paperless source before saving advisory evidence. If the response lacks
valid evidence, the source changed, or the shared lease is busy, independent
covered-date analysis remains available. Action Queue dry runs do not extract or
save this evidence.

The `covered_date_analysis` scheduled job initializes its cursor to the
highest existing Paperless ID on its first run; subsequent runs process at most
20 new IDs. Documents present before that initialization are historical and
are not automatically analyzed. With covered-date AI enabled, each new-document
attempt is durably reserved before processing. A failure fetching the document,
model failure, unavailable OCR, or interrupted attempt stays queued even if the
new-document cursor advances. At most three analysis attempts are reserved,
including the initial attempt, with delays of at least five and 30 minutes.
The shared gateway client may retry a transient request within each attempt.
A crash can consume an attempt without making a model call. Each run processes at most
five due retries in addition to new documents; exhausted failures remain visible
for manual review. Retries pause when covered-date AI is disabled. A successful
manual or combined Action Queue analysis clears the retry entry. Fresh evidence
already stored for the same document is reused. Background, historical, and
combined Action Queue runs share a renewable, deployment-scoped
SQLite lease. An expired owner cannot save evidence or advance the cursor.
After a crash or a frozen process, an in-flight model request may still overlap
with a retry: model calls are not exactly-once.

For historical documents, `POST /api/covered-date-evidence/preview` accepts
`document_ids`, `correspondent_id`, `document_type`, `created_after`, and
`created_before` filters. It returns up to 50 documents and a `truncated` flag
without calling the model. Select explicit IDs from the preview and submit
them, optionally with the same filters, to
`POST /api/covered-date-evidence/analyze`; no unfiltered historical scan is
performed. The preview is not a reservation: the selected IDs and filters are
checked again before analysis. If a batch fails, some earlier results may
already be stored. The analysis response contains `results`, per-document
`failures`, `retry_document_ids`, and `complete`; submit the retry IDs with the
same filters to retry only those documents. A process interruption can still
prevent a response; use the individual evidence endpoint to check persisted
results. Each result identifies `ai_status`, `ocr_truncated` and
`model_input_truncated`; a disabled model can be retried after enabling it.
`GET /api/covered-date-evidence/{document_id}` returns the
persisted candidates, extraction status, and `background_retry` state or
`null` if no evidence was saved. `GET /api/covered-date-evidence/retries` lists up to
100 pending or exhausted background retry entries at a time; pass the returned
`next_offset` as `offset` to see the rest.
Failures recorded by older versions cannot automatically be identified as
background versus historical work; review and retry those manually. A
`stale` result must not be used until reanalyzed. `input_revision` changes
when the source, candidates, status, or model outcome changes; it supports
review snapshot checks but does not indicate human confirmation.

## Configuration

### YAML Config File

Statement tracking uses a YAML configuration file (set via `STATEMENT_TRACKER_CONFIG`):

```yaml
source:
  paperless_url: http://paperless:8000
  api_token_env: PAPERLESS_API_TOKEN

runtime:
  database_path: /app/data/statements.db

detection:
  min_documents: 3
  confidence_threshold: 0.7

grace_periods:
  monthly: 10    # days past expected date before alerting
  quarterly: 15
  annual: 30
```

### Provider Hints

For providers that are hard to detect automatically, add hints in the config:

```yaml
provider_hints:
  - correspondent: "State Farm"
    frequency: semi_annual
    expected_months: [1, 7]
  - correspondent: "County Tax Office"
    frequency: annual
    expected_month: 11
```

## Limitations

:::warning Current Limitations
- **No automatic alert emission** — the statement module detects gaps but doesn't yet auto-create entries in the unified alerts system. You need to run recommendations manually or on a schedule.
- **SSE-only responses** — discovery and recommendations return Server-Sent Events streams; polling-based clients need to consume the full stream.
:::
