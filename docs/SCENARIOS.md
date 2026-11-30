# NEXUS Scenarios

Status: F19 specifies scenario A's deterministic supply formulas, inputs and outputs. The
workflow composition, API and UI remain F20-F24. F31-F44 own B and C.

## Scenario A: supply exception

A supplier notice or document names a delayed purchase order and a revised delivery. The case
must decide whether unreserved stock, other confirmed inbound, an approved alternative purchase
and a customer communication can cover the affected customer deadlines, or whether the case must
escalate. The calculation is deterministic and produces hashed evidence; an AI recommendation is
only an interpretation of that evidence.

### Inputs

`SupplyCalculationRequest` is a bounded snapshot built by trusted workflow code from authoritative
enterprise reads, validated document fields and the reviewed policy bundle:

- `purchaseOrder`: the matched PO with each line's ordered/received/unreceived quantity, unit
  price, currency EUR and confirmed arrival.
- `inventory`: per product, on-hand quantity, active reservations and confirmed inbound lines with
  their purchase order and arrival time. The matched delayed PO's inbound is excluded from
  coverage.
- `demand`: per affected sales order, product, quantity, promised delivery, exposed value,
  contractual daily penalty and cap (nullable), and the authoritative delay tolerance
  (nullable = no delay allowed).
- `offers`: per product, approved supplier agreements with supplier status, agreement status,
  current validity, unit price, capacity, latest arrival and optional explicit expedite charge.
- `supplierNotice`: the extracted revised arrival and quantity; either may be null. A date-only
  extracted arrival (`YYYY-MM-DD`) is interpreted as the start of that UTC day before the
  calculation contract receives its ISO timestamp.
- `asOf`, `policyRevision`, `policyContentHash`, `financeThresholdMinor` and
  `priorAdditionalCommittedMinor`.

### Outputs

`calculateSupply` returns a deterministic `SupplyCalculationResult` with:

- `availableForAllocation = max(0, on_hand - active_reservations)` per product, using on-hand
  only; confirmed inbound never increases it.
- `coverageByDeadline` per product and affected deadline: unreserved stock plus other confirmed
  inbound arriving by that deadline. It is planning coverage, never REST availability.
- `allocations`: stock allocated in (promised delivery, order ID) order; early stock is never
  counted twice. Each allocation records requested, allocated and shortage quantities.
- `shortages`: aggregated per product and affected deadline, with the affected order IDs.
- `optionSets`: one set per deadline with cumulative shortage. Offers are eligible only when the
  supplier is active, the agreement is approved and currently valid, currency is EUR, capacity is
  positive and the latest arrival is not after the deadline. A plan uses one or two suppliers;
  capacity is allocated cheapest-first per product with arrival then agreement ID as tie-breaks.
  Options are ranked by additional commitment, then latest arrival, then supplier ID. The search
  is bounded: at most 20 candidate suppliers are retained (the cheapest supplier per product and
  any supplier able to cover a whole product requirement are always kept before price-ranked
  filling), at most 100 options are retained per deadline, at most 1,000 rejected combinations
  and 1,000 rejected offers are recorded, and an option never exceeds 100 line items. Truncation
  is reported as `SUPPLIER_LIMIT`, `OPTION_LIMIT_REACHED`, `OFFER_LIMIT_REACHED` or
  `ITEM_LIMIT_REACHED`. Candidate retention always keeps the cheapest supplier per product and a
  partner able to cover that product requirement with it, so a feasible two-supplier combination
  is not lost to price truncation. Rejected offers and infeasible supplier combinations carry
  typed reasons. Waiting reasons are capped at 20 entries with a final `REASON_LIMIT_REACHED`
  marker.
- `waitingOption`: feasible only when the revised arrival is present, every short product is
  covered by `revisedProductQuantities` (a single-product notice may use `revisedQuantity`
  instead), and the authoritative contract tolerance allows the arrival for every order that
  actually depends on the delayed purchase order (orders fully covered by stock are not affected).
  With several short products and no per-product quantities the wait is not feasible
  (`MISSING_REVISED_PRODUCT_QUANTITIES`). Otherwise the reasons are listed.
