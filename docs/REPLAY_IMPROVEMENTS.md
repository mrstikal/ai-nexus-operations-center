# Demo Replay Walkthrough Player — Improvement Proposal

Status: **proposal / design basis for a future implementation plan**. Nothing in this document is
implemented or authorized for implementation yet. Written 2026-12-06 against commit `37f5c33`.

## 1. Summary

The `/demo` page renders four guided paths ("60-second overview" and three five-minute walks A, B,
C) as plain numbered link lists. A quarter of the links point at the page the user is already on and
therefore do nothing visible; the rest open a generic list screen (`/cases`, `/approvals`,
`/documents`) instead of the concrete case, document or proposal the walk is about. Once the user
follows a link, the guide disappears: there is no indication of which walk and step they are in,
what to do next, or how to go back.

This proposal replaces the link lists with a **Demo Tour Player**: a persistent, non-modal dock
that stays visible on every authenticated screen while a tour is active. It shows the current step
(`Step 3 of 9`), offers **Back / Next** and a step scrubber, navigates to the *exact* record the
step is about, highlights the control the user should look at, and explains for every step:

- **What is happening** — the current system state (for example "the worker is extracting the
  supplier notice");
- **Why it matters** — what this screen is for in a real operation;
- **What it demonstrates** — the capability or guarantee being proven (AI vs. deterministic logic
  vs. human control);
- **Your action** — what the user is expected to do now, including the required account/role;
- **Look for** — concrete observable details on the screen.

The player reads live case/run/proposal state, so it knows when the worker is still busy, when the
case is ready for the next step, and when a role switch is needed. It never performs a business
action on the user's behalf: every mutation is still done by the user on the real control.

## 2. Current State Analysis

Source of truth for this section: code reading at commit `37f5c33`. The behavior described below
is derived from the code; it was not re-recorded in a browser session for this document.

### 2.1 How guided paths work today

| Layer | Location | Behavior |
| --- | --- | --- |
| Content | [fixtures/scenarios/manifest.json](../fixtures/scenarios/manifest.json) (`guidedPaths`) | Each step is only `{ label, href, description }`; `href` must match `^/[A-Za-z0-9/_-]*$`, so no query string, no hash, no record id. |
| Contract | [packages/contracts/src/demo.ts](../packages/contracts/src/demo.ts) (`DemoGuidedStepSchema`, `DemoGuidedPathSchema`) | Strict schema with the three fields; 2–12 steps per path. |
| Loader | [packages/application/src/demo/catalog.ts](../packages/application/src/demo/catalog.ts) | Validates ids/href; `REQUIRED_DEMO_GUIDED_PATH_IDS` = `overview-60s`, `supply-5m`, `reconciliation-5m`, `customer-5m`. |
| UI | `apps/web/src/features/demo/guided-path.tsx` (removed in F80; replaced by the tour library) | Static `<ol>` of `next/link` elements plus the description; no state, no progress, no context outside `/demo`. |
| Page | [apps/web/src/features/demo/demo-launcher.tsx](../apps/web/src/features/demo/demo-launcher.tsx) | Renders cost preview, guided paths, catalog, customer launcher, reset and provenance on one long page. |
| Tests | [tests/unit/f55-demo-catalog.test.ts](../tests/unit/f55-demo-catalog.test.ts), [tests/e2e/f55-demo-library.spec.ts](../tests/e2e/f55-demo-library.spec.ts) | Assert that the four paths exist, steps start with `/`, `supply-5m` has 4 steps, and the overview's first link navigates to `/`. |

### 2.2 Step-by-step behavior of the shipped content

| Path | # | Label | `href` | What the user experiences |
| --- | --- | --- | --- | --- |
| overview-60s | 1 | Open the operations dashboard | `/` | Opens the dashboard; the guide is gone. |
| | 2 | Compare the three complete paths | `/demo` | **No visible effect** — link to the current page. |
| | 3 | See the human control point | `/approvals` | Opens the queue, which is empty on a fresh sandbox; nothing explains that. |
| supply-5m | 1 | Launch a supply replay | `/demo` | **No visible effect.** The launch button is on a card further down the page. |
| | 2 | Open the linked case | `/cases` | Generic case list. The catalog already knows `latestLaunch.caseId` but does not use it. |
| | 3 | Approve the whole plan | `/approvals` | Generic queue; requires signing in as another account, which ends on `/` with no way back into the walk. |
| | 4 | Inspect the simulated effect | `/cases` | Same generic list as step 2; the user must find the case and the right tab again. |
| reconciliation-5m | 1 | Launch the reconciliation replay | `/demo` | **No visible effect.** |
| | 2 | Correct the extracted field | `/documents` | Generic document center; `latestLaunch.documentId` is known but unused. |
| | 3 | Review the deterministic report | `/cases` | Generic list; the report lives on a specific case tab. |
| | 4 | Record the finance decision | `/approvals` | Generic queue; role switch unsupported. |
| customer-5m | 1 | Create a customer request | `/demo` | **No visible effect.** The customer launcher is a separate section far below. |
| | 2 | Record the exact request | `/cases` | Generic list. A C case is created through `POST /api/v1/cases`, so nothing in the catalog even knows its id. |
| | 3 | Inspect eligibility and evidence | `/cases` | Same generic list as step 2. |
| | 4 | Approve the typed plan | `/approvals` | Generic queue. |

Result: 4 of 15 steps are dead links, 10 open a generic screen without the record the step is
about, and only the overview's dashboard link lands exactly where intended.

### 2.3 Root causes

1. **Static content model.** A step is a bare route. It cannot express "the case created by this
   walk", a tab, a record, a role or a completion condition.
2. **No player state.** Nothing remembers which walk is active, which step the user is on, or which
   case/document/proposal the walk is bound to. Leaving `/demo` loses all context.
3. **The action is not part of the step.** Step text says "launch it", but the real launch control
   is elsewhere on the page and nothing points to it.
4. **Asynchronous workflow is invisible to the guide.** After a launch, the worker extracts,
   matches, calculates and proposes; the user cannot tell when the case is ready for the next step,
   or whether a waiting state is expected (B waits for a human correction by design).
5. **Role switching breaks the flow.** Approval steps need `ops.approver` and/or `finance.admin`.
   Sign-out goes to `/login`, and a successful login always goes to `/`
   ([apps/web/app/login/login-form.tsx](../apps/web/app/login/login-form.tsx)).
6. **Target screens lack deep links.** The case workbench accepts only `?evidence=` and
   `?customerTemplate=` ([apps/web/app/cases/[id]/page.tsx](../apps/web/app/cases/[id]/page.tsx)); the
   initial tab cannot be chosen. The approval center has no selection parameter at all
   ([apps/web/src/features/actions/approval-table.tsx](../apps/web/src/features/actions/approval-table.tsx));
   it only paginates the queue. `/documents/:id` exists and is usable.
7. **Duplicated walk content.** The five-minute path also exists as prose in
   [docs/DEMO.md](DEMO.md); the manifest and the doc can drift.

## 3. Goals and Non-Goals

### 3.1 Goals

- **G1 Orientation.** At any moment during a tour the user sees the tour name, the current step
  number and title, overall progress, and whether they are on the step's screen.
- **G2 Progression.** Back / Next and direct jump to any step; every step navigates to the exact
  record and tab it is about; same-page steps scroll to and highlight the relevant control.
- **G3 Explanation.** Each step explains what is happening, why it matters, what it demonstrates and
  what the user must do, in plain text, close to the screen it describes.
- **G4 Live awareness.** The player reflects real case/run/proposal state: waiting for the worker,
  ready for the user, done, or an honest non-happy outcome.
- **G5 Continuity.** The tour survives client navigation, page reload, and the sign-out/sign-in role
  switch in the same browser tab.
- **G6 Accessibility and responsiveness.** Keyboard-only operation, screen-reader announcements,
  reduced motion, no page-level horizontal overflow at 360 CSS px, coexistence with the assistant
  side panel.
- **G7 Single content source.** Tour content lives in the demo manifest and is validated by the
  catalog loader; documentation links to it rather than duplicating it.

### 3.2 Non-goals

- No automation of business decisions. The player never approves, rejects, edits, records input,
  resolves without action, resets the sandbox or launches a scenario. The human control point is the
  thing being demonstrated.
- No slides, screenshots, videos or simulated screens. F55 requires guided paths to use actual
  screens; the player is an overlay on the real application.
- No new workflow, executor, model call or live mode. Replay remains the only enabled mode; no
  replay/live label changes.
- No browser control of guided fault variants (`worker-crash`, `receipt-timeout`, `partial-action`,
  `cancel-during-command`). They stay owned-harness manual steps.
- No server-side tour progress, analytics or telemetry in the first iteration.
- No third-party tour library (Shepherd, driver.js, Intro.js, React Joyride). They are modal or
  overlay-blocking by default, add supply-chain/license surface under the F64 gate, and do not
  understand the asynchronous workflow. The required behavior is small enough to own.

## 4. Options Considered

| Option | Description | Verdict |
| --- | --- | --- |
| A. Fix the links only | Point steps at `/cases/:id`, add hashes for `/demo` | Insufficient: still no orientation, no next step, no role switching, no async awareness. Useful as a by-product (deep links) only. |
| B. Separate player page with an embedded frame | `/demo/tour/:id` showing explanations next to an `<iframe>` of the app | Rejected: duplicate shell and session inside a frame, CSP/`frame-ancestors` changes, broken focus order, poor 360 px layout. |
| C. Modal spotlight tour (classic product tour) | Dimmed backdrop, popovers attached to elements | Rejected: blocks the very controls the user must operate, fragile with async-loaded content, hostile to mobile and screen readers. |
| D. **Persistent non-modal dock + symbolic targets + live checkpoints** | Shell-level dock, steps resolved to exact records, read-only state polling, highlight without backdrop | **Recommended.** Matches the existing non-modal assistant-panel pattern (F47), keeps real screens fully usable. |

## 5. Proposed Solution: Demo Tour Player

### 5.1 Concepts

- **Tour** — an evolution of today's guided path (same ids, richer content).
- **Step** — a unit with a symbolic *target*, an *explanation*, a *required role*, an *expected
  action*, optional *anchors* to highlight, an optional *completion condition* and an optional
  *applicability condition*.
- **Binding** — the concrete records a tour works with: `caseId`, `documentId`, `runId`,
  `proposalId`. Bindings come from server state (A/B launch status) or from the user's own action
  (C customer case creation), never from free text.
- **Player** — the client-side state machine plus the dock UI, mounted once at the app root and
  rendered inside the authenticated shell.
- **Tour library** — the replacement for the link lists on `/demo`: tour cards with
  Start / Resume / Restart and a step preview.

### 5.2 User journey (supply tour A, condensed)

1. On `/demo`, the user presses **Start** on "Supply exception (A)". The dock opens at step 1; the
   page scrolls to the `a-supplier-delay` card and highlights **Launch replay**.
2. The user presses the real **Launch replay** button. The dock detects the recorded launch, binds
   the case/document ids and shows "Done — next: watch the worker investigate".
3. **Next** navigates to `/cases/<caseId>?tab=overview`. The dock shows "Waiting for the worker…"
   with an explanation of what the worker is doing, then announces "Ready" when the run reaches a
   waiting or terminal state.
4. Steps 3–6 move across the Evidence, Alternatives, Verification and Actions tabs of the *same*
   case, each with its own explanation and highlighted elements.
5. Step 7 needs `approver_ops`. The dock says so, names the `ops.approver` account and offers
   **Switch account** (the existing sign-out). After signing in again, the dock reappears with
   "Welcome back — continue at step 7" and **Next** opens `/approvals?proposal=<proposalId>` with
   the exact revision selected.
6. Step 8 (finance) appears only if the revision's `requiredRoles` include `approver_finance`.
7. The final step opens the case history / run trace, waits for the simulated execution and ends
   with a recap of what was demonstrated and links to the other tours.

### 5.3 Dock anatomy

Desktop (≥ 1024 px), floating bottom-right card, 360–400 px wide, expanded:

```text
┌───────────────────────────────────────────────────────────┐
│ DEMO TOUR · Supply exception (A)              [–]  [Exit] │
│ Step 3 of 9 · Evidence and extraction                     │
│ ■■■□□□□□□                                     ~5 min       │
├───────────────────────────────────────────────────────────┤
│ ● Ready · run waiting for approval                        │
│                                                           │
│ YOUR ACTION  (operator)                                   │
│ Open a source entry and compare the highlighted page      │
│ span with the extracted "revised quantity".   [Show me]   │
│                                                           │
│ ▾ What is happening                                       │
│   The worker read the supplier notice and stored each     │
│   extracted field with its exact source locator.          │
│ ▸ Why it matters                                          │
│ ▸ What this demonstrates     [AI] [Deterministic] [Human] │
│ ▸ Look for                                                │
├───────────────────────────────────────────────────────────┤
│ [‹ Back]      On screen: Case · Evidence ✓      [Next ›]  │
└───────────────────────────────────────────────────────────┘
```

Collapsed (any width; default on 360 px after a navigation):

```text
┌───────────────────────────────────────────────┐
│ Tour A · 3/9 · ● Ready        [‹]  [▴]  [›]   │
└───────────────────────────────────────────────┘
```

Off-target state (the user navigated elsewhere, for example with the browser back button):

```text
│ ⚠ This step happens on: Case CASE-…1f3a · Evidence tab     │
│   You are on: Approvals              [Go to step screen]   │
```

Elements:

| Element | Behavior |
| --- | --- |
| Header | Tour title, `Step n of m · <step title>`, segmented progress (done / current / pending / skipped), duration label, collapse and exit controls. |
| Status line | One of the step states in section 5.7 with icon + text (never color only). Updates are announced politely. |
| Your action | Always visible. Imperative sentence, required role in parentheses, optional **Show me** button that scrolls to and highlights the anchors. |
| Explanation sections | Disclosure widgets (`<details>`-like): *What is happening*, *Why it matters*, *What this demonstrates* (with capability tags `AI`, `Deterministic`, `Human control`, `Simulated effect`), *Look for*. *What is happening* is expanded by default on the first visit of a step. |
| If stuck | Shown only when the step is waiting longer than its hint threshold or a prerequisite is missing (for example "No worker picked up the run; `pnpm dev` starts the worker"). |
| Footer | **Back**, an on-screen indicator, **Next** (labelled **Finish** on the last step). **Next** is always enabled; when the completion condition is not met it shows a non-blocking note ("You can continue, but the case is not ready yet"). |
| Step scrubber | Expandable list of all steps with state icons; each entry jumps to that step. |

Placement rules:

- The dock is not a dialog: no backdrop, no focus trap, the page stays fully operable.
- When the assistant side panel (F47) is open on the case workbench, the dock collapses to the bar
  and shifts left of the panel; at 360 px it collapses into the bar above the panel.
- At 768 px and below the dock becomes a bottom sheet (full width, max 60 % viewport height,
  internal scrolling) and the page receives bottom padding equal to the collapsed bar so no content
  is permanently covered.

### 5.4 Navigation semantics

- **Next** resolves the next applicable step's target, navigates with client-side routing (or only
  scrolls/highlights when the target is the current page), and moves focus to the dock's step
  heading so a screen reader reads the new step.
