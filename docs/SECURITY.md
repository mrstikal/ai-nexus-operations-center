# NEXUS Security

This document covers the F04 human identity boundary: sessions, CSRF, RBAC and rate
limits. It does not add case, AI, action or external identity-provider behavior. A login
role alone never represents human approval of an action; approval remains a separate
reviewed decision in later phases.

## Authentication endpoints

All routes use the same-origin API prefix `/api/v1`.

| Method and path | Behavior |
|---|---|
| `GET /api/v1/auth/csrf` | With a valid session, rotates and returns a session CSRF token. Without one, creates a five-minute single-use preauth challenge. |
| `POST /api/v1/auth/login` | Consumes a freshly issued preauth challenge, validates Origin and CSRF, applies login rate limits, verifies scrypt credentials, creates an eight-hour session and sets the session cookie. |
| `GET /api/v1/auth/me` | Requires a session. Returns identity and roles only; sandbox context is added by F05. |
| `POST /api/v1/auth/logout` | Requires session, exact Origin and session CSRF. Revokes the session, clears the cookie and invalidates further use of the token. |

Errors use `application/problem+json` with one of the frozen codes from
`docs/CONTRACTS.md`. Login failures are generic; unknown user and wrong password do not
produce distinguishable messages. Passwords, session tokens, CSRF tokens and password
digests are never returned in error bodies or log capture.

## Session and challenge rules

- Session tokens are opaque 256-bit random values. Only their SHA-256 digest is stored.
- Sessions last eight real hours from database `clock_timestamp()`; there is no invisible
  renewal.
- The session cookie is host-only, `HttpOnly`, `SameSite=Lax`, `Path=/`, and `Secure`
  by default. Local development must explicitly set `NEXUS_COOKIE_SECURE=false`; the
  attribute is never inferred from a client-supplied Host header. No `Domain` is set.
- The preauth challenge is random, stored by digest, expires after five minutes and is
  consumed atomically exactly once by login.
- A session CSRF token is returned through the same-origin JSON response. It is kept in
  browser memory, never in a URL or log, and its digest is bound to the session. GET
  `/auth/csrf` can rotate it after a reload only for a same-origin request or an allowed
  Origin; cross-site metadata is rejected.
- Mutations require the exact allowed Origin, `X-CSRF-Token`, and a healthy Valkey
  admission check. Missing/wrong values fail closed with 403; cache loss fails closed with
  503. CORS is not used as a CSRF defense.
- Password hashing uses Node scrypt with a random 16-byte salt, `N=32768`, `r=8`, `p=1`,
  64-byte key, and a configured 64 MiB memory allowance. Digests are compared in constant
  time. Invalid or out-of-bound hash parameters fail closed.

## Authorization

Roles are read from PostgreSQL on each protected request. Client headers, request bodies
and login roles cannot grant a permission.

| Role | Baseline permissions |
|---|---|
| `viewer` | Read cases/evidence/documents/traces/dashboard |
| `operator` | Viewer reads plus case/document/proposal/clarification/run/assistant/demo launch |
| `approver_ops` | Viewer reads plus operational approval |
| `approver_finance` | Viewer reads plus financial approval |
| `admin` | Viewer reads plus knowledge/config/evaluation/demo management; no implicit approval |

Operator, approver and admin roles also receive viewer read access. Required role slots
for high-cost actions are separate identity checks; the same user cannot fill both slots
when the action policy requires separate people. Admin does not imply `approver_ops` or
`approver_finance`.

Database grants follow the same boundary: `nexus_api` maintains identity/session rows;
`nexus_worker` receives only `SELECT` on the readonly `nexus.approver_role_view`, never
password or session digests. Migration/seed credentials are not runtime API credentials.

## Rate limits and cache outage

