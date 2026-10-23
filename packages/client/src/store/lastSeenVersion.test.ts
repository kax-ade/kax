import { describe, expect, it } from "vitest";
import { createSessionStore, settingsFromDocument } from "./store.js";

describe("lastSeenVersion", () => {
  it("is undefined for a fresh install, null for a document from before the field, and kept when set", () => {
    expect(settingsFromDocument(undefined).lastSeenVersion).toBeUndefined();
    expect(settingsFromDocument(JSON.stringify({ themeId: "x" })).lastSeenVersion).toBeNull();
    expect(settingsFromDocument(JSON.stringify({ lastSeenVersion: "0.2.22" })).lastSeenVersion).toBe("0.2.22");
    expect(settingsFromDocument(JSON.stringify({ lastSeenVersion: 7 })).lastSeenVersion).toBeNull();
  });

  it("reads a value that is not a release version as null, and an empty document as null", () => {
    for (const bad of ["garbage", "v0.2.22", "0.2.22-beta", ""]) {
      expect(settingsFromDocument(JSON.stringify({ lastSeenVersion: bad })).lastSeenVersion).toBeNull();
    }
    expect(settingsFromDocument("").lastSeenVersion).toBeNull();
  });

  it("round-trips through the setter into the persisted document", () => {
    const store = createSessionStore({ settings: settingsFromDocument(JSON.stringify({})) });
    expect(store.getState().lastSeenVersion).toBeNull();
    store.getState().setLastSeenVersion("0.2.23");
    expect(store.getState().lastSeenVersion).toBe("0.2.23");
    const written = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}");
    expect(written.lastSeenVersion).toBe("0.2.23");
  });
});
