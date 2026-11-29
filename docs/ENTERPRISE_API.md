# NEXUS Enterprise Simulator API (F07-F08, F30, F36)

Status: F07 exposes read-only purchase-order, inventory, affected-order and supplier-alternative
facts. F08 adds the private command transport, purchase-order creation, simulated supplier
messages, command receipts and an origin-tagged enterprise outbox. F30 adds the read-only
invoice-context route over seeded deliveries and staged invoices. F36 adds the read-only
customer-context route over seeded customer terms and prior communications. F31 adds the verified
goods-receipt command and F32 the finance-approved invoice reconciled/hold dispositions; they do
not implement the application executor, approvals, automatic publishing, payments, returns,
customer addresses or financial effects; those arrive in later stages.

## Runtime boundary

- Service entry: `apps/enterprise-sim/dist/main.js`.
- The service connects only with `enterprise_app` credentials to the enterprise schema.
- It does not receive Nexus database credentials and never reads the `nexus` schema.
- It is private to the local deployment. There is no public browser route or CORS configuration.
- F07 read routes need only `SELECT`. F08 grants `enterprise_app` scoped INSERT/UPDATE on
  purchase orders, purchase-order lines, inventory versions, communication rows, receipts, entity
  changes and the enterprise outbox. It has no DELETE and no write access to suppliers, products,
  customers or agreements.
- A created purchase order changes confirmed inbound and aggregate row versions, never on-hand
  stock. A message is recorded as simulated; no email or external procurement is sent.
- `nexus_api` and `nexus_worker` cannot read or write any enterprise supply/sales table.

Start it locally after `pnpm build`, `pnpm demo:init` and `pnpm infra:up --dev-ports`
(`demo:init` restores the no-host-port default):

```sh
ENTERPRISE_DB_HOST=127.0.0.1 \
ENTERPRISE_DB_PORT=55432 \
ENTERPRISE_DB_NAME=nexus \
ENTERPRISE_APP_DB_USER=enterprise_app \
ENTERPRISE_APP_DB_PASSWORD=... \
ENTERPRISE_SIM_READ_TOKEN=... \
ENTERPRISE_SIM_COMMAND_TOKEN=... \
PORT=3002 \
pnpm --filter @nexus/enterprise-sim start
```

The process prints `ENTERPRISE_SIM_READY port=<port>` after the database-backed guards are
ready. `ENTERPRISE_SIM_READ_TOKEN` and `ENTERPRISE_SIM_COMMAND_TOKEN` must each contain at least
32 characters and must be different; the service fails closed when either is absent.

## Required request headers

| Header | Required | Meaning |
|---|---|---|
| `Authorization` | yes | `Bearer <ENTERPRISE_SIM_READ_TOKEN>` on read routes; `Bearer <ENTERPRISE_SIM_COMMAND_TOKEN>` on command/receipt routes |
| `X-Nexus-Sandbox-Id` | yes | Exact enterprise sandbox UUID |
| `X-Correlation-Id` | yes | 1-128 characters matching `^[A-Za-z0-9][A-Za-z0-9._:-]*$` |

The guards check the expected token in constant time, validate the sandbox UUID and correlation
ID, then load the sandbox business clock. The read token cannot call command routes and the
command token cannot call read routes. A malformed header is `VALIDATION_FAILED` (400), a bad or
missing token is `UNAUTHENTICATED` (401), and an unknown sandbox is `NOT_FOUND` (404). A retired
sandbox remains readable because it is frozen history. A new command mutation rejects a retired
sandbox with `STALE_STATE` (409), while a same-key receipt replay and receipt lookup remain
available so an already committed effect stays reconcilable.

Unmatched routes return `NOT_FOUND` through the same problem format. Successful responses
include:

- `sandboxId`: the exact sandbox UUID;
- `businessEffectiveAt`: the sandbox clock, not the wall clock.

`Cache-Control: no-store` is set on every read route.

## Error format

Errors use the shared problem shape and the `application/problem+json; charset=utf-8` media
type. Every error response also sets `Cache-Control: no-store`:

```json
{
  "code": "VALIDATION_FAILED",
  "message": "Invalid request",
  "requestId": "f07-...",
  "issues": [{ "path": ["productIds"], "message": "Expected a UUID" }]
}
```

