/**
 * The two halves of `pluginPane.ts` that live outside its async body and are therefore testable
 * without a workbench: the resource identity (the reason `panes.test.ts` gives for testing
 * `sessionResource` / `sessionRefFromResource` the same way) and `PluginFrameController`, which
 * decides whether a tab may load at all. `pluginEditorInput.test.ts` covers tab identity;
 * `pluginBridge.test.ts` covers the message channel this pane wires up.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { PLUGIN_PANEL_RENDER, PLUGIN_PANEL_RESIZE, type PluginPanelDocumentMsg } from "@cadre/protocol/plugin-panel";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  PLUGIN_FRAME_REBUILD_BUDGET,
  PLUGIN_PANE_SCHEME,
  PluginFrameController,
  confirmPluginCall,
  pluginPaneRefFromResource,
  pluginPaneResource,
  serializePluginEditor,
  deserializePluginEditor,
  frameKindOf,
  type PluginFrameTarget,
} from "./pluginPane.js";
import {
  clearMachinePlugins,
  pluginRegistryListenerCount,
  resetPluginRegistry,
  setMachinePlugins,
} from "./pluginRegistry.js";
import { PLUGIN_FRAME_DOCUMENT_MESSAGE, PLUGIN_FRAME_LOADED_MESSAGE } from "../plugins/frameLoader.js";
import { PLUGIN_VIEW_INPUT_MAX } from "../plugins/pluginBridgeOpen.js";
import { pluginConfirmPending, resetPluginConfirm } from "../plugins/pluginConfirm.js";

/** The loader document this build ships, as the boot fetch would have resolved it. */
const LOADER_DOC = "<!doctype html><title>plugin frame loader fixture</title>";
/** The package's own frame document, as its machine serves it. */
const PACKAGE_DOC = '<!doctype html><title>asset studio package fixture</title><script type="module">connect()</script>';
const ENTRY = "frame/asset-studio.editor.html";

/*
  jsdom navigates an iframe to `about:blank` and fires `load` the moment `srcdoc` is assigned, which
  a browser does not do for a frame whose document is set before insertion -- and a second `load`
  is exactly what the bridge treats as the document being replaced. So `srcdoc` is kept off the DOM
  here and read back through the same property the pane wrote. jsdom still fires one `load` when a
  frame is *attached* (as a browser does for the `srcdoc` document); `loadFrame` waits for that one
  where the host is in the document and dispatches its own where it is not.
*/
const srcdocs = new WeakMap<HTMLIFrameElement, string>();
beforeAll(() => {
  Object.defineProperty(HTMLIFrameElement.prototype, "srcdoc", {
    configurable: true,
    get(this: HTMLIFrameElement) {
      return srcdocs.get(this) ?? "";
    },
    set(this: HTMLIFrameElement, value: string) {
      srcdocs.set(this, value);
    },
  });
});
import {
  resetPluginFrameLoaderForTest,
  setPluginFrameLoaderForTest,
} from "./pluginFrameLoader.js";
import { resetPluginAssetsForTest, setPluginAssetSource, type PluginAssetSource } from "./pluginAssets.js";
import { PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED, registerPluginBridgeMethod, resetPluginBridgeMethods } from "./pluginBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import type { PluginTabState } from "./pluginRestore.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";

/**
 * Let the pane's document read come back. `readPluginAssetText` is a promise even when the source
 * answers synchronously, and the pane only builds a frame from inside the `reconcile` that read
 * schedules -- so a frame is never there the instant `setTarget` returns.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

/** An asset source that serves `PACKAGE_DOC` at `ENTRY` and fails everything else, recording each read. */
function packageSource(): PluginAssetSource & { reads: string[] } {
  const reads: string[] = [];
  return {
    reads,
    async read(machineId, pluginId, path) {
      reads.push(`${machineId} ${pluginId} ${path}`);
      if (path !== ENTRY) throw new Error(`no such asset: ${path}`);
      return new TextEncoder().encode(PACKAGE_DOC);
    },
  };
}

describe("the pane's confirmation surface", () => {
  const request = {
    nonce: "q", pluginId: "cadre.example", contributionId: "cadre.example.section", instanceId: "i", sessionId: "s-1",
    method: "cadre-plugin-bridge.openExternal", params: { url: "https://example.com/" },
  };

  afterEach(() => { resetPluginConfirm(); resetPluginHostRuntime(); });

  it("lets the Settings bypass answer an ordinary confirm, and never a gesture (#1103)", async () => {
    setPluginHostRuntime({
      canWrite: () => true, call: async () => undefined, upload: async () => undefined as never, download: async () => undefined as never,
      sendInput: () => false, pluginConfirmationsOff: () => true,
    } as PluginHostRuntime);
    expect(confirmPluginCall({ ...request, effect: "confirm" }, new AbortController().signal)).toBe(true);
    // With the bypass on, an address is still asked about: the question is open, not answered.
    const answer = confirmPluginCall({ ...request, effect: "gesture" }, new AbortController().signal);
    expect(answer).not.toBe(true);
    expect(pluginConfirmPending()?.method).toBe("cadre-plugin-bridge.openExternal");
    pluginConfirmPending()!.finish(false);
    await expect(answer).resolves.toBe(false);
  });
});

