import { describe, expect, it, vi } from "vitest";
import { CadreBridge } from "@cadre/plugin-frame-runtime";

async function connected() {
  const bridge = new CadreBridge({ label: "test" });
  const port = { postMessage: vi.fn(), start() {}, close() {}, onmessage: undefined as undefined | ((event: { data: unknown }) => void) };
  const ready = bridge.connect();
  window.dispatchEvent(new MessageEvent("message", {
    source: window.parent, ports: [port as unknown as MessagePort],
    data: { type: "cadre-plugin-bridge.init", pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", instanceId: "frame", machineId: "machine", sessionId: "session" },
  }));
  await ready;
  return { bridge, port };
}

describe("atomic plugin snapshots", () => {
  it("lets a native save dialog wait longer without extending ordinary calls", async () => {
    vi.useFakeTimers();
    const { bridge, port } = await connected();
    try {
      const ordinary = bridge.call("status").catch(error => error.message);
      let finished = false;
      const saving = bridge.call("help.attachment.save", {}, { timeoutMs: 600_000 }).then(value => { finished = true; return value; }, error => { finished = true; return error; });
      await vi.advanceTimersByTimeAsync(130_001);
      expect(await ordinary).toBe("test call timed out.");
      expect(finished).toBe(false);
      const message = port.postMessage.mock.calls.find(([message]) => message.method === "help.attachment.save")![0];
      port.onmessage!({ data: { nonce: message.nonce, type: "cadre-plugin-bridge.result", result: { saved: true } } });
      await expect(saving).resolves.toEqual({ saved: true });
    } finally { bridge.dispose(); vi.useRealTimers(); }
  });

  it("posts the complete owned slice before awaiting a host reply", async () => {
    const { bridge, port } = await connected();
    try {
      const original = new Uint8Array([99, 1, 2, 3, 88]);
      const saved = bridge.callBinary("editor.save", original.subarray(1, 4), { name: "sprite" });
      expect(port.postMessage).toHaveBeenCalledTimes(1);
      const [message, transfers] = port.postMessage.mock.calls[0]!;
      expect(message.type).toBe("cadre-plugin-bridge.call");
      expect(message.method).toBe("editor.save");
      expect([...new Uint8Array(message.bytes)]).toEqual([1, 2, 3]);
      expect(message.bytes).not.toBe(original.buffer);
      expect(transfers).toEqual([message.bytes]);
      port.onmessage!({ data: { nonce: message.nonce, type: "cadre-plugin-bridge.result", result: { saved: true } } });
      await expect(saved).resolves.toEqual({ saved: true });
    } finally { bridge.dispose(); }
  });

  it("refuses empty or oversized data before posting any frame", async () => {
    const { bridge, port } = await connected();
    try {
      await expect(bridge.callBinary("editor.save", new Uint8Array())).rejects.toThrow();
      await expect(bridge.callBinary("editor.save", new Uint8Array(32 * 1024 * 1024 + 1))).rejects.toThrow();
      expect(port.postMessage).not.toHaveBeenCalled();
    } finally { bridge.dispose(); }
  });

  it("posts a terminal pagehide marker after the snapshot on the same port", async () => {
    const { bridge, port } = await connected();
    const saved = bridge.callBinary("editor.save", new Uint8Array([1, 2]), { name: "sprite" }).catch(() => {});
    window.dispatchEvent(new Event("pagehide"));
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    expect(port.postMessage.mock.calls[0]![0]).toMatchObject({ type: "cadre-plugin-bridge.call", method: "editor.save" });
    expect(port.postMessage.mock.calls[1]![0]).toMatchObject({ type: "cadre-plugin-bridge.call", method: "cadre-plugin-bridge.end", pluginId: "cadre.asset-studio", instanceId: "frame", sessionId: "session" });
    window.dispatchEvent(new Event("pagehide"));
    expect(port.postMessage).toHaveBeenCalledTimes(2);
    bridge.dispose();
    await saved;
  });
});
