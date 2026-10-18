import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { SessionImport } from "./SessionImport.js";
import type { LocalImport } from "../workspacePages/StartActions.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";

const folders = [
  { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-09" },
  { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-09" },
];
// One store for the file: `rerender` must hand the same provider value back, or React remounts.
const store = createSessionStore();
function withStore(node: React.ReactNode) {
  return <AppProvider value={{ store, controller: {} as unknown as Controller }}>{node}</AppProvider>;
}

// The checkbox list is the switch's *off* face; the auto-register cases below turn it back on.
beforeEach(() => store.getState().setAutoRegisterFolders(false));

function importer(overrides: Partial<LocalImport> = {}): LocalImport {
  return { folders, busy: false, result: undefined, run: vi.fn(async () => {}), ...overrides };
}

it("imports only selected folders and supports deselecting all", () => {
  const source = importer();
  render(withStore(<SessionImport importer={source} />));
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[1]]);
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  expect(screen.getByRole("button", { name: "Import selected folders (0)" }).hasAttribute("disabled")).toBe(true);
});

it("retains selection when successful folders disappear and allows retrying failures", () => {
  const source = importer();
  const view = render(withStore(<SessionImport importer={source} />));
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  view.rerender(withStore(<SessionImport importer={{ ...source, folders: [folders[0]], result: { added: [{ path: "/work/notes", projectId: "notes" }], already: [], failed: [{ path: "/work/api", message: "Permission denied" }] } }} />));
  expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("Permission denied");
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[0]]);
});

it("disables selection and repeat import during a running operation", () => {
  render(withStore(<SessionImport importer={importer({ busy: true })} />));
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  for (const checkbox of screen.getAllByRole("checkbox")) expect(checkbox.hasAttribute("disabled")).toBe(true);
});

it("shows an empty state without a folder creation form", () => {
  render(withStore(<SessionImport importer={importer({ folders: [] })} />));
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("is on out of the box: the folders are listed as what will be registered, with nothing to tick", () => {
  localStorage.clear();
  expect(createSessionStore().getState().autoRegisterFolders).toBe(true);
  store.getState().setAutoRegisterFolders(true);
  render(withStore(<SessionImport importer={importer()} />));
  expect(screen.getByRole("switch", { name: "Auto register" }).getAttribute("aria-checked")).toBe("true");
  expect(screen.getByTestId("setup-auto-register-list").textContent).toContain("/work/api");
  expect(screen.queryAllByRole("checkbox")).toEqual([]);
  expect(screen.queryByRole("button", { name: /Import selected/ })).toBeNull();
});

it("turned off, it brings back the manual import and is saved on the store", () => {
  store.getState().setAutoRegisterFolders(true);
  render(withStore(<SessionImport importer={importer()} />));
  fireEvent.click(screen.getByRole("switch", { name: "Auto register" }));
  expect(store.getState().autoRegisterFolders).toBe(false);
  expect(screen.getByText(/Detected folders stay out of the workspace/)).toBeTruthy();
  expect(screen.getAllByRole("checkbox").length).toBe(3);
  expect(screen.getByRole("button", { name: "Import selected folders (2)" })).toBeTruthy();
});
