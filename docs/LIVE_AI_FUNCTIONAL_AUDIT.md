# NEXUS Live AI Functional Completeness Audit

Date: 2026-12-06. Audited revision: `37f5c334ccb62a4c3f13e9acbba55681a7337a26`.
Status: independent functional audit completed; remediation implemented as F81–F91 (current stage and
closure status in the [addendum](LIVE_AI_REMEDIATION_ADDENDUM.md) and
[evidence map](LIVE_AI_EVIDENCE_MAP.md)).
Companion: [staged implementation addendum](LIVE_AI_REMEDIATION_ADDENDUM.md).

## 1. Conclusion and evidence boundary

**Live AI functionality is not complete through supported product interfaces.** A real OpenRouter
adapter, output validation, durable spending ledger, scenario workers and reviewer services exist.
They do not form an administrator-to-operator Live AI journey from a fresh installation. Adding an
activation button alone would expose additional consent, pinning and runtime composition defects.

There are **16 confirmed findings: 4 Blocker, 9 Major, 3 Medium, 0 Minor**. Here, Blocker prevents
the required end-to-end live product or violates its execution-mode/consent boundary; Major breaks
a required feature or spending constraint; Medium gives incomplete controls, protocol behavior or
attribution. These are functional audit severities, not a penetration-test rating.

Three separate propositions must remain separate:

1. **Functional inference:** production services can call real configured providers with validation,
   accounting and typed errors. Substantial infrastructure exists, with gaps below.
2. **Usable product:** an authorized person can configure, activate, choose a mode, authorize a
   bounded operation and finish it through ordinary screens. This is currently incomplete.
3. **Empirical quality:** real models meet measured quality, latency and cost targets. This was
   **NOT RUN**, is separately paid/authorized work, and cannot excuse missing software in items 1–2.

This audit traced repository sources across contracts, API/web, worker composition, application
services, repositories/grants, provider clients, packaging, evaluation and tests. File references are
repository-relative `path:line` or `path:start-end` at the audited revision. Negative claims about
entry points were checked against controller methods, web callers, the OpenAPI document and
repository-wide symbol searches, not inferred from an adapter's presence.

The audit did not start the application stack, edit application/test/configuration code, mutate an
application database, activate models, contact OpenRouter, or make paid requests. Browser operation,
fresh-install execution, HTTP-provider contract suites requiring infrastructure, full suites and real
quality checks are **NOT RUN in this audit**. Historical checkpoint results below are descriptions
of existing evidence, not newly executed verification. Only the two audit/addendum documents are
new repository deliverables. Local builds and isolated probes are described in section 7.

## 2. Requirements reconciliation

| Requirement source | Required behavior and scope | Observed reconciliation |
| --- | --- | --- |
| Original brief §§6.1–6.2, `NEXUS_IMPLEMENTATION_PLAN_base.md:216-277` | Configurable role routing, real integration, structured/multimodal processing and validated extraction | Real adapter/services exist; standalone and vision composition are incomplete (LA-05, LA-07, LA-08, LA-14). Conventional parsing/OCR is explicitly appropriate. |
| Original brief §16, `NEXUS_IMPLEMENTATION_PLAN_base.md:878-894` | BYOK live workflows; visibly distinct replay; shared application workflow/authorization/execution | This is an original product requirement, not an optional quality evaluation. Public activation, admission and pinning are incomplete (LA-01–LA-04). |
| Final plan §1.2, `NEXUS_IMPLEMENTATION_PLAN_final.md:29-40`, §1.4 `:54-62` | Simulator enterprise boundary; server-side live mode and OpenRouter adapters are core | Simulated enterprise actions are intentional. Simulating every AI response is not the final product boundary. |
| ADR 010, `docs/adr/010-shared-live-replay-gateway.md:19-44` | One gateway contract, common validation/ledger/retry logic, no silent mode changes | The inner gateway follows explicit configured mode (`packages/ai/src/gateway.ts:281-288,776-789`). The refreshing worker wrapper can choose another mode/revision (LA-04). |
| Final plan §§6.1–6.2, `NEXUS_IMPLEMENTATION_PLAN_final.md:524-545` | Config revisions pinned to new runs; explicit live consent/caps for workflows, upload, indexing and briefings | Admission fields are absent from key operation contracts; worker selection is global. Several caps and standalone ownership paths are incomplete. |
| Final plan §8.1, `NEXUS_IMPLEMENTATION_PLAN_final.md:669-680` | Validated administration, mode/cost launcher, knowledge hybrid search, observable trace | Screens exist, but controls and production connections are missing. A runtime badge is not an operation mode selector. |
| F25, `NEXUS_IMPLEMENTATION_PLAN_final.md:1092-1103` | Real adapter, worker preflight, visible prerequisites; no paid test prerequisite | Adapter and lower-level fake-HTTP tests exist. No supported activation route; current UI omits detailed route results. |
| F27, `NEXUS_IMPLEMENTATION_PLAN_final.md:1118-1129` | Budgeted embeddings, versioned hybrid retrieval, distinct replay vectors, honest lexical fallback | Core algorithms exist. Index admission is absent, live embeddings disabled, API search always lexical and query embedding is fixed at startup (LA-09). Lexical fallback itself is allowed. |
| F28, `NEXUS_IMPLEMENTATION_PLAN_final.md:1131-1142` | Selective reviewer on consequential live results, shared human dispute gate | A/B/C hooks exist. They need a pinned execution context and authoritative readiness; fake service tests do not establish browser usability. |
| F50, `NEXUS_IMPLEMENTATION_PLAN_final.md:1417-1428` | Select valid immutable models without code changes; new configs affect new runs only | Candidate creation and limits UI work in isolation; model activation is missing and gateway resolution ignores recorded run pins. |
| F54, `NEXUS_IMPLEMENTATION_PLAN_final.md:1469-1480` | Opt-in CLI comparisons and independent judge; no browser paid evaluation launch required | Implemented CLI is explicitly a communication probe, not A/B/C workflow execution (`tools/eval-live.mjs:9-12`; `packages/application/src/evaluations/comparison.ts:430-459,591-595`). Useful, but cannot demonstrate ordinary Live AI workflows or serve as their smoke test. |
| F55, `NEXUS_IMPLEMENTATION_PLAN_final.md:1482-1493` | Live launcher available when prerequisites pass; real situation, honest cap and no replay downgrade | Catalog parser/types and UI permanently restrict launch to replay. Its disabled USD 5 label is not a scenario cap (LA-03). |
| F66, `NEXUS_IMPLEMENTATION_PLAN_final.md:1625-1636` | Complete clean local packaging and onboarding with server-only key | Compose worker does not receive the key. Documentation points to an admin flow that cannot activate (LA-02). |
| F68–F70, `NEXUS_IMPLEMENTATION_PLAN_final.md:1651-1688` | Missing core software blocks acceptance; distinguish implemented live software from unmeasured quality | Historical matrices overstate software completeness by citing disconnected tests. `live-unverified` must not conceal unreachable functionality (LA-15). |

