import { afterEach, describe, expect, it, vi } from "vitest";
import {
  chatImagePath,
  chatMediaMimeType,
  classifyImage,
  fetchRemoteImage,
  imageMimeType,
  keepsImageSrc,
  toDataUrl,
  videoMimeType,
  MAX_IMAGE_BYTES,
} from "./images.js";

/**
 * The classifier is where an image's fate is decided, so most of this file is about the third
 * answer - `inert` - and about the two ways a `src` could reach something it should not: a scheme
 * that is not the web, and a relative path that resolves onto a machine the document never named.
 */

const DOC = "cadre://machine-studio/c:/work/cadre/docs/BUDGETS.md";

describe("image classification", () => {
  it("resolves a relative src against the document's own URI", () => {
    expect(classifyImage("./flow.png", DOC)).toEqual({
      kind: "local",
      uri: "cadre://machine-studio/c:/work/cadre/docs/flow.png",
      mime: "image/png",
    });
    expect(classifyImage("img/flow.svg", DOC)).toMatchObject({
      uri: "cadre://machine-studio/c:/work/cadre/docs/img/flow.svg",
      mime: "image/svg+xml",
    });
  });

  /**
   * Traversal is *resolved*, not refused: `..` normalises away and the resulting path is handed to
   * the daemon's `FsAuthorizer`, which re-checks `realpath` against the granted roots. Refusing it
   * here would be a second, weaker check - and would also break the ordinary case of a shared
   * `assets/` directory one level up from `docs/`.
   */
  it("normalises traversal and leaves containment to the authorizer", () => {
    expect(classifyImage("../assets/logo.png", DOC)).toMatchObject({
      uri: "cadre://machine-studio/c:/work/cadre/assets/logo.png",
    });
    expect(classifyImage("../../../../etc/passwd.png", DOC)).toMatchObject({
      // Nothing is read here; the provider refuses this path because it is outside every root.
      uri: "cadre://machine-studio/etc/passwd.png",
    });
    // Percent-encoded traversal decodes to the same normalised path rather than to a literal name.
    expect(classifyImage("%2e%2e/logo.png", DOC)).toMatchObject({
      uri: "cadre://machine-studio/c:/work/cadre/logo.png",
    });
  });

  it("refuses to leave the document's own machine", () => {
    expect(classifyImage("cadre://other-machine/c:/secrets.png", DOC)).toEqual({ kind: "inert" });
    // Even the document's own machine, written absolutely: an agent-authored `cadre:` URI names a
    // machine, and a document's images are the document's, not an address book.
    expect(classifyImage(`cadre://machine-studio/c:/work/cadre/docs/flow.png`, DOC)).toEqual({ kind: "inert" });
  });

  /**
   * A network-path reference says the same thing as the absolute URI above with the scheme left
   * implicit, so the two must agree - including for the document's *own* machine, which is the
   * case a scheme comparison alone would let through.
   */
  it("refuses a network-path reference, whichever authority it names", () => {
    expect(classifyImage("//other-machine/c:/secrets.png", DOC)).toEqual({ kind: "inert" });
    expect(classifyImage("//machine-studio/c:/secrets.png", DOC)).toEqual({ kind: "inert" });
  });

  /**
   * The invariant belongs here rather than in whoever supplies `baseUri`: with a web base, every
   * relative `src` would be "local" and read *without* a click, which is the exact opposite of
   * what the same URL written out in full gets.
   */
  it("only resolves a local image against a base a filesystem provider can read", () => {
    expect(classifyImage("./flow.png", "https://example.test/docs/README.md")).toEqual({ kind: "inert" });
    expect(classifyImage("./flow.png", "data:text/markdown,x")).toEqual({ kind: "inert" });
    expect(classifyImage("./flow.png", "cadre://m/c:/docs/a.md")).toMatchObject({ kind: "local" });
    // The other two schemes `markdownPane` will open a preview for.
    expect(classifyImage("./flow.png", "file:///work/docs/a.md")).toMatchObject({ kind: "local" });
    expect(classifyImage("./flow.png", "vscode-remote://host/work/a.md")).toMatchObject({ kind: "local" });
  });

  it("draws only extensions it has a MIME for", () => {
    expect(classifyImage("./notes.md", DOC)).toEqual({ kind: "inert" });
    expect(classifyImage("./secret", DOC)).toEqual({ kind: "inert" });
    expect(classifyImage("./id_ed25519", DOC)).toEqual({ kind: "inert" });
    expect(classifyImage("./flow.PNG", DOC)).toMatchObject({ mime: "image/png" });
    expect(classifyImage("./flow.png?v=2", DOC)).toMatchObject({ mime: "image/png" });
  });

  it("treats http and https as remote, and nothing else", () => {
    expect(classifyImage("https://example.test/pixel.png", DOC)).toEqual({
      kind: "remote",
      url: "https://example.test/pixel.png",
    });
    // No extension: a remote image's MIME comes from the response, not from the path.
    expect(classifyImage("http://example.test/i/9f2", DOC)).toMatchObject({ kind: "remote" });
  });

  /** The denylist from the spec, as image sources. Each is inert with or without a document URI. */
  it.each([
    "data:image/png;base64,iVBORw0KGgo=",
    "data:text/html,<script>alert(1)</script>",
    "blob:https://example.test/9f2",
    "javascript:alert(1)",
    "file:///etc/passwd",
    "command:workbench.action.terminal.new",
    "vscode://file/etc/passwd",
    "vscode-insiders://file/etc/passwd",
  ])("never draws %s", (src) => {
    expect(classifyImage(src, DOC)).toEqual({ kind: "inert" });
    expect(classifyImage(src, undefined)).toEqual({ kind: "inert" });
  });

  it("has no local case at all without a document URI - which is the chat surface", () => {
    expect(classifyImage("./flow.png")).toEqual({ kind: "inert" });
    expect(classifyImage("/c:/work/cadre/docs/flow.png")).toEqual({ kind: "inert" });
    // Remote still classifies, because it is gated by a click rather than by the surface.
    expect(classifyImage("https://example.test/a.png")).toMatchObject({ kind: "remote" });
  });

  it("ignores whitespace and an empty src", () => {
    expect(classifyImage("   ./flow.png  ", DOC)).toMatchObject({ kind: "local" });
    expect(classifyImage("", DOC)).toEqual({ kind: "inert" });
    expect(classifyImage("   ", DOC)).toEqual({ kind: "inert" });
  });
});

