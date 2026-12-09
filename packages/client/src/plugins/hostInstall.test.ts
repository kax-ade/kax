import { tauriGodotNative } from "./godotPlayNative.js";
import { GAME_PREVIEW_EDITOR, GAME_PREVIEW_ID, gamePreviewNative } from "./gamePreviewNative.js";
import { pluginAgentTarget } from "./agentTarget.js";
import { hasStandingConsent, pluginConfirmPending, resetPluginConfirm } from "./pluginConfirm.js";
/**
 * The production plugin host: the write rule, the filename it puts on a download, the download
 * itself, and what one `installPluginHost` owns.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { File as NodeFile } from "node:buffer";
import {
  PLUGIN_ASSET_CHUNK,
  type BinaryFrameHeaderMsg,
  type ClientCommandMsg,
  type DaemonEventMsg,
  type PluginCallMsg,
  type PresenceViewer,
  type SessionSummary,
} from "@cadre/protocol";
import {
  ASSET_STUDIO_EDITOR_CONTRIBUTION,
  ASSET_STUDIO_PLUGIN_ID,
  type DownloadTokenMsg,
} from "./assetStudioContract.js";
import {
  THREE_D_PREVIEWER_EDITOR_CONTRIBUTION,
  THREE_D_PREVIEWER_PLUGIN_ID,
  PBR_LIST,
} from "@cadre/3d-previewer-plugin/contract";
import type { Engine, EngineBinaryFrame, EngineStatus } from "../engine/engine.js";
import { emptyContext, type ContextId, type JoinedServer, type RelayContext } from "../store/context.js";
import {
  PluginBridgeSession,
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  resetPluginBridgeMethods,
  type PluginBridgeCallError,
  type PluginBridgeCallRequest,
  type PluginBridgeCallResult,
} from "../workbench/pluginBridge.js";
import { ASSET_TRANSFER_DISPOSED_MESSAGE, ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE } from "./assetStudioTransfers.js";
import { PLUGIN_BRIDGE_OPEN_METHOD } from "./pluginBridgeOpen.js";
import { AssetStudioTransfers } from "./assetStudioTransfers.js";
import {
  PLUGIN_HOST_CALL_TIMEOUT_MS,
  installPluginHost,
  LEGACY_WIDGET_PREFS_KEY,
  installWidgetPrefs,
  pluginAnchorState,
  pluginSessionWritable,
  pluginSessionWorkspace,
  type PluginWriteState,
} from "./hostInstall.js";
import { pluginHostRuntime, resetPluginHostRuntime } from "./hostRuntime.js";
import { bundledPluginRuntime } from "./bundled/host.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { resetPluginRegistry, setMachinePlugins } from "../workbench/pluginRegistry.js";
import { PLUGIN_ASSET_SOURCE_MISSING, readPluginAsset, resetPluginAssetsForTest } from "../workbench/pluginAssets.js";
import { pluginWidgetPrefs, resetPluginWidgetPrefsForTest, setPluginWidgetHidden, type PluginWidgetPrefs } from "../workbench/pluginWidgets.js";
import {
  PLUGIN_CALL_DEFAULT_TIMEOUT_MS,
  PLUGIN_CALL_DISPOSED_MESSAGE,
  PLUGIN_CALL_TIMED_OUT_MESSAGE,
  PluginClient,
  type PluginIdentity,
} from "./pluginClient.js";

const SESSION = "s-1";
const MACHINE = "m-1";
const RELAY_CONTEXT = "srv-1";
/** The per-install `gui-xxxxxx` a direct daemon connection knows this window by. */
const LOCAL_USER = "gui-abc123";
/** The id the *relay* knows the same person by. Deliberately nothing like {@link LOCAL_USER}. */
const RELAY_USER = "u-relay-7";

/** `PluginIdentity.instanceId` is optional, so the tab id is named here rather than read back off it. */
const INSTANCE = "instance-1";

const IDENTITY: PluginIdentity = {
  machineId: MACHINE,
  sessionId: SESSION,
  pluginId: ASSET_STUDIO_PLUGIN_ID,
  contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
  instanceId: INSTANCE,
};

// --------------------------------------------------------------------------------------------
// pluginSessionWritable
// --------------------------------------------------------------------------------------------

function joinedServer(userId: string): JoinedServer {
  return {
    serverId: RELAY_CONTEXT,
    relayUrl: "https://relay.test",
    userId,
    publicKey: "pk",
    secretKey: "sk",
    displayName: "Somebody",
  };
}

/**
 * A {@link PluginWriteState} with one context and, optionally, one roster.
 *
 * `roster: undefined` is **not** the same argument as an empty array and the difference is the
 * whole of cases 3-5: no key at all is a session nobody has broadcast presence for, an empty array
 * is a roster that names nobody.
 */
/**
 * Answer the host's confirmation as a person would: wait for it to be raised, then choose.
 *
 * The gate is asynchronous and deliberately so -- the whole point is that nothing happens between
 * the question and the answer -- so a test cannot simply assert the effect after awaiting the call.
 * It has to answer, and answering is what proves the effect was gated on a gesture at all.
 *
 * Module scope rather than one describe's, because three suites below drive the same gate.
 */
async function allowSend(granted = true): Promise<void> {
  expect(await answerSendIfAsked(granted), "the host never asked").toBe(true);
  /*
    A turn after the answer, so the gated operation's continuation actually runs.

    `answerSendIfAsked` resolves the surface's promise, which schedules the awaiting handler as a
    microtask -- so a caller that asserted on the effect immediately after `await allowSend()` would
    be racing the very thing it is checking. One macrotask turn is enough for every chain here,
    because each `await` on the way is a promise and none of them is a timer.
  */
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * {@link allowSend}, for a case that may legitimately raise nothing: answers if a question appeared,
 * and reports whether one did.
 *
 * Needed because the gate sits after the delivery check, so some outcomes refuse before asking — and
 * "was a question raised" is then an assertion of its own rather than a precondition of the test. A
 * macrotask turn per poll, not a microtask: several awaits sit between the call and the question, so
 * a microtask-only loop can outrun them.
 */
async function answerSendIfAsked(granted = true, standing = false): Promise<boolean> {
  for (let tick = 0; tick < 50 && pluginConfirmPending() === undefined; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const pending = pluginConfirmPending();
  if (pending === undefined) return false;
  pending.finish(granted, standing);
  return true;
}

function writeState(options: {
  kind?: "relay" | "local";
  roster?: PresenceViewer[];
  servers?: JoinedServer[];
  userId?: string;
  /** Overrides the context the active scope points at, so a test can point it at nothing. */
  activeContextId?: ContextId;
}): PluginWriteState {
  const kind = options.kind ?? "local";
  const contextId: ContextId = kind === "local" ? "local" : RELAY_CONTEXT;
  const contexts = new Map<ContextId, RelayContext>([[contextId, emptyContext(kind, contextId)]]);
  const presence = new Map<string, PresenceViewer[]>();
  if (options.roster !== undefined) presence.set(SESSION, options.roster);
  return {
    active: { contextId: options.activeContextId ?? contextId },
    contexts,
    servers: options.servers ?? (kind === "relay" ? [joinedServer(RELAY_USER)] : []),
    userId: options.userId ?? LOCAL_USER,
    presence,
    sessions: new Map<string, SessionSummary>([[
      SESSION,
      {
        sessionId: SESSION,
        machineId: MACHINE,
        vendor: "codex",
        cwd: "/workspace/game",
        name: "Test session",
        status: "running",
        startedAt: "2026-09-02T00:00:00.000Z",
        lastSeq: -1,
        state: "alive",
      },
    ]]),
  };
}

describe("pluginAnchorState", () => {
  it("reports the machine as the connection lists it", () => {
    const state = writeState({});
    expect(pluginAnchorState(state, {}).machine).toBe("none");
    expect(pluginAnchorState(state, { machineId: MACHINE }).machine).toBe("unknown");
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    expect(pluginAnchorState(state, { machineId: MACHINE }).machine).toBe("online");
    state.machines.set(MACHINE, { ...state.machines.get(MACHINE)!, online: false });
    expect(pluginAnchorState(state, { machineId: MACHINE }).machine).toBe("offline");
  });

  it("reports the session as the store holds it: absent waits, ended is terminal", () => {
    const state = writeState({});
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    expect(pluginAnchorState(state, { machineId: MACHINE }).session).toBe("none");
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("present");
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: "gone" }).session).toBe("unknown");
    // Dead but resumable (Claude, Codex, and Antigravity/Gemini) stays present so this tab can
    // follow the chat into a resume.
    state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, status: "running", state: "dead" });
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("present");
    state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, vendor: "gemini" });
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("present");
    // A dead subagent cannot be resumed on its own, so its session anchor is genuinely ended.
    state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, parentSessionId: "s-parent" });
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("ended");
  });

  /**
   * The bug this rule was fixed for (#1157). A **mirrored** conversation's `status` is its binding's
   * liveness: the daemon flips it to `ended` after five idle minutes (`DEFAULT_IDLE`), which is the
   * resting state of any chat nobody is typing into. `state` is the axis that means "over".
   *
   * This is the falsifying case -- with the old rule (`status === "ended"`) the first assertion reads
   * `"ended"` and the git panel says "The chat this tab belonged to has ended." about a chat that is
   * open on screen. `status: "ended"` is deliberately paired with `state: "alive"` here: it is what
   * the store really holds for a live mirror between turns.
   */
  it("does not read an idle mirror's `status` as the chat being over", () => {
    const state = writeState({});
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, status: "ended", state: "alive" });
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("present");
    // A dead `error` chat is dead: the axis that decides is `state`, not `status`.
    state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, status: "error", state: "dead" });
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION }).session).toBe("present");
  });

  it("knows nothing about anchors of another connection", () => {
    const state = writeState({});
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    expect(pluginAnchorState(state, { machineId: MACHINE, sessionId: SESSION, contextId: "elsewhere" })).toEqual({ machine: "unknown", session: "unknown" });
  });
});

