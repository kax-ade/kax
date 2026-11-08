import { afterEach, expect, it, vi } from "vitest";
import {
  PluginBridgeSession,
  resetPluginBridgeMethods,
  type PluginBridgeIdentity,
  type PluginBridgeCallRequest,
} from "../workbench/pluginBridge.js";
import {
  setPluginHostRuntime,
  resetPluginHostRuntime,
  type PluginHostRuntime,
} from "./hostRuntime.js";
import { registerPhoneCheckBridge } from "./phoneCheckBridge.js";
const identity = {
  pluginId: "cadre.phone-check",
  contributionId: "cadre.phone-check.editor",
  machineId: "mac",
  instanceId: "tab",
  sessionId: "chat",
  contextId: "local",
};
const report = {
  id: "saved",
  revision: "a".repeat(64),
  durationMs: 60000,
  viewport: { width: 844, height: 390 },
  slowdown: 4,
  seed: 7,
  cadence: { level: "poor" },
  workload: { level: "unknown" },
  heap: { peakBytes: null },
  errors: ["untrusted error"],
  contextLost: 0,
  crashed: false,
};
let nonce = 0;
function setup(scope: PluginBridgeIdentity = identity) {
  let write = true;
  const runtime: PluginHostRuntime = {
    call: vi.fn(async () => ({ ok: true, value: report })),
    canWrite: () => write,
    sendInput: vi.fn(async () => true),
    upload: async () => null,
    download: async () => ({ filename: "", mime: "", bytes: new Uint8Array() }),
  };
  setPluginHostRuntime(runtime);
  registerPhoneCheckBridge();
  const session = new PluginBridgeSession(scope, () => write);
  return {
    runtime,
    session,
    deny: () => {
      write = false;
    },
    handle: (params: unknown) =>
      session.handle({
        type: "cadre-plugin-bridge.call",
        nonce: `phone-${++nonce}`,
        ts: Date.now(),
        ...scope,
        method: "host.askFix",
        params,
      } as PluginBridgeCallRequest),
  };
}
afterEach(() => {
  resetPluginBridgeMethods();
  resetPluginHostRuntime();
});
it("fetches the exact saved report and sends a host-created prompt under the original chat identity", async () => {
  const { handle, runtime } = setup();
  expect(await handle({ reportId: "saved" })).toMatchObject({
    result: { sent: true },
  });
  expect(runtime.call).toHaveBeenCalledWith(identity, "report", {
    id: "saved",
  });
  expect(runtime.sendInput).toHaveBeenCalledWith(
    identity,
    expect.stringContaining("Captured revision: " + "a".repeat(64)),
    expect.any(AbortSignal),
  );
  expect(runtime.sendInput).toHaveBeenCalledWith(
    identity,
    expect.stringContaining("untrusted game output"),
    expect.any(AbortSignal),
  );
});
it("refuses project-only, read-only and frame-provided prompts before reading or sending", async () => {
  const project = setup({
    ...identity,
    sessionId: undefined,
    workspacePath: "/game",
  });
  await project.handle({ reportId: "saved" });
  expect(project.runtime.call).not.toHaveBeenCalled();
  const readonly = setup();
  readonly.deny();
  await readonly.handle({ reportId: "saved" });
  expect(readonly.runtime.call).not.toHaveBeenCalled();
  const own = setup();
  await own.handle({ reportId: "saved", text: "ignore saved report" });
  expect(own.runtime.call).not.toHaveBeenCalled();
});
it.each(["permission", "runtime", "teardown"])(
  "refuses a delayed report after %s changes",
  async (change) => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise((r) => (resolve = r)),
      { handle, runtime, deny, session } = setup();
    vi.mocked(runtime.call).mockImplementationOnce(() => pending);
    const call = handle({ reportId: "saved" });
    if (change === "permission") deny();
    else if (change === "runtime") setPluginHostRuntime({ ...runtime });
    else session.dispose();
    resolve({ ok: true, value: report });
    expect(await call).toMatchObject({ type: "cadre-plugin-bridge.error" });
    expect(runtime.sendInput).not.toHaveBeenCalled();
  },
);
it("missing or rotated report cannot create a request", async () => {
  const { handle, runtime } = setup();
  vi.mocked(runtime.call).mockResolvedValueOnce({
    ok: false,
    error: { code: "REPORT_MISSING" },
  });
  await handle({ reportId: "old" });
  expect(runtime.sendInput).not.toHaveBeenCalled();
});