- `impact`: the described option ID, original PO outstanding commitment (comparison only, never
  subtracted), like-for-like unit-price differences, exposed sales value, contractual penalty
  `min(cap, late whole calendar days * daily amount)`, cumulative additional commitment, and the
  strict `>` EUR 500 finance-threshold decision for the canonical complete-plan option. Missing
  penalty terms or a missing planned arrival make the penalty null and list the missing fields
  (up to two entries per demand line, bounded at 200).
- `missingFields`, `noProcurementRequired`, `infeasible`, `inputHash` and `resultHash`.
  `infeasible` is true when any affected deadline has no feasible procurement option, unless the
  wait option is feasible for every short product; both a later deadline with no feasible option
  and an earlier deadline with no feasible option therefore escalate. The best option and impact
  come from the complete latest cumulative-deadline set. A demanded product without an inventory
  row is reported as `inventory.<productId>` with zero coverage instead of failing the
  calculation.

Identical snapshots always produce the same `inputHash` and `resultHash`. The calculation tool
`domain.calculate_supply_options` is a compute tool: it never reads the model as fact and never
writes business state.

### Branches

| Branch | Deterministic outcome |
|---|---|
| Full on-hand coverage | No procurement; impact has zero additional commitment and on-time penalties |
| Partial stock | Shortage after stock and confirmed inbound; a smaller alternative procurement option |
| Alternative purchase | One or two eligible suppliers, ranked by commitment/arrival/supplier ID |
| Wait and notify | Feasible only with a complete revised notice inside the contractual tolerance; penalty stays visible |
| No feasible option | No eligible offer, insufficient capacity or disallowed delay; `infeasible` with reasons, escalation |
| Ambiguous PO / missing fields | `missingFields` names the exact field; no invented value |
| Stale snapshot | A changed input hash invalidates prior calculation evidence and verification |

### Deterministic verification

`packages/application/src/verification/` builds one `calculation` evidence record per result and
verifies a structured recommendation before it can become an executable proposal:

- every material claim cites existing evidence;
- calculated claims cite a `calculation` record whose `inputHash` and `resultHash` match the
  current result, so a stale or unrelated calculation cannot support a new claim;
- the claim value is recomputed exactly from the result (option commitment, arrival, rank, shortage
  quantity, wait feasibility, finance decision); an invented amount is rejected even when its
  citation ID exists;
- a selected option must exist and be feasible; an infeasible calculation cannot select an option
  and must escalate;
- a procurement-required case must select an option unless waiting is feasible, and the selection
  must include an option from the complete latest-deadline set so no affected deadline is left
  unaddressed;
- the finance decision is recomputed from the option commitments the recommendation actually
  selects, not from the canonical best option in the impact record.

Verification is pure and uses no model call. F20 calls it in `supply-v1` before proposing an
action DAG; F28 adds the independent reviewer after it, never replacing these checks and never
allowing a reviewer or human to overrule a deterministic failure.

### supply-v1 workflow (F20)

The supply workflow composes only existing services: the case's extracted source fields (with
human input overrides), exact enterprise reads, the F19 calculation and verifier, F18 lexical
policy retrieval and the shared replay/live gateway. Steps are `validate_source` ->
`match_enterprise` -> `read_enterprise` -> `calculate` -> `retrieve_policy` ->
`compose_recommendation` -> `verify` -> `independent_review` -> `propose` -> (`approval` wait) ->
`execute` -> `summarize`. `independent_review` skips routine replay recommendations and invokes the
`verify` role once for a live consequential, contradictory or uncertain analysis; a disputed,
insufficient or unavailable review is a human-input wait with the typed reason, and only an
interpretive acknowledgement or a correction/reanalysis can release it. A proposal cannot be
created while that review is blocking. Missing or ambiguous identity/fields produce a registered
human-input wait recorded
as `human_input` evidence and resumed through `POST /api/v1/cases/{caseId}/input`. An infeasible
or policy-unavailable result fails the run and escalates without a business write. A feasible
wait-and-notify outcome produces an approval-gated notification without a purchase order. A
procurement proposal contains one purchase order per selected supplier plus a dependent customer
message; approval uses the existing F12/F13 decision path and the F13A executor performs the real
simulator commands. Every artifact (enterprise entity evidence, snapshot, calculation,
recommendation, proposal) is durable evidence with its input/result hash; the workflow never
treats model text as a source fact.

