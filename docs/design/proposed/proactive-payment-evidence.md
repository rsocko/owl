---
title: "Proactive Payment Evidence"
---

# Proactive Payment Evidence

*Status: Partially implemented*

Tracks [#424](https://github.com/rsocko/owl/issues/424) and
[#451](https://github.com/rsocko/owl/issues/451). Coordinate document-change
discovery with [#271](https://github.com/rsocko/owl/issues/271).

## Outcome and existing behavior

Help the operator find potentially missed payments and evidence needing review
without treating a suggestion, receipt, tag, or transaction as proof of
settlement. Recording evidence and completing an action remain separate decisions.

The existing opt-in, persistent Tyrion schedule checks up to five eligible open
payment actions every 30 minutes. It includes snoozed actions, deferred reviews,
and obligations with manual payment decisions, and accepts a document date when
no due date is present. It refreshes successful checks after 24 hours and retries
source failures after six hours. Separate scheduled jobs prefetch related-document
suggestions and refresh PAID tags; they do not replace Tyrion checks. Individual
payment and receipt searches can already be repeated manually. The Action Queue
document force rescan is not a bulk payment-evidence rescan.

Existing payment review includes source and freshness states, candidates, recorded
evidence, and Mission Control projections. Background findings are suppressed
while their action or review is paused. Explicit payment force scans,
preview-first historical document scans, and the optional evidence-aware order
are implemented. Historical scans examine up to 100 Paperless documents per
batch, require explicit dates and currency and structured invoice or receipt
metadata, and skip existing document checks. Their findings remain document-level
suggestions. The change-triggered payment workflow and detection of edits to
dismissed transactions are not implemented.

## Agreed behavior

### Automatic and forced checks

- Keep the Tyrion schedule opt-in. Expand its scope to all ready, open payment
  actions with the information required by the source, including overdue, distant
  due, no-due-date, snoozed, and review-deferred actions. Continue checks after
  rejected or recorded matches, including fully covered open obligations, so
  additional and possible duplicate payments can be found.
- Tyrion's existing v2 and v3 contracts require a payee, positive amount, and
  either a due date or document date. A missing due date is not a blocker when
  a document date exists. If neither anchor exists, show why the check cannot
  run; do not invent a date or imply a successful search. Respect the source's
  configured eligible-account and currency constraints.
- Scan snoozed and deferred items without ending the snooze, reopening a deferred
  review, changing its deadline, or presenting a paused review as newly active.
  Store possible evidence for the operator to examine when the pause ends.
- Use relevant document and transaction change signals when available, with
  bounded periodic checks as a fallback. Document discovery should reuse the
  relationship-change work in #271 rather than introduce a parallel corpus scan.
- Provide a payment-specific force rescan for one selected payment or the eligible
  open-payment set. It bypasses freshness, not eligibility, source safety limits,
  active-run concurrency, or user decisions. Preview the bulk scope and show
  progress and partial failures. A force rescan does not clear dismissals, links,
  snoozes, deferrals, or payment records.
- Offer a separate, explicit historical scan for documents without open payment
  actions. Preview its bounded scope before starting; do not automatically scan
  the archive. Reuse existing document-payment and relationship discovery where
  applicable. Surface suggestions for review without creating obligations,
  confirming payments, or creating relationships merely because a scan ran.

### Dismissed and edited transactions

A dismissal applies to the specific obligation and transaction, not to the
entire obligation. Continue checking for other transactions while keeping an
unchanged dismissed transaction hidden. If its payment-relevant details materially
change, surface the changed version as a new suggestion for review, clearly
explaining that an earlier version was dismissed. Preserve the prior decision
and audit history; do not silently reverse the dismissal or alter an existing
confirmed link.

Treat changes to amount, currency, transaction date, payee, payment status, or
account identity as material when the source provides reliable comparable values.
Do not treat search rank, score, or observation time alone as material. The
implementation should persist a versioned, privacy-bounded comparison snapshot
or fingerprint for each dismissal, with a migration policy for old decisions.
An absent baseline is unknown, not evidence that the transaction changed.

**Dependency:** OWL's current v3 request sends dismissed transaction references
as exclusions, and the candidate contract does not expose a per-transaction
revision. `sourceAsOf` describes the search source, not a particular edit.
Verify Tyrion capabilities before implementation: a bounded change feed or
targeted, authorized lookup could supply current values, while an ordinary
ranked search alone cannot guarantee an excluded or no-longer-matching transaction
will be returned. If no reliable capability exists, preserve the dismissal,
show that edit detection is unavailable, and retain manual restore; do not claim
that periodic checks detect every edit. Any upstream contract change is a
separate dependency, not an assumed existing feature. Tyrion's main branch
exposes a transaction-detail route, but its deployed availability, response
contract, and enforcement of OWL's eligible-account and privacy boundaries still
need verification before OWL can use it for this purpose.

Research against Tyrion revision
[`0de8f091`](https://github.com/rsocko/tyrion/tree/0de8f09165d92ef799d4ad3920b6acd142c203f5):
the [bill-match service](https://github.com/rsocko/tyrion/blob/0de8f09165d92ef799d4ad3920b6acd142c203f5/triage-app/src/lib/bill-match-service.ts)
uses the source transaction ID as `transactionRef`, and the
[connector gateway](https://github.com/rsocko/tyrion/blob/0de8f09165d92ef799d4ad3920b6acd142c203f5/triage-app/src/lib/connector-gateway-policy.mjs)
allows `GET /transactions/{id}`. The
[transaction model](https://github.com/rsocko/tyrion/blob/0de8f09165d92ef799d4ad3920b6acd142c203f5/monarch-bridge/contract.py)
includes date, amount, merchant, account and pending status, but no transaction
revision, modified timestamp, or currency. Its response also includes fields
unnecessary to payment matching. The gateway forwards a detail request to the
Bridge without the bill-match service's configured-eligible-account filtering;
there is no documented per-transaction edit feed in the matching contract.
Comparing a stored baseline with a future lookup could identify changes to some
fields, but cannot establish all agreed material changes safely. A bounded,
account-scoped and privacy-minimized lookup or change contract is needed, and
old dismissals without a comparable baseline must remain unknown. The source
revision does not establish what is deployed.

### Review and ordering

Retain existing ordering options and add a selectable **Possibly missed payments**
order. Put overdue and due-within-seven-days obligations with no known payment
evidence and sufficiently fresh, complete source checks first, ordered by due
date. Show why each item is in that group. Evidence is advisory: no result is
proof that a payment was missed.

Keep unchecked, stale, unavailable, incomplete, and truncated searches distinct
from a successful complete no-match result. Do not rank unknown evidence as
confirmed absence. Continue showing likely or pending matches, partial coverage,
conflicts, and possible duplicate payments for review; do not hide them or
rewrite the operator's urgency. Clearly distinguish recorded evidence from
suggestions, including evidence discovered during a snooze. Use deterministic
tie-breakers and apply sorting over the complete result set, not just one
arbitrary page.

Continue the existing privacy-scoped Mission Control action and payment-review
projections for actionable states. Preserve snooze and deferral semantics across
the projection. Do not add alerts, notification delivery, or escalation in this
increment.

## Proposed implementation

1. Extend the existing payment-check candidate selection and reuse the existing
   reconciliation service and run history. Separate scan eligibility from
   whether a review is currently actionable. Preserve the existing manual-decision
   precedence and exclusion of dismissed candidate versions without excluding
   their entire obligation. Use the same eligibility rules for scheduled,
   change-triggered, and forced checks, with explicit freshness bypass only for
   forced checks.
2. Record pending refresh work durably per obligation and coalesce repeated
   triggers using source/change identity. Give each run bounded batches, fair
   rotation, per-obligation exclusion of concurrent checks, and idempotent
   claim/retry behavior across restarts. A new change arriving during a check
   must remain pending until covered by a later successful check. Do not advance
   a change-discovery cursor past unrecorded work.
3. Keep the existing 24-hour success freshness and six-hour failure retry as
   initial defaults, subject to source limits. A source outage stops the affected
   batch, retains prior evidence, records an explicit unavailable state, and
   retries without starving other eligible work. Show last successful and
   attempted checks, source freshness, pending work, failures, and retry status.
   No source failure or partial result establishes absence of payment.
4. Integrate document changes via #271's bounded, deduplicated candidate discovery.
   Use transaction change signals only if an authorized, reliable source
   capability exists; otherwise make the limitation visible and rely on periodic
   checks for discoverable candidates. Avoid feedback loops from OWL writebacks.
5. Add the payment-specific forced-run and preview-first historical workflows.
   Scope previews must describe source, filters, maximum work, and that results
   are suggestions. Persist run progress and failures; repeated requests and
   interrupted runs must not duplicate decisions or lose work.
6. Add the optional evidence-aware ordering and expose the existing payment
   review state through OWL and existing Mission Control contracts without
   leaking raw transaction references, account identifiers, source payloads,
   or document content. Any new contract fields require explicit versioning or
   backward-compatible additive changes.

Historical search criteria are drawn from structured Paperless metadata, with
the operator supplying the currency. Incomplete documents are skipped rather
than assigned invented criteria. Tyrion change detection remains optional
exploratory work and does not use an OWL-side transaction sync/compare engine.

## Acceptance and verification

- A ready open payment with no due date but a document date is checked; one with
  neither date is visibly blocked. Distant-due, overdue, snoozed, and deferred
  payments remain eligible for background checks.
- Rejecting one candidate does not prevent discovery of another. An unchanged
  rejection stays hidden; a reliably observed material change produces a
  reviewable suggestion with its prior dismissal intact. Missing change capability
  or a missing baseline is reported honestly.
- Checks after partial or full recorded coverage preserve those records and
  surface further candidates or possible double payments without settlement.
- Evidence found while snoozed or deferred is available afterward without
  changing the pause or prematurely activating review or Mission Control work.
- New and changed document/transaction signals coalesce; missed signals are
  eventually covered by periodic work. Races, retries, restarts, and concurrent
  manual or forced checks do not duplicate work, drop newer changes, or overwrite
  user decisions.
- Forced scans bypass freshness but preserve decisions and limits. Historical
  scans require explicit bounded preview and start; suggestions alone create no
  obligation, relationship, or settlement.
- The new sort handles overdue, today, seven-day boundary, later and absent due
  dates, multiple evidence sources, pending and partial matches, stale and failed
  checks, incomplete searches, pagination, and deterministic ties. Unknown or
  incomplete results never become no-evidence claims.
- Source failures retain last known evidence and expose retry/freshness; source
  recovery resumes work. Existing review actions, privacy boundaries, and Mission
  Control consumers continue to work, with no new notifications.