- **Back** goes to the previous applicable step's screen. It is a revisit only: the dock states
  "Back revisits the screen; it never undoes a recorded action".
- **Jump** via the scrubber behaves like Next/Back to an arbitrary step. Unmet prerequisites are
  shown ("This step needs the case launched in step 1") with a button to go to the prerequisite
  step; jumping is never silently refused.
- **Browser back/forward** does not change the player step. The dock switches to the off-target
  state with **Go to step screen**.
- **Not applicable steps** (applicability condition false, for example the finance approval when the
  revision does not require `approver_finance`) are skipped by Next/Back and shown as "skipped —
  not required for this revision" in the scrubber.
- **No automatic navigation.** When a completion condition becomes true, the dock announces it and
  emphasizes **Next**, but never navigates on its own; auto-advance would pull the user away while
  they are reading.
- **Exit** clears the active tour state. **Restart** (from the library card) starts at step 1 and
  keeps existing bindings only if the sandbox and scenario launch are unchanged.

### 5.5 Targets and deep links

Steps declare a symbolic target from a closed registry; the client resolves it to a same-origin path
using bindings. Raw URLs are not accepted in the manifest.

| Target | Resolves to | Needs binding | New capability required |
| --- | --- | --- | --- |
| `dashboard` | `/` | — | Anchor attributes only |
| `demo.catalog` (+ `scenarioId`) | `/demo#demo-scenario-<id>` | — | Programmatic scroll + highlight for same-page targets (the card ids already exist) |
| `demo.customer` (+ optional `customerTemplateId`) | `/demo#customer-launch-panel` | — | Section id on the customer launcher; per-template anchor |
| `approvals.queue` | `/approvals` | — | — |
| `approvals.proposal` | `/approvals?proposal=<proposalId>` | `proposalId` | Approval center reads `?proposal=`, loads the detail via the existing `GET /api/v1/proposals/:proposalId` even when the item is not on the current queue page, and selects it |
| `case` (+ `tab`, optional `evidence`) | `/cases/<caseId>?tab=<tab>` | `caseId` | Workbench reads `?tab=`, validates it against the tabs available for that case (falls back to the default tab), keeps `?evidence=` precedence |
| `document` | `/documents/<documentId>` | `documentId` | Anchor attributes on the correction form and extracted fields |
| `cases.list`, `documents.list` | `/cases`, `/documents` | — | Kept only for the overview tour |

