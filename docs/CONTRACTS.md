# NEXUS Stable Contracts

Status: F03 declares and freezes the shared wire contracts, domain primitives, state
vocabularies, event registry, action draft schemas, UI descriptors and OpenAPI catalog.
F03 adds no HTTP controller, persistence or provider call. The checked-in
`docs/openapi.json` is generated from these schemas and is marked declaration-only.

## Common value types

`packages/contracts/src/common.ts` is the only definition of the shared wire types.

| Type | Wire shape and rules |
|---|---|
| `EntityId` | Canonical UUID string |
| `Money` | `{ amountMinor: signed decimal string; currency: 'EUR' }`; absolute value at most `10^12` minor units; `-0`, exponents, fractions and overflowing values reject |
| `Cost` | `{ amountMicrousd: non-negative decimal string; basis: 'estimated' \| 'reported' \| 'replay' }` |
| `EntityRef` | `{ system: 'nexus' \| 'enterprise'; type; id: EntityId; version: integer }` |
| `Actor` | `{ kind: 'human' \| 'workflow' \| 'service'; id; roles: Role[] }` |
| `RequestContext` | Request/correlation IDs, sandbox ID and actor |
| `Problem` | `application/problem+json` body `{ code, message, requestId, issues?, retryAfterMs? }` |

`Role` is `viewer`, `operator`, `approver_ops`, `approver_finance` or `admin`. An action
revision has required role slots; actor roles are informational and never substitute for a
server-side authorization check.

Null and missing are distinct. A field that exists but has no value is `null`; an omitted
required field fails validation. Optional fields are used only where the contract truly
permits absence, such as an optional extraction bounding box or an event's optional linkage field.

## Errors

Errors use `application/problem+json` and one of the fixed codes:

| Code | HTTP status |
|---|---|
| `VALIDATION_FAILED` | 400 |
| `UNAUTHENTICATED` | 401 |
| `FORBIDDEN` | 403 |
| `NOT_FOUND` | 404 |
| `CONFLICT`, `STALE_STATE`, `IDEMPOTENCY_MISMATCH`, `APPROVAL_EXPIRED`, `BUDGET_EXHAUSTED` | 409 |
| `PAYLOAD_TOO_LARGE` | 413 |
| `UNSUPPORTED_MEDIA` | 415 |
| `RATE_LIMITED` | 429 |
| `DEPENDENCY_UNAVAILABLE` | 503 |

A failed mutation never returns a successful response. Validation issues are bounded
paths/messages and must not contain credentials, raw personal data or provider secrets.

## Money and tax

Currency calculation uses bigint only. The shared schemas serialize signed decimal
strings; JavaScript floating point is never used for currency. Tax rates are integer basis
points. Each line tax is rounded half-up once, including negative credit amounts. Half-up ties
are resolved away from zero, so a negative half-cent rounds to the next lower cent (for
example, -0.5 cent becomes -1 cent); line nets/taxes are summed after that rounding. Penalty is the minimum of the contractual
cap and late whole calendar days multiplied by the daily amount. Every operation checks
the absolute `10^12` minor-unit bound and rejects overflow.

## Versioning

Contract and event names carry a version. Additive fields cannot change an approved
payload, plan hash, action meaning or event payload meaning without a new contract/event
version and a reviewed migration. Approval decisions bind the whole-plan hash; a new
revision invalidates prior decisions. F03 originally generated a declaration catalog with no paths. F04 adds the four
implemented auth paths, and F05 adds the sandbox, case-list/detail/history and evidence
read paths; later owners add their paths. The
`x-nexus-implementation-status` marker names the current controller scope rather than
implying that every declared schema has a live endpoint.

## State machines

The domain state machines and contract status vocabularies are kept identical by the F03
unit suite.

