/**
 * An animated GIF in a chat turn gets a video's controls (follow-up to #1377): it plays, pauses,
 * seeks and loops on a canvas, starts paused under reduced motion, and falls back to the plain
 * animated `<img>` whenever the player cannot draw it - never to a broken tile.
 *
 * jsdom has no 2D canvas, so the context is a fake that records what was painted; the frames it is
 * handed are the real decoder's.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encodeGif } from "../../test-support/gifEncoder.js";
import { MarkdownContent } from "../markdown/Markdown.js";
import { FileLinkProvider, type FileLinkHost } from "../transcript/fileLinks.js";
import { GifPlayer } from "./ChatGif.js";
import { parseGif } from "./gif.js";
import { ImageReaderProvider, resetImageCache, type ImageReader } from "./source.js";

vi.mock("./openImageInPanel.js", () => ({ openImageInPanel: vi.fn(async () => {}) }));

/** Three 2x1 frames - red, green, blue - each up for 20 ms. */
function animated({ loop = true } = {}): Uint8Array {
  return encodeGif(
    2,
    1,
    [1, 2, 3].map((c) => ({ width: 2, height: 1, pixels: [c, c], delayCs: 2 })),
    { loop },
  );
}

const host: FileLinkHost = {
  machineId: "m-remote",
  machineName: "build-box",
  scope: { cwd: "/srv/work", roots: [{ kind: "project", path: "/srv/work" }], pathStyle: "posix" },
  open: vi.fn(async () => {}),
  stat: vi.fn(async () => true),
};

/** The colour last painted at the canvas's first pixel, as `[r, g, b]`. */
let painted: number[] = [];
let paints = 0;
let getContext: ReturnType<typeof vi.fn<[], CanvasRenderingContext2D | null>>;

function fakeContext(): CanvasRenderingContext2D {
  return {
    createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: (image: ImageData) => {
      paints += 1;
      painted = Array.from(image.data.subarray(0, 3));
    },
  } as unknown as CanvasRenderingContext2D;
}

