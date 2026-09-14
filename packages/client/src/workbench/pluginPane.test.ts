/**
 * The two halves of `pluginPane.ts` that live outside its async body and are therefore testable
 * without a workbench: the resource identity (the reason `panes.test.ts` gives for testing
 * `sessionResource` / `sessionRefFromResource` the same way) and `PluginFrameController`, which
 * decides whether a tab may load at all. `pluginEditorInput.test.ts` covers tab identity;
 * `pluginBridge.test.ts` covers the message channel this pane wires up.
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  PLUGIN_FRAME_REBUILD_BUDGET,
  PLUGIN_PANE_SCHEME,
  PluginFrameController,
  pluginPaneRefFromResource,
  pluginPaneResource,
  serializePluginEditor,
  deserializePluginEditor,
  type PluginFrameTarget,
} from "./pluginPane.js";
import {
  clearMachinePlugins,
  pluginRegistryListenerCount,
  resetPluginRegistry,
  setMachinePlugins,
} from "./pluginRegistry.js";
import { ASSET_STUDIO_BUNDLE_URL } from "./pluginBundles.js";

const FRAME_DOC = "<!doctype html><title>plugin frame fixture</title>";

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
  resetPluginAssetOriginForTest,
  setPluginAssetOriginForTest,
} from "./pluginAssetOrigin.js";
import { registerPluginBridgeMethod, resetPluginBridgeMethods } from "./pluginBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime, type PluginHostRuntime } from "../plugins/hostRuntime.js";
import type { PluginTabState } from "./pluginRestore.js";

describe("plugin editor serializer", () => {
  const base = { pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", title: "2D Asset Studio" };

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
    const legacy = { pluginId: "gear-zero-sync", contributionId: "gear-zero-sync.help", machineId: "m-1",
      title: "Zero 房间协助", contextId, workspacePath: "/old-project", sessionId: "old-session", scopeLabel: "Old project" };
    const restored = deserializePluginEditor(serializePluginEditor(legacy));
    expect(restored).toEqual({ pluginId: "gear-zero-help", contributionId: "gear-zero-help.editor",
      machineId: "m-1", contextId, title: "Gear Zero Assistant" });
    expect(deserializePluginEditor(serializePluginEditor(restored!))).toEqual(restored);
  });

  it("carries nothing but the ref: a dirty flag or an instance id never lands in the memento", () => {
    const raw = serializePluginEditor({ ...base, sessionId: "s-1", instanceId: "i", dirty: true } as never);
    expect(Object.keys(JSON.parse(raw).ref).sort()).toEqual(["contributionId", "machineId", "pluginId", "sessionId", "title"]);
  });

  it.each([
    ["gear-zero-sync", "gear-zero-sync.editor", "Gear Zero Sync"],
    ["gear-zero-assets", "gear-zero-assets.editor", "Asset Library"],
    ["gear-zero-help", "gear-zero-help.editor", "Gear Zero Assistant"],
    ["gear-zero-help", "gear-zero-help.delivery", "Gear Zero Assistant · Delivery"],
  ])("refreshes the restored %s / %s title without changing its binding", (pluginId, contributionId, title) => {
    const ref = { pluginId, contributionId, title: "旧中文名称", machineId: "m-1",
      contextId: "local", workspacePath: "/game", sessionId: "s-1", scopeLabel: "Mac · /game" };
    expect(deserializePluginEditor(serializePluginEditor(ref))).toEqual({ ...ref, title });
  });
});

describe("plugin pane resource URI", () => {
  it("is exactly cadre-plugin:/<plugin-id>/<contribution-id>/<encoded-session-id>", () => {
    const uri = pluginPaneResource({ pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "s-1" });
    expect(uri.toString()).toBe("cadre-plugin:/asset-studio/asset-studio.editor/s-1");
  });

  it("round-trips through toString()/parse()", () => {
    const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", sessionId: "s-1" };
    const uri = pluginPaneResource(ref);
    expect(pluginPaneRefFromResource(URI.parse(uri.toString()))).toEqual(ref);
  });

  it("round-trips a session id needing escaping on the wire", () => {
    for (const sessionId of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", sessionId };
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
    const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", machineId: "m-1", sessionId: "a/b" };
    const uri = pluginPaneResource(ref);
    expect(pluginPaneRefFromResource(URI.parse(uri.toString()))).toEqual(ref);
  });

  it("is equal exactly when the (plugin, contribution, session) triple is equal", () => {
    const refs = [
      { pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "s-1" },
      { pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "s-2" },
      { pluginId: "asset-studio", contributionId: "asset-studio.other", sessionId: "s-1" },
      { pluginId: "other-plugin", contributionId: "asset-studio.editor", sessionId: "s-1" },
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
  // Every case below predates the isolated loopback origin and assumes the ordinary answer any
  // dev, web or test target actually gets: there is no Tauri IPC bridge at all, so resolution is
  // synchronous and settles to "same-origin" the instant it is asked. The origin-gating behaviour
  // itself -- "pending" holding the frame back, "isolated" composing the loopback URL, "blocked"
  // refusing forever -- is its own describe block below.
  beforeEach(() => {
    setPluginAssetOriginForTest({ kind: "ready", srcdoc: FRAME_DOC });
  });

  afterEach(() => {
    resetPluginRegistry();
    resetPluginBridgeMethods();
    resetPluginHostRuntime();
    resetPluginAssetOriginForTest();
    vi.unstubAllGlobals();
    document.body.replaceChildren();
  });

  const TARGET: PluginFrameTarget = {
    pluginId: "asset-studio",
    contributionId: "asset-studio.editor",
    sessionId: "s-1",
    machineId: "m-1",
  };

  function assetStudio(enabled: boolean, contributionIds = ["asset-studio.editor"], permissions: MachinePluginStateMsg["manifest"]["permissions"] = ["network", "storage", "downloads"]): MachinePluginStateMsg {
    return {
      manifest: {
        id: "asset-studio",
        name: "Asset Studio",
        version: "0.1.0",
        permissions,
        contributions: contributionIds.map((id) => ({
          kind: "editor" as const,
          id,
          title: "Asset Studio",
          entry: "editor/index.js",
          scope: { min: "project" as const, max: "session" as const },
        })),
      },
      enabled,
    };
  }

  /** A controller wired to a detached host, plus the rejections it asked for. */
  function mount(): {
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

  /** A plugin other than Asset Studio: enabled, declaring a contribution this build ships no bundle for. */
  function unbundledPlugin(): MachinePluginStateMsg {
    return {
      manifest: {
        id: "other-plugin",
        name: "Something Newer",
        version: "9.0.0",
        permissions: [],
        contributions: [{ kind: "editor" as const, id: "other.editor", title: "Newer", entry: "editor/index.js", scope: { min: "project", max: "session" } }],
      },
      enabled: true,
    };
  }

  const UNBUNDLED_TARGET: PluginFrameTarget = {
    pluginId: "other-plugin",
    contributionId: "other.editor",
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
  }

  /**
   * Fire the frame's `load` and keep both halves of the handshake.
   *
   * The port is captured the way `pluginBridge.test.ts` explains at length -- jsdom does not deliver
   * a transferred port to the receiving side's `message` event, so it is read out of the
   * `postMessage` call that carried it -- and the `init` payload beside it is the only place the
   * frame side learns its `instanceId`, which the pane mints per frame and the bridge then requires
   * every call to match. The `load` event is dispatched by hand because jsdom fetches no
   * subresources, so nothing here ever loads on its own.
   */
  async function loadFrame(iframe: HTMLIFrameElement): Promise<LoadedFrame> {
    const contentWindow = iframe.contentWindow!;
    const original = contentWindow.postMessage.bind(contentWindow);
    let loaded: LoadedFrame | undefined;
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) loaded = { port: sent, init: data as LoadedFrame["init"] };
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    if (iframe.isConnected) {
      // Attached: jsdom's own `load` is on its way, and a second one would read as a replaced document.
      await new Promise<void>((resolve) => iframe.addEventListener("load", () => resolve(), { once: true }));
    } else {
      iframe.dispatchEvent(new Event("load"));
    }
    loaded!.port.start();
    return loaded!;
  }

  /**
   * One call down the port, and whatever comes back within 20ms.
   *
   * `undefined` for silence, which is a real answer here rather than a flake: a disposed bridge has
   * closed its end, and "no reply" is exactly what the frame of a torn-down tab observes.
   */
  async function call(frame: LoadedFrame, nonce: string): Promise<unknown> {
    const reply = new Promise<unknown>((resolve) => {
      frame.port.onmessage = (event) => resolve(event.data);
      setTimeout(() => resolve(undefined), 20);
    });
    // `init` spread first, so its own `type` cannot survive into the call it is lending identity to.
    frame.port.postMessage({ ...frame.init, type: "cadre-plugin-bridge.call", nonce, ts: Date.now(), method: "generate" });
    return reply;
  }

  it("grants a pending tab nothing at all -- no frame, no channel, no rejection", () => {
    const channels = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel { constructor() { super(); channels(); } });
    const { controller, host, rejected, frames } = mount();

    // No `setMachinePlugins` for m-1: the tab exists (opened before the roster answered) and the
    // roster still has not. Nothing may be built on that.
    controller.setTarget(TARGET);
    expect(controller.frame).toBeUndefined();
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(rejected).toEqual([]);
    expect(channels).not.toHaveBeenCalled();

    // Another machine answering is not this machine answering.
    setMachinePlugins("m-2", [assetStudio(true)]);
    expect(controller.frame).toBeUndefined();
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("loads at once when the roster already says enabled, in a frame sandboxed to scripts only", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);

    expect(frames()).toHaveLength(1);
    expect(controller.frame).toBe(frames()[0]);
    expect(frames()[0]!.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("revokes a running frame when its connection-scoped roster becomes unknown, without closing the tab", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, rejected, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);

    clearMachinePlugins("m-1");

    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("points the frame at the bundled document this build ships, root-relative", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);

    const iframe = frames()[0]!;
    // The document the origin seam resolved, as `srcdoc`; no `src` at all, so nothing on this
    // origin is ever the frame's URL.
    expect(iframe.srcdoc).toBe(FRAME_DOC);
    expect(iframe.getAttribute("src")).toBeNull();
    expect(iframe.getAttribute("title")).toBe("asset-studio");
    expect(ASSET_STUDIO_BUNDLE_URL).toBe("/plugin-frames/asset-studio.html");
    // Nothing from a manifest reaches it: `entry` is "editor/index.js" on every roster in this file.
    expect(iframe.srcdoc).not.toContain("editor/index.js");
    controller.dispose();
  });

  it("sandboxes the frame to allow-scripts and allow-downloads and nothing else", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);

    const iframe = frames()[0]!;
    // Exactly one token. `allow-same-origin` is what would hand the frame this page's DOM, storage
    // and Tauri globals, and `allow-scripts` beside it would make the sandbox decorative -- so this
    // asserts the whole attribute rather than the absence of any one flag.
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts allow-downloads");
    expect(iframe.getAttribute("sandbox")!.split(/\s+/)).toEqual(["allow-scripts", "allow-downloads"]);
    controller.dispose();
  });

  it("grants allow-downloads only to a plugin whose manifest declares the downloads permission", () => {
    setMachinePlugins("m-1", [assetStudio(true, ["asset-studio.editor"], ["network", "storage"])]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()[0]!.getAttribute("sandbox")).toBe("allow-scripts");
    controller.dispose();
  });

  it("builds nothing for a contribution this build ships no bundle for, enabled or pending", () => {
    const channels = vi.fn();
    vi.stubGlobal("MessageChannel", class extends MessageChannel { constructor() { super(); channels(); } });
    const { controller, host, rejected, frames } = mount();

    // Pending *and* unbundled: the ordinary state of a plugin a newer daemon knows about.
    controller.setTarget(UNBUNDLED_TARGET);
    expect(frames()).toHaveLength(0);

    // Enabled and unbundled is handled the same way -- no frame pointed at a 404, and no tab closed
    // on the strength of a version skew. Nothing executes, and nothing is granted a channel.
    setMachinePlugins("m-1", [unbundledPlugin()]);
    expect(frames()).toHaveLength(0);
    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(rejected).toEqual([]);
    expect(channels).not.toHaveBeenCalled();
    controller.dispose();
  });

  it("an unbundled tab is gone for good, whatever its roster says, and is never closed by the host", () => {
    const { controller, rejected, shown } = mount();
    controller.setTarget(UNBUNDLED_TARGET);
    expect(shown).toEqual([{ kind: "gone", reason: "no-bundle" }]);
    setMachinePlugins("m-1", []);
    expect(shown).toEqual([{ kind: "gone", reason: "no-bundle" }]);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("creates exactly one frame when a pending tab's roster arrives enabled, and no more after that", () => {
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);

    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(frames()).toHaveLength(1);
    const first = frames()[0];

    // A further roster write that still says enabled must leave the running document alone: each
    // `load` mints a fresh `MessageChannel`, so rebuilding would revoke the port the frame holds.
    setMachinePlugins("m-1", [assetStudio(true)]);
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(frames()).toHaveLength(1);
    expect(frames()[0]).toBe(first);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("shows a pending tab as waiting for its roster, and never loads it when the roster arrives disabled", () => {
    const { controller, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "roster-pending" }]);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(frames()).toHaveLength(0); // Never built one, and did not build one on the way out.
    expect(controller.frame).toBeUndefined();
    // The tab stays and says so; nothing asks for it to close.
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("a plugin simply absent from the first roster is gone the same way", () => {
    const { controller, rejected, shown } = mount();
    controller.setTarget(TARGET);
    setMachinePlugins("m-1", []);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("tears the frame down and shows the tab as gone when an enabled plugin is disabled, then back when re-enabled", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);
    expect(shown).toEqual(["hidden"]);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(controller.frame).toBeUndefined();
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);

    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(frames()).toHaveLength(1);
    expect(shown.at(-1)).toBe("hidden");
    controller.dispose();
  });

  it("treats a manifest that dropped this contribution exactly like a disabled plugin", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, rejected, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);

    setMachinePlugins("m-1", [assetStudio(true, ["asset-studio.other"])]);
    expect(frames()).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "disabled" });
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("waits for its machine through the anchors seam, and loads the moment it is back", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    let machine: "offline" | "online" = "offline";
    const listeners = new Set<() => void>();
    installRuntime(() => true, {
      anchorState: () => ({ machine, session: "present" }),
      onAnchorStateChanged: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    });
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);
    expect(shown).toEqual([{ kind: "waiting", reason: "machine-offline" }]);

    machine = "online";
    for (const listener of listeners) listener();
    expect(frames()).toHaveLength(1);
    expect(shown.at(-1)).toBe("hidden");
    controller.dispose();
    expect(listeners.size).toBe(0);
  });

  it("a session tab is gone once its chat ended, and waits while the chat is not listed", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    let session: "unknown" | "present" | "ended" = "unknown";
    installRuntime(() => true, { anchorState: () => ({ machine: "online", session }) });
    const { controller, frames, shown } = mount();
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "session-unknown" }]);
    session = "present";
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);
    session = "ended";
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);
    expect(shown.at(-1)).toEqual({ kind: "gone", reason: "session-ended" });
    controller.dispose();
  });

  it("loads when the host arrives after the target, rather than waiting for another roster write", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const rejected: PluginFrameTarget[] = [];
    const controller = new PluginFrameController((target) => rejected.push(target));
    controller.setTarget(TARGET);
    expect(controller.frame).toBeUndefined(); // Nowhere to put it yet.

    const host = document.createElement("div");
    controller.attachTo(host);
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    expect(rejected).toEqual([]);
    controller.dispose();
  });

  it("replaces the frame when the pane is reused for a different tab", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    const first = frames()[0];

    controller.setTarget({ ...TARGET, sessionId: "s-2" });
    expect(frames()).toHaveLength(1);
    // A new element: the bridge identity is bound at construction, so the previous tab's frame and
    // its authority must not carry into this one.
    expect(frames()[0]).not.toBe(first);
    controller.dispose();
  });

  it("does nothing on a roster update after the pane is disposed", () => {
    const { controller, host, rejected, frames } = mount();
    controller.setTarget(TARGET);
    controller.dispose();

    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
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
    registerPluginBridgeMethod("asset-studio", "asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
      requiresWrite: true,
    });
    let canWrite = false;
    const { asked } = installRuntime(() => canWrite);
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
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
    registerPluginBridgeMethod("asset-studio", "asset-studio.editor", "generate", {
      handler: async () => ({ ok: true }),
      requiresWrite: true,
    });
    // No `setPluginHostRuntime`: a scenario, a screenshot harness and this test all run with no
    // seam, and deny-by-default is the honest answer -- there is no store to consult and nothing a
    // write could reach. See `canWriteNow`.
    const { controller } = mountInDocument();
    controller.setTarget(TARGET);
    const frame = await loadFrame(controller.frame!);

    expect(await call(frame, "n-no-runtime")).toMatchObject({
      type: "cadre-plugin-bridge.error",
      message: expect.stringContaining("read-only"),
    });
    controller.dispose();
  });

  it("revokes the channel it granted when the roster disables the plugin, and again on clear", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    registerPluginBridgeMethod("asset-studio", "asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    installRuntime(() => true);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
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
    registerPluginBridgeMethod("asset-studio", "asset-studio.editor", "generate", { handler: async () => ({ ok: true }) });
    installRuntime(() => true);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
    const original = controller.frame!;
    const first = await loadFrame(original);
    expect(await call(first, "n-before")).toMatchObject({ type: "cadre-plugin-bridge.result" });

    // The re-parent: the same element fires `load` again for a document nobody here asked for.
    original.dispatchEvent(new Event("load"));
    expect(original.dataset.cadrePluginDocument).toBe("revoked");
    expect(original.isConnected).toBe(false);

    // A new element in the same host, with its own identity and its own grant. Its `load` is
    // already on its way (the element is in the document), so the handshake is captured now.
    const rebuilt = controller.frame!;
    expect(rebuilt).not.toBe(original);
    expect(host.childElementCount).toBe(1);
    expect(host.firstElementChild).toBe(rebuilt);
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

  it("does not rebuild a frame the pane has already let go of", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host } = mountInDocument();
    controller.setTarget(TARGET);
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

  it("subscribes once while it holds a target and leaks nothing when cleared or disposed", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    expect(pluginRegistryListenerCount()).toBe(0);

    const { controller, frames } = mount();
    expect(pluginRegistryListenerCount()).toBe(0); // A host alone subscribes to nothing.

    controller.setTarget(TARGET);
    controller.setTarget({ ...TARGET, sessionId: "s-2" });
    controller.setTarget({ ...TARGET, sessionId: "s-3" });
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
    expect(pluginRegistryListenerCount()).toBe(0);
    expect(controller.frame).toBeUndefined();
  });
});