describe("plugin editor serializer", () => {
  const base = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m-1", title: "2D Asset Studio" };

  it("round-trips a tab at every level it can be bound at", () => {
    for (const ref of [
      { ...base },
      { ...base, workspacePath: "/game", contextId: "local", scopeLabel: "Mac · /game" },
      { ...base, workspacePath: "/game", sessionId: "s-1", contextId: "local" },
      { ...base, sessionId: "s-1" },
    ]) {
      expect(deserializePluginEditor(serializePluginEditor(ref)), JSON.stringify(ref)).toEqual(ref);
    }
  });

  it("declines what it cannot read rather than guessing", () => {
    expect(deserializePluginEditor("not json")).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 2, ref: base }))).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, machineId: "" } }))).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, title: undefined } }))).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, sessionId: 42 } }))).toBeUndefined();
    // Present but empty is refused, not dropped: it would quietly change which tab this is.
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, sessionId: "" } }))).toBeUndefined();
  });

  it.each(["local", "workspace-1"])("restores a retired Help lobby in its original %s connection", contextId => {
    const legacy = { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.help", machineId: "m-1",
      title: "Zero 房间协助", contextId, workspacePath: "/old-project", sessionId: "old-session", scopeLabel: "Old project" };
    const restored = deserializePluginEditor(serializePluginEditor(legacy));
    expect(restored).toEqual({ pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor",
      machineId: "m-1", contextId, title: "Gear Zero Assistant" });
    expect(deserializePluginEditor(serializePluginEditor(restored!))).toEqual(restored);
  });

  it("renames a tab persisted before the cadre.* rename, so it still matches its plugin", () => {
    // Truly flat, as a build before the rename wrote it -- not a namespaced id relabelled "legacy".
    const flat = { pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", title: "Asset Studio" };
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: flat }))).toEqual(
      { ...flat, pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor" });
  });

  it("sends a flat, pre-rename Help lobby tab to the Help package", () => {
    const flat = { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.help", machineId: "m-1", title: "Zero 房间协助", contextId: "local" };
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: flat }))).toEqual({ pluginId: "cadre.gear-zero-help",
      contributionId: "cadre.gear-zero-help.editor", machineId: "m-1", contextId: "local", title: "Gear Zero Assistant" });
  });

  it("persists a panel view's input beside the anchors, and refuses one the bridge would not accept", () => {
    // #1103 / spec §3.1: a view re-opened on a commit must come back on that commit.
    const ref = { ...base, sessionId: "s-1", input: "commit:abc1234" };
    expect(deserializePluginEditor(serializePluginEditor(ref))).toEqual(ref);
    // An empty input is a deliberate value, not an absent one.
    expect(deserializePluginEditor(serializePluginEditor({ ...base, input: "" }))).toEqual({ ...base, input: "" });
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, input: 7 } }))).toBeUndefined();
    expect(deserializePluginEditor(JSON.stringify({ v: 1, ref: { ...base, input: "x".repeat(PLUGIN_VIEW_INPUT_MAX + 1) } }))).toBeUndefined();
  });

  it("carries nothing but the ref: a dirty flag or an instance id never lands in the memento", () => {
    const raw = serializePluginEditor({ ...base, sessionId: "s-1", instanceId: "i", dirty: true } as never);
    expect(Object.keys(JSON.parse(raw).ref).sort()).toEqual(["contributionId", "machineId", "pluginId", "sessionId", "title"]);
  });

  // The titles come from the bundled manifests, so there is nothing to refresh without plugins/.
  it.skipIf(!BUNDLED_PLUGINS_PRESENT).each([
    ["cadre.gear-zero-sync", "cadre.gear-zero-sync.editor", "Gear Zero Sync"],
    ["cadre.gear-zero-assets", "cadre.gear-zero-assets.editor", "Asset Library"],
    ["cadre.gear-zero-help", "cadre.gear-zero-help.editor", "Gear Zero Assistant"],
    ["cadre.gear-zero-help", "cadre.gear-zero-help.delivery", "Gear Zero Assistant · Delivery"],
  ])("refreshes the restored %s / %s title without changing its binding", (pluginId, contributionId, title) => {
    const ref = { pluginId, contributionId, title: "旧中文名称", machineId: "m-1",
      contextId: "local", workspacePath: "/game", sessionId: "s-1", scopeLabel: "Mac · /game" };
    expect(deserializePluginEditor(serializePluginEditor(ref))).toEqual({ ...ref, title });
  });
});

