# Costs and Model Accounting

NEXUS accounts for model work in USD micro-units (one USD = 1,000,000 micro-USD). Amounts are stored
as bigint and rendered as non-negative decimal strings on the wire. This document defines the cost
terminology introduced in F14 and used by later AI stages.

## Terminology

| Term | Meaning |
|---|---|
| `actual` | Provider-reported cost for a physical call, or the conservative tariff-derived amount when no reported cost exists. |
| `estimated` | Token-count times configured tariff. Used for pre-call reservations and settlement when the provider reports usage but no cost. |
| `reported` | Provider-supplied cost for the call. Preferred settlement basis. |
| `replay` | Actual cost zero. Recorded token usage is demo metadata only and must not be presented as spend. |
| `reserved` | Conservative upper bound held against every account in the call's hierarchy before I/O. Not yet spend. |
| `used` | Settled actual amounts charged against an account. |
| `uncertain` | A possibly spent reservation retained after a timeout or unaccounted response. It stays reserved until explicitly finalized. |
| `usage_adjustment` | A later conservative correction; it does not rewrite historical audit rows. |

The wire `Cost` object is `{ amountMicrousd, basis: 'estimated' | 'reported' | 'replay' }`.

## Default Envelope

The hard ceilings and the 20% reservation buffer are fixed safety constants in
`packages/ai/src/budgets.ts`; `config/limits.json` supplies only the operational gateway bounds.
A deployed limits revision cannot raise a ceiling or remove the buffer.

| Account owner | Hard ceiling (USD micro-units) | USD |
|---|---:|---:|
| supply workflow run | 200,000 | 0.20 |
| reconciliation / customer workflow run | 150,000 | 0.15 |
| document | 50,000 | 0.05 |
| assistant | 50,000 | 0.05 |
| briefing | 30,000 | 0.03 |
| indexing | 500,000 | 0.50 |
| evaluation | 5,000,000 | 5.00 |

The per-operation admission ceiling in `packages/contracts/src/execution.ts` is the same server-owned
value: a caller may only lower the maximum, and a configuration switch or refreshed catalog cannot
raise it. The evaluation USD 5 ceiling applies only to the separately authorized F54 evaluation
invocation; it is never a workflow or demo-launch cap.

Scenario defaults are A 0.20, B 0.15 and C 0.15 USD per run, enforced by the scenario budget account
parent at its owner stage. Operators may lower a cap; an explicit extension may restore budget only
within the hard ceiling. A child account can never admit a call that would exceed any ancestor cap.

A linked A/B child inherits the admitted mode and configuration and consumes a disclosed envelope;
it never receives a hidden extra root allowance. If the child needs a new scope, the workflow pauses
for a separately previewed child authorization. Standalone document work performed before a case
attachment keeps its own document account and spend; attaching discloses that earlier spend and
deduplicates call ids instead of rewriting ownership or charging the run twice. Indexing, assistant
and briefing requests each use their own bounded account, even in the same worker process.

Replay actual spend is always zero. Replay fixtures may record token usage for demonstration, but the
ledger labels it demo metadata and the cost basis is `replay`.

## Admission

- A call requires an existing active budget account. A missing or cross-sandbox account is `BUDGET`.
- The estimate is an input-token upper bound covering the trusted prompt, caller messages and allowed
  tool schemas, plus the effective maximum output tokens at the selected tariff, raised by the fixed
  20% buffer. Unknown pricing, a missing account or a per-call price above the configured cap refuses
  the call instead of making an unsafe budget claim.
- The reservation is atomic across the account and all ancestors. The physical attempt is persisted
  before provider I/O. Two workers cannot both pass the cap check for the same remaining budget.
- Each fallback or repair is a separate physical attempt with its own reservation and counts against
  the same run attempt/dollar caps.

## Settlement

- Success with a provider-reported cost settles at that amount.
- Success with usage but no reported cost settles from input/output tokens and the configured tariff.
- A deterministic provider failure releases the unspent reservation; any provider-reported usage is
  still charged.
- Timeout, disconnect or a provider response with neither usage nor cost leaves the full reservation
  in `uncertain`. It is visible to the operator and blocks further admission until finalized.
- Settlement is idempotent. Repeating it for an already settled call does not charge again.

## Reporting Rules

- Display replay as zero actual cost and label recorded usage as demo metadata.
- Do not present a reservation as spend; show reserved, estimated, reported and uncertain separately.
- Usage totals include retries, fallbacks, repairs, embeddings and judge calls under the same
  hierarchy. Preprocessing performed before case attachment keeps its own documented cap, and totals
  deduplicate ledger call ids rather than silently recharging ownership.
- A provider invoice can differ from a tariff estimate. The ledger enforces conservative admission,
  not an absolute guarantee against provider billing errors.
- Live evaluation or any paid call requires separate explicit authorization and a budget; ordinary
  tests and CI never make one.

## Current F14 Evidence

Replay invocations record a validated output, a zero-cost ledger row and a redacted trace. Budget
admission, concurrent reservation refusal, uncertain retention and finalization are exercised against
the real PostgreSQL schema in `tests/integration/f14-gateway.test.ts`. No paid call was made.

## F25 Reconciliation

