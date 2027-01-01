---
title: "Inbox Quick Triage Plan"
sidebar_label: Quick Triage Plan
status: active
created: 2026-10-20
category: design
related:
  - "[Use Case Catalog and User Journeys](./use-case-catalog-and-user-journeys.md)"
  - "[Intake Triage and Action Routing](./intake-triage-and-action-routing.md)"
  - "[Document Relationships](./document-relationships.md)"
  - "[PDF Viewer](../proposed/pdf-viewer.md)"
---

# Inbox Quick Triage Plan

Plan for Journey 9 and use cases O-7 to O-10, W-12 to W-14, and L-7 to L-8.
Nothing here is implemented unless the "Today" column or the sequence table says
so.

## Decisions

| Topic | Decision |
|---|---|
| First priority | Faster single-document triage; within it, series matching, payment-to-invoice linking, and action extraction matter most |
| Replacing existing values | AI may correct values Paperless guessed, never values the operator set |
| Duplicate and pending payment notices | Low priority; extra noise |
| Bulk Inbox actions | Wanted for recurring catch-up loads, after the core triage work |
| Device | Desktop first |
| Auto-save | Operator edits save automatically; high-confidence AI values are applied but stay distinguishable and reviewable |
| "What is this?" | Multiple answers allowed |
| AI finishing later | Surfaces as a follow-up in Needs Review, not a separate queue; no interruption |
| Filing vs. confirming | Separate; a document can leave the Inbox before analysis finishes and be confirmed later |
| Payment notification after payment | Keep the document, mark it superseded |
| Multi-item statement | One action per account or loan; a statement can hold any number (example: Paperless document 11999, loans with their own loan numbers, payment schedules, amounts, and required due dates) |
| New vs. backlog | Operator-set "start fresh" date |
| AI on new documents | Runs automatically, with a setting to turn it off |

## Triage interaction

Agreed while reviewing the prototype
(`docs\mockups\inbox-quick-triage\index.html`).

- A compact quick-triage panel, with no required popup or OK step. Core metadata
  expands on demand, Keep answers are optional disclosure, and the primary
  choices and filing controls stay visible without scrolling.
- Choices save automatically. A failed save is shown, with retry.
- Suggestions appear in one consolidated list, not spread across tabs. Each
  selected answer can trigger its suggestions on its own, including an
  AI-selected answer the operator has not yet accepted.
- "No matches" and "analysis still running" look different, as does analysis
  being unavailable.
- Late results never interrupt or overwrite the operator's choices.
- Needs Review shows triage follow-ups across filed and unfiled documents, and
  can be viewed **By document** (outstanding decisions grouped) or **By
  decision**. Each decision is resolved independently.

### Series suggestions

- Dismissing a candidate or choosing "Not a series" is not permanent. OWL may
  suggest it again when new evidence or changed series rules support it.
- A confirmed series is never replaced silently; switching shows an inline
  warning first.

## "What is this?"

Proposed answers, to be refined with real documents. AI preselects them. A
document can have several, across groups and within one. For example, a card
statement can be **Pay** + **Statement** + **Series A**. Only "nothing" excludes
the other actions.

| Group | Answers | What OWL then asks for |
|---|---|---|
| What I need to do | Pay, reply or submit, sign, schedule, renew or cancel, review, nothing | Due date; amount and payee for Pay |
| Money (what part it plays in a payment; skip if not about money) | See the subtypes below | Depends on the subtype |
| Belongs with | A series, a group or project, another document (updates, replaces, supports) | Candidate series, groups, or documents |
| Keep | Reference, tax record, warranty, legal or identity record, duplicate, junk | Tax year where relevant |

These record OWL intent. They map to Paperless type or tags only where
configured, not into a second filing taxonomy. "Duplicate" and "junk" never
delete anything.

### Money subtypes

Each subtype is a one-tap chip (all six in two rows), visible without opening a
menu, with a keyboard
shortcut and preselected by AI. Picking it starts the OWL step straight away.

| Subtype | OWL does | You confirm |
|---|---|---|
| Bill or invoice | Extracts amount and due date; proposes a Pay action, or watches for the payment if the series is on autopay; looks for a payment already received | Amount, due date, action |
| Statement | Matches the series; extracts balance, amount due, and due date, one item per account or loan | Series, items, which need paying |
| EOB or claim | Extracts patient, provider, service dates, and amounts; runs medical bill matching | The matching bill |
| Proof of payment | Extracts amount and paid date; proposes the bill or invoice it pays; no Pay action | The link, and part or full payment |
| Payment notice (pending or scheduled) | Links it to the bill as expected payment, not counted as paid | The link |
| Money owed to me | Extracts amount and source; proposes a follow-up such as deposit or confirm receipt, without assuming it is still needed | Whether to track it |