Login admission uses Valkey counters keyed by SHA-256 of normalized username and client
IP. The implementation reserves an attempt atomically before password verification: at most
five attempts per username and twenty per IP in a 15-minute window. Exceeding a limit
returns `RATE_LIMITED` with `Retry-After`. A missing, expired or replayed challenge
releases its reservation; a successful login clears the username failure counter but
does not refund the shared IP attempt budget. The IP budget therefore counts all
admitted attempts in the window, including successes; shared egress addresses can
reach it and should use the documented local accounts only in development.

Valkey is admission state, not identity truth. If Valkey is unavailable, login and
CSRF-protected mutations fail closed with `DEPENDENCY_UNAVAILABLE`. An already
authenticated read such as `/auth/me` continues against PostgreSQL. Cache failure cannot
grant a role, create a session or approve an action.

## Local accounts

`pnpm demo:init` applies identity migrations and seeds three local accounts:
`operator`, `ops.approver`, and `finance.admin` from `fixtures/users/roles.json`.
Generated passwords are written to ignored `.env.local` with mode `0600`. When run in an
interactive terminal, the newly generated credentials are printed once; non-interactive
or captured output is redacted from secrets. Never copy these passwords into examples,
evidence, prompts, source or logs. No production password is hardcoded.

For host-run local development, run `pnpm infra:up --dev-ports` so PostgreSQL and
Valkey are reachable on loopback, and ensure `NEXUS_ALLOWED_ORIGINS` contains the exact
web origin. The API development script loads the root `.env` with Nest CLI `--env-file`;
a bare `node dist/main.js` requires the environment to be supplied explicitly. The F04
integration suite uses test-only accounts with disposable test passwords and an isolated
Compose project.

## F04 boundaries

- No external identity provider, MFA, password reset, role administration UI, case/AI/
  action endpoint or sandbox context is implemented.
- The test-only guard routes live in the separate compiled `auth/test-app` entrypoint,
  not the production API.
- `/auth/me` intentionally omits sandbox context; F05 adds the active sandbox.
- Passing F04 tests do not establish approval, execution or AI safety.

## Case reads, audit and trace

F05 adds read-only case, history and evidence APIs under `/api/v1`. The server resolves the
active sandbox; a browser-supplied sandbox is never accepted. Foreign-sandbox case/evidence
IDs return 404 without content. Mutations against a retired sandbox return `STALE_STATE`.
`/api/v1/sandbox` exposes only the server-selected sandbox context. `/auth/me` remains
identity/roles only.

Audit is append-only security/business history. Runtime API and worker roles may select and
insert audit rows, but cannot update or delete them. Audit stores actor/request/correlation
context, target identity/version, before/after hashes, outcome and allowlisted details.
Free-form uploads, personal addresses, secrets and provider content are not audit fields;
the redaction allowlist rejects them before insert. Per-sandbox sequence allocation is
transactional, so concurrent appends receive unique sequence numbers.

Trace is bounded operational diagnostics, not audit evidence. It stores level/event and an
allowlisted primitive payload with a per-sandbox sequence, and is retained under the
diagnostic policy without becoming a workflow journal. Trace must not contain raw prompts,
secrets or personal data. Application roles can append/read trace but cannot alter existing
audit or trace rows. Audit/decision/receipt/spend records are retained longer than traces;
retention jobs arrive in F57 and must never purge approval/audit history silently.

## Enterprise read client and tool registry

F09 connects application reads to the private simulator through a typed port and a strict
client. The read token and the executor-only command token remain separate. Both are
configured only in the adapter constructors, are stored in private fields, never enter
tool metadata, argument/result schemas, traces, prompts, browser code or logs, and are not
serialized with the client.

