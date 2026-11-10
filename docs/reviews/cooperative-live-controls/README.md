# Cooperative Live controls review

This is the author's historical review and measurement record. Current
integration corrections and platform limits are recorded in
[the November 9 integration review](../cooperative-live-controls-integration-2026-11-09.md).

The implementer reviewed the original G18 spec before independent review.
Claude did not complete within 60 seconds; a fresh inline Codex session reviewed
the complete spec and G17 boundary context. Its specific finding is preserved
in [spec-review.txt](./spec-review.txt). This is design review only; no runtime
or implementation evidence is claimed.

1. **Save scope absent from destructive command — confirmed.** Run and schema
   identity did not establish that the namespace confirmed by the person was
   still the namespace being cleared. The spec now binds the confirmation and
   command to an expected save scope identifier and revision, rechecked before
   dispatch; the reference runtime also freezes and validates its scope. This
   does not constrain unrelated code in an untrusted game, but defines the
   supported cooperative runtime's explicit clearing behavior. A regression
   must change scope without changing the run/schema and observe refusal.

No findings were rejected. The later implementation is described below; G18 remains partial.

The initial pure browser runtime and its tests subsequently received the same
independent review route (Claude timeout, fresh inline Codex), preserved in
[runtime-review.txt](./runtime-review.txt). All six findings were confirmed or
accepted as a concrete limitation; none were silently discarded:

1. **Accessor command rereads — confirmed and fixed.** Commands are copied from
   data properties before validation; getters are rejected without invocation.
   An accessor that changes the save-clearing choice now fails while preserving
   the sample save.
2. **Late asynchronous callbacks — confirmed limitation and handled.** Known
   async/generator callbacks are refused. Returned thenable rejections are
   consumed while the runtime faults. Already-scheduled arbitrary game work
   cannot be canceled, and the spec now explicitly limits pause/reset claims.
3. **Sparse enum values — confirmed and fixed.** Dense indexed validation rejects
   holes and undefined enum members; the malformed schema regression passes.
4. **Expiring replay history — confirmed and replaced.** A strictly increasing
   bounded sequence records the last attempt, including callback failures. A
   regression sends 65 later commands and still refuses the earlier reset.
5. **Save serialization reentrancy — confirmed and fixed.** Save data rejects
   accessors, and serialization prevents control/advance reentry. A Proxy trap
   attempting a destructive reset is refused and the original save remains.
6. **Incomplete replay initial conditions — accepted clarification.** Reset
   preserves values, pause/rate and normally saves. The spec now names these,
   callbacks and inputs as replay conditions. A regression shows the same seed
   sees different reset values after explicit tuning; no generic deterministic
   engine claim is made.

Pure runtime validation currently passes 17 tests. Earlier deliberate mutations
of pause, rate, seed, scope, revision, catch-up budget, numeric step and reentry
each failed at an intended behavioral assertion before source restoration. These
results do not establish native/UI integration; that work remains pending.

The next fresh inline pass (again after Claude timeout), preserved in
[runtime-final-review.txt](./runtime-final-review.txt), found four further defects.
All four were reproduced together against the exact reviewed source with new
behavioral regressions, then fixed; all 21 pure runtime tests pass restored.

1. **Schema accessor rereads — confirmed.** Registration now snapshots plain data
   properties before validation. The numeric schema regression refuses an accessor
   that previously changed from valid to out-of-range during capture.
2. **Callback accessor substitution — confirmed.** Options and named starts are
   snapshotted before callback validation. Getter functions cannot substitute an
   async callback after a synchronous function was checked.
3. **Moment time one step early — confirmed.** A stepping context and moment mark
   now use the completed step's tick/time. A first-step finish reports 16.67 ms
   instead of zero; reset-time/external marks still use the current tick.
4. **Symbol tag accessor during save — confirmed.** Data inspection uses property
   descriptors instead of invoking `Object.prototype.toString`. Symbol/accessor
   properties are rejected without invocation; the regression preserves the
   seeded random stream. Plain local data is the supported input; this library
   does not sandbox arbitrary JavaScript/Proxy code supplied by a game.

The runtime and sample are packaged as assets of the `live-controls` agent skill,
which the ordinary plugin builder copies as a complete directory. The skill was
authored with the skill-creator guidance and its validator passes. It enables
integration when requested and grants no install, build, spending or save-wiping
authorization. The paired core/native and visible controls integration is described below.
These runtime-only checks do not establish actual WebKit behavior.