Several can apply. A bill stamped paid is **Bill** + **Proof of payment**, so
OWL records the payment and proposes no Pay action. OWL only proposes: a tap
never marks anything paid or complete, or confirms a link.

### Group or project

A series is something that recurs. A group is a finite set around one matter,
such as a car purchase, a claim, or a renovation. This uses the existing
tag-backed Document groups, not a new project concept.

- One tap shows open groups, recently used first, with search and **New group**.
- AI suggests a group from its existing documents (correspondent, dates,
  reference numbers, content). The operator accepts before the tag is added.
- A document can be in several groups. Closed groups are not suggested.
- The same choice applies to a selected handful of documents.
- A new group can prompt OWL to suggest other documents that belong in it.

**Other** is always available, alone or with other answers, and takes a short
free-text note. OWL saves the note with the document and the answers chosen.
Review the notes from time to time: recurring ones become new answers, rename
existing ones, or reveal a missing step. Promoting an answer is a deliberate
change, not automatic, and the original note is kept.

## Today

| Need | Today |
|---|---|
| Core and custom metadata editing | Inbox and document details |
| Save and advance | Inbox save-and-next; `/mobile-triage` |
| AI actions with human review | Action Queue and Needs Review; analysis runs on a schedule (8:00 and 14:00 by default), and on arrival once the [Paperless webhook is set up](../../guide/paperless-arrival-analysis.md) |
| Extraction without correct metadata | Yes. Title and correspondent are hints only. Series matching does depend on them |
| Parallel processing | Paperless ML and AI suggestions run concurrently, as does batch metadata extraction (up to 4 at once) |
| Editing while AI runs | Yes. Unrelated edits no longer block applying extraction |
| Learning from corrections | `extraction_corrections` records confirmed and corrected values; actions record human review |
| Bulk edits | Correspondent, type, storage path, tags, custom fields; one operation, up to 100 documents |

## Design

### Value provenance

Paperless does not record whether a person or AI set a value, so OWL keeps a
ledger keyed by document and field: value, source (operator, AI, rule),
confidence, source quotation, applied time, and reviewed time.

- A value later changed in Paperless no longer matches the ledger and is treated
  as the operator's.
- The UI marks unreviewed AI values and offers "accept all on this document",
  per-field correct and revert, and a filter for documents with unreviewed
  values.
- Accept and correct outcomes feed `extraction_corrections`.

### Auto-apply gate

Precedence is: operator value, then AI value supported by document and OWL
evidence, then the Paperless ingestion guess. AI may fill an empty field, or
replace a value the operator has neither set nor confirmed, such as the title,
date, correspondent, or type Paperless assigned on ingestion.

- Replacing needs a higher bar than filling, for example agreement with the
  matched series or known correspondent.
- The previous value is kept, shown beside the new one, and restorable.
- On filed or confirmed documents, AI only proposes.
- AI never creates a new correspondent or type on its own.
- To tell Paperless guesses from operator edits, OWL snapshots values on
  arrival and treats later outside changes as the operator's. Paperless
  document history may identify earlier edits; this needs verification. Until
  then, an edit made before OWL first sees a document looks like a guess.

Values must pass format validation and either:

- extracted values: confidence is at or above a configurable threshold and the
  quotation appears in the document text; or
- native metadata (Paperless suggestions carry no confidence): an agreement
  rule, such as ML and AI proposing the same value.

Model confidence is self-reported, so start conservative and adjust per field
from the measured accept rate. That is how automation grows more trustworthy.

### Concurrency

