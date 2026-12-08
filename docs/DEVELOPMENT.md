# NEXUS Development Guide

## Runtime prerequisites

- Node.js 26.13.1, pinned in `.node-version` and `.nvmrc`.
- pnpm 12.23.0, pinned by `packageManager` in `package.json`.

Switch Node with nvm before installing or running any workspace command:

```bash
nvm install 26.13.1
nvm use 26.13.1
```

If pnpm 12.23.0 is not already available, install it globally for the selected Node:

```bash
npm install -g pnpm@12.23.0
```

The repository uses strict engine checks. Commands fail on another Node or pnpm major.

## Install and verify

```bash
pnpm install --frozen-lockfile
pnpm verify:phase F01
```

`pnpm verify:phase F01` runs formatting, ESLint, dependency boundaries, typecheck,
build, cumulative unit tests, the phase integration suite, the phase E2E suite, and
the registered artifact assertions. It stops at the first failing step and returns
that step's exit code.

The Playwright browser is installed once per machine, not by `pnpm install`:

```bash
pnpm exec playwright install chromium
```

## Individual commands

| Command | Purpose |
|---|---|
| `pnpm lint` | Format check, ESLint, and `tools/check-boundaries.mjs` |
| `pnpm typecheck` | Root tests/tools plus every workspace package |
| `pnpm build` | Compile API and worker with `tsc`; build the Next application |
| `pnpm test:unit` | Vitest unit project |
| `pnpm test:integration F01` | Exact registered integration suites for the selected phase |
| `pnpm test:e2e F01` | Exact registered Playwright suites for the selected phase |
| `pnpm verify:phase F01` | Full phase gate for the selected phase or range (`--dry-run` lists steps, `--from <suite step>` resumes) |
| `pnpm docs:check` | Local documentation links, required files, plan/manifest order |
| `pnpm licenses:check` | Installed license inventory and direct-dependency notices |
| `pnpm security:scan` | Image pin/secret configuration scan and redacted repository secret scan |
| `pnpm openapi:generate` | Regenerate `docs/openapi.json` from the shared contracts |
| `pnpm doctor` | Preflight Node/pnpm/Docker/.env/app-profile Compose/replay assets/disk/ports without printing secrets |
| `docker compose --env-file .env -f infra/compose.yaml --profile app up --build --wait` | Build and start the packaged local stack (web, API, worker, simulator, extractor, infrastructure) |
| `pnpm dev` | Foreground API, worker, and web development processes |

Phase selectors accept exact IDs such as `F11A` or manifest-order ranges such as
`F01-F03`. One optional leading `--` is accepted, for example
`pnpm verify:phase -- F01`. Unknown IDs, empty selectors, missing test files, and
unregistered future dependencies fail closed.

### Supplemental demo-tour suites

The demo-tour plan (F71–F80) registers its own supplemental manifest,
`tools/replay-phase-checks.json`; `tools/phase-checks.json` and the original 74-stage plan stay
unchanged except for the one recorded F55 artifact exception in the plan's A12 decision: the entry
is repointed to `apps/web/src/features/tour/tour-library.tsx` after F80 deletes the former
`guided-path.tsx` panel. Run the supplemental suites standalone with the manifest argument:

```bash
pnpm test:unit tests/unit/f79-tour-anchors.test.ts
pnpm test:integration F73 --manifest tools/replay-phase-checks.json
pnpm test:e2e F80 --manifest tools/replay-phase-checks.json
```

The standalone runners build the workspace first and own their isolated infrastructure and teardown.
Do not set `NEXUS_PHASE_PREBUILT` by hand, and do not run `pnpm verify:phase F71 --manifest …`:
the generic gate's child commands do not propagate an alternate manifest. The expensive cumulative
original checkpoint is not used for these stages; run the affected original suites (for example
`pnpm test:e2e F55`, `F65`, `F70`) separately as listed in the final acceptance matrix. The
real-service tour suites start their own simulator, extractor and worker; stop only those owned
processes and never reset a developer's sandbox.

### Checkpoint gates

A stage marked `"checkpoint": true` (F24, F35, F44, F58-F64, F69, F70) runs every
integration and E2E suite registered by all earlier stages, each with its own isolated
Compose project. F58 ran 53 integration and 17 E2E suites; each later checkpoint adds
its own suite (F59: 54 and 17). With the
single build below, a suite costs roughly 20 s (integration) to 50 s (E2E), mostly
Compose start and teardown, so a full F58 gate is estimated at 35-45 minutes; before
the single build it took more than two hours. Start it once, in the background, after the stage's
own suite passes.

