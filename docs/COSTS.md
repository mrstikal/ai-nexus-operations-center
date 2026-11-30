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
| case / run | 200,000 | 0.20 |
| document | 50,000 | 0.05 |
| assistant | 50,000 | 0.05 |
| briefing | 30,000 | 0.03 |
| indexing | 500,000 | 0.50 |
| evaluation | 5,000,000 | 5.00 |

Scenario defaults are A 0.20, B 0.15 and C 0.15 USD per run, enforced by the scenario budget account
parent at its owner stage. Operators may lower a cap; an explicit extension may restore budget only
within the hard ceiling. A child account can never admit a call that would exceed any ancestor cap.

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
