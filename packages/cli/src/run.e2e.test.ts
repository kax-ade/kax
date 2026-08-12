import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AsyncEventQueue, ClaudePtyAdapter, spawnPty, type SpawnPtyOptions } from "@cadre/adapter";
import { AdapterRegistry, SessionManager } from "cadred";
import { TransportClient } from "@cadre/transport";
import { startDaemon, type DaemonHandle } from "./index.js";
import { runWrapped, type WrapperTerminal } from "./run.js";

/**
 * `cadre run` against a **real** process (design §3.4).
 *
 * Nothing here is stubbed between the terminal and the child: a real `TransportServer` on a real
 * port, the real `SessionManager`, the real `ClaudePtyAdapter`, real `node-pty`, a real child process
 * on the far side of a real pseudoterminal, and `runWrapped` driving all of it. What it proves is the
 * whole round trip the wrapper exists for — launch, bytes in, bytes out, the daemon seeing the
 * session, and the exit reported back with the child's own code.
 *
 * **The one seam, and what it does not cover.** The child is this test's own Node binary, and the
 * daemon puts `--session-id <uuid>` first on the command line (§3.1 — that flag is the whole reason
 * PTY mode has no discovery race), which Node's own argument parser rejects before any script runs.
 * So `spawnPty` is wrapped to place the script ahead of the flags. The flag *mapping* itself is not
 * left untested: `claudePtyArgv` is asserted directly in `adapter/src/pty/adapter.test.ts`, and the
 * live proof against the real `claude` binary is a manual run (`cadre run claude`), because that one
 * needs credentials and a model.
 */

const CHILD = `
process.stdout.write("READY\\r\\n");
process.stdin.on("data", (chunk) => {
  const text = chunk.toString("utf8");
  if (text.includes("q")) { process.exit(9); }
  process.stdout.write("SAW:" + text.replace(/\\r/g, "") + "\\r\\n");
});
`;

function childScript(): string {
  const dir = mkdtempSync(join(tmpdir(), "cadre-run-e2e-"));
  const path = join(dir, "child.mjs");
  writeFileSync(path, CHILD);
  return path;
}

interface TestTerminal extends WrapperTerminal {
  keys: AsyncEventQueue<Uint8Array>;
  painted: () => string;
}

function testTerminal(): TestTerminal {
  const keys = new AsyncEventQueue<Uint8Array>();
  const chunks: Uint8Array[] = [];
  return {
    cols: 100,
    rows: 30,
    bytes: keys,
    keys,
    write: (data) => { chunks.push(data); },
    painted: () => Buffer.concat(chunks.map((c) => Buffer.from(c))).toString("utf8"),
  };
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => { setTimeout(resolve, 25); });
  }
}

let daemon: DaemonHandle | undefined;
afterEach(async () => { await daemon?.stop(); daemon = undefined; });

describe("cadre run, end to end against a real PTY child", () => {
  it("launches it, carries bytes both ways, is visible to the daemon, and reports the exit code", async () => {
    const script = childScript();
    const adapter = new ClaudePtyAdapter({
      resolveExecutable: () => process.execPath,
      spawnPty: (options: SpawnPtyOptions) => spawnPty({ ...options, args: [script, ...options.args] }),
    });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const manager = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host: manager });

    const terminal = testTerminal();
    const run = runWrapped({
      client: new TransportClient(`ws://127.0.0.1:${daemon.port}`),
      vendor: "claude",
      cwd: process.cwd(),
      terminal,
      userId: "wrapper",
      name: "wrapper",
      stderr: () => {},
    });

    // Bytes out: the child's own greeting, through the PTY, the bridge's snapshot/deltas, a real
    // socket, and into this terminal.
    await waitFor(() => terminal.painted().includes("READY"), "the child's first bytes");

    // The daemon owns it, and says so: a live pty binding of its own, not a discovered transcript.
    const summaries = manager.listSessionSummaries();
    expect(summaries).toHaveLength(1);
    const sessionId = summaries[0]?.sessionId as string;
    expect(summaries[0]).toMatchObject({ vendor: "claude", state: "alive" as const, status: "running" });
    expect(manager.bindingOf(sessionId)).toMatchObject({ mode: "pty", cols: 100, rows: 30 });

    // Bytes in: a keystroke from this terminal reaches the process — the thing `send()` throws
    // `ReadOnlySessionError` for on a session CADRE did not spawn.
    terminal.keys.push(new Uint8Array(Buffer.from("ping\r", "utf8")));
    await waitFor(() => terminal.painted().includes("SAW:ping"), "the child's echo of our keystroke");

    // And the exit: the child's own code, not a wrapper-invented one.
    terminal.keys.push(new Uint8Array(Buffer.from("q\r", "utf8")));
    const outcome = await run;
    expect(outcome).toEqual({ end: "exited", sessionId, exitCode: 9 });
    // The daemon noticed on its own, from the PTY's exit rather than from anything the wrapper said:
    // the summary is retained (an ended session stays in the roster) with the status flipped.
    await waitFor(
      () => manager.listSessionSummaries()[0]?.status === "ended",
      "the daemon to record the exit",
    );
  }, 90_000);

  it("detaching leaves the child running under the daemon, and a second terminal picks up the screen", async () => {
    // §3.4's point: the session is *shared*, so the wrapper is one viewer among many and closing it
    // must not end the agent. The late joiner also exercises the snapshot ring (§7.4) over the wire.
    const script = childScript();
    const adapter = new ClaudePtyAdapter({
      resolveExecutable: () => process.execPath,
      spawnPty: (options: SpawnPtyOptions) => spawnPty({ ...options, args: [script, ...options.args] }),
    });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const manager = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host: manager });
    const url = `ws://127.0.0.1:${daemon.port}`;

    const first = testTerminal();
    const firstRun = runWrapped({
      client: new TransportClient(url), vendor: "claude", cwd: process.cwd(), terminal: first,
      userId: "wrapper", name: "wrapper", stderr: () => {},
    });
    await waitFor(() => first.painted().includes("READY"), "the child's first bytes");
    const sessionId = manager.listSessionSummaries()[0]?.sessionId as string;

    // Ctrl-]: this terminal leaves; the session does not.
    first.keys.push(new Uint8Array([0x1d]));
    expect(await firstRun).toEqual({ end: "detached", sessionId });
    expect(manager.listSessionSummaries()).toHaveLength(1);

    // A second terminal attaches to the *same* live session and is given the screen so far.
    const second = new TransportClient(url);
    const painted: string[] = [];
    second.onEvent((event) => {
      if (event.type === "pty.snapshot" || event.type === "pty.output") {
        painted.push(Buffer.from(event.dataB64, "base64").toString("utf8"));
      }
    });
    await second.connect();
    second.send({ type: "client.hello", userId: "viewer", name: "viewer" });
    second.send({ type: "pty.attach", sessionId });
    await waitFor(() => painted.join("").includes("READY"), "the late joiner's snapshot");
    // And it can drive it: the keyboard is free, because the wrapper released the turn on its way out
    // (`onDisconnect` would have done it too once the socket closed — the explicit release is what
    // makes it true for a host that detaches without disconnecting).
    second.send({ type: "turn.acquire", sessionId });
    second.send({ type: "pty.input", sessionId, dataB64: Buffer.from("hello\r", "utf8").toString("base64") });
    await waitFor(() => painted.join("").includes("SAW:hello"), "the second terminal's keystroke");
    await second.close();
  }, 90_000);
});

