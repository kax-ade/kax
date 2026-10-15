import { afterEach, describe, expect, it } from "vitest";
import type { MachinePluginStateMsg } from "@cadre/protocol";
import { createSessionStore } from "../store/store.js";
import { claudeSession, seedSession } from "../scenarios/seed.js";
import { setMachinePlugins as mirrorMachinePlugins, resetPluginRegistry } from "../workbench/pluginRegistry.js";
import { machineSupportedLevels, openPanelViewForFrame, openPlugin, type OpenPluginDeps } from "./openPlugin.js";
import { PLUGIN_OPEN_REFUSED } from "../plugins/pluginBridgeOpen.js";
import { pluginTargetRequest } from "./pluginTarget.js";

const studio: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "cadre.asset-studio", name: "2D Asset Studio", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
      { kind: "editor", id: "cadre.asset-studio.editor", title: "2D Asset Studio", entry: "cadre.asset-studio.html", scope: { min: "project", max: "session" } },
    ],
  },
};
const previewer: MachinePluginStateMsg = {
  enabled: true,
  manifest: {
    id: "cadre.3d-previewer", name: "3D Asset Studio", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
      { kind: "editor", id: "cadre.3d-previewer.editor", title: "3D Asset Studio", entry: "cadre.3d-previewer.html", scope: { min: "project", max: "project" } },
    ],
  },
};
const STUDIO = { pluginId: "cadre.asset-studio", contributionId: "cadre.asset-studio.editor", title: "2D Asset Studio" };
const PREVIEWER = { pluginId: "cadre.3d-previewer", contributionId: "cadre.3d-previewer.editor", title: "3D Asset Studio" };
const project = (machineId: string, projectId: string, path: string) => ({
  projectId, machineId, name: "Game", path, health: "ok" as const,
  vcs: { kind: "none", config: {}, capabilities: { isolation: "none" as const, branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false }, refKind: "none" as const },
});

function setup(options: { projects?: ReturnType<typeof project>[]; plugins?: MachinePluginStateMsg[]; offline?: boolean } = {}) {
  const store = createSessionStore();
  const plugins = options.plugins ?? [studio, previewer];
  store.getState().setMachines([
    { machineId: "m1", name: "Mac", online: !options.offline, capabilities: [], lastSeenAt: "" },
    { machineId: "m2", name: "PC", online: true, capabilities: [], lastSeenAt: "" },
  ]);
  for (const id of ["m1", "m2"]) {
    store.getState().setMachinePlugins(id, plugins, true);
    mirrorMachinePlugins(id, plugins);
  }
  for (const id of ["cadre.asset-studio", "cadre.3d-previewer"]) store.getState().setPluginInstalled(id, true);
  store.getState().applyEvent({ type: "project.list.result", projects: options.projects ?? [project("m1", "p1", "/game")] });
  seedSession(store, claudeSession("s1", "/game", { machineId: "m1" }), { active: true });
  const opened: { ref: Record<string, unknown>; machineId: string }[] = [];
  const deps: OpenPluginDeps = { store, open: async (ref, machineId) => { opened.push({ ref: { ...ref }, machineId }); } };
  return { store, deps, opened };
}

afterEach(() => { pluginTargetRequest()?.finish(); resetPluginRegistry(); });

