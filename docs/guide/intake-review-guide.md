---
title: Inbox Review User Guide
sidebar_label: Inbox Review
sidebar_position: 2
---

# Inbox Review

Inbox Review is OWL's document-focused Paperless Inbox workspace. It keeps the
source document visible while metadata, action assessment, and OCR quality are
reviewed together. Filing the document and confirming its actions remain
independent decisions.

Open **Workflow → Inbox Review** in the OWL web interface. The document list is
loaded specifically from the Paperless tag named `Inbox`. Action Queue scan
mode, monitor tags, and saved views do not change Inbox Review's scope. Each row
includes a Paperless thumbnail, resolved correspondent and document type, and
an **Action needed** indicator where applicable. Search and filters apply to
the full Paperless Inbox without changing the selected document. OWL initially
loads 100 matching documents and shows the full matching count; use **Load
more** at the end of the list to retrieve the next page.

Paperless must contain a tag named `Inbox`. If that tag is missing, OWL reports
the configuration problem instead of showing an empty or broader queue.

## Quick triage

Open **Quick triage** in Inbox, a Documents view, Action Queue, or a Needs Review
item with a source document. The document remains in its originating view;
returning preserves the selection and navigation context. Filing is not required.
It is also available in document previews, OCR focus, and comparison viewers.
Filing controls remain in Inbox only. Quick triage's suggested answers remain
unaccepted until you choose them.

When action analysis runs on a filed or confirmed document, it preserves existing
actions and offers changes as suggestions. Newly inferred actions and a proposed
no-action classification go to Needs Review; they are not applied automatically.

Open **Quick triage** to record what a document is. In Inbox and the Documents
workspace, `Q` also toggles it. Select multiple
answers; **Nothing** excludes the other action choices. The six money choices
also have shortcuts `1`–`6` while quick triage is open. **Other** has an optional
note. Choices and the note save to OWL as you change them; they do not update
Paperless metadata, file a document, complete an action, or confirm a link.

Quick triage reports save failures and offers retry. If another client changed
the answers, reload the saved version before continuing; reloading discards
unsaved local edits. Navigation and filing are blocked while a save is pending.
OWL checks Paperless access using its configured account before reading or
writing these answers.

**Jump to review** shows the counts for relevant transactions, invoice links,
payment documents, series, related documents, and actions. Select a summary to
focus that review area without changing your answers or confirming evidence.
Unchecked, unavailable, and limited searches remain distinguishable from an
empty result. Collapse triage choices to keep the selected answers visible while
reviewing evidence.

OWL can preselect answers suggested by fresh, high-confidence inferred actions.
They remain suggestions until accepted, but still reveal the relevant next
steps. Deselecting a suggestion saves that choice so the same answer does not
reappear automatically. Accepting an answer does not confirm an action or a
match.

Saved answers create separate follow-ups in **Needs Review** for the relevant
areas, including actions, series, payment evidence, related documents, groups,
tax details, and notes. Filter by **Quick triage** and view them by decision or
by document. Review each area and choose **Mark reviewed** either there or in
quick triage's **Review progress**. This records the review only: it does not
confirm a match or complete a payment. Changing the answers relevant to an area
reopens its follow-up; an unrelated note edit does not. Unaccepted suggested
answers have their own Needs Review follow-up and do not create saved-answer
follow-ups. Reviewing a suggestion records that it was seen; it does not accept
the answer. A changed AI suggestion set reopens its follow-up, while choosing
or dismissing a suggested answer prevents it from resurfacing as an unaccepted
suggestion. Needs Review lists AI suggestion follow-ups from stored results and
labels them **unverified**, so the same items and counts appear on every
refresh. Opening the document in quick triage compares the analysis with the
current document. Only a fresh result can be marked reviewed. If the result is
outdated or cannot be checked, **Set aside** (in Needs Review or quick triage)
closes the follow-up without accepting any suggested answer. It still requires
access to the document. A set-aside follow-up appears under resolved items,
where you can **Reopen** it, and returns on its own if the suggested actions
change or OWL re-analyzes a changed document. If the check fails, choose
**Check again**.

