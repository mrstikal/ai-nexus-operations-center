# NEXUS Live AI Functional Completeness — Implementation Addendum

Date: 2026-12-06. Baseline: `37f5c334ccb62a4c3f13e9acbba55681a7337a26`.
Status (2026-12-08): implemented as stages F81–F91; commits `4169ff1`–`bf374cb`, with later review
fixes in `e50bd6c`; registered in `tools/phase-checks.json`. Current stage and evidence status:
[PROGRESS](PROGRESS.md), [F89](checkpoints/F89.md), [F90](checkpoints/F90.md),
[F91](checkpoints/F91.md) and the [evidence map](LIVE_AI_EVIDENCE_MAP.md). F91 is **NOT COMPLETE**:
the independent reviewer required by section 24 has not executed its re-trace, so no
LIVE SOFTWARE GATE: PASS is recorded as F91 closure and section 25.1 is not satisfied.
Implementation authorization: **not recorded in this repository**. This addendum does not itself
authorize paid requests; section 25 remains **NOT RUN and unauthorized**.
Evidence: [functional audit and numbered findings](LIVE_AI_FUNCTIONAL_AUDIT.md).

This addendum restores the original brief's Live AI behavior and closes the audited connections.
It does not replace the business architecture, authorize paid requests, or retrospectively accept
F70. The baseline audit did not implement or verify these stages; implemented state, per-stage
evidence and acceptance are recorded in [PROGRESS](PROGRESS.md) and the
[evidence map](LIVE_AI_EVIDENCE_MAP.md).

## 12. Execution and acceptance rules

- Reuse Nest API, Next UI, PostgreSQL jobs/journal/ledger, existing gateway/OpenRouter clients,
  document extractor, knowledge ports, policy/reviewer/HITL/executor and simulator receipts.
  No new framework, production connector, hosted service or deployment is needed.
- Implementation authorization for F81–F91 is not recorded in this repository. Once implementation
  is explicitly authorized, stages have automatic software acceptance when their executable criteria
  pass and no Blocker/Major finding remains in their scope. No repeated human acceptance is
  introduced between these remediation stages. Preserve any separately applicable original F70
  user-acceptance requirement; an audit or software pass does not supply it. The automatic acceptance
  recorded for F81–F90 in [PROGRESS](PROGRESS.md) therefore rests on an implementation authorization
  that this repository does not evidence; the recorded stage software evidence itself is unchanged.
- Paid requests remain unauthorized. Fake-provider contract tests are mandatory software evidence.
  Real-product smoke and empirical model-quality evaluation have separate records and authorization.
- Keep replay usable without a key or runtime external access. Merely configuring/validating/
  activating models, loading a screen or publishing knowledge must not spend inference money.
- Explicitly persist admitted mode, immutable model configuration/hash, prompt/price identities,
  authorized maximum, actor/consent, input identity, owner and operation ID. Never derive them later
  from the currently active revision. Runtime key/privacy revocation may block an operation; it must
  not change its mode, model or budget.
- Keep all deterministic validation, source/evidence checks, human approvals, action revisions,
  exact simulator commands, receipts, uncertainty, audit, cancellation and recovery. No model or
  test fixture may mark a business action approved/executed.
- Stage evidence states exact revision, changed files, commands/results, operation/provider call
  IDs with secrets redacted, unexecuted checks and acceptance status. Historical tests remain
  historical. A human/visual check may be NOT RUN with reason; a missing software connection may not.
  The F91 condition that a reviewer independent of the remediation author executes instructions 1–3
  is not exemptible as NOT RUN: while it is unexecuted, F91 is not complete and the closure labels
  in section 24 may not be recorded.
- Apply English to repository artifacts and Czech to user-facing phase reports, per AGENTS.md.
  Do not commit project memory/evidence that is excluded by repository policy.

### Stage registration and command convention

Use phase IDs **F81–F91**, registered in `tools/phase-checks.json`, to reuse `tools/lib/phase.mjs`'s
existing `Fnn` selectors. Do not renumber or relabel historical F01–F70. The addendum is a registered
additional source of stage definitions; `tools/check-docs.mjs` and `pnpm docs:check` include it
without weakening existing checks. Each stage was registered before its commands were invoked,
retaining backward-only dependencies. Commands below referring to F81–F91 are registered,
executable verification commands (`pnpm verify:phase Fnn` and the named suites), not future or
unavailable audit commands.

Use Node/pnpm versions pinned by `.nvmrc` and `package.json`. Run targeted suites for each stage;
the final checkpoint runs cumulative verification once. Long-running commands use the available
background process/session facility. Do not set `NEXUS_PHASE_PREBUILT=1` manually. No acceptance
command loads a real key, public inference endpoint or paid flag.

## 13. Stages, dependencies and closure map

| Stage | Concrete deliverable | Dependencies | Findings / original owners |
| --- | --- | --- | --- |
| F81 | Supported lifecycle activation, key packaging and initial readiness | Existing F25/F50/F66 infrastructure | LA-01/02/16; F25/F50/F66 |
| F82 | Refreshable catalogs, role/provider routes and complete preflight | F81 | LA-05/16; F25/F27/F50 |
| F83 | Explicit admission, immutable execution context and bounded ownership | F81–F82 | LA-03/04/11/12; F11/F14/F25/F60 |
| F84 | Ordinary A/B/C live/replay controls and non-fixture intake | F83 | LA-03/06; F20/F23/F34/F35/F42/F44/F55 |
| F85 | Standalone document AI and bounded vision composition | F83–F84 | LA-07/08; F15–F17/F26/F35/F63 |
| F86 | Admitted indexing and worker-backed hybrid retrieval | F82–F85 | LA-09; F27/F45/F48 |
| F87 | Product assistant/briefings, request scopes and honest memory provenance | F83/F86 | LA-03/10/11/12; F45–F49 |
| F88 | Serving attribution, bounded tool protocol and evaluation boundary | F82–F87 | LA-05/13/14; F09/F14/F25/F50/F51/F54 |
| F89 | Complete browser-to-provider software gate | F81–F88 | LA-15 and every feature regression |
| F90 | Correct onboarding, feature documentation and evidence maps | F89 | LA-02/15/16; F55/F66–F70 |
| F91 | Independent final verification and closure | F89–F90 | All findings; final F68–F70 responsibilities |

