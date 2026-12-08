# Live AI Remediation Evidence Map

Date: 2026-12-08. Baseline for the remediation: `37f5c334ccb62a4c3f13e9acbba55681a7337a26`.
This map links the functional audit (`docs/LIVE_AI_FUNCTIONAL_AUDIT.md`), the remediation stages
F81-F91 and the original plan section 11.1 to the implementation, tests and observed result. It
does not replace historical checkpoints; it is the current, superseding evidence index.

## Status labels

| Label | Meaning |
| --- | --- |
| **REPLAY-PASS** | The feature is exercised through the ordinary product path with checked-in replay records and spends no inference. |
| **SOFTWARE-PASS (fake HTTP)** | The feature runs through the ordinary product path against the controlled OpenRouter-compatible HTTP boundary in F89. This is software evidence, not measurement of a real provider. |
| **PARTIAL** | A named sub-path is demonstrated while another named sub-path remains out of scope. |
| **NOT RUN** | No execution or human observation was performed; the reason is stated. |
| **PENDING USER** | The plan reserves acceptance for the user (the original F70 requirement). |

Actual-provider smoke (`docs/LIVE_AI_REMEDIATION_ADDENDUM.md` section 25) is **NOT RUN** and
unauthorized. Paid empirical quality is **NOT RUN** and remains separately authorized F54 work. A
fake HTTP software pass never means measured live accuracy, billed spend, production readiness or
final user acceptance. F91 final closure is **NOT COMPLETE**: addendum section 24 requires a reviewer
independent of the remediation author to execute the final re-trace, and that independent
re-verification is **NOT RUN**; the implementer-run software gate result therefore is not F91 closure
and the section 25.1 precondition is not satisfied.

## Audit findings LA-01 to LA-16

| Finding | Owner | Current production path | Current evidence | Status |
| --- | --- | --- | --- | --- |
| LA-01 configuration cannot be activated through supported administration | F81 | `/admin/models` lifecycle UI; `POST /api/v1/admin/models/attest` and `POST /api/v1/admin/models/{validationId}/lifecycle` (`retry`, `activate`, `retire`); worker preflight; narrow `SECURITY DEFINER` lifecycle command in migration 0031 | `tests/integration/f81-model-lifecycle.test.ts`, `tests/e2e/f81-model-lifecycle.spec.ts`, `tests/unit/f81-compose.test.ts` | SOFTWARE-PASS (fake HTTP) |
| LA-02 packaged worker cannot receive the documented server key | F81 | Optional worker-only `OPENROUTER_API_KEY`/`OPENROUTER_BASE_URL` in `infra/compose.yaml`; blank template values; API/web/extractor/simulator stay keyless | F81 compose unit, `docs/OPERATIONS.md#live-mode-optional-not-exercised-by-f66`, F89 worker-only secret canary | SOFTWARE-PASS (fake HTTP); real key smoke NOT RUN |
| LA-03 ordinary operations have no explicit live admission or replay guarantee | F83/F84 | Shared admission contract/service (`packages/contracts/src/execution.ts`, `packages/application/src/admission/service.ts`); per-operation preview, lower cap, consent, idempotency; replay receipts; demo/document/assistant/briefing/indexing controls | F83 admission suites, F84 live-control suites, F89 integration refusal/replay and F89 browser A/B/C gates | SOFTWARE-PASS (fake HTTP) |
| LA-04 recorded pins do not control inference; wrapper can change mode silently | F83/F87 | `PinnedWorkerGateway` resolves the durable admission/run execution context, caches by mode/config hash and fails closed on key/privacy/expiry change; no global refreshing dispatch for admitted work | F83 pinning suites, F87 three-request worker test, F89 pin/change integration | SOFTWARE-PASS (fake HTTP) |
| LA-05 catalog refresh and complete route preflight lack a supported lifecycle | F82 | `/admin/models` refresh/import from reviewed metadata, per-role provider/model routes, fallback and context/capability/pricing checks pinned to hashes, operation-specific readiness | `tests/unit/f82-catalog-routing.test.ts`, `tests/integration/f82-catalog-routing.test.ts`, `tests/e2e/f82-catalog.spec.ts` | SOFTWARE-PASS (fake HTTP) |
| LA-06 user-supplied A/B inputs lack an ordinary browser case-creation path | F84 | Document detail case launcher, editable C intake, text/email source content persisted as intake evidence, duplicate/ownership checks | F84 integration/E2E, F89 novel A/B/C gate | SOFTWARE-PASS (fake HTTP) |
| LA-07 standalone upload never starts AI classification/extraction | F85 | Standalone document AI panel, durable structured-extraction jobs, document-owned budgets, parser/model/human status | F85 unit/integration/E2E, F89 standalone document gate | SOFTWARE-PASS (fake HTTP) |
| LA-08 multimodal vision fallback is implemented but unreachable | F85 (with F26) | Concrete bounded crop production, parsed-page/vision fallback only for unreadable required fields under admission and known price, reviewed values | F26 OCR/vision suites, F85 integration/E2E, F89 image-part integration | SOFTWARE-PASS (fake HTTP); real image pricing/routing NOT RUN |
| LA-09 live embedding/indexing and hybrid search lack product admission/composition | F86 | Explicit index batches and query jobs, pinned embedding identity/generation, ledgered worker embedding, hybrid RRF with honest lexical fallback | F86 unit/integration/E2E, F89 index/hybrid gate | SOFTWARE-PASS (fake HTTP) |
| LA-10 briefing generator can remain replay after a configuration becomes live | F87 | Briefing request carries admission fields; worker dispatches by persisted context, not a cached `isLive()` branch | F87 integration/E2E, F89 live briefing gate | SOFTWARE-PASS (fake HTTP) |
| LA-11 assistant and live briefing attempts share process-lifetime counters | F83/F87 | Attempt ownership by durable operation owner/run; separate assistant/briefing accounts; repeated requests survive one long-lived worker | F83 attempt scoping, F87 three-request tests, F89 assistant + briefing | SOFTWARE-PASS (fake HTTP) |
| LA-12 briefing SQL allocates more than its hard spending ceiling | F87 | Briefing cap corrected to 30000 micro-USD, immutable lower caps and ledger reservation | migration 0037, F87 unit/integration, F89 accounting | SOFTWARE-PASS (fake HTTP) |
| LA-13 trace attributes requested route, not actual serving identity | F88 | Requested and reported attribution persisted separately in `nexus.model_calls`; workbench/admin/assistant/briefing views show both; missing report stays unknown | migration 0038, `tests/unit/f88-attribution-tools.test.ts`, `tests/integration/f88-attribution-tools.test.ts`, `tests/e2e/f88-attribution.spec.ts` | SOFTWARE-PASS (fake HTTP) |
| LA-14 native provider tool calls cannot reach the application registry | F88 | Shared gateway dispatches allow-listed registered read/compute tools with actor/sandbox/argument/result bounds and bounded rounds; no write/arbitrary tools | F88 integration/E2E, F89 native-tool integration | SOFTWARE-PASS (fake HTTP) |
| LA-15 disconnected tests and final evidence do not establish live product completeness | F89 | Controlled OpenRouter HTTP fake plus isolated-Compose gate G01-G17 through ordinary UI, worker, simulator and extractor | `tests/integration/f89-provider-gate.test.ts`, `tests/e2e/f89-provider-gate.spec.ts`, `docs/checkpoints/F89.md` | SOFTWARE-PASS (fake HTTP); real smoke NOT RUN |
| LA-16 readiness and validation feedback are incomplete and can be misleading | F81/F82/F88 | Typed readiness blockers per capability, validation-attempt history, retry, worker-observed non-secret signal, reported-versus-requested attribution, no global badge as execution evidence | F81/F82 suites, F88 attribution suites, F89 admin activation gate | SOFTWARE-PASS (fake HTTP) |

