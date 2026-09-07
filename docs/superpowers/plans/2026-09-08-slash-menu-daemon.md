# Slash menu, PR1 — protocol + daemon Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A composer is told a Claude session's vendor commands as soon as the handshake lands, a
session with no live agent is told them from disk, and a draft with no session can ask for them.

**Architecture:** Spec: `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §2, §3.
Three seams. (1) The claude adapter's detached harvest task emits one `status` event after it fills
`VendorCommands`, so the daemon's existing `commands_pending` poll fires. (2) A pure disk harvest in
`cadre-daemon-support` (the daemon may not depend on `cadre-adapter`) is cached per `(vendor, cwd)`
by the manager and used as the vendor half of `session.commands` whenever the live list is empty.
(3) A new `commands.list` request answers a draft with the same merge.

**Tech Stack:** Zod (`packages/protocol`) → JSON Schema → `cargo run -p cadre-protocol --bin generate`;
Rust (`cadre-adapter`, `cadre-daemon-support`, `cadre-daemon`, `cadred`); vitest for the one client
label. Rust tests: `cd crates && cargo test -p <crate>`. Set `CADRE_LIVE_RELAY=skip` only for a
`--workspace` run.

---

## File structure

| file | responsibility |
|---|---|
| `packages/protocol/src/commands.ts` | `CommandsList` request |
| `packages/protocol/src/events.ts` | `CommandsListResult` reply |
| `packages/protocol/schema/generated/*`, `crates/cadre-protocol/src/generated.rs` | regenerated, never edited |
| `crates/cadre-adapter/src/claude/adapter.rs` | `harvest_handshake()` extracted from `start()`; emits `vendor_commands` |
| `crates/cadre-daemon-support/src/claude_commands.rs` | **new** — built-in table + disk walk + frontmatter; pure |
| `crates/cadre-daemon/src/adapter.rs` | `AgentAdapter::can_set_model()` default |
| `crates/cadred/src/adapters.rs`, `crates/cadre-daemon/src/testing.rs` | implement it |
| `crates/cadre-daemon/src/disk_commands.rs` | **new** — `DiskCommandCache` (TTL, `spawn_blocking`) |
| `crates/cadre-daemon/src/manager.rs` | `Deps.vendor_home`, cache field, `commands.list` arm |
| `crates/cadre-daemon/src/state.rs` | `session_commands(id, fallback)` |
| `crates/cadre-daemon/src/ops.rs` | attach computes the fallback |
| `crates/cadre-daemon/tests/commands.rs` | wire tests for §2, §3.3, §3.4 |
| `packages/client/src/components/transcript/levels.ts` + en/zh catalogs | label the new phase |

---

### Task 1: Protocol — `commands.list` / `commands.list.result`

**Files:**
- Modify: `packages/protocol/src/commands.ts` (after `MachineModelsReadCmd`, ~line 600; union ~line 898)
- Modify: `packages/protocol/src/events.ts` (after `SessionCommands`, ~line 1430; union ~line 1943)
- Test: `packages/protocol/src/events.test.ts` (or the file beside `SessionCommands`'s existing tests — `grep -n "session.commands" packages/protocol/src/*.test.ts`)

- [ ] **Step 1: Write the failing tests**

Append to the test file that already covers `session.commands`:

```ts
describe("commands.list", () => {
  it("round-trips a request keyed by machine, vendor and cwd", () => {
    const parsed = decodeClientCommand({
      type: "commands.list", machineId: "local", vendor: "claude", cwd: "C:\\repo", requestId: "r-1",
    });
    expect(parsed.success).toBe(true);
  });
  it("refuses a request with no cwd", () => {
    const parsed = decodeClientCommand({ type: "commands.list", machineId: "local", vendor: "claude", requestId: "r-1" });
    expect(parsed.success).toBe(false);
  });
  it("carries the merged list back with the request id", () => {
    const parsed = decodeDaemonEvent({
      type: "commands.list.result", requestId: "r-1", vendor: "claude", cwd: "C:\\repo",
      commands: [{ name: "goal", source: "cadre" }, { name: "compact", source: "vendor", description: "x" }],
    });
    expect(parsed.success && parsed.data.type === "commands.list.result" && parsed.data.commands.length).toBe(2);
  });
});
```

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter @cadre/protocol exec vitest run src/events.test.ts`
Expected: 3 failures — `commands.list` is not in either union.

- [ ] **Step 3: Add the schemas**

`commands.ts`, after `MachineModelsRefreshCmd`:

```ts
/**
 * What a composer with **no session yet** may offer under `/`.
 *
 * A draft is written before `session.spawn`, so there is no `session.commands` to attach to. The
 * daemon answers with exactly the merge a session of this vendor in this directory would be
 * advertised: CADRE's own commands (with `/model` refused where the adapter cannot switch in place)
 * ahead of the vendor's, read from disk because no agent is running to be asked.
 *
 * `machineId` is required for the reason {@link MachineModelsReadCmd}'s is: a sessionless command
 * routes by it under fan-out. `cwd` is the draft's chosen folder — project commands live there.
 */
export const CommandsList = z.object({
  type: z.literal("commands.list"),
  machineId: z.string().min(1),
  vendor: Vendor,
  cwd: z.string().min(1),
  requestId: RequestId,
});
export type CommandsListMsg = z.infer<typeof CommandsList>;
```

Add `CommandsList,` to the `ClientCommand` union beside `MachineModelsReadCmd` with the comment
`// Additive: a daemon that predates it answers nothing, and the draft offers CADRE's six.`

`events.ts`, after `SessionCommands`:

```ts
/** The answer to {@link CommandsList}: replied to the asker, never broadcast. */
export const CommandsListResult = z.object({
  type: z.literal("commands.list.result"),
  requestId: RequestId,
  vendor: Vendor,
  cwd: z.string().min(1),
  commands: z.array(SlashCommand),
});
export type CommandsListResultMsg = z.infer<typeof CommandsListResult>;
```

Add `CommandsListResult,` to the `DaemonEvent` union directly under `SessionCommands`. Export both
from `src/index.ts` wherever `SessionCommands` is exported.

- [ ] **Step 4: Run the protocol tests, regenerate, build**

```sh
pnpm --filter @cadre/protocol exec vitest run
pnpm --filter @cadre/protocol generate
cd crates && cargo run -p cadre-protocol --bin generate && cargo test -p cadre-protocol && cd ..
pnpm --filter @cadre/protocol build
pnpm --filter @cadre/protocol test
```
Expected: all green; `git status` shows `schema/generated/*.json` and `crates/cadre-protocol/src/generated.rs` modified, with `CommandsList` and `CommandsListResult` structs and `ClientCommand::CommandsList` / `DaemonEvent::CommandsListResult` arms.

- [ ] **Step 5: Commit**

```sh
git add packages/protocol crates/cadre-protocol/src/generated.rs
git commit -m "feat(protocol): commands.list, for a composer with no session to attach to"
```

