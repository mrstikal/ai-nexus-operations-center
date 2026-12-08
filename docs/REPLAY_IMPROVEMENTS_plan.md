# Demo Replay Walkthrough Player — Implementation Plan

Status: **planning complete; implementation has not started**. Planning date: 2026-12-06.
Repository inspected at `37f5c33`. Foundation: [REPLAY_IMPROVEMENTS.md](REPLAY_IMPROVEMENTS.md).
The independent audit and planning checks are recorded in section 11.

This document defines proposed implementation work. Creating it does not authorize implementation,
paid model calls, deployment, sandbox reset, or product acceptance. The historical F70 acceptance
is a separate matter and is neither inferred nor changed here. Application code is unchanged by
this planning task.

## 1. Project Overview and Objectives

Replace the static `/demo` guided-path lists with a persistent, non-modal Demo Tour Player. Every
step identifies its exact screen, records and tab; explains the operation; keeps progress visible;
and observes actual workflow state. The user performs every business action through the existing
application controls.

Four tours retain their existing ids: `overview-60s`, `supply-5m`, `reconciliation-5m`,
`customer-5m`. Initial content has 3, 9, 7 and 8 steps respectively. Back, Next, Jump, Show me,
reload and account switching work in one browser tab. Non-happy outcomes remain explicit.

### 1.1 Evidence and corrections to the proposal

The following are observations from source inspection, not newly executed runtime tests:

| Source | Observed behavior and consequence for this plan |
| --- | --- |
| `packages/contracts/src/demo.ts`, `packages/application/src/demo/catalog.ts` | Manifest version 2 and strict `guidedPaths` schemas; pricing snapshot validation is coupled to the catalog. Migrate content without changing pricing. |
| `apps/web/src/features/runtime/runtime-shell.tsx`, `packages/ui/src/shell.tsx` | Shells are rendered by individual pages. `ShellSandbox` currently omits `id`. A persistent root provider needs a session/sandbox bridge and an optional shell overlay slot. |
| `apps/web/src/features/cases/case-workbench.tsx` | Local `Tap` omits the existing C keys; tab availability depends on loaded artifacts. Deep links must survive asynchronous loading and subsequent query changes. |
| `apps/web/app/approvals/page.tsx`, `apps/api/src/approvals/controller.ts` | The approval queue is restricted to approvers. A viewer sees an existing role-boundary explanation, not an empty queue. Overview content must explain that truthfully. |
| `packages/db/src/repositories/approvals.ts` (`listApprovalQueue`) | The queue excludes an actor after their decision. Even a `caseId` filter cannot prove that actor's role was filled. Do not use absence from the queue as completion. |
| `packages/contracts/src/actions.ts`, `packages/contracts/src/run-events.ts`, `packages/contracts/src/cases.ts` | Proposal detail has no decision summary; run step summaries have no receipt payload; case history has no typed receipt id. Add one bounded read projection rather than infer receipts from prose or a completed run. |
| `packages/db/src/schema/executions.ts`, migrations `0009_approvals.sql` / `0010_executions.sql` | Decisions, executions and receipts already exist and `nexus_api` already has SELECT. No schema migration or additional write grant is needed. |
| `packages/application/src/documents/correct.ts`, `tests/e2e/f35-documents.spec.ts` | Saving a B correction does not itself resume the run. The real **Resume workflow** control is required. B step 3 includes both actions; the player does neither. |
| `apps/web/src/features/customer/request-intake.tsx` | Eight existing template ids live in the web module. `damaged-item` is explicitly an escalation example. Recommend `return` for the successful C walk; retain honest handling of every template. |
| `apps/web/app/sign-out-button.tsx` | Sign-out uses CSRF and POST logout and preserves sessionStorage. Reuse this auth component; tour code never obtains a CSRF token. |
| `tools/lib/phase.mjs`, `tools/run-phase.mjs`, `tools/check-docs.mjs` | Stage ids must have the F-number format; docs checking compares the original 74-stage plan with its manifest. Use an additional manifest and the existing standalone suite runners, not an unregistered selector or an edit to the original plan. |

## 2. Requirements and Scope

### 2.1 Requirement traceability

`E` denotes an explicit requirement in the foundation; `D` denotes a derived technical requirement
needed to make it work in the inspected repository. Proposed design choices are in section 3;
none is presented as an already approved or implemented architecture.

| ID | Requirement and foundation reference | Owning phases |
| --- | --- | --- |
| E01 | Orientation: tour, step, title, progress, state, on/off-screen indicator everywhere authenticated (§3 G1, §5.3) | F77, F79 |
| E02 | Back/Next/Finish/Jump, prerequisite guidance, browser-history semantics, no automatic navigation (§5.4) | F74–F77 |
| E03 | Exact symbolic destinations, same-page scroll, UUID/query validation, evidence precedence (§5.5) | F71, F74, F75, F79 |
| E04 | Five explanation fields, capability tags, plain text, disclosures, stuck hints (§1, §5.3) | F71, F72, F76, F77, F80 |
| E05 | A/B binding from latestLaunch; C capture and explicit fallback; reuse one-shot scenarios (§5.6) | F75, F76, F77 |
| E06 | All seven step states, completion/applicability unions, real outcomes (§5.7) | F71, F73, F76, F77 |
| E07 | Bounded visible-only polling, backoff, idle zero requests, manual retry (§5.7, §8) | F75, F76, F80 |
| E08 | Smart-resume suggestion, never a forced jump (§5.8) | F76, F77 |
| E09 | Required role/accounts, role mismatch, dynamic missingRoles, viewer guidance (§5.9) | F71–F73, F76–F78 |
| E10 | Navigation/reload/login continuity; per-tab validated id-only storage; reset discard (§5.11) | F75, F78 |
| E11 | Closed anchors, scoped keys, bounded retry, Show me, missing-anchor fallback (§5.10) | F71, F74, F79 |
| E12 | Start/Resume/Restart, previews, prerequisites, end card, reset pointer (§5.12) | F72, F77, F80 |
| E13 | Manifest v3, four tours, strict schemas, all loader rejection rules, unchanged cost block (§6.1–6.2) | F71, F72 |
| E14 | Tours in catalog/OpenAPI; contracts and demo docs current; one source of content (§6.3, §7) | F72, F73, F80 |
| E15 | GET-only tour reads; no business commands; actual screens; authority/mode/conflicts unchanged (§3.2, §8) | F73, F75–F80 |
| E16 | Landmark/skip link, focus/Escape, one polite live region, text progress, 44 px controls, reduced motion (§9) | F77, F79, F80 |
| E17 | Desktop dock, mobile sheet ≤60vh, bottom padding, collapse after mobile navigation, assistant coexistence (§5.3) | F77, F79 |
| E18 | Four complete content sequences, A conditional finance, C conditional Links, honest alternatives (§10) | F72, F76, F80 |
| E19 | Unit/API/real-worker browser tests; affected F21/F22/F23/F44/F47/F55/F70 regressions (§11–12) | F71–F80 |
| D01 | Viewer-safe revision-specific approval/receipt projection, independent of queue pagination | F71, F73 |
| D02 | Session epoch, stale-response rejection, sandbox identity recheck, storage-unavailable fallback | F75, F76, F78 |
| D03 | Separate correction/input evidence semantics; explicit B resume; revision invalidation | F71, F73, F76, F80 |
| D04 | Supplemental test manifest without altering original phase acceptance or creating future test dependencies | F71–F80 |
| D05 | Real receipt display on final case screen; root-provider/shell/assistant bridge | F73, F75, F77, F79 |

All foundation §13 questions are settled in sections 3 and 6. The proposal's R1–R6 decomposition
is refined into ten smaller phases; no requirement is deferred merely to preserve those six ids.

### 2.2 Included and excluded

Include the four tours, all described controls/states, existing A/B/C workflows and their guarded
screens, a small read projection, deep links, anchors, documentation and targeted tests. English
product text and technical artifacts; Czech phase reports.

Exclude server-side tour persistence, analytics, new workflow/executor/model calls, new live
capabilities, third-party tour libraries, browser-driven fault injection, hidden reset, automatic
business commands and automatic step navigation. Presentation mode, cross-device progress, tour
authoring UI and localization remain future work. The optional login `returnTo` is deliberately
excluded: the current `/` landing plus an explicit Continue control fulfills continuity without
adding a redirect contract.

## 3. Architectural Decisions and Rationale

| Decision | Specification and rationale |
| --- | --- |
| A01 — Owned React dock | Root client provider, shell-owned overlay, ordinary React components and CSS. No modal/backdrop/iframe/library. Real controls remain accessible. |
| A02 — One content source | Manifest v3 owns `tours`. A temporary `guidedPaths` response is generated from tours for the old UI, never authored separately. Remove it in F80. |
| A03 — Client progress only | Zod-validated sessionStorage `nexus.demoTour.v1`, scoped to the current sandbox and tab; no database progress, user profile or URL progress token. |
| A04 — Existing reads plus one projection | Existing catalog/case/run/document reads supply workflow facts. New `GET /api/v1/proposals/:proposalId/progress` supplies current-revision roles and persisted receipt summaries. A queue filter is insufficient because queue membership is actor-specific. |
| A05 — No extra authority | New projection requires viewer and active sandbox checks. Existing command/auth guards, immutable revision approval, conflict behavior and simulator boundary stay authoritative. GET never runs invalidation, preflight mutations or model calls. |
| A06 — State and observation separate | Manual Next records only manual observation completion. All business checkpoints are recomputed from server reads; visits, elapsed time, DOM notices and queue disappearance never establish success. |
| A07 — Pin revision identity | Track proposal id and current revision id. Editing or replacing a revision invalidates role/proposal/execution-derived display state and applicable finance decisions. Re-read before suggesting another approval step. |
| A08 — Polling without SSE | One cancellable scheduler per active provider; existing workbench SSE continues independently. No new SSE connection or global query-cache dependency. |
| A09 — Explicit auth delegation | Switch account embeds the existing SignOutButton with an alternate label and lifecycle callbacks. That component owns CSRF/logout. Auth POST is a user-triggered authentication exception to GET-only tour observation, never a business action. |
| A10 — Reuse guarded overview screen | The overview's approval step works for viewers by highlighting the existing role-boundary explanation. Do not expose the queue to viewers or label the blocked screen as an empty queue. |
| A11 — Existing fixtures determine copy | B includes explicit Resume workflow. C defaults to recommending `return`; damaged-item, unsupported, unknown identity and billing waits have honest alternate guidance. No fixture or business-policy change is part of this plan. |
| A12 — Separate verification namespace | Reserve F71–F80 for this plan in `tools/replay-phase-checks.json`; leave `tools/phase-checks.json` and the original plan untouched. Run suites with `--manifest`; do not call the existing full phase gate for this supplemental manifest because its child commands currently omit that argument. Recorded exception (F80 review): F80 deletes `apps/web/src/features/demo/guided-path.tsx`, so the original F55 artifact entry is repointed from that file to `apps/web/src/features/tour/tour-library.tsx`; otherwise `pnpm verify:phase F55` and any range containing F55 would permanently fail artifact validation. No other original-manifest entry may change. |

These are finalized planning choices within the requested scope. They are not historical user
acceptance claims. Once implementation is authorized, acceptance follows AGENTS.md automatically:
all executable criteria must pass and no Critical/High finding may remain. No phase in this plan
requires a separate human acceptance sentence. A human-only observation is `NOT RUN` with its
reason; a failed automated criterion is a defect to fix, never an accepted limitation.

## 4. Technology Stack and Dependencies

Use the versions already pinned in `package.json`, `apps/web/package.json`, `.nvmrc` and the
workspace lockfile: Node 26.13.1, pnpm 12.23.0, TypeScript, Next App Router, React, Zod, NestJS,
Drizzle/PostgreSQL, Vitest, Playwright and the existing axe helper. These are repository pins,
not claims about the newest available releases. No new npm dependency, service, environment
variable, migration, model configuration or external integration is required.

Before implementation commands, select the installed pinned Node through nvm. Use the existing
same-origin Next API proxy; browser requests carry only the existing session cookie. Test runners
own isolated PostgreSQL/Valkey resources. Real replay browser suites additionally start the existing
simulator, extractor and worker using the F65/F70 helper pattern. Never reset a developer's active
sandbox for a test. Keep replay inference cost zero and existing live-unverified labels intact.

## 5. Application Structure

Existing paths below were inspected or located in the repository. Paths marked **new** are to be
created in their owning phase, not during planning.

