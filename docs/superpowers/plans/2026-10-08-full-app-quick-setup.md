# Full-app setup tutorial and Quick setups

## October 9 revision

The implementation now uses four task pages: Engine, Runtime, Agent, and Import sessions.
This revision supersedes the original page table and completion-screen design below.

- Engine leads with daemon state, version, protocol/build, process ID, origin, state directory
  and log file. A secondary icon control opens WebSocket URL settings.
- Runtime leads with availability, version, source, executable, minimum supported major and
  download version, followed by the existing source and installation controls.
- Agent selection occupies the left column; the selected agent's existing connection editor
  occupies the right. Installed versions appear in the selector. Mobile stacks the columns.
- Import sessions replaces project creation. Checkboxes select discovered local folders;
  selection survives Back, errors allow retry, and import is optional. Finish and New chat
  live in the last task's footer rather than a separate completion page.
- Saved connection/project pages migrate to Agent/Import. Targeted completion preserves full
  flow progress and still validates only its own prerequisites.

Validation and independent review for this revision are recorded at the end of this document.

Date: 2026-10-08. Status: implemented and reviewed; not committed or published.
Component: `desktop`. Baseline: `eb7bbf31` (origin/main at inspection).
Reference: [Mirasim package findings](../specs/2026-10-08-mirasim-open-box-findings.md).

## Outcome

Replace the local Home setup checklist with a full-app tutorial. Show one setup
task per page, recognize what is already configured, and let users reopen the same
pages from **App Settings > Quick setups**. Local Home remains the place to start
work and inspect machine status between chats.

This is a frontend change using existing daemon/controller operations. Vendor
installation continues to use official install links and vendor login commands;
building in-app vendor installers or a login terminal is a separate feature.

## 1. Experience

The tutorial fills the app's client area, including the workspace rail and sidebar.
Preserve native window controls and dragging. No sidebar, editor frame, dimmed
workbench, or floating setup card is visible while it is open.

An opaque shell has three stable regions:

- Header: CADRE mark/name, ordered progress labels, language selector, close icon.
- Main: one task with its controls and inline loading/error/result state. Constrain
  the content to roughly 640px inside an app-width band; use existing design tokens.
- Footer: Back, page status, Continue; the completion page offers Open workspace
  and, when a usable agent is available, New chat.

Progress labels describe pages; checks describe observed readiness, not merely
pages visited. Completed/earlier pages are revisitable. Future pages are reachable
when their prerequisites are met. Change pages only after a navigation command;
an asynchronous read or install finishing enables Continue without moving focus.
Disconnected entry selects Engine immediately, without waiting for machine reads.
On an already connected entry, select the first unmet task after initial reads
settle; if everything is satisfied, show Complete with Review steps available.
A satisfied targeted flow likewise shows its completion result with an option to
revisit its task. Initial selection runs once per opening and stops when the user
navigates; later results update readiness and never select a different page.
After Engine recovery, the user presses Continue to advance.

Use 24px page headings, ordinary 13-14px controls/body copy, zero letter spacing,
existing surface/foreground/status colors, and Lucide icons. Provider marks can
identify vendor choices. No marketing hero or decorative illustration is needed.
At narrow sizes, collapse the progress labels to current task plus step count;
wrap status text and keep navigation reachable. Main scrolls; footer never clips.

### Pages

| Page | One task | Controls and completion |
| --- | --- | --- |
| Engine | Connect to this machine's engine | Existing automatic start, progress, Retry, diagnosis, log access, and inline engine settings when needed. Complete on local connection, not process status alone. |
| Runtime | Resolve Node.js | Show the daemon's resolved runtime; use existing download/custom-path operations. Complete only when the daemon resolves an acceptable executable. |
| Agent | Choose an agent the daemon can run | Radio choices for Claude/Codex/Gemini, existing detection/reasons and official install link. Complete when the selected agent is launchable. Gemini retains its experimental label. |
| Agent connection | Configure the selected agent's account/provider | Vendor command with copy control, or existing provider configuration controls. Refresh after external changes. Configured can continue; a failed test remains visible. |
| Project | Register a working folder | Embedded existing local project form/picker, with discovered-folder suggestions and optional import of existing local sessions. Existing projects are recognized. |
| Complete | Review and enter CADRE | Report runtime, configured agent(s), project(s), and any probe warning. Open workspace always; New chat only if the existing picker permits a usable selection. |

