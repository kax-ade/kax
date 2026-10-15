/**
 * The two #1103 members of the `cadre-plugin-bridge.open` family: a web address (`openExternal`) and
 * the plugin's own panel view (`open` with a `contributionId`, spec §3.1).
 *
 * `openExternal` has four properties, and each case below fails without the change that provides it:
 *
 * - a non-http(s) scheme is refused, and refused *before* anybody is asked;
 * - nothing opens without the host's own confirmation — no surface, a "no", a cancelled question;
 * - the confirmation shows the exact address that is then opened (the parser's `href`, one value);
 * - a "yes" reaches `platform.openExternal` with that address and nothing else.
 */

import { describe, expect, it, vi } from "vitest";
import {
  PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD,
  PLUGIN_BRIDGE_OPEN_METHOD,
  PLUGIN_EXTERNAL_URL_MAX,
  PLUGIN_OPEN_REFUSED,
  PLUGIN_VIEW_INPUT_MAX,
  isPluginBridgeOpenMethod,
  pluginBridgeOpenRegistration,
  pluginExternalUrl,
  type PluginOpenDeps,
} from "./pluginBridgeOpen.js";
import {
  PLUGIN_BRIDGE_CONFIRM_DENIED,
  PLUGIN_BRIDGE_GENERIC_FAILURE,
  PluginBridgeRefusal,
  PluginBridgeSession,
  type PluginBridgeCallContext,
  type PluginBridgeCallRequest,
  type PluginBridgeIdentity,
  type PluginConfirmRequest,
  type PluginConfirmSurface,
} from "../workbench/pluginBridge.js";

const CONTEXT = {} as PluginBridgeCallContext;

function identity(over: Partial<PluginBridgeIdentity> = {}): PluginBridgeIdentity {
  return { pluginId: "cadre.example", contributionId: "cadre.example.section", instanceId: "instance-1", machineId: "m-1", sessionId: "s-1", ...over };
}

function request(over: Partial<PluginBridgeCallRequest> = {}): PluginBridgeCallRequest {
  return {
    type: "cadre-plugin-bridge.call", nonce: "n-1", ts: Date.now(),
    pluginId: "cadre.example", contributionId: "cadre.example.section", instanceId: "instance-1", machineId: "m-1", sessionId: "s-1",
    method: PLUGIN_BRIDGE_OPEN_METHOD, params: {},
    ...over,
  };
}

function deps(over: Partial<PluginOpenDeps> = {}): PluginOpenDeps {
  return { openReviewDiff: vi.fn(async () => {}), ...over };
}

function registration(params: unknown, openers: PluginOpenDeps, method = PLUGIN_BRIDGE_OPEN_METHOD) {
  const found = pluginBridgeOpenRegistration(request({ method, params }), openers);
  if (found === undefined) throw new Error("the family did not answer its own method");
  return found;
}

describe("pluginExternalUrl", () => {
  it("accepts an absolute http or https address and returns the parser's own serialisation", () => {
    expect(pluginExternalUrl("https://github.com/o/r/pull/1")).toBe("https://github.com/o/r/pull/1");
    expect(pluginExternalUrl("http://example.com")).toBe("http://example.com/");
    expect(pluginExternalUrl("HTTPS://EXAMPLE.com/a?b=c#d")).toBe("https://example.com/a?b=c#d");
  });

  it("refuses every other scheme", () => {
    for (const url of [
      "javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,<script>1</script>", "file:///etc/passwd",
      "ftp://example.com/", "vbscript:msgbox", "about:blank", "blob:https://example.com/x", "mailto:a@example.com",
      "cadre://open", "tauri://localhost", "ws://example.com/", "chrome://settings",
    ]) {
      expect(pluginExternalUrl(url), url).toBeUndefined();
    }
  });

  it("refuses a relative, host-less or malformed address", () => {
    for (const url of ["/pulls/7", "//example.com/a", "example.com", "https://", "http:///", ""]) {
      expect(pluginExternalUrl(url), url).toBeUndefined();
    }
  });

  it("refuses a user name or password, the classic way to dress one host as another", () => {
    expect(pluginExternalUrl("https://github.com@evil.example/")).toBeUndefined();
    expect(pluginExternalUrl("https://user:pass@example.com/")).toBeUndefined();
    expect(pluginExternalUrl("https://:pass@example.com/")).toBeUndefined();
  });

  it("refuses whitespace and control characters the parser would otherwise quietly strip", () => {
    for (const url of [" https://example.com", "https://example.com ", "java\nscript:alert(1)", "https://exa\tmple.com/", "https://example.com/\u0000", "https://example.com/\u0085"]) {
      expect(pluginExternalUrl(url), JSON.stringify(url)).toBeUndefined();
    }
  });

  it("serialises to ASCII, so a look-alike host or a bidi override cannot reach the dialog as such", () => {
    // A Cyrillic "а" in the host becomes punycode; a right-to-left override in the path is encoded.
    const host = pluginExternalUrl("https://exаmple.com/");
    expect(host).toMatch(/^https:\/\/xn--/);
    const path = pluginExternalUrl("https://example.com/‮gnp.exe");
    expect(path).toBe("https://example.com/%E2%80%AEgnp.exe");
    for (const url of [host!, path!]) expect(/^[\x21-\x7e]+$/.test(url)).toBe(true);
  });

  it("refuses a host longer than DNS allows, which could only bury the readable part", () => {
    expect(pluginExternalUrl(`https://${"a".repeat(63)}.example.com/`)).toBeDefined();
    expect(pluginExternalUrl(`https://${"a".repeat(64)}.example.com/`)).toBeUndefined();
    expect(pluginExternalUrl(`https://${Array.from({ length: 64 }, () => "abc").join(".")}.example/`)).toBeUndefined();
  });

  it("refuses a non-string and an over-long address", () => {
    for (const value of [undefined, null, 7, {}, ["https://example.com"]]) expect(pluginExternalUrl(value)).toBeUndefined();
    expect(pluginExternalUrl(`https://example.com/${"a".repeat(PLUGIN_EXTERNAL_URL_MAX)}`)).toBeUndefined();
  });
});

