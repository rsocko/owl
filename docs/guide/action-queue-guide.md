---
title: Action Queue User Guide
sidebar_label: Action Queue
sidebar_position: 2
mockups:
  - "[triage-unified.html](../../mockups/triage-correction/triage-unified.html)"
---

# Action Queue — Action and Payment Tracking

The Action Queue classifies documents from a configurable Paperless source,
assigns urgency scores, and surfaces recommended actions. The recommended
source is a dedicated saved view for action and payment candidates rather than
the Inbox alone.

For document-by-document filing, use [Inbox Review](./intake-review-guide.md).
To run AI automatically when a new Inbox document arrives, configure the
[authenticated Paperless Workflow](./paperless-arrival-analysis.md). Arrival
analysis is on by default once configured, with settings to turn it off.
Action Queue's **Review document** control opens that shared workspace on the
Actions tab, keeping action lifecycle management and Paperless filing
independent.

To capture another task prompted by a document, open its **Actions** tab and
choose **Add action**. Enter a title; the default `TASK` type and the remaining
fields can be changed as needed. The new action stays connected to the document
and has its own lifecycle, independent of the document's other actions. Mark it
done, remind yourself later, or choose **Won't do** as appropriate. OWL does not
offer a way to detach an action into a standalone task outside OWL.

Choose `PAY` to track a payment before AI has run. Saving immediately enables the
same receipt and transaction evidence workflow as an inferred payment. The first
payment can start with Document Amount and Document Due Date; review those defaults.
The saved payment amount and pay-by date belong to that action. Editing them does
not change Paperless document facts or other payments on the document.

For another payment, use **Save and add another payment**. Only the payee carries
over; enter the next amount and pay-by date, and optionally a **Loan/account ID**.
You can add or correct that ID on an existing payment. Each payment retains its
own evidence, coverage, and completion control; there is no separate obligation
management screen.

User-entered values and corrections survive re-analysis and relationship refresh.
Conflicting later analysis, related-document evidence, or Document Amount changes
appear as **Suggested** values beside the action field. **Why suggested?** shows
the supporting explanation. Applying a suggestion changes the draft only; choose
**Save action** to accept it. Dismissing keeps the saved value and suppresses the
same proposal when it is seen again; a different proposed value can appear later.
Payment coverage is recalculated after an amount correction, but evidence never
automatically completes an action.

Paperless remains the source of document metadata. Inbox saves refresh existing
Action Queue snapshots immediately; external Paperless edits are picked up by
the scheduled incremental reconciliation (every 15 minutes by default). This
refresh does not change action decisions. Analysis freshness is separate:
**Stale** means the last evaluation used older source inputs, not that metadata
refresh requires an AI evaluation. To repair older snapshots, use **Action Queue
Operations → Refresh all metadata**.

Opening an Action Queue document also checks Paperless in the background and
displays and saves its current metadata to all existing Action Queue snapshots
for that document, so the values survive a page reload without changing action
drafts or decisions. The header, preview, metadata tab, linked evidence, and
document list share the refreshed metadata cache, including TODO documents
without actions. Titles and dates stay current when switching items or when a
later refresh fails; search and created-date sorting use the refreshed values.
Use **Refresh metadata** to check again. If the check fails, the last available values remain
visible. When analysis is stale, **Re-evaluate in Inbox** opens the document
where you can choose to run a new evaluation.

### Priority, sorting, and views

Pending actions are grouped and sorted by **Priority** by default, and each row
says why it ranks where it does.

| Group | What lands there |
| --- | --- |
| **Act now** | 40 or more points, or due within 3 days with no possible payment |
| **Do soon** | 20–39 points, or overdue with a possible payment to confirm |
| **Needs details** | Documents tagged TODO that have no action yet |
| **No rush** | Under 20 points |
| **Backlog to clear** | Over 90 days overdue with no past-due notice; collapsed until opened or filtered |

Points come from due timing, amount, past-due or final notices, and possible
payment evidence (which lowers priority). Scores are recalculated daily and never
complete an action. Select **How priority works** for the point table, or
**Show score** in an open action's priority panel. The cost of ignoring an item
and newer statements do not yet affect the score.

**Sort** offers Priority, Due soonest, Highest amount, and Recently added.
**Group by** offers Priority, Due period, Correspondent, Type, or None. Priority
sorting and grouping apply only to Pending; other views use due dates.

Quick filters cover **Overdue**, **Due this week**, and **No payment found**.
**Filter actions** adds priority group, payment evidence, overdue age, and amount.

Use **Split** to work one document at a time, or **List** to scan and select
several. The list's bulk actions are **Check for payment**, **Mark done**,
**Won't do**, and **Remind next Monday**, with **Undo** after a status change.
**Check for payment** is also available for a single open PAY action. It searches
for evidence only; you decide whether the item is done.

A notice above the queue shows how many proposed actions are still waiting in
[Needs Review](intake-review-guide.md). Those are not part of the queue or its
priority groups until accepted.

In Actions, use **Filter actions → Correspondent** to focus on one or more
correspondents, or **Group by → Correspondent** to organize documents by
correspondent. The selected sort order applies within each group. Documents with
no correspondent, or one whose name is unavailable, appear in separate groups.
TODO documents without actions are included when the active filters allow them.

Use **Filter actions → Action due date** to find overdue actions, actions due
today, the next 7 days, later actions, or actions with no due date. **Next 7
days** includes today through seven calendar days from today, matching Mission
Control's rolling window; **Later** starts the following day. Dates use the
browser's local calendar date and update at midnight or when the page regains
focus. The filter uses the action's due date, not the document's Paperless due
date, created date, or reminder time. Edit an action's due date in its Actions
panel; edit document metadata separately in Details.

Due-date option counts are actions in the selected lifecycle. The queue header
shows matching documents and actions separately. A document with several actions
appears once and displays its earliest matching action's due date; selecting the
document opens that action. Due-date filters exclude TODO documents without an
action, because there is no action due date to compare. Pending, Remind later,
and Resolved remain separate views; a reminder does not change the due date.

:::info Interactive Mockup
Preview the Needs Review UI: [Unified Review Dashboard](../../mockups/triage-correction/triage-unified.html) — The human-review workflow with keyboard shortcuts and bulk operations.
:::

## How It Works

```mermaid
sequenceDiagram
    participant P as Paperless-ngx
    participant OWL as OWL Action Queue
    participant LLM as LLM (Bifrost)
    participant MC as Mission Control

    P->>OWL: Documents in configured tags or saved view
    OWL->>P: Fetch document metadata + OCR text
    OWL->>LLM: Classify document intent & urgency
    LLM-->>OWL: Action type, summary, due date, risk
    OWL->>P: Enrich with custom fields (optional)
    OWL-->>MC: Actions available via API
    MC->>OWL: User completes/dismisses action
```

### Action Types

Documents are classified into one of these action categories:

| Action | Description | Example |
|--------|-------------|---------|
| `PAY` | An unresolved payment is explicitly required | Invoice, utility bill with an amount due |
| `RESPOND` | Reply or action needed | Letter requiring response |
| `FILE` | Just file, no action | Informational notice |
| `REVIEW` | Read and decide | Policy change, terms update |
| `SIGN` | Signature required | Contract, form |
| `WAIT` | Pending external action | Application in progress |
| `SHARE` | Forward to someone | Document for spouse/accountant |
| `SCHEDULE` | Calendar event needed | Appointment reminder |
| `DISPUTE` | Challenge a specific, evidenced problem | Documented unauthorized transaction |
| `ARCHIVE` | Safe to archive immediately | Duplicate, outdated |
| `TASK` | General to-do (catch-all) | Create account, register, cancel service |