| Boundary | Files and responsibility |
| --- | --- |
| Shared wire contracts | Existing `packages/contracts/src/demo.ts` for tour vocabulary/schemas; **new** `packages/contracts/src/action-progress.ts` for the projection; **new** `packages/contracts/src/customer-templates.ts` for template id enum only; export through existing `packages/contracts/src/index.ts`. |
| Manifest admission | Existing `fixtures/scenarios/manifest.json`, `packages/application/src/demo/catalog.ts`; schema parse then semantic cross-reference validation and existing source/pricing checks. |
| Read projection | **New** `packages/application/src/actions/progress.ts`, `packages/db/src/repositories/action-progress.ts`, `apps/api/src/proposals/progress-controller.ts`; wire through existing proposals module/tokens and package exports. |
| Pure player logic | **New** `apps/web/src/features/tour/{tour-storage,tour-state,tour-targets,tour-bindings,tour-conditions,tour-polling,tour-reader}.ts`. Storage, reducer, resolution, scoped snapshots, pure evaluation and scheduler are separate responsibilities. |
| React integration | **New** `apps/web/src/features/tour/{tour-provider,tour-session-bridge,tour-dock,tour-library,tour-login-banner,tour-anchors}.tsx`. Provider persists at root; shell bridge supplies authenticated context; UI contains no command client. |
| Real screen integrations | Existing runtime shell, AppShell, case and approval pages/components, document correction/view, demo launcher/catalog, customer launcher, dashboard and assistant panel. Add targets/anchors and receipt summaries without moving business actions into the player. |
| Verification | **New** `tools/replay-phase-checks.json`, focused `tests/unit/f71-*` through `f76-*`, `tests/integration/f72-*` / `f73-*`, `tests/e2e/f74-*` through `f80-*`, and `tests/helpers/tour.ts`. Existing regression suites retain their original manifest ownership. |

Keep `@nexus/ui` independent of the application feature: AppShell receives optional React slots and
layout flags only. Application and DB modules never import web modules. Add explicit subpath exports
for the two new application/DB adapters in their existing package.json files; the browser imports
only `@nexus/contracts` and `@nexus/ui`, never application/DB code.

## 6. Shared Technical Specifications and Contracts

This section is authoritative for interfaces reused across phases. Foundation §10 supplies the
initial explanation text; the tables in §6.8 settle stable ids, completion and observed UI corrections.

### 6.1 Tour vocabulary, schema and loader

Define these exports in `packages/contracts/src/demo.ts` before consumers use them:

- `DemoTourIdSchema`: exact enum of the four tour ids.
- `DemoTourStepIdSchema`: `/^[a-z0-9][a-z0-9-]{0,59}$/`.
- `CaseTabSchema`: `overview`, `alternatives`, `reconciliation`, `evidence`, `verification`,
  `memory`, `history`, `trace`, `actions`, `resolution`, `communication`, `links`.
- Roles reuse the existing `RoleSchema`; no role implication or admin-as-operator shortcut.
- `CustomerTemplateIdSchema` is defined once in new `customer-templates.ts`: `delivery-status`,
  `late-delivery`, `return`, `damaged-item`, `billing-discrepancy`, `address-change`, `unsupported`,
  `unknown-customer`. Type the existing web template ids with it; keep template data in the web.
- Capability tags: `ai`, `deterministic`, `human_control`, `simulated_effect`, `safety`.
- Closed `TourAnchorIdSchema` and per-screen allowed-anchor map as specified in §6.9.

`TourTargetSchema` is a strict discriminated union on `screen`: `dashboard`, `demo.catalog`
(optional launchable scenarioId), `demo.customer` (optional CustomerTemplateId), `approvals.queue`,
`approvals.proposal`, `case` (required CaseTab), `document`,
`cases.list`, `documents.list`. No href, arbitrary selector, URL, script or query key in manifest data.

`TourCompletionSchema` is a strict union:

| kind | Additional fields | Meaning |
| --- | --- | --- |
| `manual` | none | User visited and pressed Next/Finish on an observation step. |
| `launch_recorded` | none | The bound launch scenario has server latestLaunch in the current sandbox. |
| `customer_case_bound` | none | Validated customer case binding exists. |
| `run_status` | nonempty unique `in: WorkflowStatus[]`, optional `waitReasonKind` from `human_input/approval/dependency/budget` | Actual current run matches; use the structured waitReason kind, not an arbitrary prompt string. |
| `case_status` | nonempty unique `in: CaseStatus[]` | Actual bound case matches. |
| `proposal_status` | nonempty unique `in: ActionProposalStatus[]` | Current pinned proposal/revision matches; historical replacement cannot satisfy it. |
| `role_filled` | `role` restricted to `approver_ops/approver_finance` | Projection records an active approve decision for this revision/hash/role. |
| `human_input_recorded` | `source: document_correction/case_input`; `resumeRequired: boolean` | B uses exact corrected invoice evidence plus resume; C uses the bound case's persisted input. See §6.5. |
| `execution_recorded` | none | Every enterprise item of the pinned revision has a matching succeeded execution and persisted receipt; at least one such item exists. |

`TourApplicabilitySchema`: `role_required_by_revision` with approver role, `variant_is` with a
nonempty unique CustomerTemplateId array, or `link_present`. Unknown and false are distinct.
Unknown facts never cause a skipped step. Show prerequisites/unavailable state as appropriate,
except verified pending secondary creation uses waiting_system under §6.5 rule 3.

`DemoTourStepSchema` follows foundation §6.1 with the same bounded title/action/context/purpose/
demonstrates/lookFor arrays and 2–12 steps per tour. `lookFor` has 1–4 entries; anchors have 0–4.
`entryWhen` uses the non-manual completion union. `waitHint` adds required `maxWaitSeconds` in
30–1800, with `slowAfterSeconds` 10–600 and strictly less than maxWaitSeconds. Initial content uses
30 s slow / 180 s maximum for system waits. All objects are strict and arrays reject duplicates.
Tour `accounts` permits up to five entries so the full five-role catalog is representable; shipped
tours use only the three actual demo usernames. Content is rendered as React text nodes.

Add optional `approvalRoleSource: 'missing_roles'` to `DemoTourStepSchema`; omission keeps the
fixed `requiredRole` behavior. Admit this flag only for `actionKind=approve`, target
`approvals.proposal`, completion `proposal_status` with exactly `in: ['approved']`, and a nominal
`requiredRole` of `approver_ops` or `approver_finance`. The flag selects the next required role from
the current revision's observed `missingRoles` as specified in §6.5; it grants no approval authority.

Use a tour-specific bounded plain-text validator: reject any `<` or `>`, Markdown link syntax
including image/reference link forms, C0 control characters and DEL. Do not weaken existing global
plainTextSchema or assume it already enforces this stronger tour rule. Dynamic status/roles are
separate text nodes; do not build a generic template interpreter. Foundation `{missingRoles}` style
markers are explanatory notation, not literal strings to leave in the shipped manifest.

Manifest v3 replaces authored `guidedPaths` with `tours`. Loader checks:

1. Exactly the four required tour ids, unique step ids within each tour; ids are scoped by tour.
2. Strict structural parse and all bounds before semantic validation.
3. A/B launch binding references an existing available launchable A/B scenario, never a security,
   rejection or guided-fault variant. A/B `demo.catalog` scenario targets must match that binding.
4. Customer templates are from the shared enum; runtime web-template parity is tested without a
   backend import of React code. Target/template/applicability references are consistent with binding.
5. Binding-required targets/conditions only appear in compatible tours. Document correction is B
    only; customer input is C only. A case/document/proposal target in overview is rejected.
   Validate the `approvalRoleSource` target/action/completion compatibility defined above.
6. Supply allows overview/alternatives/evidence/verification/memory/history/trace/actions;
   reconciliation additionally allows reconciliation; C allows overview/resolution/communication/
   links/evidence/verification/memory/history/trace/actions. Runtime availability is checked separately.
7. Anchors are closed and allowed for their target screen/tab; a keyed anchor uses only validated
   scenario/template/tab ids. No parameterized CSS selector comes from prose.
8. Account usernames are read from `fixtures/users/roles.json`, exist and hold the declared role.
    Each required step role has a declared account; viewer maps to `operator` with viewer role.
   A tour using `approvalRoleSource=missing_roles` declares accounts for both `approver_ops` and
   `approver_finance`, covering every supported role the current revision may require.
   Accounts are unique by declared role; the same username can appear for multiple roles that it
   actually holds. Do not require separate usernames for the operator and viewer entries.
9. Preserve every existing fixture hash/cross-reference/provenance/security/pricing validation.
   The manifest cost block and `config/pricing.snapshot.json` remain byte-for-byte unchanged.

F72 adds `tours: DemoTour[]` to the catalog response, preserving the existing fields. Until F80,
generate `guidedPaths` from tours: labels = titles, description = context bounded to 400 UTF-16
units without splitting surrogate pairs, static fallback paths from the target registry
(`/cases`, `/documents`, `/approvals`, `/demo`, `/`). Parse its output through DemoGuidedPathSchema. This adapter is for
the old panel only; it is never used by player navigation. F80 removes the adapter, obsolete schemas,
method and panel after all consumers/tests use `tours`. Regenerate OpenAPI in both phases.

### 6.2 Exact destination resolution and page behavior

Pure interface:

```ts
type ResolvedTourTarget =
  | { kind: 'available'; path: string; anchorId: TourAnchorId | null; anchorKey: string | null }
  | { kind: 'unavailable'; reason: string; prerequisiteStepId: string | null };
resolveTourTarget(step: DemoTourStep, binding: TourBinding): ResolvedTourTarget;
```

Build paths from typed records, never accept or normalize an arbitrary URL. UUID-validate every
case/document/proposal/evidence/run id. Construct query strings with URLSearchParams. Generated
destinations are exactly `/`, `/demo` with a registered hash, `/approvals` optionally `?proposal=UUID`,
`/cases/UUID?tab=ENUM` (optionally `&customerTemplate=ENUM` for a validated C binding),
`/documents/UUID`, `/cases` and `/documents`. For C case targets, including `case(actions)`, add
`customerTemplate` whenever the bound `customerTemplateId` is non-null and allowed by the tour;
derive it only from that binding and validate it with `CustomerTemplateIdSchema`. An explicitly
selected existing C case with no known template omits the parameter rather than guessing one.
No protocol-relative paths, external origins, backslashes, encoded separators, unknown query keys
or raw hash strings. `customerTemplate` is a closed capture/prefill parameter, never a claim value or
authority to bind a case. This iteration does not generate evidence-specific tour destinations or
store an evidenceId binding. Existing external case links with `?evidence=UUID` remain supported
by the page with their current precedence.

Case page accepts a single `tab` string, parsed through CaseTabSchema. Invalid/duplicate query
values fall back to overview; a valid evidence UUID takes precedence and opens Evidence as today.
After loading the actual tabs, apply the requested available key; an unavailable key falls back
with an inline notice. Preserve a pending request through loading so a B report tab can become
available after its artifacts load. Query changes for the same case must update the tab; remove the
unsafe `Tap` cast and use the shared CaseTab type. Avoid resetting a user's chosen tab on every
background refresh: reapply only on changed query or when the selected tab ceases to exist.

The case page also parses a single `customerTemplate` through `CustomerTemplateIdSchema` and passes
it to the existing intake form. Invalid or duplicate values become null and never select a template;
they do not override valid tab/evidence selection. Next, Back and reload retain the bound template
through generated C case destinations, so first mounting the intake still supplies its normal
prefill. Persist only the template id, never draft form values or customer data.

Approval page parses single `proposal` UUID and passes `initialProposalId` to ApprovalCenter. A
valid deep-link selection wins over the queue's default first row, independent of queue page or
whether the actor already approved. Load detail with the existing GET route and refresh on query
change. Foreign/missing ids show existing 403/404 detail feedback. Superseded/expired/rejected
details are read-only with explicit stale feedback, not automatically replaced or presented as a
fresh approvable revision. Clear old detail/evidence immediately and reject late response races.

On the current page, programmatic navigation selects the exact requested tab/proposal if needed,
then scrolls/highlights. Equality includes relevant validated query parameters, not just pathname.
For a C target carrying `customerTemplate`, equality includes that parameter as well as `tab`.
For `case.tab` targets, a different selected tab is off-target even if pathname matches. Hash-only
demo targets scroll without a router push. Expose active tab/selected proposal through a small
read-only provider registration so manual tab/queue selection changes update the on-screen indicator.
Browser Back/Forward or arbitrary navigation never changes the selected tour step.

