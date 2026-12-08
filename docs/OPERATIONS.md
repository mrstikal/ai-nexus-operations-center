# NEXUS Operations Guide

This guide covers the F02 local infrastructure: PostgreSQL with pgvector, RabbitMQ, and
Valkey, plus the schema/role bootstrap and reviewed migration runner. It does not
describe deployment, high availability, or business modules that have not been
implemented.

## Prerequisites

- Docker Engine and Docker Compose with a running daemon. F02 was verified with Engine
  29.9.3 and Compose 5.7.1.
- Node.js 26.13.1 and pnpm 12.23.0 as described in `docs/DEVELOPMENT.md`.
- Loopback development ports `55432`, `55672`, `55673`, and `56379` must be free when
  using `--dev-ports`. `pnpm db:migrate` uses its own temporary random PostgreSQL port.

The default infrastructure publishes no host ports. Only explicit development or test
overrides bind to `127.0.0.1`.

## First start and migration

```bash
pnpm infra:up
pnpm db:migrate
```

`pnpm infra:up` creates an ignored `.env` with random local credentials when it does not
exist, starts the `infra` Compose profile, applies the role/schema bootstrap, imports the
RabbitMQ definitions, and checks service readiness. The definitions file is mounted
read-only at `/opt/nexus/definitions.json` as the explicit import input; it is not
auto-loaded at startup. It does not delete data or volumes.

`pnpm db:migrate` starts the same project with a temporary PostgreSQL-only loopback
port, applies the role/schema bootstrap again, applies every reviewed SQL migration in
order for both schemas, removes the temporary host port by restoring the default
no-port project, and never uses ORM push. If you previously enabled `--dev-ports`, this
restore removes those bindings; rerun `pnpm infra:up --dev-ports` afterward when host-run
applications or tools need them.

`pnpm demo:init` performs the same migration path and restores the default no-port
project. F02 has no seed registrations and no replay assets, so those parts are not run
yet.

To publish explicit development ports for host-run applications or inspection:

```bash
pnpm infra:up --dev-ports
```

## Health checks

```bash
docker compose --project-name nexus --profile infra ps
docker compose --project-name nexus --profile infra exec -T postgres \
  psql -U postgres -d nexus -tAc "SELECT extversion FROM pg_extension WHERE extname = 'vector'"
docker compose --project-name nexus --profile infra exec -T rabbitmq \
  rabbitmq-diagnostics -q check_running
docker compose --project-name nexus --profile infra exec -T valkey \
  sh -c 'valkey-cli --no-auth-warning -a "$VALKEY_PASSWORD" ping'
```

Expected values are PostgreSQL 18.7, pgvector `0.8.7`, RabbitMQ readiness, and Valkey
`PONG`. `pnpm infra:up` performs equivalent checks and fails with an actionable message
when a service is unhealthy.

## Schemas, roles, and grants

Nexus and enterprise are isolated schemas in the same PostgreSQL instance. Their
migration roles own the schemas; runtime roles receive only schema usage. No role is a
member of another role.

| Role | Schema | Allowed | Not allowed |
|---|---|---|---|
| `nexus_migrator` | `nexus` | Own schema, DDL, migration ledger | Enterprise schema |
| `nexus_api` | `nexus` | Connect, use schema, future explicit table grants | Create tables/schemas, read enterprise, assume migrator |
| `nexus_worker` | `nexus` | Connect, use schema, future explicit table grants | Create tables/schemas, read enterprise, assume migrator |
| `enterprise_migrator` | `enterprise` | Own schema, DDL, migration ledger | Nexus schema |
| `enterprise_app` | `enterprise` | Connect, use schema, future explicit table grants | Create tables/schemas, read nexus, assume migrator |

`PUBLIC` create/temp privileges are revoked. `public` schema creation is revoked.
Migration credentials are used only by migration tooling; they are never placed in
runtime application environment variables. Future module migrations must grant new
tables and sequences explicitly.

## Credentials and environment

`.env` is ignored by Git and generated with mode `0600`. `.env.example` contains only
placeholders and must never receive real values. Credentials are not printed by the
tools; command failures are redacted against the loaded values.

Runtime connection variables are separate from the Compose role-bootstrap passwords:

