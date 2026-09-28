/**
 * The shared image cache: versions, invalidation and object-URL lifetime. Driven directly, with fake
 * timers, because every defect here is an ordering one that a component test would only hit by luck.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireImage, pinned, resetImageCache, type ImageReader, type ImageSource } from "./source.js";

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