### 6.3 Approval and execution progress projection

New route: `GET /api/v1/proposals/:proposalId/progress`. It is an ordinary viewer-scoped read,
not an approval/preflight command and not a simulator request. Require SessionAuthGuard, RolesGuard
and viewer. Validate UUID input; use existing problem conventions: 400 invalid, 401 anonymous,
403 no viewer, 404 absent/foreign/retired-sandbox proposal, 503 dependency unavailable. Return
`Cache-Control: no-store`; no response body, actor identities or evidence is logged.

Define strict `ActionProposalProgressSchema` in new `action-progress.ts`:

```ts
interface ActionProposalProgress {
  sandboxId: string;                    // UUID
  asOf: string;                         // database UTC timestamp
  detail: ActionProposalDetail;         // current revision only
  filledRoles: Role[];                  // max 5, distinct, stable role order
  missingRoles: Role[];                 // requiredRoles minus filledRoles
  approvalExpired: boolean;             // asOf >= revision.expiresAt
  items: Array<{                       // exactly revision.items, max 6
    itemId: string;                     // UUID
    kind: ActionKind;
    status: ActionExecutionStatus | null;
    receipt: null | {
      id: string;                      // persisted action_execution_receipts.id
      recordedAt: string;
      result: EntityRef;               // system enterprise
    };
  }>;
}
```

`detail` preserves the existing `ActionProposalDetail` wire contract verbatim, including
`revision.createdBy` and action item payloads, under the same viewer authorization as the existing
proposal-detail GET. Omit approval-decision actor identities; do not remove the revision author's
required fields. Receipt entries expose only the bounded summary above, never full receipt bodies
or payloads. None of these response values may be logged or persisted as tour progress.

`filledRoles` reports recorded, active approve decisions matching sandbox, proposal, current
revision id and plan hash; do not include superseded or reject decisions. Expiry is separate so
historical receipts and recorded decisions remain inspectable after execution. This is information,
never current execution authorization. Evaluators treat an expired unexecuted plan as a different
outcome and do not recommend submitting another approval against it.

Service contract: `ActionProgressService.get(proposalId: string): Promise<ActionProposalProgress>`;
storage port reads a consistent snapshot keyed by active sandbox and proposal. Adapter uses one
read-only repeatable-read transaction to
resolve active sandbox/current revision, decisions, executions and receipt rows. It must not lock
for write or invoke a helper that expires revisions, updates waits or writes audit. Join on sandbox,
proposal/revision/item/plan hash and execution identity; a foreign/historical receipt cannot satisfy
the current plan. Include every planned item, with null status/receipt when unexecuted. Reuse
existing SELECT grants and indexes; no migration or grants added.

Application errors map to existing problem codes; wire new controller/provider/token in the
existing `apps/api/src/proposals/module.ts` and `tokens.ts`. Register schema/route and response
problems in `tools/generate-openapi.mjs`; regenerate `docs/openapi.json`.

`execution_recorded` means every item whose kind begins with the closed enterprise action set has
`status=succeeded` and a persisted matching receipt, with at least one enterprise item. Internal
notes are not simulated enterprise receipts. Pending/retryable/in_progress stay waiting; unknown,
permanent_failure and cancelled show honest partial/uncertain outcomes. A completed workflow or
one successful item of a multi-item plan is insufficient. Receipts already recorded remain visible
when other items fail.

In F79, show the same projection in the real History tab using a small **new**
`apps/web/src/features/cases/execution-receipts.tsx`. Load only while History is selected and a
proposal exists, share a matching current provider snapshot if available, otherwise make one
ordinary screen read. No timer is created by this component. Its requests are a History-screen
feature, never idle player polling. Show receipt id, command kind, resulting entity/version and
recorded time, plus absent/partial/unknown/error states. Do not invent receipt prose in CaseHistory.

### 6.4 Root context, storage and binding

Public player context provides `state`, current `snapshot`, derived `stepView`, `start`, `resume`,
`restart`, `exit`, `goToStep`, `back`, `next`, `showTarget`, `setCollapsed`, `retryStatus`,
`confirmCustomerCase` and `registerScreen`. Keep command clients out of this module.

Provider lives once in root layout inside RuntimeModeProvider. RuntimeShell adds a client
TourSessionBridge with account identity/roles/expiry and full SandboxSummary; narrow/override its
`sandbox` prop type accordingly, while AppShell's public sandbox display type stays general. Bridge
registration exposes an epoch token. On shell detach, logout start, account/expiry/sandbox change,
abort in-flight reads and invalidate all cached private server snapshots. Keep the validated public
tour definitions in root-provider memory across an ordinary logout so the login banner can name
the required account without a request or a second authored content source. Shell detach must not delete
sessionStorage: route transitions and login are expected. Ignore responses from old epochs,
bindings, steps or request generations. Handle React effect cleanup/re-entry without duplicate timers.

Persist this strict structure (all optional values represented explicitly as null):

```ts
interface DemoTourState {
  version: 1;
  sandboxId: string;
  tourId: DemoTourId;
  stepId: string;
  visitedStepIds: string[];
  manualDoneStepIds: string[];
  bindings: {
    scenarioId: string | null;
    launchId: string | null;
    caseId: string | null;
    documentId: string | null;
    runId: string | null;
    proposalId: string | null;
    actionRevisionId: string | null;
    customerTemplateId: CustomerTemplateId | null;
  };
  collapsed: boolean;
  stage: 'playing' | 'finished';
  startedAt: string;
}
```

UUID-validate ids, ISO-validate time, cap both step arrays at 12 and stored JSON at 16 KiB, enforce
unique known step ids and compatible binding/tour combinations. Validate against the current catalog
after authentication; unknown tour/step or other-sandbox state is removed with a short notice. Raw
stored records are not trusted enough to navigate or poll private record endpoints before validation. Store no passwords,
tokens, CSRF, evidence text, input fields, customer data, roles, server completion cache or receipts.
When a structurally valid-looking restore candidate exists and an authenticated shell attaches,
make one bootstrap catalog/sandbox read to reconcile tour/step/binding identity, then activate the
normal scheduler. This is restoration of an active tour, not idle root-provider work. Invalid raw
JSON and absent state cause no request; while anonymous, defer this bootstrap until authentication.
Storage exceptions fall back to memory with a visible persistence-unavailable note; navigation
continues but reload/login survival is not claimed. SSR must not touch window/sessionStorage.

A/B binding is server-owned: catalog sandbox id must match the bridge and latestLaunch must belong
to the tour's exact scenario. Capture launchId/caseId/documentId and nullable runId; null runId just
means event intake has not scheduled the run yet. Restart preserves bindings only if sandbox and
launchId still match. Resume/reload rechecks server truth before using stored ids.

C capture occurs only while customer-5m awaits a binding and a navigation has path `/cases/UUID`
with a single `customerTemplate=ENUM` allowed by that tour; a validated `tab` may coexist as in §6.2.
Treat it as a candidate, not authority:
GET case must match sandbox, and GET case/run must identify `definitionName=customer-v1` before
committing. A not-yet-created run remains waiting with a bounded hint. Fallback on any validated
customer-v1 workbench offers **Use this case for the tour**; explicit click binds it. An unrelated
case or subsequent navigation must not silently overwrite an existing binding. Starting another
tour replaces only the active tour; never resets or creates a business record.

Resolve proposals from an exact matching approval wait first. Otherwise read the case's proposal
list in its existing newest-first order (`limit=50`), choosing newest pending_approval, otherwise
newest approved for historical/effect steps. Stop on the first pending proposal in newest-first
order; keep the first approved candidate only as a fallback after the search reaches its final page.
Never choose superseded/rejected/expired/draft as an active binding. During the same search retain
the newest current-revision rejected/expired/superseded proposal as a diagnostic candidate. If no
eligible pending/approved proposal exists after the final page, expose its validated summary as
transient `terminalProposal`: proposalId, actionRevisionId, planHash and terminal status, scoped to
the bound case/sandbox. It supplies `different_outcome` only, not completion, role-switch advice or
an approvable navigation binding. A draft is neither an active binding nor a terminal outcome.
Follow cursors at most five pages; if a search would need more pages, show status_unavailable rather
than guess an older revision or declare the search complete. Progress response must match bound
case/sandbox/proposal/current revision.
When a current revision changes, replace revision identity, invalidate server-derived completion
and applicability and show a revision-changed notice. Do not transfer a prior revision's filled
roles or receipts. Persisted manual observations remain observations only.
If a previously bound proposal becomes rejected/expired/superseded, invalidate its derived facts,
clear active proposalId/actionRevisionId and retain only the fresh terminal diagnostic in memory.
Start/Resume must perform this discovery for an existing case before recommending a generic input
or approval step; do not infer rejection or expiry from human-input prompt prose. Diagnostics are
never stored in sessionStorage and are cleared with the other scoped private snapshots.

### 6.5 Snapshot reads and completion/applicability semantics

Transient snapshot fields: catalog, case detail, run detail, proposal progress, terminalProposal
diagnostic summary (§6.4), document extraction summary, matching case input summary and
dependency-link status. Parse every response with its
existing or new Zod schema. Retain only needed data in memory and render bounded text; no raw
response logging. Use `credentials: same-origin`, `cache: no-store`, AbortSignal and a 5 s timeout.

| Fact | Authoritative source and interpretation |
| --- | --- |
| Sandbox | Shell bridge plus GET `/api/v1/sandbox` at every active observation cycle; compare before applying other responses. Clear on confirmed changed id; temporary failure preserves state but disables bound navigation until revalidated. |
| Launch | Catalog `scenarios[].latestLaunch` for the exact tour scenario; launchState conflicts keep existing server meaning. |
| Case/run | GET `/api/v1/cases/:caseId` and `/api/v1/cases/:caseId/run`; require matching case/sandbox/definition. Null/not-yet-created run is not completion. Prefer catalog for simple A/B wait status; fetch run only for wait reason/identity when needed. |
| Approval | New progress projection for the pinned proposal/revision, independent of queue contents and current account role. Dynamic required/missing roles come from it. When no eligible active proposal exists, the existing case-proposal list supplies the scoped terminal diagnostic in §6.4 instead of an approvable binding. |
| B correction | Binding documentId is the logical document id from DemoLauncher, not a document-version UUID. Read GET `/api/v1/documents/:documentId` and `/extraction`; require document.documentId=bound documentId, document.caseId=bound caseId, sandbox match, latest.documentId=bound documentId and latest.documentVersionId=document.id. Latest authoredByKind=human, revisionStatus=corrected, invoice_number has nonempty corrected value and reviewRequired=false. No field value is persisted in tour state. |
| C input | GET `/api/v1/cases/:caseId/evidence?limit=50`; require human_input with capturedFacts.artifact=supply_human_input, capturedFacts.runId=bound runId and a fields object with nonempty intent/message/customer_reference, scoped to this case/sandbox. This is the exact record written by cases/input-controller.ts, not customer_claim_snapshot or unrelated input. If the bounded response cannot establish the fact, show unavailable, never infer from leaving a wait. |
| Links | Bound CaseDetail.entityRefs whose system=nexus and type starts dependency_ (the existing workbench convention); require a real child reference, not a template prediction. |
| Effect | Projection item receipts as §6.3. Never parse case-history summaries or count run.steps as receipts. |

B `human_input_recorded(source=document_correction,resumeRequired=true)` requires the valid
correction and a successfully read run after it has left the human-input wait; queued/running/
waiting_approval/completed can satisfy the resume part. While corrected but still waiting_input,
state is ready and the action explicitly says **Resume workflow**. Do not require the missing
invoice number to occur in an invoice source span: it was missing by design. Reuse the real
correction form's optional-source/reason semantics and F35 example, without fabricated locators.
C input uses `source=case_input,resumeRequired=false`; the existing input command owns its resume.

Evaluator interface: `evaluateStep(step, snapshot, state, roles, now): StepEvaluation`. Return
applicability true/false/unknown, state, completion boolean, bounded status/action copy, prerequisite
step id if needed, `effectiveRequiredRole: Role | null`, and receipt/role display summaries. Keep
evaluation pure and testable without React.

