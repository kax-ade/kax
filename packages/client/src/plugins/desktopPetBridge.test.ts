/**
 * The host side of the pet's bridge methods: activity in `pet.state`, plus the widget writes from
 * `pet.move` and `pet.extent`. `petMood.test.ts` owns the session mood mapping; this checks the
 * bridge contract and the clamping at the widget boundary.
 */

import { afterEach, describe, expect, it } from "vitest";
import { PET_EXTENT, PET_MOVE, PET_STATE, type PetState } from "@cadre/desktop-pet-plugin/contract";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest } from "../workbench/pluginBridge.js";
import {
  WIDGET_HEIGHT,
  WIDGET_MIN_HEIGHT,
  pluginWidgetExtent,
  pluginWidgetPrefs,
  resetPluginWidgetPrefsForTest,
} from "../workbench/pluginWidgets.js";
import { petStateFor, registerDesktopPetBridge } from "./desktopPetBridge.js";

const IDENTITY = {
  pluginId: "cadre.desktop-pet",
  contributionId: "cadre.desktop-pet.widget",
  instanceId: "instance-1",
  machineId: "m-1",
  sessionId: "s-1",
};

let nonce = 0;
function request(method: string, params?: unknown): PluginBridgeCallRequest {
  return { type: "cadre-plugin-bridge.call", nonce: `n-${++nonce}`, ts: Date.now(), ...IDENTITY, method, ...(params === undefined ? {} : { params }) };
}

function petSession(): PluginBridgeSession {
  registerDesktopPetBridge({ getState: () => ({ sessions: new Map(), machines: new Map(), transcripts: new Map() }) });
  return new PluginBridgeSession(IDENTITY, () => true);
}

afterEach(() => {
  resetPluginBridgeMethods();
  resetPluginWidgetPrefsForTest();
});

describe("pet.state for an app-level widget", () => {
  it("follows the active chat when the frame is bound to no session", async () => {
    const live = { sessionId: "s-2", machineId: "m-2", vendor: "claude", cwd: "/g", name: "s-2", status: "running", startedAt: "", lastSeq: 0, state: "alive", tracked: true } as const;
    let activeSessionId: string | undefined = "s-2";
    registerDesktopPetBridge({ getState: () => ({
      activeSessionId,
      sessions: new Map([["s-2", live]]),
      machines: new Map([["m-2", { online: true }]]),
      transcripts: new Map(),
    }) });
    const { sessionId: _s, machineId: _m, ...unbound } = IDENTITY;
    const session = new PluginBridgeSession(unbound, () => true);
    const ask = async () => (await session.handle({ ...request(PET_STATE), ...unbound, machineId: undefined, sessionId: undefined } as PluginBridgeCallRequest)) as { result?: PetState };
    expect((await ask()).result?.mood).toBe("idle");
    // Nothing active: the pet has no chat to watch.
    activeSessionId = undefined;
    expect((await ask()).result?.mood).toBe("sleeping");
  });

  it.each(["idle", "typing", "viewing"] as const)("passes the user's %s activity through the pet protocol", (userActivity) => {
    const live = { sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/g", name: "s-1", status: "running", startedAt: "", lastSeq: 0, state: "alive", tracked: true } as const;
    const state = {
      sessions: new Map([[live.sessionId, live]]),
      machines: new Map([[live.machineId, { online: true }]]),
      transcripts: new Map(),
    };
    expect(petStateFor({ ...state, userActivity }, live.machineId, live.sessionId, false).activity).toBe(userActivity);
  });
});

describe("pet.extent", () => {
  it("sizes the widget box to what the frame says it draws, within the stage and the full height", async () => {
    const session = petSession();
    expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(WIDGET_HEIGHT);

    // No bubble: the stage alone. The transcript above the sprite is clickable again.
    await session.handle(request(PET_EXTENT, { height: 160 }));
    expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(WIDGET_MIN_HEIGHT);

    // A bubble is up: taller, rounded up to whole pixels.
    await session.handle(request(PET_EXTENT, { height: 201.4 }));
    expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(202);
  });

  it("does not let the frame size the box past its room, or below the sprite, or to nonsense", async () => {
    const session = petSession();
    await session.handle(request(PET_EXTENT, { height: 10_000 }));
    expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(WIDGET_HEIGHT);
    await session.handle(request(PET_EXTENT, { height: 12 }));
    expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(WIDGET_MIN_HEIGHT);
    for (const params of [{ height: Number.NaN }, { height: "200" }, {}, null]) {
      await session.handle(request(PET_EXTENT, params));
      expect(pluginWidgetExtent("cadre.desktop-pet", "cadre.desktop-pet.widget")).toBe(WIDGET_HEIGHT);
    }
  });
});

describe("pet.move", () => {
  it("moves the widget by the step the frame asked for, against the live viewport", async () => {
    const session = petSession();
    await session.handle(request(PET_MOVE, { dx: -30, dy: 10 }));
    expect(pluginWidgetPrefs("cadre.desktop-pet", "cadre.desktop-pet.widget")).toMatchObject({ dx: -30, dy: 10 });
  });
});
