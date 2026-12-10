import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOG_LEVEL,
  LOG_LEVELS,
  carriesDetail,
  isLogLevel,
  levelOf,
  phaseLabelKey,
  rank,
  showsAt,
  type LogLevel,
} from "./levels.js";

/**
 * The classification table, phase by measured phase.
 *
 * Every phase asserted below was **counted in a real corpus** — 496 Claude transcripts and 1,195
 * Codex rollouts on the machine this was written on — by replaying the normalizer rules. The counts
 * are in `docs/superpowers/specs/2026-09-04-transcript-log-levels-design.md`; what matters here is
 * that the table's membership is pinned, because a phase quietly changing tier is a row quietly
 * disappearing from somebody's transcript.
 */
describe("levelOf", () => {
  const status = (data: Record<string, unknown>): LogLevel => levelOf("status", data);

  it("puts every kind that is not a status on a fixed level", () => {
    expect(levelOf("error", {})).toBe("error");
    for (const kind of ["permission_request", "approval_resolved", "permission_withdrawn", "binding_changed"]) {
      expect(levelOf(kind, {})).toBe("info");
    }
    // A raw tail line, and anything this build has no case for at all.
    expect(levelOf("transcript_line", {})).toBe("trace");
    expect(levelOf("a_kind_from_a_later_release", {})).toBe("trace");
  });

  /**
   * The four phases the whole change is for: 1,421 rows across the corpus, several of them printing
   * the vendor's payload verbatim into a human conversation.
   */
  it("files the measured noise phases at or below debug", () => {
    expect(status({ phase: "task_notification", detail: "<task-notification>…" })).toBe("trace");
    expect(status({ phase: "local_command_stdout", detail: "<local-command-stdout>…" })).toBe("trace");
    expect(status({ phase: "system_reminder", detail: "…" })).toBe("trace");
    expect(status({ phase: "system_message", detail: "<SYSTEM_MESSAGE>…</SYSTEM_MESSAGE>" })).toBe("trace");
    expect(status({ phase: "turn/completed", detail: { usage: {} } })).toBe("trace");
    for (const phase of ["init", "hook_started", "hook_response", "thinking_tokens", "item_completed"]) {
      expect(status({ phase })).toBe("debug");
    }
  });

  /**
   * `interrupted` is the one injection kind that is *not* trace, and the asymmetry is deliberate:
   * the other six are context a vendor fed the model, while an interruption is a thing a person did
   * to this conversation and is why the turn above it stops mid-sentence.
   */
  it("keeps an interruption at info while its siblings go to trace", () => {
    expect(status({ phase: "interrupted", detail: "[Request interrupted by user]" })).toBe("info");
    expect(status({ phase: "agents_instructions", detail: "…" })).toBe("trace");
  });

  it("puts what happened to the conversation at info", () => {
    for (const phase of [
      "compacted",
      "compact_summary",
      "compact_boundary",
      "scheduled_task_fire",
      "away_summary",
      "local_command",
      "exited",
    ]) {
      expect(status({ phase })).toBe("info");
    }
  });

  it("puts failures at error and the things worth interrupting a reader for at warn", () => {
    expect(status({ phase: "api_error", detail: "529" })).toBe("error");
    for (const phase of ["wire_drift", "mcp_config_skipped", "rewound", "fs_writes_disabled", "cwd_relocated"]) {
      expect(status({ phase })).toBe("warn");
    }
  });

  /**
   * `informational` is `warn` despite the vendor's own word for it, and the word is the reason to
   * check: all four occurrences measured were a streaming or proxy failure being retried. That is a
   * warning wearing a reassuring name.
   */
  it("does not take the vendor's word for it on `informational`", () => {
    expect(status({ phase: "informational", detail: "Streaming response ended…retrying" })).toBe("warn");
  });

  /**
   * The degradation notice and its retraction, checked **before** the phase, because both ride on
   * `phase: "running"` and the flag is the whole message.
   */
  it("reads the structured flag ahead of the phase it rides on", () => {
    expect(status({ phase: "running", structured: false, reason: "no transcript path" })).toBe("warn");
    expect(status({ phase: "running", structured: true, reason: "reading it after all" })).toBe("info");
    // Even on a phase that would otherwise be quiet, which is the case that would lose the notice.
    expect(status({ phase: "thinking_tokens", structured: false, reason: "x" })).toBe("warn");
    expect(status({ phase: "result", structured: false, reason: "x" })).toBe("warn");
  });

  /**
   * **A failure outranks the flag.** With the `structured` test first, an `api_error` that happened
   * to carry the flag would be filed `info` and hidden from a reader who had asked for errors only.
   * No emitter sends that pair today, which is precisely why the ordering has to be deliberate
   * rather than incidental. (Raised by an independent review.)
   */
  it("does not let the structured flag downgrade a failure", () => {
    expect(status({ phase: "api_error", structured: true })).toBe("error");
    expect(status({ phase: "api_error", structured: false, reason: "x" })).toBe("error");
  });

  /**
   * The pty terminal-died warning, whose only distinguishing mark is a `reason` with no
   * `structured` beside it. It rendered as a bare `[status] running`.
   */
  it("recognises the terminal-died warning by its reason alone", () => {
    expect(status({ phase: "running", reason: "this terminal's output stream ended" })).toBe("warn");
    // A blank reason is not one. Falls through to the bare fallback.
    expect(status({ phase: "running", reason: "   " })).toBe("debug");
  });

  /**
   * `vendor_version`'s level comes off its own verdict. `ahead` is "the expected state most of the
   * time — vendors ship weekly and we do not" (`version.rs`), so warning on it would open every
   * session with a warning nobody can act on; `unknown` is documented as deliberately not a
   * reassuring default.
   */
  it("takes a vendor_version's level from its drift verdict", () => {
    expect(status({ phase: "vendor_version", drift: "recorded" })).toBe("debug");
    expect(status({ phase: "vendor_version", drift: "ahead" })).toBe("debug");
    expect(status({ phase: "vendor_version", drift: "behind" })).toBe("warn");
    expect(status({ phase: "vendor_version", drift: "unknown" })).toBe("warn");
    // A verdict from a later build is not a reason to shout either.
    expect(status({ phase: "vendor_version", drift: "sideways" })).toBe("debug");
  });

  /**
   * The claude handshake's command list landing. It is an event at all only so the daemon
   * re-advertises `session.commands`; a reader gains nothing from the row, so it files with the
   * rest of the machinery — and carries a label so the one who asks for `debug` reads prose.
   */
  it("files the handshake's command announcement as machinery, with a label", () => {
    expect(status({ phase: "vendor_commands", count: 36 })).toBe("debug");
    expect(phaseLabelKey("vendor_commands")).toBe("session.transcript.log.vendorCommands");
  });

  /**
   * The old `saysOnlyItsName` rule, re-expressed as the fallback tier rather than deleted.
   *
   * That rule asked "would this draw a marker and nothing else?" and suppressed it outright — which
   * is a cliff, and which is why it had to grow a `KEPT_BARE_PHASES` exception list the moment two
   * bare phases turned out to matter. As a level it needs no exception list, and both outcomes stay
   * reachable by lowering the setting.
   */
  describe("the fallback for a phase nobody has classified", () => {
    it("is info when the frame carries something readable", () => {
      expect(status({ phase: "some_subtype_from_a_later_release", detail: "with words" })).toBe("info");
      // A non-string detail counts: it serializes into something a reader can see.
      expect(status({ phase: "unheard_of", detail: { count: 2 } })).toBe("info");
    });

    /**
     * **`reason` and `message` are content too**, and checking only `detail` was a regression
     * against the very rule this fallback claims to preserve: `saysOnlyItsName` tested `reason`, so
     * `{ phase: "future_phase", reason: "disk full" }` used to be drawn and would have fallen to
     * `debug` — invisible at the shipped default, which is the exact failure the fallback exists to
     * prevent. Found by an independent review, not by the author.
     */
    it("is info when the readable content is a reason or a message rather than a detail", () => {
      expect(status({ phase: "future_phase", reason: "disk full" })).toBe("info");
      expect(status({ phase: "future_phase", message: "the agent declined to start" })).toBe("info");
      // Still not content when it is only whitespace.
      expect(status({ phase: "future_phase", reason: "  " })).toBe("debug");
    });

    it("is debug when it says only its own name", () => {
      expect(status({ phase: "some_subtype_from_a_later_release" })).toBe("debug");
      // And whitespace is not content, which is the case worth naming: it would draw a marker
      // followed by three spaces - an empty row wearing a field that makes it look occupied.
      expect(status({ phase: "unheard_of", detail: "   " })).toBe("debug");
      expect(status({ phase: "unheard_of", detail: null })).toBe("debug");
    });

    it("needs no exception list for the two phases where the name is the event", () => {
      // Both are bare here, and both are still `info` - by membership, not by an exception to a
      // suppression rule.
      expect(status({ phase: "exited" })).toBe("info");
      expect(status({ phase: "compact_summary" })).toBe("info");
    });
  });

  it("survives a phase that is missing or not a string", () => {
    expect(status({})).toBe("debug");
    expect(status({ phase: 7 })).toBe("debug");
    expect(status({ phase: 7, detail: "words" })).toBe("info");
  });
});