describe("the reserved flag namespace holds against a caller that is not `cadre run`", () => {
  /**
   * The end-to-end half of §3.1's reservation, against the same real stack as the tests above: a
   * real `TransportServer` on a real port, the real `SessionManager`, the real `ClaudePtyAdapter`,
   * real `node-pty`, and a real child on the far side.
   *
   * The client here is a bare `TransportClient` sending `session.spawn` itself — the desktop app, a
   * script, a relay peer. It never touches `parseCliArgs`, so a green `cadre run` test says nothing
   * about it: that was the whole defect. What must hold is that no process starts.
   */
  it("refuses a raw session.spawn that smuggles --resume, and starts nothing", async () => {
    const script = childScript();
    const started: string[][] = [];
    const adapter = new ClaudePtyAdapter({
      resolveExecutable: () => process.execPath,
      spawnPty: (options: SpawnPtyOptions) => {
        started.push(options.args);
        return spawnPty({ ...options, args: [script, ...options.args] });
      },
    });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const manager = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host: manager });

    const client = new TransportClient(`ws://127.0.0.1:${daemon.port}`);
    const errors: string[] = [];
    client.onEvent((event) => {
      if (event.type === "session.event" && event.event.kind === "error" && event.requestId === "smuggler") {
        errors.push(String((event.event.data as { message?: unknown }).message ?? ""));
      }
    });
    await client.connect();
    client.send({ type: "client.hello", userId: "not-cadre-run", name: "not-cadre-run" });
    client.send({
      type: "session.spawn",
      machineId: "m",
      vendor: "claude",
      cwd: process.cwd(),
      requestId: "smuggler",
      // Exactly what the CLI blocks locally, sent by something that never asked the CLI.
      args: { mode: "pty", cols: 80, rows: 24, cliArgs: ["--resume", "11111111-2222-4333-8444-555555555555"] },
    });
    await waitFor(() => errors.length > 0, "the daemon's refusal");
    expect(errors[0]).toMatch(/--resume is reserved by the daemon/);
    // The point of the whole item: no `claude` was launched, so nothing repointed the conversation.
    expect(started).toEqual([]);
    expect(manager.listSessionSummaries()).toEqual([]);
    await client.close();
  }, 90_000);

  it("still launches the same spawn once the reserved flag is out of it", async () => {
    // The control: everything above is identical, so a refusal that came from anywhere else — a
    // rejected schema, a missing adapter, a bad cwd — would fail this test too.
    const script = childScript();
    const adapter = new ClaudePtyAdapter({
      resolveExecutable: () => process.execPath,
      spawnPty: (options: SpawnPtyOptions) => spawnPty({ ...options, args: [script, ...options.args] }),
    });
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const manager = new SessionManager({ registry });
    daemon = await startDaemon({ port: 0, host: manager });

    const client = new TransportClient(`ws://127.0.0.1:${daemon.port}`);
    const created: string[] = [];
    client.onEvent((event) => {
      if (event.type === "session.lifecycle" && event.change === "created" && event.requestId === "honest") {
        created.push(event.sessionId);
      }
    });
    await client.connect();
    client.send({ type: "client.hello", userId: "not-cadre-run", name: "not-cadre-run" });
    client.send({
      type: "session.spawn",
      machineId: "m",
      vendor: "claude",
      cwd: process.cwd(),
      requestId: "honest",
      args: { mode: "pty", cols: 80, rows: 24, cliArgs: ["--verbose"] },
    });
    await waitFor(() => created.length > 0, "the session to be created");
    // And the `created` names the request that asked for it, which is item 2's other half.
    expect(manager.listSessionSummaries().map((s) => s.sessionId)).toEqual(created);
    await client.close();
  }, 90_000);
});