Tests are added with their owning stage; F89 consolidates the journey. Metadata-only fake HTTP
support is first available in F81 and expanded in F82. Do not delay all integration tests until F89.

## 14. F81 — Model lifecycle, worker key packaging and readiness

**Scope:** close the fresh-install activation break. Implement admin attestation, validation-result
inspection, supported retry, activation/replacement and retirement. Wire optional server key into
packaged worker and provide a safe setup entry. Activation itself performs no inference.

**Implementation instructions and owners:**

1. Extend existing model contracts/controller and `features/admin/{model-config,api}` with guarded
   lifecycle commands and a stable operation result. Bind revision ID/hash, expected version,
   authenticated admin, sandbox and idempotency key. Show candidate/validating/ready/rejected/active/
   retired separately, route checks and actionable errors. Allow metadata refresh/retry without
   sending an inference probe. Use validation-attempt history so transient failure is inspectable.
2. Keep API's inability to fabricate ready/key/privacy-check results. Reuse worker-owned lifecycle
   authority: a durable admin command handled by worker, or a narrow SECURITY DEFINER transition
   with all invariants enforced. Choose one supported path, test its grants, and avoid broad table
   privileges. Attestation records its real actor/source/time and immutable config identity.
3. Replace active config atomically with optimistic concurrency and sandbox serialization. Refuse
   rejected/expired/unattested or mismatched content; no intermediate default-replay activation.
   Separate candidate validation from existing active readiness. Retiring does not rewrite run pins.
4. Fix row-version races between preflight/attestation/retry. Worker claiming/completion/recovery
   must retain deterministic outcomes when multiple workers or admin commands overlap.
5. Add optional `OPENROUTER_API_KEY` forwarding or secret mounting to worker in Compose; template
   documents a blank optional setting. Recreate/reload worker as documented. Do not expose it in
   API/web/extractor/simulator, return key contents or echo Compose's secret-expanded environment.
6. Make readiness recognize live configuration mode and expose typed blockers/current validation
   identity. Publish a non-secret worker-observed availability signal; do not make API read the key.
   Capability-specific refinements follow F82. Build a reusable metadata fake HTTP endpoint/harness
   through deployment configuration, without replacing production preflight.

**Tests:** real browser/admin routes create → worker validates metadata → admin attests → activates;
operator/viewer/CSRF denied; duplicate/stale/concurrent/rejected/expired commands; atomic replacement;
attestation/preflight races; worker recovery; no-key replay; packaged fake key reaches only worker;
secret canaries absent from browser/logs. Same rejected config can retry after metadata/key failure.

**Verification commands:** `pnpm verify:phase F81`; `pnpm test:integration F81`;
`pnpm test:e2e F81`; `pnpm docs:check`. The F81 suite renders packaged Compose with synthetic
credentials and asserts the resulting key scope without printing secret-bearing config.

**Acceptance / completion:** a fresh administrator reaches active status using UI and ordinary
server key setup alone; API/DB cannot forge validation; existing active config remains valid while
a new candidate is inspected. No direct SQL/source edits and zero inference requests. LA-01/02 and
the lifecycle portion of LA-16 have regression evidence. This does not yet enable automatic spending.

## 15. F82 — Catalog refresh, role routing and complete validation

**Scope:** supported model/provider selection and renewal of metadata; complete readiness for
the capability an operation will request. Dependencies: F81.

**Implementation instructions and owners:**

1. Reuse existing endpoint catalog, pricing snapshot and route validators. Add a supported
   administrator refresh and/or reviewed snapshot-import command with bounded destinations,
   payloads, timestamps, provenance and content hashes. It must not infer. Keep offline snapshots
   for replay and fake tests; use real current metadata only as explicit free setup maintenance.
2. Separate OpenRouter transport identity from upstream provider constraints. Select compatible
   model/provider routes for classify, extract, analyse, write, verify, vision and embed; grouped
   UI defaults may remain but must not prevent role-specific selection. Never accept arbitrary URLs,
   keys, private prompts, unsupported capabilities or unbounded provider fallback from the browser.
3. Validate every selected primary and configured fallback route: price availability/currency/expiry,
   required JSON/tools/vision, complete input-plus-output context bound, embedding protocol/dimensions,
   provider privacy constraints and output limits. Do not treat fetched-but-unused fallback catalog
   as validation. Model availability cannot be proved by a synthetic success assertion.
4. Preserve explicit configured fallback semantics; retain no implicit OpenRouter/SDK fallback.
   If one global fallback cannot serve all roles, represent that incompatibility clearly or extend
   existing route representation with bounded per-role fallbacks. No new routing framework.
5. Pin validation to metadata and config hashes with bounded freshness. Expose operation-specific
   readiness: consequential workflow, assistant, briefing, vision, indexing and hybrid query. A
   disabled optional capability does not mislabel every other capability; failed required reviewer
   blocks consequential live admission. Keep raw key values out of readiness.
6. Refresh model lists and visible route checks without restarting API; new metadata/config versions
   do not mutate old execution identities. Unknown image-price bounds disable vision with reason.