describe("pluginSessionWritable", () => {
  it("lets the owner of this machine write when a direct connection has no roster at all", () => {
    expect(pluginSessionWritable(writeState({ kind: "local" }), SESSION)).toBe(true);
  });

  it("reads as collaborator over a relay until the roster arrives, the way the composer does", () => {
    // The daemon resolves the real role per call (`authz.rs`); refusing here before the roster
    // landed is what told a machine's own owner the machine was read-only.
    expect(pluginSessionWritable(writeState({ kind: "relay" }), SESSION)).toBe(true);
    expect(pluginSessionWritable(writeState({ kind: "relay", activeContextId: "srv-gone" }), SESSION)).toBe(true);
    expect(pluginSessionWritable(writeState({ kind: "relay", roster: [] }), SESSION)).toBe(true);
  });

  it("refuses an explicit observer", () => {
    const roster: PresenceViewer[] = [{ userId: RELAY_USER, name: "Me", role: "observer", verified: true }];
    expect(pluginSessionWritable(writeState({ kind: "relay", roster }), SESSION)).toBe(false);
  });

  it("admits an explicit collaborator and an explicit owner", () => {
    for (const role of ["collaborator", "owner"] as const) {
      const roster: PresenceViewer[] = [{ userId: RELAY_USER, name: "Me", role, verified: true }];
      expect(pluginSessionWritable(writeState({ kind: "relay", roster }), SESSION)).toBe(true);
    }
  });

  it("admits a row with no role at all -- a daemon-local, self-declared viewer", () => {
    const roster: PresenceViewer[] = [{ userId: LOCAL_USER, name: "Me" }];
    expect(pluginSessionWritable(writeState({ kind: "local", roster }), SESSION)).toBe(true);
  });

  it("identifies the viewer by the relay's own userId, never the local persisted one", () => {
    // The roster is written the way a relay writes one: relay ids only. A rule reading `state.userId`
    // would miss the row that calls `RELAY_USER` an observer and let the observer write.
    const relayRow: PresenceViewer[] = [{ userId: RELAY_USER, name: "Me", role: "observer", verified: true }];
    expect(pluginSessionWritable(writeState({ kind: "relay", roster: relayRow }), SESSION)).toBe(false);

    // And the converse: an observer row under the *local* id is not this relay viewer's row.
    const localRow: PresenceViewer[] = [{ userId: LOCAL_USER, name: "Me", role: "observer", verified: true }];
    expect(pluginSessionWritable(writeState({ kind: "relay", roster: localRow }), SESSION)).toBe(true);
  });

  it("reads only the session it was asked about", () => {
    const state = writeState({ kind: "relay", roster: [{ userId: RELAY_USER, name: "Me", role: "observer" }] });
    // An observer row for `s-1` says nothing about `s-2`.
    expect(pluginSessionWritable(state, SESSION)).toBe(false);
    expect(pluginSessionWritable(state, "s-2")).toBe(true);
  });
});

describe("pluginSessionWorkspace", () => {
  it("returns only the cwd belonging to the exact machine/session pair", () => {
    const state = writeState({ kind: "local" });
    expect(pluginSessionWorkspace(state, MACHINE, SESSION)).toBe("/workspace/game");
    expect(pluginSessionWorkspace(state, "another-machine", SESSION)).toBeUndefined();
    expect(pluginSessionWorkspace(state, MACHINE, "another-session")).toBeUndefined();
  });
});

// --------------------------------------------------------------------------------------------
// installPluginHost
// --------------------------------------------------------------------------------------------

/**
 * An `Engine` that records what was sent and lets a test push answers back by hand.
 *
 * The same shape `pluginClient.test.ts` hand-writes, plus the binary counters: what these cases ask
 * is *how many* subscriptions one install makes, and only a fake can be asked that.
 */
function createFakeEngine() {
  const events = new Set<(event: DaemonEventMsg) => void>();
  const statuses = new Set<(status: EngineStatus) => void>();
  const binaries = new Set<(frame: EngineBinaryFrame) => void>();
  const sent: ClientCommandMsg[] = [];
  const binaryFrames: EngineBinaryFrame[] = [];
  const engine: Engine = {
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send(command) {
      sent.push(command);
      return true;
    },
    onEvent(handler) {
      events.add(handler);
      return () => events.delete(handler);
    },
    sendBinary(header, payload) {
      binaryFrames.push({ header, payload });
      return true;
    },
    onBinary(handler) {
      binaries.add(handler);
      return () => binaries.delete(handler);
    },
    canReceiveBinary() {
      return true;
    },
    status() {
      return "connected";
    },
    onStatusChange(handler) {
      statuses.add(handler);
      return () => statuses.delete(handler);
    },
    transportInfo() {
      return undefined;
    },
  };
  return {
    engine,
    sent,
    binaryFrames,
    calls: () => sent as PluginCallMsg[],
    emit: (event: DaemonEventMsg) => {
      for (const handler of [...events]) handler(event);
    },
    emitBinary: (header: BinaryFrameHeaderMsg, payload: Uint8Array) => {
      for (const handler of [...binaries]) handler({ header, payload });
    },
    eventHandlerCount: () => events.size,
    statusHandlerCount: () => statuses.size,
    binaryHandlerCount: () => binaries.size,
  };
}

/** The answer a well-behaved daemon sends back, echoing the identity verbatim. */
function resultFor(command: PluginCallMsg, result: unknown): DaemonEventMsg {
  return {
    type: "plugin.result",
    requestId: command.requestId,
    context: command.context,
    pluginId: command.pluginId,
    contributionId: command.contributionId,
    ...(command.instanceId === undefined ? {} : { instanceId: command.instanceId }),
    result,
  };
}

let nonce = 0;

function bridgeRequest(method: string, params?: unknown): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call",
    nonce: `host-n-${++nonce}`,
    ts: Date.now(),
    pluginId: ASSET_STUDIO_PLUGIN_ID,
    contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
    instanceId: INSTANCE,
    machineId: MACHINE,
    sessionId: SESSION,
    method,
    ...(params === undefined ? {} : { params }),
  };
}

function isBridgeError(response: unknown): response is PluginBridgeCallError {
  return (response as { type?: string } | undefined)?.type === "cadre-plugin-bridge.error";
}

function messageOf(response: PluginBridgeCallResult | PluginBridgeCallError | undefined): string | undefined {
  return isBridgeError(response) ? response.message : undefined;
}

const TOKEN: DownloadTokenMsg = {
  token: "tok-1",
  filename: "sheet.png",
  mime: "image/png",
  byteLength: 3,
  expiresAt: "2026-09-02T00:00:00.000Z",
};

