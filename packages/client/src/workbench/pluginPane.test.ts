/**
 * The two halves of `pluginPane.ts` that live outside its async body and are therefore testable
 * without a workbench: the resource identity (the reason `panes.test.ts` gives for testing
 * `sessionResource` / `sessionRefFromResource` the same way) and `PluginFrameController`, which
 * decides whether a tab may load at all. `pluginEditorInput.test.ts` covers the serialized payload;
 * `pluginBridge.test.ts` covers the message channel this pane wires up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { URI } from "@codingame/monaco-vscode-api/vscode/vs/base/common/uri";
import {
  PLUGIN_PANE_SCHEME,
  PluginFrameController,
  pluginPaneRefFromResource,
  pluginPaneResource,
  type PluginFrameTarget,
} from "./pluginPane.js";
import {
  clearMachinePlugins,
  pluginRegistryListenerCount,
  resetPluginRegistry,
  setMachinePlugins,
} from "./pluginRegistry.js";
import { ASSET_STUDIO_BUNDLE_URL } from "./pluginBundles.js";
import {
  resetPluginAssetOriginForTest,
  setPluginAssetOriginForTest,
} from "./pluginAssetOrigin.js";
import { registerPluginBridgeMethod, resetPluginBridgeMethods } from "./pluginBridge.js";
import { resetPluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";

describe("plugin pane resource URI", () => {
  it("is exactly cadre-plugin:/<plugin-id>/<contribution-id>/<encoded-session-id>", () => {
    const uri = pluginPaneResource({ pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "s-1" });
    expect(uri.toString()).toBe("cadre-plugin:/asset-studio/asset-studio.editor/s-1");
  });

  it("round-trips through toString()/parse()", () => {
    const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "s-1" };
    const uri = pluginPaneResource(ref);
    expect(pluginPaneRefFromResource(URI.parse(uri.toString()))).toEqual(ref);
  });

  it("round-trips a session id needing escaping on the wire", () => {
    for (const sessionId of ["a b", "a#b", "a?b", "a%b", "sesión"]) {
      const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId };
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
    const ref = { pluginId: "asset-studio", contributionId: "asset-studio.editor", sessionId: "a/b" };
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
    setPluginAssetOriginForTest({ kind: "same-origin" });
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

  function assetStudio(enabled: boolean, contributionIds = ["asset-studio.editor"]): MachinePluginStateMsg {
    return {
      manifest: {
        id: "asset-studio",
        name: "Asset Studio",
        version: "0.1.0",
        permissions: ["network", "storage"],
        contributions: contributionIds.map((id) => ({
          kind: "editor" as const,
          id,
          title: "Asset Studio",
          entry: "editor/index.js",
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
  } {
    const rejected: PluginFrameTarget[] = [];
    const controller = new PluginFrameController((target) => rejected.push(target));
    const host = document.createElement("div");
    controller.attachTo(host);
    return { controller, host, rejected, frames: () => [...host.querySelectorAll("iframe")] };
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
        contributions: [{ kind: "editor" as const, id: "other.editor", title: "Newer", entry: "editor/index.js" }],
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
  function installRuntime(answer: () => boolean): { asked: [string, string][] } {
    const asked: [string, string][] = [];
    const unreachable = (): never => {
      throw new Error("this test reaches no seam method but canWrite");
    };
    setPluginHostRuntime({
      canWrite: (machineId, sessionId) => {
        asked.push([machineId, sessionId]);
        return answer();
      },
      call: unreachable,
      upload: unreachable,
      download: unreachable,
      sendInput: unreachable,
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
  function loadFrame(iframe: HTMLIFrameElement): LoadedFrame {
    const contentWindow = iframe.contentWindow!;
    const original = contentWindow.postMessage.bind(contentWindow);
    let loaded: LoadedFrame | undefined;
    contentWindow.postMessage = ((data: unknown, origin: string, transfer?: Transferable[]) => {
      const sent = transfer?.[0];
      if (sent instanceof MessagePort) loaded = { port: sent, init: data as LoadedFrame["init"] };
      return original(data, origin, transfer as never);
    }) as typeof contentWindow.postMessage;
    iframe.dispatchEvent(new Event("load"));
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

    // No `setMachinePlugins` for m-1: the tab exists (the serializer kept it) and the roster has
    // not answered. Nothing may be built on that.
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
    // The attribute is what this module set: root-relative, so it resolves the same from
    // `index.html` in the app and from `scenarios.html` under the harnesses.
    expect(iframe.getAttribute("src")).toBe(ASSET_STUDIO_BUNDLE_URL);
    expect(iframe.getAttribute("title")).toBe("asset-studio");
    expect(ASSET_STUDIO_BUNDLE_URL).toBe("/asset-studio.html");
    // ...and the resolved URL is same-origin in browser development. A packaged build replaces it
    // with the isolated loopback URL before creating a frame.
    expect(iframe.src.endsWith("/asset-studio.html")).toBe(true);
    expect(new URL(iframe.src).origin).toBe(window.location.origin);
    // Nothing from a manifest reaches it: `entry` is "editor/index.js" on every roster in this file.
    expect(iframe.src).not.toContain("editor/index.js");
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

  it("closes an unbundled tab whose roster says disabled, exactly as it would a bundled one", () => {
    const { controller, rejected } = mount();
    controller.setTarget(UNBUNDLED_TARGET);
    setMachinePlugins("m-1", []);
    expect(rejected).toEqual([UNBUNDLED_TARGET]);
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

  it("closes a pending tab without ever loading it when the roster arrives disabled", () => {
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(frames()).toHaveLength(0); // Never built one, and did not build one on the way out.
    expect(controller.frame).toBeUndefined();
    expect(rejected).toEqual([TARGET]);
    controller.dispose();
  });

  it("closes a pending tab whose plugin is simply absent from the first roster", () => {
    const { controller, rejected } = mount();
    controller.setTarget(TARGET);
    setMachinePlugins("m-1", []);
    expect(rejected).toEqual([TARGET]);
    controller.dispose();
  });

  it("tears the frame down and asks for the tab to close when an enabled plugin is disabled", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, host, rejected, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);

    setMachinePlugins("m-1", [assetStudio(false)]);
    expect(frames()).toHaveLength(0);
    expect(host.childElementCount).toBe(0);
    expect(controller.frame).toBeUndefined();
    expect(rejected).toEqual([TARGET]);
    controller.dispose();
  });

  it("treats a manifest that dropped this contribution exactly like a disabled plugin", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, rejected, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(1);

    setMachinePlugins("m-1", [assetStudio(true, ["asset-studio.other"])]);
    expect(frames()).toHaveLength(0);
    expect(rejected).toEqual([TARGET]);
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
    const frame = loadFrame(controller.frame!);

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
    const frame = loadFrame(controller.frame!);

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
    const first = loadFrame(controller.frame!);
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
    const second = loadFrame(controller.frame!);
    expect(await call(second, "n-live-again")).toMatchObject({ type: "cadre-plugin-bridge.result" });
    controller.clear();
    expect(controller.frame).toBeUndefined();
    expect(host.childElementCount).toBe(0);
    expect(await call(second, "n-after-clear")).toBeUndefined();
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
        contributions: [{ kind: "editor" as const, id: "asset-studio.editor", title: "Asset Studio", entry: "editor/index.js" }],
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

  it("builds the frame at the same-origin path once resolution settles that way", async () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const { controller, frames } = mount();
    controller.setTarget(TARGET);
    expect(frames()).toHaveLength(0);

    setPluginAssetOriginForTest({ kind: "same-origin" });
    // `whenPluginAssetOriginResolved()`'s waiters are woken through a real `.then()`, which is a
    // microtask even when the promise it is chained off was already resolved -- so the retried
    // `reconcile()` has not run yet the instant `setPluginAssetOriginForTest` returns.
    await Promise.resolve();
    expect(frames()).toHaveLength(1);
    expect(frames()[0]!.getAttribute("src")).toBe(ASSET_STUDIO_BUNDLE_URL);
    controller.dispose();
  });

  it("points the frame at the isolated loopback URL instead of the bundled path", () => {
    setMachinePlugins("m-1", [assetStudio(true)]);
    const isolatedUrl = "http://127.0.0.1:54321/deadbeefdeadbeefdeadbeefdeadbeef/asset-studio.html";
    setPluginAssetOriginForTest({ kind: "isolated", url: isolatedUrl });
    const { controller, frames } = mount();
    controller.setTarget(TARGET);

    expect(frames()).toHaveLength(1);
    // Never the fallback path, and never a value built by joining anything onto it -- exactly the
    // string the host reported, and nothing this module constructed.
    expect(frames()[0]!.getAttribute("src")).toBe(isolatedUrl);
    expect(frames()[0]!.getAttribute("src")).not.toBe(ASSET_STUDIO_BUNDLE_URL);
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
          contributions: [{ kind: "editor" as const, id: "other.editor", title: "Newer", entry: "editor/index.js" }],
        },
        enabled: true,
      },
    ]);
    expect(frames()).toHaveLength(0);
    controller.dispose();
  });
});