**Tests:** HTTP metadata fake covers provider mismatch, stale/changed/unpriced model, wrong schema,
embedding dimension, incomplete catalog, incompatible fallback, exact role selection, retry recovery,
configuration hash conflicts and no inference on refresh/validate/activate. Derive tests from actual
adapter requirements; do not fabricate provider capability support just to pass preflight.

**Verification commands:** `pnpm verify:phase F82`; `pnpm test:integration F82`;
`pnpm test:e2e F82`; `pnpm test:integration F25`; `pnpm docs:check`.

**Acceptance / completion:** admin renews a stale catalog and selects suitable model/provider routes
without source changes; fake-metadata validation produces precise capability results and cannot
activate invalid required routes. No paid request. LA-05 and readiness diagnostics close subject to
later execution attribution tests.

## 16. F83 — Explicit operation admission, immutable pins and spending scopes

**Scope:** one reusable execution-admission boundary for workflows and standalone AI jobs.
Dependencies: F81–F82. This is the prerequisite to exposing Live controls.

**Implementation instructions and owners:**

1. Extend existing operation contracts with explicit Replay/Live choice. For live, require approved
   configuration identity, caller-lowered maximum, specific spending consent and idempotent operation
   identity. Bind the input/version, scope of work, actor, sandbox, preview and consent. The client
   cannot invent readiness, prices, budget ownership or a provider destination. Replay has a
   persisted replay configuration and zero inference spend. Do not use global readiness as mode.
2. Perform authorization and admission before queueing paid work; recheck critical prerequisites
   immediately before provider I/O. Use server-resolved preview and trusted maximum calculations,
   not a boolean `allowPaid` copied indefinitely into unrelated jobs. Reject changed inputs/config/
   prices after preview where they invalidate the authorization. Lower requested maxima are honored.
3. Persist an immutable execution context on durable workflow/job owners and propagate it through
   intake/outbox/inbox/journal, document jobs, reviewer, retrieval, assistant and briefing. Clearly
   distinguish model configuration revision from existing workflow-limit `configRevision`.
4. Replace global `RefreshingWorkerGateway` dispatch with resolution by the operation's stored
   context. Reuse the inner `SharedModelGateway`; cache immutable resolved config by ID/hash.
   Run R1 never uses current R2. Key removal, expired admission or privacy revocation can block
   further live calls with a typed reason; none selects replay. Preserve pins across waits,
   reanalysis within the same authorized scope, restarts, refresh and lease handoff. New operations
   require new admission; do not reuse consent from a completed unrelated operation.
5. Reuse ledger reservation/settlement/uncertain-cost locking. Centralize/validate account creation
   so direct SQL cannot exceed hard ceilings: A 200000, B/C 150000, standalone document 50000,
   assistant 50000, briefing **30000**, indexing 500000 micro-USD. Repair or block legacy oversized
   accounts without deleting used/uncertain charges or inventing refunds. Lower caps are immutable
   and cannot be increased by switching configuration.
6. Scope physical attempts/tools by durable operation owner as well as workflow runs. Separate
   assistant/briefing requests must not share a null-owner bucket, and retries must not reset
   counters on gateway refresh/restart. Keep per-invocation and aggregate attempt ceilings consistent.
7. Case-started documents/retrieval/review consume the correct run/parent budget. Already processed
   independent documents show earlier spend separately; deduplicate call IDs in aggregates. A
   linked A/B child must inherit mode/config and consume a disclosed envelope, or pause for a
   separately previewed child authorization. Never allocate a hidden extra root allowance. Shared
   child reuse must preserve its ownership, existing consent and cancellation rules.
8. Backfill legacy replay work explicitly as replay with provenance. Do not infer consent for
   legacy or live-looking rows that lack it. Define fail-closed handling and focused migrations.

**Tests:** actual intake/API/worker/ledger with fake HTTP; missing/wrong consent, RBAC/CSRF, over/lower
cap, duplicate requests, changed preview, concurrent admission, uncertain retries, old R1/new R2,
worker restart, expiry/privacy/key/DB failure, legacy rows, linked child accounting, repeated standalone
owners and no-key replay while live config is active. Assert zero provider calls on rejected admission.

**Verification commands:** `pnpm verify:phase F83`; `pnpm test:integration F83`;
`pnpm test:integration F60`; `pnpm test:integration F50`.

**Acceptance / completion:** admitted execution identity determines all inference; no runtime path
can silently change mode/model/cap. All cost scopes are bounded and disclosed; stable request-level
attempt counts survive recovery. LA-03/04 backend, LA-11 scope primitive and LA-12 account primitive
have meaningful regressions. Product controls arrive in their next owning stages.

## 17. F84 — User-accessible live A/B/C and non-fixture intake

**Scope:** scenario launch and manual case creation through ordinary screens. Dependencies: F83.

**Implementation instructions and owners:**

1. Add reusable mode/maximum/consent controls to demo and case-start flows. Show available model
   revision, required capabilities and blocking prerequisites before live authorization. Per-scenario
   maximum and tariff estimate/unknown are distinct; remove the global USD 5 catalog label as a
   purported workflow cap. Changing input/mode invalidates an obsolete preview/consent.
2. Live launch may reuse fixture **inputs**, then call actual production classify/extract/analyse/
   write/verify stages as applicable. It must not load replay AI outputs, preseed model artifacts,
   mark review supported or preapprove plans. Replay uses the same business services with the
   recorded inference adapter. Show deterministic steps and previously validated artifact reuse.
3. Add A/B document-to-case creation from uploaded content and existing document detail. Keep
   correct document ownership/sandbox/version/duplicate checks. Text/email intake must contain or
   reference actual accessible source content, not only an identity string. Reuse C's editable
   intake for non-template customer inputs, retaining exact identity/intent/human correction rules.
