# AI Gateway

This document defines the shared model boundary introduced in F14. It applies to every workflow,
document job, assistant run and evaluation that uses an AI role. F14 implements the replay mode,
versioned role configuration, validated outputs and durable budget accounting. The live OpenRouter
adapter and its preflight belong to F25; OCR/vision belongs to F26; embeddings belong to F27; the
independent reviewer and live admission gate belong to F28.

## Roles and Output Schemas

The gateway accepts the seven closed roles from the shared contracts: `classify`, `extract`,
`vision`, `embed`, `analyse`, `verify`, `write`. Business modules import the `ModelGateway` contract,
never a provider SDK or a model name.

Every invocation names an output schema id registered in `packages/contracts/src/ai-outputs.ts`:

| Schema id | Version | Role | Purpose |
|---|---|---|---|
| `document.classification.v1` | 1 | `classify` | Bounded document kind plus evidence ids |
| `document.extraction.v1` | 1 | `extract` | Source-spanned document fields with nullable values |
| `analysis.recommendation.v1` | 1 | `analyse` | Findings, options, explanation, missing fields |
| `verification.review.v1` | 1 | `verify` | Supported/disputed/insufficient reviewer verdict |

The registry is closed. A request for an unregistered schema, or for a schema owned by another role,
fails with `SCHEMA_INVALID` before any physical call. Owner stages add their own schemas (structured
extraction in F17, supply/reconciliation/customer outputs in F19/F20/F33/F42, assistant replies in
F46). A new output shape requires a new versioned id; an additive change to an approved id would
change its meaning and is not allowed.

Prompts live in `packages/ai/src/prompts/<role>/v1.ts`. The prompt version recorded in a call is the
SHA-256 of its exact instruction text, not a mutable label. Changing prompt text therefore changes
the replay key and the recorded prompt version.

## Modes and Routing

`config/models.default.json` is the checked-in server configuration revision. Each role declares a
provider, model, capabilities, prompt version, maximum output tokens and a token tariff. Validation
happens when the configuration is loaded:

- every role must route a valid prompt version;
- required capabilities must be present (`structured_json` for structured roles, `vision` for
  `vision`, `embedding` for `embed`);
- a configured fallback must be capable of every configured role;
- all tariffs are explicit non-negative USD micro-unit strings.

The configuration is immutable content pinned by runs; changing it requires a new revision. Replay is
the default and only mode available in F14. Live mode requires an injected provider adapter and fails
closed with `UNAVAILABLE` when none is installed. Replay never reads an API key or environment secret
and makes no network request.

### Attempt policy

- At most two physical attempts per invocation, shared by fallback and repair. The counter is never
  reset or multiplied inside a workflow retry.
- A timeout, rate limit or transport unavailability may use the one configured fallback route.
- A model response that fails its Zod output schema may use one schema-repair attempt instead. The
  repair appends a fixed instruction naming the schema. Fallback and repair are never combined in a
  single invocation; the repair remains available when a fallback route is merely configured but not
  used.
- Authorization, moderation, context-length, privacy-policy, budget and deterministic business
  failures do not retry.
- Tool rounds and tool calls are bounded by `RunModelCaps` (two rounds, twelve calls for scenario
  runs; the assistant and other surfaces may lower them). Every fallback or repair consumes the same
  physical-attempt counter. A workflow-bound invocation must receive a shared run counter; omitting
  it fails closed instead of starting a fresh per-call allowance.
- Input is bounded at 16,000 estimated tokens. Output is bounded at 2,000 tokens for ordinary roles
  and 4,000 tokens only for the bounded `analyse` role; a request or route above its role bound is
  refused before reservation and provider I/O. Images use the documented worst-case estimate.
  Exceeding a bound refuses the call rather than truncating required facts.

## Replay Keys

A replay record is a checked-in fixture, not a generic "return success" stub. The key is the SHA-256
of canonical JSON containing:

- role and output schema id plus its version;
- prompt content hash and model-config revision;
- selected route provider and model;
- requested capabilities and allowed tool names (sorted);
- maximum output tokens;
- every message, with text normalized to Unicode NFKC and stable line/space form, and image
  references reduced to document-version id plus page.

The key excludes sandbox, workflow and budget ids so the same semantic request replays across test
runs, but it includes every input that can change the answer. A changed source, evidence reference,
prompt, route or schema therefore cannot reuse an unrelated recording. A miss is a typed
`UNAVAILABLE` failure with `replay_miss`; it is never turned into a fabricated success.