/**
 * The gate `pluginAssetOrigin.ts` adds on top of the roster: a tab may exist and be *enabled* and
 * still get no frame, because a packaged build must never create this iframe at the same-origin
 * fallback path while it is still waiting to learn the isolated loopback URL -- see
 * `pluginAssetOrigin.ts`'s header for why that would transiently reopen the exact defect the
 * isolation exists to close.
 */
describe("PluginFrameController against the plugin asset origin", () => {
  afterEach(() => {
    resetPluginRegistry();
    resetPluginHostRuntime();
    resetPluginAssetOriginForTest();
    document.body.replaceChildren();
  });

  const TARGET: PluginFrameTarget = {
    pluginId: "asset-studio",
    contributionId: "asset-studio.editor",
    sessionId: "s-1",
    machineId: "m-1",
  };

  function assetStudio(enabled: boolean): MachinePluginStateMsg {
    return {
      manifest: {
        id: "asset-studio",
        name: "Asset Studio",
        version: "0.1.0",
        permissions: ["network", "storage"],
        contributions: [{ kind: "editor" as const, id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js", scope: { min: "project", max: "session" } }],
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

  it("builds no frame while the origin is still resolving, even for an already-enabled roster", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });

  it("builds the frame once resolution settles", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);

    setPluginAssetOriginForTest({ kind: "ready", srcdoc: FRAME_DOC });
    // `whenPluginAssetOriginResolved()`'s waiters are woken through a real `.then()`, which is a
    // microtask even when the promise it is chained off was already resolved -- so the retried
    // `reconcile()` has not run yet the instant `setPluginAssetOriginForTest` returns.
    await Promise.resolve();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.srcdoc).toBe(FRAME_DOC);
    controller.dispose();
  });

  it("gives the frame exactly the document the origin seam resolved, and never a URL", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const other = "<!doctype html><p>another build</p>";
    setPluginAssetOriginForTest({ kind: "ready", srcdoc: other });
    const { controller, frames } = mount();
    controller.setTarget(TARGET);

    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.srcdoc).toBe(other);
    expect(frames()[0]!.getAttribute("src")).toBeNull();
    controller.dispose();
  });

  it("never builds a frame once the origin is reported blocked, even though the roster says enabled", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    setPluginAssetOriginForTest({ kind: "blocked" });
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });

  it("is never blank: the origin wait is a waiting state, and a blocked origin is a gone one", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const shown: unknown[] = [];
    const controller = new PluginFrameController(() => {}, { placeholder: { show: (state) => shown.push(state), hide: () => shown.push("hidden") } });
    const host = document.createElement("div");
    controller.attachTo(host);
    controller.setTarget(TARGET);
    expect(shown).toEqual([{ kind: "waiting", reason: "document-pending" }]);

    setPluginAssetOriginForTest({ kind: "ready", srcdoc: FRAME_DOC });
    await Promise.resolve();
    expect(shown.at(-1)).toBe("hidden");
    expect(host.querySelectorAll("iframe")).toHaveLength(1);
    controller.dispose();

    setPluginAssetOriginForTest({ kind: "blocked" });
    const blocked: unknown[] = [];
    const again = new PluginFrameController(() => {}, { placeholder: { show: (state) => blocked.push(state), hide: () => blocked.push("hidden") } });
    again.attachTo(document.createElement("div"));
    again.setTarget(TARGET);
    expect(blocked).toEqual([{ kind: "gone", reason: "no-bundle" }]);
    again.dispose();
  });

  it("still refuses no-bundle contributions without ever waiting on the asset origin", () => {
    // "pending" forever in this case: if the wait were entered, this test would hang rather than
    // fail, which is exactly the bug a bundle check ordered after it would risk.
    const { controller, frames } = mount();
    controller.setTarget({ pluginId: "other-plugin", contributionId: "other.editor", sessionId: "s-1", machineId: "m-1" });
    setMachinePlugins("m-1", [
      {
        manifest: {
          id: "other-plugin",
          name: "Something Newer",
          version: "9.0.0",
          permissions: [],
          contributions: [{ kind: "editor" as const, id: "other.editor", title: "Newer", entry: "editor/index.js", scope: { min: "project", max: "session" } }],
        },
        enabled: true,
      },
    ]);
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });
});