4. Thread admitted context through A `validate_source/compose_recommendation/independent_review`,
   B extraction/report/reviewer and C response/reviewer/linked work. Deterministic calculations,
   human-intent validation and enterprise reads remain deterministic. Required review failure blocks
   approval/execution; provider failure cannot become a successful fixture result.
5. Workbench shows persisted mode/revision/cap, stage progress, validated outputs/evidence, review,
   actual usage/cost and business outcome. Keep normal role separation for operator/ops approver/
   finance approval; do not add a demo execution shortcut.

**Tests:** full browser flow for A, B and C with fake HTTP; both fixture and novel input, missing
identity/unsupported field review, structured-output failure/repair, reviewer disagreement, budget
denial, stale approval and duplicate launch. Inspect actual simulator receipts and state, not only
success text. Replay selected while live-ready remains network-free.

**Verification commands:** `pnpm verify:phase F84`; `pnpm test:e2e F84`;
`pnpm test:integration F20`; `pnpm test:integration F34`; `pnpm test:integration F42`;
`pnpm test:e2e F44`; `pnpm test:e2e F55`.

**Acceptance / completion:** operator launches all three live scenarios and creates A/B/C from
unrecorded synthetic inputs entirely through UI; fake provider receives current input, validation/
review/HITL/execution are ordinary services and persistent effects are inspectable. No hidden costs,
mode injection or direct SQL setup of a workflow. LA-03 scenario UI and LA-06 close.

## 18. F85 — Standalone document intelligence and bounded vision fallback

**Scope:** user-admitted document AI, conventional parsing, classification/extraction and vision
fallback with source provenance. Dependencies: F83–F84.

**Implementation instructions and owners:**

1. Compose a durable structured-extraction command/job after parser readiness, using existing
   `DocumentExtractionService`. Provide document-center controls for standalone Replay/Live,
   maximum and consent. Upload may start deterministic parsing without paid consent, but cannot
   silently start live preprocessing. Show parser vs model vs human-review status accurately.
2. Document owner budget covers classification, extraction, vision, repair/fallback together. When
   owned by a case run, use its admitted parent context/cap. Disclose earlier independent spend and
   model/human artifact reuse when attaching. Never double charge/rewrite ledger ownership.
3. Implement concrete crop production/access within the existing extractor isolation design.
   Keep worker's controlled fetch of document/crop data; parser gets no DB/model key or general
   network access. Reuse bounded crop interfaces and preserve page/field locators and limits.
4. Invoke `VisionFallbackService` only for unreadable required fields when admitted, capable and
   conservatively priced. Integrate its output into ordinary field/source validation and revision
   storage; uncertain values stay null and need review. A feature flag is not authorization.
5. Expose disabled/unavailable/unpriced/failed vision and deterministic OCR reuse transparently.
   Reuse correction/version invalidation logic, not another document record hierarchy.

**Tests:** product standalone upload → parser → classifier → extractor; scanned/image document
requiring vision with actual image bytes reaching fake HTTP; good digital PDF avoids vision; crop/
pixel/page/time limits, schema/source mismatch, ambiguity/corrections, privacy/no consent/budget
denial, duplicate artifacts, crash recovery and case attachment/preprocessing accounting.

**Verification commands:** `pnpm verify:phase F85`; `pnpm test:integration F85`;
`pnpm test:e2e F85`; `pnpm test:integration F17`; `pnpm test:integration F26`;
`pnpm test:e2e F35`; `pnpm test:integration F63`.

**Acceptance / completion:** novel standalone input produces classified/validated structured fields
with the correct live/replay identity, vision is reachable under its bounds, prior validated work is
honestly reused, and combined costs cannot exceed the admitted document/run cap. LA-07/08 close.

## 19. F86 — Explicit indexing and actual hybrid product retrieval

**Scope:** knowledge embedding/index/rebuild and hybrid query through supported interfaces.
Dependencies: F82–F85.

**Implementation instructions and owners:**

1. Turn implicit poller work into durable admitted index/rebuild batches. Knowledge UI/admin
   previews selected sources, pinned embedding identity, maximum and consent; an absent/incomplete
   batch cannot cause provider I/O. Activation, flag changes and publication alone never spend.
2. Reuse `EmbeddingJobService`, `LedgeredKnowledgeEmbedder`, generation manager and vector store.
   Allocate budget per admitted batch and preserve progress/retries/uncertain costs. Keep fixed
   supported dimensions and distinct replay/live spaces; derive identity from pinned selected model,
   rather than misleadingly retaining another model's space name.
3. Add worker-backed admitted query embedding/hybrid search for knowledge UI and existing scenario/
   assistant callers where applicable. API holds no provider key or inference client. Use existing
   job/status/result patterns and retriever port; do not add a new asynchronous framework.
4. Resolve query embedder from the operation's pin/readiness, not process startup. A configuration
   activated after startup must work without restart; switching embedding models creates a fresh
   generation and cannot mix vectors. Scenario query calls consume scenario's admitted budget.
5. Keep publication/sandbox/date filters, exact citations and generation-based cache invalidation.
   Label legitimate lexical fallback and reason when embedding is unavailable/budget-exhausted.
   A query requiring paid embedding needs specific preview/consent or a bounded disclosed session
   authorization that clearly covers it; never charge an ordinary lexical search invisibly.
6. Preserve reviewed operational-memory projection/lifecycle; expired/revoked memory never reappears
   via indexing or cache. Report real active/building generation and runtime search mode.

**Tests:** fresh UI publication/index admission → worker → fake embeddings HTTP → real pgvector
generation; novel hybrid query improves on lexical fixture using actual RRF; model switch, dimensions,
revocation, cache invalidation, cross-sandbox denial, lower/global budget, restart and uncertain billing.
No-key/explicit replay and unapproved batches produce zero external requests.