`fixtures/replay/v1/manifest.json` lists success records and references the failure fixtures under
`fixtures/failures/`. Registered failure fixtures cover provider timeout, HTTP 429, provider schema
rejection and budget exhaustion. Recorded token usage is demo metadata; replay actual cost is zero
with basis `replay`.

## Budget Accounts

`nexus.budget_accounts` is a per-sandbox hierarchy:

- owner kinds: `case`, `run`, `document`, `evaluation`, `assistant`, `briefing`, `indexing`;
- each account has an immutable cap and mutable used/reserved micro-USD totals;
- a standalone document or evaluation has its own root cap; document work started by a case is a
  child of that case's run budget;
- maximum hierarchy depth is four accounts (root at depth zero, three child levels), enforced on
  creation and on reservation;
- the unique owner key is `(sandbox_id, owner_kind, owner_id)`;
- a workflow-bound call must select the account owned by that exact workflow run or one of its
  descendants. The ledger locks the chain and rejects an unrelated same-sandbox account before
  reserving, so a standalone document/evaluation allowance cannot bypass the case/run cap.

Hard ceilings and the 20% reservation buffer are code constants, not configuration values. A new
account may lower its cap but cannot exceed the ceiling for its owner kind.

### Reservation and settlement

Before a physical call, the gateway computes a conservative upper bound: an input-token upper bound
covering the trusted prompt, caller messages and every allowed tool schema, plus the effective
maximum output at the selected tariff, raised by the fixed 20% buffer. Unknown tariffs or pricing
that exceeds the per-call price cap refuse the route.

Reservation is transactional:

1. An advisory transaction lock serializes the `(sandbox, invocation, attempt)` identity so a retried
   same attempt cannot reserve twice.
2. The account and every ancestor are locked ancestor-to-leaf in stable `(depth, id)` order.
3. Each account is checked for `active` state and `used + reserved + estimate <= cap`.
4. Each account increments its reserved total and the call row stores the exact per-account
   reservation set.
5. The `nexus.model_calls` row is inserted in state `reserved` before any provider I/O.

Two workers reserving against the same hierarchy therefore serialize and cannot both pass a cap
check. An existing identical attempt returns its recorded reservation/state instead of reserving
again. A workflow retry may pass a stable `invocationId`; reusing it returns the recorded attempt
without repeating provider I/O. An attempt whose identity was already recorded is not silently
retried with a fresh key.

On success, the call settles with the actual reported provider cost, or a labelled token-tariff
estimate when no reported cost exists. On a deterministic provider failure, the unspent reservation is
released and actual cost is zero unless the provider reported usage. On a timeout, disconnect or
unaccounted response, the full reservation remains as an `uncertain` charge; it is never released
automatically and its ledger row retains the failure code and bounded diagnostics. `finalizeUncertain`
conservatively charges the reservation or an explicit actual amount. A provider bill may exceed an
estimate, so the ledger reports conservative enforcement, not an absolute financial guarantee.

`nexus.model_calls` records role, schema version, prompt/config revisions, route, mode, replay key,
request hash, reservation set, usage, failure code, diagnostics and timestamps. The worker database
role owns account creation and every ledger mutation; the API role may read accounts and the ledger
but cannot create an account or change spend totals. No key or raw prompt is stored.

## Trusted Input and Cancellation

Caller messages use only `user`, `assistant` and `tool` roles. Trusted instructions come from the
versioned prompt and are never accepted from a request message, so document or email text cannot be
smuggled into a system slot. `invoke` and `stream` accept an optional `AbortSignal`; admission declines
before reserving when it is already aborted, and a live provider receives the same signal. An abort
after provider I/O remains an accounted or uncertain charge rather than an unrecorded free call.
A caller-supplied retry `invocationId` must be a UUID and is validated before any reservation.

## Tracing

Each settled or failed attempt writes a redacted `trace_events` row in the same transaction:

- `model.call.succeeded` or `model.call.failed`;
- role, output schema, mode, provider/model, cost and cost basis;
- replay key or fixture id, token counts, attempt number and duration.

Trace data uses the allowlist in `@nexus/observability/trace`. Prompt text, source text, secrets and
model reasoning are not recorded.

## Failure Codes