`requestId` echoes a valid `X-Correlation-Id` or is `unavailable` when the header is missing.
The service maps storage or response-shape failures to `DEPENDENCY_UNAVAILABLE` (503) rather
than returning partial facts.

## Read routes

All product lists are bounded to 20 unique UUIDs. Quantities, horizon and money values are
bounded by the database checks and the request schemas. Query parameters use exact identifiers;
there is no name search or fuzzy matching.

### `GET /v1/purchase-orders/:identifier`

The identifier may be the purchase-order UUID, the exact internal reference, or the exact
supplier-provided reference. The response contains **all exact candidates** in
`purchaseOrders`; the caller must not choose one silently. If no row matches, the route returns
`NOT_FOUND`. If more than ten exact candidates match, it returns `CONFLICT` instead of
truncating.

Each purchase order contains supplier identity/version, status, `version`, ordered/expected
times, payment and delivery terms, and lines. Each line contains product identity/version,
ordered/received/unreceived quantities, unit price, currency, original confirmed arrival time,
line version and timestamps. `expectedAt` and `confirmedArrivalAt` are the original ERP
expectation; a later supplier message is a separate fact source in the workflow.

Example:

```http
GET /v1/purchase-orders/PO-2026-1001
```

```json
{
  "sandboxId": "00000000-0000-4000-8000-000000000001",
  "businessEffectiveAt": "2026-11-02T09:00:00.000Z",
  "purchaseOrders": [
    {
      "id": "50000000-0000-4000-8000-000000000001",
      "reference": "PO-2026-1001",
      "supplierReference": "BC-4417",
      "status": "delayed",
      "version": 5,
      "orderedAt": "2026-10-20T08:00:00.000Z",
      "expectedAt": "2026-11-06T17:00:00.000Z",
      "paymentTerms": "Net 30",
      "deliveryTerms": "DAP Rotterdam",
      "supplier": { "id": "...", "reference": "SUP-BALTIC", "status": "active", "version": 6 },
      "lines": [
        {
          "lineNumber": 1,
          "product": { "id": "...", "sku": "NS-MON-27-A1", "status": "active" },
          "orderedQuantity": 120,
          "receivedQuantity": 0,
          "unreceivedQuantity": 120,
          "unitPriceMinor": "18500",
          "currency": "EUR",
          "confirmedArrivalAt": "2026-11-06T17:00:00.000Z",
          "version": 5
        }
      ]
    }
  ]
}
```

The accepted seed intentionally gives `PO-2026-1001` and `PO-2026-1012` the same supplier
reference `BC-4417`. Reading `BC-4417` returns two candidates. This exercises exact-match
handling without a fuzzy identity decision.

### `GET /v1/inventory?productIds=<uuid,...>`

Returns one item per requested product, in request order:

- `onHandQuantity`;
- `activeReservations` and `availableForAllocation` (`max(0, onHand - active reservations)`);
- reservation rows with their statuses, quantities and versions;
- confirmed inbound lines: unreceived quantity, original arrival time, purchase-order
  reference/status, line version and updated time;
- `confirmedInboundQuantity` as the total unreceived inbound quantity, independent of the
  visible line count;
- inventory version and timestamps.

Reservation and inbound line lists are bounded to 1000 rows per product. The aggregates cover
all rows, and `reservationsTruncated` / `confirmedInboundTruncated` disclose when only the
first 1000 line details are visible.

`availableForAllocation` never includes inbound stock. Inbound coverage is a separate fact
that the caller compares with a deadline. Only unreceived, non-cancelled lines with an arrival
time after the sandbox clock are included; overdue unreceived lines stay visible on the
purchase-order read instead. A delayed purchase order keeps its original ERP arrival date in
this read and is marked with `purchaseOrderStatus: "delayed"`.

### `GET /v1/affected-orders?purchaseOrderId=<uuid>&horizonDays=<1..365>`

### `GET /v1/affected-orders?productIds=<uuid,...>&horizonDays=<1..365>`

Exactly one of `purchaseOrderId` and `productIds` is required. A purchase-order reference is
resolved through its lines to the exact product IDs. The route returns sales orders with status
`confirmed` or `allocated` whose promised delivery falls from the sandbox business clock through
the inclusive horizon and whose lines reference at least one requested product.

