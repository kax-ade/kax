import { act, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { AppProvider } from "../react/context.js";
import { claudeSession, seedSession } from "../scenarios/seed.js";
import { PluginWidgetLayer } from "./PluginWidgetLayer.js";
import { resetPluginRegistry, setMachinePlugins } from "../workbench/pluginRegistry.js";
import { BUNDLED_PLUGINS_PRESENT } from "../test-support/bundledPlugins.js";

const targets = vi.hoisted(() => [] as { pluginId: string; machineId?: string; sessionId?: string }[]);
vi.mock("../workbench/pluginPane.js", () => ({
  PluginFrameController: class {
    attachTo(): void {}
    setTarget(target: (typeof targets)[number]): void { targets.push(target); }
    dispose(): void {}
  },
}));

afterEach(() => { targets.length = 0; resetPluginRegistry(); });

it.skipIf(!BUNDLED_PLUGINS_PRESENT)("mounts an app-level widget once and keeps its host through a chat switch", () => {
  const store = createSessionStore();
  store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
  store.getState().setPluginInstalled("cadre.desktop-pet", true);
  seedSession(store, claudeSession("s1", "/game", { machineId: "m1" }), { active: true });
  seedSession(store, claudeSession("s2", "/game", { machineId: "m1" }));
  const controller = {} as unknown as Controller;
  const { container } = render(<AppProvider value={{ store, controller }}><PluginWidgetLayer /></AppProvider>);

  const host = container.querySelector("[data-cadre-plugin-widget]");
  expect(host).not.toBeNull();
  // Bound to no session and no machine: the installed set alone put it here.
  expect(targets.at(-1)).toMatchObject({ pluginId: "cadre.desktop-pet" });
  expect(targets.at(-1)!.machineId).toBeUndefined();
  expect(targets.at(-1)!.sessionId).toBeUndefined();

  const before = targets.length;
  act(() => { store.getState().setActiveSession("s2"); });
  // The same DOM node, and no new target: the frame followed the chat without reloading.
  expect(container.querySelector("[data-cadre-plugin-widget]")).toBe(host);
  expect(targets.length).toBe(before);
});

/*
  A draft or the home page has no active session, and a widget whose document had no machine to
  be read from stayed an empty full-height box over the composer's "start chat" button. Any machine
  whose roster has the package is somewhere to read it from; the active session's machine still
  wins when it has the package too.
*/
it.skipIf(!BUNDLED_PLUGINS_PRESENT)("reads a widget's document from a machine that has its package when no chat names one", () => {
  const pet = { manifest: { id: "cadre.desktop-pet" }, enabled: true } as never;
  const store = createSessionStore();
  store.getState().setPluginInstalled("cadre.desktop-pet", true);
  render(<AppProvider value={{ store, controller: {} as Controller }}><PluginWidgetLayer /></AppProvider>);
  expect((targets.at(-1) as { rosterMachineId?: string }).rosterMachineId).toBeUndefined();

  act(() => setMachinePlugins("m1", [pet]));
  expect((targets.at(-1) as { rosterMachineId?: string }).rosterMachineId).toBe("m1");

  // A chat on a machine without the package does not take the document away from one that has it.
  act(() => { seedSession(store, claudeSession("s2", "/game", { machineId: "m2" }), { active: true }); });
  expect((targets.at(-1) as { rosterMachineId?: string }).rosterMachineId).toBe("m1");

  act(() => setMachinePlugins("m2", [pet]));
  expect((targets.at(-1) as { rosterMachineId?: string }).rosterMachineId).toBe("m2");
});

it.skipIf(!BUNDLED_PLUGINS_PRESENT)("hides a disabled app widget without uninstalling it and restores it on Enable", () => {
  const store = createSessionStore();
  store.getState().setPluginInstalled("cadre.desktop-pet", true);
  const { container } = render(<AppProvider value={{ store, controller: {} as Controller }}><PluginWidgetLayer /></AppProvider>);
  expect(container.querySelector("[data-cadre-plugin-widget]")).not.toBeNull();
  act(() => store.getState().setAppPluginEnabled("cadre.desktop-pet", false));
  expect(store.getState().installedPlugins).toContain("cadre.desktop-pet");
  expect(container.querySelector("[data-cadre-plugin-widget]")).toBeNull();
  act(() => store.getState().setAppPluginEnabled("cadre.desktop-pet", true));
  expect(container.querySelector("[data-cadre-plugin-widget]")).not.toBeNull();
});