describe("cadre-plugin-bridge.openExternal at dispatch", () => {
  const URL_SENT = "https://Example.com/pulls/7?tab=files";
  const URL_OPENED = "https://example.com/pulls/7?tab=files";

  function externalRequest(params: unknown, nonce = "n-ext"): PluginBridgeCallRequest {
    return request({ method: PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD, params, nonce });
  }

  function session(confirm: PluginConfirmSurface | undefined) {
    const openExternal = vi.fn(async (_url: string) => {});
    const openers = deps({ openExternal });
    const bridge = new PluginBridgeSession(identity(), () => true, undefined, confirm, undefined, (call) => pluginBridgeOpenRegistration(call, openers));
    return { bridge, openExternal };
  }

  it("belongs to the family, as a gesture: asked every time, never a read and never a plain confirm", () => {
    expect(isPluginBridgeOpenMethod(PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD)).toBe(true);
    expect(registration({ url: URL_SENT }, deps(), PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD).effect).toBe("gesture");
  });

  it("refuses a non-http(s) scheme without raising a confirmation, and opens nothing", async () => {
    const confirm = vi.fn(() => true);
    const { bridge, openExternal } = session(confirm);
    let n = 0;
    for (const url of ["javascript:alert(1)", "file:///etc/passwd", "data:text/html,x", "ftp://example.com/x", "ws://example.com/", "https://a@b.example/", 42]) {
      const answer = await bridge.handle(externalRequest({ url }, `n-${n++}`));
      expect(answer, String(url)).toMatchObject({ type: "cadre-plugin-bridge.error", message: PLUGIN_OPEN_REFUSED.url });
    }
    expect(await bridge.handle(externalRequest(undefined, "n-none"))).toMatchObject({ message: PLUGIN_OPEN_REFUSED.url });
    expect(confirm).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("opens nothing when the host has no surface to ask on", async () => {
    const { bridge, openExternal } = session(undefined);
    expect(await bridge.handle(externalRequest({ url: URL_SENT }))).toMatchObject({ message: PLUGIN_BRIDGE_CONFIRM_DENIED });
    expect(openExternal).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("opens nothing when the person says no", async () => {
    const { bridge, openExternal } = session(() => false);
    expect(await bridge.handle(externalRequest({ url: URL_SENT }))).toMatchObject({ message: PLUGIN_BRIDGE_CONFIRM_DENIED });
    expect(openExternal).not.toHaveBeenCalled();
    bridge.dispose();
  });

  it("opens nothing when the frame goes away while the question is open", async () => {
    let resolveAnswer!: (granted: boolean) => void;
    const { bridge, openExternal } = session(() => new Promise<boolean>((resolve) => { resolveAnswer = resolve; }));
    const answer = bridge.handle(externalRequest({ url: URL_SENT }));
    await Promise.resolve();
    bridge.dispose();
    resolveAnswer(true);
    await answer;
    expect(openExternal).not.toHaveBeenCalled();
  });

  it("shows the exact address it then opens, and a yes reaches openExternal with it", async () => {
    const asked: PluginConfirmRequest[] = [];
    const { bridge, openExternal } = session((question) => { asked.push(question); return true; });
    const answer = await bridge.handle(externalRequest({ url: URL_SENT }));
    expect(answer?.type).toBe("cadre-plugin-bridge.result");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ method: PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD, effect: "gesture", pluginId: "cadre.example", params: { url: URL_OPENED } });
    // Shown the normalised address, not the frame's string, and that very address is the one
    // opened -- so what a person read and what the browser got cannot differ.
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith((asked[0]!.params as { url: string }).url);
    bridge.dispose();
  });

  it("carries only the address into the question and the browser hop", async () => {
    const asked: PluginConfirmRequest[] = [];
    const { bridge, openExternal } = session((question) => { asked.push(question); return true; });
    await bridge.handle(externalRequest({ url: URL_SENT, target: "_self", features: "opener", label: "GitHub" }));
    expect(asked[0]!.params).toEqual({ url: URL_OPENED });
    expect(openExternal).toHaveBeenCalledWith(URL_OPENED);
    bridge.dispose();
  });

  it("refuses rather than resolving when the build wired no browser hop", async () => {
    const found = registration({ url: URL_SENT }, { openReviewDiff: vi.fn() }, PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD);
    await expect(found.handler({ url: URL_OPENED }, identity(), CONTEXT)).rejects.toThrow(/not wired/);
  });

  it("re-checks the address in the handler, for a caller that skipped the dispatch", async () => {
    const openExternal = vi.fn(async () => {});
    const found = registration({ url: URL_SENT }, deps({ openExternal }), PLUGIN_BRIDGE_OPEN_EXTERNAL_METHOD);
    await expect(found.handler({ url: "javascript:alert(1)" }, identity(), CONTEXT)).rejects.toBeInstanceOf(PluginBridgeRefusal);
    expect(openExternal).not.toHaveBeenCalled();
  });
});

/*
  **`open` with a `contributionId`: the plugin's own panel view, as spec §3.1 specifies.** The
  roster-side rules (own plugin, `panelView` kind, scope) are `openPanelViewForFrame`'s and are
  tested in `openPlugin.test.ts`; what this layer owns is the request's shape, and that the identity
  -- not the params -- is what the opener is handed.
*/
describe("cadre-plugin-bridge.open with a panel view", () => {
  it("hands the opener the bridge's identity, the id and the input -- nothing the frame said about where", async () => {
    const openPanelView = vi.fn(async () => {});
    const found = registration({}, deps({ openPanelView }));
    await found.handler({ contributionId: "cadre.example.view", input: "commit:abc", title: "Settings", pluginId: "cadre.other", machineId: "m-9" }, identity(), CONTEXT);
    expect(openPanelView).toHaveBeenCalledWith(identity(), "cadre.example.view", "commit:abc");
  });

  it("needs no session, unlike the diff open", async () => {
    const openPanelView = vi.fn(async () => {});
    const found = registration({}, deps({ openPanelView }));
    await found.handler({ contributionId: "cadre.example.view" }, identity({ sessionId: undefined }), CONTEXT);
    expect(openPanelView).toHaveBeenCalledWith(identity({ sessionId: undefined }), "cadre.example.view", undefined);
  });

  it("refuses a request naming both a diff target and a view", async () => {
    const openPanelView = vi.fn(async () => {});
    const openers = deps({ openPanelView });
    const found = registration({}, openers);
    await expect(found.handler({ contributionId: "cadre.example.view", target: "commit:abc" }, identity(), CONTEXT)).rejects.toThrow(PLUGIN_OPEN_REFUSED.ambiguous);
    expect(openPanelView).not.toHaveBeenCalled();
    expect(openers.openReviewDiff).not.toHaveBeenCalled();
  });

  it("refuses a missing id, and an input that is not a bounded string", async () => {
    const openPanelView = vi.fn(async () => {});
    const found = registration({}, deps({ openPanelView }));
    for (const contributionId of ["", 7, null]) {
      await expect(found.handler({ contributionId }, identity(), CONTEXT)).rejects.toThrow(PLUGIN_OPEN_REFUSED.contribution);
    }
    for (const input of [7, {}, "x".repeat(PLUGIN_VIEW_INPUT_MAX + 1)]) {
      await expect(found.handler({ contributionId: "cadre.example.view", input }, identity(), CONTEXT)).rejects.toThrow(PLUGIN_OPEN_REFUSED.input);
    }
    expect(openPanelView).not.toHaveBeenCalled();
  });

  it("is a read, as the spec reasons: opening one's own tab is not typing, writing or sending", () => {
    expect(registration({ contributionId: "cadre.example.view" }, deps()).effect).toBe("read");
  });

  it("crosses a host refusal to the frame in the host's words, and nothing else a handler throws", async () => {
    const openers = deps({ openPanelView: vi.fn(async () => { throw new PluginBridgeRefusal(PLUGIN_OPEN_REFUSED.notOwnView); }) });
    const bridge = new PluginBridgeSession(identity(), () => true, undefined, undefined, undefined, (call) => pluginBridgeOpenRegistration(call, openers));
    expect(await bridge.handle(request({ params: { contributionId: "cadre.other.view" } }))).toMatchObject({ message: PLUGIN_OPEN_REFUSED.notOwnView });
    openers.openPanelView = vi.fn(async () => { throw new Error("/Users/someone/secret path"); });
    expect(await bridge.handle(request({ nonce: "n-2", params: { contributionId: "cadre.other.view" } }))).toMatchObject({ message: PLUGIN_BRIDGE_GENERIC_FAILURE });
    bridge.dispose();
  });
});