Each order includes customer identity/version, status, version, promised deadline, exposed
order value (sum of line quantity times unit price), contractual penalty daily/cap values (or
null when contract data is missing), and all order lines with product versions. At most 100
orders are returned; `truncated` says whether more matched. Delivered, shipped, cancelled and
out-of-horizon orders are excluded from this exact demand join.

### `GET /v1/alternatives?productIds=<uuid,...>&quantities=<n,...>&deadline=<ISO-8601 Z>`

The product and quantity lists must have the same length and at most 20 unique products.
`deadline` must be an ISO-8601 UTC timestamp at or after the sandbox clock. For each product,
the route returns its requested quantity and every **approved** agreement from an **active**
supplier for an **active** product. Suspended suppliers, pending/expired/revoked agreements and
discontinued products yield no offers.

Each offer keeps agreement ID/reference/version, supplier identity/version, unit price,
currency, capacity, lead time, validity dates, `currentlyValid` (evaluated against the sandbox
clock) and `latestArrivalAt` (sandbox clock plus lead-time days). Capacity may be zero and an
arrival may be after the deadline; the caller ranks feasibility and must reject ineligible
offers explicitly. F07 does not rank, reserve or choose an alternative. A product sees at most
1000 offers; `offersTruncated` discloses the bound.

### `GET /v1/invoice-context?supplierId=<uuid>&invoiceNumber=<number>[&purchaseOrderId=<uuid>][&invoiceId=<uuid>][&documentContentSha256=<hex>]`

Scenario-B read facts (F30). The route requires an exact supplier ID and invoice number; it
normalizes the number (NFKC, upper case, remove non-alphanumerics) and looks up the stored invoice
for that supplier, normalized number and EUR. A differently formatted but equivalent number finds
the same stored invoice; there is no fuzzy or name search. `invoiceId` optionally pins a stored
candidate, and it must match the normalized number. When no stored invoice matches, `invoice` is
`null` and the caller must treat the document as unregistered rather than invent a record.

The response contains:

- `supplier` identity/version;
- the stored `invoice` with status, invoice date, exact net/tax/gross minor amounts, stored
  document keys and all lines (product identity/version, quantity, unit price, net, tax rate,
  tax, gross, line version);
- `identityMatches`: other non-void invoices with the same supplier+normalized number+currency,
  excluding the candidate, bounded to 10 with `identityMatchesTruncated`;
- `contentHashMatches`: other non-void invoices whose stored document content SHA-256 equals
  `documentContentSha256`, excluding the candidate, bounded to 10 with
  `contentHashMatchesTruncated`;
- the linked purchase order with supplier identity and every line's ordered, received and
  unreceived quantities, original confirmed arrival, `priorInvoicedQuantity` (non-void invoices on
  that purchase order excluding the candidate), `candidateInvoicedQuantity` and
  `totalInvoicedQuantity`;
- `priorInvoicedTotalMinor`: the net total of the other non-void invoices on that purchase order,
  excluding the candidate, so a candidate is never counted against itself;
- non-void deliveries on that purchase order (registered and staged), with delivery-note identity,
  status, delivery date, optional document hash and lines, bounded to 100 with
  `deliveriesTruncated`.

The route performs no reconciliation, tolerance check or status write. Unknown suppliers and
purchase orders return `NOT_FOUND`; a stored `invoiceId` whose normalized number differs returns
`CONFLICT`. F30 exposes no receipt or invoice-status command; F31 adds the goods-receipt command
and F32 the invoice-status commands.

### `GET /v1/customer-context?customerId=<uuid>|customerReference=<ref>[&salesOrderId=<uuid>|salesOrderReference=<ref>][&customerVersion=<n>][&salesOrderVersion=<n>][&communicationLimit=<1..50>][&communicationCursor=<opaque>]`

Scenario-C read facts (F36). The route requires an exact customer identifier (ID or reference) and
resolves only that active sandbox customer; a name or fuzzy query is never used. It returns the
authoritative customer identity/version, the current customer terms (return window, replacement
window, pre-dispatch address-change permission, payment terms, currency), the candidate sales orders
(newest first, bounded to 20 with `candidateOrdersTruncated`), and a page of prior and runtime
communications (newest first by `occurredAt, id`, bounded to 50).

