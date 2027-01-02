---
title: Paperless Arrival Analysis
sidebar_label: AI on Arrival
---

# Automatically analyze new Inbox documents

This is the small arrival path for #67 and #574, not the durable event queue
planned in #81. Paperless finishes OCR and sends a **Document Added** Workflow
webhook. OWL fetches the document, checks its persisted **Inbox** tag, and runs
the existing Action Queue AI pipeline for that document. It produces the same
action proposals, review items, extraction, and configured Paperless writebacks
as a normal Action Queue run. It does not add a separate metadata-suggestion
pipeline or change action extraction behavior.

**Privacy:** once configured, arrival sends document text to the configured
`LLM_*` provider without a click and may incur provider charges. Human review and
existing `WRITE_TO_PAPERLESS` controls still apply. This guide is setup you must
perform; no live Paperless or deployed OWL settings are changed by this feature.

## OWL setup

Deploy a build containing this contract. In OWL's deployment environment set:

```dotenv
OWL_ANALYZE_ON_ARRIVAL=true
OWL_PAPERLESS_WEBHOOK_TOKEN=<dedicated-random-secret>
```

Generate the secret locally, for example `python -c "import secrets; print(secrets.token_urlsafe(32))"`.
Store it in your deployment secret store/environment and the Paperless Workflow
header, never in source control. Do not reuse `PAPERLESS_API_TOKEN` or an AI
provider credential. The supplied Compose templates forward both variables to
the hub; custom deployments must do the same. Recreate/restart the hub after
changing environment settings. Mount persistent OWL data so processing history
and rule settings survive container replacement.

`POST /api/analysis/execute` requires `Authorization: Bearer <secret>` for every
trigger type. An unset, empty, or whitespace-only secret returns **503** without
running analysis. A missing or wrong bearer token returns **401**. OWL fetches
document text using its own Paperless credentials; the webhook sends only an ID.

**Network boundary:** keep OWL on a trusted network behind your existing access
controls. Other OWL APIs, including rule administration and manual single-rule
execution, do not gain authentication from this token. An internal Docker URL is
not itself authentication. Prefer a private shared Docker network; use HTTPS if
the token crosses an untrusted network. If a proxy exception is needed, allow only
the exact **POST `/api/analysis/execute`** path, not `/api/*`.

## Tyrion payment evidence

When Tyrion bill matching is configured, arrival analysis is followed by a
background search for transaction evidence. The webhook response does not wait
for it. This applies to non-dry-run documents that were analyzed or had already
been processed.

| Document | What is checked |
| --- | --- |
| Has ready, open PAY actions | Each one separately, including several loans on one statement |
| Has one or several PAY proposals held for review | Each proposal first, using its own amount, payee, dates, and reference; then separate document evidence where the document has bill/receipt/statement criteria |
| Has no PAY action (or only ones marked *Not an Action*), and is a bill, receipt, proof of payment, or non-bank/investment statement | The document, using Paperless correspondent, **Document Amount**, and document or due date |

Results are candidates only. OWL never records or confirms a payment, creates an
action, or completes one from this search. Proposal searches do not create
obligations. Dismissed transactions stay dismissed, and unchanged completed
checks are not repeated.

Accepting or correcting action classification in Needs Review, or using Inbox's
**Confirm and file**, schedules checks for the ready, open PAY actions that were
accepted. Each receives its own obligation and is searched with its own amount,
payee, and date, never the statement total. A near or overdue due date is not
required to start the check. Restoring a false-positive action through Action
Queue also schedules a check when it becomes ready.

Use `GET /api/payment-reconciliation/v2/documents/{id}/review-summary` to refresh
the document, accepted-action, and proposal evidence. When there are held
proposals, the response adds a `proposals` list keyed by `action_id`, with
`scope: "proposal"`, criteria, state, reason, candidates, and search context.
`search_scheduled` indicates pending or running work, not payment coverage.
Proposal candidates are read-only (`recorded: false`, `can_confirm: false`):
accept the action before using the existing action payment-review commands.
Scheduling alone is not payment
coverage; the result may still be unchecked, checking, unavailable, or no match.
Quick Triage answers alone do not accept action classification.

A payment that is **unchecked** was never successfully searched; it does not mean
that no payment exists. That is the state when Tyrion is not configured, criteria
are incomplete, or the search did not start. An unreachable Tyrion is reported as
source unavailable. None of these fail arrival analysis.

Limitations:

- A document without a PAY action needs a **Document Amount** already in
  Paperless; arrival does not extract one just for this search.
