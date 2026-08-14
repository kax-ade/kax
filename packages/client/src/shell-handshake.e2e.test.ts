/**
 * **A terminal asked for while the socket is still opening.**
 *
 * The window this covers is the first few hundred milliseconds of the app's life: `AppShell` renders
 * `ShellPanelStrip` unconditionally, so "New terminal" is clickable before `bootConnect` has a live
 * WebSocket. `TransportClient.send` holds commands issued in that window and flushes them when the
 * socket opens - which used to put `shell.open` on the wire *before* `client.hello`, because the
 * hello was sent by `connectLocal` only after `await engine.connect(...)` resolved.
 *
 * The daemon's shell authorizer requires an identified caller (`authorizeShell`, `no-identity`), so
 * an open that overtook the hello was refused permanently: no tab, and a refusal blaming the caller
 * for not having said hello. Nothing retried it - the panel asks for the roster on connect, and the
 * roster is empty because the open never happened.
 *
 * Everything below the controller is the shipping stack: a real `TransportServer`, a real
 * `ShellManager`, a real engine and a real store. Only the shell *process* is faked, at the
 * `ShellHandle` seam, because a pty adds nothing to a test about frame ordering.
 */
import { describe, it, expect, afterEach } from "vitest";
import { ShellManager } from "cadred";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { ShellHandle } from "@cadre/adapter";
import { createEngine, type Engine } from "./engine/engine.js";
import { createSessionStore } from "./store/store.js";
import { createController } from "./store/controller.js";

async function waitFor(cond: () => boolean, ms = 1500): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timeout");
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** A shell process, faked at the `ShellHandle` seam. Everything above it is the shipping code. */
function fakeShell(): ShellHandle {
  return {
    pid: 4321,
    shell: "/bin/sh",
    channel: {
      cols: 80,
      rows: 24,
      pid: 4321,
      onData: () => () => {},
      write: () => {},
      resize: () => {},
    },
    onExit: () => {},
    close: () => {},
  };
}

/** A daemon that answers `shell.*` and the two rosters the client asks for on connect. */
function shellOnlyHost(manager: ShellManager): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [] });
        return;
      }
      if (command.type.startsWith("shell.")) manager.handle(command, ctx);
    },
    onEvent(_handler: (event: DaemonEventMsg) => void) {
      return () => {};
    },
    onDisconnect(connectionId: string) {
      manager.onDisconnect(connectionId);
    },
  };
}

let server: TransportServer | undefined;
let shells: ShellManager | undefined;
let engine: Engine | undefined;

afterEach(async () => {
  await engine?.disconnect();
  engine = undefined;
  await shells?.stopAll();
  shells = undefined;
  await server?.stop();
  server = undefined;
});

describe("a terminal opened during the connect handshake", () => {
  it("reaches the daemon with an identity, and a tab appears", async () => {
    shells = new ShellManager({
      roleFor: () => "owner",
      isElevated: () => false,
      spawn: () => fakeShell(),
      defaultCwd: () => "/tmp",
    });
    server = new TransportServer(shellOnlyHost(shells));
    await server.start();

    const store = createSessionStore();
    store.getState().setDaemonUrl(`ws://127.0.0.1:${server.port}`);
    store.getState().setUserId("boot-user");
    store.getState().setName("Boot User");
    engine = createEngine();
    const controller = createController(store, engine);

    /**
     * The click, mid-handshake, and the timing is exact rather than lucky.
     *
     * `connectLocal` runs synchronously as far as `await engine.connect(...)`, and `connect` in turn
     * runs synchronously as far as `await transport.connect()` - which constructs the WebSocket. So
     * the moment the promise below is handed back, the socket exists and is `CONNECTING`: precisely
     * the state in which `TransportClient.send` queues instead of writing.
     */
    const dialling = controller.connect();
    controller.openShell({});
    await dialling;

    await waitFor(() => store.getState().shells.size > 0 || store.getState().shellError !== undefined);
    // Named rather than merely counted: a refusal here is the daemon saying the open arrived before
    // the hello, and that message is the whole diagnosis.
    expect(store.getState().shellError).toBeUndefined();
    expect(store.getState().shells.size).toBe(1);
  });

  /**
   * The other way an open can vanish: no transport at all.
   *
   * Not the same window as the test above - there the socket exists and buffers - but the same
   * outcome for whoever pressed the button, and the one shell command with nothing to retry it. It
   * is reported rather than queued: see `Controller.openShell`.
   */
  it("says so when there is no connection to carry it", async () => {
    const store = createSessionStore();
    store.getState().setDaemonUrl("ws://127.0.0.1:1");
    engine = createEngine();
    const controller = createController(store, engine);

    controller.openShell({});

    expect(store.getState().shells.size).toBe(0);
    expect(store.getState().shellError).toContain("the daemon connection is not up");
  });
});