If an external change invalidates the pending proposal, the existing invalidation path moves the
run to a human-input wait. Resuming it reruns the enterprise reads, calculation, policy retrieval,
recommendation and deterministic verification, then creates a new whole-plan proposal that needs
its own approval; the expired plan is never executed. The checked-in replay record
`fixtures/replay/v1/supply/analysis-recommendation.json` matches the `analyse` request of the
seeded F20 scenario, including the schema/prompt/config identity, and the integration test loads it
through the real shared gateway (not a scenario-specific fake).

### supply-v1 backend walkthrough (F20)

After a supply-notice document has been extracted and attached to a case, the worker owns the
entire run; no browser request stays open. With the API and worker running:

1. Create the case from the document source:
   `POST /api/v1/cases` with `Idempotency-Key: <uuid>`, `X-CSRF-Token: <session token>` and
   `{"title":"Supplier delay PO-2026-1001","summary":null,"source":{"type":"document","documentId":"<document-id>"}}`.
2. Watch the run with `GET /api/v1/runs/{runId}/events` (SSE, `Last-Event-ID` resume) or
   `GET /api/v1/runs/{runId}`. A missing or ambiguous identity shows `waiting_input`; supply the
   registered fields with
   `POST /api/v1/cases/{caseId}/input` and
   `{"fields":[{"field":"purchase_order_number","value":"PO-2026-1001"}],"reason":"Matched the scanned notice"}`.
3. The proposal appears under `GET /api/v1/cases/{caseId}/proposals`. Approve the exact revision
   and plan hash through `POST /api/v1/proposals/{proposalId}/approve` with
   `{"actionRevisionId":"<revision-id>","planHash":"<plan-hash>","reason":"Checked the option and impact"}`.
   A procurement plan above the cumulative EUR 500 threshold also requires the finance role; the
   same user cannot fill both slots. Rejection moves the run to a human-input wait and never calls
   the simulator.
4. The executor dispatches the approved items sequentially. `GET /api/v1/runs/{runId}` and the
   audit/evidence APIs show the real purchase order/message receipts. A failed predecessor leaves
   the dependent message unsent and the case escalated; no duplicate key or compensating command
   is invented.

Placeholders `<...>` and session tokens are redacted here; never put real cookies, tokens or keys
in logs or evidence. `pnpm test:integration F20` exercises the same path with the real PostgreSQL,
simulator, HTTP input API and replay gateway, and records the trace IDs in its failure output.

### Fixtures

`fixtures/scenarios/a-*.json` each carry the full request and the explicit expected option set and
impact: `a-partial-split`, `a-wait-and-notify`, `a-no-feasible`, `a-full-on-hand`,
`a-full-procurement-boundary`, `a-multi-deadline-infeasible` and `a-multi-product-wait`. Unit and integration tests compute every fixture, assert the exact
hashes are stable, persist calculation evidence in an isolated PostgreSQL sandbox and prove that
invented or stale citations are rejected.

## Scenario B - deterministic three-way reconciliation (F33)

F33 is a pure subsystem (`packages/domain/src/reconciliation/*`); it is not an AI decision and it
never posts a receipt or changes an invoice. The caller supplies the extracted invoice fields, the
authoritative purchase order with its cumulative received quantities, the prior non-void invoiced
quantities and the existing non-void invoice identities/document hashes. Missing values stay
`null`; they are never defaulted to zero.