- A proposal missing its own amount stays **unchecked** with reason
  `missing_amount`; the document total is never substituted. A document search
  may still find aggregate evidence, but it is not allocated to any proposal.
- Missing payee/date criteria also stay unchecked. Changed proposal inputs hide
  the old snapshot, and OWL's worker queues one new read-only search once the
  suggestion has its amount, payee and date, whichever screen made the correction.
  Suggestions that were never searched are not picked up by an edit.
  **Search again** (`POST /api/payment-reconciliation/v2/documents/{document_id}/proposals/{action_id}/search`)
  discards one held suggestion's cached result and queues a fresh search,
  including for a completed no match.
- An action missing its own amount, payee, or date stays unchecked after approval.
- Automatic checks do not repeat a completed check for unchanged inputs. For
  accepted actions, use the existing manual check or scheduled refresh to search
  again later.

### Restart recovery

Authenticated, enabled, non-dry-run arrivals persist and lease analysis-recovery
intent in OWL's Action Queue SQLite database **before analysis starts**. After
successful analysis, payment-search intent is persisted before completing that
recovery item or returning the arrival response. Accepted-action search intent
is saved in the same transaction as accepted-action preparation.
An always-on worker drains pending work every 30 seconds, independently of the
optional scheduled payment evidence refresh. Keep this database on persistent
storage.

Each work item uses a conditional database claim with a 15-minute lease.
Interrupted payment searches can be reclaimed after that lease expires.
Failed/unconfigured payment searches are retried after 30 minutes;
accepted-action searches still respect their existing six-hour source-failure
backoff. One source failure does not prevent other payment searches.

An expired or replaced lease cannot mark its work complete. If foreground
analysis loses its lease before recording completion, the webhook returns 503;
the analysis may already have produced side effects, so inspect its outcome
before retrying. Lease checks fence the recovery record, not Paperless writes or
other effects already in flight. Existing process-local pipeline locks do not
serialize API, worker and CLI runs across processes.

Payment search is restart-recoverable **at-least-once search**, not exactly-once execution:
a crash after Tyrion answers but before the snapshot commits may repeat the
read-only query. Completed snapshots prevent ordinary replay. Recovery still
requires a running OWL process, its persisted database, and eventual source
availability.

Interrupted or failed **arrival analysis** is different: its effects may be
unknown. OWL retains the intent as `needs_reconciliation` instead of replaying
it automatically. Existing pending arrival-analysis records from older builds
are also held for review because their execution history is unknown. Repeated
webhooks for an unresolved document return 503 and do not clear it. Turning off
arrival stops new work, not already persisted payment searches.

There is no reconciliation UI. From the trusted administration network, use
the same bearer token to list uncertain arrivals:

```http
GET /api/analysis/arrival-reconciliation?after=0&limit=100
Authorization: Bearer <OWL_PAPERLESS_WEBHOOK_TOKEN>
```

The response contains document IDs, status and generation only. For more than
100 results, repeat with `after` set to the last document ID returned. Before
acknowledging one, **stop any old executor that could still be running**, inspect
Paperless and OWL for effects, and reconcile or manually complete any missing
analysis and payment search. A lease does not stop an already-running process.
Then acknowledge the reviewed generation (this does not run or retry anything):

```http
POST /api/analysis/arrival-reconciliation/42/acknowledge
Authorization: Bearer <OWL_PAPERLESS_WEBHOOK_TOKEN>
Content-Type: application/json

{"generation": 1, "reviewed": true}
```

Use the returned document ID and generation, not these example values. A stale
generation or already acknowledged item returns 409. A later webhook can start
new analysis, so do not redeliver until review confirms it is appropriate.
Before relying on this protection, stop older OWL processes and deploy the
updated build to every process sharing the database: an older worker can still
replay an uncertain item. This is not a shared cross-process execution lock.

## Paperless Workflow setup

In **Settings -> Workflows**, create and enable a Workflow:

| Field | Value |
| --- | --- |
| Name | OWL Inbox arrival analysis |
| Trigger | **Document Added** (not Consumption Started or Document Updated) |
| Trigger tag filter | Has all: **Inbox** |
| Action | **Webhook** |
| URL | `http://doc-intelligence-hub:8001/api/analysis/execute` on the shared Docker network |
| Encoding | **JSON** |
| Body type | **Key-value pairs** |
| Header key | `Authorization` |
| Header value | `Bearer <the same OWL_PAPERLESS_WEBHOOK_TOKEN>` |

Use these body pairs:

| Key | Value |
| --- | --- |
| `trigger_type` | `document_added` |
| `document_id` | `{{doc_id}}` |
| `dry_run` | `false` |

