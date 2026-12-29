---
title: "Agentic Document Investigations"
sidebar_label: Agentic Investigations
status: active
category: design
---

# Agentic document investigations

This is the agreed direction for [#535](https://github.com/rsocko/owl/issues/535).
The existing pilot is a starting point, not an implementation of this design.

The current pilot can search Paperless and let the operator explicitly select
up to four additional documents for one run, without creating relationships.
Search returns metadata to the UI and does not send anything to the model;
the question and selected document OCR are sent only after provider consent.
The pilot also supports follow-up questions within the current visit using the
same selected evidence. Follow-up jobs are held in server memory for at most
24 hours, while the discussion is lost when the page is left or refreshed.
Follow-ups cannot yet be saved. This is not yet an agent: model-assisted
discovery and the saved-report lifecycle below remain planned. Original pilot
reports still use the existing 30-day, lazy-expiration behavior.

The follow-up thread uses assistant-ui primitives with an OWL-owned runtime
adapter and the existing follow-up API. Consent, source scope, polling and
temporary state remain OWL responsibilities; assistant-ui does not provide
hosted storage or receive document data through a separate service.

## Outcome

An operator starts a read-only investigation from a document or a reviewed
series, asks a free-form question, and receives a report grounded in inspectable
evidence. Suggested questions are shortcuts, never a fixed menu. Follow-up
questions and material clarifications belong to the same investigation.
Report-first describes the presentation, not a limitation on conversation.

OWL may use a bounded, tool-using agent to decide what to search or inspect;
deterministic OWL code enforces authorization, data sharing, scope, limits,
and read-only behavior. Neither investigation nor evidence selection creates
document relationships or actions.

## Experience

1. Start in a document workspace or series. The initial question is editable;
   starter questions are optional.
2. Before discovery sends the question or metadata to the model, confirm once
   per investigation the configured provider and categories of data shared.
   The agent may search accessible library metadata broadly to suggest evidence.
3. Show suggested document cards with a reason, relevant metadata, and preview.
   The operator chooses which documents to include. Explicitly approve sending
   their OCR to the provider before the agent reads it. Adding more evidence
   later requires another explicit selection and authorization.
4. Show actual progress and a concise activity summary with expandable details
   of searches, approved documents read, limits and failures. Ask clarifying
   questions when ambiguity materially affects the investigation; otherwise
   state consequential assumptions.
5. Present a readable answer with claim-level source links and short OCR
   excerpts verified against the supplied source text. An exact match does not
   prove the claim. Open an existing OWL preview without losing the report;
   show page references or highlights only when reliably mapped. Identify
   missing, unavailable, empty or truncated evidence and incomplete searches.
6. Permit arbitrary follow-up questions. The approved scope stays visible;
   new documents require authorization before sharing their OCR. Explain that
   follow-ups may resend earlier context and approved evidence to the provider.
7. An unsaved investigation is temporary and expires after 24 hours. After
   reviewing a result, the operator can explicitly save its report, original
   question and evidence, with the option to include follow-up questions.
   Saved reports persist until deleted. Later follow-ups do not modify a saved
   snapshot unless the operator explicitly updates it. Backups have separate
   retention.

The UI must distinguish suggested, selected, and actually consulted sources.
Reports must not imply a comprehensive search, an established cause, or a
verified claim merely because a document was cited.

## Architecture and boundaries

```text
OWL UI -> OWL investigation agent -> scoped OWL capabilities -> Paperless
                                             ^
External client -> OWL MCP interface --------+  (phase 2)
```

Implement domain operations once, usable directly by the native agent and,
later, through OWL's MCP interface. OWL mediates Paperless access and supplies
OWL-specific series, relationships and coverage. MCP is a transport/interface,
not itself an authorization or approval boundary. An independent Paperless MCP
integration is a separate future decision; do not silently give the agent
unrestricted access to both.

Candidate capabilities include bounded metadata search, reviewed series
membership and relationships, and reading approved document evidence. Use the
question to inform candidate search; include limits, incomplete results, and
reasons for suggestions. Enforce access checks and the approved scope at each
operation, treat tool output and documents as untrusted, and bound calls, data,
duration and provider cost. Model instructions alone do not enforce policy.

The current deployment uses OWL's configured Paperless account, not per-user
Paperless authorization. The current Settings switch remains the default-off
feature gate. External MCP requires its own authenticated, authorized access,
consent and audit design before release. Never expose raw OCR, sensitive tool
arguments, or model reasoning as default activity detail.

## Phases

### MVP: native investigation

- Document and reviewed-series entry points; free-form questions and follow-ups.
- Query-informed library metadata discovery with per-investigation provider
  consent; explicit document selection and OCR sharing consent.
- Read-only bounded agent tools backed by shared OWL services, actionable
  clarification and source-expansion pauses.
- Report-first presentation, verified excerpts, document cards and previews,
  accurate source coverage and expandable real activity.
- Explicit save, optional follow-up questions, snapshot update and delete;
  24-hour expiration of unsaved work and durable saved history.
- Clear failures, access changes, interruption, recovery and retention behavior.
  Support leaving and returning without treating in-process tasks as durable.

Evaluate [assistant-ui](https://github.com/assistant-ui/assistant-ui) first
against [CopilotKit](https://github.com/CopilotKit/CopilotKit), using synthetic
data: custom FastAPI integration, streaming, tool activity, source cards, approval
pauses, accessibility, and OWL-controlled storage. Do not require hosted
persistence or send documents to a third party during evaluation. Begin an
assistant-ui integration MVP based on the synthetic evaluation below; OWL
remains responsible for safety, jobs, evidence and persistence.

#### Evaluation so far

An isolated synthetic prototype with `@assistant-ui/react` 0.15.45 (MIT)
demonstrated a custom local API adapter, candidate approval, job polling,
source cards, an arbitrary follow-up and browser-local save/reload. The save
was **not** OWL persistence. Its build passed with a large-chunk warning.
[assistant-ui's custom runtime](https://www.assistant-ui.com/docs/runtimes/custom/local-runtime)
supports an OWL-owned backend without hosted persistence.

CopilotKit's [runtime](https://docs.copilotkit.ai/langgraph-fastapi/backend/copilot-runtime)
and [AG-UI protocol](https://docs.copilotkit.ai/langgraph-fastapi/backend/ag-ui)
are plausible alternatives, but a working CopilotKit adapter was not tested.
The installed preview UI package emitted a deprecation warning. The current
decision is to incorporate assistant-ui incrementally. The follow-up thread
now uses its external-store runtime in OWL; streaming, real tool activity,
durable follow-up persistence and the broader investigation integration remain
unimplemented. Accessibility requires further validation in the integrated UI.

#### Assistant-ui experience opportunities

assistant-ui provides composable React primitives, not an investigation engine.
Keep the report-first presentation and use the library where it reduces custom
conversation UI. Its hosted persistence is optional; the production integration
must use OWL-owned state and the configured provider, not a third-party service.

| Opportunity | Library contribution | OWL responsibility |
|---|---|---|
| Conversation | Message thread, composer, scrolling, copy, edit and retry controls | Define which controls make sense for an investigation and how they affect snapshots |
| Activity | Render expandable status and tool-call components | Emit real, bounded events and explain coverage, failures and limitations; never invent activity or reveal private reasoning |
| Evidence | Render custom source cards beside findings | Verify excerpts against supplied OCR, link claims to approved sources, and open OWL's existing preview |
| Approvals | Render inline approval and denial controls | Enforce provider consent, approved scope and access on the server |
| Streaming and recovery | Present incremental content and loading or error states | Provide honest streaming events, cancellation and durable job recovery; avoid presenting unverified partial claims as verified |
| Accessibility and formatting | Supply reusable keyboard-aware primitives and formatted messages | Integrate and test the resulting OWL experience |

As the implementation matures, consider editing a question to explore an
alternative, comparing investigation versions, copying or exporting a report,
and explicitly adding a document to a follow-up. These are opportunities, not
automatic library features or additional MVP commitments. Adding evidence
still requires fresh authorization, and follow-ups never silently change a
saved snapshot. Page references and highlights require reliable source mapping.

### Phase 2

Add a read-only OWL MCP entry point for external clients, after its access and
consent model is defined. Add correspondent and selected-document-list entry
points and scoped collection history. Keep discovery and document content
sharing explicit for each client.

### Later

Consider AI-proposed actions with explicit approval, central discovery and
notifications, additional source integrations, and scheduled checks. These are
not approved for the MVP.

## Implementation decisions and acceptance

- Design a real temporary/saved data model, deletion/expiration mechanism,
  backup guidance and recovery behavior; the pilot's lazy 30-day deletion and
  in-process job do not satisfy the intended lifecycle.
- Define snapshot contents, including whether selected follow-up answers or
  excerpts are saved, and how source changes or revoked access affect reports.
- Validate the interaction using synthetic data, including document and series
  origins, candidate selection, refusals, empty/truncated OCR, model/tool
  failure, leaving and returning, and saved versus temporary results.
- Confirm saved and temporary investigation content remains self-hosted;
  model-provider data handling and logging are separately disclosed.
- The existing pilot was for evaluation and may be replaced as the MVP is
  built. Handle existing stored reports deliberately; do not silently delete
  them. Do not claim planned capabilities are implemented.