Resolution rules:

- Every id is validated with `UuidSchema` before it is placed in a path; tab keys come from a closed
  enum; the resulting path must match the existing guided-href pattern plus the allowed query keys
  (`tab`, `evidence`, `proposal`). Anything else resolves to "target unavailable" with an
  explanation, never to a guessed URL.
- `proposalId` is resolved lazily from `GET /api/v1/cases/:caseId/proposals`, choosing the newest
  proposal in `pending_approval` (or the newest `approved` one for post-approval steps). A
  superseded revision is never selected.
- Same-page targets (`/demo` → `/demo#…`) scroll and highlight without a navigation. This alone
  fixes the four dead links.

### 5.6 Bindings

| Tour | Binding source | How it is captured |
| --- | --- | --- |
| overview-60s | none | — |
| supply-5m | launch of `a-supplier-delay` | `GET /api/v1/demo/scenarios` → `scenarios[].latestLaunch` (`caseId`, `documentId`, `runId`, `caseStatus`, `runStatus`). Server truth, survives reload and account switches. |
| reconciliation-5m | launch of `b-invoice-reconciliation` | Same as above. |
| customer-5m | C customer case created by the user | The customer launcher already navigates to `/cases/<id>?customerTemplate=<templateId>`. While a C tour waits for its case, the player binds the case from that navigation. Fallback: on a case workbench whose run is the customer workflow (`RunDetail.definitionName`; the case summary itself carries no scenario field), the dock offers **Use this case for the tour**. |

If a tour starts while its scenario is already launched in the current sandbox (`launchState` is
`launched`), the library card offers **Continue with the existing case** (bind `latestLaunch` and
derive the starting step from its state, section 5.8) or, for admins, a pointer to the existing
sandbox reset panel. It never offers a hidden reset.

### 5.7 Step states and live checkpoints

Per-step state, computed by the player:

| State | Meaning | Dock presentation |
| --- | --- | --- |
| `prerequisite_missing` | A required binding or earlier condition is absent | Explanation + **Go to step n** |
| `role_mismatch` | The signed-in roles do not include `requiredRole` | Role/account name + **Switch account** |
| `waiting_system` | The worker/extractor is expected to change state | Progress text from `waitHint`; after `waitHint.slowAfterSeconds` the *If stuck* block appears |
| `ready` | The screen is in the state the step explains; the user acts | **Your action** emphasized |
| `done` | Completion condition met | "Done — next: <title>", **Next** emphasized |
| `different_outcome` | The run reached a legitimate non-happy state (`failed`, `blocked`, `budget_exhausted`, `cancelled`, case `escalated`) | Honest explanation that this is a safe outcome, link to the run trace; Next stays available |
| `status_unavailable` | Reads failed repeatedly | Neutral note; manual Next still works |

Completion conditions form a closed union evaluated only from existing read endpoints:

| Condition | Data source |
| --- | --- |
| `manual` | The user presses Next (observation steps) |
| `launch_recorded` | `GET /api/v1/demo/scenarios` → `latestLaunch !== null` for the bound scenario |
| `customer_case_bound` | Player state |
| `run_status` (`in: WorkflowStatus[]`, optional `waitReason`) | `latestLaunch.runStatus` or `GET /api/v1/cases/:caseId/run` (`status`, `waitReason`) |
| `case_status` (`in: CaseStatus[]`) | `latestLaunch.caseStatus` or `GET /api/v1/cases/:caseId` |
| `proposal_status` (`in: ActionProposalStatus[]`) | `GET /api/v1/cases/:caseId/proposals` |
| `role_filled` (`role`) | Approval queue item `filledRoles`, or proposal status `approved` once the item leaves the queue |
| `human_input_recorded` | Case evidence of kind human input / correction, or the run leaving the input wait |
| `execution_recorded` | Run detail steps / case history entry for the simulated receipt (exact field to be confirmed in phase R4) |

Applicability conditions (closed union): `role_required_by_revision` (`role`), `variant_is`
(`customerTemplateId[]`), `link_present` (linked child case exists).

Polling policy:

- No request at all while no tour is active (protects the F65 performance baseline).
- While a step is `waiting_system`: poll every 4 s with the tab visible; pause when
  `document.hidden`; exponential backoff on errors; stop after the step's maximum wait and switch to
  the *If stuck* text.
- While a step is `ready` and has a non-manual completion: poll every 15 s (the user may act in
  another tab).
- Prefer the single catalog read for A/B status; use the persisted run SSE
  (`GET /api/v1/runs/:runId/events`) only as a later optimization.
- All reads are same-origin `GET` with the session cookie through the existing proxy.

### 5.8 Smart resume

Each step may declare an `entryWhen` condition. When a tour starts with an existing binding (or
resumes after a reload), the player proposes the first step whose `entryWhen` holds and whose
completion does not, for example "This case is already waiting for approval — continue at step 7?".
The user can accept or start from step 1.

### 5.9 Role-aware steps and account switching

- Each step declares `requiredRole` (`viewer`, `operator`, `approver_ops`, `approver_finance`,
  `admin`) and the tour declares the demo account that holds it, taken from
  [fixtures/users/roles.json](../fixtures/users/roles.json) (`operator`, `ops.approver`,
  `finance.admin`).
- The dock compares it with the roles already present in the shell account data. On mismatch it
  shows the account username and a **Switch account** button that triggers the existing sign-out
  flow ([apps/web/app/sign-out-button.tsx](../apps/web/app/sign-out-button.tsx)).
- Tour state lives in `sessionStorage` (section 5.11) and therefore survives sign-out/sign-in in
  the same tab. The login page shows a small banner "Demo tour in progress — sign in as
  `ops.approver` to continue step 7". After login the shell lands on `/` and the dock offers
  **Continue**.
- Optional (phase R5): a validated `returnTo` parameter on `/login` limited to the same path
  pattern and query keys as tour targets, so login can return straight to the step screen. Without
  strict validation this would be an open redirect; if the validation cannot be made trivial, keep
  the `/` landing plus **Continue**.
- The player never reads, stores, prints or pre-fills passwords. It only names the account. Where
  the password is, stays as documented in [docs/DEMO.md](DEMO.md).
- A viewer-only account can run every tour read-only; operator/approver steps show the
  `role_mismatch` state with the explanation that the API would reject the action with `403`.
- Approval steps derive their text from the revision: "Still missing: `approver_finance`" comes
  from `missingRoles`, not from static content.

### 5.10 Highlighting and anchors

- Target screens get stable `data-tour-anchor="<id>"` attributes from a **closed anchor registry**
  in contracts (for example `demo.scenario.launch`, `demo.customer.template`, `case.tab`,
  `case.evidence.locator`, `case.alternatives.table`, `case.verification.summary`,
  `case.actions.revision`, `approvals.decision`, `document.correction`, `case.history.receipt`,
  `dashboard.attention`). Parameterized anchors carry a second attribute
  (`data-tour-key="a-supplier-delay"`).
- **Show me** and step entry scroll the first visible anchor into view (`block: 'center'`), apply a
  focus-independent outline class and, for interactive anchors, do not move focus unless the user
  pressed **Show me** with the keyboard.
- Content loaded asynchronously is handled by a bounded retry (for example 20 attempts over 10 s,
  or a scoped `MutationObserver` disconnected after success/timeout). A missing anchor degrades to
  text-only guidance; it never throws.
- The highlight respects `prefers-reduced-motion` (no pulse) and uses outline + text label, not
  color alone.
- Anchors never change application behavior; they are inert attributes.

### 5.11 Player state and persistence

```ts
// sessionStorage key: 'nexus.demoTour.v1' — non-secret, validated with zod on every read.
interface DemoTourState {
  readonly version: 1;
  readonly sandboxId: string;          // discard state when the active sandbox changes (F56 reset)
  readonly tourId: string;             // must exist in the current catalog
  readonly stepId: string;             // stable step id, not an index
  readonly visitedStepIds: readonly string[];
  readonly bindings: {
    readonly scenarioId: string | null;
    readonly caseId: string | null;
    readonly documentId: string | null;
    readonly runId: string | null;
    readonly proposalId: string | null;
    readonly customerTemplateId: string | null;
  };
  readonly collapsed: boolean;
  readonly startedAt: string;          // ISO UTC
}
```

- `sessionStorage` (per tab) is chosen over `localStorage` so two tabs can run different tours and
  nothing lingers after the tab closes; over URL parameters so target screens stay clean and
  redirects (login) do not lose it; over a server table to avoid a migration, audit noise and
  multi-user semantics for a demo aid.
- Stored data is limited to ids and UI flags: no evidence text, no customer data, no tokens.
  Tampering can at most redirect the user to another same-origin screen, where the API enforces
  authorization as usual.