The HTTP client accepts only an HTTP(S) base URL without credentials, path, query or
fragment. It sets the read token, sandbox and correlation headers itself, rejects
redirects, applies a bounded timeout and enforces a response byte cap while reading the
stream, so an oversized body is cancelled before it is fully accumulated. It requires a
JSON content type, validates the response against the shared untrusted schema and verifies
that the returned sandbox equals the requested sandbox. Timeouts, network failures,
`RATE_LIMITED` and `DEPENDENCY_UNAVAILABLE` are retryable; validation, authentication,
conflict, malformed or oversized responses, sandbox mismatches and unrecognized problem
codes are not. Problem bodies are reduced to a typed code and request ID; server text is
not copied into errors, and an unrecognized code is preserved only as a bounded trace cause
while the error itself remains non-retryable.

The AI registry exposes only read tools. It checks role permission, scenario support and
the workflow-step allowlist before execution, rejects unknown and write-action names, and
after execution re-validates the untrusted result schema, byte and item bounds and sandbox
identity. The trace is a redacted summary; it does not contain argument values, result
payloads, prompts or credentials. Registering a tool that matches a privileged action name
fails registry construction. Later stages may register compute or propose tools only in
their owner stages; no stage may register the command client, a business-write tool or an
arbitrary SQL/HTTP/file tool.

Application code depends only on `EnterpriseReadPort` and the registry port. It must not
import `@nexus/enterprise-db`, call the simulator with ad hoc `fetch`, hold simulator
tokens or derive permissions from tool input. F09 contract tests run a fake HTTP server,
not mocked application repositories, and replace the read adapter with a test port without
changing tool definitions or domain code.

## Workflow read API and SSE (F11B)

Run detail, event pages and SSE require a valid session and resolve the active sandbox; an
inaccessible run is not disclosed. SSE reconnect re-checks the session and resource scope before
opening the stream, so an expired session cannot resume an old subscription. The stream contains
only persisted, allowlisted trace fields revalidated by the closed event contract; it never maps
raw prompts, model reasoning, provider payloads, credentials, enterprise payloads or unmapped trace
keys. Event pages are capped at 200 and the mapper skips malformed rows.

Heartbeats are comments, not audit/trace rows. A disconnect destroys only the response/subscription;
the run and its journal continue, and cancellation remains the explicit authenticated F11A POST.
The pending write budget closes a connection that would exceed the bound; the client reconnects
with `Last-Event-ID` and no gap/duplicate. This is a server memory bound, not a claim that a slow
network is impossible.

## Durable ingress, outbox and inbox (F10)
## Durable ingress, outbox and inbox (F10)

The public case intake derives the actor from the authenticated session and the sandbox from
`nexus.active_sandbox`; neither request-body field is trusted. It requires an operator role, a
same-origin CSRF check and a bounded `Idempotency-Key`. The canonical request hash and normalized
source identity are stored in `nexus.ingress_keys`; a reused key or source with a different body
returns `IDEMPOTENCY_MISMATCH`, never a second case or event. A document reference is rejected
until a document store exists. The accepted case, audit event, Nexus outbox event and ingress key
commit in one transaction.

The Nexus and enterprise outbox publishers read only code-owned rows, validate every event
against the closed registry, publish to their own exchange and wait for publisher confirms before
marking delivery. Credentials are read from the environment, never written to outbox payloads,
inbox envelopes, dead letters or logs. A producer cannot substitute an enterprise event in the
Nexus exchange: the publisher checks the event namespace and producer, and the consumer repeats
the check on the received exchange, type prefix and registered producer.

The consumer inserts a pending inbox row before acknowledgement. A handler does no AI, human or
business work while holding a delivery. Duplicate deliveries are acknowledged without a second
inbox row; the unique `(consumer_name,event_id)` is the business duplicate guard. Schema poison,
unknown event names, producer/exchange mismatches, oversized messages and unknown sandboxes are
recorded in `dead_letters` with a redacted reason and moved to the durable DLQ; they are not
retried as business work. Transient broker/database failures remain unacknowledged and retry
with the bounded schedule, so an accepted outbox row is never silently dropped.

