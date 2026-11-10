/**
 * The client half of the composer's command advertisement, and the three automation verbs the `/`
 * menu dispatches.
 *
 * Its own file rather than more cases in `controller.test.ts`, because CI shards by file and that
 * one is already large — see CLAUDE.md.
 */

import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg, SlashCommand } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";

function fakeEngine(
  deliver = true,
): Engine & { sent: ClientCommandMsg[]; fire: (e: DaemonEventMsg) => void } {
  const handlers = new Set<(e: DaemonEventMsg) => void>();
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async connectWith(_transport: SessionTransport) {},
    async disconnect() {},
    send: (c) => { sent.push(c); return deliver; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (h) => { handlers.add(h); return () => handlers.delete(h); },
    status: () => "connected",
    transportInfo: () => undefined,
    fire: (e) => { for (const h of handlers) h(e); },
  };
}

function harness(deliver = true) {
  const store = createSessionStore();
  store.getState().setUserId("tester");
  const engine = fakeEngine(deliver);
  const controller = createController(store, engine);
  return { store, engine, controller };
}

const GOAL: SlashCommand = { name: "goal", source: "cadre" };
const COMPACT: SlashCommand = { name: "compact", source: "vendor", description: "Compact" };

describe("the command advertisement", () => {
  it("lands in the store where the menu reads it", () => {
    const { store, engine } = harness();
    engine.fire({ type: "session.commands", sessionId: "s-1", commands: [GOAL, COMPACT] });
    expect(store.getState().commands.get("s-1")).toEqual([GOAL, COMPACT]);
  });

  /** An empty list is the daemon saying "offer nothing", not "no news". */
  it("empties a list the daemon has emptied", () => {
    const { store, engine } = harness();
    engine.fire({ type: "session.commands", sessionId: "s-1", commands: [GOAL] });
    engine.fire({ type: "session.commands", sessionId: "s-1", commands: [] });
    expect(store.getState().commands.get("s-1")).toBeUndefined();
  });

  /**
   * A restarted daemon re-advertises on attach; until it has, offering nothing is the honest state.
   * Sharper than the queue's version of this rule: a stale `cadre` command is one the client would
   * *dispatch*, not merely draw.
   */
  it("is dropped when the connection goes", async () => {
    const { store, engine, controller } = harness();
    engine.fire({ type: "session.commands", sessionId: "s-1", commands: [GOAL] });
    await controller.disconnect();
    expect(store.getState().commands.size).toBe(0);
  });
});

describe("the automation verbs the / menu dispatches", () => {
  it("sets a goal", () => {
    const { engine, controller } = harness();
    controller.setGoal("s-1", "the suite is green");
    expect(engine.sent).toEqual([
      { type: "session.goal.set", sessionId: "s-1", objective: "the suite is green" },
    ]);
  });

  it("states the goal's target status rather than toggling", () => {
    const { engine, controller } = harness();
    controller.setGoalStatus("s-1", "paused");
    expect(engine.sent).toEqual([
      { type: "session.goal.setStatus", sessionId: "s-1", status: "paused" },
    ]);
  });

  it("sets a loop with its schedule", () => {
    const { engine, controller } = harness();
    controller.setLoop("s-1", "check the deploy", { mode: "interval", everySeconds: 300 });
    expect(engine.sent).toEqual([{
      type: "session.loop.set",
      sessionId: "s-1",
      prompt: "check the deploy",
      schedule: { mode: "interval", everySeconds: 300 },
    }]);
  });

  /**
   * **The objective and the prompt are the reader's own words**, so a command that did not leave
   * keeps them where the composer can hand them back — the `draft` slot, which is what a failed
   * message uses. A status change carries no writing and takes the textless slot instead, so it
   * cannot displace a message still holding the only copy of something somebody typed.
   */
  it("keeps the words a failed send would otherwise lose", () => {
    const { store, controller } = harness(false);
    controller.setGoal("s-1", "the suite is green");
    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("the suite is green");

    const loop = harness(false);
    loop.controller.setLoop("s-1", "check the deploy", { mode: "dynamic" });
    expect(loop.store.getState().sendFailures.get("s-1")?.draft).toBe("check the deploy");

    const status = harness(false);
    status.controller.setGoalStatus("s-1", "cleared");
    expect(status.store.getState().sendFailures.get("s-1")?.draft).toBeUndefined();
  });
});