describe("the ladder itself", () => {
  it("is ordered most severe first, which is what rank means", () => {
    expect(LOG_LEVELS).toEqual(["error", "warn", "info", "debug", "trace"]);
    expect(rank("error")).toBe(0);
    expect(rank("trace")).toBe(LOG_LEVELS.length - 1);
  });

  it("shows a row when its own level is at least as severe as the setting", () => {
    expect(showsAt("error", "error")).toBe(true);
    expect(showsAt("warn", "error")).toBe(false);
    expect(showsAt("info", "trace")).toBe(true);
    expect(showsAt("trace", "info")).toBe(false);
    // Every level shows at `trace`, and only `error` shows at `error`.
    expect(LOG_LEVELS.every((level) => showsAt(level, "trace"))).toBe(true);
    expect(LOG_LEVELS.filter((level) => showsAt(level, "error"))).toEqual(["error"]);
  });

  it("defaults to info, which is the level the four measured noise phases sit below", () => {
    expect(DEFAULT_LOG_LEVEL).toBe("info");
    expect(showsAt("info", DEFAULT_LOG_LEVEL)).toBe(true);
    expect(showsAt("debug", DEFAULT_LOG_LEVEL)).toBe(false);
  });

  /**
   * The guard on the stored setting, and it has to be there: `settings` is a document on disk a
   * person can edit, and an unrecognised string reaching `rank()` returns -1 — which compares as
   * *more severe than error* and would hide every machinery row in every transcript, with nothing
   * on screen to say why.
   */
  it("rejects anything that is not a level this build knows", () => {
    for (const level of LOG_LEVELS) expect(isLogLevel(level)).toBe(true);
    for (const bad of ["", "ERROR", "verbose", "warning", 2, null, undefined, {}]) {
      expect(isLogLevel(bad)).toBe(false);
    }
  });
});

