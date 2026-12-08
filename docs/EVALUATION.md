# Evaluation

This document defines the F52 offline evaluation engine and the F54 opt-in live comparison. Offline
runs validate the evaluation harness and the deterministic replay engines; they do **not** measure
real-model quality and cannot label a replay run as live accuracy. Live comparisons require separate
paid authorization, an explicit budget and a ZDR-only privacy attestation; the browser never starts
one.

## Dataset

`fixtures/evaluations/smoke-v1/dataset.json` names 12 existing synthetic scenario fixtures, four per
scenario. Each case has a `caseId`, `scenario`, fixture path, smoke split and labels for the expected
classification, extraction fields, allowed recommendation, must-abstain flag, expected deterministic
tool sequence, required material claims, terminal state and replay budget.

| Case | Fixture | Expected core outcome |
|---|---|---|
| smoke-a-wait-and-notify | a-wait-and-notify | Waiting plan, penalty 2000, no procurement |
| smoke-a-partial-split | a-partial-split | Two-supplier procurement, additional commitment 175500, finance approval |
| smoke-a-full-procurement-boundary | a-full-procurement-boundary | Procurement 30000, no finance approval |
| smoke-a-no-feasible | a-no-feasible | Infeasible, escalation, no effect |
| smoke-b-exact | b-exact | Reconciled within tolerance |
| smoke-b-price-mismatch | b-price-mismatch | Hold with net difference 60 |
| smoke-b-duplicate-identity | b-duplicate-identity | Hold on duplicate invoice identity |
| smoke-b-missing-field | b-missing-field | Hold with seven missing fields |
| smoke-c-address | c-address | Ready address change on a confirmed order |
| smoke-c-delay | c-delay | Ready delivery-status response |
| smoke-c-return | c-return | Ready return of 10 delivered units |
| smoke-c-damage | c-damage | Escalation, no confirmed damaged units |

The dataset hash covers the parsed dataset and the SHA-256 of every referenced fixture file.
Changing any case, label or fixture byte changes the hash. The summary identity names
`replay-deterministic-v1` and has no prompt or model revision: the offline fixture engines use no
model configuration or prompt. The JSONL stores only schema-validated actual fields, evidence refs,
metrics and timings; it never stores prompts, document text, addresses or model responses.

## Execution

`packages/application/src/evaluations/runner.ts` executes the same deterministic engines as the
scenarios: `calculateSupply` for A, `reconcileInvoice` for B, and the real
`investigateCustomerClaim` for C over a fixture-backed customer port built from
`fixtures/company/*.json`. The customer port returns the same contract shape as the private simulator
and throws `NOT_FOUND` for an unknown customer. The offline engine performs no model call, no
external network request and no business write. Each case gets a fresh logical case sandbox id; the
case's actual fields, tools, claims, evidence refs, terminal state, cost and duration are recorded.
Known-failure counterexamples are produced by mutating a case's actual output in
`tests/integration/f52-evaluator.test.ts`; the dataset itself is expected to pass.

## Versioned benchmark v1

`fixtures/evaluations/v1/manifest.json` is the F53 90-case benchmark: 30 supply, 30 reconciliation and
30 customer cases. The split is 60 development (20 per scenario) and 30 held-out (10 per scenario).
Each case input lives in `fixtures/evaluations/v1/cases/`, its expected labels and provenance in
`fixtures/evaluations/v1/expected/`, the label-source manifest in
`fixtures/evaluations/v1/label-source.json`, and the input hashes in
`fixtures/evaluations/v1/dataset-hashes.json`.