The first full integration review (fixed native scripts, sequence/operation guard,
frame bridge, visible panel, runtime and sample) used the same independent route:
Claude timed out and fresh inline Codex returned one finding, preserved in
[integration-review.txt](./integration-review.txt).

1. **Hidden extra properties silently discarded — confirmed and fixed.** The
   runtime's plain-record snapshot accepted non-enumerable data fields and dropped
   them. New options/command regressions failed against that source; records now
   refuse hidden properties rather than weakening the closed schema. Native
   descriptor copying already refused them. No finding was rejected.

The pure plugin runtime/view suite passes 36 tests. Fixed native-script tests
pass 9 cases (5 controls plus4 existing observer cases), and the restricted frame
bridge passes 17 cases. Full TypeScript check, ESLint, plugin packaging, Vite
production build and322-file doc-link check pass. Six integration mutations
(schema/scope/numeric step/receipt identity/UI generation/clear confirmation)
failed at intended behavioral assertions before restoration. The initial
native-script mutation attempt hit a comment placeholder and was invalid; it
was corrected and all six checks were rerun from green.

The final measurement helper received a fresh same-harness subagent review
after Claude and the attempted inline Codex follow-up timed out. Both specific
findings in [measurement-review.txt](./measurement-review.txt) were confirmed
and fixed: boolean/enum effects needed pixel assertions, and a raw grid-color
comparison missed antialiasing. The final source delta had no further concrete
defects visible. This was source review only.

Final focused browser verification passed 6 cases (3 existing Game Preview and
3 new Live controls) after macOS process startup recovered. Both rendered
[390px](./live-controls-390.png) and [1280px](./live-controls-1280.png) screenshots
were inspected: control layout, temporary-value wording and exact-scope
confirmation are visible without horizontal overflow. These are scenario
fixtures, not evidence of real-game simulation effects. Exact Tauri fmt and
all-target/all-feature Clippy passed; 7 focused native tests passed.

Earlier full-workspace and browser attempts were blocked by pre-main macOS
loader stalls. A later full Rust run completed compilation but hit its 180-second
outer bound starting the archive target; it is incomplete, not a suite pass.
The second full Rust attempt completed 43 targets with 1,943 passed / 0 failed / 13 ignored
and then hit its 150-second outer bound starting commands.rs. No full-workspace
pass is claimed. Workspace all-target/all-feature Clippy passed.

Final full client verification passed 557 files: 8,136 tests / 32 explicit skips,
followed by all 9 native-script cases. The remaining 32 TS/plugin projects and
protocol Go conformance passed; uncached Go against real Postgres passed. All
three lint floors, uncached TypeScript, plugin packaging, production build and doc links
passed. Final Tauri verification passed all 151 tests and all-target/all-feature
Clippy, including the actual-WebKit probe example.

The actual macOS WebKit sample passed pause/state/render equality, measured
1×/2×/4× rates, seeded named starts, numeric motion, boolean/enum pixel effects,
ordinary reset preservation and scoped-save clearing with unrelated state
preserved. The final [measurement output](./native-measurement.txt) reports
58.19/118.92/231.96 steps per second over approximately 705 ms intervals.
[Paused](./webkit-paused.png) and [tuned](./webkit-tuned.png) game-only PNGs were
inspected. This is one original cooperative sample, not generic engine support.
Forcing grid-on and forcing the old green sprite each failed at the intended
pixel assertion; both source mutations were restored, and the entire native
probe passed again.

The broad final browser run finished with 1,122 passed / 4 failed / 5 explicit
skips / 1 timing case unrun. All four failures were `ENOSPC` while closing the
browser or writing teardown artifacts in transcript-send-and-follow.spec.ts;
the full 21-case file then passed with one worker and no source changes. The
separate timing case also passed at 11.3 ms/frame against a 30 ms ceiling.
This records the failed broad run and its
affected rerun, rather than claiming one fully green broad run. Disk space
recovered after the browsers exited; no shared caches or user data were removed.

Windows Tauri CI failed before product compilation: the runner lacks `pwsh` and
reports an invalid Windows working directory when starting PowerShell. Local
macOS Tauri validation passed; no Windows support claim follows from it.

G18 remains partial: engine adapters, persisted source edits and independent
automated pacing evaluation are pending. Core #1608 and plugin #40 are drafts;
neither merging nor auto-merge is enabled.
