import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReplyCommandInfo } from "@cadre/protocol";
import { ReplyCommandClient } from "./client.js";
import { commandTestEngine } from "./testEngine.js";
const clients: ReplyCommandClient[] = [];
afterEach(() => { for (const client of clients.splice(0)) client.dispose(); vi.useRealTimers(); });
function rig() { const wire = commandTestEngine(); const client = new ReplyCommandClient(wire.engine); clients.push(client); return { ...wire, client }; }
function info(runId: string, status: "running" | "exited" = "running"): ReplyCommandInfo {
  return { runId, sessionId: "s", sourceId: "m:0", terminalId: "t", command: "printf hello", cwd: "/repo", status, ...(status === "exited" ? { exitCode: 0 } : {}) };
}
describe("reply command correlation", () => {
  it("ignores delayed running state after a terminal result for the same run", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello");
    const id = r.client.get("s", "m:0")!.runId;
    r.fire({ type: "reply.command.state", run: info(id, "exited") });
    r.fire({ type: "reply.command.state", run: info(id, "running") });
    expect(r.client.get("s", "m:0")?.info).toMatchObject({ status: "exited", exitCode: 0 });
    r.client.start("s", "m:0", "printf hello");
    expect(r.sent).toHaveLength(2);
  });
  it("starts only on an explicit call and refuses double clicks while awaiting acknowledgement", () => {
    const r = rig(); expect(r.sent).toEqual([]);
    r.client.start("s", "m:0", "printf hello"); r.client.start("s", "m:0", "printf hello");
    expect(r.sent).toHaveLength(1); expect(r.client.get("s", "m:0")?.uncertain).toBe(true);
  });
  it("reconnects by attaching the same run, never by starting another process", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello");
    const id = r.client.get("s", "m:0")!.runId; r.reconnect();
    expect(r.sent.map((c) => c.type)).toEqual(["reply.command.run", "reply.command.attach"]);
    expect(r.sent[1]).toEqual({ type: "reply.command.attach", runId: id });
  });
  it("keeps an unacknowledged send uncertain and blocks Run again", () => {
    vi.useFakeTimers(); const r = rig(); r.client.start("s", "m:0", "printf hello"); vi.advanceTimersByTime(10000);
    expect(r.client.get("s", "m:0")?.problem).toBe("noAck");
    r.client.start("s", "m:0", "printf hello"); expect(r.sent).toHaveLength(1);
  });
  it("reports a send failure and permits a new explicit attempt", () => {
    const r = rig(); r.refuse(); r.client.start("s", "m:0", "printf hello");
    expect(r.client.get("s", "m:0")).toMatchObject({ problem: "notSent", uncertain: false });
    r.client.start("s", "m:0", "printf hello"); expect(r.sent).toHaveLength(2);
  });
  it("replaces snapshots, decodes split UTF8, retains a bounded output tail, and isolates other terminals", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello"); const id = r.client.get("s", "m:0")!.runId;
    r.fire({ type: "reply.command.state", run: info(id) });
    const output = (bytes: number[], type: "shell.snapshot" | "shell.output" = "shell.output") => r.fire({type, terminalId: "t", dataB64: btoa(String.fromCharCode(...bytes)), ...(type === "shell.snapshot" ? { cols: 100, rows: 30 } : {})} as never);
    output([0xce]); output([0xbb]); expect(r.client.get("s", "m:0")?.output).toBe("λ");
    output([65], "shell.snapshot"); expect(r.client.get("s", "m:0")?.output).toBe("A");
    r.fire({ type: "shell.output", terminalId: "other", dataB64: btoa("private") } as never);
    expect(r.client.get("s", "m:0")?.output).toBe("A");
    for (let n = 0; n < 20; n++) output(Array(20000).fill(65) as number[]);
    expect(r.client.get("s", "m:0")!.output.length).toBeLessThanOrEqual(262144);
    expect(r.sent.some((command) => command.type === "reply.command.attach")).toBe(true);
    output([66], "shell.snapshot"); expect(r.client.get("s", "m:0")!.output).toBe("B");
  });
  it("accepts a full ring plus terminal preamble without a snapshot request loop", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello"); const id = r.client.get("s", "m:0")!.runId;
    r.fire({ type: "reply.command.state", run: info(id) });
    const screen = "\x1b[0m" + "a".repeat(262144);
    r.fire({ type: "shell.snapshot", terminalId: "t", dataB64: btoa(screen), cols: 100, rows: 30 } as never);
    expect(r.client.get("s", "m:0")?.output).toBe(screen);
    expect(r.sent).toHaveLength(1);
    r.fire({ type: "shell.output", terminalId: "t", dataB64: btoa("b") } as never);
    expect(r.client.get("s", "m:0")?.output).toBe(screen + "b");
  });
  it("preserves all run references and refuses new runs at the lifetime history bound", () => {
    const r = rig();
    r.client.start("s", "m:0", "printf hello"); const first = r.client.get("s", "m:0")!.runId;
    r.fire({ type: "reply.command.state", run: info(first, "exited") });
    r.client.start("s", "m:0", "printf hello"); const latest = r.client.get("s", "m:0")!.runId;
    for (let n = 0; n < 127; n++) r.client.start("s", `other:${n}`, "printf hello");
    expect(r.client.get("s", "m:0")?.runId).toBe(latest);
    expect(r.client.hasCapacity()).toBe(false);
    expect(r.sent).toHaveLength(128);
    r.client.start("s", "m:0", "printf hello");
    expect(r.client.get("s", "m:0")?.runId).toBe(latest);
  });
  it("learns a full daemon history from its refusal without confusing the concurrent limit", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello"); const id = r.client.get("s", "m:0")!.runId;
    r.fire({type:"reply.command.error",runId:id,message:"reply command concurrency limit reached (4 running)"});
    expect(r.client.hasCapacity()).toBe(true);
    r.fire({type:"reply.command.error",runId:id,message:"reply command history is full (128 per daemon lifetime); restart the daemon to clear it"});
    expect(r.client.hasCapacity()).toBe(false);
    r.client.start("s", "other", "printf hello"); expect(r.sent).toHaveLength(1);
  });
  it("gives Run again a fresh ID only after completion and never sends its own agent result", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello"); const first = r.client.get("s", "m:0")!.runId;
    r.fire({type:"reply.command.state",run:info(first,"exited")});
    r.client.start("s", "m:0", "printf hello");
    expect(r.client.get("s", "m:0")!.runId).not.toBe(first);
    expect(r.sent.every((command) => command.type === "reply.command.run")).toBe(true);
  });
  it("ignores mismatched acknowledgements and late events after a context reset", () => {
    const r = rig(); r.client.start("s", "m:0", "printf hello"); const id = r.client.get("s", "m:0")!.runId;
    r.fire({type:"reply.command.state",run:{...info(id),sessionId:"another"}});
    expect(r.client.get("s", "m:0")?.uncertain).toBe(true);
    r.client.reset(); r.fire({type:"reply.command.state",run:info(id)});
    expect(r.client.get("s", "m:0")).toBeUndefined(); expect(r.client.get("another", "m:0")).toBeUndefined();
  });
});