The explicit F54 exclusion of browser-paid evaluation launch should be preserved. Neither a new
evaluation UI nor a framework replacement is needed to restore normal Live AI product functionality.
The brief/final plan also permit deterministic memory summaries, customer-intent intake, arithmetic,
policy decisions, enterprise reads and business execution; their lack of an extra model call is
not itself a defect.

## 3. Fresh-install configuration lifecycle

All API paths below use the ordinary same-origin application API. Mutations already shown require
session authentication, role checks and CSRF unless noted. The current supported lifecycle stops
before activation, even if a key is supplied to a manually started worker.

| Step | Existing implementation / application service | API and UI | Authorization / persisted transitions | Coverage and missing connection |
| --- | --- | --- | --- | --- |
| 1. Server key | Worker reads `OPENROUTER_API_KEY`: `apps/worker/src/model-preflight.module.ts:50-52`; `model-runtime.ts:45-48` | Server environment only; intentionally no key editor | Local server administrator; worker stores only `key_configured` | F25 constructs fake-key clients. `.env.example:1-45` omits onboarding entry; `infra/compose.yaml:241-283` omits forwarding (LA-02). Key presence is not key validity. |
| 2. Roles | `ModelConfigAdminService.queueCandidate`; `buildModelRevision`: `packages/application/src/admin/model-config.ts:152-159,302-354` | `POST /api/v1/admin/models/revisions`; `/admin/models` | Admin + CSRF + UUID header; immutable content/hash, new `candidate` | F50 UI creates candidates. Five roles share one chat model; independent selectors exist only for verify/embed. Not all requested role choices are expressible (LA-05). |
| 3. Models/providers | `availableModels`, `routeFor`: `model-config.ts:244-294` | `GET /api/v1/admin/models`; three selectors plus optional fallback | Admin; only snapshot models accepted; provider globally constrained | `config/pricing.snapshot.json:5-38` supplies three models and one provider. No supported catalog/provider refresh or per-role provider choice (LA-05). |
| 4. Capability validation | `parseModelConfig`, `validateLiveModelConfig`, `assertEndpointSupports` | Local API validation before save; asynchronous worker validation afterward | Candidate rejected for incompatible local metadata; worker owns route results | F25 uses fake catalogs. Fallback not iterated by validator; embedding capability/dimension validation incomplete at this boundary (LA-05). |
| 5. Catalog/prices | API loads checked-in snapshot once; worker fetches endpoints for selected model IDs | No refresh/import endpoint/UI/maintenance command found | API model list persists only process snapshot; revision has route prices | `apps/api/src/admin/module.ts:57-61,97`; worker `model-preflight.module.ts:95-121`. Endpoint GET is not discovery or snapshot renewal. Expired metadata requires file/restart work (LA-05). |
| 6. Privacy | `ModelConfigAdminService.attestPrivacy`; store records actor/source/time | `POST /api/v1/admin/models/attest` exists, but no attestation form/caller | Admin + CSRF, optimistic `expectedVersion`; candidate/validating/ready/rejected row updated | Controller `models-controller.ts:310-349`; UI `model-config.tsx:240-246` only displays state. F25 calls store directly. Missing UI; activation must still require attestation (LA-01). |
| 7. Preflight | Worker `ModelPreflightProcessor.processOnce` polls candidates | Candidate save initiates metadata preflight; no inference is needed | `candidate → validating → ready/rejected`; increments version; stale validating recovery | `model-preflight.module.ts:27-49,95-162`; repository `model-config-validations.ts:180-240`. Worker exists; no supported retry of identical rejected revision (LA-16). |
| 8. Present validation | API returns `routeChecks`, dates/hash/key/attestation | `GET /api/v1/admin/models`; UI displays summary, not per-route checks | Admin read only; no state change | `models-controller.ts:107-122,256-266`; `model-config.tsx:207-254`. No actionable role failures, explicit refresh/retry, or lifecycle history (LA-16). |
| 9. Activate | `ModelConfigAdminService.activate/retire`; validation store mutations | **No activation/retirement endpoint or UI** | Internal worker role can `ready → active → retired`; API cannot update lifecycle columns | Service `model-config.ts:121-149`; SQL/store `model-config-validations.ts:262-299`; grants `0019_model_config_validation.sql:46-70`. F25 directly activates store (LA-01). |
| 10. Availability | `RuntimeCapabilitiesService.get`; separate worker selector | `GET /api/v1/admin/runtime-capabilities` (viewer); badge and admin status | Reads active validation, else newest; returns one global mode/reason | Repository `model-config-validations.ts:371-378`; service `runtime-capabilities.ts:104-147`. Does not check validation mode, operation-specific readiness, actual worker key health or all feature gates (LA-16). |
| 11. Live admission | Inner gateway reserves ledger budget, validates outputs; scenario review hooks exist | Ordinary intake `POST /api/v1/cases`; launcher `POST /api/v1/demo/scenarios/:scenarioId/launch` | Operator + CSRF; case/outbox/inbox/run followed by worker-selected global mode | `ingress/service.ts:77-132`; contracts `ingress.ts:50-58`; `scenarios.module.ts:95-150`. No operation-level mode/config/cap/paid consent. A valid internal activation is insufficient (LA-03, LA-04). |

Activation is not safely fixed by invoking the current store method from the API: the database role
cannot perform its UPDATE, the store refuses activation while another active row exists, and the
documented atomic replacement behavior does not exist. Reuse the current lifecycle with a narrowly
authorized worker command or guarded database transition, not broad API table-write permission.

## 4. Product feature and runtime path inventory

“Latent live” means actual production code can reach the provider after internal configuration;
it does **not** mean a supported complete live journey exists. No feature below is accepted as
browser-to-provider live-complete in the audited revision.

