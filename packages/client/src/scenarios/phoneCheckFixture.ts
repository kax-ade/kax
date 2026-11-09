import { registerPhoneCheckBridge } from "../plugins/phoneCheckBridge.js";
import {
  pluginHostRuntime,
  setPluginHostRuntime,
} from "../plugins/hostRuntime.js";
/** Browser-only fixture: real package frame/bridge, simulated Chrome service and send destination. */
export function installPhoneCheckFixture(): void {
  registerPhoneCheckBridge();
  const previous = pluginHostRuntime();
  if (!previous) throw new Error("Scenario plugin runtime is missing");
  const calls: { method: string; params: unknown }[] = [];
  let sent = "";
  let state = "done";
  let id = "scenario-report";
  const report = () => ({
    version: 1,
    id,
    revision: "7".repeat(64),
    evidence: "desktop-chromium-simulation",
    startedAt: 1793940000000,
    durationMs: 60000,
    viewport: { width: 844, height: 390 },
    slowdown: 4,
    seed: 7,
    complete: true,
    chrome: "Scenario Chrome fixture",
    source: { directory: "dist", entry: "index.html" },
    cadence: { fps: 23.4, hitchMs: 1220, level: "poor" },
    workload: { busyShare: 0.84, level: "poor" },
    heap: { peakBytes: 104857600 },
    errors: ["The game reported an unhandled animation error."],
    contextLost: 1,
    crashed: false,
    samples: [],
    limitations: [
      "Desktop Chromium simulation at 4× CPU slowdown, not evidence from a physical phone.",
      "Main-thread busy share is a workload proxy, not temperature or battery use.",
      "Scenario service fixture: this browser test launches no measurement Chrome process.",
    ],
  });
  setPluginHostRuntime({
    ...previous,
    async call(identity, method, params) {
      if (identity.pluginId !== "cadre.phone-check")
        return previous.call(identity, method, params);
      calls.push({ method, params });
      if (method === "status")
        return {
          ok: true,
          value: {
            state,
            report: state === "running" ? null : report(),
            startedAt: Date.now(),
            durationMs: 60000,
          },
        };
      if (method === "report") return { ok: true, value: report() };
      if (method === "start") {
        state = "running";
        id = "next-report";
        return {
          ok: true,
          value: { state, id, startedAt: Date.now(), durationMs: 60000 },
        };
      }
      if (method === "cancel") {
        state = "cancelled";
        return { ok: true, value: { cancelRequested: true } };
      }
      throw new Error("Unknown Phone Check fixture method");
    },
    async sendInput(identity, text, signal) {
      if (identity.pluginId !== "cadre.phone-check")
        return previous.sendInput(identity, text, signal);
      sent = text;
      return true;
    },
  });
  window.__cadrePhoneCheckFixture = {
    calls,
    get sent() {
      return sent;
    },
  };
}
declare global {
  interface Window {
    __cadrePhoneCheckFixture?: {
      calls: readonly { method: string; params: unknown }[];
      readonly sent: string;
    };
  }
}
