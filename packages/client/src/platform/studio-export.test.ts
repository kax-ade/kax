import { afterEach, expect, it, vi } from "vitest";
import { saveStudioExport } from "./studio-export.js";
import { invoke } from "@tauri-apps/api/core";
vi.mock("../store/credentials.js", () => ({ hasTauriBridge: () => true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
afterEach(() => { vi.resetAllMocks(); });
it("does not open a dialog for an already revoked operation", async () => {
  await expect(saveStudioExport("game-export.zip", "application/zip", new Uint8Array([1]), { stillAuthorized: () => false })).resolves.toEqual({ saved: false, confirmed: false });
  expect(invoke).not.toHaveBeenCalled();
});
it("completes the authorized native save and releases its temporary operation", async () => {
  vi.mocked(invoke).mockImplementation(async command => command === "studio_export_begin" ? "temporary" : command === "studio_export_chunk" ? true : undefined);
  await expect(saveStudioExport("game-export.zip", "application/zip", new Uint8Array([1]), { stillAuthorized: () => true })).resolves.toEqual({ saved: true, confirmed: true });
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["studio_export_begin", "studio_export_chunk", "studio_export_cancel"]);
});
it("cancels the temporary native export when authorization changes while the dialog is open", async () => {
  let current = true;
  vi.mocked(invoke).mockImplementation(async command => { if (command === "studio_export_begin") { current = false; return "temporary"; } return undefined; });
  await expect(saveStudioExport("game-export.zip", "application/zip", new Uint8Array([1]), { stillAuthorized: () => current })).resolves.toEqual({ saved: false, confirmed: false });
  expect(invoke).toHaveBeenCalledWith("studio_export_cancel", { id: "temporary" });
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["studio_export_begin", "studio_export_cancel"]);
});
it("stops before a later native chunk after permission revocation", async () => {
  let current = true;
  vi.mocked(invoke).mockImplementation(async command => { if (command === "studio_export_begin") return "temporary"; if (command === "studio_export_chunk") { current = false; return false; } return undefined; });
  await expect(saveStudioExport("game-export.zip", "application/zip", new Uint8Array(8 * 1024 * 1024 + 1), { stillAuthorized: () => current })).resolves.toEqual({ saved: false, confirmed: false });
  expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual(["studio_export_begin", "studio_export_chunk", "studio_export_cancel"]);
});