| Feature | Actual public-to-runtime path | Live/replay status, budgets and consequence |
| --- | --- | --- |
| Scenario A | Demo launch → ordinary upload/intake (`demo/launcher.ts:189-202`) → outbox/inbox → workflow journal → `validate_source` classification/extraction (`scenarios/supply/steps.ts:448-497`) → `compose_recommendation` (`:1164-1185`) → selective reviewer (`:1756-1789`) → existing proposal/HITL/executor | Latent real classify/extract/analyse/verify; shared gateway wired in `apps/worker/src/scenarios.module.ts:106-150`. Run account USD 0.20 (`db/repositories/supply-workflow.ts:433-457`). Launcher advertises replay regardless of worker mode. New user document has API intake but no A/B creation UI. |
| Scenario B | Same upload/intake with `scenario=reconciliation` → `validate_extract` (`scenarios/reconciliation/steps.ts:361-420`) → exact enterprise matching and deterministic reconciliation → `ReconciliationReviewService` → finance proposal/HITL/executor | Latent live classify/extract/verify, USD 0.15. Deterministic reconciliation is intentional. Reviewer skips when callback says replay (`verification/reconciliation-review.ts:49-84`), depending on the refreshing gateway's cached global state. No live-selectable launcher. |
| Scenario C | Editable request form → case intake + human input → `classify_request` → enterprise investigation → `compose_response` → `verify_response` → proposal/approval/executor; linked A/B use shared case machinery | Editable user-supplied claim exists (`apps/web/src/features/customer/request-intake.tsx:473-489`). `classify_request` validates operator intent without AI (`customer/steps.ts:313-360`); write call `:816-855`, reviewer `:925-934` are latent live. USD 0.15 via shared store. Mode/consent and linked child attribution/authorization are absent. |
| Manual operational case creation | Public `POST /api/v1/cases` accepts document/text/email identity; defaults scenario to supply (`ingress/service.ts:103-117`) | API allows non-fixture document references. A/B browser creation/attachment flow is missing; a text/email identity alone is not document content. C has an editable UI. No fixture is necessary in the latent live inference implementation itself. |
| Document classification | `DocumentExtractionService.extract` calls `classifyDocument` then extraction (`documents/extract.ts:80-97`) | Real adapter reachable from A/B only after global live selection. No independently admitted document classification command. |
| Structured extraction | Upload → deterministic parser/OCR job; A/B later call `DocumentExtractionService` | Standalone upload never composes AI structured extraction. UI says it happens in background (`documents/upload.tsx:65-68`). Existing extraction reuse in A/B is legitimate but provenance/spend/mode reuse must be explicit. |
| Multimodal / vision | Parser/OCR handles images/scans. `VisionFallbackService.run` can build image-data request (`documents/vision-fallback.ts:123-155`) | No production construction/call of the service or concrete production crop provider found; `config/features.json:5` disables live vision. Adapter image support is not usable fallback (LA-08). |
| Knowledge embedding/indexing | Knowledge ingest/publish → polling `KnowledgeIndexingProcessor` → ledgered embedder → `OpenRouterEmbeddingsClient` → new vector generation | Latent real HTTP embeddings; disabled flag (`config/features.json:6`). Once enabled internally, worker autonomously allocates USD 0.50 and processes published chunks (`knowledge-indexing.module.ts:43-150`). No per-batch UI/API consent/job/cap. |
| Hybrid retrieval | API search → `HybridKnowledgeRetriever` with null embedder; scenarios construct embedder once at startup (`scenarios.module.ts:123-129`) | API knowledge search permanently lexical (`apps/api/src/knowledge/module.ts:67-79`). Worker can be hybrid only after prerequisites exist at composition time. Honest lexical fallback is implemented and allowed (`knowledge/hybrid-retriever.ts:162-199`). |
| Independent verification | A `IndependentReviewService`, B `ReconciliationReviewService`, C `CustomerReviewService` use role verify in the same worker gateway | Hook/schema/disagreement handling exists. Reviewer failures block affected actions; role routing is separate. This does not prove a distinct commercial model is mandatory, nor that an absent public admission boundary is harmless. |
| Conversational assistant | Panel → `/api/v1/assistant/runs` → API service persists run → worker tools → gateway write → citation validation → persisted SSE | Latent live response generation, USD 0.05. Panel sends no mode/cap/consent (`assistant/panel.tsx:247-260`); API chooses global readiness (`apps/api/src/assistant/module.ts:39-50`); request mode, if supplied via API, must match global runtime (`assistant/service.ts:196-204`). Worker does not bind gateway mode to persisted mode (`:343-395`). |
| Operational briefings | Dashboard request → persisted briefing → worker `AutoBriefingGenerator` → replay generator or live write gateway | Latent live only when worker starts live. Replay initialization never triggers refreshing gateway (LA-10). Request schema forbids mode/cap fields (`apps/api/src/dashboard/controller.ts:91-107`). SQL cap is USD 0.05, violating USD 0.03 ceiling (LA-12). |
| Operational memory | Closed case → deterministic candidate text → human edit/review → published historical projection; assistant reads approved memory | Candidate construction is explicitly deterministic (`memory/candidate.ts:50-78`), consistent with final plan §6.5. No missing AI-summary call is inferred. AI-dependent uses inherit assistant and embedding/retrieval gaps. Lifecycle remains valuable in both modes. |
| Live evaluation/model comparison | Opt-in `tools/eval-live.mjs` → admission/global ledger → live communication drafts and independent judge; admin reads reports | Actual inference implementation exists, with no paid run performed here. `comparison.ts:436-459` defaults scenario results to `createFixtureExecutor`, then calls provider for draft/judge. Clearly labeled narrow probe, not ordinary workflow execution. Browser paid evaluation launch is deliberately excluded by F54. |

The worker definitions reuse existing business validation, approval, action execution, durable
events and receipts. No separate live business implementation is needed. The inner gateway's
live-error path does not intentionally invoke replay; the confirmed mode-switch problem is in
worker configuration selection above it. Likewise lexical retrieval fallback is not replay AI.

### Test boundary inventory