- `pnpm verify:phase` builds the workspace once in its `build` step and starts every
  suite runner with `NEXUS_PHASE_PREBUILT=1`, so `test:integration` / `test:e2e` skip
  their own `pnpm build`. Run standalone, both runners still build first. Do not set
  the variable by hand; a stale `dist/` would then be tested.
- Each step logs `[n/total]`, its start time, its duration and the elapsed gate time,
  so progress is readable from the log tail without counting `Running` lines.
- On a failing suite the runner prints a resume command. After fixing it, run
  `pnpm verify:phase F58 --from integration:F36` (any suite step name from
  `--dry-run`). Lint, typecheck, build and the cumulative unit tests always run again;
  only suite steps ordered before `--from` are skipped and listed. A resumed pass ends
  with a message stating it was not a single full gate run; record it that way in the
  evidence instead of claiming one uninterrupted green run.
- Never start a second gate while one is running: both runs rebuild the same `dist/`
  and compete for Docker resources.

`tools/phase-checks.json` is the single ordered phase manifest for the original implementation plan.
Register a real test path or artifact assertion in the owning phase; an empty selector never passes.
The demo-tour plan uses the additional `tools/replay-phase-checks.json` with the same validation
rules and standalone `--manifest` runner commands described above.

The Live AI remediation addendum (`docs/LIVE_AI_REMEDIATION_ADDENDUM.md`) is an additional
stage-definition source for F81–F91. Its stages are appended to `tools/phase-checks.json` one at a
time, only when that stage is implemented; the original 74 entries never move. `pnpm docs:check`
compares the manifest against the final plan followed by the registered addendum stages and fails on
an order mismatch or an unregistered stage. Register a stage and its real suites/artifacts before
running `pnpm verify:phase F81` and later selectors.

## Local runtime behavior

- The browser uses one public origin, the Next.js web application on
  `http://127.0.0.1:3000` in development. The web app calls `/api/v1/...` on that same
  origin; its route handler proxies to the fixed internal API origin
  (`NEXUS_API_ORIGIN`, default `http://127.0.0.1:3001`). The API is never the browser's
  origin, and the proxy rejects arbitrary upstreams. See [UI.md](UI.md) and
  [SECURITY.md](SECURITY.md).
- The API listens on `127.0.0.1` (`HOST` override, default `127.0.0.1`) and `PORT=3001`
  by default (`PORT=0` for an ephemeral integration-test port). The packaged app profile sets
  `HOST=0.0.0.0` inside the container and publishes only loopback host ports.
- The worker is a Nest application context without an HTTP listener.
- The web application serves the authenticated F06 shell on port 3000 in development.
  Anonymous visits go to `/login`; a seeded account signs in through the real API. The
  E2E runner allocates free loopback ports for the web app and isolated API at startup,
  passes them through `NEXUS_E2E_PORT`/`NEXUS_E2E_API_PORT`, and starts isolated
  PostgreSQL/Valkey resources for stages that require them.
- Set `NEXUS_ALLOWED_ORIGINS` to the exact browser origin. Local defaults are
  `http://localhost:3000` and `http://127.0.0.1:3000`; an E2E run uses its allocated
  `http://127.0.0.1:<port>` origin.
- F01/F06 tests use only loopback connections. Next telemetry is disabled in build,
  development, start, and E2E commands.
- No model, font CDN, telemetry collector, or external asset connection is made. The
  web app uses the system font stack and stores no bearer or session token in browser
  storage.

## Shared contracts and OpenAPI

`packages/contracts` owns the stable Zod wire schemas and the event registry;
`packages/domain` owns pure money, clock, canonical-JSON and state-machine helpers. Run
`pnpm openapi:generate` to regenerate `docs/openapi.json` from the same contracts, and
`pnpm docs:check` to verify drift. F03 unit suites cover money/tax vectors, canonical
hashing, state transitions, privileged-field rejection and OpenAPI/example parity. See the
[contracts guide](CONTRACTS.md).

## TypeScript declaration compatibility

The pinned Drizzle ORM 0.45.4 declaration bundle is not compatible with TypeScript 6.0.3
strict library checking. `skipLibCheck` is therefore scoped to `packages/db`, `apps/api`
and the root test/tooling program; project source is still fully typechecked. Packages
without that adapter dependency keep library checking enabled.