### Identity and duplicates

- Supplier + normalized invoice number + currency is the duplicate identity key. The normalized
  form trims, applies Unicode NFKC and case-folds while preserving punctuation; the duplicate
  identity key additionally removes non-alphanumerics to match the simulator's stored key.
- Identical document SHA-256 bytes flag a second duplicate regardless of the typed number.
- Product/PO-line matching is exact by product ID, or by exact SKU only when that SKU identifies
  exactly one PO line. A price guess, name or fuzzy match is never accepted.

### Comparisons and tolerances

For every invoice line matched to a purchase-order line:

1. Line arithmetic must hold exactly: `net = quantity * unitPrice`,
   `gross = net + tax`, and the tax must equal the half-up tax of the net at the invoice tax rate.
2. Price tolerance is conjunctive: `|observedUnitPrice - poUnitPrice| <= 0.01 EUR` **and**
   `|observedInvoiceNet - expectedInvoiceNet| <= 1.00 EUR`. Either failure is a hold.
3. Tax rounding may differ by at most one cent per line.
4. Cumulative invoiced quantity (`prior + candidate`) may not exceed the ordered quantity
   (`B-QTY-001`) and may not exceed the received quantity (`B-QTY-002`, missing receipt).
5. Header net/tax/gross must equal the exact sums of the extracted lines.
6. The invoice supplier must own the purchase order, the purchase-order reference must match, the
   currency must be EUR, and required identity/money/line fields must be present.

### Rule IDs and required resolutions

| Rule ID | Condition | Resolution |
| --- | --- | --- |
| `B-IDENT-001` | Duplicate supplier + normalized number + currency | Resolve duplicate |
| `B-IDENT-002` | Identical document bytes | Resolve duplicate |
| `B-DATA-001` | Any required field missing | Provide missing data |
| `B-ARITH-001` | Line net/gross arithmetic inconsistent | Correct invoice |
| `B-ARITH-002` | Header totals differ from line totals | Correct invoice |
| `B-CURR-001` | Currency is not EUR | Correct invoice |
| `B-SUP-001` | Invoice supplier differs from the PO supplier | Hold |
| `B-PO-001` | Missing/mismatched purchase order | Hold |
| `B-PO-002` | Missing or ambiguous exact PO line | Hold |
| `B-QTY-001` | Cumulative invoiced quantity exceeds ordered | Hold |
| `B-QTY-002` | Cumulative invoiced quantity exceeds received | Register receipt |
| `B-PRICE-001` | Unit price differs by more than one cent | Hold |
| `B-NET-001` | Absolute invoice net difference exceeds EUR 1.00 | Hold |
| `B-TAX-001` | Line tax difference exceeds one cent | Hold |

A report is `reconciled` only when no blocking discrepancy exists; otherwise it is `hold`. The
report carries the original/normalized number, per-line expected/observed/difference amounts,
ordered/received/prior/candidate/total quantities, sorted discrepancies with source fields and
required resolution, and the unresolved missing-field list. `reportHash` is the canonical JSON
SHA-256 of the report and `inputHash` of the snapshot; the persisted home is one immutable
`evidence` row with `kind='reconciliation_report'` (no competing report table). A hold report is
still persisted evidence; it never becomes a clean reconciliation through a model opinion.

`fixtures/scenarios/b-*.json` contain the full snapshot and exact expected report/hashes for exact,
tolerance-boundary, price/tax/arithmetic/net mismatch, cumulative partial, over-invoice, missing
receipt, missing field, duplicate identity/document, wrong currency, ambiguous line, missing PO and
missing PO line. `pnpm test:integration F33` proves the evidence creation path and the compute tool;
`pnpm test:unit`/`pnpm verify:phase F33` compare every fixture report exactly.

### reconciliation-v1 workflow (F34)

`reconciliation-v1` composes the shared components in this order:

