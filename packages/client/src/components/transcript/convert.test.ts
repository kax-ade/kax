import { describe, expect, it } from "vitest";
// `unstable_convertExternalMessages` is the non-hook form of the conversion
// `useExternalStoreRuntime` runs internally; it is exercised here so the folding claims below are
// checked against the library rather than assumed. Test-only: `convert.ts` imports types alone.
import { unstable_convertExternalMessages as convertExternalMessages } from "@cadre/assistant-ui-base";
import { OUT_OF_BAND_SEQ, type SessionEventMsg } from "@cadre/protocol";
import {
  DATA_PART,
  TIME_DIVIDER_GAP_MS,
  UNKNOWN_TOOL_NAME,
  createMessageMemo,
  eventsToMessages,
  type ConverterMessage,
  type ToolResultMessage,
} from "./convert.js";

const SESSION = "s-1";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown, ts = "2026-08-08T10:00:00Z"): SessionEventMsg {
  return { type: "session.event", sessionId: SESSION, seq, ts, event: { kind, data } };
}

/** A thinking status, which is how both mirror normalizers carry a model's reasoning. */
function thought(seq: number, detail: string, ts?: string): SessionEventMsg {
  return evt(seq, "status", { phase: "thinking", detail }, ts);
}

/** Mirrors the store's `insertBySeq`: append, then a stable sort by `seq`. */
function insertBySeq(list: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] {
  return [...list, event].sort((a, b) => a.seq - b.seq);
}

type AnyMessage = Record<string, any>;
type AnyPart = Record<string, any>;

function parts(message: ConverterMessage): AnyPart[] {
  const content = (message as AnyMessage).content;
  return Array.isArray(content) ? content : [];
}

function firstPart(message: ConverterMessage): AnyPart {
  return parts(message)[0] as AnyPart;
}

function idOf(message: ConverterMessage): string | undefined {
  return (message as AnyMessage).id;
}

/**
 * The `CadreLogData` on a message's first part, which is how every machinery row now arrives.
 *
 * A helper rather than a literal `toEqual` per case, because the shape has five fields of which
 * most rows use three, and spelling all five out per assertion is how a test ends up pinning the
 * *shape* instead of the behaviour it is named for.
 */
function logOf(message: ConverterMessage): AnyPart {
  const part = firstPart(message);
  expect(part.type).toBe(DATA_PART.log);
  return part.data as AnyPart;
}

/** The catalog keys a row would translate, in order. */
function keysOf(message: ConverterMessage): string[] {
  return (logOf(message).lines as { key: string }[]).map((entry) => entry.key);
}

/** Runs the library's own conversion over our output, so the folding claims are not assumed. */
function toThreadMessages(messages: ConverterMessage[]) {
  return convertExternalMessages<ConverterMessage>(messages, (m) => m, false, {}) as unknown as AnyMessage[];
}

