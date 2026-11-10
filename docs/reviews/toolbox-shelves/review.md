# Local cross-game Toolbox shelves — review and validation

Source parity: Gear Zero Desktop `39ae325a11776b6606d2e3cee5d38a9e4f79f5a2`,
`docs/gear-zero.md:922` and `src/renderer/panels/toolbox/use-toolbox-shelves.ts`.
This is the local made-result shelf portion of G23 in #1580.

## Scope and authority

The host enumerates the current local owner's Game Library, excluding unlisted
games. A frame receives opaque plan/source tokens and bounded title previews;
foreign paths come only from that library. Calls use an exact project identity
with no session. The daemon still authorizes each project path. No implicit
project registration, foreign import, agent input or filesystem mutation occurs.
Opening an origin requires a registered project/subfolder, through the existing
plugin opener. Current-game highlighting checks the loaded folder and game ID.

The service validates the manifest and existing Toolbox index. It returns only
result IDs, names, kinds, placement, dates and ancestry; snapshot/source bytes are
not fingerprinted. Unavailable or corrupt games remain explicit partial failures.
Scope, owner, role, connection, plugin state, frame lifetime and library revision/
membership are checked around asynchronous reads and immediately before tab open.

Bounds: 200 listed library games, 64 results each, 60 KiB metadata response,
16 active plans and 16 in-flight machine operations, one per frame even across
cancellation/replacement; five-minute plan expiry. The browser renders 40 rows
per page. Cancellation fences late responses. Filters remain mounted during
progress/completion, and refresh/origin actions share one pending-operation guard.

## Independent review and triage

Implementer self-review preceded independent review. Claude inline review timed
out after 45 seconds; fresh Codex CLI sessions reviewed supplied inline source
and tests without reading the repository or running tests. The design pass found
no concrete defect in its supplied text. Implementation passes found six:

1. **Confirmed:** replacing/cancelling a plan bypassed its machine-read bound.
   Pending reads now remain tracked independently until settlement. The new
   regression failed before the fix and passed afterward.
2. **Confirmed:** valid saved names containing tab/CR/LF made a shelf unavailable.
   Metadata validation now matches the durable store; actual red/green regression.
3. **Confirmed:** changing games during pending `begin` retained the old filter.
   Current-game changes invalidate pending searches; actual red/green regression.
4. **Confirmed:** refresh collided with a cancelled read still settling.
   Refresh remains disabled until the pending operation settles, including after
   cancellation; actual red/green regression.
5. **Confirmed:** completion replaced the focused search input.
   Filter controls stay mounted; the reference/focus regression failed then passed.
6. **Confirmed:** refresh during origin opening collided with its pending read.
   All origin actions and refresh use the same pending guard; actual red/green
   regression. The final independent pass returned `[]`.

No finding was discarded. Inline review covers only the supplied artifacts.

## Verification at draft publication

- Focused host suites: **25/25 passed**, including local-owner support and loaded
  subfolder identity. Explicit no-global-setup config; these do not use a daemon.
- Complete Game Design plugin: **121/121 passed**, including real subprocess IPC,
  metadata-only reads, DOM filtering/partial errors, cancellation and focus guards.
- Four guard mutations failed by actual assertions and passed restored: plan
  token, library staleness, owner gate and accidental media reads.
- TypeScript, ESLint, doc links and production build passed. Go lint passed using
  the same pinned staticcheck through goproxy.cn after proxy.golang.org TLS timeout.
- Full Go suite against local Postgres passed after correcting the new manifest's
  `effect` field to the required `access`. The first broad non-client run's schema
  failure is retained; other non-client suites passed in that attempt.
- The final aggregate of all 35 non-client workspace projects passed with real
  Postgres. A fresh production build also passed with the final UI guards.
- Product-frame Chromium: **4/4 passed** (two new shelf cases and both existing
  Toolbox draft/import cases). Final maximized screenshot capture also **4/4**.
  Complete [wide](./wide.png) and [narrow](./narrow.png) screenshots were inspected.
  These use the real host/frame/IndexedDB/opener with explicit daemon-file doubles.
  They establish fixture interactions, not native filesystem provenance.
- A maximized attempt between those green runs had two timeouts: the new case
  saw the existing duplicate `cadre.sessionEditor` serializer error; the existing
  import case timed out during a click. That attempt and traces are retained;
  the complete retry passed. No root cause is assigned to resource pressure.
- The initial focused Vitest command unexpectedly invoked global native setup;
  only its owned process tree was stopped. No native result is claimed from it.
- The final rebuilt product frames passed all four workflow cases plus the
  separate timing case (11.3 ms/frame against 30 ms), with no retries. The latest
  wide and narrow shelf captures were inspected. This run still uses explicit
  daemon-file doubles and does not establish native filesystem provenance.
- Full Rust workspace with a freshly built real Go relay: **5,212 passed,
  zero failed, 50 ignored across 171 targets**. Workspace and Tauri formatting and
  all-target/all-feature Clippy floors passed. The CLI was rebuilt/copied after
  those checks; no Rust source in this checkout was newer than that binary.
- Complete client suite using that exact fresh CLI: **8,245 passed, 32 skipped
  across 567 files**, exit zero. This is separate from the browser fixtures.
- Broad Chromium finished **1,145 passed, three failed, five skipped and one
  dependent timing case not run**. All three failures were deterministic Store
  selector ambiguity: `Game Design` matched both a card title and its action.
  Failure screenshots, contexts and traces were preserved before the rerun.
- The exact independently reviewed Store test correction from execution #1636
  scopes title/card selectors to the accessible `View details for NAME` button;
  clipping, icons and action assertions remain. The entire Store file then
  passed **6/6**, and separate timing **1/1** passed at 11.8 ms/frame with no
  retries. ESLint,
  client typecheck and doc-link checks passed after the correction. This is a
  focused recovery, not a clean rerun of the complete broad suite.
- The final test/documentation delta received author self-review, then Claude
  inline review timed out after 45 seconds. A fresh Codex CLI session reviewed
  the supplied diff, complete Store test and validation summaries/log excerpts
  without tools; it returned `[]`. No finding was discarded. This pass verifies
  only the supplied artifacts and does not replace the recorded test evidence.

## Limits

Local-owner metadata browsing only. No shared/remote shelf, cross-game byte import,
provider job orchestration/callbacks, direct subscription execution or new media
providers. Existing source/index bounds and origin import confirmations apply.
OAuth and protected workspaces are excluded. G23 remains partial.