When a sales order ID or reference is supplied, `orderMatch` is `exact` and `salesOrder` includes all
lines with product identity/version, quantity, unit price and version; `delivery` mirrors the
order's shipped/delivered timestamps and lines. Without an order identifier, `orderMatch` is `exact`
when exactly one candidate order exists, `ambiguous` when several exist (no order is selected), and
`none` when the customer has no order. `customerVersion` and `salesOrderVersion` are optional exact
guards: a mismatch returns `STALE_STATE`; `customerId` plus `customerReference` (or an order ID plus
reference) that resolve to different records return `CONFLICT`; an order belonging to another
customer returns `CONFLICT`; unknown customers/orders return `NOT_FOUND`. Unknown sandbox customers
are never visible.

`communications` merge seeded prior history (`enterprise.customer_communications`,
`origin='seed_prior'`, tag `f36-prior-communications`) with runtime F08 customer sends
(`enterprise.communications`, `origin='runtime'`), so seed count assertions use the tag, not the
route total. `communicationNextCursor` is an opaque keyset cursor for the next page;
`priorCommunicationCount` is the total across both sources. The response never contains another
customer's facts and no write route is added.

## Command transport (F08)

### `POST /v1/commands/:kind`

Supported kinds are `enterprise.create_purchase_order`, `enterprise.send_message`,
`enterprise.post_goods_receipt`, `enterprise.mark_invoice_reconciled`,
`enterprise.hold_invoice`, `enterprise.create_return_authorization`,
`enterprise.create_replacement_shipment`, `enterprise.create_credit_note_draft` and
`enterprise.change_delivery_address`. An unknown kind returns `NOT_FOUND`. The route kind must match
`payloadTemplate.kind`; the body sandbox must match `X-Nexus-Sandbox-Id`.

The JSON body is the accepted constant-payload transport envelope:

```json
{
  "sandboxId": "00000000-0000-4000-8000-000000000001",
  "actionRevisionId": "...",
  "itemId": "...",
  "planHash": "64 lowercase hex characters",
  "itemHash": "64 lowercase hex characters",
  "baseExpectedVersions": [
    {
      "system": "enterprise",
      "type": "agreement",
      "id": "...",
      "reference": "AGR-2026-0002",
      "version": 7
    }
  ],
  "payloadTemplate": { "kind": "enterprise.create_purchase_order", "...": "..." },
  "priorReceiptKeys": [],
  "executeBefore": "<ISO-8601 UTC, at most 30 seconds after the real DB clock>",
  "authorizationValidUntil": "<ISO-8601 UTC, no earlier than executeBefore>"
}
```

The deadline clock is the real PostgreSQL clock. It is deliberately separate from the sandbox
business clock used by planning and fixture dates.

The simulator derives the composite receipt key from
`sandboxId:actionRevisionId:itemId:kind`. It recalculates `itemHash` over the canonical
`payloadTemplate` and sorted `baseExpectedVersions`; a mismatch is `VALIDATION_FAILED`. It accepts
only one `planHash` per action revision, validates any supplied base entity against current
storage, and requires base supplier/source-purchase-order/agreement entries for a purchase order.
Agreement entries must include the exact agreement reference and row version. Inventory base
versions use the product ID as the aggregate ID because the read API exposes inventory by
product.

A new write is rejected with `APPROVAL_EXPIRED` (409) when `executeBefore` or
`authorizationValidUntil` is at or before the database clock. `executeBefore` must not exceed
`authorizationValidUntil` or the database clock by more than 30 seconds (`VALIDATION_FAILED`).
The deadline is rechecked immediately before commit. Hashes and deadlines are transport facts;
they do not replace the command token or prove human approval.

Every supplied `priorReceiptKeys` value must be a committed receipt in the same sandbox, action
revision and plan. Keys are normalized to a sorted unique set. The current key cannot be its own
proof. Proofs are not validated when an existing receipt already matches the business identity.

### Command business effects

`enterprise.create_purchase_order` re-reads the active sandbox, supplier, source purchase order,
products and agreements. It rejects:

- a retired sandbox, inactive supplier/product, unapproved/expired/not-yet-valid agreement,
  non-EUR agreement, missing/negative capacity, or requested quantity over the capacity
  remaining after command-created purchase-order lines (`CONFLICT` or `STALE_STATE`),
- a price that differs from the approved agreement (`CONFLICT`),
- a base agreement/supplier/source-order version or reference that no longer matches
  (`STALE_STATE`),
- an arrival before the sandbox business clock or a line total above the money bound
  (`VALIDATION_FAILED`).

Capacity is consumed only by command-created purchase-order lines. Preexisting F07 seed purchase
orders carry no agreement link and are not subtracted from the approved capacity shown by the
read model.

It inserts one open purchase order linked to the source purchase order and its agreements,
increments the source purchase-order version and each affected inventory row version, and emits
one `enterprise.inventory.changed.v1` outbox row per product. On-hand quantity does not change.
The receipt records before/after versions for the created order, its lines, the source order and
each inventory row.

`enterprise.send_message` validates the exact active enterprise supplier or customer recipient
and its version. It records the subject and typed text/verified-claim parts as a `simulated`
communication. Suspended/inactive recipients return `STALE_STATE`. `receipt_fact` parts and other
deferred receipt bindings are rejected until F13A. It emits one
`enterprise.communication.created.v1` outbox row with entity ID, `version`, `changedFields` and
origin. It does not send email or call a supplier.

`enterprise.post_goods_receipt` requires a purchase-order base version and payload fields
`purchaseOrderId`, `deliveryReference`, `documentVersionId` and 1-32 `lines` of
`{lineId, quantity}` where `lineId` is a purchase-order line. The 32-line bound keeps the receipt
inside the 100-row entity-change ledger (delivery + purchase-order + up to three changes per line).
It locks the purchase order and its lines in line-number order and the sandbox advisory command
lock, normalizes the delivery reference (NFKC, upper case, alphanumerics only), and rejects:

- a malformed delivery reference (`VALIDATION_FAILED`),
- a cancelled purchase order, a line outside the order, or a quantity above
  `orderedQuantity - receivedQuantity` (`CONFLICT`),
- a base purchase-order version or reference that changed (`STALE_STATE`),
- a delivery identity already registered, void, or bound to another purchase order (`CONFLICT`),
- a staged delivery whose product quantities do not match the approved receipt (`CONFLICT`).

A new delivery identity is inserted as `registered` with its lines; an existing staged delivery of
the same supplier and normalized reference is promoted to `registered` without inserting a second
identity. Each payload line increments the purchase-order line `receivedQuantity` and the product
inventory `onHandQuantity` exactly once. The purchase order becomes `received` only when every line
is fully received; otherwise its status is unchanged. The command emits
`enterprise.inventory.changed.v1` per product and `enterprise.order.changed.v1` for the order, and
records delivery/delivery-line/purchase-order/line/inventory entity changes (the inventory change
uses the product ID, matching the inventory base-version identity). It never marks an invoice,
creates a payment or moves money. The F30 delivery identity constraints make the same supplier +
normalized reference unique, so a repeated delivery cannot be posted as a second row.

`documentVersionId` is a Nexus document-version identifier. Under the data-ownership boundary the
enterprise schema stores no Nexus IDs, so the simulator cannot compare it with a persisted column;
it is part of the signed canonical payload/item hash and therefore bound to the receipt, while the
F34 reconciliation workflow must check it against the extracted and corrected document before
proposing the receipt. The simulator itself verifies the delivery-note identity and quantities
against the purchase order and any staged delivery row.