describe("mime types", () => {
  it("maps the extensions this app draws and nothing else", () => {
    expect(imageMimeType("a.png")).toBe("image/png");
    expect(imageMimeType("a.JPEG")).toBe("image/jpeg");
    expect(imageMimeType("a.svg")).toBe("image/svg+xml");
    expect(imageMimeType("a.exe")).toBeUndefined();
    expect(imageMimeType("a")).toBeUndefined();
  });

  it("maps the video extensions a chat plays (#1377), apart from the image ones", () => {
    expect(videoMimeType("run.mp4")).toBe("video/mp4");
    expect(videoMimeType("run.M4V")).toBe("video/mp4");
    expect(videoMimeType("run.webm")).toBe("video/webm");
    expect(videoMimeType("run.mov")).toBe("video/quicktime");
    expect(videoMimeType("run.ogv")).toBe("video/ogg");
    expect(videoMimeType("run.gif")).toBeUndefined(); // an image, animated as one
    expect(imageMimeType("run.mp4")).toBeUndefined();
    expect(chatMediaMimeType("walk.gif")).toBe("image/gif");
    expect(chatMediaMimeType("run.webm")).toBe("video/webm");
    expect(chatMediaMimeType("run.mkv")).toBeUndefined();
  });
});

describe("data urls", () => {
  it("encodes bytes as base64 with the mime it was given", () => {
    expect(toDataUrl(new Uint8Array([1, 2, 3]), "image/png")).toBe("data:image/png;base64,AQID");
  });

  it("refuses a payload past the ceiling instead of building a 20 MB string", () => {
    const huge = new Uint8Array(MAX_IMAGE_BYTES + 1);
    expect(() => toDataUrl(huge, "image/png")).toThrow(/ceiling/);
  });
});

