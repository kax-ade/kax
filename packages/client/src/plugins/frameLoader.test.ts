import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeModules,
  isSelfContainedPluginDocument,
  planDocument,
  runLoader,
  PLUGIN_FRAME_DOCUMENT_MESSAGE,
  PLUGIN_FRAME_LOADED_MESSAGE,
  PLUGIN_FRAME_MAX_BYTES,
} from "./frameLoader.js";

const SELF_CONTAINED = '<html><body><div id="root"></div><script type="module">1</script></body></html>';

// jsdom has no blob URLs at all; the loader mints one per module and revokes it afterwards.
const created: string[] = [];
const revoked: string[] = [];
beforeEach(() => {
  created.length = 0;
  revoked.length = 0;
  vi.stubGlobal("URL", Object.assign(URL, {
    createObjectURL: vi.fn(() => {
      const url = `blob:test/${created.length}`;
      created.push(url);
      return url;
    }),
    revokeObjectURL: vi.fn((url: string) => {
      revoked.push(url);
    }),
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("isSelfContainedPluginDocument", () => {
  it("accepts an inline module script and refuses a document that still fetches one", () => {
    expect(isSelfContainedPluginDocument(SELF_CONTAINED)).toBe(true);
    expect(isSelfContainedPluginDocument('<script type="module" crossorigin src="/assets/entry.js"></script>')).toBe(false);
    expect(isSelfContainedPluginDocument('<script type="module">1</script><script src = "/x.js"></script>')).toBe(false);
    expect(isSelfContainedPluginDocument("<!DOCTYPE html><p>nothing</p>")).toBe(false);
    expect(isSelfContainedPluginDocument('<script type="module"></script>')).toBe(false);
  });
});

describe("planDocument", () => {
  const ok = { type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: SELF_CONTAINED };

  it("runs a self-contained document", () => {
    expect(planDocument(ok)).toEqual({ kind: "run", html: SELF_CONTAINED });
  });

  it("refuses a document that fetches a script, whatever the spacing", () => {
    expect(planDocument({ ...ok, html: '<script type="module" src="/x.js"></script>' })).toEqual({ kind: "refuse", reason: "document fetches a script" });
    expect(planDocument({ ...ok, html: `${SELF_CONTAINED}<SCRIPT SRC = "/x.js"></SCRIPT>` }).kind).toBe("refuse");
  });

  it("refuses a document with no module script", () => {
    expect(planDocument({ ...ok, html: "<html></html>" })).toEqual({ kind: "refuse", reason: "document has no module script" });
    expect(planDocument({ ...ok, html: '<script>plain()</script>' }).kind).toBe("refuse");
  });

  it("refuses anything that is not a document message", () => {
    expect(planDocument({ ...ok, type: "other" })).toEqual({ kind: "refuse", reason: "not a document message" });
    expect(planDocument({ type: PLUGIN_FRAME_DOCUMENT_MESSAGE })).toEqual({ kind: "refuse", reason: "no html" });
    expect(planDocument({ type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: 42 }).kind).toBe("refuse");
    expect(planDocument(null)).toEqual({ kind: "refuse", reason: "not a message" });
    expect(planDocument("string").kind).toBe("refuse");
    expect(planDocument(undefined).kind).toBe("refuse");
  });

  it("refuses a document over 32 MiB and accepts one exactly at the cap", () => {
    expect(PLUGIN_FRAME_MAX_BYTES).toBe(32 * 1024 * 1024);
    const filler = "x".repeat(PLUGIN_FRAME_MAX_BYTES - SELF_CONTAINED.length);
    expect(planDocument({ ...ok, html: SELF_CONTAINED + filler }).kind).toBe("run");
    expect(planDocument({ ...ok, html: `${SELF_CONTAINED + filler}x` })).toEqual({ kind: "refuse", reason: "document too large" });
  });

  it("measures the cap in UTF-8 bytes, not string length", () => {
    // Three bytes per character: a document of a third the cap in characters is right at it in bytes.
    const room = PLUGIN_FRAME_MAX_BYTES - SELF_CONTAINED.length;
    const filler = "中".repeat(Math.floor(room / 3)) + "x".repeat(room % 3);
    expect(new TextEncoder().encode(SELF_CONTAINED + filler).byteLength).toBe(PLUGIN_FRAME_MAX_BYTES);
    expect(planDocument({ ...ok, html: SELF_CONTAINED + filler }).kind).toBe("run");
    // One more character is three more bytes and over, though the string is far shorter than the cap.
    const over = `${SELF_CONTAINED + filler}中`;
    expect(over.length).toBeLessThan(PLUGIN_FRAME_MAX_BYTES);
    expect(planDocument({ ...ok, html: over })).toEqual({ kind: "refuse", reason: "document too large" });
  });
});

function parse(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

/** jsdom's `Blob` has no `.text()`; `FileReader` is the one reader it does implement. */
function blobText(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

async function settled(): Promise<void> {
  for (let i = 0; i < 8; i += 1) await Promise.resolve();
}

describe("executeModules", () => {
  it("imports each module script in document order, removes it, and answers the count", async () => {
    const doc = parse('<html><body><script type="module">first()</script><p>keep</p><script type="module">second()</script><script>plain()</script></body></html>');
    const seen: string[] = [];
    const importer = vi.fn(async (url: string) => {
      seen.push(url);
    });
    expect(await executeModules(doc, importer)).toBe(2);
    expect(seen).toEqual(created);
    expect(created).toHaveLength(2);
    expect(revoked).toEqual(created);
    // The blobs carry each script's text, in order.
    const blobs = (URL.createObjectURL as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as Blob);
    expect(await Promise.all(blobs.map(blobText))).toEqual(["first()", "second()"]);
    expect(blobs.every((blob) => blob.type === "text/javascript")).toBe(true);
    expect(doc.querySelectorAll('script[type="module"]')).toHaveLength(0);
    expect(doc.querySelectorAll("script")).toHaveLength(1);
    expect(doc.querySelector("p")?.textContent).toBe("keep");
  });

  it("awaits each import before starting the next", async () => {
    const doc = parse('<script type="module">a</script><script type="module">b</script>');
    const order: string[] = [];
    let release: () => void = () => {};
    const importer = vi.fn((url: string) => {
      order.push(`start ${url}`);
      return new Promise<void>((resolve) => {
        release = () => {
          order.push(`end ${url}`);
          resolve();
        };
      });
    });
    const done = executeModules(doc, importer);
    await settled();
    expect(order).toEqual(["start blob:test/0"]);
    release();
    await settled();
    expect(order).toEqual(["start blob:test/0", "end blob:test/0", "start blob:test/1"]);
    release();
    expect(await done).toBe(2);
  });

  it("revokes the blob and rethrows when an import rejects, leaving the failed script in place", async () => {
    const doc = parse('<script type="module">a</script><script type="module">b</script>');
    const importer = vi.fn(async () => {
      throw new TypeError("refused");
    });
    await expect(executeModules(doc, importer)).rejects.toThrow("refused");
    expect(importer).toHaveBeenCalledTimes(1);
    expect(revoked).toEqual(["blob:test/0"]);
    expect(doc.querySelectorAll('script[type="module"]')).toHaveLength(2);
  });
});

/** A stand-in for the loader frame's window: its parent, its document, and the messages it receives. */
function fakeWindow() {
  const listeners: Array<(event: MessageEvent) => void> = [];
  const parent = { postMessage: vi.fn() };
  const doc = document.implementation.createHTMLDocument("loader");
  const win = {
    parent,
    document: doc,
    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") listeners.push(listener);
    },
  } as unknown as Window;
  const deliver = (data: unknown, source: unknown = parent): void => {
    for (const listener of listeners) listener({ data, source } as MessageEvent);
  };
  return { win, parent, doc, deliver };
}

describe("runLoader", () => {
  const document1 = { type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: '<html><body><p id="one">one</p><script type="module">one()</script></body></html>' };
  const document2 = { type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: '<html><body><p id="two">two</p><script type="module">two()</script></body></html>' };

  it("ignores a message whose source is not the parent", async () => {
    const { win, parent, doc, deliver } = fakeWindow();
    const importer = vi.fn(async () => {});
    runLoader(win, importer);
    deliver(document1, { postMessage: vi.fn() });
    await settled();
    expect(importer).not.toHaveBeenCalled();
    expect(parent.postMessage).not.toHaveBeenCalled();
    expect(doc.querySelector("#one")).toBeNull();
  });

  it("ignores a message the plan refuses, and stays open for the next", async () => {
    const { win, parent, doc, deliver } = fakeWindow();
    const importer = vi.fn(async () => {});
    runLoader(win, importer);
    deliver({ type: PLUGIN_FRAME_DOCUMENT_MESSAGE, html: '<script src="/x.js"></script>' });
    deliver({ type: "something-else", html: document1.html });
    await settled();
    expect(importer).not.toHaveBeenCalled();
    expect(parent.postMessage).not.toHaveBeenCalled();
    deliver(document1);
    await settled();
    expect(doc.querySelector("#one")?.textContent).toBe("one");
    expect(parent.postMessage).toHaveBeenCalledWith({ type: PLUGIN_FRAME_LOADED_MESSAGE }, "*");
  });

  it("executes the first document, posts loaded, and ignores a second document", async () => {
    const { win, parent, doc, deliver } = fakeWindow();
    const importer = vi.fn(async () => {});
    runLoader(win, importer);
    deliver(document1);
    await settled();
    expect(doc.querySelector("#one")?.textContent).toBe("one");
    expect(importer).toHaveBeenCalledTimes(1);
    expect(doc.querySelectorAll("script")).toHaveLength(0);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: PLUGIN_FRAME_LOADED_MESSAGE }, "*");

    deliver(document2);
    await settled();
    expect(doc.querySelector("#two")).toBeNull();
    expect(doc.querySelector("#one")?.textContent).toBe("one");
    expect(importer).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("takes the document the moment it is accepted: a second one arriving mid-execution is ignored too", async () => {
    const { win, parent, deliver } = fakeWindow();
    let release: () => void = () => {};
    const importer = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    runLoader(win, importer);
    deliver(document1);
    deliver(document2);
    await settled();
    expect(importer).toHaveBeenCalledTimes(1);
    release();
    await settled();
    expect(importer).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
  });

  it("posts loaded with the error's message when an import rejects", async () => {
    const { win, parent, deliver } = fakeWindow();
    const importer = vi.fn(async () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    runLoader(win, importer);
    deliver(document1);
    await settled();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: "Failed to fetch dynamically imported module" }, "*");
  });

  it("posts loaded with an error when setting the document itself throws, rather than staying silent", async () => {
    const { win, parent, doc, deliver } = fakeWindow();
    Object.defineProperty(doc.documentElement, "innerHTML", {
      configurable: true,
      set() {
        throw new Error("refused by the parser");
      },
    });
    const importer = vi.fn(async () => {});
    runLoader(win, importer);
    deliver(document1);
    await settled();
    expect(importer).not.toHaveBeenCalled();
    expect(parent.postMessage).toHaveBeenCalledTimes(1);
    expect(parent.postMessage).toHaveBeenCalledWith({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: "refused by the parser" }, "*");
  });

  it("stringifies a non-Error rejection", async () => {
    const { win, parent, deliver } = fakeWindow();
    const importer = vi.fn(async () => {
      throw "plain";
    });
    runLoader(win, importer);
    deliver(document1);
    await settled();
    expect(parent.postMessage).toHaveBeenCalledWith({ type: PLUGIN_FRAME_LOADED_MESSAGE, error: "plain" }, "*");
  });
});
