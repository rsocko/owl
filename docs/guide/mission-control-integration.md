---
title: Mission Control Integration
sidebar_label: Mission Control Integration
---

# Mission Control Integration

Mission Control (MC) reconciles OWL Action Queue items through the flat-array
connector API. OWL remains the source of truth for document actions and applies
every lifecycle mutation to its database before writing the Action Status back
to Paperless-ngx. Successful Paperless writes update `last_synced_status`;
resolved statuses also remove configured intake tags when that behavior is
enabled.

MC owns cross-system prioritization only. OWL owns classification, readiness,
document/Paperless metadata, lifecycle transitions, and correction history.

## Payment reconciliation review

OWL owns the durable relationship between an Action Queue obligation and normalized
payment evidence. Paperless remains the canonical artifact store, Monarch remains the
transaction authority, and Tyrion supplies bounded native receipt evidence or a Bill
Matching v2 decision. Receipt evidence never proves settlement. A posted transaction
candidate also remains evidence until the user explicitly confirms it.

Configure OWL's active Tyrion connector with:

- `OWL_TYRION_BILL_MATCHING_URL`, normally
  `http://tyrion/api/connector/v1/bill-matches`;
- `OWL_TYRION_API_TOKEN`, the server-only bearer token shared by OWL's Tyrion
  clients; and
- `OWL_TYRION_BILL_MATCHING_CONNECTOR_REF`, an opaque source identity persisted with
  normalized evidence.

When a Tyrion connection is saved in OWL Settings, payment checks use that connection
instead of the deployment URL and token. Payment requests use a maximum timeout of
30 seconds. Settings tests the saved connection and displays OWL-to-Tyrion
connectivity separately from the bridge's Monarch authentication state. The latter
is a session check, not a live transaction query; demo mode is identified explicitly.
Settings retains the start time and OWL-to-Tyrion result of the last connection test.
The Monarch session result is shown only in the current Settings session. The
document-signals snapshot date is separate from the connection test. Use **Sync
document signals** in Settings to request the latest snapshot; its source date may
remain unchanged if Tyrion has no newer snapshot.

OWL sends Tyrion `contractVersion: "2.0"` with the bill reference, payee, expected
amount/currency, due or bill date, optional reference, and
`accountScope: "configuredEligible"`. Tyrion owns the eligible-account configuration.
OWL never sends or projects unrestricted account IDs.

### Dockhand token cutover

OWL uses one Tyrion credential for both Bill Matching and receipt delivery. In
the OWL Dockhand stack:

1. Add `OWL_TYRION_API_TOKEN` with Tyrion's existing `BRIDGE_API_TOKEN` value.
2. Remove `OWL_TYRION_BILL_MATCHING_API_TOKEN`.
3. Remove `OWL_MONARCH_DELIVERY_TYRION_API_TOKEN`.
4. Redeploy OWL after saving the environment changes.

The removed names are not accepted by OWL. Keep `BRIDGE_API_TOKEN` configured in
Tyrion itself; only OWL's environment variable name changes.

`GET /api/action-queue/actions` adds a versioned `payment_check` projection to eligible
`PAY` actions. Its state is one of `unchecked`, `checking`, `posted_match`,
`pending_match`, `multiple_matches`, `no_match`, `partial_payment`,
`source_unavailable`, `stale`, `conflict`, `possible_double_payment`, or `confirmed`.
Decision-grade candidates contain only payee, actual amount/currency, transaction date
and state, account display name and masked last four, confidence, score/rank, match
reasons, and optional receipt association. Search context is bounded to the date and
amount tolerances, source/search timestamps, and account/candidate counts.

Eligible actions expose these OWL-owned source actions:

- `check_payment` — `POST /api/action-queue/actions/{id}/check-payment`
- `confirm_payment` — `POST /api/action-queue/actions/{id}/confirm-payment`

Each action carries an opaque `revision` and stable `idempotency_key`; callers echo both
in the JSON body. Missing or stale revisions fail explicitly with `409`. Confirmation
is offered only for a posted match. It confirms the selected OWL evidence and returns
the refreshed action without completing it. The operator marks the action done
separately. Pending or ambiguous candidates can be reviewed using the candidate review
operation. The former `confirm-payment-and-complete` endpoints return HTTP 410; callers
must refresh the source actions and use the new operation.

All payment-review routes require `Authorization: Bearer
<OWL_MISSION_CONTROL_API_TOKEN>`. List active exceptions with:

```http
GET /api/mc/v1/payment-reconciliation-reviews?active_only=true&limit=100&offset=0
```

Read one aggregate, including immutable relationship history, with:

```http
GET /api/mc/v1/payment-reconciliation-reviews/{id}
```

The strict response contains the review ID and revision, exception and attention
states, a bounded obligation coverage summary, one privacy-scoped evidence summary,
safe OWL deep link, and allowlisted `source_actions`. It excludes canonical document,
receipt, and transaction source references; OCR; filenames; email content; line items;
account identifiers; signed URLs; bytes; credentials; and upstream payloads.

Invoke an allowlisted action at:

```http
POST /api/mc/v1/payment-reconciliation-reviews/{id}/actions
Content-Type: application/json

{
  "contract_version": "1.0",
  "action": "confirm",
  "expected_revision": 4,
  "idempotency_key": "mc:payment-review:example:confirm",
  "evidence_id": "evidence_opaque",
  "allocated_amount_minor": 12550
}
```

Actions are `confirm`, `reject`, `replace`, `clear`, `defer`, `reopen`,
`mark_not_applicable`, `deliver_attention`, and `acknowledge_attention`. Every mutation
requires the current `expected_revision` and a durable `idempotency_key`. A stale
revision or key reused with another payload returns `409`. Retrying the same key and
payload returns the prior authoritative result with `idempotent=true`.

OWL appends an immutable event and performs an authoritative local read-back before
returning success. `deliver_attention` records the Mission Control delivery reference;
`acknowledge_attention` records delivery acknowledgement. Mission Control snooze or
dismissal is never represented as payment settlement.

Review states include unmatched, ambiguous, source unavailable, projection failed,
stale, conflict, not applicable, partial payment, and double payment. Multiple posted
payments may cover one obligation. Evidence beyond a settled obligation creates a
double-payment review instead of reopening, completing, or deduplicating anything.

## Payee and document review

The versioned payee-review contract requires
`Authorization: Bearer <OWL_MISSION_CONTROL_API_TOKEN>` on every request. It is
additive to the existing Action Queue connector.

Set `OWL_TYRION_PAYEE_CONNECTOR_REF` to the one opaque connector identity that
OWL may synchronize. Callers select only an opaque replay generation; they
cannot use OWL's stored Tyrion credentials to select another connector.

This is the exact `connectorRef` of the committed Tyrion Finance Insights
transaction-history generation used for payee patterns, not the Tyrion URL or
OWL's bill-matching connector reference. Obtain it from the history-generation
publisher or the exact namespace of an existing successful payee synchronization.
OWL never selects a namespace automatically. Saving a Tyrion URL/token does not
change this setting. Set the
environment value and restart OWL; recreate a container when changing its
environment. Keep the existing namespace when retaining reviewed mappings.

Synchronizing current document signals is not sufficient: their generation can
contain no transaction history. A new namespace does not inherit old mappings.
No browser namespace-registration or namespace-discovery API is provided by this
contract. Payee synchronization still requires an operator-selected committed
`sourceGeneration`. This setup is for reviewed mappings and payee synchronization,
not unmapped payment search: Tyrion bill-match v3 with
`unmappedSearchSupported: true` supports **Find more** without `connectorRef` or
reviewed payee references.

OWL consumes Tyrion's read-only `PayeePatternProjectionV1` replay endpoint:

```http
GET /api/connector/v1/payee-patterns/{sourceGeneration}?connectorRef={connectorRef}
```

The projection supplies opaque `payeeRef` identity and privacy-bounded
recurrence evidence. OWL never ingests raw transactions, never matches identity
by `displayName`, and never converts financial recurrence classifications or
interval evidence into document cadence. OWL derives a stable local review ID
from its Paperless deployment identity, Tyrion connector identity, and opaque
payee identity; the source `payeeRef` is not exposed to Mission Control.

### Reconcile the review queue

```http
GET /api/mc/v1/payee-document-reviews?status=all&limit=100&offset=0
```

`status` accepts `all`, `unreviewed`, `reviewed`, or `inactive`. Each item
contains the bounded Tyrion evidence, OWL `document_decision`, zero or more
reviewed mappings and expectation IDs, an `owl_deep_link`, and these
`source_actions`:

- `set_mapping` — `PUT /api/mc/v1/payee-document-reviews/{id}/mapping`
- `mark_no_documents_expected` —
  `POST /api/mc/v1/payee-document-reviews/{id}/no-documents-expected`

The mapping action accepts:

```json
{
  "mappings": [
    {"account_candidate_id": null, "correspondent_id": 42}
  ],
  "expectation_ids": [],
  "notes": "Reviewed in Mission Control."
}
```

`account_candidate_id` is optional and, when present, references OWL's stable
V1 `accountStatementCandidate` ID. It is not a display name or a raw financial
account identifier. `expectation_ids` supports zero or many OWL document
expectations. The action records `document_decision=documents_expected`.