```mermaid
stateDiagram-v2
  [*] --> queued
  queued --> running
  running --> waiting_input
  running --> waiting_approval
  running --> waiting_dependency
  running --> blocked
  running --> budget_exhausted
  running --> completed
  running --> failed
  waiting_input --> queued
  waiting_approval --> queued
  waiting_dependency --> queued
  blocked --> queued
  budget_exhausted --> queued
  queued --> cancel_requested
  running --> cancel_requested
  waiting_input --> cancel_requested
  waiting_approval --> cancel_requested
  waiting_dependency --> cancel_requested
  blocked --> cancel_requested
  budget_exhausted --> cancel_requested
  cancel_requested --> cancelled
```

Case states are `new`, `investigating`, `needs_input`, `needs_approval`, `executing`,
`resolved`, `escalated`, `cancelled`. Terminal case states cannot return to active work.
Proposal and execution states are separate. A proposal status is not proof of execution.
Terminal document states do not regress.

```mermaid
stateDiagram-v2
  [*] --> draft
  draft --> pending_approval
  draft --> superseded
  draft --> expired
  pending_approval --> approved
  pending_approval --> rejected
  pending_approval --> superseded
  pending_approval --> expired
  approved --> superseded
  rejected --> [*]
  superseded --> [*]
  expired --> [*]
```

```mermaid
stateDiagram-v2
  [*] --> pending
  pending --> in_progress
  pending --> cancelled
  in_progress --> succeeded
  in_progress --> retryable_failure
  in_progress --> unknown
  in_progress --> permanent_failure
  in_progress --> cancelled
  retryable_failure --> in_progress
  retryable_failure --> cancelled
  unknown --> succeeded
  unknown --> permanent_failure
  unknown --> cancelled
  succeeded --> [*]
  permanent_failure --> [*]
  cancelled --> [*]
```

Document states are `uploaded`, `validating`, `extracting`, `needs_review`, `ready`,
`rejected`, `failed`.

## Action drafts and revisions

An `ActionDraftPlan` is a bounded AI-editable draft of one to six items. It contains only
target references, evidence IDs and closed action payloads, plus rationale. It cannot
express approval, approver roles, server-computed dependencies, base expected versions,
plan hashes, executable/proposal status, prices chosen from a model, supplier approval
flags or service credentials. Extra fields reject.

The server derives the immutable `ActionRevision`: stable item IDs, dependency DAG, base
expected versions, required roles, policy/config identity, aggregate impact and whole-plan
hash. The only deferred bindings are receipt-created entity IDs/versions and typed message
fact slots; there is no expression language or free interpolation. Execution state is a
separate record and cannot be written through the draft schema.

Closed action kinds are the ten in `packages/contracts/src/actions.ts`: internal note,
purchase order, message, invoice reconciled/hold, goods receipt, replacement shipment,
return authorization, credit-note draft and delivery-address change. Unknown kinds reject.

## Event registry

The envelope is strict: UUID event ID, nullable UUID causation ID, bounded correlation ID,
schema version `1`, ISO-UTC occurrence time, producer `api`/`worker`/`enterprise-sim`, and a
typed payload. F10 clarified that the correlation ID is a bounded identifier rather than a UUID
because HTTP requests and enterprise commands already use bounded correlation strings; event and
causation identities remain UUIDs. The registry accepts only these names:

- `nexus.case.created.v1`
- `nexus.case.completed.v1`
- `nexus.document.ready.v1`
- `nexus.workflow.resume.v1`
- `nexus.action.requested.v1`
- `nexus.knowledge.changed.v1`
- `enterprise.supplier.delay.v1`
- `enterprise.inventory.changed.v1`
- `enterprise.order.changed.v1`
- `enterprise.invoice.changed.v1`
- `enterprise.communication.created.v1`

Each registry entry declares its payload schema and allowed producers. Unknown names,
wrong producers and extra privileged fields reject. `case.completed` carries terminal run and trigger identities, terminal case version/status,
outcome evidence IDs and correlation. Enterprise change payloads identify entity type/ID/version, changed fields
and optional originating revision/item/receipt identity. Supplier delay carries supplier
and PO references plus optional existing document IDs; it never downloads an arbitrary URL.

Tool definitions declare a closed tool class, permission roles, scenario support, bounded
result/timeout/retry/budget values and a redaction mode with an allowlist. Gateway requests
carry the workflow and budget context; failures carry provider/model, attempt IDs, cost,
prompt/config revisions and redacted diagnostics alongside success responses.

