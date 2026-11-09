/**
 * A message carries the reply language pinned in Settings, on every message (#1383).
 */

import { describe, it, expect } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";
import { createSessionStore } from "./store.js";
import { createController } from "./controller.js";
import type { Engine } from "../engine/engine.js";
import { isReplyLanguageSetting, replyLanguageForMessage } from "./replyLanguage.js";

function fakeEngine(): Engine & { sent: ClientCommandMsg[] } {
  const sent: ClientCommandMsg[] = [];
  return {
    sent,
    async connect() {},
    async connectWith(_transport: SessionTransport) {},
    async disconnect() {},
    send: (c) => { sent.push(c); return true; },
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => true,
    onEvent: (_h: (e: DaemonEventMsg) => void) => () => {},
    status: () => "connected",
    transportInfo: () => undefined,
  };
}

function harness() {
  const store = createSessionStore();
  store.getState().setUserId("tester");
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive", model: "opus",
    },
  });
  const engine = fakeEngine();
  const controller = createController(store, engine);
  const inputs = () => engine.sent.filter((c) => c.type === "session.input");
  return { store, controller, inputs };
}

describe("reply language on a message", () => {
  it("is absent while the setting is off, which is the default", () => {
    const { store, controller, inputs } = harness();
    expect(store.getState().replyLanguage).toBe("off");
    controller.sendInput("s-1", "hello");
    expect(inputs().at(-1)).not.toHaveProperty("replyLanguage");
  });

  it("rides every message once pinned, not only the first", () => {
    const { store, controller, inputs } = harness();
    store.getState().setReplyLanguage("zh-CN");
    controller.sendInput("s-1", "继续");
    controller.sendInput("s-1", "再来");
    expect(inputs().map((c) => (c as { replyLanguage?: string }).replyLanguage)).toEqual([
      "Simplified Chinese (简体中文)",
      "Simplified Chinese (简体中文)",
    ]);
  });

  it("follows the app's language when set to match it", () => {
    const { store, controller, inputs } = harness();
    store.getState().setLocale("zh-CN");
    store.getState().setReplyLanguage("app");
    controller.sendInput("s-1", "hi");
    expect(inputs().at(-1)).toMatchObject({ replyLanguage: "Simplified Chinese (简体中文)" });
  });
});

describe("replyLanguageForMessage", () => {
  it("resolves the app's System language through the host's tags", () => {
    expect(replyLanguageForMessage("app", "system", ["zh-Hans-CN"])).toBe("Simplified Chinese (简体中文)");
    expect(replyLanguageForMessage("app", "system", ["fr-FR"])).toBe("English");
    expect(replyLanguageForMessage("off", "zh-CN", [])).toBeUndefined();
  });

  it("refuses a stored value this build does not offer", () => {
    expect(isReplyLanguageSetting("klingon")).toBe(false);
    expect(isReplyLanguageSetting("ja")).toBe(true);
  });
});