For **Series** or **Statement**, quick triage shows available series candidates
with their evidence. Choosing or dismissing a candidate is explicit. Search
the correspondent's other series or open guided setup when no candidate fits.
Choose **Not a series** to set aside the current evidence, or **Reconsider
series** to undo that decision. New matching evidence or changed series details
can bring suggestions back; the decision does not remove a confirmed membership.
To change an existing membership, review and confirm the proposed switch. If it
affects period assignments, use the membership editor to resolve them instead.
If the switch result is uncertain, check membership before trying again.
Choosing a series may apply its automatic title rule; use **Review series
period** to continue in Related. Related documents are visible directly in quick
triage; expand Actions to review each action's row. The Tyrion evidence panel distinguishes a search in
progress, no matches, and unavailable or unchecked evidence. Recording evidence
does not complete a Pay action. Pending transactions are not posted payments.
If saving an evidence decision is unconfirmed, retry the same decision; OWL
retains its request in browser session storage to avoid submitting a different
decision while the first may still be running.

For **Proof of payment** or **Payment notice**, review the suggested invoices
under **Link payment to an invoice**, or search by title, document ID, or
Paperless URL using the search above the candidates. Suggestions include invoices
without a Pay action. **Link invoice** opens the inline payment decision;
**Not a match** dismisses only that payment suggestion, with **Undo** available.
Choose whether
the evidence is posted, pending, or scheduled before linking; pending and
scheduled notices are not counted as paid. A notice can be confirmed as posted
later. When an invoice has several payment actions, choose the action for this
payment or link the document without allocating it. Check whether a receipt and
another receipt or transaction describe the same payment before confirming a
separate payment; multiple partial payments may each be linked. Linking never
completes a Pay action or changes its amount. If a link save is unconfirmed,
use the document link notification to check its status before trying again.

In the expanded Actions reviewer, use **Add action** to add a payment, or
**Save and add another payment** for another item on the same document. Only
the payee carries over; each amount, pay-by date, and optional loan/account ID
belongs to its own payment. Later conflicting values are suggestions until
reviewed and saved. See [Document actions](action-queue-guide.md) for details.

For **Group or project**, OWL suggests open groups containing other documents
from the same saved correspondent. This is a hint, not proof of membership;
review and add a suggested group explicitly, or search open registered groups.
A new group can be created before adding the document. Paperless
changes may take time; if a result is uncertain, check the task or document
before retrying. Other metadata edits remain separate from group membership.

## Read-only document investigation pilot

The investigation API answers a question using Paperless OCR for one primary
document and up to four explicitly selected additional documents. The document
workspace can offer active OWL links or search Paperless by title or content.
Nothing is selected automatically and choosing a document does not create an
OWL relationship. All selected documents must be accessible through OWL's
configured Paperless account. The question is limited to 2,000 characters; at most 12,000 OCR
characters per document are sent to the configured LLM. The report identifies
the sources and discloses empty or truncated OCR. Answers and citations are
AI-generated and may be wrong; check the original documents. OWL does not
execute model-requested tools or change Paperless documents.

The pilot is disabled by default. Configure Paperless and the existing
`LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL` settings, then enable **Document
investigations** in OWL Settings. This app-wide setting is stored in OWL's
database and survives server restarts. Each POST must include explicit
`provider_consent: true`. Questions and bounded OCR are sent to the configured
LLM service, so use a service appropriate for the documents' sensitivity and
consider its own logging and retention policies. The LLM must support
OpenAI-compatible JSON chat completions. OWL sends the same empty Bifrost MCP
filters used for check extraction, but gateways can ignore these headers.
**Before enabling**, verify that the configured gateway actually honors these
filters and does not inject or execute MCP tools; otherwise do not enable the
pilot.

Restrict OWL and its database to a trusted network or authenticated reverse
proxy. Investigation endpoints do not authenticate individual users. Paperless
access is rechecked on every report retrieval using OWL's configured account;
this is not a per-user Paperless permission check. OWL logs job IDs, document
IDs, configured model and status, but not questions, OCR or reports.