| Runtime | Host/port/database | User/password |
|---|---|---|
| Nexus API | `NEXUS_DB_HOST`, `NEXUS_DB_PORT`, `NEXUS_DB_NAME` | `NEXUS_API_DB_USER`, `NEXUS_API_DB_PASSWORD` |
| Nexus worker | `NEXUS_DB_HOST`, `NEXUS_DB_PORT`, `NEXUS_DB_NAME` | `NEXUS_WORKER_DB_USER`, `NEXUS_WORKER_DB_PASSWORD` |
| Enterprise simulator | `ENTERPRISE_DB_HOST`, `ENTERPRISE_DB_PORT`, `ENTERPRISE_DB_NAME` | `ENTERPRISE_APP_DB_USER`, `ENTERPRISE_APP_DB_PASSWORD` |

The generated development values point at `127.0.0.1:55432`. Host-run applications need
`pnpm infra:up --dev-ports` before connecting; containerized applications in later phases
will use service hostnames instead. The connection factories start a pool with
`search_path=nexus,pg_catalog` or `search_path=enterprise,pg_catalog` and an explicit
`application_name`.

An existing `.env` from the earlier F02 setup is backfilled with the derived runtime
host/port/name and `*_DB_*` aliases when they are absent; derived passwords are copied
from the existing role-bootstrap passwords without printing values. A `.env` that cannot
be backfilled fails validation with the missing key names.

If infrastructure volumes exist but `.env` is missing, the tool refuses to generate new
passwords because they would not match the existing roles/database. Restore the original
`.env`. Do not delete volumes to work around a credential mismatch unless the data is
expendable and that action is explicitly intended.

## Migration semantics

- Nexus files live in `packages/db/migrations/`; enterprise files live in
  `packages/enterprise-db/migrations/`.
- Filenames are `NNNN_lowercase_name.sql`. A `.sql` file with any other name is rejected
  and stops the run; it is never silently ignored. Versions must be unique and apply in
  numeric order.
- Each schema has a `schema_migrations` ledger containing the version, SHA-256 checksum,
  and database-clock application time.
- A repeated run applies zero migrations. Editing an already applied migration fails the
  checksum check; add a new migration instead.
- Each migration and its ledger insert run in one transaction. A failing migration stops
  the run and rolls back its partial effects; later migrations do not run.
- Migration 0001 creates only infrastructure metadata tables. F02 adds no business
  tables and no application outbox.

## Test resource ownership and cleanup

`pnpm test:integration F02` builds the workspace, starts a separate Compose project named
`nexus-test-f02-<random>`, publishes random loopback ports, applies roles and
definitions, runs the tests, and tears down that project with its own volumes. The runner
verifies the project name and `nexus.owner=test` labels before removal.

The developer project is named `nexus` with volumes `nexus_postgres_data`,
`nexus_rabbitmq_data`, and `nexus_valkey_data`. Test cleanup cannot touch those volumes.
If a test run is interrupted, use the project name printed by the runner in:

```bash
docker compose --project-name <printed-test-project> --profile infra down --volumes
```

Never use `down --volumes` against the `nexus` developer project as routine cleanup.

## Troubleshooting

- **Docker unavailable:** start the daemon and rerun; the tool fails before changing data.
- **Port already in use:** stop the conflicting local service or change the `NEXUS_*_DEV_PORT`
  values in `.env`; the ports are bound to loopback only.
- **Placeholder credentials:** if no `nexus_*` volumes exist, remove the placeholder
  `.env` and rerun `pnpm infra:up`; never copy real secrets into `.env.example`. If
  volumes exist, restore the original `.env` instead of regenerating credentials.
- **Role or schema mismatch:** rerun `pnpm infra:up`; the idempotent bootstrap updates
  role passwords and ownership and asserts pgvector `0.8.7`.
- **Broker or cache data questions:** RabbitMQ messages marked persistent and durable
  queues survive a broker restart; Valkey is ephemeral and a flush must not affect
  PostgreSQL. F02 tests cover both.

## Durable event transport (F10)

F10 starts two background publishers (Nexus outbox in the worker, enterprise outbox in the
private simulator) and one worker consumer. They are optional when their database or broker
environment is absent; the health/API processes still start. When `NEXUS_RABBIT_PASSWORD` (or the
local `RABBITMQ_DEFAULT_PASS` fallback) and the worker database credentials are present, the
worker connects, declares the topology described in [EVENTS.md](EVENTS.md), and consumes
`nexus.worker.events` with prefetch 8.

Operational signals:

- Pending Nexus outbox growth during a broker outage is expected and is not data loss.
- `nexus.event_outbox.status='failed'` or a growing `nexus.dead_letters` needs operator review.
- `nexus.event_inbox.dispatch_state='pending'` is the durable accepted queue; F11 will schedule
  the pending rows. Do not delete them.
- The local broker uses one identity for setup and runtime. Production must separate those
  credentials and grant per-exchange permissions; see the F10 limitation in EVENTS.md and
  ADR 006.

The integration runner owns the isolated test project and tears down RabbitMQ, Valkey and
PostgreSQL after the suite. Do not run `down --volumes` against the developer project.

## Workflow worker (F11)

When the worker database environment is present, `apps/worker` starts the workflow scheduler and
runner in addition to the event transport. The scheduler polls pending inbox rows that have a
registered trigger mapping; the runner claims database jobs with a 30-second lease, a 5-second
heartbeat and a fencing token. If the worker database environment is absent, the workflow runtime
is disabled and the worker health process still starts.

The production default has an empty workflow definition registry and empty trigger map. The
deterministic test definitions are enabled only with `NEXUS_WORKFLOW_TEST_DEFINITION=1`; do not set
that flag in a demo or production process. F11 exposes no run query or SSE route.

Operational signals:

- `workflow_jobs.state='pending'` with an old `available_at` means the runner is not running.
- A `leased` job with an expired `lease_expires_at` is reclaimed after expiry; it is not proof of
  duplicate business execution because a stale commit fails the fence.
- `workflow_runs.status='blocked'` with `UNKNOWN_DEFINITION` needs a registered definition
  version; do not edit the run's definition fields.
- `waiting_input`, `waiting_approval` and `waiting_dependency` runs are intentional persisted
  waits. F11A adds the resume/cancel controls.
- Attempt rows, evidence joins and trace rows are retained; F11 provides no automatic job or
  journal deletion.

See [WORKFLOWS.md](WORKFLOWS.md) for claim/fence, retry, hash and runbook details.

## F02 boundaries

- No application, API, worker, web, or simulator container is started by `infra:up`; those
  arrive in later phases.
- No business tables, seeds, outbox/inbox, migrations beyond infrastructure metadata, or
  backup automation are provided.
- RabbitMQ is a single local node, not an HA claim. Valkey is not a source of business
  truth. No model, external font, telemetry endpoint, or paid service is contacted.

## F13B uncertain-outcome and cancellation runbook

1. An execution in `unknown` is not safe to retry. Run the reconciler (`ReconcileService`; the worker
   does this before the executor) and inspect `execution_reconciliations` plus the simulator receipt
   lookup by the stable key.
2. Found receipt: local execution becomes succeeded and a partial effect is recorded. Apply even if
   the original approval has expired or the case was cancelled; do not create a replacement command.
3. Absent before `executeBefore + 10s`: remain unknown. Do not reset, cancel as no-effect or reissue.
4. Absent after grace: reissue only if approval, roles, evidence, versions, sandbox and cancellation
   checks pass, using the stored identical payload/key and a new deadline; maximum three attempts.
   Otherwise the item becomes cancelled with a partial effect.
5. `CancelPlanService` returns `PLAN_UNRESOLVED` while any in-progress/unknown item remains. After
   resolution it cancels unsent items only, preserves partial totals and creates a reanalysis
   handoff. Never report succeeded effects as rolled back.
6. The remote authorization interval is not atomic: the simulator is authoritative, its deadline
   bounds late acceptance, and a found receipt always wins. F13B does not promise exactly-once
   delivery beyond the tested reconciliation cases.

Source: [ACTIONS.md](ACTIONS.md), [DATA_MODEL.md](DATA_MODEL.md), F13B integration tests.

## F51 optional telemetry profile and failure runbook

The core stack never starts telemetry services. To inspect linked local spans:

```bash
docker compose -f infra/telemetry/compose.yaml --profile telemetry up -d
NEXUS_OTEL_ENDPOINT=http://127.0.0.1:4318 pnpm --filter @nexus/api dev
```

Collector OTLP/HTTP is `127.0.0.1:4318` (override `NEXUS_OTEL_HTTP_PORT`), Jaeger UI is
`127.0.0.1:16686` (override `NEXUS_JAEGER_UI_PORT`). The collector bounds memory/batches and deletes
user/case/document attributes; Jaeger stores traces in memory only. `NEXUS_OTEL_DISABLED=true` forces
a no-op. Breaking or stopping the exporter must not be treated as an application incident: commands,
replay and tests continue, and the PostgreSQL trace remains authoritative. See
[OBSERVABILITY.md](OBSERVABILITY.md) and [ADR 008](adr/008-db-trace-and-otel.md).