describe("eventsToMessages - event kinds", () => {
  it("returns nothing for an empty transcript", () => {
    expect(eventsToMessages([], SESSION)).toEqual([]);
  });

  it("maps assistant_text to a text part", () => {
    const [message] = eventsToMessages([evt(0, "assistant_text", { text: "hello there" })], SESSION);
    expect(message).toMatchObject({ role: "assistant", id: "s-1:0:0" });
    expect(firstPart(message)).toEqual({ type: "text", text: "hello there" });
  });

  it("maps tool_call to a tool-call part carrying name and input", () => {
    const [message] = eventsToMessages(
      [evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } })],
      SESSION,
    );
    expect(firstPart(message)).toMatchObject({
      type: "tool-call",
      toolCallId: "t-1",
      toolName: "Read",
      argsText: JSON.stringify({ file_path: "a.ts" }),
    });
  });

  it("accepts the legacy `id` field on tool_call as well as `toolCallId`", () => {
    const [legacy] = eventsToMessages([evt(0, "tool_call", { id: "t-legacy", name: "Read" })], SESSION);
    expect(firstPart(legacy)).toMatchObject({ toolCallId: "t-legacy", toolName: "Read" });

    // ...and it still pairs with a result, which is the point of accepting it.
    const messages = eventsToMessages(
      [evt(0, "tool_call", { id: "t-legacy", name: "Read" }), evt(1, "tool_result", { toolCallId: "t-legacy", output: "ok" })],
      SESSION,
    );
    expect(messages[1]).toEqual({ role: "tool", toolCallId: "t-legacy", result: "ok", isError: false });
  });

  it("reads tool_result payloads from `output`, never `content`", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "the real body", content: "the wrong field" }),
      ],
      SESSION,
    );
    expect((messages[1] as ToolResultMessage).result).toBe("the real body");
  });

  it("carries a non-string tool_result output through untouched", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Grep" }),
        evt(1, "tool_result", { toolCallId: "t-1", output: { ok: true, files: ["a.ts"] }, isError: false }),
      ],
      SESSION,
    );
    expect((messages[1] as ToolResultMessage).result).toEqual({ ok: true, files: ["a.ts"] });
  });

  it("substitutes an empty result for a missing output so the call does not look pending", () => {
    const messages = eventsToMessages(
      [evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }), evt(1, "tool_result", { toolCallId: "t-1" })],
      SESSION,
    );
    expect((messages[1] as ToolResultMessage).result).toBe("");
  });

  it("passes an explicit null output through instead of flattening it to an empty string", () => {
    const messages = eventsToMessages(
      [evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }), evt(1, "tool_result", { toolCallId: "t-1", output: null })],
      SESSION,
    );
    // null is a value the tool returned; undefined is the library's "still running".
    expect((messages[1] as ToolResultMessage).result).toBeNull();
  });

  it("propagates isError on a failed tool result", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "boom", isError: true }),
      ],
      SESSION,
    );
    expect(messages[1]).toMatchObject({ isError: true });
  });

  it("stamps how long a call took, and the wire's exit code, onto the call part (#1029)", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }, "2026-08-08T10:00:00Z"),
        evt(1, "tool_result", { toolCallId: "t-1", output: "", exitCode: 2, durationMs: 900 }, "2026-08-08T10:00:03Z"),
      ],
      SESSION,
    );
    expect(parts(messages[0]!)[0]!.providerMetadata).toEqual({ cadre: { exitCode: 2, durationMs: 900, elapsedMs: 3000 } });
  });

  it("stamps no elapsed time when the result is not later than its call", () => {
    const messages = eventsToMessages(
      [evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }), evt(1, "tool_result", { toolCallId: "t-1", output: "" })],
      SESSION,
    );
    expect(parts(messages[0]!)[0]!.providerMetadata).toBeUndefined();
  });

  it("maps status to a log row at its level, with the payload behind the disclosure", () => {
    // `init` is vendor machinery, so `debug` - which means it is not drawn at the default level at
    // all. Asked for explicitly here; the suppression itself is covered further down.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "init", detail: { model: "x" } })],
      SESSION,
      "debug",
    );
    expect(logOf(message)).toMatchObject({
      level: "debug",
      kind: "status",
      lines: [{ key: "session.transcript.log.init" }],
      // Two-space JSON, and **not** on the line: the payload is reachable and never in the way.
      body: '{\n  "model": "x"\n}',
    });
  });

  /**
   * The restatement rule drops the marker and **nothing else**.
   *
   * The first version of this was a length cap — any payload under 120 characters for these two
   * phases was dropped, on the argument that a longer one must be new information. That is not
   * sound: the third case below is 34 characters and *is* new information, and it was being dropped
   * silently, by the same class of bug this whole change exists to fix. A pattern per phase is what
   * makes the rule about redundancy rather than about size. (Raised by an independent review.)
   */
  it("drops a payload only when it really is the label again", () => {
    for (const detail of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"]) {
      const [message] = eventsToMessages([evt(0, "status", { phase: "interrupted", detail })], SESSION);
      expect(logOf(message).body).toBeUndefined();
    }
    // Short, and not a restatement. Kept.
    const [kept] = eventsToMessages(
      [evt(0, "status", { phase: "interrupted", detail: "cancelled before saving draft a.ts" })],
      SESSION,
    );
    expect(logOf(kept).body).toBe("cancelled before saving draft a.ts");
    // The marker with a sentence appended to it is new information too.
    const [appended] = eventsToMessages(
      [evt(0, "status", { phase: "interrupted", detail: "[Request interrupted by user] mid-write to a.ts" })],
      SESSION,
    );
    expect(logOf(appended).body).toContain("mid-write to a.ts");
    // And the other member of the list, whose payload is its label in words.
    const [compacted] = eventsToMessages(
      [evt(0, "status", { phase: "compact_boundary", detail: "Conversation compacted" })],
      SESSION,
    );
    expect(logOf(compacted).body).toBeUndefined();
  });

  /**
   * Defect #93. A `pty` binding with no transcript to tail says so on the wire -
   * `status { phase: "running", structured: false, reason: … }` - and this converter kept `phase`,
   * dropped the rest, and left the client rendering `[status] running` over a chat view that would
   * stay empty for the life of the session. The reason *is* the message.
   *
   * So this is one of exactly two rows whose payload stays **on the line** rather than behind the
   * disclosure, and the assertion checks precisely that: the reason is interpolated into the
   * sentence, and there is no `body` for a reader to have to go looking in.
   */
  it("keeps the reason a session has no structured events, which is the whole point of saying it", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "running", structured: false, reason: "no transcript path; terminal bytes only" })],
      SESSION,
    );
    expect(logOf(message)).toEqual({
      level: "warn",
      kind: "status",
      lines: [{
        key: "session.transcript.log.structureLost",
        // Terminated: the daemon's sentence ends without punctuation and is not written to be
        // concatenated with the hint that follows it.
        values: { reason: "no transcript path; terminal bytes only." },
      }],
    });
  });

  it("does not double-punctuate a reason that already ends in a stop", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "running", structured: false, reason: "the transcript is gone." })],
      SESSION,
    );
    expect(logOf(message).lines[0].values).toEqual({ reason: "the transcript is gone." });
  });

  /**
   * The degradation notice keeps its payload too.
   *
   * This branch is taken on the **flag**, whatever else the frame carries, so it was the one place a
   * `detail` could still be dropped on the floor — by exactly the mechanism the rest of this change
   * undoes, one branch over. Found by an independent review, not by the author.
   */
  it("keeps a payload hung on a degradation notice by a version-skewed emitter", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", {
        phase: "running",
        structured: false,
        reason: "no transcript path",
        detail: "watcher gave up after 3 retries",
        exitCode: 2,
      })],
      SESSION,
    );
    expect(logOf(message)).toMatchObject({
      level: "warn",
      lines: [{ key: "session.transcript.log.structureLost", values: { reason: "no transcript path." } }],
    });
    // The reason stays in the sentence and is not repeated in the body; everything else survives.
    const body = logOf(message).body as string;
    expect(body).toContain("watcher gave up after 3 retries");
    expect(body).toContain("exit code 2");
    expect(body).not.toContain("no transcript path");
  });

  it("uses the bare wording when a degradation notice carries no reason at all", () => {
    // i18next leaves `{{reason}}` on screen when nothing is supplied, so a sentence with an empty
    // slot would render the braces. Four keys rather than two is what avoids that.
    const [message] = eventsToMessages([evt(0, "status", { phase: "running", structured: false })], SESSION);
    expect(logOf(message).lines).toEqual([{ key: "session.transcript.log.structureLostBare" }]);
  });

  /*
   * The clutter this view was cleaned up to remove, arriving from the one path the clean-up missed.
   * A live `claude` turn sends five to nine of these; the adapter turns every system subtype into a
   * phase, and every phase but `result` used to be drawn.
   */
  it("draws nothing for the thinking heartbeat, however many arrive", () => {
    const messages = eventsToMessages(
      [
        evt(0, "status", { phase: "thinking_tokens" }),
        evt(1, "status", { phase: "thinking_tokens" }),
        evt(2, "status", { phase: "thinking_tokens" }),
        evt(3, "assistant_text", { text: "done" }),
      ],
      SESSION,
    );
    // One message, the answer. Not four, three of them saying `[status] thinking_tokens`.
    expect(messages).toHaveLength(1);
    expect(firstPart(messages[0]!)).toMatchObject({ type: "text" });
  });

  it("files a heartbeat that carries words at debug, rather than losing the words", () => {
    // No emitter does this today. The rule is written so that if one starts, the words are kept and
    // are one notch away rather than swallowed by the phase name.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "thinking_tokens", detail: "1024 tokens" })],
      SESSION,
      "debug",
    );
    expect(logOf(message)).toMatchObject({
      level: "debug",
      lines: [{ key: "session.transcript.log.thinkingTokens" }],
      body: "1024 tokens",
    });
  });

  it("still draws a heartbeat phase that carries a degradation notice", () => {
    // The `structured` exception: #93's notice has a reason a reader needs, and filing it at the
    // heartbeat's own tier because of the phase it happens to share would hide it by default.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "thinking_tokens", structured: false, reason: "unknown shape" })],
      SESSION,
    );
    expect(logOf(message)).toEqual({
      level: "warn",
      kind: "status",
      lines: [{ key: "session.transcript.log.structureLost", values: { reason: "unknown shape." } }],
    });
  });

  /*
   * The rest of the wall, and the reason the heartbeat clause became a general rule. `status` is
   * also the wire's unknown-event bucket, so an ordinary `claude` turn stamps a row with each
   * system subtype it sends - and this repo runs hooks, so the `hook_started`/`hook_response` pair
   * arrives per hook per turn.
   */
  it("draws nothing for the vendor's own machinery, whatever it calls it", () => {
    const messages = eventsToMessages(
      [
        evt(0, "status", { phase: "init" }),
        evt(1, "status", { phase: "hook_started" }),
        evt(2, "status", { phase: "hook_response" }),
        // Not a name this build has heard of. A list of subtypes to hide would draw this one and be
        // amended after somebody saw it; the rule is about what the frame carries, so it does not.
        evt(3, "status", { phase: "some_subtype_from_a_later_release" }),
        evt(4, "assistant_text", { text: "done" }),
      ],
      SESSION,
    );
    expect(messages).toHaveLength(1);
    expect(firstPart(messages[0]!)).toMatchObject({ type: "text" });
  });

  /**
   * These two used to need an exception list (`KEPT_BARE_PHASES`) carved out of the suppression
   * rule, because the rule was "a frame that says only its own name is not drawn" and for these
   * the name *is* the event. On a ladder they need no exception: they are `info`, so they are
   * drawn, and the reason they are drawn is a level rather than a membership.
   */
  it("draws the bare phases where the name is the event, without an exception list", () => {
    const messages = eventsToMessages(
      [evt(0, "status", { phase: "compact_summary" }), evt(1, "status", { phase: "exited", exitCode: 1 })],
      SESSION,
    );
    expect(messages).toHaveLength(2);
    expect(logOf(messages[0]!)).toMatchObject({
      level: "info",
      lines: [{ key: "session.transcript.log.compactSummary" }],
    });
    // And `exitCode` finally lands somewhere. The old shape had no field for it, so the end of a
    // session read `[status] exited` and the code was on the wire and nowhere else.
    expect(logOf(messages[1]!)).toMatchObject({
      level: "info",
      lines: [{ key: "session.transcript.log.exited" }],
      body: "exit code 1",
    });
  });

  it("puts a terminal-died warning at warn, with the reason a reader can act on", () => {
    // `reason` without `structured` is what `pty` sends when a terminal's output stream ends. It
    // used to render as a bare `[status] running`: the converter copied the reason and the only
    // renderer that read one was gated on a flag this event does not set.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "running", reason: "this terminal's output stream ended; stop it and rebind" })],
      SESSION,
    );
    // No label for `running`, so the vendor's own word is the head - but the **reason is on the
    // line**, not behind the disclosure. `reason` is a sentence somebody composed for exactly this
    // moment; making a reader click for "stop it and rebind" is the defect this row already had.
    expect(logOf(message)).toEqual({
      level: "warn",
      kind: "status",
      lines: [],
      phase: "running",
      note: "this terminal's output stream ended; stop it and rebind",
    });
  });

  /**
   * The same string one tier down, where it stays behind the disclosure.
   *
   * A warning is the case where interrupting the reader is the point; at `debug` a paragraph per row
   * is the wall this whole change removes. Same field on the wire, two placements, decided by level
   * alone — see {@link CadreLogData.note}.
   */
  it("keeps the prose behind the disclosure below warn", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "capability", message: "this agent offered no reject-once option" })],
      SESSION,
      "debug",
    );
    expect(logOf(message)).toMatchObject({
      level: "debug",
      body: "this agent offered no reject-once option",
    });
    expect(logOf(message).note).toBeUndefined();
  });

  /**
   * **The body is lossless by subtraction, not by a list of fields.**
   *
   * The first version of `statusBody` read five named keys, which closed the four defects it was
   * written for and left the identical defect open for every other field on the wire — `mode`'s
   * `currentModeId`, `vendor_version`'s `version` and `raw`, and anything a newer daemon sends. This
   * is the case that would have caught that, and it is written against a field nobody has named.
   */
  it("keeps a field this build has never heard of, rather than dropping it", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "mode", currentModeId: "acceptEdits", availableModes: ["plan", "acceptEdits"] })],
      SESSION,
      "debug",
    );
    const body = logOf(message).body as string;
    expect(body).toContain('"currentModeId": "acceptEdits"');
    expect(body).toContain('"availableModes"');
    // ...and never the two keys that are already drawn elsewhere.
    expect(body).not.toContain('"phase"');
  });

  it("draws no disclosure for a status that genuinely carries nothing else", () => {
    const [message] = eventsToMessages([evt(0, "status", { phase: "hook_started" })], SESSION, "debug");
    // `{}` would render as two visible characters behind an arrow, which is worse than no arrow.
    expect(logOf(message).body).toBeUndefined();
  });

  it("joins a reason and a message rather than silently dropping one", () => {
    // No emitter sends both today. Picking one would be how the next emitter's words go missing.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "wire_drift", reason: "shape moved", message: "at turn/completed" })],
      SESSION,
    );
    expect(logOf(message).note).toBe("shape moved at turn/completed");
  });

  it("keeps the recovery too, so a stale warning is not the last word", () => {
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "running", structured: true, reason: "transcript is being read after all" })],
      SESSION,
    );
    // `info`, not `warn`: a view that has recovered is news, not a problem.
    expect(logOf(message)).toEqual({
      level: "info",
      kind: "status",
      lines: [{
        key: "session.transcript.log.structureBack",
        values: { reason: "transcript is being read after all." },
      }],
    });
  });

  it("reads an ACP note out of `message`, which no renderer has ever looked at", () => {
    // `cadre-acp` puts its `capability` and `approval` notes in `message` rather than `detail`, so
    // the old rule saw a frame that "said only its own name" and dropped both without trace.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "capability", message: "this agent offered no reject-once option" })],
      SESSION,
      "debug",
    );
    expect(logOf(message)).toMatchObject({
      level: "debug",
      phase: "capability",
      body: "this agent offered no reject-once option",
    });
  });

  /**
   * `vendor_version`'s level comes off its own verdict, and `ahead` is the case that matters: it is
   * "the expected state most of the time - vendors ship weekly and we do not" (`version.rs`), so
   * warning on it would open every session with a warning nobody can act on.
   */
  it("takes a vendor_version row's level from its drift verdict", () => {
    const drifts = ["recorded", "ahead", "behind", "unknown"] as const;
    const levels = drifts.map((drift) => {
      const [message] = eventsToMessages(
        [evt(0, "status", { phase: "vendor_version", vendor: "claude", drift })],
        SESSION,
        "trace",
      );
      return logOf(message).level;
    });
    expect(levels).toEqual(["debug", "debug", "warn", "warn"]);
  });

  it("names the destination when a rebind restarts the agent, and keeps what it lost", () => {
    const [message] = eventsToMessages(
      [
        evt(0, "binding_changed", {
          conversationId: "c-1",
          tier: "T1",
          from: { vendor: "claude", mode: "sdk", model: "sonnet" },
          to: { vendor: "claude", mode: "sdk", model: "opus" },
          restarted: true,
          lost: ["replay buffer"],
        }),
      ],
      SESSION,
    );
    // Not the inert `unknown` part the exhaustive default would produce: a T1 rebind restarts the
    // process, so it has to be legible at the point in the scrollback where it happened.
    //
    // And not a `status` either, which is what it used to be: that drew the whole from/to pair as
    // JSON under a `[status]` marker. The destination and what the move cost are the two things
    // kept; the tier and the origin are dropped rather than folded away.
    //
    // Two `lines`, and that is why `lines` is an array: a translator needs "lost X" as its own
    // sentence rather than as a fragment glued onto the end of another one.
    expect(logOf(message)).toEqual({
      level: "info",
      kind: "binding_changed",
      lines: [
        { key: "session.transcript.bindingRestarted", values: { target: "opus" } },
        { key: "session.transcript.bindingLost", values: { lost: "replay buffer" } },
      ],
    });
  });

  it("says switched, not restarted, for a T0 rebind, and omits an empty `lost`", () => {
    const [message] = eventsToMessages(
      [evt(0, "binding_changed", { tier: "T0", to: { model: "haiku" }, restarted: false, lost: [] })],
      SESSION,
    );
    expect(keysOf(message)).toEqual(["session.transcript.bindingSwitchedModel"]);
    expect(logOf(message).lines[0].values).toEqual({ target: "haiku" });
    // `lost: []` is the ordinary case; rendering it would invite the reader to ask what was lost.
    expect(keysOf(message)).not.toContain("session.transcript.bindingLost");
  });

  it("falls back to the mode when a rebind carries no model, and says so", () => {
    const [message] = eventsToMessages([evt(0, "binding_changed", { tier: "T1", to: { mode: "pty" }, restarted: true })], SESSION);
    // The key is the load-bearing half: "switched model to pty" would name a mode as a model. A
    // restart picks `bindingRestarted`, which says neither.
    expect(logOf(message).lines).toEqual([
      { key: "session.transcript.bindingRestarted", values: { target: "pty" } },
    ]);
  });

  it("keeps a mode-only rebind off the model wording when it did not restart", () => {
    const [message] = eventsToMessages(
      [evt(0, "binding_changed", { tier: "T0", to: { mode: "pty" }, restarted: false })],
      SESSION,
    );
    expect(keysOf(message)).toEqual(["session.transcript.bindingSwitched"]);
  });

  it("carries the name of whoever asked for the rebind", () => {
    const [message] = eventsToMessages(
      [evt(0, "binding_changed", { tier: "T0", to: { model: "opus" }, restarted: false, by: { userId: "u-1", name: "Ada" } })],
      SESSION,
    );
    expect(logOf(message).lines).toEqual([
      { key: "session.transcript.bindingSwitchedModelBy", values: { target: "opus", who: "Ada" } },
    ]);
  });

  /**
   * The unattributed case, which is not an error state: an archive written before `by` existed has
   * no actor, and neither does a rebind whose connection never identified itself. The row picks the
   * sentence that claims nobody rather than carrying an empty actor into one that does.
   */
  it("picks the unattributed sentence for a rebind that names nobody", () => {
    const [message] = eventsToMessages([evt(0, "binding_changed", { tier: "T0", to: { model: "opus" }, restarted: false })], SESSION);
    expect(keysOf(message)).toEqual(["session.transcript.bindingSwitchedModel"]);
    expect(logOf(message).lines[0].values).not.toHaveProperty("who");
  });

  /**
   * A rebind that named neither a model nor a mode, whose stand-in is itself prose.
   *
   * The key goes in `keyValues` rather than `values` so the renderer translates "a new binding"
   * before interpolating it. Passing the English through would put an untranslated fragment in the
   * middle of a translated sentence, which is worse than either.
   */
  it("hands the renderer a key, not English, for an unnamed rebind target", () => {
    const [message] = eventsToMessages([evt(0, "binding_changed", { tier: "T0", to: {}, restarted: false })], SESSION);
    expect(logOf(message).lines).toEqual([{
      key: "session.transcript.bindingSwitched",
      values: {},
      keyValues: { target: "session.transcript.bindingUnnamed" },
    }]);
  });

  /**
   * **A raw user id is not a name.** The daemon resolves one before the event is written, so an id
   * arriving with no display name beside it is a malformed emitter — and drawing `u-1` in a sentence
   * tells a reader nothing they can act on. Degrades to unattributed, which is honest, rather than
   * to the id, which only looks like information.
   */
  it("degrades to unattributed rather than rendering a bare user id", () => {
    const [message] = eventsToMessages(
      [evt(0, "binding_changed", { tier: "T0", to: { model: "opus" }, restarted: false, by: { userId: "u-1", name: "" } })],
      SESSION,
    );
    expect(keysOf(message)).toEqual(["session.transcript.bindingSwitchedModel"]);
    expect(JSON.stringify(logOf(message))).not.toContain("u-1");
  });

  it("renders reasoning as thinking, never as the assistant's answer", () => {
    const [message] = eventsToMessages([evt(0, "agent_thought_chunk", { text: "maybe the mutex" })], SESSION);
    // The distinction this asserts is the point: a reader scrolling back must be able to tell what
    // the agent concluded from what it merely considered. Reasoning must therefore *not* arrive as
    // a text part, which is what `assistant_text` produces and what a renderer shows as the answer.
    expect(firstPart(message)).not.toHaveProperty("text");
    // The segment is the bare string rather than `{ text }`: `ThinkingPart` renders a string as
    // prose and anything else through `prettyJson`, so a wrapper would draw a thought as JSON.
    expect(firstPart(message)).toMatchObject({ type: DATA_PART.thinking, data: { segments: ["maybe the mutex"] } });
  });

  /**
   * #236's plan fixture, kept for the coverage it brought - entries carrying only `content`, which
   * is what exercises the coercion defaults - but asserting the checklist part rather than the
   * step-count phase. The count did not go away; it moved into `PlanPart` as `[plan] done/total`.
   */
  it("carries a plan's entries through, filling in what a partial entry omits", () => {
    const entries = [{ content: "read the schema" }, { content: "fix the reply" }];
    const [message] = eventsToMessages([evt(0, "plan", { entries })], SESSION);
    expect(firstPart(message)).toEqual({
      type: DATA_PART.plan,
      data: {
        entries: [
          { content: "read the schema", priority: "medium", status: "pending" },
          { content: "fix the reply", priority: "medium", status: "pending" },
        ],
      },
    });
  });

  it("reports context occupancy, and omits cost when the vendor sent none", () => {
    // `debug`: occupancy is a *reading*, not an event. Nothing happened to the conversation when the
    // number moved, so it sits one notch below the tier for things a reader has to account for.
    const [message] = eventsToMessages([evt(0, "usage_update", { used: 1200, size: 200000 })], SESSION, "debug");
    expect(logOf(message)).toMatchObject({
      level: "debug",
      lines: [{ key: "session.transcript.log.usage", values: { used: "1200", size: "200000" } }],
    });
    // A missing price is not a price of zero.
    expect(logOf(message).body).not.toContain("cost");
  });

  it("carries cost when the vendor did send one", () => {
    const cost = { amount: 0.42, currency: "USD" };
    const [message] = eventsToMessages([evt(0, "usage_update", { used: 1, size: 2, cost })], SESSION, "debug");
    expect(logOf(message).body).toContain('"amount": 0.42');
  });

  it("maps transcript_line from either `text` or `raw`, keeping any parsed payload", () => {
    const messages = eventsToMessages(
      [
        evt(0, "transcript_line", { raw: "raw line" }),
        evt(1, "transcript_line", { text: "text line" }),
        evt(2, "transcript_line", { raw: "{}", parsed: { type: "unknown" } }),
      ],
      SESSION,
      "trace",
    );
    // `trace`, so this is the debug hatch it was always meant to be: the whole row is a raw payload,
    // it has no line of its own, and it does not appear at all until a reader asks for that tier.
    expect(logOf(messages[0])).toMatchObject({ level: "trace", body: "raw line" });
    expect(logOf(messages[1])).toMatchObject({ level: "trace", body: "text line" });
    // Nothing on the wire is discarded: `parsed` rides along under the text it came from.
    expect(logOf(messages[2]).body).toBe('{}\n\n{\n  "type": "unknown"\n}');
  });

  it("keeps a whitespace-only assistant_text, which the library then drops", () => {
    const messages = eventsToMessages([evt(0, "assistant_text", { text: "   " })], SESSION);
    expect(firstPart(messages[0])).toEqual({ type: "text", text: "   " });

    // `fromThreadMessageLike` removes assistant text parts that do not `trim()`. Nothing this
    // function does can prevent that; the id is still taken, because the run is joined first.
    const [thread] = toThreadMessages(messages);
    expect(thread.content).toHaveLength(0);
    expect(thread.id).toBe("s-1:0:0");
  });

  it("maps error to an inline data part rather than a terminal message status", () => {
    const messages = eventsToMessages(
      [evt(0, "assistant_text", { text: "before" }), evt(1, "error", { message: "spawn failed" })],
      SESSION,
    );
    // The message is on the **line**, not behind the disclosure, and this is the other of the two
    // exceptions to that rule: an error has nothing to unfold, and making a reader click to find
    // out what failed would be the worst possible application of it.
    expect(logOf(messages[1])).toEqual({
      level: "error",
      kind: "error",
      lines: [{ key: "session.transcript.log.error", values: { message: "spawn failed" } }],
    });
    // A message-level status would be dropped: only the first output of a run supplies one.
    expect((messages[1] as AnyMessage).status).toBeUndefined();
  });

  /** An error is the one row that survives every level, since `error` is the top of the ladder. */
  it("shows an error even when the reader asked for errors only", () => {
    const messages = eventsToMessages(
      [evt(0, "status", { phase: "compact_boundary", detail: "Conversation compacted" }), evt(1, "error", { message: "boom" })],
      SESSION,
      "error",
    );
    expect(messages).toHaveLength(1);
    expect(logOf(messages[0]!).level).toBe("error");
  });

  it("maps user_message to a user message with author attribution in metadata.custom", () => {
    const [message] = eventsToMessages([evt(0, "user_message", { userId: "u-1", name: "Ada", text: "go on" })], SESSION);
    expect(message).toMatchObject({
      role: "user",
      id: "s-1:0:0",
      metadata: { custom: { author: { userId: "u-1", name: "Ada" } } },
    });
    expect(firstPart(message)).toEqual({ type: "text", text: "go on" });
  });

  it("maps approval_resolved to an informational data part, keeping who decided", () => {
    const [message] = eventsToMessages(
      [evt(0, "approval_resolved", { requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow", scope: "once" })],
      SESSION,
    );
    // The **name**, never "You": a shared machine's scrollback is one set of bytes read by several
    // people, so "You approved" would render differently in each of their windows.
    expect(logOf(message)).toMatchObject({
      level: "info",
      kind: "approval_resolved",
      lines: [{
        key: "session.transcript.log.approvalAllowed",
        values: { who: "Ada", request: "r-1" },
      }],
      body: "scope: once",
    });
  });

  it("puts a local decider's name inside the localised unverified phrase (#893)", () => {
    const [approval] = eventsToMessages(
      [evt(0, "approval_resolved", {
        requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow", scope: "once", origin: "local",
      })],
      SESSION,
    );
    const [answer] = eventsToMessages(
      [evt(0, "question_answered", {
        requestId: "q-1", userId: "u-1", name: "Ada", outcome: "skipped", answers: [], origin: "local",
      })],
      SESSION,
      // An answer's row is `trace` (the card is its live surface), so ask for every level.
      "trace",
    );
    const who = { key: "common.attribution.localUnverified", values: { name: "Ada" } };
    expect(logOf(approval!).lines).toEqual([
      { key: "session.transcript.log.approvalAllowed", values: { request: "r-1" }, keyValues: { who } },
    ]);
    expect(logOf(answer!).lines).toEqual([
      { key: "session.transcript.log.questionSkipped", values: { request: "q-1" }, keyValues: { who } },
    ]);
  });

  it("says denied for a denial, rather than interpolating the decision into one sentence", () => {
    // Two keys, because a translator needs each verb in its own sentence - the same reason the
    // rebind rows have six rather than one with the tier spliced in.
    const [message] = eventsToMessages(
      [evt(0, "approval_resolved", { requestId: "r-2", userId: "u-1", name: "Ada", decision: "deny" })],
      SESSION,
    );
    expect(keysOf(message)).toEqual(["session.transcript.log.approvalDenied"]);
  });

  it("falls back through name, then id, then `?` for an approval nobody is attached to", () => {
    // An auto-allow from a stored rule really has nobody, and it must not read as a bug.
    const anonymous = eventsToMessages([evt(0, "approval_resolved", { requestId: "r-3", decision: "allow" })], SESSION);
    expect(logOf(anonymous[0]!).lines[0].values).toMatchObject({ who: "?" });
    const byId = eventsToMessages(
      [evt(0, "approval_resolved", { requestId: "r-4", userId: "u-9", decision: "allow" })],
      SESSION,
    );
    expect(logOf(byId[0]!).lines[0].values).toMatchObject({ who: "u-9" });
  });

  /*
    #1417: in no-approval mode every tool call put "<tool> requested approval" and "<who> approved"
    in the chat. The gate's own answers say `automatic: true`; the pair drops below the default
    level, together, while a reader who asks for `debug` still sees both - with the name.
  */
  it("keeps a request the gate allowed by itself, and its answer, out of the default view", () => {
    const events = [
      evt(0, "permission_request", { requestId: "toolu_1", tool: "Read", input: { file_path: "README.md" } }),
      evt(1, "approval_resolved", {
        requestId: "toolu_1", userId: "u-1", name: "joker", decision: "allow", scope: "once", automatic: true,
      }),
      // A request somebody answered stays exactly where it was.
      evt(2, "permission_request", { requestId: "toolu_2", tool: "Bash", input: { command: "dir" } }),
      evt(3, "approval_resolved", { requestId: "toolu_2", userId: "u-1", name: "joker", decision: "allow", scope: "once" }),
    ];
    const byDefault = eventsToMessages(events, SESSION).map((m) => logOf(m));
    expect(byDefault.map((row) => [row.kind, row.level])).toEqual([
      ["permission_request", "info"],
      ["approval_resolved", "info"],
    ]);
    expect(JSON.stringify(byDefault)).not.toContain("toolu_1");

    const debug = eventsToMessages(events, SESSION, "debug").map((m) => logOf(m));
    expect(debug.map((row) => [row.kind, row.level])).toEqual([
      ["permission_request", "debug"],
      ["approval_resolved", "debug"],
      ["permission_request", "info"],
      ["approval_resolved", "info"],
    ]);
    expect(debug[1]!.lines[0]!.values).toMatchObject({ who: "joker" });
  });

  it("maps permission_request to an inert part with no interactive approval affordance", () => {
    const [message] = eventsToMessages(
      [evt(0, "permission_request", { requestId: "r-1", tool: "Bash", input: { command: "ls" } })],
      SESSION,
    );
    expect(logOf(message)).toMatchObject({
      level: "info",
      kind: "permission_request",
      lines: [{ key: "session.transcript.log.permissionRequest", values: { tool: "Bash" } }],
      body: '{\n  "command": "ls"\n}',
    });
    // §8.2: approvals stay in the pinned PermissionPrompt bar. No approval/interrupt part, ever.
    const serialized = JSON.stringify(message);
    expect(serialized).not.toContain('"approval"');
    expect(serialized).not.toContain('"interrupt"');
  });

  /**
   * A withdrawal is a line in the scrollback, not merely the disappearance of a button.
   *
   * The prompt going away says nothing at all to somebody reading back; "nobody answered, so it was
   * refused" is the fact they would otherwise have to guess at. It carries **no identity**, which is
   * the whole reason this is not an `approval_resolved`.
   */
  it("maps permission_withdrawn to an inert part that names no decider", () => {
    const [message] = eventsToMessages(
      [evt(0, "permission_withdrawn", { requestId: "r-1", cause: "expired", reason: "nobody answered within 600s" })],
      SESSION,
    );
    expect(logOf(message)).toMatchObject({
      level: "info",
      kind: "permission_withdrawn",
      lines: [{
        key: "session.transcript.log.withdrawn",
        values: { request: "r-1", reason: "nobody answered within 600s" },
      }],
      body: "cause: expired",
    });
    const serialized = JSON.stringify(message);
    expect(serialized).not.toContain('"userId"');
    expect(serialized).not.toContain('"decision"');
  });

  /**
   * The ACP v1 agent-activity kinds (#231), and the three different answers they got.
   *
   * `agent_thought_chunk` renders as the reasoning block the tail normalizers' statuses fold into,
   * so the SDK path and the transcript path look the same on screen; `plan` folds in place as the
   * protocol defines a plan as a replacement; `usage_update` is a session-level level rather than
   * scrollback content and renders nothing at all. Each is asserted rather than assumed, because
   * "renders nothing" and "was forgotten" are indistinguishable from the outside.
   */
  it("maps agent_thought_chunk onto the same thinking block a tail transcript produces", () => {
    const [message] = eventsToMessages([evt(0, "agent_thought_chunk", { text: "weighing two designs" })], SESSION);
    expect(firstPart(message)).toEqual({
      type: DATA_PART.thinking,
      data: { segments: ["weighing two designs"], startedAt: "2026-08-08T10:00:00Z", endedAt: "2026-08-08T10:00:00Z" },
    });
    // Byte-identical to what `claude_tail`/`codex_tail` emit for a thinking block, which is the
    // whole reason both kinds fold into one part rather than each getting one of its own.
    const [fromTail] = eventsToMessages([evt(0, "status", { phase: "thinking", detail: "weighing two designs" })], SESSION);
    expect(firstPart(message)).toEqual(firstPart(fromTail));
  });

  it("coalesces a contiguous run of thought chunks into one entry", () => {
    const messages = eventsToMessages(
      [
        evt(0, "agent_thought_chunk", { text: "first " }),
        evt(1, "agent_thought_chunk", { text: "second " }),
        evt(2, "agent_thought_chunk", { text: "third" }),
      ],
      SESSION,
    );
    // One row, not three: a streaming turn emits dozens of chunks and each would otherwise be its
    // own `[status] thinking` marker with a fragment of a sentence under it.
    expect(messages).toHaveLength(1);
    // One *step*, too: a chunk is a fragment of a thought, so it extends the step already open
    // rather than adding one - three steps here would misreport a sentence as three thoughts.
    expect(firstPart(messages[0])).toEqual({
      type: DATA_PART.thinking,
      data: { segments: ["first second third"], startedAt: "2026-08-08T10:00:00Z", endedAt: "2026-08-08T10:00:00Z" },
    });
    // The run keeps its *first* chunk's id, so an arriving token does not re-key the row.
    expect(idOf(messages[0])).toBe("s-1:0:0");
  });

  it("closes the thought run when the agent does anything else", () => {
    const messages = eventsToMessages(
      [
        evt(0, "agent_thought_chunk", { text: "before" }),
        evt(1, "tool_call", { toolCallId: "t-1", name: "Read" }),
        evt(2, "agent_thought_chunk", { text: "after" }),
      ],
      SESSION,
    );
    expect(messages).toHaveLength(3);
    expect(firstPart(messages[0])).toMatchObject({ data: { segments: ["before"] } });
    expect(firstPart(messages[2])).toMatchObject({ data: { segments: ["after"] } });
  });

  it("maps plan to a checklist part carrying every entry's status and priority", () => {
    const [message] = eventsToMessages(
      [
        evt(0, "plan", {
          entries: [
            { content: "read the spec", priority: "high", status: "completed" },
            { content: "write the code", priority: "medium", status: "in_progress" },
          ],
        }),
      ],
      SESSION,
    );
    expect(firstPart(message)).toEqual({
      type: DATA_PART.plan,
      data: {
        entries: [
          { content: "read the spec", priority: "high", status: "completed" },
          { content: "write the code", priority: "medium", status: "in_progress" },
        ],
      },
    });
  });

  it("folds a re-sent plan onto the row the turn's first plan created", () => {
    const messages = eventsToMessages(
      [
        evt(0, "plan", { entries: [{ content: "step one", priority: "medium", status: "pending" }] }),
        evt(1, "assistant_text", { text: "starting" }),
        evt(2, "plan", { entries: [{ content: "step one", priority: "medium", status: "completed" }] }),
      ],
      SESSION,
    );
    // Two messages, not three: the plan is a replacement, so the second one supersedes the first
    // in place rather than appending a near-identical checklist under it.
    expect(messages).toHaveLength(2);
    expect(firstPart(messages[0])).toEqual({
      type: DATA_PART.plan,
      data: { entries: [{ content: "step one", priority: "medium", status: "completed" }] },
    });
    expect(idOf(messages[0])).toBe("s-1:0:0");
  });

  it("keeps an emptied plan empty rather than treating it as no change", () => {
    const messages = eventsToMessages(
      [
        evt(0, "plan", { entries: [{ content: "step one", priority: "low", status: "pending" }] }),
        evt(1, "plan", { entries: [] }),
      ],
      SESSION,
    );
    expect(messages).toHaveLength(1);
    expect(firstPart(messages[0])).toEqual({ type: DATA_PART.plan, data: { entries: [] } });
  });

  it("starts a new plan row after a human turn, so each turn's plan sits in its own turn", () => {
    const messages = eventsToMessages(
      [
        evt(0, "plan", { entries: [{ content: "first turn", priority: "medium", status: "completed" }] }),
        evt(1, "user_message", { userId: "u-1", name: "Ada", text: "now do the other thing" }),
        evt(2, "plan", { entries: [{ content: "second turn", priority: "medium", status: "pending" }] }),
      ],
      SESSION,
    );
    expect(messages).toHaveLength(3);
    expect(firstPart(messages[0])).toMatchObject({ data: { entries: [{ content: "first turn" }] } });
    expect(firstPart(messages[2])).toMatchObject({ data: { entries: [{ content: "second turn" }] } });
  });

  it("coerces a malformed plan entry rather than handing the renderer a hole", () => {
    const [message] = eventsToMessages([evt(0, "plan", { entries: [{ content: "no status here" }, "junk"] })], SESSION);
    expect(firstPart(message)).toEqual({
      type: DATA_PART.plan,
      data: {
        entries: [
          { content: "no status here", priority: "medium", status: "pending" },
          { content: "", priority: "medium", status: "pending" },
        ],
      },
    });
  });

  /**
   * The one thing folding a plan must never do: retract a real plan because an event was malformed.
   * Coercing a non-list `entries` to `[]` would render "[plan] cleared", i.e. tell the reader the
   * agent abandoned its plan when what happened is that something upstream emitted rubbish.
   */
  it("degrades a plan whose entries are not a list instead of reporting the plan cleared", () => {
    const messages = eventsToMessages(
      [
        evt(0, "plan", { entries: [{ content: "step one", priority: "medium", status: "in_progress" }] }),
        evt(1, "plan", { entries: "not a list" }),
      ],
      SESSION,
      "trace",
    );
    expect(messages).toHaveLength(2);
    // The good plan is left exactly as it was, not emptied.
    expect(firstPart(messages[0])).toEqual({
      type: DATA_PART.plan,
      data: { entries: [{ content: "step one", priority: "medium", status: "in_progress" }] },
    });
    // `trace`, so the malformed payload is reachable without being in anybody's way - and asked for
    // explicitly here, since the default level withholds it.
    expect(logOf(messages[1])).toMatchObject({
      level: "trace",
      kind: "plan",
      lines: [{ key: "session.transcript.log.unknownKind", values: { kind: "plan" } }],
      body: '{\n  "entries": "not a list"\n}',
    });
  });

  /**
   * Occupancy is a level, so the row supersedes itself the way the plan does. #236's two usage tests
   * above still pass verbatim - a single update is a single row either way - and these pin the part
   * of the behaviour a single update cannot show.
   */
  it("folds repeated usage updates onto one row carrying the newest reading", () => {
    const messages = eventsToMessages(
      [
        evt(0, "usage_update", { used: 1200, size: 200000 }),
        evt(1, "usage_update", { used: 1350, size: 200000 }),
        evt(2, "usage_update", { used: 1480, size: 200000 }),
      ],
      SESSION,
      "debug",
    );
    expect(messages).toHaveLength(1);
    expect(logOf(messages[0])).toMatchObject({
      lines: [{ key: "session.transcript.log.usage", values: { used: "1480", size: "200000" } }],
    });
    expect(logOf(messages[0]).body).toContain('"used": 1480');
  });

  it("gives each turn its own occupancy row, since each turn has its own reading", () => {
    const messages = eventsToMessages(
      [
        evt(0, "usage_update", { used: 1200, size: 200000 }),
        evt(1, "user_message", { userId: "u-1", name: "Ada", text: "carry on" }),
        evt(2, "usage_update", { used: 4800, size: 200000 }),
      ],
      SESSION,
      "debug",
    );
    expect(messages).toHaveLength(3);
    expect(logOf(messages[0]).lines[0].values).toMatchObject({ used: "1200" });
    expect(logOf(messages[2]).lines[0].values).toMatchObject({ used: "4800" });
  });

  /**
   * The fold survives the rows being withheld, which is what stops the level from changing *which
   * turn* a reading belongs to.
   *
   * At `info` none of these three appears; the point is that lowering the level then yields one row
   * per turn rather than one row for the whole transcript. A fold that only ran when the row was
   * drawn would collapse the two turns' readings together the moment somebody looked.
   */
  it("folds per turn whether or not the rows are drawn", () => {
    const events = [
      evt(0, "usage_update", { used: 1200, size: 200000 }),
      evt(1, "usage_update", { used: 1350, size: 200000 }),
      evt(2, "user_message", { userId: "u-1", name: "Ada", text: "carry on" }),
      evt(3, "usage_update", { used: 4800, size: 200000 }),
    ];
    expect(eventsToMessages(events, SESSION).filter((m) => firstPart(m).type === DATA_PART.log)).toEqual([]);
    const shown = eventsToMessages(events, SESSION, "debug").filter((m) => firstPart(m).type === DATA_PART.log);
    expect(shown).toHaveLength(2);
    expect(logOf(shown[0]!).lines[0].values).toMatchObject({ used: "1350" });
    expect(logOf(shown[1]!).lines[0].values).toMatchObject({ used: "4800" });
  });

  /**
   * A rebind closes both folds, and it is a sharper boundary than a user turn.
   *
   * A T1 rebind **restarts the agent process**, so the context window it was filling is gone and the
   * next reading describes a fresh one; a T0 switch changes which model is answering. Folding across
   * that would overwrite the pre-restart row - which sits *above* the rebind line - so the
   * transcript would show the new process's occupancy before the restart that created it, and the
   * old agent's plan would be rewritten by its successor's.
   */
  it("closes the plan and usage folds at a rebind, which restarts what they describe", () => {
    const messages = eventsToMessages(
      [
        evt(0, "plan", { entries: [{ content: "old plan", priority: "medium", status: "in_progress" }] }),
        evt(1, "usage_update", { used: 190000, size: 200000 }),
        evt(2, "binding_changed", { tier: "T1", to: { mode: "pty" }, restarted: true }),
        evt(3, "plan", { entries: [{ content: "new plan", priority: "medium", status: "pending" }] }),
        evt(4, "usage_update", { used: 1000, size: 1000000 }),
      ],
      SESSION,
      "debug",
    );
    expect(messages).toHaveLength(5);
    // The pre-rebind rows still describe the agent that was replaced.
    expect(firstPart(messages[0])).toMatchObject({ data: { entries: [{ content: "old plan" }] } });
    expect(logOf(messages[1]!).lines[0].values).toMatchObject({ used: "190000" });
    // ...and the successor's readings are its own rows, after the rebind line.
    expect(firstPart(messages[3])).toMatchObject({ data: { entries: [{ content: "new plan" }] } });
    expect(logOf(messages[4]!).lines[0].values).toMatchObject({ used: "1000", size: "1000000" });
  });

  it("degrades an unknown event kind to an inert part instead of dropping it", () => {
    // A kind this build of `@cadre/protocol` does not know - a newer daemon on the other end.
    const rogue = {
      ...evt(0, "assistant_text", { x: 1 }),
      event: { kind: "future_kind", data: { x: 1 } },
    } as unknown as SessionEventMsg;
    const [message] = eventsToMessages([rogue], SESSION, "trace");
    expect(logOf(message)).toMatchObject({
      level: "trace",
      kind: "future_kind",
      lines: [{ key: "session.transcript.log.unknownKind", values: { kind: "future_kind" } }],
      body: '{\n  "x": 1\n}',
    });
  });

  /**
   * The other half of that: at the default level a kind nobody has classified is **not** drawn.
   *
   * Worth pinning because it is a real trade rather than an oversight. The old converter shouted
   * about an unknown kind, on the argument that vanishing is worse than noise; the ladder keeps it
   * reachable instead, one setting away, and the alternative - `trace` rows on screen by default -
   * is the wall this change exists to remove.
   */
  it("withholds an unknown event kind at the default level, without dropping it", () => {
    const rogue = {
      ...evt(0, "assistant_text", { x: 1 }),
      event: { kind: "future_kind", data: { x: 1 } },
    } as unknown as SessionEventMsg;
    expect(eventsToMessages([rogue], SESSION)).toEqual([]);
    expect(eventsToMessages([rogue], SESSION, "trace")).toHaveLength(1);
  });
});

/**
 * The centred time separators, and the four rules they are built out of.
 *
 * Every case here is about *where* a divider may go, never about how it reads: the converter emits
 * an instant and a flag, and `TimeDividerPart` is what turns those into words in the reader's own
 * locale and timezone. That split is deliberate — a divider is a rendering, so nothing about the
 * reader's clock may be baked into the message stream that feeds it.
 */
describe("eventsToMessages - time separators", () => {
  const NOON = "2026-08-08T12:00:00.000Z";
  /** Minutes after {@link NOON}, as an ISO instant. */
  const after = (minutes: number): string => new Date(Date.parse(NOON) + minutes * 60_000).toISOString();

  function dividers(messages: ConverterMessage[]): { at: string; dayChanged: boolean }[] {
    return messages
      .map((m) => firstPart(m))
      .filter((p) => p?.type === DATA_PART.timeDivider)
      .map((p) => p.data as { at: string; dayChanged: boolean });
  }

  it("says nothing between messages a minute apart", () => {
    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "start" }, NOON),
        evt(1, "assistant_text", { text: "on it" }, after(1)),
      ],
      SESSION,
    );
    expect(dividers(messages)).toEqual([]);
    expect(messages).toHaveLength(2);
  });

  /**
   * **An hour, not the half hour most chat apps use, and the reason is what a CADRE turn is.** In a
   * messaging app the gap between two messages is a person deciding to reply; here it is very often
   * an agent working — a build, a long test run, a permission prompt nobody has answered yet — and
   * those routinely run past thirty minutes inside a single turn. At half an hour the divider would
   * start appearing *inside* turns, which is exactly the thing it exists to distinguish from. An
   * hour is past anything one turn does by itself, so a gap that wide really does mean the reader
   * left and came back.
   */
  it("draws a divider once the gap passes an hour, and not a minute before", () => {
    const justUnder = eventsToMessages(
      [evt(0, "user_message", { text: "a" }, NOON), evt(1, "user_message", { text: "b" }, after(59))],
      SESSION,
    );
    expect(dividers(justUnder)).toEqual([]);

    const justOver = eventsToMessages(
      [evt(0, "user_message", { text: "a" }, NOON), evt(1, "user_message", { text: "b" }, after(61))],
      SESSION,
    );
    expect(dividers(justOver)).toEqual([{ at: after(61), dayChanged: false }]);
  });

  /**
   * The calendar day is its own trigger, independent of the gap, because "yesterday" is a fact a
   * reader wants even when only twenty minutes of it elapsed — two messages ten minutes either side
   * of midnight are not a continuous run, however close together they are.
   */
  /**
   * Built from the **local** calendar rather than from two UTC instants, because the rule under test
   * is a local one — a boundary at `2026-08-09T00:00Z` is mid-morning in Shanghai and mid-evening in
   * New York, and hardcoding it would make this pass or fail on where the machine is. Two readers of
   * the same archive genuinely should see the divider in different places, which is the whole reason
   * the converter answers this question in the reader's own timezone.
   */
  it("draws a divider when the calendar day changes, however small the gap", () => {
    const midnight = new Date(2026, 7, 9, 0, 0, 0, 0);
    const late = new Date(midnight.getTime() - 5 * 60_000);
    const early = new Date(midnight.getTime() + 5 * 60_000);
    // Preconditions, so a timezone with a midnight DST jump fails here saying why rather than
    // failing below looking like the rule is broken.
    expect(late.getDate()).not.toBe(early.getDate());
    expect(early.getTime() - late.getTime()).toBeLessThan(TIME_DIVIDER_GAP_MS);

    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "late" }, late.toISOString()),
        evt(1, "assistant_text", { text: "early" }, early.toISOString()),
        // The prompt that comes back after the answer — the only thing a divider measures from and
        // the only thing it sits above. See the "separates the answer" case below.
        evt(2, "user_message", { text: "and the morning" }, early.toISOString()),
      ],
      SESSION,
    );
    expect(dividers(messages)).toEqual([{ at: early.toISOString(), dayChanged: true }]);
  });

  /**
   * **Nothing above the first message, and that is a decision rather than an omission.** A separator
   * separates, and above the first message there is nothing on the other side of it to separate
   * from. The alternative — a "Today" on every transcript — puts a row that says nothing at the top
   * of the common case, a session being read while it runs.
   */
  it("puts nothing above the first message", () => {
    const messages = eventsToMessages([evt(0, "user_message", { text: "hello" }, NOON)], SESSION);
    expect(dividers(messages)).toEqual([]);
    expect(messages).toHaveLength(1);
  });

  /**
   * **What counts as a message, and why a tool call is not one.**
   *
   * A divider is only ever considered above somebody's *words* — a `user_message` or an
   * `assistant_text`. Everything else an agent emits is machinery: a status row, a plan, a usage
   * reading, and above all a tool call and its result, which can be an hour apart on a slow build.
   * If those anchored dividers, a long `Bash` would get one wedged between the call and its own
   * output, which is not two runs of conversation but one thing cut in half.
   */
  it("never separates a tool call from its own result, however long the call ran", () => {
    const messages = eventsToMessages(
      [
        evt(0, "assistant_text", { text: "building" }, NOON),
        evt(1, "tool_call", { toolCallId: "t-1", name: "Bash", input: { command: "cargo build" } }, after(1)),
        evt(2, "status", { phase: "running" }, after(30)),
        evt(3, "tool_result", { toolCallId: "t-1", output: "done" }, after(90)),
      ],
      SESSION,
    );
    expect(dividers(messages)).toEqual([]);
  });

  /**
   * **A divider sits above a human turn and nowhere else.** The agent's own words never carry one:
   * a clock on that side reads as the agent's time, and the round header directly above already
   * says when the turn ended ("done 14:32"), so a second one would be the same fact twice.
   *
   * This case used to be the reverse — a divider under the answer that followed a long tool call —
   * and the *reader* coming back after that call is what replaced it. `TIME_DIVIDER_GAP_MS` is the
   * same hour either way; what changed is which message it is measured from.
   */
  it("separates a prompt that follows a long tool run from the run itself", () => {
    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "build it" }, NOON),
        evt(1, "tool_call", { toolCallId: "t-1", name: "Bash", input: {} }, after(1)),
        evt(2, "tool_result", { toolCallId: "t-1", output: "done" }, after(90)),
        evt(3, "assistant_text", { text: "the build is green" }, after(91)),
        evt(4, "user_message", { text: "what next?" }, after(92)),
      ],
      SESSION,
    );
    expect(dividers(messages)).toEqual([{ at: after(92), dayChanged: false }]);
  });

  /**
   * A run of a dozen parts inside one second is one moment, not twelve — the divider is attached to
   * the run's opening words and nothing inside it can produce a second one.
   */
  it("splits a burst of parts no more than once", () => {
    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "go" }, NOON),
        evt(1, "user_message", { text: "much later" }, after(120)),
        evt(2, "assistant_text", { text: "one" }, after(120)),
        evt(3, "assistant_text", { text: "two" }, after(120)),
        evt(4, "assistant_text", { text: "three" }, after(120)),
      ],
      SESSION,
    );
    expect(dividers(messages)).toEqual([{ at: after(120), dayChanged: false }]);
  });

  /**
   * **Somebody's words directly under every divider — not merely "not another divider".**
   *
   * The weaker form of this assertion is the trap: a divider followed by a status row, a plan or a
   * tool call satisfies "no two in a row" while still being a separator that announces a run and
   * then does not open one. So the claim is the strong one — a `text` part, which is what a
   * `user_message` and an `assistant_text` produce and what no `data-*` aside can be — and it is
   * checked against a stream that deliberately mixes machinery in between.
   */
  it("always puts somebody's words directly after a divider", () => {
    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "a" }, NOON),
        evt(1, "status", { phase: "compacting" }, after(119)),
        evt(2, "user_message", { text: "b" }, after(120)),
        evt(3, "plan", { entries: [{ content: "one" }] }, after(121)),
        evt(4, "user_message", { text: "c" }, after(300)),
      ],
      SESSION,
    );
    const types = messages.map((m) => firstPart(m)?.type);
    types.forEach((type, index) => {
      if (type !== DATA_PART.timeDivider) return;
      expect(index).toBeLessThan(types.length - 1);
      expect(types[index + 1]).toBe("text");
      expect(firstPart(messages[index + 1]).text.trim().length).toBeGreaterThan(0);
    });
    expect(dividers(messages)).toHaveLength(2);
  });

  /**
   * A whitespace-only `assistant_text` is dropped by the library before it is ever drawn, so
   * anchoring on one would leave a divider timestamped from a message the reader never sees — the
   * one way this design could produce a divider with nothing under it.
   */
  it("does not anchor on a message with no words in it", () => {
    const messages = eventsToMessages(
      [
        evt(0, "user_message", { text: "a" }, NOON),
        evt(1, "user_message", { text: "   " }, after(120)),
        evt(2, "user_message", { text: "really here" }, after(121)),
      ],
      SESSION,
    );
    // Two hours pass before the blank turn, and it earns nothing: a prompt that trims empty is a
    // message `fromThreadMessageLike` drops, so a divider dated from it would sit above nothing.
    // The real prompt after it measures from the last one that *did* say something.
    expect(dividers(messages)).toEqual([{ at: after(121), dayChanged: false }]);
  });

  /** A divider takes an id outside `makeId`'s namespace, so it cannot renumber the messages. */
  it("numbers the messages as though no divider existed", () => {
    const events = [evt(0, "user_message", { text: "a" }, NOON), evt(1, "user_message", { text: "b" }, after(120))];
    const withDivider = eventsToMessages(events, SESSION);
    expect(withDivider.map(idOf)).toEqual(["s-1:0:0", "cadre-time:s-1:1", "s-1:1:0"]);
  });

  /**
   * Two `seq` spaces can meet in one array - a cached copy drawn ahead of a live ring the daemon has
   * since renumbered from 0 - and both can put a divider above the same `seq`. The second would be a
   * duplicate message key, so it is the one skipped.
   */
  it("never mints the same divider id twice", () => {
    const events = [
      evt(0, "user_message", { text: "a" }, NOON),
      evt(1, "user_message", { text: "b" }, after(120)),
      evt(1, "user_message", { text: "c" }, after(240)),
    ];
    const ids = eventsToMessages(events, SESSION).map(idOf);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id?.startsWith("cadre-time:"))).toEqual(["cadre-time:s-1:1"]);
  });
});

