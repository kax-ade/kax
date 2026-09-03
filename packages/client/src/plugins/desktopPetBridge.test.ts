/**
 * The host side of the pet's bridge methods that touch the widget box: `pet.move` and `pet.extent`.
 * `pet.state`'s answer is `petMood.test.ts`'s business; what is checked here is that a frame's
 * message ends up as exactly the store write the contract promises, clamped where the store clamps.
 */

import { afterEach, describe, expect, it } from "vitest";
import { PET_EXTENT, PET_MOVE } from "@cadre/desktop-pet-plugin/contract";
import { PluginBridgeSession, resetPluginBridgeMethods, type PluginBridgeCallRequest } from "../workbench/pluginBridge.js";
import {
  WIDGET_HEIGHT,
  WIDGET_MIN_HEIGHT,
  pluginWidgetExtent,
  pluginWidgetPrefs,
  resetPluginWidgetPrefsForTest,
} from "../workbench/pluginWidgets.js";
import { registerDesktopPetBridge } from "./desktopPetBridge.js";

const IDENTITY = {
  pluginId: "desktop-pet",
  contributionId: "desktop-pet.widget",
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

describe("pet.extent", () => {
  it("sizes the widget box to what the frame says it draws, within the stage and the full height", async () => {
    const session = petSession();
    expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(WIDGET_HEIGHT);

    // No bubble: the stage alone. The transcript above the sprite is clickable again.
    await session.handle(request(PET_EXTENT, { height: 160 }));
    expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(WIDGET_MIN_HEIGHT);

    // A bubble is up: taller, rounded up to whole pixels.
    await session.handle(request(PET_EXTENT, { height: 201.4 }));
    expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(202);
  });

  it("does not let the frame size the box past its room, or below the sprite, or to nonsense", async () => {
    const session = petSession();
    await session.handle(request(PET_EXTENT, { height: 10_000 }));
    expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(WIDGET_HEIGHT);
    await session.handle(request(PET_EXTENT, { height: 12 }));
    expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(WIDGET_MIN_HEIGHT);
    for (const params of [{ height: Number.NaN }, { height: "200" }, {}, null]) {
      await session.handle(request(PET_EXTENT, params));
      expect(pluginWidgetExtent("desktop-pet", "desktop-pet.widget")).toBe(WIDGET_HEIGHT);
    }
  });
});

describe("pet.move", () => {
  it("moves the widget by the step the frame asked for, against the live viewport", async () => {
    const session = petSession();
    await session.handle(request(PET_MOVE, { dx: -30, dy: 10 }));
    expect(pluginWidgetPrefs("desktop-pet", "desktop-pet.widget")).toMatchObject({ dx: -30, dy: 10 });
  });
});