## Workflow journal contracts (F11)

The declared `WorkflowRun` and `WorkflowStep` schemas remain the shared run/step shapes. F11
implements their durable backing tables and adds no HTTP route; F11B will expose bounded run and
SSE queries. Run statuses are the declared `queued`/`running`/`waiting_*`/`blocked`/
`budget_exhausted`/`completed`/`failed`/`cancel_requested`/`cancelled` set. Step statuses are
`pending`/`running`/`succeeded`/`retryable_failure`/`permanent_failure`/`waiting`/`cancelled`.

Each committed step attempt has a canonical input hash and output hash, a bounded redacted output
object, evidence IDs and model/policy/config/prompt revisions. The input hash covers definition
name/version, run ingress hash, step key and sorted dependency output hashes; a succeeded step is
reused only for the same hash. Attempts are immutable. A job claim has an owner, database-time
lease and monotonic fencing token; a commit with a stale token is rejected with a lease-lost
outcome, never a partial journal write.

Pure/read retries use `1s`/`5s`/`30s` for at most three attempts. External steps do not use the
generic retry path. A persistent wait stores a `WaitReason` and releases the lease. Unknown
workflow definition versions create a `blocked` run without a job; they do not silently fall back
to an older definition.

## Workflow control and terminal events (F11A)

`packages/contracts/src/run-control.ts` defines the control bodies. `RunResumeRequest` is a
discriminated union: `human_input`; `approval_completed` with the exact proposal/action revision;
and reserved `budget_extension` (not enabled in F11A). A dependency wait has no public resume
cause: only a validated child `case.completed` event with the exact trigger/version/sandbox can
release it. `RunCancelRequest` carries `operator_request`, `dependency_failure`,
`dependency_timeout` or `test`. `RunControlResponse` returns the run status, case status and a
deduplicated flag. Extra fields reject.

`POST /api/v1/runs/{runId}/resume` and `POST /api/v1/runs/{runId}/cancel` require a session,
same-origin CSRF and the operator role. Invalid bodies return validation errors; terminal,
duplicate, unrelated or unsupported wakes return `CONFLICT`; a missing run or active sandbox
returns not found/stale. The server derives actor and sandbox.

`nexus.case.completed.v1` uses the declared `CaseCompletedPayload`: case ID, terminal run ID,
terminal trigger event ID, terminal case version, terminal status (`resolved|escalated|cancelled`)
and up to 100 outcome evidence IDs; the envelope carries the correlation. It is emitted by the
worker only when the case reducer makes a real terminal transition, in the same transaction as the
case update and audit. Dependency matching uses the event sandbox, child case, trigger generation
and terminal version/status; stale or duplicate events do not wake. The event is not a workflow
root trigger and is marked processed by the dependency coordinator.

## Run read and SSE (F11B)

`GET /api/v1/runs/{runId}` returns `RunDetail`; `GET /api/v1/runs/{runId}/events/page` returns a
`RunEventsPage` with `after` (trace sequence, default 0) and `limit` (1-200, default 100). Both
require a session and resolve the active sandbox; an inaccessible run returns not found.

`GET /api/v1/runs/{runId}/events` is `text/event-stream`. Frames are
`id: <monotonic trace sequence>`, `event: step|status|text_delta|final|error`, `data: <validated
JSON>`. `Last-Event-ID` (or `after`) replays persisted rows after the sequence; the same event IDs
are never repeated. Heartbeats are `: heartbeat` comments every 15 seconds and are not audit or
trace rows. The stream is read-only: disconnect does not cancel the run; cancellation is the
explicit F11A POST.

Event data is a closed discriminated union. Step data carries step key/status/attempt/duration/
error/count; status data carries a bounded status string, nullable case status and wait reason;
final data carries terminal case status/version/evidence count; text deltas are provisional; error
data carries a bounded code. Raw prompts, model reasoning, provider payloads, credentials and
unmapped trace fields are not mapped into the stream. The mapper revalidates the persisted
allowlisted data and skips anything malformed.

