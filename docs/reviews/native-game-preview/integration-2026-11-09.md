# Native Game Preview Integration

Authorc372dfdb is integrated onto main798da24f in an isolated worktree.
Ten text conflicts preserve both existing Game Design/Library/Ideas wiring and
the new preview registrations. The plugin pin is reachable signedb066895e on
feat/game-preview-player, reviewed separately after integration with plugin
maina67919b8. Main/Game Build integration and final roster counts are pending.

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
and bundled manifests; native count is29. The plugin pin staysb066895e, which
contains merged Game Build. The independent inline integration pass found no
concrete defect in supplied merge artifacts. Frozen install, prerequisites,
fresh plugin package build, client typecheck and TypeScript lint passed.

No new native Mac runtime execution is claimed on Windows. Existing author
probe reports remain historical evidence. Main/Game Build integration, full
native/client/package/browser/lint/build checks, fresh desktop/phone captures
and dev-pair restart remain pending. No provider chats, credentials, publication
or gameplay were used.