describe("carriesDetail", () => {
  it("distinguishes content from the appearance of it", () => {
    expect(carriesDetail("words")).toBe(true);
    expect(carriesDetail(0)).toBe(true);
    expect(carriesDetail({})).toBe(true);
    expect(carriesDetail("")).toBe(false);
    expect(carriesDetail("  \n ")).toBe(false);
    expect(carriesDetail(undefined)).toBe(false);
    expect(carriesDetail(null)).toBe(false);
  });
});

describe("phaseLabelKey", () => {
  it("labels the measured phases and leaves the rest to the vendor's own word", () => {
    expect(phaseLabelKey("interrupted")).toBe("session.transcript.log.interrupted");
    expect(phaseLabelKey("system_message")).toBe("session.transcript.log.systemMessage");
    expect(phaseLabelKey("compact_boundary")).toBe("session.transcript.log.compactBoundary");
    expect(phaseLabelKey("fs_writes_disabled")).toBe("session.transcript.log.fsWritesDisabled");
    // The daemon resumed a conversation whose folder was deleted somewhere else; a reader is told.
    expect(phaseLabelKey("cwd_relocated")).toBe("session.transcript.log.cwdRelocated");
    // Not a gap: the wire name is the string a reader can search the vendor's own source for, where
    // an invented English sentence would be worse than useless.
    expect(phaseLabelKey("some_subtype_from_a_later_release")).toBeUndefined();
    expect(phaseLabelKey("running")).toBeUndefined();
  });

  it("keys every label under the one namespace, so a stray key cannot hide in the map", () => {
    for (const phase of ["interrupted", "compacted", "exited", "wire_drift", "api_error"]) {
      expect(phaseLabelKey(phase)).toMatch(/^session\.transcript\.log\./);
    }
  });
});