`enterprise.mark_invoice_reconciled` and `enterprise.hold_invoice` require an invoice base version
and a payload with `invoiceId`, `reportId`, `reportHash` and a bounded `report` snapshot
(`supplierId`, `purchaseOrderId`, `invoiceVersion`, `currency`, net/tax/gross minor and
`lineCount`); the hold kind also requires an enum `reason`
(`duplicate|price_mismatch|missing_receipt|quantity_mismatch|tax_mismatch|other`). The
`reportId`/`reportHash` identify the Nexus reconciliation evidence and are bound by the signed
payload, but they are not authority: the simulator locks the invoice and independently checks the
snapshot against its own row, recomputes the line totals, requires an active supplier and (when a
purchase order is linked) the same supplier, a non-cancelled order and invoice products that belong
to that order. Only a `staged` invoice may transition once: reconciled sets `status='reconciled'`
and clears `hold_reason`, hold sets `status='on_hold'` with the persisted enum reason. Wrong
supplier/purchase order/money/currency/line count, an already-disposed or void invoice, a stale
base or report version, and an unknown invoice (as a stale base entity) are rejected. The command
never creates, deletes or pays an invoice and does not run the F33 reconciliation arithmetic; it
emits one `enterprise.invoice.changed.v1` event with the invoice version and changed fields and
commits the invoice change, receipt, base versions and outbox row atomically.

The business mutation, receipt, base versions, entity changes and origin-tagged outbox rows
commit in one transaction. A failure rolls all of them back. F08 writes the outbox as `pending`;
the table already accepts the plan's event types and the publisher statuses
`pending/publishing/published/failed`, and `enterprise_app` has column-scoped
`UPDATE (status, attempt_count, next_attempt_at, version, updated_at)` for the later F10
publisher, not a table-wide update. No publisher or external delivery is implemented here.

`enterprise.create_return_authorization` requires a sales-order base version and a payload with
`orderId`, `deliveryId` and 1-100 `lines` of `{lineId, quantity, reason}`, where `lineId` is a
sales-order line and `reason` is `damaged|wrong_item|not_needed|other`. The current model has no
separate customer delivery row, so `deliveryId` must equal the delivered sales order ID; a different
value is `VALIDATION_FAILED`. The simulator derives the customer from the order and, when a customer
base version is supplied, requires it to name the same customer (`CONFLICT` otherwise) with the same
version (`STALE_STATE` otherwise). It recomputes eligibility from authoritative rows (never from an
application flag):

- the customer must be active and the order `delivered` with a delivery date
  (`customer_inactive`/`order_not_delivered`/`missing_delivery_date`, `CONFLICT`);
- the sandbox business date must be at most `min(30, terms.returnWindowDays)` calendar days after
  delivery; day 30 is eligible, day 31 is not, and a non-positive terms window is non-returnable
  (`CONFLICT`);
- every requested line must belong to the order (`VALIDATION_FAILED` for an unknown or duplicate
  line) and its quantity must not exceed the delivered line quantity minus quantities already
  authorized by prior RMAs (`CONFLICT`).

A successful command inserts one `authorized` RMA header and its lines, records one
`return_authorization` entity change and emits one `enterprise.order.changed.v1` outbox row with
`aggregate_type='return_authorization'`. It does not change stock, money, the sales order or its
delivery, and it is not a refund. The command is ops-owned (`approver_ops` in the policy catalog);
the same action revision/plan and item key replay the existing receipt without a second RMA.
`GET /v1/customer-context` exposes the customer's prior RMAs with their lines after this migration.

`enterprise.create_replacement_shipment` requires a sales-order base version and a payload with
`orderId`, `deliveryId`, `verifiedAddressRef` and 1-100 `lines` of `{lineId, quantity}`. In the
current model there is no separate customer delivery/address row, so both `deliveryId` and
`verifiedAddressRef` must equal the delivered sales-order ID; anything else is
`VALIDATION_FAILED`. The simulator derives the customer from the order and applies the same
identity cross-check as the return command. Eligibility is recomputed from authoritative rows:

- the customer is active and the order `delivered` with a delivery date;
- the sandbox business date is at most `min(30, terms.replacementWindowDays)` calendar days after
  delivery, and a non-positive replacement window is not replaceable (`CONFLICT`);
- **confirmed damage** is the sum of authorized return lines with reason `damaged` for that order
  line; a request above `min(delivered, confirmed damaged) - prior allocated replacements`
  (`CONFLICT`, including `damage_not_confirmed` when nothing remains) is rejected;
- unknown/duplicate lines are `VALIDATION_FAILED`;
- available stock is `on_hand_quantity - sum(active reservations)` per product, checked while the
  inventory rows of the requested products are locked; every enterprise command is already
  serialized per sandbox by the transaction's advisory lock, so there is no concurrent oversell.
  Insufficient stock is `CONFLICT` and writes nothing.