Investigation statuses and completed reports are stored in
`data/investigations.db` (the `/app/data` persistent volume in the Docker
deployment). Set `OWL_INVESTIGATIONS_DB_PATH` to a persistent local-volume path
for other deployments. OWL does not store raw OCR or questions in this database.
Reports, source titles and document IDs can be sensitive. Rows are deleted
30 days after their last status update, lazily on the next investigation API
request, so idle installations retain them longer. Manage backups, filesystem
copies and their retention separately; database deletion does not erase backups.
In-flight jobs do **not** resume after a process restart. Polling marks jobs
still queued or running after five minutes as failed; submit a new investigation
to retry. Completed reports remain available only while their database and all
source documents remain accessible.

The investigation API also provides `POST /api/investigations/discovery` for
read-only candidate selection in the document workspace. It accepts a nonblank
`query` and an optional `limit` from 1 to 50, returning candidate IDs, titles,
dates and a `limited` flag. The query is submitted to Paperless and may search
its content index; this endpoint does not send the query, metadata or OCR to the
LLM. It does not create relationships or add documents to an investigation.
The operator may use the question as search terms and then explicitly choose
the results. The investigation POST accepts `evidence_scope: "selected"` for
these choices; omitting it preserves the original linked-only behavior.

For follow-ups, `POST /api/investigations/{job_id}/follow-ups` accepts a new
question, explicit provider consent, and up to five recent question-and-answer
exchanges totaling at most 24,000 characters. It reuses the original report's
document scope and rechecks access; no documents can be added in this request.
The question, conversation context, and selected OCR are sent to the configured
provider. Earlier answers are untrusted and may be incorrect.

Follow-up jobs and answers are held in server memory for at most 24 hours and
are lost on restart; follow-up questions are not stored by the server. They are
not part of a saved report. A process holds at most 1,000 temporary follow-ups;
multi-worker deployments need sticky routing to the worker that started the
follow-up. The original pilot report keeps its separate 30-day retention
described above.

## Mobile Triage

