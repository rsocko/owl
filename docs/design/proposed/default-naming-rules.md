---
title: "Default Naming Rules"
---

# Default Naming Rules

*Status: Proposed*

Tracks [#903](https://github.com/rsocko/owl/issues/903). Related:
[#81](https://github.com/rsocko/owl/issues/81),
[#933](https://github.com/rsocko/owl/issues/933),
[#936](https://github.com/rsocko/owl/issues/936),
[#938](https://github.com/rsocko/owl/issues/938),
[#945](https://github.com/rsocko/owl/issues/945), and the quick triage plan in
[#948](https://github.com/rsocko/owl/pull/948).

## Outcome

A document gets a sensible default title from its correspondent, document type,
or tags, even when it is not in a series. The operator can always override it.

## What exists

- Reusable rules in **Settings → Documents & automation → Document naming
  rules**, using the same pattern builder as series. Conditions are
  correspondent, document type, and tag (exact or descendant), in any
  combination. Manual-only patterns are also supported.
- A confirmed series convention overrides reusable rules.
- The Inbox suggests a rule's title. Bulk review applies titles to existing
  documents and records accepted variations.
- Needs Review groups title findings by series or rule.
- Series conventions can rename newly added members automatically
  (`on_add: automatic`).

## Gaps

1. A rule outranks another only if its conditions are a superset. A
   correspondent rule and a document type rule that both match therefore
   conflict, which makes broad defaults unusable together.
2. Every rule needs a condition, so there is no global fallback.
3. The Inbox suggestion is separate from the Title field, and for series members
   it is only a link to the series.
4. Other document editors (Browse detail, Needs Review, Actions) show no rule
   suggestion.
5. Rules never fill a title.

## Decisions

| Topic | Decision |
|---|---|
| Correspondent rule vs. document type rule | Correspondent wins |
| Global fallback | Add one rule with no conditions |
| First level of automation | Suggest, plus opt-in auto-fill of the unsaved Inbox title |
| Existing documents | Renamed only through bulk review |
| Setup location | The existing rule list and builder |

## Precedence

Highest first:

| Rank | Source |
|---|---|
| 1 | A title the operator typed or accepted |
| 2 | Confirmed series convention |
| 3 | Rule with correspondent and document type |
| 4 | Rule with correspondent |
| 5 | Rule with document type |
| 6 | Rule with a tag only |
| 7 | Global fallback rule |
| 8 | AI or Paperless title suggestion |

- Ranks 3 to 5 may also have a tag condition. Within a rank, a rule with a tag
  beats one without, and a deeper tag beats its ancestor. An exact tag beats a
  descendant rule for the same parent.
- Unrelated tag rules in the same rank still conflict, because a document can
  carry both tags.
- If the winning rule is missing a required value, OWL asks for it. It does not
  fall back to a broader rule, so the chosen pattern stays predictable.
- A series member whose series has no convention, or whose membership is not
  confirmed, uses reusable rules. Two series conventions still conflict.
- Manual-only patterns never take part.

Some overlaps that conflict today will resolve under this order, so bulk review
and Needs Review counts can change.

## Setup

- Keep one rule list and builder in Settings. Do not store patterns on
  correspondents or document types.
- Add **Use as default for…** beside the Title field. It opens the builder with
  the document's correspondent and type filled in. If a rule with those
  conditions exists, it opens that rule.
- Order the rule list by precedence, with the global fallback last.
- In a suggestion, name the winning rule and the matching rules it outranked.

### Global fallback

- A matching rule with no conditions, shown as **Everything else**. The existing
  unique index already limits it to one per deployment.
- Relax the model validator and the table's `CHECK` constraint. The constraint
  change needs a table rebuild that keeps accepted variations.
- Default its Needs Review findings to off. It would otherwise scan every
  document, and the scan stops after 100 pages of 100.

## When a rule applies

### Suggest (default)

Show the rule or series title as a **Suggested** chip under Title, the same as
other field suggestions, including its missing-value choices and dismissal.
Show it in every document editor. Suggestions never write by themselves.

### Auto-fill (opt-in per rule)

Reuse the convention's `on_add: automatic` setting, labelled **Fill the title
automatically** for rules. OWL fills the title draft only when all of these are
true:

- the document is being reviewed in the Inbox and writes are enabled;
- one rule wins and has every required value;
- the operator has not typed in the title field;
- the operator has not accepted a different title for this document and rule.

While filled:

- show **Filled from _rule name_** and the previous title with **Keep**;
- update when correspondent, type, date, tags, or custom fields change, and
  restore the previous title if no rule qualifies;
- write only when the operator saves or files.

**Keep**, or saving a different title, must record an accepted variation so the
rule does not refill it on reopening. Today only bulk review records one.

Limit: until [#933](https://github.com/rsocko/owl/issues/933), OWL cannot tell
whether an existing title was set by a person in Paperless. Auto-fill may
replace such a title in the draft. The previous title stays visible and nothing
is written without save or file.

Once drafts auto-save ([#936](https://github.com/rsocko/owl/issues/936)), a
filled draft becomes a write. Auto-fill must then meet the auto-write conditions
below.

### Auto-write on arrival (later)

Not part of the first release. It depends on #81, #933, and #938:

- only unfiled documents whose title the operator has not set or confirmed;
- correspondent and type confirmed, or passing the #938 auto-apply gate;
- recorded in the provenance ledger with source `rule`, restorable, and marked
  unreviewed;
- recalculated after core metadata and series matching change.

### Never

Automatically rename a filed or confirmed document, apply a rule to existing
documents because it was created or edited, or create a correspondent or type.
A title change may also rename the stored file if the Paperless storage path
uses the title.

## Phases

| Phase | Work | Size |
|---|---|---|
| 1 | Precedence ranking and global fallback | S–M |
| 2 | Suggestion chip in all editors, series titles included, **Use as default for…** | M |
| 3 | Opt-in auto-fill, **Keep**, accepted variations from the editor | M |
| 4 | Auto-write on arrival, after #81, #933, and #938 | M |

## Out of scope

Conditions on document kind, storage path, or custom field values. Add them when
a real naming need cannot be expressed with correspondent, type, or tag.

## Open questions

- Should a draft changed only by auto-fill trigger the unsaved-changes warning?
  Proposed: yes, because leaving would discard the visible title.
