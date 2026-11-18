/**
 * A tool call's own images inside its open row, through task 4's `Body` slot — driven through the
 * real transcript, so the registration in `DEFAULT_TOOL_ROW_EXTENSIONS` is what is under test.
 */
import { fireEvent, render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEventMsg } from "@cadre/protocol";

import { TranscriptRuntimeProvider, TranscriptThread } from "../transcript/Transcript.js";
import type { FileLinkHost } from "../transcript/fileLinks.js";
import { ImageReaderProvider, resetImageCache, type ImageReader } from "./source.js";

// The transcript resolves its session's machine from the store; stand one in without seeding one.
vi.mock("../transcript/fileLinks.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../transcript/fileLinks.js")>()),
  useFileLinkHost: () => host,
}));

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

const host: FileLinkHost = vi.hoisted(() => ({
  machineId: "m-1",
  machineName: "box",
  scope: { cwd: "/w", roots: [], pathStyle: "posix" as const },
  open: async () => {},
  stat: async () => true,
})) as FileLinkHost;

function mount(events: SessionEventMsg[], reader: ImageReader) {
  return render(
    <ImageReaderProvider value={reader}>
      <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace">
        <TranscriptThread />
      </TranscriptRuntimeProvider>
    </ImageReaderProvider>,
  );
}

beforeEach(() => {
  resetImageCache();
  URL.createObjectURL = vi.fn(() => "blob:test/1");
  URL.revokeObjectURL = vi.fn();
});

describe("images in a tool row", () => {
  it("draws the image a Write created inside the call's open card", async () => {
    const reader = { read: vi.fn(async () => new Uint8Array([137, 80, 78, 71])) } satisfies ImageReader;
    const { container } = mount(
      [
        evt(0, "tool_call", { toolCallId: "t1", name: "Write", input: { file_path: "/w/out/chart.png", content: "…" } }),
        evt(1, "tool_result", { toolCallId: "t1", output: "File created successfully" }),
      ],
      reader,
    );
    const row = container.querySelector('[data-tool-call="Write"]')!;
    expect(row.querySelector("[data-chat-image]")).toBeNull();
    fireEvent.click(row.querySelector("button[data-tool-toggle]")!);
    await waitFor(() => expect(row.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledWith("m-1", "/w/out/chart.png");
  });

  it("draws an image block a tool returned, with no read at all", async () => {
    const reader = { read: vi.fn(async () => new Uint8Array()) } satisfies ImageReader;
    const output = JSON.stringify([{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } }]);
    const { container } = mount(
      [
        evt(0, "tool_call", { toolCallId: "t2", name: "mcp__browser__screenshot", input: {} }),
        evt(1, "tool_result", { toolCallId: "t2", output }),
      ],
      reader,
    );
    const row = container.querySelector('[data-tool-call="mcp__browser__screenshot"]')!;
    fireEvent.click(row.querySelector("button[data-tool-toggle]")!);
    await waitFor(() => expect(row.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).not.toHaveBeenCalled();
  });
});
