---
title: "Autopay PAY Actions"
---

# Autopay PAY Actions

*Status: Proposed*

Tracks [#795](https://github.com/rsocko/owl/issues/795). Builds on
[Proactive Payment Evidence](proactive-payment-evidence.md) and the arrival-time
payment check ([#956](https://github.com/rsocko/owl/issues/956)).

## Outcome

A bill in an autopay series stays tracked, says when the payment is expected,
and asks for one click once the payment is found. If the payment does not show
up, OWL says so.

## Decisions

- OWL never completes a PAY action by itself. A strong match offers **Record
  payment and mark done**.
- A card with minimum-only autopay gets two PAY actions: the automatic minimum
  and the manual statement balance.
- Expected pay timing is a number of days before or after the due date.

## What exists

| Capability | State |
|---|---|
| Series expected payment mode and Paid From account | Saved. Autopay and Manual change no behavior. |
| Tyrion payment check, candidates, coverage, dismissals | Works. |
| Scheduled check of open PAY actions | Off by default; 24-hour freshness; ignores expected pay date. |
| Paid From matching | Reorders candidates in the UI only. |
| Minimum payment amount | Not extracted. |
| Two PAY actions on one document | Relationship reconciliation supersedes all but one. |

## Series settings

Settings apply to a document only when it belongs to exactly one series.

| Setting | Values | Default |
|---|---|---|
| Expected payment mode | Not set, Autopay, **Autopay minimum**, Manual, Not applicable | Not set |
| Autopay timing | Days from due date (`-30` to `30`) | `0` |
| Manual timing | Days from due date, for Manual and Autopay minimum | `0` |

- Paid From applies to both actions. A separate account per action is out of
  scope.
- Once three recorded payments exist, suggest the median offset between payment
  date and due date. The operator chooses whether to save it.
- The expected pay date is derived from the due date and offset. It does not
  change the due date. Without a due date, show no expected date.

## Actions

| Series mode | PAY actions | Amount |
|---|---|---|
| Autopay | One, labeled **Autopay expected _date_** | Statement or invoice amount |
| Autopay minimum | **Minimum (autopay)** | Extracted minimum payment due |
| | **Statement balance** | Statement balance, as today |
| Manual | One, with the expected pay date | Unchanged |

Store a payment role on each action (`autopay`, `autopay_minimum`,
`manual_balance`) so behavior does not depend on titles.

- Extract the minimum payment due as its own field. Never substitute it for the
  statement balance. If it is missing or ambiguous, create the minimum action
  without an amount and ask for it; do not search until it has one.
- Create only the balance action when the minimum is zero or is not less than
  the balance.
- Link the minimum action to the balance action as its child, so re-analysis
  does not overwrite it.
- Applying or changing series settings updates open actions only. Preview any
  actions that would be added. Leaving Autopay minimum does not remove an
  existing action.
- Autopay actions sort below manual actions until the expected date passes.
  Stored urgency is unchanged.

### Prerequisite: keep both actions

`reconcile_relationship_obligations` groups PAY actions by document and keeps one
canonical action. Group by document **and payment role** instead, so each role
keeps its own obligation across related documents, reminders, and duplicates.
Actions without a role behave as today.

## Checking Tyrion

Reuse the existing scheduled check and its run history.

- For autopay roles, skip scheduled checks until three days before the expected
  date, then check daily. Manual checks can run at any time.
- Order actions near or past their expected date first.
- The schedule stays opt-in. When it is off, the series settings and action say
  that OWL is not checking automatically.
- A related "payment received" document is shown as supporting evidence. It does
  not make a match strong on its own.

### Strong match

OWL decides this from the Tyrion candidate. All of the following must hold:

- posted, not pending;
- exact amount in the same currency;
- payee match, including reviewed payee mappings;
- account name and last four match Paid From;
- dated within five days of the expected pay date;
- the only candidate meeting these rules;
- not dismissed, and not recorded against another obligation.

For a statement balance action, the balance less the recorded minimum is also an
exact amount.

A strong match appears in Needs Review and on the action, with the transaction,
account, date, and reasons. **Record payment and mark done** does both steps and
can be undone. **Not this payment** dismisses the candidate. Any weaker match
uses the existing review flow.

### Minimum and balance together

- One transaction can be recorded against only one of the two actions.
- If the balance is paid in full before the minimum autopay date, the issuer may
  skip the autopay. Offer to mark the minimum action done, citing the balance
  payment, and do not report it as missing.

## Autopay not seen

Show **Autopay not seen** and restore normal priority when all are true:

- five days have passed since the expected date;
- a complete check succeeded after that point;
- no posted or pending candidate and no recorded payment exists.

A failed, stale, truncated, or disabled check shows **Could not check**, never
"not paid".

## Delivery

1. Payment roles and the reconciliation prerequisite.
2. Timing settings, expected date, and autopay labels.
3. Date-aware checks, strong match, and one-click record and complete.
4. Autopay minimum: extraction and the second action.
5. Autopay not seen.

Steps 2 and 3 deliver full autopay without waiting for minimum support.

## Acceptance

- [ ] An autopay bill shows its expected date and stays open until the operator
      completes it.
- [ ] A strong match offers one click; no schedule or check completes an action.
- [ ] A wrong account, amount, or date, or two equal candidates, is not strong.
- [ ] A minimum-autopay statement keeps two open actions after re-analysis and
      after a reminder or duplicate document is linked.
- [ ] One transaction never covers both actions.
- [ ] A missing payment is reported only after a successful, complete check.

## Open questions

- Do card payments from checking reach Tyrion bill matching as outflows with a
  recognizable payee? Verify with real data before step 3.
- Are five days right for the match window and grace period?
- Should Mission Control hide autopay actions until they are not seen?
