# Static web preview substrate

This is an internal prerequisite for the Game Preview plugin tracked in
[#1580](https://github.com/Gear-for-games/gear-cadre/issues/1580), G17. It adds no
command, plugin, UI, automatically started listener, or project execution.
Godot Play remains the available native game preview.

`cadred::web_preview` currently builds on macOS. A caller supplies an **already
authorized open workspace directory handle**, a relative built-output directory
and an HTML entry. The caller must pin and authorize that exact handle, rather
than authorize a pathname and reopen it later. Capture accepts no workspace
pathname; renames and replacements of the authorized root cannot redirect it.
This capture API does not authorize a caller. The internal, **unregistered**
router requires a local owner, an enabled plugin generation and an exact
context/instance/connection identity. Native attachment must reauthorize those
identities. Connection loss, plugin disable, surface teardown and daemon shutdown
stop the preview; neither plugins nor games may renew its lease themselves.
The router remains unavailable until a separately reviewed native consumer and
optional plugin are registered. It supplies inspection/start/poll/stop replies
without a bearer URL. Only a separate authenticated owner connection can attach
and renew the native lease. Its native identity marker distinguishes connections;
it does not attest an executable. The plugin frame bridge must enumerate only
the public operations and must never expose raw protocol calls.

The pinned-handle authorizer independently checks the descriptor's kernel path
against current filesystem policy, compares its device/inode with the authorized
context, and checks owner and session-anchor continuity. The router checks it
before capture, before publication, and on each native attachment/renewal. This
is authorization at those decision points, not an atomic filesystem transaction
or an OS sandbox against another process running as the same user.

The capture copies public files to a private temporary directory, using pinned
directory descriptors and no-follow component traversal. It excludes hidden
entries and refuses visible symlinks, hard links, special files, dependency trees,
non-UTF-8 names and malformed paths. Limits are 4,096 files, 16,384 directory
entries, 32 nested directories, 128 MiB per file and 256 MiB total. Authorization,
capture and source-check jobs share a limit of two concurrent jobs, with at most
32 pending service requests and eight active runs. Authorization/open/copy/check
requests have a 15-second waiting deadline once admitted; an occupied job budget
returns busy immediately.
Cancellation is cooperative between filesystem operations: a kernel
syscall blocked on storage cannot be interrupted. A late job retains its permit
until it exits and cannot publish a result; repeated timeouts cannot create an
unbounded worker pool. Two permanently stuck storage syscalls leave further
capture/check requests busy until the storage recovers or the daemon restarts;
this initial in-process implementation does not claim to recover stuck kernel
I/O. These limits deliberately reject some large exports.

Capture authorizes the pinned workspace, each selected directory component and
every opened descendant against current protected-root policy before enumerating
a directory or reading file contents. A protected visible child refuses the
capture instead of silently entering the served asset set. These are decision-
point checks, not atomic protection against arbitrary same-user filesystem renames.

Public asset names, selected entries and decoded HTTP paths use canonical Unicode NFC spelling.
Distinct directory entries that normalize to the same name are refused. Capture compares the
directory entry's no-follow metadata with the opened descriptor and checks both link counts;
unlinking a public hard link after open cannot conceal its original outside link.

The content revision hashes the selected entry and every captured asset's name,
length and bytes. Served files stay frozen across edits, deletion and replacement
of the original build directory. This identifies the captured bytes; it does not
claim an atomic snapshot of a changing project. A future UI must show the actual
revision, detect stale source files, and require an explicit reload. Build hooks,
dependency installation and Vite execution require a separate trust flow.

HTTP binds only `127.0.0.1` on an ephemeral port and requires its exact Host and a
fresh random path. The bearer URL belongs only in the native host, not plugin
frames, shared viewers, logs or telemetry. Eight concurrent requests and a
five-second request deadline bound slow clients. Ten seconds without an explicit
host lease renewal ends the listener and pending requests; game traffic never
extends it. Stop and drop also cancel outstanding work and remove temporary data.
Responses support GET, HEAD and one byte range, with fixed MIME types, no caching,
no CORS grant, no referrers, a restrictive CSP and Godot-compatible COOP/COEP.
Exports must use relative asset URLs; absolute `/assets/...` paths are refused.
Oversized decimal range ends and suffixes are clipped to the asset; oversized starts remain
unsatisfiable. Conditional If-Range requests receive the complete asset because captures do not
publish entity-tag or Last-Modified validators.
Existence preconditions are evaluated before ranges: If-None-Match `*` returns a bodyless 304,
and non-wildcard If-Match cannot match an unpublished validator and returns 412.

**This HTTP server is not a browser sandbox.** A native consumer must use a
separate data store, deny privileged Cadre commands and OS permissions, prevent
external navigation/new windows, and clip/occlude its surface within the host.
It must obtain the URL through the authenticated daemon, never from game or
plugin parameters. Game contract state is untrusted game output. Native WebView
isolation, viewport controls, game-only capture/input, readiness, stale UI,
hidden playtests and resource guards remain separate work; G17 is incomplete.

`Capture::source_watch()` retains the exact workspace handle and bounded source
metadata (device/inode/type/link count/size/mtime/ctime and names). Checks read no
asset payloads and follow the same traversal limits. The router checks at most
once per five seconds per run. A change or unavailable source marks the frozen
revision stale until explicit stop/start; polls never renew the lease. This is a
metadata hint, not another cryptographic content identity or an atomic snapshot.

The desktop's custom command dispatcher admits only the `main` WebView. Its
capability also names only that WebView; a window-wide grant would implicitly
grant all native children. An opt-in macOS fixture creates a host and a child in
one actual native window and checks both custom commands and the core ACL:

```sh
cd packages/client/src-tauri
cargo run --example ipc_isolation_probe --features ipc-isolation-probe
```

`CADRE_IPC_PROBE_UNGUARDED=1` removes the app guard and
`CADRE_IPC_PROBE_WINDOW_GRANT=1` restores a broad window capability. Each negative
control must fail. This fixture supplies no general game WebView or screenshot
API and does not connect to the interactive development daemon.
