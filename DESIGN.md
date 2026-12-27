---
name: OWL
description: Evidence-led document intelligence and review workspace
colors:
  canvas-light: "#f5f6fa"
  surface-light: "#ffffff"
  surface-hover-light: "#f8f9fc"
  border-light: "#e0e3ea"
  text-light: "#1a1d2e"
  text-muted-light: "#6b7280"
  action-light: "#3498db"
  action-hover-light: "#2e86c1"
  success-light: "#2ecc71"
  warning-light: "#f39c12"
  danger-light: "#e74c3c"
  selected-light: "#eef6ff"
  canvas-dark: "#0f1117"
  surface-dark: "#1a1d27"
  surface-hover-dark: "#222633"
  border-dark: "#2a2e3b"
  text-dark: "#e4e7ef"
  text-muted-dark: "#8b92a8"
  action-dark: "#4f8ff7"
  action-hover-dark: "#6ba0f9"
  success-dark: "#3dd68c"
  warning-dark: "#f5a623"
  danger-dark: "#ef5350"
  selected-dark: "#1e2a3d"
typography:
  body:
    fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
rounded:
  sm: "6px"
  card: "10px"
components:
  button:
    backgroundColor: "{colors.surface-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.sm}"
    padding: "8px 14px"
  button-primary:
    backgroundColor: "{colors.action-light}"
    textColor: "#ffffff"
    rounded: "{rounded.sm}"
    padding: "8px 14px"
  card:
    backgroundColor: "{colors.surface-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.card}"
    padding: "18px"
  input:
    backgroundColor: "{colors.canvas-light}"
    textColor: "{colors.text-light}"
    rounded: "{rounded.sm}"
    padding: "8px 12px"
---

# Design System: OWL

## Overview

**Creative North Star: "The Watchful Workbench"**

OWL is a branded, evidence-led workspace for making careful document decisions.
Its character is calm, precise, and quietly watchful: a family resemblance to
Mission Control's blue actions, cool surfaces, and compact operational language,
with OWL's own owl identity and a more generous document-reading canvas.
Keep queues dense enough to scan and reading surfaces calm enough to inspect.
Brand strengthens orientation, never competes with evidence or implies urgency.

This is the **target contract**, not a claim that every existing screen
conforms. Frontmatter inventories the values currently in
[`theme.css`](frontend/src/styles/theme.css) and
[`components.css`](frontend/src/styles/components.css), including values known
to need correction. Do not copy a value without checking its actual text,
background, and state. Proposed tokens and migration work are tracked in the
[implementation plan](docs/design/active/ui-design-system-implementation-plan.md).
The [visual review guide](mockups/design-system/index.html) illustrates the
current marks and palette alongside proposed component examples; this document
remains the authoritative contract.
The [product context](PRODUCT.md), [journeys](docs/design/active/use-case-catalog-and-user-journeys.md),
and [branding rationale](docs/design/active/branding-rationale.md) provide
product and domain context; domain-specific contracts remain authoritative.