The durable negative decision accepts the same `mappings` and optional `notes`,
but no expectation IDs:

```json
{
  "mappings": [
    {"account_candidate_id": null, "correspondent_id": 42}
  ],
  "notes": "This payee does not issue documents."
}
```

It records `document_decision=no_documents_expected` and remains in force
across Tyrion generations and display-name changes. Every review replaces the
current mapping atomically and appends an immutable OWL history event.

### Correspondent lookup

```http
GET /api/mc/v1/correspondents?query=utility&limit=100&offset=0
```

The result is `{id, name, lifecycle_status, owl_deep_link}[]`. `name` is for
search and display only; actions persist the numeric Paperless correspondent
`id`. Specialist queue inspection and immutable history remain available in
OWL under `/api/statements/payee-document-reviews` and
`/api/statements/payee-document-reviews/{id}/history`.

## List and reconcile actions

```http
GET /api/action-queue/actions?status=all&limit=100&offset=0&updated_since=2026-08-22T12:00:00Z&include_not_ready=false
```

| Parameter | Default | Behavior |
|-----------|---------|----------|
| `status` | all | One of `pending`, `acknowledged`, `completed`, `snoozed`, `dismissed`, `not_an_action`, or `all` |
| `limit` | `100` | Page size from 1 through 500 |
| `offset` | `0` | Deterministic page offset |
| `updated_since` | none | Inclusive ISO-8601 lower bound on `updated_at` |
| `include_not_ready` | `false` | When false, returns trusted actions plus terminal reconciliation records. Set true only for review/diagnostic experiences. |

The response remains a flat JSON array for backward compatibility. Each item
includes `id`, normalized lowercase `action_type` and `urgency`, normalized OWL
`status`, `document_created_at`, `created_at`, `updated_at`, `completed_at`,
`snoozed_until`, and the existing document/action metadata.
Every page also includes `X-Total-Count`, `X-Page-Limit`, `X-Page-Offset`, and
`X-Has-More` response headers. Continue increasing `offset` by the number of
returned items while `X-Has-More` is `true`; this reaches the full result set
without requiring an unbounded response.
`document_created_at` is the authoritative Paperless `created` calendar date as
an ISO `YYYY-MM-DD` string, or `null` when Paperless did not provide a valid
date. It never falls back to the OWL action's `created_at` lifecycle timestamp.
Results preserve the legacy newest-first order by action `created_at`, then
`id`, so unpaginated clients continue to receive the newest actions. Incremental
`updated_since` queries use oldest-update-first order, then `id`, so consumers
can process each bounded change page in checkpoint order.

OWL creates one MC item per action, not one per Paperless document. Additive
grouping fields let MC present related work without collapsing task identity:

| Field | Semantics |
|-------|-----------|
| `document_group_id` | Stable `paperless:{document_id}` group key |
| `sibling_action_ids` / `sibling_count` | Current non-superseded actions from the document |
| `action_position` / `is_primary` | OWL display order and analyzer-selected primary action |
| `parent_action_id` | Source action when a user manually split out another task |
| `superseded_by_action_id` | Survivor ID when this action was absorbed by a merge |

A split creates a new OWL ID and therefore a new MC task. A merge preserves the
survivor ID and returns the absorbed ID as a non-ready, dismissed reconciliation
record so MC can cancel the old task instead of leaving it orphaned. The same
projection applies to actions superseded by a linked document, even when their
stored OWL status remains pending or snoozed. Superseded records have
`action_ready=false`, `status=dismissed`, no source actions, and a
`superseded_by_action_id`; they are included in `status=dismissed` results, not
open-status results. MC must retire existing tasks for these records and must not
create new open tasks from them. This connector projection does not change OWL's
stored lifecycle status.

Status and snooze writes to a superseded action return HTTP `409` with
`error.code=action_superseded` and `error.superseded_by_action_id` identifying
the surviving action. The connector checks this atomically with the mutation;
Mission Control must retain unsent edits as a conflict rather than retrying them
against the superseded action.

### Readiness and review fields

The following fields are additive. Older consumers may ignore them, but MC task
ingestion must use `action_ready` as its sole trust gate.

| Field | Shape | Semantics |
|-------|-------|-----------|
| `action_ready` | boolean | `true` only when OWL trusts the action and critical details are present |
| `review_state` | `ready \| needs_review \| resolved_no_action` | Human-readable readiness lifecycle |
| `needs_review_url` | string or null | OWL deep link `#/needs-review?type=action_classification&item={id}` for the current review item |
| `action_url` | string | OWL action link `#/actions/{id}` using the durable OWL action ID |
| `recommended_cta` | object or null | `{id, label, url?: string|null, phone?: string|null, metadata?: object}`; fields are additive and must not be narrowed |
| `source_actions` | array | OWL-owned mutations available for this item |

