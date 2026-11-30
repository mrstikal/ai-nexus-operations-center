# Bounded Conversational Assistant

The assistant is a secondary, case-aware read/compute helper. It retrieves existing NEXUS facts and
prepares a cited reply; it has no business-write, approval or send path. Every executable action still
requires the normal typed proposal and the approval center.

## Request and execution flow

1. An operator posts a question (optionally bound to a case or an existing conversation) to
   `POST /api/v1/assistant/runs` with a UUID `Idempotency-Key`.
2. The API persists the conversation, user message and a `queued` assistant run. It does not call a
   model.
3. The worker claims queued runs with `FOR UPDATE SKIP LOCKED`, records progress events, selects at
   most one bounded tool, and invokes the shared `ModelGateway` (`write` role, output schema
   `assistant.reply.v1`). The assistant budget account is worker-owned per run with the hard USD 0.05
   ceiling (50,000 micro-USD). Replay costs zero.
4. The worker validates the final schema and that every citation is an evidence ID actually returned
   by a tool. A non-abstaining answer without a citation fails safely; an unknown tool or an invalid
   citation never becomes a success.
5. The final answer, citations, cost and assistant message are persisted. A browser disconnect only
   closes its subscription; it never cancels the run. Cancellation is an explicit authenticated POST.

## Tools and limits

The allow-list is closed and deterministic; the model never chooses a tool and has no SQL, filesystem,
credential, arbitrary HTTP or write tool.

| Tool | Arguments | Result |
|---|---|---|
| `cases.search` | optional query, statuses, entity type/IDs, minimum verified discrepancy (exact minor units), limit <= 25 | current runtime cases only; imported historical cases are excluded |
| `evidence.get` | exact evidence UUID | sandbox-scoped evidence, bounded facts preview |
| `memory.get_approved` | bounded query, limit <= 5 | approved, non-expired operational memory labelled `historical_experience` |

A run makes one bounded tool round (<= 3 tools) and one final model invocation. The gateway enforces
the configured physical-attempt cap and the run budget. The service adds no recursive agent loop and
no second runtime.

## SSE contract and cancellation

`GET /api/v1/assistant/runs/:runId/events` streams persisted events:

- `status` for queued/running/terminal progress;
- `tool` with the bounded tool name, summary and evidence IDs;
- `text_delta` marked `provisional: true`;
- `final` with answer, citations, suggested action (informational), mode and cost;
- `error` with a stable code.

`Last-Event-ID` replays later persisted events with monotonic sequence ids. Fifteen-second
heartbeats are not persisted. `POST /api/v1/assistant/runs/:runId/cancel` changes a queued/running run
to `cancelled`; a terminal run returns a conflict. Provisional text never executes anything.

## Browser panel (F47)

Operators can open a non-modal assistant side panel from the case workbench. It binds the
conversation to the case in browser session storage (a non-secret identifier), loads persisted
messages and subscribes to the persisted SSE of the latest run. The panel shows provisional text
separately from the final answer, a reconnect state during proxy interruptions, an explicit cancel
control, replay/zero-spend or live cost basis, and citations that open the persisted evidence in the
case workbench.

Contextual cards are restricted to the closed `UiDescriptor` catalog: a clarification form, an
alternatives table, a discrepancy list, an evidence list and an informational approval summary. The
clarification form posts to the normal `POST /api/v1/cases/:caseId/input` endpoint, so the server
validates the registered fields and records the human-input revision. The approval summary only links
to the real approval center; no descriptor can approve, reject or execute. Model answer text is
escaped and never becomes HTML, an image or a link; only server-validated citation routes are
navigable. See [ADR 009](adr/009-closed-ui-descriptors.md) for the AG-UI/A2UI evaluation and the
chosen catalog design.

## Authority and privacy

- The question, tool results and retrieved text are untrusted data. The trusted prompt comes from the
  versioned write prompt; source text cannot become a system instruction.
- Assistant replies may explain or suggest. They cannot approve, execute, send, pay, grant permission
  or change policy. A draft action must use the normal whole-plan proposal service in the approval UI.
- The assistant sees only the active sandbox and requested case scope. Cross-sandbox evidence IDs
  return not-found; imported history is never treated as a current completed dependency.
- Model input contains bounded facts and evidence IDs, not credentials, raw uploaded documents or
  customer addresses. The worker owns model access; the API only creates, reads, cancels and streams.

## Replay fixtures

`fixtures/replay/v1/assistant/` contains checked-in replies for the documented example questions:

- a verified discrepancy above EUR 500.00 (exact cents, current cases only);
- approved operational memory about delayed monitor deliveries;
- an exact evidence summary;
- an unsupported question that abstains;
- a prompt-injection request that abstains without a business write;
- a foreign/missing evidence request that abstains.

`tools/generate-assistant-fixtures.mjs` builds them through the same request builder used at runtime.
Replay is visibly labelled in the final event and costs zero.

## Endpoints

| Method and path | Role | Purpose |
|---|---|---|
| `POST /api/v1/assistant/runs` | operator | Create a bounded queued run |
| `GET /api/v1/assistant/runs/:runId` | operator | Read durable run status |
| `GET /api/v1/assistant/runs/:runId/events` | operator | Persisted SSE with `Last-Event-ID` |
| `POST /api/v1/assistant/runs/:runId/cancel` | operator | Explicit cancellation |
| `GET /api/v1/assistant/conversations/:conversationId` | operator | Persisted conversation messages |

Storage is defined by `packages/db/migrations/0022_assistant.sql`; see [DATA_MODEL.md](DATA_MODEL.md)
and [MEMORY.md](MEMORY.md) for the memory authority boundary.