| Existing evidence | What it bypasses / cannot establish |
| --- | --- |
| `tests/integration/f25-openrouter-contract.test.ts:762-804` | Direct repository creation, manufactured ready result and activation; not public preflight/activation. Fake HTTP elsewhere in this suite is useful protocol evidence. |
| `tests/integration/f17-extraction.test.ts:399-411` | Calls extraction service with `FakeGateway` and a synthetic budget ID; cannot prove standalone upload queues admitted AI work. |
| `tests/integration/f26-ocr.test.ts:650-656,697-698` | Constructs vision service with supplied gateway/crop provider; does not establish a production crop implementation or worker caller. |
| `tests/integration/f27-hybrid.test.ts:346-418,533-541` | Supplied embedding jobs/stores and direct fake HTTP client exercise generation/protocol behavior, not browser indexing admission or API hybrid composition. |
| `tests/integration/f28-verification.test.ts:86-129,585-636` | Injects recommendation mode/live metadata and gateway verdicts; does not exercise admin activation, real provider transport or product live admission. |
| `tests/e2e/f50-admin.spec.ts:90-114,134-214,451-507` | SQL-seeded model validation and usage; browser activates workflow-limit revision, while model selection only reaches candidate. |
| `tests/integration/f49-dashboard.test.ts:300-358` | Supplied store/account/generator can prove error handling without composing the production SQL cap or cached-mode selector. |
| `tests/integration/f54-live-eval-admission.test.ts:190-210,633-651` | Injected gateway replaces more than the external HTTP boundary; valuable admission/report tests, not product browser-to-provider evidence. |
| `tests/integration/f60-ai-failures.test.ts:120-169,921-925` | Direct inner gateway/live configuration checks; no refreshing worker wrapper, public activation or operator mode selection. |
| `tests/e2e/f70-final-acceptance.spec.ts:3-22` | Explicit replay helper setup; cannot prove reachable live product. |

No test-only feature-flag helper establishing production Live UI completeness was found. Changing a
flag or injecting mode in a lower-level test would still not prove the missing application entry
point. These tests should remain, with their boundaries labeled, alongside the required full-path
HTTP fake-provider suite.

## 5. Numbered confirmed findings

### LA-01 — Blocker: configuration cannot be activated through supported administration

- **Original requirement:** brief §16; final §§6.1/8.1, F25/F50 require usable configurable live
  software, immutable active revisions and no code/database edits.
- **Actual status / evidence:** internal `activate` and `retire` exist at
  `packages/application/src/admin/model-config.ts:121-149`. The complete model controller exposes
  reads, create and attest only (`apps/api/src/admin/models-controller.ts:171-350`). The web form
  saves a candidate (`apps/web/src/features/admin/model-config.tsx:126-140,339-410`); attestation is
  display-only (`:240-246`). API grants exclude lifecycle UPDATE
  (`packages/db/migrations/0019_model_config_validation.sql:46-70`). Store activation rejects a
  second active configuration instead of replacing it (`model-config-validations.ts:262-299`).
- **Missing / consequence:** no admin activation, retirement, atomic replacement or attestation
  form. A fresh administrator cannot finish setup. Calling the service with API credentials would
  fail, and manually retiring first introduces an activation gap.
- **Coverage / limits:** F25 calls `markValidating`, `completeValidation`, `attestPrivacy`, then
  `store.activate` directly (`tests/integration/f25-openrouter-contract.test.ts:762-804`). F50 E2E
  creates a model candidate, then activates **workflow limits**, not models
  (`tests/e2e/f50-admin.spec.ts:451-507`). Its activation-oriented title is insufficient evidence.
- **Remediation:** supported guarded lifecycle commands/UI, immutable hash/version binding, atomic
  replacement, audit actor/result and safe DB authority boundary. Do not grant general API UPDATE.
- **Affected phases / acceptance:** F25/F50/F66; proposed F81–F82. Browser create → preflight →
  attest → activate, denied operator/viewer/CSRF, stale/expired/rejected activation, concurrent
  replacement, rollback and old-run pin retention must pass.

### LA-02 — Blocker: packaged worker cannot receive the documented server key

- **Original requirement:** brief §16; final §1.2/F66 clean BYOK local setup.
- **Actual status / evidence:** `infra/compose.yaml:241-283` enumerates worker environment/volumes
  without `OPENROUTER_API_KEY` or a secret mount. `.env.example:1-45` has no OpenRouter setup entry.
  Preflight checks the worker environment (`apps/worker/src/model-preflight.module.ts:50-52,74-92`).
  `docs/OPERATIONS.md:448-452` tells users to set a key and use admin configuration.
- **Missing / consequence:** putting the key in host `.env` does not forward it into the worker;
  the ordinary packaged setup remains keyless. A custom Compose override is undocumented work.
- **Coverage / limits:** F66 clean-start tests are replay-only
  (`tests/integration/f66-clean-start.test.ts:180-208`); they cannot detect missing worker key wiring.
- **Remediation:** optional worker-only environment/secret wiring, secure template/runbook,
  recreated-worker behavior and redacted readiness. Keep the key absent from API/web/parser/simulator.
- **Affected phases / acceptance:** F25/F66; F81/F89/F91. Fresh no-key replay and fake-key live
  packaging tests must exercise the actual app profile; assert secret absence in other services,
  browser assets, logs and evidence. No real key is required for software tests.

### LA-03 — Blocker: ordinary operations have no explicit live admission or replay guarantee

- **Original requirement:** final §6.2 `:537-545`, §8.1/F55; operator mode selection, disclosed
  maximum, explicit consent and ordinary shared workflow execution.
- **Actual status / evidence:** strict case request has title/summary/source/scenario only
  (`packages/contracts/src/ingress.ts:50-58`); intake persists those fields
  (`packages/application/src/ingress/service.ts:110-132`). Worker chooses live globally
  (`apps/worker/src/model-runtime.ts:99-135`). Catalog rejects non-replay manifest/scenarios
  (`demo/catalog.ts:368-369,405-406`); web says replay is the only mode
  (`apps/web/src/features/demo/catalog.tsx:308`). Demo launch feeds ordinary intake without mode
  (`demo/launcher.ts:189-202`). Assistant omits mode/cost consent; briefing rejects operator fields.
- **Missing / consequence:** activation could cause an operation presented as replay to use a live
  gateway and incur spend. Users cannot choose replay after live activation, lower a run cap, or
  authorize a particular live operation. This is latent until activation is made reachable, but the
  missing fields and global runtime selection are confirmed code defects.
- **Coverage / limits:** launcher E2Es test replay; F50 tests candidates; F54 paid flags protect only
  its CLI. No production browser-to-provider test covers operator consent. Catalog's disabled USD 5
  maximum (`demo/catalog.ts:273-276`) is not A/B/C's USD 0.20/0.15/0.15 ceiling.
- **Remediation:** one shared operation admission contract/service with explicit mode, selected
  immutable config identity, caller-lowered cap and specific consent bound to input/idempotency.
  Recheck before queueing and provider I/O; propagate to preprocessing and linked work. Preserve
  replay even while live is available. Replace static live catalog status with actual prerequisites.
- **Affected phases / acceptance:** F14/F20/F23/F25/F34/F42/F46/F49/F50/F55; F83–F87/F89.
  In a live-ready installation, explicit replay makes zero provider calls; live without consent or
  admission makes zero calls; authorized live reaches provider under the displayed cap.

### LA-04 — Blocker: recorded run pins do not control inference; wrapper can change mode silently