---

### Task 2: Adapter — the handshake announces its commands

**Files:**
- Modify: `crates/cadre-adapter/src/claude/adapter.rs:324-385` (the detached task), tests module at the end
- Modify: `crates/cadre-adapter/src/commands.rs` (nothing; read only)

- [ ] **Step 1: Write the failing test**

In the `tests` module of `adapter.rs`:

```rust
    /// **The daemon only re-reads the list on an agent event**, and a fresh session says nothing
    /// between its spawn and the reader's first turn — so the handshake landing has to *be* an
    /// event, or the menu offers CADRE's commands alone until somebody types. Measured on `main`:
    /// an attach at `created` got 6 rows and never heard the 36 the handshake carried.
    #[tokio::test]
    async fn the_handshake_landing_is_announced_as_a_status_event() {
        let (sink, mut events) = queue::channel();
        let commands = Arc::new(crate::commands::VendorCommands::new());
        let catalog = Arc::new(crate::models::ModelCatalog::with_stamp(|_| None));
        let response = json!({ "commands": [
            { "name": "compact", "description": "Free up context", "argumentHint": "" },
            { "name": "context", "description": "Show usage" },
        ]});
        harvest_handshake(
            async move { Some(response) },
            &sink,
            &commands,
            &catalog,
            std::path::Path::new("/usr/bin/claude"),
            None,
        ).await;

        assert_eq!(commands.get().len(), 2, "the list was not filled");
        let event = events.try_recv().expect("one status event");
        assert_eq!(event.kind, EventKind::Status);
        assert_eq!(event.data["phase"], "vendor_commands");
        assert_eq!(event.data["count"], 2);
        assert!(events.try_recv().is_none(), "exactly one event, not one per command");
    }

    /// A handshake that never answers files its outcome and says nothing to the transcript: there
    /// is no list to announce, and a `vendor_commands` row with `count: 0` would read as a list.
    #[tokio::test]
    async fn a_missed_handshake_announces_nothing() {
        let (sink, mut events) = queue::channel();
        let commands = Arc::new(crate::commands::VendorCommands::new());
        let catalog = Arc::new(crate::models::ModelCatalog::with_stamp(|_| None));
        harvest_handshake(async { None }, &sink, &commands, &catalog, std::path::Path::new("/usr/bin/claude"), None).await;
        assert_eq!(commands.revision(), 0);
        assert!(events.try_recv().is_none());
    }
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd crates && cargo test -p cadre-adapter the_handshake_landing`
Expected: compile error — `harvest_handshake` does not exist.

- [ ] **Step 3: Extract the task body into `harvest_handshake`**

Above `impl AgentAdapter for ClaudeAdapter` (near line 300), add:

```rust
/// What the detached handshake task does once `initialize` answers, or does not.
///
/// A free function over a future rather than over a `Session`, so the one behaviour that matters
/// — **the list is filled, then the transcript is told** — is reachable from a test without a
/// child process. `handshake` is `Session::initialize_result_within(MODEL_HARVEST_TIMEOUT)` in
/// production.
///
/// The status event is the fix for a measured defect: `State::on_agent_event` is the only place
/// the daemon polls `commands_pending`, and a freshly spawned claude emits nothing between its
/// `vendor_version` status and the reader's first turn. The handshake used to land in that
/// silence, so a client attached at `created` was advertised CADRE's commands alone and never
/// told otherwise. Riding the numbered stream is deliberate: it is the mechanism the daemon
/// already trusts, and `spawned` / `vendor_version` set the precedent for a phase that describes
/// the machinery rather than the conversation. The client files it at `debug`.
async fn harvest_handshake(
    handshake: impl std::future::Future<Output = Option<Value>>,
    sink: &EventSink<NormalizedEvent>,
    commands: &crate::commands::VendorCommands,
    catalog: &crate::models::ModelCatalog,
    executable: &std::path::Path,
    stamp: Option<crate::models::BinaryStamp>,
) {
    match handshake.await {
        Some(response) => {
            /*
              The commands ride the same response, so they cost this task nothing extra — and
              taking them here rather than on demand is what lets the daemon poll for changes
              with an atomic load.

              Filled **before** the model list is recorded, so a client woken by the model
              advertisement cannot find the commands still missing. They are independent facts
              from one document; the order only decides which incomplete moment is reachable,
              and this is the one nobody can observe.
            */
            let list = crate::commands::claude_commands_from_initialize(&response);
            let count = list.len();
            commands.set(list);
            catalog.record(
                Vendor::Claude,
                executable,
                stamp,
                crate::models::claude_models_from_initialize(&response),
            );
            // After `set`, so the daemon's poll that this event triggers reads the new revision.
            sink.emit(EventKind::Status, json!({ "phase": "vendor_commands", "count": count }));
        }
        None => catalog.record_outcome(
            Vendor::Claude,
            cadre_protocol::generated::ModelHarvestOutcome::TimedOut,
            Some(format!(
                "claude did not answer control_request/initialize within {}s",
                MODEL_HARVEST_TIMEOUT.as_secs()
            )),
        ),
    }
}
```

Check the exact types: `stamp`'s type is whatever `catalog.stamp_of(&executable)` returns (read
`crate::models::ModelCatalog::stamp_of`); `executable` may be a `PathBuf` or `String` in the
existing code — match `catalog.record`'s signature and adjust the parameter type to what it takes
(pass `&executable` as today). Keep the existing `// **The `None` arm is the fix.**` comment by
moving it onto the `None` arm.

Replace the body of the `tokio::spawn(async move { match session.initialize_result_within(...) ... })`
block in `start()` with:

```rust
            let sink = sink.clone();
            tokio::spawn(async move {
                harvest_handshake(
                    session.initialize_result_within(MODEL_HARVEST_TIMEOUT),
                    &sink,
                    &commands,
                    &catalog,
                    &executable,
                    stamp,
                )
                .await;
            });
```

(`sink` is the `EventSink` already in scope in `start()` — the one `sink.emit(EventKind::Status, …)`
uses a few lines above for `mcp_config_skipped`.)

- [ ] **Step 4: Run the adapter tests**

Run: `cd crates && cargo test -p cadre-adapter`
Expected: all pass, including the two new ones.

- [ ] **Step 5: Commit**

```sh
git add crates/cadre-adapter/src/claude/adapter.rs
git commit -m "fix(adapter): announce claude's command list when the handshake lands

The daemon re-reads a session's vendor commands only inside
on_agent_event, and a fresh claude says nothing between its
vendor_version status and the first turn. The handshake used to land
in that silence, so a composer attached at created was offered
CADRE's six commands and never the vendor's. One status event on the
stream the daemon already polls closes it."
```

---

### Task 3: Client — label the new phase

