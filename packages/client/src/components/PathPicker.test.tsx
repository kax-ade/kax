import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { stubPathTree } from "../test-support/path-tree-stub.js";
import { PathPicker } from "./PathPicker.js";
import type { PathTreeHandle } from "./pathTree.js";

// Isolate the dialog's machine-name resolution from filesystem loading.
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

it("preserves a path edited while the opening directory loads", async () => {
  let finish!: (found: boolean) => void;
  const focus = vi.fn();
  pathTree.createPathTree.mockImplementationOnce(async (_host, options) => ({
    focus, layout() {}, dispose() {},
    reveal: () => new Promise<boolean>((resolve) => { finish = (found) => {
      options.onSelect({ path: "/home/u", name: "u", isDir: true });
      resolve(found);
    }; }),
  }));
  render(<AppProvider value={{ store: createSessionStore(), controller: controller() }}>
    <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
  </AppProvider>);
  await waitFor(() => expect(finish).toBeDefined());
  const input = screen.getByTestId("path-input");
  await userEvent.type(input, "/my/new/path");
  await act(async () => { finish(true); });
  expect((input as HTMLInputElement).value).toBe("/my/new/path");
  expect(focus).not.toHaveBeenCalled();
});

it("keeps trailing spaces in an explicitly typed path", async () => {
  const reveal = vi.fn(async () => true);
  pathTree.createPathTree.mockImplementationOnce(async () => ({ focus() {}, layout() {}, dispose() {}, reveal }));
  render(<AppProvider value={{ store: createSessionStore(), controller: controller() }}>
    <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
  </AppProvider>);
  const go = screen.getByRole("button", { name: "Go" });
  const input = screen.getByTestId("path-input");
  await waitFor(() => expect(reveal).toHaveBeenCalledWith("/home/u"));
  await userEvent.clear(input);
  await userEvent.type(input, "/folder with space ");
  await userEvent.click(go);
  expect(reveal).toHaveBeenLastCalledWith("/folder with space ");
});

it("clears a folder error after that folder loads successfully", async () => {
  const firstCall = pathTree.calls.length;
  render(<AppProvider value={{ store: createSessionStore(), controller: controller() }}>
    <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
  </AppProvider>);
  await waitFor(() => expect(pathTree.calls.length).toBeGreaterThan(firstCall));
  const options = pathTree.calls[firstCall]!;
  await act(async () => { options.onError("/repo", "Temporarily offline"); });
  expect(screen.getByRole("alert").textContent).toContain("Temporarily offline");
  await act(async () => { options.onListed?.("/repo"); });
  expect(screen.queryByRole("alert")).toBeNull();
});

it("reports a missing path after recovering from a transient listing failure", async () => {
  pathTree.createPathTree.mockImplementationOnce(async (_host, options) => ({
    focus() {}, layout() {}, dispose() {},
    async reveal(path) {
      if (path === "/home/u") return true;
      options.onError("/repo", "Temporarily offline");
      options.onListed?.("/repo");
      return false;
    },
  }));
  render(<AppProvider value={{ store: createSessionStore(), controller: controller() }}>
    <PathPicker machineId="m-1" select="directory" onSelect={() => {}} onCancel={() => {}} />
  </AppProvider>);
  const input = screen.getByTestId("path-input");
  await waitFor(() => expect((input as HTMLInputElement).value).toBe("/home/u"));
  await userEvent.clear(input);
  await userEvent.type(input, "/repo/missing");
  await userEvent.click(screen.getByRole("button", { name: "Go" }));
  expect(screen.getByRole("alert").textContent).toContain("no such folder on this machine");
});

it("allows navigation after replacing a tree with a pending reveal", async () => {
  let finish!: (found: boolean) => void;
  const reveal = vi.fn().mockResolvedValueOnce(true)
    .mockImplementationOnce(() => new Promise<boolean>((resolve) => { finish = resolve; }));
  const replacement = vi.fn(async () => true);
  const handle = (revealPath: PathTreeHandle["reveal"]): PathTreeHandle => ({
    focus() {}, layout() {}, dispose() {}, reveal: revealPath,
  });
  pathTree.createPathTree.mockImplementationOnce(async () => handle(reveal))
    .mockImplementationOnce(async () => handle(replacement));
  const value = { store: createSessionStore(), controller: controller() };
  const picker = (select: "file" | "directory") => <AppProvider value={value}>
    <PathPicker machineId="m-1" select={select} onSelect={() => {}} onCancel={() => {}} />
  </AppProvider>;
  const { rerender } = render(picker("directory"));
  const input = screen.getByTestId("path-input");
  await waitFor(() => expect(reveal).toHaveBeenCalledOnce());
  await userEvent.type(input, "/next");
  await userEvent.click(screen.getByRole("button", { name: "Go" }));
  await waitFor(() => expect(finish).toBeDefined());
  rerender(picker("file"));
  await waitFor(() => expect(replacement).toHaveBeenCalledOnce());
  await act(async () => { finish(true); });
  expect((screen.getByRole("button", { name: "Go" }) as HTMLButtonElement).disabled).toBe(false);
});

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