/**
 * Thinking is not a kind of its own - it arrives as `status { phase: "thinking" }`, one event per
 * block, and one message per event put a dozen `[status] thinking …` rows between two sentences of
 * conversation. These pin the gathering that replaced that, and the boundaries it must respect.
 */
describe("eventsToMessages - thinking runs", () => {
  it("gathers a contiguous run into one message, keeping the first event's id", () => {
    const messages = eventsToMessages(
      [thought(3, "weigh two designs"), thought(4, "the second one is cheaper"), thought(5, "go")],
      SESSION,
    );
    expect(messages).toHaveLength(1);
    expect(idOf(messages[0])).toBe("s-1:3:0");
    expect(firstPart(messages[0])).toEqual({
      type: DATA_PART.thinking,
      data: { segments: ["weigh two designs", "the second one is cheaper", "go"], startedAt: "2026-08-08T10:00:00Z", endedAt: "2026-08-08T10:00:00Z" },
    });
  });

  it("spans the run, so the collapsed row can say how long the reasoning took", () => {
    const messages = eventsToMessages(
      [thought(0, "a", "2026-08-08T10:00:00Z"), thought(1, "b", "2026-08-08T10:00:04Z")],
      SESSION,
    );
    expect(firstPart(messages[0]).data).toMatchObject({ startedAt: "2026-08-08T10:00:00Z", endedAt: "2026-08-08T10:00:04Z" });
  });

  /** Contiguous, so reasoning is never spliced across the work it was reasoning about. */
  it("closes the run on anything that is not another thought", () => {
    const messages = eventsToMessages(
      [
        thought(0, "before"),
        evt(1, "tool_call", { toolCallId: "t-1", name: "Read" }),
        thought(2, "after"),
        evt(3, "status", { phase: "compacting", detail: "context compacted" }),
        thought(4, "later"),
      ],
      SESSION,
    );
    const thinking = messages.filter((m) => firstPart(m).type === DATA_PART.thinking);
    expect(thinking).toHaveLength(3);
    expect(thinking.map((m) => firstPart(m).data.segments)).toEqual([["before"], ["after"], ["later"]]);
    // Everything around a run keeps the id it would have had on its own.
    expect(messages.map(idOf)).toEqual(["s-1:0:0", "s-1:1:0", "s-1:2:0", "s-1:3:0", "s-1:4:0"]);
  });

  /**
   * Defect #93's notice says a chat view will never receive anything. Folding it into a collapsed
   * block would hide the one status a reader has to actually read, so it stays a status.
   */
  it("never swallows a degraded thinking status", () => {
    const messages = eventsToMessages(
      [evt(0, "status", { phase: "thinking", detail: "x", structured: false, reason: "terminal bytes only" })],
      SESSION,
    );
    // A `warn` log row carrying the notice's own prose, not a thinking block: `structured` is
    // checked before the phase precisely so the flag wins over the phase it happens to ride on.
    // The thinking text is kept behind the disclosure rather than lost with the block it did not
    // join - which it was, until an independent review found this branch skipping `statusBody`.
    expect(logOf(messages[0])).toEqual({
      level: "warn",
      kind: "status",
      lines: [{
        key: "session.transcript.log.structureLost",
        values: { reason: "terminal bytes only." },
      }],
      body: "x",
    });
  });

  /**
   * A gathered thought emits no message but still consumes an id, so a run's boundaries never show
   * up in the ids of messages around it. Here two events share a `seq` - which `insertBySeq`
   * permits (see the reconnect test) - and the notice's id has to survive a late arrival that turns
   * the thought in front of it from a continuation into a run head.
   */
  it("does not renumber its neighbours when a late event splits a run", () => {
    const run = [thought(0, "a"), thought(2, "b"), evt(2, "status", { phase: "compacting", detail: "context compacted" })];
    const before = eventsToMessages(run, SESSION);
    expect(before.map(idOf)).toEqual(["s-1:0:0", "s-1:2:1"]);

    const split = [run[0], evt(1, "assistant_text", { text: "aside" }), run[1], run[2]];
    const after = eventsToMessages(split, SESSION);
    expect(after.map(idOf)).toEqual(["s-1:0:0", "s-1:1:0", "s-1:2:0", "s-1:2:1"]);
  });

  /**
   * `structured` is tested for presence, not for being a boolean: a version-skewed one still means
   * "this session is degraded", and a notice that renders oddly beats a notice that vanishes.
   */
  it("keeps a thinking status out of the block whatever shape structured arrives in", () => {
    const messages = eventsToMessages([evt(0, "status", { phase: "thinking", detail: "x", structured: "false" })], SESSION);
    // Not a thinking block. `structureRow` narrows a non-boolean `structured` away, so this lands
    // on the ordinary status path: `thinking` has no label, so it draws its own phase with the
    // detail behind the disclosure. A visibly odd row beats a silently swallowed notice.
    expect(logOf(messages[0])).toMatchObject({ kind: "status", lines: [], phase: "thinking", body: "x" });
  });

  it("leaves a thinking status with something behind it as a plain log row", () => {
    // A non-string fails `thinkingPiece`, so it does not join the block - but it is a payload a
    // reader can see, so it is kept rather than swallowed by the phase name. `info`, by the
    // unlisted-with-a-detail fallback, so it is drawn at the default level.
    const messages = eventsToMessages([evt(0, "status", { phase: "thinking", detail: { blocks: 2 } })], SESSION);
    expect(logOf(messages[0])).toMatchObject({ level: "info", phase: "thinking", body: '{\n  "blocks": 2\n}' });
  });

  /**
   * The old `saysOnlyItsName` rule, still doing its job - as a *level* now rather than as a
   * suppression.
   *
   * The phase says reasoning happened and the frame says nothing about it. It used to render as
   * `[status] thinking`, which is the same empty row as `[status] init` wearing a better name, and
   * `detail: "   "` is that row with a field that only makes it look occupied. Both now fall to
   * `debug` by the unlisted-and-bare fallback, so neither appears at the default level - and unlike
   * the old rule, both are still *reachable* by lowering it.
   */
  it("withholds a thinking status with nothing behind it, or nothing but spaces", () => {
    expect(eventsToMessages([evt(0, "status", { phase: "thinking" })], SESSION)).toEqual([]);
    expect(eventsToMessages([evt(0, "status", { phase: "thinking", detail: "   " })], SESSION)).toEqual([]);
    // Reachable rather than gone, which is the difference from the rule this replaced.
    expect(eventsToMessages([evt(0, "status", { phase: "thinking" })], SESSION, "debug")).toHaveLength(1);
  });

  /**
   * The boundary survives the row being suppressed.
   *
   * Reasoning resumed after the agent did something is a second thought, and the event that closed
   * the first is now one that draws nothing. The close happens on the *event* - `thinkingRun` is
   * cleared before the switch that decides what to emit - so this pins that the suppression did not
   * quietly move it into the emit.
   */
  it("still closes a run on a status it draws nothing for", () => {
    const messages = eventsToMessages(
      [thought(0, "before"), evt(1, "status", { phase: "hook_started" }), thought(2, "after")],
      SESSION,
    );
    const thinking = messages.filter((m) => firstPart(m).type === DATA_PART.thinking);
    expect(thinking.map((m) => firstPart(m).data.segments)).toEqual([["before"], ["after"]]);
  });
});