Failure runbook:

1. `GET /api/v1/admin/failures` lists sandbox-scoped dead letters and unknown executions; the UI is
   `/admin/failures` (admin only).
2. A retryable dead letter keeps the original durable inbox identity. `POST
   /api/v1/admin/failures/:id/retry` resets that consumer/event row to `pending` with attempt zero and
   appends an audit event. Normal consumer validation, workflow dedupe, approvals, authorization and
   revalidation still apply; a repeated poison message returns to the dead state.
3. A dead letter without an inbox row (broker-level or unknown producer) is inspect-only. Do not
   fabricate an event or edit the envelope.
4. An unknown execution is never retried from this page. Use the F13B receipt reconciliation path;
   the API returns 409 and cannot force success. The execution row is not rewritten.
5. Never delete dead letters, executions or audit rows to clear the board. Retention is F57.

## F56 non-destructive sandbox reset

`POST /api/v1/demo/reset` (admin, CSRF, UUID `Idempotency-Key`) persists a
`nexus.sandbox_resets` request and returns `202`; the worker owns the lifecycle token and executes
the ordered saga. `GET /api/v1/demo/reset` and `GET /api/v1/demo/reset/:id` show the persisted state
and step receipts; `POST /api/v1/demo/reset/:id/resume` requeues a blocked saga from its blocked
step. The `/demo` page shows this panel to admins only. There is no browser control for lifecycle
tokens, shells or process kills.

States: `pending` (requested), `running` (a worker lease), `blocked` (unknown effects, simulator
unavailable or a changed active sandbox), `completed`, `failed`. At most one reset can be
non-terminal; a second key returns `409` and an idempotent repeat returns the same request.

Ordered steps (each persisted with its expected prior state and a JSON receipt):

1. `maintenance` — set `nexus.maintenance_state`; API business mutations return `503` and the
   worker's action executor pauses. Reads, auth and the reset control routes stay available.
2. `drain_runs` — request cancellation of every non-terminal workflow run in the current sandbox.
3. `freeze_simulator` — the simulator freezes the old enterprise sandbox under the same advisory
   lock as commands, so an in-flight command finishes before the freeze and later commands see
   `STALE_STATE`.
4. `reconcile_receipts` — run the F13B reconciler; any remaining in-flight or unknown execution
   blocks the saga and keeps maintenance/read-only mode on. Never unfreeze automatically.
5. `seed_generation` — create a new inactive enterprise sandbox with the checked-in fixtures and a
   new inactive nexus sandbox, including the 12 synthetic historical cases scoped to the new
   sandbox. Repeating a step is idempotent and never reseeds an existing generation.
6. `activate_simulator` — activate the new enterprise sandbox (only `inactive` may activate).
7. `switch_nexus` — one transaction retires the old nexus sandbox, activates the new one, selects it
   in `nexus.active_sandbox` and disables maintenance.
8. `retire_old` — retire the old enterprise sandbox. Its history stays readable in the database and
   is read-only; no command can target it.

Crash recovery: a `running` row with an expired lease is claimed again and resumes from the
persisted step. A `blocked` row is never retried automatically; resolve the named cause, then use
Resume. Unknown effects keep the old sandbox frozen and are never reissued by the reset.

Local CLI:

```bash
pnpm demo:reset -- --confirm-local --reason "fresh walkthrough"
```

The CLI refuses without `--confirm-local`, a non-loopback `NEXUS_DB_HOST`, `NODE_ENV=production` or
a non-local `NEXUS_OWNER`. It creates the request through the same application service and polls the
persisted row; it never truncates SQL and never holds `ENTERPRISE_SIM_LIFECYCLE_TOKEN`. That token is
configured only for the worker and must differ from the read and command tokens.

No step deletes a Docker volume, drops a database, truncates a table or removes historical
receipts/approvals/audit rows. Retention is F57.

## F57 storage retention, holds and admission

Retention is an engineering policy, not regulatory compliance. The defaults are raw blob content 30
days, diagnostic traces and redacted model outputs 30 days, reviewed operational memory 180 days and
audit/decision/receipt/spend records at least 365 days. Core never automatically deletes
`nexus.audit_events`, approval decisions, command receipts, execution receipts or model-call spend
rows; those grants remain append-only. Memory expiry/revocation uses the existing F45 lifecycle.

