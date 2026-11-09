# Windows reply command integration

PR #1657 integrates author56e05ee7 onto preview main dc28793f. Self-review
preceded a fresh inline Codex implementation review because Claude was
unavailable. The reviewer received the actual patch and lifecycle context and
ran no tools. All ten author Windows runtime cases passed on this machine,
including real ConPTY, native job custody, Stop/normal completion/daemon death,
input/resize, output drain, startup diagnostics and reply-service deduplication.

## Finding triage

The login-profile cwd concern was confirmed for a supported profile shape,
though this machine's stock Git profile did not itself change cwd. A temporary
HOME profile using Git Bash's CHERE_INVOKING convention moved the actual reply
command into HOME before correction. The host now sets that flag to1 for
Windows reply commands, after building their environment, preserving the
bound folder for such profiles. Interactive shells keep their previous
environment. The real regression failed before the fix, then all twelve
runtime cases passed after it, zero failures or skips on this installed Git
Bash host. The Git-specific case reports an explicit skip if Git is absent.
An initial diagnostic used the primary checkout's manifest and could not find
the test target; it is setup error, not behavioral regression evidence.

The native PowerShell exit-code finding was rejected as a contract change.
CADRE reports the selected shell's status and passes the exact command as one
argument; it does not rewrite shell programs to infer which prior native
status the user wanted. A new real ConPTY case confirms `cmd.exe /c exit 23`
reports shell status 1, and the explicit `exit $LASTEXITCODE` form reports 23.
This behavior is now stated in the user guide. Explicit PowerShell exit 23 and all existing output/status
checks pass. No finding was silently discarded.

The default sandbox-enabled Windows PTY refusal remains. This work does not
provide a sandbox-compatible command runtime. Remaining integration checks,
the independent correction review and final delivery are recorded below.

## Windows integration verification

The independent correction review found no further concrete defect and accepted
the cwd correction and documented shell-status contract. The full native
workspace passed 5,283 tests, with zero failures and 59 ignored, using a real Go
relay. All 12 reply-command Windows runtime cases passed without skips. The
Windows Tauri suites passed 154 library and seven policy cases. All three lint
floors, frozen install, fresh plugin packaging, prerequisites, typecheck,
production frontend build, own CLI build and third-party notices passed.

Other package commands returned 25 passes and six failures: UI Studio, Asset
Studio, Gear Zero Sync, Godot Play, Perforce and the Go loadgen zero-median
assertion, with real Postgres configured. These suites also failed on earlier
reviewed branches, but no fresh unchanged-parent comparison was run here and
their exact causes remain unresolved by this PR. The full client run passed 8,410 cases, failed two and
skipped 32, with an additional macOS helper parser suite failure on Windows.
The failures were the GIF initial-color assertion and conversion performance
ratio 39.17 against 24. A focused one-worker run passed 52 of 53 cases, including
reply commands and conversion; the GIF case remained red. The conversion rerun
does not prove the original performance failure unrelated. No GIF implementation
was changed. Doc-link checking reported 156 unresolved anchors. A diagnostic
using the same link/anchor parser with CRLF normalized in memory found zero
broken links across all four changed current documents, including the added
reply-command links and image. The ordinary aggregate check remains red.

The broad Chromium run passed 1,210 cases, failed seven, skipped the intentional
CSP case and left the dependent timing case unrun. Failures included a scenario
mount timeout, duplicate serializer registration, missing scene-service fixture,
and four missing trace/network artifact files. These are recorded as observed
failures. A one-worker `playwright test --project=chromium --no-deps` completion
run passed all 62 cases in interactions, plugin-restore, plugin-scene-assets,
transcript-rounds, transcript-send-and-follow and reply-commands specs. The
separate roster timing run passed at 16.7 ms per title frame against 30 ms.
The original broad run remains red. The four artifact failures are consistent
with screenshot-tool cleanup sharing test-results during the broad run; that
overlap was a validation orchestration mistake and completion ran alone.

Four screenshot-tool cases passed. Four additional Windows wire-fixture captures
were inspected at 390 and 1,280 pixels in light and dark modes, showing completed
output and an independently running command with Stop. These are browser doubles;
the separate 12 native runtime cases establish actual Windows process behavior.

The native command runtime tests explicitly exercise the unsandboxed shell
spawn/service path. They do not establish sandbox-compatible execution. The
default sandbox-enabled Windows user path still refuses commands, and the
interactive development daemon retains its sandbox-on configuration.

All four final report review findings were confirmed as clarity/evidence gaps
and addressed above; none was silently discarded. Implementation and correction
reviews remain separate from this report-only pass.

## Current-main integration

The reviewed initial integration was signed as fcbeb4fe. Main 0f5c1533 then
merged cleanly, adding the catalogue pin e3f25eb6 and Git readiness coverage.
No native source changed in this second merge. A fresh inline integration
review confirmed a stale catalogue navigation instruction: the host already
carries the selected nested game as the destination workspace, so repeating
the subfolder was incorrect. The guide now matches the verified host behavior.
No other concrete integration defect was found in the supplied patch.

Final integrated validation passed 38 browser cases across replies, Assets,
Design, Git and Store, 35 focused client cases including the real-daemon
catalogue test, and all 12 actual Windows reply runtime cases. Fresh frozen
install, prerequisite/plugin packages, workspace typecheck, production frontend,
own CLI and Windows desktop development binary builds passed. The desktop build
is not an installer-packaging claim. Initial integration setup used a nonexistent
prerequisite script and wrong desktop target; both were corrected to the actual
package build commands and cadre-desktop target before successful verification.
The merged native tree is identical to the fully tested initial integration.
