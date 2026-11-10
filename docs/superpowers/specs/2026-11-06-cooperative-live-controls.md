# Cooperative Live controls

G18 extends the separately reviewed native Game Preview work in G17. Read-only
reference: Gear Zero Desktop at 39ae325, particularly `builds-live.md`,
`game-pace.ts` and `live-values.ts`. The contract and implementation below are
original. This work must stack on the completed native-player commit; it must not
duplicate, bypass or expose that player's private address and evaluation seams.

## Scope and honest support

An optional versioned controls capability extends `window.cadreGame` version 1.
Games without it still play, observe and accept existing input exactly as before.
The controls panel says unavailable for each unsupported operation. An engine's
claim is untrusted game output; an acknowledgment is not proof of its effect.

Ship an original opt-in browser runtime module with a fixed-step simulation clock,
seeded random generator, pause, rates 1/2/4, named starts, typed live values and
bounded moment observations. A game explicitly integrates its simulation and
state reset callbacks with this runtime. Full pause applies to that cooperative
simulation. It does not intercept arbitrary JavaScript timers or promise to pause
an unintegrated engine, media, network or third-party code. The UI and documentation
must state this boundary adjacent to the control. Never label an arbitrary game's
own acknowledgment as measured engine support.

This first controls PR does not claim G18 complete for every engine. Persistent
source tuning, engine-specific adapters and automatic pacing playtests remain
explicit follow-ups. It must provide a useful fully measured supported runtime,
rather than fake generic support.

## Product behavior

The existing optional Game Preview plugin owns the panel beside its stage. After
an explicit Play, it can read a bounded capability/state descriptor, pause/resume,
select 1×/2×/4×, choose a named start, explicitly reset, adjust supported typed
values and compare authored moment targets with game-reported observations.
No extra plugin is enabled and no game is launched automatically.

Commands bind the current frame, owner-local machine/context, exact native run,
generation, frozen captured revision and controls schema revision. The UI keeps
one edit/command pending, displays error/unavailable/stale states, and refreshes
the descriptor after a successful command. A delayed response from an old run,
schema or hidden/closed tab cannot update the current panel. Source-change hints
remain separate from runtime edits. Temporary value edits disappear when the
immutable export is reloaded; say so before editing.

Selecting a start and resetting are explicit actions. A normal reset preserves
runtime saves. A separately labelled reset-and-clear-saves action requires an
explicit confirmation naming its run and declared save scope. Only the opt-in
runtime's own bounded save namespace may be cleared; never call localStorage
clear, enumerate browser stores or delete arbitrary game files. A game that does
not declare safe scoped clearing cannot offer that action. No automatic reset,
wipe or restart follows a schema error or unsupported capability.

## Fixed native contract

Add fixed host-owned descriptor and command scripts alongside G17's fixed
observation/input scripts. Main-WebView-only native commands reuse the existing
surface identity, serialized operation guard, two-second evaluation deadline,
lifecycle cancellation and result-size limits. Frames never receive arbitrary
script strings, object property paths, URLs, native handles or dispatch method
names. No new game WebView core capability is granted.

The optional `controls` object has `version: 1`, a synchronous `describe()` and a
synchronous `apply(command)`. The descriptor includes a nonempty schema revision,
capability flags, simulation status (paused, rate, simulation time, tick and seed),
named starts, typed values and authored moment targets. Use finite bounded
primitives and explicit closed schemas. At most 32 starts, 64 values and 64
moments; identifiers are ASCII, stable and at most 64 characters, labels at most
160 characters. Strings and output must also fit G17's total evaluation budget.
Malformed descriptors make controls unavailable without invalidating ordinary
play. Unknown fields are rejected where they could change command meaning.

The closed command vocabulary is pause(bool), rate(1|2|4), start(id,seed),
reset(seed,clearRuntimeSaves) and setValues(schemaRevision,changes). No arbitrary
method call or expression is accepted. At most 32 distinct changes per request.
Seeds are unsigned 32-bit integers. Each command carries a unique bounded ASCII
identifier; no implicit retries occur after timeout or ambiguous completion.
Each also carries a positive increasing sequence (at most 2^31-1); the runtime
rejects any sequence at or below its last attempt, including attempts whose game
callback failed. The native host allocates sequences under the existing per-run
operation guard, above its own and the descriptor's last sequence. A frame cannot
choose one. Exhaustion requires an explicit fresh Play. This gives bounded
replay protection without an expiring set of remembered identifiers.
Destructive reset additionally carries the expected save scope identifier and
scope revision shown in its confirmation. The fixed script rechecks both against
the current descriptor before dispatch; mismatches invalidate the confirmation.
The reference runtime freezes its save scope for its lifetime, and independently
checks the expected scope before clearing. Schema identity alone is insufficient
to identify what the person agreed to delete.
Value kinds are boolean, bounded finite number (min/max/positive step) and enum
with at most 32 unique string options. Numeric edits must be representable on
their declared step within a stated finite floating-point tolerance. Unknown or
duplicate identifiers, stale revisions, extra fields, wrong types and out-of-range
values fail before calling the game. The native boundary validates again even
when a frame-side validator already checked them.