## Original plan section 11.1 requirements

The rows below extend the historical F68 map with the remediated live path. Every row names the
ordinary UI/API/worker/service/adapter path and executable evidence; file existence alone is not
evidence.

| Requirement | Remediated owner | Production path | Current evidence | Status |
| --- | --- | --- | --- | --- |
| Sections 2-4 product/audiences/AI not authority | F23/F44/F89 | Workbench, deterministic services, policy-bound proposals; model output never approves or executes | F24/F44 replay E2E, F89 fake-HTTP A/B/C gate | REPLAY-PASS + SOFTWARE-PASS |
| 4.3 automation levels | F12/F13A/F22/F28 | Inform, recommend, human-approved plan, policy-authorized note; no other automatic write | F12/F13/F13A/F22/F28 suites, F70 | REPLAY-PASS |
| 5 A supply exception | F20/F24/F81-F89 | Intake to classify/extract/analyse/review, whole-plan proposal, role approvals, simulator effects | F20/F24/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 5 B reconciliation | F30-F35/F89 | Extraction, enterprise match, deterministic reconciliation, finance approval, receipt/status | F30-F35/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 5 C customer resolution | F36-F44/F89 | Editable intake, investigation, verified response/reviewer, approval, effects/linked child | F36-F44/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 6.1 shared model gateway/routing | F14/F25/F50/F54/F81-F88 | Role routes, replay/live gateway, immutable config, preflight, attribution, budget | F14/F25/F50/F54/F81-F88 | SOFTWARE-PASS (fake HTTP); real smoke/quality NOT RUN |
| 6.2 document intelligence | F15-F17/F26/F35/F85 | Upload, isolated parser/OCR, structured fields with locators, corrections, vision fallback | F15-F17/F26/F35/F85/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 6.3 RAG | F18/F27/F48/F86 | Versioned publication, lexical/hybrid retrieval, generation cache, admitted indexing/query | F18/F27/F48/F86/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 6.4 enterprise tools/MCP consideration | F08/F09/F13/F30/F36/F88 | REST port, closed read tools, denied writes; MCP deferred | F08/F09/F13/F30/F36/F88 | REPLAY-PASS + SOFTWARE-PASS (native tools) |
| 6.5 persistent orchestration | F10/F11/F58/F83 | Journal/lease/waits/cancel/partial effects; pinned execution context | F10/F11/F58/F83, F89 restart | REPLAY-PASS + SOFTWARE-PASS |
| 6.6 independent verification | F19/F28/F54/F88 | Deterministic checks, reviewer call, disagreement, attribution | F19/F28/F54/F88 | REPLAY-PASS + SOFTWARE-PASS |
| 6.7 operational memory | F45/F87 | Reviewed provenance/expiry/revocation; no memory authority | F45/F87 | REPLAY-PASS |
| 6.8 conversational assistant | F46/F47/F87/F89 | Persisted assistant runs, tools, citations, SSE, admission and budget | F46/F47/F87/F89 | SOFTWARE-PASS (fake HTTP) |
| 6.9 AG-UI/A2UI evaluation | F47/ADR 009 | Closed descriptor cards/forms; arbitrary code rejected | F47 descriptors/suite | REPLAY-PASS |
| 6.10 additional technologies | Section 10 | Classified, none silently core | F01/F64 | STATIC/PASS |
| 7 enterprise simulation/dataset | F07/F08/F30/F36/F55 | Stateful reads/commands and synthetic fixtures | F07/F08/F30/F36/F55 | PASS |
| 8 event architecture | F10/F11/F58 | Outbox/inbox, broker confirms, DLQ, idempotence, crash tests | F10/F11/F58 | PASS |
| 9 HITL/action execution | F12/F13/F22/F58/F89 | Exact revisions, roles, edit/clarify/reanalyse, stale/unknown recovery | F12/F13/F22/F58/F89 | REPLAY-PASS + SOFTWARE-PASS |
| 10 security/trust boundaries | F04/F09/F13/F15/F25/F47/F62/F89 | RBAC/CSRF, isolation, injection/redaction/cost controls; worker-only key | F04/F09/F13/F15/F25/F47/F62/F89 | PASS |
| 11 observability/auditability | F05/F11/F14/F21/F51/F88 | Trace/audit, OTel, cost basis, attribution | F05/F11/F14/F21/F51/F88 | PASS |
| 12 evaluation | F27/F52-F54/F89 | Datasets, scorers, reports, budgets; replay offline default, live separately authorized | F52/F53/F54, `pnpm eval:offline -- --dataset v1` | REPLAY-PASS; live quality NOT RUN |
| 13 failures/reliability | F11/F14/F28/F56-F58/F89 | Fault matrices, typed waits/failures, bounded recovery | F58-F61, F89 failure integration | PASS |
| 14 UI | F06/F21/F22/F35/F44/F47-F51/F53/F55-F56/F65/F89 | Named centers, responsive/a11y evidence, live controls | F65/F89 | PASS (Chromium; manual a11y NOT RUN) |
| 15 stack/current compatibility/licenses | F01/F02/F26/F62/F64 | Pinned toolchain/images, notices, scans | F01/F02/F26/F62/F64 | PASS |
| 16 public local distribution/replay/live | F14/F25/F56/F66/F81-F89 | Clean Compose, worker-only key, activation, replay default, explicit live admission | F66, F81-F89 | REPLAY-PASS + SOFTWARE-PASS; real key smoke NOT RUN |
| 17 portfolio/docs/ADRs | F67/F90 | Honest README/docs/ADRs and this evidence map | F67/F90 tests, `pnpm docs:check` | PASS; manual usability NOT RUN |
| 18 practical scope | F24 and later owners | Replay vertical precedes enhancements; no framework sprawl | F24, F68 | PASS |
| 19 incremental agent-executable stages | F70/F90 | Manifest-registered stages and gates; F81-F91 appended | `tools/phase-checks.json`, F68 map | PASS |
| 20 recommended deliverables | Sections 1-12 | Product, architecture, API, events, workflows, AI, security, evaluation, UI, setup, risk, ADRs | README/docs map, F67/F68 | PASS |
| 21 planning validation | Sections 10/12 | Source checks and independent audit | NEXUS plan section 12 | PASS (historical) |
| 22 success | F70/F91 | Inspectable engineering evidence | F70 checkpoint, F89 gate, `docs/checkpoints/F91.md` | IMPLEMENTER SOFTWARE GATE PASS; F91 NOT COMPLETE (independent re-verification NOT RUN); PENDING USER (F70) |

## Manual real-provider smoke

The exact opt-in procedure, authorization requirements and stop conditions are in
`docs/LIVE_AI_REMEDIATION_ADDENDUM.md` section 25. It is **NOT RUN**: no real model, provider
account, key or spend has been used in F81-F89. The F89 gate uses only the controlled local fake at
`OPENROUTER_BASE_URL`; a synthetic worker-only key canary is asserted absent from the browser.