1. `validate_extract` loads the case document/extraction revision. A missing document, pending
   extraction, a review-required extraction or any missing required field is a human-input wait
   with the exact field list; a human correction/reanalysis supplies the values and resumes.
2. `match_enterprise` resolves the exact purchase order reference through the simulator read port,
   checks the supplier identity against the order, and calls `enterprise.get_invoice_context` with
   the supplier, invoice number, PO ID and document hash. An unknown/unregistered invoice is a
   human-input wait (no AP subsystem creates it). The invoice snapshot is saved as enterprise
   evidence with its exact invoice version.
3. `reconcile` re-reads the context, builds the F33 snapshot (stored invoice lines, PO lines,
   prior invoiced quantities/totals, identity and document-hash matches), runs the pure
   reconciliation and persists one `reconciliation_report` evidence row with the snapshot, report,
   `inputHash` and `reportHash`.
4. `retrieve_policy` binds the current policy revision/content hash and any retrieved policy
   evidence; missing policy evidence is allowed but never replaces the deterministic result.
5. `verify` reloads the persisted report, recomputes it from the stored snapshot and refuses a
   changed hash. A missing-receipt result is a human-input wait and the `reconcile` step is rerun
   after the goods receipt so it re-reads receipt versions (a delivery-note comparison itself never
   posts a receipt). An optional independent-review hook may return `supported`, `disputed`,
   `insufficient` or `unavailable`; anything except `supported` is a human-input wait and no
   proposal is created. Failed financial checks cannot be overruled by AI.
6. `compose_report` writes a bounded draft artifact (recommended `mark_reconciled` or
   `hold_invoice`, report hash, policy evidence IDs, discrepancy count, missing fields).
7. `propose` creates one immutable finance proposal: `enterprise.mark_invoice_reconciled` for a
   clean report, or `enterprise.hold_invoice` with a reason mapped from the first blocking rule
   (duplicate, price/net, tax, quantity, missing receipt, other) for a discrepancy. The bounded
   report snapshot is the F32 payload; the report ID/hash are evidence references, not authority.
   Duplicate/mismatch reports never create or re-post an invoice. The run waits for the complete
   finance approval; rejection/expiry is a permanent workflow failure and nothing is executed.
8. `execute` lets the shared F13A/F13B executor process the approved revision and surfaces
   `unknown`/failed execution as unresolved without re-proposing the item; `summarize` records the
   execution outcome and report hash.

The shipped `northstar-v1` bundle enables the goods-receipt and invoice-disposition kinds for this
workflow; all of them require `approver_finance` and none is automatic. Replay B is fully
deterministic: the only model-capable hook is the optional reviewer, and its absence does not
change the reconciliation or the finance gate.

## B browser walkthrough (F35)

The offline launcher publishes `b-invoice-reconciliation` for PO-2026-1004 and INV-2026-3002. The
fixture deliberately omits the invoice number. A reviewer:

1. Launches the B scenario (operator). The created case selects `reconciliation-v1`; `supply-v1` is
   not started because the case-created event carries `scenario: reconciliation`.
2. Opens `/documents/:id`, inspects the stored page text and the exact source span of each extracted
   field, and corrects the invoice number with a required reason and the current revision in
   `If-Match`. The correction appends revision 2 and invalidates any open proposal that cited the
   old evidence.
3. Resumes the waiting run. `validate_extract` re-reads the latest revision, the deterministic
   report is rebuilt and one finance-only `mark_invoice_reconciled` proposal is created.
4. Opens the case Reconciliation tab to inspect the report totals, discrepancy rules and evidence,
   then approves as `approver_finance` in the approval center. The simulator persists the invoice
   disposition and a command receipt; no money moves.
5. A scan entry (`b-scan-invoice-reconciliation`) is shown with honest OCR/replay labels and is not
   launchable without the pinned Tesseract extractor image and its registered fixture invoice.

