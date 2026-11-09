import type { SeedTranscriptEvent } from "./seed.js";

/**
 * Two turns of a Claude session that edited files, in the shapes the adapter emits: `Edit` with the
 * `structuredPatch` the adapter forwards as `patch` (real line numbers), an `Edit` reported only as
 * strings (no line numbers), a `Write` that created a file, and a `MultiEdit`. Shared by the Review
 * tab, turn-card and tool-row scenarios so all three draw the same edits.
 */
export function editsTranscript(cwd: string): SeedTranscriptEvent[] {
  const backoff = `${cwd}/crates/cadre-relay-client/src/backoff.rs`;
  return [
    { kind: "user_message", data: { text: "Rename the reconnect delay constant so it says what unit it is in" } },
    {
      kind: "tool_call",
      data: { toolCallId: "toolu_edit_0", name: "Edit", input: { file_path: backoff, old_string: "const BASE: u64 = 250;", new_string: "const BASE_MS: u64 = 250;" } },
    },
    {
      kind: "tool_result",
      data: {
        toolCallId: "toolu_edit_0",
        output: `The file ${backoff} has been updated successfully.`,
        isError: false,
        patch: [{ oldStart: 8, oldLines: 3, newStart: 8, newLines: 3, lines: [" /// The first retry waits this long.", "-const BASE: u64 = 250;", "+const BASE_MS: u64 = 250;", " "] }],
      },
    },
    { kind: "assistant_text", data: { text: "Renamed `BASE` to `BASE_MS`." } },
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },

    { kind: "user_message", data: { text: "Cap the reconnect backoff at 30 seconds, add jitter, and cover it with a test" } },
    { kind: "assistant_text", data: { text: "I'll cap the delay, add full jitter, and pin both with a test." } },
    {
      kind: "tool_call",
      data: {
        toolCallId: "toolu_edit_1",
        name: "Edit",
        input: {
          file_path: backoff,
          old_string: "pub fn delay(attempt: u32) -> Duration {\n    Duration::from_millis(BASE_MS << attempt)\n}",
          new_string:
            "pub fn delay(attempt: u32, rng: &mut impl Rng) -> Duration {\n    let ceiling = BASE_MS.saturating_mul(1 << attempt.min(16)).min(MAX_MS);\n    Duration::from_millis(rng.gen_range(0..=ceiling))\n}",
        },
      },
    },
    {
      kind: "tool_result",
      data: {
        toolCallId: "toolu_edit_1",
        output: `The file ${backoff} has been updated successfully.`,
        isError: false,
        patch: [
          {
            oldStart: 1,
            oldLines: 4,
            newStart: 1,
            newLines: 5,
            lines: [" use std::time::Duration;", "+", "+use rand::Rng;", " ", "-/// Exponential backoff for relay reconnects.", "+/// Exponential backoff with full jitter for relay reconnects, capped at [`MAX_MS`]."],
          },
          {
            oldStart: 8,
            oldLines: 18,
            newStart: 9,
            newLines: 21,
            lines: [
              " /// The first retry waits this long.",
              " const BASE_MS: u64 = 250;",
              "+/// No retry waits longer than this, however many attempts have failed.",
              "+pub const MAX_MS: u64 = 30_000;",
              " ",
              " /// How long to wait before reconnect attempt `attempt` (0-based).",
              " ///",
              " /// Doubling from [`BASE_MS`], so a relay that is down for a minute is retried",
              " /// a handful of times rather than hammered. The shift is on the attempt count,",
              " /// which the caller resets on every successful connect, so it never grows past",
              " /// the length of one outage.",
              " ///",
              " /// # Panics",
              " ///",
              " /// Never: the shift saturates rather than overflowing.",
              "-pub fn delay(attempt: u32) -> Duration {",
              "-    Duration::from_millis(BASE_MS << attempt)",
              "+pub fn delay(attempt: u32, rng: &mut impl Rng) -> Duration {",
              "+    let ceiling = BASE_MS.saturating_mul(1 << attempt.min(16)).min(MAX_MS);",
              "+    Duration::from_millis(rng.gen_range(0..=ceiling))",
              " }",
            ],
          },
        ],
      },
    },
    {
      kind: "tool_call",
      data: {
        toolCallId: "toolu_write_1",
        name: "Write",
        input: {
          file_path: `${cwd}/crates/cadre-relay-client/tests/backoff.rs`,
          content: [
            "use cadre_relay_client::backoff::{delay, MAX_MS};",
            "use rand::{rngs::StdRng, SeedableRng};",
            "use std::time::Duration;",
            "",
            "#[test]",
            "fn no_delay_exceeds_the_cap() {",
            "    let mut rng = StdRng::seed_from_u64(7);",
            "    for attempt in 0..64 {",
            "        assert!(delay(attempt, &mut rng) <= Duration::from_millis(MAX_MS));",
            "    }",
            "}",
            "",
          ].join("\n"),
        },
      },
    },
    { kind: "tool_result", data: { toolCallId: "toolu_write_1", output: `File created successfully at: ${cwd}/crates/cadre-relay-client/tests/backoff.rs`, isError: false } },
    {
      kind: "tool_call",
      data: {
        toolCallId: "toolu_edit_2",
        name: "Edit",
        input: {
          file_path: `${cwd}/packages/client/src/components/RelayOfflineBar.tsx`,
          old_string: '  const next = t("connection.offline.retryIn", { seconds: Math.round(delayMs / 1000) });',
          new_string: '  // The daemon jitters its retries now, so the countdown is an upper bound, not a promise.\n  const next = t("connection.offline.retryWithin", { seconds: Math.ceil(delayMs / 1000) });',
        },
      },
    },
    { kind: "tool_result", data: { toolCallId: "toolu_edit_2", output: "The file has been updated successfully.", isError: false } },
    {
      kind: "tool_call",
      data: {
        toolCallId: "toolu_multi_1",
        name: "MultiEdit",
        input: {
          file_path: `${cwd}/docs/known-limitations.md`,
          edits: [
            { old_string: "- Reconnects retry every 250 ms, doubling without limit.", new_string: "- Reconnects back off exponentially with jitter, up to 30 seconds between attempts." },
          ],
        },
      },
    },
    { kind: "tool_result", data: { toolCallId: "toolu_multi_1", output: "Applied 1 edit.", isError: false } },
    { kind: "assistant_text", data: { text: "Capped the backoff at 30s with full jitter, updated the offline bar's wording, and added `tests/backoff.rs`." } },
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
    /*
      The two records Claude Code writes after a turn ends, and the reason this fixture carries them:
      an `away_summary` lands *after* the closing paragraph, and reading any non-text part there as
      "the round ended on work" folded the answer away and left the edited-files card alone in the
      round (#1062). So this scenario is the regression, drawn: if the closing paragraph is missing
      from the screenshot, the fix is gone.
    */
    { kind: "status", data: { phase: "turn_duration" } },
    { kind: "status", data: { phase: "away_summary", detail: "You asked for the reconnect backoff to be capped and covered; it is done and reviewed." } },
  ];
}