Implemented (#934). Applying extraction checks each target field: it is applied
when the field has not changed since extraction and the document text is
unchanged. This lets the operator edit metadata while AI runs.

### Order within one document

Correct core metadata first, then match the series, then extract actions and
details, then propose the invoice for a payment. Each step improves the next,
but text extraction does not wait for the others. A changed correspondent or
series re-runs the dependent steps.

### Series, payment, and action gaps

| Area | Today | Needed |
|---|---|---|
| Series | Membership is managed from relationship panels | Propose the series during intake; fill type, usual amount, and title from it |
| Payment to invoice | A receipt is matched to an open payment action; documents can be linked by hand | A visible intake step that proposes invoices, including ones with no open action, with search as fallback |
| Actions | Scheduled analysis; the prompt favors one action per document | Extract on arrival or on demand, infer from the series, and create one action per item on multi-item statements |

### Adding several payments by hand

Confirmed design, not yet built. It uses the existing form, with no multi-item
mode, wizard, allocation controls, or schedule editor, and no "obligation"
wording.

- **Add action → Pay →** amount, pay-by date, optional Loan/account ID **→
  Save**.
- **Add another payment** carries over only the payee; amount, date, and ID start
  blank.
- The first payment may be prefilled with the statement amount. Prefill never
  overwrites an entered value or copies the statement total to later payments.
- The same form adds or corrects the ID on an existing action.
- Each payment saves and completes independently.

### Tyrion transaction evidence

Transactions are evidence alongside invoices and receipts. Analysis on arrival
should search Tyrion for each Pay action, and for a bill, statement, or proof of
payment with no Pay action when payee, amount, and date are known. Triage shows
candidates with the other suggestions; late results surface in Needs Review.

A candidate never records or confirms a payment, creates an action, or completes
one. "Not checked" (Tyrion unconfigured or unavailable) looks different from "no
match found". Today arrival analysis does not search Tyrion, and the optional
scheduled refresh covers only existing Pay actions.

### Analyze on arrival

A Paperless webhook now runs action analysis on new Inbox documents, on by
default and switched off with `OWL_ANALYZE_ON_ARRIVAL`. Still to do: queue
suggestions and extraction on arrival, and the rest of the event-driven work in
#81, #574, and #67. Running on arrival sends document text to the configured AI
provider without a click.

## Sequence

Sizes are relative: S, M, L.

| Phase | Item | Size | Priority | Related issues |
|---|---|---|---|---|
| 0 Foundations | Per-field conflict check and concurrent extraction (done) | S | High | #934 |
| 0 | Analyze new documents on arrival (action analysis done) | M | High | #81, #574, #67 |
| 1 Series, actions, payments | "What is this?" chips that drive visible fields | M | High | #935, #300 |
| 1 | Series match at triage and fill from series | M | High | #945, #818, #795 |
| 1 | Extract actions and details, including one per item | L | High | #943 |
| 1 | Find the invoice for a payment | M | High | #944, #271, #923 |
| 1 | Tyrion transaction evidence on arrival and in triage | M | High | #956 |
| 1 | Add to a group or project, with suggestions | M | Medium | #947 |
| 2 Faster triage | Value provenance ledger | M | High | #933 |
| 2 | Auto-apply and correct values, AI markers, review filter | M | High | #938 |
| 2 | Auto-save, Needs Review follow-ups, compact actions and keyboard flow | M | High | #936, #861, #863 |
| 2 | New vs. backlog split by start-fresh date | S | High | #940, #857 |
| 3 Catch-up bulk | Inbox selection with bulk edit, AI run, and add action | M | Medium | #942 |
| 3 | Variable-based bulk titles | M | Medium | #903 |
| 3 | Multi-tag bulk edit and recovery | S | Medium | #882, #726 |
| 4 Evidence | Highlight and zoom to source evidence | L | Medium | #926, #927, #928 |
| 4 | Learned field locations per series or correspondent | L | Low | #134 |
| 5 Payment noise | Duplicate payment evidence warning | S | Low | #925, #783 |
| 5 | Payment notification superseded by receipt | M | Low | |

Phase 1 proposals are accepted by the operator, so they do not wait for the
provenance ledger. Automatic writing in Phase 2 does. AI values show their
source quotation, so evidence is checkable before highlighting exists.

Alongside these phases: the daily operating path (#939), the deliberate cleanup
path (#937), and trust and noise work (#857, #871, #922, #817, #923). See
Product priorities in the
[use case catalog](./use-case-catalog-and-user-journeys.md#product-priorities).

## Risks

- A wrong auto-applied amount or due date looks authoritative. Mitigation:
  visible AI marker until reviewed, and the same marker on actions using it.
- Auto-save makes accidental edits persist. Mitigation: visible saved state and
  undo.
- Per-item actions must not double count a statement total in payment coverage.
- The account identifier, amount, and due date custom fields hold one value per
  document. For multi-item statements the per-item values live on OWL actions.