The F35 E2E also covers duplicate bytes, a 409 stale correction, a 403 viewer correction, a hostile
filename/content fixture (inert rendering) and mobile-width keyboard source navigation.

## C return authorization (F37)

`enterprise.create_return_authorization` records a bounded eligible RMA and never a refund, credit or
stock movement. The application proposes it only from the F36 customer context (exact customer,
delivered order, terms and current versions). The simulator independently recomputes eligibility:

1. The customer must be active and the order delivered with a delivery date.
2. The sandbox business date must be at most `min(30, customer terms return window)` calendar days
   after the delivery date. Day 30 is eligible; day 31, a missing delivery date and a non-positive
   terms window are rejected (`CONFLICT`).
3. Each requested line must belong to the order (unknown/duplicate lines are `VALIDATION_FAILED`) and
   the requested quantity must not exceed the delivered quantity minus quantities already authorized
   by earlier RMAs (`CONFLICT`). Two concurrent requests are serialized by the command transaction,
   so the second sees the first RMA and cannot overauthorize.
4. A stale sales-order/customer version or a customer identifier that does not match the order is
   rejected (`STALE_STATE`/`CONFLICT`). The whole payload is bound by the canonical item hash, and an
   ops-approved plan (`approver_ops`) is required before the executor sends it.

A success inserts one `authorized` RMA with its line reasons and emits an
`enterprise.order.changed.v1` outbox row whose aggregate is the RMA. The existing customer context
then lists the prior RMAs. Nothing is deleted, paid or returned to inventory; a failed command
rolls back the RMA, receipt and outbox together.

## C damaged-item replacement (F38)

`enterprise.create_replacement_shipment` records one eligible replacement in `allocated` state and
reserves stock; it never marks the shipment delivered, sends anything, changes money or returns the
damaged item to inventory. The application proposes it only from the F36 customer context and the
ops approval gate. The simulator independently recomputes eligibility:

1. The customer must be active and the order delivered with a delivery date; the sandbox business
   date must be at most `min(30, customer terms replacement window)` calendar days after delivery.
2. Confirmed damage is the sum of authorized return-authorization lines with reason `damaged` for
   the order line. The replacement quantity must not exceed the confirmed damaged quantity (capped
   by the delivered line quantity) minus quantities already covered by allocated replacement
   shipments, so a return and prior replacements cannot overlap into a double claim.
3. Available stock is `on-hand minus active reservations`; the requested products' inventory rows
   are locked while the command runs (commands are already serialized per sandbox) and a shortage is
   a typed `CONFLICT` that writes nothing. Unknown/duplicate lines and a delivery/address reference
   other than the delivered order are rejected before any write.
4. Two concurrent replacements are serialized by the command transaction: one may reserve, the
   second sees the prior replacement/reservation and is rejected rather than overselling.
5. The payload is bound by the canonical item hash and the sales-order base version. Same-key replay
   returns the stored receipt unchanged and creates no second shipment or reservation.

A success creates the replacement shipment/lines, one active reservation per line linked to the
shipment, and an `enterprise.order.changed.v1` outbox row; the customer context lists the replacement
history. Cancellation is not part of this command: a later cancellation must not silently release a
committed reservation.

## C billing discrepancy and credit-note draft (F39)

A billing request references the persisted B reconciliation report/current invoice. The finance-owned
`enterprise.create_credit_note_draft` records only a bounded draft; it never issues a credit, refunds,
pays or changes a ledger or invoice status. The application supplies the invoice, report ID/hash,
reason and draft amount from verified evidence. The simulator independently recomputes the maximum
verified net discrepancy from its own invoice and purchase-order records
(`max(0, invoice net - Σ(quantity × PO unit price))`), rejects a missing/ambiguous PO line product, and
subtracts prior drafts on the same invoice. The requested amount must be positive and at most the
remaining discrepancy. An over-amount, a forged report hash paired with wrong money, a wrong supplier
identity, a stale invoice/supplier version or an unknown invoice is rejected before any draft; a
same-key replay returns the stored receipt without a second draft. The stored row is always
`status='draft'`; downstream UI must label it as a draft, and no payment/paid status is reachable.