/**
 * A Codex session that edited files, in the shapes the rollout normalizer emits for a current Codex
 * (`codex_tail/items.rs`): the code-mode `exec` cell the model wrote, then a `fileChange` per patch
 * that ran inside it, a `commandExecution` Codex itself parsed as a read, and the cell's own result.
 * The same `fileChange` shape a live `codex app-server` sends, so one fixture stands for both.
 */
export function codexEditsTranscript(cwd: string): SeedTranscriptEvent[] {
  const backoff = `${cwd}/crates/cadre-relay-client/src/backoff.rs`;
  const test = `${cwd}/crates/cadre-relay-client/tests/backoff.rs`;
  const cellCall = (id: string, script: string): SeedTranscriptEvent => ({ kind: "tool_call", data: { toolCallId: id, name: "exec", input: { input: script } } });
  // A cell's items land between its call and its output, as the rollout writes them.
  const cellEnd = (id: string): SeedTranscriptEvent => ({
    kind: "tool_result",
    data: { toolCallId: id, output: "Script completed\nWall time 0.3 seconds\nOutput:\n", isError: false },
  });
  return [
    { kind: "user_message", data: { text: "Cap the reconnect backoff at 30 seconds and cover it with a test" } },
    { kind: "assistant_text", data: { text: "I'll read the backoff first, then cap it and add a test." } },
    {
      kind: "tool_call",
      data: {
        toolCallId: "exec-read-1",
        name: "commandExecution",
        input: {
          command: "sed -n '1,80p' crates/cadre-relay-client/src/backoff.rs",
          cwd,
          commandActions: [{ type: "read", command: "sed -n '1,80p' crates/cadre-relay-client/src/backoff.rs", name: "backoff.rs", path: "crates/cadre-relay-client/src/backoff.rs" }],
        },
      },
    },
    {
      kind: "tool_result",
      data: { toolCallId: "exec-read-1", output: "use std::time::Duration;\n\nconst BASE_MS: u64 = 250;\n", isError: false, exitCode: 0, durationMs: 4 },
    },
    cellCall("call_patch_1", 'text(await tools.apply_patch("*** Begin Patch\\n*** Update File: …backoff.rs …"))'),
    {
      kind: "tool_call",
      data: {
        toolCallId: "exec-patch-1",
        name: "fileChange",
        input: {
          changes: [
            {
              path: backoff,
              kind: { type: "update", move_path: null },
              diff: "@@ -3,6 +3,8 @@\n /// The first retry waits this long.\n const BASE_MS: u64 = 250;\n+/// No retry waits longer than this, however many attempts have failed.\n+pub const MAX_MS: u64 = 30_000;\n \n pub fn delay(attempt: u32) -> Duration {\n-    Duration::from_millis(BASE_MS << attempt)\n+    Duration::from_millis(BASE_MS.saturating_mul(1 << attempt.min(16)).min(MAX_MS))\n }\n",
            },
            {
              path: test,
              kind: { type: "add" },
              diff: "use cadre_relay_client::backoff::{delay, MAX_MS};\nuse std::time::Duration;\n\n#[test]\nfn no_delay_exceeds_the_cap() {\n    for attempt in 0..64 {\n        assert!(delay(attempt) <= Duration::from_millis(MAX_MS));\n    }\n}\n",
            },
          ],
        },
      },
    },
    { kind: "tool_result", data: { toolCallId: "exec-patch-1", output: "completed", isError: false } },
    cellEnd("call_patch_1"),
    { kind: "assistant_text", data: { text: "Capped the delay at `MAX_MS` and added a test that no attempt exceeds it." } },
    { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } },
  ];
}