**Verification commands:** `pnpm verify:phase F86`; `pnpm test:integration F86`;
`pnpm test:e2e F86`; `pnpm test:integration F27`; `pnpm retrieval:check -- --dataset retrieval-v1`;
`pnpm test:e2e F48`.

**Acceptance / completion:** a user starts and observes a bounded index job, then ordinary knowledge
and scenario retrieval can invoke real embedding adapter under their admission. Live activation after
startup works; fallback remains honest and non-replay; generation/provenance survive restart.
LA-09 closes without keys in API or automatic spend on publication.

## 20. F87 — Assistant, briefings and operational-memory transparency

**Scope:** standalone user-facing AI operations using F83 admission and request scopes.
Dependencies: F83/F86.

**Implementation instructions and owners:**

1. Add assistant mode, maximum and explicit live authorization. Persist pinned context and use it
   at worker dispatch; do not force every request to global runtime mode. Bind follow-ups/new runs
   to their actual authorized scope, retain existing case access checks, cancellation, citations,
   read-only tools, persisted SSE and provisional/final distinctions.
2. Replace briefing's `isLive()` cached-state branch with dispatch by admitted context. Show replay
   deterministic generator vs actual live generation, snapshot as-of, source sections, mode/config,
   usage and cost basis. Request must carry supported admission fields instead of requiring `{}`.
3. Use F83 attempt ownership and account creation for each assistant run/briefing. Fix USD 0.03
   briefing hard ceiling; run three or more independent requests in the same worker to guard against
   lifetime exhaustion. No page refresh/autopoll initiates billable generation.
4. Keep operational-memory candidate construction deterministic unless a separately approved
   existing requirement needs inference. Label historical experience and its source/review dates.
   Its AI-dependent retrieval/summarization consumers use current admission; memory cannot grant
   live consent or authorize business writes.

**Tests:** browser assistant and dashboard with fake provider, replay-first worker then UI activation
without restart, at least three sequential live/replay requests, independent lower caps, concurrent
requests/retries, cancellation, citation failure, unsupported briefing metrics, expiry/DB/key outage,
reviewed-memory revoke and no generated approval/execution control.

**Verification commands:** `pnpm verify:phase F87`; `pnpm test:integration F87`;
`pnpm test:e2e F87`; `pnpm test:integration F46`; `pnpm test:e2e F47`;
`pnpm test:integration F49`; `pnpm test:e2e F49`.

**Acceptance / completion:** assistant and briefings run actual fake-HTTP inference through ordinary
screens, each honors its own persistent mode/config/cap and survives a long-lived worker. Deterministic
memory/replay is visible. LA-10/11/12 and remaining standalone LA-03 controls close.

## 21. F88 — Provider attribution, bounded native tools and evaluation boundary

**Scope:** complete adapter protocol/inspection rather than infer actual serving identity from config.
Dependencies: F82–F87.

**Implementation instructions and owners:**

1. Extend existing provider/gateway/result/ledger/trace DTOs with requested model, transport provider,
   upstream routing constraint, reported serving identity when supplied, request ID, metadata/
   validation identity and usage/cost basis. Keep bounded redacted fields and separate unknown from
   confirmed identity. Display them in ordinary case/assistant/briefing/admin usage views.
2. Validate returned identities against selected constraints where the provider supplies sufficient
   data. Do not claim a missing field proves a mismatch or confirmed upstream selection. Retain
   fallback/repair attempts and reported/estimated/uncertain values separately; totals deduplicate.
3. Reuse the application registry for native model read/compute tool calls exposed by gateway
   contract. Serialize trusted registered definitions, validate requested name/args/permissions/
   sandbox and bounded results, then resume model processing in the same pinned context and budget.
   No SDK automatic execution, write tools, arbitrary HTTP/files/shell/SQL, approval or policy changes.
   Preserve existing deterministic scenario orchestration. Total physical attempts/repair/fallback/
   tool rounds must fit F14 limits without stacked retry multiplication.
4. Retain F54 opt-in comparison CLI and global budget/judge/human checklist. Label its current
   communication-only probe scope in UI/reports and never cite it as scenario software/smoke evidence.
   Any comparison over complete workflows should invoke the same admitted production workflow
   runner and include document/embed/review/retry costs, not seed expected outcome artifacts.
   Implementing/fake-testing such reuse needs no paid run; running real evaluations stays separate.
5. Ensure model identities/prices remain configuration data. New model selection uses F82 metadata,
   not business-source edits, and no secret-bearing configuration is serialized in traces.

**Tests:** fake HTTP distinct requested/reported identities; unavailable identity; forbidden mismatch;
successful registered tool dispatch and returned result; unknown/write/foreign-sandbox/tool-loop
limits; repaired/fallback outputs, missing usage, estimated vs reported cost and timeout reservations.
Use actual production registry/authorization/ledger, not injected fake services. Existing F54 tests
remain lower-level evidence and make no external requests.

**Verification commands:** `pnpm verify:phase F88`; `pnpm test:integration F88`;
`pnpm test:e2e F88`; `pnpm test:integration F25`; `pnpm test:integration F54`;
`pnpm test:e2e F50`.

**Acceptance / completion:** actual returned model/provider information is inspectable and honestly
distinguished from requested routing; supported native tools complete the bounded protocol through
the real registry; evaluation scopes cannot substitute for normal workflows. LA-13/14 close and
LA-05 attribution-related acceptance is satisfied. No paid evaluation is needed.

## 22. F89 — Mandatory browser-to-provider functional acceptance suite

**Scope:** close LA-15 with a reproducible no-paid software gate. Dependencies: F81–F88.

### Controlled provider boundary

