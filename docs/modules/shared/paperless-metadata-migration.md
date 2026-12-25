---
title: Safe Paperless Metadata Migration
sidebar_label: Metadata Migration
---

# Safe Paperless Metadata Migration

OWL provides registry-driven tooling to inventory and backfill canonical Paperless custom
fields. The tooling consumes the typed metadata registry; operators do not configure field
names, aliases, types, or IDs independently.

## Safety model

- `inventory` performs only GET requests.
- `prepare` and `backfill` are dry-run operations unless `--apply` is present.
- Apply mode requires protected state and an explicit confirmation that every external
  metadata writer, including Paperless-AI and older OWL releases, is disabled.
- Apply mode refuses to run when `WRITE_TO_PAPERLESS` enables another OWL write path.
- Writes target canonical field IDs only and preserve unrelated custom fields.
- Every write is read back and verified.
- Conflicts, invalid conversions, incompatible definitions, and exhausted retries remain
  actionable outcomes. They are never converted to plausible defaults.
- Backfill tooling never renames, hides, clears, or deletes legacy fields.
- Field retirement is a separate dry-run-first command. It operates only on registry-approved
  retirement candidates with no saved-view, document-type, or workflow references.
- Apply mode clears a populated legacy Action/EOB value only when the corresponding document
  has authoritative OWL data, verifies the clear, and deletes the definition only after no
  values remain.
- Uncovered legacy values require the explicit `--discard-retired-values` option. Aliases are
  never discarded by that option.

Paperless's native Document Type remains the canonical taxonomy and is outside this
custom-field migration. The tool does not create or migrate a separate OWL document-type
field.

## Operations UI

**Admin → Action Queue Operations → Paperless metadata schema** uses the same typed
registry as the CLI. **Check metadata schema** validates every active OWL-owned field,
including required select options. **Set up complete metadata schema** creates missing
fields, renames approved aliases such as `Action Amount`, and adds missing select options.
It refuses to mutate duplicate or incompatibly typed definitions.

The UI setup is intentionally one operation. The former Action Queue-only and relationship-
only setup controls were removed because they could report success while durable EOB or
statement metadata was still missing. Destructive alias backfill and field retirement remain
CLI-only because they require protected audit artifacts and explicit single-writer gates.

## Field ownership and retirement

The typed registry explicitly identifies what remains in Paperless and what can eventually
be retired. Unknown fields are user-owned and are always preserved.

| Outcome | Fields |
|---|---|
| Keep — durable archive metadata | `Account Identifier`, `Patient Name`, `Provider Name`, `Date of Service`, `Patient Responsibility`, `Claim Number`, `Invoice Number`, `Series Name`, `Document Amount`, `Document Due Date` |
| Keep — OWL projection | `Related Documents`, `Action Status` |
| No longer projected | `Relationship Summary`, `Obligation ID`, `Obligation Role` |
| Migrate, then retire when empty | `OWL Related Documents`, `di_account_id`, `di_patient_name`, `di_provider_name`, `di_date_of_service`, `di_patient_resp`, `di_claim_number`, `di_invoice_number`, `Action Amount` |
| Retire when empty | `Related Document IDs`, `Action Analyzed`, `Action Type`, `Action Due Date`, `Action Urgency`, `Action Summary`, `Action Count`, `EOB Match Status`, `EOB Match Score`, `EOB Match Confidence`, `EOB Matched Document`, `EOB Document Type`, `EOB Patient Responsibility`, `EOB Analyzed` |
| Preserve | Every unregistered/custom deployment field |

The action fields are retired because OWL stores actions as first-class records and one
Paperless document may have multiple actions. `Action Analyzed` was only a calendar-date
projection written during enrichment; `ProcessingHistory.processed_at` and action
`created_at` remain the authoritative timestamps. The retired EOB fields contain match
analytics or duplicate metadata that now remains OWL-local or uses canonical durable fields.

## Related-document consolidation

`Related Documents` is the single OWL-owned document-link projection. It contains
direct, projection-enabled OWL relationships, not every pair of documents sharing
an obligation. Manually linked Action Queue documents create direct relationships;
obligation membership, payment evidence and action state remain in their OWL stores.
The relationship and obligation reconciliation paths rebuild the same field.

Before switching an existing installation, back up Paperless and the OWL Action Queue
and triage databases. Keep one OWL instance running for the migration and pause its
scheduler, other clients, other OWL instances, Paperless-AI, and all other writers.
Paperless writes must remain enabled for the migration itself. Do not edit documents or
relationships until it completes. Resume writers only after the operation succeeds.

1. Call `GET /api/relationships/migration/preview` from the configured OWL deployment.
   The response contains document and field IDs and link values; handle it as
   sensitive operational data. No data is changed. Synchronize any
   `pending_manual_relationships` with `POST /api/relationships/reconcile-projections`
   and resolve `missing_document_ids` before continuing.
2. Review every pair in `review_pairs`: retain it as an explicit relationship or
   discard it from the projection. Review each `manual_memberships` entry separately;
   the current primary document is context, not proof of the original link. A
   membership retained for navigation must have a direct OWL relationship to one of
   its `other_document_ids`. If necessary, create that relationship in OWL and obtain
   a fresh preview.
3. Submit the exact preview `snapshot` to `POST /api/relationships/migration/apply`
   with `writers_paused: true`, and partition all `review_pairs` between `retain_pairs`
   and `discard_pairs`. Partition all manual membership IDs between
   `retain_memberships` and `discard_memberships`. A discarded membership remains in
   OWL; only its inferred Paperless navigation is omitted. Decisions are recorded in
   OWL's correction audit. Retained pairs become explicit user relationships.
