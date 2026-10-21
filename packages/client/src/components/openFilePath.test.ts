/**
 * Where a file link in a chat opens (#1378): an image as a picture, anything else in the editor.
 *
 * The workbench modules are mocked whole - they are imported lazily precisely so that a transcript
 * test never loads VS Code - and what is asserted is which of the two surfaces was asked.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({
  ready: vi.fn(async () => {}),
  register: vi.fn(async (_machine: string, _folder: string) => true),
  editor: vi.fn(async (_machine: string, _path: string, _position?: unknown) => {}),
  image: vi.fn(async (_image: unknown) => {}),
}));

vi.mock("../workbench/services.js", () => ({
  workbenchReady: calls.ready,
  registerWorkspaceRoot: calls.register,
  openFileEditor: calls.editor,
}));

vi.mock("../workbench/imagePane.js", () => ({
  registerImagePane: async () => ({ open: calls.image, dispose() {} }),
}));

import { openFilePath } from "./openFilePath.js";

beforeEach(() => {
  for (const spy of Object.values(calls)) spy.mockClear();
});

describe("openFilePath", () => {
  it.each([
    ["a png", "C:/Users/admin/Desktop/GameDesinger/.tools/viewer-now3.png", "image/png"],
    ["a gif", "/work/games/rust-town/walk_loop.gif", "image/gif"],
    ["an upper-case extension", "D:/shots/A.JPG", "image/jpeg"],
  ])("opens %s in the image preview, not the text editor", async (_name, path, mime) => {
    await openFilePath("m-1", path);
    expect(calls.ready).toHaveBeenCalled();
    expect(calls.image).toHaveBeenCalledWith(
      expect.objectContaining({ source: { kind: "file", machineId: "m-1", path, mime } }),
    );
    expect(calls.editor).not.toHaveBeenCalled();
    expect(calls.register).not.toHaveBeenCalled();
  });

  it("reports a workbench that is not up instead of silently doing nothing", async () => {
    calls.ready.mockRejectedValueOnce(new Error("initWorkbench() was never called"));
    await expect(openFilePath("m-1", "/work/a.png")).rejects.toThrow(/never called/);
    expect(calls.image).not.toHaveBeenCalled();
  });

  it("opens any other file in the editor, after registering its folder", async () => {
    await openFilePath("m-1", "C:/work/src/main.rs", { line: 4 });
    expect(calls.register).toHaveBeenCalledWith("m-1", "C:/work/src");
    expect(calls.editor).toHaveBeenCalledWith("m-1", "C:/work/src/main.rs", { line: 4 });
    expect(calls.image).not.toHaveBeenCalled();
  });
});
