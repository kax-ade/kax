// A real CLI and the desktop controller exercise the same loopback protocol. The real-relay
// fan-out tests in cadre-forwarder separately cover routing those frames to two machines.
import { execFile, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { DaemonEventMsg, SessionHistoryResultMsg, SessionInputAcceptedMsg } from "@cadre/protocol";
import { expect, it, vi } from "vitest";
import { createEngine } from "./engine/engine.js";
import { createController } from "./store/controller.js";
import { createSessionStore } from "./store/store.js";
import {
  DAEMON_TEST_TIMEOUT_MS, loopbackTokenOf, resolveCadreBinary, startDaemon, writeClaudeTranscript,
} from "./test-support/rust-daemon.js";

const exec = promisify(execFile);

function watch(args: string[]) {
  const child = spawn(resolveCadreBinary(), args, { stdio: ["ignore", "pipe", "pipe"] });
  const events: DaemonEventMsg[] = [];
  let stderr = "";
  let error: Error | undefined;
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.on("error", (err) => { error = err; });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  createInterface({ input: child.stdout }).on("line", (line: string) => {
    try { events.push(JSON.parse(line) as DaemonEventMsg); }
    catch (cause) { error = new Error("watch output was not NDJSON", { cause }); }
  });
  return {
    events,
    async ready() {
      await vi.waitFor(() => {
        if (error) throw error;
        expect(events.some((event) => event.type === "queue.state"), stderr).toBe(true);
      }, { timeout: 10_000 });
    },
    async stop() { child.kill(); await closed; },
  };
}

it("the desktop sees a CLI send, and both clients read the same conversation history", async () => {
  const home = await mkdtemp(join(tmpdir(), "cadre-cli-collaboration-"));
  const engine = createEngine();
  const store = createSessionStore();
  const controller = createController(store, engine, { loopbackToken: loopbackTokenOf });
  let daemon: Awaited<ReturnType<typeof startDaemon>> | undefined;
  try {
    const historicalId = "cli-collaboration-history";
    const historyText = "The transcript belongs to this test.";
    writeClaudeTranscript(home, { sessionId: historicalId, cwd: home, assistantText: historyText });
    daemon = await startDaemon({ home, mirror: true, fake: { keepOpen: true } });
    const target = daemon;
    store.getState().setDaemonUrl(target.url);
    store.getState().setUserId("desktop-test");
    store.getState().setName("Desktop test");
    await controller.connect();
    const cli = async <T>(verb: string, sessionId: string, ...args: string[]): Promise<T> => {
      const result = await exec(resolveCadreBinary(), ["session", verb, sessionId,
        "--state-dir", target.stateDir, "--url", target.url, ...args], { timeout: 15_000 });
      return JSON.parse(result.stdout) as T;
    };

    await target.waitFor(() => store.getState().sessions.has(historicalId), "desktop never listed the mirror");
    const fromCli = await cli<SessionHistoryResultMsg>("history", historicalId);
    const fromDesktop = await controller.readSessionHistory(historicalId, undefined, 1_048_576);
    expect(fromCli.events).toEqual(fromDesktop.events);
    expect(JSON.stringify(fromCli.events)).toContain(historyText);

    controller.spawn("local", "claude", home);
    const spawned = () => [...store.getState().sessions.keys()].find((id) => id !== historicalId);
    await target.waitFor(() => Boolean(spawned()), "desktop never saw the spawned session");
    const liveId = spawned()!;
    controller.attach(liveId);
    await target.waitFor(() => store.getState().presence.has(liveId), "desktop never attached");

    const text = "one message from the CLI";
    const clientMsgId = "cli-collaboration-send";
    const open = (seq: number) => watch(["session", "watch", liveId,
      "--state-dir", target.stateDir, "--url", target.url, "--from-seq", String(seq)]);
    const first = open(0);
    let live;
    try {
      await first.ready();
      const accepted = await cli<SessionInputAcceptedMsg>("send", liveId, "--text", text, "--client-msg-id", clientMsgId);
      expect(accepted).toMatchObject({ type: "session.inputAccepted", sessionId: liveId, clientMsgId });
      live = await vi.waitFor(() => {
        const messages = (store.getState().transcripts.get(liveId) ?? [])
          .filter((event) => event.event.kind === "user_message");
        expect(messages.map((event) => event.event.data)).toEqual([expect.objectContaining({ text, clientMsgId })]);
        expect(target.sent()).toEqual([text]);
        expect(first.events).toContainEqual(messages[0]);
        return messages[0]!;
      }, { timeout: 10_000 });
    } finally { await first.stop(); }

    // fromSeq is inclusive, so asking for the message's sequence must replay that exact frame.
    const resumed = open(live.seq);
    try {
      await resumed.ready();
      expect(resumed.events.filter((event) => event.type === "session.event" && event.seq >= 0)[0]).toEqual(live);
    } finally { await resumed.stop(); }
  } finally {
    await engine.disconnect();
    await daemon?.stop();
    await rm(home, { recursive: true, force: true });
  }
}, DAEMON_TEST_TIMEOUT_MS);