## Durable case intake and events (F10)
## Durable case intake and events (F10)

F10 adds `packages/contracts/src/ingress.ts`. `CaseIntakeRequest` carries a title, nullable
summary and exactly one source variant: `text` with a bounded printable identity, `email` with a
printable message ID that the server lower-cases, or `document` with a UUID that must resolve to
an existing document. Until F15 has a document store, document references reject as `NOT_FOUND`;
text and email ID-only events are valid. `CaseIntakeResponse` returns the created `CaseDetail`,
the `nexus.case.created.v1` event ID, `queued: true` and whether the response was deduplicated.
`IdempotencyKey` is a required bounded header.

The registry remains closed and strict. Nexus outbox rows may carry only the six Nexus event
names with an `api` or `worker` producer; enterprise outbox rows may carry only the five
enterprise names with the `enterprise-sim` producer. `enterprise.communication.created.v1` now
requires exactly one recipient identity: `customerId` for a customer communication or
`supplierId` for a supplier communication. This keeps the payload truthful for the simulator's
supplier messages while preserving the customer communication shape.

The accepted event envelope and payload are stored in `nexus.event_inbox`; `dispatch_state`
starts at `pending` and F11 owns the transition to scheduled work. A duplicate event is
acknowledged without a second inbox row. Schema poison and wrong producer/exchange data produce
a bounded `dead_letters` record and a DLQ message, not a business retry.

## Enterprise reads and the tool registry

F09 adds `packages/contracts/src/tools.ts` as the single source of the enterprise read wire
shapes and the registry invocation context. The purchase-order, inventory, affected-order
and supplier-alternative response schemas are shared by the private simulator and the
application client; they are not duplicated in the adapter. Exact identifiers are
reference-shaped, money is a decimal string, versions are non-negative integers and every
nested list has a schema cap. Unknown fields reject.

The four registered read tools are `enterprise.get_purchase_order`,
`enterprise.get_inventory`, `enterprise.get_affected_orders` and
`enterprise.list_alternatives`. Each registry entry declares the existing closed tool name,
schema version, permission roles, read class, supported scenarios, maximum results,
timeout, retry flag, redaction allowlist and budget weight, plus argument/result schema
identifiers and byte bounds. Tool metadata is code-owned; callers cannot add a tool or
change a bound at runtime.

`ToolInvocationContext` carries the request and correlation IDs, sandbox ID, actor,
scenario, registered workflow step and the workflow-step tool allowlist. The registry
enforces the intersection of role permission, scenario support and allowlist before
executing. It then validates strict argument schema and byte bounds, executes through the
enterprise read port, validates the untrusted result schema, byte and item bounds, and
requires the result sandbox to equal the invocation sandbox. Rejections and successes emit
a bounded trace containing identifiers, tool class, outcome, error/cause code, retry
classification, duration, byte counts and item count only; argument values and result
payloads are not traced. Registry errors use the closed `TOOL_*` codes with generic
messages and never include arguments, result payloads or credentials.

The executor-only command client is declared separately from the read port and is not a
tool. No `enterprise.create_*`, `enterprise.send_*` or other write action can enter the AI
registry; unknown and side-effect names reject.

## UI and SSE

`UiDescriptor` is closed to `clarification_form`, `alternatives_table`,
`discrepancy_list`, `evidence_list` and `approval_summary`. Labels are bounded plain text;
field keys are registered-name shaped; actions are closed identifiers with UUID targets.
HTML, scripts, executable expressions, arbitrary links, style strings and undeclared keys
reject.

SSE envelopes use a monotonically increasing non-negative ID and the closed event names
`step`, `status`, `text_delta`, `final`, `error`. Text deltas are explicitly provisional.
Only a final schema-validated result is actionable; disconnected browsers do not cancel a
run and private reasoning is never a stream payload.

## OpenAPI and verification