`UNAUTHORIZED`, `MODERATION`, `CONTEXT_LENGTH`, `PRIVACY_POLICY`, `RATE_LIMIT`, `TIMEOUT`,
`UNAVAILABLE`, `SCHEMA_INVALID`, `TOOL_LIMIT`, `BUDGET`, `CANCELLED`, `UNKNOWN`.

`TOOL_LIMIT` is also returned when a shared physical-attempt or tool-round/call cap is exhausted.
Replay misses are `UNAVAILABLE` with the `replay_miss` diagnostic.

## Current Limitations

- F14 has no live HTTP adapter; F25 implements OpenRouter and live preflight. F14 proves the live
  accounting boundary with a fake provider only.
- Only classify, analyse and verify have registered output schemas in F14. Extraction, vision,
  embedding, writing and assistant outputs arrive with their owner stages; until then those requests
  fail closed.
- Replay fixtures prove replay behavior and accounting, not live model quality.
- F14 does not create scenario budget accounts; F20/F23/F34/F46 own the concrete parent/child wiring.
  The ledger and account service are ready for them.
- No exactly-once claim is made for provider billing. The uncertain-reservation path is the
  conservative boundary.

## Deterministic Supply Verification (F19)

Before an AI recommendation can become a proposal, F19 recomputes every material supply claim
from the immutable `SupplyCalculationResult`. Each claim must cite an existing `calculation`
evidence record whose captured `inputHash` and `resultHash` equal the current result; otherwise it
is stale and rejected. Option commitment, arrival, rank, shortage quantity, wait feasibility and
the finance decision are compared for exact equality, so a real citation ID cannot support an
invented amount. A selected option must exist and be feasible; an infeasible plan (any affected deadline without a
feasible option) cannot select any option and escalates; a procurement-required case must select
an option from the latest cumulative-deadline set unless waiting is feasible for every short
product. The finance decision is recomputed from the
option commitments the recommendation selects, never from an unrelated canonical option. This deterministic verifier is pure, makes no
model call, and cannot be overruled by the reviewer (F28) or by a human override. The F20 `supply-v1` workflow invokes the `analyse` role after the calculation and
policy retrieval, with the F19 option aliases and untrusted policy excerpts; the recommendation
is verified before any proposal and never carries tools or execution authority. If an external
target change expires the pending proposal, the recorded human-input resume reruns the reads,
calculation, retrieval and one fresh `analyse` request before a new approval; the expired plan is
never executed. See
[SCENARIOS.md](SCENARIOS.md).

## OpenRouter Adapter and Live Preflight (F25)

`packages/ai/src/openrouter` adds the real provider boundary. It uses native `fetch` only, with a
bounded timeout and the caller's `AbortSignal`; no OpenRouter SDK, implicit model array, provider
fallback or SDK retry is used. A live request sends the resolved trusted prompt as the system
message, the validated caller messages, the requested maximum output and, for structured roles, the
checked-in output schema as `response_format: json_schema` with `strict: true`. Provider routing is
explicit: `only: [configured provider]`, `allow_fallbacks: false`, `require_parameters: true`,
`data_collection: deny`, `zdr: true` and a price ceiling from the pricing snapshot. The adapter
parses tool calls but does not execute a tool loop; a tool call without a dispatcher is a controlled
`TOOL_LIMIT` failure, and an unregistered tool name is `SCHEMA_INVALID`. The gateway validates every
structured output with Zod even when the provider advertises strict JSON.

`config/pricing.snapshot.json` is the checked-in, dated compatibility snapshot for the role map in
plan section 10.4 (Haiku 5.5 for classify/extract/vision/analyse/write, Sonnet 5.5 for verify,
text-embedding-3-small for embed, Azure provider constraint). It records list prices, context
bounds, capabilities and the 2027-05-26 expiry. A live candidate is built from that snapshot; a
route whose reservation price is below the conservative snapshot price, whose endpoint lacks a
required capability, whose context is too small, or whose observed price is higher is rejected.
Prices are not binding quotes; live quality and billed spend are unverified.

