import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { FileSystem } from "../fs/types.js";

vi.mock("../editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
    <textarea aria-label="editor" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

import { EditorPanel } from "./EditorPanel.js";

function fakeFs(initial: string): FileSystem & { written: string | null; writes: string[] } {
  const o = {
    written: null as string | null,
    // Every write, not just the last: a second save path would be invisible in
    // `written` because both writes carry the same content.
    writes: [] as string[],
    readFile: vi.fn(async () => initial),
    writeFile: vi.fn(async (_p: string, c: string) => { o.written = c; o.writes.push(c); }),
    readDir: vi.fn(async () => []),
    stat: vi.fn(async () => ({ size: initial.length, isDir: false })),
  };
  return o;
}

describe("EditorPanel", () => {
  it("loads file, marks dirty on edit, and saves via writeFile", async () => {
    const fs = fakeFs("hello");
    const onDirty = vi.fn();
    render(<EditorPanel fs={fs} path="/proj/a.ts" onDirtyChange={onDirty} />);

    const box = (await screen.findByLabelText<HTMLTextAreaElement>("editor"));
    expect(box.value).toBe("hello");

    fireEvent.change(box, { target: { value: "hello world" } });
    expect(onDirty).toHaveBeenCalledWith(true);

    fireEvent.keyDown(box, { key: "s", ctrlKey: true });
    await waitFor(() => expect(fs.written).toBe("hello world"));
    expect(onDirty).toHaveBeenLastCalledWith(false);
  });

  it("writes exactly once per save keypress", async () => {
    const fs = fakeFs("x");
    render(<EditorPanel fs={fs} path="/w/a.ts" />);
    const box = await screen.findByLabelText("editor");
    fireEvent.change(box, { target: { value: "y" } });
    fireEvent.keyDown(box, { key: "s", ctrlKey: true });
    await waitFor(() => expect(fs.writes).toEqual(["y"]));
  });

  it("does not mark the buffer dirty for an external update", async () => {
    const fs = fakeFs("x");
    const onDirty = vi.fn();
    const { rerender } = render(<EditorPanel fs={fs} path="/w/a.ts" onDirtyChange={onDirty} />);
    await screen.findByLabelText("editor");
    onDirty.mockClear();
    rerender(<EditorPanel fs={fs} path="/w/a.ts" onDirtyChange={onDirty} />);
    await waitFor(() => expect(onDirty).not.toHaveBeenCalledWith(true));
  });
});