Without `approvalRoleSource`, the effective role is the fixed `requiredRole`. With
`approvalRoleSource=missing_roles`, an unfinished pending revision uses the first missing role in
the fresh matching projection's stable order (operations, then finance). Use that effective role
for role comparison, declared account lookup and all current action/Switch account text, not the
nominal `requiredRole`. A filled operations role does not complete a whole-plan step while finance
is missing: stay on the same step and update guidance only. Done still requires server status
`approved`. Unknown/inconsistent role facts (including pending status with no missing role) give
no guessed account recommendation and no completion; use the appropriate missing/pending-binding
state below, or status_unavailable when the projection cannot establish a role.

Evaluation order:

1. Missing/mismatched sandbox or primary case binding → prerequisite_missing (or unavailable on read
   failure). Applicability false → skipped in progress/scrubber, not a successful step.
2. Verified non-happy run (`failed`, `blocked`, `budget_exhausted`, `cancelled`), case escalated/
    cancelled, rejected/superseded/expired unexecuted proposal, or uncertain/failed execution →
   different_outcome before happy status matching. The fresh terminalProposal diagnostic counts
   even without an active proposal binding. Include trace/partial effects; Next still works.
3. A successfully verified missing secondary document/proposal binding is pending, not absent, when
   the bound run is queued/running and is expected to create that resource: use waiting_system with
   the existing slow hint and finite wait budget (§6.6). Otherwise use prerequisite_missing unless
   step 2 already explains the absence. Failed reads cannot establish absence. Verified completion →
   done, even if the current account no longer has the action role. A role switch must not hide an
   already recorded completion.
4. Missing effective current role for an unfinished interactive step → role_mismatch; name the
   matching declared account and explain server enforcement. A viewer can browse all tours without
   write affordances. Unknown effective role follows the unavailable-state rule, never a static guess.
5. Repeated failed/incomplete reads → status_unavailable; stale data cannot establish new success.
6. System expected to change state → waiting_system; action is still human-required → ready.
   `cancel_requested` is displayed as cancellation in progress, not successful completion.

`run_status` includes only the happy/expected states in §6.8. Failure is handled by step 2 above
even if a draft foundation row included failed/blocked in its `in` list. A newly active checkpoint
can move directly from waiting_system to done when its condition is observed; do not manufacture a
ready state solely to satisfy a test. Observation steps are ready then done on Next. Action steps
are ready while the user acts, then done on observed evidence. Next/Jump never mark an unmet
checkpoint done, even when navigating past it.

False applicability is recomputed per current revision/variant/links. Back/Next skip only known
false steps; scrubber keeps them visible with a reason. Jumping at an unknown prerequisite shows
guidance and a Go to prerequisite button instead of silently refusing or guessing a record.

### 6.6 Scheduler, error handling and smart resume

- Idle provider: no catalog/sandbox/progress reads, timers, prefetch or SSE. `/demo` keeps its
  existing ordinary catalog load; starting a tour reuses that validated response. Login banner
  reads storage plus already-cached validated tour definitions only, performs no API request and
  derives no role from stored arbitrary data. After a full reload on `/login`, when that definition
  cache is unavailable, show exactly "Demo tour in progress — sign in to continue" and the bounded
  tour/step ids; omit the account hint until the authenticated catalog is available. Do not invent
  a separate role/account map, persist usernames or fetch a protected catalog while anonymous.
  A `missing_roles` step also uses this generic fallback whenever fresh role facts are unavailable,
  including after logout invalidates private snapshots even if definitions remain cached. Its
  nominal `requiredRole` must not be presented as the currently missing role; rederive it after login.
- Active visible checkpoint: one observation cycle at a time; immediate read on entry/explicit
  retry, then 4 s while waiting_system (including pending secondary proposal/resource creation under
  §6.5 rule 3) or prerequisite launch/C binding is being observed. Poll ready non-manual/unfinished
  role steps every 15 s so actions from another tab are detected.
- Manual ready step has no periodic checkpoint read; revalidate on explicit navigation, visibility
  return and shell reattachment. Before using a binding for navigation recheck sandbox identity.
- One cycle checks sandbox first, then needed facts; deduplicate catalog and progress reads per
  cycle. Never fetch document content/pages, entire approval queue, all documents or every evidence
  detail merely to determine tour progress. Catalog simple waits use its runStatus when sufficient.
- Pause on document.hidden, login, shell-unavailable or no active session; abort pending reads.
  On visible return do one immediate validation, then continue. No missed-tick catch-up burst.
- Consecutive transient failures back off at 8, 16, 32, 60 s capped; after three show
  status_unavailable with Retry. The scheduler continues its error backoff independently of the
  rendered status_unavailable state until the same finite deadline; it must not stop merely because
  evaluation is no longer ready/waiting_system. Successful cycle resets failure count. 401 suspends and shows
  login guidance; 403/404 clears the affected resource snapshot and shows a role/missing-record
  explanation without retry storms. Never treat 401/403/404 as a skipped step.
- Slow hint appears after 30 s of visible waiting. Stop periodic reads after the 180 s wait window
  and show If stuck plus Retry status. Maximum wait and error retries share this finite budget;
  do not endlessly reset it on the next failed read. Human-action polling uses the same 180 s budget
  but shows "Status updates paused — Retry status when ready" rather than diagnosing a worker
  failure; the last honest action state remains visible. A new step, explicit Retry or confirmed new
  run/revision starts a new window. Hidden time does not consume visible wait duration.
- Done checkpoints stop high-frequency polling. Refresh before Next/Back/Jump and on focus return
  to notice revision/reset drift; idle means no active tour, not a claim that an active tour has
  no validation cost. Exit/unmount clears timers, readers and highlights immediately.

Smart resume reads current facts and offers a suggestion without changing step or URL. Scan the
ordered applicable `entryWhen` steps for the first whose entry holds and completion does not.
For completed effect, suggest the final effect step/end card. For waiting_input, suggest the exact
input/correction step; waiting_approval suggests the first unfilled required role; waiting_dependency
suggests C Links. For an unfinished system run, suggest its investigation step. If facts are unknown,
offer stored step or step 1 with an explanation. On reload keep the stored step until the user
accepts a suggestion; always offer start at step 1. Resume is a navigation choice, not acceptance
of a business outcome.
Known terminal proposal diagnostics take precedence over the generic waiting_input suggestion:
explain rejection/expiry/supersession and offer case/trace inspection, never another approval against
that revision. A C whole-plan approval suggestion resolves the effective role within its existing
step rather than inventing another step or changing the route automatically.

### 6.7 Navigation and storage transitions

Start selects step 1 or a requested preview step and navigates to its validated target. Missing
binding retains the selected step and shows Go to step 1, except pending secondary creation uses
the waiting guidance and bounded observation in §6.5. Discovering the new binding updates status
and enables Go to step screen; it never navigates automatically. Resume restores stored step and asks
about a smart suggestion. Restart clears visit/manual completion state and starts step 1, preserving
only revalidated same-launch bindings. Exit clears storage and active state. Finish enters an end
card while preserving the record context for read-only inspection; no timer continues there.
Every end-card Resume/Restart/Open target action revalidates the sandbox before using cached ids.
Starting another tour replaces the active one; it does not launch a scenario.

Back is revisiting, never undo. Next/Back use applicable steps; Jump uses the selected step.
Move focus to the dock heading after an explicit transition. On mobile, collapse after navigation
while retaining a focusable visible compact heading/summary. Browser history changes only the
off-target indicator; **Go to step screen** restores the target. Completion only updates status and
emphasizes Next; no route change, automatic tab selection or auto-advance follows a polling result.

### 6.8 Authoritative initial tour sequences

Every row must receive the full five explanation fields from foundation §10, corrected for actual
controls, guarded screen behavior and outcomes. `viewer` steps are observation; interactive roles
are exact, with the explicitly flagged whole-plan step using its effective role from §6.5. Each row
has an allowed anchor from §6.9. Required accounts are derived from
fixtures/users/roles.json. Content introduces no new business fixture or successful-outcome promise.

| Tour / stable step id | Target | Role | Completion / applicability |
| --- | --- | --- | --- |
| overview / `orientation` | dashboard | viewer | manual; Replay, sandbox, date and attention |
| overview / `catalog` | demo.catalog | viewer | manual; overview of variants and honest replay/live labels |
| overview / `human-control` | approvals.queue | viewer | manual; queue for approver, role-boundary explanation for viewer |
| supply / `launch` | demo.catalog(a-supplier-delay) | operator | launch_recorded |
| supply / `investigate` | case(overview) | operator | run_status in waiting_approval/waiting_input/completed |
| supply / `evidence` | case(evidence) | viewer | manual |
| supply / `alternatives` | case(alternatives) | viewer | manual |
| supply / `verification` | case(verification) | viewer | manual; distinguish deterministic checks and recorded reviewer result; never imply live review ran |
| supply / `proposal` | case(actions) | operator | proposal_status pending_approval/approved; accepted historical state is labelled |
| supply / `operations-approval` | approvals.proposal | approver_ops | role_filled(approver_ops) |
| supply / `finance-approval` | approvals.proposal | approver_finance | proposal_status approved; applies role_required_by_revision(approver_finance) |
| supply / `effect` | case(history) | viewer | execution_recorded |
| reconciliation / `launch` | demo.catalog(b-invoice-reconciliation) | operator | launch_recorded |
| reconciliation / `input-wait` | case(overview) | operator | run_status waiting_input with waitReasonKind human_input |
| reconciliation / `correction` | document | operator | human_input_recorded(document_correction, resumeRequired=true); save correction and explicitly resume |
| reconciliation / `reconcile` | case(overview) | viewer | run_status waiting_approval/completed |
| reconciliation / `report` | case(reconciliation) | viewer | manual |
| reconciliation / `finance-approval` | approvals.proposal | approver_finance | proposal_status approved |
| reconciliation / `effect` | case(history) | viewer | execution_recorded |
| customer / `create` | demo.customer | operator | customer_case_bound; recommend return and permit all eight variants |
| customer / `intake` | case(actions), retaining bound customerTemplate | operator | human_input_recorded(case_input, resumeRequired=false); review the existing template prefill |
| customer / `revalidate` | case(overview), labelled Request in C | viewer | run_status waiting_approval/waiting_input/waiting_dependency/completed |
| customer / `resolution` | case(resolution) | viewer | manual, show actual eligibility/escalation |
| customer / `communication` | case(communication) | viewer | manual, cited draft or honest absent state |
| customer / `links` | case(links) | viewer | manual; applies link_present |
| customer / `operations-approval` | approvals.proposal | nominal approver_ops; approvalRoleSource=missing_roles | proposal_status approved; fill every actual required role within this step |
| customer / `effect` | case(history) | viewer | execution_recorded |

`entryWhen` is assigned to investigation/revalidation when run queued/running, correction/intake
when waiting_input, operations/finance approval when pending revision exists (with unfilled-role
check from snapshot), C Links when waiting_dependency, and final effect when approved. The launcher
step is the fallback. Smart-resume precedence in §6.6 handles outcomes past a transient state; e.g.
a B case already reconciled does not falsely claim its input-wait checkpoint is currently true.

Keep the C stable id `operations-approval` and eight-step count, but title/explain it as whole-plan
approval. Author neutral action text that directs the user to the currently displayed role/account;
do not hard-code an operations-only instruction. Declare both operations and finance demo accounts,
while the live projection decides which are actually needed. A return plan normally needs operations;
a credit-note plan with its dependent message needs finance as well. Approval of one slot is not
approval of the complete plan.

For C billing the dock explains the linked child wait and links to the real child case; no automatic
child launch, correction or approval. If verified B evidence already exists or later arrives through
ordinary user actions, the same C approval step guides every role of the resulting current plan.
For damaged/unsupported/escalated cases, approval/effect steps
remain honest different_outcome or prerequisite guidance, and Finish remains available without
claiming a receipt. A viewer may read the entire sequence without satisfying its actions.

### 6.9 Anchors, layout and accessibility

Closed registry and allowed owner locations:

| Anchor id | Owner and optional key |
| --- | --- |
| `dashboard.attention`, `dashboard.runtime` | Existing dashboard in `apps/web/src/features/dashboard/dashboard.tsx`; runtime badge/sandbox/date via shell |
| `demo.catalog`, `demo.scenario.launch` | Existing demo catalog; launch key=scenario id; outer library/catalog root for unkeyed overview |
| `demo.customer.template` | Customer launcher; key=template id; root has `id=customer-launch-panel` |
| `case.tab` | Workbench tab panel wrapper; key=CaseTab |
| `case.evidence.locator` | Evidence panel/source region |
| `case.alternatives.table` | Alternatives region |
| `case.verification.summary` | Verification panel |
| `case.actions.revision`, `case.input` | Proposal/input panel; C intake is under Actions |
| `case.resolution`, `case.communication`, `case.links` | Existing customer panels |
| `case.history.receipt` | New ExecutionReceipts region including honest empty/error states |
| `approvals.queue`, `approvals.decision` | Queue/role-boundary region and exact proposal review |
| `document.correction`, `document.resume` | Existing correction form and real resume control |