describe("eventsToMessages - tool call/result pairing", () => {
  it("emits a tool message that folds onto its call", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "file body" }),
      ],
      SESSION,
    );
    expect(messages[1]).toEqual({ role: "tool", toolCallId: "t-1", result: "file body", isError: false });

    const [thread] = toThreadMessages(messages);
    expect(thread.content).toHaveLength(1);
    expect(thread.content[0]).toMatchObject({ type: "tool-call", toolCallId: "t-1", toolName: "Read", result: "file body" });
  });

  /**
   * `TodoWrite` is drawn by the `plan` event the adapter emits beside it, so drawing the call too
   * puts the same checklist on screen twice - once as a checklist and once as a wall of JSON.
   */
  it("draws neither half of a TodoWrite pair, and still consumes the result", () => {
    const messages = eventsToMessages(
      [
        evt(0, "assistant_text", { text: "planning" }),
        evt(1, "tool_call", {
          toolCallId: "t-1",
          name: "TodoWrite",
          input: { todos: [{ content: "one", status: "pending", activeForm: "doing one" }] },
        }),
        evt(2, "plan", { entries: [{ content: "one", status: "pending", priority: "medium" }] }),
        evt(3, "tool_result", { toolCallId: "t-1", output: "Todos have been modified successfully" }),
      ],
      SESSION,
    );
    // The text and the plan, and nothing else - in particular no `{role: "tool"}` message, which
    // would reference a call part that is not in the array.
    expect(messages).toHaveLength(2);
    expect(firstPart(messages[0])).toMatchObject({ type: "text", text: "planning" });
    expect(firstPart(messages[1])).toMatchObject({ type: DATA_PART.plan });
    expect(JSON.stringify(messages)).not.toContain("TodoWrite");
  });

  /**
   * A Codex code-mode cell (`exec`) whose tools are drawn as rows of their own — here a patch,
   * normalized from the rollout's `FileChange` item — is not drawn a second time as "Used exec". A
   * live session never shows the cell (the app-server sends no event for it), so this is also what
   * makes a mirrored session read like a live one.
   */
  it("hides a Codex exec cell whose tools have rows of their own, and keeps one whose tools do not", () => {
    const completed = "Script completed\nWall time 0.1 seconds\nOutput:\n";
    const cell = (seq: number, id: string, script: string) => evt(seq, "tool_call", { toolCallId: id, name: "exec", input: { input: script } });
    const messages = eventsToMessages(
      [
        // Hidden: only a patch, and it completed. Its item is the row.
        cell(0, "call_1", "text(await tools.apply_patch(…))"),
        evt(1, "tool_call", { toolCallId: "exec-a", name: "fileChange", input: { changes: [] } }),
        evt(2, "tool_result", { toolCallId: "exec-a", output: "completed" }),
        evt(3, "tool_result", { toolCallId: "call_1", output: completed }),
        // Hidden even though its command's item lands *after* the cell's output, which is the
        // ordinary order for a command (measured): the decision never depends on where items fall.
        cell(4, "call_2", "text((await tools.exec_command({cmd: 'pnpm test'})).output)"),
        evt(5, "tool_result", { toolCallId: "call_2", output: `${completed}{"chunk_id":"a3d830","wall_time_seconds":0.1,"exit_code":0,"output":"ok"}` }),
        evt(6, "tool_call", { toolCallId: "exec-b", name: "commandExecution", input: { command: "pnpm test" } }),
        evt(7, "tool_result", { toolCallId: "exec-b", output: "ok" }),
        // Kept: a patch that failed verification left no item, so the cell is the only trace.
        cell(8, "call_3", "text(await tools.apply_patch(…))"),
        evt(9, "tool_result", { toolCallId: "call_3", output: "Script failed\nWall time 0.0 seconds\nOutput:\n\nScript error: invalid patch" }),
        // Kept: `write_stdin` leaves no item of its own.
        cell(10, "call_4", "text(await tools.write_stdin({session_id: 4714, chars: ''}))"),
        evt(11, "tool_result", { toolCallId: "call_4", output: completed }),
        // Kept: the cell returned while its command was still running — the command's row comes
        // only when it ends, so until then this is the only place it is drawn.
        cell(12, "call_5", "text(await tools.exec_command({cmd: 'cargo build'}))"),
        evt(13, "tool_result", { toolCallId: "call_5", output: `${completed}{"session_id":11766,"output":"Compiling…"}` }),
        // Kept: it printed only `.output`, so nothing shows the command exited.
        cell(14, "call_6", "text((await tools.exec_command({cmd: 'cargo build'})).output)"),
        evt(15, "tool_result", { toolCallId: "call_6", output: `${completed}Compiling…` }),
        // Kept: `tools` aliased, so the script could call anything through `t`.
        cell(16, "call_7", "const t = tools; await tools.apply_patch(p); text(await t.write_stdin({}))"),
        evt(17, "tool_result", { toolCallId: "call_7", output: completed }),
        // Kept: the name in a string is not a call, parentheses or not.
        cell(18, "call_8", "text('tools.apply_patch()')"),
        evt(19, "tool_result", { toolCallId: "call_8", output: completed }),
        // Kept: a comment after `tools.` does not hide the poll beside the patch.
        cell(20, "call_9", "await tools.apply_patch(p); text((await tools./* poll */write_stdin({})).output)"),
        evt(21, "tool_result", { toolCallId: "call_9", output: completed }),
        // Kept: an `exit_code` the script printed itself is not a command's exit.
        cell(22, "call_10", "text({exit_code: 0}); text((await tools.exec_command({cmd: 'sleep 60'})).output)"),
        evt(23, "tool_result", { toolCallId: "call_10", output: `${completed}{"exit_code":0}\nstarted` }),
        // Kept: a loop can start more commands than it has call sites.
        cell(24, "call_11", "for (const cmd of a) text(await tools.exec_command({cmd}))"),
        evt(25, "tool_result", { toolCallId: "call_11", output: `${completed}{"chunk_id":"x","exit_code":0}` }),
      ],
      SESSION,
    );
    const calls = messages.flatMap((m) => parts(m)).filter((part) => part.type === "tool-call");
    expect(calls.map((part) => [part.toolCallId, part.toolName])).toEqual([
      ["exec-a", "fileChange"],
      ["exec-b", "commandExecution"],
      ["call_3", "exec"],
      ["call_4", "exec"],
      ["call_5", "exec"],
      ["call_6", "exec"],
      ["call_7", "exec"],
      ["call_8", "exec"],
      ["call_9", "exec"],
      ["call_10", "exec"],
      ["call_11", "exec"],
    ]);
  });

  it("pairs a reused cell id earliest-first, so a later failure is not what gets hidden", () => {
    const script = "text(await tools.apply_patch(…))";
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "call_x", name: "exec", input: { input: script } }),
        evt(1, "tool_call", { toolCallId: "call_x", name: "exec", input: { input: script } }),
        evt(2, "tool_result", { toolCallId: "call_x", output: "Script completed\nWall time 0.1 seconds\nOutput:\n" }),
        evt(3, "tool_result", { toolCallId: "call_x", output: "Script failed\nWall time 0.1 seconds\nOutput:\n\nScript error: boom" }),
      ],
      SESSION,
    );
    // The first completed and is hidden; the second failed and stays, carrying its own result.
    const [thread] = toThreadMessages(messages);
    const calls = (thread.content as readonly { type: string; result?: unknown }[]).filter((part) => part.type === "tool-call");
    expect(calls).toHaveLength(1);
    expect(String((calls[0] as { result?: unknown }).result)).toContain("Script error: boom");
  });

  it("answers a Codex web search whose result is written one line before its call", () => {
    // The rollout's own order (measured): the `WebSearch` item, then the `web_search_call`.
    const messages = eventsToMessages(
      [
        evt(0, "tool_result", { toolCallId: "ws_1", output: "", isError: false }),
        evt(1, "tool_call", { toolCallId: "ws_1", name: "web_search", input: { type: "search", query: "rust stable" } }),
      ],
      SESSION,
    );
    const calls = messages.flatMap((m) => parts(m)).filter((part) => part.type === "tool-call");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolCallId: "ws_1", toolName: "web_search", result: "" });
  });

  it("keeps an unpromoted TodoWrite visible even after a later one was promoted", () => {
    // The mixed case, and the reason the test is per call rather than "is there a plan anywhere":
    // one late success must not retroactively hide an earlier call whose own promotion failed.
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "TodoWrite", input: { todos: "malformed" } }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "ok" }),
        evt(2, "tool_call", {
          toolCallId: "t-2",
          name: "TodoWrite",
          input: { todos: [{ content: "one", status: "pending" }] },
        }),
        evt(3, "plan", { entries: [{ content: "one", status: "pending", priority: "medium" }] }),
        evt(4, "tool_result", { toolCallId: "t-2", output: "ok" }),
      ],
      SESSION,
    );
    const kinds = messages.flatMap((m) => parts(m).map((part) => part.type as string));
    expect(kinds.filter((k) => k === "tool-call")).toHaveLength(1);
    expect(kinds).toContain("data-cadre-plan");
  });

  it("draws a TodoWrite that no plan replaced, rather than deleting the list", () => {
    // The skew case: a daemon older than the `plan` emitter still sends the raw call, and hiding it
    // unconditionally would take the todos off the screen with nothing put in their place.
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", {
          toolCallId: "t-1",
          name: "TodoWrite",
          input: { todos: [{ content: "one", status: "pending" }] },
        }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "Todos have been modified successfully" }),
      ],
      SESSION,
    );
    expect(firstPart(messages[0])).toMatchObject({ type: "tool-call", toolName: "TodoWrite" });
  });

  it("still draws an ordinary tool call whose name merely resembles a hidden one", () => {
    const messages = eventsToMessages([evt(0, "tool_call", { toolCallId: "t-1", name: "TodoWriteX" })], SESSION);
    expect(firstPart(messages[0])).toMatchObject({ type: "tool-call", toolName: "TodoWriteX" });
  });

  it("never sets toolName on a tool message, which the library would throw on if it mismatched", () => {
    const messages = eventsToMessages(
      [evt(0, "tool_call", { toolCallId: "t-1", name: "Read" }), evt(1, "tool_result", { toolCallId: "t-1", output: "x" })],
      SESSION,
    );
    expect(messages[1]).not.toHaveProperty("toolName");
  });

  it("renders a result whose call never arrived as a standalone, marked call part", () => {
    const messages = eventsToMessages([evt(0, "tool_result", { toolCallId: "ghost", output: "orphaned body" })], SESSION);
    expect(messages).toHaveLength(1);
    expect(firstPart(messages[0])).toMatchObject({
      type: "tool-call",
      toolCallId: "ghost",
      toolName: UNKNOWN_TOOL_NAME,
      result: "orphaned body",
      providerMetadata: { cadre: { orphanResult: true } },
    });

    // The library drops a `{role:"tool"}` message with no matching call, so the synthesized part
    // is what keeps the output on screen at all.
    const [thread] = toThreadMessages(messages);
    expect(thread.content[0]).toMatchObject({ result: "orphaned body" });
    expect(toThreadMessages([{ role: "tool", toolCallId: "ghost", result: "orphaned body" }])[0].content).toHaveLength(0);
  });

  it("keeps duplicate toolCallIds distinct and pairs their results FIFO", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "dup", name: "Bash", input: { command: "one" } }),
        evt(1, "tool_call", { toolCallId: "dup", name: "Bash", input: { command: "two" } }),
        evt(2, "tool_result", { toolCallId: "dup", output: "first output" }),
        evt(3, "tool_result", { toolCallId: "dup", output: "second output" }),
      ],
      SESSION,
    );

    expect(firstPart(messages[0]).toolCallId).toBe("dup");
    expect(firstPart(messages[1]).toolCallId).toBe("dup#1");
    expect(messages[2]).toMatchObject({ role: "tool", toolCallId: "dup", result: "first output" });
    expect(messages[3]).toMatchObject({ role: "tool", toolCallId: "dup#1", result: "second output" });

    // Without uniquification the library would merge both calls into one part and lose an output.
    const [thread] = toThreadMessages(messages);
    expect(thread.content).toHaveLength(2);
    expect(thread.content.map((p: AnyPart) => p.result)).toEqual(["first output", "second output"]);
    // `argsText` round-trips into `args` through the library's own partial-JSON parser.
    expect(thread.content.map((p: AnyPart) => p.args.command)).toEqual(["one", "two"]);
  });

  it("treats a second result for an already-paired call as an orphan rather than overwriting", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
        evt(1, "tool_result", { toolCallId: "t-1", output: "first" }),
        evt(2, "tool_result", { toolCallId: "t-1", output: "duplicate" }),
      ],
      SESSION,
    );
    expect(messages[1]).toMatchObject({ role: "tool", toolCallId: "t-1", result: "first" });
    expect(firstPart(messages[2])).toMatchObject({ toolCallId: "t-1#2", result: "duplicate", toolName: UNKNOWN_TOOL_NAME });

    const [thread] = toThreadMessages(messages);
    expect(thread.content.map((p: AnyPart) => p.result)).toEqual(["first", "duplicate"]);
  });

  it("attaches a result to its call when a user message separates them", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
        evt(1, "user_message", { userId: "u-1", name: "Ada", text: "interrupting" }),
        evt(2, "tool_result", { toolCallId: "t-1", output: "late body" }),
      ],
      SESSION,
    );
    // Three events, two messages: the result folded into the call rather than becoming a tool
    // message the library would have dropped across the user-message chunk boundary.
    expect(messages).toHaveLength(2);
    expect(firstPart(messages[0])).toMatchObject({ toolCallId: "t-1", result: "late body" });

    const threads = toThreadMessages(messages);
    expect(threads.map((m) => m.role)).toEqual(["assistant", "user"]);
    expect(threads[0].content[0]).toMatchObject({ result: "late body" });
  });

  it("prefers a call from the current run over an abandoned one that reused the same id", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "dup", name: "Bash", input: { command: "abandoned" } }),
        evt(1, "user_message", { userId: "u-1", name: "Ada", text: "never mind, try again" }),
        evt(2, "tool_call", { toolCallId: "dup", name: "Bash", input: { command: "retry" } }),
        evt(3, "tool_result", { toolCallId: "dup", output: "retry output" }),
      ],
      SESSION,
    );
    // The result belongs to the retry, not to the call the user interrupted two turns ago.
    expect(messages[3]).toMatchObject({ role: "tool", toolCallId: "dup#2", result: "retry output" });
    expect(firstPart(messages[0]).result).toBeUndefined();

    const threads = toThreadMessages(messages);
    expect(threads.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(threads[0].content[0].result).toBeUndefined();
    expect(threads[2].content[0]).toMatchObject({ result: "retry output" });
  });

  it("attaches a result that arrived before its call", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_result", { toolCallId: "t-1", output: "early body", isError: true }),
        evt(1, "tool_call", { toolCallId: "t-1", name: "Bash" }),
      ],
      SESSION,
    );
    expect(messages).toHaveLength(1);
    expect(firstPart(messages[0])).toMatchObject({ toolCallId: "t-1", toolName: "Bash", result: "early body", isError: true });
  });

  it("never pairs an id-less result with an id-less call", () => {
    const messages = eventsToMessages(
      [evt(0, "tool_call", { name: "Bash" }), evt(1, "tool_result", { output: "unrelated" })],
      SESSION,
    );
    expect(messages).toHaveLength(2);
    expect(firstPart(messages[0])).toMatchObject({ toolName: "Bash" });
    expect(firstPart(messages[1])).toMatchObject({ toolName: UNKNOWN_TOOL_NAME, result: "unrelated" });
    expect(firstPart(messages[0]).toolCallId).not.toBe(firstPart(messages[1]).toolCallId);
  });
});

