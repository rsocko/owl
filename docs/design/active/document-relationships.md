---
title: "Document Relationships"
sidebar_label: Document Relationships
sidebar_position: 6
---

# Document Relationships

*Status: Active implementation contract*

*Date: 2026-08-22*

## Outcome

OWL preserves distinct documents that describe the same obligation or sequence and links
them without classifying either document as a duplicate. A second, past-due, or final bill
notice remains available as evidence while increasing the priority of the existing
obligation for an explainable reason.

OWL is authoritative for relationships. Paperless receives a searchable projection, not
an independently editable source of relationship truth.

Document groups are a separate, tag-backed collection, not document relationships or
recurring series. Registering a Paperless tag identifies an OWL group; its descendants
contribute documents without automatically becoming groups. Paperless owns tag
membership, including changes made outside OWL. Adding or removing group membership
does not create or remove relationship edges. Closing a group hides it from OWL's
default group lists but leaves tags, documents, and relationships unchanged; selected
recognized subgroups can be closed separately. Matching can be disabled separately
after confirmation, but Paperless workflows or other tools may still apply the tag.

## Relationship contract

| Type | Direction | Meaning |
|---|---|---|
| `follows` | source → target | Source is a later notice or event for the same obligation |
| `supersedes` | source → target | Source replaces target as the current authoritative document |
| `supports` | source → target | Source supplies evidence for target without replacing it |
| `same_sequence` | symmetric | Documents belong to the same sequence with no stronger direction |
| `possible_duplicate` | symmetric | User linked documents that may be duplicates; no automatic action consolidation |
| `related` | symmetric | User identified a relationship that has no more specific type |

Reviewed recurring series are maintained in Sources as series membership, not as
new `same_sequence` pairwise links. Existing `same_sequence` links remain active and
retain their obligation behavior; they do not imply reviewed series membership.
The Related view suggests membership only when a different-period candidate points
unambiguously to one reviewed series; a matching invoice number prevents this
suggestion. Recent members load independently from Paperless for preview, and
confirming a suggestion is required before changing membership.
The document review banner links directly to the Related view. A suggested
member can be confirmed alone, or with an explicitly selected coverage period.
These are separate saves: if the period confirmation cannot be verified,
membership remains confirmed and the selected period is available for review.

Every active relationship stores source and target Paperless IDs, type, provenance
(`automatic`, `user`, or `imported`), confidence, deterministic reason codes, priority
adjustment and explanation, lifecycle timestamps, and optional source duplicate-pair ID.
Removing a relationship is a soft removal so history remains auditable.

Self-links are rejected. Repeated creation of the same active link is idempotent. The
reverse of a symmetric link is the same link. A document pair cannot have incompatible
active direction (`A follows B` and `B follows A`) or both `follows` and `supersedes`.
Duplicate classification remains in `document_duplicates`; relationships remain in
`document_relationships`.

## Deterministic notice detection

Automatic proposals use structured evidence only. The classifier:

1. requires a provider/correspondent match unless both documents contain the same
   conservatively resolved explicit reference;
2. requires at least one identity signal: exact invoice/claim number, a shared bounded
   title or OCR reference, exact masked account identifier plus close amount, or same
   service date plus close amount;
3. determines chronological direction from document/notice dates;
4. detects notice stage from bounded phrases: original bill, reminder, second notice,
   past due, final notice, collections, or disconnect;
5. emits `follows` when the newer document advances or repeats a notice stage, and
   `supersedes` only when explicit replacement/update language is present;
6. proposes automatic creation at confidence `>= 0.85`; lower-confidence results are
   review proposals and never mutate relationship state.

Reason codes and confidence components are returned and stored. Missing provider and
explicit reference evidence, or missing obligation identity evidence within one
provider, produces no proposal rather than a guessed link.

A receipt or explicit payment confirmation with matching obligation identity is a
directional `supports` relationship from the receipt to the invoice. Strong matches
are created during Action Queue analysis, attach the receipt to the existing obligation
as payment evidence, set payment-detected state, and suggest completion without settling
the obligation. Ambiguous matches remain review proposals. Manual relationship controls
offer **Payment receipt / evidence**, **Add to recurring series**, **Possible duplicate**,
and **Related document**. OWL can retain inferred `follows`, `supersedes`,
or `supports` semantics when a suggested link is accepted, so the simpler choice list
does not discard notice chronology or payment-evidence behavior. After a successful
payment-evidence match, OWL offers to mark the payable obligation done as a separate
user-confirmed action.

## Priority rules

Priority adjustment is a pure deterministic function:

| Trigger | Adjustment |
|---|---:|
| Reminder or second notice | +12 |
| Past due | +18 |
| Final notice | +28 |
| Collections or disconnect warning | +35 |
| Explicit supersession | +8 |
| Conflicting relationship evidence | +15 and Needs Review |

Only the highest notice-stage adjustment applies; compatible non-stage adjustments may
be added. The result is capped at 100. The API stores and returns the fired rules and a
human-readable explanation.

## Obligation and queue behavior

Relationship creation does not merge, archive, tag as duplicate, or otherwise alter
either Paperless document. For `follows`, `supersedes`, and `same_sequence`, the active
typed graph is the authoritative Action Queue consolidation input. Provider, invoice or
claim, and account evidence validates that the linked documents can safely share an
obligation; matching provider metadata alone never consolidates unrelated bills.

Each consolidated obligation has a stable hashed identity, one primary action, one
authoritative document, and an evidence timeline containing every preserved notice.
Direction selects the newest source document as authoritative even when documents arrive
out of order. Its balance and due date update the primary action. The highest
relationship priority adjustment deterministically raises risk and urgency, while all
fired rule codes and explanations remain available to the API and UI.

Additional action records are retained as suppressed audit history rather than deleted.
An acknowledged, snoozed, or completed primary action keeps its explicit lifecycle state
when a later notice arrives. Relationship creation and soft removal immediately rebuild
affected connected components, so a corrected or removed link can split obligations and
restore each document action's pre-relationship values.

Conflicting provider, invoice/claim, or account identities never merge. Each affected
action is routed to Needs Review with the conflict reason. Obligation recalculation also
records before/after audit events, including the triggering relationship ID.

## Paperless projection

The metadata registry defines an operational field:

- **Related Documents** (`documentlink`) contains directly related Paperless
  documents. Paperless renders these links bidirectionally, while OWL remains
  authoritative for relationship type and direction. It does not imply links between
  every pair of documents in the same obligation.
OWL no longer projects **Relationship Summary**, **Obligation ID**, or **Obligation Role**.
Existing values are left unchanged and the fields are not recreated by metadata setup.

Candidate discovery also extracts explicitly labeled invoice, claim, order, contract,
case, policy, account, and reference numbers from OCR text. Deterministic extraction is
augmented by the configured LLM, but identifiers are always resolved in code through a
bounded Paperless OCR substring search followed by case-insensitive whole-token
verification. References shorter than four characters, year-like values, ambiguous
references matching more than three documents, and searches exceeding 200 substring
matches fail closed. A resolved reference creates candidate evidence; it does not by
itself create a typed relationship.

Related discovery additionally checks EOBs against medical or uncategorized statements
and invoices across correspondents, using the existing medical matcher for a
review-only score. Provider is weighted when known, not a required identity.
The medical score is displayed separately from relationship confidence and does not
automatically create links. Search limits and unavailable source categories are
surfaced. Medical dates use the existing Date of Service as the start and an optional
Date of Service End; old single-date records are not rewritten.

Each successful create or removal rebuilds the link field for both affected documents from
OWL's active graph. Projection failure is explicit in the API response and audit state;
it does not roll back the authoritative OWL relationship. The next sync can safely retry
because projection is rebuilt, not incrementally appended.

When Admin Setup creates **Related Documents** for the first time, OWL marks every
active relationship projection pending so the existing relationship-sync repair action
can repopulate native links. Already-compatible deployments
are not requeued on every setup check.

When **automatic duplicate detection** is enabled, Paperless post-consumption automation
calls `POST /api/duplicates/document-ingested` with `{"document_id": 123}` after metadata
extraction completes. Delivery retries are idempotent: an existing relationship or
Needs Review item is reused, and an unsynced relationship projection is attempted again.
Automatic detection remains disabled by default and can be controlled through
`PUT /api/duplicates/settings`.

Historical maintenance is a separate, secondary operation:

- Every scan accepts a Paperless scope. The safe default reuses the configured Action
  Queue source (monitored tags or saved view). Explicit alternatives are one or more
  Paperless tags, a saved view, a document date range, or all Paperless documents.
  The all-documents option is intentionally advanced and always runs as a tracked
  background scan when applied.
- `POST /api/duplicates/scan/preview` evaluates the selected Paperless scope without
  creating relationships, duplicate pairs, Needs Review items, obligation changes, or
  Paperless projections. It reports the human-readable scope, discovered and
  metadata-eligible documents, bounded exclusion reason counts, candidate groups and
  pairs, reusable links, and review candidates.
- `POST /api/duplicates/scan/runs` starts one background application run and immediately
  returns its durable run ID. Repeating the same active scope attaches to that run
  without launching another worker. A different scope receives a bounded conflict that
  identifies only the active scope kind.