/**
 * A draft has no session to attach to, so its `/` menu asks the machine directly — the same merge
 * a session there would be advertised, read from the machine's disk. These prove the ask goes to the
 * machine named, and that the answer finds the promise that asked.
 */
describe("commands.list for a draft", () => {
  const listSent = (engine: { sent: ClientCommandMsg[] }) =>
    engine.sent.filter((c): c is Extract<ClientCommandMsg, { type: "commands.list" }> => c.type === "commands.list");

  it("asks the named machine and resolves with the answer under its request id", async () => {
    const { engine, controller } = harness();
    const answer = controller.listCommands("m-1", "claude", "C:/repo");
    const [sent] = listSent(engine);
    expect(sent).toMatchObject({ machineId: "m-1", vendor: "claude", cwd: "C:/repo" });
    engine.fire({ type: "commands.list.result", requestId: sent!.requestId, vendor: "claude", cwd: "C:/repo", commands: [GOAL, COMPACT] });
    await expect(answer).resolves.toEqual([GOAL, COMPACT]);
  });

  it("keeps two asks apart by request id", async () => {
    const { engine, controller } = harness();
    const first = controller.listCommands("m-1", "claude", "/a");
    const second = controller.listCommands("m-1", "codex", "/b");
    const [a, b] = listSent(engine);
    expect(a!.requestId).not.toBe(b!.requestId);
    // Answered out of order, on purpose.
    engine.fire({ type: "commands.list.result", requestId: b!.requestId, vendor: "codex", cwd: "/b", commands: [GOAL] });
    engine.fire({ type: "commands.list.result", requestId: a!.requestId, vendor: "claude", cwd: "/a", commands: [GOAL, COMPACT] });
    await expect(first).resolves.toEqual([GOAL, COMPACT]);
    await expect(second).resolves.toEqual([GOAL]);
  });

  /** An answer nobody here asked for — another window's, a stale one — is dropped, not thrown on. */
  it("ignores an answer to a request it did not make", () => {
    const { engine } = harness();
    expect(() =>
      engine.fire({ type: "commands.list.result", requestId: "r-zz", vendor: "claude", cwd: "/x", commands: [] }),
    ).not.toThrow();
  });

  /** No connection is a rejection now, not a promise that never settles: the caller falls back. */
  it("rejects when the command does not leave", async () => {
    const { controller } = harness(false);
    await expect(controller.listCommands("m-1", "claude", "/x")).rejects.toThrow(/not sent/);
  });
});

// Context actions are correlated RPCs. No synthetic /compact prompt is ever optimistic success.
describe("context controls", () => {
  it("routes compaction to its session and rejects a provider refusal", async () => {
    const { engine, controller } = harness();
    const answer = controller.contextControl("s-1", "compact");
    const sent = engine.sent.at(-1)!;
    expect(sent).toMatchObject({ type: "session.context", action: "compact", userId: "tester", sessionId: "s-1" });
    if (sent.type !== "session.context") throw new Error("wrong command");
    engine.fire({ type: "session.context.result", requestId: sent.requestId, sessionId: "s-1", ok: false, canCompact: false, canReadQuota: false, error: "unsupported vendor" });
    await expect(answer).rejects.toThrow("unsupported vendor");
    expect(engine.sent.some((command) => command.type === "session.input")).toBe(false);
  });
  it("rejects a response for another session and a disconnected dispatch", async () => {
    const { engine, controller } = harness();
    const answer = controller.contextControl("s-1", "quota");
    const sent = engine.sent.at(-1)!;
    if (sent.type !== "session.context") throw new Error("wrong command");
    engine.fire({ type: "session.context.result", requestId: sent.requestId, sessionId: "s-2", ok: true, canCompact: true, canReadQuota: true });
    await expect(answer).rejects.toThrow("another session");
    await expect(harness(false).controller.contextControl("s-1", "compact")).rejects.toThrow("not sent");
  });
});