`node tools/generate-openapi.mjs` generates `docs/openapi.json` from the same Zod schemas;
`--check` verifies drift. `pnpm docs:check` runs that check. Recursive JSON-bearing
components are converted from the same Zod schemas with Zod's JSON Schema exporter and
merged as components; no hand-maintained duplicate DTOs are used. The F03 suite compiles
API/event examples, exercises money/tax/penalty vectors, canonical-hash ordering and
state-machine failures, and verifies that a draft cannot carry approval/execution fields.

Boundary enforcement: `packages/contracts` may import only Zod; `packages/domain` is pure
and may not import Nest, ORM/DB or model SDK packages. The checked-in invalid boundary
fixture covers a domain import of Nest and a domain import of a model SDK.

## Action proposal contracts (F12)

`packages/contracts/src/policies.ts` defines the strict policy bundle document:
`schemaVersion`, `policyId`, `revision`, canonical text path/hash, supply finance threshold,
approval TTL, the single low-risk automation entry and the enabled action kind subset. It is a
closed schema: unknown keys reject. Semantic validation in
`packages/domain/src/policies/action-validation.ts` additionally enforces the northstar identity,
canonical file hash, hard threshold/TTL ceilings, supported handlers and the note-only
automation allowlist. There is no generic policy expression or runtime role grant.

`packages/contracts/src/actions.ts` now also declares:

- `ActionProposalCreateInput`: a closed `ActionDraftPlan`; the case comes from the path. It cannot
  carry status, roles, decisions, dependencies, expected versions, hashes or aggregate money.
- `ActionProposalEditInput` and `ActionProposalEditItem`: rationale and every existing item ID
  plus only target, evidence IDs and payload. Unknown forged fields reject; item IDs must be
  unique and must match the current revision.
- `ActionProposalDetail`: the current proposal plus the immutable revision, including required
  roles, aggregate EUR impact, policy revision, plan hash, author and expiry.
- `ActionProposalListResponse`: bounded newest-first proposal details for one case plus a
  nullable `nextCursor` continuation token.
- `RevisionPreconditionSchema`: the `If-Match` positive integer revision form.

`POST /api/v1/cases/{caseId}/proposals` requires a UUID `Idempotency-Key` header, creates
revision 1 in `pending_approval`, and replays the original result for the same key/body or
returns `IDEMPOTENCY_MISMATCH`. `GET /api/v1/cases/{caseId}/proposals` lists current revisions
with `nextCursor` pagination.
`PATCH /api/v1/proposals/{proposalId}` requires `If-Match`, supersedes the whole `draft`,
`pending_approval` or `approved` unexecuted revision and creates the next one; `GET` reads the
current revision. The OpenAPI paths are generated from these schemas. Stale concurrency returns
`STALE_STATE`; a second open procurement plan per case returns `CONFLICT`. A pending or approved
revision is never an execution authorization. See [ACTIONS.md](ACTIONS.md).

## Human decision contracts (F13)

`ApprovalDecision` now includes the filled `role`, `state` (`active|superseded`) and revision
`expiresAt`; every decision also carries the whole revision ID, plan hash, required roles, actor,
reason and decision time. `ApprovalDecisionRequest` contains only the expected `actionRevisionId`,
`planHash` and optional bounded reason. The server derives the decision, role and status.

`ApprovalDecisionResult`, `ApprovalQueueItem` and `ApprovalQueueResponse` expose the current
authoritative proposal/revision plus filled and missing slots. `ActionRevision` now exposes its
`policyContentHash`; approval additionally rejects a revision whose policy identity is not the
current bundle. `ActionRevisionRequestInput` is the
same exact revision/hash binding for clarification and reanalysis; `ActionRevisionRequest` records
kind, state, actor, bounded reason and optional wait run. `NoActionInput` is a bounded reason and
`NoActionResponse` records the resolved case version, actor and time; no-action requires an active
workflow run. `ApprovalPreflight` is the F13A handoff: exact revision/hash, policy identity,
required/filled/missing roles, expiry and execution state.

Routes are `GET /api/v1/approvals`,
`POST /api/v1/proposals/{proposalId}/approve|reject|clarification|reanalyse` and
`POST /api/v1/cases/{caseId}/resolve-no-action`. All mutation POSTs require UUID
`Idempotency-Key`; decision/request routes use the server-selected role and current database roles.
The OpenAPI paths and components are generated from these schemas. See [ACTIONS.md](ACTIONS.md).

