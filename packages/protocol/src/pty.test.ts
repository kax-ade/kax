import { describe, expect, it } from "vitest";
import { ClientCommand, DaemonEvent, EventKind } from "./index.js";
import { BindingSpec, RebindTarget, rebindTier, SpawnArgs } from "./binding.js";
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS, PtyInput, PtyOutput, PtySnapshot } from "./pty.js";

describe("the pty terminal channel (§7.2, §7.4)", () => {
  it("routes pty.attach / pty.detach / pty.input through ClientCommand", () => {
    for (const type of ["pty.attach", "pty.detach"] as const) {
      expect(ClientCommand.parse({ type, sessionId: "s-1" })).toEqual({ type, sessionId: "s-1" });
    }
    expect(ClientCommand.parse({ type: "pty.input", sessionId: "s-1", dataB64: "AQI=" }))
      .toEqual({ type: "pty.input", sessionId: "s-1", dataB64: "AQI=" });
  });

  it("routes pty.snapshot / pty.output through DaemonEvent", () => {
    expect(DaemonEvent.parse({
      type: "pty.snapshot", sessionId: "s-1", cols: 80, rows: 24, seq: 7, dataB64: "",
    })).toMatchObject({ type: "pty.snapshot", seq: 7, truncated: false });
    expect(DaemonEvent.parse({ type: "pty.output", sessionId: "s-1", seq: 0, dataB64: "AA==" }))
      .toEqual({ type: "pty.output", sessionId: "s-1", seq: 0, dataB64: "AA==" });
  });

  it("allows an empty payload and an empty snapshot, which is what a just-spawned PTY has", () => {
    expect(PtyInput.parse({ type: "pty.input", sessionId: "s", dataB64: "" }).dataB64).toBe("");
    // seq -1: nothing has been emitted yet, so there is no chunk to have folded in.
    expect(PtySnapshot.parse({ type: "pty.snapshot", sessionId: "s", cols: 80, rows: 24, seq: -1, dataB64: "" }).seq)
      .toBe(-1);
  });

  it("refuses a non-positive or absent terminal size on a snapshot", () => {
    for (const bad of [0, -1, 1.5]) {
      expect(PtySnapshot.safeParse({ type: "pty.snapshot", sessionId: "s", cols: bad, rows: 24, seq: 0, dataB64: "" }).success)
        .toBe(false);
    }
    expect(PtySnapshot.safeParse({ type: "pty.snapshot", sessionId: "s", rows: 24, seq: 0, dataB64: "" }).success).toBe(false);
  });

  it("keeps a pty.output seq non-negative — it names a chunk that exists", () => {
    expect(PtyOutput.safeParse({ type: "pty.output", sessionId: "s", seq: -1, dataB64: "" }).success).toBe(false);
  });

  /**
   * `pty.input` is parsed *before* the daemon decides whether this writer may write, so its payload is
   * an untrusted, pre-authorization allocation. `Buffer.from(x, "base64")` also silently discards
   * characters it does not recognise, so an unvalidated string turns typos into different keystrokes.
   */
  it("bounds and validates the keystroke payload it will decode", () => {
    expect(PtyInput.safeParse({ type: "pty.input", sessionId: "s", dataB64: "not base64!" }).success).toBe(false);
    expect(PtyInput.safeParse({ type: "pty.input", sessionId: "s", dataB64: "AQ" }).success).toBe(false);
    expect(PtyInput.safeParse({
      type: "pty.input", sessionId: "s", dataB64: "A".repeat(64 * 1024 + 4),
    }).success).toBe(false);
    // A paste-sized payload is still fine.
    expect(PtyInput.safeParse({
      type: "pty.input", sessionId: "s", dataB64: Buffer.from("x".repeat(4096)).toString("base64"),
    }).success).toBe(true);
  });

  /**
   * I4, as a schema assertion. Terminal bytes must never become a normalized event: the log is
   * archived and replayed, and a keystroke echo is neither content nor bounded.
   */
  it("adds no event kind for terminal bytes", () => {
    expect(EventKind.options).not.toContain("pty_output");
    expect(EventKind.options.filter((kind) => kind.startsWith("pty"))).toEqual([]);
  });

  it("defaults to the VT100 size every terminal starts from", () => {
    expect([DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS]).toEqual([80, 24]);
  });
});

describe("terminal size as a binding property (§7.3)", () => {
  const pty: BindingSpec = { vendor: "claude", mode: "pty", cols: 80, rows: 24 };
  const sdk: BindingSpec = { vendor: "claude", mode: "sdk" };

  it("prices a resize as T1 — a restart, not a free toggle", () => {
    expect(rebindTier(pty, { cols: 120 }, true)).toBe("T1");
    expect(rebindTier(pty, { rows: 50 }, true)).toBe("T1");
  });

  it("calls the same size a no-op, so a client echoing its dimensions restarts nothing", () => {
    expect(rebindTier(pty, { cols: 80, rows: 24 }, true)).toBeNull();
    expect(rebindTier(pty, { mode: "pty", cols: 80, rows: 24 }, true)).toBeNull();
  });

  it("ignores a size on a binding that has no terminal", () => {
    // An sdk agent has no screen; restarting it because a pane reported its width would be a
    // restart for nothing.
    expect(rebindTier(sdk, { cols: 200, rows: 60 }, true)).toBeNull();
  });

  it("carries the size on the binding and the rebind target, which strip what they do not declare", () => {
    expect(BindingSpec.parse({ vendor: "claude", mode: "pty", cols: 100, rows: 30 }))
      .toMatchObject({ cols: 100, rows: 30 });
    expect(RebindTarget.parse({ mode: "pty", cols: 100, rows: 30 })).toMatchObject({ cols: 100, rows: 30 });
  });

  it("bounds the size a client may ask a daemon to allocate", () => {
    // `SpawnArgs` is a passthrough, so an undeclared `cols` would reach a subprocess spawn regardless;
    // what declaring it adds is *refusal* of a value that is not a terminal size.
    expect(SpawnArgs.safeParse({ cols: 100_000 }).success).toBe(false);
    expect(SpawnArgs.safeParse({ rows: "24" }).success).toBe(false);
    expect(BindingSpec.safeParse({ vendor: "claude", mode: "pty", rows: 0 }).success).toBe(false);
  });
});