- **Original requirement:** ADR 010 `:36-38`; final §§6.1–6.2/F50: immutable execution identity,
  new configuration only for new runs and no live-to-replay fallback.
- **Actual status / evidence:** scheduler stores `modelRevision`
  (`packages/db/src/repositories/workflows.ts:575-593`), but request/context do not carry or resolve
  it (`packages/contracts/src/models.ts:107-127`; workflow context `definitions.ts:32-42`). Shared
  `RefreshingWorkerGateway` refreshes current global config every five seconds and swaps by revision
  (`apps/worker/src/model-runtime.ts:193-238`); definition pin is a getter on its current cached
  selection (`scenarios.module.ts:181-189`). Selector falls back to default replay for expired,
  missing-key or DB-error state (`model-runtime.ts:105-147`). Inner gateway uses that config's mode
  (`packages/ai/src/gateway.ts:281`). Assistant emits persisted `run.mode` regardless of actual result
  (`assistant/service.ts:343-395`).
- **Missing / consequence:** a queued/resumed run can use another model or mode than its recorded
  pin; a live execution can later hit replay lookup or replay outputs. Conversely replay work can
  acquire live inference. A replay miss fails rather than fabricating success, but does not restore
  the violated mode boundary. Source probes P4/P5 reproduce selector behavior, not a full workflow.
- **Coverage / limits:** F50 pin tests concern persisted rows/limit revisions; no test of this wrapper
  was found (`rg` across tests). Inner gateway no-downgrade tests do not exercise global selection.
- **Remediation:** resolve the admitted immutable config by operation/run pin, not current active
  row; retain config/price/prompt identity through waits/restarts. Revalidate key/privacy/revocation
  safety without selecting replay. Missing pinned prerequisites produce a typed live-unavailable
  outcome. Cached readiness must never change execution identity.
- **Affected phases / acceptance:** F11/F14/F25/F28/F50/F60; F83/F84/F87/F89. Activate R2 while R1
  is queued/waiting, revoke/remove key/expire validation/restart workers/lose DB, and assert all R1
  calls retain R1+mode or block visibly; never replay or bill R2.

### LA-05 — Major: model/catalog refresh and complete route preflight lack a supported lifecycle

- **Original requirement:** brief §6.1 configurable models without code changes; final §6.1/F25/F50
  model/provider allowlists, complete capability/price validation before activation.
- **Actual status / evidence:** API snapshots pricing at startup
  (`apps/api/src/admin/module.ts:57-61,97`). Admin role builder shares one model across five roles
  and globally selects one provider (`application/src/admin/model-config.ts:263-315`). Worker fetches
  only selected models' endpoint catalogs (`model-preflight.module.ts:105-121`). No metadata
  refresh/import command, endpoint or UI was found. Validation iterates primary roles only
  (`ai/src/openrouter/validation.ts:72-118`); capability checks do not check embedding support or
  1,536 dimensions (`capabilities.ts:115-148`). Default fallback choices require a single model with
  every role's capabilities (`model-config.ts:326-337`; web `model-config.tsx:116-124`).
- **Missing / consequence:** users cannot renew expired tariffs, discover/choose another suitable
  provider/model or assign different classify/extract/analyse/write models through supported
  interfaces. Downloading fallback metadata does not validate it. An apparently ready revision can
  include an unvalidated fallback/embedding route. Current external model availability and tariffs
  were not contacted; their validity is an investigation item, not an asserted outage.
- **Coverage / limits:** F25 fake catalog/snapshot tests and F50 local rejection tests cover pieces,
  not refresh → revision → worker validation → activation. Embedding HTTP tests enforce response
  dimensions later, after admission, rather than proving configuration preflight completeness.
- **Remediation:** reviewed, non-inference metadata refresh/import with immutable dated provenance;
  role/provider selection from validated catalogs, complete primary/fallback/embedding checks,
  explicit unavailable capabilities. Preserve configured fallbacks; do not enable implicit provider
  fallback or silently remove roles. Reuse existing snapshot/parser types with scoped extensions.
- **Affected phases / acceptance:** F25/F27/F50; F82/F88/F89. Fake catalogs cover stale/missing prices,
  context, JSON/tool/image support, embedding dimensions, fallback incompatibility, no paid probe,
  revision conflicts and operation-specific readiness.

### LA-06 — Major: user-supplied A/B inputs lack an ordinary browser case-creation path

- **Original requirement:** brief A/B and final §1.3, document center/launcher UI; the audit target
  explicitly requires user input with no replay record.
- **Actual status / evidence:** upload form stores a file (`documents/upload.tsx:43-54`). Public
  intake accepts `source.documentId`/scenario (`contracts/src/ingress.ts:18-58`). The only general
  web `POST /api/v1/cases` caller found is customer intake
  (`features/customer/request-intake.tsx:473-489`); A/B launcher always reads manifest bytes
  (`application/src/demo/launcher.ts:169-202`). Supply source requires an attached document
  (`scenarios/supply/steps.ts:454-461`). Document detail only resumes an existing waiting run
  (`features/documents/document-detail.tsx:325-350`).
- **Missing / consequence:** operator can upload a novel invoice/notice but cannot create its A/B
  case from the UI; source identity alone cannot supply absent text. Supported API intake is useful
  but does not satisfy ordinary browser use. C's editable intake is already reusable.
- **Coverage / limits:** lower scenario tests seed document/extraction/claim artifacts; browser
  launch tests select fixtures. They do not prove an unrecorded upload reaches real inference.
- **Remediation:** upload/document-to-case creation for A/B, meaningful source/title/scenario fields,
  exact attachment checks and shared admission; keep C's existing editable form. Reuse normal intake,
  journal and workbench rather than add another scenario engine.
- **Affected phases / acceptance:** F10/F20/F21/F34/F35/F42/F44/F55; F84/F89. Browser creates A/B/C
  from new synthetic inputs, no replay fixtures; provider receives their distinguishing content,
  outputs validate, human approval and persistent simulator outcomes follow.

### LA-07 — Major: standalone upload never starts AI classification/structured extraction

- **Original requirement:** brief §6.2; final §§6.2–6.3, F17/F35, standalone document USD 0.05 cap.
- **Actual status / evidence:** document worker constructs `DocumentProcessingService` and HTTP
  parser only (`apps/worker/src/document.module.ts:45-57`); processing invokes parser/OCR
  (`documents/processing.ts:237-281`). Only scenario composition constructs
  `DocumentExtractionService` (`apps/worker/src/scenarios.module.ts:147-150`), whose real classify
  and extract calls are at `application/src/documents/extract.ts:80-105`. Upload success promises
  background structured extraction (`web/src/features/documents/upload.tsx:65-68`). Controllers
  expose uploads/reads and correction, no structured-extraction start command.