## C pre-dispatch address correction (F40)

`enterprise.change_delivery_address` applies one bounded structured address to an exact matched
customer order before dispatch. The application proposes it only from the F36 customer context and
the ops approval gate; the whole new address is bound by the approved item hash. The simulator
requires a confirmed order with no shipped/delivered timestamp and no active inventory reservation
(unallocated), cross-checks any customer base version, and stores exactly one immutable address row.
It never edits quantities, prices, customer/payment data or a shipped order. The closed contract
rejects HTML/control characters and oversized fields (`VALIDATION_FAILED`); the outbox row names only
the changed field and never contains the raw address. A second distinct address command for the same
order is `CONFLICT`; same-key replay returns the stored receipt without a second row.

## C identity, eligibility and linked investigation (F41)

F41 composes the existing customer context and pure predicates into an investigation result. Identity
uses exact references only: a customer reference resolves the authoritative context, and a supplied
order reference must match the context's exact order. A missing order reference with several candidate
orders is `needs_input` with the candidate IDs and an `orderReference` field; an unknown customer is
`unknown`; conflicting references are `ambiguous`. No name/fuzzy/model match establishes identity.
The matrix of supported intents and outcomes:

| Intent | Source facts | Allowed resolution / outcome |
| --- | --- | --- |
| `delivery_status` / `late_delivery` | current order/delivery, promised date, exact contractual penalty fields | status response; late whole calendar days × daily penalty capped by the contractual cap, or null when terms are missing |
| `return` | delivered order, terms window, delivered minus prior authorized returns | one return authorization for the remaining/requested quantity; non-delivered/ineligible escalates |
| `damaged_item` | confirmed damaged quantity (authorized RMA lines with reason damaged), prior replacements, available stock | one replacement for `min(requested, damaged remaining)`; insufficient stock escalates and proposes an A dependency; no confirmed damage escalates |
| `billing_discrepancy` | linked B report/current invoice evidence | one credit-note draft for the verified discrepancy; a missing B link is `dependency_required` with the proposed B intake |
| `address_change` | confirmed/unallocated/unshipped order, terms permission, complete structured address | one pre-dispatch address change; missing address is `needs_input`, allocated/shipped/already-addressed escalates |
| unsupported | none | explicit escalation, never a guessed outcome |

Cross-case links are exact same-sandbox references. Missing A/B evidence returns a typed
`dependency_required` with the exact proposed child intake (scenario, title, bounded summary); it never
fabricates a completed investigation or silently assumes a case exists. Impacts (quantities, stock,
penalty, discrepancy) come from the authoritative context/linked evidence, never from model text.

## C customer workflow, drafts and escalation (F42)

`customer-v1` composes the F41 investigation with the shared gateway, knowledge retrieval, verifier,
proposal and executor surfaces. A created case with `scenario: customer` starts it; `supply-v1` and
`reconciliation-v1` do not consume that event. The operator intake is stored as evidence (an explicit
`customer_claim` artifact or the shared human-input fields `intent`, `message`, `customer_reference`,
`order_reference`, `requested_quantity` and `address_*` submitted through the existing
`POST /api/v1/cases/:caseId/input` contract, which now accepts the closed customer field set); the
workflow never invents a claim, customer or order. Exact identity rules are F41's.

Ordered steps and wait conditions:

1. `classify_request` validates the closed `CustomerClaim` contract. No claim is a human-input wait; an
   invalid claim is a permanent failure.
2. `investigate` re-reads live operator intake and the authoritative customer context/inventory and
   reruns the F41 predicates. A correction supplied through the shared human-input fields after a
   clarification wait is therefore used on resume, even though `classify_request` already succeeded.
   `needs_input`, `escalate` and `dependency_required` are human-input waits with the exact reason and
   no proposal unless linked-case coordination is composed (F43): then a `dependency_required` result
   creates/reuses one ordinary child and waits on its exact terminal event.