The validation lifecycle is `candidate -> validating -> ready|rejected -> active|retired`, stored in
`nexus.model_config_validations` with the immutable config content/hash and mutable lifecycle,
route-check, expiry and privacy-attestation metadata. The worker owns validation and activation; the
API may read the latest validation, store an F50 candidate through the constrained function and
record an explicit privacy attestation, but it never receives a model key and never performs
inference. Key presence is recorded by the worker as
`key_configured` in the validation metadata after a preflight; the API reads that flag and never
reads `OPENROUTER_API_KEY`, so a deployment can keep the key out of the API process entirely.
Activation requires every route check, a current snapshot and a `privacy_zdr_only = true`
attestation. The attestation is an admin statement about the OpenRouter account/guardrail settings
being ZDR-only, not a programmatic proof; the documented legal/CSAM exceptions remain.

`config/features.json` sets `consequentialLive = true` after F28 wired the independent reviewer into
`supply-v1`. Runtime availability intersects the installed adapter, the worker-recorded key presence,
an active unexpired validation, the privacy attestation and the feature flags. The browser mode slot
shows `Replay`, `Live preflight` or the exact disabled reason and the sandbox business date; a key
alone never enables live mode and a live failure is never relabeled as replay. F28 enables live
consequential execution structurally; live quality is still unverified.

Key/privacy setup: set `OPENROUTER_API_KEY` in the worker/gateway-adapter environment only (never in
the API, the browser, prompts, logs or repository); review the OpenRouter provider-routing and ZDR
documentation and attest the account/guardrail settings as ZDR-only before activation. A key is not
consent to spend: no paid smoke or evaluation runs in F25, and F54 owns the budgeted live recipe.

### F25 limitations

- The adapter is exercised against fake HTTP endpoints; no real inference or paid call was made.
- Streaming is parsed and truncation is treated as uncertain; it is not yet used for a final
  structured recommendation.
- Embeddings preflight is deferred to F27; the snapshot records the fixed 1,536-dimension model.
- A global configured fallback cannot cover the embedding role in the current config schema, so the
  checked-in live candidate uses no global fallback; F25 tests the fallback path with a chat-only
  config.

## Refreshable Catalogs, Role Routing and Complete Preflight (F82)

A reviewed pricing/catalog snapshot can be imported by an administrator at `POST
/api/v1/admin/models/catalog` and on the `/admin/models` screen. The import is bounded metadata-only
setup maintenance: at most 20 models, 1-5 reviewed upstream provider constraints, USD list prices,
context bounds, capabilities and the fixed 1,536-dimension embedding route. It accepts no key, URL,
prompt or arbitrary destination and performs no inference. The snapshot stores its provenance,
`checkedAt`/`expiresAt`, content hash and importer; imports are idempotent by content hash and a
revision name cannot be reused with different content. The checked-in
`config/pricing.snapshot.json` remains the offline default when no import exists, so replay and fake
tests stay self-contained. The API reads the effective snapshot on demand, so a new catalog and its
model list appear without restarting the API. An expired effective catalog is still rendered with a
`stale` flag and a working renewal form; only the import command refuses an already expired
snapshot, and the worker preflight rejects a candidate built against stale metadata.

A model revision selects a model and an upstream provider constraint per role (`classify`, `extract`,
`analyse`, `write`, `verify`, `vision`, `embed`). The transport identity stays `openrouter`; the
upstream provider must be one of the catalog's reviewed constraints, never an arbitrary browser
value, URL or unbounded fallback. The grouped legacy fields remain defaults only. A global fallback
is explicit, must cover every configured role, and is validated as a route; an incompatible fallback
is represented as a failed check rather than replaced by implicit transport fallback.

The worker preflight clones the F25/F81 metadata path and validates every primary route and the
configured fallback: endpoint provider selection, price presence and ceiling against the reviewed
snapshot, input-plus-output context bound, structured JSON/tool/vision/streaming capability,
embedding protocol and dimension, snapshot expiry and bounded freshness. A fetched-but-unused
fallback catalog is never treated as validation. Route checks record the role, kind
(primary/fallback), transport, upstream provider, context and embedding dimensions. Validation rows
store the exact catalog revision/hash/checkedAt used, so a later catalog or configuration version
never mutates an old execution identity.

Runtime readiness is operation-specific. Assistant, briefing, consequential workflow, vision,
indexing and hybrid query each report their own typed blockers. A failed reviewer route blocks
consequential live admission while assistant/briefing remain ready; disabled vision or embedding
features disable only those operations; a missing image price or an unknown embedding dimension
disables vision/indexing with a reason. Coverage checks never replace the separate live smoke and
model-quality records.