**Files:**
- Modify: `packages/client/src/components/transcript/levels.ts:129-142` (DEBUG_PHASES) and `:305-324` (PHASE_LABELS)
- Modify: `packages/client/src/i18n/catalogs/en/session.ts` (~line 1182, beside `vendorVersion`) and `packages/client/src/i18n/catalogs/zh-CN/session.ts` (~line 529)
- Test: `packages/client/src/components/transcript/levels.test.ts`

- [ ] **Step 1: Write the failing test**

Find the existing `vendor_version` case in `levels.test.ts` and add beside it:

```ts
  it("files the handshake's command announcement as machinery, with a label", () => {
    expect(levelOf({ kind: "status", data: { phase: "vendor_commands", count: 36 } })).toBe("debug");
    expect(phaseLabelKey("vendor_commands")).toBe("session.transcript.log.vendorCommands");
  });
```

(Use whatever the file's helper for computing a level is called — read the neighbouring
`vendor_version` test and mirror it exactly.)

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter @cadre/client exec vitest run src/components/transcript/levels.test.ts`
Expected: FAIL — level is the unlisted fallback, label undefined.

- [ ] **Step 3: Implement**

`levels.ts`: add `"vendor_commands",` to `DEBUG_PHASES` after `"mode",` with the comment
`// The claude handshake's command list landing: an event only so the daemon re-advertises.`
Add `vendor_commands: "session.transcript.log.vendorCommands",` to `PHASE_LABELS` after
`vendor_version`.

`en/session.ts`: `vendorCommands: "Vendor commands learned",` beside `vendorVersion`.
`zh-CN/session.ts`: `vendorCommands: "已获取厂商命令",`.

- [ ] **Step 4: Run the client unit suites that touch i18n and levels**

Run: `CADRE_TEST_BINARY=<a fresh cadre.exe> pnpm --filter @cadre/client exec vitest run src/components/transcript/levels.test.ts src/i18n`
Expected: PASS (the i18n catalogue test requires every English leaf to have a Chinese counterpart — both were added).

- [ ] **Step 5: Commit**

```sh
git add packages/client/src/components/transcript/levels.ts packages/client/src/i18n/catalogs
git commit -m "feat(desktop): label the vendor_commands status phase"
```

---

### Task 4: `cadre-daemon-support` — the Claude disk harvest

**Files:**
- Create: `crates/cadre-daemon-support/src/claude_commands.rs`
- Modify: `crates/cadre-daemon-support/src/lib.rs` (add `pub mod claude_commands;`)
- Check: `tempfile` is in `[dev-dependencies]` of `cadre-daemon-support/Cargo.toml`; add `tempfile = "3"` if not.

- [ ] **Step 1: Write the failing tests**

At the bottom of the new file:

```rust
#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn write(path: &Path, body: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, body).unwrap();
    }

    fn names(list: &[SlashCommand]) -> Vec<&str> {
        list.iter().map(|c| c.name.as_str()).collect()
    }

    fn find<'a>(list: &'a [SlashCommand], name: &str) -> &'a SlashCommand {
        list.iter().find(|c| c.name == name).unwrap_or_else(|| panic!("{name} missing"))
    }

    /// A home with nothing of the reader's in it still offers the CLI's own commands — that table
    /// is the one source that is never on disk.
    #[test]
    fn an_empty_home_offers_the_built_ins() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"compact"));
        assert!(names(&list).contains(&"context"));
        assert!(!names(&list).contains(&"__remote-workflow"), "an internal entry was offered");
        for command in &list {
            assert_eq!(command.source, SlashCommandSource::Vendor);
        }
    }

    #[test]
    fn user_and_project_commands_are_named_by_file_and_directory() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(&home.path().join(".claude/commands/ship.md"), "---\ndescription: Ship it\nargument-hint: <version>\n---\nbody");
        write(&home.path().join(".claude/commands/git/sync.md"), "---\ndescription: \"Sync branches\"\n---\n");
        write(&cwd.path().join(".claude/commands/deploy.md"), "no frontmatter at all");
        let list = harvest(home.path(), cwd.path());
        assert_eq!(find(&list, "ship").description.as_deref(), Some("Ship it"));
        assert_eq!(find(&list, "ship").argument_hint.as_deref(), Some("<version>"));
        assert_eq!(find(&list, "git:sync").description.as_deref(), Some("Sync branches"));
        assert_eq!(find(&list, "deploy").description, None);
    }

    #[test]
    fn skills_use_their_frontmatter_name_and_skip_the_ones_a_person_cannot_invoke() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(&home.path().join(".claude/skills/brainstorm/SKILL.md"), "---\nname: brainstorming\ndescription: Think first\n---\n");
        write(&cwd.path().join(".claude/skills/hidden/SKILL.md"), "---\ndescription: model only\nuser-invocable: false\n---\n");
        write(&cwd.path().join(".claude/skills/unnamed/SKILL.md"), "---\ndescription: falls back to the directory\n---\n");
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"brainstorming"));
        assert!(names(&list).contains(&"unnamed"));
        assert!(!names(&list).contains(&"hidden"));
    }

    /// Only an **enabled** plugin's commands and skills are offered, namespaced by plugin name.
    #[test]
    fn enabled_plugins_are_offered_under_their_name_and_disabled_ones_are_not() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        let on = home.path().join(".claude/plugins/cache/market/onplug/1.0.0");
        let off = home.path().join(".claude/plugins/cache/market/offplug/1.0.0");
        write(&on.join("commands/review.md"), "---\ndescription: Review\n---\n");
        write(&on.join("skills/plan/SKILL.md"), "---\nname: plan\ndescription: Plan\n---\n");
        write(&off.join("commands/nope.md"), "---\ndescription: never\n---\n");
        write(
            &home.path().join(".claude/plugins/installed_plugins.json"),
            &serde_json::json!({ "version": 2, "plugins": {
                "onplug@market": [{ "scope": "user", "installPath": on.to_string_lossy() }],
                "offplug@market": [{ "scope": "user", "installPath": off.to_string_lossy() }],
            }}).to_string(),
        );
        write(
            &home.path().join(".claude/settings.json"),
            r#"{ "enabledPlugins": { "onplug@market": true, "offplug@market": false } }"#,
        );
        let list = harvest(home.path(), cwd.path());
        assert!(names(&list).contains(&"onplug:review"));
        assert!(names(&list).contains(&"onplug:plan"));
        assert!(!names(&list).iter().any(|n| n.starts_with("offplug:")));
    }

    /// The vendor's own list is authoritative on names, so a disk entry that repeats a built-in
    /// name appears once — the built-in's prose wins, because the CLI would run the built-in.
    #[test]
    fn a_disk_entry_never_duplicates_a_built_in() {
        let home = tempfile::tempdir().unwrap();
        let cwd = tempfile::tempdir().unwrap();
        write(&home.path().join(".claude/commands/compact.md"), "---\ndescription: mine\n---\n");
        let list = harvest(home.path(), cwd.path());
        assert_eq!(list.iter().filter(|c| c.name == "compact").count(), 1);
        assert_ne!(find(&list, "compact").description.as_deref(), Some("mine"));
    }

    #[test]
    fn frontmatter_reads_only_the_leading_block() {
        let fm = frontmatter("---\ndescription: a\n---\nbody\n---\ndescription: b\n---\n");
        assert_eq!(fm.get("description").map(String::as_str), Some("a"));
        assert!(frontmatter("no block").is_empty());
        assert_eq!(frontmatter("---\r\nname: crlf\r\n---\r\n").get("name").map(String::as_str), Some("crlf"));
    }
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd crates && cargo test -p cadre-daemon-support claude_commands`
Expected: compile error — module missing.

