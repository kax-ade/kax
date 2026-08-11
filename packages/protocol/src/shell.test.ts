import { describe, expect, it } from "vitest";
import { ClientCommand, DaemonEvent } from "./index.js";
import { BinaryFrameHeader } from "./binary.js";
import { ptyStreamRequestId } from "./pty.js";
import {
  MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS, PtyTarget, SHELL_OUTPUT_BINARY_TYPE, ShellInfo,
  agentTarget, ptyTargetKey, shellStreamRequestId, shellTarget,
} from "./shell.js";

const TARGET = { kind: "shell", terminalId: "t-1" } as const;

describe("shell terminal addressing (§3)", () => {
  it("accepts each arm of the union exactly as written", () => {
    expect(PtyTarget.parse({ kind: "agent", sessionId: "s-1" })).toEqual({ kind: "agent", sessionId: "s-1" });
    expect(PtyTarget.parse(TARGET)).toEqual(TARGET);
  });

  it("rejects mixed addressing rather than silently stripping the extra id", () => {
    // The whole point of `strictObject`: zod strips unknown keys by default, so this would otherwise
    // parse into a clean shell target and the caller would never learn its session id was ignored.
    expect(PtyTarget.safeParse({ kind: "shell", terminalId: "t-1", sessionId: "s-1" }).success).toBe(false);
    expect(PtyTarget.safeParse({ kind: "agent", sessionId: "s-1", terminalId: "t-1" }).success).toBe(false);
  });

  it("rejects absent and cross-kind addressing", () => {
    expect(PtyTarget.safeParse({ terminalId: "t-1" }).success).toBe(false);
    expect(PtyTarget.safeParse({ kind: "shell", sessionId: "s-1" }).success).toBe(false);
    expect(PtyTarget.safeParse({ kind: "agent", terminalId: "t-1" }).success).toBe(false);
    expect(PtyTarget.safeParse({ kind: "process", pid: 1 }).success).toBe(false);
  });

  it("keys the two kinds into disjoint namespaces", () => {
    // A shell arriving as `undefined` in a session-keyed map is the collision this prevents: one
    // terminal's output reaching another's screen.
    expect(ptyTargetKey(agentTarget("x"))).not.toBe(ptyTargetKey(shellTarget("x")));
    expect(ptyTargetKey(shellTarget("x"))).toBe(ptyTargetKey({ kind: "shell", terminalId: "x" }));
  });

  it("gives the two byte streams request ids that cannot be confused", () => {
    // `pty:` vs `shell:` — a binary frame must stay bound to the target it was negotiated for.
    expect(shellStreamRequestId("t-1")).not.toBe(ptyStreamRequestId("t-1"));
    expect(shellStreamRequestId("t-1")).toBe("shell:t-1");
    expect(SHELL_OUTPUT_BINARY_TYPE).not.toBe("pty.output");
  });

  it("carries a shell frame's target without a sessionId, so nothing routes it by session scope", () => {
    const header = BinaryFrameHeader.parse({
      type: SHELL_OUTPUT_BINARY_TYPE, requestId: shellStreamRequestId("t-1"), seq: 3,
    });
    expect(header.sessionId).toBeUndefined();
  });
});

describe("shell commands go through ClientCommand, each with its own target", () => {
  it("routes every operation", () => {
    const cases: unknown[] = [
      { type: "shell.open", cwd: "/work", cols: 100, rows: 30 },
      { type: "shell.list" },
      { type: "shell.attach", target: TARGET, binary: true },
      { type: "shell.detach", target: TARGET },
      { type: "shell.input", target: TARGET, dataB64: "AQI=" },
      { type: "shell.resize", target: TARGET, cols: 100, rows: 30 },
      { type: "shell.snapshot", target: TARGET },
      { type: "shell.claim", target: TARGET },
      { type: "shell.close", target: TARGET },
    ];
    for (const command of cases) expect(ClientCommand.safeParse(command).success).toBe(true);
  });

  it("refuses an agent target on every shell operation, at the schema and before any lookup", () => {
    const agent = { kind: "agent", sessionId: "s-1" };
    for (const type of ["shell.attach", "shell.detach", "shell.resize", "shell.snapshot", "shell.claim", "shell.close"]) {
      expect(ClientCommand.safeParse({ type, target: agent, cols: 80, rows: 24 }).success).toBe(false);
    }
    expect(ClientCommand.safeParse({ type: "shell.input", target: agent, dataB64: "" }).success).toBe(false);
  });

  it("refuses an absent target rather than defaulting to one", () => {
    for (const type of ["shell.attach", "shell.detach", "shell.snapshot", "shell.claim", "shell.close"]) {
      expect(ClientCommand.safeParse({ type }).success).toBe(false);
    }
  });

  it("bounds geometry to finite integers", () => {
    const resize = (cols: number, rows: number) =>
      ClientCommand.safeParse({ type: "shell.resize", target: TARGET, cols, rows }).success;
    expect(resize(1, 1)).toBe(true);
    expect(resize(MAX_TERMINAL_COLS, MAX_TERMINAL_ROWS)).toBe(true);
    expect(resize(0, 24)).toBe(false);
    expect(resize(-1, 24)).toBe(false);
    expect(resize(80, 0)).toBe(false);
    expect(resize(MAX_TERMINAL_COLS + 1, 24)).toBe(false);
    expect(resize(80, MAX_TERMINAL_ROWS + 1)).toBe(false);
    expect(resize(80.5, 24)).toBe(false);
  });

  it("caps and validates keystroke payloads before the daemon decodes them", () => {
    const oversized = "A".repeat(64 * 1024 + 4);
    expect(ClientCommand.safeParse({ type: "shell.input", target: TARGET, dataB64: oversized }).success).toBe(false);
    expect(ClientCommand.safeParse({ type: "shell.input", target: TARGET, dataB64: "not base64!" }).success).toBe(false);
    expect(ClientCommand.safeParse({ type: "shell.input", target: TARGET, dataB64: "" }).success).toBe(true);
  });
});