/**
 * Two turns whose files are not all the session's own, for the turn card's scoping: one worked in a
 * sibling worktree and left a temp script and a home-directory edit behind, the other changed the
 * same file in two checkouts. `worktree` must be a worktree of the session's project.
 */
export function scopedEditsTranscript(cwd: string, worktree: string, home: string): SeedTranscriptEvent[] {
  const edit = (id: string, file: string, from: string, to: string): SeedTranscriptEvent[] => [
    { kind: "tool_call", data: { toolCallId: id, name: "Edit", input: { file_path: file, old_string: from, new_string: to } } },
    { kind: "tool_result", data: { toolCallId: id, output: `The file ${file} has been updated successfully.`, isError: false } },
  ];
  const write = (id: string, file: string, content: string): SeedTranscriptEvent[] => [
    { kind: "tool_call", data: { toolCallId: id, name: "Write", input: { file_path: file, content } } },
    { kind: "tool_result", data: { toolCallId: id, output: `File created successfully at: ${file}`, isError: false } },
  ];
  const idle: SeedTranscriptEvent = { kind: "state_update", data: { state: "idle", stopReason: "end_turn" } };
  return [
    { kind: "user_message", data: { text: "Fix the flaky sidebar test in the feat/sidebar worktree" } },
    ...edit("toolu_scope_0", `${worktree}/packages/client/src/components/Sidebar.tsx`, "onSelect(row)", "onSelect(row.id)"),
    ...edit("toolu_scope_1", `${worktree}/packages/client/src/components/Sidebar.test.tsx`, "await tick();", "await settled();\n    await tick();"),
    ...write("toolu_scope_2", `${home}/AppData/Local/Temp/repro-sidebar.ps1`, "pnpm --filter @cadre/client test Sidebar\n"),
    ...edit("toolu_scope_3", `${home}/.gitconfig`, "autocrlf = true", "autocrlf = input"),
    { kind: "assistant_text", data: { text: "The row passed itself where the handler wanted its id; fixed, and the test now waits for the list to settle." } },
    idle,
    { kind: "user_message", data: { text: "Bump the client version in both checkouts" } },
    ...edit("toolu_scope_4", `${cwd}/packages/client/package.json`, '"version": "0.2.30"', '"version": "0.2.31"'),
    ...edit("toolu_scope_5", `${worktree}/packages/client/package.json`, '"version": "0.2.30"', '"version": "0.2.31"'),
    { kind: "assistant_text", data: { text: "Bumped to 0.2.31 in both." } },
    idle,
  ];
}