The dashboard path above exists in the inspected repository. Anchor ids are contractual; place
case.tab attributes on workbench-owned wrappers so no feature-specific vocabulary enters `@nexus/ui`.

`useTourHighlight` scopes lookup to the current screen plus closed id/key, picks the first visible
matching element, and retries at most 20 times at 500 ms (10 s). Disconnect observer/timer and remove
outline on step/route/epoch change, Exit or unmount. Scroll block=center; reduced motion uses instant
scroll/no pulse. Step entry never steals focus from the dock; keyboard Show me focuses only an
already focusable target. Missing anchor yields text guidance and Retry highlight, never an exception.

AppShell optional `overlaySlot` renders after main with a skip link immediately after Skip to
content when active. Dock is `<aside aria-label="Demo tour">`, never a dialog, and has no backdrop
or focus trap. Single polite live region announces changed state/step/role only, not every poll or
all explanation text. Progress has done/skipped/current text as well as segments. Escape collapses
only when focus is inside the dock. Controls have visible focus, accessible names, 44x44 px mobile
targets; long ids/text wrap inside the card.

Desktop ≥1024 px: bottom-right 360–400 px card. At 769–1023 px use a bounded card within viewport.
At ≤768 px: full-width bottom sheet ≤60dvh (vh fallback), internal scrolling; reserve page bottom
space for the collapsed bar plus safe area. Expanded sheet can be collapsed so every real control
remains reachable. At 360 px collapse after navigation but preserve title/step/state/action summary.
With assistant open, collapse/shift dock to the left of the panel on desktop and into a bar above
it on mobile. Provider exposes an ephemeral assistant open flag; AssistantPanel reports lifecycle
changes through an optional callback provided by CaseWorkbench, not a new global DOM observer or
private-state inspection. Measure panel/bar height for spacing; no fixed offset that overflows
360x800. Do not open the assistant or start assistant runs as a side effect of a tour.

### 6.10 Verification protocol

Use the supplemental manifest with `version=1`, F71–F80 in order, and all required runner fields:
id/name/dependencies/checkpoint/unitTests/integrationTests/e2eTests/artifacts/requiresInfrastructure.
Create each entry when its real checks exist; no references to future files. Each depends only on
the preceding supplemental phase. Original F-stage runtime prerequisites are documented, not
inserted as unknown dependencies in that manifest. Set checkpoint=false; final explicit regression
commands cover the affected original suites without the expensive original cumulative checkpoint.