F73 adds a viewer-scoped observational projection:
`ActionProposalProgress` (`packages/contracts/src/action-progress.ts`) carries the active sandbox
ID, the database `asOf`, the current `ActionProposalDetail` verbatim, canonical filled and missing
roles, a separate `approvalExpired` flag and up to six planned item summaries with an optional
persisted receipt ID, time and enterprise result. Filled roles come from active approve decisions
matching the current sandbox, proposal, revision ID and plan hash; queue membership is never
evidence of a role or an effect. Receipt entries exclude full receipt bodies, approval actor
identities and evidence payloads. The route
`GET /api/v1/proposals/{proposalId}/progress` requires a viewer session and an active sandbox,
returns the standard 400/401/403/404/503 problems and `Cache-Control: no-store`, and is a
read-only snapshot: it performs no expiry, audit, trace, model or command write. The projection is
information, never execution authorization.

## Structured extraction additions (F17)

`packages/contracts/src/documents.ts` adds the closed extraction vocabulary: document kinds,
extraction field names (`supplier_name`, `purchase_order_number`, `invoice_number`, amounts,
dates, currency, description), `DocumentExtractionField`, immutable
`DocumentExtractionRevision`, and `DocumentExtractionCorrectionRequest`. Field sources reuse the
existing `FieldSource` contract (`documentVersionId`, page, start, end, optional bbox) from
`evidence.ts`; offsets are exact indexes into the stored page text.

`packages/contracts/src/ai-outputs.ts` registers `document.extraction.v1` for the `extract` role and
`document.vision_field.v1` for the `vision` role. The extraction model output carries only
`{ page, start, end }` spans; the server binds the document version
and rejects extracted values without a source. `document.classification.v1` remains the classify
schema. The correction request contains a top-level reason and per-field reasons; `If-Match`
carries the expected immutable revision number. The resulting revision exposes the request-level
`requestReason` and stays nullable for model-authored revisions.

F26 extends the extractor result contract: `ExtractedPage` may carry
`words: [{ text, start, end, confidence, bbox }]`, where the offsets are exact code-point spans
into the page text and the contract rejects a span that does not equal the word text or overlapping
boxes. `DOCUMENT_PARSER_VERSION` is `f26-ocr-v1`. The new review reason codes are
`LOW_OCR_CONFIDENCE`, `OCR_FAILED`, `OCR_TIMEOUT`, `VISION_PRICING_UNKNOWN` and `VISION_UNAVAILABLE`;
the existing `OCR_REQUIRED` still marks a low-text page when no OCR engine is available. The model
message content union also admits `{ kind: 'image_data', mediaType, base64 }` (bounded to eight MiB
of base64) so a selected page crop is transmitted to the vision route; `image_ref` remains the
document/page reference variant.

## Knowledge contracts (F18)

`packages/contracts/src/knowledge.ts` declares the closed knowledge vocabulary:
`KnowledgeDocumentKind` (`policy` or `informational`), `KnowledgeVersionState` (`draft`,
`published`, `superseded`, `withdrawn`), the version/document views, the chunk locator
(`sourcePath`, `headingPath`, code-point `startOffset`/`endOffset`) and the retrieval chunk
(`id`, `documentVersionId`, `policyBundleVersion`, `text`, `locator`, `score`, `evidenceId`).

`KnowledgeIngestRequest` accepts only a registered fixture path, a kind, an optional policy ID
for policy documents and an optional effective time. `KnowledgeSearchRequest` bounds the query
to 500 plain-text characters, the limit to six and accepts policy ID, kind and effective-time
filters. `KnowledgeSearchResponse` is `{ mode: 'lexical', queryId, noEvidence, chunks }`; an
empty result is explicit and never fabricates a citation. `KnowledgePublicationResponse`
returns the current document/version, the committed retrieval generation, whether the state
changed and the IDs of proposals expired by a policy change. `KnowledgeRevokeRequest` carries
an optional version ID and a bounded reason. `KnowledgeListResponse` is cursor-paginated.