- **Missing / consequence:** standalone document stays without structured fields while the UI
  suggests waiting; no explicit model mode, admitted job or standalone document account is connected.
- **Coverage / limits:** F17 directly invokes extraction services; A/B workflows prove case-owned
  extraction only. This does not establish standalone queueing or cost ownership.
- **Remediation:** admitted document classification/extraction worker job using existing service;
  visible deterministic parsing vs AI progress; dedicated capped standalone owner or child of the
  admitting case run. Show reused artifact provenance and earlier spend separately without duplicate
  calls/ledger totals.
- **Affected phases / acceptance:** F15–F17/F20/F34/F35; F85/F89. Novel standalone upload generates
  classification and validated fields via fake HTTP, costs ≤ USD 0.05; no paid request without consent,
  case-owned work respects parent cap, and attach/reuse does not recharge.

### LA-08 — Major: multimodal vision fallback is implemented but unreachable

- **Original requirement:** final document pipeline `:551`, F26, role vision, bounded crops and
  cost-safe fallback from unreadable OCR.
- **Actual status / evidence:** full service requires a `VisionCropProvider`
  (`application/src/documents/vision-fallback.ts:23-29,72-78`), builds bounded image-data calls
  (`:88-155`) and validates responses. Production sources contain no construction or call of this
  service; actual document composition is parser-only plus text-based scenario extraction.
  `config/features.json:5` disables live vision.
- **Missing / consequence:** images/scans can use Tesseract, but unreadable fields cannot reach
  configured multimodal models through product workflows. A false flag is not the only missing part.
- **Coverage / limits:** F26 tests construct fake gateway/crop providers; no product document-to-crop
  HTTP/provider path is covered.
- **Remediation:** concrete bounded crop access through existing isolated extractor boundary;
  service composition in admitted document processing, inherited consent/budget, field provenance,
  strict image limits, meaningful disabled/unknown-price/human-review states.
- **Affected phases / acceptance:** F25/F26/F35/F63; F85/F89. Real product upload with poor OCR
  invokes fake provider with actual bounded crop bytes, validates source fields, respects cap,
  handles unsupported vision and never substitutes replay. Good digital text needs no vision call.

### LA-09 — Major: live embedding/indexing and hybrid search lack product admission/composition

- **Original requirement:** final §§6.2/6.4, F27/F48, explicit indexing choice and USD 0.50 batch cap;
  embedding failure may visibly fall back to lexical retrieval.
- **Actual status / evidence:** embeddings disabled (`config/features.json:6`). Poller gates on
  global flag/config, then automatically obtains budget and processes all published chunks
  (`worker/src/knowledge-indexing.module.ts:43-70,89-150`). No index-start/rebuild mutation in
  `apps/api/src/knowledge/controller.ts`; UI deliberately read-only
  (`web/src/features/knowledge/index-status.tsx:22-25`). API uses a null embedder permanently
  (`api/src/knowledge/module.ts:67-79`). Scenario query embedder is initialized once
  (`worker/src/scenarios.module.ts:123-129`; `knowledge-embedding.ts:175-205`).
- **Missing / consequence:** no authorized batch, disclosed cap or user-selected live search.
  Enabling a flag internally could trigger autonomous spend; later activation does not refresh
  an initially null query embedder. A valid index alone cannot make browser search hybrid.
- **Coverage / limits:** F27 checks vectors/generations, fake HTTP and retrieval using supplied
  embedders/stores. No browser → admission → worker indexing/query-embedding → HTTP contract exists.
- **Remediation:** durable admitted index/rebuild/query jobs on existing worker boundary; never put
  the key in API. Refresh composition by admitted pinned model identity, retain dimension/generation
  checks, scope indexing accounts per admitted batch. Derive search/index mode from actual runtime.
- **Affected phases / acceptance:** F27/F45/F48; F86/F89. UI-admitted rebuild, novel synonym query,
  provider embedding calls, real vectors/RRF, revoke/model-change rebuild, budget failure with honest
  lexical label; flag/key alone makes zero calls. Approved memory projection participates normally.

### LA-10 — Major: briefing generator can remain replay after a configuration becomes live

- **Original requirement:** final F49/§6.2 source-backed briefings with explicit live mode and cap.
- **Actual status / evidence:** `AutoBriefingGenerator.generate` branches on `gateway.isLive()`
  (`apps/worker/src/dashboard.module.ts:101-113`). `isLive` only returns cached state
  (`model-runtime.ts:257-259`); refresh is triggered by invoke/stream, not a timer (`:193-250`).
  Replay branch invokes `ReplayBriefingGenerator` directly, never that gateway. Runtime constructs
  its own instance from startup selection (`dashboard.module.ts:140-165`).
- **Missing / consequence:** a worker started in replay can keep generating deterministic briefings
  after later live activation; other gateways refreshing do not refresh this one. Global readiness
  can therefore disagree with processing. Restarting is an undocumented workaround, not a fix.
- **Coverage / limits:** F49 tests generator/validator service behavior, not replay-start → admin
  activation → product briefing. Existing replay UI coverage cannot detect this.
- **Remediation:** select pinned generator from admitted briefing mode/config; preserve deterministic
  replay generation with its truthful label. Remove global cached mode as dispatch authority.
- **Affected phases / acceptance:** F49/F50/F66; F87/F89. Start worker with no active live config,
  activate through UI, request explicit live briefing without restart and assert HTTP invocation;
  request replay afterward and assert zero provider calls.

### LA-11 — Major: assistant and live briefing attempts share process-lifetime counters

- **Original requirement:** brief §6.1 and F14/F46/F49 bounded **per-operation** retries/attempts.
- **Actual status / evidence:** assistant creates one shared refreshing gateway with two attempts
  (`worker/src/assistant.module.ts:50-62`); request has `workflowRunId:null`
  (`application/src/assistant/service.ts:112-121`). Briefing does the same
  (`dashboard.module.ts:48-57,147-159`). `RunModelCaps` uses one empty-key bucket for all null runs
  (`packages/ai/src/budgets.ts:306-340`). P3 reproduces exhaustion on the third unscoped attempt.
- **Missing / consequence:** after two physical attempts, subsequent independent requests can fail
  `TOOL_LIMIT` for the worker lifetime even when each has a new budget. Replay assistant calls also
  consume attempts. This is not a legitimate exhaustion of each user's own request cap.
