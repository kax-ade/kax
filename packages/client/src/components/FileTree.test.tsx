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

  it("renders status decorations from a fileStatuses map", async () => {
    const fs = fakeFs({
      "/repo": [
        { name: "src", path: "/repo/src", isDir: true },
        { name: "README.md", path: "/repo/README.md", isDir: false },
        { name: "new.ts", path: "/repo/new.ts", isDir: false },
      ],
    });
    const statuses = new Map<string, "modified" | "added" | "untracked" | "deleted" | "conflicted">([
      ["/repo/README.md", "modified"],
      ["/repo/new.ts", "added"],
    ]);
    render(<FileTree fs={fs} root="/repo" onOpenFile={vi.fn()} fileStatuses={statuses} />);
    expect(await screen.findByText("README.md")).toBeDefined();
    expect(screen.getByLabelText(/modified.*README\.md/i)).toBeDefined();
    expect(screen.getByLabelText(/added.*new\.ts/i)).toBeDefined();
  });

  it("renders nothing extra when fileStatuses is undefined (capability OFF)", async () => {
    const fs = fakeFs({ "/repo": [{ name: "x.ts", path: "/repo/x.ts", isDir: false }] });
    render(<FileTree fs={fs} root="/repo" onOpenFile={vi.fn()} />);
    expect(await screen.findByText("x.ts")).toBeDefined();
    expect(screen.queryByLabelText(/modified/i)).toBeNull();
  });
});