3. `retrieve_policy` reads the current published policy chunks with a short two-term query
   (`customer approval`) that matches the communications/business-write section under the lexical
   port's all-terms rule; the retrieved policy evidence is attached to the plan. Missing retrieval does
   not invent policy text.
4. `compose_response` asks the `write` model for a subject, introduction and closing only. All material
   status/date/quantity/money values are server-formatted verified claims rendered as
   `verified_claim` message parts. The replay fixtures are `fixtures/replay/v1/customer/*`.
5. `verify_response` rejects model prose with digits or an approved/paid/refund outcome and runs the
   independent reviewer through the shared `verify` role. A dispute, or an unavailable reviewer, is a
   human-input wait and no proposal.
6. `propose` creates one immutable whole-plan revision: the eligible C command (if any) followed by a
   customer `enterprise.send_message` that depends on that command. A status response has only the
   message. Any eligible approval must cover the entire plan.
7. `execute` polls the shared executor. A succeeded command keeps its committed effect; a
   failed/cancelled dependent message is never reported as sent and yields an explicit partial-effects
   failure.
8. `summarize` records the execution outcome and resolution kind. No step sends money, refunds, or
   contacts the customer outside an approved simulator message.

Operator runbook for a linked-case gap: a `dependency_required` result creates or reuses exactly one
ordinary A/B child keyed by `(root_case_id, child_type, entity_ref)` and the parent enters the shared
`waiting_dependency` state. The child is a normal case with an ordinary `nexus.case.created.v1` event,
three root/type/entity links, an intake-evidence row naming the proposed reference and an audit record;
an existing compatible active child is linked instead of duplicated. The child's first A/B step waits
for its source document, so the operator must attach the matching invoice/purchase-order or supplier
notice to the child case before the A/B workflow can produce a report. Only the exact child terminal
event/version wakes the parent; the resumed investigation re-reads the child's report evidence and
current enterprise versions. A child that finishes with usable evidence wakes the parent; a child
closed without sufficient evidence, a depth-two request, an expired 48-hour deadline or a
cancelled/failed child escalates the parent explicitly and never fabricates a result. Parent
cancellation cancels the dependency wait but never the shared child case. A reviewer can inspect the
`customer_linked_dependency` evidence artifact for the child case/trigger IDs; replay spend is zero.

## C browser walkthrough (F44)

`/demo` publishes bounded C variants: delivery status, late delivery, return, damaged item, billing
discrepancy, address change, unsupported request and unknown identity. A variant creates an ordinary
`customer-v1` case; it does not pre-approve or invent a claim. The reviewer then:

1. Opens the case workbench, which shows Request, Resolution, Communication and Links tabs in addition
   to Evidence, History, Run trace and Actions.
2. Fills or reviews the operator-authored claim (intent, message, exact customer/order reference,
   requested quantity and, for address changes, the structured postal address) and records it; the
   waiting workflow revalidates exact identity and deterministic eligibility.
3. Inspects the exact customer/order versions, allowed resolutions, impacts and any typed A/B
   dependency. A billing gap creates or reuses one child B case and shows the exact link on both the
   parent and child Links tabs; the operator still attaches the child source document.
4. Reviews the Communication tab: model-written subject/introduction/closing is labeled interpretation;
   every status/date/quantity/money statement is a server-formatted verified claim. The panel has no
   approve control. Approval happens on the typed whole-plan revision in `/approvals`; only the
   persisted simulator receipt proves a send or business effect.
5. Confirms escalations (damaged without confirmed damage, unsupported request, unknown customer) stay
   a human-input wait with the deterministic reason and no proposal or execution.

The F44 browser suite proves this path with a real PostgreSQL sandbox, worker, simulator and replay
gateway for delivery, return, address, three escalations, the billing B link and viewer/mobile/
keyboard behavior.
