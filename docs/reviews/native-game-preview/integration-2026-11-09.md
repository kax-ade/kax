# Native Game Preview Integration

Authorc372dfdb is integrated onto main798da24f in an isolated worktree.
Ten text conflicts preserve both existing Game Design/Library/Ideas wiring and
the new preview registrations. The plugin pin is reachable signedb066895e on
feat/game-preview-player, reviewed separately after integration with plugin
maina67919b8. The final parent integrates main d6ff8675 and has 29 native
plugins. Plugin #37 merged as 6cdcb0fd after signed, verified 047099f8;
the final parent pins that merged commit. Only the plugin review document
differs from the b066895e source used by the complete validation runs.

Self-review preceded fresh inline Codex native/client passes because Claude
was unavailable. All reviews were limited to pasted artifacts and ran no tools.
The plugin's review-2026-11-09.md records every confirmed lifecycle finding
and the two rejected native hypotheses. Host retry now publishes actual run
status plus bounded nativeError; the view validates before publication, permits
Stop during reads, fences obsolete outcomes, and shares its explicit Stop state
with hidden-document stopping. The actual host suite passed16 cases; restoring
the old error-only branch failed1 case before restoring green16.

The fixed observer scans at most1024 DOM nodes and4096 text characters instead
of materializing all canvases/body text. It copies arrays by index rather than
invoking a game-provided map method. Both regressions failed before correction;
the complete fixed-script suite passed6 cases. Final plugin16 tests, strict
source typecheck and four-file ESLint passed. Final independent view followup
found no concrete defect in supplied source.

Explicit detach cleanup was not changed: Router.on_disconnect cancels native
and owner runs and drops their preview. The proposed same-run reattachment race
was rejected because stopped runs cannot refresh/attach and Play creates a new
UUID. The global main-only invoke handler and main-only capabilities already
refuse child IPC; missing per-command host arguments are not a privilege gap.

Reviewed Game Build302c78f9, including roster-repair mainef0f1ac9, is now
integrated. Three conflicts preserve both plugins in native/scenario rosters
and bundled manifests; native count is29. That intermediate pin was b066895e, which
contains merged Game Build. The independent inline integration pass found no
concrete defect in supplied merge artifacts. Frozen install, prerequisites,
fresh plugin package build, client typecheck and TypeScript lint passed.

Final validation at 4dd40a45: native workspace 5,267 passed, zero failed,
59 ignored, using the real Go relay. Windows Tauri suites passed 154 plus
7 cases. Client 8,412 passed, one GIF first-frame failure, 31 skipped, plus
the macOS helper parser suite failure and seven teardown errors. The two
affected client files passed an explicit 18-case rerun; the aggregate remains
failed. Other package commands: 25 passed, six failed (Windows UI Studio,
Asset Studio, Gear Zero, Godot, Perforce, and Go loadgen zero-median assertion).
The Go run used real Postgres. Doc links reported 155 unresolved anchors;
notices passed. Typecheck, TypeScript/Go lint, production and own CLI builds
passed. The CLI passed a mechanical source-newer-than-binary check before use.

Full browser: 1,209 passed, seven failed, one intentional CSP skip, two unrun.
An explicit 24-case one-worker rerun passed every affected file and all three
feature cases. The original full run remains failed. Three fresh PNGs were
inspected: playing controls and unavailable states at 390/1280 pixels. The
packaged frame is real; native and daemon responses are explicit doubles.
An empty native surface is expected and does not demonstrate game playback.

The Rust lint floor caught a nonminimal boolean in the policy key allowlist.
The equivalent negated disjunction now passes full Rust/Tauri lint; all three
policy tests passed again. The first policy rerun tried to replace the running
desktop executable and failed with Windows file locking; the explicit binary
test target passed without stopping another process. The complete desktop
development build passed before this behavior-preserving production expression
change. Subsequent Rust/Tauri lint and the three policy tests passed.

The shared dev pair now runs review/native-game-player in pr-ideas: daemon
104704 on 7878, Vite 130528 on 3000 and desktop 61076. Both old/new daemons
reported zero active sessions at restart. Production daemons and the author
Vite server were preserved. Local API ports 8788/8790 still refuse connections.
No new native Mac runtime execution is claimed on Windows. Existing author
probe reports remain historical evidence. No provider chats, credentials,
publication or gameplay were used.

Final independent report review accepted three clarifications: the equivalent
policy edit is production code, b066895e was an intermediate pin, and the
24-case browser rerun includes the three feature cases. No concrete remaining
code defect was identified in the supplied final artifacts.
