# NEXUS AI Operations Center

NEXUS is a replay-first operations workbench for a fictional distributor, **Northstar Commerce**. It
shows how an AI assistant can help a human investigate a business exception while deterministic
code keeps authority: exact stock and deadline calculations, policy-bound proposals, role-separated
approvals and receipt-backed simulated execution. Every replay path costs zero inference and needs
no key. Live AI is opt-in per operation: it requires an approved model configuration, an explicit
preview, a maximum no higher than the operation ceiling (lower it if desired) and spending consent,
and a key is never consent to spend.

This is a local, auditable implementation of the product brief, not a hosted service or a production
readiness claim. The evidence, limitations and `NOT RUN` items are listed below and linked to their
sources.

## 60-second overview

- **Business problem.** A supplier delay threatens a customer deadline. A human must decide between
  waiting, an alternative supplier and informing the customer, with exact operational and financial
  consequences.
- **Where AI helps.** Extract and structure the incoming document, summarize evidence and propose
  options. Model output is schema-validated and never executes an action.
- **Where deterministic code controls.** Stock, inbound coverage, deadline allocation, option cost,
  policy binding, required roles, revision hashes, approval provenance, execution receipts and
  partial-effect recovery are computed or enforced by ordinary code and database constraints.
- **What you can do in a minute.** Launch the supply replay, follow the case workbench from intake
  to evidence to a whole-plan proposal, then approve it with the exact ops and finance roles and see
  the simulated receipts. No API key and no paid call are involved.

## Quick start

Prerequisites: Docker with Compose v2, Node 26.13.1 (`.nvmrc`), pnpm 12.23.0 and about 15 GiB free
disk. The first image build needs network access for base images/npm packages; replay afterwards is
offline.

```bash
nvm use 26.13.1
pnpm install --frozen-lockfile
pnpm infra:up          # generates ignored .env credentials
pnpm doctor            # preflight without printing secrets
docker compose --env-file .env -f infra/compose.yaml --profile app up --build --wait
# open http://127.0.0.1:3000 and sign in as operator
```

Sign in with one of the seeded local accounts: `operator`, `ops.approver` or `finance.admin`.
Their passwords are the `NEXUS_LOCAL_PASSWORD_OPERATOR`, `NEXUS_LOCAL_PASSWORD_OPS_APPROVER` and
`NEXUS_LOCAL_PASSWORD_FINANCE_ADMIN` values in the ignored `.env`; list the keys with
`grep '^NEXUS_LOCAL_PASSWORD_' .env`. Passwords stay local and are never printed into logs or
evidence.

The packaged `app` profile starts PostgreSQL, RabbitMQ, Valkey, a one-shot idempotent migration/seed
service, the private simulator, the isolated extractor, the API, the worker and the web shell. Only
web and API publish loopback ports. On a Docker CLI without the buildx plugin, build each
`infra/Dockerfile.*` with `docker build` and start with `up --wait`; the F66 suite exercises exactly
that fallback. For the host development flow, `pnpm infra:up --dev-ports`, `pnpm db:migrate`,
`pnpm demo:init` and `pnpm dev` are documented in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
Credentials are generated into the ignored `.env` (local passwords are write-once); never commit
them. The sandbox reset path and backup/restore procedure are in
[docs/OPERATIONS.md](docs/OPERATIONS.md).

### Enabling live AI

Replay works with no key. To use live AI, put `OPENROUTER_API_KEY` in the worker's environment only
(the packaged template documents the blank optional value; the API, web, extractor and simulator
never receive it), restart/reload the worker, then sign in as an administrator:

1. Open `/admin/models`, choose the role routes from the reviewed catalog and store an immutable
   `candidate`.
2. Wait for the worker metadata preflight (`ready`, or an inspectable `rejected` attempt that can be
   retried without source edits).
3. Confirm the OpenRouter privacy/ZDR settings, attest, and activate. These configuration steps
   make no inference request and spend nothing.
4. On any operation screen, select Live, read the pinned revision/required capabilities/readiness,
   set a maximum no higher than the operation ceiling, preview and record explicit consent.

The per-operation ceilings are supply 200000, B/C 150000, standalone document 50000, assistant
50000, briefing 30000 and indexing 500000 micro-USD. The catalog-level USD 5 figure is a demo-library
evaluation allowance, never a workflow cap. Live failures are typed and visible; they never silently
select replay. See [docs/LIVE_AI_EVIDENCE_MAP.md](docs/LIVE_AI_EVIDENCE_MAP.md) for the current
software, replay and `NOT RUN` status of each feature.