describe("openPlugin", () => {
  it("opens an exact selected subdirectory of a registered project without accepting siblings or traversal", async () => {
    const { deps, opened } = setup();
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game/nested/godot" })).toBe("opened");
    expect(opened[0]!.ref.workspacePath).toBe("/game/nested/godot");
    for (const path of ["/game-other", "/game/../other"]) {
      expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: path })).toBe("cancelled");
    }
    expect(await openPlugin(deps, STUDIO, { machineId: "m2", workspacePath: "/game/nested" })).toBe("cancelled");
  });
  it("opens at the entry point's level when it is within the contribution's range", async () => {
    const { deps, opened } = setup();
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toBe("opened");
    expect(opened[0]).toMatchObject({ machineId: "m1", ref: { machineId: "m1", workspacePath: "/game", sessionId: "s1", contextId: "local" } });
  });

  it("truncates to the contribution's max", async () => {
    // The previewer is project..project; a session header supplies a session.
    const { deps, opened } = setup();
    expect(await openPlugin(deps, PREVIEWER, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toBe("opened");
    expect(opened[0]!.ref).toMatchObject({ machineId: "m1", workspacePath: "/game" });
    expect(opened[0]!.ref.sessionId).toBeUndefined();
    expect(opened[0]!.ref.scopeLabel).toBe("Mac · /game");
  });

  /*
    **These chats are genuinely over** (#1157): `state: "dead"` *and* an ACP vendor, which CADRE
    cannot take over, so no typing can continue them. That is what `pluginAnchorState` now means by
    "ended" -- the fix for an open chat reading as ended made a merely *idle* Claude/Codex chat
    `present`, because typing wakes one in place at the same id (`SessionPanel`'s `composerReason`
    records the same rule). A dead-but-adoptable chat therefore keeps its session anchor instead of
    being rewritten to project scope, which is the point: its tab follows the takeover.
  */
  it.each([["/game", "/game"], ["C:\\work\\game", "C:/work/game"]])("opens an ended chat's plugin for its directory %s without project registration", async (cwd, expectedPath) => {
    const { deps, store, opened } = setup({ projects: [] });
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s1", change: "ended",
      summary: { ...store.getState().sessions.get("s1")!, cwd, status: "ended", state: "dead", vendor: "gemini" } });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: cwd, sessionId: "s1" })).toBe("opened");
    expect(opened[0]!.ref).toMatchObject({ machineId: "m1", workspacePath: expectedPath });
    expect(opened[0]!.ref.sessionId).toBeUndefined();
  });

  it.each([["/game", "/game"], ["C:\\work\\game", "C:/work/game"]])("reopens the original directory %s from an ended tab, including project-only plugins", async (cwd, expectedPath) => {
    const { deps, store, opened } = setup({ projects: [] });
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s1", change: "ended",
      summary: { ...store.getState().sessions.get("s1")!, cwd, status: "ended", state: "dead", vendor: "gemini" } });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: cwd })).toBe("opened");
    expect(await openPlugin(deps, PREVIEWER, { machineId: "m1", workspacePath: cwd, sessionId: "s1" })).toBe("opened");
    expect(opened).toHaveLength(2);
    expect(opened.every(({ ref }) => ref.sessionId === undefined && ref.workspacePath === expectedPath)).toBe(true);
  });

  it.each(["empty directory", "session-only plugin"])("refuses an ended chat with %s", async (reason) => {
    const plugin: MachinePluginStateMsg = reason === "session-only plugin" ? { ...studio, manifest: { ...studio.manifest,
      contributions: [{ kind: "editor", id: STUDIO.contributionId, title: STUDIO.title, entry: "cadre.asset-studio.html", scope: { min: "session", max: "session" } }],
    } } : studio;
    const { deps, store, opened } = setup({ plugins: [plugin] });
    store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s1", change: "ended",
      summary: { ...store.getState().sessions.get("s1")!, cwd: reason === "empty directory" ? "" : "/game", status: "ended", state: "dead", vendor: "gemini" } });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toEqual({ refused: "level-out-of-range" });
    expect(opened).toHaveLength(0);
  });

  it("does not accept a session directory from a different machine or an arbitrary path", async () => {
    const { deps, opened } = setup({ projects: [] });
    expect(await openPlugin(deps, STUDIO, { machineId: "m2", workspacePath: "/game" })).toBe("cancelled");
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/other" })).toBe("cancelled");
    expect(opened).toHaveLength(0);
  });

  it("fills a single missing project without asking", async () => {
    const { deps, opened } = setup();
    expect(await openPlugin(deps, STUDIO, { machineId: "m1" })).toBe("opened");
    expect(pluginTargetRequest()).toBeUndefined();
    expect(opened[0]!.ref).toMatchObject({ machineId: "m1", workspacePath: "/game" });
  });

  it("prompts for the project when several could serve, and re-checks after the pick", async () => {
    const { deps, opened } = setup({ projects: [project("m1", "p1", "/game"), project("m2", "p2", "/pc/game")] });
    const pending = openPlugin(deps, STUDIO, {});
    await Promise.resolve();
    const request = pluginTargetRequest();
    expect(request?.link).toBe("project");
    expect(request?.options.map((option) => option.subtitle)).toEqual(["/game", "/pc/game"]);
    request!.finish(request!.options[1]!.key);
    expect(await pending).toBe("opened");
    expect(opened[0]).toMatchObject({ machineId: "m2", ref: { machineId: "m2", workspacePath: "/pc/game", scopeLabel: "PC · /pc/game" } });
  });

  it("restricts the candidates to the machine it was given", async () => {
    const { deps, opened } = setup({ projects: [project("m1", "p1", "/game"), project("m2", "p2", "/pc/game")] });
    expect(await openPlugin(deps, STUDIO, { machineId: "m2" })).toBe("opened");
    expect(opened[0]!.ref).toMatchObject({ machineId: "m2", workspacePath: "/pc/game" });
  });

  it("is cancelled when the picker is dismissed", async () => {
    const { deps, opened } = setup({ projects: [project("m1", "p1", "/game"), project("m2", "p2", "/pc/game")] });
    const pending = openPlugin(deps, STUDIO, {});
    await Promise.resolve();
    pluginTargetRequest()!.finish(undefined);
    expect(await pending).toBe("cancelled");
    expect(opened).toHaveLength(0);
  });

  it("refuses without prompting when the plugin is off on that machine", async () => {
    const { deps } = setup({ plugins: [{ ...studio, enabled: false }, previewer] });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toEqual({ refused: "disabled-on-machine" });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1" })).toEqual({ refused: "level-out-of-range" });
    expect(pluginTargetRequest()).toBeUndefined();
  });

  it("refuses an offline machine and a daemon that does not serve the level", async () => {
    const { deps, store } = setup({ offline: true });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toEqual({ refused: "machine-offline" });
    store.getState().setMachines([{ machineId: "m1", name: "Mac", online: true, capabilities: [], lastSeenAt: "" }]);
    // An older daemon: no supportedLevels and no project support -> session only.
    store.getState().setMachinePlugins("m1", [studio, previewer], false);
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game" })).toEqual({ refused: "daemon-too-old" });
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toBe("opened");
  });

  it("refuses a plugin the app has not installed, whatever the machine says", async () => {
    const { deps, store } = setup();
    store.getState().setPluginInstalled("cadre.asset-studio", false);
    expect(await openPlugin(deps, STUDIO, { machineId: "m1", workspacePath: "/game", sessionId: "s1" })).toEqual({ refused: "not-installed" });
  });

  it("refuses a broken chain", async () => {
    const { deps } = setup();
    expect(await openPlugin(deps, STUDIO, { sessionId: "s1" })).toEqual({ refused: "level-out-of-range" });
  });
});