describe("shell events go through DaemonEvent", () => {
  const terminal = {
    terminalId: "t-1", cwd: "/work", cols: 80, rows: 24, shell: "bash",
    createdAt: "2026-08-12T00:00:00.000Z", controlling: true,
  };

  it("routes the stream, the roster and the lifecycle", () => {
    const cases: unknown[] = [
      { type: "shell.opened", terminal },
      { type: "shell.list.result", terminals: [terminal] },
      { type: "shell.snapshot", terminalId: "t-1", cols: 80, rows: 24, seq: -1, dataB64: "" },
      { type: "shell.output", terminalId: "t-1", seq: 0, dataB64: "AA==" },
      { type: "shell.activity", terminalId: "t-1", idle: false },
      { type: "shell.writer", terminalId: "t-1", controlling: false },
      { type: "shell.closed", terminalId: "t-1", reason: "exited", exitCode: 0 },
      { type: "shell.error", terminalId: "t-1", message: "refused" },
    ];
    for (const event of cases) expect(DaemonEvent.safeParse(event).success).toBe(true);
  });

  it("defaults a snapshot to not-truncated and allows the pre-output seq of -1", () => {
    const snapshot = DaemonEvent.parse({
      type: "shell.snapshot", terminalId: "t-1", cols: 80, rows: 24, seq: -1, dataB64: "",
    });
    expect(snapshot).toMatchObject({ truncated: false, seq: -1 });
  });

  it("never carries a sessionId on a shell event", () => {
    // A shell has no conversation. A session id here would be an invitation to route it into session
    // bookkeeping, which §6 forbids for exactly this stream.
    for (const key of Object.keys(ShellInfo.shape)) expect(key).not.toBe("sessionId");
    const output = DaemonEvent.parse({ type: "shell.output", terminalId: "t-1", seq: 0, dataB64: "" });
    expect("sessionId" in output).toBe(false);
  });

  it("refuses a closure reason it does not know", () => {
    expect(DaemonEvent.safeParse({ type: "shell.closed", terminalId: "t-1", reason: "whatever" }).success).toBe(false);
  });
});

describe("the protocol refuses what a shell frame must never be", () => {
  it("rejects a shell binary frame that also names a session", () => {
    // `sessionId` is the relay's routing scope. A sessionless stream carrying one would be routed by
    // somebody else's session membership - so it is refused at the boundary rather than trusted to
    // be absent because the current emitter happens to omit it.
    expect(BinaryFrameHeader.safeParse({
      type: SHELL_OUTPUT_BINARY_TYPE, requestId: shellStreamRequestId("t-1"), sessionId: "s-1", seq: 0,
    }).success).toBe(false);
    // A future `shell.*` operation inherits the rule rather than having to remember it.
    expect(BinaryFrameHeader.safeParse({
      type: "shell.upload.chunk", requestId: "shell:t-1", sessionId: "s-1",
    }).success).toBe(false);
    // And an agent frame is untouched: naming a session is exactly what it is for.
    expect(BinaryFrameHeader.safeParse({
      type: "pty.output", requestId: "pty:s-1", sessionId: "s-1", seq: 0,
    }).success).toBe(true);
  });

  it("bounds the strings it parses before anything has been authorized", () => {
    const target = { kind: "shell", terminalId: "x".repeat(129) };
    expect(ClientCommand.safeParse({ type: "shell.close", target }).success).toBe(false);
    expect(ClientCommand.safeParse({
      type: "shell.close", target: { kind: "shell", terminalId: "x".repeat(128) },
    }).success).toBe(true);
    expect(ClientCommand.safeParse({ type: "shell.open", cwd: "/".repeat(4097) }).success).toBe(false);
    expect(ClientCommand.safeParse({ type: "shell.open", cwd: "/".repeat(4096) }).success).toBe(true);
  });
});