Commands below are implementation acceptance commands, **NOT RUN during planning**:

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test:unit tests/unit/f71-tour-contracts.test.ts
pnpm test:integration F73 --manifest tools/replay-phase-checks.json
pnpm test:e2e F77 --manifest tools/replay-phase-checks.json
pnpm docs:check
```

Use the specific phase's unit file instead of the F71 example. Standalone integration/E2E runners
build before testing and own teardown. Do not manually set NEXUS_PHASE_PREBUILT. Do not use
`pnpm verify:phase F71 --manifest ...`: current child suite commands omit the alternate manifest.
This plan does not require changing the generic runner. Run lint/typecheck and changed unit checks
per phase; build before runtime tests. `docs:check` is mandatory when docs/contracts/manifest change.
Do not run the complete original suite for a small UI change.
Before unit tests importing changed application/DB package exports, run `pnpm build` too:
`pnpm test:unit` itself rebuilds only contracts and domain and must not exercise stale dist output.

Run each new E2E stage with its own standalone runner invocation; a range includes unit-only F75/F76
and would fail suite selection, and multiple real-service specs must not share one-shot launch
state. Tests within a stage use one serial owned fixture set: launch A and B at most once in that
set and revisit those records for later assertions. Tests that need a fresh launch must use another
owned infrastructure invocation, never an in-place reset of a developer sandbox. F80's stopped-worker
check occurs before its single A launch is processed, then starts that same test-owned worker and
continues the same case. Original regression E2E stages also run separately.

Long commands use `background_process` when available. If absent in the executing environment, use
its supported background/session process mechanism, capture exit status and logs, and retain sole
ownership of cleanup. Never run two builds or resource-owning gates concurrently. Redact secrets.

Record each phase's files, behavior, exact commands and exit results, limitations/NOT RUN checks,
review closure and AUTO-ACCEPTED outcome in ignored `docs/PROGRESS.md`. Maintain project memory per
AGENTS.md and never commit it. The initial implementation authorization remains a separate user
instruction; automatic phase acceptance does not authorize paid/destructive/out-of-scope work.

## 7. Implementation Phase Overview

| Phase | Coherent deliverable | Main verification |
| --- | --- | --- |
| F71 | Closed shared tour/progress/template contracts and supplemental test registration | Pure schema/registry tests |
| F72 | Manifest v3, validated tour content, catalog/API bridge and OpenAPI | Loader rejections and real catalog API |
| F73 | Revision-specific approval/execution progress read projection | API/DB auth, revision and receipt tests |
| F74 | Exact case/approval deep links and symbolic target resolver | Resolver tests and direct browser links |
| F75 | Validated storage, reducer, root bridge and scoped record binding | Storage/session/binding tests |
| F76 | Live conditions, bounded read scheduler and smart-resume selection | Pure evaluators/fake-clock/request tests |
| F77 | Usable dock/library across screens, complete navigation and live integration | Player navigation browser gate |
| F78 | Account switching and login continuity with exact role guidance | Same-tab multi-account browser gate |
| F79 | Real-screen anchors/receipts, highlight, assistant/mobile/a11y integration | Keyboard/anchor/overflow browser gate |
| F80 | Full real replay walks, final content/docs, compatibility cleanup and regressions | Final targeted acceptance matrix |

## 8. Phase Dependency Relationships

Execute sequentially: **F71 → F72 → F73 → F74 → F75 → F76 → F77 → F78 → F79 → F80**.
F71 establishes contracts before loader/API/clients. F73 establishes evidence before live evaluation.
F74 establishes screen destinations before the player navigates. F75 supplies scope/storage/binding
before reads, F76 supplies truthful state before visible activation, F77 supplies the dock before
role switching and highlighting, and F79 supplies anchors before the complete walkthrough gate.

Technical baseline: existing F17/F21/F22/F23/F35/F44/F47/F55/F56 runtime surfaces. Their original
implementation evidence is not reinterpreted as authorization or acceptance of this plan. Each
phase below lists what can be verified immediately; no phase test requires a later feature.

## 9. Detailed Implementation Phases

### F71 — Shared tour contracts and closed registries

**Objective.** Define every shared tour vocabulary and progress shape before changing content or UI.

**Prerequisites.** Inspected baseline; pinned Node/pnpm; read contracts guide and F55 lesson.

**Scope.** §6.1 and §6.3 schemas, shared template ids, supplemental manifest. Existing manifest/API
and visible guided paths remain usable. No provider, API route or tour UI in this phase.

**Affected files.** Modify existing `packages/contracts/src/demo.ts`,
`packages/contracts/src/index.ts`, `apps/web/src/features/customer/request-intake.tsx` (template id
typing only). Create `packages/contracts/src/action-progress.ts`,
`packages/contracts/src/customer-templates.ts`, `tests/unit/f71-tour-contracts.test.ts`,
`tools/replay-phase-checks.json` (F71 entry only).

**Implementation instructions.**

1. Implement strict unions, bounds, shared types and registry compatibility maps from §6.1.
    Keep existing DemoGuided types intact for the later migration. Use existing workflow/case/action
   enums and UuidSchema rather than copied status/UUID logic. Include the optional
   `approvalRoleSource=missing_roles` flag and reject its incompatible target/action/completion uses.
2. Add progress schema including current detail, roles, six bounded planned items and receipt
   summaries. No storage adapter or route is needed yet.
3. Type customer template ids against the shared enum; preserve all eight existing templates and
   form behavior. Add parity coverage to catch unknown/missing ids without moving personal data.
4. Register F71's actual unit test in the supplemental manifest. Do not change the original manifest,
   phase parser, original plan or AGENTS.md.

**Testing requirements.** All variants parse; unknown discriminants/roles/tabs/anchors/template ids,
unknown keys, duplicate ids/arrays, out-of-bound text, HTML/links/control characters, malformed UUIDs,
invalid wait bounds and over-six progress items fail. Verify target/anchor compatibility and exact
template parity; the role-source flag accepts only its closed value and compatible whole-plan
approval shape, while omission preserves fixed-role semantics. Test existing DemoCatalogResponse
still parses unchanged version-2 content.

**Acceptance criteria.** `pnpm test:unit tests/unit/f71-tour-contracts.test.ts`, `pnpm lint` and
`pnpm typecheck` exit 0. Existing F55 unit suite passes. Loading the supplemental manifest through
tools/lib/phase.mjs succeeds and references only present files.

**Completion conditions.** Contracts/types exported, no visible behavior change, executable criteria
pass, evidence and memory updated as applicable, no Critical/High finding open. AUTO-ACCEPTED after
implementation authorization; no per-phase user approval required.

### F72 — Manifest v3, loader and catalog response

**Objective.** Admit the four complete tours from one validated content source while the current UI
continues working through a generated compatibility projection.

**Prerequisites.** F71 complete; existing catalog loader/controller and pricing snapshot checks.

**Scope.** Manifest/content/cross-reference validation/catalog API/OpenAPI and compatibility adapter.
No player UI or business launch changes.

**Affected files.** Modify existing `fixtures/scenarios/manifest.json`,
`packages/application/src/demo/catalog.ts`, `packages/contracts/src/demo.ts`,
`tools/generate-openapi.mjs`, `docs/openapi.json`, `docs/CONTRACTS.md`,
`tests/unit/f55-demo-catalog.test.ts`, `tests/integration/f55-demo-library.test.ts`,
`tests/e2e/f55-demo-library.spec.ts` (temporary adapter labels) and supplemental
manifest. Create `tests/unit/f72-tour-catalog.test.ts`,
`tests/integration/f72-tour-catalog.test.ts`.

**Implementation instructions.**

1. Replace authored guidedPaths with `tours`, bump version to 3, author all §6.8 rows with full
   explanations based on foundation §10. Use real labels and the corrections in §1.1. Keep C at
   eight steps: its existing `operations-approval` id uses `approvalRoleSource=missing_roles`, neutral
   whole-plan approval copy and both declared approver accounts, not operations-only instructions.
2. Implement all nine loader validation groups in §6.1 and retain source/pricing checks. Unknown or
   invalid tour content causes the existing catalog dependency failure; never silently drop a tour.
3. Expose `DemoCatalog.tours()` and `tours` in the response. Derive the temporary guidedPaths adapter
   from this content; update F55's supply step-count expectation from 4 to 9 and its existing first
   overview-link accessible label to the new title. Test a 500-character context projects to a valid
   ≤400-character legacy description without altering the authoritative tour text.
4. Validate accounts from the existing fixture file under the resolved repository root; read no
   credentials/env values. Keep loader file access server-side.
5. Regenerate OpenAPI and describe tours/the temporary adapter in CONTRACTS. Preserve the cost block,
   scenario document hashes, pricing snapshot, replay/live labels and used-sandbox behavior.

**Testing requirements.** One negative loader test per §6.1 group, including wrong-family tab,
bindingless record, mismatched A/B scenario target, guided-fault launch, invalid account/role,
unknown template and incompatible anchor. Reject a dynamic-role tour missing either supported
approver account. Corrupt pricing coupling still rejects. API returns all
four tours and unchanged launch/cost fields. Test generated compatibility output, not duplicated
fixture copies.

**Acceptance criteria.** `pnpm test:unit tests/unit/f72-tour-catalog.test.ts tests/unit/f55-demo-catalog.test.ts`
and `pnpm test:integration F72 --manifest tools/replay-phase-checks.json` pass. Also run
`pnpm test:integration F55`, `pnpm openapi:generate`, `pnpm docs:check`, lint/typecheck. Current
F55 browser guided-path assertions still pass through the adapter. A before/after digest of the
cost block and pricing snapshot is identical.

**Completion conditions.** Four tours admitted with 3/9/7/8 steps; fail-closed validation; old UI
remains valid; checks/evidence complete and no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F73 — Revision-scoped approval and receipt progress API

**Objective.** Expose reliable read-only facts for role and effect completion without queue inference.

**Prerequisites.** F71–F72; existing proposal, decision, execution and receipt tables/grants.

**Scope.** §6.3 application service, SELECT adapter, controller and OpenAPI. No changes to approval,
executor, expiry lifecycle or database schema.

**Affected files.** Create `packages/application/src/actions/progress.ts`,
`packages/db/src/repositories/action-progress.ts`, `apps/api/src/proposals/progress-controller.ts`,
`tests/unit/f73-action-progress.test.ts`, `tests/integration/f73-action-progress.test.ts`. Modify
existing `packages/application/package.json`, `packages/db/package.json`,
`apps/api/src/proposals/module.ts`, `apps/api/src/proposals/tokens.ts`,
`tools/generate-openapi.mjs`, `docs/openapi.json`, `docs/CONTRACTS.md`,
`tests/unit/f03-openapi.test.ts`, supplemental manifest.

**Implementation instructions.**

1. Add the service/storage interface and errors; validate id, resolve active sandbox and return the
   strict schema. Adapter reads a single consistent snapshot as §6.3 specifies.
2. Join decisions to current revision/hash and item executions to actual persisted receipts.
   Return all planned items with nulls when absent. Preserve the full existing detail contract,
   including `revision.createdBy`; omit approval-decision actor identities and full receipt
   payloads/bodies as §6.3 specifies. Do not log response values.
3. Require viewer/session, no CSRF on GET, no-store and standard problem mappings. Wire in the
   proposals module with existing DB API-role composition and explicit subpath exports.
4. Regenerate OpenAPI; document that projection is observational and never execution authority.
   Add `/api/v1/proposals/{proposalId}/progress` to the exact path expectation in
   `tests/unit/f03-openapi.test.ts`; do not weaken that test to a partial match.
    Keep queue selection/role-slot/expiry/command endpoints untouched.

**Testing requirements.** API 400/401/403/404/503 cases; viewer success; foreign sandbox/retired
resources hidden; pending plan with no execution; one role filled and both filled; same actor's
proposal disappears from the original queue while progress still proves the role; revisions edited
between reads; reject/superseded decisions excluded; expiry separate from historical receipts;
multi-item partial/unknown/failed execution; wrong revision/item/hash receipt excluded. Query under
`nexus_api`, assert no new DML/audit/model/command rows and no new grants/migrations.
Verify `detail.revision.createdBy` remains schema-valid while approval-decision actor identities
and full receipt bodies are absent. The generated document and the exact F03 route list both pass.

**Acceptance criteria.**
`pnpm test:unit tests/unit/f73-action-progress.test.ts tests/unit/f03-openapi.test.ts` and
`pnpm test:integration F73 --manifest tools/replay-phase-checks.json` pass, including actual DB role
and server guards. `pnpm openapi:generate`, `pnpm docs:check`, lint/typecheck/build pass. A second
role account and viewer see the same revision-scoped facts despite different queue contents.

**Completion conditions.** Reliable bounded projection exists; no write-authority expansion; checks
and evidence complete; no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F74 — Exact deep links and pure destination resolution

**Objective.** Make every target screen addressable before activating the player.

**Prerequisites.** F71–F73; existing workbench, document route and approval detail read.

**Scope.** §6.2 target resolver, case tab/proposal selection and stable demo section ids. No player
storage, polling, highlight hook or auth changes yet.

**Affected files.** Create `apps/web/src/features/tour/tour-targets.ts`,
`tests/unit/f74-tour-targets.test.ts`, `tests/e2e/f74-tour-deep-links.spec.ts`. Modify existing
`apps/web/app/cases/[id]/page.tsx`, `apps/web/src/features/cases/case-workbench.tsx`,
`apps/web/app/approvals/page.tsx`, `apps/web/src/features/actions/approval-table.tsx`,
`apps/web/src/features/customer/request-intake.tsx`, `apps/web/src/features/demo/catalog.tsx`,
supplemental manifest.

**Implementation instructions.**

1. Implement pure typed destination resolution and explicit unavailable results. No unrestricted
   route parameter interpolation. Preserve the validated binding's customerTemplate on C case
   destinations, including Actions, per §6.2. Keyed demo card ids already exist; reuse them.
2. Add validated initialTab query behavior and all C keys; handle late artifacts, same-case query
    changes, invalid array values and evidence precedence without resetting user-selected tabs.
   Parse the single customerTemplate with the shared enum and pass it to the existing intake form;
   invalid/duplicate values must not choose a template or override tab/evidence selection.
3. Add initialProposalId, explicit selection priority and same-page query updates. Load off-queue
   details normally; stale/foreign ids are visible read failures, never another auto-selected item.
4. Add customer-launch-panel id and stable roots for unkeyed demo catalog targets. Do not change
   launch buttons, form submission, role gates or claimFixtures behavior.

**Testing requirements.** Resolver path allow-list, malformed/encoded ids, missing bindings,
unknown query/tab injection, same-path/different-query identity. Browser direct links to every
available A/B/C tab, invalid/unavailable fallback, same-record query changes, valid evidence+tab,
off-page proposal and stale/foreign proposal. Use existing F21/F22-style fixtures, no tour UI required.
Direct C Actions links retain the selected template prefill after reload and tab round-trips;
unknown/duplicate template values are rejected as prefill selectors. Resolver tests assert the
bound enum is the only source of a generated customerTemplate parameter.

**Acceptance criteria.** New unit/E2E suites pass via supplemental manifest. Run existing
`pnpm test:e2e F21`, `pnpm test:e2e F22`, `pnpm test:e2e F47`, plus lint/typecheck. Case links select
the exact panel; valid proposal deep links select the requested detail outside queue page 1; viewer
approval route remains guarded. No invalid query causes a runtime exception or foreign selection.

**Completion conditions.** Destinations observable without player; evidence/selection regressions
green; evidence complete; no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F75 — Storage, root session bridge and concrete record binding

**Objective.** Establish safe per-tab progress and record identities before live checkpoint reads.

**Prerequisites.** F71–F74; catalog tours and exact target screens available.

**Scope.** §6.4 and §6.7 pure state/storage/binding logic; inert root provider/session bridge.
No visible dock/library, background polling or auth-button change.

**Affected files.** Create `apps/web/src/features/tour/tour-storage.ts`,
`apps/web/src/features/tour/tour-state.ts`, `apps/web/src/features/tour/tour-bindings.ts`,
`apps/web/src/features/tour/tour-provider.tsx`, `apps/web/src/features/tour/tour-session-bridge.tsx`;
create `tests/unit/f75-tour-state.test.ts`. Modify existing `apps/web/app/layout.tsx`,
`apps/web/src/features/runtime/runtime-shell.tsx`, supplemental manifest.

**Implementation instructions.**

1. Implement strict storage parse/catalog reconciliation/16 KiB cap and reducer transitions.
   Distinguish manualDone from visited; unfinished nonmanual Next is navigation only.
2. Add root provider and shell bridge; pass full SandboxSummary id while leaving the UI package
   independent. Null/unavailable session suspends; confirmed sandbox change discards.
3. Implement A/B latestLaunch binding, C candidate verification and explicit fallback binding,
   nullable run handling and current-revision identity update per §6.4. Separate eligible active
   proposals from transient terminal diagnostics, including invalidation of an existing binding
   that becomes terminal. Use injectable readers so unit tests do not require React/DOM or runtime
   services; diagnostic summaries are not persisted.
4. Expose current screen registration and epoch/request generation guard. In this phase no UI calls
   start, so provider remains inert even though storage can be restored and locally validated.
   Do not fetch a catalog merely because root layout mounts.

**Testing requirements.** Valid restore, invalid JSON/version/id/step/tour, oversized/duplicate arrays,
storage exceptions, SSR no window, different tabs, restart same/different launch, reset/sandbox
discard, no evidence/token persistence. C untrusted navigation cannot bind a supply/foreign case;
run-late candidate waits; existing C binding cannot be overwritten by browsing. Epoch changes ignore
late reads. Idle mount produces zero reader calls/timers.
Test proposal discovery on Start/Resume with only rejected/expired/superseded current revisions,
including a previously bound proposal becoming terminal: active ids clear, the scoped diagnostic
survives only in memory, and a draft or incomplete paginated search is not misclassified as an outcome.

**Acceptance criteria.** `pnpm test:unit tests/unit/f75-tour-state.test.ts`, lint/typecheck/build pass.
Existing shell/Next pages render with inert provider. Serialized state has exactly the allowed
keys and no server response fields. Original guided UI is still valid.

**Completion conditions.** Safe state/scope foundation available without visible partial player;
checks/evidence complete, no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F76 — Live checkpoints, bounded polling and smart resume

**Objective.** Compute truthful step states and resume suggestions before exposing interactive tours.

**Prerequisites.** F71–F75; progress API, storage/binding and exact destinations available.

**Scope.** §6.5–6.6 evaluator/read plan/scheduler, provider integration and suggestions. No dock or
account-switch UI yet.

**Affected files.** Create `apps/web/src/features/tour/tour-conditions.ts`,
`apps/web/src/features/tour/tour-reader.ts`, `apps/web/src/features/tour/tour-polling.ts`,
`tests/unit/f76-tour-conditions.test.ts`, `tests/unit/f76-tour-polling.test.ts`.
Modify `apps/web/src/features/tour/tour-provider.tsx`,
`apps/web/src/features/tour/tour-bindings.ts`, `apps/web/src/features/tour/tour-state.ts` and
`tools/replay-phase-checks.json`.

**Implementation instructions.**

1. Implement pure completion/applicability functions including B explicit resume, C exact input,
    revision/receipt checks, known-false skip and unknown distinction. Use evaluation precedence
   from §6.5 so safe failure is never green completion. For a flagged whole-plan step derive
   effectiveRequiredRole from fresh missingRoles, changing guidance within the same step until
   the proposal is actually approved; leave fixed-role steps unchanged.
2. Implement endpoint-specific response parsing and minimal read plans. Sandbox validation is first;
    abort/reject stale responses, use progress for roles/effects, never the actor-specific queue.
   Include terminal diagnostics before generic missing-binding/input guidance. Distinguish verified
   pending secondary resource creation (waiting_system) from absent prerequisites or failed reads.
3. Implement one injectable clock/visibility-aware scheduler with 4/15 s cadence, backoff, 5 s request
   timeout, finite wait budgets, pause/cleanup and Retry. Manual-only steps need no timer.
4. Compute entryWhen/smart resume using §6.6 and §6.8; suggestions do not mutate step or URL.
   Keep C dependency/escalation, terminal proposal outcomes and all cancellation states explicit.
   A terminal diagnostic overrides a generic waiting_input suggestion. No fake ready transition.

**Testing requirements.** All completion/applicability variants; absent/failed reads distinct from
false; expired/stale revision; operations role remains filled after queue disappearance; multi-item
receipt partials; manual Next does not mark failed business step done; correction saved without
Resume remains ready; resume+valid correction completes. Test C operations filled/finance missing:
the same step requests finance and remains incomplete, then becomes done only on approved. Unknown
or inconsistent missingRoles never guesses an account. Start/Resume with rejection/expiry and a run
waiting_input yields different_outcome without parsing prompt prose or offering another approval.
An early Jump with a queued/running run and no proposal enters waiting_system and discovers the
later proposal on the existing 4 s cycle without a click, new timer or automatic navigation.
Fake-clock tests for hidden pause,
visibility return, exact cadence/backoff/maximum wait, no overlapping cycles, retry reset, 401
suspension, zero idle reads, epoch/race cleanup, no navigation on completion.

**Acceptance criteria.** Both new unit suites and all F75 unit tests pass; lint/typecheck/build pass.
Tests assert exact request methods/paths and finite request counts, not implementation-specific
private timer variables. Every foundation checkpoint has a specified data source and evaluator.

**Completion conditions.** Truthful state and bounded reads ready for UI; no unresolved evaluator
source; checks/evidence complete and no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F77 — Persistent dock, tour library and navigation

**Objective.** Deliver the usable player on all authenticated shell pages with live status and exact
navigation; keep full account-switch help and detailed anchors for their next phases.

**Prerequisites.** F71–F76; provider/evaluators/targets usable and tested.

**Scope.** Dock/library/overlay slot, Start/Resume/Restart/Exit/end card, all navigation, status and
explanation UI. Role mismatch is displayed now; Switch account and login banner arrive in F78.
Same-page root scrolling works now; detailed control highlighting arrives in F79.

**Affected files.** Create `apps/web/src/features/tour/tour-dock.tsx`,
`apps/web/src/features/tour/tour-library.tsx`,
`tests/e2e/f77-tour-player.spec.ts`, `tests/helpers/tour.ts`. Modify provider/session bridge,
existing `packages/ui/src/shell.tsx`, `apps/web/src/features/runtime/runtime-shell.tsx`,
`apps/web/src/features/demo/demo-launcher.tsx`, `apps/web/src/features/cases/case-workbench.tsx`,
`apps/web/src/features/actions/approval-table.tsx`, `apps/web/app/globals.css`,
`tests/e2e/f55-demo-library.spec.ts`, supplemental manifest. Existing guided-path.tsx is no longer
rendered but retained for removal in F80.

**Implementation instructions.**

1. Add optional overlaySlot, active-tour skip link and reserved-space layout without feature imports
   in UI package. RuntimeShell renders dock only for validated active tour/session.
2. Build all dock modes, five explanation areas, action summary, text progress, disclosures,
   scrubber, nonblocking readiness note, off-target/prerequisite controls and end card (§5.3 of
   foundation, §6.7 here). Keep Next enabled, Finish distinct, Back explicitly non-undo.
3. Replace guided-path panel with library using already fetched catalog; show required accounts,
   worker/extractor prerequisite text and actual launch/conflict state. An existing launch offers
   Continue existing and admin reset pointer; tour controls never launch/reset.
4. Connect all provider navigation/snapshot state, active screen registration and smart-resume
   suggestions. Render the effective role/account for a dynamic whole-plan step, not an
   operations-only action label. Browser history never changes tour step. Include minimum
   accessible responsive CSS now: no focus trap, live region, basic 360 px containment, keyboard
   controls and collapse.
5. Helpers reuse the F65 environment/service setup pattern and existing real controls. In the owned
   isolated test database seed the exact three usernames/roles from fixtures/users/roles.json plus
   a viewer-only test account, using test-only credentials. Existing F65 helpers do not seed finance,
   so explicitly add it in the new helper; do not alter real local accounts or load their secrets.
   Start API/simulator/extractor/worker with owned process handles and deterministic cleanup. Extend
   only the new helper with worker start/stop control; F65 helper's public stop currently stops all
   services together and cannot be assumed to provide worker-only control.

**Testing requirements.** Start each tour; preview Jump before binding; Next/Back across screens;
browser off-target restoration; refresh; Finish/end card/Exit; existing-launch Restart; unavailable
storage; role mismatch; false skip; idle network baseline. Fake deterministic GET responses may
exercise navigation/state branches; label these as browser UI tests, not actual worker verification.
Cover C Next/Back/reload into Actions with its bound template prefill, pending proposal discovery
after an early Jump, and same-step finance guidance after the operations slot is filled.
GET-only assertions exclude only explicit existing auth/business control actions, never blanket POST
exceptions. At this phase no Switch account action exists.

**Acceptance criteria.** `pnpm test:e2e F77 --manifest tools/replay-phase-checks.json` and
`pnpm test:e2e F55` pass; affected unit tests, lint/typecheck/build pass. Dock survives navigation and
reload; current title/step/state/action remain visible at 1440 and 360 px; inactive player adds no
requests; tour navigation emits no command request. Library has four functional tour cards.

**Completion conditions.** Player is usable with tested navigation/live status; later polish is
clearly bounded; checks/evidence complete, no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F78 — Role-aware account switching and login continuity

**Objective.** Complete one-tab operator → operations → finance progression without losing context.

**Prerequisites.** F71–F77; current auth/sign-out semantics and validated tour storage.

**Scope.** Exact role/account guidance, delegated Switch account, storage-only login banner,
explicit post-login Continue, snapshot invalidation. No returnTo, password handling or auth rewrite.

**Affected files.** Create `apps/web/src/features/tour/tour-login-banner.tsx`,
`tests/e2e/f78-tour-account-switch.spec.ts`. Modify existing `apps/web/app/login/page.tsx`,
`apps/web/app/sign-out-button.tsx`, tour-dock/provider/session-bridge and supplemental manifest.

**Implementation instructions.**

1. Give SignOutButton optional label and onStart/onSettled lifecycle callbacks, preserving existing
   default behavior, dependency feedback and retries. The dock renders it as Switch account when
   needed; only this existing auth component reads CSRF and POSTs logout.
2. Suspend/abort tour observation at sign-out start; preserve validated id-only state. If logout
   fails, resume under the unchanged authenticated epoch and keep its failure visible.
3. Banner reads safe stored tour/step and declared account mapping only, with generic fallback for
    stale catalog state. Use the root-provider definition cache for exact account names; after full
    login-page reload without it use the exact generic fallback in §6.6. Do not fetch authenticated
    data, duplicate the manifest's account mapping or display untrusted arbitrary usernames.
   For a missing_roles step whose private role facts were invalidated at logout, use that same
   generic fallback even with cached definitions; never substitute its nominal operations role.
   After login retain `/` landing, validate session/sandbox/catalog again, offer Continue to the
   exact current target without automatic navigation.
4. Derive required/missing roles from the pinned revision. Admin is not implicit operator or ops.
   On the C whole-plan step use effectiveRequiredRole for both role mismatch and Switch account;
   after login re-read the projection before naming the next missing account. Do not persist roles.
   Already-completed steps stay done when account changes; unfinished viewer actions show mismatch.

**Testing requirements.** A supply tour across operator/ops/finance in one tab using an explicitly
seeded current proposal that requires both roles (reuse F22's valid two-role fixture pattern through
the proposal service). The real A replay in F80 follows its actual requiredRoles instead of forcing
a finance slot that may not be required. Also test finance absent from
requiredRoles skipped, viewer-only browse/mismatch, expired session, logout failure, refresh on
login, sandbox changed during sign-out, no state crossover across tabs and late old-account fetch.
Use a separate valid seeded current C proposal requiring both operations and finance: within the
same `operations-approval` step, operations approval leaves finance guidance and Switch account,
logout shows the generic banner rather than an operations-only hint, finance login revalidates
the same proposal/revision, and the step completes only after the remaining decision. Keep an
operations-only C plan free of a fabricated finance requirement.
Instrument requests: navigation/observation GET only; clicking Switch account may use existing auth
csrf/logout, and login may POST auth/login. No proposal/launch/reset/input/command call from player.

**Acceptance criteria.** New account-switch E2E and `pnpm test:e2e F22` pass with lint/typecheck.
Storage contains no password/token/user data; provider has no CSRF import. Banner does not request
private APIs while anonymous. Exact case/proposal/revision context is preserved or explicitly
discarded when sandbox changes; no silent fresh case launch.

**Completion conditions.** Continuity and exact role help verified; no auth permission change;
checks/evidence complete, no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F79 — Anchors, real receipt display, responsive and accessible integration

**Objective.** Eliminate same-page dead ends and make the complete dock usable with keyboard,
mobile layout and the existing assistant panel.

**Prerequisites.** F71–F78; stable closed anchors, live projection and visible player.

**Scope.** §6.9 highlights/anchors, History receipt screen, assistant bridge, focus/a11y/layout.
No workflow/effect mutation or new assistant behavior.

**Affected files.** Create `apps/web/src/features/tour/tour-anchors.tsx`,
`apps/web/src/features/cases/execution-receipts.tsx`, `tests/e2e/f79-tour-accessibility.spec.ts`.
Modify existing `apps/web/src/features/demo/catalog.tsx`,
`apps/web/src/features/customer/request-intake.tsx`,
`apps/web/src/features/dashboard/dashboard.tsx`,
`apps/web/src/features/runtime/mode-badge.tsx`, `packages/ui/src/shell.tsx`,
`apps/web/app/approvals/page.tsx`, `apps/web/src/features/actions/approval-table.tsx`,
`apps/web/src/features/actions/proposal-review.tsx`,
`apps/web/src/features/cases/case-workbench.tsx`,
`apps/web/src/features/cases/evidence-panel.tsx`, `apps/web/src/features/cases/alternatives.tsx`,
`apps/web/src/features/cases/verification-panel.tsx`, `apps/web/src/features/cases/history.tsx`,
`apps/web/src/features/customer/resolution.tsx`, `apps/web/src/features/customer/response-draft.tsx`,
`apps/web/src/features/customer/linked-cases.tsx`,
`apps/web/src/features/documents/document-detail.tsx`, `apps/web/src/features/documents/correction.tsx`,
`apps/web/src/features/assistant/panel.tsx`, `apps/web/app/globals.css`, tour provider/dock and
supplemental manifest.

**Implementation instructions.**

1. Add stable data-tour-anchor/key attributes according to §6.9; no inline behavior from manifest.
   Guarded/empty/absent artifact states have a real explanatory anchor region too.
2. Implement bounded retry/highlight cleanup and Show me semantics. Same-page demo control entry
   must scroll and visibly outline, without pointless navigation. Preserve keyboard focus rules.
3. Add ExecutionReceipts to History using §6.3; show actual persisted receipt ids/results and
   partial/unknown/error states. Reuse provider snapshot only when scope/revision match; otherwise
   one on-demand read, no new independent poller.
4. Add assistant open callback and provider flag; collapse/shift the dock, measure spacing, clean
   up on close/unmount. Apply ≤60dvh mobile sheet, bar padding/safe-area and reduced-motion behavior.
5. Finish skip link, focusable step heading, live-region deduplication, Escape containment,
   visible focus, textual counts and 44 px controls. Long text and ids must wrap without overflow.

**Testing requirements.** Every manifest anchor exists in its relevant screen/state and keyed
selection points to the exact control. Delayed/missing/disappearing anchors degrade cleanly; timers
terminate after 10 s; no stale highlight after Exit/route changes. Keyboard Next/Back/Jump/Show me,
no trap, Escape only inside dock, reduced-motion scroll, live-region changes once. Test expanded/
collapsed/assistant-open at 1440x1000 and 360x800, document/case/approvals, long text and populated
History receipts. Use existing accessibility helper for axe and bounding-box overflow checks.

**Acceptance criteria.** `pnpm test:e2e F79 --manifest tools/replay-phase-checks.json`,
`pnpm test:e2e F47` and `pnpm test:e2e F65` pass; affected unit/lint/typecheck/build pass. Automated
critical/serious axe violations = 0; horizontal overflow ≤1 CSS px; all mobile target boxes ≥44 px;
sheet ≤60% viewport height. Any unexecuted human screen-reader/visual judgment is NOT RUN with
reason, not a WCAG certification claim.

**Completion conditions.** Real-screen targets/receipts and all executable accessibility/layout
criteria pass; evidence complete, no Critical/High issue. AUTO-ACCEPTED; no user gate.

### F80 — Complete replay walks, final content, documentation and regression gate

**Objective.** Verify every promised behavior against real replay services and finish the migration.

**Prerequisites.** F71–F79 complete; all screens/anchors/account switching available.

**Scope.** Complete A/B/C tours, alternate outcomes, content review, compatibility cleanup and
targeted regressions. No broad unrelated remediation, paid/live validation or deployment.

**Affected files.** Create `tests/e2e/f80-tour-replay.spec.ts`. Modify existing
`tests/helpers/tour.ts`, `fixtures/scenarios/manifest.json` (copy only),
`packages/contracts/src/demo.ts`, `packages/application/src/demo/catalog.ts`,
`tests/unit/f55-demo-catalog.test.ts`, `tests/integration/f55-demo-library.test.ts`,
`tests/e2e/f55-demo-library.spec.ts`, `docs/DEMO.md`, `docs/UI.md`, `docs/CONTRACTS.md`,
`docs/DEVELOPMENT.md`, `tools/generate-openapi.mjs`, `docs/openapi.json`, supplemental manifest.
Delete existing `apps/web/src/features/demo/guided-path.tsx` after checking all imports removed.

**Implementation instructions.**

1. Use one serial real-service fixture set for this spec. Start simulator/extractor/API with its
   worker intentionally stopped; launch A once and assert slow/max-wait hints with no fake
   completion. Browser timers may be advanced for these UI deadlines; server/DB/worker clocks and
   workflow responses stay real, so elapsed browser time cannot establish completion. Start the same owned worker and
   continue that same A case through evidence and calculation,
   exact proposal, separate role approvals as required by the actual revision, persisted effect
   receipts. Verify PO creation does not increase on-hand stock; no fake role or receipt success.
2. Walk B: launch, waiting input, correction saved with reason through real form, real Resume
   workflow, deterministic report, finance decision, actual disposition receipt. No model guess or
   invented source span. Reuse F35's exact fixture behavior and correction example.
3. Walk C return through creation/capture, exact intake, Request/Resolution/Communication,
    conditional Links skip, typed ops approval and receipts. Separately exercise billing child wait
    and damaged-item escalation; these tours remain finishable with honest outcomes and no false
   success. Check its bound template prefill on first intake entry, Back/Next and reload before
   submission. Do not auto-operate a linked child to force a happy result; the supported two-role C
   approval branch is covered by F78's separate seeded proposal and remains in the final gate.
4. After the worker-start check in step 1, use Retry status to observe real progress; do not launch
    A again. Test failed/blocked and partial/unknown receipt branches with
    controlled test data; do not introduce browser fault controls into product UI.
   Use separate controlled customer-v1 cases for Start/Resume after rejection and expiry with runs
   waiting_input: show the terminal outcome, no active approval binding and no approval guidance.
   Do not alter the completed A/B walks or add another one-shot launch for these checks.
5. Check every explanation/action/role/control label against rendered UI; preserve 3/9/7/8 steps
   and stable ids, dynamic role text and replay/live honesty. Replace DEMO.md's duplicated step
   lists with how to start/resume tours, prerequisites, actual account switching, limitations and
   links to the single manifest. Describe architecture/deep links/storage/read-only exception in
   UI/CONTRACTS; document supplemental runner commands in DEVELOPMENT.
6. Remove generated guidedPaths adapter/method/schemas and obsolete panel; update all direct
   consumers and tests together, regenerate OpenAPI and ensure no stale API example remains.
   Preserve cost/pricing bytes and all non-tour catalog fields.

**Testing requirements.** Real-service browser gate with request instrumentation and actual receipt
assertions; full A/B/C progression and role switch; same-page visible highlights; reload, resume,
Restart/Exit, sandbox discard, off-target/browser history, keyboard/mobile/assistant. Verify no
automatic navigation on poll result and no player business mutation. Use helpers that own services
and close resources even after failure. The helper must provide worker-only start/stop for the
stopped-worker case without terminating the simulator/extractor or another developer process.

**Acceptance criteria.** Run each once after the final code changes (repeat only failures/affected
checks after fixes):

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm test:unit tests/unit/f03-openapi.test.ts tests/unit/f71-tour-contracts.test.ts tests/unit/f72-tour-catalog.test.ts tests/unit/f73-action-progress.test.ts tests/unit/f74-tour-targets.test.ts tests/unit/f75-tour-state.test.ts tests/unit/f76-tour-conditions.test.ts tests/unit/f76-tour-polling.test.ts tests/unit/f55-demo-catalog.test.ts
pnpm test:integration F72 --manifest tools/replay-phase-checks.json
pnpm test:integration F73 --manifest tools/replay-phase-checks.json
pnpm test:integration F55
pnpm test:e2e F74 --manifest tools/replay-phase-checks.json
pnpm test:e2e F77 --manifest tools/replay-phase-checks.json
pnpm test:e2e F78 --manifest tools/replay-phase-checks.json
pnpm test:e2e F79 --manifest tools/replay-phase-checks.json
pnpm test:e2e F80 --manifest tools/replay-phase-checks.json
pnpm test:e2e F21
pnpm test:e2e F22
pnpm test:e2e F23
pnpm test:e2e F35
pnpm test:e2e F44
pnpm test:e2e F47
pnpm test:e2e F55
pnpm test:e2e F65
pnpm test:e2e F70
pnpm openapi:generate
pnpm docs:check
```