Receipts and payment confirmations are evidence that a transaction already happened,
not requests to pay again. OWL excludes them from `PAY` even when their OCR includes
an amount, payment URL, or references to a bill. It then attempts to reconcile the
receipt with an existing open payment obligation using invoice/reference number,
account identifier, correspondent, and amount evidence. A receipt that cannot be
matched remains a no-action document rather than becoming a speculative payment task.
If receipt metadata conflicts with text indicating a remaining balance or payment
request, OWL creates a low-confidence `REVIEW` action and routes it to Needs Review
instead of suppressing it or creating a new `PAY` action.

Generic billing-error and dispute-rights instructions are not evidence that a
transaction is wrong. The AI considers a payment obligation separately from those
instructions and prefers review when a possible discrepancy is uncertain. The
rule-based fallback does not infer a dispute from keywords.

OWL does not create a `PAY` action for a document typed **Check - Received** or for
a check identified by OCR with recognizable detach-before-depositing or deposit-this-check
instructions. Deposit status is
unknown, so OWL does not assume a deposit is still needed. If the same document
also contains outstanding-payment language, OWL routes it for review. Re-analysis
updates unreviewed inferred actions; human-corrected classifications are preserved.

### Multi-loan and multi-account statements

OWL extracts a separate payment action for each loan or account that has a
payment due. Each action keeps its own identifier, required installment amount,
currency, payment schedule (when stated), due date, and supporting quotations.
Payment due dates are not paid dates; a paid date requires completed-payment
evidence, and scheduled payments do not count as paid.

The statement total is informational, not another payment action. Editing an
item's amount changes only that action in OWL; Paperless document amounts and
metadata refreshes do not replace item amounts. Missing or ambiguous item
details go to Needs Review.
When AI analysis is unavailable, a recognized multi-loan statement is sent for
review instead of treating a statement total as a single payment.

Re-analysis matches items by identifier rather than title or order and preserves
reviewed actions and their payment links. Payment coverage is tracked separately
for each action; a shared payment must be allocated without exceeding its amount.
Coverage never automatically completes an action: the operator completes each
loan action separately. Internal obligation records remain backend bookkeeping,
not an additional user-facing workflow. Document-level relationships do not
automatically consolidate separate loans.
The optional **Extract check details** feature can suggest an existing directional
check type when it identifies the direction; suggestions require user review.

### Find related documents

The **Related** tab in Action Review and Inbox Review shows suggested and linked
documents as they become available. A quick check and a deeper reference check run
independently; use **Stop checking** to cancel suggestions without hiding links or
stopping manual search. You can dismiss a suggestion and restore it from **Show
dismissed**. **Not related** hides both related and payment-evidence suggestions for
the pair. Dismissing a possible receipt or check hides only payment-evidence
suggestions; it can still appear in Related. Restore those suggestions from the
respective dismissed list. Existing dismissals remain broad because their original
scope was not recorded. Dismissal does not delete a link or prevent manual search.
If a linked document is not found in Paperless, OWL retains the link, identifies
the unavailable document by ID, and still shows other links and suggestions. Review
the missing document and remove the link from Related if it is no longer needed.

Document previews open with the PDF only. Select **Show details** for read-only
Details, Actions, Related, Notes, History, and OCR tabs; **Hide details** returns
to the PDF. On smaller screens the details pane replaces the PDF until hidden.
Opening a linked document from Related stays in the same preview; **Back** returns
to the previous document. Closing the preview returns to the original workspace.

In a related document's preview, **Open in OWL** opens its document details in
the current tab; its adjacent menu offers **Open in OWL in new tab** to keep
the current workspace open. Some review contexts reverse those defaults to
preserve the current work. **Open in Paperless** opens the source document
when its link is available, while **PDF in new tab** opens only the PDF preview.

Choose **Find related** to search Paperless by text, document ID, or a
URL from the configured Paperless instance. Searchable correspondent, document type,
and series selectors, amount, and an inclusive date range help narrow results.
Paperless receives the selected correspondent, type, dates, and series document IDs.
When a monetary **Document Amount** field is available, OWL also sends an amount
constraint while keeping documents with an absent or empty amount eligible; otherwise
the amount is checked after retrieval. A document ID or trusted Paperless URL can
look up the document directly, regardless of filters. Search is bounded and reports
when results may be incomplete.

Suggestions consider document roles, references, amounts, currency, dates, and
reviewed series payment preferences. Series members can still be related or possible
duplicates; series membership is not itself a document link. A document in a series
marked as not requiring payment ranks lower as a receipt match, but remains visible.
Receipt timing uses the document date and, when available, Document Due Date: a
receipt after the document or near its due date is a helpful signal, not proof.
Receipts up to 30 days before the bill remain eligible and may be purchases or
prepayments. Those 31–90 days before it rank lower and have lower displayed
confidence; those more than 90 days before it are hidden from newly discovered
automatic suggestions. Missing dates do not cause suppression. Manual search can
still find older documents and shows the same reduced confidence and date warning.
Existing links and previously saved automatic associations are preserved. A smaller
receipt amount may indicate a partial payment or a purchase. When one unambiguous
PAY obligation has recorded posted payments in a known matching currency, a receipt
matching the remaining balance gets a separate review hint. Check that the receipt
does not describe a payment already recorded; no payment is recorded automatically.
OWL also highlights pairs of same-correspondent, same-currency receipts dated within
90 days after a bill or statement when their amounts total the balance or recorded remainder.
The pair is only a numerical clue: verify the documents represent separate payments,
not purchases, duplicates, or payments already recorded. Other combinations can still
be related even when no pair is suggested.
If receipt OCR contains a uniquely matching active Tyrion account name and masked
suffix on the same line, OWL displays a possible account match and checks its
already-linked series for related documents. It does not create an account, series,
or document link. Review suggestions before accepting them.

For an EOB, Related also checks statements and invoices from Medical correspondents
and correspondents without a category; for a medical or uncategorized bill, it checks
EOBs from other correspondents. Provider is a scoring signal, not a requirement.
The medical score compares service dates, provider, patient, patient responsibility
against the bill amount, and procedure codes when available. It is a ranking aid,
not proof; review a candidate before linking it. Missing category information or
bounded searches are reported. Receipt and other softer suggestions remain available.

Medical extraction uses **Date of Service** as the start and **Date of Service End**
as the optional end. A known one-day service has the same start and end. A missing end
remains unknown; existing single-date records are not rewritten and are compared
using their existing date. The new end field is provisioned alongside existing
medical metadata, subject to the same projection safeguards.

Use **Add to recurring series** to add the current document and a candidate to a
reviewed series in Sources. A series already containing either document is suggested when
unambiguous; review it before adding. The Related tab is also available for
TODO-tagged documents without actions and for document-backed action and OCR
items in Needs Review. Separately, **Recurring series**
suggests matches for the current document using a matching masked account identifier
or a matching document type and normalized title. Conflicting known account identifiers
or document types do not match. These are suggestions, not proof: choose **Confirm
membership**, **Choose another series**, or **Dismiss suggestion**. Dismissal applies
to that candidate and is reconsidered when the relevant evidence changes. The check
uses a bounded sample and reports when it is limited or unavailable.

The review summary and a separate Related-tab badge flag a series decision even when
another tab is open; the existing Related count still means linked documents. The
same summary links to known payment candidates and conflicts, including the relevant
PAY action or document-level evidence. A separate payment badge is not an action
count. Payment results that are stale or unavailable are labeled accordingly;
opening a document does not start a financial search.
The Related tab puts linked and suggested documents first. Its compact series
summary shows recent members and links to the full series; period review starts
collapsed, with outstanding decisions still visible. Existing
memberships in another series must be resolved in the Sources membership editor. The Related tab also shows the
current document's reviewed series and links to its full history. Create and manage
series in Sources. **Related document** is the general-purpose link; OWL can retain a
more specific inferred relationship, such as a later notice or supporting evidence.

