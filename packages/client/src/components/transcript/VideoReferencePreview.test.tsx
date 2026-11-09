import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { VideoReferencePreview } from "./VideoReferencePreview.js";
import { isVideoReference } from "./videoReference.js";
import { AttachmentChips } from "../draft/DraftAttachments.js";
import { useDraftAttachments } from "../draft/draftAttach.js";

afterEach(() => { vi.unstubAllGlobals(); });

function urls() {
  const create = vi.fn(() => "blob:local-video");
  const revoke = vi.fn();
  vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: create, revokeObjectURL: revoke }));
  return { create, revoke };
}

describe("video references", () => {
  it("recognizes MIME types and desktop video names without treating links as files", () => {
    expect(isVideoReference({ name: "capture", type: "video/mp4" })).toBe(true);
    expect(isVideoReference({ name: "capture.MOV", type: "" })).toBe(true);
    expect(isVideoReference({ name: "capture.webm", type: "application/octet-stream" })).toBe(true);
    expect(isVideoReference({ name: "notes.txt", type: "text/plain" })).toBe(false);
  });

  it("releases each local preview when replaced or removed", async () => {
    const { create, revoke } = urls();
    const file = new File(["video"], "capture.mp4", { type: "video/mp4" });
    const view = render(<VideoReferencePreview file={file} />);
    await waitFor(() => expect(create).toHaveBeenCalledWith(file));
    const player = screen.getByLabelText("Preview capture.mp4") as HTMLVideoElement;
    expect(player.getAttribute("src")).toBe("blob:local-video");
    expect(player.preload).toBe("metadata");
    expect(player.autoplay).toBe(false);
    view.rerender(<VideoReferencePreview file={new File(["new"], "new.mp4")} />);
    expect(revoke).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(revoke).toHaveBeenCalledTimes(2);
  });

  it("shows source details and a useful fallback when the codec cannot play", () => {
    urls();
    render(<VideoReferencePreview file={new File(["video"], "capture.mp4")} />);
    expect(screen.getByText("Source: capture.mp4 · 5 bytes · user-supplied file")).toBeDefined();
    fireEvent.error(screen.getByLabelText("Preview capture.mp4"));
    expect(screen.getByRole("status").textContent).toContain("You can still send the file");
    expect(screen.getByText(/No native video input or frames/)).toBeDefined();
  });

  it("previews a new-chat attachment and preserves its remove action", () => {
    urls();
    const remove = vi.fn();
    render(<AttachmentChips attachments={[{ id: "v1", name: "clip.webm", type: "file", file: new File(["video"], "clip.webm") }]} onRemove={remove} />);
    expect(screen.getByLabelText("Preview clip.webm")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "remove clip.webm" }));
    expect(remove).toHaveBeenCalledWith("v1");
  });

  it("keeps a draft's preview file through staging with source provenance", async () => {
    const file = new File(["video"], "draft.webm", { type: "video/webm" });
    const deps = { machineId: "m1", cwd: "/project", blocker: undefined, pathStyle: undefined, makeDir: vi.fn(async () => {}), writeFile: vi.fn(async () => {}) };
    const { result } = renderHook(() => useDraftAttachments(deps));
    await act(async () => { await result.current.add([file]); });
    expect(result.current.attachments[0]?.file).toBe(file);
    const prompt = (await result.current.stage()).join("\n");
    expect(prompt).toContain('Video reference: "draft.webm" (5 bytes; source: user-supplied file).');
    expect(prompt).toContain("/project/.cadre/attachments/");
    expect(prompt).toContain("no native video input or extracted frames were sent");
    const id = result.current.attachments[0]?.id;
    if (!id) throw new Error("missing attachment");
    act(() => result.current.remove(id));
    expect(result.current.attachments).toHaveLength(0);
  });
});