describe("eventsToMessages - message ids", () => {
  it("ids messages as ${sessionId}:${seq}:${partIndex}", () => {
    const messages = eventsToMessages(
      [evt(0, "assistant_text", { text: "a" }), evt(7, "assistant_text", { text: "b" })],
      SESSION,
    );
    expect(messages.map(idOf)).toEqual(["s-1:0:0", "s-1:7:0"]);
  });

  it("scopes ids by session so two transcripts never collide", () => {
    const events = [evt(0, "assistant_text", { text: "a" })];
    expect(idOf(eventsToMessages(events, "s-1")[0])).toBe("s-1:0:0");
    expect(idOf(eventsToMessages(events, "s-2")[0])).toBe("s-2:0:0");
  });

  it("keeps every existing id when a late, lower-seq event is inserted", () => {
    let events: SessionEventMsg[] = [];
    for (const seq of [0, 1, 3]) events = insertBySeq(events, evt(seq, "assistant_text", { text: `#${seq}` }));

    const before = eventsToMessages(events, SESSION);
    const beforeIds = new Map(before.map((m, i) => [(firstPart(m) as AnyPart).text as string, idOf(m) ?? String(i)]));
    expect([...beforeIds.values()]).toEqual(["s-1:0:0", "s-1:1:0", "s-1:3:0"]);

    const after = eventsToMessages(insertBySeq(events, evt(2, "assistant_text", { text: "#2" })), SESSION);
    const afterIds = new Map(after.map((m, i) => [(firstPart(m) as AnyPart).text as string, idOf(m) ?? String(i)]));

    // The array index of "#3" moved from 2 to 3 - the library's fallback id would have churned.
    expect(before.findIndex((m) => firstPart(m).text === "#3")).toBe(2);
    expect(after.findIndex((m) => firstPart(m).text === "#3")).toBe(3);
    for (const [text, id] of beforeIds) expect(afterIds.get(text)).toBe(id);
    expect(afterIds.get("#2")).toBe("s-1:2:0");
  });

  it("keeps tool call ids stable when a late, lower-seq event is inserted", () => {
    const toolEvents = [
      evt(1, "tool_call", { toolCallId: "t-1", name: "Bash" }),
      evt(2, "tool_result", { toolCallId: "t-1", output: "done" }),
    ];
    const before = eventsToMessages(toolEvents, SESSION, "debug");
    const after = eventsToMessages(
      insertBySeq(toolEvents, evt(0, "status", { phase: "init", detail: { model: "x" } })),
      SESSION,
      "debug",
    );
    expect(firstPart(after[1]).toolCallId).toBe(firstPart(before[0]).toolCallId);
    expect((after[2] as ToolResultMessage).toolCallId).toBe((before[1] as ToolResultMessage).toolCallId);
    expect(idOf(after[1])).toBe(idOf(before[0]));
  });

  it("pins which ids survive the library's run chunking", () => {
    const events = [evt(1, "assistant_text", { text: "a" }), evt(2, "assistant_text", { text: "b" })];
    const threads = toThreadMessages(eventsToMessages(events, SESSION));
    // A contiguous assistant run becomes one message that keeps only the first output's id.
    expect(threads).toHaveLength(1);
    expect(threads[0].id).toBe("s-1:1:0");

    // Appending leaves it alone - the case the array-index fallback would have broken.
    const appended = toThreadMessages(eventsToMessages(insertBySeq(events, evt(3, "assistant_text", { text: "c" })), SESSION));
    expect(appended[0].id).toBe("s-1:1:0");

    // Inserting at the *head of a run* still moves the surviving id: the run's first message is a
    // different event now. This is the library's chunking, not the id scheme, and is documented.
    const prepended = toThreadMessages(eventsToMessages(insertBySeq(events, evt(0, "assistant_text", { text: "z" })), SESSION));
    expect(prepended[0].id).toBe("s-1:0:0");
  });

  it("disambiguates ids when seq restarts after a reconnect", () => {
    // Two events can legitimately share a `seq`: `insertBySeq` only dedupes on the sorted path, and
    // an out-of-band negative `seq` sitting last sends every later event down the append path
    // instead (`store.ts`). Later-in-array yields, so the first message keeps the id it had.
    const events = [
      evt(0, "status", { phase: "init", detail: { model: "x" } }),
      evt(0, "assistant_text", { text: "after reconnect" }),
      evt(1, "assistant_text", { text: "next" }),
    ];
    const messages = eventsToMessages(events, SESSION, "debug");
    expect(messages.map(idOf)).toEqual(["s-1:0:0", "s-1:0:1", "s-1:1:0"]);
    expect(new Set(messages.map(idOf)).size).toBe(3);
  });

  /**
   * **A filtered row still consumes its id**, and this is the test that would go red if it did not.
   *
   * The `init` status above is `debug`, so at the default level it is not emitted - but `:0:0` is
   * still taken, and "after reconnect" is still `:0:1`. Were the slot skipped, the text would become
   * `:0:0` at `info` and `:0:1` at `debug`: changing the level would re-key the row and remount it
   * under the reader, for a change that has nothing to do with it. The same reservation
   * `thinkingRun` makes for a continuing fragment.
   */
  it("keeps every message on the id it has at any other level when a row is withheld", () => {
    const events = [
      evt(0, "status", { phase: "init", detail: { model: "x" } }),
      evt(0, "assistant_text", { text: "after reconnect" }),
      evt(1, "assistant_text", { text: "next" }),
    ];
    const shown = eventsToMessages(events, SESSION, "debug").map(idOf);
    const withheld = eventsToMessages(events, SESSION, "info").map(idOf);
    expect(withheld).toEqual(["s-1:0:1", "s-1:1:0"]);
    // Exactly the ids the visible rows had when the filtered row was drawn - a subsequence, never a
    // renumbering.
    expect(shown.filter((id) => withheld.includes(id))).toEqual(withheld);
  });
});