Extend the metadata fake harness from F81–F82 into a controlled OpenRouter-compatible **HTTP**
service. It implements model/catalog metadata, chat structured/tool/stream responses as needed and
embeddings. It records bounded requests, model routing, input discriminators, usage and synthetic
costs; supports deterministic error schedules, timeouts, truncated streams and malformed responses.
Fake responses may be deterministic, but must derive the relevant fields/citations from the request
and seeded enterprise facts. Novel input and per-test sentinels must affect observable output.

Use normal deployment configuration for the provider base URL and a synthetic worker-only key.
The production API must not accept arbitrary base URLs. Start actual built web, API, worker,
database, broker, simulator and isolated extractor in an owned fresh Compose project. Enforce
runtime egress to owned local services only. Assert no real/public provider is reachable; do not
merely count browser requests, because worker makes inference calls.

The fake replaces **only the external provider boundary**. Do not replace gateway, admission,
preflight, registry, worker, output validator, DB ledger, reviewer logic, approval service or executor.
Use real schema/policy validation and real simulator writes. Test setup may use normal migrations/
seed for users, synthetic company data and approved source policies; it must not insert active/ready
model configs, live-mode rows, approvals, model outputs or successful executions. Use ordinary UI
login, configuration, activation, intake and approval controls. Read-only SQL and provider logs are
allowed as assertions, not as implementation shortcuts. Repeated runs own their disposable data;
never reset a user's existing sandbox to simplify acceptance.

### Required matrix and observable assertions

| Gate | Browser action and required proof |
| --- | --- |
| G01 Fresh setup | Documented install/migrate/seed/start in an empty owned project; normal local accounts and health/readiness. No copied activated model rows. |
| G02 No-key replay | Replay A/B/C through normal screens, approval/execution and persistent simulator outcomes; zero provider requests including embeddings/judge. Repeat with live config available but explicit replay selected. |
| G03 Admin lifecycle | UI selects role/provider routes, metadata refresh/preflight, displays checks, attests privacy, activates/replaces/retires; RBAC/CSRF/stale/expired/rejected cases fail safely. Zero inference on config operations. |
| G04 Explicit admission | Each applicable operation displays mode/config/maximum, accepts a lower cap and requires live consent; missing consent, unready capability, bad owner or changed preview makes zero provider calls. |
| G05 Scenario A | Live new supplier notice → classifier/extractor/analyser and required reviewer HTTP → valid evidence/proposal → distinct required human approval → persistent PO/inbound/communication as applicable; no stock invention. |
| G06 Scenario B | Live new invoice or delivery note → classifier/extractor and required reviewer → actual deterministic reconciliation → finance approval → persistent reconciled/hold or verified receipt outcome. |
| G07 Scenario C | Editable new message/claim → real live response/reviewer → ordinary identity/policy validation/approval → persistent return/replacement/message/address or permitted finance outcome. Include a linked A/B wait with disclosed child spending scope. |
| G08 Non-fixture inputs | For A/B/C and standalone documents, unique synthetic source bytes/message have no replay record. Provider log contains unique source discriminator; validated result/operational outcome changes appropriately. Replay lookup is never used to satisfy the live test. |
| G09 Standalone documents | User upload + live admission → parser/classifier/extractor; scan uses actual bounded vision crop at fake HTTP; good digital source avoids vision. Human correction and artifact reuse provenance/costs remain visible. |
| G10 Embedding/hybrid | Explicit batch → worker embed HTTP → committed correct generation; UI hybrid query uses query embedding and real RRF/filtering, with exact citations; failed/denied embedding reports allowed lexical fallback and reason. |
| G11 Assistant/briefing/memory | Live assistant and briefing use actual adapter and inspectable sources; three successive requests per feature work in one worker; memory remains reviewed historical context, expired/revoked entry unavailable. |
| G12 Attribution/accounting | Request IDs, operation mode/pins, requested/reported identities, validated outputs, tools, tokens and cost bases survive gateway/worker/DB/UI; account totals reconcile by unique call ID and respect applicable hard/lowered caps. |
| G13 Normal approval/effects | Operator cannot self-authorize required business decisions; approver sees exact revision/hash/evidence; execution uses ordinary commands/receipts and persistent effects once. Repeating UI request cannot duplicate effects. |
| G14 Failure/recovery | 401/403/429/5xx, invalid JSON/schema/evidence, unavailable reviewer, timeout/uncertain bill, cancellation, lost lease, DB outage and worker restart yield real typed waits/failures; no silent replay or fake approval/rollback. |
| G15 Pin/change races | While R1 waits, activate R2, expire/revoke capability/remove key and restart. R1 either remains on allowed R1 or blocks; replay remains replay. Provider calls, ledger and UI agree on mode/revision/cap. |
| G16 Native tools | Successful read/compute tool request uses real registry under actor/sandbox bounds; write/foreign/unknown/excess-round attempt blocked and accounted. |
| G17 Inspection after restart | Reopen run/document/assistant/briefing and inspect validated output, source evidence, model/config/usage/cost, human decision, receipt and final simulator state; no ephemeral-only proof. |

Include normal and failure branches for each scenario, not just the happy-path count. Positive live
tests must assert **nonzero real HTTP adapter requests**, not merely a `mode=live` field. Negative
and replay tests must assert zero. Fake prices/costs are synthetic accounting evidence, not measured
OpenRouter billing or quality. Native tools are exercised through production gateway infrastructure;
do not force native model tools into scenarios whose existing deterministic orchestration is correct.

**Verification commands:** `pnpm verify:phase F89`; `pnpm test:integration F89`;
`pnpm test:e2e F89`; `pnpm test:e2e F70`; `pnpm eval:offline -- --dataset v1`.
All new suites are registered in the phase manifest with the correct infrastructure requirements;
record the exact reproducible fake-provider environment and seed recipe in test documentation.

