# Explicit build before web preview

G17 currently plays bounded frozen HTML exports. Gear Zero Desktop at
`39ae325a11776b6606d2e3cee5d38a9e4f79f5a2` also invokes a project's build before
opening its served output (`src/main/core/previews.ts`, `src/main/game-build.ts`,
`src/substrate/toolchain.ts`). This change adds an explicit local build action to
Game Preview, layered on the persistent Live values branch and its shared native
writer custody. Protected workspaces (G09) remain deferred; OAuth is excluded.

## User action and scope

The existing Inspect, Play, Stop and Reload actions continue to capture existing
files. A separate **Build and preview** action inspects `package.json`, chooses a
fixed package-manager build invocation, and shows a host-owned confirmation with
the project, command, build script and chosen output folder/HTML entry. The
confirmation says project scripts execute with the owner's access, can modify
files and use the network, and are not sandboxed. Approval applies once to the
displayed request. Declining runs nothing. Cadre adds no explicit dependency-install action. Project scripts and package
managers can themselves install or download code; missing tools/dependencies
can produce a build error.

Package-manager selection follows the original lockfile precedence: pnpm, yarn,
bun, then npm. Arguments are fixed (`run build` for npm/pnpm/bun, `build` for
yarn); the service does not evaluate Vite configuration, accept arbitrary shell
commands or start a development server. The output folder and HTML entry are
explicit user fields, defaulting to `dist` and `index.html`. Only a nonempty
bounded string `scripts.build` is accepted. The consent quote binds the exact
manifest and all recognized lockfile presence/bytes, manager, executable identity, output fields,
workspace handle, local connection, plugin generation and tab identity. A changed
or expired quote requires inspection and confirmation again. This is a request
identity check, not a claim that every project dependency is immutable.

## Execution and custody

Only the authenticated local owner on this Mac can inspect, approve, start,
poll, cancel or finish their own build. The public frame may prepare a quote
but cannot invoke execution directly. After confirmation the main host invokes a
main-WebView-only Tauri command; its authenticated native transport consumes the
quote. The daemon refuses execution from ordinary frame connections, including
unregistered service forwards. Native approval binds the quote to its original
public connection and tab; that public connection owns subsequent poll/cancel/
finish and disconnect cancellation. The native marker is not executable
attestation: authenticated loopback owners already possess machine access. A bounded one-use quote expires after
60 seconds; the registry holds at most 16 quotes. At most one build runs at a
time and at most eight build records remain. Terminal records and their private
captures expire after 60 seconds; active work is never evicted. The public host
renews a 30-second build lease while polling. A vanished host cannot leave a
build running indefinitely even if its transport remains open.
Build start returns promptly; subsequent status calls do not keep a long RPC
alive. A build has a random ID and is bound to its connection, tab, context and
plugin generation. Disconnect, disable, cancellation, context change and host
cleanup request termination; none publish a late preview.

Launch uses the retained directory descriptor for the actual child working
directory, rather than reopening the workspace pathname. Before spawning,
acquire the existing same-daemon exclusive writer fence for the
canonical workspace. Refuse while a participating native writer or another
exclusive operation overlaps it. Reauthorize the retained root and verify the
quote immediately before launch. Hold the fence and the build permit through
observed process exit, process-group cleanup and output capture, including when
an RPC times out or its future is dropped. If process exit cannot be observed,
retain the build permit and writer fence as an uncertain record until daemon
restart; no later admission treats a kill request as exit evidence. Use `cadre_process::tokio_command` and
the existing owned process-group child lifecycle. Fixed argv does not make the
package script safe. External processes, other daemons and escaped descendants
are not excluded by the fence. A daemon crash can orphan project processes; this
change does not promise crash-proof process custody or a filesystem sandbox.

The build runs in the existing project so installed dependencies remain usable.
It requests termination after five minutes; observing exit and filesystem work
can take longer. It has null stdin, a filtered environment, a private
temporary HOME and pipes whose retained diagnostic output is capped at 64 KiB.
Drain further bytes without retaining them so output cannot grow a log file or
block the child. Display diagnostics as untrusted plain text with a truncation
indicator. The command may itself write arbitrary files; log bounds apply to
Cadre's retained output, not all script side effects. No automatic retries.

## Publication

Only successful observed exit may capture the explicitly approved output using
the existing no-follow/hardlink/special-file refusal and 4096-file, 128 MiB per
file, 256 MiB total limits. Retain the immutable capture until the host finishes
the build. Reauthorize and recheck connection, context, plugin generation, tab
and cancellation before attaching it. Build/capture failure or cancellation
before publication leaves the current frozen player available. A lost finish
reply or failed native attachment after publication can tear down the new player
and does not restore the old one. A successful build replaces it only through an
explicit finish operation and uses the existing isolated native player lease.
The frame receives status, diagnostics and capture identity, never the loopback
origin or a native attachment capability. No automatic reload on source edits.

## Verification and remaining scope

Test actual fake-tool subprocess execution and a local installed Vite fixture,
including success, nonzero exit, timeout, bounded noisy stdout/stderr,
cancellation, disconnect/disable, changed quote, wrong tab/context/root, refused
writer admission and retention of custody until observed exit. Test malicious
output links/special files and capture failure without replacing the old run.
Falsify material guards and restore passing tests. Host tests must prove that
declined approval never starts, changed context never starts/attaches, stale
completion is discarded and only the selected capture reaches native attach.
Exercise actual browser interactions and inspect light/dark/narrow screenshots;
run the native player fixture where available and retain failures and limits.

This does not complete G17's hidden automated playtests, universal engine support,
dependency installation or hot reload. Documentation must describe the explicit
build action and keep those remaining gaps visible.
