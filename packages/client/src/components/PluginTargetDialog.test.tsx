import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { stubPathTree } from "../test-support/path-tree-stub.js";
import { PluginTargetDialog } from "./PluginTargetDialog.js";
import { choosePluginTarget, pluginTargetRequest } from "./pluginTarget.js";

const pathTree = stubPathTree();
vi.mock("./pathTree.js", () => ({ createPathTree: (...args: Parameters<typeof import("./pathTree.js").createPathTree>) => pathTree.createPathTree(...args) }));
afterEach(() => { pluginTargetRequest()?.finish(); });

it("chooses another machine folder and cancels a pending selection on context change", async () => {
  const store = createSessionStore();
  const controller = { browseRoots: async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" }),
    browseDir: async (_machine: string, path: string) => ({ machineId: "m1", path, parent: null, entries: [] }) } as unknown as Controller;
  render(<AppProvider value={{ store, controller }}><PluginTargetDialog /></AppProvider>);
  let selected!: Promise<string | undefined>;
  const request = { link: "project" as const, pluginTitle: "Gear Zero Sync", options: [], contextId: "local", directory: { machineId: "m1", initialPath: "/missing" } };
  act(() => { selected = choosePluginTarget(request); });
  await waitFor(() => expect(pathTree.calls.length).toBeGreaterThan(0));
  act(() => pathTree.choose("/home/u/games"));
  await userEvent.click(screen.getByRole("button", { name: "Select" }));
  expect(await selected).toBe("/home/u/games");
  act(() => { selected = choosePluginTarget(request); });
  act(() => store.setState(s => ({ active: { ...s.active, contextId: "another-context" } })));
  expect(await selected).toBeUndefined();
});

// A target's title is plugin-supplied. An unbroken one breaks inside its row instead of running
// past the dialog: the row may shrink (`min-w-0`) and the title may break anywhere.
it("lets a long unbroken target title wrap inside its row", async () => {
  render(<AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}><PluginTargetDialog /></AppProvider>);
  const title = "an-unbroken-target-title-that-is-longer-than-the-dialog-is-wide-by-far";
  act(() => { void choosePluginTarget({ link: "project", pluginTitle: "Gear Zero Sync", options: [{ key: "k", title }], contextId: "local" }); });
  const span = await screen.findByText(title);
  expect(span.className).toContain("[overflow-wrap:anywhere]");
  expect(span.closest("button")!.className).toContain("min-w-0");
});
