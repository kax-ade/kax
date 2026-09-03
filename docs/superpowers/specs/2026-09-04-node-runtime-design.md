# Node runtime: system Node by default, chosen or downloaded from Settings

**Date:** 2026-09-04
**Components:** `cadred` (`crates/cadred`), `protocol`, `desktop` (`packages/client`)
**Status:** approved
**Stacked on:** #586 (`codex/plugin-marketplace-asset-studio`)

## Problem

#586 ships a Node runtime as a Tauri sidecar (`binaries/node`, ~30 MB per platform,
downloaded from nodejs.org by `pack-sidecar.mjs`) so the daemon can run the Asset Studio
service (`plugins/asset-studio/service.mjs`). That is too large for an optional dependency,
and it is the wrong shape: Node has to exist *where the daemon runs*, which is not always the
machine the desktop app is installed on, and almost every CADRE user already has Node — they
have Claude Code.

## Design

The model is Zed's `NodeRuntime` (`crates/node_runtime`): a system Node is used when it is
acceptable, an explicit path from settings wins over detection, and a managed download is the
fallback — with one difference. Zed downloads automatically; here the person chooses, from
Settings, either a path or the download. Nothing is fetched without a click.

### Daemon: `crates/cadred/src/node_runtime.rs`

`NodeRuntimeStore { state_dir, http }` owns three things.

**Resolution.** `resolve()` returns

```
Resolution {
  node: Option<Located>,                  // what the supervisor will run
  configured: Option<Configured>,         // config.json `node.path`, with its probe outcome
  system: Option<Located> | error text,   // `node` on PATH, if acceptable
  managed: Option<Located>,               // ~/.cadre/node/<dist>/, if installed and working
}
Located { path, version, source: "configured" | "system" | "managed" }
```

Order of preference: configured → system → managed. Every candidate is *probed* by running
`<path> --version` with a 5 s timeout and parsing `vMAJOR.MINOR.PATCH`; `MIN_MAJOR = 22`
(the constant `pack-sidecar.mjs` already declared; `sharp`'s prebuilt binding needs ≥ 18.17).
A configured path that fails its probe is reported with the reason and skipped, never used
silently. `CADRE_PLUGIN_NODE` remains as a **dev/test override** that short-circuits resolution.

Resolution is cached for 30 s and invalidated by a write or an install, so
`machine.node.read` and every supervisor spawn do not each pay for two process launches.

**Configuration.** `config.json` gains an optional `node` section, `{ "node": { "path": "…" } }`,
read and written through `patch_config` like `machine.name`: trimmed, absent rather than empty,
refused when the file is unparseable, with a digest `version` token for the CAS write.

**Managed install.** `install()` downloads `https://nodejs.org/dist/v22.12.0/<archive>` and
`SHASUMS256.txt` through `DaemonHttpTransport` (so the daemon's proxy/TLS policy applies),
verifies the archive's SHA-256 against the line naming it, unpacks into a scratch directory
beside the target (`flate2` + `tar` on unix, `zip` on Windows — measured at ~260 KB of binary),
probes the unpacked binary, then renames the directory into place:
`~/.cadre/node/node-v22.12.0-<os>-<arch>/`. A managed install that fails its probe on a later
resolve is removed and reported. Runs on a spawned task, never on the transport's read loop;
concurrent installs coalesce onto one.

**Supervisor.** `NodeLauncher` asks the store for `resolve().node` at spawn time. With none,
the `SERVICE_UNAVAILABLE` reason is *"Node.js was not found. Choose or download one in
Settings › Connection › Node runtime."*

### Protocol

Three local-only commands and one event, all carrying `machineId` and `requestId`:

- `machine.node.read`
- `machine.node.write { path: string | null, expectedVersion? }`
- `machine.node.install`
- `machine.node.result { resolution, version, installing: boolean }`;
  a refused or failed command answers `machine.node.error { message }`.

Dispatched in `SessionHost` beside `machine.name.*` (local socket = the person at the keyboard,
so the write permit is unconditional); dropped by `MultiMachineTransport` beside the
`machine.plugins.*` arms. Zod is the source; Rust and Go are regenerated.

### Packaging

`binaries/node` leaves `externalBin`; the Node download, `.node-cache`, `plugin_node` and
`CADRE_PLUGIN_NODE` leave `pack-sidecar.mjs`, `paths.rs` and `main.rs`. The Asset Studio bundle
(`plugin-bundles/asset-studio/`, the JS and `sharp`) stays.

### GUI

- Settings sections reorder to **connection**, appearance, keybindings, account, about;
  the modal opens on Connection by default.
- `NodeRuntimeSettings`, mounted in `ConnectionSettings` after `LocalDaemonSettings`, renders
  nothing without a local daemon. It shows the resolution ("Using system Node v22.12.0 at …" /
  "Node.js not found"), a path field with Save and Clear, and "Download Node v22.12.0 (~30 MB)"
  with a busy state; it refreshes from `machine.node.result`.
- The Plugin Store shows, on a plugin whose manifest declares a `service` contribution, a
  notice when the machine's resolution has no Node — *"Requires Node.js — not found."* — with a
  button that opens Settings on Connection.

### Testing

Rust: resolution over an injected prober (configured-bad, system-old, managed-valid, nothing);
config section read/write/CAS; install over a fake `HttpTransport` serving a tiny archive with
matching and mismatching SHASUMS; the supervisor's reason text. TS: schemas and routing, the
settings component's states, the section order, the Plugin Store notice. e2e: Settings opens
on Connection; the Node runtime section renders against the real daemon.

### Delivery

Branch `node-runtime` off #586's head; PR targeting `codex/plugin-marketplace-asset-studio`;
reviewed before opening per the repo's implement/review rule.