- `config/pricing.snapshot.json` is the checked-in, dated list-price source. Prices are USD per
  million tokens; the gateway converts them to conservative per-token micro-USD by rounding a
  fractional micro-unit up (`0.10 USD/M -> 1 micro-USD/token`). This over-reserves rather than
  under-reserving; the provider-reported `usage.cost` remains the settlement source.
- The snapshot expires on `2027-05-26`. An expired or missing price rejects the route; it is never
  replaced by a guessed tariff.
- OpenRouter `usage.cost` is the router-charged USD amount. It is converted to micro-USD and settled
  as reported. A response with neither usage nor cost keeps the full reservation `uncertain`; it is
  not treated as zero and not released automatically.
- Fallback and schema-repair attempts each create their own reservation and count against the same
  two-physical-attempt invocation cap and the per-run attempt counters.
- Live quality and actual billed spend remain unverified until a separately authorized paid smoke or
  evaluation; F25 acceptance uses fake endpoints only.

## F49 Dashboard and Briefing Costs

- Dashboard counts and AI activity are read-only SQL aggregates over the active sandbox. Replay
  model calls are labelled zero actual spend; settled live micro-USD and reserved/uncertain
  micro-USD are displayed separately, never as savings.
- A briefing is an explicit operator request. The replay generator is deterministic and records
  cost basis `replay` at zero. The live worker path reserves against a `briefing` budget account
  with a hard USD 0.05 cap and the shared gateway attempt/ledger rules. The worker processor also
  enforces a bounded wall-clock deadline; a budget or timeout outcome is persisted as a failed
  briefing code, never a fabricated result.
- No ordinary dashboard refresh calls a model or a paid service; the 30-second snapshot cache and
  database fallback are ordinary reads.

## F50 Administration Reports

`GET /api/v1/admin/usage` is a read-only aggregate of `nexus.model_calls` for the active sandbox.
Settlement now records `settled_basis`, so the report can separate:

| Column | Source |
|---|---|
| Replay actual | `settled_microusd` where `mode = 'replay'`; always zero |
| Provider-reported | `settled_microusd` where `mode = 'live' AND settled_basis = 'reported'` |
| Tariff-estimated | `settled_microusd` where live and basis is `estimated` or legacy NULL |
| Open reservations | `reserved_microusd` where `state = 'reserved'`; not spend |
| Uncertain | `reserved_microusd` where `state = 'uncertain'`; retained until finalized |

Counts include retries, fallbacks, repairs, embeddings and judge calls under the same ledger.
Because each fallback/repair is its own ledger row, its calls and cost are counted once per row and
never recharged to a second owner.

Worked example from the F50 synthetic ledger (five seeded rows, no paid call):

```text
calls 5 (replay 1, live 4); states reserved 1, settled 3, failed 0, uncertain 1
replay actual        $0.000000
provider-reported    $0.000120   (one live success with reported cost)
tariff-estimated     $0.000030   (live fallback/repair attempt settled from tokens)
open reservations    $0.000050   (not spend)
uncertain retained   $0.000070   (timeout/unaccounted response)
```

The replay row records demo token metadata but contributes zero spend. A reservation is never shown
as a settled charge, and the UI does not subtract it from any cap or present it as savings.

## F50 Model and Workflow-Limit Administration

An admin can select only models present in the checked-in pricing snapshot; unknown ids and models
missing a required capability are rejected before a candidate revision is written. The candidate is
immutable and inert until the worker preflight and a ZDR-only attestation activate it. No admin
action performs a model call, so saving configuration never spends money.

Runtime limit revisions may only lower `maxActiveMs` (1,000-300,000 ms) and `maxStepAttempts` (1-3)
for newly scheduled runs. Hard ceilings, approval requirements, independent review and security
behavior are code constants and cannot be raised or disabled. A run keeps the limits and config
revision pinned at its own scheduling time.

## F54 Live Evaluation Costs

`pnpm eval:live` is the only paid evaluation entry point. It requires the explicit `--allow-paid`
flag and a requested `--max-usd`; ordinary tests, CI and browser actions never invoke it. The
requested cap is honored and can never exceed the hard USD 5 per invocation.

- One global `evaluation` budget account carries the requested cap for the whole invocation. Each
  compared configuration gets a child account, but every reservation locks the global parent too, so
  configurations cannot each spend the full cap. There is no per-model or per-config full allowance.
- Communication-draft calls, any fallback/repair attempt and the independent judge calls all reserve
  and settle through that same hierarchy. The run summary reports the settled total; the judge
  result additionally reports judge-call cost.
- A provider timeout or unaccounted response retains the full reservation as `uncertain` and blocks
  remaining headroom until finalized, exactly like other model calls. A budget stop exits with code
  `4` and is never reported as a quality result.
- Replay remains zero actual spend. A live run cannot silently fall back to replay; the summary mode
  records `live` and every call carries `mode = 'live'` in the model ledger.
- The independent judge has a versioned rubric (`evaluation-judge-v1`) and scores only communication
  helpfulness/grounding. It has no authority over authorization, arithmetic, policy or business
  outcomes. Its cost and scores are visible in the evaluation detail, and any disagreement is shown
  per case rather than folded into one composite number.
- No real paid run has been executed as part of F54 implementation. The live empirical gate is
  `NOT RUN` until a separately authorized invocation and six human reviews are recorded.
