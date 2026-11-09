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
This API does not authorize a caller. Before exposing it through a service, that
service must require a local owner, an enabled plugin generation and an exact
context/instance/connection identity. Native attachment must reauthorize those
identities. Connection loss, plugin disable, surface teardown and daemon shutdown
must stop the preview; neither plugins nor games may renew its lease themselves.

The capture copies public files to a private temporary directory, using pinned
directory descriptors and no-follow component traversal. It excludes hidden
entries and refuses visible symlinks, hard links, special files, dependency trees,
non-UTF-8 names and malformed paths. Limits are 4,096 files, 16,384 directory
entries, 32 nested directories, 128 MiB per file and 256 MiB total. Blocking
capture jobs must be bounded and cancelled by their service owner. These limits
deliberately reject some large exports.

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
