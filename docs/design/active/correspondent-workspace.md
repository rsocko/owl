# Correspondent workspace

Approved design for the day-to-day correspondent page
([#698](https://github.com/rsocko/owl/issues/698)).

- Interactive mockup: [`correspondent-overview.html`](../../../mockups/sources-expectations/correspondent-overview.html)
  (open the file locally; fictional data, nothing is saved). The mockup is the
  design reference, not a record of what shipped: see
  [Not built](#not-built).
- User behavior: [Statement tracking guide](../../guide/statement-tracking-guide.md)
- Related: [Sources, expectations and coverage](document-sources-expectations-and-coverage.md),
  [Correspondent intelligence and acquisition](correspondent-intelligence-and-acquisition.md)

## Goal

One page that answers, in order: what needs doing with this correspondent, what
is filed here, and how it is set up. It covers series documents and everything
outside a series, such as receipts that no bill claims.

## Layout

1. Header with compact links to documents, series and relationships.
2. **To do** cards: missing and due periods, unpaid bills, unlinked receipts, reviews.
3. **Filed here**: a view switch (Desk, Ledger, Amounts) and **Show amounts**.
   Desk puts Series beside Loose documents. Ledger and Amounts use one column.
4. Context: correspondent settings, Tyrion relationships, recent activity.

Loose documents and the series replace the earlier "Recent documents" list.
The cards retain sorting and paging for large real-world queues. Their count is
limited to loaded sources and is not a claim that no other work exists.
Priority places actions and payment reviews first by due date (undated last),
with urgent actions first when dates match, followed by coverage and other
reviews. Missing and due coverage comes before other coverage. Coverage dates
describe expected periods rather than payment deadlines.

## Views

| View | Question it answers |
|---|---|
| Desk | What is the latest thing in each series, and is anything wrong? Each series is a stack of paper. |
| Ledger | Which periods are covered? One slot per period, with actions on a ledge above the month. |
| Amounts | How are statement amounts moving? |

## Where actions appear

A payment action is shown in To do, on its series, and on the ledge above its
month, and indicated on the document. All of them lead to the same Action Queue
record.

- **Paid is the user's decision.** Coverage of the amount by receipts never
  completes a PAY action. The Paid stamp appears only after the user marks the
  action paid, and Undo is offered.
- A linked receipt is evidence, shown as a receipt badge. It is neither payment
  nor completion. A receipt with the same amount and currency is only suggested.
- A receipt that belongs to no bill can be marked standalone.

## Period colors

The same meaning applies to series chips, timelines, ledger slots and status
badges on this page.

| Meaning | Color |
|---|---|
| Missing | red |
| Due now or unverified | amber |
| Upcoming | blue |
| Matched | green |
| Skipped or not evaluated | grey |

Hatching marks a possible match: a document is proposed but not confirmed. An
unmonitored series is not reported as having nothing missing.

## Amounts

An amount can be read, awaiting review, absent from the document, or have no
successful extraction result. **Amount not extracted** means there is no saved
amount and no successful metadata extraction result recorded; an earlier
attempt may have failed. It does not describe whether the person opened the
document. These amounts are left out of averages. **Extract amount** opens the
existing metadata review with that document selected; extraction can suggest
other fields and runs or saves nothing until the user chooses to proceed. An
open review is preserved until closed. Amounts are not proof of payment.

Stacked sheets animate only while the document list or preview is loading;
they stop on success or failure, and remain static with reduced motion.

## Loose documents

Documents outside every series, paged six at a time, with search, type and
receipt filters. **Suggest where these go** (called "scan" in early mockups)
looks for series candidates and animates while it works. It proposes only;
membership changes after the user confirms, and membership does not confirm a
covered period.

## Expected statements

When a period is due, nothing is pending and the series has an acquisition
source, the page says how to get the statement:

| Acquisition | Prompt |
|---|---|
| Portal download | Ready to download |
| Email | Check email |
| Post | Waiting for mail |
| Anything else | In receipt window |

The prompt shows the source's saved instructions. It reflects the expected
window, not knowledge that the sender has published anything.

## Motion

Stamping and suggestion scanning are the only decorative motion, and both are
disabled under `prefers-reduced-motion`.

## Data

- `GET /api/sources/{id}/activity` includes `bills`: the PAY actions with
  amount, due date, status and linked receipt documents.
- `GET /api/sources/{id}/desk` returns standalone document IDs and, per
  document, whether extraction has been attempted and left an amount to review.
- `PUT` and `DELETE /api/sources/{id}/standalone-documents/{documentId}` record
  the standalone decision in OWL. Nothing is written to Paperless.

## Not built

- Automatic statement download. The page only prompts.
- Applying this treatment to the Series and Coverage pages. The Series page is
  being redesigned separately and should adopt the same color meanings.
- Sample-data scenarios in the mockup have no production counterpart.
