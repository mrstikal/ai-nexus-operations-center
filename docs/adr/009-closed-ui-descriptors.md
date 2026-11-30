# ADR 009: Closed UI Descriptors Instead of AG-UI/A2UI

- Status: Accepted (F47)
- Date: 2026-11-30

## Context

The assistant must help an operator investigate a case without turning model output into a UI or
authority surface. The plan evaluated AG-UI (a protocol for streaming agent state and events to a
client) and A2UI (generated UI descriptors interpreted by a renderer) and fixed this ADR summary in
advance: use ordinary React, a closed `UiDescriptor` schema and persisted SSE, with no AG-UI/A2UI
runtime dependency.

The concrete F47 needs are small and already modeled: a clarification form, an alternatives table, a
discrepancy list, an evidence list and an informational approval summary. The server, not the model,
owns labels, field keys, allowed operations, amounts, hashes, roles and evidence IDs. The browser must
never execute generated markup, generated code, an arbitrary URL or an AI-provided approve/reject
callback.

## Decision

Render contextual cards through a fixed React catalog in `packages/ui/src/descriptors/`:

- `clarification_form` uses registered case-input field keys and submits to the existing
  `POST /api/v1/cases/:caseId/input` path. The API re-validates the fields and records a human-input
  revision; a descriptor cannot bypass that service.
- `alternatives_table`, `discrepancy_list` and `evidence_list` are read-only value lists built from
  persisted calculation/reconciliation/evidence data.
- `approval_summary` is explicitly informational. Its approve/reject actions resolve only to the real
  `/approvals` screen; there is no callback, mutation or state change in the card.

`UiDescriptorView` re-validates every object with the strict Zod discriminated union at render time.
Unknown kinds, extra fields, HTML tags, control characters, unregistered field keys or non-UUID
action targets are rejected and never rendered. Descriptor action links come only from
`descriptorActionHref`, which maps the closed action enum to fixed same-origin routes and refuses to
accept a URL from a descriptor. Assistant answer text is one escaped text node; markdown is not
interpreted. Navigation to sources exists only through citations validated by the F46 backend, which
link to `/cases/:caseId?evidence=:evidenceId`.

The side panel is secondary: it is not modal, does not trap focus, keeps primary case controls
usable, focuses its question field when opened, closes on Escape and returns focus to its toggle.
Provisional tokens are rendered in a non-live region; one polite status message announces the final,
validated answer.

## Alternatives Considered

- **AG-UI bridge.** Rejected for core: a second agent-event protocol would duplicate the narrow
  persisted SSE contract, add a runtime dependency and not improve the single controlled frontend.
- **A2UI/generated component tree.** Rejected: interpreting a model- or server-generated schema at
  runtime widens the renderer surface (styles, links, callbacks, imports) and makes authorization
  depend on UI generation. The product only needs five bounded cards.
- **Iframe or sandboxed HTML cards.** Rejected: more isolation machinery than a typed React catalog,
  while still needing a URL/action trust boundary.
- **Markdown rendering of answers.** Rejected: model text could create misleading links or images.
  Citations are the only source navigation.
- **Approving from the panel.** Rejected: approval requires the exact whole-plan revision/hash,
  role separation, expiry and execution preconditions in the approval center. Generated content is
  never approval authority.

## Consequences

- Adding a new contextual card is a reviewed schema + component change, not a model capability.
- A malformed or future descriptor degrades to a visible "Card rejected" state instead of executing.
- The panel remains a read/compute helper; all business writes still follow typed proposal,
  approval and execution paths.
- AG-UI/A2UI interoperability remains a separately scoped future evaluation, not unfinished core
  work.

## Verification

`pnpm verify:phase F47` (cumulative lint/typecheck/build/unit tests plus the F47 Playwright suite)
covers descriptor rejection, forged action targets, HTML-safe answer rendering, citation navigation,
a real clarification revision, replay/zero-spend labeling, provisional versus final state,
screen-reader announcements and mobile focus management.