## Three review paths

1. **60 seconds:** read this page and the status table below. The core claim is that deterministic
   code owns consequences while AI only assists; the linked checkpoint evidence shows it running.
2. **Five minutes:** follow the [five-minute scenario guide](docs/DEMO.md#five-minute-review-path):
   launch scenario A, inspect evidence and the whole-plan proposal, approve as the ops and finance
   roles, and read the execution receipts. Then try the B reconciliation and C customer paths.
3. **Technical deep dive:** start with [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) (system,
   domain, event and approval diagrams), then [docs/CONTRACTS.md](docs/CONTRACTS.md),
   [docs/ACTIONS.md](docs/ACTIONS.md), [docs/EVENTS.md](docs/EVENTS.md),
   [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and [docs/SECURITY.md](docs/SECURITY.md). Offline
   evaluation is in [docs/EVALUATION.md](docs/EVALUATION.md) and cost rules in
   [docs/COSTS.md](docs/COSTS.md).

## Evidence status

Observed means executed on this machine and recorded; target means the plan's acceptance number,
not a result; `NOT RUN` means no execution or human observation was performed.

| Claim | Status | Evidence |
| --- | --- | --- |
| Replay A launch reaches the human approval wait in under 15 s | **Observed** 1.761 s on the local measured run; target < 15 s excluding human waits | [F65 checkpoint](docs/checkpoints/F65.md), [local baseline](docs/evidence/F65/local-baseline.json) |
| Read API p95 under 400 ms with four concurrent clients | **Observed** 51.1 ms (120 samples, 0 errors); target < 400 ms | [F65 checkpoint](docs/checkpoints/F65.md), [local baseline](docs/evidence/F65/local-baseline.json) |
| Packaged stack starts, seeds and runs replay A/B plus a C intake case | **Observed** in the F66 clean-start test with zero external requests | `tests/integration/f66-clean-start.test.ts`, [setup guide](docs/OPERATIONS.md#f66-clean-local-packaging-and-onboarding) |
| PostgreSQL and referenced blobs survive a restore together | **Observed** document sha256, workflow status and trace count match after restore | `tests/integration/f66-restore.test.ts` |
| Eight audited browser surfaces have no serious/critical axe violations | **Observed** (Chromium); not a WCAG certification | [F65 checkpoint](docs/checkpoints/F65.md), `tests/e2e/f65-accessibility.spec.ts` |
| Manual screen-reader/keyboard walkthrough | **NOT RUN**; the exact script is recorded | [F65 checkpoint](docs/checkpoints/F65.md#accessibility-and-responsive-evidence) |
| Full packaged application steady-state RAM under 8 GiB | **NOT RUN**; F65 measured only three infrastructure containers (264,713,011 bytes) and F66 did not measure steady state | [F65 checkpoint](docs/checkpoints/F65.md#measurements-docsevidencef65local-baselinejson) |
| Fresh administrator activates a reviewed model configuration through the UI | **Observed** with the controlled metadata fake; no inference on configuration steps | [F81 evidence row](docs/LIVE_AI_EVIDENCE_MAP.md), `tests/e2e/f81-model-lifecycle.spec.ts` |
| Browser-to-provider software gate G01-G17 (fresh setup, replay, live A/B/C, documents, embeddings, assistant/briefing, failures, restart) | **Observed with the controlled fake HTTP provider**; not a real-provider result | [F89 checkpoint](docs/checkpoints/F89.md), [evidence map](docs/LIVE_AI_EVIDENCE_MAP.md) |
| Real OpenRouter product smoke (section 25) | **NOT RUN**; no paid authorization or key was used | [evidence map](docs/LIVE_AI_EVIDENCE_MAP.md#manual-real-provider-smoke), [remediation addendum](docs/LIVE_AI_REMEDIATION_ADDENDUM.md) |
| Live model quality, live latency and billed cost | **NOT RUN**; no paid call was made. Live software is separately gated and measured quality remains unverified | [docs/EVALUATION.md](docs/EVALUATION.md), [docs/COSTS.md](docs/COSTS.md) |
| Production scalability, multi-host behavior and hosted deployment | **NOT RUN** (excluded) | [F65 checkpoint](docs/checkpoints/F65.md#residual-limitations) |

Verification commands and exact results live in the checkpoints and the F65/F66 tests. The build is
exercised by `pnpm verify:phase F65` and `pnpm verify:phase F66`; documentation, license and secret
checks are `pnpm docs:check`, `pnpm licenses:check` and `pnpm security:scan`.

## Architecture at a glance

```mermaid
graph TB
  Browser[Operator browser] -->|same-origin /api proxy| Web[Next.js web shell]
  Web --> API[NestJS API]
  API -->|business row + outbox row| DB[(PostgreSQL + pgvector)]
  API --> Valkey[(Valkey rate limits)]
  Worker[Worker: workflows, documents, briefings] -->|outbox publisher| Broker[(RabbitMQ events)]
  Broker -->|consumer inbox| Worker
  API -->|approved execution| Worker
  Worker --> DB
  Worker --> Brokersim[Private enterprise simulator]
  Worker --> Extractor[Isolated document extractor]
  API --> Blob[(Private blob volume)]
  Worker --> Blob
```

The API is never the browser origin; the web proxy forwards only allowlisted paths and headers.
Business mutations persist their outbox row in the same database transaction, and the worker-owned
publisher relays it to RabbitMQ; the API does not publish to the broker directly. The API also does
not call the private enterprise simulator: approved work is enqueued to the worker, which executes
the simulator command and persists the receipt. PostgreSQL and
enterprise data are separate schemas with separate roles, the extractor has no
database access and no outbound document URL resolution, and the simulator is private to the
compose network. Full diagrams and boundaries are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the ADRs under [docs/adr/](docs/adr/).

## Safety, failure and cost model

An AI proposal is an immutable draft with an evidence-derived version binding. Required role slots
are checked server-side; a human decision re-computes the whole plan and records the exact revision
and plan hash. Execution is a deterministic sequential plan that records a receipt per effect. A
crash after a remote effect is reconciled from the real receipt, a stale or expired approval is
rejected rather than replayed, and a partial plan records exactly what succeeded and what was
suppressed — it never fabricates a rollback. Replay costs nothing; live mode requires an explicit
operator action, budget and provider configuration and is not enabled by possessing a key. See
[docs/ACTIONS.md](docs/ACTIONS.md), [docs/WORKFLOWS.md](docs/WORKFLOWS.md) and
[docs/COSTS.md](docs/COSTS.md).

## Supported platforms and known limits

- Linux x64 is the measured platform (Docker, Node 26.13.1, Chromium). Other architectures and
  browsers are not exercised; only Chromium runs the E2E/a11y suites.
- The packaged images include the full workspace and provenance fixture files the demo catalog
  verifies; they are local packaging, not minimized production artifacts or a hosted deployment.
- A Docker CLI without the buildx plugin must use the documented `docker build` fallback.
- Manual assistive-technology checks, real browser zoom, Firefox/WebKit, multi-host scaling and live
  model quality remain `NOT RUN`; no WCAG certification or production-readiness claim is made.
- Replay is deterministic fixture behavior, not measured model behavior. Live AI software paths are
  validated with a controlled fake HTTP provider; real-provider smoke, paid spend and empirical
  quality require separate authorization.

## Documentation map

- Setup and troubleshooting: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md),
  [docs/OPERATIONS.md](docs/OPERATIONS.md)
- Product walkthrough: [docs/DEMO.md](docs/DEMO.md)
- Live AI status and audit finding map: [docs/LIVE_AI_EVIDENCE_MAP.md](docs/LIVE_AI_EVIDENCE_MAP.md),
  [F89 checkpoint](docs/checkpoints/F89.md)
- Architecture and decisions: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md),
  [ADR 001-012](docs/adr/), [docs/CONTRACTS.md](docs/CONTRACTS.md)
- Security and isolation: [docs/SECURITY.md](docs/SECURITY.md),
  [ADR 006](docs/adr/006-document-isolation.md), [ADR 011](docs/adr/011-sandbox-isolation.md)
- Evaluation and cost: [docs/EVALUATION.md](docs/EVALUATION.md), [docs/COSTS.md](docs/COSTS.md)
- License and third-party obligations: [LICENSE](LICENSE), [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md),
  [ADR 012](docs/adr/012-license-and-distribution.md)

The original source is MIT-licensed; dependencies and containers keep their own licenses (including
MPL-2.0 and LGPL obligations). The MIT file does not relicense third-party binaries, and no public
distribution is implied.
