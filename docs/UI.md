# NEXUS UI Shell

This document covers the F06 browser shell. It is the first real authenticated UI:
navigation, login/logout, account/sandbox/mode indicators, and the same-origin API
proxy. Case, approval, document, knowledge, dashboard and assistant screens remain
later work; F06 does not render placeholder versions of them.

## Public origin and proxy

The browser uses one public origin: the Next.js web application
(`http://127.0.0.1:3000` in local development). Browser code calls `/api/v1/...` on
that origin. The Next route handler in `apps/web/app/api/[...path]/route.ts` streams
each request to the fixed internal API origin configured by `NEXUS_API_ORIGIN`; the
default is `http://127.0.0.1:3001`.

- The upstream origin is server configuration and is never accepted from the browser.
  There is no `?url=`, host header, path rewrite or redirect fallback that can change it.
- Only paths under `/api/v1/...` are accepted. Path segments are bounded and may contain
  only letters, digits, `.`, `_`, `~` and `-`; dot segments are rejected.
- Methods are explicit (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`). Request bodies
  are streamed to the API with `duplex: 'half'`; response bodies are streamed back.
- Request headers are allowlisted: `accept`, `accept-language`, `content-type`,
  `cookie`, `origin`, `referer`, `sec-fetch-*`, `x-csrf-token` and `x-request-id`.
- Response headers are allowlisted: `cache-control`, `content-disposition`,
  `content-language`, `content-type`, `retry-after`, `vary`, `x-request-id`, plus every
  `Set-Cookie` value from the API.
- The API's session cookie is therefore set on the web origin and remains `HttpOnly`.
  Browser JavaScript never receives the session token, and no token is written to
  `localStorage` or `sessionStorage`.
- An unreachable API or proxy configuration error returns a redacted
  `application/problem+json` `DEPENDENCY_UNAVAILABLE` response. The proxy substitutes no
  other upstream.

`NEXUS_ALLOWED_ORIGINS` on the API must contain the exact web origin used by the
browser. CORS is not used as a CSRF defence; Origin, Fetch Metadata and the CSRF token
are validated by the API as described in [SECURITY.md](SECURITY.md).

## Visual language

- Light neutral work area, dark navigation rail, compact typography and restrained
  density. The system font stack is used; no font CDN or external asset is loaded.
- Blue communicates investigation/information, amber review or read-only state, red a
  failed/blocked state, and green only a confirmed success. Every status badge includes
  text and a non-color icon/dot; color is never the only signal.
- Desktop uses a persistent left rail. At 768px the rail becomes a compact sticky top
  bar with horizontal primary navigation. At 360px the shell remains a single column,
  cards and detail lists stack, and bounded content may scroll horizontally rather than
  forcing the page wide.
- Focus-visible outlines are always shown, a skip link precedes the rail, and primary
  navigation uses `nav`/`aria-current`.

## Shell content

The rail and top bar show:

- the NEXUS/Northstar identity and the persistent **Replay** badge with
  "No live model calls";
- the signed-in display name, username, roles and session expiry;
- the server-resolved active sandbox name, status and simulated business date;
- the current navigation item and a sign-out control.

The overview is deliberately honest: it shows the authenticated session and sandbox
plus an empty-state note that no cases exist in this phase. It never renders a fake
case list, approval button or assistant. Future navigation entries stay hidden until
their owning stage adds a working screen.

## Login and session UX

- Anonymous access to `/` redirects to `/login` without fetching or rendering account,
  sandbox, case or evidence data.
- The login form obtains a single-use pre-authentication CSRF challenge through the
  proxy with browser credentials omitted, submits username/password with `X-CSRF-Token`
  to the real API, and relies on the API-issued `HttpOnly` session cookie. Omitting
  cookies keeps the challenge pre-authentication even when a stale login tab is open
  after another tab has signed in, so that tab can still authenticate instead of
  receiving a rotated session token that login cannot consume. The CSRF token exists
  only in the current form submission and is never persisted in browser storage.
- Sign-out rotates the session CSRF token and posts to the real logout endpoint. A
  successful logout clears the cookie and returns the browser to `/login`. Duplicate
  clicks are blocked synchronously; if another tab rotates the challenge first, the
  client re-checks the session and retries the challenge/logout exchange up to three
  times. A persistent non-CSRF rejection keeps the API's actual reason, and a final
  liveness check sends a tab to `/login` when its peer already completed sign-out.
- A `503` from login or sign-out is classified by the API problem message: mutation
  admission failures are shown as explicit read-only cache states, while identity
  storage failures are shown as identity-service errors and do not claim that reads
  continue.
- Refreshing an authenticated page re-reads `/api/v1/auth/me` and `/api/v1/sandbox`
  with the cookie forwarded server-side.
- Login failures are generic. Rate limiting, validation, origin and CSRF failures show a
  bounded error without echoing passwords, tokens or digests.
- An authenticated account without the required viewer role sees an explicit **403**
  access-denied state and no sandbox content.

## Honest states

| State | UI behavior |
|---|---|
| Loading | A loading feedback panel with live status text; no invented data. |
| Empty | The overview states that no cases exist yet and names the later owning stage. |
| Error | The error boundary shows a retry control and a redacted message, never a stack trace or secret. |
| Unavailable | A full-page shell-unavailable panel when the API or identity read is unreachable; an identity-store 503 is described as an identity-service outage, not as read-only. |
| Read-only | A verified session remains visible, but unavailable mutation admission is labeled read-only; mutations fail closed and are not silently claimed to have succeeded. |
| Forbidden | A 403 from the sandbox read shows access denied with the authenticated account and roles only. |

When Valkey (login/mutation admission) is unavailable, authenticated reads may continue
against PostgreSQL while login and sign-out fail closed with an explicit read-only
message. The UI does not claim that a failed mutation succeeded.

## Verification panel and disagreement (F29)

The case workbench adds a **Verification** tab when the case has a verification outcome. The panel
separates the deterministic checks (which run first and cannot be overruled) from the independent
model review, shows the reviewer verdict, the reasons a review was required, the blocked reason and
the reviewer route. Findings render with their code, message and cited sources (evidence kind and
entity reference); no confidence percentage is inferred and the UI never fabricates a source.
Supported, disputed and insufficient outcomes are distinct labeled states.

The deterministic row is server-sourced: it reports **passed** only when a completed
`verification_review` artifact exists and the latest run is in a settled review state
(`waiting_input`, `waiting_approval`, `waiting_dependency`, `blocked` or `completed`). A queued,
running, failed or otherwise unsettled run reports **not evaluated** rather than claiming a pass,
because it may be re-executing the deterministic check after a correction. The panel never asserts a
deterministic outcome the server does not report.

The resolution controls are rendered only from the server's `allowedResolutions`: an interpretive
dispute offers acknowledgement, correction and reanalysis; a safety or insufficient review offers
only correction and reanalysis. The server returns an empty set unless the latest run waits for
human input, so a review whose run is queued, running, failed, blocked, completed or waiting for
approval shows no resolution form. The form requires a reason and sends a UUID `Idempotency-Key` with
the session CSRF token to `POST /api/v1/cases/{caseId}/verification/disagreement`. A correction
offers only the registered supply fields; acknowledgement and reanalysis carry no field values. The
server remains authoritative: a viewer sees a read-only explanation, an acknowledgement never
approves the plan, and a direct safety override is rejected with `FORBIDDEN`. After a successful
resolution the panel shows a notice and reloads the persisted outcome.

When no resolution is available the panel states the reason for the current run state. It points an
operator at the case input control only while the run actually waits for human input (the state in
which the workbench renders the input form); for a viewer it says that correcting the input requires
the operator role, and for any other run state it says that no resolution is available from the
screen while the run is not waiting for human input and points to the run trace.

Replay screenshot states captured by the F29 browser suite into `docs/evidence/F29/`:
`verification-supported.png` (no controls), `verification-disputed.png` (three resolutions),
`verification-safety.png` (two resolutions), `verification-insufficient.png` (two resolutions) and
`verification-viewer.png` (read-only). They are generated by the seeded replay states, not
hand-drawn.

## Accessibility and responsive checks

- Login fields have labels and autocomplete hints; the username receives initial focus.
- Keyboard order reaches username, password, submit, skip link, primary navigation and
  sign-out. Activating the skip link targets the main region.
- Layout checks cover 1440px and 360px widths, including no page-level horizontal
  overflow at 360px.
- Reduced-motion preferences disable transitions.
- The browser test records every request and fails on an external origin, on a client
  bundle/source map containing server secrets or server-only environment names, and on
  any session token in browser storage.

## Demo tour player (F71–F80)

The root layout mounts one non-modal tour provider inside `RuntimeModeProvider`; `RuntimeShell`
replaces the static guided-path panel with a four-card library on `/demo` and renders the player as
an `<aside aria-label="Demo tour">`. It is not a dialog: there is no backdrop or focus trap, the real
controls stay operable, and the shell adds an active-tour skip link and reserved bottom space.

- **Dock states.** The dock shows the tour title, step title, text progress (done/skipped/current),
  a single polite live region (state, step or role changes only), the current status/action, the
  five explanation areas, a jump scrubber with skipped reasons, Back/Next/Finish/Exit and Show me.
  All seven evaluator states are rendered honestly; completion never changes the route by itself.
- **Deep links and anchors.** Symbolic targets resolve to validated paths (`?tab=`, `?proposal=`,
  optional `customerTemplate`) that survive reload; browser history only changes the off-target
  indicator. On the current screen, Show me scrolls to and outlines the exact control through the
  closed anchor registry, retries a delayed anchor for at most 10 s, and clears the outline on step,
  route or tab changes, Exit and unmount. Missing anchors show retry guidance, not an error.
- **Storage and continuity.** Progress is per-tab `sessionStorage` under `nexus.demoTour.v1`
  (validated against the catalog after authentication, 16 KiB cap, id-only). It survives ordinary
  route changes and one-tab account switching through the existing sign-out component; logout keeps
  the validated ids for the `/login` banner, a sandbox change discards them, and storage failure
  falls back to memory with a visible note. Server observations are never persisted.
- **Roles and receipts.** Required/missing roles come from the revision-scoped progress projection,
  not from the queue. The dock offers **Switch account** only when the effective role is the actual
  blocker and keeps already completed steps done across account changes. The History tab shows
  persisted execution receipts (id, command kind, resulting entity/version, recorded time) with
  explicit absent/partial/error states; it never infers receipts from run or history prose.
- **Read-only exception.** Observation is GET-only. The only non-GET requests the player causes are
  the existing user-triggered logout/login; every business action comes from the real screen
  controls. The player starts no launch, reset, approval, input, simulator or model call.
- **Responsive and accessible layout.** Desktop keeps the dock in the bottom-right; at ≤768 px it is
  a bottom sheet capped at 60dvh with internal scrolling, safe-area padding and 44 px targets. It
  collapses after step navigation on narrow phones and shifts left of the assistant panel on desktop
  or into a bar above it on mobile. Escape collapses only while focus is inside the dock, long ids
  wrap, and reduced motion disables smooth scrolling. Human screen-reader judgment remains a manual,
  NOT RUN check rather than a WCAG certification.

## Assistant panel and closed descriptors (F47)

The case workbench offers an **Assistant** control to operators. It opens a non-modal side panel that
does not replace the workbench: tabs, proposals, approvals and the evidence view stay usable, and
closing the panel returns focus to its toggle. At 360px the panel is full-width and keeps no
page-level horizontal overflow.

- The panel loads the persisted conversation and its latest run from the operator's session binding
  (`sessionStorage`, case-scoped, non-secret). A queued/running run streams persisted SSE events with
  `Last-Event-ID`; a proxy interruption is shown as **reconnecting** while the run keeps executing.
  Cancellation is an explicit POST, never a disconnect.
- Provisional text appears in a `Provisional draft · not final` region with `aria-live="off"`. Only the
  final schema-validated answer renders in the final block, accompanied by a single polite
  announcement. Replay runs are labelled **Replay · zero actual spend**; live cost is shown with its
  basis.
- Answers are escaped plain text. Markdown links, images and HTML from model text never become
  elements. The only source links are validated citations that navigate to
  `/cases/:caseId?evidence=:evidenceId`, which opens the case evidence panel.
- Contextual cards come from the closed `UiDescriptor` catalog (see ADR 009): a clarification form,
  alternatives table, discrepancy list, evidence list and informational approval summary. The
  renderer re-validates every descriptor and rejects unknown kinds/fields, HTML labels, non-UUID
  action targets and undeclared actions. The approval summary has no approve/reject callback; it links
  to the real `/approvals` center.
- The clarification form uses registered case-input fields and posts to
  `POST /api/v1/cases/:caseId/input`. The API validates the fields server-side and records a new
  human-input revision; the panel never submits a model-authored plan or bypasses the normal input
  control.
- A `propose_action` suggestion is informational and links to the approval center. The assistant has
  no tool that creates, approves, rejects, sends or executes a business action.

`docs/adr/009-closed-ui-descriptors.md` records the practical AG-UI/A2UI evaluation and the chosen
narrower equivalent.

## Knowledge center (F48)

`/knowledge` lists the cursor-paginated catalog with each document's kind, latest version state,
effective time and parsed size. Viewers see the catalog read-only; admins additionally see the
registered-source form. That form selects one of the reviewed `fixtures/knowledge/*.md` paths (or the
untrusted injection fixture), not a browser file upload; the server enforces the registered path,
parses deterministic chunks and stores an immutable draft. Operators see scoped search; other roles
see a read-only explanation instead of a guaranteed-403 control.

`/knowledge/:id` resolves the exact document through the single-document read (not a bounded page
walk) and shows the latest version, a bounded version history, state, effective window, timestamps,
source path, SHA-256, parsed counts and policy-bundle binding. The read also returns explicit current
published/draft control fields, so a long version history cannot hide the version the publish/revoke
controls target. An admin can publish a draft or revoke a published non-memory version with a
required reason. The revoke control is driven by the presence of any published version, so it remains
available when a newer draft sits above the current publication; revoking does not publish the
pending draft. The UI never edits policy text or
thresholds; a malicious policy fixture is rejected at publication with a conflict because its
path/hash does not match the canonical bundle, and the draft remains draft.
Publication/revocation notices show the committed retrieval generation and whether open proposals
expired.

The catalog shows a real **Index and rebuild status** card loaded from
`GET /api/v1/knowledge/index-status`: composed search mode, committed retrieval generation, active and
building generation identities, and embedded versus published chunk counts. An incomplete building
generation is labelled **Incomplete · not activated**; the card states that a failed or stalled
embedding rebuild leaves the active/lexical index serving and that the browser never starts, retries
or activates a rebuild. Scoped search returns published chunks only, with heading paths, exact
source/offset locators, score and evidence ID. The search card also labels the server-reported
`lexical`/`hybrid` mode. A memory-kind document shows a read-only projection warning, hides
publish/revoke and links to the source case's Memory review; it is never independently publishable.

At 360px the catalog table scrolls inside its own bounded wrapper, detail cards stack, and navigation
from the catalog to a source detail remains keyboard-accessible. `docs/KNOWLEDGE.md` contains the
publication/rebuild runbook.

## Operations dashboard and source-backed briefing (F49)

The root overview is the operations dashboard. `GET /api/v1/dashboard` returns a deterministic
snapshot with an as-of timestamp, case/run/action counts, pending approvals, dead letters, AI activity
and an attention queue. Open cases are `new + investigating + needs_input + needs_approval +
executing`; resolved, escalated and cancelled stay separate. Attention is ordered danger-first
(unknown executions, dead letters, blocked/budget-exhausted runs) before review items (needs
approval/input, escalated cases); each case item links to its case. AI calls split replay from live,
show settled micro-USD and reserved/uncertain micro-USD, and never present replay cost as actual
spend or a business saving.

The snapshot is cached in-process for 30 seconds keyed by sandbox plus a material version derived
from relevant row counts/max-updated timestamps; a cache failure or outage falls back to PostgreSQL
and does not fail the page. A refresh shows the snapshot as-of; a snapshot older than 60 seconds gets
a visible stale badge. Ordinary refresh never calls a model.

The **Source-backed briefing** is an explicit operator action. It persists a queued
`dashboard_briefings` row over the current snapshot; the worker claims it, produces one to eight
sections with metric keys and case IDs, validates every cited metric/case and rejects any number not
present in the snapshot, then records the result and replay/live cost basis. The panel polls the
persisted `GET /api/v1/briefings/:id`. Replay briefings are deterministic and cost zero; live briefings
use the shared worker gateway with a USD 0.05 briefing budget. A viewer sees a read-only explanation,
not a model call. No page refresh triggers a briefing.

## Model, workflow-limit and cost administration (F50)

Administration lives under `/admin` and is restricted to the `admin` role; viewer and operator
accounts receive an explicit denial without any configuration or cost data. The three pages share a
section navigation and remain usable at 360px.

- `/admin/models` shows the latest preflighted validation (revision, status, hash, key-present
  boolean, ZDR attestation, expiry), the configured versus actually used provider/model per role, the
  configuration revision pinned to recent runs, and a closed selection form over the checked-in
  preflight allowlist (chat, reviewer, embedding and optional fallback model). No API key, provider
  URL, arbitrary model id or prompt text is editable. A new selection is stored as an immutable
  `candidate`; activation still requires the worker preflight and a ZDR-only attestation.
- `/admin/usage` is a read-only ledger report: total/replay/live calls, reserved/settled/failed/
  uncertain calls, replay actual cost (always zero), provider-reported live cost, tariff-estimated
  live cost, open reservations and retained uncertain reservations, plus per-role/per-provider rows
  and the bounded uncertain-call list. Reservations are never labeled spend.
- `/admin/workflows` shows the active runtime limit revision or compiled defaults, the hard schema
  bounds, the revision history and a create form. Creating a revision stores a `candidate`; an
  explicit Activate (If-Match version) retires the previous revision. Only run time and non-external
  step attempts can be lowered; approvals, independent review and security behavior have no toggle.

A live-unavailable explanation (missing key, candidate/expired validation, missing privacy
attestation) is displayed without disabling replay. The mode badge and replay paths are unchanged.

### Administrative field and limit dictionary

| Field | Meaning | Bound / rule |
|---|---|---|
| `configRevision` | New immutable model configuration name | 1-100 chars, unique per sandbox/content |
| `chatModel` / `verifyModel` / `embedModel` | Preflighted model ids | Must exist in `config/pricing.snapshot.json` |
| `fallbackModel` | Optional global fallback | Must cover every routed role; usually None with embeddings |
| `revision` (runtime limit) | Immutable workflow-limit revision name | 1-100 chars, unique per sandbox |
| `maxActiveMs` | New-run active-time ceiling | 1,000-300,000 ms; clamped, never raised |
| `maxStepAttempts` | New-run non-external step retry cap | 1-3; external steps always stay at 1 |
| `If-Match` | Activation revision version | Required integer; stale version returns 409 |
| `Idempotency-Key` | Mutation request identity | Required UUID |

## Verification

```bash
pnpm test:e2e F06
pnpm verify:phase F06
pnpm test:e2e F29
pnpm verify:phase F29
pnpm docs:check
```

The F06 E2E runner starts isolated PostgreSQL/Valkey test resources, applies migrations,
seeds disposable test accounts, starts the real compiled API and web app, and removes its
Compose project after the run. No model, paid call, external font or external telemetry
service is used.

## Document center (F35)

- `/documents`: streamed upload, duplicate-byte links, status/parser labels and cursor-bounded list.
- `/documents/:id`: inert page text, exact source spans/highlighting, previous/corrected values,
  If-Match correction form with required reason and conflict explanations, and a resume control for
  a waiting case run.
- Case workbench: a Reconciliation tab for B reports with deterministic totals, discrepancy rule
  IDs and a finance approval link.
- The demo launcher labels the scan fixture honestly as an OCR path that requires the pinned
  Tesseract image and is not launchable in this sandbox.

## Evaluation catalog and reports (F53)

`/admin/evaluations` is admin-only and lists the available offline datasets (`smoke-v1`, `v1`) with
case/split/risk-tag counts plus persisted runs. The only start action is an offline run; the page
cannot start a paid/live run, select an arbitrary dataset path or invoke the judge. Starting `v1`
runs the 90 cases through the deterministic engines and persists the append-only run/results before
navigating to the detail page.

`/admin/evaluations/:id` shows the offline-replay notice, metric table with explicit
numerator/denominator/threshold, a separate security/zero-tolerance failure list, missing runs,
replay cost and p50/p95 latency. The per-case table exposes actual recommendation, failure codes and
evidence source refs; selecting a compatible persisted run in the baseline control shows the
2-point/20% regression flags and deltas. No evaluation control approves, executes or sends a
business action. Viewer and operator accounts receive a role-denial page and 403 API responses.