## Independent Reviewer and Live Admission (F28)

`packages/application/src/verification/review-policy.ts` decides whether a review is required. A
routine validated classification, extraction or internal note never triggers one. An analysis is
reviewed when it is a live consequential recommendation, when its evidence contradicts another
source, or when an uncertain interpretation affects the action. Replay with straightforward facts
stays on the deterministic path and makes no reviewer call.

`IndependentReviewService` uses the separate `verify` role and the frozen `verification.review.v1`
schema (`supported`, `disputed` or `insufficient`). It sends one bounded typed payload containing the
recommendation, the calculation summary, bounded policy excerpts, document fields and the allowed
evidence ids; no credentials, raw documents or tool arguments are included. Exactly one provider
call is made per decision, with no retry loop, recursion or fallback verdict. A timeout, budget
failure or invalid output is `unavailable` and blocks the affected action; a finding that cites an
evidence id outside the allowed set is rejected as `FORGED_EVIDENCE`.

`supply-v1` adds an `independent_review` step after the deterministic `verify` and before `propose`.
A disputed, insufficient or unavailable review is a `human_input` wait with the typed reason, so no
proposal or execution can be reached. The immutable review artifact is an `ai_recommendation`
evidence row; the API exposes `GET /api/v1/cases/{caseId}/verification` and
`POST /api/v1/cases/{caseId}/verification/disagreement`. A human may acknowledge only a non-safety
interpretive dispute; identity, arithmetic, authorization, policy, permission, budget and
stale/forged evidence findings remain blocking, and an insufficient review always requires a
correction or a new analysis. A disagreement never approves a plan. Correction and reanalysis mark
the analysis invalid and rerun the reads, calculation, policy retrieval, recommendation, deterministic
verification and one fresh review before a proposal can be created.

Deterministic verification remains authoritative: a failed `verify` step ends the run before the
reviewer is consulted, so no reviewer verdict or human acknowledgement can overrule it. F28 proves
the gate structurally and in replay; live A is enabled but not empirically quality-validated, and
the specialized verification panel is F29.

## Model Administration and Runtime Limits (F50)

`GET /api/v1/admin/models` returns the latest preflighted validation, the configured versus actually
used provider/model per role, recent runs with their pinned `model_revision`/`config_revision`, and
the models available from the checked-in pricing snapshot. `POST /api/v1/admin/models/revisions`
builds an immutable candidate configuration from that closed allowlist: chat/structured roles share
`chatModel`, `verify` uses `verifyModel`, `embed` uses `embedModel`, and an optional global fallback
must cover every routed role. Prompt versions are fixed to the checked-in `v1` prompts; an admin
cannot supply a key, base URL, prompt text or arbitrary model id. Unknown models and models missing a
required capability are rejected. Since F50 the API role may store such a candidate only through a
narrow `SECURITY DEFINER` function that fixes the status to `candidate` and clears key, privacy,
route-check and expiry metadata; it has no direct INSERT and no UPDATE of the lifecycle, key,
route-check or expiry columns (it retains only the migration-0019 column-scoped UPDATE for the
explicit privacy attestation) and cannot mark a revision `ready`. A stored candidate is inert until
the worker preflight moves it to `ready`, an admin records a ZDR-only attestation and activation
retires the previous active revision.

### Supported lifecycle commands (F81)

`POST /api/v1/admin/models/attest` and `POST /api/v1/admin/models/{validationId}/lifecycle`
(`retry`, `activate`, `retire`) carry the validation id, the expected immutable `configHash`, the
expected row `version`, the authenticated administrator and a UUID `Idempotency-Key`. A narrow
`SECURITY DEFINER` command enforces the sandbox advisory lock, optimistic version/hash matches,
privacy attestation identity, unexpired preflight, key presence and an atomic active replacement.
An identical idempotent replay returns the stored operation result; reuse with a different payload
(action, validation id, expected version, config hash, actor or attestation source) is rejected. A
`retry` re-queues only a rejected or ready revision as `candidate` without any
inference call, so a transient metadata/key failure is recoverable through the UI. Attestation is
refused while the worker is validating, so a privacy attestation cannot bump the row version and
discard the preflight outcome; the admin attests the durable `ready`/`rejected` result instead. The
admin view shows candidate/validating/ready/rejected/active/retired revisions, the bounded
validation-attempt history, the per-route preflight checks (role, provider/model, status, code and
message) and actionable typed readiness blockers. An active row whose recorded mode is replay is
never live-ready. Retiring never rewrites existing run pins. The worker also publishes a non-secret
availability signal (key presence boolean, active revision identity and observation time); the API
reads only that record, never the key value.
The packaged worker receives the optional `OPENROUTER_API_KEY` (and an optional controlled
`OPENROUTER_BASE_URL` for the metadata fake) from the deployment environment; the API, web,
extractor and simulator do not.