- Invalid, unknown-tour or other-sandbox state is discarded with a short notice.
- The existing sign-out does not clear `sessionStorage`; this must be kept true and covered by a
  test, because account switching depends on it.

### 5.12 Tour library on `/demo`

The current "Guided paths" panel becomes a tour library at the top of `/demo`:

```text
┌ Guided tours ─────────────────────────────────────────────────────┐
│ 60-second overview          3 steps · ~1 min            [Start]   │
│ Supply exception (A)        9 steps · ~5 min       [Resume 3/9]   │
│   Accounts: operator, ops.approver, finance.admin                 │
│   Needs: worker running · fresh or continued a-supplier-delay     │
│   Scenario state: launched · run waiting approval                 │
│   ▸ Show steps                                                    │
│ Invoice reconciliation (B)  7 steps · ~5 min            [Start]   │
│ Customer request (C)        8 steps · ~5 min            [Start]   │
└───────────────────────────────────────────────────────────────────┘
```

- **Start / Resume / Restart** buttons replace the links. **Show steps** lists step titles; each
  entry is a "start here" button.
- Prerequisites are shown honestly: required accounts, the need for a running worker/extractor,
  and the scenario's current launch state from the catalog response.
- The existing catalog, customer launcher, reset panel and provenance stay below unchanged, gaining
  only anchor attributes.
- After the last step, the dock shows an **end card**: a recap of what was demonstrated (from the
  steps' `demonstrates` tags), links to the other tours and, for admins, a pointer to the reset
  panel to repeat a one-shot scenario.

### 5.13 Optional presentation mode (later)

For presenters, the overview tour could offer an opt-in auto-advance for observation-only steps
(`manual` completion, no required action) with a visible countdown, pause/stop control and no
auto-advance on interactive steps (WCAG 2.2.2). It is off by default and not part of the first
plan.

## 6. Content Model and Contract Changes

### 6.1 Manifest and schema

Bump the demo manifest to version 3 and replace `DemoGuidedStepSchema` with a richer strict schema.
The cost/pricing block must not change in the same edit (the catalog loader verifies it against
`config/pricing.snapshot.json`; see `agent-memory/lessons/f55-demo-catalog.md`).

```ts
// Sketch only; final names are decided in the implementation plan.
const TourRoleSchema = z.enum(['viewer', 'operator', 'approver_ops', 'approver_finance', 'admin']);
const CaseTabSchema = z.enum([
  'overview', 'alternatives', 'reconciliation', 'evidence', 'verification', 'memory',
  'history', 'trace', 'actions', 'resolution', 'communication', 'links',
]);

const TourTargetSchema = z.discriminatedUnion('screen', [
  z.object({ screen: z.literal('dashboard') }).strict(),
  z.object({ screen: z.literal('demo.catalog'), scenarioId: DemoScenarioIdSchema.optional() }).strict(),
  z.object({ screen: z.literal('demo.customer'), customerTemplateId: z.string().max(80).optional() }).strict(),
  z.object({ screen: z.literal('approvals.queue') }).strict(),
  z.object({ screen: z.literal('approvals.proposal') }).strict(),
  z.object({ screen: z.literal('case'), tab: CaseTabSchema }).strict(),
  z.object({ screen: z.literal('document') }).strict(),
  z.object({ screen: z.literal('cases.list') }).strict(),
  z.object({ screen: z.literal('documents.list') }).strict(),
]);

const TourCompletionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('manual') }).strict(),
  z.object({ kind: z.literal('launch_recorded') }).strict(),
  z.object({ kind: z.literal('customer_case_bound') }).strict(),
  z.object({ kind: z.literal('run_status'), in: z.array(WorkflowStatusSchema).min(1),
             waitReason: z.string().max(80).optional() }).strict(),
  z.object({ kind: z.literal('case_status'), in: z.array(CaseStatusSchema).min(1) }).strict(),
  z.object({ kind: z.literal('proposal_status'), in: z.array(ActionProposalStatusSchema).min(1) }).strict(),
  z.object({ kind: z.literal('role_filled'), role: TourRoleSchema }).strict(),
  z.object({ kind: z.literal('human_input_recorded') }).strict(),
  z.object({ kind: z.literal('execution_recorded') }).strict(),
]);

const DemoTourStepSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,59}$/),
  title: z.string().min(1).max(80),
  target: TourTargetSchema,
  requiredRole: TourRoleSchema,
  actionKind: z.enum(['observe', 'click', 'fill', 'approve', 'wait']),
  action: z.string().min(1).max(300),        // "Your action"
  context: z.string().min(1).max(500),       // "What is happening"
  purpose: z.string().min(1).max(400),       // "Why it matters"
  demonstrates: z.object({
    text: z.string().min(1).max(400),
    tags: z.array(z.enum(['ai', 'deterministic', 'human_control', 'simulated_effect', 'safety'])).min(1).max(4),
  }).strict(),
  lookFor: z.array(z.string().min(1).max(200)).max(4),
  anchors: z.array(TourAnchorIdSchema).max(4),
  completion: TourCompletionSchema,
  entryWhen: TourCompletionSchema.optional(),
  appliesWhen: TourApplicabilitySchema.optional(),
  waitHint: z.object({
    text: z.string().min(1).max(300),
    slowAfterSeconds: z.number().int().min(10).max(600),
    ifStuck: z.array(z.string().min(1).max(300)).max(3),
  }).strict().optional(),
}).strict();

const DemoTourSchema = z.object({
  id: DemoScenarioIdSchema,                  // keeps the four required ids
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(400),
  durationLabel: z.string().min(1).max(60),
  binding: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('none') }).strict(),
    z.object({ kind: z.literal('launch'), scenarioId: DemoScenarioIdSchema }).strict(),
    z.object({ kind: z.literal('customer_case'), customerTemplateIds: z.array(z.string().max(80)).min(1) }).strict(),
  ]),
  accounts: z.array(z.object({ username: z.string().max(80), role: TourRoleSchema }).strict()).max(4),
  prerequisites: z.array(z.string().min(1).max(200)).max(4),
  steps: z.array(DemoTourStepSchema).min(2).max(12),
}).strict();
```

### 6.2 Loader validation (fail closed, like the existing catalog)

- Tour and step ids unique; the four `REQUIRED_DEMO_GUIDED_PATH_IDS` remain required.
- `binding.scenarioId` exists and is launchable; `customerTemplateIds` exist in the customer
  template catalog.
- Every `case` target's tab is valid for the scenario family (supply vs. reconciliation vs.
  customer tabs).