Mission Control can link action IDs in sync history by appending `#/actions/{id}`
to the configured browser-facing OWL URL, or by resolving `action_url` against
that URL. The link opens the action's current queue or review view. Deleted or
otherwise unavailable actions show an explanation and a link back to the queue.

The default response does **not** include uncertain not-ready items. It does
include dismissed, `not_an_action`, and superseded terminal records needed to
reconcile tasks that MC may already hold. With
`include_not_ready=true`, uncertain items are returned with
`action_ready=false`, `review_state=needs_review`, and a `needs_review_url`.
They must not be converted into MC tasks. `resolved_no_action` items are
non-actionable even if fetched through an explicit historical status query.

Ready items expose this source action:

```json
{
  "id": "send_to_review",
  "label": "Send to Needs Review",
  "method": "POST",
  "url": "/api/action-queue/actions/42/review"
}
```

Legacy ready FILE items additionally expose:

```json
{
  "id": "file_document",
  "label": "File in Paperless",
  "method": "POST",
  "url": "/api/action-queue/actions/42/file"
}
```

OWL omits `file_document` while Paperless writes are disabled.
`file_document` removes only configured intake/monitor tags, writes the source
status, and completes the OWL action. It is filing, not deletion or a separate
Paperless archival operation. New filing decisions belong to the OWL intake
workspace and do not become Mission Control tasks. Ordinary ARCHIVE
classifications are no-action dispositions and are also excluded from Mission
Control. Failure is returned rather than converted into a successful local
completion.

## Change lifecycle status

```http
PATCH /api/action-queue/actions/{id}
Content-Type: application/json

{"status": "completed"}
```

Accepted status values are:

- `pending` or `reopen` to reopen the action and clear completion,
  acknowledgement, and snooze timestamps
- `completed` or legacy `done` to complete the action
- `dismissed` to resolve without completion

Unsupported values return `422` and are never persisted. A successful response
is:

```json
{"status": "ok", "id": "42", "new_status": "completed"}
```

## Snooze at the source

```http
POST /api/action-queue/actions/{id}/snooze
Content-Type: application/json

{"until": "2026-09-01T09:00:00Z"}
```

OWL stores the `snoozed` lifecycle status and `snoozed_until`, writes the status
to Paperless when write-back is enabled, and returns both values. Paperless
stores one aggregate document status: any pending sibling keeps the document
pending, and the document is completed only after no required sibling remains
open.

## Submit classifier feedback

```http
POST /api/action-queue/actions/{id}/feedback
Content-Type: application/json

{"feedback_type": "wrong_urgency", "corrected_urgency": "low"}
```

Supported payloads are:

| `feedback_type` | Optional correction |
|-----------------|---------------------|
| `not_an_action` | `reason` |
| `misclassified` | `corrected_action_type` |
| `wrong_urgency` | `corrected_urgency` |
| `wrong_amount` | Required `corrected_amount`; JSON `null` explicitly clears it |

Corrections are recorded in Action Queue feedback history and update the source
action when a corrected value is supplied. `not_an_action` always records
feedback, changes the OWL lifecycle status, and writes that status to Paperless.
It is reserved for false positives. Wrong action types use `misclassified`,
which immediately returns the corrected type and recomputed contextual CTA.
`wrong_amount` updates the shared Paperless `Document Amount` and every OWL
sibling. A Paperless write failure leaves the OWL correction uncommitted.

## Needs Review resolution

The deep link opens OWL's `action_classification` Needs Review category. OWL
supports:

- `confirm` — publish a complete classification as action-ready
- `correct` — record type feedback and/or corrected details, then publish only
  if critical details are present
- `no_action` — record a false positive and resolve as `resolved_no_action`
- `re_evaluate` — rerun analysis and keep OWL's resulting readiness decision

The resolution endpoint is:

```http
POST /api/triage/queue/{review_item_id}/resolve
Content-Type: application/json

{"action": "correct", "payload": {"action_type": "FILE", "title": "File statement"}}
```

## Migration and backward compatibility

The response remains a flat array and existing status, snooze, and feedback
endpoints retain their shapes. Readiness fields and source actions are additive.
Existing Action Queue rows migrate as ready so previously trusted tasks remain
visible. New analysis results are readiness-gated. Consumers that have not yet
adopted readiness remain safe because the default list excludes uncertain
items; consumers using `include_not_ready=true` must implement the trust gate.