There are five configuration pages, followed by completion. Agent installation
and account/provider configuration are separate tasks, although both contribute
to the current `agent` readiness check. No mandatory CADRE account or plugin step.

Prefer an already configured vendor, then a launchable vendor, then the existing
offer order for the initial selection. Once the user chooses a vendor, do not
change it underneath them. A stored choice that is no longer available is shown
with its actual status and can be changed. Being ready on another vendor remains
visible but does not silently mark the selected vendor's two pages complete.

### Navigation, closing, and failures

- Back never reverses completed machine configuration.
- The close icon and Escape mean Set up later for a pending/deferred full run.
  Persist deferral and keep any applied configuration. Closing a completed/legacy
  revisit or a targeted run preserves the original presentation state. Local Home
  and Settings offer Resume setup when appropriate.
- Reads have explicit checking and retry states. Silence is neither success nor
  evidence that an agent is missing. Stop repeating requests while disconnected.
- If an earlier prerequisite regresses, keep the current form/draft visible,
  disable dependent mutations, and offer a return to the prerequisite page.
- Closing during a sent daemon operation does not claim cancellation. Stop
  dispatching any remaining unsent import/project work, settle the current request
  (success/error/normal timeout), then restore the return scope. Keep the closing
  status visible and block additional commands during that bounded wait. Reopening
  re-reads actual outcomes, including another window's runtime installation.
- Completion is an explicit action. Persist it only after required reads settle
  and readiness is recomputed. Keep probe failures as warnings, as today.
- Reopening never installs, signs in, imports, or creates anything automatically.

## 2. First run, resume, and upgrades

Persist tutorial presentation in the existing GUI settings document through
`ConfigStore`/`store.ts`, separate from live readiness:

```ts
interface QuickSetupProgress {
  version: 1;
  state: "pending" | "deferred" | "completed" | "legacy";
  lastPage?: "engine" | "node" | "agent" | "agent-connection" | "project";
  vendor?: Vendor;
}
```

Missing settings on a fresh desktop launch seeds `pending`. An existing settings
document or migrated legacy settings without this field seeds `legacy`; upgrading
must not cover an existing user's session with setup. Capture this distinction
during boot's settings resolution, before default settings are written. An empty,
malformed, or unreadable existing document is not proof of a fresh install; preserve
the existing recovery/fallback behavior and suppress automatic onboarding there.

Automatically open pending setup once per launch only on a local desktop scope
with no active/restored session, draft, content editor, other workspace page, or
user-opened dialog. **The automatically opened `home` route is allowed**: it is the
empty editor, not evidence that the user chose a page. Decide after settings and
selection restoration; show engine progress inside the tutorial even before
connection. Do not wait for provider/runtime reads to decide to open: those need
the engine the first page recovers. Resolve the initial task after connection and
dependent reads, showing checking states meanwhile. If an existing surface wins,
leave a Resume entry instead of opening later over work. A later disconnect,
deleted project, or provider regression never resets the presentation marker.

Deferred, completed, and legacy states open only on request. Resume chooses the
saved page if still reachable, otherwise the first unmet prerequisite. A completed
run can be reopened and revisited. Store only page/choice/presentation, never
persist engine/node/agent/project success booleans or provider secrets.

Use a tutorial version, independent of app version; normal upgrades do not rerun
setup. A settings write failure leaves the current window usable and follows the
existing persistence error reporting; a later launch may need to offer setup again.

## 3. Settings > Quick setups

Add an app-level Settings page with compact rows rather than a second wizard:

| Entry | Opens |
| --- | --- |
| Set up this machine / Resume setup | Entire flow, first unmet or saved reachable page |
| Runtime | Runtime page and completion |
| Agent | Agent choice, agent connection, completion |
| Project | Project page and completion |

Each targeted flow uses the same page components. If its prerequisites are missing,
prepend only those missing prerequisite pages: Runtime needs Engine; Agent needs
Engine and Runtime; Project needs Engine, not agent authentication. The full-flow
order is guidance, not evidence that registering a folder requires an agent.
Completing a targeted flow does not
claim that the entire machine setup has finished; leave the full-flow presentation
state unchanged unless the user explicitly finishes the full flow. A targeted run's
navigation is window state; it does not overwrite the full flow's saved page.