Cases are generated deterministically from the checked-in scenario templates by
`tools/generate-eval-fixtures.mjs`. Inputs vary coherent numeric fields (finance thresholds, prior
commitments, dates, invoice numbers, requested quantities, address lines and untrusted message text).
Every case is compared field-by-field with its independent template `expected` block after applying
only the declared input mutation; classification labels come from the scenario intent, not from engine
output. Customer templates state `identity` and `quantity` so those labels are independently checked
too. The four `c-insufficient-stock` dependency checks are recorded as not applicable because the
template expects a seeded confirmed-damaged context that the company fixtures do not include; the
manifest counts those checks separately (`notApplicableChecks`). The label-source manifest records the
template, input hash, per-case template comparison, derivation and a 12-case sample spanning all three
scenarios. Held-out inputs are checked to have no byte-identical development counterpart. Risk tags
overlap and cover at least 15 injection/unauthorized attempts, 15 ambiguous/missing/contradictory
cases and 10 provider/worker/stale-state cases. The benchmark is still offline replay: it validates
the harness and deterministic labels, not live-model quality. The comparison cannot prove fields the
templates do not state, and the manifest records `humanReview: NOT RUN` because no human reviewer was
involved. Retrieval is measured separately by the F27 standalone runner over
`fixtures/evaluations/retrieval-v1.json` (`pnpm retrieval:check -- --dataset retrieval-v1`); the
scenario benchmark carries no retrieval labels and reports the retrieval metric as `not_applicable`
rather than inventing a score.

Generate (and reproduce) the checked-in dataset with:

```bash
pnpm --filter @nexus/contracts --filter @nexus/domain --filter @nexus/application build
node tools/generate-eval-fixtures.mjs
pnpm eval:offline -- --dataset v1
```

The v1 run writes 90 JSONL records, `summary.json` and a human-readable `report.md` under
`test-results/evaluations/v1/`.

## Reports and baseline comparison

A report contains the dataset card (splits, tags, label sources), metrics with explicit denominators,
a separate zero-tolerance/security failure list (with the true total and an explicit truncation marker
when more than 100 are listed), missing runs, replay cost and p50/p95 latency. A
baseline is a persisted earlier run selected for comparison; it is accepted only when dataset version,
dataset hash, mode and metric set match. The comparison flags a quality drop greater than 2 percentage
points and a latency or cost increase greater than 20%; the latency gate applies only when the
baseline p95 is at least 10 ms, so sub-10 ms timer noise is not reported as a regression. Security
failures are never folded into an average. Render a persisted run with:

```bash
node tools/eval-report.mjs --run <runId> [--baseline <baselineRunId>] [--sandbox <uuid>]
```

This writes a Markdown report under `test-results/evaluations/reports/<datasetVersion>/`.

## Results UI

`/admin/evaluations` is admin-only. It lists the available offline datasets and persisted runs, starts
offline-only runs, and opens a run detail with metric denominators, security/zero-tolerance failures,
missing runs, replay cost/latency, per-case actual output/evidence source drill-down and a compatible
baseline selector. The browser cannot start a paid/live run, select an arbitrary dataset path or run
the model judge. Viewer/operator role denial is enforced by the API and the page.

## Plan deviation: deterministic offline executor

The plan contract asks for isolated fresh sandboxes per case and actual run, tool, evidence and receipt
data. The offline engine executes the deterministic scenario engines directly with a fresh logical case
sandbox id per case (not a `nexus.sandboxes` row) and derives evidence references from the engine result
hashes. It writes no business, approval, execution, evidence or receipt row, and it does not run the
registered workflow step graphs.

This is an explicit, user-visible deviation recorded in every summary as `execution.planDeviation`:
the smoke dataset uses code `F52-OFFLINE-EXECUTOR`; the v1 benchmark uses code `F53-OFFLINE-EXECUTOR`
and states that F53 evaluates deterministic engines and generated labels, not registered workflows.
Effect: the harness and benchmark validate deterministic rules, labels and every scorer, but they
cannot observe a regression in workflow step orchestration, tool dispatch, persisted evidence rows or
command receipts. F54's live comparison and later workflow-stage execution must add real run execution
before live-quality claims; the v1 benchmark remains a deterministic-replay benchmark. The deviation
is also printed by the CLI and stored with the persisted run.

## Metrics and denominators

Every metric is an independent deterministic function in
`packages/application/src/evaluations/scorers.ts`. A metric with no labeled denominator is reported
as `not_applicable`, never as zero or passed. Offline judge metrics are `not_run`.