describe("plugin pane resource URI", () => {
  it("is exactly cadre-plugin:/<plugin-id>/<contribution-id>/<encoded-session-id>", () => {
    const uri = pluginPaneResource({ pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", sessionId: "s-1" });
    expect(uri.toString()).toBe("cadre-plugin:/cadre.asset-studio/cadre.asset-studio.editor/s-1");
  });

  it("round-trips through toString()/parse()", () => {
    const ref = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m-1", sessionId: "s-1" };
    const uri = pluginPaneResource(ref);
    expect(pluginPaneRefFromResource(URI.parse(uri.toString()))).toEqual(ref);
  });

  it("round-trips a session id needing escaping on the wire", () => {
    for (const sessionId of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      const ref = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m-1", sessionId };
      const uri = pluginPaneResource(ref);
      expect(pluginPaneRefFromResource(URI.parse(uri.toString())), sessionId).toEqual(ref);
    }
  });

  /**
   * The one case {@link pluginPaneRefFromResource}'s own doc declines to disambiguate: a session id
   * containing `/` is indistinguishable, after `URI.parse` decodes the path, from two segments. This
   * pins the declared behaviour (take everything after the second `/`, whatever it contains) rather
   * than letting a future edit silently start truncating such an id at its first slash.
   */
  it("takes a session id containing a separator as everything after the second slash", () => {
    const ref = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", machineId: "m-1", sessionId: "a/b" };
    const uri = pluginPaneResource(ref);
    expect(pluginPaneRefFromResource(URI.parse(uri.toString()))).toEqual(ref);
  });

  it("is equal exactly when the (plugin, contribution, session) triple is equal", () => {
    const refs = [
      { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", sessionId: "s-1" },
      { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", sessionId: "s-2" },
      { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.other", sessionId: "s-1" },
      { pluginId: "other-plugin", contributionId: "cadre.asset-studio.editor", sessionId: "s-1" },
    ];
    for (const a of refs) {
      for (const b of refs) {
        const same = a.pluginId === b.pluginId && a.contributionId === b.contributionId && a.sessionId === b.sessionId;
        expect(pluginPaneResource(a).toString() === pluginPaneResource(b).toString(), JSON.stringify({ a, b })).toBe(same);
      }
    }
  });

  it("claims only its own scheme", () => {
    expect(pluginPaneRefFromResource(URI.parse("cadre-session:/s-1"))).toBeUndefined();
    expect(pluginPaneRefFromResource(URI.parse("file:///asset-studio/asset-studio.editor/s-1"))).toBeUndefined();
  });

  /**
   * The aliasing an editor resolver would otherwise permit -- the same reasoning
   * `sessionRefFromResource`'s own test gives, applied to the same failure mode: a resource with an
   * authority, a query or a fragment must not reach past this check and quietly address a tab two
   * different resource strings both claim.
   */
  it("accepts only the forms it can read exactly", () => {
    for (const raw of [
      `${PLUGIN_PANE_SCHEME}://host/asset-studio/asset-studio.editor/s-1`,
      `${PLUGIN_PANE_SCHEME}:/asset-studio/asset-studio.editor/s-1?v=2`,
      `${PLUGIN_PANE_SCHEME}:/asset-studio/asset-studio.editor/s-1#top`,
      `${PLUGIN_PANE_SCHEME}:asset-studio/asset-studio.editor/s-1`,
      // Too few segments to name a plugin, a contribution and a session at all.
      `${PLUGIN_PANE_SCHEME}:/asset-studio/asset-studio.editor`,
      `${PLUGIN_PANE_SCHEME}:/asset-studio`,
    ]) {
      expect(pluginPaneRefFromResource(URI.parse(raw)), raw).toBeUndefined();
    }
  });

  it("refuses an empty plugin id, contribution id or session id", () => {
    expect(pluginPaneRefFromResource(URI.parse(`${PLUGIN_PANE_SCHEME}:///asset-studio.editor/s-1`))).toBeUndefined();
    expect(pluginPaneRefFromResource(URI.from({ scheme: PLUGIN_PANE_SCHEME, path: "/" }))).toBeUndefined();
  });
});

/**
 * The load/refuse/tear-down rule, driven by the roster alone.
 *
 * Every case here is about *authority*, not layout: whether an iframe exists is exactly whether a
 * plugin has been granted a place to run and a `MessageChannel` to talk over, so "no frame" is the
 * assertion that a pending or refused tab has been given nothing. `plugin-editor.spec.ts` covers
 * the part only a real workbench can show (which group a tab lands in, and the tab actually
 * closing).
 */
describe("PluginFrameController", () => {
  // Every case below assumes the loader document has already been fetched, as it would be in any
  // dev, web or test target by the time a tab opens, and that the machine serves the package's
  // frame document. The loader-gating behaviour itself -- "pending" holding the frame back,
  // "blocked" refusing forever -- is its own describe block below.
  let source: ReturnType<typeof packageSource>;
  beforeEach(() => {
    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: LOADER_DOC });
    source = packageSource();
    setPluginAssetSource(source);
  });

  afterEach(() => {
    resetPluginRegistry();
    resetPluginBridgeMethods();
    resetPluginHostRuntime();
    resetPluginFrameLoaderForTest();
    resetPluginAssetsForTest();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  const TARGET: PluginFrameTarget = {
    pluginId: "cadre.asset-studio",
    contributionId: "cadre.asset-studio.editor",
    sessionId: "s-1",
    machineId: "m-1",
  };

  function assetStudio(enabled: boolean, contributionIds = ["cadre.asset-studio.editor"], permissions: MachinePluginStateMsg["manifest"]["permissions"] = ["network", "storage", "downloads"]): MachinePluginStateMsg {
    return {
      manifest: {
        id: "cadre.asset-studio",
        name: "Asset Studio",
        version: "0.1.0",
        engines: { cadre: "*" },
        permissions,
        contributions: contributionIds.map((id) => ({
          kind: "editor" as const,
          id,
          title: "Asset Studio",
          entry: ENTRY,
          scope: { min: "project" as const, max: "session" as const },
        })),
      },
      enabled,
    };
  }

  /** A controller wired to a detached host, plus the rejections it asked for. */
  function mount(panel?: { render(document: PluginPanelDocumentMsg | undefined): void; resize?(height: number | undefined): void }): {
    controller: PluginFrameController;
    host: HTMLElement;
    rejected: PluginFrameTarget[];
    frames: () => HTMLIFrameElement[];
    /** Every `show`/`hide` the controller asked of its placeholder, in order. */
    shown: (PluginTabState | "hidden")[];
  } {
    const rejected: PluginFrameTarget[] = [];
    const shown: (PluginTabState | "hidden")[] = [];
    const controller = new PluginFrameController((target) => rejected.push(target), {
      panel,
      placeholder: { show: (state) => shown.push(state), hide: () => shown.push("hidden") },
    });
    const host = document.createElement("div");
    controller.attachTo(host);
    return { controller, host, rejected, frames: () => [...host.querySelectorAll("iframe")], shown };
  }

  /**
   * The same, with the host in the document.
   *
   * An iframe outside the document has a `null` `contentWindow`, so the bridge has nothing to hand
   * the port to -- which is fine for the cases that only ask whether a frame exists, and useless
   * for the ones that drive a call through it.
   */
  function mountInDocument(): ReturnType<typeof mount> {
    const mounted = mount();
    document.body.appendChild(mounted.host);
    return mounted;
  }

  /**
   * A plugin whose contribution is a **service**: enabled, declared, and with no frame document to
   * show -- the one shape of "the roster names nothing for this tab" left now that a document is
   * the package's rather than this build's.
   */
  function documentlessPlugin(): MachinePluginStateMsg {
    return {
      manifest: {
        id: "other-plugin",
        name: "Something Newer",
        version: "9.0.0",
        engines: { cadre: "*" },
        permissions: [],
        contributions: [{ kind: "service" as const, id: "other.service", name: "Newer", runtime: "daemon" as const, scope: { min: "project", max: "session" } }],
      },
      enabled: true,
    };
  }

  const DOCUMENTLESS_TARGET: PluginFrameTarget = {
    pluginId: "other-plugin",
    contributionId: "other.service",
    sessionId: "s-1",
    machineId: "m-1",
  };

  /**
   * Install a host runtime whose `canWrite` this test controls, and record what it was asked about.
   *
   * The other seam methods are unreachable from here by construction -- nothing in this file
   * registers a bridge method that calls one -- so they throw rather than pretending to answer.
   */
  function installRuntime(answer: () => boolean, extra: Partial<PluginHostRuntime> = {}): { asked: [string, string][] } {
    const asked: [string, string][] = [];
    const unreachable = (): never => {
      throw new Error("this test reaches no seam method but canWrite");
    };
    setPluginHostRuntime({
      canWrite: (machineId, sessionId) => {
        asked.push([machineId!, sessionId!]);
        return answer();
      },
      call: unreachable,
      upload: unreachable,
      download: unreachable,
      sendInput: unreachable,
      ...extra,
    });
    return { asked };
  }

  /** What the frame side of one loaded document holds: its port, and the identity it was told. */
  interface LoadedFrame {
    port: MessagePort;
    init: { pluginId: string; contributionId: string; instanceId: string; machineId: string; sessionId: string };
    /** The package document the bridge handed the loader, before any `init`. */
    document: string;
  }

  /** Wait, a macrotask at a time, until `ready` -- or fail after a generous number of them. */
  async function until(ready: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 50; i += 1) {
      if (ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error(`gave up waiting for ${what}`);
  }

  /**
   * The document the bridge posted to the frame, as the frame's window receives it.
   *
   * jsdom fires an attached iframe's `load` two microtasks after it is appended -- before `settle()`
   * has returned -- so by the time a test looks, the bridge has already posted the `document`
   * message. jsdom delivers `postMessage` on a macrotask, though, so a listener on the frame's own
   * window still sees it arrive; that is what a real loader's `message` listener would see.
   */
  function documentHandedTo(iframe: HTMLIFrameElement): Promise<string> {
    return new Promise((resolve) => {
      iframe.contentWindow!.addEventListener("message", (event: MessageEvent) => {
        const message = event.data as { type?: unknown; html?: unknown } | null;
        if (message?.type === PLUGIN_FRAME_DOCUMENT_MESSAGE) resolve(message.html as string);
      });
    });
  }

  /** The loader's answer, from the frame's own window, as a real one's arrives at the host. */
  function loaderAnswers(iframe: HTMLIFrameElement, data: unknown): void {
    window.dispatchEvent(new MessageEvent("message", { data, source: iframe.contentWindow }));
  }

  /**
   * Play the loader's half of the handshake, and keep what the frame got.
   *
   * The port is captured the way `pluginBridge.test.ts` explains at length -- jsdom does not deliver
   * a transferred port to the receiving side's `message` event, so it is read out of the
   * `postMessage` call that carried it -- and the `init` payload beside it is the only place the
   * frame side learns its `instanceId`, which the pane mints per frame and the bridge then requires
   * every call to match. The frame's `srcdoc` is the **loader**, so what its `load` produces is the
   * bridge's `document` message (`documentHandedTo`); the loader would run the document and answer
   * `loaded`, which this does for it, and only then does the `init` with the port follow. A frame
   * outside the document gets its `load` dispatched by hand, since jsdom fires none for it.
   */
  async function loadFrame(iframe: HTMLIFrameElement): Promise<LoadedFrame> {
    const contentWindow = iframe.contentWindow!;
    const original = contentWindow.postMessage.bind(contentWindow);
    let loaded: Omit<LoadedFrame, "document"> | undefined;
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) loaded = { port: sent, init: data as LoadedFrame["init"] };
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    const handed = documentHandedTo(iframe);
    if (!iframe.isConnected) iframe.dispatchEvent(new Event("load"));
    const html = await handed;
    expect(html, "the bridge hands the loader the package document on load").toBe(PACKAGE_DOC);
    expect(loaded, "no port before the loader has answered").toBeUndefined();
    loaderAnswers(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
    await until(() => loaded !== undefined, "the init the bridge grants once the loader answers loaded");
    loaded!.port.start();
    return { ...loaded!, document: html };
  }

  /**
   * One call down the port, and whatever comes back within 20ms.
   *
   * `undefined` for silence, which is a real answer here rather than a flake: a disposed bridge has
   * closed its end, and "no reply" is exactly what the frame of a torn-down tab observes.
   */
  async function call(frame: LoadedFrame, nonce: string, method = "generate", params?: unknown): Promise<unknown> {
    const reply = new Promise<unknown>((resolve) => {
      frame.port.onmessage = (event) => resolve(event.data);
      setTimeout(() => resolve(undefined), 20);
    });
    // `init` spread first, so its own `type` cannot survive into the call it is lending identity to.
    frame.port.postMessage({ ...frame.init, type: "cadre-plugin-bridge.call", nonce, ts: Date.now(), method, params });
    return reply;
  }

  it("grants a pending tab nothing at all -- no frame, no channel, no rejection, no read", async () => {
    const channels = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel { constructor() { super(); channels(); } });
    const { controller, host, rejected, frames } = mount();

    // No `setMachinePlugins` for m-1: the tab exists (opened before the roster answered) and the
    // roster still has not. Nothing may be built on that.
    controller.setTarget(TARGET);
    await settle();
    expect(controller.frame).toBeUndefined();
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(rejected).toEqual([]);
    expect(channels).not.toHaveBeenCalled();
    expect(source.reads).toEqual([]);

    // Another machine answering is not this machine answering.
    setMachinePlugins("m-2", [assetStudio(true)]);
    await settle();
    expect(controller.frame).toBeUndefined();
    expect(rejected).toEqual([]);
    expect(source.reads).toEqual([]);
    controller.dispose();
  });

  it("loads once the roster says enabled, from the machine's package, in a sandboxed frame", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);
    await settle();

    expect(frames()).toHaveLength(1);
    expect(controller.frame).toBe(frames()[0]);
    expect(frames()[0]!.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    // Exactly the file the manifest names, from the machine the tab is bound to, once.
    expect(source.reads).toEqual([`m-1 cadre.asset-studio ${ENTRY}`]);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("revokes a running frame when its connection-scoped roster becomes unknown, without closing the tab", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, rejected, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(1);

    clearMachinePlugins("m-1");

    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("gives the frame the loader as srcdoc and hands it the package document over the bridge", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();

    const iframe = frames()[0]!;
    // The loader this build ships, as `srcdoc`; no `src` at all, so nothing on this origin is ever
    // the frame's URL -- and not the package's document either, which the CSP would refuse to run.
    expect(iframe.srcdoc).toBe(LOADER_DOC);
    expect(iframe.getAttribute("src")).toBeNull();
    expect(iframe.getAttribute("title")).toBe("cadre.asset-studio");
    expect(iframe.srcdoc).not.toContain(ENTRY);
    // The package's document reaches the loader as a message, on load, before any `init`.
    const loaded = await loadFrame(iframe);
    expect(loaded.document).toBe(PACKAGE_DOC);
    expect(iframe.dataset.cadrePluginDocument).toBe("loaded");
    controller.dispose();
  });

  it("marks the frame loaded only once the loader reports the document ran", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const iframe = frames()[0]!;
    const posted: unknown[] = [];
    const contentWindow = iframe.contentWindow!;
    const original = contentWindow.postMessage.bind(contentWindow);
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      posted.push(data);
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    expect(await documentHandedTo(iframe)).toBe(PACKAGE_DOC);
    expect(posted).toEqual([]); // The document went out before this spy; nothing else has.
    expect(iframe.dataset.cadrePluginDocument).toBe("loading");
    loaderAnswers(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE });
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ type: "cadre-plugin-bridge.init", pluginId: "cadre.asset-studio" });
    expect(iframe.dataset.cadrePluginDocument).toBe("loaded");
    controller.dispose();
  });

  it("hands a panel view its input in init, beside the identity, and a re-pointed tab a fresh frame", async () => {
    // #1103 / spec §3.1: the input selects what the view shows and is the plugin's own string --
    // it is posted next to the identity fields, which it never replaces.
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    const { controller, frames } = mountInDocument();
    controller.setTarget({ ...TARGET, input: "commit:abc1234" });
    await settle();
    const first = await loadFrame(frames()[0]!);
    expect(first.init).toMatchObject({ type: "cadre-plugin-bridge.init", input: "commit:abc1234", pluginId: TARGET.pluginId, sessionId: TARGET.sessionId });
    // A call matches on the identity alone: the input is not part of what the bridge checks.
    expect(await call(first, "n-in-1")).toMatchObject({ type: "cadre-plugin-bridge.result" });

    controller.setTarget({ ...TARGET, input: "commit:def5678" });
    await settle();
    const second = await loadFrame(frames()[0]!);
    expect(second.init).toMatchObject({ input: "commit:def5678" });
    expect(second.init.instanceId).not.toBe(first.init.instanceId);

    controller.setTarget({ ...TARGET });
    await settle();
    const third = await loadFrame(frames()[0]!);
    expect("input" in third.init).toBe(false);
    controller.dispose();
  });

  it("shows a notice and keeps the frame ungranted when the loader reports the document failed", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, frames } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const iframe = frames()[0]!;
    await documentHandedTo(iframe);
    loaderAnswers(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE, error: "import failed: /secret/path" });
    const notice = host.querySelector('[role="alert"]');
    expect(notice?.textContent).toContain("the plugin's document failed to load");
    expect(notice?.textContent).not.toContain("/secret/path");
    expect(iframe.dataset.cadrePluginDocument).toBe("loading");
    expect(controller.frame).toBe(iframe);
    controller.dispose();
  });

  it("sandboxes the frame to allow-scripts and allow-downloads and nothing else", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();

    const iframe = frames()[0]!;
    // Exactly one token. `allow-same-origin` is what would hand the frame this page's DOM, storage
    // and Tauri globals, and `allow-scripts` beside it would make the sandbox decorative -- so this
    // asserts the whole attribute rather than the absence of any one flag.
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(iframe.getAttribute("sandbox")!.split(/\s+/)).toEqual(["allow-scripts", "allow-downloads"]);
    controller.dispose();
  });

  it("grants allow-downloads only to a plugin whose manifest declares the downloads permission", async () => {
    setMachinePlugins("m-1", [assetStudio(true, ["cadre.asset-studio.editor"], ["network", "storage"])]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()[0]!.getAttribute("sandbox")).toBe("allow-scripts");
    controller.dispose();
  });

  it("shows a notice and builds no frame when the machine cannot serve the document", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    setPluginAssetSource({ read: async () => { throw new Error("asset.read refused"); } });
    const channels = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel { constructor() { super(); channels(); } });
    const { controller, host, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(controller.frame).toBeUndefined();
    expect(channels).not.toHaveBeenCalled();
    const notice = host.querySelector('[role="alert"]');
    // The sentence names the trigger the retry really has (the test below proves it): a roster write.
    // Nothing schedules one on a timer, so the notice must not promise one.
    expect(notice?.textContent).toBe(
      "This plugin's editor could not be loaded from its machine. It is retried when the machine reports its plugins again; to try now, close and reopen the tab.",
    );
    // Waiting while the read was out, then the notice in the placeholder's place -- never both, never neither.
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }, "hidden"]);
    controller.dispose();
  });

  it("retries a read that failed at the next reconcile, and the frame replaces the notice", async () => {
    let attempts = 0;
    setPluginAssetSource({
      async read() {
        attempts += 1;
        if (attempts === 1) throw new Error("asset.read refused: machine dropped mid-read");
        return new TextEncoder().encode(PACKAGE_DOC);
      },
    });
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("could not be loaded from its machine");
    expect(attempts).toBe(1);

    // A roster write that still says enabled -- the shape a machine coming back takes -- is a fresh
    // read, not a replay of the failure. `pluginAssets.ts` evicted it for exactly this.
    setMachinePlugins("m-1", [assetStudio(true)]);
    await settle();
    expect(attempts).toBe(2);
    expect(frames()).toHaveLength(1);
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(shown).toEqual([
      { kind: "waiting", reason: "document-pending" }, "hidden", // the failed read, then its notice
      { kind: "waiting", reason: "document-pending" }, "hidden", // the retry, then the frame
    ]);
    controller.dispose();
  });

  it("does not let a read for a previous target finish the current target's read", async () => {
    const pending: Array<(bytes: Uint8Array) => void> = [];
    const slow: PluginAssetSource = { read: () => new Promise<Uint8Array>((resolve) => { pending.push(resolve); }) };
    setPluginAssetSource(slow);
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-2", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    // Another machine's tab: a distinct read (the cache keys on the machine), so two are out at once.
    controller.setTarget({ ...TARGET, machineId: "m-2" });
    await settle();
    expect(pending).toHaveLength(2);
    // The old target's read settles first: it must neither build nor mark the new read done.
    pending[0]!(new TextEncoder().encode(PACKAGE_DOC));
    await settle();
    expect(frames()).toHaveLength(0);
    // Another reconcile meanwhile starts no third read: the new target's own is still out. The
    // asset cache would coalesce a duplicate for the same key and hide it, so it is emptied first --
    // what this asserts is the pane's own guard, not the cache's.
    resetPluginAssetsForTest();
    setPluginAssetSource(slow);
    setMachinePlugins("m-2", [assetStudio(true)]);
    await settle();
    expect(pending).toHaveLength(2);
    pending[1]!(new TextEncoder().encode(PACKAGE_DOC));
    await settle();
    expect(frames()).toHaveLength(1);
    controller.dispose();
  });

  it("says it is loading while the document is read, and the frame replaces the placeholder", async () => {
    let release!: (bytes: Uint8Array) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((resolve) => { release = resolve; }) });
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }]);
    release(new TextEncoder().encode(PACKAGE_DOC));
    await settle();
    expect(frames()).toHaveLength(1);
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }, "hidden"]);
    controller.dispose();
  });

  it("builds nothing for a contribution the roster names no document for, and says the tab is gone", async () => {
    const channels = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel { constructor() { super(); channels(); } });
    const { controller, host, rejected, frames, shown } = mount();

    // Pending: an unread roster names nothing yet, and that is the roster's absence, not a verdict.
    controller.setTarget(DOCUMENTLESS_TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(shown).toEqual([{ kind: "waiting", reason: "roster-pending" }]);

    // Enabled, declared, and a service: no frame, no read, and no tab closed on the strength of it.
    setMachinePlugins("m-1", [documentlessPlugin()]);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "no-document" });
    expect(rejected).toEqual([]);
    expect(channels).not.toHaveBeenCalled();
    expect(source.reads).toEqual([]);
    controller.dispose();
  });

  it("creates exactly one frame when a pending tab's roster arrives enabled, and no more after that", async () => {
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);

    setMachinePlugins("m-1", [assetStudio(true)]);
    await settle();
    expect(frames()).toHaveLength(1);
    const first = frames()[0];

    // A further roster write that still says enabled must leave the running document alone: each
    // `load` mints a fresh `MessageChannel`, so rebuilding would revoke the port the frame holds.
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-1", [assetStudio(true)]);
    await settle();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).toBe(first);
    expect(source.reads).toHaveLength(1);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("shows a pending tab as waiting for its roster, and never loads it when the roster arrives disabled", async () => {
    const { controller, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "roster-pending" }]);

    setMachinePlugins("m-1", [assetStudio(false)]);
    await settle();
    expect(frames()).toHaveLength(0); // Never built one, and did not build one on the way out.
    expect(controller.frame).toBeUndefined();
    // The tab stays and says so; nothing asks for it to close.
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("a plugin simply absent from the first roster is gone the same way", async () => {
    const { controller, rejected, shown } = mount();
    controller.setTarget(TARGET);
    setMachinePlugins("m-1", []);
    await settle();
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("tears the frame down and shows the tab as gone when an enabled plugin is disabled, then back when re-enabled", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(1);
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }, "hidden"]);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(controller.frame).toBeUndefined();
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);

    setMachinePlugins("m-1", [assetStudio(true)]);
    await settle();
    expect(frames()).toHaveLength(1);
    expect(shown.at(-1)).toBe("hidden");
    controller.dispose();
  });

  it("does not build a frame from a read that comes back after the roster said no", async () => {
    let release!: (bytes: Uint8Array) => void;
    setPluginAssetSource({ read: () => new Promise<Uint8Array>((resolve) => { release = resolve; }) });
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0); // still reading
    setMachinePlugins("m-1", [assetStudio(false)]);
    release(new TextEncoder().encode(PACKAGE_DOC));
    await settle();
    expect(frames()).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    controller.dispose();
  });

  it("treats a manifest that dropped this contribution exactly like a disabled plugin", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(1);

    setMachinePlugins("m-1", [assetStudio(true, ["cadre.asset-studio.other"])]);
    expect(frames()).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("waits for its machine through the anchors seam, and loads the moment it is back", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    let machine: "offline" | "online" = "offline";
    const listeners = new Set<() => void>();
    installRuntime(() => true, {
      anchorState: () => ({ machine, session: "present" }),
      onAnchorStateChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(shown).toEqual([{ kind: "waiting", reason: "machine-offline" }]);
    expect(source.reads).toEqual([]); // Nothing is read from a machine that is not here.

    machine = "online";
    for (const listener of listeners) listener();
    await settle();
    expect(frames()).toHaveLength(1);
    expect(shown.at(-1)).toBe("hidden");
    controller.dispose();
    expect(listeners.size).toBe(0);
  });

  it("a session tab is gone once its chat ended, and waits while the chat is not listed", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    let session: "unknown" | "present" | "ended" = "unknown";
    installRuntime(() => true, { anchorState: () => ({ machine: "online", session }) });
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "session-unknown" }]);
    session = "present";
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(1);
    session = "ended";
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "session-ended" });
    controller.dispose();
  });

  it("loads when the host arrives after the target, rather than waiting for another roster write", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const rejected: PluginFrameTarget[] = [];
    const controller = new PluginFrameController((target) => rejected.push(target));
    controller.setTarget(TARGET);
    await settle();
    expect(controller.frame).toBeUndefined(); // Nowhere to put it yet.

    const host = document.createElement("div");
    controller.attachTo(host);
    await settle();
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("replaces the frame when the pane is reused for a different tab", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    const first = frames()[0];

    controller.setTarget({ ...TARGET, sessionId: "s-2" });
    await settle();
    expect(frames()).toHaveLength(1);
    // A new element: the bridge identity is bound at construction, so the previous tab's frame and
    // its authority must not carry into this one.
    expect(frames()[0]).not.toBe(first);
    controller.dispose();
  });

  it("does nothing on a roster update after the pane is disposed", async () => {
    const { controller, host, rejected, frames } = mount();
    controller.setTarget(TARGET);
    controller.dispose();

    setMachinePlugins("m-1", [assetStudio(true)]);
    await settle();
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(source.reads).toEqual([]);
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(rejected).toEqual([]);
    // A disposed controller is not merely inert -- it is unreachable from the registry.
    expect(pluginRegistryListenerCount()).toBe(0);
  });

  /*
    The three cases below drive a real call down the port the pane's bridge handed the frame. They
    are here rather than in `pluginBridge.test.ts` because what they check is the *pane's* wiring:
    which identity it minted, which predicate it passed, and whether tearing a tab down actually
    revokes what it granted.
  */
  it("asks the runtime seam per call, so a role change lands without the tab being rebuilt", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
      requiresWrite: true,
    });
    let canWrite = false;
    const { asked } = installRuntime(() => canWrite);
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const frame = await loadFrame(controller.frame!);

    expect(await call(frame, "n-observer")).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });
    // Asked about this tab's machine and session, not about the pane in general.
    expect(asked).toEqual([["m-1", "s-1"]]);

    // A `presence` event grants the role. Same iframe, same channel, same session: the pane holds
    // no boolean to have gone stale, and the tab is not reopened.
    canWrite = true;
    const iframe = controller.frame;
    expect(await call(frame, "n-collaborator")).toMatchObject({
      type: "cadre-plugin-bridge.result",
      result: { ok: true },
    });
    expect(controller.frame).toBe(iframe);
    expect(asked).toHaveLength(2);
    controller.dispose();
  });

  it("refuses a mutating call when no runtime is installed at all", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
      requiresWrite: true,
    });
    // No `setPluginHostRuntime`: a scenario, a screenshot harness and this test all run with no
    // seam, and deny-by-default is the honest answer -- there is no store to consult and nothing a
    // write could reach. See `canWriteNow`.
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const frame = await loadFrame(controller.frame!);

    expect(await call(frame, "n-no-runtime")).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });
    controller.dispose();
  });

  /*
    The declared-permission gate (#1113), end to end through the pane.

    `pluginBridge.test.ts` proves the rule at dispatch; what this proves is the **wiring** — that the
    predicate the pane hands the bridge is the *frame's own manifest*, read from the gating machine's
    roster through the same `frameManifest` resolution every other question about this frame goes
    through. A gate that is correct and wired to the wrong manifest, or to none, would pass every
    case in that file and refuse nothing here.
  */
  it("refuses the data family for a frame whose manifest declares no data permission", async () => {
    // Asset Studio declares `network`, `storage` and `downloads` — and no `data:*`, which is the
    // ordinary shape for a bundled package. It is refused the family while its own methods work,
    // which is the case the rule exists for.
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    installRuntime(() => true);
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const frame = await loadFrame(controller.frame!);

    expect(await call(frame, "n-data", "plugin.data.sessions.list")).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED,
    });
    // Its own method is untouched: the gate is the data family's, not the plugin's.
    expect(await call(frame, "n-own")).toMatchObject({ type: "cadre-plugin-bridge.result", result: { ok: true } });
    controller.dispose();
  });

  it("reads the declaration from the roster as it stands, so a re-read manifest takes effect", async () => {
    // The predicate is read live, on the call, and not captured when the frame was built. A roster
    // write that changes the declaration therefore lands on the next call under the *same* frame —
    // which is what makes this a rule about the manifest rather than about the frame's lifetime.
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    // A family on the seam, so the case that declares the permission reaches a result rather than
    // stopping at "no handler registered" — the gate is before the lookup, so the two are distinct
    // and a passing case has to show which one it got.
    installRuntime(() => true, { dataRegistration: () => ({ handler: () => "from the host" }) });
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const frame = await loadFrame(controller.frame!);
    expect(await call(frame, "n-before", "plugin.data.sessions.list")).toMatchObject({ message: PLUGIN_BRIDGE_DATA_PERMISSION_REFUSED });

    // The same frame, after the machine reports a manifest that declares one.
    setMachinePlugins("m-1", [assetStudio(true, ["cadre.asset-studio.editor"], ["network", "data:git"])]);
    await settle();
    expect(await call(frame, "n-after", "plugin.data.sessions.list")).toMatchObject({ type: "cadre-plugin-bridge.result", result: "from the host" });
    controller.dispose();
  });

  it("revokes the channel it granted when the roster disables the plugin, and again on clear", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    installRuntime(() => true);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const first = await loadFrame(controller.frame!);
    expect(await call(first, "n-live")).toMatchObject({ type: "cadre-plugin-bridge.result" });

    // Disabled: the authority goes first (the bridge is disposed and its port closed), and the frame
    // leaves the DOM with it. A call on the port the running document still holds is answered by
    // nobody -- which is the only outside-visible proof the grant is actually gone.
    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(host.childElementCount).toBe(0);
    expect(await call(first, "n-after-disable")).toBeUndefined();

    // The same on the unload path: a pane that stops showing this tab revokes it too.
    setMachinePlugins("m-1", [assetStudio(true)]);
    controller.setTarget(TARGET);
    await settle();
    const second = await loadFrame(controller.frame!);
    expect(await call(second, "n-live-again")).toMatchObject({ type: "cadre-plugin-bridge.result" });
    controller.clear();
    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(await call(second, "n-after-clear")).toBeUndefined();
    controller.dispose();
  });

  /*
    A `srcdoc` iframe reloads whenever the DOM re-parents it, and VS Code's gridview re-parents every
    pane on a group collapse or a layout toggle. The bridge rightly revokes the reloaded document --
    it cannot tell that reload from a hostile self-navigation -- so the pane has to be the one that
    keeps the tab alive: a fresh element, a fresh identity, a fresh grant, and the trusted document
    loaded into it by this code and nobody else.
  */
  it("rebuilds the frame when its document reloads, so a re-parented pane is not dead for good", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("cadre.asset-studio", "cadre.asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    installRuntime(() => true);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const original = controller.frame!;
    const first = await loadFrame(original);
    expect(await call(first, "n-before")).toMatchObject({ type: "cadre-plugin-bridge.result" });

    // The re-parent: the same element fires `load` again for a document nobody here asked for.
    original.dispatchEvent(new Event("load"));
    expect(original.dataset.cadrePluginDocument).toBe("revoked");
    expect(original.isConnected).toBe(false);

    // A new element in the same host, at once -- the document read for this tab is kept, so the
    // rebuild does not wait on the machine -- with its own identity and its own grant. Its `load`
    // is already on its way (the element is in the document), so the handshake is captured now.
    const rebuilt = controller.frame!;
    expect(rebuilt).not.toBe(original);
    expect(host.childElementCount).toBe(1);
    expect(host.firstElementChild).toBe(rebuilt);
    expect(source.reads).toHaveLength(1);
    const secondLoading = loadFrame(rebuilt);
    // The replaced document holds nothing: its port is answered by nobody.
    expect(await call(first, "n-after-reload")).toBeUndefined();
    const second = await secondLoading;
    expect(second.init.instanceId).not.toBe(first.init.instanceId);
    expect(await call(second, "n-rebuilt")).toMatchObject({ type: "cadre-plugin-bridge.result", result: { ok: true } });
    controller.dispose();
  });

  it("stops rebuilding a frame whose document reloads faster than any layout change could", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    installRuntime(() => true);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();

    // Within the budget every reload is answered with a rebuild...
    for (let i = 0; i < PLUGIN_FRAME_REBUILD_BUDGET; i += 1) {
      const current = controller.frame!;
      await loadFrame(current);
      current.dispatchEvent(new Event("load"));
      expect(controller.frame).not.toBe(current);
    }
    // ...and the one past it is not: the revoked element stays, inert, until the user reopens the tab.
    const last = controller.frame!;
    await loadFrame(last);
    last.dispatchEvent(new Event("load"));
    expect(controller.frame).toBe(last);
    expect(last.dataset.cadrePluginDocument).toBe("revoked");
    expect(host.childElementCount).toBe(1);
    controller.dispose();
  });

  it("withdraws native content even when a revoked frame exhausts its rebuild budget", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    installRuntime(() => true);
    const render = vi.fn();
    const { controller, host } = mount({ render });
    document.body.appendChild(host);
    controller.setTarget(TARGET);
    await settle();
    for (let index = 0; index <= PLUGIN_FRAME_REBUILD_BUDGET; index += 1) {
      const iframe = controller.frame!;
      const loaded = await loadFrame(iframe);
      const native = { version: 1, blocks: [{ kind: "section", id: "data", title: "Data" }] };
      expect(await call(loaded, `native-${index}`, PLUGIN_PANEL_RENDER, native)).toMatchObject({ type: "cadre-plugin-bridge.result" });
      expect(render.mock.calls.at(-1)?.[0]).toEqual(native);
      iframe.dispatchEvent(new Event("load"));
      expect(render.mock.calls.at(-1)?.[0]).toBeUndefined();
    }
    controller.dispose();
  });

  it("withdraws native content before showing a blocked-frame notice", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const render = vi.fn();
    const { controller, host } = mount({ render });
    document.body.appendChild(host);
    controller.setTarget(TARGET);
    await settle();
    const iframe = controller.frame!;
    await documentHandedTo(iframe);
    render.mockClear();
    loaderAnswers(iframe, { type: PLUGIN_FRAME_LOADED_MESSAGE, error: "failed" });
    expect(render).toHaveBeenCalledWith(undefined);
    expect(host.querySelector('[role="alert"]')).not.toBeNull();
    controller.dispose();
  });

  it("forwards panel section height reports and clears them on teardown (#1103)", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    installRuntime(() => true);
    const render = vi.fn();
    const resize = vi.fn();
    const { controller, host } = mount({ render, resize });
    document.body.appendChild(host);
    controller.setTarget(TARGET);
    await settle();
    const iframe = controller.frame!;
    const loaded = await loadFrame(iframe);
    expect(await call(loaded, "resize-1", PLUGIN_PANEL_RESIZE, { height: 280 })).toMatchObject({
      type: "cadre-plugin-bridge.result",
      result: { height: 280 },
    });
    expect(resize).toHaveBeenLastCalledWith(280);
    controller.dispose();
    expect(resize).toHaveBeenLastCalledWith(undefined);
  });

  it("does not rebuild a frame the pane has already let go of", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
    await settle();
    const original = controller.frame!;
    await loadFrame(original);
    controller.clear();
    expect(host.childElementCount).toBe(0);
    // A late `load` on an element the controller no longer owns is nobody's business.
    original.dispatchEvent(new Event("load"));
    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    controller.dispose();
  });

  it("subscribes once while it holds a target and leaks nothing when cleared or disposed", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginRegistryListenerCount()).toBe(0);

    const { controller, frames } = mount();
    expect(pluginRegistryListenerCount()).toBe(0); // A host alone subscribes to nothing.

    controller.setTarget(TARGET);
    controller.setTarget({ ...TARGET, sessionId: "s-2" });
    controller.setTarget({ ...TARGET, sessionId: "s-3" });
    await settle();
    expect(pluginRegistryListenerCount()).toBe(1); // One per controller, not one per target.

    controller.clear();
    expect(pluginRegistryListenerCount()).toBe(0);
    expect(frames()).toHaveLength(0);

    controller.setTarget(TARGET); // Re-used after a clear: subscribes again, still just once.
    expect(pluginRegistryListenerCount()).toBe(1);
    controller.dispose();
    expect(pluginRegistryListenerCount()).toBe(0);

    // Disposed for good: no later call may resurrect it.
    controller.setTarget(TARGET);
    controller.attachTo(document.createElement("div"));
    await settle();
    expect(pluginRegistryListenerCount()).toBe(0);
    expect(controller.frame).toBeUndefined();
  });
});