The fixed script reads and validates the current descriptor immediately before
apply. Every command includes the expected schema revision, not only value edits.
It rejects changes between UI inspection and dispatch. A successful apply must
return a closed receipt tied to that revision and command identifier; errors,
thenables, malformed receipts and thrown callbacks are failures. Refresh the
descriptor to show reported state; do not infer that the game actually paused
because it accepted a pause command. Failure may have partially affected an
untrusted game, so do not claim rollback or retry automatically.

## Reference runtime and evidence

The browser module lives in the plugin package and is shipped as an explicit
importable runtime asset with documentation and a tiny playable sample. It must
remain usable from a captured static export without requiring network access,
install/build execution or privileged APIs.

The caller advances the runtime from requestAnimationFrame. The runtime performs
fixed-size simulation steps, with a finite catch-up budget and an explicit dropped
time counter instead of an unbounded loop. Pausing stops simulation steps and
simulation time; resume resets the real-time anchor to avoid catch-up. Rate scales
simulation progress, not rendering claims. Visibility suspension resets the
anchor; the native player's stricter hidden-tab stop policy remains in force.
The reference uses 60 simulation ticks per second and at most 240 steps per frame;
discarded real-time debt is recorded separately from simulated time.

Reset reinitializes the integer seed, random stream, simulation tick/time, moment
observations and registered game state. Named starts choose a registered reset
callback; callback failure is an error and does not publish success. Deterministic
replay covers only the runtime's clock/random stream and the sample's explicit
state. A user game using Date.now, Math.random, external input or nondeterministic
callbacks is not thereby deterministic. Version the random algorithm and test
fixed golden vectors rather than only comparing the implementation with itself.
Reset preserves values, pause/rate and saves unless the person explicitly clears
the scoped saves. Replay equivalence additionally requires the same initial
values/saves, callbacks and input/step sequence; seed and start alone are not a
complete recording. Keep these initial conditions with any later replay evidence.

Live values have a frozen schema and explicit application callback. Validation of
the complete change set precedes any callback. Application failure is surfaced;
atomic rollback of arbitrary user callbacks is not promised. Runtime saves are
bounded JSON held within the runtime's declared namespace, with no browser-wide
delete operation. Reload is a fresh nonpersistent native view and is not durable
save storage.
An application/reset callback failure marks the reference runtime faulted and
blocks further progression until an explicit successful reset. Pending schema or
run changes invalidate any destructive-reset confirmation.
Known asynchronous/generator callbacks are refused at registration. A synchronous
callback returning a thenable faults the runtime and its rejection is consumed.
This does not cancel asynchronous work the game has already scheduled; callbacks
must not launch work outside the cooperative simulation when relying on its
pause/reset guarantees. The runtime cannot enforce that restriction on arbitrary
game code.

Moment targets carry a declared simulation origin and target time. Observations
carry run/start/seed, simulation time, a bounded label and `source: game-reported`.
The UI distinguishes authored targets, unobserved moments and reported
observations. It cannot turn these into judge scores, measured phone performance,
verified success or automated playtest evidence. G16, G20 and G21 own those
different provenance requirements.

## Verification and PR boundary

Falsify native/frame command validation, schema/generation fencing, runtime pause,
rate scaling, reset seed and bounded save clearing. Use fake time for exact
simulation tests and independent golden RNG outputs. Test compatibility with
existing v1 games and unsupported/malformed/stalled controls. Hostile labels and
values render as text. Verify one command at a time and hide/close/reload races.

Run a real WebKit sample through a real isolated daemon. Independently read sample
tick, simulation time and rendered state before/after pause, resume, 1×/2×/4× and
named seeded resets. Check wall-clock windows with tolerant measured bounds;
record actual timings and distinguish these observations from game receipts.
Confirm normal reset preserves a sample save and confirmed scoped clearing
removes it while leaving unrelated sample state alone. Native unsupported platform
paths must remain explicit, and existing G17 isolation/teardown probes must pass.

Render wide/narrow supported and unavailable panels, inspect screenshots, run
the repository's required local suites, self-review then independent review, and
triage every finding. Publish separate plugin and stacked core PRs; do not merge
or enable auto-merge. Update #1580 with the actual supported runtime and remaining
G18 gaps, rather than checking it complete on the strength of UI fixtures.