- `GET /api/duplicates/scan/runs/{run_id}` reports `queued`, `running`, `completed`, or
  `failed` state with aggregate progress, safe failure details, result counts, and a
  separate Paperless projection result. Paperless projection problems are partial
  success: core scan `failures` remain reserved for pair-processing failures because
  relationships are already durable in OWL.
- Concurrency is protected by one durable active slot. Repeated completed scans reuse
  existing relationship identities and review records rather than duplicating them.
- The synchronous `POST /api/duplicates/scan` endpoint remains available for compatible
  callers.

Discovery uses the shared Paperless client and bounded pagination. The scanner creates
deterministic indexes from the classifier's required structured evidence: normalized
provider/correspondent plus exact invoice or claim identity, account identity with a
close amount, or service date with a close amount. Only documents in compatible buckets
are compared, and document pairs produced by multiple keys are deduplicated. OCR content
for notice-stage phrases is fetched only for documents already present in candidate
pairs; it is never persisted in scan status or errors.

`GET /api/relationships/projection-health` reports pending, failed, and explicitly
not-intended projection counts plus the latest safe error. Projection intent is durable:
relationships created with `project_to_paperless=false` are excluded from reconciliation.
`POST /api/relationships/reconcile-projections` retries intended projections
idempotently and returns attempted, succeeded, failed, remaining, and per-relationship
errors. Projection work uses the API's canonical request-scoped Paperless client rather
than loading a separate statements configuration. Each document update is isolated, so
a failure marks relationships touching the affected document while
successful relationship projections remain synced. Stable categories distinguish
missing runtime configuration, incompatible custom-field schema,
and document update failures; detailed exceptions remain in server logs. OWL remains
authoritative when any Paperless retry fails.

Action Queue Operations validates the active projection schema, including **Related
Documents** (`documentlink`). Missing
fields/options can be provisioned when Paperless writes are enabled. Incompatible
existing fields, disabled writes, permission failures, and custom-field endpoint
failures are reported without exposing connector details. Legacy `RelatedDoc` is not a
projection field and is neither required nor recreated.

## UX

Duplicate review and the side-by-side comparison share one **Relationship** choice per
pair: Duplicate, a typed link, or Not related. Duplicate review shows the proposed type,
direction, evidence, confidence, and priority effect, and nothing is saved until the
reviewer confirms. Document context shows incoming and outgoing relationships and
supports removal. Uncertain or conflicting proposals appear in Needs Review.

The Orphans & Duplicates surface reveals a compact scope selector and non-mutating
preview inline before an applied run can start. Scope-specific controls are shown only
when relevant. It explains that documents are preserved and reports discovery,
eligibility, exclusions, candidate groups and pairs, relationships created or reused,
Needs Review items, conflicts, and failures. Empty, loading, validation, warning,
progress, completion, and failure states remain in the inline panel. The all-documents
warning is restrained and explains that the tracked scan may take longer.
Action Queue Operations exposes Paperless relationship retry as a repair action under
Backfill and repair, disabled when projection health has no pending or failed work. A
completed scan with projection trouble explicitly confirms that relationships are safe
in OWL and links directly to that repair surface.

### Visual projection contract

`GET /api/relationships/graph?action_id={id}` is the single read-only projection used
by the Action Queue Timeline and Graph views. Node IDs are namespaced durable IDs:
`obligation:{owl_id}`, `action:{owl_id}`, `document:{paperless_id}`, and
`payment-evidence:{owl_id}`. OWL owns obligation, action, payment-evidence, and every
edge identity. Paperless owns document identity and content.

The projection includes `represents`, obligation evidence, typed document-relationship,
and obligation-payment edges. Timeline order uses stored document/evidence dates with
durable creation time as a fallback; it never infers ordering from display labels.

Tyrion source records are represented only after OWL has persisted normalized,
privacy-bounded `PaymentEvidence` and `ObligationPaymentEdge` identities. Raw Tyrion
source references are not graph identities. Mission Control task nodes are omitted:
OWL exports Action Queue items but does not receive or persist a durable MC task ID.
Action nodes declare their MC projection, and the response returns an explicit
`mission_control_task_identity_unavailable` warning until that connector contract
exists. Display-name, amount, date, or text heuristics must not create cross-system
nodes or edges.

## Delivery order

1. Relationship model, conflict rules, lifecycle, and audit events.
2. Deterministic classifier and priority explanation.
3. Typed create/propose/query/remove API with Paperless projection result.
4. Duplicate-review link action.
5. Tests for second notices, direction, idempotency, conflicts, removal, audit, and
   preservation of both Paperless documents.
