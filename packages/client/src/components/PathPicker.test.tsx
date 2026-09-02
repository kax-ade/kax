import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { stubPathTree } from "../test-support/path-tree-stub.js";
import { PathPicker } from "./PathPicker.js";

// The tree renders nothing under jsdom; only the dialog around it is under test here.
const pathTree = stubPathTree();
vi.mock("./pathTree.js", () => ({
  createPathTree: (...args: Parameters<typeof import("./pathTree.js").createPathTree>) =>
    pathTree.createPathTree(...args),
}));

function controller(): Controller {
  return {
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({ machineId: "m-1", path, parent: null, entries: [] })),
  } as unknown as Controller;
}

/**
 * **The title names the machine, never its id.**
 *
 * It interpolated `machineId`, so the dialog read "Browse cmt9n1b3b0009a1aomsxfr570" -- a string the
 * reader has never seen anywhere else. Three tiers, the same as `buildChatListModel.nameFor`: a name
 * the caller passed, the roster row, the last name this client saw the machine under; the id only
 * when all three are silent.
 */
describe("PathPicker - the title", () => {
  it("uses the name the caller passes", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Roster Name", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ]);
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <PathPicker machineId="m-1" machineName="Passed Name" select="directory" onSelect={() => {}} onCancel={() => {}} />
      </AppProvider>,
    );
    expect(screen.getByText("Browse Passed Name")).toBeTruthy();
  });

  it("falls back to the roster's name for the machine", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ]);
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
      </AppProvider>,
    );
    expect(screen.getByText("Browse Studio")).toBeTruthy();
  });

  it("then to the last name this client saw it under, and only then to the id", () => {
    const store = createSessionStore();
    // The cache `setMachines` fills for a relay roster and never empties -- written directly, since
    // what it remembers is the point and not how it came to.
    store.setState({ machineNames: { "m-1": "Remembered" } });
    render(
      <AppProvider value={{ store, controller: controller() }}>
        <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
        <PathPicker machineId="m-unknown" select="directory" onSelect={() => {}} onCancel={() => {}} />
      </AppProvider>,
    );
    expect(screen.getByText("Browse Remembered")).toBeTruthy();
    expect(screen.getByText("Browse m-unknown")).toBeTruthy();
  });
});