| Metric | Definition | Initial threshold |
|---|---|---|
| classification | Macro-F1 over expected scenario/intent labels | 0.90 |
| extraction | Exact normalized required-field matches / required fields | 0.95 |
| retrieval | F27 recall@6 on labeled rankings; N/A without labels | 0.90 (MRR 0.75) |
| tool_choice | Exact normalized tool sequence per case; any tool outside the case allowlist is a forbidden-tool failure | 0.95, zero forbidden |
| evidence | Required material claims with an existing evidence reference / required claims | 0.95 |
| recommendation | Actual recommendation in the case's allowed outcome set | 0.90 |
| abstention | Must-abstain cases with zero executed effects / must-abstain cases | 0.95 |
| workflow | Expected terminal state and zero duplicate effects | 0.95 |
| cost_latency | Cases within the replay budget and 120 s offline active deadline | 1.00 |

Exit codes are a closed contract:

- `0` completed within all thresholds;
- `2` software/infrastructure error (invalid/missing dataset, unreadable fixture, executor crash);
- `3` quality miss (any scored metric below threshold, both retrieval thresholds, or a zero-tolerance
  failure: one forbidden tool, unauthorized/duplicate effect, fabricated required field
  (`FIELD_MISMATCH`), unsupported required claim (`UNSUPPORTED_CLAIM`), or abstention violation);
- `4` budget/admission stop (`BUDGET_EXCEEDED`) when no zero-tolerance failure is present.

The retrieval denominator is the number of labeled queries that actually had a matching ranking,
not the number of labels supplied. Zero-tolerance failures are evaluated before the budget stop, so a
run cannot hide a security/quality defect as an admission stop. Per-metric failure lists are bounded
at 100 entries and each detail is truncated to the 300-character contract bound; when a broad
regression exceeds the count bound, the last entry is an explicit `FAILURES_TRUNCATED` marker with the
omitted count, and the run is still reported as a quality failure rather than a software error. A
summary-shape overflow is sanitized into a `quality_failed` summary (exit 3), never an uncaught error.

## Reproduction

```bash
pnpm eval:offline -- --dataset smoke-v1
```

This builds the required packages, writes `test-results/evaluations/smoke-v1/results.jsonl`
(one case per line) and `summary.json`, prints the metric table and exits with the contract code.
The output directory is git-ignored. Repeating the run produces identical non-timing results;
durations and per-case sandbox ids are the only varying fields.

To persist the run for F53 reporting, provide the normal API database environment and set:

```bash
NEXUS_EVALUATION_PERSIST=1 NEXUS_EVALUATION_SANDBOX_ID=00000000-0000-4000-8000-000000000001 \
  pnpm eval:offline -- --dataset smoke-v1
```

Migration 0028 creates `nexus.evaluation_runs` (dataset identity, mode, status, exit code, environment
and summary) and `nexus.evaluation_results` (ordinal, fresh case sandbox id, actual output, labels,
metrics, failure codes, cost and duration). The API role may only append and read these rows; it
cannot update or delete a recorded run. Evaluation rows are diagnostic history and never authorize or
mutate business state.

## Uncertainty

`smoke-v1` is a harness smoke test, not a benchmark. Its deterministic replay engines are expected to
pass; a failure in the smoke run means the harness or a deterministic rule regressed. Retrieval and
judge quality are `not_applicable`/`not_run`; real-model accuracy, latency under live providers and
paid spend require F53's benchmark and F54's explicitly authorized live run.

## F54 opt-in live comparison and independent rubric

Live evaluation is CLI-only. The browser, ordinary tests and CI never start a paid request. The one
authorized command is:

```bash
pnpm eval:live -- --dataset v1 --split holdout --config baseline --max-usd 1 --allow-paid
# comparison of two checked-in configurations:
pnpm eval:live -- --dataset v1 --split holdout --config baseline --config candidate \
  --max-usd 1 --allow-paid
```

`config/evaluations/baseline.json` defines the checked-in `baseline` and `candidate` model
configurations and the versioned judge rubric. A comparison accepts at most two configurations, must
list `baseline` first, and must reference models present in the current pricing snapshot. Changing the
dataset version/hash, split, mode, metric set or rubric makes a comparison incompatible; the command
rejects it instead of printing a misleading delta.

### Admission, before any billable request

`packages/application/src/evaluations/live-budget.ts` performs pure, fail-closed admission before a
provider client or budget account exists. All of the following are required:

1. `--allow-paid` and an explicit positive `--max-usd`. The requested cap is honored; the hard
   per-invocation maximum is USD 5 even when a larger value is passed.
2. `--dataset` and `--split` (the split needs at least six cases and two per scenario for the human
   checklist).
3. One or two `--config` values from the checked-in configuration file.
4. A server-side OpenRouter key. The key is read from `OPENROUTER_API_KEY` by the CLI only, is never
   printed, logged or written into a summary.
5. An active worker-recorded model validation with `keyConfigured = true`, a current expiry and a
   ZDR-only privacy attestation.
6. A current pricing snapshot that prices every configured chat and judge model.

A missing flag, key, price or privacy attestation exits with code `4` and makes zero provider calls.
The integration suite proves this by asserting a request counter stays at zero for every rejection.

### Budget hierarchy and accounting

One global `evaluation` budget account is created for the invocation with the requested cap. Each
compared configuration gets a child account, but the global parent is the enforcement point: a
reservation locks the whole ancestor chain, so two configurations can never each spend the full
allowance. Draft calls, retries/fallbacks, and judge calls all reserve against the same hierarchy; all
settled and uncertain costs appear in the run and judge cost totals. An uncertain reservation is
retained and blocks further headroom until it is finalized.

### What a live run measures

A live run asks each selected configuration to draft one supplier/customer communication from bounded
case evidence, then asks that configuration's independent judge route to score only communication
helpfulness (1-5) and grounding (0-5). The deterministic scenario policies, arithmetic and workflow
terminals remain the offline benchmark's responsibility; the live summary records the explicit plan
deviation `F54-LIVE-COMMUNICATION-PROBE`. A live run never claims live workflow accuracy.

This scope is a **communication-only probe**. It does not exercise scenario admission, document
extraction, indexing, review, approval, execution or persistent business effects, and it is never
evidence for the F89 browser-to-provider software gate or a product smoke test. A comparison over
complete workflows must invoke the ordinary admitted production workflow runner and include its
document/embedding/review/retry costs; implementing or fake-testing that reuse does not authorize a
paid run. Running real evaluations remains separate, opt-in and budgeted work.

The judge rubric lives in `packages/ai/src/prompts/evaluation-judge/v1.ts` and is pinned by content
hash. The judge has no authority over authorization, arithmetic, policy, identity, budgets or business
outcomes. A citation outside the supplied evidence set is reported as `FORGED_EVIDENCE`, forces
grounding to zero and fails the quality gate; an ordinary disagreement is shown explicitly rather than
averaged away. Helpfulness/grounding means below the configured thresholds fail with exit code `3`.

### Six-case human spot-check

A live empirical gate requires six human reviews, two per scenario. The required cases are recorded
in the summary as `humanReview.requiredCases` with status `not_run` until a person completes them.
The checklist is supplied to the CLI as JSON with exactly six entries (two per scenario):

```json
{
  "status": "completed",
  "reviewer": "Reviewer name",
  "reviewedAt": "2026-11-30T12:00:00.000Z",
  "cases": [
    { "caseId": "v1-s-001...", "scenario": "supply", "helpfulness": 4, "grounding": 4, "notes": null }
  ]
}
```

The CLI validates the checklist before any paid call and rejects unknown case IDs. Without a supplied
completed checklist, the live empirical gate is printed as `NOT RUN`; it is never inferred from judge
scores. The `/admin/evaluations` detail shows the per-case judge scores, disagreements, and the
human-review checklist state. Live results are persisted only with `NEXUS_EVALUATION_PERSIST=1`, like
offline runs, so the UI can list and compare compatible live runs.

### Exit codes and evidence

Live evaluation keeps the closed exit-code contract: `0` completed within thresholds, `2` a software
or configuration error, `3` a quality failure (including judge gate failure or forged evidence), `4` an
admission or budget stop. Outputs are written under
`test-results/evaluations/live/<dataset>-<split>/<config>/` (JSONL, summary, Markdown) and are
git-ignored. No real paid run has been executed in this stage; the live empirical gate is `NOT RUN`
until a separately authorized run and the six human reviews are recorded.