describe("plugin image delivery", () => {
  afterEach(() => { resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.unstubAllGlobals(); });

  /**
   * **The turn an image rides is attributed, and attributed the same way the text path's is.**
   *
   * The owner's decision on §11.3 was that a plugin's turn is attributable everywhere; #1090/#1091
   * bought that for `host.sendInput` by building a `pluginOrigin` from the bridge's own identity and
   * passing it to the controller. `host.sendImage` sets the identical turn in motion — it stages the
   * bytes and then types the prompt plus the staged path — and it called `sendInput` with **two
   * arguments**, so the image path's turn went into the transcript as if the person had typed it.
   *
   * The assertion is written as a comparison against the text path rather than as a literal, because
   * the property is *the same attribution*, not *a* attribution: two independent literals here would
   * let the two paths drift to different origins while both stayed green, and the drift is the
   * defect. The literal is asserted too, so a comparison of two `undefined`s cannot pass.
   */
  it("attributes the image turn exactly as the text path attributes its own", async () => {
    vi.stubGlobal("File", NodeFile);
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({
      engine: createFakeEngine().engine,
      store: { getState: () => state },
      sendInput,
      fileSystemFor: () => undefined,
      makeDir: async () => {},
      writeFile: async () => {},
    });
    try {
      const typed = host.runtime.sendInput(IDENTITY, "run the tests");
      await allowSend();
      expect(await typed).toBe(true);

      const staged = host.runtime.sendImage!(IDENTITY, "Improve this sprite", { fileName: "hero.png", bytes: new Uint8Array([1]) });
      await allowSend();
      expect(await staged).toBe(true);

      expect(sendInput).toHaveBeenCalledTimes(2);
      const [textCall, imageCall] = sendInput.mock.calls as unknown as [string, string, unknown][];
      // The image path's utterance is the prompt plus the staged path, as it always was.
      expect(imageCall![1]).toMatch(/^Improve this sprite\n\n\/workspace\/game\/\.cadre\/attachments\/.+-hero\.png$/);
      const expected = { pluginId: ASSET_STUDIO_PLUGIN_ID, contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION };
      expect(textCall![2]).toEqual(expected);
      expect(imageCall![2]).toEqual(expected);
    } finally { host.dispose(); }
  });

  it("uploads the exact image to the session workspace before sending its path", async () => {
    vi.stubGlobal("File", NodeFile);
    const writes: { machineId: string; path: string; bytes: Uint8Array; overwrite?: boolean }[] = [];
    const typed: [string, string][] = [];
    const state = writeState({});
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state },
      fileSystemFor: () => undefined,
      makeDir: async () => {},
      writeFile: async (machineId, path, bytes, options) => { writes.push({ machineId, path, bytes, overwrite: options?.overwrite }); },
      sendInput: (sessionId, text) => typed.push([sessionId, text]),
    });
    const image = { fileName: "hero.png", bytes: new Uint8Array([137, 80, 78, 71]) };
    try {
      const allowed = host.runtime.sendImage!(IDENTITY, "Improve this sprite", image);
      // Confirmed **before** the write: this method's first effect is bytes on disk, so the ask has
      // to arrive ahead of `adapter.add` rather than after it.
      await allowSend();
      expect(await allowed).toBe(true);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toMatchObject({ machineId: MACHINE, bytes: image.bytes, overwrite: false });
      expect(writes[1]!.path).toMatch(/^\/workspace\/game\/\.cadre\/attachments\/.+-hero\.png$/);
      expect(typed).toEqual([[SESSION, `Improve this sprite\n\n${writes[1]!.path}`]]);
      expect(await host.runtime.sendImage!({ ...IDENTITY, machineId: "other" }, "wrong machine", image)).toBe(false);
      expect(typed).toHaveLength(1);
    } finally { host.dispose(); }
  });

  it("keeps the message unsent when the upload fails or the session moves while uploading", async () => {
    vi.stubGlobal("File", NodeFile);
    for (const failure of ["write", "move"] as const) {
      const state = writeState({});
      const sendInput = vi.fn();
      const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput,
        fileSystemFor: () => undefined,
        makeDir: async () => {},
        writeFile: async (_machine, path) => {
          if (path.endsWith(".gitignore")) return;
          if (failure === "write") throw new Error("offline");
          state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, cwd: "/workspace/different" });
        },
      });
      try {
        const pending = host.runtime.sendImage!(IDENTITY, "Improve", { fileName: "hero.png", bytes: new Uint8Array([1]) });
        /*
          The expectation is attached **before** the answer, because answering now yields a turn and
          the "write" case rejects inside that turn. Attaching it afterwards left the rejection
          unhandled for a tick, which vitest reports as an unhandled error and fails the file on --
          correctly, since an unhandled rejection is how a real caller would lose the failure too.
        */
        const settled = failure === "write" ? expect(pending).rejects.toThrow("offline") : pending.then((value) => expect(value).toBe(false));
        await allowSend();
        await settled;
        expect(sendInput).not.toHaveBeenCalled();
      } finally { host.dispose(); }
    }
  });
});