The navigation architecture is still being decided in
[#286](https://github.com/rsocko/owl/issues/286). Existing routes are examples,
not an approved sitemap; do not infer a new hierarchy from this document.
When the navigation decision is approved, update this contract and the rollout
plan instead of implementing a competing model.

**Key Characteristics:**
- Balanced density: compact work lists, spacious evidence and document reading.
- Cool, restrained surfaces with one blue action voice and readable semantic signals.
- A recognizable owl identity, sparingly applied and distinct from warning color.
- Evidence, provenance, uncertainty, and recovery remain visible at decision time.
- Both themes and keyboard, touch, and reduced-motion use are first-class.

## Colors

Cool neutrals carry the workspace; blue identifies action, selection, and focus.
Green, amber, and red communicate distinct states. Color is never the sole cue.
The preferred direction uses deeper blues and warning amber closer to OWL's
existing hue. A badge or icon is not required: explore readable orange warning
text, with larger amber text where contrast allows. The wording must convey the
warning without relying on color. Warning and danger colors should also be
visually distinct. Exact theme-specific role pairs remain under review.
For dark status text, prefer the stronger current green and a red closer to
the current color over muted pastels, while validating each surface pair.
The selected light review palette uses `#14804d` green, `#cb3b37` red, and
`#d67600` amber. The user selected the amber for compact text knowing it fails
normal-text contrast on white (3.26:1): this is a known accessibility
nonconformance, not a fully compliant exception. The selection is shown in the
visual guide, not yet implemented in production.

### Current token inventory

These are **current CSS values**, not an accessibility certification. Alpha
backgrounds composite over their actual surface and must be checked there.
`--purple` and `--pink` exist in both themes but are not general semantic
status roles. `--selected-border` currently equals `--accent` in both themes.

| CSS role | Light | Dark | Intended use |
| --- | --- | --- | --- |
| `--bg` | `#f5f6fa` | `#0f1117` | Application canvas |
| `--card` | `#ffffff` | `#1a1d27` | Content surface |
| `--surface-hover` | `#f8f9fc` | `#222633` | Neutral hover or nested surface |
| `--border` | `#e0e3ea` | `#2a2e3b` | Quiet separation, not automatically a compliant control boundary |
| `--text` | `#1a1d2e` | `#e4e7ef` | Primary text |
| `--text-muted` | `#6b7280` | `#8b92a8` | Secondary text where contrast permits |
| `--accent`, `--accent-hover` | `#3498db`, `#2e86c1` | `#4f8ff7`, `#6ba0f9` | Action, selection and focus; split into accessible foreground/fill roles |
| `--success`, `--warning`, `--danger` | `#2ecc71`, `#f39c12`, `#e74c3c` | `#3dd68c`, `#f5a623`, `#ef5350` | Status signals; split text, fill and background roles |
| `--selected-bg` | `#eef6ff` | `#1e2a3d` | Selected surface, with a non-color cue |
| `--success-bg`, `--warning-bg`, `--danger-bg` | Corresponding RGB at 15% | Corresponding RGB at 15% | Low-emphasis state backgrounds |
| `--accent-bg`, `--muted-bg` | Accent and muted RGB at 12% | Accent at 15%, muted at 12% | Selected and subdued backgrounds |

**The Signal Separation Rule.** Brand gold is confined to the identity mark or
clearly decorative illustrations, not action controls, selected states,
badges, alerts, charts, or nearby status indicators. Amber means caution where
it conveys state. Labels and, when useful, icons or shape distinguish success,
warning, error, informational, neutral, selected, and disabled states.
Technical processing/failed states and business blocked/review-required
decisions are different concepts even if a visual tone overlaps.

**The Contrast Before Color Rule.** Normal text, including small buttons and
badges, must reach 4.5:1 against its actual background; large text at least 3:1.
The selected compact light amber described above is a documented departure from
this rule and must not be represented as meeting it.
Required control boundaries, state indicators, and focus indicators need 3:1
against adjacent colors. Check composited colors, hover, selected, both themes,
and overlays. Disabled controls remain legible, although WCAG exempts inactive
controls from minimum contrast. Do not claim existing tokens comply globally:
white against current light `--accent`, `--success`, and `--danger` is
approximately 3.15:1, 2.10:1, and 3.82:1 respectively. Repair the underlying
role pairs rather than darkening an entire palette without checking semantics.

Both themes are supported. [`useTheme`](frontend/src/hooks/useTheme.ts) uses a
saved choice when present and otherwise follows the system preference; preserve
the choice on return. Do not introduce a dark-only redesign or treat one theme
as an afterthought. A navy/slate identity is a direction, not permission to
change production values before the paired contrast and pilot checks in the plan.

## Typography

Use the existing system sans stack and build hierarchy with size, weight,
contrast, and spacing, not a decorative display font. The current base is
14px/1.5; shared buttons are 12.5px/600, compact table and badge labels are
smaller, and card titles are 0.95rem/700. These are observations, not a
complete scale: establish named, readable type roles in the token phase and
avoid expanding the use of tiny text.

Use sentence case and direct, specific language. Put the decision and subject
first; distinguish facts, suggestions, confidence, and stale data. Use tabular
numerals for aligned amounts, dates, counts, and similar scan-heavy values.
Do not encode information solely in uppercase, weight, icon, or color. Allow
long names, translations, zoomed text, large numbers, and unknown values to wrap
or expose their full text without hiding the action or meaning.

## Layout

Orient around the operator's next decision. On wide screens, keep queue context,
the selected document, and decision evidence visible together where useful;
give the actual document a quiet, readable canvas and an expand/open path. On
narrow screens, sequence the queue, selected item, evidence, and decision
without losing context or requiring horizontal page scrolling. Dense tables may
scroll within a labeled region or adapt to readable rows; preserve headings,
sorting, filters, and all actions. Do not force a dashboard layout onto reading.

The current shell has a 52px top bar, a 1400px maximum content width and
28px by 32px content padding. It changes navigation at 1150px, content padding
at 720px, and the header layout at 380px
([`layout.css`](frontend/src/styles/layout.css)); feature breakpoints vary.
These are observed implementation details, not a universal device taxonomy.
Prefer content-driven breakpoints and a consistent 4px-based rhythm (commonly
8, 12, 16, 20, and 24px) when building the future token scale; validate at
320px and 200% zoom as well as common phone, tablet, and desktop sizes.

Navigation must communicate current location, preserve a meaningful return
path and selected context, support direct links and browser history, and make
external destinations clear. Treat the current `TopNav` grouping and proposed
mobile navigation as provisional until #286 is resolved.

## Elevation & Depth

Use surface contrast and complete quiet borders before shadow. Static cards
use the existing subtle `0 1px 2px rgba(16, 24, 40, 0.04)` light shadow and
no card shadow in dark mode. Floating menus, tooltips, dialogs, and side panels
may use stronger shadows to communicate overlap, never urgency. Establish
shared overlay and stacking tokens rather than copying local shadow values.

Motion should explain a state change or direct manipulation, not decorate
routine review. Current buttons and theme transitions use about 150ms and the
spinner uses 800ms; these are not a complete motion system. Respect
`prefers-reduced-motion` by removing nonessential movement, shimmer, and
animated counts while preserving immediate feedback and progress information.
Never rely on animation alone to announce a result.

## Shapes

The existing small-control radius is 6px and card radius is 10px. Keep controls
and containers gently rounded, with full pills reserved for compact status or
filter chips. Prefer full borders, not decorative colored side rails; a selected
or focused control also needs a non-color cue. Establish a shared radius scale
and accessible control boundaries before expanding these values.

## Components

The current reusable starting points are
[`ui.tsx`](frontend/src/components/ui.tsx),
[`components.css`](frontend/src/styles/components.css), and
[`SortableTable.tsx`](frontend/src/components/SortableTable.tsx). Their
existence does **not** mean all behavior below is implemented. Prefer repairing
and extending shared primitives over creating page-specific copies.

### Brand and icons

Use Lucide for interface actions and consistent size/stroke within a context;
use an explicit text label for consequential or ambiguous actions and an
accessible name for every icon-only control. Decorative icons are hidden from
assistive technology. Do not use emoji or an owl as a substitute for an action,
severity, or focus indicator. User-selected correspondent emoji/icons remain
content, not a second application icon system.

**Selected identity:** the compact winged owl with yellow eye surrounds, white
centers, a branch and green leaf is the chosen shared OWL and Mission Control
mark. Keep the leaf at every size, including favicons and connector icons. The
[selected leaf design](mockups/design-system/index.html#independent-leaf-variations)
uses one leaf below 24 px and two leaves at 24 px and above. The leaf shapes
were newly drawn and the project owner has confirmed their clearance. The owl is
adapted from [SVG Repo #196440](https://www.svgrepo.com/svg/196440/owl), under
the [SVG Repo License](https://www.svgrepo.com/page/licensing/#SVG%20Repo).
The retained historical mockups use OWL's custom leaf in place of the earlier
Paperless-derived artwork.
OWL is independently owned and maintained, designed to complement and work with
Paperless-ngx, and is not affiliated with or endorsed by that project.

The header wordmark uses workbench blue `#2866a8` on light surfaces and a
readable light blue `#8fb8e0` on dark surfaces, rather than inheriting the
general action accent. The [visual review guide](mockups/design-system/index.html#identity-in-context)
preserves the comparison and selected direction. OWL's header uses the two-leaf
mark with the wordmark; its favicon and icon sprite use the small one-leaf mark.
Restrained empty-state illustration is optional, never needed to understand an
empty result.

### Buttons and links

Use a single primary action for the immediate decision, secondary/ghost actions
for alternatives, and a destructive variant only for actual destructive impact.
Use links for navigation and buttons for actions. Provide default, hover,
pressed, keyboard focus, disabled, and pending feedback; preserve the label and
prevent repeat submission while pending. Explain an unavailable action nearby;
do not make its reason discoverable only by hovering a disabled control.
Avoid a success-colored action that implies a decision has already occurred.

### Forms and filters

Associate visible labels and instructions with fields. Mark required inputs
explicitly, validate at an appropriate time, attach specific errors to the
field, and keep entered values after errors. Show original/current, proposed,
and changed values where a write matters; identify source and freshness at the
field when available. Resolve conflicts against newer authoritative data instead
of overwriting silently. Preserve meaningful review drafts across reloads when
the workflow supports draft storage; otherwise warn before losing unsaved work
and make the limitation clear. Never promise persistence not yet implemented.

Make filters distinct from navigation tabs: show applied filters, result counts,
and an accessible clear/reset path. Preserve filter and selection context on
return when feasible; distinguish no records from no matches.

### Tables, queues, and tabs

Use semantic table headers and rows for comparable records; sortable columns
must expose the current sort direction, not just an arrow. Keep stable selection,
keyboard access, clear row targets, relevant amounts/dates, and labeled bulk
eligibility. Preserve selected-row context when paging or returning from detail;
never apply a bulk decision to hidden or ineligible records without making the
scope explicit. `SortableTable` provides an existing starting point; its
accessibility and responsive behavior must be verified before treating it as
the finished contract.

Tabs switch peer views within a context; follow the WAI-ARIA tabs pattern when
implemented as tabs, including labeled tab panels, selected state, arrow-key
behavior and focus management. Navigation between routes remains links.
Use a visual distinction beyond color for the selected tab or filter.

### Cards and evidence

Cards group meaningful related content, not every line of data. A status summary
or evidence panel presents a short title, source, timestamp/freshness when
known, and a direct path to the relevant document or decision. Make model
suggestions distinguishable from deterministic rules, confirmed facts, and
human decisions. State what confidence describes and do not imply it is
calibrated unless evidence supports that claim. Show unknown or unavailable
values as such, never as zero or success.

### Dialogs, side panels, and destructive actions

Use a dialog for a decision requiring focused attention; use a side panel for
contextual details that benefit from keeping the underlying work visible.
Choose modal versus non-modal semantics deliberately. A modal has a label,
initial focus, contained focus, Escape/close behavior where safe, and focus
restoration to its trigger; a non-modal panel must not trap focus. On narrow
screens, a panel may become a full-width sheet without losing its label,
context, or close action. Do not dismiss a pending or unsaved decision silently.

For destructive or consequential writes, name the affected records, change,
downstream consequences, and reversibility. Offer an accurate preview before
material writes where feasible; require explicit confirmation where impact
warrants it, and an override reason where domain policy requires one.
Reversible actions may offer a real, time-bounded undo only if the underlying
operation supports it. [`ConfirmModal`](frontend/src/components/ConfirmModal.tsx)
is a starting point, not proof all these requirements are met.

### Feedback, recovery, and state

Loading identifies what is loading and does not erase the last trustworthy
context unnecessarily. Empty, filtered-empty, permission-denied, offline,
stale, conflict, failed, and partially successful states are distinct; say
what happened, what remains unchanged, and the next safe action. Announce
important asynchronous updates accessibly without moving focus unnecessarily.
`DocumentPreviewPane` is an example of distinguishing source unavailability
from preview failure and offering retry/Paperless recovery.

For multi-system operations, report OWL's authoritative result separately from
Paperless or Mission Control projection status. Never call a partial write a
complete success; show retry/repair without repeating an already completed
write. Present review-required and bulk-reviewed states explicitly.

### Accessibility and interaction baseline

All functionality works with keyboard alone, visible `:focus-visible` treatment,
logical focus order, and accessible names. Use native controls or established
accessible primitives rather than recreating keyboard behavior. Do not remove
an outline without a more visible replacement. Pointer targets should be at
least 24 by 24 CSS pixels under WCAG 2.2's target-size rule or meet its
exceptions; aim for 44 by 44 for primary touch actions. Ensure layouts reflow
at 320 CSS pixels and support 200% text resizing without loss of functionality.
Check screen-reader announcements and dialogs as well as automated contrast and
keyboard checks. Tooltips supplement, never replace, accessible names or
essential instructions.

## Do's and Don'ts

### Do:
- **Do** use the current product and journey documents to preserve evidence,
  correction, and system-ownership boundaries.
- **Do** use semantic tokens and shared controls, and check real theme/state
  combinations rather than assuming any one hex value is accessible.
- **Do** distinguish technical state, business decisions, provenance, and
  action priority with labels and appropriate visual treatment.
- **Do** identify deviations and add them to the
  [rollout plan](docs/design/active/ui-design-system-implementation-plan.md).

### Don't:
- **Don't** use owl gold as an operational warning, action accent, or status cue.
- **Don't** replace the document context with oversized decorative cards or
  recreate Mission Control's task dashboard inside OWL.
- **Don't** introduce another interface icon family, page-local color meaning,
  or a new shared primitive without a documented reason and migration path.
- **Don't** describe a planned interaction or component as already implemented,
  or silently change ownership and behavior for visual consistency.
