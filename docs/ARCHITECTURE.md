# NEXUS Architecture

This guide describes the implemented local architecture, its boundaries and the decisions behind
them. It is source-linked; where a component is deferred or exercised only in replay that is stated
explicitly. The canonical stage instructions are in
[`NEXUS_IMPLEMENTATION_PLAN_final.md`](../NEXUS_IMPLEMENTATION_PLAN_final.md); wire contracts are in
[docs/CONTRACTS.md](CONTRACTS.md), actions in [docs/ACTIONS.md](ACTIONS.md), events in
[docs/EVENTS.md](EVENTS.md) and workflows in [docs/WORKFLOWS.md](WORKFLOWS.md).

## System context

```mermaid
graph TB
  subgraph Browser
    Operator[Operator / approver browser]
  end
  subgraph "Local Docker app profile"
    Web[Next.js web shell]
    API[NestJS API]
    Worker[NestJS worker]
    Sim[Private enterprise simulator]
    Extractor[Isolated document extractor]
    PG[(PostgreSQL 18 + pgvector)]
    MQ[(RabbitMQ)]
    Cache[(Valkey)]
    Blobs[(Private blob volume)]
  end
  Provider[(OpenRouter, live mode only)]
  Operator -->|same-origin /api| Web
  Web -->|allowlisted proxy| API
  API --> PG
  API --> Cache
  API --> Blobs
  Worker --> PG
  Worker -->|outbox publisher| MQ
  MQ -->|consumer inbox| Worker
  API -->|approved execution| Worker
  Worker --> Sim
  Worker --> Extractor
  Worker --> Blobs
  Worker -.->|live gateway, explicit admission| Provider
```