- [ ] **Step 3: Implement the module**

`crates/cadre-daemon-support/src/claude_commands.rs`:

```rust
//! What Claude Code's `/` menu would offer in a directory, read from disk.
//!
//! See `docs/superpowers/specs/2026-09-08-slash-menu-everywhere-design.md` §3. The **live**
//! answer is the `initialize` handshake a running `claude` gives; this is what a session with no
//! process (a mirror, a draft, a spawn whose handshake has not landed) is told instead. It is an
//! approximation and says so: the 2.1.251 handshake from a temp directory listed built-ins and
//! bundled skills only, so a row here may be one the CLI treats as text. That costs a message the
//! agent reads as prose — the same as typing it by hand — and the handshake replaces the list the
//! moment it arrives.
//!
//! `~/.claude` is **read, never written**, per CADRE's provider rule. Every path is injected, as
//! `home.rs` requires, so the tests use a temp directory.
//!
//! Lives here rather than in `cadre-adapter` because the daemon does not depend on that crate
//! (`cadred` bridges the two), and the daemon is the one that answers `session.commands`.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};

use cadre_protocol::generated::{SlashCommand, SlashCommandSource};

/// The CLI's own commands, which are not on disk. `(name, argumentHint, description)`, captured
/// from a live `claude 2.1.251` `initialize` answer on 2026-09-07 and trimmed to one sentence.
/// Internal entries the CLI lists but nobody types (`__remote-workflow`, `workflow-launch-exec`)
/// are left out.
const BUILT_INS: &[(&str, &str, &str)] = &[
    ("deep-research", "", "Deep research harness — fan-out web searches, fetch sources, adversarially verify claims, synthesize a cited report."),
    ("dataviz", "", "Use this skill whenever you are about to create ANY chart, graph, plot, dashboard, or data visualization, in ANY output medium — an HTML…"),
    ("update-config", "", "Use this skill to configure the Claude Code harness via settings.json."),
    ("verify", "", "Verify that a code change actually does what it's supposed to by exercising it end-to-end and observing behavior — drive the affected flo…"),
    ("debug", "[issue description]", "Enable debug logging for this session and help diagnose issues"),
    ("code-review", "[low|medium|high|xhigh|max] [--fix] [--comment] [<pr#>|<branch>|<path>]", "Review the current diff, or a PR number/branch/path target, for correctness bugs and reuse/simplification/efficiency cleanups at the give…"),
    ("simplify", "[<target>]", "Review the changed code for reuse, simplification, efficiency, and altitude cleanups, then apply the fixes."),
    ("batch", "<instruction>", "Research and plan a large-scale change, then execute it in parallel across 5–30 isolated worktree agents that each open a PR."),
    ("fewer-permission-prompts", "", "Scan your transcripts for common read-only Bash and MCP tool calls, then add a prioritized allowlist to project .claude/settings.json to…"),
    ("doctor", "", "Health-check the user's Claude Code setup and fix issues: diagnose installation health — what the `claude doctor` terminal diagnostics co…"),
    ("claude-api", "", "Reference for the Claude API / Anthropic SDK — model ids, pricing, params, streaming, tool use, MCP, agents, caching, token counting, mod…"),
    ("workflow-authoring", "", "Reference for writing a Workflow tool script (script API and gotchas, resume, quality patterns, worked examples)."),
    ("run", "", "Launch and drive this project's app to see a change working."),
    ("run-skill-generator", "", "Author or improve the run-<unit> skill - a per-project skill that tells agents how to build, launch, and drive this project's app."),
    ("agents", "", "(removed) Ask Claude to create/manage subagents, or edit .claude/agents/"),
    ("auto-mode-setup", "[--request-id <uuid>] (--wizard posture=… scope=… depth=… --propose | --expect-sha256 <64-hex> --apply-file <path>)", "Teach auto mode about your environment, plus optional rule tweaks"),
    ("autocompact", "[auto|<tokens>]", "Configure the auto-compact window size"),
    ("clear", "[name]", "Start a new session with empty context; previous session stays on disk (resumable with /resume)"),
    ("color", "[red|blue|green|yellow|purple|orange|pink|cyan|default]", "Set the prompt bar color for this session"),
    ("compact", "<optional custom summarization instructions>", "Free up context by summarizing the conversation so far"),
    ("config", "key=value", "Set a setting by key"),
    ("context", "", "Show current context usage"),
    ("effort", "<low|medium|high|xhigh|max|ultracode|auto>", "Set effort level for model usage"),
    ("fast", "[on|off]", "Toggle fast mode (Opus 5)"),
    ("heapdump", "", "Dump the JS heap to ~/Desktop"),
    ("init", "", "Initialize a new CLAUDE.md file with codebase documentation"),
    ("reload-skills", "", "Pick up skills added or changed on disk during this session"),
    ("rename", "[name]", "Rename the current conversation"),
    ("security-review", "", "Complete a security review of the pending changes on the current branch"),
    ("usage", "", "Show session cost, plan usage, and what's contributing to your limits"),
    ("insights", "", "Generate a report analyzing your Claude Code sessions"),
    ("recap", "", "Generate a one-line session recap now"),
    ("list-agents", "", "List subagents, teammates, and other Claude sessions you can message"),
    ("team-onboarding", "", "Help teammates ramp on Claude Code with a guide from your usage"),
];

/// Everything Claude would offer under `/` in `cwd` for the user whose home is `home`.
///
/// Built-ins first, then user commands, project commands, user skills, project skills, and each
/// enabled plugin's commands and skills. A later source never duplicates an earlier name — the CLI
/// resolves a name once, and the built-in is the one it would run.
#[must_use]
pub fn harvest(home: &Path, cwd: &Path) -> Vec<SlashCommand> {
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    let mut push = |command: SlashCommand| {
        if seen.insert(command.name.clone()) {
            out.push(command);
        }
    };
    for (name, hint, description) in BUILT_INS {
        push(vendor(name, non_empty(hint), non_empty(description)));
    }
    let claude_home = home.join(".claude");
    let claude_cwd = cwd.join(".claude");
    for command in commands_in(&claude_home.join("commands"), None) {
        push(command);
    }
    for command in commands_in(&claude_cwd.join("commands"), None) {
        push(command);
    }
    for skill in skills_in(&claude_home.join("skills"), None) {
        push(skill);
    }
    for skill in skills_in(&claude_cwd.join("skills"), None) {
        push(skill);
    }
    for (plugin, install) in enabled_plugins(&claude_home) {
        for command in commands_in(&install.join("commands"), Some(&plugin)) {
            push(command);
        }
        for skill in skills_in(&install.join("skills"), Some(&plugin)) {
            push(skill);
        }
    }
    out
}

fn vendor(name: &str, argument_hint: Option<String>, description: Option<String>) -> SlashCommand {
    SlashCommand {
        name: name.to_string(),
        source: SlashCommandSource::Vendor,
        description,
        argument_hint,
        refusal: None,
    }
}

fn non_empty(value: &str) -> Option<String> {
    let trimmed = value.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

/// `*.md` under `dir`, recursively; a file in a subdirectory is `sub:name`, and a plugin prefixes
/// its own name — `plugin:sub:name` is how the CLI spells it too.
fn commands_in(dir: &Path, plugin: Option<&str>) -> Vec<SlashCommand> {
    let mut out = Vec::new();
    let mut files = Vec::new();
    walk_md(dir, &mut files);
    for file in files {
        let Ok(relative) = file.strip_prefix(dir) else { continue };
        let mut parts: Vec<String> = relative
            .with_extension("")
            .components()
            .map(|c| c.as_os_str().to_string_lossy().into_owned())
            .collect();
        if let Some(plugin) = plugin {
            parts.insert(0, plugin.to_string());
        }
        let name = parts.join(":");
        let fm = frontmatter(&fs::read_to_string(&file).unwrap_or_default());
        out.push(vendor(
            &name,
            fm.get("argument-hint").cloned(),
            fm.get("description").cloned(),
        ));
    }
    out
}

/// `<dir>/<skill>/SKILL.md`, named by frontmatter `name` and falling back to the directory; a
/// skill marked `user-invocable: false` is the model's alone and is not a slash command.
fn skills_in(dir: &Path, plugin: Option<&str>) -> Vec<SlashCommand> {
    let Ok(entries) = fs::read_dir(dir) else { return Vec::new() };
    let mut dirs: Vec<PathBuf> = entries.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
    dirs.sort();
    let mut out = Vec::new();
    for skill_dir in dirs {
        let Ok(body) = fs::read_to_string(skill_dir.join("SKILL.md")) else { continue };
        let fm = frontmatter(&body);
        if fm.get("user-invocable").map(String::as_str) == Some("false") {
            continue;
        }
        let base = fm
            .get("name")
            .cloned()
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| skill_dir.file_name().unwrap_or_default().to_string_lossy().into_owned());
        let name = match plugin {
            Some(plugin) => format!("{plugin}:{base}"),
            None => base,
        };
        out.push(vendor(&name, fm.get("argument-hint").cloned(), fm.get("description").cloned()));
    }
    out
}

fn walk_md(dir: &Path, out: &mut Vec<PathBuf>) {
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut paths: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        if path.is_dir() {
            walk_md(&path, out);
        } else if path.extension().is_some_and(|e| e == "md") {
            out.push(path);
        }
    }
}

/// `(plugin name, install path)` for every plugin `settings.json` enables.
///
/// `installed_plugins.json` (v2) keys plugins as `name@marketplace` with one record per scope,
/// each carrying `installPath`; `settings.json#enabledPlugins` maps the same key to a boolean.
/// The CLI names the plugin's commands by the part before `@`.
fn enabled_plugins(claude_home: &Path) -> Vec<(String, PathBuf)> {
    let installed: serde_json::Value = fs::read_to_string(claude_home.join("plugins/installed_plugins.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(serde_json::Value::Null);
    let settings: serde_json::Value = fs::read_to_string(claude_home.join("settings.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or(serde_json::Value::Null);
    let enabled = settings.get("enabledPlugins").and_then(|v| v.as_object());
    let Some(plugins) = installed.get("plugins").and_then(|v| v.as_object()) else { return Vec::new() };
    let mut out = Vec::new();
    for (key, records) in plugins {
        let on = enabled.and_then(|e| e.get(key)).and_then(|v| v.as_bool()).unwrap_or(false);
        if !on {
            continue;
        }
        let Some(install) = records
            .as_array()
            .and_then(|rs| rs.iter().find_map(|r| r.get("installPath").and_then(|v| v.as_str())))
        else {
            continue;
        };
        let name = key.split('@').next().unwrap_or(key).to_string();
        out.push((name, PathBuf::from(install)));
    }
    out
}

/// The leading `---` block as flat `key: value` pairs. Quotes stripped, CRLF tolerated, nothing
/// nested — the four keys read here are all scalars in every command and skill the CLI ships.
pub(crate) fn frontmatter(body: &str) -> BTreeMap<String, String> {
    let mut lines = body.lines().map(|l| l.trim_end_matches('\r'));
    let mut out = BTreeMap::new();
    if lines.next().map(str::trim) != Some("---") {
        return out;
    }
    for line in lines {
        if line.trim() == "---" {
            break;
        }
        let Some((key, value)) = line.split_once(':') else { continue };
        let value = value.trim().trim_matches('"').trim_matches('\'').to_string();
        out.insert(key.trim().to_string(), value);
    }
    out
}
```

Add `pub mod claude_commands;` to `lib.rs`.

- [ ] **Step 4: Run the tests**

Run: `cd crates && cargo test -p cadre-daemon-support claude_commands && cargo clippy -p cadre-daemon-support --all-targets`
Expected: 6 pass, clippy clean.

- [ ] **Step 5: Commit**

```sh
git add crates/cadre-daemon-support
git commit -m "feat(cadred): read claude's slash commands from disk

What a session with no live agent - a mirror, a draft, a spawn whose
handshake has not landed - is told its vendor offers. See the
2026-09-08 slash-menu spec §3."
```

---

### Task 5: `AgentAdapter::can_set_model` — the capability without a session

**Files:**
- Modify: `crates/cadre-daemon/src/adapter.rs` (trait `AgentAdapter`, ~line 400)
- Modify: `crates/cadred/src/adapters.rs` (`impl dm::AgentAdapter for BridgedAdapter`, ~line 201)
- Modify: `crates/cadre-daemon/src/testing.rs` (`impl AgentAdapter for FakeAdapter`, ~line 537)
- Test: `crates/cadred/src/adapters.rs` tests module (there is a test `only_the_claude_sdk_adapter_claims_in_place_model_change`)

- [ ] **Step 1: Write the failing test**

In `cadred/src/adapters.rs` tests, beside `only_the_claude_sdk_adapter_claims_in_place_model_change`:

```rust
    /// `commands.list` prices `/model` for a session that does not exist yet, so the adapter has
    /// to answer the question its sessions will — and it is the same registration-time boolean.
    #[test]
    fn the_adapter_answers_can_set_model_as_its_sessions_will() {
        let claude = BridgedAdapter::new(Arc::new(RecordingAdapter::default()), true);
        let other = BridgedAdapter::new(Arc::new(RecordingAdapter::default()), false);
        assert!(dm::AgentAdapter::can_set_model(&claude));
        assert!(!dm::AgentAdapter::can_set_model(&other));
    }
```

(If `RecordingAdapter` has no `Default`, construct it the way the neighbouring tests do.)

- [ ] **Step 2: Run to verify it fails**

Run: `cd crates && cargo test -p cadred the_adapter_answers_can_set_model`
Expected: compile error — no `can_set_model` on the adapter trait.

- [ ] **Step 3: Implement**

`cadre-daemon/src/adapter.rs`, in `trait AgentAdapter` after `fn models(...)`:

```rust
    /// Whether a session this adapter starts can change model in place — what every one of its
    /// sessions will answer for `AgentSession::can_set_model`.
    ///
    /// Asked of the *adapter* for the one caller that has no session: `commands.list`, which prices
    /// `/model` for a draft. It is the same registration-time boolean `cadred::adapters` fixes per
    /// driver, so the draft's menu and the session's menu cannot disagree about it. Defaults to
    /// the safe answer.
    fn can_set_model(&self) -> bool {
        false
    }
```

`cadred/src/adapters.rs`, in `impl dm::AgentAdapter for BridgedAdapter`:

```rust
    fn can_set_model(&self) -> bool {
        self.can_set_model
    }
```

`cadre-daemon/src/testing.rs`, in `impl AgentAdapter for FakeAdapter`, returning the option the
harness was built with (find the field the sessions read — `FakeAdapterOptions.can_set_model` is
copied into each `FakeSession`; store it on `FakeAdapter` too if it is not already):

```rust
    fn can_set_model(&self) -> bool {
        self.options.can_set_model
    }
```

- [ ] **Step 4: Run**

Run: `cd crates && cargo test -p cadred adapters && cargo test -p cadre-daemon --lib`
Expected: PASS.

- [ ] **Step 5: Commit**

```sh
git add crates/cadre-daemon/src/adapter.rs crates/cadred/src/adapters.rs crates/cadre-daemon/src/testing.rs
git commit -m "feat(cadred): let an adapter answer can_set_model before it has a session"
```

---

### Task 6: Daemon — the disk fallback in `session.commands`

**Files:**
- Create: `crates/cadre-daemon/src/disk_commands.rs`
- Modify: `crates/cadre-daemon/src/lib.rs` (`mod disk_commands;`)
- Modify: `crates/cadre-daemon/src/manager.rs` (`Deps.vendor_home: PathBuf`, `SessionManager.disk_commands: Arc<DiskCommandCache>`)
- Modify: `crates/cadre-daemon/src/state.rs:2077-2134` (`emit_session_commands`, `reply_session_commands`, `session_commands`)
- Modify: `crates/cadre-daemon/src/ops.rs:1014-1095` (`attach`)
- Modify: `crates/cadre-daemon/tests/common/mod.rs` (`HarnessOptions.vendor_home: Option<PathBuf>` → `deps.vendor_home`)
- Test: `crates/cadre-daemon/tests/commands.rs`

- [ ] **Step 1: Write the failing test**

Append to `tests/commands.rs`:

```rust
// ------------------------------------------------------- what disk says before the agent does

/// A home whose `.claude/commands` holds one command, and a project folder holding another.
fn seeded_home() -> (tempfile::TempDir, tempfile::TempDir) {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(home.path().join(".claude/commands")).unwrap();
    std::fs::write(home.path().join(".claude/commands/ship.md"), "---\ndescription: Ship it\n---\n").unwrap();
    std::fs::create_dir_all(cwd.path().join(".claude/commands")).unwrap();
    std::fs::write(cwd.path().join(".claude/commands/deploy.md"), "").unwrap();
    (home, cwd)
}

/// **A session whose agent has not spoken is told what disk says.** Before this, a mirror — which
/// has no agent to speak — offered CADRE's six for ever, and a fresh spawn offered them until the
/// handshake landed.
#[tokio::test]
async fn an_attach_before_the_agent_speaks_is_told_the_disk_list() {
    let (home, cwd) = seeded_home();
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.spawn_in(cwd.path(), &quiet_ctx("c-a", Some(ALICE))).await;
    h.out.clear();
    h.manager.handle(attach(), &ctx("c-a", Some(ALICE), &h.out)).await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(&names[..6], &["goal", "loop", "model", "diff", "review", "mcp"]);
    assert!(names.contains(&"compact".to_string()), "the built-ins were not offered");
    assert!(names.contains(&"ship".to_string()), "the user's command was not offered");
    assert!(names.contains(&"deploy".to_string()), "the project's command was not offered");
}

/// **The handshake wins.** Once the agent has advertised, disk is not consulted: the live list is
/// the truth about what this process accepts, and a disk row it did not name would be a lie.
#[tokio::test]
async fn the_agents_own_list_replaces_the_disk_list() {
    let (home, cwd) = seeded_home();
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.spawn_in(cwd.path(), &quiet_ctx("c-a", Some(ALICE))).await;
    h.adapter.advertise_commands(&["compact"]);
    tick(&h).await;
    h.out.clear();
    h.manager.handle(attach(), &ctx("c-a", Some(ALICE), &h.out)).await;
    let names: Vec<String> = latest(&h.out).into_iter().map(|(name, _)| name).collect();
    assert_eq!(names, vec!["goal", "loop", "model", "diff", "review", "mcp", "compact"]);
}
```

Add to `tests/common/mod.rs`:
- `pub vendor_home: Option<std::path::PathBuf>,` on `HarnessOptions` (default `None`);
- in `build`: `if let Some(home) = &options.vendor_home { deps.vendor_home = home.clone(); }`;
- a `spawn_in(&self, cwd: &Path, owner)` helper that clones `spawn_command()`, sets
  `spawn.cwd = Some(cwd.to_string_lossy().into_owned())`, handles it and settles.

- [ ] **Step 2: Run to verify they fail**

Run: `cd crates && cargo test -p cadre-daemon --test commands disk_list`
Expected: compile errors — `vendor_home`, `spawn_in` missing.

- [ ] **Step 3: The cache**

`crates/cadre-daemon/src/disk_commands.rs`:

```rust
//! The vendor half of `session.commands` when no agent has spoken: read from disk, briefly cached.
//!
//! See the 2026-09-08 slash-menu spec §3.3. The read walks every enabled plugin's directory, so it
//! is never done under the state lock and never more than once per `(vendor, cwd)` per `TTL`.
//! Only claude has anything on disk (`cadre_daemon_support::claude_commands`); the other vendors
//! answer empty, which the merge turns into CADRE's commands alone.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use cadre_protocol::generated::{SlashCommand, Vendor};

const TTL: Duration = Duration::from_secs(30);

pub struct DiskCommandCache {
    home: PathBuf,
    entries: Mutex<HashMap<(Vendor, String), (Instant, Vec<SlashCommand>)>>,
}

impl DiskCommandCache {
    #[must_use]
    pub fn new(home: PathBuf) -> Self {
        Self { home, entries: Mutex::new(HashMap::new()) }
    }

    /// What is cached right now, without reading anything. For the event path, which runs under
    /// the state lock and must not touch disk; an empty answer there costs nothing, because that
    /// path only runs when the live list has just changed.
    #[must_use]
    pub fn peek(&self, vendor: Vendor, cwd: &str) -> Vec<SlashCommand> {
        let entries = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        entries
            .get(&(vendor, cwd.to_string()))
            .filter(|(at, _)| at.elapsed() < TTL)
            .map(|(_, list)| list.clone())
            .unwrap_or_default()
    }

    /// The list, reading disk on a blocking thread when the cache is cold or stale.
    pub async fn get(&self, vendor: Vendor, cwd: &str) -> Vec<SlashCommand> {
        {
            let entries = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Some((at, list)) = entries.get(&(vendor, cwd.to_string())) {
                if at.elapsed() < TTL {
                    return list.clone();
                }
            }
        }
        let list = if vendor == Vendor::Claude {
            let home = self.home.clone();
            let dir = PathBuf::from(cwd);
            tokio::task::spawn_blocking(move || read_claude(&home, &dir)).await.unwrap_or_default()
        } else {
            Vec::new()
        };
        let mut entries = self.entries.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
        entries.insert((vendor, cwd.to_string()), (Instant::now(), list.clone()));
        list
    }
}

fn read_claude(home: &Path, cwd: &Path) -> Vec<SlashCommand> {
    cadre_daemon_support::claude_commands::harvest(home, cwd)
}
```

If `Vendor` does not derive `Hash`/`Eq`, key the map on `(String, String)` with
`vendor_name(vendor)` (already in `state.rs`) instead.

`manager.rs`: add `pub vendor_home: PathBuf,` to `Deps` with default
`cadre_daemon_support::home::home_dir()` in `Deps::new`; add
`pub(crate) disk_commands: Arc<DiskCommandCache>` to `SessionManager`, built in `SessionManager::new`
from `deps.vendor_home`. Add `mod disk_commands;` to `lib.rs` and `pub use disk_commands::DiskCommandCache;`
only if a test needs it (it does not).

- [ ] **Step 4: The fallback in `state.rs`**

Change the three functions at `state.rs:2077-2134`:

```rust
    pub fn emit_session_commands(&mut self, session_id: &str, fallback: &[SlashCommand]) {
        let Some((event, revision)) = self.session_commands(session_id, fallback) else { return };
        // (existing body unchanged)
    }

    pub fn reply_session_commands(&mut self, ctx: &ReplyContext, session_id: &str, fallback: &[SlashCommand]) {
        let Some((event, _revision)) = self.session_commands(session_id, fallback) else { return };
        self.reply(ctx, DaemonEvent::SessionCommands(event));
    }

    /// The advertisement, and the vendor revision it was built from.
    ///
    /// `fallback` is what disk says the vendor offers, and it is used **only while the live list
    /// is empty** — a mirror with no process, a spawn whose handshake has not landed. An agent
    /// that has spoken is the truth about what it accepts, even when what it said is "nothing".
    fn session_commands(&self, session_id: &str, fallback: &[SlashCommand]) -> Option<(SessionCommands, u64)> {
        let session = self.sessions.get(session_id)?;
        let (live, revision) = session.agent.vendor_commands_snapshot();
        let vendor = if revision == 0 && live.is_empty() { fallback.to_vec() } else { live };
        Some((SessionCommands { /* as today, with `vendor` */ }, revision))
    }
```

Import `SlashCommand` into `state.rs`. Update the two existing callers of `emit_session_commands`
(`state.rs:1707` and `rebind.rs:807`): both run under the state lock and have no async context, so
pass `&[]` at `state.rs:1707` — the event path only runs when the revision moved, so the live list
is what matters there — and in `rebind.rs` pass the manager's `disk_commands.peek(vendor, &cwd)`
computed **before** entering `with_state` (rebind has the summary's vendor and cwd in scope; if it
does not, read them from `state.summaries` inside and pass `&[]`, noting the trade in a comment).

- [ ] **Step 5: `attach` computes the fallback**

`ops.rs:1014`, at the top of `attach` before `with_state`:

```rust
        // The vendor half of the advertisement, from disk, for a session whose agent has not
        // spoken. Read here — outside the lock, on a blocking thread — because the walk visits
        // every enabled plugin's directory. See `DiskCommandCache`.
        let fallback = {
            let key = self.inner.with_state(|state| {
                state.summaries.get(session_id).map(|s| (s.vendor, s.cwd.clone()))
            });
            match key {
                Some((vendor, cwd)) => self.disk_commands.get(vendor, &cwd).await,
                None => Vec::new(),
            }
        };
```

and change the call at line 1094 to `state.reply_session_commands(ctx, session_id, &fallback);`.
(`self.inner` vs `self` — mirror whatever the surrounding code uses to reach `with_state`; if
`attach` lives on an inner type without `disk_commands`, thread the `Arc<DiskCommandCache>` onto
that type the same way `registry` is.)

- [ ] **Step 6: Run**

Run: `cd crates && cargo test -p cadre-daemon --test commands && cargo test -p cadre-daemon --lib && cargo clippy -p cadre-daemon --all-targets`
Expected: every existing case in `commands.rs` still passes (a temp home has no `.claude`, so they
see the built-ins appended — **adjust the three assertions that compare the whole list**
(`an_attach_is_told_what_the_session_offers`, `a_silent_vendor_produces_no_broadcast_at_all`,
`a_list_learned_after_the_spawn…`) to assert on `names[..6]` and on `contains`, and say in a
comment that the tail is now the CLI's built-ins); the two new cases pass.

- [ ] **Step 7: Commit**

```sh
git add crates/cadre-daemon
git commit -m "feat(cadred): advertise the vendor's disk commands until the agent speaks

A mirror has no agent to harvest from and a fresh spawn's handshake
lands after the attach that asked, so both offered CADRE's six alone.
The disk list stands in until the live one is non-empty. See the
2026-09-08 slash-menu spec §3.3."
```

---

### Task 7: Daemon — `commands.list`

**Files:**
- Modify: `crates/cadre-daemon/src/manager.rs` (`handle` match, beside `ClientCommand::SessionList`)
- Test: `crates/cadre-daemon/tests/commands.rs`

- [ ] **Step 1: Write the failing tests**

```rust
// ------------------------------------------------------- a draft asks before it has a session

fn list_for(vendor: cadre_protocol::generated::Vendor, cwd: &std::path::Path) -> ClientCommand {
    ClientCommand::CommandsList(cadre_protocol::generated::CommandsList {
        r#type: cadre_protocol::generated::CommandsList::TYPE.to_string(),
        machine_id: "local".to_string(),
        vendor,
        cwd: cwd.to_string_lossy().into_owned(),
        request_id: "r-1".to_string(),
    })
}

fn list_results(out: &Sink) -> Vec<cadre_protocol::generated::CommandsListResult> {
    out.events().into_iter().filter_map(|e| match e {
        DaemonEvent::CommandsListResult(r) => Some(r),
        _ => None,
    }).collect()
}

/// The draft's menu is the session's menu before the session exists: same merge, same order,
/// same refusal — read from disk because there is nobody to ask.
#[tokio::test]
async fn a_draft_is_answered_with_the_merge_a_session_would_get() {
    let (home, cwd) = seeded_home();
    let h = Harness::build(HarnessOptions {
        can_set_model: true,
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.manager.handle(list_for(cadre_protocol::generated::Vendor::Claude, cwd.path()), &ctx("c-a", Some(ALICE), &h.out)).await;
    let results = list_results(&h.out);
    assert_eq!(results.len(), 1);
    let result = &results[0];
    assert_eq!(result.request_id, "r-1");
    let names: Vec<&str> = result.commands.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(&names[..6], &["goal", "loop", "model", "diff", "review", "mcp"]);
    assert!(names.contains(&"ship"));
    assert!(names.contains(&"deploy"));
    assert_eq!(result.commands.iter().find(|c| c.name == "model").unwrap().refusal, None);
}

/// `/model` is priced from the adapter that *would* run the session, so a codex draft sees the
/// same refusal a codex session does — and codex's own commands are RPCs, so no disk rows follow.
#[tokio::test]
async fn a_draft_on_an_adapter_that_cannot_switch_model_sees_the_refusal() {
    let (home, cwd) = seeded_home();
    let h = Harness::build(HarnessOptions {
        can_set_model: false,
        vendor_home: Some(home.path().to_path_buf()),
        ..HarnessOptions::default()
    });
    h.manager.handle(list_for(cadre_protocol::generated::Vendor::Codex, cwd.path()), &ctx("c-a", Some(ALICE), &h.out)).await;
    let result = list_results(&h.out).pop().expect("answered");
    assert_eq!(
        result.commands.iter().find(|c| c.name == "model").unwrap().refusal,
        Some(SlashCommandRefusal::VendorLacksCapability),
    );
    assert!(result.commands.iter().all(|c| c.source == SlashCommandSource::Cadre));
}
```

Note: the harness registers one fake adapter; check `FakeAdapter::vendor()` — if it always answers
`Claude`, the codex case needs `registry.resolve(Vendor::Codex, None)` to still find it. Read
`AdapterRegistry::resolve`; if it filters by vendor, build the second test with
`Vendor::Claude` and `can_set_model: false` and rename it
`a_draft_on_an_adapter_that_cannot_switch_model_sees_the_refusal` with the codex sentence in the
doc comment replaced by "the adapter's answer, not the vendor's name".

- [ ] **Step 2: Run to verify they fail**

Run: `cd crates && cargo test -p cadre-daemon --test commands a_draft`
Expected: compile OK (the generated types exist) but no `CommandsListResult` is ever sent — 0 results.
If `handle` has an exhaustive `match` on `ClientCommand`, it is a compile error instead; either is
the failure.

- [ ] **Step 3: Implement the arm**

In `manager.rs` `handle`, beside `ClientCommand::SessionList(_)`:

```rust
            /*
              A draft's `/` menu. Sessionless, so nothing here touches `state.sessions`: the answer
              is what a session of this vendor in this directory *would* be advertised — CADRE's
              commands priced by the adapter that would run it, then what disk says the vendor
              offers. Replied, never broadcast; see `CommandsList` in the protocol.
            */
            ClientCommand::CommandsList(cmd) => {
                let can_set_model = self
                    .registry
                    .resolve(cmd.vendor, None)
                    .is_some_and(|adapter| adapter.can_set_model());
                let vendor_rows = self.disk_commands.get(cmd.vendor, &cmd.cwd).await;
                let commands = crate::commands_registry::merge(
                    crate::commands_registry::cadre_commands(can_set_model),
                    vendor_rows,
                );
                self.inner.with_state(|state| {
                    state.reply(
                        ctx,
                        DaemonEvent::CommandsListResult(cadre_protocol::generated::CommandsListResult {
                            r#type: cadre_protocol::generated::CommandsListResult::TYPE.to_string(),
                            request_id: cmd.request_id.clone(),
                            vendor: cmd.vendor,
                            cwd: cmd.cwd.clone(),
                            commands,
                        }),
                    );
                });
            }
```

(`self.registry` may be `self.inner.registry` — match `SessionList`'s neighbours.)

- [ ] **Step 4: Run**

Run: `cd crates && cargo test -p cadre-daemon --test commands && cargo clippy -p cadre-daemon --all-targets`
Expected: PASS.

- [ ] **Step 5: Commit**

```sh
git add crates/cadre-daemon
git commit -m "feat(cadred): answer commands.list for a draft with no session

See the 2026-09-08 slash-menu spec §3.4."
```

---

### Task 8: Whole-tree verification

- [ ] **Step 1: Rust workspace**

Run: `cd crates && CADRE_LIVE_RELAY=skip cargo test --workspace --locked --no-fail-fast 2>&1 | tail -30`
Expected: no failures. (`CADRE_LIVE_RELAY=skip` is acceptable here: nothing in this PR touches
authorization or the relay.)

- [ ] **Step 2: Build the binary the TS suites drive, unlocked**

Run: `cd crates && cargo build -p cadre-cli --target-dir target-unlocked`
Then: `CADRE_TEST_BINARY=$(pwd)/crates/target-unlocked/debug/cadre.exe pnpm test 2>&1 | tail -40`
Expected: every package green. If `@cadre/client` alone fails, re-run
`CADRE_TEST_BINARY=… pnpm --filter @cadre/client test` before believing it (see memory: parallel flake).

- [ ] **Step 3: Live check against a real claude**

Re-run the probe from the investigation (a scratch script outside the tree): spawn claude on the
new binary, attach at `created`, wait ≤ 5 s — expect a **second** `session.commands` with the
vendor section without sending any input. Record the observed count in the PR description.

- [ ] **Step 4: Review loop, then PR**

Follow CLAUDE.md: own review pass, then a Codex pass on the full diff piped over stdin
(`git diff origin/main | codex exec …`), triage each finding, fix, re-run Task 8 steps 1–2,
then `gh pr create`, confirm `mergeable=MERGEABLE`, `gh pr merge --squash`.