function setReducedMotion(reduce: boolean) {
  window.matchMedia = vi.fn((query: string) => ({
    matches: reduce && query.includes("prefers-reduced-motion: reduce"),
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  resetImageCache();
  let minted = 0;
  URL.createObjectURL = vi.fn(() => `blob:test/${++minted}`);
  URL.revokeObjectURL = vi.fn();
  painted = [];
  paints = 0;
  getContext = vi.fn<[], CanvasRenderingContext2D | null>(() => fakeContext());
  HTMLCanvasElement.prototype.getContext = getContext as unknown as HTMLCanvasElement["getContext"];
  setReducedMotion(false);
});

afterEach(() => {
  vi.useRealTimers();
  resetImageCache();
});

function mount(text: string, bytes: Uint8Array) {
  const reader: ImageReader = { read: vi.fn(async () => bytes) };
  return render(
    <ImageReaderProvider value={reader}>
      <FileLinkProvider sessionId="s-1" host={host}>
        <MarkdownContent text={text} />
      </FileLinkProvider>
    </ImageReaderProvider>,
  );
}

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];

function player(container: HTMLElement): HTMLElement {
  return container.querySelector<HTMLElement>("[data-chat-gif]")!;
}

describe("an animated GIF in a chat turn", () => {
  it("starts at frame one with the new defaults when the animation changes", async () => {
    setReducedMotion(true);
    const original = animated();
    const replacement = encodeGif(3, 1, [1, 2].map((color) => ({
      width: 3, height: 1, pixels: [color, color, color], delayCs: 2,
    })), { loop: false });
    const props = {
      label: "walk", size: "inline" as const, onOpen: () => {},
      fallback: <span>Fallback image</span>,
    };
    const { container, rerender } = render(<GifPlayer {...props} bytes={original} gif={parseGif(original)} />);
    expect(container.querySelector("[data-chat-image-open]")?.getAttribute("title")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(player(container).dataset.chatGif).toBe("playing");
    fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "2" } });
    expect(painted).toEqual(BLUE);

    rerender(<GifPlayer {...props} bytes={replacement} gif={parseGif(replacement)} />);

    expect(player(container).dataset.chatGif).toBe("paused");
    expect(screen.getByRole("slider", { name: "Seek" }).getAttribute("aria-valuetext")).toBe("Frame 1 of 2");
    expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-pressed")).toBe("false");
    expect(screen.getByRole("img", { name: "walk" }).getAttribute("width")).toBe("3");
    expect(painted).toEqual(RED);
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 60)));
    expect(player(container).dataset.chatGifFrame).toBe("0");
  });

  it("tries the canvas again when a replacement follows a failed animation", () => {
    setReducedMotion(true);
    getContext.mockReturnValueOnce(null);
    const original = animated();
    const replacement = animated({ loop: false });
    const props = {
      label: "walk", size: "inline" as const, onOpen: () => {},
      fallback: <span>Fallback image</span>,
    };
    const { rerender } = render(<GifPlayer {...props} bytes={original} gif={parseGif(original)} />);
    expect(screen.getByText("Fallback image")).toBeTruthy();
    rerender(<GifPlayer {...props} bytes={replacement} gif={parseGif(replacement)} />);
    expect(screen.queryByText("Fallback image")).toBeNull();
    expect(screen.getByRole("img", { name: "walk" }).tagName).toBe("CANVAS");
    expect(painted).toEqual(RED);
  });

  it("plays on a canvas with play/pause, seek, loop and open-larger controls", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { container } = mount("![walk](out/walk.gif)", animated());
    // Flush the async image load without advancing the GIF's first frame.
    await act(async () => {});

    // The picture is labelled, and the plain <img> is gone.
    expect(screen.getByRole("img", { name: "walk" }).tagName).toBe("CANVAS");
    expect(container.querySelector("[data-chat-image-img]")).toBeNull();
    expect(painted).toEqual(RED);

    // Every control is a named, focusable element.
    expect(screen.getByRole("button", { name: "Pause" })).toBeTruthy();
    const seek = screen.getByRole("slider", { name: "Seek" });
    expect(seek.getAttribute("aria-valuetext")).toBe("Frame 1 of 3");
    expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.getAllByRole("button", { name: "Open walk larger" })).toHaveLength(2);

    // It plays: the frame advances on the GIF's own clock.
    act(() => vi.advanceTimersByTime(19));
    expect(painted).toEqual(RED);
    act(() => vi.advanceTimersByTime(1));
    expect(painted).toEqual(GREEN);
    act(() => vi.advanceTimersByTime(20));
    expect(painted).toEqual(BLUE);
  });

  it("pauses, and seeks to a frame while paused", async () => {
    const { container } = mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(container.querySelector("[data-chat-gif]")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(player(container).dataset.chatGif).toBe("paused");
    const frozen = player(container).dataset.chatGifFrame;
    await new Promise((r) => setTimeout(r, 80));
    expect(player(container).dataset.chatGifFrame).toBe(frozen);

    fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "2" } });
    expect(painted).toEqual(BLUE);
    fireEvent.change(screen.getByRole("slider", { name: "Seek" }), { target: { value: "0" } });
    expect(painted).toEqual(RED);
    expect(screen.getByRole("slider", { name: "Seek" }).getAttribute("aria-valuetext")).toBe("Frame 1 of 3");
  });

  it("stops on the last frame when Loop is off, and Play starts it over", async () => {
    const { container } = mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(container.querySelector("[data-chat-gif]")).not.toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Loop" }));
    expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-pressed")).toBe("false");

    await waitFor(() => expect(player(container).dataset.chatGif).toBe("paused"));
    expect(player(container).dataset.chatGifFrame).toBe("2");
    expect(painted).toEqual(BLUE);

    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    expect(player(container).dataset.chatGif).toBe("playing");
    expect(painted).toEqual(RED);
  });

  it("follows the file's own loop flag for where the Loop toggle starts", async () => {
    mount("![once](out/once.gif)", animated({ loop: false }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Loop" }).getAttribute("aria-pressed")).toBe("false"));
  });

  it("starts paused on its first frame when the system asks for reduced motion", async () => {
    setReducedMotion(true);
    const { container } = mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(container.querySelector("[data-chat-gif]")).not.toBeNull());
    expect(player(container).dataset.chatGif).toBe("paused");
    await new Promise((r) => setTimeout(r, 80));
    expect(player(container).dataset.chatGifFrame).toBe("0");
    expect(painted).toEqual(RED);
    // And plays when asked.
    fireEvent.click(screen.getByRole("button", { name: "Play" }));
    await waitFor(() => expect(painted).toEqual(GREEN));
  });

  it("opens the lightbox from the picture, as an image tile does", async () => {
    mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(screen.getByRole("img", { name: "walk" })).toBeTruthy());
    fireEvent.click(screen.getAllByRole("button", { name: "Open walk larger" })[0]!);
    await waitFor(() => expect(document.querySelector("[data-image-lightbox]")).not.toBeNull());
  });

  it("needs no WebCodecs ImageDecoder", async () => {
    // Absent in WKWebView and WebKitGTK; the player is this app's own decoder.
    expect("ImageDecoder" in globalThis).toBe(false);
    const { container } = mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(container.querySelector("[data-chat-gif-canvas]")).not.toBeNull());
  });
});