The evidence contract adds `knowledge_chunk`; each published chunk writes one same-sandbox
evidence row whose locator pins the knowledge version and exact span, and whose captured facts
keep the heading path and text. The OpenAPI paths are `GET /api/v1/knowledge`,
`POST /api/v1/knowledge`, `POST /api/v1/knowledge/{documentId}/publish`,
`POST /api/v1/knowledge/{documentId}/revoke` and `POST /api/v1/knowledge/search`. See
[KNOWLEDGE.md](KNOWLEDGE.md).

## Demo launcher contracts (F23)

`packages/contracts/src/demo.ts` declares the demo launcher and cost vocabulary. `DemoScenario` is
the closed scenario description: bounded ID/title/description, expected situation, capabilities,
the authored replay baseline `mode: 'replay'`, a `DemoCostLabel` whose basis is `replay` and
micro-USD amount is `"0"`, the fixture document filename/media type/hash, supplier and
purchase-order reference, and an explicit launchable/unavailable reason. The live side is a separate
`DemoLiveCost` that carries the catalog-level allowance plus explicit enabled/disabled reasons; the
per-operation hard ceilings are the sibling `operations` array of `DemoCostPreviewSchema`, where each
entry carries `operationKind` and `hardCapMicrousd`. The catalog-level USD 5 figure is a demo-library
evaluation allowance, never a workflow cap. The actual Replay/Live
choice, preview, maximum and consent come from the shared execution contracts in
`packages/contracts/src/execution.ts` (F83/F84), not from a mutable catalog mode. `DemoCatalogScenario`
adds the latest `DemoLaunchStatus`; `DemoCatalogResponse` carries the replay baseline, simulated
business date, active sandbox, scenarios, the validated `tours` and rejection-only
`DemoSecurityVariant` entries. The catalog never claims a prewritten resolution.

Manifest version 3 owns `tours` instead of authored `guidedPaths`. Each `DemoTour` has one of the
four stable ids, a launch, customer-case or no binding, declared accounts, prerequisites and 2-12
steps. A step carries a closed symbolic target, required role, action kind, five bounded
explanation fields, capability tags, look-for entries, closed anchors, a completion condition and
optional entry/applicability/wait conditions; tour text rejects HTML, Markdown links and control
characters. The loader fails closed on unknown ids, roles, tabs, anchors, templates or accounts,
wrong-family targets, binding mismatches, dynamic-approval tours without both approver accounts,
and the preserved fixture/pricing checks. Account declarations come from
`fixtures/users/roles.json`; credentials are never read. The response carries `tours` only: the
temporary `guidedPaths` compatibility projection and its old schemas were removed in F80, so no
guided path is authored or generated separately. Tour targets are closed symbolic screens (no href,
URL, selector or query key in manifest data); the browser resolves them to exact `/`, `/demo#…`,
`/approvals?proposal=`, `/cases/:id?tab=…` and `/documents/:id` destinations from validated IDs.
Anchors are a closed `TourAnchorId` registry with a per-screen/per-tab allowed map, and all
placement goes through the shared `data-tour-anchor`/`data-tour-anchor-key` attributes rather than
prose or parameterized CSS.

`DemoLaunchResponse` returns the launch, scenario, case, document and case-created event IDs,
current case status, nullable latest run ID/status, a deduplicated flag and the creation time.
The body is not authoritative: the launcher resolves the active sandbox server-side, uploads the
manifest fixture through the ordinary document intake service, creates the case through ordinary
case intake and leaves the workflow to the shared journal.

Routes are `GET /api/v1/demo/scenarios` (viewer) and
`POST /api/v1/demo/scenarios/{scenarioId}/launch` (operator, CSRF, UUID `Idempotency-Key`).
An identical key returns `200` with the original result; a new key targeting an already bound
mutable fixture, a changed scenario for the same key or a retired sandbox returns `409`. Unknown
scenarios return `404`; non-launchable rejection fixtures and invalid keys return `400`. OpenAPI
components/paths are generated from these schemas. See [DEMO.md](DEMO.md).