Membership and coverage are separate. Expand **Review periods** after confirming
membership; **Choose period**
shows a timeline of periods from confirmed, actively monitored expectations near the
document date. Select an expectation if needed, navigate earlier or later periods,
and select a period before confirming it explicitly. Coverage states use the current
date; selecting a period does not automatically confirm it. If other documents are already assigned to it, compare
or check for possible duplicates and choose the primary document; all remain in the
series and coverage counts the period once. A changed primary or set of assigned
documents requires refreshing and reviewing again. Neither choice deletes a document
or changes expectation policy.

**Compare documents** opens both PDF previews below a field-by-field table. Matching and
differing values are labeled, unavailable or uncomparable values are never counted, and
**Differences only** says so when there are none. A **Text quality** row scores each
document's machine-readable text from 0 to 100 (higher is better) and names the better
copy. OWL scores a document on demand from its existing OCR text, without AI calls or
changes to Paperless. The score describes the text, not how sharp the scan looks. Matching values do not
establish that documents are duplicates, and a checksum difference does not rule out a
different scan of the same document.

- With three or more documents in a period, choose either side from a list. The document
  shown on one side cannot be picked on the other.
- **Sync scrolling** is on by default and uses the OWL viewer for both previews. It
  matches the page and position within it; the shorter document stops at its end while
  you can continue through the longer one. Turn sync off to scroll independently. Turn
  it back on to align the other preview with the last one scrolled. The choice is
  remembered in this browser; switching a preview to the browser viewer turns sync off.