describe("installPluginHost", () => {
  afterEach(() => {
    resetPluginConfirm();
    resetPluginBridgeMethods();
    resetPluginHostRuntime();
    resetPluginAssetsForTest();
    vi.restoreAllMocks();
  });

  /** The host, over a fake engine and a state a test can mutate between `canWrite` calls. */
  function install(state: PluginWriteState = writeState({ kind: "local" })) {
    const fake = createFakeEngine();
    const typed: [string, string][] = [];
    const host = installPluginHost({
      engine: fake.engine,
      store: { getState: () => state },
      sendInput: (sessionId, text) => typed.push([sessionId, text]),
      fileSystemFor: () => undefined,
    });
    return { fake, host, typed };
  }

  it("binds native proof authority to the live local viewer, registered project and session workspace", () => {
    const state = writeState({});
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.connection = "connected";
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    const project = { projectId: "p-1", machineId: MACHINE, name: "Game", path: "/workspace/game", vcs: { kind: "none", refKind: "branch", capabilities: { isolation: "none" as const, branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false } }, health: "ok" as const };
    state.projects = new Map([[project.projectId, project]]);
    const { host } = install(state);
    try {
      const identity = { ...IDENTITY, workspacePath: project.path, contextId: "local" };
      const scope = () => pluginHostRuntime()!.buildProofScope!(identity);
      const original = scope();
      expect(original).toBeDefined();
      state.userId = "another-local-viewer";
      expect(scope()).not.toBe(original);
      state.userId = LOCAL_USER;
      state.projects!.set(project.projectId, { ...project, projectId: "p-replaced" });
      expect(scope()).not.toBe(original);
      state.projects!.clear();
      expect(scope()).toBeUndefined();
      state.projects!.set(project.projectId, project);
      state.connection = "disconnected";
      expect(scope()).toBeUndefined();
      state.connection = "connected";
      state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, cwd: "/another-checkout" });
      expect(scope()).toBeUndefined();
      const workerIdentity = { ...identity, workspacePath: "/another-checkout" };
      expect(pluginHostRuntime()!.buildProofScope!(workerIdentity)).toBeUndefined();
      expect(pluginHostRuntime()!.buildProofScope!(workerIdentity, project.path)).toBeDefined();
      state.sessions.set(SESSION, { ...state.sessions.get(SESSION)!, cwd: project.path });
      expect(scope()).toBe(original);
      expect(pluginHostRuntime()!.buildProofScope!({ ...identity, machineId: "foreign" })).toBeUndefined();
      state.active = { contextId: RELAY_CONTEXT };
      expect(scope()).toBeUndefined();
    } finally {
      host.dispose();
    }
  });

  /**
   * The `open` family's wiring, from the seam outward: what a frame's call actually reaches.
   *
   * The bridge's own tests prove *which arm* runs; this proves the arm is connected to something —
   * that `installPluginHost` hands the pane a real registration rather than the missing-opener
   * stand-in, and that the opener receives the identity's own session and the frame's target. Both
   * halves are needed because either can be wrong alone: an arm that answers correctly but was never
   * wired is a plugin whose clicks do nothing, which is the failure the method exists to end.
   */
  describe("the open family", () => {
    function installWithOpener() {
      const opened: [string, string][] = [];
      const host = installPluginHost({
        engine: createFakeEngine().engine,
        store: { getState: () => writeState({ kind: "local" }) },
        sendInput: () => {},
        fileSystemFor: () => undefined,
        open: { openReviewDiff: async (sessionId, target) => { opened.push([sessionId, target]); } },
      });
      return { host, opened };
    }

    it("answers the host's own method and opens in the identity's session", async () => {
      const { host, opened } = installWithOpener();
      const registration = host.openRegistration(bridgeRequest(PLUGIN_BRIDGE_OPEN_METHOD, { target: "commit:4f2a1c9" }));
      expect(registration).toBeDefined();
      await registration!.handler({ target: "commit:4f2a1c9" }, { ...IDENTITY, instanceId: INSTANCE }, {} as never);
      expect(opened).toEqual([[SESSION, "commit:4f2a1c9"]]);
      host.dispose();
    });

    it("answers nothing for a method that is not its own, leaving the forward in place", () => {
      const { host } = installWithOpener();
      // `undefined` here is what lets an ordinary plugin method reach its own service; the
      // reservation in `pluginBridge.ts` is what keeps a `cadre-plugin-bridge.*` name from
      // following it there. Both are load-bearing, and they are asserted in different files on
      // purpose: this one owns "the family only claims its own name".
      expect(host.openRegistration(bridgeRequest("plugin.data.vcs.summary", { sessionId: SESSION }))).toBeUndefined();
      expect(host.openRegistration(bridgeRequest("status", {}))).toBeUndefined();
      host.dispose();
    });

    it("refuses a call when the host was built with no opener, rather than answering nothing", async () => {
      const { host } = install();   // no `open` dep
      const registration = host.openRegistration(bridgeRequest(PLUGIN_BRIDGE_OPEN_METHOD, { target: "commit:4f2a1c9" }));
      // Still a registration — the name is claimed — whose handler fails. An `undefined` here would
      // be the fall-through, and the fall-through is what reaches a plugin's own service.
      expect(registration).toBeDefined();
      await expect(registration!.handler({ target: "commit:4f2a1c9" }, { ...IDENTITY, instanceId: INSTANCE }, {} as never))
        .rejects.toThrow(/not wired/);
      host.dispose();
    });
  });

  it("admits local project Godot without a chat and rejects another connection, host, or lost access", async () => {
    vi.spyOn(tauriGodotNative, "supported").mockReturnValue(true);
    const state = writeState({ kind: "local" });
    state.sessions.clear();
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    const { host } = install(state);
    const identity = { pluginId: "cadre.godot-play", contributionId: "cadre.godot-play.editor", instanceId: INSTANCE,
      machineId: MACHINE, workspacePath: "/workspace/game", contextId: "local" };
    const capabilities = async (scope = identity) => {
      const session = new PluginBridgeSession(scope, () => host.runtime.canWrite(scope.machineId, undefined, scope.workspacePath, scope.contextId));
      try { return await session.handle({ type: "cadre-plugin-bridge.call", nonce: "capabilities", ts: Date.now(), ...scope, method: "host.capabilities", params: {} }); }
      finally { session.dispose(); }
    };
    try {
      expect(await capabilities()).toMatchObject({ result: { native: true, canWrite: true } });
      expect(await capabilities({ ...identity, contextId: "other-connection" })).toMatchObject({ result: { native: false, canWrite: false } });
      expect(await capabilities({ ...identity, machineId: "other-machine" })).toMatchObject({ result: { native: false, canWrite: false } });
      state.machineAccess = new Map([[MACHINE, "read"]]);
      expect(await capabilities()).toMatchObject({ result: { native: true, canWrite: false } });
      state.active = { contextId: "relay" };
      expect(await capabilities()).toMatchObject({ result: { native: false, canWrite: false } });
    } finally { host.dispose(); }
  });

  it("forwards a machine-only Zero assistance call through the installed host", async () => {
    const state = writeState({ kind: "local" });
    state.sessions.clear();
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    const { fake, host } = install(state);
    const identity = { pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor", instanceId: INSTANCE,
      machineId: MACHINE, contextId: "local" };
    const session = new PluginBridgeSession(identity, () => host.runtime.canWrite(MACHINE, undefined, undefined, "local"));
    try {
      const pending = session.handle({ type: "cadre-plugin-bridge.call", nonce: "help-status", ts: Date.now(),
        ...identity, method: "status", params: {} });
      await vi.waitFor(() => expect(fake.sent).toHaveLength(1));
      expect(fake.calls()[0]).toMatchObject({ type: "plugin.call", context: { machineId: MACHINE },
        contributionId: "cadre.gear-zero-help.editor", method: "status" });
      const envelope = { ok: true, value: { connected: true, canAssistRooms: true } };
      fake.emit(resultFor(fake.calls()[0]!, envelope));
      const reply = await pending;
      expect(reply?.type).toBe("cadre-plugin-bridge.result");
      if (reply?.type !== "cadre-plugin-bridge.result") throw new Error("assistance status refused");
      const result = reply.result as { encoding: string; bytes: ArrayBuffer };
      expect(result.encoding).toBe("json");
      expect(JSON.parse(new TextDecoder().decode(result.bytes))).toEqual(envelope);
      // Keep the write gate open to exercise the local identity guard independently.
      const foreignIdentity = { ...identity, contextId: "relay" };
      const foreign = new PluginBridgeSession(foreignIdentity, () => true);
      try {
        expect((await foreign.handle({ type: "cadre-plugin-bridge.call", nonce: "help-foreign", ts: Date.now(),
          ...foreignIdentity, method: "status", params: {} }))?.type).toBe("cadre-plugin-bridge.error");
      } finally { foreign.dispose(); }
      const wrongMachine = new PluginBridgeSession(identity, () => true);
      state.contexts.get("local")!.machines.clear();
      state.machines.clear();
      try {
        expect((await wrongMachine.handle({ type: "cadre-plugin-bridge.call", nonce: "help-wrong-machine", ts: Date.now(),
          ...identity, method: "status", params: {} }))?.type).toBe("cadre-plugin-bridge.error");
      } finally { wrongMachine.dispose(); }
      state.machines.set(MACHINE, machine);
      state.contexts.get("local")!.machines.set(MACHINE, machine);
      state.active = { contextId: "relay" };
      expect((await session.handle({ type: "cadre-plugin-bridge.call", nonce: "help-remote", ts: Date.now(),
        ...identity, method: "status", params: {} }))?.type).toBe("cadre-plugin-bridge.error");
      expect(fake.sent).toHaveLength(1);
    } finally { session.dispose(); host.dispose(); }
  });

  it("owns one client and one transfers, each subscribed to the engine exactly once", () => {
    const fake = createFakeEngine();
    expect(fake.eventHandlerCount()).toBe(0);

    const host = installPluginHost({
      engine: fake.engine,
      store: { getState: () => writeState({ kind: "local" }) },
      sendInput: () => {},
      fileSystemFor: () => undefined,
    });

    expect(host.client).toBeInstanceOf(PluginClient);
    expect(host.transfers).toBeInstanceOf(AssetStudioTransfers);
    // Two of each: the `PluginClient`'s own subscription, and the `DaemonFsClient` the transfers
    // object builds internally to stage an upload's bytes -- one of each per page, not per pane. A
    // second subscription per pane would add and remove handlers under the very iteration
    // delivering a frame.
    expect(fake.eventHandlerCount()).toBe(2);
    expect(fake.statusHandlerCount()).toBe(2);
    expect(fake.binaryHandlerCount()).toBe(2);

    host.dispose();
  });

  it("installs itself into the seam, and un-installs on dispose", () => {
    const { host } = install();
    expect(pluginHostRuntime()).toBe(host.runtime);
    host.dispose();
    expect(pluginHostRuntime()).toBeUndefined();
  });

  it("routes a Game Library preview through the installed production host", async () => {
    const store = createSessionStore();
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    store.getState().setMachines([machine]);
    const identity = {
      pluginId: "cadre.game-library",
      contributionId: "cadre.game-library.editor",
      instanceId: INSTANCE,
      machineId: MACHINE,
      contextId: "local",
    };
    setMachinePlugins(MACHINE, [{
      enabled: true,
      manifest: {
        id: identity.pluginId, name: "Game Library", version: "1.0.0", engines: { cadre: "*" },
        permissions: [], contributions: [{
          kind: "editor", id: identity.contributionId, title: "Game Library", entry: "editor.html",
          scope: { min: "machine", max: "machine" },
        }],
      },
    }]);
    store.getState().setPluginInstalled(identity.pluginId, true);
    const inspectProject = vi.fn(async () => { throw new Error("fixture inspection stopped"); });
    const controller = { inspectProject } as unknown as Controller;
    const host = installPluginHost({
      ...bundledPluginRuntime({ store, controller }),
      engine: createFakeEngine().engine,
      store,
      sendInput: vi.fn(),
      fileSystemFor: () => undefined,
    });
    const session = new PluginBridgeSession(identity, () => true);
    const request = { ...bridgeRequest("gameLibrary.preview", { kind: "adopt", path: "/games/existing" }),
      ...identity, sessionId: undefined };
    try {
      await session.handle(request);
      expect(inspectProject).toHaveBeenCalledTimes(1);
      expect(inspectProject).toHaveBeenCalledWith(MACHINE, "/games/existing");
      host.dispose();
      expect(messageOf(await session.handle({ ...request, nonce: "library-after-dispose" }))).toBe(
        'no handler registered for "gameLibrary.preview"',
      );
    } finally {
      session.dispose();
      host.dispose();
      resetPluginRegistry();
    }
  });

  it("registers Toolbox catalogue, execution and shelf methods with the production host", async () => {
    const store = createSessionStore();
    const host = installPluginHost({
      ...bundledPluginRuntime({ store, controller: {} as Controller }),
      engine: createFakeEngine().engine,
      store,
      sendInput: vi.fn(),
      fileSystemFor: () => undefined,
    });
    const identity = {
      pluginId: "cadre.game-design",
      contributionId: "cadre.game-design.toolbox",
      instanceId: INSTANCE,
      machineId: MACHINE,
      contextId: "local",
    };
    const session = new PluginBridgeSession(identity, () => true);
    const methods = ["host.toolbox.services", "host.toolbox.execution.list", "host.toolbox.shelves.begin"];
    const call = (method: string) => session.handle({ ...bridgeRequest(method), ...identity, sessionId: undefined });
    try {
      for (const method of methods) {
        expect(messageOf(await call(method))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      }
      host.dispose();
      for (const method of methods) {
        expect(messageOf(await call(method))).toBe(`no handler registered for "${method}"`);
      }
    } finally {
      session.dispose();
      host.dispose();
    }
  });

  it("limits the installed Tripo and Game Export bridges to the local machine", async () => {
    const state = writeState({});
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    const tripo = { pluginId: "cadre.tripo", contributionId: "cadre.tripo.editor", instanceId: INSTANCE,
      machineId: MACHINE, contextId: "local" };
    const gameExport = { ...tripo, pluginId: "cadre.game-export", contributionId: "cadre.game-export.editor",
      workspacePath: "/workspace/game" };
    state.installedPlugins = [tripo.pluginId, gameExport.pluginId];
    setMachinePlugins(MACHINE, [tripo, gameExport].map(identity => ({
      enabled: true,
      manifest: {
        id: identity.pluginId, name: identity.pluginId, version: "1.0.0", engines: { cadre: "*" },
        permissions: [], contributions: [{
          kind: "editor", id: identity.contributionId, title: identity.pluginId, entry: "editor.html",
          scope: { min: "machine", max: "session" },
        }],
      },
    })));
    const { host, fake } = install(state);
    const tripoSession = new PluginBridgeSession(tripo, () => true);
    const exportSession = new PluginBridgeSession(gameExport, () => true);
    const context = () => tripoSession.handle({ ...bridgeRequest("host.context"), ...tripo, sessionId: undefined });
    const review = () => exportSession.handle({
      ...bridgeRequest("export.review", {}), ...gameExport, sessionId: undefined,
    });
    try {
      expect(await context()).toMatchObject({
        type: "cadre-plugin-bridge.result", result: { ok: true, value: { hasSession: false } },
      });
      const localReview = review();
      await vi.waitFor(() => expect(fake.calls()).toHaveLength(1));
      const call = fake.calls()[0]!;
      expect(call).toMatchObject({ pluginId: gameExport.pluginId, method: "export.review" });
      fake.emit(resultFor(call, { ok: true, value: {} }));
      await localReview;

      state.active = { contextId: RELAY_CONTEXT };
      expect(messageOf(await context())).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      const refused = await review();
      expect(refused).toMatchObject({ type: "cadre-plugin-bridge.result", result: { bytes: expect.anything() } });
      const payload = (refused as PluginBridgeCallResult).result as { bytes: Uint8Array | ArrayBuffer };
      expect(JSON.parse(new TextDecoder().decode(payload.bytes))).toMatchObject({
        ok: false, error: { code: "GAME_EXPORT" },
      });
      expect(fake.calls()).toHaveLength(1);

      state.active = { contextId: "local" };
      host.dispose();
      expect(messageOf(await context())).toBe('no handler registered for "host.context"');
      expect(messageOf(await review())).toBe('no handler registered for "export.review"');
    } finally {
      tripoSession.dispose();
      exportSession.dispose();
      host.dispose();
      resetPluginRegistry();
    }
  });

  it("installs and disposes the Blender and model bridges with the production host", async () => {
    const state = writeState({});
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    const identity = {
      pluginId: THREE_D_PREVIEWER_PLUGIN_ID, contributionId: THREE_D_PREVIEWER_EDITOR_CONTRIBUTION,
      instanceId: INSTANCE, machineId: MACHINE, sessionId: SESSION, contextId: "local",
    };
    const plugins = [
      { pluginId: identity.pluginId, contributionId: identity.contributionId },
      { pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets" },
    ];
    state.installedPlugins = plugins.map(({ pluginId }) => pluginId);
    setMachinePlugins(MACHINE, plugins.map(({ pluginId, contributionId }) => ({
      enabled: true,
      manifest: {
        id: pluginId, name: pluginId, version: "1.0.0", engines: { cadre: "*" },
        permissions: [], contributions: [{
          kind: "editor", id: contributionId, title: pluginId, entry: "editor.html",
          scope: { min: "project", max: "session" },
        }],
      },
    })));
    const { host, fake } = install(state);
    const session = new PluginBridgeSession(identity, () => true);
    const call = (method: string) => session.handle({ ...bridgeRequest(method, {}), ...identity });
    try {
      const routed = [
        { method: "blender.program.discover", pluginId: identity.pluginId, contributionId: identity.contributionId },
        { method: "blender.program.installation", pluginId: identity.pluginId, contributionId: identity.contributionId },
        { method: "model.read", pluginId: "cadre.game-design", contributionId: "cadre.game-design.assets" },
      ];
      for (const [index, route] of routed.entries()) {
        const pending = call(route.method);
        await vi.waitFor(() => expect(fake.calls()).toHaveLength(index + 1));
        const command = fake.calls()[index]!;
        expect(command).toMatchObject(route);
        fake.emit(resultFor(command, { ok: true, value: [] }));
        expect(await pending).toMatchObject({ result: { ok: true, value: [] } });
      }
      expect(await call("host.blenderProgramPicker")).toMatchObject({ result: { ok: true, value: { available: false } } });
      expect(await call("host.cancelBlenderInstall")).toMatchObject({ result: { ok: true, value: { cancelled: false } } });

      state.active = { contextId: RELAY_CONTEXT };
      expect(await call("blender.program.installation")).toMatchObject({ type: "cadre-plugin-bridge.error" });
      expect(fake.calls()).toHaveLength(routed.length);

      state.active = { contextId: "local" };
      host.dispose();
      for (const method of ["blender.program.discover", "host.blenderProgramPicker", "host.cancelBlenderInstall", "model.read"]) {
        expect(messageOf(await call(method))).toBe(`no handler registered for "${method}"`);
      }
    } finally {
      session.dispose();
      host.dispose();
      resetPluginRegistry();
    }
  });

  it("offers preview evidence and phone methods only on the original local connection", async () => {
    vi.spyOn(gamePreviewNative, "supported").mockReturnValue(true);
    const state = writeState({});
    const machine = { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" };
    state.machines = new Map([[MACHINE, machine]]);
    state.contexts.get("local")!.machines.set(MACHINE, machine);
    state.installedPlugins = [GAME_PREVIEW_ID];
    setMachinePlugins(MACHINE, [{
      enabled: true,
      manifest: {
        id: GAME_PREVIEW_ID, name: "Game Preview", version: "1.0.0", engines: { cadre: "*" },
        permissions: [], contributions: [{
          kind: "editor", id: GAME_PREVIEW_EDITOR, title: "Game Preview", entry: "editor.html",
          scope: { min: "project", max: "session" },
        }],
      },
    }]);
    const { host } = install(state);
    const identity = { ...IDENTITY, pluginId: GAME_PREVIEW_ID, contributionId: GAME_PREVIEW_EDITOR,
      instanceId: INSTANCE, contextId: "local" };
    const session = new PluginBridgeSession(identity, () => true);
    const call = (method: string) => session.handle({ ...bridgeRequest(method, {}), ...identity });
    try {
      expect(await call("host.capabilities")).toMatchObject({ result: { native: true, evidence: true, phone: true } });
      expect(messageOf(await call("phone.last"))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      expect(await call("evidence.capture")).toMatchObject({ result: { ok: false, error: { code: "revoked" } } });

      state.active = { contextId: RELAY_CONTEXT };
      expect(await call("host.capabilities")).toMatchObject({ result: { native: false, evidence: false, phone: false } });
      expect(messageOf(await call("phone.last"))).toBe(PLUGIN_BRIDGE_GENERIC_FAILURE);
      expect(await call("evidence.capture")).toMatchObject({ result: { ok: false, error: { code: "revoked" } } });

      state.active = { contextId: "local" };
      host.dispose();
      expect(messageOf(await call("phone.last"))).toBe('no handler registered for "phone.last"');
      expect(messageOf(await call("evidence.capture"))).toBe('no handler registered for "evidence.capture"');
    } finally {
      session.dispose();
      host.dispose();
      resetPluginRegistry();
    }
  });

  it("installs the engine-backed asset source, and un-installs it on dispose", async () => {
    const { fake, host } = install();
    // A read through the seam reaches the engine as `machine.plugins.asset.read` for that machine.
    const pending = readPluginAsset(MACHINE, "p", "1.0.0", "icon.svg");
    const sent = fake.sent.find((c) => c.type === "machine.plugins.asset.read");
    expect(sent).toMatchObject({ machineId: MACHINE, pluginId: "p", path: "icon.svg" });
    fake.emitBinary({ type: PLUGIN_ASSET_CHUNK, requestId: sent!.requestId!, machineId: MACHINE, seq: 0, final: true }, new Uint8Array([1]));
    expect(await pending).toEqual(new Uint8Array([1]));
    host.dispose();
    await expect(readPluginAsset(MACHINE, "p", "1.0.1", "icon.svg")).rejects.toThrow(PLUGIN_ASSET_SOURCE_MISSING);
  });

  it("forwards `call` to the one client, with the identity it was handed", async () => {
    const { fake, host } = install();
    const pending = host.runtime.call(IDENTITY, "listProjects", { includeArchived: true });

    expect(fake.sent).toHaveLength(1);
    const command = fake.calls()[0]!;
    expect(command).toMatchObject({
      type: "plugin.call",
      context: { machineId: MACHINE, sessionId: SESSION },
      pluginId: ASSET_STUDIO_PLUGIN_ID,
      contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
      instanceId: INSTANCE,
      method: "listProjects",
      params: { includeArchived: true },
    });

    fake.emit(resultFor(command, { projects: [] }));
    await expect(pending).resolves.toEqual({ projects: [] });
    host.dispose();
  });

  it("forwards `upload` to the transfers, which stages the bytes then calls importPath", async () => {
    const { fake, host } = install();
    const pending = host.runtime.upload(
      IDENTITY,
      { projectId: "p-1", fileName: "hero.png" },
      new Uint8Array([1, 2, 3, 4]),
    );
    // The machine write is gated like any other: staging puts bytes on somebody's disk, and having
    // write *authority* is not the same as the person having seen what is about to be written.
    expect(fake.sent.some((c) => c.type === "fs.mkdir")).toBe(false);
    await allowSend();

    // The staging directory is made first (a fresh workspace has none), then the file is written.
    const mkdir = fake.sent.find((c) => c.type === "fs.mkdir");
    if (mkdir === undefined) throw new Error("no fs.mkdir was sent");
    expect((mkdir as { path: string }).path).toBe("/workspace/game/.cadre/asset-studio/.import-tmp");
    fake.emit({ type: "fs.mkdir.result", requestId: mkdir.requestId, machineId: IDENTITY.machineId, path: (mkdir as { path: string }).path });
    const write = await vi.waitFor(() => {
      const found = fake.sent.find((c) => c.type === "fs.writeFile");
      if (found === undefined) throw new Error("no fs.writeFile was sent");
      return found;
    });
    expect((write as { path: string }).path).toMatch(
      /^\/workspace\/game\/\.cadre\/asset-studio\/\.import-tmp\//,
    );
    // The transfers object's staging write, not the plugin client: a `client.call` alone would
    // carry no frames at all.
    expect(fake.binaryFrames.length).toBeGreaterThan(0);
    fake.emit({
      type: "fs.writeFile.result",
      requestId: write.requestId,
      machineId: IDENTITY.machineId,
      path: (write as { path: string }).path,
      bytes: 4,
    });

    const command = await vi.waitFor(() => {
      const found = fake.sent.find((c) => c.type === "plugin.call" && c.method === "importPath") as
        | PluginCallMsg
        | undefined;
      if (found === undefined) throw new Error("importPath was not called yet");
      return found;
    });
    fake.emit(resultFor(command, { uploaded: true }));
    await expect(pending).resolves.toEqual({ uploaded: true });
    host.dispose();
  });

  it("forwards `download` to the transfers, and dispose fails it rather than leaving it open", async () => {
    const { fake, host } = install();
    const pending = host.runtime.download(IDENTITY, TOKEN);
    const rejects = expect(pending).rejects.toThrow(ASSET_TRANSFER_DISPOSED_MESSAGE);

    const command = fake.calls()[0]!;
    expect(command.method).toBe("download");
    expect(command.params).toEqual({ token: "tok-1" });

    host.dispose();
    await rejects;
  });

  it("forwards `sendInput` to the controller under the identity's session, and refuses without one", async () => {
    const { host, typed } = install();
    const allowed = host.runtime.sendInput(IDENTITY, "draw a knight");
    await allowSend();
    expect(await allowed).toBe(true);
    expect(typed).toEqual([[SESSION, "draw a knight"]]);
    // No session to bind to: refused before any question is asked, so nothing is raised.
    expect(await host.runtime.sendInput({ ...IDENTITY, sessionId: undefined }, "nowhere")).toBe(false);
    expect(pluginConfirmPending()).toBeUndefined();
    expect(typed).toHaveLength(1);
    host.dispose();
  });

  /*
    Three deadlines sit on one Asset Studio call: the daemon's service timeout (120 s,
    `supervisor.rs::REQUEST_TIMEOUT_MS`), this host's, and the frame's (130 s, "slightly above the
    daemon's own, so its answer wins the race"). The host's used to be the client default of 30 s,
    which made it the one that always fired first: an export that took 45 s was reported failed to
    the user while the daemon finished it and minted a download token nobody redeemed.
  */
  it("waits on a forwarded call at least as long as the daemon's own service timeout", async () => {
    vi.useFakeTimers();
    try {
      const { fake, host } = install();
      const pending = host.runtime.call(IDENTITY, "exportPack", {});
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });

      // Past the old default, and past the daemon's whole service timeout: still waiting.
      await vi.advanceTimersByTimeAsync(PLUGIN_CALL_DEFAULT_TIMEOUT_MS);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(120_000 - PLUGIN_CALL_DEFAULT_TIMEOUT_MS);
      expect(settled).toBe(false);
      expect(PLUGIN_HOST_CALL_TIMEOUT_MS).toBeGreaterThan(120_000);
      expect(PLUGIN_HOST_CALL_TIMEOUT_MS).toBeLessThan(130_000);

      // The daemon's answer, late, still lands on a live call.
      fake.emit(resultFor(fake.calls()[0]!, { packed: true }));
      await expect(pending).resolves.toEqual({ packed: true });
      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets an Assets import finish within its daemon budget within the host bridge timeout", async () => {
    vi.useFakeTimers();
    try {
      const { fake, host } = install();
      const pending = host.runtime.call({ ...IDENTITY, pluginId: "cadre.gear-zero-assets" }, "assets.import", {});
      let settled = false;
      void pending.then(() => { settled = true; }, () => { settled = true; });
      await vi.advanceTimersByTimeAsync(300_000);
      expect(settled).toBe(false);
      fake.emit(resultFor(fake.calls()[0]!, { imported: true }));
      await expect(pending).resolves.toEqual({ imported: true });
      host.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("does give up on a forwarded call the daemon never answers, before the frame does", async () => {
    vi.useFakeTimers();
    try {
      const { host } = install();
      const pending = host.runtime.call(IDENTITY, "exportPack", {});
      const rejects = expect(pending).rejects.toThrow(PLUGIN_CALL_TIMED_OUT_MESSAGE);
      await vi.advanceTimersByTimeAsync(PLUGIN_HOST_CALL_TIMEOUT_MS);
      await rejects;
      host.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a pending plugin call on dispose, so nothing is left awaiting an answer", async () => {
    const { fake, host } = install();
    const pending = host.runtime.call(IDENTITY, "listProjects");
    const rejects = expect(pending).rejects.toThrow(PLUGIN_CALL_DISPOSED_MESSAGE);
    expect(fake.sent).toHaveLength(1);

    host.dispose();
    await rejects;
  });

  it("registers Asset Studio's methods, and dispose unregisters them", async () => {
    const { fake, host } = install();
    const session = new PluginBridgeSession(
      { pluginId: ASSET_STUDIO_PLUGIN_ID, contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION, instanceId: INSTANCE, machineId: MACHINE, sessionId: SESSION },
      () => true,
    );

    const pending = session.handle(bridgeRequest("listProjects", { includeArchived: false }));
    // The registration is what puts this on the wire at all; without one the bridge refuses.
    expect(fake.sent).toHaveLength(1);
    fake.emit(resultFor(fake.calls()[0]!, { projects: [] }));
    expect(await pending).toMatchObject({ type: "cadre-plugin-bridge.result", result: { projects: [] } });

    host.dispose();
    // Not the generic failure: an *unregistered* method is refused before any handler runs, which
    // is the state the bridge is in once the disposer has run.
    expect(messageOf(await session.handle(bridgeRequest("listProjects")))).toBe(
      'no handler registered for "listProjects"',
    );
    // And nothing new reached the engine: the handler is gone, so the refusal never got that far.
    expect(fake.sent).toHaveLength(1);
  });

  it("registers cadre.3d-previewer's read-only bridge, and dispose unregisters it", async () => {
    const { host } = install();
    const identity = {
      pluginId: THREE_D_PREVIEWER_PLUGIN_ID,
      contributionId: THREE_D_PREVIEWER_EDITOR_CONTRIBUTION,
      instanceId: INSTANCE,
      machineId: MACHINE,
      sessionId: SESSION,
    };
    const session = new PluginBridgeSession(identity, () => true);
    const call: PluginBridgeCallRequest = {
      type: "cadre-plugin-bridge.call",
      nonce: "pbr-list",
      ts: Date.now(),
      ...identity,
      method: PBR_LIST,
    };
    expect(await session.handle(call)).toMatchObject({
      type: "cadre-plugin-bridge.result",
      result: { error: expect.stringMatching(/workspace/i) },
    });

    host.dispose();
    expect(messageOf(await session.handle({ ...call, nonce: "pbr-list-after-dispose" }))).toBe(
      `no handler registered for "${PBR_LIST}"`,
    );
  });

  it("is idempotent on dispose", async () => {
    const { fake, host } = install();
    const pending = host.runtime.call(IDENTITY, "listProjects");
    const rejects = expect(pending).rejects.toThrow(PLUGIN_CALL_DISPOSED_MESSAGE);

    host.dispose();
    await rejects;
    expect(pluginHostRuntime()).toBeUndefined();

    // A second, and a third: no throw, nothing re-failed, nothing re-sent.
    expect(() => {
      host.dispose();
      host.dispose();
    }).not.toThrow();
    expect(fake.sent).toHaveLength(1);
  });

  it("does not un-install a runtime installed after it", () => {
    const first = install();
    const second = install();
    expect(pluginHostRuntime()).toBe(second.host.runtime);

    first.host.dispose();
    // The disposer removes *this* runtime and leaves a later one alone.
    expect(pluginHostRuntime()).toBe(second.host.runtime);
    second.host.dispose();
  });

  it("reads the write rule live, so a role change lands on the very next canWrite", () => {
    const roster: PresenceViewer[] = [{ userId: RELAY_USER, name: "Me", role: "collaborator", verified: true }];
    const state = writeState({ kind: "relay", roster });
    const { host } = install(state);

    expect(host.runtime.canWrite(MACHINE, SESSION)).toBe(true);

    // The relay demotes them: the same `presence` event the store applies in place.
    state.presence.set(SESSION, [{ userId: RELAY_USER, name: "Me", role: "observer", verified: true }]);
    expect(host.runtime.canWrite(MACHINE, SESSION)).toBe(false);

    // And back again, on the next call and with no re-install.
    state.presence.set(SESSION, [{ userId: RELAY_USER, name: "Me", role: "owner", verified: true }]);
    expect(host.runtime.canWrite(MACHINE, SESSION)).toBe(true);

    host.dispose();
  });

  it("ignores the machine it is asked about -- a machine name decides nothing here", () => {
    const roster: PresenceViewer[] = [{ userId: RELAY_USER, name: "Me", role: "observer", verified: true }];
    const { host } = install(writeState({ kind: "relay", roster }));
    // Including the one a remote daemon may well have called `local`.
    for (const machineId of ["local", MACHINE, "someone-elses-box"]) {
      expect(host.runtime.canWrite(machineId, SESSION)).toBe(false);
    }
    host.dispose();
  });
});

describe("project AI delivery", () => {
  afterEach(() => { pluginAgentTarget()?.finish(); resetPluginConfirm(); resetPluginBridgeMethods(); resetPluginHostRuntime(); vi.unstubAllGlobals(); });
  it("waits for confirmation and refuses cancellation or revocation between confirmation and sending", async () => {
    for (const outcome of ["send", "resume", "resume-gemini", "occupied", "unsupported", "cancel", "revoke", "offline"] as const) {
      const state = writeState({});
      if (outcome === "resume" || outcome === "resume-gemini" || outcome === "unsupported" || outcome === "occupied") state.sessions.set(SESSION, {
        ...state.sessions.get(SESSION)!, state: outcome === "occupied" ? "occupied" : "dead",
        ...(outcome === "resume-gemini" ? { vendor: "gemini" as const } : {}),
        ...(outcome === "unsupported" ? { parentSessionId: "s-parent" } : {}),
      });
      state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
      const sendInput = vi.fn();
      const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
      try {
        const identity = { ...IDENTITY, sessionId: undefined, workspacePath: "/workspace/game", contextId: "local" };
        const result = host.runtime.sendInput(identity, "Improve the sprite");
        expect(sendInput).not.toHaveBeenCalled();
        expect(pluginAgentTarget()).toBeDefined();
        pluginAgentTarget()!.finish(outcome === "cancel" ? undefined : SESSION);
        /*
          The **second** question, and it is the delegation rule's: choosing a chat says where the
          text would go, and this says whether it goes at all.

          Whether it is asked at all is the ordering, and the test asserts that rather than assuming
          it: the gate sits *after* the delivery check, so a call that could not be delivered is
          refused without a question rather than asked about and then refused. `cancel` chose no
          chat, `occupied` chose one not accepting plugin input and `unsupported` a subagent that
          cannot be resumed independently — none of them has anything to ask about, and a dialog
          about an already-impossible send is exactly the noise that trains somebody to dismiss
          dialogs.
        */
        const asked = await answerSendIfAsked();
        if (outcome === "cancel" || outcome === "occupied" || outcome === "unsupported") expect(asked).toBe(false);
        if (outcome === "revoke") state.presence.set(SESSION, [{ userId: LOCAL_USER, name: "Me", role: "observer" }]);
        if (outcome === "offline") state.machines.set(MACHINE, { ...state.machines.get(MACHINE)!, online: false });
        const accepted = outcome === "send" || outcome === "resume" || outcome === "resume-gemini";
        expect(await result).toBe(accepted);
        expect(sendInput).toHaveBeenCalledTimes(accepted ? 1 : 0);
      } finally { host.dispose(); }
    }
  });
  /*
    The delegation rule's own cases, and they are the reason the gate exists rather than a nicety on
    top of it: `requiresWrite` asks whether this viewer may mutate the machine, and that question is
    answered *yes* for every case below. What it does not ask is whether the person has seen what is
    about to happen.
  */
  it("refuses the send when the person says no, and types nothing", async () => {
    const state = writeState({});
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const allowed = host.runtime.sendInput(IDENTITY, "delete the repository");
      expect(sendInput).not.toHaveBeenCalled();
      await allowSend(false);
      expect(await allowed).toBe(false);
      expect(sendInput).not.toHaveBeenCalled();
    } finally { host.dispose(); }
  });

  it("asks for a session-bound frame, which is the case with no picker and no gesture of its own", async () => {
    // The defect the rule was written for: a session-bound frame's identity *is* a target, so
    // `targetSession` returns it with nothing asked. Before the gate this reached `sendInput` with
    // no human involved at all.
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const allowed = host.runtime.sendInput(IDENTITY, "run the tests");
      expect(pluginAgentTarget()).toBeUndefined();
      await allowSend();
      expect(await allowed).toBe(true);
      // The attribution rides the send, so the transcript names the plugin that composed the turn.
      expect(sendInput).toHaveBeenCalledWith(SESSION, "run the tests", {
        pluginId: ASSET_STUDIO_PLUGIN_ID,
        contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
      });
    } finally { host.dispose(); }
  });

  it("sends without asking once the person has turned the confirmations off", async () => {
    const state = writeState({});
    state.pluginConfirmationsOff = true;
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      expect(await host.runtime.sendInput(IDENTITY, "run the tests")).toBe(true);
      expect(pluginConfirmPending()).toBeUndefined();
      expect(sendInput).toHaveBeenCalledWith(SESSION, "run the tests", {
        pluginId: ASSET_STUDIO_PLUGIN_ID,
        contributionId: ASSET_STUDIO_EDITOR_CONTRIBUTION,
      });
    } finally { host.dispose(); }
  });

  it("stops asking after 'allow for this chat' — the owner's second choice", async () => {
    /*
      The standing consent, and the reason it exists rather than the gate being per-call: a plugin
      that acts on every turn would otherwise raise a dialog on every turn, and a dialog that appears
      that often is one somebody learns to dismiss without reading. Once per `(plugin, chat)` is a
      question a person can actually answer.
    */
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const first = host.runtime.sendInput(IDENTITY, "first");
      await answerSendIfAsked(true, true);
      expect(await first).toBe(true);
      expect(sendInput).toHaveBeenCalledTimes(1);
      // The second send is not asked about at all: nothing was raised, and it went through.
      expect(await host.runtime.sendInput(IDENTITY, "second")).toBe(true);
      expect(pluginConfirmPending()).toBeUndefined();
      expect(sendInput).toHaveBeenCalledTimes(2);
    } finally { host.dispose(); }
  });

  it("scopes a standing consent to the plugin and the chat, not to the machine", async () => {
    // A grant for one chat must not become a grant for every chat on that machine: the sentence the
    // person answered said "in this chat", and a wider reading is a different consent.
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const first = host.runtime.sendInput(IDENTITY, "first");
      await answerSendIfAsked(true, true);
      await first;
      expect(hasStandingConsent(IDENTITY.pluginId, SESSION)).toBe(true);
      // Another plugin, and another chat: neither holds the grant.
      expect(hasStandingConsent("cadre.other", SESSION)).toBe(false);
      expect(hasStandingConsent(IDENTITY.pluginId, "s-other")).toBe(false);
    } finally { host.dispose(); }
  });

  it("never records a standing grant from a refusal, however it is spelled", async () => {
    // `standing` only ever extends a yes. A refusal that also granted would be the worst of both.
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const denied = host.runtime.sendInput(IDENTITY, "no");
      await answerSendIfAsked(false, true);
      expect(await denied).toBe(false);
      expect(hasStandingConsent(IDENTITY.pluginId, SESSION)).toBe(false);
      expect(sendInput).not.toHaveBeenCalled();
    } finally { host.dispose(); }
  });

  it("refuses a machine write when the person says no, and writes nothing", async () => {
    /*
      The other half of the rule, and the half a send-only gate would have left open: `stage` and
      `upload` put bytes on a machine's disk. `requiresWrite` says this viewer *may* write; it does
      not say the person has seen what is about to be written, which is the whole distinction the
      delegation rule is about.
    */
    const state = writeState({});
    const fake = createFakeEngine();
    const host = installPluginHost({ engine: fake.engine, store: { getState: () => state }, sendInput: vi.fn(), fileSystemFor: () => undefined });
    const pending = host.runtime.stage!(IDENTITY, new Uint8Array([1, 2, 3]));
    // Attached before the answer: answering yields a turn, and the rejection lands inside it.
    const settled = expect(pending).rejects.toThrow(/did not allow/);
    await answerSendIfAsked(false);
    await settled;
    expect(fake.sent.some((c) => c.type === "fs.mkdir" || c.type === "fs.writeFile")).toBe(false);
    host.dispose();
  });

  /*
    A frame opened on a project has no chat by construction -- Asset Studio's `min` scope is
    `project` -- so these three are the studio's Save from its own entry point. An earlier version
    refused every one of them outright, before the bypass was read, which left Save dead there.
  */
  it("asks about a staging write from a frame with no chat, and writes nothing when refused", async () => {
    const state = writeState({});
    const fake = createFakeEngine();
    const host = installPluginHost({ engine: fake.engine, store: { getState: () => state }, sendInput: vi.fn(), fileSystemFor: () => undefined });
    try {
      const pending = host.runtime.stage!({ ...IDENTITY, sessionId: undefined }, new Uint8Array([1]));
      const settled = expect(pending).rejects.toThrow(/did not allow/);
      for (let tick = 0; tick < 50 && pluginConfirmPending() === undefined; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      // Asked, and asked as what it is: a machine write, with no chat to name or grant against.
      expect(pluginConfirmPending()?.method).toBe("host.bytes.put");
      expect(pluginConfirmPending()?.sessionId).toBeUndefined();
      expect(pluginConfirmPending()?.effectLabel).toBe("plugin.confirm.effectWriteFile");
      await answerSendIfAsked(false);
      await settled;
      expect(fake.sent.some((c) => c.type === "fs.mkdir")).toBe(false);
    } finally { host.dispose(); }
  });

  it("lets a staging write from a frame with no chat through once the person allows it", async () => {
    const state = writeState({});
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput: vi.fn(), fileSystemFor: () => undefined });
    try {
      const pending = host.runtime.stage!({ ...IDENTITY, sessionId: undefined }, new Uint8Array([1]));
      // This harness has no workspace for the frame, so a write that got past the gate fails on
      // exactly that, one step later -- which is the observable difference between "allowed" and
      // "refused" here. Named rather than "anything but the denial", so an unrelated error cannot pass.
      const settled = expect(pending).rejects.toThrow(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
      await allowSend(true);
      await settled;
    } finally { host.dispose(); }
  });

  it("honours the bypass for a staging write from a frame with no chat", async () => {
    // The setting says "every installed plugin does those things without asking"; a sessionless
    // write is one of those things, so it must not be the one the toggle cannot reach.
    const state = writeState({});
    state.pluginConfirmationsOff = true;
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput: vi.fn(), fileSystemFor: () => undefined });
    try {
      await expect(host.runtime.stage!({ ...IDENTITY, sessionId: undefined }, new Uint8Array([1]))).rejects.toThrow(ASSET_TRANSFER_WORKSPACE_MISSING_MESSAGE);
      expect(pluginConfirmPending()).toBeUndefined();
    } finally { host.dispose(); }
  });

  it("reads the bypass live, so turning it off re-arms the gate on the very next send", async () => {
    // A captured boolean would let a person turn the setting back on and still be acted on without
    // being asked, for the life of the pane. It is read from the store on every call for that reason.
    const state = writeState({});
    state.pluginConfirmationsOff = true;
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      expect(await host.runtime.sendInput(IDENTITY, "first")).toBe(true);
      state.pluginConfirmationsOff = false;
      const second = host.runtime.sendInput(IDENTITY, "second");
      await allowSend(false);
      expect(await second).toBe(false);
      expect(sendInput).toHaveBeenCalledTimes(1);
    } finally { host.dispose(); }
  });

  it("hands the surface the plugin id, the payload and a catalog key, never a sentence the frame chose", async () => {
    /*
      The sentence is the gesture: a person cannot consent to "an action" by a plugin they cannot
      name, about a payload they cannot read. Both halves come from the host -- the name from the
      machine's roster, the text from the call -- and the effect is a key into the app's own
      catalogs rather than a string that travelled up from the sandbox.
    */
    const state = writeState({});
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    try {
      const allowed = host.runtime.sendInput(IDENTITY, "<img src=x onerror=alert(1)>");
      for (let tick = 0; tick < 50 && pluginConfirmPending() === undefined; tick += 1) await new Promise((resolve) => setTimeout(resolve, 1));
      const pending = pluginConfirmPending();
      expect(pending).toBeDefined();
      expect(pending!.pluginId).toBe(IDENTITY.pluginId);
      expect(pending!.sessionId).toBe(SESSION);
      expect(pending!.params).toEqual({ text: "<img src=x onerror=alert(1)>" });
      expect(pending!.effectLabel).toBe("plugin.confirm.effectSendInput");
      pending!.finish(true);
      await allowed;
    } finally { host.dispose(); }
  });

  it("cancels the selector when the host is disposed", async () => {
    const state = writeState({});
    state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
    const sendInput = vi.fn();
    const host = installPluginHost({ engine: createFakeEngine().engine, store: { getState: () => state }, sendInput, fileSystemFor: () => undefined });
    const result = host.runtime.sendInput({ ...IDENTITY, sessionId: undefined, workspacePath: "/workspace/game", contextId: "local" }, "Cancel");
    host.dispose();
    expect(await result).toBe(false);
    expect(pluginAgentTarget()).toBeUndefined();
    expect(sendInput).not.toHaveBeenCalled();
  });
});