## Local identity accounts

`pnpm demo:init` applies migrations and seeds the three local roles from
`fixtures/users/roles.json`: operator, ops approver and finance/admin. The host flow stores
generated passwords in ignored `.env.local` with mode `0600`; the packaged app profile seeds the
same accounts from `NEXUS_LOCAL_PASSWORD_OPERATOR`, `NEXUS_LOCAL_PASSWORD_OPS_APPROVER` and
`NEXUS_LOCAL_PASSWORD_FINANCE_ADMIN`, generated into `.env` by `pnpm infra:up`. The interactive
terminal prints new host credentials once; captured/non-interactive output never contains them.
Use `pnpm infra:up --dev-ports` when host-run API or tooling needs PostgreSQL/Valkey, and set
the exact `NEXUS_ALLOWED_ORIGINS` for the browser origin. The API development script
loads the root `.env` through Nest CLI `--env-file`, so `pnpm dev` and
`pnpm --filter @nexus/api dev` receive the generated database/cache settings; a bare
`node dist/main.js` needs the environment supplied explicitly. See the
[security guide](SECURITY.md) for sessions, CSRF, cookie attributes, role permissions and
rate limits. `/auth/me` intentionally returns identity/roles only; the F05
`/api/v1/sandbox` read supplies sandbox context to the shell.

## Local infrastructure

F02 adds PostgreSQL 18.7 with pgvector 0.8.7, RabbitMQ 4.4.1, and Valkey 9.2.0.
`pnpm infra:up` starts them without host ports; `pnpm infra:up --dev-ports` publishes
explicit loopback development ports; `pnpm db:migrate` applies both reviewed migration
sets through a temporary PostgreSQL-only loopback port and restores the no-port default;
`pnpm demo:init` performs the initial idempotent initialization. F66 adds the `app`
Compose profile: multi-stage pinned images for web, API, worker, enterprise simulator and
extractor, a one-shot idempotent `migrate` service, health/dependency waits and loopback
web/API ports. Run `pnpm doctor` first. See the
[operations guide](OPERATIONS.md) for the app profile, offline/replay startup, live-mode
boundary, reset, backup/restore and troubleshooting.

## Implemented and reserved commands

`pnpm demo:reset` and `pnpm eval:live` remain registered entry points for F56/F54; until their owning
phase is implemented they exit non-zero with the owner stage named. `eval:live` never pretends to
succeed and never starts a paid call.

`pnpm eval:offline -- --dataset smoke-v1` (harness smoke) and `--dataset v1` (90-case versioned
benchmark) are implemented by F52/F53. The command builds the contracts, domain, observability,
application and db packages, runs the deterministic scenario engines and writes JSONL, summary and a
Markdown report under `test-results/evaluations/`. It makes no model call and no external network
request; setting `NEXUS_EVALUATION_PERSIST=1` appends the run to the evaluation tables. See the
[evaluation guide](EVALUATION.md) for metrics, exit codes, splits, label provenance and replay status
semantics. `node tools/eval-report.mjs --run <runId> [--baseline <runId>]` renders a persisted run
report; the admin UI at `/admin/evaluations` starts offline runs only.

`pnpm retrieval:check -- --dataset retrieval-v1` is implemented by F27. It builds the contracts,
domain, observability and application packages and runs the offline labeled recall/MRR fixture
through the same retrieval port, without any provider or network call. It is standalone and does
not require a prior full `pnpm build`.

`pnpm audit --prod` is an explicit advisory-metadata network check for maintenance;
it is not part of the network-isolated replay test path.

## Test layers

- `tests/unit/` contains pure Vitest tests. F01 covers the phase runner, manifest
  selection, failure propagation, and dependency boundary fixtures.
- `tests/integration/` starts isolated Compose resources for infrastructure phases.
  F01 launches the compiled Nest API and worker; F02 verifies the database roles,
  migrations, broker persistence, and cache/database separation. The integration runner
  builds the workspace before starting tests.
- `tests/e2e/` contains Playwright tests against the production-built Next server.
- `tests/fixtures/` contains intentionally invalid boundary and phase manifests used
  to prove that gates fail closed. These fixtures are excluded from lint and typecheck.

Test resources use only ephemeral loopback ports and the process runner's own child
processes. Infrastructure isolation and Compose resources begin in F02.