- **Coverage / limits:** current lower-level bounded attempt tests do not run three independent
  product assistant requests through a long-lived gateway. Recreating test services hides the issue.
- **Remediation:** durable attempt scope by admitted operation/owner ID, with each request sharing
  its own retry budget across gateway refreshes and workers. A new gateway per attempt would reset
  bounds and is not sufficient. Preserve reservation/uncertain-cost behavior.
- **Affected phases / acceptance:** F14/F46/F49/F60; F83/F87/F89. At least three successive assistant
  and briefing requests plus retries/concurrent workers: independent success, per-operation limit
  failure, no cap reset by refresh/restart and no provider call after bound exhaustion.

### LA-12 — Major: briefing SQL allocates more than its hard spending ceiling

- **Original requirement:** final §6.2 `:537`, briefing hard ceiling USD 0.03.
- **Actual status / evidence:** shared hard ceiling is `30000` micro-USD
  (`packages/ai/src/budgets.ts:28-37`); briefing repository inserts `50000` directly
  (`packages/db/src/repositories/dashboard.ts:650-663`) rather than using validated ledger account
  creation (`model-calls.ts:210-218`). P2 confirms both definitions. Ledger reserves against stored
  accounts; the stricter constant does not repair the oversized SQL account.
- **Missing / consequence:** a live briefing can be admitted above its specified hard ceiling.
  Actual overcharging is not claimed; no live call was made.
- **Coverage / limits:** F49 tests budget error handling, not agreement between direct SQL account
  creation and the hard ceiling. Current UI does not disclose/select this cap.
- **Remediation:** centralize bounded account creation, validate all direct SQL owner caps, safely
  handle existing reservations/used amounts without erasing charges, and show admitted cap.
- **Affected phases / acceptance:** F14/F49/F50; F83/F87/F89. With fake provider, every reservation
  stays under USD 0.03 or lower operator cap, concurrent attempts cannot exceed it, and over-cap or
  uncertain legacy accounts cannot obtain additional unapproved allowance.

### LA-13 — Medium: trace attributes requested route, not actual serving identity

- **Original requirement:** brief observability and final §§6.1/7.2/F50: inspect configured versus
  actually used model/provider, usage and cost basis.
- **Actual status / evidence:** response DTO has output/usage/cost/request ID only
  (`packages/ai/src/gateway.ts:42-48`). OpenRouter client ignores response model/provider
  (`openrouter/client.ts:362-370`). Gateway returns and traces `attemptRoute.provider/model`
  (`gateway.ts:648-657,768-774,1000-1020`); route provider is `openrouter`, not the upstream provider.
  Configured upstream constraint is sent separately (`client.ts:150-159`).
- **Missing / consequence:** ledger/UI can show requested OpenRouter model and cost, but cannot
  substantiate the actual serving endpoint/model identity; “configured versus used” can compare
  configuration against itself. This is not evidence that OpenRouter misrouted a request.
- **Coverage / limits:** synthetic F50 usage rows include provider values; they do not prove actual
  response identity survives the client/gateway/ledger path.
- **Remediation:** preserve requested route, routing constraint, returned serving model/provider
  when supplied, provider request ID, revision and price snapshot. Label absent reported identity
  unknown; enforce unexpected identity according to the validated allowlist.
- **Affected phases / acceptance:** F14/F25/F27/F50/F51; F88/F89. Fake provider returns distinct
  requested/served IDs and usage; inspect persisted ledger and ordinary run/usage UI, including
  missing/mismatched identity, fallback, estimates and uncertain attempts.

### LA-14 — Medium: native provider tool calls cannot reach the application registry

- **Original requirement:** brief §6.1; final §6.1 `:531`: parsed/validated provider tools dispatched
  through the registry under bounded rounds, without an SDK automatic runner.
- **Actual status / evidence:** OpenRouter client checks returned names, then unconditionally raises
  `TOOL_LIMIT` even for allowed tools (`packages/ai/src/openrouter/client.ts:346-359`). Current A/B/C
  inference requests and assistant final-generation requests specify no model tools; enterprise and
  assistant tools are deterministically called by application services.
- **Missing / consequence:** generic live tool-calling support is incomplete even though capability
  metadata exists. Current deterministic tool orchestration remains valid and is not fixture AI;
  a future/current admitted caller requesting native tools cannot obtain the documented loop.
- **Coverage / limits:** rejection/loop-limit tests prove refusal, not successful registered dispatch
  through a production caller. No finding of unauthorized tool execution is made.
- **Remediation:** reuse existing read/compute registry for the bounded provider tool protocol where
  exposed by the gateway contract; serialize trusted tool schemas, validate arguments/permissions,
  cap rounds/results/attempts and return results to the same pinned model. No browser/SQL/shell/
  privileged business-write tools. Keep existing scenario tool sequencing where it is sufficient.
- **Affected phases / acceptance:** F09/F14/F25/F46; F88/F89. Production gateway with fake HTTP tool
  responses dispatches one allowed tool, rejects unknown/foreign/write attempts, enforces two-round
  limit and accounts every physical request without replacing the registry with a mock.

### LA-15 — Major: disconnected tests and final evidence do not establish live product completeness

- **Original requirement:** F68–F70 must detect missing core behavior, not just missing files;
  automated software contracts must not require paid inference.
- **Actual status / evidence:** F25 directly manufactures ready state and activates via repository
  (`tests/integration/f25-openrouter-contract.test.ts:762-804`). F50 E2E seeds configuration and
  synthetic usage via superuser (`tests/e2e/f50-admin.spec.ts:90-114,134-214`), then only creates a
  model candidate (`:451-461`). F28 injects `FakeGateway` and live recommendation metadata
  (`tests/integration/f28-verification.test.ts:86-129,585-636`). F27 constructs embedding services
  directly; F54 injects a fake gateway and forbids HTTP in one test (`f54-live-eval-admission.test.ts:633-651`).
  F70 starts replay helpers (`tests/e2e/f70-final-acceptance.spec.ts:3-22`). Checkpoint F70 marks
  gateway/distribution software PASS (`docs/checkpoints/F70.md:74,93,186-190`).
- **Missing / consequence:** no test traverses fresh admin creation/preflight/activation and explicit
  live operation through the actual UI/API/worker/HTTP adapter. Passing isolated tests can conceal
  every missing connection above. This audit's 27 passing reviewer tests illustrate that distinction.
- **Coverage / limits:** retain these useful lower-level tests. No evidence of a test-only feature
  flag toggle establishing a complete UI path was found; do not invent such coverage. Direct service
  tests and fixture artifact seeding must be labeled by their actual boundary.