Only the web shell and API publish loopback ports in the `app` profile. The API is never the
browser origin: the web route handler forwards allowlisted paths, request headers and response
headers through the same-origin proxy ([`apps/web/src/lib/api.ts`](../apps/web/src/lib/api.ts)).
PostgreSQL holds the `nexus` and `enterprise` schemas with separate migration and runtime roles
([data ownership ADR](adr/002-data-ownership.md)); the extractor has no database access, no outbound
document URL resolution and a read-only, cap-dropped runtime
([document isolation ADR](adr/006-document-isolation.md),
[isolation checkpoint](checkpoints/F63.md)). The container/app-profile topology and onboarding are
recorded in the F66 verification (`tests/integration/f66-clean-start.test.ts`) and
[docs/OPERATIONS.md](OPERATIONS.md#f66-clean-local-packaging-and-onboarding).

## Domain and decision lifecycle

```mermaid
graph LR
  Intake[Case intake / document] --> Extract[Structured extraction]
  Extract --> Evidence[Evidence with source locators]
  Evidence --> Proposal[Immutable whole-plan proposal]
  Proposal --> Policy[Policy binding + revision hash]
  Policy --> Decision[Human role-slot decision]
  Decision --> Execution[Sequential deterministic execution]
  Execution --> Receipt[Command receipt per effect]
  Receipt --> History[Case history, audit and trace]
  Decision -->|reject / no action| History
  Execution -->|crash or partial plan| Reconcile[Receipt reconciliation / partial effects]
  Reconcile --> History
```

The proposal binds the exact case/evidence versions and a canonical plan hash; the decision service
recomputes consequences and checks exact role slots. Execution records immutable receipts and
compensating state, never a fictional rollback. See [docs/ACTIONS.md](ACTIONS.md) and
[the F13B recovery guide in ACTIONS](ACTIONS.md) for the implemented failure semantics, and
[the F61 checkpoint](checkpoints/F61.md) for the executable recovery matrix.

## Events, outbox and worker handoff

```mermaid
graph LR
  Mutation[Business mutation] --> TX[(Same DB transaction)]
  TX --> Outbox[Outbox row]
  Outbox --> Publisher[Publisher]
  Publisher --> Exchange[RabbitMQ nexus.events]
  Exchange --> Inbox[Consumer inbox dedupe]
  Inbox --> Journal[Workflow journal]
  Journal --> Job[Leased job]
  Job --> Step[Deterministic step]
  Step --> Outbox
  Job --> DLQ[Retry / dead letter]
```

Mutations write the outbox in the same transaction as the business row; consumers deduplicate into
an inbox and schedule exactly one workflow run per trigger. Leases, fences, retry/round caps, waits,
dependency wake-up and terminal-case rules live in the custom journal engine
([workflow engine ADR](adr/003-workflow-engine.md), [events ADR](adr/006-durable-events.md),
[docs/EVENTS.md](EVENTS.md), [docs/WORKFLOWS.md](WORKFLOWS.md)). The transport roles are separated
([transport roles ADR](adr/004-transport-roles.md)).

## Approval and execution sequence

```mermaid
sequenceDiagram
  participant Operator
  participant Web
  participant API
  participant Worker
  participant Sim as Enterprise simulator
  Operator->>Web: Launch replay / inspect evidence
  Web->>API: POST same-origin with CSRF
  API->>API: Validate policy + evidence versions
  API-->>Web: Immutable proposal with plan hash
  Operator->>Web: Approve as ops role
  Operator->>Web: Approve as finance role
  Web->>API: Decision with exact revision
  API->>Worker: Enqueue approved execution
  Worker->>Sim: Execute item with idempotency key
  Sim-->>Worker: Command receipt
  Worker->>API: Persist receipt + case history
  API-->>Web: Receipt-backed outcome
```

Approval authority is server-side; the UI only renders the roles the API reports. A stale revision,
expired approval or changed plan hash is rejected with no effect. The sequence is implemented by the
F13/F13A/F13B flow, hardened by the F31/F37-F40 verified commands and exercised end to end by the
F20/F34/F42/F44/E2E checkpoints; see [docs/ACTIONS.md](ACTIONS.md) and
[the tools-versus-commands ADR](adr/005-tools-vs-privileged-commands.md).

## Failure and partial-effect example

A plan executes item 1 (a simulator purchase order) and item 2 (a supplier message). If the process
crashes after item 1's remote commit, recovery looks up the original idempotency key and finds the
real receipt, so item 1 is recorded as succeeded exactly once. A partial correction or cancellation
records the prior receipt in a consumed handoff and suppresses the remaining item instead of claiming
a rollback. An unresolved persisted execution blocks the sandbox reset with `UNKNOWN_EFFECTS` and
keeps maintenance enabled rather than seeding over unknown effects. These paths are executable in
[`tests/integration/f61-command-recovery.test.ts`](../tests/integration/f61-command-recovery.test.ts)
and described in [the F61 checkpoint](checkpoints/F61.md).

## AI gateway and the live boundary

Replay is the default and the zero-spend path used by the demo. A model call is keyed by prompt,
configuration, schema and attempt identity; outputs are schema-validated; reservations, settlements,
uncertain charges and hard budget caps are persisted. Live mode is a separate, explicit per-operation
admission: the operator previews the pinned configuration, capability readiness and server ceiling,
lowers the maximum if desired and records specific spending consent, and the worker dispatches by the
persisted execution context rather than a global runtime flag. An API key alone enables nothing. The
F89 controlled fake-HTTP gate exercises the actual browser-to-worker-to-adapter path without a paid
call; real-provider smoke and quality remain separately authorized
([shared gateway ADR](adr/010-shared-live-replay-gateway.md), [docs/COSTS.md](COSTS.md),
[docs/EVALUATION.md](EVALUATION.md), [evidence map](LIVE_AI_EVIDENCE_MAP.md)).

## Runtime and packaging boundaries

- Host development runs the API and web from the workspace with loopback ports; the API resolves
  repository fixtures through an ancestor search so cwd `apps/api` and container `/app` behave the
  same.
- The packaged `app` profile uses pinned, multi-stage, nonroot images. Web/API are the only published
  ports. A one-shot `migrate` seeds idempotently and a root `volume-init` fixes blob-volume ownership
  before the nonroot services start. Replay after the build is offline.
- Chromium-only browser evidence, manual assistive-technology `NOT RUN`, packaged steady-state memory
  `NOT RUN`, and absent multi-host/production claims are recorded in
  [the F65 checkpoint](checkpoints/F65.md#residual-limitations) and
  [docs/OPERATIONS.md](OPERATIONS.md#f66-clean-local-packaging-and-onboarding).

## Decision records

| ADR | Decision |
| --- | --- |
| [001](adr/001-workspace.md) | TypeScript pnpm workspace, verification harness and phase gates |
| [002](adr/002-data-ownership.md) | Separate `nexus`/`enterprise` schemas, roles and grants |
| [003](adr/003-workflow-engine.md) | Custom journal/job/lease engine instead of an external orchestrator |
| [004](adr/004-transport-roles.md) | Broker/cache durability and ownership roles |
| [005](adr/005-tools-vs-privileged-commands.md) | Deterministic privileged commands, not model-chosen commands |
| [006 durable events](adr/006-durable-events.md) | Transactional outbox/inbox and retry/dead-letter rules |
| [006 document isolation](adr/006-document-isolation.md) | Parser privilege, blob/DB access and inert-content boundary |
| [007](adr/007-lexical-hybrid-retrieval.md) | Lexical plus embedding retrieval generations and replay boundary |
| [008](adr/008-db-trace-and-otel.md) | Database trace plus optional OTLP export |
| [009](adr/009-closed-ui-descriptors.md) | Closed UI descriptors and the AG-UI/A2UI boundary |
| [010](adr/010-shared-live-replay-gateway.md) | Shared live/replay model gateway |
| [011](adr/011-sandbox-isolation.md) | Sandbox reset isolation and retired-sandbox behavior |
| [012](adr/012-license-and-distribution.md) | License, notices, image pins and distribution obligations |
