/**
 * The shared image cache: versions, invalidation and object-URL lifetime. Driven directly, with fake
 * timers, because every defect here is an ordering one that a component test would only hit by luck.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_CHAT_MEDIA_BYTES, MAX_IMAGE_BYTES } from "../markdown/images.js";
import {
  acquireImage,
  daemonImageReader,
  failureOf,
  ImageLoadError,
  pinned,
  resetImageCache,
  type ImageReader,
  type ImageSource,
} from "./source.js";

/** The workbench seam `daemonImageReader` stats through, held so a case can say what the file is. */
const seam = vi.hoisted(() => ({ stat: async (_path: string) => ({ size: 0, isDir: false, mtime: 1 }) }));
vi.mock("../../workbench/services.js", () => ({
  workbenchFileSystem: () => ({ stat: (path: string) => seam.stat(path), readFileBytes: async () => new Uint8Array([1]) }),
}));

const FILE: ImageSource = { kind: "file", machineId: "m", path: "/w/a.png", mime: "image/png" };

let minted: string[];
let revoked: string[];
beforeEach(() => {
  vi.useFakeTimers();
  resetImageCache();
  minted = [];
  revoked = [];
  URL.createObjectURL = vi.fn(() => {
    const url = `blob:t/${minted.length + 1}`;
    minted.push(url);
    return url;
  });
  URL.revokeObjectURL = vi.fn((url: string) => void revoked.push(url));
});
afterEach(() => {
  resetImageCache();
  vi.useRealTimers();
});

function reader(versions: string[]) {
  let at = 0;
  return {
    version: vi.fn(async () => versions[Math.min(at++, versions.length - 1)]!),
    read: vi.fn(async () => new Uint8Array([1])),
  } satisfies ImageReader;
}

describe("the image cache", () => {
  it("invalidating one version leaves another version's load alone", async () => {
    const r = reader(["A", "B"]);
    const a = acquireImage(FILE, r);
    const loadedA = await a.promise;
    const b = acquireImage(FILE, r);
    a.invalidate();
    const loadedB = await b.promise;
    expect(loadedB.version).toBe("B");
    expect(revoked).not.toContain(loadedB.url);
    expect(revoked).not.toContain(loadedA.url);
  });

  it("revokes an invalidated entry's URL when its last holder lets go", async () => {
    const r = reader(["A"]);
    const a = acquireImage(FILE, r);
    const { url } = await a.promise;
    a.invalidate();
    a.release();
    expect(revoked).toContain(url);
    // And the next acquire reads again rather than reusing the broken bytes.
    await acquireImage(FILE, r).promise;
    expect(r.read).toHaveBeenCalledTimes(2);
  });

  it("revokes an ordinary entry only after it has lingered unheld", async () => {
    const a = acquireImage(FILE, reader(["A"]));
    const { url } = await a.promise;
    a.release();
    expect(revoked).not.toContain(url);
    vi.advanceTimersByTime(31_000);
    expect(revoked).toContain(url);
  });

  it("a pinned acquire gets the version the tile drew, not the file's current one", async () => {
    const r = reader(["A", "B"]);
    const tile = acquireImage(FILE, r);
    const drawn = await tile.promise;
    const image = pinned({ key: "k", name: "a.png", source: FILE }, drawn);
    const lightbox = acquireImage(image.source, r);
    expect((await lightbox.promise).url).toBe(drawn.url);
    expect(r.version).toHaveBeenCalledTimes(1);
    expect(r.read).toHaveBeenCalledTimes(1);
  });
});

describe("how large a chat's media may be (#1376, #1377)", () => {
  it("reads a file past the inline 16 MiB ceiling: a long GIF or a recording is routine", async () => {
    vi.useRealTimers();
    const size = 20 * 1024 * 1024;
    expect(size).toBeGreaterThan(MAX_IMAGE_BYTES);
    seam.stat = async () => ({ size, isDir: false, mtime: 7 });
    await expect(daemonImageReader.version!("m", "/w/walk.gif")).resolves.toBe(`7:${size}`);
    const big: ImageReader = { read: async () => new Uint8Array(size) };
    const loaded = await acquireImage({ kind: "file", machineId: "m", path: "/w/walk.gif", mime: "image/gif" }, big).promise;
    expect(loaded.bytes?.byteLength).toBe(size);
  });

  it("refuses a file past the 64 MiB the daemon would serve, by its stat, before a byte moves", async () => {
    vi.useRealTimers();
    seam.stat = async () => ({ size: MAX_CHAT_MEDIA_BYTES + 1, isDir: false, mtime: 7 });
    const refused = daemonImageReader.version!("m", "/w/capture.webm");
    await expect(refused).rejects.toBeInstanceOf(ImageLoadError);
    await expect(refused).rejects.toMatchObject({ reason: "tooLarge" });
  });

  it("keeps a video's blob but not a second copy of its bytes", async () => {
    vi.useRealTimers();
    const r: ImageReader = { read: async () => new Uint8Array(8) };
    const video = await acquireImage({ kind: "file", machineId: "m", path: "/w/run.mp4", mime: "video/mp4" }, r).promise;
    expect(video.url).toMatch(/^blob:/);
    expect(video.bytes).toBeUndefined();
    const gif = await acquireImage({ kind: "file", machineId: "m", path: "/w/walk.gif", mime: "image/gif" }, r).promise;
    expect(gif.bytes?.byteLength).toBe(8); // an image keeps them, for the lightbox's download
  });

  it("names a read that timed out as the engine not answering, not as a broken file", () => {
    const timedOut = Object.assign(new Error("ETIMEDOUT: fs.readFile.result timed out for '/w/a.gif'"), { code: "ETIMEDOUT" });
    expect(failureOf(timedOut)).toBe("timedOut");
    // A seam that only writes the errno into the message says the same.
    expect(failureOf(new Error("ETIMEDOUT: fs.stat timed out"))).toBe("timedOut");
  });
});