describe("a GIF the player does not take stays a plain image", () => {
  it("a static, single-frame GIF: no controls", async () => {
    const still = encodeGif(2, 1, [{ width: 2, height: 1, pixels: [1, 1] }], { loop: false });
    const { container } = mount("![logo](out/logo.gif)", still);
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(container.querySelector("[data-chat-gif]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
  });

  it("bytes that do not index as a GIF: the <img>, whose own onError says if they are broken", async () => {
    const { container } = mount("![walk](out/walk.gif)", new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]));
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(container.querySelector("[data-chat-gif]")).toBeNull();
  });

  it("a canvas past the player's size cap: the <img>, rather than three huge buffers", async () => {
    const huge = encodeGif(4000, 4000, [1, 2].map((c) => ({ width: 1, height: 1, pixels: [c] })));
    const { container } = mount("![walk](out/walk.gif)", huge);
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(container.querySelector("[data-chat-gif]")).toBeNull();
  });

  it("a GIF whose frame data does not decode: the <img>, not a blank canvas", async () => {
    const bytes = animated();
    // The second frame's minimum code size, made impossible.
    const { parseGif } = await import("./gif.js");
    bytes[parseGif(bytes).frames[1]!.dataStart] = 12;
    const { container } = mount("![walk](out/walk.gif)", bytes);
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull(), { timeout: 2_000 });
    expect(container.querySelector("[data-chat-gif]")).toBeNull();
  });

  it("a webview that gives no 2D canvas: the animated <img>, not a blank tile", async () => {
    getContext.mockImplementation(() => null);
    const { container } = mount("![walk](out/walk.gif)", animated());
    await waitFor(() => expect(container.querySelector("[data-chat-image-img]")).not.toBeNull());
    expect(container.querySelector("[data-chat-gif]")).toBeNull();
    expect(container.querySelector("img")!.getAttribute("src")).toBe("blob:test/1");
    expect(container.querySelector("[data-chat-image]")!.getAttribute("data-chat-image")).toBe("ready");
  });

  it("decodes nothing while the tile is off screen", async () => {
    let report: ((entries: { isIntersecting: boolean }[]) => void) | undefined;
    const observe = vi.fn();
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
          report = callback;
        }
        observe = observe;
        disconnect() {}
      },
    );
    try {
      const { container } = mount("![walk](out/walk.gif)", animated());
      await waitFor(() => expect(observe).toHaveBeenCalled());
      act(() => report!([{ isIntersecting: false }]));
      const before = paints;
      await new Promise((r) => setTimeout(r, 80));
      expect(paints).toBe(before);
      // Still "playing" - it resumes when scrolled back - but its clock is stopped.
      expect(player(container).dataset.chatGif).toBe("playing");
      act(() => report!([{ isIntersecting: true }]));
      await waitFor(() => expect(paints).toBeGreaterThan(before));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
