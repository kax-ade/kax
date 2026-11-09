/**
 * What a chat draws for a video an answer only *names* (follow-up to #1377): a player once the
 * machine confirms the file, nothing for a path that is not there, a quiet line rather than an
 * error tile when a confirmed file cannot be read, nothing read until it is on screen, and a cap.
 */

import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MarkdownContent } from "../markdown/Markdown.js";
import { FileLinkProvider, resetVerifiedFiles, type FileLinkHost } from "../transcript/fileLinks.js";
import { ImageLoadError, ImageReaderProvider, resetImageCache, type ImageReader } from "./source.js";

const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70]);

function host(exists: (path: string) => boolean | undefined = () => true): FileLinkHost {
  return {
    machineId: "m-1",
    machineName: "build-box",
    scope: { cwd: "/srv/work", roots: [], pathStyle: "posix" },
    open: vi.fn(async () => {}),
    stat: vi.fn(async (_machine: string, path: string) => exists(path)),
  };
}

function reader(read: ImageReader["read"] = async () => MP4) {
  return { read: vi.fn(read) } satisfies ImageReader;
}

function mount(text: string, linkHost: FileLinkHost, imageReader: ImageReader) {
  return render(
    <ImageReaderProvider value={imageReader}>
      <FileLinkProvider sessionId="s-1" host={linkHost}>
        <MarkdownContent text={text} />
      </FileLinkProvider>
    </ImageReaderProvider>,
  );
}

let minted = 0;
beforeEach(() => {
  resetImageCache();
  resetVerifiedFiles();
  minted = 0;
  URL.createObjectURL = vi.fn(() => `blob:test/${++minted}`);
  URL.revokeObjectURL = vi.fn();
});
afterEach(() => {
  resetImageCache();
  resetVerifiedFiles();
  vi.unstubAllGlobals();
});

describe("a video an answer names", () => {
  it("plays after the paragraph once the machine confirms it, the words still a file link", async () => {
    const files = reader();
    const { container } = mount("Saved the playtest to out/playtest.mp4 for you.", host(), files);

    await waitFor(() => expect(container.querySelector("video[data-chat-video-element]")).not.toBeNull());
    expect(files.read).toHaveBeenCalledWith("m-1", "/srv/work/out/playtest.mp4");
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:test/1");
    expect(video.hasAttribute("autoplay")).toBe(false);
    // After the paragraph, not inside it, and the sentence reads as written.
    const paragraph = container.querySelector("[data-markdown] > p")!;
    expect(paragraph.textContent).toBe("Saved the playtest to out/playtest.mp4 for you.");
    expect(paragraph.querySelector("video")).toBeNull();
    expect(paragraph.nextElementSibling!.hasAttribute("data-cadre-video-mentions")).toBe(true);
    expect(paragraph.querySelector("[data-cadre-file-link='/srv/work/out/playtest.mp4']")).not.toBeNull();
  });

  it("draws nothing at all for a path that is not there, and reads nothing", async () => {
    const linkHost = host(() => false);
    const files = reader();
    const { container } = mount("It will be written to out/later.mp4 when the run ends.", linkHost, files);

    await waitFor(() => expect(linkHost.stat).toHaveBeenCalled());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelector("[data-cadre-video-mentions]")).toBeNull();
    expect(container.querySelector("[data-chat-video]")).toBeNull();
    expect(container.querySelector("[role=alert]")).toBeNull();
    expect(files.read).not.toHaveBeenCalled();
  });

  it("says a confirmed file it cannot read in one quiet line, never the error tile", async () => {
    const files = reader(async () => {
      throw new ImageLoadError("denied", "EACCES");
    });
    const { container } = mount("Recorded `out/x.mp4`.", host(), files);

    await waitFor(() => expect(container.querySelector("[data-chat-video-quiet]")).not.toBeNull());
    expect(container.querySelector("[data-chat-video-quiet]")!.textContent).toContain("No permission to read this video");
    expect(container.querySelector("[role=alert]")).toBeNull();
  });

  it("an explicit embed of a missing file still gets its error tile - that is the difference", async () => {
    const files = reader(async () => {
      throw Object.assign(new Error("ENOENT: gone"), { code: "ENOENT" });
    });
    const { container } = mount("![run](out/gone.mp4)", host(), files);
    await waitFor(() => expect(container.querySelector("[data-chat-video=error] [role=alert]")).not.toBeNull());
    expect(container.querySelector("[data-cadre-video-mentions]")).toBeNull();
  });

  it("one player for a file named twice and embedded once", async () => {
    const { container } = mount("Saved out/a.mp4.\n\n![a](out/a.mp4)\n\nAgain: `./out/a.mp4`", host(), reader());
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(container.querySelectorAll("video")).toHaveLength(1);
    expect(container.querySelector("[data-cadre-video-mentions]")).toBeNull();
  });

  it("reads nothing until the player's place is on screen", async () => {
    let report: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          report = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const files = reader();
    const { container } = mount("Saved out/playtest.mp4", host(), files);
    await waitFor(() => expect(container.querySelector("[data-chat-video=pending]")).not.toBeNull());
    await waitFor(() => expect(report).toBeDefined());
    expect(files.read).not.toHaveBeenCalled();

    act(() => report!([{ isIntersecting: true }]));
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    expect(files.read).toHaveBeenCalledTimes(1);
  });

  it("caps the players per message and collapses the rest into one button", async () => {
    const list = Array.from({ length: 5 }, (_, i) => `- out/clip${i}.mp4`).join("\n");
    const { container } = mount(list, host(), reader());
    await waitFor(() => expect(container.querySelectorAll("video")).toHaveLength(3));
    const more = container.querySelector<HTMLButtonElement>("[data-cadre-video-more]")!;
    expect(more.textContent).toBe("2 more videos");

    fireEvent.click(more);
    await waitFor(() => expect(container.querySelectorAll("video")).toHaveLength(5));
    expect(container.querySelector("[data-cadre-video-more]")).toBeNull();
  });

  it("draws nothing with no session behind the chat - an archive read in the page", () => {
    const { container } = render(<MarkdownContent text="Saved out/playtest.mp4" />);
    expect(container.querySelector("[data-cadre-video-mentions]")).toBeNull();
  });
});
