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
