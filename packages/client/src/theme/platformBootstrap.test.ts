import { describe, expect, it } from "vitest";
import { webPlatform } from "../platform/platform.web.js";
import { createSessionStore } from "../store/store.js";
import { BUILTIN_THEMES } from "./builtins/index.js";
import { bootstrapPlatformThemes } from "./platformBootstrap.js";

describe("bootstrapPlatformThemes", () => {
  it("does not throw when the platform has no theme reader", () => {
    const store = createSessionStore();

    expect(() => bootstrapPlatformThemes(store, webPlatform)).not.toThrow();
    expect(store.getState().availableThemes).toEqual(BUILTIN_THEMES);
  });
});