Open **Triage** from navigation and choose a category for card-by-card review.
**Actions** includes ready payment and other ready actions; **Payment review** is a
shortcut to payments with existing evidence or indicators. **Related documents**
shows stored relationship and duplicate suggestions. Opening these categories
does not start a relationship scan or a Tyrion payment check. Action and payment
cards are ordered by the same [priority](action-queue-guide.md#priority-sorting-and-views)
as Actions by default, showing the level and reason on each card. Filter them with
**Priority level**, or sort by due date or most recent instead. Related and Inbox
cards default to due date; Needs Review uses its own priority.
Suggestions can be stale or limited, and neither a receipt nor a PAID tag
alone proves settlement. View the original documents before deciding.
Relationship choices match the Related workspace, including adding both
documents to an existing reviewed recurring series. When OWL can infer a
specific notice relationship, accepting its Related suggestion preserves that
underlying relationship type.

Category buttons show queue counts and are disabled when their count is zero.
Choose **Needs Review**, then a subtype to see its pending count and focus on
that kind of decision; **All pending reviews** includes every subtype. Use
**Load more reviews** when more results are available. Inbox is also loaded in pages.
Counts describe the underlying queues, not cards skipped during this session.
Quick-triage follow-ups are linked to Needs Review rather than shown as mobile
cards, and are excluded from the mobile card counts.
The sort control orders loaded cards, not the entire server-side queue.
Each category and Needs Review subtype has its own icon and color; these show the
kind of work, never its status or urgency. The progress line follows your current
selection: decisions made this session, items remaining, and items skipped.
On phone and desktop, the decision buttons stay at the bottom of the screen
while you read a card, and sit at the end of the card on very short screens.
Inbox cards open
the existing Inbox workspace for metadata correction and filing, preserving its
conflict handling and separate action decisions. Action cards allow editing or
marking an action done; transaction confirmation follows the existing payment
review safeguards. Manual payment checks are available from the Actions category,
not the Payment review shortcut. Skips last for the current session, and a dismissed
relationship suggestion can be undone; links and payment decisions are not
silently reversed.

When the built-in scheduler is enabled, OWL prefetches relationship and duplicate suggestions
for active action documents and the Paperless Inbox in small rotating batches
(four documents every 15 minutes by default). Duplicate checks use the same
signals as the manual duplicate scan, examining at most 200 Paperless
documents per source document on each pass and continuing through the library
on subsequent passes. Results are labeled limited until a pass completes the
library; previous matches remain visible during a refresh and may be out of
date. The manual scan can search the whole library immediately. Suggestions appear in Related and Mobile Triage,
with their reasons and freshness. This discovery does not create links, review
items, or check Tyrion. The Related tab's quick and reference checks also save
their results for Mobile Triage. Background failures and old results are
indicated in the queue. A new installation may initially have no cached
suggestions; the first scheduled pass can take up to 15 minutes. Change or
disable **Related-document suggestions** under **Settings → Schedules**. Its
enabled state, schedule, and batch size persist across restarts.
The separate **Background payment checks** schedule is opt-in and uses the
existing payment-review safeguards; opening Mobile Triage never starts it.

## Review workflow

In **Needs Review**, choose **Split** to work on one item or **List** to scan
each page of reviews. Opening a list row returns to Split and its existing
review-specific detail. Bulk actions require a visible selection of one review
type; they are not available for every kind of review.

The server combines stored reviews with available series and coverage reviews,
then filters and sorts the combined set before returning pages of 50. Pages are
live: items may move between pages as reviews change. Coverage reviews retain
the existing previous-12-month window, as does the Coverage overview. When a
source or assignment history cannot be loaded, the workspace identifies the
missing source; counts and ordering cover only available reviews.

The default priority puts actions with inferred overdue dates first, followed by
inferred dates within seven days. These dates are **unconfirmed** until the
action is reviewed; no action is accepted automatically. Other items have
unknown urgency and are ordered by title rather than comparing unrelated
confidence scores. Choose review types, priority, inferred action due date,
review age or correspondent in **Filter reviews**. Quick filters include
**Act now**, **Inferred overdue** and **Exclude OCR**. Additional OCR and
action-type filters appear when a single matching review type is selected.
Sort by priority, oldest or recently added review, or inferred action due date;
confidence sorting is available only within compatible single review types.

The shared review summary surfaces known payment reviews and possible
recurring-series decisions across tabs. Payment review links open the relevant
action or document evidence without running a new transaction search. The
Related-tab review badge separately identifies a series decision. Confirming membership, confirming a
coverage period, reviewing possible duplicates, and comparing documents remain
separate decisions. See [Document relationships and series](action-queue-guide.md)
for details.

In a series' Coverage timeline, use **Find periods with multiple documents** to
jump to possible overlaps across available assignment and date-suggestion
history. The **Multiple documents** filter narrows the current timeline window.
Multiple documents in a period are not necessarily duplicates; compare and
review them before making changes.
Selecting or inspecting a period updates the URL, so it can be bookmarked or
shared and restored on refresh. The period links in the overlap list also open
the corresponding coverage window.

In **Related**, a confirmed or suggested series shows its monitored coverage
periods and their states. A possible match to the document-date month is only
a hint: check the document's covered dates and the schedule before choosing
and confirming a period. A suggested series must be confirmed before a period
can be assigned. Recent document links show series members, not coverage status.
Each series has at most one schedule; resolve any migration review before
relying on its schedule.

Dismiss an incorrect date-based period suggestion to hide that suggestion for
the document and period. The document stays in the series and can still be
assigned to a period manually; other documents' suggestions are unaffected.

The period review compares the document date with the selected period's
expected arrival window: within is green, outside by up to 30 days is amber,
and more than 30 days outside is red. This is not proof of covered dates.
An occupied period requires a primary-document choice. Conflicts show the
schedule's requirements and the document's values; correct the metadata or
explicitly acknowledge each conflict before confirming. Adding a missing tag
preserves the other tags and refreshes the evidence.

If period evidence refers to an unavailable period, OWL refreshes the periods
and retries once, retaining the selected period and primary document when still
available. If that retry fails, the error stays visible; use **Retry evidence**
to try again. Selecting a period never confirms its assignment.

The workspace keeps the live document date, correspondent, and document type
visible above the preview. The right panel contains:

- **Metadata** — current Paperless metadata, field-local Paperless ML/AI
  suggestions, removable Paperless-colored tags in one searchable entry
  control, storage path, and relevant
  Paperless custom fields. Operational Action/Obligation projections are not
  presented as editable document metadata.
- **Actions** — all inferred and user-added actions for the source document.
  Completed actions remain visible as history but are excluded from pending
  counts and confirmation.
- **OCR** — the multidimensional OCR assessment, candidate state, and a
  collapsed preview of the current searchable text. Review-worthy assessments
  are flagged on the tab before it opens.

Arrow keys move focus through the document list without changing the active
document. Press **Enter** or click a row to select it.

The selected document is stored in the `document` query parameter, so a review
can be bookmarked or shared, for example
`#/inbox?document=123&tab=actions`.

### Payment evidence for suggested payments

Quick Triage and Needs Review show a separate **Transaction search for suggested
payments** section for PAY suggestions that are still waiting for approval. Each
suggestion has its own result: not checked (including a missing amount or a
scheduled search), searching, source unavailable, no match, or possible matches.
While a search stays scheduled, OWL checks again at widening intervals. Correcting a
suggestion's amount, payee or date queues a new search, and **Search again** repeats
one on demand. These results are
read-only. They do not link a transaction, mark anything paid, or create an
action. Approve or correct the suggestion before reviewing transactions. Evidence
for accepted actions and for the document itself is shown separately.

## Metadata and filing decisions

Paperless remains authoritative. Operator metadata edits save automatically
after a short pause. The footer shows pending, saving, saved, or failed status;
**Undo metadata save** reverses the most recently saved batch. Later edits are
preserved while a save is in progress. OWL loads the current `modified`
revision and compares it again immediately before writeback. OWL sends only
fields changed by the operator. OWL applies a draft over a newer
revision when the edited fields still match their loaded values, preserving
unrelated Paperless edits, including background updates. Filing decisions
still require review on a changed revision unless the request is a replay.

**Next document** moves to the next loaded item without filing or confirming an
action, including while analysis or a metadata save is running. Before moving,
OWL stores and verifies the latest draft in this tab; if storage fails, it
keeps the document open. The queue marks documents with pending metadata drafts,
and its count remains visible when a document is filtered out. Filing still
waits for metadata saves. Other unsaved action, note, quick-triage, and group
changes must be resolved before moving.

If a metadata request has an unknown outcome, OWL retains the draft and pauses
further writes for that document, including group and series changes. You can
continue with other documents and return to the draft. A definitive response
received later can clear the lock, but a Paperless read cannot prove that an
earlier request has finished. If no definitive response arrives, the draft
remains blocked; investigate the request with an administrator rather than
retrying it blindly. A definitively rejected save can be corrected or retried.

**Administrator-assisted recovery** is available only after an unknown request
has returned, not while OWL is still awaiting its response. It is an explicit
manual override, not proof of success: an administrator must stop and drain
every prior OWL/Paperless write to this document, including queued tasks and
other clients. A refresh, elapsed time, or reload is not sufficient. If the
administrator cannot establish that the earlier request can no longer run, keep
the document locked. The operator must type the exact attestation shown.
OWL retains the original request and draft before changing the recovery state;
storage failure or divergence prevents the override. The previous outcome stays
marked unknown. **Retry metadata save** then checks the draft against current
Paperless values and requires field-level review when they conflict.

**Download sensitive recovery evidence** exports the draft and this tab's
retained request/recovery records as JSON, without unlocking or writing to
Paperless. Save that file in an appropriately protected location before closing
the tab; it may contain full account identifiers and other sensitive metadata.
This is a manual backup, not an automatic server-side recovery record.
The retained manual-recovery archive is not deleted by a subsequent clean save
or by dismissing the warning. Its download control remains available when that
document is reopened in this tab, including after reload; archived evidence
alone is not shown as an unsaved draft. The archive is still session storage and
can be lost when the tab/browser session closes or storage is cleared.
If the page stops after storing the recovered draft but before updating its
in-memory state, restoring that draft pauses autosave. Even later edits wait
until explicit **Retry metadata save** performs the fresh source/conflict check.
If recovery versions differ or cannot be saved, OWL retains the versions and
locks the document rather than choosing one. Restoring this tab keeps that lock;
there is no automatic unlock. Do not clear the recovery data while investigating.
If OWL cannot retain the recovery evidence, restore browser storage before
leaving that document or closing the tab.

Unsaved metadata drafts are kept in this tab's session storage for recovery
after a reload or navigation. They can contain sensitive document metadata,
including account identifiers; anyone with access to the browser session may
read them. They are not a durable backup and may be lost when the tab or
browser session closes. OWL warns before leaving with unsaved changes and
pauses autosave if browser storage is unavailable, so an unconfirmed request
cannot be dispatched without its recovery record. This lock is local to the
browser tab: other tabs, clients, and direct Paperless edits are not locked.
There is no durable Paperless operation status for recovering an unknown outcome
after a server or browser crash.

If the same field changed in both places, OWL shows the loaded, current
Paperless, and reviewed OWL values. Choose **Keep Paperless** or **Apply OWL**
for each conflict, or choose **Continue editing** without discarding the draft.
Paperless revision checks and the subsequent write are separate requests, so a
concurrent outside edit in that narrow interval cannot be excluded.
OWL does not claim cross-client conditional-update protection. The upstream
[Paperless document view](https://github.com/paperless-ngx/paperless-ngx/blob/dev/src/documents/views.py)
uses serializer update without an `If-Match` check; its conditional decorators
apply to read endpoints. This is evidence about upstream development code, not
verification of the deployed Paperless version.

| Control | Result |
|---|---|
| **Save changes** | Persist metadata without changing Inbox disposition |
| **Save & next** | Persist metadata, keep the `Inbox` tag, and open the next document in the current queue |
| **Next document** | Open the next loaded document without filing or confirming an action |
| **Defer & next** | Keep the `Inbox` tag and advance after pending metadata saves finish |
| **Save & file** | Persist metadata, remove the `Inbox` tag, and advance |
| **File only** | File the document while leaving proposed actions pending |
| **Confirm action(s) & file** | Confirm active actions and file the document |

Saving in place keeps the current document selected and visible, even when an
edit means it no longer matches the active queue filter. The item leaves that
filtered list after the reviewer selects another document, defers, or files it.
Use the arrow beside **Save changes** to choose **Save & next**. The most
recent choice becomes the main button for this browser session; choose
**Save changes** from the arrow to switch back. At the end of the queue, the
main button saves in place until another document is available.

Tags, correspondents, document types, and storage paths use one searchable
combobox for selection and creation. Typing a value that does not exist offers
an explicit create action when Paperless permits it. OWL prevents
case-insensitive duplicates and shows Paperless permission or validation errors
instead of assuming success. AI suggestions never create taxonomy values
automatically, so no Paperless setting change is required to prevent unreviewed
tags or document types from being added.

Tag options retain Paperless colors. Names containing hierarchy separators
such as `Parent / Child` or `Parent::Child` are displayed with parent context
while preserving the original Paperless tag name.

Tag suggestions are restricted to tags that already exist in Paperless. Novel
AI-generated tag names are not offered as suggestions; reviewers can still
create a new tag explicitly by typing it into the tag control. This is enforced
by OWL and does not require a Paperless setting change.

Inbox Review immediately loads saved Paperless suggestions and correspondent
hints, then requests Paperless ML in the background if its result is missing
or potentially stale. The editor remains usable while ML runs. Opening Inbox
Review does not itself run Paperless AI or OWL AI; choose a source under
**Check with** and select **Re-check metadata**. OWL action analysis may also
run on its configured schedule or after relevant metadata changes. Other
document editors load saved suggestions without automatically checking ML.

ML and AI results have independent timestamps and source-revision freshness.
Results are marked potentially out of date after six hours or when the Paperless
document changes. A failed source retains its previous results and reports
the error; automatic ML retries are limited to once every five minutes after a
failure. Concurrent checks for the same document and source are deduplicated
within an OWL process. Suggestions never change Paperless metadata until saved.
OWL logs per-source request duration and records selected standard-field
suggestions when their values are subsequently saved. These log entries contain
the source and field name, not document text or suggested values.

In **Document → Details**, use the dismiss button beside a suggestion or
**Dismiss all suggestions** to hide Paperless and OWL suggestions for that
document. Dismissal persists across visits and does not change stored document
values. **Undo** restores the suggestions dismissed by the last action. A
re-check does not reset dismissals.

Durable review fields such as Document Amount, Document Due Date, and Account
Identifier are editable in the metadata panel. Account Identifier shows the
exact Paperless value in this trusted review flow and requires an identifier
type when changed so OWL can validate the value before writing it back. For
legacy masked Paperless values, OWL restores a single confidently labeled exact
match from the document text and stages it for review. Saving an unrelated field
or filing does not apply the recovered value; explicitly save or edit it to accept it.
Identifier type is used for validation; Paperless does not store it separately,
so changing only the type cannot be saved as metadata.

Paperless stores the full identifier, including separators. OWL masks identifiers
in general-purpose responses and correction history and excludes exact values
from external projections. A value that cannot produce a masked suffix can still
be saved to Paperless; its masked display is omitted. Automatic extraction still
requires a confident, unambiguous classification.

## Action editing and audit history

Actions can be edited directly. Fields include type, title, payee or owner,
amount, due date, and reference. Inferred actions can be marked **Not an
action**; user-added actions can be deleted.

For credit card payment actions, OWL uses the labeled statement or new balance,
not the minimum payment or credit limit. If the balance is unclear or
conflicting, the amount is left blank for review. Existing corrections remain
authoritative.

**Mark done** records completion but leaves the action visible. **Undo
completion** restores the pending state and appends a corrective lifecycle
event. Completion history is not erased. Every action update uses the Action
Queue version for optimistic concurrency.

Action Queue exposes **Review document**, which opens this same workspace on
the Actions tab rather than maintaining a second document editor.

## Analysis and OCR freshness

The preview and core Paperless metadata load first. Suggestions, actions, and
OCR data then load independently with local progress and error states, so a
slow analysis service does not blank the entire workspace. The OCR tab uses
OWL's multidimensional assessment as the authority: overall status, overlay
and machine-extraction scores, scorer freshness, candidate state, top reasons,
page profile, and searchable text. The older action-pipeline text-quality
score is not presented as the overall OCR score.

The OCR tab displays **Review** when its assessment is uncertain, recommends
review, failed, or is stale after accepting a candidate. The Inbox queue and
Document Views grid, list, and split layouts also show **OCR needs review** for
existing assessments; this is separate from an open OWL action. Unassessed
documents are not treated as good or flagged solely by the list indicator.
Populate Needs Review to include uncertain, review-recommended, and failed
assessments. Completing that review does not itself replace OCR.

If the corpus inventory has not reached the selected document yet, opening the
OCR tab automatically creates the inexpensive text-only assessment from the
searchable OCR already stored in Paperless. Deeper PDF geometry and overlay
analysis remain explicit through **Inspect OCR**. The searchable-text preview
is collapsed by default so assessment evidence and actions stay above the fold.

Suggestions remain saved by document ID and source. OWL flags each source as
potentially stale after six hours or a change to the Paperless document.

In Details, **Re-check metadata** can run Paperless ML, Paperless AI, both
Paperless sources, OWL AI action analysis, or all three. OWL analysis can update extracted metadata and
inferred actions; save or discard metadata edits first. A changed Paperless
revision returns a conflict. The workspace **Re-evaluate** action runs both.
The re-check control shows **Checking metadata…** while a request is running,
then displays its result or error beside the control. Values recovered from
document text are pending changes even before you edit a field; Details names
these fields so you can review and save them, or discard them, before running
OWL AI. A Paperless-only check can still fetch suggestions without discarding
your draft.
Paperless AI suggestion failures do not block ordinary Paperless document and
Inbox requests; check the Paperless AI model and tool-calling configuration if
that suggestion source remains unavailable.

**Inspect OCR** enters a focus inspector without leaving Inbox Review. The
originating queue becomes a compact thumbnail rail, and **Return to review**
restores the same document and OCR tab. Current-only inspection includes the
page image, word boxes, heatmap and flag tools, word details, synchronized
page navigation and zoom, annotations, and region-driven metadata correction.
Selecting a candidate changes the canvas to synchronized current-versus-
candidate views with Visual, Text diff, and Page findings modes.

The persistent evidence rail shows current and candidate scores and deltas,
blocking findings, candidate provenance and state, assessment freshness, and
downstream invalidation state. Candidate generation, cancellation, per-
document accept/reject, invalidation retry, rollback, and Stage 2 analysis are
available only when supported by the candidate state. Technical reason codes,
the full page profile, candidate history, and actor identity are progressively
disclosed.

The summary calls out accepted candidates whose downstream invalidation is
still pending and assessments that predate the accepted OCR. After accepting
new OCR, return to Inbox Review and refresh analysis so metadata suggestions
and inferred actions are evaluated against the new searchable text. OCR
resolution never files the document or completes an action.

Documents whose OCR assessment needs a dedicated daily decision also appear as
the **OCR** review type in **Needs Review**. Selecting one opens this same focus
inspector. The **OCR Quality** page is reserved for corpus analytics and
administration rather than serving as a second operational queue.

Hover the document preview to reveal **Expand** and **New tab** controls.
Expanded preview uses the full browser viewport and closes with Escape. When a
browser-facing Paperless URL is configured, **Open in Paperless** is also
available in the document header and expanded viewer.

## API

| Endpoint | Purpose |
|---|---|
| `GET /api/intake/documents` | List documents tagged `Inbox` |
| `GET /api/intake/documents/{id}` | Load the review contract |
| `GET /api/intake/documents/{id}/core` | Load source metadata and taxonomies |
| `GET /api/intake/documents/{id}/quick-triage` | Load saved quick-triage answers, note, and revision |
| `PUT /api/intake/documents/{id}/quick-triage` | Save answers and note with an expected revision |
| `PUT /api/intake/documents/{id}/quick-triage/suggestions/review` | Mark the current AI suggestion set reviewed or set it aside, with its expected signature |
| `DELETE /api/intake/documents/{id}/quick-triage/suggestions/review` | Reopen the current AI suggestion set with its expected signature |
| `GET /api/intake/documents/{id}/suggestions` | Load saved suggestions; `?refresh=true&source=ml` or `source=ai` refreshes one source, and `if_stale=true` avoids rechecking fresh results |
| `POST /api/intake/documents/{id}/suggestion-dismissals` | Dismiss, restore, or clear document suggestion identities without changing metadata |
| `GET /api/intake/documents/{id}/actions` | Load actions and analysis state |
| `GET /api/intake/documents/{id}/ocr` | Load current searchable text (legacy quality fields remain compatibility-only) |
| `GET /api/ocr-quality/documents/{id}` | Load the authoritative multidimensional OCR assessment |
| `POST /api/ocr-quality/documents/{id}/assess` | Idempotently create a missing text-only assessment for one document |
| `GET /api/ocr-quality/candidates?document_id={id}` | Load OCR candidate and resolution state |
| `PUT /api/intake/documents/{id}` | Save metadata and disposition |
| `POST /api/intake/documents/{id}/refresh` | Refresh suggestions and analysis |
| `POST /api/intake/taxonomies/{kind}` | Create a Paperless taxonomy value |
| `POST /api/intake/documents/{id}/actions` | Add a user action |
| `DELETE /api/intake/actions/{id}` | Delete a user-added action |

The API never returns an empty success response for unauthorized or malformed
Paperless source access. Suggestion capability failures are reported per source
so the rest of the document remains reviewable without hiding the outage.
