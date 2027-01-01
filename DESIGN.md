---
name: OWL Document IQ
description: Evidence-led document intelligence and review workspace
colors:
  canvas-light: "#f3f5f9"
  surface-light: "#ffffff"
  surface-hover-light: "#f3f5f9"
  border-light: "#cbd2de"
  text-light: "#18263c"
  text-muted-light: "#526179"
  action-light: "#1f5fa9"
  action-hover-light: "#174d89"
  success-light: "#14804d"
  warning-light: "#d67600"
  danger-light: "#cb3b37"
  selected-light: "#eaf2fe"
  canvas-dark: "#111827"
  surface-dark: "#1c2738"
  surface-hover-dark: "#263347"
  border-dark: "#46546a"
  text-dark: "#eef3fb"
  text-muted-dark: "#b2c0d3"
  action-dark: "#a4c7ff"
  action-hover-dark: "#c4dcff"
  action-fill-dark: "#2866a8"
  success-dark: "#3dd68c"
  warning-dark: "#f5a623"
  danger-dark: "#f67471"
  selected-dark: "#263b58"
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

# Design System: OWL Document IQ

<!-- impeccable:design-map -->
Name: OWL Document IQ
Colors: canvas-light #f3f5f9, surface-light #ffffff, surface-hover-light #f3f5f9, border-light #cbd2de, text-light #18263c, text-muted-light #526179, action-light #1f5fa9, action-hover-light #174d89, success-light #14804d (+16 more in the frontmatter)
Fonts: -apple-system (body)
Type sizes: body 14px
Radius: sm 6px, card 10px
North Star: "The Watchful Workbench"
Rules:
- The Signal Separation Rule. Brand gold is confined to the identity mark or
- The Contrast Before Color Rule. Normal text, including small buttons and
- The Category Tone Rule. `--tone-*` tokens in theme.css identify the kind of
  Triage work, always with an icon and text label. Never use them for status,
  urgency, or actions.
Don't:
- Don't use owl gold as an operational warning, action accent, or status cue.
- Don't replace the document context with oversized decorative cards or
- Don't introduce another interface icon family, page-local color meaning,
- Don't describe a planned interaction or component as already implemented,
Do:
- Do use the current product and journey documents to preserve evidence,
- Do use semantic tokens and shared controls, and check real theme/state
- Do distinguish technical state, business decisions, provenance, and
- Do identify deviations and add them to the
Components (10): Brand and icons, Buttons and links, Forms and filters, Cards and evidence, Button, Primary Button, Form Input, Status Badge, Card, Navigation Link
Map: frontend/src/styles/theme.css
Map: frontend/src/styles/components.css
Map: docs/design/active/ui-design-system-implementation-plan.md
Map: mockups/design-system/index.html
Map: PRODUCT.md
Map: docs/design/active/use-case-catalog-and-user-journeys.md
Map: docs/design/active/branding-rationale.md
Map: frontend/src/hooks/useTheme.ts
Full: .impeccable/design-full.md (read a section when you need its detail)