- **Remediation:** controlled HTTP fake replacing only the external provider, fresh installation,
  all feature/mode gates, non-fixture inputs and ordinary approvals/execution; revise requirement
  traceability and final labels. F54's narrow CLI and paid quality NOT RUN remain separate.
- **Affected phases / acceptance:** F24/F25/F27/F28/F35/F44/F50/F54/F55/F66/F68–F70;
  F89–F91. Every mandatory gate in the addendum must pass without direct activation SQL, injected
  production modes, service replacement or preapproved business proposals.

### LA-16 — Medium: readiness and validation feedback are incomplete and can be misleading

- **Original requirement:** F25/F50 visible readiness and actionable prerequisites, immutable
  configurations with a usable validation lifecycle.
- **Actual status / evidence:** readiness ignores record mode and operation-specific features
  (`application/src/admin/runtime-capabilities.ts:68-77,104-147`); P1 returns live-ready for an active
  replay record with reviewer flag false. Key health is a persisted historical boolean. UI receives
  `routeChecks` but displays only summary (`admin/models-controller.ts:107-122`; web
  `model-config.tsx:207-254`). Candidate save deduplicates identical identity while poller accepts
  candidate/stale-validating only (`db/repositories/model-config-validations.ts:128-150,180-190`).
- **Missing / consequence:** badge does not prove the requested operation can run; rejected config
  cannot be retried in place after fixing a key/transient catalog outage, and route-specific errors
  are hidden. Reviewer flag false is not itself proof of a reviewer bypass: hooks remain composed;
  the defect is inconsistent readiness/feature semantics.
- **Coverage / limits:** F25 capability tests supply synthetic summaries
  (`tests/integration/f25-openrouter-contract.test.ts:697-758`), not worker/API divergence or full
  lifecycle recovery. The source probe is an isolated reproduction, not an external outage test.
- **Remediation:** operation-specific read capabilities and typed blocker list, worker health/key
  availability without exposing key, validation attempt history/retry with version control, visible
  per-route diagnostics and current active/candidate separation. Refresh at relevant UI transitions.
- **Affected phases / acceptance:** F25/F27/F28/F50; F81/F82/F89. Active replay never reports live;
  missing/expired/rejected/keyless/disabled capabilities have precise reasons; retry after a fake
  transient failure succeeds without creating a misleading activation or spending on inference.

## 6. Unverified questions and legitimate limits

These are not additional confirmed defects and do not soften the confirmed findings:

- **Real catalog/privacy compatibility:** configured model IDs, prices, Azure endpoint availability,
  embedding endpoint metadata shape and actual account ZDR permissions need read-only current
  provider metadata checks during setup and a separately authorized smoke. No external availability
  or correct-price claim was made from the dated snapshot alone.
- **Preflight concurrency:** attestation increments the same row version while validation is in
  progress; completing a stale version can fail (`model-config-validations.ts:223-257`). A targeted
  concurrent test should determine recovery behavior before lifecycle repair is accepted.
- **Linked C→A/B spending:** child runs currently get separate root accounts from the shared store.
  There is no operation-level consent envelope today. The remediation must define whether displayed
  C maximum includes children or requires a separate explicit authorization; do not silently promise
  USD 0.15 aggregate and allocate more. Existing shared-child ownership rules must be preserved.
- **Deterministic reuse:** existing extraction revisions and source-backed deterministic briefing/
  memory generation are legitimate when accurately labeled. A live scenario need not repeat a
  previously validated extraction, but must show artifact identity, origin mode and earlier cost,
  and must perform actual inference for the live AI stages it promises.
- **AI quality/latency/billed spend:** all remain NOT RUN. The communication comparison CLI is
  narrower than scenario-quality measurement and cannot certify A/B/C quality. Broader empirical
  evaluation scope should be reconciled separately, without delaying software completeness.

## 7. Verification actually performed

Initial and final source inspection used `git status --short`, `git rev-parse HEAD`, `rg --files`,
targeted `rg -n` searches, and `nl -ba … | sed -n …` against the cited source paths. Initial tracked
worktree was clean. Default shell Node was v22.22.2, so checks used installed Node v26.13.1.

| Command/check | Result and precise scope |
| --- | --- |
| `PATH="/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH" pnpm --filter @nexus/contracts --filter @nexus/domain --filter @nexus/observability --filter @nexus/application --filter @nexus/db --filter @nexus/ai build` | PASS, exit 0; six dependency packages compiled. No application deployment or inference. |
| `PATH="/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH" env -u OPENROUTER_API_KEY pnpm exec vitest run --project integration tests/integration/f28-verification.test.ts` | PASS, 1 file / 27 tests, exit 0; reviewer/disagreement lower-level tests only. |
| `PATH="/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH" node /tmp/nexus-live-audit/probe.mjs` | PASS, five isolated defect probes, zero HTTP requests. P1 readiness mismatch; P2 briefing SQL cap mismatch; P3 null-owner counter exhaustion; P4 DB-error replay selection; P5 wrapper revision refresh ignoring run pin. |
| `PATH="/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH" pnpm docs:check` | PASS, 74 existing stages and OpenAPI drift check; validates documentation consistency, not live functionality. |
| `PATH="/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH" node tools/check-format.mjs` | PASS, 1127 files; new report/addendum follow repository formatting. |
| `python3 /tmp/nexus-live-audit/check-references.py` | PASS, 74 explicit source-reference bounds, local Markdown links/fences, 16 findings and 11 ordered remediation stages. Abbreviated context-relative references were reviewed manually. |
| Browser-to-provider Live AI / clean-start runtime / full phase gates / real OpenRouter smoke / empirical quality | **NOT RUN**; missing production path, out-of-scope full runtime verification, or separate paid authorization required. |

The temporary probe transpiles the cited current TypeScript entry points with the installed
TypeScript compiler and uses freshly built package dependencies, synthetic stores and a throwing
`fetch` guard. P5 intentionally submits an invalid gateway request: it proves configuration refresh
occurs before request validation and without a run-pin read, not successful provider invocation.
The temporary script is a local audit artifact, not committed test coverage or a durable acceptance
command; source references and the addendum define permanent regression tests. No real secret was
read or written into either deliverable. No memory files or historical acceptance records were edited.

## 8. Disposition

The proposed repairs restore original live product scope. Preserve the existing shared business
engine, deterministic checks, independent review, human approval, simulator receipts, audit and
recovery. Implement only after explicit user authorization. The addendum separates a reproducible
no-paid software gate, an explicitly authorized real-product smoke, and paid empirical evaluation.