describe("remote fetch, on click", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  interface StubResponse {
    ok?: boolean;
    status?: number;
    statusText?: string;
    headers?: Record<string, string>;
    body?: Uint8Array;
  }

  /**
   * No `body` on purpose: a response without a readable stream is the fallback path, and these
   * cases are about headers and MIME rather than about streaming. `arrayBufferCalls` records
   * whether the body was ever asked for, which is how "refused before reading" is asserted.
   */
  function stubFetch(response: StubResponse) {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      const result = {
        ok: response.ok ?? true,
        status: response.status ?? 200,
        statusText: response.statusText ?? "OK",
        headers: new Headers(response.headers ?? {}),
        arrayBufferCalls: 0,
        arrayBuffer: async () => {
          result.arrayBufferCalls += 1;
          return (response.body ?? new Uint8Array([1, 2, 3])).buffer;
        },
      };
      return result as unknown as Response & { arrayBufferCalls: number };
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  it("sends no credentials, no referrer, and refuses to follow a redirect", async () => {
    const fetchMock = stubFetch({ headers: { "content-type": "image/png" } });
    await expect(fetchRemoteImage("https://example.test/a.png")).resolves.toBe("data:image/png;base64,AQID");
    // The reader agreed to see the picture, not to tell its host who they are or where they saw
    // it - and not to have that host hand them on to another one. The button named *this* host;
    // `redirect: "error"` is what makes that name true.
    expect(fetchMock).toHaveBeenCalledWith("https://example.test/a.png", {
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
    });
  });

  it("passes an abort signal through, so an abandoned image stops downloading", async () => {
    const fetchMock = stubFetch({ headers: { "content-type": "image/png" } });
    const controller = new AbortController();
    await fetchRemoteImage("https://example.test/a.png", controller.signal);
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ signal: controller.signal });
  });

  it("takes the mime from the response when the URL has no extension", async () => {
    stubFetch({ headers: { "content-type": "image/webp; charset=binary" } });
    await expect(fetchRemoteImage("https://example.test/i/9f2")).resolves.toMatch(/^data:image\/webp;base64,/);
  });

  it("refuses a response that is not an image this app draws", async () => {
    stubFetch({ headers: { "content-type": "text/html" } });
    await expect(fetchRemoteImage("https://example.test/i/9f2")).rejects.toThrow(/not an image/);
  });

  /**
   * Nothing said what this is - no `Content-Type`, and a path with no extension to fall back on.
   *
   * The two cases above both *have* an answer (a declared type, or a declared non-image), so the
   * "no answer at all" branch was uncovered, and its failure is silent rather than loud: `mime` is
   * `undefined`, template interpolation makes that the literal string, and the reader is handed
   * `data:undefined;base64,...` - an `<img>` that renders as a broken chip with no explanation
   * instead of the "unavailable" state the refusal produces.
   */
  it("refuses a response that says nothing about its type, rather than emitting data:undefined", async () => {
    stubFetch({});
    await expect(fetchRemoteImage("https://example.test/i/9f2")).rejects.toThrow(/no content-type and no known extension/);
  });

  /**
   * The extension does not overrule the server. A `.png` in the path with `Content-Type:
   * text/html` is a server saying "this is not an image", and relabelling it would put whatever it
   * sent into a `data:image/png` URL on the strength of the filename an agent chose.
   */
  it("believes a declared non-image type even when the URL looks like a picture", async () => {
    stubFetch({ headers: { "content-type": "text/html" } });
    await expect(fetchRemoteImage("https://example.test/payload.svg")).rejects.toThrow(/not an image/);
    await expect(fetchRemoteImage("https://example.test/payload.png")).rejects.toThrow(/not an image/);
  });

  it("refuses a payload whose declared length is over the ceiling, before reading it", async () => {
    const fetchMock = stubFetch({
      headers: { "content-type": "image/png", "content-length": String(MAX_IMAGE_BYTES + 1) },
    });
    await expect(fetchRemoteImage("https://example.test/a.png")).rejects.toThrow(/ceiling/);
    // Refused on the headers: the body was never asked for.
    const response = await fetchMock.mock.results[0]!.value;
    expect(response.arrayBufferCalls).toBe(0);
  });

  /**
   * A server that lies about (or omits) its length is the case the ceiling actually has to survive:
   * `arrayBuffer()` would allocate everything before anything could object.
   */
  it("abandons a body that goes over the ceiling while it is still arriving", async () => {
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        ({
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers({ "content-type": "image/png" }),
          body: {
            getReader: () => ({
              // Endless.
              read: async () => ({ done: false, value: chunk }),
              cancel: async () => {
                cancelled = true;
              },
            }),
          },
          arrayBuffer: async () => {
            throw new Error("the whole body must never be allocated");
          },
        }) as unknown as Response,
      ),
    );
    await expect(fetchRemoteImage("https://example.test/a.png")).rejects.toThrow(/ceiling/);
    expect(cancelled).toBe(true);
  });

  it("reports a failed request rather than painting an empty box", async () => {
    stubFetch({ ok: false, status: 404, statusText: "Not Found" });
    await expect(fetchRemoteImage("https://example.test/a.png")).rejects.toThrow("404 Not Found");
  });
});

/**
 * What a chat image `src` may name. The daemon decides *whether* the viewer may read it; this decides
 * whether it is a machine path to ask about at all, and the refusals are the interesting half.
 */
describe("chat image paths", () => {
  it.each([
    ["/tmp/out.png", "/tmp/out.png"],
    ["out/chart.svg", "out/chart.svg"],
    ["./my%20chart.png", "./my chart.png"],
    ["C:\\work\\shot.jpg", "C:\\work\\shot.jpg"],
    ["C:/work/shot.jpg", "C:/work/shot.jpg"],
    ["file:///tmp/a.png", "/tmp/a.png"],
    ["file:///C:/work/a.png", "C:/work/a.png"],
    // Videos are media paths too (#1377), Windows spellings included.
    ["out/playtest.mp4", "out/playtest.mp4"],
    ["C:\\work\\capture.webm", "C:\\work\\capture.webm"],
    ["/tmp/walk.gif", "/tmp/walk.gif"],
  ])("reads %s as the path %s", (src, path) => {
    expect(chatImagePath(src)).toBe(path);
    expect(keepsImageSrc(src)).toBe(true);
  });

  it.each([
    ["a file with no image extension", "/home/me/.ssh/id_ed25519"],
    ["a file with an extension that is neither image nor video", "/tmp/build.zip"],
    ["a home-relative path", "~/Pictures/a.png"],
    ["a network-path reference", "//other-machine/c:/a.png"],
    ["a file URL naming another host", "file://other-host/tmp/a.png"],
    ["a remote URL", "https://example.com/a.png"],
    ["a data URL", "data:image/png;base64,AAAA"],
    ["a cadre URI", "cadre://m/c:/a.png"],
    ["nothing", ""],
  ])("refuses %s", (_label, src) => {
    expect(chatImagePath(src)).toBeUndefined();
  });
});