Admin routes (all admin-only; mutations also require the session CSRF token and exact origin):

- `GET /api/v1/admin/storage` — admission cap and used bytes, available blob count/bytes, tombstone
  and pending-tombstone counts, eligible expired blobs, expired diagnostics, active holds and the
  latest retention runs. It is read-only.
- `POST /api/v1/admin/storage/retention-runs` — body `{ mode: "dry_run" | "execute", batchSize? }`
  with a UUID `Idempotency-Key`; returns a persisted pending run. The worker claims and executes it
  with a lease; `dry_run` only counts candidates.
- `GET /api/v1/admin/storage/retention-runs/:id` — state and receipt (candidate/tombstone/blob/
  diagnostic counts, cutoffs).
- `POST /api/v1/admin/storage/holds` — `{ subjectType: "blob"|"document"|"sandbox"|"case",
  subjectId, reason }`; `GET /api/v1/admin/storage/holds` lists active holds and
  `POST /api/v1/admin/storage/holds/:id/release` releases one. An unreleased hold on any related
  subject blocks the blob from being eligible.

Retention windows are configurable with `NEXUS_RETENTION_RAW_BLOB_DAYS` (default 30) and
`NEXUS_RETENTION_DIAGNOSTIC_DAYS` (default 30), each bounded to 1-3650 days. The raw admission cap
is `NEXUS_BLOB_ADMISSION_BYTES` (default 5 GiB).

Eligibility is reference-checked in SQL before a blob is tombstoned. An expired available blob is
eligible only when every document version that references it is safe: a case-linked document's case
is `resolved`, `escalated` or `cancelled` with no non-terminal workflow run and no
pending/in-progress/unknown action execution; a case-less document is `ready`, `rejected` or
`failed`. No unreleased hold may name the blob, its sandbox, any linked document or any linked case.
A run processes at most `batchSize` (≤100) records in total across pending tombstones, new expired
candidates and diagnostic rows, oldest candidates first.

Tombstoning preserves the original `storage_key`, `sha256`, size and reason in
`nexus.retention_tombstones`, marks the blob metadata deleted, then removes the physical file through
the key-validating blob store and decrements `nexus.blob_storage_state.used_bytes`. A crash between
the tombstone and the file deletion is resumed by the next run: pending tombstones are finished
exactly once, and a repeated cleanup finds no candidate and does not decrement again. A single file
that cannot be unlinked does not stop the batch: the run records `failedDeletions` and the bounded
`failedStorageKeys`, leaves that tombstone pending with its bytes still counted, and continues with
the remaining tombstones and candidates; a run with `batchSize` 2 or more retries pending
tombstones, while `batchSize` 1 reclaims a candidate instead. A run reserves one expired-blob
candidate slot and, when `batchSize` is at least 3, one diagnostic slot before limiting
pending-tombstone attempts (with `batchSize` 1 it does not retry pending tombstones, and with
`batchSize` 2 the run retries one pending tombstone plus one candidate with no diagnostic slot).
Any remaining budget goes back to candidates, so one stuck tombstone does not reduce a default-size
run to a single candidate. A failed attempt records `attempt_count`/`last_attempt_at` so retried
tombstones rotate behind untried ones instead of pinning the head of the queue. A database failure
while finalizing a tombstone fails the whole run with `failureDetail` (the unlink is already done, so
a later run finalizes it). Evidence,
document-version metadata and reports stay in the database; the raw source is simply unavailable
after expiry. A source download then fails with a not-found message rather than fabricated bytes.

Diagnostic cleanup deletes only expired `nexus.trace_events` rows whose run is terminal (or has no
run); traces linked to a non-terminal run are preserved. The authoritative audit and receipt rows are
never part of this cleanup.

The raw admission cap stays the single atomic 5 GiB default (`NEXUS_BLOB_ADMISSION_BYTES`); uploads
that would exceed it are rejected and no arbitrary file is deleted to make room. Retention never
accepts a filesystem path from an operator: blob keys are UUID-validated by the blob store, so path
traversal is rejected before any unlink. The worker owns the retention execution grant
(`DELETE` on trace events, `UPDATE` on blob state and the retention tables); tools/CLI have no
delete capability.

