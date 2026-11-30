# Evaluation

This document defines the F52 offline evaluation engine. It validates the evaluation harness and the
deterministic replay engines; it does **not** measure real-model quality and cannot label a replay run
as live accuracy. Live comparisons and the independent judge belong to F54 and require separate paid
authorization.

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

## Plan deviation: offline fixture executor (F52)

The plan contract for F52 asks for isolated fresh sandboxes per case and actual run, tool, evidence
and receipt data. This stage executes the deterministic scenario engines directly with a fresh
logical case sandbox id per case (not a `nexus.sandboxes` row) and derives evidence references from
the engine result hashes. It writes no business, approval, execution, evidence or receipt row, and it
does not run the registered workflow step graphs.

This is an explicit, user-visible deviation recorded in every summary as
`execution.planDeviation` with code `F52-OFFLINE-EXECUTOR`. Effect: the smoke harness validates the
deterministic rules and every scorer, but it cannot observe a regression in workflow step
orchestration, tool dispatch, persisted evidence rows or command receipts. F53/F54 must add real
workflow execution before any benchmark or live-quality claim. The deviation is also printed by the
CLI and stored with the persisted run.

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
run cannot hide a security/quality defect as an admission stop.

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
