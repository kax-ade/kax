import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { TranscriptComposer, TranscriptRuntimeProvider } from "./Transcript.js";
import { createStagingAttachmentAdapter } from "./attachmentAdapter.js";

afterEach(() => { vi.unstubAllGlobals(); });

describe("video input through the live composer", () => {
  it.each(["paste", "drop", "picker"])("previews and forwards a video from %s with its source and limitation", async (entry) => {
    vi.stubGlobal("URL", Object.assign(class extends URL {}, { createObjectURL: () => "blob:clip", revokeObjectURL: vi.fn() }));
    const onSend = vi.fn();
    const writes: { path: string; bytes: Uint8Array }[] = [];
    const attachments = createStagingAttachmentAdapter({
      machineId: "m1", cwd: "/project",
      makeDir: async () => {},
      writeFile: async (_machineId, path, bytes) => { writes.push({ path, bytes }); },
    });
    render(<TranscriptRuntimeProvider sessionId="s1" events={[]} onSend={onSend} attachments={attachments}><TranscriptComposer /></TranscriptRuntimeProvider>);
    const file = new File(["video"], "capture.mp4", { type: "video/mp4" });
    if (entry === "picker") {
      fireEvent.click(screen.getByRole("button", { name: "Attach a file" }));
      const input = document.querySelector("input[type=file]");
      if (!input) throw new Error("no picker");
      fireEvent.change(input, { target: { files: [file] } });
    } else {
      const event = new Event(entry, { bubbles: true, cancelable: true });
      Object.defineProperty(event, entry === "paste" ? "clipboardData" : "dataTransfer", { value: { files: [file], types: ["Files"] } });
      fireEvent(screen.getByRole("textbox"), event);
    }
    await waitFor(() => expect(screen.getByLabelText("Preview capture.mp4")).toBeDefined());
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Inspect this reference" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    const sent = String(onSend.mock.calls[0]?.[0]);
    expect(sent).toContain('Video reference: "capture.mp4" (5 bytes; source: user-supplied file).');
    expect(sent).toContain(writes[1]?.path);
    expect(sent).toContain("no native video input or extracted frames were sent");
    expect(new TextDecoder().decode(writes[1]?.bytes)).toBe("video");
    await waitFor(() => expect(screen.queryByLabelText("Preview capture.mp4")).toBeNull());
  });
});