**Acceptance / completion:** G01–G17 pass using the actual production path and controlled HTTP
boundary, with trace/call/receipt evidence and no bypasses or Internet inference. Missing executable
software gates are failures, not NOT RUN exceptions. Lower-level tests remain useful but do not
substitute for this gate. LA-15's test deficiency is closed; independent verification follows.

## 23. F90 — Documentation and final evidence correction

**Scope:** truthful supported local setup/product behavior and requirement-to-evidence map.
Dependencies: F89.

**Implementation instructions and owners:**

1. Update README, OPERATIONS, AI_GATEWAY, COSTS, DEMO, DOCUMENTS, KNOWLEDGE, ASSISTANT,
   EVALUATION, architecture/contract docs and generated OpenAPI where affected. Document a complete
   fresh-install path from blank optional server key to catalog/preflight/attestation/activation,
   explicit operation consent, cap selection, observable processing and ordinary approval/outcome.
2. Document each operation's prerequisites, defaults, caps and spend scope, including linked cases,
   earlier document work, indexing, assistant and briefing. Explain deterministic/reused artifacts,
   live failures and typed recovery; never present a global readiness badge as execution evidence.
3. Remove claims that activation automatically retires another config unless actual new behavior
   proves it. Correct “structured extraction in background” and permanent replay/live descriptions
   to observed final behavior. Keep the dated F54 communication-probe scope explicit.
4. Preserve original checkpoint history with a source-linked superseding correction/current evidence
   map; do not rewrite old commands as if they ran new paths. Map every original §11 requirement and
   audit finding to exact production UI/API/worker/service/adapter/test/result. File existence and
   test names alone do not satisfy a row. Audit planned vs implemented vs verified vs accepted state.
5. Separate labels: replay validated, live software validated with fake HTTP, actual-provider smoke
   NOT RUN/PASS/FAIL, live quality NOT RUN/validated. A fake software pass never means measured live
   accuracy, billed spend, production readiness, paid evaluation approval or final user acceptance.
6. Verify setup commands and current API shapes without printing secrets. Include the manual smoke
   procedure in section 25 and keep it opt-in. No commit/push/deployment is implied by documentation.

**Tests:** link/route/schema/command drift, claimed evidence coverage, secret canaries, supported setup
recipe and explicit status labels; executable recipe references F89 fresh-start evidence.

**Verification commands:** `pnpm verify:phase F90`; `pnpm docs:check`;
`pnpm openapi:generate` followed by review of generated changes; `pnpm licenses:check`.

**Acceptance / completion:** an administrator/operator follows only published interfaces and can
reproduce the no-paid Live AI software journey. Historical evidence is preserved, current gaps and
empirical NOT RUN states remain visible. LA-15 documentation portion and onboarding corrections close.

## 24. F91 — Independent final functional verification

**Scope:** final closure against original requirements, not another author-test summary.
Dependencies: F89–F90; all earlier executable criteria complete.

**Implementation instructions:**

1. A reviewer independent of the remediation author reads the original brief, relevant final plan/
   ADR, this audit and final sources, then traces each feature from ordinary UI to actual adapter.
   Do not rely on active memory, test names, prior PASS labels or the evaluation CLI as proof.
2. Repeat F89 in a new owned installation from documented setup, without copying activated database
   state. Inspect browser and server-side traffic/ledger, exact outputs/evidence, authorization,
   approval/receipt identity and persistent simulator effects. Exercise unique non-fixture inputs.
3. Specifically recheck pinning/races, key isolation, preflight authority, pricing, request-scoped
   attempts, caps/uncertain charges, no replay downgrade, crop/parser isolation, hybrid generation
   correctness and absence of demo/assistant business-write shortcuts.
4. Record every LA-01–LA-16 closure with exact revision/files/tests and independent observation.
   Route a failure to its owner stage and rerun affected tests and final gate after correction.
   Unresolved Blocker/Major prevents software completion; Medium cannot disappear without a fix
   or an explicit scoped disposition. Do not invent acceptance or general risk waivers.
5. Capture actual-provider smoke and quality as separate statuses. A software pass may coexist with
   both NOT RUN; it may not be described as “only unmeasured quality” if a live software gate failed.

**Verification commands:** `pnpm verify:phase F91` (registered cumulative checkpoint);
`pnpm test:e2e F89`; `pnpm eval:offline -- --dataset v1`; `pnpm docs:check`;
`pnpm licenses:check`. The checkpoint's cumulative graph includes F01–F91; run once with existing
owned infrastructure/teardown practices and preserve exact logs/results. No paid command belongs
in the checkpoint.

**Acceptance / explicit completion conditions:**

- A reviewer independent of the remediation author executed instructions 1–3 above. The stage record
  references that reviewer's identity and re-trace evidence (the per-feature UI-to-adapter trace, the
  repeated F89 gate, observed traffic/ledger and commands/results); the implementer's own summary
  does not satisfy this condition. Without it F91 is **not complete**, **LIVE SOFTWARE GATE: PASS**
  may not be recorded as F91 closure, and section 25.1 is not satisfied. This condition is not
  exemptible as NOT RUN.
- G01–G17 reproducibly pass, including fresh no-key replay and novel-input live functionality.
- Actual production HTTP adapter invocation is observed for every AI-dependent feature, with
  correct persisted mode/model/config/budget/usage/cost attribution and visible deterministic reuse.
- Normal human decisions and persistent simulator effects complete A/B/C without bypasses.
- No open Blocker/Major, no silent mode substitution, no unknown paid authority and no incomplete
  software hidden behind a NOT RUN quality label; independent closure map is complete.
- Documentation matches observed functionality; only authorized deliverables changed.
- Record **LIVE SOFTWARE GATE: PASS (controlled fake HTTP provider)** as F91 closure only when the
  independent-reviewer and software conditions above are met. Record actual-provider smoke and paid
  empirical quality independently. Preserve pending F70 user acceptance if applicable.

