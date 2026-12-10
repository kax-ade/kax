/**
 * Images in a chat: read from the session's machine through the reader seam, drawn as a tile that
 * says what went wrong when it cannot be, and opened larger in a lightbox or in a tab.
 *
 * The reader is injected (`ImageReaderProvider`) the way `fileLinks.test.tsx` injects its host, so
 * "a remote machine" here is a fake whose calls we can see: every byte a tile draws went through it.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MarkdownContent } from "../markdown/Markdown.js";
import { FileLinkProvider, type FileLinkHost } from "../transcript/fileLinks.js";
import { TurnSummary } from "../transcript/TurnSummary.js";
import type { Round } from "../transcript/rounds.js";
import { ImageStrip } from "./ChatImages.js";
import { ImageLoadError, ImageReaderProvider, resetImageCache, type GalleryImage, type ImageReader } from "./source.js";

vi.mock("./openImageInPanel.js", () => ({ openImageInPanel: vi.fn(async () => {}) }));
const { openImageInPanel } = await import("./openImageInPanel.js");

const PNG = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function host(overrides: Partial<FileLinkHost> = {}): FileLinkHost {
  return {
    machineId: "m-remote",
    machineName: "build-box",
    scope: { cwd: "/srv/work", roots: [{ kind: "project", path: "/srv/work" }], pathStyle: "posix" },
    open: vi.fn(async () => {}),
    stat: vi.fn(async () => true),
    ...overrides,
  };
}

function readerOf(read: ImageReader["read"]) {
  const mock = vi.fn(read);
  return { read: mock } satisfies ImageReader;
}

let minted = 0;
beforeEach(() => {
  resetImageCache();
  minted = 0;
  URL.createObjectURL = vi.fn(() => `blob:test/${++minted}`);
  URL.revokeObjectURL = vi.fn();
  vi.mocked(openImageInPanel).mockClear();
});

afterEach(() => {
  resetImageCache();
});

function mountMarkdown(text: string, reader: ImageReader, linkHost: FileLinkHost = host()) {
  return render(
    <ImageReaderProvider value={reader}>
      <FileLinkProvider sessionId="s-1" host={linkHost}>
        <MarkdownContent text={text} />
      </FileLinkProvider>
    </ImageReaderProvider>,
  );
}

describe("a markdown image in a chat turn", () => {
  it("reads a local path from the session's machine through the daemon, never file://", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("Here it is:\n\n![the chart](out/chart.png)", reader);

    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    // Resolved against the session's cwd, on the session's machine.
    expect(reader.read).toHaveBeenCalledWith("m-remote", "/srv/work/out/chart.png");
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("blob:test/1");
    expect(img.getAttribute("alt")).toBe("the chart");
    expect(container.innerHTML).not.toContain("file:");
  });

  it("draws a permission refusal as an error tile, not a broken image", async () => {
    const reader = readerOf(async () => {
      throw Object.assign(new Error("EACCES: denied: outside every granted root"), { code: "EACCES" });
    });
    const { container } = mountMarkdown("![](/etc/secret.png)", reader);

    await waitFor(() => expect(container.querySelector("[data-chat-image=error]")).not.toBeNull());
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain("No permission to read this image on build-box");
  });

  it("normalizes a relative path that climbs out of the cwd, and leaves the decision to the daemon", async () => {
    // No lexical containment here - an absolute path is accepted just the same, so refusing `..`
    // would guard nothing. What reaches the daemon is the normalized path, which its authorizer
    // checks against the viewer's roots after `realpath`.
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![](../../home/me/pic.png)", reader);
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledWith("m-remote", "/home/me/pic.png");
  });

  it("reads nothing without a session behind the transcript", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = render(
      <ImageReaderProvider value={reader}>
        <MarkdownContent text="![](/tmp/a.png)" />
      </ImageReaderProvider>,
    );
    await waitFor(() => expect(container.querySelector("[data-markdown-image]")).not.toBeNull());
    expect(reader.read).not.toHaveBeenCalled();
  });

  it("still asks before fetching a remote image", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![](https://tracker.example/pixel.png)", reader);
    await waitFor(() => expect(container.querySelector("[data-markdown-image]")).not.toBeNull());
    expect(container.querySelector("[data-markdown-image]")?.textContent).toContain("load from tracker.example");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(reader.read).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("reads a Windows path and a path with spaces, which react-markdown percent-encodes first", async () => {
    const reader = readerOf(async () => PNG);
    const windows = host({ scope: { cwd: "C:/work", roots: [], pathStyle: "windows" } });
    const { container } = mountMarkdown("![](C:\\work\\shot.png)\n\n![](<out/my chart.png>)", reader, windows);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(2));
    expect(reader.read).toHaveBeenCalledWith("m-remote", "C:/work/shot.png");
    expect(reader.read).toHaveBeenCalledWith("m-remote", "C:/work/out/my chart.png");
  });

  it("draws bytes that do not decode as an error tile, not a broken image", async () => {
    const reader = readerOf(async () => new Uint8Array([1, 2, 3]));
    const { container } = mountMarkdown("![](/srv/work/not-really.png)", reader);
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    fireEvent.error(container.querySelector("[data-chat-image-img]")!);
    await waitFor(() => expect(container.querySelector("[data-chat-image=error]")).not.toBeNull());
    expect(container.querySelector("img")).toBeNull();
  });

  it("reads a rewritten file again, keyed on its version rather than its path alone", async () => {
    let version = "1:10";
    const reader = { version: vi.fn(async () => version), read: vi.fn(async () => PNG) } satisfies ImageReader;
    const first = mountMarkdown("![](/srv/work/chart.png)", reader);
    await waitFor(() => expect(first.container.querySelector("[data-chat-image-img]")).not.toBeNull());
    // Still on screen when a later turn rewrites the same file.
    version = "2:12";
    const second = mountMarkdown("![](/srv/work/chart.png)", reader);
    await waitFor(() => expect(second.container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledTimes(2);
    expect(second.container.querySelector("img")?.getAttribute("src")).not.toBe(
      first.container.querySelector("img")?.getAttribute("src"),
    );
    // And an unchanged file is not read again.
    const third = mountMarkdown("![](/srv/work/chart.png)", reader);
    await waitFor(() => expect(third.container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledTimes(2);
  });

  it("reads a file shown twice once", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![](/a.png)\n\n![](/a.png)", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(2));
    expect(reader.read).toHaveBeenCalledTimes(1);
  });
});

function gallery(): GalleryImage[] {
  return ["one.png", "two.png", "three.png"].map((name) => ({
    key: name,
    name,
    machineName: "build-box",
    source: { kind: "file", machineId: "m-remote", path: `/srv/work/${name}`, mime: "image/png" },
  }));
}

function mountStrip(images = gallery(), reader: ImageReader = readerOf(async () => PNG)) {
  return render(
    <ImageReaderProvider value={reader}>
      <ImageStrip images={images} label="Images from this turn" />
    </ImageReaderProvider>,
  );
}

describe("the lightbox", () => {
  it("opens larger on a click, walks the turn's images with the arrow keys, and closes on Escape", async () => {
    const { container } = mountStrip();
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));

    fireEvent.click(screen.getByRole("button", { name: "Open two.png larger" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("two.png");
    expect(dialog.textContent).toContain("2 of 3");
    await waitFor(() => expect(document.querySelector("[data-lightbox-image]")).not.toBeNull());

    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByRole("dialog").textContent).toContain("3 of 3");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowRight" });
    expect(screen.getByRole("dialog").textContent).toContain("1 of 3");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
    expect(screen.getByRole("dialog").textContent).toContain("3 of 3");

    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("closes on a click beside the image", async () => {
    const { container } = mountStrip();
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "Open one.png larger" }));
    await screen.findByRole("dialog");
    fireEvent.click(document.querySelector("[data-lightbox-stage]")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("toggles between fitted and actual size", async () => {
    const { container } = mountStrip();
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));
    fireEvent.click(screen.getByRole("button", { name: "Open one.png larger" }));
    await waitFor(() => expect(document.querySelector("[data-lightbox-image]")).not.toBeNull());
    expect(document.querySelector("[data-lightbox-image]")?.getAttribute("data-lightbox-zoom")).toBe("fit");
    fireEvent.click(screen.getByRole("button", { name: "Actual size" }));
    expect(document.querySelector("[data-lightbox-image]")?.getAttribute("data-lightbox-zoom")).toBe("actual");
  });

  it("opens the image in a new tab from the lightbox and from the tile", async () => {
    const images = gallery();
    const { container } = mountStrip(images);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));

    fireEvent.click(container.querySelectorAll<HTMLElement>("[data-chat-image-panel]")[2]!);
    expect(openImageInPanel).toHaveBeenLastCalledWith(images[2]);

    fireEvent.click(screen.getByRole("button", { name: "Open one.png larger" }));
    await screen.findByRole("dialog");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Open in new tab" }));
    });
    expect(openImageInPanel).toHaveBeenLastCalledWith(images[0]);
    // The panel is the other destination, not an addition to the lightbox.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("offers a retry for a machine that was not reachable, and the retry reads again", async () => {
    let fail = true;
    const reader = readerOf(async () => {
      if (fail) throw new ImageLoadError("unavailable", "offline");
      return PNG;
    });
    const { container } = mountStrip(gallery().slice(0, 1), reader);
    await waitFor(() => expect(container.querySelector("[data-chat-image=error]")).not.toBeNull());
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledTimes(2);
  });
});

function roundWith(images: Round["images"]): Round {
  return {
    key: "r1",
    promptId: "u1",
    prompt: "draw it",
    subagentCallIds: [],
    messageIds: ["u1", "a1"],
    agentMessageIds: ["a1"],
    tailMessageId: "a1",
    closingMessageId: undefined,
    toolCalls: 1,
    toolCallIds: [],
    promptEventIndex: undefined,
    failed: false,
    outcome: "done",
    startedAt: undefined,
    endedAt: undefined,
    hasIntermediate: true,
    collapsible: true,
    images,
  };
}

describe("consecutive images in one answer (#1381)", () => {
  const rowOf = (container: HTMLElement) => container.querySelector("[data-markdown] [data-image-strip]");

  it("lays images in separate paragraphs side by side in one row, sharing one lightbox", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown(
      "Three angles:\n\n![front](out/front.png)\n\n![side](out/side.png)\n\n![back](out/back.png)\n\nDone.",
      reader,
    );
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));

    const row = rowOf(container);
    expect(row).not.toBeNull();
    expect(row!.getAttribute("role")).toBe("group");
    expect(row!.getAttribute("aria-label")).toBe("Images in this answer");
    expect(row!.className).toContain("flex-wrap");
    expect(row!.querySelectorAll("[data-chat-image]")).toHaveLength(3);
    // The prose around the run is untouched.
    expect(container.querySelectorAll("p")).toHaveLength(2);

    fireEvent.click(screen.getByRole("button", { name: "Open side larger" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toContain("2 of 3");
    fireEvent.keyDown(dialog, { key: "ArrowRight" });
    expect(screen.getByRole("dialog").textContent).toContain("back");
    expect(screen.getByRole("dialog").textContent).toContain("3 of 3");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "ArrowLeft" });
    expect(screen.getByRole("dialog").textContent).toContain("2 of 3");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("groups images on consecutive lines of one paragraph too", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![a](a.png)\n![b](b.png) ![c](c.png)", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));
    expect(rowOf(container)!.querySelectorAll("[data-chat-image]")).toHaveLength(3);
    expect(container.querySelector("br")).toBeNull();
  });

  it("keeps a video's own player in the row, and the lightbox walks only the images", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![one](one.png)\n\n![clip](clip.mp4)\n\n![two](two.png)", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(2));
    const row = rowOf(container)!;
    expect(row.querySelector("[data-chat-video]")).not.toBeNull();
    // In the author's order: image, video, image.
    expect([...row.children].map((tile) => (tile.hasAttribute("data-chat-video") ? "video" : "image"))).toEqual([
      "image",
      "video",
      "image",
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Open two larger" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("2 of 2");
  });

  it("groups reference-style images with inline ones", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![a][one]\n\n![b](b.png)\n\n[one]: a.png", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(2));
    expect(rowOf(container)!.querySelectorAll("[data-chat-image]")).toHaveLength(2);
  });

  it("draws the same file twice as two tiles, each its own place in the lightbox", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![x](a.png)\n\n![y](a.png)\n\n![z](<a.png#1>)", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));
    expect(errors.mock.calls.flat().join(" ")).not.toContain("same key");
    errors.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Open y larger" }));
    expect((await screen.findByRole("dialog")).textContent).toContain("2 of 3");
  });

  it("leaves a lone image, and an image in a sentence, where they are", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = mountMarkdown("![solo](solo.png)\n\nSee ![inline](inline.png) and ![more](more.png) here.", reader);
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(3));
    expect(rowOf(container)).toBeNull();
  });

  it("does not group images in a document, whose author lays it out", () => {
    const { container } = render(<MarkdownContent variant="document" text={"![a](a.png)\n\n![b](b.png)"} />);
    expect(container.querySelector("cadre-image-row, [data-image-strip]")).toBeNull();
    expect(container.querySelectorAll("p")).toHaveLength(2);
  });
});

describe("the per-turn summary", () => {
  it("shows the turn's generated images as a strip, read from the session's machine", async () => {
    const reader = readerOf(async () => PNG);
    const { container } = render(
      <ImageReaderProvider value={reader}>
        <FileLinkProvider sessionId="s-1" host={host()}>
          <TurnSummary
            round={roundWith([
              { kind: "file", key: "file:/srv/work/a.png", path: "/srv/work/a.png", name: "a.png" },
              { kind: "inline", key: "inline:c:1", mime: "image/png", base64: "iVBORw0KGgo=", name: "shot #1" },
            ])}
            sessionId="s-1"
            running={false}
          />
        </FileLinkProvider>
      </ImageReaderProvider>,
    );
    await waitFor(() => expect(container.querySelectorAll("[data-chat-image-img]")).toHaveLength(2));
    expect(container.querySelector("[data-turn-summary-section=images]")?.textContent).toContain("2 images");
    // Only the file went to the machine; the inline block carried its own bytes.
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.read).toHaveBeenCalledWith("m-remote", "/srv/work/a.png");
  });

  it("draws nothing at all for a turn that produced no images", () => {
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host()}>
        <TurnSummary round={roundWith([])} sessionId="s-1" running={false} />
      </FileLinkProvider>,
    );
    expect(container.querySelector("[data-turn-summary]")?.childElementCount).toBe(0);
  });
});

describe("a video or GIF in a chat turn (#1377)", () => {
  const VIDEO = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);

  it("plays a video path in place: a <video> with controls over a blob: of the machine's bytes", async () => {
    const reader = readerOf(async () => VIDEO);
    const { container } = mountMarkdown("The playtest:\n\n![playtest](out/run.mp4)", reader);

    await waitFor(() => expect(container.querySelector("[data-chat-video=ready]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledWith("m-remote", "/srv/work/out/run.mp4");
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("blob:test/1");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("autoplay")).toBe(false);
    expect(video.getAttribute("aria-label")).toBe("Video: playtest");
    // Typed by the allowlist, never by the file: the blob the element plays is `video/mp4`.
    const blob = vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob;
    expect(blob.type).toBe("video/mp4");
    // Not an image tile, and not the inert placeholder a non-image `src` used to be.
    expect(container.querySelector("[data-chat-image]")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("loops only when asked, and says so on the toggle", async () => {
    const { container } = mountMarkdown("![run](C:\\\\work\\\\run.webm)", readerOf(async () => VIDEO), host({
      scope: { cwd: "C:\\work", roots: [{ kind: "project", path: "C:\\work" }], pathStyle: "windows" },
    }));
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    const video = container.querySelector("video")!;
    const toggle = screen.getByRole("button", { name: "Loop" });
    expect(video.loop).toBe(false);
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    fireEvent.click(toggle);
    expect(video.loop).toBe(true);
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(toggle);
    expect(video.loop).toBe(false);
  });

  it("draws a codec the webview cannot decode as an unplayable tile, not a black box", async () => {
    const { container } = mountMarkdown("![clip](out/clip.mov)", readerOf(async () => VIDEO));
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    fireEvent.error(container.querySelector("video")!);
    await waitFor(() => expect(container.querySelector("[data-chat-video=error]")).not.toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("This video cannot be played here");
    // A second read would decode no better.
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("says 'video', not 'image', when a video cannot be read", async () => {
    const reader = readerOf(async () => {
      throw Object.assign(new Error("ENOENT: no such file"), { code: "ENOENT" });
    });
    const { container } = mountMarkdown("![run](out/gone.mp4)", reader);
    await waitFor(() => expect(container.querySelector("[data-chat-video=error]")).not.toBeNull());
    expect(screen.getByRole("alert").textContent).toContain("Video not found on build-box");
  });

  it("lets go of a video's blob as soon as it fails to decode", async () => {
    const { container } = mountMarkdown("![clip](out/clip.webm)", readerOf(async () => VIDEO));
    await waitFor(() => expect(container.querySelector("video")).not.toBeNull());
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    fireEvent.error(container.querySelector("video")!);
    await waitFor(() => expect(container.querySelector("[data-chat-video=error]")).not.toBeNull());
    // Still mounted, as an error tile - and the blob is already gone.
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test/1");
  });

  it("draws a GIF as an image tile, which animates by itself", async () => {
    const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
    const { container } = mountMarkdown("![walk](out/walk.gif)", readerOf(async () => GIF));
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect((vi.mocked(URL.createObjectURL).mock.calls[0]![0] as Blob).type).toBe("image/gif");
    expect(container.querySelector("video")).toBeNull();
  });
});

describe("a read the engine did not answer (#1376)", () => {
  it("names the stuck engine instead of 'could not load', and offers a retry that reads again", async () => {
    let calls = 0;
    const reader = readerOf(async () => {
      calls += 1;
      if (calls === 1) {
        throw Object.assign(new Error("ETIMEDOUT: fs.readFile.result timed out for '/srv/work/out/walk.gif'"), { code: "ETIMEDOUT" });
      }
      return new Uint8Array([0x47, 0x49, 0x46]);
    });
    const { container } = mountMarkdown("![walk](out/walk.gif)", reader);

    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("The engine on build-box did not answer in time"));
    expect(screen.getByRole("alert").textContent).not.toContain("Could not load");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledTimes(2);
  });
});

describe("user-attached files rendered as thumbnails and debug fullText", () => {
  it("renders file-backed image attachments as thumbnails, non-image files as clickable chips, and hides full input until debug", async () => {
    const { TranscriptRuntimeProvider, TranscriptThread } = await import("../transcript/Transcript.js");
    const linkHost = host();
    const reader = readerOf(async () => PNG);
    const events = [
      {
        type: "session.event" as const,
        sessionId: "s-1",
        seq: 0,
        ts: "2026-12-10T08:37:03Z",
        event: {
          kind: "user_message" as const,
          data: {
            text: "fix this bug",
            fullText: "<USER_REQUEST>\nfix this bug\n</USER_REQUEST>\n<ADDITIONAL_METADATA>The user has uploaded 1 image(s)</ADDITIONAL_METADATA>",
            injected: [{ kind: "system_reminder", chars: 96 }],
            attachments: [
              { mediaType: "image/jpeg", path: "/srv/work/.user_uploaded/shot.jpg", name: "shot.jpg" },
              { mediaType: "application/pdf", path: "/srv/work/docs/spec.pdf", name: "spec.pdf" },
            ],
          },
        },
      },
    ];

    const { container, rerender } = render(
      <ImageReaderProvider value={reader}>
        <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="info">
          <FileLinkProvider sessionId="s-1" host={linkHost}>
            <TranscriptThread />
          </FileLinkProvider>
        </TranscriptRuntimeProvider>
      </ImageReaderProvider>,
    );

    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(reader.read).toHaveBeenCalledWith("m-remote", "/srv/work/.user_uploaded/shot.jpg");
    expect(container.textContent).not.toContain("full input sent to the model");

    const fileChip = container.querySelector<HTMLButtonElement>('[data-attached-file-path="/srv/work/docs/spec.pdf"]');
    expect(fileChip).not.toBeNull();
    expect(fileChip?.textContent).toBe("spec.pdf");
    expect(fileChip?.closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toBe("/srv/work/docs/spec.pdf");
    fireEvent.click(fileChip!);
    expect(linkHost.open).toHaveBeenCalledWith("m-remote", "/srv/work/docs/spec.pdf");

    // Switching to debug reveals the full input sent to the model disclosure.
    rerender(
      <ImageReaderProvider value={reader}>
        <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="debug">
          <FileLinkProvider sessionId="s-1" host={linkHost}>
            <TranscriptThread />
          </FileLinkProvider>
        </TranscriptRuntimeProvider>
      </ImageReaderProvider>,
    );
    await waitFor(() => expect(container.textContent).toContain("full input sent to the model"));
  });

  it("falls back to a file chip when a file-backed image attachment cannot resolve into a thumbnail", async () => {
    const { TranscriptRuntimeProvider, TranscriptThread } = await import("../transcript/Transcript.js");
    const linkHost = host();
    const reader = readerOf(async () => PNG);
    const events = [
      {
        type: "session.event" as const,
        sessionId: "s-1",
        seq: 0,
        ts: "2026-12-10T08:37:03Z",
        event: {
          kind: "user_message" as const,
          data: {
            text: "check clipboard image",
            // Extensionless `image/*` cannot be resolved to a concrete MIME by `useGalleryImages`.
            attachments: [{ mediaType: "image/*", path: "/srv/work/.clipboard/blob-1", name: "blob-1" }],
          },
        },
      },
    ];

    const { container } = render(
      <ImageReaderProvider value={reader}>
        <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="info">
          <FileLinkProvider sessionId="s-1" host={linkHost}>
            <TranscriptThread />
          </FileLinkProvider>
        </TranscriptRuntimeProvider>
      </ImageReaderProvider>,
    );

    expect(container.querySelector("[data-chat-image-img]")).toBeNull();
    const fallbackChip = container.querySelector<HTMLButtonElement>('[data-attached-file-path="/srv/work/.clipboard/blob-1"]');
    expect(fallbackChip).not.toBeNull();
    expect(fallbackChip?.textContent).toBe("blob-1");
  });
});