Opening from Settings closes the Settings dialog, then opens the full-app tutorial.
Closing or finishing returns to Quick setups and focuses the originating entry.
First-run exit returns to local Home. Successful New chat exits directly into the
existing draft flow; it sends no prompt and does not label a failed-probe vendor
usable. `useOpenNewChat(machineId, path?)` currently has no vendor argument. Seed
`setDraft` with the selected permitted vendor and project path only when no draft
exists, then use the helper to open/focus it. An existing draft is focused unchanged;
never replace its vendor, path, text or attachments. The completion action explains
when it will resume a draft. Use the picker's existing eligibility rule for vendor
seeding; otherwise keep Open workspace available with the visible probe warning.

### Opening while viewing a shared workspace

`controller.switchContext` disconnects the current engine connection. Machine reads
use that active transport, so merely reading `LOCAL_CONTEXT_ID` in a new overlay is
insufficient. The Settings action must clearly say **Set up this machine** and
that it switches the viewed workspace while preserving running sessions.

Save the active scope and return destination in window state, open the shell, and
switch through the existing controller to local mode before any machine operation.
Wait for connection/roster results and keep engine recovery in the shell. On exit,
restore the saved scope with the existing selection-memory path and reopen Quick
setups. If that scope was removed, return to local Home; if reconnect fails, show
the normal offline state rather than staying trapped in setup. A New chat action
explicitly keeps the local scope. Serialize entry/exit and disable repeat launches
while switching. Reject stale async replies after every context/connection change.

Reply guards alone do not protect sends. Capture tutorial run identity, local scope,
machine identity and connection generation; validate them immediately before each
send, polling callback, conflict re-read, retry, and next queued project/import
operation. Invalidate the run on exit before any return switch. Follow normal
controller disconnect cancellation and discard callbacks that no longer own that
connection. Suspend outgoing-scope UI jobs during the temporary switch, and ensure
their queued callbacks cannot resume against the tutorial's local connection or the
restored shared connection. Normal connection handshake, roster updates and incoming
events continue. Audit reused controls' automatic error re-reads as well as primary
button handlers; no tutorial callback may use the active transport just because it
happens to be connected. An unforced provider probe waits for Runtime readiness and
targets the selected vendor; page remounts must not repeatedly spend test turns.

For a browser target with no local-machine access, the Settings entry explains that
local setup is available in the desktop app. Do not start this machine's tutorial
against a remote roster or auto-open it during relay sign-in.

## 4. Ownership and reuse

| Area | Planned change |
| --- | --- |
| `components/AppShell.tsx` | Own tutorial entry/exit, full-window host, return scope, and surface priority; suppress daemon auto-open of Settings while tutorial owns recovery. Keep workbench/services mounted behind the modal. |
| `components/setup/QuickSetupHost.tsx` (new) | Full-app Radix dialog shell, step navigation, focus/keyboard handling, and frame layout. |
| `components/setup/useSetupMachine.ts` and `scopedController.ts` (new) | Observe relevant machine facts independently and bind sends/replies to the owning connection. |
| `components/home/setupSteps.ts` | Preserve four existing readiness checks; derive the two selected-vendor pages without silently changing `broken`/Gemini semantics. |
| `components/workspacePages/LocalHomePage.tsx` | Remove multi-step setup UI. Retain working navigation hub, warnings, import access and a single Setup/Resume action when needed. |
| `components/SettingsModal.tsx` | Add `quick-setup` page and callback to launch the tutorial. Preserve existing section aliases. |
| `components/settings/QuickSetupSettings.tsx` (new) | Entry rows and observed status; no independent machine poller or alternate setup implementation. |
| `store/store.ts` | Parse/default/serialize presentation state and capture fresh-versus-upgrade at boot; keep live tutorial routes transient. |
| `components/project/NewProjectPage.tsx` | Extract the existing form body with explicit target and success callback; keep workspace route close in the existing wrapper. Embed body in tutorial. |
| `i18n/catalogs/en`, `i18n/catalogs/zh-CN` | Localize all tutorial/Settings states together. |