/**
 * The gate `pluginFrameLoader.ts` adds on top of the roster: a tab may exist and be *enabled* and
 * still get no frame, because a packaged build must never create this iframe at any URL of its own
 * while it is still waiting for the loader document -- see `pluginFrameLoader.ts`'s header for why
 * that would transiently reopen the exact defect the `srcdoc` design exists to close.
 */
describe("PluginFrameController against the plugin frame loader", () => {
  beforeEach(() => {
    setPluginAssetSource(packageSource());
  });

  afterEach(() => {
    resetPluginRegistry();
    resetPluginHostRuntime();
    resetPluginFrameLoaderForTest();
    resetPluginAssetsForTest();
    document.body.replaceChildren();
  });

  const TARGET: PluginFrameTarget = {
    pluginId: "cadre.asset-studio",
    contributionId: "cadre.asset-studio.editor",
    sessionId: "s-1",
    machineId: "m-1",
  };

  function assetStudio(enabled: boolean): MachinePluginStateMsg {
    return {
      manifest: {
        id: "cadre.asset-studio",
        name: "Asset Studio",
        version: "0.1.0",
        engines: { cadre: "*" },
        permissions: ["network", "storage"],
        contributions: [{ kind: "editor" as const, id: "cadre.asset-studio.editor", title: "Asset Studio", entry: ENTRY, scope: { min: "project", max: "session" } }],
      },
      enabled,
    };
  }

  function mount(): { controller: PluginFrameController; host: HTMLElement; frames: () => HTMLIFrameElement[] } {
    const controller = new PluginFrameController(() => {});
    const host = document.createElement("div");
    controller.attachTo(host);
    return { controller, host, frames: () => [...host.querySelectorAll("iframe")] };
  }

  it("builds no frame while the loader is still resolving, even for an already-enabled roster", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });

  it("builds the frame once resolution settles", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);

    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: LOADER_DOC });
    // `whenPluginFrameLoaderResolved()`'s waiters are woken through a real `.then()`, which is a
    // microtask even when the promise it is chained off was already resolved -- so the retried
    // `reconcile()` has not run yet the instant `setPluginFrameLoaderForTest` returns, and the
    // document read it starts is another.
    await settle();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.srcdoc).toBe(LOADER_DOC);
    controller.dispose();
  });

  it("gives the frame exactly the loader document the boot fetch resolved, and never a URL", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const other = "<!doctype html><p>another build's loader</p>";
    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: other });
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();

    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.srcdoc).toBe(other);
    expect(frames()[0]!.getAttribute("src")).toBeNull();
    controller.dispose();
  });

  it("never builds a frame once the loader is reported blocked, even though the roster says enabled", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    setPluginFrameLoaderForTest({ kind: "blocked" });
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    await settle();
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });

  it("is never blank: the loader wait is a waiting state, and a blocked loader is a gone one", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const shown: unknown[] = [];
    const controller = new PluginFrameController(() => {}, { placeholder: { show: (state) => shown.push(state), hide: () => shown.push("hidden") } });
    const host = document.createElement("div");
    controller.attachTo(host);
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }]);

    setPluginFrameLoaderForTest({ kind: "ready", srcdoc: LOADER_DOC });
    await settle();
    expect(shown.at(-1)).toBe("hidden");
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    controller.dispose();

    setPluginFrameLoaderForTest({ kind: "blocked" });
    const blocked: unknown[] = [];
    const again = new PluginFrameController(() => {}, { placeholder: { show: (state) => blocked.push(state), hide: () => blocked.push("hidden") } });
    again.attachTo(document.createElement("div"));
    again.setTarget(TARGET);
    await settle();
    // The app's defect, named as such -- not `no-document`, whose copy would blame the package.
    expect(blocked).toEqual([{ kind: "gone", reason: "no-loader" }]);
    again.dispose();
  });

  it("refuses a contribution with no document without ever waiting on the loader", async () => {
    // "pending" forever in this case: if the wait were entered, the placeholder would say
    // `document-pending` rather than the terminal verdict, which is exactly the bug a document check
    // ordered after it would risk.
    const shown: unknown[] = [];
    const controller = new PluginFrameController(() => {}, { placeholder: { show: (state) => shown.push(state), hide: () => shown.push("hidden") } });
    const host = document.createElement("div");
    controller.attachTo(host);
    controller.setTarget({ pluginId: "other-plugin", contributionId: "other.service", sessionId: "s-1", machineId: "m-1" });
    setMachinePlugins("m-1", [
      {
        manifest: {
          id: "other-plugin",
          name: "Something Newer",
          version: "9.0.0",
          engines: { cadre: "*" },
          permissions: [],
          contributions: [{ kind: "service" as const, id: "other.service", name: "Newer", runtime: "daemon" as const, scope: { min: "project", max: "session" } }],
        },
        enabled: true,
      },
    ]);
    await settle();
    expect(host.querySelectorAll("iframe")).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "no-document" });
    controller.dispose();
  });
});

