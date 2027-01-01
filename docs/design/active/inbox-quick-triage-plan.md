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
Nothing here is implemented unless the "Today" column says so.

## Decisions

| Topic | Decision |
|---|---|
| First priority | Faster single-document triage |
| Device | Desktop first |
| Auto-save | Operator edits save automatically; high-confidence AI values are applied but stay distinguishable and reviewable |
| "What is this?" | Multiple answers allowed |
| AI finishing later | "Ready to confirm" queue; no interruption |
| Payment notification after payment | Keep the document, mark it superseded |
| Multi-item statement | One action per account or loan (example: Paperless document 11999, two loans with separate IDs, amounts, and paid dates) |
| New vs. backlog | Operator-set "start fresh" date |

Open: which other "what is this?" answers are needed (tax record, duplicate,
junk). "Reference only" is a proposed fourth answer.

## Today

| Need | Today |
|---|---|
| Core and custom metadata editing | Inbox and document details |
| Save and advance | Inbox save-and-next; `/mobile-triage` |
| AI actions with human review | Action Queue and Needs Review; analysis runs on a schedule (8:00 and 14:00 by default), not on arrival |
| Extraction without correct metadata | Yes. Title and correspondent are hints only. Series matching does depend on them |
| Parallel processing | Paperless ML and AI suggestions run concurrently; batch metadata extraction is sequential |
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

A value is applied automatically only when the field is empty, the operator has
never corrected it, it passes format validation, and either:

- extracted values: confidence is at or above a configurable threshold and the
  quotation appears in the document text; or
- native metadata (Paperless suggestions carry no confidence): an agreement
  rule, such as ML and AI proposing the same value.

Model confidence is self-reported, so start conservative and adjust per field
from the measured accept rate. That is how automation grows more trustworthy.

### Concurrency

Applying extraction currently fails if the document changed after extraction
ran. Replace the whole-document revision check with a per-field check: apply
when the target field is still empty and the document text is unchanged. This
lets the operator edit metadata while AI runs.

### Analyze on arrival

Detect new Inbox documents and queue suggestions, extraction, and action
analysis. Reuses the event-driven work in #81, #574, and #67; polling is an
acceptable first step. Running on arrival sends document text to the configured
AI provider without a click, so it needs an explicit setting.

## Sequence

Sizes are relative: S, M, L.

| Phase | Item | Size | Priority | Related issues |
|---|---|---|---|---|
| 0 Foundations | Value provenance ledger | M | High | #933 |
| 0 | Per-field conflict check and concurrent extraction | S | High | #934 |
| 0 | Analyze new documents on arrival | M | High | #81, #574, #67 |
| 1 Quick triage | "What is this?" chips that drive visible fields | M | High | #935, #300 |
| 1 | Auto-apply high-confidence values, AI markers, review filter | M | High | #938 |
| 1 | Auto-save, Ready to confirm queue, larger actions and keyboard flow | M | High | #936, #861, #863 |
| 1 | New vs. backlog split by start-fresh date | S | High | #940, #857 |
| 2 Payment accuracy | Duplicate payment evidence warning | S | High | #925, #783, #923 |
| 2 | Payment notification superseded by receipt | M | Medium | #271 |
| 2 | One action per item on multi-item statements | M | Medium | |
| 2 | Series match at intake and fill from series | M | Medium | #818, #795 |
| 3 Backlog bulk | Variable-based bulk titles | M | Medium | #903 |
| 3 | Bulk add action with AI extraction | M | Medium | |
| 3 | Multi-tag bulk edit and recovery | S | Medium | #882, #726 |
| 4 Evidence | Highlight and zoom to source evidence | L | Low | #926, #927, #928 |
| 4 | Learned field locations per series or correspondent | L | Low | #134 |

Phase 1 shows the source quotation beside each AI value, so evidence is
checkable before highlighting exists.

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