- Steps that need a binding (`case`, `document`, `approvals.proposal`) only appear in tours with a
  binding.
- Anchors exist in the closed registry; roles exist in the role catalog; account usernames exist in
  `fixtures/users/roles.json` and hold the declared role.
- Text is plain: reject `<`, `>`, Markdown link syntax and control characters, consistent with the
  escaped-plain-text rule of the assistant panel.
- No step targets a guided fault or rejection-only variant as something to launch.

### 6.3 API

- `GET /api/v1/demo/scenarios` returns `tours` instead of (or in addition to, during one release)
  `guidedPaths`. `docs/openapi.json` must be regenerated (`pnpm openapi:generate`) and
  `docs:check` must stay green.
- No new endpoint is strictly required. Optional, decided in phase R4: an exact `caseId` filter on
  `GET /api/v1/approvals` so `role_filled` does not depend on queue pagination.

## 7. Frontend Architecture

New feature folder `apps/web/src/features/tour/`:

| Module | Responsibility |
| --- | --- |
| `tour-storage.ts` | zod-validated `sessionStorage` read/write, sandbox scoping, discard rules |
| `tour-provider.tsx` | Client context mounted in [apps/web/app/layout.tsx](../apps/web/app/layout.tsx) next to `RuntimeModeProvider`; holds the state machine; inert (no fetch) when no tour is active |
| `tour-targets.ts` | Closed target registry → validated same-origin path; same-page detection |
| `tour-conditions.ts` | Completion/applicability evaluators and the bounded polling scheduler |
| `tour-anchors.ts` | Closed anchor ids, `useTourHighlight` hook, bounded retry |
| `tour-dock.tsx` | Dock UI (expanded, collapsed, off-target, end card), live region, scrubber |
| `tour-library.tsx` | Replaces `guided-path.tsx` on `/demo` |
| `tour-login-banner.tsx` | Resume banner on `/login` |

Changes to existing code:

| File | Change |
| --- | --- |
| [packages/ui/src/shell.tsx](../packages/ui/src/shell.tsx) | Add an optional `overlaySlot` rendered after `main` (bottom padding when present) |
| [apps/web/src/features/runtime/runtime-shell.tsx](../apps/web/src/features/runtime/runtime-shell.tsx) | Pass the dock into `overlaySlot` |
| [apps/web/app/cases/[id]/page.tsx](../apps/web/app/cases/[id]/page.tsx), [apps/web/src/features/cases/case-workbench.tsx](../apps/web/src/features/cases/case-workbench.tsx) | Accept and validate `?tab=`; add anchors |
| [apps/web/app/approvals/page.tsx](../apps/web/app/approvals/page.tsx), [apps/web/src/features/actions/approval-table.tsx](../apps/web/src/features/actions/approval-table.tsx) | Accept `?proposal=`, preselect and load detail; add anchors |
| [apps/web/src/features/demo/demo-launcher.tsx](../apps/web/src/features/demo/demo-launcher.tsx), [apps/web/src/features/demo/catalog.tsx](../apps/web/src/features/demo/catalog.tsx), [apps/web/src/features/customer/request-intake.tsx](../apps/web/src/features/customer/request-intake.tsx) | Tour library, anchors, section id for the customer launcher |
| [apps/web/src/features/documents/document-detail.tsx](../apps/web/src/features/documents/document-detail.tsx), [apps/web/src/features/documents/correction.tsx](../apps/web/src/features/documents/correction.tsx) | Anchors |
| [apps/web/app/login/page.tsx](../apps/web/app/login/page.tsx) | Resume banner; optional validated `returnTo` |
| [apps/web/app/globals.css](../apps/web/app/globals.css) | Dock, bottom sheet, highlight, reduced motion, assistant-panel coexistence |
| [packages/contracts/src/demo.ts](../packages/contracts/src/demo.ts), [packages/application/src/demo/catalog.ts](../packages/application/src/demo/catalog.ts), [fixtures/scenarios/manifest.json](../fixtures/scenarios/manifest.json) | Schema, loader validation, content |
| [docs/DEMO.md](DEMO.md), [docs/UI.md](UI.md), [docs/CONTRACTS.md](CONTRACTS.md) | Describe the player; DEMO.md links to the tours instead of duplicating step lists |

## 8. Invariants the Player Must Keep

1. **Read-only.** The player issues only same-origin `GET` requests and client navigations. It holds
   no CSRF token and calls no command endpoint. Every mutation remains a user action on the real
   control.
2. **Real screens only.** No simulated UI, screenshots or slides.
3. **Closed vocabularies.** Targets, anchors, completion and applicability kinds, roles and tabs are
   closed enums; ids are UUID-validated; generated paths match the allowed pattern and query keys.
4. **Plain text.** Manifest text is rendered as escaped text; dynamic values (case reference,
   missing roles, run status) are inserted as text nodes.
5. **No secrets.** No passwords, tokens or evidence content in tour state, content or logs.
6. **Honest states.** Waiting, failure, blocked and escalated outcomes are shown as what they are;
   the player never fakes progress or hides a non-happy outcome.
7. **Authority unchanged.** The player does not change role checks, replay/live labeling, sandbox
   scoping, approval semantics or the used-sandbox/conflict behavior.
8. **Zero cost when idle.** No polling or extra request while no tour is active.

## 9. Accessibility and Responsiveness

- The dock is a labelled landmark (`<aside aria-label="Demo tour">`), reachable by a skip link
  ("Skip to demo tour") added after the existing skip-to-main link.
- No focus trap; `Escape` collapses the dock only while focus is inside it.
- After Next/Back/Jump, focus moves to the step heading in the dock; after **Show me**, focus moves
  to the highlighted element only if it is focusable.
- Status changes (`waiting_system` → `ready` → `done`) are announced through one polite live region;
  explanation text is not re-announced on polling.
- Progress is exposed as text ("Step 3 of 9, 2 done, 1 skipped"), not only as segments.
- All controls are buttons with visible focus outlines; minimum 44 × 44 px touch targets in the
  bottom sheet.
- `prefers-reduced-motion` disables scroll smoothing and highlight animation.
- No page-level horizontal overflow at 360 px with the dock expanded, collapsed, or alongside the
  assistant panel (reuse the existing `getBoundingClientRect().right` check from the F55 E2E test).

## 10. Draft Tour Content

Draft text to be verified against the actual screens during implementation (tab names, control
labels and role requirements can differ per variant; dynamic parts are marked `{…}`). Each row lists
target · required role · completion, then the key explanation points.

### 10.1 overview-60s (3 steps, no binding)