Paperless may encode the ID as a string; OWL accepts a positive numeric string.
The equivalent JSON text body is:

```json
{
  "trigger_type": "document_added",
  "document_id": "{{doc_id}}",
  "dry_run": false
}
```

Do not send document content, `force`, or alternate rule IDs. Arrival selects
only `action-queue-trigger`, so disabling it cannot accidentally run other AI
rules. `rule_ids: ["action-queue-trigger"]` is also accepted. The document must
already have the persisted Inbox tag; arrange tagging before this Workflow and
place the webhook after other ingestion assignment Workflows. OWL independently
checks the tag even if a webhook is sent for a filed document.

Ensure Paperless can resolve the hub hostname and connect to port **8001**.
If your Paperless webhook policy blocks internal addresses or that port, review
`PAPERLESS_WEBHOOKS_ALLOW_INTERNAL_REQUESTS` and
`PAPERLESS_WEBHOOKS_ALLOWED_PORTS` for your installed version. Allow only the
necessary destination/port within your trusted network rather than broadly
weakening the policy. See the upstream
[Workflow documentation](https://docs.paperless-ngx.com/workflows/#workflow-action-webhook)
and [webhook configuration](https://docs.paperless-ngx.com/configuration/#workflow-webhooks).

Do not enable **Document Updated**: OWL's own writebacks could retrigger it.

## Turn it off

Set `OWL_ANALYZE_ON_ARRIVAL=false` and restart/recreate the hub. Authenticated
arrival requests then return **200** with `rules_executed: 0` and a skipped result
whose reason is `arrival_analysis_disabled`. No document fetch or AI run starts.
Manual and scheduled analysis remain available. Already-running work is not
cancelled.

Alternatively, from the trusted OWL administration network, persist the existing
rule switch without restarting:

```http
PUT /api/analysis/rules/action-queue-trigger
Content-Type: application/json

{"enabled": false}
```

Use `{"enabled": true}` to re-enable it. Read its state with
`GET /api/analysis/rules/action-queue-trigger`; database overrides survive reload
and take precedence over shipped defaults. Both the environment gate and rule
must be enabled for automatic execution. The rule switch also disables manual
execution of that rule, but not the normal Action Queue pipeline.

## Verify delivery and recover failures

After deployment, import one harmless test document with the Inbox tag. Check
Paperless task/log output for webhook delivery, then OWL's Action Queue/Needs
Review for the resulting proposals. A document with no required action may
produce no proposal; inspect pipeline results or processing history instead.

| Result | Meaning / action |
| --- | --- |
| 200, processed | Analysis completed; review its output |
| 200, skipped | Off switch, non-Inbox document, disabled rule, or already processed; inspect the result |
| 401 | Header is missing, malformed, or does not match OWL's dedicated token |
| 422 | Invalid/missing document ID, or unsupported arrival rule selection |
| 503 | Token not configured, document unavailable, capacity exceeded, analysis failed, or a duplicate is still pending; inspect the result and retry if needed |
| 404 | Wrong URL or deployed build does not contain this endpoint |

Repeat the same event after successful processing: processing history normally
skips it (`force` defaults to false). Concurrent duplicates are deduplicated
within one hub process, but receive **503** while the first run is pending:
its eventual outcome is not yet known. Check that outcome before retrying; a
failed or interrupted first run still needs recovery. Existing fast-path limits
bound pending work and space out starts; the pipeline serializes fast-path and
scheduled runs within that process. This is **not** cross-process deduplication
or exactly-once delivery.

The webhook waits for analysis to finish; it is not an asynchronous enqueue/202
acknowledgement. Large imports or slow AI may exceed Paperless/proxy timeouts.
A timeout can occur even if OWL completes the work; check results before
redelivering. Paperless retry behavior depends on its version: inspect failed
tasks/logs rather than assuming delivery is retried. Do not increase import
throughput expecting an unbounded queue.

An OWL restart preserves interrupted arrival intent for reconciliation after
its lease expires; it does not automatically replay analysis.
Requests interrupted before the initial recovery commit still require delivery
retry; no HTTP success is returned in that gap. Events never delivered to OWL
still need redelivery or the existing manual/scheduled Action Queue run. For scheduled catch-up,
its configured saved view/tags must include the missed Inbox documents; a
different Action Queue source will not recover them automatically. Successful
processing history prevents ordinary repeat analysis; failed work remains
eligible for retry. #81 remains the follow-up for broader durable acceptance,
cross-process event identity, and guaranteed recovery. This does not
implement #574's broader event processing for relationship changes or newly
arriving transactions.