Measured local status is available from `GET /api/v1/admin/storage`; it reports the configured cap,
the authoritative used-byte counter, available bytes and expired/tombstone counts without changing
anything.

## F66 clean local packaging and onboarding

F66 adds production-shaped local images and an `app` Compose profile. It is local packaging, not a
hosted deployment, registry publishing or a production-readiness claim.

### Prerequisites and preflight

- Docker Engine with Compose v2, Node 26.13.1 (`.nvmrc`), pnpm 12.23.0 and roughly 15 GiB free disk
  for the images, build cache and named volumes.
- A generated `.env`. `pnpm infra:up` and `pnpm doctor` never print secret values; `pnpm demo:init`
  prints newly generated host credentials once only when attached to an interactive terminal, and
  captured/non-interactive output does not contain them. `.env.example` contains placeholders only.

```bash
nvm use 26.13.1
pnpm install --frozen-lockfile
pnpm doctor
```

`pnpm doctor` checks the Node pin, pnpm, Docker/Compose, the generated `.env` (non-placeholder and
local account credentials present), app-profile Compose validation, replay assets, disk space and the
3000/3001 host ports. Failures name the missing prerequisite and never echo a secret.

### Offline/replay app profile

```bash
docker compose --env-file .env -f infra/compose.yaml --profile app up --build --wait
# open http://127.0.0.1:3000
```

The `app` profile starts PostgreSQL, RabbitMQ, Valkey, a one-shot `migrate` service
(`node tools/demo-init.mjs --in-place`), the enterprise simulator, extractor, API, worker and web
shell. Web is published on `127.0.0.1:${NEXUS_WEB_PORT:-3000}` and the API on
`127.0.0.1:${NEXUS_API_PORT:-3001}`; the simulator, extractor, PostgreSQL, RabbitMQ and Valkey are
not published. Services wait on health (`service_healthy`) and on migration completion rather than
Compose start order.

The one-shot initialization is idempotent. It applies both migration ledgers, seeds the three local
identity accounts, the enterprise supply fixtures, historical cases and the published `northstar`
replay policy for the active sandbox, then validates the checked-in scenario document and replay
fixture paths. A rerun creates no duplicate knowledge document and never calls a model.

The packaged stack defaults to replay: scenario A/B/C launch with checked-in replay fixtures, make
no live model call and cost zero inference. After the images are built/pulled, replay needs no
Internet access. The operation surfaces (demo launch, document or customer case creation, standalone
document AI, knowledge indexing and query, assistant and briefing) expose explicit Live controls when
an approved live configuration and operation readiness exist; Live always requires a preview, a
maximum no higher than the operation ceiling (which a caller may lower) and specific spending
consent, and it never silently falls back to replay. Building the
images and pulling base images/npm packages does need network access; those cold downloads are the
only external prerequisite.

Local accounts are seeded by the `migrate` service from `NEXUS_LOCAL_PASSWORD_OPERATOR`,
`NEXUS_LOCAL_PASSWORD_OPS_APPROVER` and `NEXUS_LOCAL_PASSWORD_FINANCE_ADMIN` in the ignored `.env`
(generated by `pnpm infra:up`). Retrieve them from `.env`; they are never printed into logs.

Local passwords are **write-once**: the seed creates an account only when the username does not
exist and never rewrites the stored hash. Changing a password value in `.env` later does not change
the stored credential. To rotate local passwords, recreate the disposable local environment
(`docker compose --env-file .env -f infra/compose.yaml --profile app down --volumes` on the owned local project,
remove `.env`, then rerun `pnpm infra:up` and the app profile) or perform a reviewed identity
administration change; do not assume an `.env` edit rotates the account.

### Live mode (optional, not exercised by F66)

The packaged stack defaults to replay. Live inference requires an explicit operator action and a
real budget: keep `OPENROUTER_API_KEY` out of the API/web environment and provide it only to the
worker/gateway adapter, then use the ordinary admin lifecycle (F81/F82 metadata preflight, attest,
activate) and the per-operation admission control (F83/F84 preview, lower maximum, consent). F66
makes no paid call and does not validate live quality or cost. The F54 live CLI remains a separate
opt-in communication-probe evaluation; it is not the setup path and not scenario/workflow evidence.

The operation hard ceilings are supply 200000, reconciliation/customer 150000, standalone document
50000, assistant 50000, briefing 30000 and indexing 500000 micro-USD. A caller may lower the maximum;
no operation can exceed these ceilings or the remaining budget. Missing key/configuration, expiry,
privacy revocation or an unready capability produces a typed failure and never selects replay.