| # | Step | Target · role · completion | Explanation (condensed) |
| --- | --- | --- | --- |
| 1 | Where you are | `dashboard` · viewer · manual | *Happening:* the operations dashboard for the synthetic Northstar sandbox. *Why:* operators start from attention counts, not from raw events. *Demonstrates:* everything here is replay — no live model call, zero inference cost (`safety`). *Look for:* the Replay badge, sandbox name, simulated business date, attention counts. |
| 2 | What can be demonstrated | `demo.catalog` · viewer · manual | *Happening:* the catalog lists supply, reconciliation and customer paths plus safety and recovery variants. *Why:* each entry states the expected safe outcome, including infeasible or rejected ones. *Demonstrates:* outcomes are not pre-scripted successes (`safety`). *Look for:* expected situation, zero replay cost, disabled live mode. |
| 3 | The human control point | `approvals.queue` · viewer · manual | *Happening:* the approval center; empty until a scenario reaches a proposal. *Why:* every money, stock, message or status change waits for an exact whole-plan revision. *Demonstrates:* AI proposes, humans approve, the worker executes (`human_control`). *End card:* start tour A, B or C. |

### 10.2 supply-5m (9 steps, binding: launch `a-supplier-delay`)

| # | Step | Target · role · completion | Explanation (condensed) |
| --- | --- | --- | --- |
| 1 | Launch the supplier delay | `demo.catalog(a-supplier-delay)` · operator · `launch_recorded` | *Action:* press **Launch replay** on the highlighted card. *Happening:* the checked-in supplier notice for PO-2026-1001 goes through the ordinary document and case intake. *Demonstrates:* the demo uses the production intake path, not a shortcut (`deterministic`). *If launched already:* continue with the existing case. |
| 2 | The worker investigates | `case(overview)` · operator · `run_status in [waiting_approval, waiting_input, completed, failed, blocked]` | *Happening:* the worker extracts the notice, matches supplier and PO exactly, and computes coverage by deadline. *Wait hint:* usually seconds in replay; "queued" for long means no worker is running. *Demonstrates:* the workflow journal owns progress, the UI only reads it. |
| 3 | Evidence and extraction | `case(evidence)` · viewer · manual | *Action:* open the supplier notice evidence and compare the source locator with the extracted values. *Demonstrates:* AI extraction is bound to exact source spans (`ai`). *Look for:* page/span locator, revised quantity, new delivery date. |
| 4 | Shortage and options | `case(alternatives)` · viewer · manual | *Happening:* deterministic code computed the shortage, the waiting option and approved alternatives with their exact extra commitment. *Demonstrates:* numbers come from deterministic calculation, not from the model (`deterministic`). |
| 5 | Independent verification | `case(verification)` · viewer · manual | *Happening:* an independent review checks the proposal against evidence. *Demonstrates:* disagreement is surfaced, not hidden (`safety`). |
| 6 | The whole-plan proposal | `case(actions)` · operator · `proposal_status in [pending_approval]` | *Action:* read the revision, plan hash, policy revision and required roles; editing is optional and creates a new revision. *Demonstrates:* approval will bind this exact revision (`human_control`). *Dynamic:* "Required roles: {requiredRoles}". |
| 7 | Operations approval | `approvals.proposal` · approver_ops · `role_filled(approver_ops)` | *Action:* switch to `ops.approver`, review the selected revision and approve it. *Demonstrates:* operations cannot fill the finance slot; the result reports {missingRoles}. |
| 8 | Finance approval | `approvals.proposal` · approver_finance · `proposal_status in [approved]` · applies when `role_required_by_revision(approver_finance)` | *Action:* switch to `finance.admin` and approve the same revision. *Demonstrates:* only the complete role set approves; approval resumes the worker but is not execution. |
| 9 | The simulated effect | `case(history)` · viewer · `execution_recorded` | *Happening:* the worker performs the simulator command and records receipts. *Look for:* the receipt in history / run trace; the PO is created only after approval and no stock increases on order creation. *Demonstrates:* `simulated_effect`. *End card.* |

### 10.3 reconciliation-5m (7 steps, binding: launch `b-invoice-reconciliation`)

| # | Step | Target · role · completion | Explanation (condensed) |
| --- | --- | --- | --- |
| 1 | Launch the invoice replay | `demo.catalog(b-invoice-reconciliation)` · operator · `launch_recorded` | *Happening:* a synthetic Nordic Peripherals invoice for PO-2026-1004 enters intake. *Note:* the invoice number is intentionally missing. |
| 2 | The workflow asks for a human | `case(overview)` · operator · `run_status in [waiting_input]` | *Happening:* extraction cannot establish the invoice number, so the run waits instead of guessing. *Demonstrates:* missing data produces an explicit wait, not a hallucinated value (`safety`). |
| 3 | Correct the extracted field | `document` · operator · `human_input_recorded` | *Action:* select the exact page span, enter the invoice number and a reason. *Demonstrates:* human corrections are typed, sourced and revision-protected (`human_control`). |
| 4 | Reconciliation resumes | `case(overview)` · viewer · `run_status in [waiting_approval, completed, blocked, failed]` | *Happening:* the correction wakes the run; three-way matching runs deterministically. |
| 5 | The three-way report | `case(reconciliation)` · viewer · manual | *Look for:* PO vs. goods receipt vs. invoice lines, tolerance evidence, source spans. *Demonstrates:* `deterministic`; duplicates or mismatches would be held instead. |
| 6 | Finance decision | `approvals.proposal` · approver_finance · `proposal_status in [approved]` | *Action:* switch to `finance.admin` and approve the exact revision. *Demonstrates:* only the simulated invoice disposition changes; no money moves. |
| 7 | The recorded disposition | `case(history)` · viewer · `execution_recorded` | *Look for:* the disposition receipt and run trace. *End card.* |

### 10.4 customer-5m (8 steps, binding: customer case)

| # | Step | Target · role · completion | Explanation (condensed) |
| --- | --- | --- | --- |
| 1 | Create a customer request | `demo.customer` · operator · `customer_case_bound` | *Action:* choose a variant (for example return or damaged item) and press **Create customer case**. *Demonstrates:* a template creates an ordinary case; it never approves the claim (`safety`). |
| 2 | Record the exact request | `case(actions)` · operator · `human_input_recorded` | *Action:* review the prefilled intake (customer, order, quantity, address) and record it. *Demonstrates:* typed fields become human-input evidence (`human_control`). |
| 3 | Revalidation | `case(overview)` · viewer · `run_status in [waiting_approval, waiting_input, waiting_dependency, completed, blocked]` | *Happening:* identity, eligibility, stock and terms are revalidated from enterprise records. |
| 4 | Request and resolution | `case(resolution)` · viewer · manual | *Look for:* eligibility outcome; insufficient stock must show an explicit escalation. |
| 5 | Drafted communication | `case(communication)` · viewer · manual | *Demonstrates:* drafts are cited and never approved in the workbench (`ai`, `human_control`). |
| 6 | Linked cases | `case(links)` · viewer · manual · applies when `link_present` | *Happening:* a billing gap creates or reuses one ordinary B child case with an exact causal link. |
| 7 | Approve the typed plan | `approvals.proposal` · approver_ops · `proposal_status in [approved]` | *Action:* switch to `ops.approver` and approve the typed whole-plan revision. |
| 8 | Confirm the effect | `case(history)` · viewer · `execution_recorded` | *Look for:* the simulator receipt in case history. *End card.* |