describe("eventsToMessages - whole transcript", () => {
  it("preserves every kind TranscriptView renders today, in order", () => {
    const events = [
      evt(0, "status", { phase: "init", detail: { model: "x" } }),
      evt(1, "user_message", { userId: "u-1", name: "Ada", text: "read the file" }),
      evt(2, "assistant_text", { text: "on it" }),
      evt(3, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
      evt(4, "permission_request", { requestId: "t-1", tool: "Read" }),
      evt(5, "approval_resolved", { requestId: "t-1", userId: "u-1", name: "Ada", decision: "allow", scope: "once" }),
      evt(6, "tool_result", { toolCallId: "t-1", output: "file body" }),
      evt(7, "transcript_line", { raw: "raw tail line" }),
      evt(8, "error", { message: "it broke" }),
    ];

    // At `trace`, because "every kind" is the claim: two of these nine are machinery that the
    // default level withholds, and running this at `info` would quietly stop testing them.
    const messages = eventsToMessages(events, SESSION, "trace");
    expect(messages).toHaveLength(events.length);

    const rendered = JSON.stringify(messages);
    for (const fragment of ["init", "read the file", "on it", "Read", "file body", "raw tail line", "it broke", "Ada"]) {
      expect(rendered).toContain(fragment);
    }

    // The library keeps the same information: one user message, and the assistant runs around it.
    const threads = toThreadMessages(messages);
    expect(threads.map((m) => m.role)).toEqual(["assistant", "user", "assistant"]);
    expect(JSON.stringify(threads)).toContain("file body");
  });

  /**
   * The same transcript as a reader actually meets it, which is the point of the whole change.
   *
   * Nothing a *participant* did is filtered: the prompt, the answer, the tool call and its result,
   * the permission question and its answer, and the failure are all still there. What goes is the
   * spawn banner and the raw tail line - two of nine rows on a nine-event transcript, and on a real
   * one the same rule removed 1,421 rows across 496 transcripts.
   */
  it("keeps the conversation and drops the machinery at the default level", () => {
    const events = [
      evt(0, "status", { phase: "init", detail: { model: "x" } }),
      evt(1, "user_message", { userId: "u-1", name: "Ada", text: "read the file" }),
      evt(2, "assistant_text", { text: "on it" }),
      evt(3, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
      evt(4, "permission_request", { requestId: "t-1", tool: "Read" }),
      evt(5, "approval_resolved", { requestId: "t-1", userId: "u-1", name: "Ada", decision: "allow" }),
      evt(6, "tool_result", { toolCallId: "t-1", output: "file body" }),
      evt(7, "transcript_line", { raw: "raw tail line" }),
      evt(8, "error", { message: "it broke" }),
    ];
    const rendered = JSON.stringify(eventsToMessages(events, SESSION));
    for (const kept of ["read the file", "on it", "Read", "file body", "it broke", "Ada"]) {
      expect(rendered).toContain(kept);
    }
    expect(rendered).not.toContain("raw tail line");
    expect(rendered).not.toContain("session.transcript.log.init");
  });
});

/**
 * The identities, which are what assistant-ui's three conversion caches are keyed on.
 *
 * `useExternalMessageConverter` looks its work up in a `WeakMap` keyed on the converter message
 * object (and guards two further caches with `shallowArrayEqual` over those same objects), so a
 * conversion that allocates fresh objects for messages nothing changed misses every entry and
 * re-runs `fromThreadMessageLike` for the whole transcript on every streamed token. These pin the
 * property that stops that, and the structural equality it must never buy it with.
 */
describe("createMessageMemo", () => {
  const append = (events: SessionEventMsg[], event: SessionEventMsg): SessionEventMsg[] => [...events, event];

  it("keeps the object of every message an appended event did not change", () => {
    const convert = createMessageMemo();
    const first = [evt(0, "user_message", { userId: "u-1", name: "Ada", text: "hello" }), evt(1, "assistant_text", { text: "hi" })];
    const before = convert(first, SESSION);
    const after = convert(append(first, evt(2, "assistant_text", { text: "more" })), SESSION);

    expect(after).toHaveLength(3);
    expect(after[0]).toBe(before[0]);
    expect(after[1]).toBe(before[1]);
    expect(after[2]).not.toBe(before[1]);
  });

  it("returns the same array for the same events array", () => {
    const convert = createMessageMemo();
    const events = [evt(0, "assistant_text", { text: "hi" })];
    expect(convert(events, SESSION)).toBe(convert(events, SESSION));
  });

  /**
   * The one case where an append *does* change an earlier message: a result that arrives after a
   * user turn is folded onto its call part rather than emitted where it landed (see the
   * `tool_result` branch). The entry must therefore get a **new** object, or the caches keyed on
   * the old one would keep serving a tool call that still reads as running.
   */
  it("replaces the object of a call a late result was folded onto", () => {
    const convert = createMessageMemo();
    const events = [
      evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
      evt(1, "user_message", { userId: "u-1", name: "Ada", text: "carry on" }),
    ];
    const before = convert(events, SESSION);
    const after = convert(append(events, evt(2, "tool_result", { toolCallId: "t-1", output: "file body" })), SESSION);

    expect(after[0]).not.toBe(before[0]);
    expect(JSON.stringify(after[0])).toContain("file body");
    expect(after[1]).toBe(before[1]);
  });

  /**
   * A growing run is the same hazard from the other side. The merged message is mutated in place as
   * segments land, so the memo must hand back a *new* object for it - and the one it handed back
   * last time must still read the way the caches keyed on it think it does. `toEqual` against a
   * cold conversion cannot see either failure, because a leaked alias equals the fresh value.
   */
  it("replaces the object of a growing thinking run without disturbing the old one", () => {
    const convert = createMessageMemo();
    const events = [evt(0, "user_message", { userId: "u-1", name: "Ada", text: "why?" }), thought(1, "because")];
    const before = convert(events, SESSION);
    const after = convert(append(events, thought(2, "and also")), SESSION);

    expect(after[1]).not.toBe(before[1]);
    expect(firstPart(after[1]!).data.segments).toEqual(["because", "and also"]);
    expect(firstPart(before[1]!).data.segments).toEqual(["because"]);
    expect(after[0]).toBe(before[0]);
  });

  /** Reuse is an optimization, never a semantic: the result must equal a cold conversion. */
  it("returns exactly what a cold eventsToMessages would, for every step of a stream", () => {
    const convert = createMessageMemo();
    const stream = [
      evt(0, "status", { phase: "init", detail: { model: "x" } }),
      evt(1, "user_message", { userId: "u-1", name: "Ada", text: "read the file" }),
      // A run that grows across three steps of the stream: the merged message is mutated in place
      // as segments land, which is exactly where a memo holding the previous object could go wrong.
      thought(2, "weigh two designs", "2026-08-08T10:00:01Z"),
      thought(3, "the second one is cheaper", "2026-08-08T10:00:03Z"),
      evt(4, "assistant_text", { text: "on it" }),
      evt(5, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
      evt(6, "tool_result", { toolCallId: "t-1", output: "file body" }),
      evt(7, "user_message", { userId: "u-1", name: "Ada", text: "again" }),
      evt(8, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "b.ts" } }),
      evt(9, "binding_changed", { tier: "T1", from: { model: "a" }, to: { model: "b" }, restarted: true }),
      evt(10, "tool_result", { toolCallId: "t-1", output: "second body" }),
    ];
    let events: SessionEventMsg[] = [];
    for (const event of stream) {
      events = append(events, event);
      expect(convert(events, SESSION)).toEqual(eventsToMessages(events, SESSION));
    }
  });

  /** An out-of-order insert renumbers nothing but does shift positions; correctness comes first. */
  it("matches a cold conversion when a lower seq arrives late", () => {
    const convert = createMessageMemo();
    const events = [evt(0, "assistant_text", { text: "first" }), evt(5, "assistant_text", { text: "last" })];
    convert(events, SESSION);
    const late = [events[0]!, evt(2, "assistant_text", { text: "middle" }), events[1]!];
    expect(convert(late, SESSION)).toEqual(eventsToMessages(late, SESSION));
  });

  /** A different session is a different id namespace, so nothing may be carried across. */
  it("carries nothing across a session change", () => {
    const convert = createMessageMemo();
    const events = [evt(0, "assistant_text", { text: "hi" })];
    const before = convert(events, SESSION);
    const other = convert(events, "s-2");
    expect(other[0]).not.toBe(before[0]);
    expect(other).toEqual(eventsToMessages(events, "s-2"));
  });
});

/**
 * The end-of-turn `result` status, which was a copy of the answer above it.
 *
 * `crates/cadre-adapter/src/claude/normalize.rs` puts claude's final text into
 * `status { phase: "result", detail }`, and the `assistant_text` events just above it already
 * carried that same text — so every reply was followed by a collapsed row repeating it verbatim.
 * Dropped at render only: the event stays on the wire, in the daemon, and in archives.
 */
it("keeps native settings metadata out of the conversation rows", () => {
  const messages = eventsToMessages([
    evt(0, "user_message", { text: "Rebuild the client" }),
    evt(1, "status", { phase: "session_metadata", model: "claude-opus-5" }),
    evt(2, "status", { phase: "session_metadata", permissionMode: "default" }),
    evt(3, "assistant_text", { text: "Done." }),
  ], SESSION);
  expect(messages).toHaveLength(2);
  expect(parts(messages[1]!)).toEqual([{ type: "text", text: "Done." }]);
});

describe("eventsToMessages - the end-of-turn result status", () => {
  it("draws nothing for a result status, whose detail duplicates the answer", () => {
    const messages = eventsToMessages(
      [evt(0, "assistant_text", { text: "the answer" }), evt(1, "status", { phase: "result", detail: "the answer" })],
      SESSION,
    );
    // The parts array, not just its head: a status folded on as a *second* part of the same
    // assistant message would satisfy both a length check on `messages` and a look at `firstPart`.
    expect(messages).toHaveLength(1);
    expect(parts(messages[0]!)).toEqual([{ type: "text", text: "the answer" }]);
  });

  it("still draws a degradation notice that happens to arrive on this phase", () => {
    // Same carve-out `thinkingPiece` makes: `structured` present means defect #93's notice, and a
    // version-skewed emitter hanging one on `result` must not have it silently swallowed.
    const [message] = eventsToMessages(
      [evt(0, "status", { phase: "result", structured: false, reason: "no transcript path" })],
      SESSION,
    );
    expect(logOf(message)).toEqual({
      level: "warn",
      kind: "status",
      lines: [{
        key: "session.transcript.log.structureLost",
        values: { reason: "no transcript path." },
      }],
    });
  });
});

describe("eventsToMessages - the round span on a prompt", () => {
  /** The `round` payload a user message carries, or `undefined`. */
  function roundOf(message: ConverterMessage | AnyMessage | undefined): { startedAt?: string; endedAt?: string; promptIndex?: number } | undefined {
    return (message as AnyMessage | undefined)?.metadata?.custom?.round;
  }

  function promptOf(messages: readonly (ConverterMessage | AnyMessage)[]): AnyMessage | undefined {
    return messages.find((m) => (m as AnyMessage).role === "user") as AnyMessage | undefined;
  }

  it("stamps a prompt with its own instant and the last instant of its round", () => {
    const messages = eventsToMessages(
      [
        evt(1, "user_message", { text: "run the suite" }, "2026-08-08T10:00:00.000Z"),
        evt(2, "tool_call", { id: "t1", name: "Bash", input: {} }, "2026-08-08T10:00:05.000Z"),
        evt(3, "assistant_text", { text: "green" }, "2026-08-08T10:04:12.000Z"),
      ],
      SESSION,
    );
    expect(roundOf(promptOf(messages))).toEqual({
      startedAt: "2026-08-08T10:00:00.000Z",
      promptIndex: 0,
      endedAt: "2026-08-08T10:04:12.000Z",
    });
  });

  it("closes a round at the next prompt rather than running to the end of the transcript", () => {
    const messages = eventsToMessages(
      [
        evt(1, "user_message", { text: "first" }, "2026-08-08T10:00:00.000Z"),
        evt(2, "assistant_text", { text: "a" }, "2026-08-08T10:00:30.000Z"),
        evt(3, "user_message", { text: "second" }, "2026-08-08T11:00:00.000Z"),
        evt(4, "assistant_text", { text: "b" }, "2026-08-08T11:00:10.000Z"),
      ],
      SESSION,
    );
    const prompts = messages.filter((m) => (m as AnyMessage).role === "user");
    expect(prompts.map((p) => roundOf(p)?.endedAt)).toEqual([
      "2026-08-08T10:00:30.000Z",
      "2026-08-08T11:00:10.000Z",
    ]);
    // Each prompt names its own place in the events, which is what the turn card joins on.
    expect(prompts.map((p) => roundOf(p)?.promptIndex)).toEqual([0, 2]);
  });

  it("ends a round at the prompt itself when nothing has answered it yet", () => {
    const messages = eventsToMessages(
      [evt(1, "user_message", { text: "waiting" }, "2026-08-08T10:00:00.000Z")],
      SESSION,
    );
    expect(roundOf(promptOf(messages))).toEqual({
      startedAt: "2026-08-08T10:00:00.000Z",
      promptIndex: 0,
      endedAt: "2026-08-08T10:00:00.000Z",
    });
  });

  it("counts events that render nothing, because the round still spent that time", () => {
    // A dropped `result` status is work the round did; the span is about the round, not the rows.
    const messages = eventsToMessages(
      [
        evt(1, "user_message", { text: "go" }, "2026-08-08T10:00:00.000Z"),
        evt(2, "status", { phase: "result" }, "2026-08-08T10:09:00.000Z"),
      ],
      SESSION,
    );
    expect(roundOf(promptOf(messages))?.endedAt).toBe("2026-08-08T10:09:00.000Z");
  });

  it("ignores an out-of-band event, whose stamp has no position in the conversation", () => {
    // A per-connection refusal is stamped with the clock at the moment it was refused (`events.ts`),
    // so letting one close a round would report hours of work that never happened.
    const refusal: SessionEventMsg = {
      type: "session.event",
      sessionId: SESSION,
      seq: OUT_OF_BAND_SEQ,
      ts: "2026-08-09T23:00:00.000Z",
      event: { kind: "error", data: { message: "refused" } },
    };
    const messages = eventsToMessages(
      [
        evt(1, "user_message", { text: "go" }, "2026-08-08T10:00:00.000Z"),
        evt(2, "assistant_text", { text: "done" }, "2026-08-08T10:00:20.000Z"),
        refusal,
      ],
      SESSION,
    );
    expect(roundOf(promptOf(messages))?.endedAt).toBe("2026-08-08T10:00:20.000Z");
  });

  it("survives the library's join, because a user message is never merged into another", () => {
    // The whole reason the span lives on the prompt rather than on the agent's messages: those are
    // folded into one, and only the first one's metadata comes through.
    const thread = toThreadMessages(
      eventsToMessages(
        [
          evt(1, "user_message", { text: "go" }, "2026-08-08T10:00:00.000Z"),
          evt(2, "assistant_text", { text: "a" }, "2026-08-08T10:00:05.000Z"),
          evt(3, "assistant_text", { text: "b" }, "2026-08-08T10:03:00.000Z"),
        ],
        SESSION,
      ),
    );
    expect(roundOf(promptOf(thread))).toEqual({
      startedAt: "2026-08-08T10:00:00.000Z",
      promptIndex: 0,
      endedAt: "2026-08-08T10:03:00.000Z",
    });
  });
});

describe("a subagent's events (#1033)", () => {
  it("are not rows of the parent's transcript", () => {
    const own = [
      evt(1, "user_message", { text: "count the files" }),
      evt(2, "tool_call", { toolCallId: "call-1", name: "spawn_agent", input: { prompt: "count" } }),
      evt(5, "tool_result", { toolCallId: "call-1", output: { agentId: "c-1" } }),
      evt(6, "assistant_text", { text: "there are seven" }),
    ];
    const child = [
      evt(3, "tool_call", { toolCallId: "cmd-1", name: "commandExecution", input: { command: "ls" }, subagentId: "c-1" }),
      evt(4, "assistant_text", { text: "seven files", subagentId: "c-1" }),
    ];
    const mixed = [...own, ...child].sort((a, b) => a.seq - b.seq);
    expect(eventsToMessages(mixed, SESSION)).toEqual(eventsToMessages(own, SESSION));
  });
});

describe("media an archive carried", () => {
  const id = "b".repeat(64);
  const image = { id, mediaType: "image/png", size: 4, base64: "iVBO" };
  const missing = { mediaType: "application/pdf", name: "spec.pdf", missing: "over-budget" };

  it("puts a turn's attachments on its metadata, dropping a malformed entry", () => {
    const [message] = eventsToMessages(
      [evt(0, "user_message", { text: "look", attachments: [image, missing, { mediaType: "" }, { mediaType: "x/y" }, "junk"] })],
      SESSION,
    );
    expect((message as AnyMessage).metadata.custom.attachments).toEqual([image, missing]);
  });

  it("leaves a turn with none exactly as it was", () => {
    const [message] = eventsToMessages([evt(0, "user_message", { text: "look" })], SESSION);
    expect("attachments" in (message as AnyMessage).metadata.custom).toBe(false);
  });

  it("stamps a result's attachments on its call, where the image strip reads them", () => {
    const messages = eventsToMessages(
      [
        evt(0, "tool_call", { toolCallId: "t1", name: "browser", input: {} }),
        evt(1, "tool_result", { toolCallId: "t1", output: "[input_image]", attachments: [image] }),
      ],
      SESSION,
    );
    const call = parts(messages[0] as ConverterMessage)[0] as AnyPart;
    expect(call.providerMetadata.cadre.attachments).toEqual([image]);
  });
});

describe("a steer (#1443)", () => {
  const steerTurn = [
    evt(0, "user_message", { userId: "u-1", name: "Ada", text: "list each folder" }, "2026-08-08T10:00:00Z"),
    evt(1, "tool_call", { toolCallId: "t1", name: "Bash", input: { command: "ls Content" } }, "2026-08-08T10:01:00Z"),
    evt(2, "tool_result", { toolCallId: "t1", output: "x", isError: false }, "2026-08-08T10:02:00Z"),
    evt(3, "user_message", { userId: "u-1", name: "Ada", text: "改成只看 Source 目录", steer: true }, "2026-08-08T10:03:00Z"),
    evt(4, "tool_call", { toolCallId: "t2", name: "Bash", input: { command: "ls Source" } }, "2026-08-08T10:04:00Z"),
  ];

  it("is drawn where it landed as a labelled row, not as a new user turn", () => {
    const messages = eventsToMessages(steerTurn, SESSION) as AnyMessage[];
    expect(messages.filter((m) => m.role === "user")).toHaveLength(1);
    const row = messages
      .flatMap((m) => parts(m as ConverterMessage))
      .find((p) => p.type === DATA_PART.log && p.data?.lines?.[0]?.key === "session.transcript.log.steer");
    expect(row, "a steer row").toBeDefined();
    expect(row!.data.note).toBe("改成只看 Source 目录");
    expect(row!.data.lines[0].values).toEqual({ name: "Ada" });
  });

  it("keeps the steered round open to its end rather than closing it", () => {
    const messages = eventsToMessages(steerTurn, SESSION) as AnyMessage[];
    const prompt = messages.find((m) => m.role === "user")!;
    // Runs through the steer to the last call; a steer that opened a round would end it at 10:02.
    expect(prompt.metadata.custom.round.endedAt).toBe("2026-08-08T10:04:00Z");
    expect(prompt.metadata.custom.round.promptIndex).toBe(0);
  });
});
