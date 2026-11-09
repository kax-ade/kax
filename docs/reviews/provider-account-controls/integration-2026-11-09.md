# Provider account controls integration, November 9, 2026

The author branch was integrated with main 8802823e in a separate worktree.
Conflict resolution preserves sandbox refusal before pin/seal, foreign-home
protection, login-lock fixes, plan/idea isolation, rewind account inheritance,
reply commands, Library and existing translated plugin controls. Protocol artifacts
were regenerated: 657 definitions and 714 Rust types. Japanese account strings
complete the current catalog. Two older bridge fixtures required the existing
provider field and retirement assertions now account for the added rewind launch.

Self-review preceded fresh inline Codex CLI native and client passes, used because
Claude was unavailable. Every finding was checked against production callers.
All five initial findings were confirmed:

- Plan/idea turns supply fixed no-tools CLI arguments, which the newer account
  bridge refused as caller overrides. A daemon-only tool_free_planning field now
  marks those internal turns. Normal spawns/rebinds/probes set it false; only the
  enhancer sets it for plan/idea purposes. The exception requires Claude, the
  exact tools-empty/strict-MCP/safe-mode argument vector, noTools=true and
  persistSession=false. Owner authorization and auth/home override checks remain.
  Altering the vector or omitting internal intent still refuses the launch.
- Quota caching suppressed write/validation errors, so account refresh could
  report success with an old or absent measurement. Cache failure now propagates;
  failed native requests preserve the last persisted reading.
- Newly asynchronous account handlers and quota recording performed synchronous
  filesystem transactions and blocking locks on runtime workers. Whole store
  operations, candidate-pin scans, quota persistence and enhancer cleanup lookup
  now use the blocking pool. The short metadata lock still waits on contention.
- A denied metadata refresh or replacement controller retained owner-private
  account rows. Snapshots now belong to their issuing controller as well as
  machine/vendor. An explicit owner-denial marker clears them. The daemon puts
  native-account-owner-required into the existing open denied field; controller
  correlation maps that marker into a typed forbidden error, without matching
  English. Serialized relay refusal and controller regressions cover both ends.
- Locally generated connection/timeout errors were English text. Typed errors now
  render translated messages in all three catalogs; server details remain visible.

The first native regression attempt was blocked by a test import and an integrated
fixture field, so it is not behavioral evidence. After those fixture corrections,
all three new native cases failed at their intended assertions: planning refusal,
false quota-refresh success, and runtime starvation behind an external store lock.
With the fixes, all three passed. Four initial UI/controller cases failed with
seven passing, then twelve cases across three files passed after correction.

The native correction review found no further concrete defect in the supplied
material. The client correction review confirmed a sixth issue introduced by the
first correction: ordinary metadata-refresh failure also cleared cached quota.
Its regression failed with eight cases passing; the correction retains cache for
ordinary failures while clearing it for forbidden responses. All thirteen focused
client cases then passed. No finding was rejected or silently discarded.
The final client review found no further concrete defect. The first full daemon
run passed 1,176 cases and exposed three stale integration fixtures: an explicit
native-account permit was absent, and two enhancer tests still expected no
session identity. They now assert a valid internal custody UUID, no local plugin
ownership, and the tool-free planning marker.

These independent reviews were limited to pasted artifacts and ran no tools or
tests. The reviewer's accepted wire-exclusion and plan/idea mapping assumptions
were checked against the actual SpawnOptions constructors and enhancer purpose
selection. The new internal flag is not a schema field or copied from wire args.
No managed-account sandbox grants, fallback launches, credentials, interactive
logins, paid inference or real provider chats were used. Managed sessions still
require an engine without its process sandbox, as the current user docs state.
The earlier author evidence in the dated spec remains separate. Final integrated
suite and browser results are recorded in the PR description.

Final integration validation: full Rust workspace5,251 passed,59 ignored and no
failures with the real Go relay; corrected daemon library1,179 passed/31 ignored.
All three lint floors passed, including Tauri, after a test-only lexical block
made the lock release before await visible to Clippy. The three focused native
regressions passed again, then the CLI was rebuilt. Workspace typecheck,
production build, notices and desktop development build passed. The shared
development desktop/daemon runs this branch; old/new activeSessions were0.

The full client run passed8,357 cases and skipped32, but its aggregate remains
red for the existing Windows macOS-icon source parser error and seven startup
teardown errors. Other packages passed22 commands and failed5 in known Windows,
platform and plugin fixtures. Go used real Postgres and failed only the existing
loadgen zero-median assertion. Documentation links report146 false CRLF anchors.

Focused account browser coverage passed; fresh390/1280 captures both passed and
were inspected. Full browser:1,191 passed,8 failed,1 skipped and2 not run. An
explicit one-worker rerun passed all19 cases in plugin-panel, plugin-restore and
plugin-scene-assets, covering every failed and unrun case. The original full
aggregate remains red; no scheduling cause is asserted as established.
