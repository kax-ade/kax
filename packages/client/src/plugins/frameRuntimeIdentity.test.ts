import { describe, expect, it, vi } from "vitest";
import { CadreBridge } from "@cadre/plugin-frame-runtime";

/**
 * Drive `connect` with one synthetic init message from `window.parent` (which is `window` itself at
 * the top level under jsdom). Resolves to the bridge when it accepted the identity, `undefined`
 * when it let the message pass.
 */
async function connectWith(identity: Record<string, unknown>): Promise<CadreBridge | undefined> {
  const bridge = new CadreBridge({ label: "test" });
  const port = { postMessage: vi.fn(), start() {}, close() {}, onmessage: undefined };
  const accepted = bridge.connect().then(() => true);
  const passed = new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 30));
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent, ports: [port as unknown as MessagePort],
    data: { type: "cadre-plugin-bridge.init", ...identity },
  }));
  return (await Promise.race([accepted, passed])) ? bridge : undefined;
}

describe("frame runtime identity", () => {
  const base = { pluginId: "p", contributionId: "c", instanceId: "i" };

  it("accepts every level of the chain and exposes it", async () => {
    expect((await connectWith({ ...base }))?.level).toBe("app");
    expect((await connectWith({ ...base, machineId: "m" }))?.level).toBe("machine");
    expect((await connectWith({ ...base, machineId: "m", workspacePath: "/p" }))?.level).toBe("project");
    expect((await connectWith({ ...base, machineId: "m", workspacePath: "/p", sessionId: "s" }))?.level).toBe("session");
    // The form an older host sends for a session frame: no directory beside the session.
    expect((await connectWith({ ...base, machineId: "m", sessionId: "s" }))?.level).toBe("session");
  });

  it("refuses a broken chain and a missing id", async () => {
    expect(await connectWith({ ...base, sessionId: "s" })).toBeUndefined();
    expect(await connectWith({ ...base, workspacePath: "/p" })).toBeUndefined();
    expect(await connectWith({ ...base, machineId: "" })).toBeUndefined();
    expect(await connectWith({ pluginId: "p", contributionId: "c", machineId: "m" })).toBeUndefined();
  });

  it("refuses a connection id that is not a non-empty string", async () => {
    expect(await connectWith({ ...base, machineId: "m", workspacePath: "/p", contextId: 42 })).toBeUndefined();
    expect(await connectWith({ ...base, machineId: "m", workspacePath: "/p", contextId: "" })).toBeUndefined();
    expect((await connectWith({ ...base, machineId: "m", workspacePath: "/p", contextId: "local" }))?.level).toBe("project");
  });
});