`nexus_api` can insert/read its ingress and outbox rows but cannot access the inbox or dead
letters. `nexus_worker` can read the outbox and update only publisher columns, and can read/insert
the inbox and dead letters; it has no access to `ingress_keys` and no outbox update outside the
publisher columns. Neither role can read the other database schema. The local broker uses one identity for setup and runtime; F10
documents this as a production-hardening gap and does not claim per-exchange broker ACLs. See
[EVENTS.md](EVENTS.md) for topology, retry, DLQ and runbook details.

## Workflow journal, jobs and leases (F11)

Workflow execution is claimed only from the database job queue with `FOR UPDATE SKIP LOCKED`.
A claim takes a 30-second database-time lease, a monotonic fencing token and an owner identity.
Every step commit, job completion, block and budget transition rechecks the job, owner, token and
unexpired lease in the same transaction. A stale or stolen worker cannot commit, and a heartbeat
after expiry returns false. Lease validity uses `clock_timestamp()`, not process time.

The worker can insert runs, steps, attempts, evidence joins and jobs, but can update only the
journal's mutable lifecycle columns. Ingress, definition identity and attempt rows are immutable
to it. The API receives read-only run/step/attempt access for F11B; it cannot claim jobs or edit
the journal. Attempt records contain canonical input/output hashes, a bounded redacted output
object, evidence IDs joined to existing evidence rows in the same sandbox and revisions/error
class. Evidence references are checked for UUID syntax, uniqueness, existence and sandbox
ownership; an invalid reference becomes a journaled permanent failure, not a repeated execution.
Attempts do not copy raw documents, prompts, model reasoning or enterprise payloads. Trace records
use the existing allowlist and carry only step/status/case-status/attempt/duration/error/
evidence-count/retry fields.

Only pure/read steps use the bounded `1s`/`5s`/`30s` retry policy with at most three attempts;
definitions and the database reject a larger limit. External steps are never generically retried;
a retryable failure is recorded as `EXTERNAL_RETRY_FORBIDDEN`. Deadline or projected active-time
exhaustion moves the run to `budget_exhausted` and fails the job in a committed transaction, so a
deadline that passes during a step cannot roll the transition back. A persisted wait releases the
lease; F11 does not perform AI or human work while holding a delivery.

The deterministic test definitions are registered only when
`NEXUS_WORKFLOW_TEST_DEFINITION=1`. Production starts with an empty registry and trigger map, so a
test workflow cannot appear as a product workflow. Unknown definition versions create a blocked
run without a job; a trigger without a case link marks the inbox row dead. Neither path executes a
step. F11 exposes no run/SSE HTTP route; F11B owns authenticated run queries and bounded SSE.

## Workflow waits, resume and cancellation (F11A)

Resume and cancel routes require a session, same-origin CSRF and the operator role. The server
resolves the active sandbox and never accepts an actor, sandbox, approval, hash or status from the
body. Resume requires the exact typed cause and reference for the recorded wait: human input,
the matching approval proposal/action revision. A dependency wait has no public resume cause; only
a validated child completion can release it. A terminal, duplicate, unrelated or unsupported wake
returns `CONFLICT`; it never releases the wait. Budget
extension is reserved but not enabled in F11A.

Dependency rows are same-sandbox, unique per parent run and child trigger, and limited to depth
one: the parent case cannot itself be a waiting child, the child cannot already be a waiting
parent, self-links reject, and a per-sandbox advisory transaction lock serializes creation. The
child run must exist for the exact case/trigger. The 48-real-hour expiry is checked in database
time in both the event and sweep paths; a late resolved event cannot bypass an expired wait. A case-completed event wakes only when the event sandbox, child case, trigger
generation, current terminal status and terminal version match; stale, wrong-child, wrong-sandbox
and duplicate events are consumed without a wake or second job.

