/**
 * #750 row 5: a failed update check is `failed`, not `disabled`. The two used to be one state,
 * so a broken feed was indistinguishable from a build that does not update.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

import { checkForAppUpdate } from "./appUpdate.js";

describe("checkForAppUpdate", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    invoke.mockReset();
  });

  it("is disabled without a host bridge", async () => {
    await expect(checkForAppUpdate()).resolves.toEqual({ state: "disabled" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("reports a host error as failed, with its reason, rather than as disabled", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => {} };
    invoke.mockRejectedValueOnce("the update feed answered 404");
    await expect(checkForAppUpdate()).resolves.toEqual({
      state: "failed",
      reason: "the update feed answered 404",
    });
  });

  it("passes the host's answer through when the check works", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => {} };
    invoke.mockResolvedValueOnce({ state: "current" });
    await expect(checkForAppUpdate()).resolves.toEqual({ state: "current" });
  });
});
