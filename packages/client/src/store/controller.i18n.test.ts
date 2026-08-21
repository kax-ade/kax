/**
 * The controller's own user-visible strings, in a language that is not English.
 *
 * `store/controller.ts` writes the `what` half of every {@link SendFailureNotice} - "Your message
 * was not sent", "The daemon refused that" - and for a long time wrote it as a bare English
 * literal, so a reader who had chosen Chinese got a Chinese app with an English error card on it.
 *
 * The English assertions elsewhere cannot catch that: the English catalog says exactly what the
 * literals said, so `t("spawn.sendFailure.message")` and `"Your message was not sent"` are
 * indistinguishable from inside an English run. Only switching the locale separates a key that is
 * resolved from a string that is baked in.
 *
 * `describe.serial` in spirit: `changeLocale` mutates the i18next singleton, which is process-wide.
 * Vitest isolates by *file*, so keeping this in a file of its own is what stops it colouring
 * another suite's assertions, and the `afterAll` puts English back for anything sharing the worker.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
import { changeLocale } from "../i18n/index.js";
import { createController } from "./controller.js";
import { createSessionStore } from "./store.js";

/** A transport that accepts nothing, which is the state every failure below is recorded from. */
function deadEngine(): Engine {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  return {
    async connect() {},
    async connectWith() {},
    async disconnect() {},
    send: (_command: ClientCommandMsg) => false,
    sendBinary: () => false,
    onBinary: () => () => {},
    canReceiveBinary: () => false,
    onEvent: (handler: (event: DaemonEventMsg) => void) => {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    status: () => "connected" as const,
    transportInfo: () => undefined,
  };
}

async function dead() {
  const store = createSessionStore();
  const controller = createController(store, deadEngine(), { reconnect: { enabled: false } });
  await controller.connect();
  return { store, controller };
}

describe("controller send-failure strings follow the locale", () => {
  beforeAll(async () => {
    await changeLocale("zh-CN");
  });
  afterAll(async () => {
    await changeLocale("en");
  });

  it("names a message, a rename and a terminal switch in the reader's language", async () => {
    const { store, controller } = await dead();

    controller.sendInput("s-1", "deploy the thing");
    controller.renameSession("s-2", "the deploy conversation");
    controller.enterPtyMode("s-3");

    expect(store.getState().sendFailures.get("s-1")?.what).toBe("您的消息未发送");
    // The draft is the user's own text and is handed back untouched, never translated.
    expect(store.getState().sendFailures.get("s-1")?.draft).toBe("deploy the thing");
    expect(store.getState().sendFailures.get("s-2")?.what).toBe("您的重命名未发送");
    expect(store.getState().sendFailures.get("s-3")?.what).toBe("您切换到终端的操作未发送");
  });

  it("translates both directions of Done, and every button that reports", async () => {
    const { store, controller } = await dead();

    controller.setSessionDone("s-1", true);
    controller.setSessionDone("s-2", false);
    controller.interrupt("s-3");
    controller.takeover("s-4");
    controller.acquireTurn("s-5");
    controller.releaseTurn("s-6");
    controller.sendPtyInput("s-7", "aGk=");

    const what = (id: string) => store.getState().sendFailures.get(id)?.what;
    expect(what("s-1")).toBe("您的“标记为完成”未发送");
    expect(what("s-2")).toBe("您的“取消完成”未发送");
    expect(what("s-3")).toBe("您的停止请求未发送");
    expect(what("s-4")).toBe("您的接管请求未发送");
    expect(what("s-5")).toBe("您索取键盘的请求未发送");
    expect(what("s-6")).toBe("您释放键盘的操作未发送");
    expect(what("s-7")).toBe("您的按键未发送");
  });

  /**
   * The two that carry a value. Neither value is translatable - `decision` is the wire enum the
   * daemon will echo back and `userId` is an id - so the sentence moves and the value does not.
   */
  it("interpolates a decision and a role change into the translated sentence", async () => {
    const { store, controller } = await dead();

    controller.decide("s-1", "r-1", "allow");
    controller.grantRole("s-2", "u-9", "observer");

    expect(store.getState().sendFailures.get("s-1")?.what).toBe("您的“allow”决定未发送");
    expect(store.getState().sendFailures.get("s-2")?.what).toBe("您对 u-9 的角色变更未发送");
  });

  /**
   * The refusal path, which is a different call site: it is written from an inbound
   * `session.error` rather than from a failed `send`, and was the tenth English literal.
   */
  it("names a daemon refusal on a terminal session in the reader's language", async () => {
    const store = createSessionStore();
    const handlers = new Set<(event: DaemonEventMsg) => void>();
    const engine: Engine = { ...deadEngine(), send: () => true, onEvent: (h) => {
      handlers.add(h);
      return () => handlers.delete(h);
    } };
    const controller = createController(store, engine, { reconnect: { enabled: false } });
    await controller.connect();
    // A terminal subscription is what makes the controller claim an uncorrelated refusal.
    controller.ptyAttach("s-1", () => {});

    for (const handler of [...handlers]) {
      handler({
        type: "session.event",
        sessionId: "s-1",
        seq: 1,
        ts: "2026-08-10T10:00:00Z",
        event: { kind: "error", data: { message: "Dana holds the turn" } },
      });
    }

    expect(store.getState().sendFailures.get("s-1")?.what).toBe("守护进程拒绝了该操作");
    expect(store.getState().sendFailures.get("s-1")?.reason).toBe("Dana holds the turn");
  });
});