- The **Relationship** row at the top of the table links the two documents, from any place
  the comparison opens. See [Link or deduplicate documents](#link-or-deduplicate-documents).
- From a series period, the row below it sets the primary document and keeps both (or all)
  of them assigned to the period. It does not decide whether they are duplicates.
- **Delete** under either document asks you to confirm, naming the document and any
  period it is the primary or only document for. It then deletes the document from
  Paperless (you can restore it from the Paperless trash, which OWL never empties) and
  removes it from its series and periods, Action Queue items, pending duplicate pairs
  and saved comparisons. Linked-document relationships are kept. Delete requires
  Paperless writes to be enabled.
- OWL records each deletion attempt before contacting Paperless, then records whether
  deletion and cleanup completed. Open **Corrections → Document deletions** for the
  document ID, any available title and affected periods, timestamps, status, and a
  link to Paperless trash. An interrupted or unconfirmed attempt requires checking
  Paperless before retrying. Older entries lack enough deployment information for
  automatic restoration; use Paperless trash for those.
- After a confirmed deletion, **Restore in Paperless** is available in the comparison,
  the page notice, and deletion history while the item remains in Paperless trash.
  Restoring does not restore what OWL removed; review its series, period assignments,
  and review work separately. A failure to confirm restoration requires checking
  Paperless before trying again. Paperless permissions and trash retention apply.
- If a document was deleted directly in Paperless, OWL notices when it rechecks both
  and offers **Remove from series and periods**, which performs the same OWL cleanup.
  Nothing is removed until you choose to.
- The same **Delete** is in the header of the document workspace (Browse, Inbox, Actions
  and the Needs Review action and OCR views). It is unavailable while you have unsaved
  edits, and takes you on to another document or back to the list. The quick preview
  window does not offer it.
- Dismissing a period suggestion keeps the document in the series.

The **overall match confidence** is an advisory, uncalibrated heuristic, available before
AI runs. It combines matching title, date, correspondent, page count, amount, due date,
invoice number and account ending when available, plus file checksum and AI evidence.
Basic metadata alone produces a lower score. Matching page counts add modest support;
different counts limit the score. A substantial exact OCR text match (ignoring whitespace)
is strong positive evidence, while differing OCR or file checksums do not reduce it.
Short or repetitive OCR is not used as evidence. Expand **Why?** to see the evidence and
limitations. An amount match does not establish that both values have the same meaning.
These scores are not probabilities or proof that documents are duplicates.

**Analyze with AI** sends images of up to the first three pages of each document to the
configured AI model provider. The model separately judges whether the supplied images
appear identical, not just whether extracted fields agree; this is not a pixel-by-pixel
check and does not cover pages not sent. Its duplicate verdict and confidence contribute
to the overall score. The result
is saved and shown again without re-running until either file changes or the analysis
version changes; **Re-run** forces a new analysis. Values
found on the page that are missing from a document are marked **Not saved** and can be
saved to Paperless. A saved value that differs from the page is kept unless you choose
**Use page value**, and values a person cleared are not refilled unless you select them.
For credit card statements, the AI is instructed to use the labeled new or statement
balance, not the minimum payment. Review the suggested amount against the page before
saving; the model can still make mistakes. Separate metadata extraction only suggests
a credit card amount when its text evidence matches an unambiguous labeled balance;
it can therefore leave the amount blank when the text cannot be reliably read.
**Auto-analyze** is off by default and can be changed in the comparison view or under
**Settings → Documents & automation → Document comparison**. **Stop waiting** cancels the
OWL request, but the gateway or provider may continue processing it.

### Link or deduplicate documents

A pair has one relationship: **Duplicate**, **Newer version**, **Follow-up notice**,
**Supporting document**, **Related**, or **Not related**. Choose it in the comparison's
**Relationship** row, pick which document is primary, newer, the follow-up, or the
supporting one where that applies, and save. A suggested value is never saved on its own.

- **Duplicate** keeps the primary copy, tags the other `duplicate-of:{primary id}` in
  Paperless, moves its EOB matches to the primary, and groups an extra open PAY action
  under the primary's. No action is completed or marked paid, and no document is
  deleted; you can choose **Delete** afterwards.
- Changing a duplicate to anything else removes the tag and separates the PAY actions
  again. EOB matches that were moved stay on the primary.

In Needs Review, a possible duplicate shows both documents, the match score, and
**Compare**. The comparison starts on **Duplicate**; save it, choose another
relationship, or choose **Not related** to close the suggestion. **Review later** and
**Dismiss** are also available there.

### Payment receipts and evidence

Select **Payment receipt / evidence** to link each receipt to the invoice. OWL
stores the relationship and attempts to project it to Paperless. Linking evidence
does not itself complete the action; any offered completion is a separate choice.
Automatically matched receipt and transaction relationships are suggestions that
require review; they do not become confirmed evidence or change payment coverage
until confirmed. Existing automatic document relationships remain available for
review, and reviewing them records the decision in OWL without changing Paperless
fields.

Related documents and receipts show their current Paperless Document Amount when
available; missing amounts are omitted. Use **Refresh** to reload receipt amounts.
OWL uses the document's structured Currency or Currency Code when present; otherwise
it displays amounts using **Settings → Currency**, initially USD. This display
assumption does not establish a missing transaction currency or change payment
coverage. OWL does not extract a new amount or currency just to display these cards.

Correcting Document Amount in OWL writes it to Paperless before saving the
correction. The current Paperless value is authoritative; a later direct Paperless
edit takes precedence after refresh, while correction records remain historical.
Automated enrichment does not overwrite a recorded user correction.

When payment evidence is opened, a user-linked document whose Paperless document
type is Receipt or Check - Paid is also recorded as payment evidence. Check - Received
is not outgoing payment evidence. Suggestions for paid checks favor matching
correspondent, amount, and nearby date; missing or conflicting details require
review. When Tyrion supports bill-match v4, OWL can use a check number inferred
from the bank's transaction description, including after the payee is renamed.
Older versions can still recognize a check number in the displayed payee. A
check number alone does not establish a transaction match. Previously excluded
or payment-dismissed documents are not automatically re-linked.
When a confirmed linked paid check has the same number in its title, OWL also
flags the transaction for review without changing Tyrion's score or recording a
match. Check reuse, the account, amount, and date still need review.

With a compatible Tyrion deployment, an operator can enable check transaction
write-back with `OWL_TYRION_CHECK_WRITEBACK_ENABLED=true` (default: disabled).
Configure the Tyrion bill-matching connection and API token first. On a PAY action,
open **Update Tyrion transaction from a paid check**, choose a recorded posted
transaction and a linked, confirmed **Check - Paid**, and review the current
transaction and check. Updating the Monarch payee and attaching the check are
separate, explicitly confirmed actions. Payee changes can affect categorization
or rules. Attachments are copied directly to the chosen transaction; Paperless
remains the original. Only PDF, JPEG, and PNG files up to 2 MiB are accepted.
Linking or matching evidence never starts either write.
OWL does not provide per-user authentication for this interface; restrict access
to the OWL service with your trusted network or authenticated reverse proxy.
Browser requests for check write-back must be same-origin. Configure the proxy
to forward the external scheme and host correctly.

OWL records each operation before sending it. If the result is unknown, check
the operation's status and inspect Monarch directly; ensure the original request
is no longer processing before submitting a replacement or recording an outcome.
An inspection alone cannot prove that a request is no longer in flight. You may
then record an explicit **operator
assertion** of the observed outcome. That assertion is not independent
verification. If Tyrion cannot find the operation, OWL keeps it unresolved:
a missing record is not proof that an earlier request cannot still arrive.
A prepared operation that has not been submitted can be cancelled.
Restoring an earlier OWL or Tyrion journal backup can lose this history, so
inspect Monarch before sending again after a restore. Changes to the configured
Tyrion connection require restoring the original connection to reconcile its
pending operations. Tyrion checks the transaction before writing, but Monarch
does not provide an atomic compare-and-swap; another editor can still race the
write. None of these operations completes the PAY action.

Choose **Check for duplicates** in the Related tab's **Suggested** section to compare the current document
with Paperless documents, including their Action Queue items. Matches use identical
content, a shared correspondent and reference, or matching correspondent, date and
document title or action. Results are suggestions, not proof; review the linked
documents and actions. Matches appear as **Possible duplicate** suggestions, alongside
other suggested relationships. The check works independently of automatic detection and does
not merge documents, change actions, or mark payments complete. Choose **Possible duplicate**
and **Add link** to confirm a candidate as a visible relationship. A linked
document's completed actions of the same type are advisory evidence on the open
action. OWL never completes
an action solely because of this link. Missing metadata can
prevent matches from appearing. Exact duplicate invoice actions are consolidated only
when the existing conservative invoice identity requirements are met.

### Check for payment

#### Extract handwritten check details

In a document's **Details** tab, choose **Extract check details** and confirm
**Send first page to AI**. To skip this confirmation in future on the same
device, select **Don't show this warning again on this device** before sending.
OWL renders the saved PDF's first page and sends its image to the configured
OpenAI-compatible gateway (`LLM_BASE_URL` / `LLM_API_KEY`). Use a trusted route:
the image includes any visible sensitive information.
Set `LLM_VISION_MODEL` to a vision-capable model available through that gateway,
or use a vision-capable `LLM_MODEL`. This workflow does not use text-only OCR
to guess handwriting and does not change the stored OCR text.

The request sends a high-detail page image with check-reading instructions and
structured JSON output, not a conversational agent task. It omits both tool
definitions and `tool_choice` (Azure can reject `tool_choice` without tools)
and sends Bifrost's empty `x-bf-mcp-include-clients` and
`x-bf-mcp-include-tools` filters to opt this request out of automatic MCP
injection. This does not change MCP access for other OWL workflows. See
[Bifrost request-level tool filtering](https://docs.getbifrost.ai/mcp/filtering).
After deployment, verify the provider request in Bifrost has no injected
Paperless MCP tools or server instructions; older gateways or proxies may
require configuration changes if they do not honor these filters.

Use a first page containing one check or check copy. Results appear as
**Suggested** values below title, correspondent, document date, Document Amount
(or an existing numeric Amount / Check Amount field),
and an existing editable **Check Number** (or **Cheque Number**) field.
The suggested title is `{payee} - Check #{number}` only when both are legible.
Check numbers are best stored in a text field to preserve leading zeroes.
Missing custom fields are reported rather than created automatically.
When the correspondent or check number is changed, a paid-check title suggestion
uses the current draft values (or the extracted number if not yet selected);
this does not re-run extraction or overwrite the title.

After changing the correspondent, OWL can suggest tags used on its other
documents, prioritizing the current document type. Suggestions are based on up
to 200 recent documents and cached for an hour in the running OWL process, so
changes made in Paperless may take time to appear. Select tags individually;
they are not applied automatically.

Choose suggestions individually, review the scan, and **Save changes** to apply
your draft through the normal metadata conflict checks. A new correspondent is
created only when you explicitly choose its `(new)` suggestion. Unclear fields
are not suggested; conflicting numeric/written amounts suppress the amount
suggestion. Date differences and an unverified written amount are called out
for review. Issued/received/unknown direction is advisory, not an automatic tag.
For received checks, a legible payer is suggested as the correspondent.
The name read from the check remains visible alongside up to three possible
matches from existing correspondents. Similarity is not proof of identity:
compare the choices with the check before selecting one. Selecting an existing
match updates the draft; it does not create a correspondent.

Check identification is separate from field legibility: an identifiable check
can produce partial suggestions even when its payee or number is unreadable.
An AI response saying it could not identify one check is not a gateway failure
or proof that the page contains no check; review the image and scan quality.

Extraction does not create an action, confirm payment, or mark anything done.
A written check copy is evidence of issuance, not proof that the payment cleared.
After saving, use the existing payment-evidence workflow to review transaction
matches.

To analyze several documents, select them on the current Documents grid or list
page and choose **Check image analysis**. Confirm sending each saved first page
to the configured AI route. OWL warns about documents not classified as
Check-Paid, but allows them because checks may be misclassified. At most two
documents are analyzed at once; progress and errors are shown per document.
Leaving the page cancels unfinished work.

Completed batch suggestions are stored by OWL for later review in each
document's Details tab. They are not applied automatically. If the source
document changes, OWL marks the saved result stale and does not offer its
suggestions; run extraction again to review the current revision. A later batch
or a single-document extraction where a batch result exists replaces the saved
result for that document. Saved results remain in OWL's Action Queue database
until replaced or that database is removed; protect its backups accordingly.

##### Layout hints and OCR zones

The vision prompt includes approximate label/layout hints for the date, number,
payee, and amount lines, but reads the entire first page. No template setup in
Paperless is required, and this workflow does not currently consume reusable
zone templates. Handwritten fields are read independently rather than inferring
one amount from the other or guessing from a fixed position.

For consistently repeated check layouts, optional field-labeled regions could
provide larger close-ups and reduce irrelevant context. Regions should be
relative to the check's edges, not the PDF page, with generous padding above
and below each printed line to retain off-line handwriting. They should
accompany the whole-check image and use reviewer-confirmed positions, since
scan offsets, rotation, receipt margins, and different check stock make fixed
crops brittle. The current prompt also explicitly allows handwriting to extend
beyond printed boxes and baselines.
A reusable zone editor is a separate enhancement, not part of this extraction
workflow.

##### Troubleshooting check extraction

Extraction streams its actual stages (Paperless loading, page rendering, AI
request, response validation, and suggestion matching). An elapsed timer and
five-second connection heartbeats keep long requests visible. The AI stage
shows the selected model and gateway hostname: OWL uses `LLM_VISION_MODEL` when
set, otherwise `LLM_MODEL`. Bifrost's allowed-model list does not choose the
model for OWL.

An AI request has an absolute timeout of at most 90 seconds (`LLM_TIMEOUT` can
reduce it), and the entire extraction has a 120-second deadline. A dropped
connection or incomplete stream is an error, never a successful extraction.
Nothing is retried automatically or saved on failure.

Errors distinguish connection/DNS/TLS failures, timeouts, authentication or
model-access denial, missing models/endpoints, quota, unsupported image input,
and other rejected requests. Expand **Diagnostic details** for the model,
gateway, upstream HTTP status, and OWL log reference. Search the OWL container
logs for that reference and inspect the corresponding Bifrost request; a
gateway request ID is included when supplied by the gateway. Provider response
text, prompts, images, and API keys are not copied into these diagnostics.

Check the settings **in the running OWL container**, not just on your host.
For example, this command reports the model selection without printing keys:
replace `doc-intelligence-hub` with your actual container name (for example,
`owl`) if different.

```bash
docker exec doc-intelligence-hub python -c "from doc_intelligence_hub.core.llm import get_llm_settings; from urllib.parse import urlsplit; s=get_llm_settings(); print('Gateway host:', urlsplit(s.base_url).hostname); print('LLM_MODEL:', s.model); print('LLM_VISION_MODEL:', s.vision_model); print('API key configured:', bool(s.api_key) and s.api_key != 'local-development')"
```

For a Bifrost virtual key that permits Azure `gpt-4o-mini`, use the corresponding
gateway model identifier in `LLM_VISION_MODEL` (Bifrost supports provider-agnostic
`gpt-4o-mini` routing through the virtual key). Ensure the virtual key permits
that model **and** the Azure provider key/deployment supports it. The provider's
allowlist and the virtual key's allowlist are separate. `gpt-4o` also supports
images but must be explicitly permitted on the virtual key before using it.

Every fallback on the selected Bifrost route must also accept image input.
A text-only fallback such as `ollama/llama3.2:3b` will reject this request and
can obscure the original Azure failure. Inspect the routing events as well as
the final provider error; after a fallback, the log may be listed under Ollama
rather than the Azure model OWL requested. Use no fallback or a permitted
vision-capable fallback for this route.

`LLM_API_KEY` must be the client credential accepted by the gateway, not a
provider key copied from Azure. Bifrost supports virtual keys via the existing
`Authorization: Bearer` header. Restart/recreate the OWL container after changing
its environment. Do not paste keys or personal document contents into logs,
issues, or chat. See [Bifrost virtual-key documentation](https://docs.getbifrost.ai/features/governance/virtual-keys).

#### Search transaction evidence

Action Review shows **Find transactions** for eligible `PAY` actions with a payee,
amount, obligation, and due or bill date. OWL asks Tyrion Bill Matching to search only
all financial accounts except any optional configured exclusions, and persists the
authoritative result, source freshness, candidate reasons, and audit history. Checks
that remain active beyond the connector timeout and finalization grace period are
recorded as source unavailable so the operator can safely retry.

With Tyrion bill-match v3, OWL can use reviewed payee mappings for the Paperless
correspondent as additional matching evidence; a correspondent may have multiple
reviewed payees. Account-specific mappings are not used unless the candidate's account
can be verified against that mapping. A mapping can improve payee evidence, but does
not select or record a payment. Tyrion's leading candidate is advisory; the operator
must review and confirm it, and separately mark the `PAY` action complete.

##### Which transactions are shown, and in what order

These rules apply to on-demand checks, background refreshes, and document-only
checks:

- Transactions dated before the document date are hidden, and OWL says how many.
  With no document date, the cutoff is 45 days before the due date. An earlier
  **Advanced search** start date widens the cutoff, and transactions you already
  recorded are never hidden.
- Payments on or before the due date rank ahead of later ones, and closer dates
  rank ahead of distant ones. Without a due date, closeness to the document date
  is used.
- The payee linked to the document's series ranks higher, as does a transaction in
  the series' Monarch category. Without a series category, OWL uses your tag and
  document type category mappings.
- Payees and categories seen on payments already recorded for the same series (or,
  without a series, the same correspondent) give a smaller boost.

The order can therefore differ from Tyrion's scores, which are shown unchanged. A
Tyrion suggestion that no longer ranks first is shown as ambiguous.

Set the series **Tyrion payee** and **Monarch category** in the series' payment
settings, and tag or document type mappings under **Settings → Tyrion**. OWL caches
each candidate's Monarch category for seven days. If Tyrion cannot supply
categories, the other rules still apply.

**Find more** runs a discovery search with a wider date range and more results while
keeping the bill amount and amount tolerance unchanged by default. A single primary
button shows **Find transactions** before the first search, **Find more** after a
completed search (including no results or rejected suggestions), and **Retry search**
after a failure. Retries retain the attempted search criteria, including after reload.
On legacy deployments without discovery, **Find transactions** repeats the ordinary
check instead of offering unsupported **Find more**. **Advanced search** lets the
operator set search-only dates, amount, tolerance, and result limit.
These criteria affect which transactions are retrieved; candidate scoring continues
to use the original bill amount, tolerance, and date. Transactions previously
dismissed for the obligation are excluded from later discovery results. If the
excluded-reference or reviewed-mapping limits are exceeded, OWL reports the
limitation instead of silently searching with incomplete criteria.

OWL checks Tyrion's authenticated bill-match capabilities before using v3. When v3 is
not available, ordinary checks can use the legacy v2 contract with a notice that
reviewed mappings and **Find more** require a Tyrion upgrade. Discovery is not
silently replaced by an ordinary check.

**Find more does not require reviewed payee mapping setup.** When Tyrion's
authenticated capability response advertises both `3.0` and
`unmappedSearchSupported: true`, OWL can search without a payee namespace. These
requests omit `connectorRef` and send no reviewed payee references; candidates
have no opaque payee identity and cannot claim a reviewed mapping match.
The notice about missing `OWL_TYRION_PAYEE_CONNECTOR_REF` applies only to
reviewed mappings, not transaction discovery.

Older v3 deployments lacking that capability still require a namespace. Without
one, OWL keeps ordinary **Find transactions** on v2 and reports an explicit upgrade
requirement for **Find more**. Upgrade Tyrion, then **Find transactions** to refresh
the available controls. OWL never invents a namespace or silently substitutes
ordinary checking for discovery. A saved Tyrion URL/token or connection health
test alone does not establish this capability.

Only operators who want reviewed mapping evidence need
`OWL_TYRION_PAYEE_CONNECTOR_REF`: use the exact `connectorRef` of the committed
Tyrion Finance Insights history generation used for the existing payee
projection, then restart OWL (recreate a container after changing its environment).
Obtain it from that generation's publisher or existing successful payee sync.
Do not substitute the URL, bill-matching connector, or document-signals namespace.
Existing connector/payee identities and mappings are never renamed or transferred.

When Tyrion cannot finish within its search limits, OWL shows **Payment search
incomplete**, not a diagnosis of a date-range or source outage. On a negotiated v3
search, **Advanced search** opens the search-only criteria even if no
search results were returned. Try a shorter period or a more specific amount and
tolerance; a smaller result limit does not necessarily reduce source retrieval.
If the search still fails, check Tyrion logs. Older Tyrion versions can conflate
search bounds and incomplete source results under the same error code; use the
version/configuration notice and **Retry search** rather than unsupported discovery.
Every retry negotiates capabilities again, so an upgrade or downgrade is not
silently bypassed. Failed searches do not establish absence of payment or clear
recorded evidence.

Documents without a `PAY` action can use **Payment evidence for this document**
in the document workspace. Enter a payee, amount, currency, document or due date,
and optional reference to search Tyrion's internal payment records. Confirming a
candidate records an auditable document-to-transaction evidence link only: OWL
does not create an action or obligation, update Paperless metadata, or complete an
action. A `PAY` action stays open until the operator marks it complete separately.

An optional `payment_evidence_refresh` schedule checks up to five eligible open,
ready payment actions at a time, prioritizing those least recently checked and then
earliest due. It covers payments regardless of due date, including those with no
due date when a document date is available, provided they have an amount and
payee. Snoozed actions and deferred reviews are also checked, but newly discovered
review items remain hidden until the action or review is no longer paused.
Recording or dismissing a transaction does not exclude the whole obligation from later checks.
Dismissed transactions remain hidden, and OWL cannot automatically detect edits
to them; restore a dismissal to review it again.
Successful checks are refreshed after 24 hours; failed checks retry after six hours.
The job stops on a source failure, records it, and does not complete an action. It is
disabled by default. After configuring Tyrion, enable it in **Settings → Schedules**
or with `PUT /api/admin/schedules` and
`{"payment_evidence_refresh":{"cron":"*/30 * * * *","enabled":true}}`.
The payment-check schedule is saved in OWL's Action Queue database and survives service
restarts. The related-document suggestion schedule also persists; other schedule changes
remain session-only. Scheduler status and the existing
payment-check results show failures and evidence respectively.

In the Actions rail, **Payment scans** previews and explicitly starts a Tyrion
recheck for the selected payment or all eligible open payments. It bypasses the
normal freshness interval, not eligibility or an active check. Work is processed
in batches of five and survives restarts; source failures pause the remaining
work for six hours. Failed or skipped items can be previewed again. The scan does
not reset recorded decisions, snoozes, deferrals, or action completion.

**Historical document scan** is separate and never runs automatically. Choose a
Paperless document-date range and the currency to use for every search, then
preview each batch before starting it. Each batch examines at most 100 documents
in ID order; use **Preview next batch** to continue. Only invoices and receipts
with a structured positive amount, payee, document date, and modification time
are eligible. Documents with an open PAY action, an in-progress document check,
or an existing completed document check are skipped. Changed documents are skipped
and must be previewed again. A failed search is reported and remaining work pauses
for six hours. Historical suggestions remain available in the scan panel and on
each document's Actions tab. They do not create an action, obligation, confirmed
payment, or relationship.

The **No payment found** filter includes only payments with fresh, complete checks
and no known evidence. Unknown, incomplete, truncated, stale, and narrowed
searches do not establish absence. This is a conservative review aid, not proof
that a payment was missed.

The **Payment evidence** section brings Paperless tags, linked and suggested
receipts, Tyrion transactions, and relevant evidence from directly linked documents
together. Any relationship type can contribute: a completed PAY action, PAID tag,
settled obligation, or recorded payment on a linked document is a clue, not proof
that this action is paid. A link alone does not display a Related row unless the
linked document has Paperless's Inbox tag. The Inbox indicator prompts a metadata
review; it does not mean the metadata is incorrect or that payment evidence exists.
Linked receipts in Inbox show the same indicator in Receipts. The row shows
the document thumbnail and available amount; a completed PAY action takes precedence
over other signals. Refresh payment tags to update linked-document tag evidence.
OWL never completes an action from these signals without the operator's choice.

Summary badges are green for present evidence, amber for possible or stale evidence
that needs review, gray for absent or unchecked evidence, and red when a source is
unavailable. The Related badge is green when all displayed related documents have
completed PAY actions, otherwise amber. Linked receipts remain green even when
other receipts are possible or the suggestion search is limited. The possible count
still identifies suggestions requiring review. The separate
incomplete-search warning applies whether or not a receipt is linked; a limited
search with no current results shows a gray zero count. Transaction
candidates remain amber even when none meets the automatic match threshold. Badge
labels distinguish these states and show linked and possible counts separately.
A receipt suggestion is ranked using available reference, amount, document-date,
and due-date evidence. Older prepayments can be found through manual search, and
missing dates are not treated as a mismatch.
Linked and possible documents appear in separate groups, with available invoice numbers,
amounts, dates, and match reasons for review. Choose **Refresh receipts** to repeat the
receipt and check-document searches; a suggestion is not proof of payment.
A matched transaction does not complete
the action. Open a receipt thumbnail to review
the document, or link or dismiss a suggestion. The Related tab remains available
for broader search and restoring dismissed suggestions. The score on a transaction
is a matching score, not a calibrated probability; open it for the signals.
Transaction confidence is **Low** below 70%, **Medium** from 70% to below 90%,
and **High** at 90% or above. Tyrion uses amount, payee, date, and account signals;
their weights depend on the deployed Tyrion version. A high score alone does not prove payment; candidates
within five score points can still be ambiguous. Exact payees show a check mark;
non-exact strong or partial payee similarities show a `~` icon, with the strength
explained in the score details. Unmatched payees have no match icon.
A reviewed Tyrion payee-to-correspondent mapping appears as an additional match
reason when the transaction payee matches the mapped payee. Account-scoped mappings
also require the transaction account to match. This corroboration does not change
Tyrion's numeric score or confirm the candidate.
Series settings can record an optional **Paid From** Tyrion account and expected
payment mode (Autopay, Manual, or Not applicable). Not set means the mode is
unknown or unrecorded; Not applicable means the series does not require payment.
The mode records intent, not payment evidence. Selecting Not applicable disables
Paid From; saving clears the series' Paid From setting without changing recorded
payments. Switching back before saving restores the previous selection.
**Find from recorded payments** suggests Paid From from posted payments already
recorded or confirmed for the series' documents; it does not search for new
transactions. Accounts from different payments are all listed with their supporting
documents, and OWL can fill the field only when the account name and masked suffix
match exactly one active Tyrion account. Nothing changes until you save, and finding
no account does not mean nothing was paid.
When a document belongs to exactly one series and account name and masked suffix
uniquely match available Tyrion account details, OWL displays transactions with
matching details first. This is only a hint: account identity is not verified,
other accounts remain visible, and Tyrion's scores and suggestions do not change.
Without usable account details or when membership or account details are ambiguous,
the ranked order described above remains. Tyrion's account signals may not include every account.
Transaction dates show their distance before or after the due date used in the
check, or the document date when no due date was supplied. Distances of 8–30 days
are highlighted in amber and those over 30 days in a stronger warning color, in
either direction. The indicator is advisory: other evidence can still support a
match, and it does not change the search, score, or action status. If the check's
reference date or transaction date is unavailable, proximity is unavailable.
When a transaction payee identifies a check number, OWL also looks for matching
Paperless check titles and check-number custom fields. These are suggestions to
review and link, not proof of settlement. Related search uses Paperless full text
and text, URL, monetary, integer, float, and date custom fields; numeric searches also look up
the document ID. Filters start empty and can be used to narrow the results.

The workspace keeps posted, pending, multiple-match, no-match,
source-unavailable, stale, conflict, and possible-double-payment results distinct. It
labels partial payments as recorded only when recorded posted coverage supports it.
Linked evidence appears separately from transaction search results, with its link
origin and source status; if the linked amount differs, both amounts are shown. A
posted candidate does not complete the action automatically. The operator must choose
the matching transaction; its match button records the choice without another dialog.
Posted and pending payments can be recorded without completing the action or rejecting
other candidates. OWL shows when
recorded posted payments cover the expected amount; the operator separately decides
whether to mark the action done. Linked payment evidence includes both automatic and
user-linked records, including receipts and transactions from earlier checks; a
linked receipt is evidence, not proof that a transaction was confirmed. Conflicting
evidence, possible double payments, and receipt links are not confirmation of settlement.
For conflicting evidence, **Not a match** rejects an individually reviewable
transaction for this obligation without changing other obligations.
Dismissed transactions can be restored using **Undo**. When multiple transactions
are shown, **None of these** dismisses all reviewable suggestions, not recorded payments.
The operator may confirm a transaction even when it is already linked to another
action or other payment evidence conflicts; OWL warns about the existing link or
evidence and records the user's choice without removing the other link. This supports
duplicate or split actions while keeping the relationship visible for review. Reviewable
stale results and possible additional payments can also be recorded with a warning.
OWL explains remaining blocks, such as a missing review record or invalid amount,
currency, or transaction status.
Use the primary transaction search button to search and independently refresh tags.

For an open `PAY` action, a Paperless `PAID` tag is separate, advisory evidence:
OWL displays the tag and lets the operator mark the action done or dismiss
the suggestion. It never completes an action automatically or verifies a transaction.
The tag is refreshed when the action is opened, when payment is checked, and by the
background scheduler in batches of up to 10 open payment documents every 15 minutes.
The last check time and any unavailable state are shown; a failed refresh retains
the last known evidence. Observing the tag removed and then reapplied allows a dismissed
suggestion to return. Removing the tag does not reopen a completed action.

Keep `PAID` out of the configured monitored intake tags if it must remain on the
document: OWL can remove monitored tags when an action is resolved.

### OCR summary

Action Review uses the same OCR tab as Inbox Review. It summarizes OWL's
authoritative overall assessment, overlay/readability and machine-extraction
scores, scorer freshness, candidate or resolution state, top reasons, page
profile, and current searchable text. A missing corpus assessment is created
automatically from the selected document's existing Paperless OCR text, and
the text preview stays collapsed until requested. **Inspect OCR** opens the full page and
candidate comparison workflow in the same Action Review context. The action
document rail collapses but remains recoverable, and **Return to review**
restores the selected action, document, and OCR tab. Candidate selection opens
synchronized current-versus-candidate Visual, Text diff, and Page findings
views alongside persistent score, provenance, blocking-finding, freshness, and
downstream-invalidation evidence.

OCR candidate acceptance and OCR analysis are document-text operations. They
do not complete, dismiss, or otherwise change the selected action lifecycle.

The same summary and focus inspector are used for the **OCR** review type in
**Needs Review**, which is the daily operational OCR queue. The **OCR Quality**
page remains the analytics and administration surface for distributions,
calibration, scoring runs, scorer versions, and freshness.

## Action Lifecycle

Actions follow a clear lifecycle from detection to resolution:

```mermaid
stateDiagram-v2
    [*] --> pending: Document classified
    pending --> completed: Done
    pending --> snoozed: Remind me later
    pending --> dismissed: Won't do
    pending --> not_an_action: No action needed
    acknowledged --> completed: Done (legacy state)
    acknowledged --> snoozed: Set reminder (legacy state)
    snoozed --> pending: Snooze expired
    completed --> [*]
    completed --> pending: Undo completion
    dismissed --> [*]
    not_an_action --> [*]
```

| Status | Meaning | Remains in queue? |
|--------|---------|-------------------|
| `pending` | Not yet handled — needs attention | ✅ Yes (active) |
| `acknowledged` | Legacy state created by the removed Acknowledge action | ❌ No |
| `completed` | **Done** — user completed the real-world task | ❌ No |
| `snoozed` | **Remind me later** — returns tomorrow, next week, or on a selected date | ❌ No (resurfaces when the reminder expires) |
| `dismissed` | **Won't do** — this was a real task, intentionally declined | ❌ No |
| `not_an_action` | **No action needed** — OWL detected a task incorrectly | ❌ No (records classifier feedback) |

Completed actions remain visible in the shared document workspace as auditable
history. Undoing completion restores the active state and appends a corrective
event rather than deleting the original completion record.

### Document notes and history

Notes added in Actions belong to the Paperless document and are shared across
its actions. They are not Mission Control action updates. Document history
combines available Paperless notes with recorded OWL action events; other
Paperless audit history and events from before OWL recorded them are not shown.

Completing an action queues a Paperless note in the same transaction. The
`completion_note_projection` scheduler job retries safe failures while Paperless
writes are enabled. If a write's outcome is uncertain, OWL checks for its
completion reference but does not automatically send it again. Check Paperless
before using **Retry missing note**; Paperless does not provide an idempotency
key, so exactly-once delivery cannot be guaranteed. A reopened and subsequently
completed action creates a new completion note.

### Related documents and suggestions

**Related** opens with linked document cards. Document type and relationship are
separate badges; relationship colors also appear in the link selector. Amount,
document date and structured invoice number are shown when available. Checkmarks
indicate exact field matches, not approximate amounts or references inferred only
from titles. Confidence badges expand to show suggestion evidence.

Choose **Cards**, **List** or **Timeline** for linked documents. With more than
three items, linked documents and suggestions each have their own type and
relationship filters and sort controls. Linked cards can also group by document
type or relationship; Timeline remains chronological. Date gaps are highlighted
only at 60 days or more: a receipt before its invoice is red; other long gaps are
amber. Ordinary payment offsets remain neutral. **More → Run duplicate scan** is
a read-only check for additional candidates, not an automatic link or removal.

Linking remains server-confirmed, not optimistic. OWL saves the link before
projecting it to Paperless. Switching documents does not cancel a save; app-wide
notices retain the original document names, result and any sync failure. Closing
or reloading the browser while a save is unconfirmed prompts a warning. An
interrupted response is **Save not confirmed**, not proof that the link was lost:
use **Check status** to read OWL before retrying. Confirmed links remain saved even
when Paperless sync fails; **Retry sync** retries only the projection, without
creating another link. Pending and failed projections are stored in OWL and
remain visible after reloading. Payment evidence never completes a PAY action
automatically.

### Unavailable source documents

When a preview fails, OWL checks whether the document can still be read in
Paperless. The preview panel distinguishes an unavailable preview from a
document not found or inaccessible to OWL, denied permissions, failed Paperless
authentication, and temporary connection failures. A 404 does not prove deletion.
Use **Retry preview** or **Check in Paperless**; action metadata and outcomes remain
available.

For a missing or inaccessible source, choose **Link replacement**, paste a
Paperless document URL or positive document ID, and select **Check document**.
Inspect the returned title and Paperless link before confirming **Use as source
for this action**. Only the selected action's source changes. Its work, status,
amount, deadline, and history are retained, including the original document
reference. Linking does not mark a payment as detected or complete an action.

If the document was removed and the work is no longer needed, use the existing
per-action **Won't do** control, or **Mark all pending actions as won't do** in
the recovery panel. The bulk control requires confirmation and records
"Source document removed; work no longer needed." in each affected action's
history. It includes legacy acknowledged actions but leaves snoozed, completed,
and already-dismissed actions unchanged. Document removal never automatically
dismisses actions.

### Severity Tiers

Actions are bucketed into 3 display severity tiers (mapped from urgency):

| Severity | Urgency Source | Display Treatment |
|----------|---------------|-------------------|
| `critical` | CRITICAL | Red badge, top of queue, notification |
| `focus` | HIGH, MEDIUM | Amber badge, prominent placement |
| `safe` | LOW | Normal display, no special treatment |

The Actions panel shows each action's urgency and can sort the list by urgency
from highest to lowest. The default document order is unchanged. To correct
an action's urgency, choose **Edit Urgency**, select a level, and save the
action. OWL retains the correction during reanalysis.

### Recommended CTAs (Call-to-Action)

Each action includes an AI-recommended primary action button with optional deep links:

In **Do the work**, repeated destinations appear once even if they were extracted
more than once. Distinct destinations with the same label show their URLs so you
can choose the appropriate link. Review extracted links before opening them.

| CTA ID | Label Example | When Used |
|--------|---------------|-----------|
| `pay-online` | "Pay Online" | Bills with a payment URL |
| `call-provider` | "Call Billing" | Documents with a phone number |
| `email-provider` | "Draft Response" | Letters requiring a reply |
| `schedule-event` | "Add to Calendar" | Appointments, renewals |
| `sign-document` | "Sign Document" | Contracts, forms |
| `share-document` | "Share with Accountant" | Tax forms, shared docs |
| `review-document` | "Open & Review" | Policies, contracts |
| `open-document` | "View Document" | General viewing |
| `archive` | "Archive" | Already processed |
| `create-task` | "Create Task" | General to-do items |

CTAs can include a `url` (deep link to pay/sign/view) and/or `phone` number extracted from the document.

## User Flow

1. **Documents arrive** — Scanned mail, email attachments, or manual uploads land in Paperless with an `inbox` tag.
2. **OWL classifies** — On schedule or manual trigger, OWL fetches unprocessed documents and runs LLM classification.
3. **Actions appear** — Each document gets an action type, urgency score (1–10), and human-readable summary.
4. **User acts** — In Mission Control, review the queue sorted by urgency. Mark items done, set a reminder, decline the task, or tell OWL that no action was needed.
5. **Enrichment** — Classifications and status changes update Paperless custom fields for downstream filtering. Resolved documents have their configured intake tags removed by default.

In OWL's Actions view, the action-type filter distinguishes each supported type
and any additional type present in the queue. Editing an action preserves its
type unless you explicitly select a different one; unrecognized types remain
visible and can be edited without reclassifying them.

## API Reference

### Check System Health

```bash
curl http://service-005.example.invalid/api/queue/check
```

Returns connectivity status for Paperless and the LLM backend:

```json
{
  "status": "ok",
  "module": "action-queue",
  "read_only": false,
  "paperless": { "status": "ok" },
  "ollama": { "status": "ok", "model": "azure/gpt-4o-mini" }
}
```

### Run the Classification Pipeline

```bash
curl -X POST http://service-005.example.invalid/api/queue/run \
  -H "Content-Type: application/json" \
  -d '{"dry_run": false, "limit": 50}'
```

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `limit` | int | null | Max documents to process (1–500) |
| `dry_run` | bool | `true` | Preview without writing changes |
| `force` | bool | `false` | Reprocess already-classified docs |

:::warning
`dry_run` defaults to `true`. You must explicitly set `"dry_run": false` to persist classifications and enrich Paperless.
:::

The **Action Queue Operations** page provides the same behavior without constructing an
API request. Choose the configured source, all Paperless documents, one document, tags,
or a saved view. **Preview scope** lists the documents a forced run would analyze,
**Run new or stale** preserves normal freshness checks, and **Force rescan** reanalyzes
the entire selected scope after confirmation. All-document scans can be narrowed by
date, correspondent, document type, and a maximum document count.

Manual **Paperless relationship sync** retries are recorded in History and under
Action Queue Operations. Each record lists the relationships attempted, their Paperless
document IDs, and whether the relationship projection succeeded or failed. Counts are
relationships, not distinct documents. Only retries performed after this history was
introduced are available; an unfinished record may indicate an interrupted request.

### List Actions

```bash
curl http://service-005.example.invalid/api/queue/actions
```

Returns all pending actions sorted by urgency descending.

### Update an Action

```bash
curl -X PATCH http://service-005.example.invalid/api/queue/actions/42 \
  -H "Content-Type: application/json" \
  -d '{"status": "completed", "dry_run": false}'
```

Valid statuses: `completed`, `dismissed`, `pending`, `acknowledged`, `snoozed`, `not_an_action`.

When setting status to `snoozed`, include `"snoozed_until": "2026-08-01T09:00:00Z"`.

### Set a Reminder

```bash
curl -X PATCH http://service-005.example.invalid/api/queue/actions/42 \
  -H "Content-Type: application/json" \
  -d '{"status": "snoozed", "snoozed_until": "2026-08-20T09:00:00", "dry_run": false}'
```

Removes the action from the active queue until the specified date and time. Once
the reminder expires, OWL automatically returns it to Pending within one minute.
Queue reads also perform this promotion so reminders catch up after service downtime.

### Snooze an Action

```bash
curl -X POST http://service-005.example.invalid/api/queue/actions/42/snooze \
  -H "Content-Type: application/json" \
  -d '{"until": "2026-08-01T09:00:00Z"}'
```

Defers the action until the specified time. Use `GET /api/queue/actions/expired-snoozes` to find actions ready to resurface.

### Submit Feedback (False Positive / Misclassification)

```bash
curl -X POST http://service-005.example.invalid/api/queue/actions/42/feedback \
  -H "Content-Type: application/json" \
  -d '{"feedback_type": "not_an_action", "reason": "This is just an ad mailer"}'
```

| feedback_type | Meaning |
|---------------|---------|
| `not_an_action` | Document doesn't require any action (false positive) |
| `misclassified` | Wrong action type — provide `corrected_action_type` |
| `wrong_urgency` | Urgency level is incorrect |
| `wrong_amount` | Extracted amount is wrong |

Feedback trains the classifier over time and is stored for analysis.

### Pipeline Progress (SSE)

```bash
curl http://service-005.example.invalid/api/queue/progress
```

Server-sent events stream for real-time pipeline progress during a run.

## Configuration

### LLM Settings

OWL uses an OpenAI-compatible API via the Bifrost gateway:

```bash
LLM_BASE_URL=https://service-001.example.invalid/openai/v1
LLM_API_KEY=bifrost
LLM_MODEL=azure/gpt-4o-mini
```

:::tip
If the LLM is unavailable, OWL falls back to a **rule-based classifier** that uses document metadata (correspondent, tags, document type) to infer actions. Classification quality is lower, but the queue still functions.
:::

### Scheduling

Use the admin API to configure automatic runs:

```bash
curl -X PUT http://service-005.example.invalid/api/admin/schedules/action_queue \
  -H "Content-Type: application/json" \
  -d '{"enabled": true, "cron": "0 6 * * *"}'
```

### Write-Back Control

Set `WRITE_TO_PAPERLESS=true` to allow OWL to enrich documents with custom fields. When `false`, OWL operates read-only and actions exist only in OWL's database.

Use **Settings → Paperless → Metadata schema** to validate and provision the
complete active OWL metadata registry. The check covers durable document fields, action
status, and generic relationships, including **Date of Service End**. Expand **Review field
status** to see missing or incompatible fields. With Paperless writeback enabled, choose
**Set up complete metadata schema** to create missing fields or add required select options.
Resolve duplicate or incompatible fields in Paperless before setup.

The default document source, lookback, and resolution behavior are durable
settings under **Settings → Action Queue — Document Source**. Tag mode remains
available, but the recommended setup is a Paperless saved view such as
`OWL - Action & Payment Candidates`. This avoids treating `Inbox` as the sole
analysis boundary while still allowing intake tags to participate in the
view's filters.

Configured-source runs use an 18-month (`548` day) lookback by default. Existing
active actions remain eligible for source-change re-analysis outside that
window. Explicit document, all-document, custom date, tag, or saved-view runs
retain their operator-selected scope instead of silently applying the default
lookback.

When **Remove intake tags when resolved** is enabled (the default), OWL removes
the configured monitored tags after an action is completed, dismissed, or
classified as `not_an_action`. OWL uses the `Action Status` custom field for
workflow state and does not add a separate `Todo` tag. The Paperless `TODO` tag
is an exception: OWL never removes it as an intake tag, even when it is monitored.

Documents tagged `TODO` in Paperless appear in the pending Action Queue even
when no action exists. Open one to add an action manually or explicitly remove
the tag. Documents with active or snoozed actions remain represented by those
actions rather than a duplicate TODO entry. When the last action is marked Done
or Won't do, OWL offers the document for review and the tag can be removed
explicitly. Marking a document as not actionable does not remove its TODO tag.
TODO discovery reads the current Paperless tags independently of the configured
analysis source and lookback. Removing a tag requires Paperless writes to be enabled.

## Limitations

:::warning Current Limitations
- **Bulk operations** are defined in the API schema but not yet implemented in the UI
- **Learning from feedback** — user corrections (via `/feedback` endpoint) are stored but not yet used for model fine-tuning; feedback data can be exported for offline analysis
- **CTA deep links** — AI extracts URLs/phone numbers when available, but not all documents have parseable payment links
:::