A success inserts one `allocated` replacement shipment with its lines and one active inventory
reservation per line (linked to the shipment), records one `replacement_shipment` entity change and
emits one `enterprise.order.changed.v1` outbox row with `aggregate_type='replacement_shipment'`.
On-hand quantity, money, invoices and the sales order are unchanged; the shipment is never marked
delivered. The command is ops-owned; same-key replay returns the stored receipt without a second
reservation, and `GET /v1/customer-context` exposes the customer's replacement history.

`enterprise.create_credit_note_draft` requires an invoice base version and a payload with
`invoiceId`, `reportId`, `reportHash`, a positive `amountMinor` and reason
`return|damage|overcharge|other`. An optional supplier base version must name the invoice supplier
(`CONFLICT`) with its current version (`STALE_STATE`). The report references are audit links bound by
the signed payload, not authority. The simulator re-reads the invoice and its purchase order, requires
an active supplier and a non-void invoice with a linked, non-cancelled purchase order, and recomputes
the maximum verified net discrepancy from its own records: `max(0, invoice net - Σ(invoice line
quantity × matching PO unit price))`. A missing/ambiguous PO line product makes the discrepancy
unverifiable (`CONFLICT`). Prior drafts on the same invoice reduce the remaining amount; a zero,
negative or above-remaining amount is rejected (`VALIDATION_FAILED`/`CONFLICT`). A success stores one
`draft` row with the amount and the remaining eligible discrepancy and emits one
`enterprise.invoice.changed.v1` outbox row with `aggregate_type='credit_note_draft'`. It never
issues a credit, refunds, pays, changes the invoice status/money or mutates a ledger. The command is
finance-owned (`approver_finance`) and same-key replay returns the stored receipt unchanged.

`enterprise.change_delivery_address` requires a sales-order base version and a payload with `orderId`
and a bounded structured `address` (`line1`, nullable `line2`, `city`, `postalCode`, ISO country
code). An optional customer base version must name the order customer (`CONFLICT`) with its current
version (`STALE_STATE`). The simulator requires a `confirmed` order with no shipped/delivered
timestamp and no active inventory reservation (unallocated), checks an active customer, rejects any
existing address for the order and stores exactly one immutable address row. It never updates price,
quantity, customer, payment, order status or shipment state. The address text is validated by the
closed contract (HTML tags and control characters are `VALIDATION_FAILED`, not stored) and the outbox
row carries only `changedFields: ['address']`, never the raw address. A success records one
`delivery_address` entity change, the receipt and one `enterprise.order.changed.v1` outbox row whose
aggregate is the address. The command is ops-owned; same-key replay returns the stored receipt and a
second distinct address command for the same order is `CONFLICT`.

### `GET /v1/command-receipts/:idempotencyKey`

The key is the composite value printed in `receipt.idempotencyKey`. An existing receipt is
returned unchanged when the command kind, sandbox, action revision, item, plan hash and item
hash match. Renewed `executeBefore`, `authorizationValidUntil` or reordered/changed proof keys do
not alter an existing receipt and cause no new effect. The same key with a changed business
identity returns `IDEMPOTENCY_MISMATCH` (409). A changed plan hash on the same revision also
returns 409. Unknown receipts return `NOT_FOUND`; a malformed key returns `VALIDATION_FAILED`.
Past-success receipts remain readable after their deadline.

Receipt fields are `id`, `sandboxId`, `idempotencyKey`, `commandKind`, `actionRevisionId`,
`itemId`, `planHash`, `itemHash`, `status: "succeeded"`, `executeBefore`,
`authorizationValidUntil`, `baseExpectedVersions`, sorted `priorReceiptKeys`, `result`
(`entityType`, `id`, `version`), `entityChanges`, and `createdAt`. A create result is a purchase
order; a message result is a communication; a goods-receipt result is a delivery; an invoice
disposition result is an invoice; a return authorization result is a return authorization; a
replacement result is a replacement shipment; a credit-note draft result is a credit-note draft; an
address result is a delivery address.

