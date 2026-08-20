import { beforeAll, afterAll } from "vitest";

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

// Radix primitives (Select, DropdownMenu, Dialog) rely on browser APIs jsdom lacks.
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