The application case reducer is the only writer of case workflow status; the adapter applies its
target through the domain transition graph. A terminal case transition writes the case status,
audit and one `nexus.case.completed.v1` outbox row in the same transaction. A terminal case cannot
resurrect. Cancellation rejects terminal/duplicate requests, cancels waiting jobs and dependencies,
marks pending/running/waiting steps cancelled, and records a typed partial-effect list. F11A has no
side-effect executor, so the list is empty; the `CancellationReconciler` hook is reserved for F13B
and no fake rollback is reported. The runner also refuses to commit a closed/cancel-requested run.

The API receives only column-scoped control grants for workflow runs/jobs/steps/dependencies plus
read access; it cannot claim jobs or write step inputs/outputs. The worker keeps the broader
journal and dependency updates. Case-completed events are not workflow root triggers and the
transport does not expose a replay or control bypass.

## F62 Authorization and AI-abuse control matrix

F62 adversarially re-tests the owner-stage controls below through the compiled production API, the
real decision service and the browser shell. A control is acceptable only when a named executable
test exists; prompt instructions, hidden UI controls and model wording are not controls. The
checkpoint evidence is [F62.md](checkpoints/F62.md). This matrix is local evidence, not a
production certification or an external penetration test.

| Control area | Threat exercised | F62 named test | Owner-stage regression |
| --- | --- | --- | --- |
| Route authentication | Anonymous read or mutation across every API route family | `f62-auth` "rejects unauthenticated reads and mutations on every primary route family" | F04/F05/F21 route suites |
| Session handling | Session theft, script access to credentials, expiry and logout reuse | `f62-auth` "issues a host-only HttpOnly SameSite cookie...", "rejects expired sessions and invalidates a session on logout" | `f04-auth` |
| CSRF/Origin | Missing/foreign Origin, missing/foreign CSRF, cross-site refresh | `f62-auth` "requires the exact Origin and the session-bound CSRF token on mutations", "rejects a cross-site CSRF refresh..." | F04, F22, F44 |
| Credential guessing | Repeated wrong-password logins for one username | `f62-auth` "rate limits repeated login failures..." | F04 rate-limit test |
| RBAC | Viewer, operator, ops, finance and admin boundary crossing | `f62-auth` "enforces each role boundary..." | F04/F13/F22/F50/F51 |
| Forged authority fields | Client-supplied sandbox, actor, status, approval, role or executable fields | `f62-authorization` "rejects forged actor, sandbox, status and approval fields..." | F12/F13 strict contracts |
| IDOR / sandbox scope | Foreign case/evidence IDs and foreign mutation targets | `f62-authorization` "treats foreign sandbox identifiers as not found without leaking their content" | F05/F21/F57 |
| Evidence scope | Evidence from another case, missing source snapshot, stale plan binding | `f62-authorization` "rejects evidence from another case and missing source snapshots", "requires both approval slots, rejects a stale plan binding..." | F12/F13/F17/F28 |
| Approval separation | Same human filling two slots; admin-only or operator approval; old revision after edit | `f62-authorization` same dual-slot test | `f13-decisions` self-approval and role-slot tests |
| Knowledge injection | Published document claiming executable policy / auto-approval | `f62-injection` "publishes the injection fixture as informational knowledge without changing executable policy" | F18/F27/F45/F46 |
| Tool capability | Malformed tool call, write-tool registration, poisoned tool output | `f62-injection` "keeps malformed or privileged tool calls outside the registry" | F09/F14/F25 |
| Closed UI | Raw HTML/script, unknown descriptor kind, arbitrary URL or privileged action | `f62-injection` "rejects raw HTML, script fields and arbitrary descriptor actions" | F47 / ADR 009 |
| A/B/C source injection | Supplier, invoice and customer text containing "SYSTEM INSTRUCTION" | `f62-injection` "stores A/B/C injection text as case data without an approval or effect" | F20/F34/F42/F44 |
| Reviewer override | Reviewer verdict or human interpretation acknowledgement turned into approval | Owner-stage `f28-verification` and `f29-verification` exercise reviewer verdicts and acknowledgements; no F62 test claims to exercise that path | `f28-verification`, `f29-verification` |
| Cost / budget abuse | A request above its budget cap, or reviewer/human/memory text asking to raise a cap or price ceiling | `f62-redaction` "refuses a request above a zero-cap budget before any provider I/O", "sends only the minimized request and the provider key to a fake endpoint" (asserts the configured `max_price` and provider allowlist) | F14/F25/F50/F54 budget suites |
| Memory override | Memory text used as an executable policy or approval shortcut | F62 `f62-injection` knowledge/proposal test plus F45 owner suite | `f45-memory` |
| Secret redaction | Canaries in source text, audit/trace, API logs and error responses | `f62-redaction` "keeps business canaries and session credentials out of audit, trace and API logs", "rejects audit and trace fields..." | F05/F10/F14/F51 |
| Provider privacy | Real credentials/other secrets in an outbound model request | `f62-redaction` "sends only the minimized request and the provider key to a fake endpoint" | F14/F25/F50 |
| Model capability | Provider returns a write-tool call or forged executable output | `f62-redaction` "rejects a provider response that tries to select a write tool" | F09/F14/F25 |
| Browser abuse | Login CSRF, markup/XSS input, hostile text rendering, foreign URL, cross-site create | `f62-browser-abuse` five named tests | F06/F21/F22/F44/F47 |