The command endpoint is not exposed to AI tools, the browser or the Nexus application. F08
accepts the command token only from the private test/operator caller; the application executor
and its command client belong to F13A. See
[ADR 005](adr/005-tools-vs-privileged-commands.md) for the boundary.

## Seed and fixture ownership

`pnpm demo:init` runs both migration sets, seeds local identity accounts and then calls
`seedEnterpriseSupply` from `@nexus/enterprise-db/seed`. The seed reads the nine JSON files in
`fixtures/company/` and validates counts, references and cross-row consistency before writing.

Baseline counts: 6 suppliers, 12 products, 12 customers, 24 agreements, 12 purchase orders,
24 sales orders, 12 inventory rows, 12 reservations, 8 deliveries, 10 staged invoices, 12 customer
term rows and exactly 30 tagged prior communications. The seed is deterministic and idempotent:
every write uses a stable UUID with `ON CONFLICT DO NOTHING`, so a repeated run inserts zero rows.
It never truncates or overwrites existing scenario records.

`customer-terms.json` covers exactly one current terms row per customer. `communications.json` has
exactly 30 prior rows, all tagged `f36-prior-communications`, all with `record_origin='seed_prior'`,
all before the sandbox business clock, and every optional order reference belongs to the same
customer. Runtime F08 sends live in `enterprise.communications` and are not part of the seeded
count; the customer-context read merges both sources.

The fixture graph includes:

- partial stock (`P01` has 55 on hand and 40 active reservations, leaving 15 available);
- confirmed inbound before, on and after a 14-day horizon, plus a delayed purchase order;
- both feasible and infeasible supplier offers (early/high price, late, zero capacity);
- a duplicate supplier-provided reference for exact-match ambiguity;
- historical/current lifecycle states across products, customers, purchase orders and sales
  orders.

Read details for tables, keys, checks and grants are in [DATA_MODEL.md](DATA_MODEL.md).

## Verification

```sh
pnpm build
pnpm verify:phase F08
pnpm test:integration F07
pnpm verify:phase F36
pnpm demo:init
```

`pnpm verify:phase F08` runs the F08 integration suite against isolated infrastructure and the
cumulative unit suite. The F08 suite checks token separation, concurrent same-key execution,
changed business/plan/base identity, deadline bounds, same-plan proof sets, wrong price/capacity/
external version, frozen sandbox, rollback, lost-response replay, origin outbox rows, restart
retention and subsequent read state. `pnpm test:integration F07` remains the compatibility check
for the accepted read model.

## Boundaries

F08 provides the command transport and the first two command kinds; F31 extends it with the
verified goods-receipt kind. F08 itself does not provide application approval, the executor,
automatic outbox publishing, supplier delay messages, goods receipts, invoices, returns, customer
addresses, chosen alternatives or financial effects. It does not expose the Nexus API, create
workflow runs, write Nexus audit rows or send real email. Later stages add the executor, approval
binding, recovery and cross-store workflow behavior behind their own contracts.

## Application executor additions (F13A)

The application executor is the only caller that receives `ENTERPRISE_SIM_COMMAND_TOKEN`. Its
request is the F08 command shape with `executeBefore` no later than the DB clock plus 30 seconds and
no later than the authorizing revision expiry, `authorizationValidUntil` equal to that expiry, the
whole-plan `planHash`, canonical per-item `itemHash` over the resolved payload and advanced base
versions, and sorted prior receipt keys from the same revision. The executor persists its per-item
execution key before I/O; the simulator receipt key is
`sandboxId:actionRevisionId:itemId:commandKind`.

Base versions may advance only through a continuous chain of this revision's earlier simulator
receipt entity changes. The executor re-fetches prior receipts from the simulator lookup route
before constructing the next command; it does not trust a local receipt copy or a client-supplied
version. An external/agreement change returns `STALE_STATE`; an expired deadline returns
`APPROVAL_EXPIRED` and no command is recorded. Message receipt-fact parts are resolved to committed
entity IDs before the simulator sees them; the simulator remains unable to execute a deferred
binding or accept a client approval claim.

The simulator's receipt lookup remains available for a committed effect even if the local caller
lost the response. F13A reports a failed command item without retrying or inventing a receipt; F13B
adds found/unknown/absent-final reconciliation, bounded same-payload renewal and cancellation.