The packaged worker reads the optional, blank-by-default deployment settings below. They are not
present on the API, web, extractor, simulator or migration services, and the API never reads the key
value.

```bash
# optional worker-only values in .env (the template documents the blank defaults)
OPENROUTER_API_KEY=
# Optional OpenRouter-compatible metadata/base URL for a controlled fake harness.
OPENROUTER_BASE_URL=
# Reload the worker after changing either value.
docker compose --env-file .env -f infra/compose.yaml --profile app up -d --force-recreate worker
```

An empty or whitespace-only `OPENROUTER_BASE_URL` means the public OpenRouter
endpoint; the adapters and the worker metadata preflight trim the value and
never build a relative URL from a blank value. A configured fake URL is passed
only to the packaged worker.

A fresh administrator then uses the ordinary `/admin/models` screen: store a candidate from the
pricing allowlist, wait for the worker metadata preflight (`ready` or an inspectable `rejected`
attempt), confirm ZDR-only and attest, then activate. Activation makes no inference request. A
rejected revision can be retried after a metadata/key failure without source edits. The runtime
badge reads the persisted worker-observed availability signal and the typed blockers; it never
probes the provider or treats a ready candidate as active execution evidence.

### Restart, reset and shutdown

```bash
# restart one service without deleting data
docker compose --env-file .env -f infra/compose.yaml --profile app restart api worker rabbitmq
# non-destructive business sandbox reset (admin session, exact origin and CSRF required)
# POST /api/v1/demo/reset with a bounded reason; poll GET /api/v1/demo/reset/<id>
docker compose --env-file .env -f infra/compose.yaml --profile app down
```

`down` keeps the named volumes. `docker compose ... down --volumes` deletes data and is not routine
cleanup. The reset endpoint switches the active sandbox generation; it is not a Docker volume wipe.
A reset creates a new sandbox generation without copied knowledge rows, so the next replay launch
publishes the packaged `northstar` policy for the new active sandbox if it is missing; this keeps the
supply replay usable after the documented reset without a model call.

### Backup and restore

Persistent named volumes are `nexus_postgres_data`, `nexus_rabbitmq_data`, `nexus_valkey_data` and
`nexus_blob_data`. Valkey is ephemeral rate-limit state and RabbitMQ holds transient work; the durable
business record is PostgreSQL plus the referenced blobs.

A backup is only a backup after a restore was tested. The F66 restore test proves the PostgreSQL
schema/data and the referenced blob content survive together:

1. `docker compose ... exec -T postgres pg_dumpall -U postgres > backup.sql` (or `pg_dump` for the
   `nexus`/`enterprise` databases).
2. Copy the blob volume, for example
   `docker run --rm -v nexus_blob_data:/data -v "$PWD":/backup alpine tar -czf /backup/blobs.tgz -C /data .`
   — or use the same volume mount with `docker cp` from a stopped helper container.
3. Start a disposable project with empty volumes, restore `backup.sql` into PostgreSQL and untar the
   blob archive into `/data/blobs`, then start the app profile.
4. Verify a case read, its replay/approval history and a document/source download still resolve.
   `tests/integration/f66-restore.test.ts` exercises this flow with a fresh project and asserts the
   paired database + blob state; it is local evidence, not a scheduled backup mechanism.

### Troubleshooting

- **Missing `.env` or placeholder values:** run `pnpm infra:up` to generate values (or restore the
  original `.env` when volumes already exist). Never copy real secrets into `.env.example`.
- **Port already in use:** `pnpm doctor` names the busy port. Stop the conflicting process or set
  `NEXUS_WEB_PORT`/`NEXUS_API_PORT` before `up`; do not publish extra service ports.
- **Migration failed:** the one-shot `migrate` container prints the failing migration/checksum and the
  stack does not start the API/worker. Fix the migration or restore the matching `.env`; do not delete
  volumes to bypass a checksum mismatch.
- **Dependency unavailable:** services retry/health-gate PostgreSQL, RabbitMQ and Valkey; read
  `docker compose ... logs <service>` (tooling redacts known secret values) and rerun `pnpm doctor`.
- **Image build fails on a clean machine:** ensure network access for base images/npm packages, Node
  26.13.1 and enough disk; the build does not depend on `agent-memory`, host `node_modules` or any
  ignored agent file.