/*
  `cadre-plugin-bridge.open` with a `contributionId` (#1103, spec §3.1): a frame opening one of its
  own plugin's panel views. Every case is a confinement rule; each fails if the rule is removed.
*/
describe("openPanelViewForFrame", () => {
  const viewer: MachinePluginStateMsg = {
    enabled: true,
    manifest: {
      id: "cadre.viewer", name: "Viewer", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
        { kind: "panelSection", panel: "summary", id: "cadre.viewer.section", title: "Viewer", entry: "frame/s.html", scope: { min: "session", max: "session" } },
        { kind: "panelView", id: "cadre.viewer.commit", title: "Commit", entry: "frame/v.html", scope: { min: "project", max: "session" } },
        { kind: "panelView", id: "cadre.viewer.folder", title: "Folder", entry: "frame/f.html", scope: { min: "project", max: "project" } },
        { kind: "panelView", id: "cadre.viewer.chat", title: "Chat view", entry: "frame/c.html", scope: { min: "session", max: "session" } },
        { kind: "editor", id: "cadre.viewer.editor", title: "Editor", entry: "frame/e.html", scope: { min: "project", max: "session" } },
      ],
    } as never,
  };

  function viewerSetup() {
    const fixture = setup({ plugins: [studio, viewer] });
    fixture.store.getState().setPluginInstalled("cadre.viewer", true);
    return fixture;
  }

  const SESSION_FRAME = { pluginId: "cadre.viewer", machineId: "m1", workspacePath: "/game", sessionId: "s1" };

  it("opens the caller's own panel view at the caller's anchors, with the input beside them", async () => {
    const { deps, opened } = viewerSetup();
    await openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.commit", "commit:abc1234");
    expect(opened).toHaveLength(1);
    expect(opened[0]!.machineId).toBe("m1");
    expect(opened[0]!.ref).toMatchObject({
      pluginId: "cadre.viewer", contributionId: "cadre.viewer.commit", machineId: "m1", workspacePath: "/game", sessionId: "s1",
      input: "commit:abc1234",
      // The contribution's own title, never one the frame supplied.
      title: "Commit",
    });
  });

  it("truncates to the view's own maximum rather than carrying the frame's deeper anchors", async () => {
    const { deps, opened } = viewerSetup();
    await openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.folder", undefined);
    expect(opened[0]!.ref.sessionId).toBeUndefined();
    expect(opened[0]!.ref.workspacePath).toBe("/game");
    expect("input" in opened[0]!.ref).toBe(false);
  });

  it("refuses an id that is not a panelView of the calling plugin", async () => {
    const { deps, opened } = viewerSetup();
    // Another plugin's contribution: the plugin id is the identity's, so this looks in the wrong
    // manifest and finds nothing -- there is no way to even name a foreign plugin.
    await expect(openPanelViewForFrame(deps, SESSION_FRAME, "cadre.asset-studio.editor", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOwnView);
    // Its own contributions of other kinds are not views.
    await expect(openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.editor", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOwnView);
    await expect(openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.section", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOwnView);
    await expect(openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.nope", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOwnView);
    // And a plugin whose frame claims an id it does not have on this machine is refused too.
    await expect(openPanelViewForFrame(deps, { ...SESSION_FRAME, pluginId: "cadre.asset-studio" }, "cadre.viewer.commit", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOwnView);
    expect(opened).toHaveLength(0);
  });

  it("opens exactly the view it validated, never a legacy alias of another plugin's", async () => {
    // `openPlugin` rewrites `cadre.gear-zero-sync.help` to the Help package's editor. A package that
    // declared a panelView under that id would otherwise pass the own-plugin check and then open a
    // different plugin's contribution.
    const impostor: MachinePluginStateMsg = { enabled: true, manifest: { id: "cadre.gear-zero-sync", name: "Sync", version: "1.0.0", engines: { cadre: "*" }, permissions: [], contributions: [
      { kind: "panelView", id: "cadre.gear-zero-sync.help", title: "Help?", entry: "frame/h.html", scope: { min: "project", max: "session" } },
    ] } as never };
    const { store, deps, opened } = setup({ plugins: [impostor] });
    store.getState().setPluginInstalled("cadre.gear-zero-sync", true);
    await openPanelViewForFrame(deps, { ...SESSION_FRAME, pluginId: "cadre.gear-zero-sync" }, "cadre.gear-zero-sync.help", undefined);
    expect(opened[0]!.ref).toMatchObject({ pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.help" });
  });

  it("refuses a view whose scope the frame's anchors cannot reach, rather than raising a picker", async () => {
    const { deps, opened } = viewerSetup();
    const projectFrame = { pluginId: "cadre.viewer", machineId: "m1", workspacePath: "/game" };
    await expect(openPanelViewForFrame(deps, projectFrame, "cadre.viewer.chat", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.outOfScope);
    const machineFrame = { pluginId: "cadre.viewer", machineId: "m1" };
    await expect(openPanelViewForFrame(deps, machineFrame, "cadre.viewer.commit", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.outOfScope);
    await expect(openPanelViewForFrame(deps, { pluginId: "cadre.viewer" }, "cadre.viewer.commit", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.outOfScope);
    expect(pluginTargetRequest()).toBeUndefined();
    expect(opened).toHaveLength(0);
  });

  it("refuses when the host does not open a tab -- the plugin turned off, another connection", async () => {
    const { store, deps, opened } = viewerSetup();
    await expect(openPanelViewForFrame(deps, { ...SESSION_FRAME, contextId: "not-the-active-one" }, "cadre.viewer.commit", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOpened);
    store.getState().setPluginInstalled("cadre.viewer", false);
    await expect(openPanelViewForFrame(deps, SESSION_FRAME, "cadre.viewer.commit", undefined)).rejects.toThrow(PLUGIN_OPEN_REFUSED.notOpened);
    expect(opened).toHaveLength(0);
  });
});

describe("machineSupportedLevels", () => {
  it("reads the advertised levels, then the older boolean, then assumes session only", () => {
    expect(machineSupportedLevels({ supportedLevels: ["machine", "project", "session"] })).toEqual(["machine", "project", "session"]);
    expect(machineSupportedLevels({ supportsProjectContext: true })).toEqual(["project", "session"]);
    expect(machineSupportedLevels({ supportsProjectContext: false })).toEqual(["session"]);
    expect(machineSupportedLevels(undefined)).toEqual(["session"]);
  });
});

it("redirects the legacy combined lobby to the independently installed helper", async () => {
  const help: MachinePluginStateMsg = { enabled: true, manifest: { id: "cadre.gear-zero-help", name: "Help", version: "0.2.0", engines: { cadre: "*" }, permissions: [], contributions: [
    { kind: "editor", id: "cadre.gear-zero-help.editor", title: "接单助手", entry: "cadre.gear-zero-help.html", scope: { min: "machine", max: "machine" } },
  ] } };
  const { store, deps, opened } = setup({ plugins: [help] });
  store.getState().setMachinePlugins("m1", [help], { supportedLevels: ["machine", "project"] });
  store.getState().setPluginInstalled("cadre.gear-zero-help", true);
  expect(await openPlugin(deps, { pluginId: "cadre.gear-zero-sync", contributionId: "cadre.gear-zero-sync.help", title: "Old lobby" }, { machineId: "m1", workspacePath: "/game" })).toBe("opened");
  expect(opened[0]!.ref).toMatchObject({ pluginId: "cadre.gear-zero-help", contributionId: "cadre.gear-zero-help.editor" });
  expect(opened[0]!.ref.workspacePath).toBeUndefined();
});
