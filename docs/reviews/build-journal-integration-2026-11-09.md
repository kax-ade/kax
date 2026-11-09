# Build journal prerequisite integration

PR #1607 integrates author 9a3eba1e onto main 0f5c1533. This remains an
unregistered native library: it starts no worker, model, command, plugin or GUI
workflow. Custody, immutable retry, revision/generation fencing, bounded journal
and explicit active-time accounting are prerequisites, not a delivered build.
Caller-proven runtime death and session settlement remain required before
recovery/adoption/close. There is no native deadline or suspend implementation.

## Independent review and corrections

Self-review of all production files preceded a fresh inline Codex full-source
review; Claude was unavailable. Both findings were confirmed against the code:
Windows had no durable namespace synchronization, and Unix creation omitted
the authority's ancestor entries. Neither finding was rejected or dropped.

The public constructor now refuses non-Unix platforms before any filesystem
operation. A cfg(test)-only constructor keeps Windows cooperative state-machine
and real locking tests executable, with an explicit synchronization stub; it
establishes no machine-crash durability or execution authority. Unix construction
synchronizes the canonical authority and every ancestor child-first, including
already existing directories that another cooperative opener may just have
created. Failure refuses a store before admission can succeed. Journal writes
still sync content before atomic replacement and synchronize the established
authority afterward. Post-replacement sync failure retains explicit expected
fences and refuses an authorizing success.

The public Windows refusal test failed against the original constructor, which
returned a usable store and created the authority. Both ancestor regressions
failed before synchronization was added. After correction, 33 Windows journal
cases passed with zero failures and one ignored child entry point. The suite
actually invokes that child for cross-process contention. A fresh correction
review found no concrete defect and suggested testing failure after an earlier
ancestor had already synced; that coverage improvement was accepted.

## Integration and verification

Cargo conflict resolution preserves both main's httparse and the journal's libc
dependency. The existing Unix rustix/unicode-normalization section remains Unix;
the older author-side macOS-only section was not restored. The submodule pin is
merged catalogue e3f25eb6. The historical design remains unchanged.

The initial full Windows native workspace passed using a real Go relay before
the durability correction. Initial Rust lint exposed an unused document variable
on Windows; the correction fixes that platform warning without disabling a lint.
TypeScript/Go lints, frozen install, fresh prerequisites/plugin packages, full
workspace typecheck, production frontend build and notices passed. Doc links
remain an aggregate failure. Final native/lint results and Linux directory-sync
execution are recorded after completion. GUI e2e is omitted because this
unregistered native-only library has no route to the GUI.

The final corrected Windows native workspace passed 5,300 cases, zero failures
and 60 ignored, using the real relay. All three lint floors passed, including
both Rust trees. The full client passed 8,422 cases and skipped 32; its only
failed suite was the macOS icon helper syntax parser on Windows, with no failed
client case. Other package commands returned 24 passes and seven failures:
UI Studio, Asset Studio, Game Design, Gear Zero Sync, Godot Play, Perforce and
Go. The real-Postgres Go run's registry content-type case hit Windows socket
exhaustion; that exact case passed an isolated rerun. The aggregate remains red.

Linux ran the actual complete cadred library with the focused build_runs filter,
not an extracted implementation. All 34 cases passed, zero failures, with one
ignored child entry point that the contention test invokes explicitly. The
container had all Linux capabilities removed so the publication permissions
fault is meaningful. An initial default-root run bypassed that chmod fixture
and failed its refusal expectation; no implementation change was needed for the
successful capability-free rerun. Earlier container invocations mounted the cargo
registry at the wrong level or waited for the index; these are setup errors,
not passing runtime evidence. The build emitted a missing plugin-helper notice,
but the selected journal suite has no plugin-dependent cases or skipped proofs.

A final independent correction/report pass found no concrete defects. The
later-ancestor failure test now requires successful authority synchronization
before its injected parent error, and passed in the real Linux run.

After signed initial integration 44e79325, main 216fb584 (reviewed Windows
reply commands) merged cleanly. The journal source did not change. A fresh
inline integration review found no concrete collision in the actual merge
patch; it does not re-establish proofs outside its pasted material. The complete
merged native workspace passed 5,316 cases, zero failures and 60 ignored, and
both Rust lint trees passed again. Final workspace
typecheck, own CLI and desktop development builds also passed. Other Go failure
audit confirmed the loadgen zero-median assertion alongside the registry socket
failure whose isolated rerun passed. The doc-link aggregate reported 157 anchors.
