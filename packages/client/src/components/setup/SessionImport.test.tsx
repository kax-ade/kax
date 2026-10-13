import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SessionImport } from "./SessionImport.js";
import type { LocalImport } from "../workspacePages/StartActions.js";

const folders = [
  { machineId: "local", path: "/work/api", name: "api", sessionCount: 2, lastActiveAt: "2026-10-09" },
  { machineId: "local", path: "/work/notes", name: "notes", sessionCount: 1, lastActiveAt: "2026-10-09" },
];
function importer(overrides: Partial<LocalImport> = {}): LocalImport {
  return { folders, busy: false, result: undefined, run: vi.fn(async () => {}), ...overrides };
}

it("imports only selected folders and supports deselecting all", () => {
  const source = importer();
  render(<SessionImport importer={source} />);
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[1]]);
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  fireEvent.click(screen.getByRole("checkbox", { name: "Select all folders" }));
  expect(screen.getByRole("button", { name: "Import selected folders (0)" }).hasAttribute("disabled")).toBe(true);
});

it("retains selection when successful folders disappear and allows retrying failures", () => {
  const source = importer();
  const view = render(<SessionImport importer={source} />);
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  view.rerender(<SessionImport importer={{ ...source, folders: [folders[0]], result: { added: [{ path: "/work/notes", projectId: "notes" }], already: [], failed: [{ path: "/work/api", message: "Permission denied" }] } }} />);
  expect((screen.getByRole("checkbox", { name: "/work/api" }) as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole("alert").textContent).toContain("Permission denied");
  fireEvent.click(screen.getByRole("checkbox", { name: "/work/api" }));
  fireEvent.click(screen.getByRole("button", { name: "Import selected folders (1)" }));
  expect(source.run).toHaveBeenCalledWith([folders[0]]);
});

it("disables selection and repeat import during a running operation", () => {
  render(<SessionImport importer={importer({ busy: true })} />);
  expect(screen.getByRole("button").hasAttribute("disabled")).toBe(true);
  for (const checkbox of screen.getAllByRole("checkbox")) expect(checkbox.hasAttribute("disabled")).toBe(true);
});

it("shows an empty state without a folder creation form", () => {
  render(<SessionImport importer={importer({ folders: [] })} />);
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
});