Extract only the hook/control pieces these surfaces actually share. Runtime and
provider components already own request/version/conflict handling; reuse those
controllers and controls rather than building parallel write logic. The project
form must keep its duplicate-folder, ownership/move-confirmation, and partial-retry
rules. Do not invoke `openNewProject` behind the full-screen tutorial.

The host uses the existing Radix dialog infrastructure with full-viewport dimensions,
opaque surface, no zoom/modal-card animation, and explicit focus restoration.
Keep the tutorial below its own picker/confirmation portals. Block background
shortcuts and command dispatch as well as pointer/focus access; Radix focus trapping
alone does not stop window listeners. Guard global/workbench actions during setup,
and ensure plugin widget layers cannot float over it. Fatal workbench/recovery
surfaces retain their established priority and cannot silently cover task controls.

Do not change protocol schemas, daemon supervision, provider credential ownership,
or remote authorization. The original open-box spec is historical; add this newer
design rather than rewriting it.

## 5. Implementation sequence

1. **State and entry policy.** Add validated presentation persistence and migration;
   implement the pure auto-open/resume/targeted-flow rules. Add failing tests first.
2. **Shell and lifecycle.** Build the full-app host, entry/return handling, local-scope
   switching, keyboard/focus protection, and loading/error boundaries. Add shell
   scenarios before connecting mutation controls.
3. **Task pages.** Extract existing setup reads/actions, then runtime, selected-agent
   choice/connection, and the project form body. Keep operation state in the flow
   owner so page navigation does not lose import results or pending errors.
4. **Quick setups and Home.** Wire all entries to the same host. Convert Home to its
   work hub plus Setup/Resume action. Handle Settings-to-tutorial focus handoff.
5. **Verification and documentation.** Finish localized copy and responsive states;
   run screenshot/e2e and local suites, update user docs, then perform independent
   review and triage before a commit/PR.

## 6. Acceptance and verification

- A fresh desktop launch shows setup across the whole app, including while the
  engine is starting. Only one task page is rendered at a time.
- Existing configured resources are recognized; Back/Continue causes no duplicate
  download, provider write, project registration, or import.
- An upgrade, active/restored chat, draft, content editor, or shared workspace does
  not get an unsolicited tutorial. Set up later survives restart.
- Automatic Home does not suppress first run. A fully configured fresh install
  opens Complete rather than waiting for a nonexistent unmet step.
- Loading/read failure/reconnect never fabricates readiness. Slow provider reads
  do not starve themselves; old replies cannot settle a newer scope.
- A configured agent with a failed probe can proceed, shows the vendor's error,
  and cannot bypass the new-chat picker restrictions. Gemini does not wait for a
  credential reference CADRE never reads.
- Full flow and targeted flows reopen from Settings with accurate state. Completing
  Runtime alone does not dismiss unfinished first-run setup.
- Settings invocation from a shared scope operates on the local daemon only and
  restores the original scope/selection on exit. Browser mode offers no impossible
  local-machine mutations.
- A queued background job, delayed provider error re-read, and multi-folder import
  cannot send against a different connection during entry/exit. Targeted close
  preserves both pending and completed full-flow markers.
- Project submit stays inside setup; cancellation, duplicate folder, move
  confirmation, partial import failure, and retry remain visible and recoverable.
- Tab remains inside the tutorial; page heading receives focus on navigation;
  Escape defers; close returns focus correctly. Background search/history/new-chat
  commands and plugin widgets cannot alter or cover the tutorial.
- Inspect screenshots at 1440x900, 1024x640 and 390x844, light/dark, English/Chinese.
  Long errors, provider names, paths and footer labels wrap without overlap.

Tests: extend `setupSteps.test.ts`, store persistence/migration tests,
`App.test.tsx`, and `SettingsModal.test.tsx`; add focused host/page tests. Add
scenarios for every task, engine failure, pending/failed reads, probe failure,
project partial failure, completion, and shared-scope return. Add small Playwright
files for first run, Settings reentry, and keyboard/responsive behavior. Specs that
share persistence declare `test.describe.serial`. Falsify new behavioral tests by
removing the behavior and observing failure before restoring it.

