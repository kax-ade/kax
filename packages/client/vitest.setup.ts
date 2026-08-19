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
    length: Object.keys(store).length,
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
 * Initialise i18next for its side effect, before any test renders.
 *
 * This is what keeps ~158 existing assertions on literal English text passing without a provider
 * being added to 142 test files: importing the module registers the default instance with the
 * English catalog already in memory, so `t("...")` returns English on the first render rather than
 * the key. See docs/superpowers/specs/2026-08-19-i18n-design.md §2.
 */
import "./src/i18n/index.js";
