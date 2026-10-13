
// jsdom in Node requires --localstorage-file flag at runtime to enable localStorage.
// As a workaround for vitest, we provide a minimal localStorage implementation.
if (typeof globalThis.localStorage === "undefined") {
  const store: Record<string, string> = {};
  globalThis.localStorage = {
    getItem: (key: string) => store[key] ?? null,
    setItem: (key: string, value: string) => { store[key] = value; },
    removeItem: (key: string) => { delete store[key]; },
    clear: () => { Object.keys(store).forEach(key => delete store[key]); },
    key: (index: number) => Object.keys(store)[index] ?? null,
    // A getter, not a value. `length: Object.keys(store).length` evaluated **once**, at stub
    // creation, so it was frozen at 0 for the life of the process - which meant any code that
    // enumerates storage (`for (i < localStorage.length) key(i)`, the only way to list keys) saw
    // nothing under test and passed for the wrong reason. Real `Storage` recomputes it; so does this.
    get length() { return Object.keys(store).length; },
  } as Storage;
}

// Base UI relies on browser APIs jsdom lacks. Browser suites exercise the real implementations.
if (typeof window !== "undefined" && !window.PointerEvent) {
  class TestPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    readonly isPrimary: boolean;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "mouse";
      this.isPrimary = init.isPrimary ?? true;
    }
  }
  window.PointerEvent = TestPointerEvent as typeof PointerEvent;
  globalThis.PointerEvent = window.PointerEvent;
}
if (typeof globalThis.ResizeObserver === "undefined") {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}
if (typeof Element !== "undefined") {
  if (!Element.prototype.hasPointerCapture) {
    Element.prototype.hasPointerCapture = () => false;
  }
  if (!Element.prototype.releasePointerCapture) {
    Element.prototype.releasePointerCapture = () => {};
  }
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = () => {};
  }
  /**
   * jsdom implements no scrolling at all, and assistant-ui's viewport auto-scroll calls this from a
   * `requestAnimationFrame` - *after* the test that caused it has finished. That makes it an
   * **unhandled error** rather than a failure: vitest reports "1 error" beside a green suite and warns
   * that it might be causing false positives, which is exactly as much use as it sounds. Stubbed here
   * with the rest of the jsdom gaps; nothing in this repo asserts on scroll offsets in jsdom, and the
   * scrolling that is worth asserting is asserted in Chromium.
   */
  if (!Element.prototype.scrollTo) {
    Element.prototype.scrollTo = () => {};
  }
}

/**
 * `Blob.arrayBuffer` (and so `File.arrayBuffer`), which jsdom 24 still does not implement.
 *
 * Every real target has it - it is how the composer's attachment adapter reads a pasted screenshot
 * before staging it on the session's machine - so without this the code under test throws
 * "arrayBuffer is not a function" in jsdom and nowhere else. `FileReader` is implemented, so the
 * shim is the standard method expressed in terms of the older one.
 */
/**
 * `Blob.stream`, the other half of the same jsdom gap.
 *
 * jsdom implements neither `arrayBuffer` nor `stream`; the shim below covers the first because the
 * composer reads a pasted screenshot with it. `stream` went unnoticed for longer because nothing
 * *we* write calls it -- **undici does**. `new Response(blob)` and `res.blob()` take the body by
 * calling `.stream()` on it, so the moment a test builds a `Response` around a jsdom Blob, undici
 * throws `object.stream is not a function` from inside the constructor.
 *
 * That surfaced as four avatar tests failing on CI and passing locally, on the same commit: the
 * error is swallowed by `fetchAvatarBlobUrl`'s `catch`, so it presents as "no picture was drawn"
 * rather than as a missing method, and whether jsdom's Blob or Node's wins the global differs by
 * Node version. Diagnosed by running the suite in `node:22` and printing the caught error.
 *
 * Expressed in terms of `arrayBuffer` above it, so there is one place that knows how to read a Blob.
 */
if (typeof Blob !== "undefined" && !Blob.prototype.stream) {
  /*
   * `Uint8Array<ArrayBuffer>`, not bare `Uint8Array`. TypeScript made the view generic over its
   * buffer, so the unparameterised form means `Uint8Array<ArrayBufferLike>` -- which admits a
   * `SharedArrayBuffer` and is therefore wider than the `Blob.stream` this is standing in for.
   * Assigning the wider signature over the narrower one is the error, and naming the buffer is the
   * whole fix: `blob.arrayBuffer()` resolves to an `ArrayBuffer`, so the value already matches.
   */
  Blob.prototype.stream = function stream(this: Blob): ReadableStream<Uint8Array<ArrayBuffer>> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- `start` below is a method with a `this` of its own
    const blob = this;
    return new ReadableStream<Uint8Array<ArrayBuffer>>({
      async start(controller) {
        controller.enqueue(new Uint8Array(await blob.arrayBuffer()));
        controller.close();
      },
    });
  };
}

if (typeof Blob !== "undefined" && !Blob.prototype.arrayBuffer) {
  Blob.prototype.arrayBuffer = function arrayBuffer(this: Blob): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error ?? new Error("could not read the blob"));
      reader.readAsArrayBuffer(this);
    });
  };
}

/**
 * Initialise i18next for its side effect, before any test renders.
 *
 * This is what keeps ~158 existing assertions on literal English text passing without a provider
 * being added to 142 test files: importing the module registers the default instance with the
 * English catalog already in memory, so `t("...")` returns English on the first render rather than
 * the key. See docs/superpowers/specs/2026-08-19-i18n-design.md §2.
 */
import "./src/i18n/index.js";