Implementation validation follows the repository floor: `pnpm test`,
`cargo test --workspace --locked --no-fail-fast` from `crates/`, `pnpm lint`,
`pnpm lint:go`, `pnpm lint:rust`, `pnpm check:doc-links`, client screenshots, and
client e2e. Build/set the Go live-relay binary and database-backed Go test environment
as documented; do not turn skipped checks into evidence. If reusing a daemon binary
or plugin packages, prove freshness first.

Update `README.md`, `docs/install.md`, `docs/user-guide.md`, and
`docs/known-limitations.md` where first-run/reentry instructions change. Record the
independent review route in the eventual PR. Implementation verification and review
are recorded below.

## 7. Planning review

Self-review followed by an attempted Claude CLI review (timed out after four
minutes without findings), then an independent fresh Codex CLI session reviewing
the plan and pasted source. The independent pass is limited to those artifacts;
it did not run tests or inspect the repository itself. All five findings were
confirmed against the plan and the relevant source:

| Finding | Triage and correction |
| --- | --- |
| P1: automatic Home can suppress first run | Confirmed in `AppShell`'s Home effect. Allow the fallback Home route in the entry gate. |
| P1: stale reply guards do not protect outgoing work | Confirmed: `askProviders` sends over the active engine; reused controls re-read after errors. Require ownership checks before sends/retries and suspend queued outgoing-scope UI jobs. |
| P2: bootstrap waits on unavailable reads | Confirmed ambiguity. Select Engine immediately while disconnected; initial selection is once per opening and stops on user navigation. |
| P2: targeted close can overwrite full-flow state | Confirmed contradictory general closing rule. Deferral writes apply only to unfinished full runs; targeted and completed revisits preserve presentation state. |
| P2: no initial destination when all checks pass | Confirmed; `setupSteps` can return all done. Open Complete and offer task review for full and targeted runs. |

No findings were rejected or left requiring a user decision. The reviewer called
vendor seeding optional; source inspection established the existing helper has no
vendor parameter, so the plan now specifies draft-only seeding while preserving
existing drafts. Document links and whitespace were checked after these revisions.

## 8. Implementation review

The implementation was self-reviewed, then supplied inline to an independent CLI
reviewer. Claude CLI produced no findings before the 90-second timeout. A fresh
Codex CLI session at default effort also timed out; a fresh session at low effort
completed the review and a subsequent follow-up. The reviewer did not run tests or
inspect files outside the supplied artifacts. No commit or PR has been created.

| Finding | Triage and result |
| --- | --- |
| Cached setup progress discarded after a machine settings read error | Confirmed. Preserve validated cached progress; infer legacy when neither document can establish freshness. Regression tests cover deferred/completed caches and an absent cache. |
| Pending setup permanently suppresses normal engine recovery Settings | Confirmed for the recovery effect. Track when the first-run decision has been made. The intentional policy of yielding permanently to restored work remains. A browser regression was falsified by restoring the old guard. |
| Runtime/Project wait for unrelated agent discovery | Confirmed for pending provider reads. Observe only relevant resources in targeted runs and adopt Node/provider answers independently. MachineRow requires capabilities; the review's undefined-capabilities example was not a valid wire fixture, so tests use a real empty capability list plus a pending provider request. |
| Selected vendor should overwrite an existing draft | Rejected. The plan and existing new-chat helper preserve unsent drafts. Seed only new drafts and label the other action Resume draft. |
| Final read failure silently exits | Confirmed. Keep the flow open with its error and reenable retry; run only the target's required final reads. |
| Completion validates before pending writes settle | Confirmed. Pause further mutations and drain sent mutations before final reads; resume mutation controls when validation fails. |
| Changing vendors during a probe can skip the next probe | Confirmed. Reserve the vendor's automatic probe only when another probe is not active. |
| A queued setup entry survives shell unmount | Confirmed for unsent dispatch. Invalidate the shell lifetime and check it before sending or updating readiness. A context-switch request already sent remains governed by the controller's own lifecycle; the ordinary close path waits for it before restoring scope. |

The initial persistence tests and the confirmed review regression tests failed
without their fixes. StrictMode read/resubscription/exit coverage also passes.
Final screenshot inspection found and corrected a misleading checking status in
Project quick setup, whose agent reads are deliberately absent.

## 9. Verification