it("a machine reconnect cannot revive an outstanding project send", async () => {
  const state = writeState({});
  state.machines = new Map([[MACHINE, { machineId: MACHINE, name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]]);
  let changed: ((state: PluginWriteState) => void) | undefined;
  const sendInput = vi.fn();
  const host = installPluginHost({ engine: createFakeEngine().engine,
    store: { getState: () => state, subscribe: (listener) => { changed = listener; return () => { changed = undefined; }; } },
    sendInput, fileSystemFor: () => undefined });
  try {
    const result = host.runtime.sendInput({ ...IDENTITY, sessionId: undefined, workspacePath: "/workspace/game", contextId: "local" }, "Do not revive");
    expect(pluginAgentTarget()).toBeDefined();
    state.machines.set(MACHINE, { ...state.machines.get(MACHINE)!, online: false }); changed?.(state);
    state.machines.set(MACHINE, { ...state.machines.get(MACHINE)!, online: true }); changed?.(state);
    expect(await result).toBe(false);
    expect(pluginAgentTarget()).toBeUndefined();
    expect(sendInput).not.toHaveBeenCalled();
  } finally { host.dispose(); resetPluginBridgeMethods(); resetPluginHostRuntime(); }
});

describe("installWidgetPrefs", () => {
  afterEach(() => { globalThis.localStorage?.removeItem(LEGACY_WIDGET_PREFS_KEY); resetPluginWidgetPrefsForTest(); });

  it("adopts the old localStorage document once, then removes the key", () => {
    globalThis.localStorage?.setItem(LEGACY_WIDGET_PREFS_KEY, JSON.stringify({ [JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]: { hidden: true, dx: -12, dy: 3 } }));
    let held: Record<string, PluginWidgetPrefs> = {};
    const store = { getState: () => ({ pluginWidgets: held, setPluginWidgets: (next: Record<string, PluginWidgetPrefs>) => { held = next; } }) };
    const uninstall = installWidgetPrefs(store);
    expect(held).toEqual({ [JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]: { hidden: true, dx: -12, dy: 3 } });
    expect(globalThis.localStorage?.getItem(LEGACY_WIDGET_PREFS_KEY)).toBeNull();
    // The seam now writes to the store, and reads from it.
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget")).toEqual({ hidden: true, dx: -12, dy: 3 });
    setPluginWidgetHidden("cadre.desktop-pet", "cadre.desktop-pet.widget", false);
    expect(held[JSON.stringify(["cadre.desktop-pet", "cadre.desktop-pet.widget"])]?.hidden).toBe(false);
    uninstall();
  });

  it("leaves a store that already holds preferences alone, and still removes the key", () => {
    globalThis.localStorage?.setItem(LEGACY_WIDGET_PREFS_KEY, JSON.stringify({ [JSON.stringify(["p", "c"])]: { hidden: true, dx: 0, dy: 0 } }));
    let held: Record<string, PluginWidgetPrefs> = { [JSON.stringify(["p", "c"])]: { hidden: false, dx: 7, dy: 7 } };
    const uninstall = installWidgetPrefs({ getState: () => ({ pluginWidgets: held, setPluginWidgets: (next) => { held = next; } }) });
    expect(held).toEqual({ [JSON.stringify(["p", "c"])]: { hidden: false, dx: 7, dy: 7 } });
    expect(globalThis.localStorage?.getItem(LEGACY_WIDGET_PREFS_KEY)).toBeNull();
    uninstall();
  });
});
