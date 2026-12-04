# Native Rust Agent-Provider Plugins (Gemini, Codex, Claude)

Date: 2026-12-05
Status: design and implementation in progress (`feat/rust-provider-plugins`)

## Problem

After spec `2026-10-15` ("Built-in provider plugins"), `cadre.claude`, `cadre.codex`, and
`cadre.gemini` appear in the Plugins Store as manifest-only packages whose drivers are still
compiled directly into `cadred` (`cadre-acp` + `cadre-adapter::codex_app_server` +
`cadre-adapter::claude_host`). That leaves ~20,000 lines of live vendor driver code—and
`agent-client-protocol`'s entire second async ecosystem (`smol`, `async-io`, `async-process`,
`blocking`, `schemars`)—inside the core `cadre` binary, prevents provider drivers from being
updated or installed independently as Rust plugins, and blocks third-party native Rust
providers.

## Decision

Complete Stage 6 ("Driver execution") of `docs/superpowers/specs/2026-10-13-plugin-composition-and-agent-providers.md`
for the three first-party providers (`cadre.gemini`, `cadre.codex`, `cadre.claude`) and open
the native Rust provider plugin mechanism for packaged plugins:

1. **Out-of-process Rust plugin executables, never dynamic libraries.**
   Each provider plugin ships a standalone native Rust executable under `bin/<name>` (`.exe`
   appended on Windows at resolution time so `manifest.json` stays byte-identical across
   platforms for registry `sameManifest` checks). `cadred` supervises the worker via
   `cadre-provider-host` over length-prefixed JSON-RPC 2.0 on private stdio
   (`cadre-provider-ipc`), preserving process isolation, SHA-256 executable pinning, and
   no-replay crash semantics.

2. **Manifest schema (`packages/protocol`).**
   Extend `ProviderDriver` with two optional additive fields:
   - `runtime`: `"daemon" | "native"` (absent defaults to `"daemon"` for backwards
     compatibility with legacy manifests and mirror/PTY drivers).
   - `entry`: `^bin/[A-Za-z0-9._-]+$` (required when `runtime === "native"`).

   `cadre.claude`, `cadre.codex`, and `cadre.gemini` declare their active `session` drivers
   (`claude`, `codex-app-server`, `gemini-acp`) as `runtime: "native"` with entries
   `bin/cadre-provider-claude`, `bin/cadre-provider-codex`, and `bin/cadre-provider-gemini`.
   `validatePluginManifest`, `cadred::plugins::packages`, `cadred::plugins::install`, and
   `services/api/internal/registry/publish.go` enforce the same rules and allow packaged native
   provider plugins to load, install, and shadow bundled copies.

3. **Full-parity `cadre-provider-ipc` v1 (additive) + `cadre-provider-host`.**
   Extend `PROTOCOL_VERSION = 1` additively so existing v1 workers (such as
   `cadre-echo-worker`) remain valid while Gemini, Codex, and Claude keep 100% feature parity:
   - `StartParams`: `bypassApprovals`, `isolatedProviderAccount`, `daemonToolServer`,
     `skillsDir`, `autoAllowedTools`, `replacesVendorComputerUse`, `cols`, `rows`,
     `configuredExecutables`, `nodeExecutable`.
   - `WorkerCapabilities`: optional capabilities for `sendPngs`, `setApprovalsBypassed`,
     `setEffort`, `steer`, `unsteer`, `compact`, `readQuota`, `refreshMcp`, `stopSubagent`,
     `stopAllSubagents`, `backgroundSubagent`, `waitForExit`, `interactiveApprovals`,
     `sessionMode`.
   - Session RPCs for each optional capability, with `session/waitForExit` dispatched
     concurrently so it never blocks `session/stop` or `session/respondPermission`.
   - Worker-to-host notifications: `session/state` (dynamic `vendorSessionId`, `resumeHandle`,
     per-request `sessionScopedRequestIds` for ACP), `session/commands` (dynamic slash
     commands), and `session/models` (live model harvest updates).
   - Out-of-session adapter operations: `provider/probe` and `provider/refreshModels` RPCs,
     plus a synchronous `--probe-json` CLI fast-path so `AgentAdapter::probe()` and
     `AgentAdapter::executable()` never block a Tokio runtime.
   - Resume compatibility: structured `<format>:<token>` handles matching `resumeFormats`
     invoke `session/resume`; raw vendor session UUIDs in `args.resume` pass through
     `session/start` natively.

4. **Move the three live drivers out of core into standalone Rust provider crates.**
   - `crates/cadre-provider-worker`: shared `AdapterDriver` bridge adapting any
     `AgentAdapter` to `cadre_provider_ipc::sdk::Driver` + `--probe-json`.
   - `crates/cadre-acp` (`[[bin]] name = "cadre-provider-gemini"`): **removed from
     `cadred/Cargo.toml`**, dropping `agent-client-protocol` and the `smol`/`async-io` tree
     from the core `cadre` binary.
   - `crates/cadre-provider-codex` (`[[bin]] name = "cadre-provider-codex"`): owns
     `codex_app_server/` (~9.3k LOC) moved out of `cadre-adapter`.
   - `crates/cadre-provider-claude` (`[[bin]] name = "cadre-provider-claude"`): owns
     `claude_host/` (~4.4k LOC) and Claude live SDK wire/ambient-MCP/subagent/usage modules
     moved out of `cadre-adapter`.

   Read-only transcript tailing, history/search/rewind/branch, executable/version helpers, and
   the PTY shell utility remain in `cadre-adapter` for core daemon features that operate
   without a live session.

5. **Plugin resolution order and security boundary.**
   For each built-in provider (`cadre.claude`, `cadre.codex`, `cadre.gemini`), `cadred`
   resolves the native worker binary in precedence order:
   1. Installed plugin package (`<state_dir>/plugins/<id>/<version>/bin/<name>[.exe]`),
   2. Bundled plugin package (`<plugin_root>/<id>/bin/<name>[.exe]`),
   3. Sibling binary beside the running `cadre` executable (`<exe_dir>/<name>[.exe]`, for dev
      checkouts and standalone CLI installs).

   If no binary is present, `probe()` and `start()` fail honestly with an `Unavailable`
   sentence naming the missing provider plugin binary. Only the first-party provider plugins
   (`cadre.claude`, `cadre.codex`, `cadre.gemini`) receive their own vendor's stored
   credentials, plugin tools, and computer-use server; third-party native workers remain
   isolated from borrowed vendor credentials.

6. **Packaging and CI.**
   `packages/client/scripts/pack-sidecar.mjs` builds the three provider binaries alongside
   `cadre-cli` and stages `src-tauri/plugin-bundles/cadre.{claude,codex,gemini}/` (`manifest.json`
   + `bin/cadre-provider-<vendor>[.exe]`). `rust-daemon.ts` and CI build the provider binaries
   beside `cadre` so every test suite drives the real native provider plugins.