- Entire TypeScript/plugin suite and database-backed Go suite passed. The final
  client run reports 6,799 passed and 31 skipped; skips retain their normal fixture
  prerequisites rather than being treated as coverage.
- Rust workspace tests passed with a built Go live-relay binary. Go/Rust lint,
  ESLint, client typecheck, production build, and document links passed.
- Seven setup browser cases pass: first run/deferral/Settings reentry, project
  draft preservation, completion/review, restored-work recovery, and desktop/mobile
  English/Chinese layouts. Seven final setup screenshots were captured and the
  rendered pages inspected, including narrow Chinese and the embedded project form.
- The full browser sweep reported 793 passed, 23 failed and 28 unrun after serial
  failures. Its environment was not stable: production assets were initially absent,
  and an overlapping capture cleaned its output directory. Those results are not a
  clean full-suite pass.
- With production assets present and separate output directories, a 75-case rerun
  covered all those failures and the serial CSP cases: 72 passed, one skipped, two
  plugin cases failed. Both plugin cases subsequently passed alone against the
  implementation and the baseline. No browser failure remains reproducible. The
  temporary baseline shared generated dependencies; earlier runs denied Vite
  resources and are excluded from evidence.

The change remains in its own worktree on `docs/full-app-quick-setup`. User-facing
installation, quick-start, usage and limitations docs were updated. The downloaded
Mirasim reference remains inspection material, not redistributed application code.

## 10. October 9 validation and review

The revised four-page flow is implemented. The previous project-form extraction was removed
because setup no longer creates projects. Import retains the existing folder registration
operation internally, with an explicit selected-folder list and no arbitrary-folder form.

Self-review was followed by a fresh Codex CLI review with complete inline artifacts. Claude
CLI produced no output for more than a minute and was terminated; the documented same-harness
fallback was used. Every finding was checked against the source:

| Finding | Triage and evidence |
| --- | --- |
| Pending reads can hang exit indefinitely | Rejected: the production controller's node/provider reads have request deadlines and reject on connection loss. The never-settling provider test is deliberately a mock. Closing still drains sent operations before restoring workspace scope. |
| Completion can use a connection replaced while closing | Confirmed: compare the scoped controller after draining reads; reject completion and reopen the mutation gate when its lifetime changed. A regression test replaces the connection during close and verifies retry. |
| New chat may use another machine's project path | Confirmed: choose from the current project's machine ID, with a regression placing a remote project first. |
| A rejected exit callback strands setup | Rejected for the production callback: entry and workspace restoration failures are caught, and remaining actions are synchronous. No new asynchronous exit rejection path was introduced. |

The independent follow-up found no remaining defect in the supplied fixes. Its scope was the
inline material; it did not run tests. Verification was performed by the implementing session:

- Client: 6,808 passed, 31 existing skips across 466 files. Earlier broad runs exposed two
  unrelated timing assertions; the controller rerun passed and the final client run passed.
  The new warning assertion now waits for the task content to mount after its heading.
- All other TypeScript/plugin packages and database-backed Go tests ran through `pnpm test`.
  A separate database-backed Go run also passed. The temporary Postgres server was stopped.
- Rust workspace ran with the real Go relay. One live-relay case initially lost its port to
  another process; all 18 tests in that target passed on a sequential rerun.
- ESLint, Go/Rust lint, client typecheck, production build, document links and whitespace checks
  passed. Existing production bundle-size warnings remain unchanged.
- Nine setup browser cases pass, including selected-only import, retained selection, hidden
  engine URL, daemon/runtime metadata, shared-workspace reentry, and all four task pages at
  narrow widths. Agent captures cover desktop/mobile and English/Chinese; screenshots were
  inspected for wrapping and footer placement.
- The full browser sweep reported 835 passed, nine failed, one skipped and one unrun. Source
  changes during that sweep invalidated one import-button locator. A first rerun used an output
  directory under the Vite root, causing trace HTML writes to trigger reloads. After restarting
  the dev server and moving artifacts outside its root, the final 18-case run passed: all nine
  setup cases, every previously failed case, and the serial neighbor that had not run. This is
  evidence of successful focused reruns, not a claim that the full sweep was green.

The preview remains on `http://localhost:3120/scenarios.html?scenario=quick-setup-first-run`.
No commit or PR was made, and the primary checkout remains untouched.