`GET /api/v1/admin/usage` aggregates the model-call ledger and labels replay zero, provider-reported
live cost, tariff-estimated live cost, open reservations and uncertain reservations separately; see
[COSTS.md](COSTS.md). `GET /api/v1/admin/limits` reads the immutable runtime workflow-limit
revisions and `POST /api/v1/admin/limits/revisions` appends one. Only `maxActiveMs` and `maxStepAttempts` may be lowered within hard code bounds; the
strict schema and service reject any higher value or unknown security field. The workflow scheduler
resolves the active revision when it schedules a run, clamps the new run's time/attempt limits and
pins the revision as its `config_revision`. Already-scheduled runs are never rewritten. A live
readiness failure (key, validation, attestation) is displayed as a reason and never disables replay.

## Provider Attribution and Bounded Native Tools (F88)

Every gateway result now carries a separate attribution record: the requested transport and model
from the trusted configuration, the reviewed upstream-provider constraint, the serving provider/model
and request id when the provider actually reports them, the gateway invocation id and the immutable
metadata identity. A missing reported field stays `null` (unknown); it never proves a match or a
mismatch. When the provider supplies a reported model or upstream provider that contradicts the
selected route, the call fails closed with `UNAVAILABLE` and the reported identity is retained in the
ledger. `nexus.model_calls` stores requested routing before provider I/O and reported identity at
settlement; the case workbench, assistant final event, briefing result and admin usage view expose
the two sides separately.

Native read/compute tools reuse the closed application registry. A gateway request may carry a
trusted `toolContext` and an allow-list of registered tool names. When a provider asks for a tool, the
gateway validates the name against the allow-list, consumes the bounded tool-round/call caps, and
dispatches through the registry's schema/argument/permission/sandbox/result checks. The bounded tool
result is appended as data and the model resumes in the same pinned context, budget and physical
attempt ceiling. Write, arbitrary HTTP/files/shell/SQL, foreign-sandbox and unregistered tools are
rejected; no SDK auto-executes a tool. Scenario steps keep their deterministic orchestration.

The F54 live-evaluation CLI remains an opt-in communication-only probe. Its report never substitutes
for scenario/workflow software, the F89 browser-to-provider gate or a product smoke test; see
[EVALUATION.md](EVALUATION.md).

## Controlled Provider Gate (F89)

F89 closes the software-evidence gap with a controlled OpenRouter-compatible HTTP boundary that
serves metadata, structured chat, SSE streaming, native tool calls and embeddings, records bounded
request/model/schema/tool/image/sentinel/usage data and can schedule deterministic 401/403/429/5xx,
malformed, timeout and truncated responses. Only the external provider is fake: gateway, admission,
preflight, registry, worker, output validation, database ledger, reviewer, approval and executor
remain production implementations. The fake is selected only through the worker's
`OPENROUTER_BASE_URL`; a synthetic worker-only key canary is asserted absent from the API and
browser.

`tests/integration/f89-provider-gate.test.ts` covers replay zero-calls, refused admissions, live
attribution/cost, extraction/vision, the embeddings protocol, typed failures, pin/change races,
native tools and restart persistence. `tests/e2e/f89-provider-gate.spec.ts` runs the real built web,
API, worker, simulator and extractor in an isolated Compose project and covers G01-G17 through the
ordinary UI, including fresh admin activation, novel live A/B/C inputs, role-separated approvals,
persistent effects, standalone extraction, indexing/hybrid retrieval, assistant/briefing and
post-restart inspection. See [checkpoints/F89.md](checkpoints/F89.md) and
[LIVE_AI_EVIDENCE_MAP.md](LIVE_AI_EVIDENCE_MAP.md).

This is fake-provider software evidence. Actual OpenRouter smoke (section 25 of the remediation
addendum) and paid empirical quality are **NOT RUN** and require separate authorization.