Every command exits 0. F70 here means its affected browser suite, not a claim of renewed human
acceptance or an instruction to run the original cumulative full gate. All requests initiated by
tour navigation/observation are same-origin GET; the only additional user-triggered auth mutation
is delegated existing logout/login. Real business action requests originate only from their actual
screen controls. No model/provider external request is introduced. Idle player request count = 0.

**Completion conditions.** Section 10's observable criteria all pass where executable; no
Critical/High finding remains; docs/OpenAPI/content are consistent; NOT RUN human/external checks
identified; exact results and changed memory notes recorded. F80 is AUTO-ACCEPTED under this plan's
protocol after implementation authorization. No additional human acceptance gate and no next
implementation/deployment activity is implied.

## 10. Final Acceptance Criteria

1. Exactly four validated manifest tours with 3/9/7/8 stable steps; all five explanation fields,
   real control labels, expected roles and honest outcomes. No duplicate authored guidedPaths.
2. Every applicable bound step either opens the exact case/tab/document/proposal or scrolls and
    highlights its current-page control. No generic-list fallback substitutes for a missing binding.
   C case destinations retain the validated template selector, including intake prefill after
   Next/Back/reload; no form values are added to stored progress.
3. Tour name, step/title, status/action and textual progress remain available across authenticated
   surfaces at 1440 and 360 px; collapsed state can reveal the full text without a focus trap.