/*
  #1121: `native` is a *lifetime*, not a look. The pane retains a native frame across tab switches --
  hidden, its port and bridge session still live -- which is an allowance for Godot Play's
  host-managed native view, an editor. A panel view must never get it: a tab the reader switched away
  from must not keep a live channel to its plugin. The roster is written raw (as an older daemon that
  still reports `frame` on a view would), so this pins the pane's own check, not the schema's strip.
*/
describe("frameKindOf", () => {
  afterEach(() => {
    resetPluginRegistry();
  });

  const roster = (contribution: Record<string, unknown>): MachinePluginStateMsg => ({
    manifest: {
      id: "acme.native", name: "Native", version: "1.0.0", engines: { cadre: "*" }, permissions: [],
      contributions: [{ id: "acme.native.c", title: "C", entry: "frame/c.html", scope: { min: "app", max: "session" }, ...contribution }],
    },
    enabled: true,
    installed: { version: "1.0.0", source: "bundled", installedAt: "2026-09-01T00:00:00Z", platform: "any" },
  } as unknown as MachinePluginStateMsg);
  const target = { machineId: "m-1", pluginId: "acme.native", contributionId: "acme.native.c" };

  it("retains an editor that declares `native`", () => {
    setMachinePlugins("m-1", [roster({ kind: "editor", frame: "native" })]);
    expect(frameKindOf(target)).toBe("native");
  });

  it("never retains a panel view, even one whose roster entry still says `native`", () => {
    setMachinePlugins("m-1", [roster({ kind: "panelView", frame: "native" })]);
    expect(frameKindOf(target)).toBe("iframe");
  });

  it("never retains a panel section, whatever its roster entry says", () => {
    setMachinePlugins("m-1", [roster({ kind: "panelSection", panel: "summary", frame: "native" })]);
    expect(frameKindOf(target)).toBe("iframe");
  });
});