## 11. Implementation Phases (Proposal)

Phase ids `R1`–`R6` are local to this proposal and do not continue the F-numbered plan; the real
plan assigns its own ids and acceptance rules.

### R1 — Tour contract, manifest v3 and loader

- Scope: schemas from section 6, closed registries (targets, anchors, completion/applicability
  kinds, tabs), loader validation, migrated content for the four tours, API response, OpenAPI
  regeneration.
- Acceptance: unit tests reject every invalid case listed in 6.2; the four required tours load;
  the cost/pricing coupling still verifies; `docs:check` passes; F55 unit/integration tests updated
  and green.

### R2 — Deep links on target screens

- Scope: `?tab=` on the case workbench, `?proposal=` on the approval center, customer launcher
  section id, same-page scroll for `/demo#…`.
- Acceptance: E2E proves each deep link opens the exact tab/record; invalid values fall back without
  error; a superseded or foreign proposal id shows the existing not-found/forbidden state; existing
  `?evidence=` behavior unchanged (F21/F22/F47 regressions green).

### R3 — Player core and tour library (manual completion only)

- Scope: storage, provider, target resolution, dock (expanded/collapsed/off-target/end card),
  scrubber, Back/Next/Jump, library replacing the guided-path panel, shell `overlaySlot`.
- Acceptance: E2E starts each tour, walks Next/Back across screens, survives reload, discards state
  after a simulated sandbox change, and issues no non-`GET` request from player controls; keyboard
  walk at 360 px with no horizontal overflow; no request when no tour is active.

### R4 — Bindings and live checkpoints

- Scope: A/B binding from `latestLaunch`, C binding capture, completion/applicability evaluators,
  polling policy, step states, smart resume, *If stuck* hints.
- Acceptance: integration/E2E with the real worker shows `waiting_system` → `ready` → `done` for A
  steps 1–2 and B steps 1–4; an intentionally stopped worker produces the slow/stuck hint instead of
  a fake completion; a failed/blocked run shows `different_outcome`.

### R5 — Role-aware steps and account switching

- Scope: `requiredRole`, role mismatch state, **Switch account**, login resume banner, optional
  validated `returnTo`.
- Acceptance: E2E completes tour A across `operator` → `ops.approver` → `finance.admin` in one tab
  without losing state; the finance step is skipped when the revision does not require it; a
  viewer-only account sees role-mismatch guidance; `returnTo` (if built) rejects external, `//`,
  encoded and unknown-query targets.

### R6 — Highlighting, content polish and documentation

- Scope: anchor attributes on all target screens, highlight hook, reduced motion, assistant-panel
  coexistence, final content review against the screens, DEMO.md/UI.md/CONTRACTS.md updates.
- Acceptance: E2E asserts every anchor referenced by the manifest exists on its screen in the
  relevant state; full A, B and C walks pass; accessibility checks (focus order, live region,
  skip link, 360 px) pass; `docs:check` and the affected phase gates pass.

## 12. Test Strategy

| Level | Coverage |
| --- | --- |
| Unit | Schema/loader rejections; target resolver (UUID validation, allowed query keys, same-page detection); completion/applicability evaluators against fixture responses; storage validation, tampering, sandbox discard; polling scheduler (visibility pause, backoff, no polling when idle). |
| Integration | Catalog API returns tours; manifest v3 with pricing coupling; approval queue filter if added. |
| E2E (Playwright, real API/worker as in F55/F70) | Full A/B/C walks with role switches; dead-link regression (every step changes the screen or highlights an element); off-target and Back semantics; reload persistence; 360 px overflow; keyboard-only; network log shows only `GET` from player interactions; anchor existence per step. |
| Regression | Update `tests/e2e/f55-demo-library.spec.ts` (guided link assertions become tour library assertions) and `tests/unit/f55-demo-catalog.test.ts` (`supply-5m` step count changes from 4); run the F21, F22, F23, F44, F47 and F70 suites that touch `/demo`, the workbench, approvals and the shell. |

## 13. Risks and Open Questions

| Topic | Risk / question | Proposed handling |
| --- | --- | --- |
| Content drift | Step text may diverge from actual tab names and controls | Anchor-existence E2E per step; content reviewed in R6; DEMO.md links to the tours instead of copying steps |
| One-shot scenarios | A/B launches are single-use per sandbox generation | Continue-with-existing plus smart resume; reset stays the admin's explicit F56 action |
| Worker not running | Tours stall in `waiting_system` | Honest slow/stuck hints naming the missing process; never auto-complete |
| Approval queue pagination | `role_filled` via the queue can miss items beyond page 1 | Decide in R4: optional `caseId` filter on `GET /api/v1/approvals` or derive from proposal status/history |
| `execution_recorded` source | Exact field for the simulated receipt is not yet pinned down | Confirm from run detail/history contracts in R4 before writing the evaluator |
| Assistant panel overlap | Two non-modal panels on the workbench | Collapse-and-shift rule in 5.3; E2E at 1440 and 360 px |
| `returnTo` on login | Open-redirect risk | Optional; strict allow-list or skip it |
| Presentation mode | Auto-advance conflicts with interactive steps | Deferred; observation-only steps, opt-in, pausable |
| Server-side progress | Multi-device or shared-presenter progress | Out of scope; revisit only with a concrete need |
| Content language | Product UI is English | Tours in English; no i18n framework introduced |

## 14. Definition of Done for the Whole Improvement

- No guided step is a dead link: every step either navigates to its exact record/tab or scrolls to
  and highlights a control on the current page.
- During any tour the user can always see the tour, step number, progress, status and the expected
  action, on every authenticated screen, at 1440 and 360 px.
- Back, Next and Jump work across screens, reloads and account switches in one tab.
- Each step explains what is happening, why it matters, what it demonstrates and what to do.
- The player reflects real workflow state and never fakes progress or performs a mutation.
- Tour content has a single validated source (the manifest), and the demo documentation points to
  it.
