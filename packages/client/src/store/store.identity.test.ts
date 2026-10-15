import { describe, expect, it } from "vitest";
import { createSessionStore, DEFAULT_LOCAL_NAME, isPlaceholderName } from "./store.js";

/** A fresh install's identity: an id it never shows, and a name a person can read. */
describe("the default local identity", () => {
  it("is a local- id and a readable name, never the id itself", () => {
    localStorage.clear();
    const state = createSessionStore().getState();
    expect(state.userId).toMatch(/^local-[a-z0-9]{8}$/);
    expect(state.name).toBe(DEFAULT_LOCAL_NAME);
  });

  it("treats only a made-up name as replaceable by the login name", () => {
    expect(isPlaceholderName("Me", "local-abcd1234")).toBe(true);
    // The old default: the id was the name.
    expect(isPlaceholderName("gui-4k2j9x", "gui-4k2j9x")).toBe(true);
    expect(isPlaceholderName("Ana", "gui-4k2j9x")).toBe(false);
  });
});