4. Back/Next/Jump/Finish/Exit/Restart and browser-history off-target recovery work; unfinished
   checkpoints remain unfinished; completion never navigates on its own.
5. Reload and one-tab role switching preserve revalidated scope; sandbox changes clear the state;
   invalid/unknown/oversized storage is discarded and storage failure is explained.
6. A/B bindings come from the right launch; C candidates are validated as customer-v1 or explicitly
    selected. New revisions invalidate derived roles/applicability/effects. No queue absence proves
    completion, and no workflow status substitutes for a persisted receipt.
   Start/Resume observes terminal proposal diagnostics even without an active proposal binding;
   rejected/expired proposals with a waiting_input run are different_outcome, not missing actions.
7. B correction and real Resume workflow are both demonstrated. C return succeeds; billing wait
    and damaged escalation are truthful, inspectable and finishable without fabricated effects.
   A C plan requiring both approval roles stays on its existing approval step, guides each missing
   account in turn and becomes done only after the whole current revision is approved.
8. Polling obeys cadence, visibility, backoff, finite waits, epoch cancellation and zero idle reads;
    no duplicate timer or stale-account/sandbox response changes state.
   A legitimately pending secondary proposal is discovered on the existing bounded waiting cycle
   without another user action; discovery does not navigate automatically.
9. Existing authority, human whole-plan approval, conflict prevention, reset, replay/live label and
   cost boundaries remain verified. Tour business command count = 0; no provider credentials or
   evidence/customer data enters storage, manifest, logs or memory.
10. Every declared anchor exists in its relevant state; missing/delayed anchors degrade safely.
    Keyboard focus, one polite live region, skip link, reduced motion, ≥44 px controls, ≤60% mobile
    sheet and assistant coexistence pass automated checks with ≤1 px horizontal overflow.
11. All affected automated checks listed in F80 pass; documentation/OpenAPI match the implemented
    contract; manual screen-reader/visual, non-Chromium and any special-environment checks not
    executed are marked NOT RUN without claiming certification, live validation or production readiness.

## 11. Independent Critical Audit and Planning Verification

This section records planning verification only. Implementation acceptance commands above have not
been executed as part of drafting this document. The application behavior has been inspected in
source, not newly verified in a browser during planning.

Audit checklist: requirements coverage; architecture/contracts; bounded phase workloads; file-level
readiness; sequence/no forward dependencies; immediate phase verification; cross-phase naming and
scope; observational API security; truthful replay/account/receipt semantics.

Corrections made during source analysis: actor-filtered queue cannot establish role completion;
run/history do not expose receipts; B needs an explicit resume; viewer approval screen is guarded;
C damaged-item is an escalation; shell needs sandbox id/session bridge; current F-stage tooling
cannot directly run an unregistered plan or propagate alternate manifests through the full gate.
The resulting contracts, endpoint, content corrections and standalone runner commands are specified
above.

An independent read-only review agent audited the complete draft and relevant sources, followed
by the author's own coverage/dependency/contract checks. Initial findings and their resolutions:

| Severity | Finding | Correction |
| --- | --- | --- |
| High | B compared logical document id with document-version id | §6.5 now checks logical ids separately and resolves the actual version through DocumentVersion.id; case/sandbox/version checks are explicit. |
| High | E2E range included phases with no E2E and would share one-shot launch state across specs | §6.10 and F80 invoke each real suite separately; one serial fixture set launches A/B once and starts its worker after the stopped-worker observation. |
| Medium | Legacy guided-path description allowed only 400 characters but context allows 500 | §6.1 bounds the generated compatibility description and parses it through the old schema; F72 tests the limit. |
| Medium | Anonymous login reload had no trusted account-hint source | §6.6/F78 use validated provider definitions across logout and an exact generic fallback after a full anonymous reload; no protected read or second content map. |
| Medium | Optional evidence selector lacked a field/source/binding definition | §6.2 does not generate evidence-specific destinations; existing external evidence query behavior is preserved and tested. |

The follow-up review rechecked the changed sections and dependencies and reported no remaining
High or Medium implementation blocker. Additional corrections explicitly cover restore bootstrap,
backoff while status_unavailable, end-card revalidation, current-proposal pagination and actual C
input evidence. No review agent modified files or ran application tests.

Executed planning verification:

- Inline Python structural/path inspection: PASS — ten ordered phases F71–F80, all eight required
  phase fields, all eleven plan sections, balanced code fences, no TODO/TBD/FIXME; all 60 existing
  concrete file references resolved and all 35 absent paths were identified as proposed files.
- `export PATH=/home/alex/.nvm/versions/node/v26.13.1/bin:$PATH` then `pnpm docs:check`: PASS,
  exit 0; documentation check passed for the unchanged 74 original stages and OpenAPI drift passed.
- Repository status inspection: only the requested plan is newly added by this task; prior
  untracked requirements/live-audit documents are preserved. No application source changed.

Implementation unit/integration/E2E checks: **NOT RUN** — this is a planning task. Live model,
deployment, sandbox reset and human product acceptance: **NOT RUN / outside this task**. The
final artifact is a completed implementation plan, not an implemented or accepted feature.

### Approved scoped remediation (2026-12-06)

A subsequent plan review identified findings 1–6 below; the user explicitly approved all six for
plan-only remediation. Their identifiers retain the meaning of that review report. No application
code, foundation document or agent-memory file is changed by this remediation.

| Finding | Severity | Applied plan correction and dependent instructions |
| --- | --- | --- |
| 1 | Major | §6.2 preserves the validated C template selector and form prefill; F74/F77/F80 verify Next, Back and reload. |
| 2 | Medium | §6.1/§6.5 define missing_roles-driven whole-plan approval within the existing C step; F71/F72/F76–F78 cover schema, accounts, role changes and safe login fallback. |
| 3 | Medium | §6.4–§6.6 separate terminal proposal diagnostics from active bindings and input/approval suggestions; F75/F76/F80 cover Start/Resume after rejection/expiry. |
| 4 | Medium | F73 updates and runs the exact F03 OpenAPI path-list test; F80 includes that regression command. |
| 5 | Minor | §6.5–§6.7 classify expected secondary resource creation as waiting_system on the existing bounded cycle; F76/F77 verify discovery without automatic navigation. |
| 6 | Minor | §6.3/F73 preserve ActionProposalDetail, including revision.createdBy, while excluding decision actors and full receipt bodies; response logging remains prohibited. |

F71–F80 identifiers/order, 3/9/7/8 initial step counts, original phase manifest, GET-only business
observation, authority boundaries and cost/pricing constraints remain unchanged. The approval is
not authorization to implement these phases, run their application acceptance suites, deploy or
reset a sandbox. Application unit/integration/E2E checks remain **NOT RUN** in this plan-only task.

Executed checks for this plan-only remediation, not implementation acceptance:

- `source "$HOME/.nvm/nvm.sh" && nvm use 26.13.1 && node tools/check-docs.mjs`: PASS, exit 0;
  documentation links/original 74-stage alignment and existing OpenAPI drift check passed.
- `git diff --no-index --check -- /dev/null docs/REPLAY_IMPROVEMENTS_plan.md`: PASS, exit 0;
  checks the plan even though it is currently untracked.
- `rg --count` on the overview/supply/reconciliation/customer sequence rows and phase headings:
  3/9/7/8 steps and ten F71–F80 phase headings, unchanged.
- Independent read-only post-remediation verification of findings 2 and 3 and their direct
  cross-phase dependencies: no remaining material finding; static verification only, with no
  application tests or file changes by the reviewer.