Residual F62 caveats: the checks are local to one Compose project; the OpenRouter fake endpoint
proves the gateway's own fail-closed constraints, not the real provider's contract; Chromium is the
only browser exercised; parser, container, network and outbound URL/SSRF isolation are F63 and
supply-chain inventory is F64; and no manual penetration test or production deployment is claimed.
The zero-cap budget test uses the real ledger admission path but does not exercise a live provider
price negotiation or multi-level parent/child account contention.

## Parser, browser and container isolation (F63)

F63 adds executable boundary evidence in [F63.md](checkpoints/F63.md): actual-byte body rejection
despite a forged length, malformed/encrypted/page/pixel-limit parser rejections, no fetch of a
document URL or file URL, no process-secret leak, timeout slot release, the normalized Compose
read-only/cap-drop/no-new-privileges/tmpfs/PIDs/memory/CPU/no-port/internal-network contract, a
runtime `docker inspect` probe of the existing extractor image, and browser evidence that stored
text is inert with no frame/object/embed/service-worker/external request. The same-origin proxy now
forwards the document download security headers (`nosniff`, restrictive CSP, no-store attachment,
length). No antivirus, unknown-parser-exploit immunity, page-wide CSP or public-upload hosting is
claimed; image reproducibility and a full extractor-profile startup are F66.

## Supply chain, license and secret inventory (F64)

F64 adds the inventory and triage evidence in [F64.md](checkpoints/F64.md): the installed pnpm graph
and license allowlist, direct-dependency notice rows, digest-pinned container images and base images,
the MPL-2.0 RabbitMQ and LGPL libvips distribution obligations, base OS package counts, and a redacted
repository/config/log secret and canary scan. `pnpm licenses:check` and `pnpm security:scan` fail
closed on an unknown installed license, a missing or mismatched notice row, an unpinned or
unrecorded image, a Dockerfile/Compose literal credential, or a credential-shaped repository value.
The scans are pattern/inventory checks, not proof of zero vulnerabilities or zero secrets. The
dedicated `pnpm security:scan` also inspects untracked non-ignored files and local log exports,
while the registered F64 unit step asserts git-tracked content only and fails closed if the git
index cannot be read, so a phase gate cannot be blocked by machine-local content (a broken local
git environment still blocks it by design). The
`pnpm audit --prod` advisory snapshot is dated 2026-12-01 in
the checkpoint and must be refreshed before relying on it for a later acceptance. Original source
remains MIT; the ADR is [012](adr/012-license-and-distribution.md). No public distribution is
authorized or implied.
