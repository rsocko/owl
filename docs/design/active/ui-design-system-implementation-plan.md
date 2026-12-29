---
title: "OWL UI Design System Implementation Plan"
---

# OWL UI design system implementation plan

**Status:** Rollout in progress; the OWL wordmark and shared palette are updated,
but the broader implementation and audit are not complete.
The [design system](../../../DESIGN.md) is the target contract and current token
inventory. The [product context](../../../PRODUCT.md) and
[user journeys](use-case-catalog-and-user-journeys.md) govern user outcomes.
Issue [#287](https://github.com/rsocko/owl/issues/287) covers the design
contract; [#288](https://github.com/rsocko/owl/issues/288) covers workflow
prototypes, and [#289](https://github.com/rsocko/owl/issues/289) covers
subsequent implementation consolidation.
Use the [visual review guide](../../../mockups/design-system/index.html) to
compare the existing marks and palettes and inspect illustrative target states.

## Decisions and constraints

- **Direction:** a branded, cool navy/slate OWL workbench related to Mission
  Control; blue functional actions and restrained owl identity. Keep both
  light and dark themes. Dense review and comfortable document reading serve
  different jobs and do not need identical spacing. The preferred direction
  uses the deeper proposed blues and amber closer to the current warning color.
  Explore warning text without a badge or icon; final text, accent and surface
  pairs remain subject to accessibility and visual review. For dark status text,
  favor the stronger current green and a red closer to the current CSS.
  The selected light review palette uses `#14804d` success, `#cb3b37` danger,
  and `#d67600` warning, now reflected in the shared light theme. The user selected compact amber knowing that it fails
  contrast on white; record this as an accessibility nonconformance, not a
  claim of compliance, when planning adoption.
- **Selected identity:** the compact winged owl with yellow-surround eyes,
  white centers, a branch and green leaf; retain the leaf at every size in OWL
  and Mission Control. The project owner confirmed clearance of the newly drawn
  leaf design: use one leaf below 24 px and two at 24 px and above. Historical
  mockups use the custom leaf in place of the earlier Paperless-derived artwork.
- **Dependency:** [#286](https://github.com/rsocko/owl/issues/286), the
  product-wide information architecture, is open. Foundations, identity review,
  and isolated component pilots can proceed without inventing route moves.
  Final navigation structure, labels, and any route migration must follow #286.
- **Boundary:** this is a staged convergence plan, not authorization for a
  blanket rewrite, changing domain workflows, or installing a new UI stack.
  Preserve source-system authority and working behavior; use feature flags or
  reversible increments when changes alter user-visible behavior.

## Evidence and gap inventory

| Area | Evidence today | Decision and gap |
| --- | --- | --- |
| Theme | `frontend/src/styles/theme.css`; `frontend/src/hooks/useTheme.ts` | **Adopt/extend:** light/dark canvas, system font and saved/system preference. Split foreground, solid fill, border and subtle background roles; audit all pairs. Existing light accent and status fills cannot universally support white small text. |
| Hierarchy | `frontend/src/styles/layout.css`, `components.css` | **Adopt/extend:** compact shell, modest card borders, low elevation; define type, spacing, control height and overlay scales rather than adding more one-off values. |
| Brand | `frontend/public/favicon.svg`, `frontend/public/icons.svg`, `TopNav.tsx` | **Adopt/extend:** the OWL shell, favicon and sprite use the selected winged identity. Coordinate matching adoption in Mission Control. |
| Core controls | `frontend/src/components/ui.tsx`, `components.css` | **Adopt/repair:** button, badge, card, filters, tabs, tooltip and modal are starting points. Focus handling, contrast, keyboard semantics and state coverage need verification and remediation; not all are guaranteed by a shared class. |
| Dense review | `SortableTable.tsx`, `DocumentWorkspace.tsx`, `DocumentBrowser.tsx` | **Adopt/extend:** scan-oriented lists and document context. Test sorting announcements, selection/return, keyboard operation and narrow-width behavior before promoting patterns. |
| Contextual decisions | `ConfirmModal.tsx`, `DocumentViewerModal.tsx`, `DocumentPreviewPane.tsx` | **Adopt/repair:** confirmation and preview/recovery patterns; audit dialog semantics, focus restoration, write preview and unsaved/pending handling. |
| Feature CSS | `frontend/src/styles/` and component-local CSS | **Converge gradually:** feature-specific breakpoints, hard-coded colors, focus rules and overlays have grown independently. Inventory by use and risk, not by file count alone. |
| Feedback | `ui.tsx`, `UndoToast.tsx`, preview and relationship notices | **Adopt/extend:** loading, empty, retry and undo patterns; define cross-system partial success, stale/conflict, durable draft and accessible announcement behavior. |
| Icons | `lucide-react` plus emoji, inline SVG and custom marks | **Adopt/retire:** Lucide for UI actions; retain meaningful product/provenance marks and user-selected content. Replace ambiguous functional emoji or duplicate icon libraries as touched, without changing user data. |

Reference, not dependency: [Mission Control's design system](https://github.com/rsocko/mission-control/blob/main/DESIGN.md)
provides a useful sibling pattern for surface-led depth, blue action, Lucide,
and compact operational hierarchy. [RyMessage's theme implementation](https://github.com/rsocko/rymessage/blob/main/src/app/theme.ts)
and [design-system rollout](https://github.com/rsocko/rymessage/blob/main/docs/design/DESIGN-SYSTEM-PLAN.md)
illustrate theme parity and incremental migration. Their font, color, UI stack,
and mobile layout choices are not automatically OWL requirements.

## Sequenced rollout and exit gates

### 0. Review the contract and resolve identity

1. Review `DESIGN.md` with the operator against representative intake,
   action, and evidence journeys. Record decisions and exceptions there.
2. The compact winged mark with its green leaf has been selected for all sizes.
   Record provenance and source licenses, and coordinate adoption in each
   repository separately.
   Check its legibility in both themes at favicon, navigation and connector sizes.
3. Finish #286 before finalizing navigation structure or migration. Reconcile
   the approved architecture and journey entry/return paths with this contract.

**Exit:** contract reviewed, identity decision recorded, #286 disposition
explicit. Do not mark the entire system implemented at this gate.

### 1. Foundations and measurable accessibility

1. Inventory actual color pairs and feature overrides in light/dark. Define
   semantic foreground, surface, border, focus, selection and status tokens;
   preserve legacy aliases during transition. Verify alpha composites on their
   actual surfaces. Define separate on-solid text and action/status fills.
2. Add named type, spacing, radius, elevation, focus and motion roles using the
   existing CSS approach; minimize needless visual churn. Preserve system theme
   detection and the saved preference.
3. Test normal text at 4.5:1, large text and required non-text UI at 3:1 in
   both themes, including hover, focus, selected, status badges and controls.
   Record failures as defects, not exceptions hidden in the palette.
4. Establish global visible keyboard focus and reduced-motion behavior without
   removing more-specific accessible states. Verify at 200% zoom and 320 CSS
   pixels, with 24px minimum targets or documented WCAG exceptions and a 44px
   target for primary touch actions.

**Exit:** token mapping and alias policy documented; automated contrast checks
cover supported role pairs; a keyboard, zoom, reflow and reduced-motion
checklist has passed on both themes. Any residual exception has an owner,
surface, risk, and tracked follow-up.

### 2. Shared primitives and interaction contracts

1. Upgrade existing `ui.tsx` components and extract only repeated patterns:
   buttons/links, labeled icon buttons, fields, status badges, filters, tabs,
   menus, dialog/sheet, tooltip, loading, empty, error, and notices.
2. Use accessible native or existing proven primitives for modal focus
   containment/restoration and tabs/menu keyboard behavior. Cover pending,
   disabled, error, selected and focus-visible states without color-only cues.
3. Define composable patterns for evidence/provenance, freshness/confidence,
   preview-before-write, stale conflicts, partial success and genuine undo.
   Reuse existing domain behavior; no design primitive may invent write
   authority or imply a background projection succeeded.
4. Add focused component tests for behavior, keyboard and accessibility
   semantics; add screenshot coverage where deterministic and supported by the
   existing tooling. Keep each component's public usage and exceptions discoverable.

**Exit:** a small maintained primitive catalog with documented examples and
state matrix; tests exercise both normal and failure/recovery behavior. Existing
call sites remain functional while migration is incremental.

### 3. Prove the system on representative journeys

Pilot with realistic, synthetic minimum/typical/high-volume data before broad
adoption. Coordinate workflow prototypes with #288:

| Pilot | Why | Required checks |
| --- | --- | --- |
| Inbox document workspace | Dense queue, field edits, source document | Keyboard queue selection, review draft/unsaved warning, source and field provenance, stale conflict, narrow screen, preview unavailable |
| Action review | Repeated decisions and financial consequence | Context retained between items, correct primary/destructive action, partial projection, no accidental completion, focus restoration |
| Needs Review or relationships | Uncertainty and multiple pieces of evidence | Suggestion vs confirmed fact, confidence/freshness, evidence link, explicit override, bulk scope and recovery |

Check light and dark, desktop and narrow/mobile, keyboard-only, reduced motion,
200% zoom, long content, empty/loading/error, slow or unavailable sources, and
external handoffs. Record observations, screenshots where feasible, and
decisions; validate against the actual data/API contracts rather than polished
mockups alone.

**Exit:** operator reviews each pilot; blockers and deliberate exceptions are
recorded and shared primitives adjusted before scaling.

### 4. Incremental adoption and regression control

1. In #289, migrate by journey and risk: shared shell only after #286, then
   high-frequency review surfaces, then specialist/admin surfaces. Keep routes,
   deep links, audit/history access and business behavior intact.
2. For each changed surface, inventory old styles and interaction states,
   substitute shared roles/primitives, test the matrix above, and remove only
   superseded local rules. Do not make a cosmetic change to unrelated screens.
3. Add repository checks for new hard-coded semantic colors, inaccessible
   controls, and design-token drift only after the baseline and exceptions are
   known. Avoid noisy rules that encourage disabling checks.
4. Track per-surface adoption in the implementing work: owner, files, shared
   components, both themes, responsive and accessibility results, outstanding
   exceptions and follow-up. A passing build alone is not evidence of adoption.

**Exit:** all in-scope surfaces have an explicit adoption or exception record;
the shared system and docs match shipped behavior. Future screens use the
review gate below.

## Review gate for every new or materially changed surface

- Identify its user job, primary decision, source of truth, and existing
  primitive; link any necessary domain contract.
- Check light/dark contrast, focus/keyboard, touch/reflow, zoom, reduced motion,
  accessible names and non-color state cues.
- Exercise loading, empty, error, stale/conflict, partial success and recovery
  where applicable; preserve draft and return context.
- Confirm that icon meaning, action hierarchy, terminology and evidence follow
  `DESIGN.md`; do not invent new colors or status meanings locally.
- Document any exception, reason, owner, and planned resolution. Update the
  design system when the shared contract intentionally changes.
