import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { FileTree } from "./FileTree.js";
import type { FileSystem, DirEntry } from "../fs/types.js";

function fakeFs(map: Record<string, DirEntry[]>): FileSystem {
  return {
    readDir: vi.fn(async (p: string) => map[p] ?? []),
    readFile: vi.fn(async () => ""),
    writeFile: vi.fn(async () => {}),
    stat: vi.fn(async () => ({ size: 0, isDir: true })),
  };
}

describe("FileTree", () => {
  it("renders root entries and lazy-loads children on expand", async () => {
    const fs = fakeFs({
      "/proj": [{ name: "src", path: "/proj/src", isDir: true }, { name: "readme.md", path: "/proj/readme.md", isDir: false }],
      "/proj/src": [{ name: "index.ts", path: "/proj/src/index.ts", isDir: false }],
    });
    const onOpen = vi.fn();
    render(<FileTree fs={fs} root="/proj" onOpenFile={onOpen} />);

    expect(await screen.findByText("src")).toBeDefined();
    expect(screen.getByText("readme.md")).toBeDefined();
    expect(fs.readDir).toHaveBeenCalledWith("/proj");

    fireEvent.click(screen.getByText("src"));
    await waitFor(() => expect(fs.readDir).toHaveBeenCalledWith("/proj/src"));
    expect(await screen.findByText("index.ts")).toBeDefined();

    fireEvent.click(screen.getByText("readme.md"));
    expect(onOpen).toHaveBeenCalledWith("/proj/readme.md");
  });
});