4. OWL verifies the snapshot, writes and verifies each document, clears migrated values
   from `OWL Related Documents`, and verifies the final state. Paperless may update
   reciprocal links and revisions on other documents; OWL checks those changes against
   the expected links and other document metadata before continuing. A changed
   snapshot, missing document, unreviewed decision, or failed write prevents completion.
   After a failure, keep writers paused and investigate partial changes before
   reviewing a new preview and retrying. The old field
   definition is not automatically deleted: use the existing `field-audit` and
   `retire-fields` process to check dependencies and retire it when empty.

The endpoints are available in OWL's API documentation (`/docs`). For example, an
apply request with no review items is:

```json
{
  "snapshot": "<snapshot from the latest preview>",
  "writers_paused": true,
  "retain_pairs": [],
  "discard_pairs": [],
  "retain_memberships": [],
  "discard_memberships": []
}
```

For review items, each pair is a two-element document-ID array; each membership
entry is the numeric `membership_id` from the preview.

OWL refuses automatic projection to an existing field until this review has completed.
A new installation without either field can provision it without migration. Changing
the Paperless instance or field identity requires a new review. A migrated legacy field
can subsequently be deleted without invalidating the completed migration.

Link and unlink operations preserve other custom fields. To repair known relationships:

```text
POST /api/relationships/reconcile-projections
```

The Action Queue obligation reconciliation endpoint uses the same direct-link writer.
Failed cross-store manual-link updates are durable and retried by either reconciliation
endpoint. When Paperless writes are disabled, the authoritative OWL records are retained
and projection is deferred.

## Output classes

Default stdout is a versioned, redacted JSON summary. It contains the registry digest, run
mode and timestamps, completion state, batch size, aggregate counts, stable registry keys,
stable reason/result codes, and expected/observed type shapes. It excludes endpoints,
tokens, document and field IDs, option values, custom-field values, and document content.

Detailed inventory and migration state are protected runtime artifacts. They may contain
pagination cursors, document and field IDs, normalized before/after values, idempotency
keys, retry details, and timestamps. They never contain OCR text or document content.
Store these artifacts outside the source checkout with access controls appropriate for
the deployment. Their location, retention, backup, and cleanup policy belong to the
private deployment configuration.

The default SQLite store enforces owner-only POSIX permissions. Because Python cannot
verify Windows ACLs portably, it fails closed on Windows; deployments there must provide a
protected state implementation or explicitly pre-verify the path before constructing the
store through the Python API.

## Commands

Set `PAPERLESS_URL` and `PAPERLESS_API_TOKEN` through protected runtime configuration.

```text
paperless-metadata inventory --batch-size 100
paperless-metadata inventory \
  --protected-output /protected/run.metadata-migration.json
paperless-metadata prepare
paperless-metadata backfill --batch-size 100
paperless-metadata field-audit \
  --protected-output /protected/paperless-field-audit.json
paperless-metadata retire-fields
```

The first three examples above do not mutate Paperless. A write-enabled run requires all
preflight gates:

```text
paperless-metadata prepare --apply --external-writers-disabled
paperless-metadata backfill \
  --apply \
  --external-writers-disabled \
  --state-db /protected/metadata-migration.sqlite
```

`retire-fields` is also dry-run by default. Apply mode uses the same single-writer preflight:

```text
paperless-metadata retire-fields \
  --apply \
  --external-writers-disabled \
  --protected-output /protected/paperless-field-retirement.json
```

Apply mode records affected document IDs in the protected artifact. Populated legacy
Action/EOB values backed by OWL records are cleared and verified automatically. Populated
aliases, fields referenced by saved views/document types/workflows, duplicate definitions,
and incompatible definitions remain blocked.

If the protected audit confirms that uncovered operational values are stale and should be
discarded, use the explicit destructive option:

```text
paperless-metadata retire-fields \
  --apply \
  --discard-retired-values \
  --external-writers-disabled \
  --protected-output /protected/paperless-field-retirement.json
```

This option applies only to canonical fields whose registry retirement policy is
`retire_when_empty`; it cannot clear aliases or unmanaged fields.

Resume uses the original run ID and exact batch/retry configuration:

```text
paperless-metadata backfill \
  --apply \
  --external-writers-disabled \
  --state-db /protected/metadata-migration.sqlite \
  --run-id synthetic-run-id \
  --resume
```

Resume fails closed if the registry, configuration, mode, or target instance fingerprint
changed. SQLite transactions persist each audit outcome with its checkpoint. If a process
stops after Paperless accepted a write but before the checkpoint commits, the next attempt
re-reads the document and records the already-matching canonical value as reconciled.

Render aggregate counts from protected state without exposing detailed rows:

```text
paperless-metadata report \
  --state-db /protected/metadata-migration.sqlite \
  --run-id synthetic-run-id
```

Exit status `0` means clean completion, `2` means protected review items remain, and `1`
means an operational failure remains. A reconciliation or verification failure never
returns a success-shaped result.

## Rollout order

1. Deploy a compatibility release containing the typed registry.
2. Disable all external metadata writers.
3. Run read-only inventory and review the protected report.
4. Resolve schema incompatibilities.
5. Dry-run canonical preparation and backfill.
6. Apply in bounded batches with protected state.
7. Observe canonical coverage for a normal processing cycle.

Legacy-field retirement remains explicit and dry-run-first; it is never part of setup or
backfill.