## 25. Separate real OpenRouter product smoke — prepared, NOT RUN

This is a manual operational validation after software completeness. **The audit, the F81–F91
implementation and any implementation authorization do not authorize any paid request.** Before
running, obtain explicit authorization for selected real models/providers, synthetic input scope,
concrete total USD maximum and validity window. A key, past F54 approval or a budget example is not
that authorization.

### 25.1 Preparation without paid inference

1. Complete F91, including the independent-reviewer condition in section 24; without it this smoke
   precondition is not satisfied. Use an owned local sandbox with synthetic company data; do not
   reuse/reset the user's existing work. Record exact application revision, setup recipe and account
   roles.
2. Fetch current free OpenRouter catalog/endpoint/pricing metadata and select suitable real routes
   via the supported admin UI. Confirm account/provider privacy controls, context, JSON/vision/
   embedding capabilities and known conservative image pricing. No model IDs or tariffs from this
   audit are certified current. Record only non-secret identity/provenance.
3. Set real key only in worker's supported secret/environment mechanism; restart/reload as documented.
   Through UI create → preflight → attest → activate. Inspect all operation-specific blockers.
   Configuration/metadata steps make zero inference requests.
4. Prepare new synthetic notice, invoice/delivery note and editable customer message with distinct
   sentinels and no replay records. Prepare an unreadable-field scan, small knowledge source and
   assistant/briefing questions. Inventory existing extraction/index artifacts so reuse is visible.
5. Prepare a budget worksheet with each operation's exact lower cap, aggregate ceiling and remaining
   allowance. An example proposal is total **USD 1.00**, with individual ceilings unchanged; this is
   a proposal for the authorization request, not permission. If conservative route bounds do not fit,
   stop and revise the proposal before asking. Do not increase limits or pick unpriced free routes.

### 25.2 Authorized execution through ordinary product screens

Once the exact smoke scope and ceiling are explicitly authorized:

1. Confirm real OpenRouter endpoint, current active revision and aggregate remaining budget. Use a
   dedicated budget-limited provider key/account control as an additional bound where available;
   application caps/ledger remain mandatory. Record cumulative settled **and reserved/uncertain**
   cost before admitting the next operation. If next conservative reservation cannot fit the
   remaining aggregate authorization, do not launch it. No parallel manual launches circumvent it.
2. Operator explicitly selects Live, sees maximum and authorizes **A** from novel notice. Observe
   provider-backed classification/extraction/analysis/review and validated evidence. A separate
   required approver reviews/approves the exact plan; inspect persistent simulator PO/inbound/message.
3. Repeat **B** for novel invoice/delivery note with actual model preprocessing/reviewer and finance
   approval; inspect persistent reconciled/hold/receipt state and evidence. Deterministic arithmetic
   is expected; it does not replace the live AI stages.
4. Repeat **C** with new editable request, live response and reviewer; complete a permitted normal
   approval/execution and inspect persistent simulator outcome. A linked branch must disclose any
   additional child authorization before spending; defer it if outside authorized smoke scope.
5. Within remaining approved scope/caps, run standalone extraction/vision, an explicitly admitted
   tiny embedding batch/hybrid query, an assistant request and a briefing. Record actual provider
   calls and transparent reuse. If these require more spend than authorized, mark them NOT RUN
   with reason and obtain separate authorization for the remaining scope; never imply they passed.
6. Select Replay explicitly while live remains available and complete one replay path with zero
   new provider calls. Safely remove/disable worker key or retire config for a new operation and
   confirm visible live unavailability, without deliberately buying a failing external request.
   Use fake-provider G14 for expensive/uncertain failure injection. This teardown is mandatory at
   completion and, per 25.3, on every stop or partial-coverage stop.

### 25.3 Evidence, stop conditions and separate quality work

For each completed operation retain run/job IDs, admitted mode/revision/hash, requested/reported
model/provider, provider request IDs, validated outputs/citations, tool history, usage, reported/
estimated costs, unresolved reservations, human decision/hash, simulator receipts and final state.
Provider wire recordings must be redacted and bounded; no key, complete private prompt or raw
unnecessary document response enters the report.

Stop on reached/uncertain aggregate allowance, unpriced route, missing privacy/reviewer, unexpected
model/provider, wrong attribution, silent replay, invalid evidence, approval breach or duplicate
effects. Do not retry by CLI/replay, silently change models or expand paid scope to rescue the demo.
Use ordinary cancellation/recovery and preserve possibly billed reservations. Every stop condition,
every partial-coverage stop and normal completion triggers the mandatory teardown below before the
run is reported.

Smoke status is **PASS** only when its agreed product operations actually used OpenRouter through
ordinary interfaces and their required operational outcomes completed within the authorized bound.
Partial coverage is PARTIAL/NOT RUN, never pass. This smoke is not `pnpm eval:live`, fixture replay,
an adapter-only script, a holdout benchmark or a measured accuracy claim. Broader empirical quality
evaluation remains separately authorized F54 work with its own budget, dataset, thresholds and human
review; it cannot stand in for the product smoke or the software gate.

### Mandatory end-or-abort teardown

Whether the smoke completes, stops on a condition above or stops with partial coverage, blank or
remove the real key from the worker environment and recreate the worker as documented in
[OPERATIONS](OPERATIONS.md#live-mode-optional-not-exercised-by-f66), or retire the live configuration.
Do not leave both a usable worker key and an active live configuration in the local stack. Then use
the ordinary UI to confirm that a new live operation is unavailable for a typed reason (for example
a missing key), record the teardown time and the observed state in the smoke evidence with the run
IDs, and keep that record with the cost evidence. A run that ended without this teardown is not
PASS or PARTIAL evidence. Leaving the key enabled beyond the authorized validity window is itself a
stop violation.
