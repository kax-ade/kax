/**
 * #750 row 5: a failed update check is `failed`, not `disabled`. The two used to be one state,
 * so a broken feed was indistinguishable from a build that does not update.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

const invoke = vi.hoisted(() => vi.fn(async (): Promise<unknown> => undefined));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
type Listener = (event: { payload: unknown }) => void;
const listeners = vi.hoisted(() => new Map<string, Listener>());
const unlisten = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: Listener) => {
    listeners.set(name, handler);
    return () => {
      listeners.delete(name);
      unlisten();
    };
  }),
}));

import {
  UPDATE_PROGRESS_EVENT,
  cancelAppUpdate,
  checkForAppUpdate,
  installAppUpdate,
  type UpdateProgress,
} from "./appUpdate.js";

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

/** #1477: the install command's progress events reach the banner, and only this attempt's. */
describe("installAppUpdate", () => {
  afterEach(() => {
    delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    invoke.mockReset();
    unlisten.mockReset();
    listeners.clear();
  });

  it("forwards this attempt's progress, ignores another's, and stops listening when it ends", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => {} };
    const seen: UpdateProgress[] = [];
    invoke.mockImplementationOnce((async (_command: string, args: { attempt: string }) => {
      const emit = listeners.get(UPDATE_PROGRESS_EVENT);
      emit?.({ payload: { attempt: args.attempt, phase: "downloading", downloaded: 10, total: 40 } });
      // A download a reloaded page started, still reporting under its own id.
      emit?.({ payload: { attempt: "an-older-page", phase: "installing", downloaded: 99, total: 99 } });
      emit?.({ payload: { attempt: args.attempt, phase: "downloading", downloaded: 20, total: null } });
      return { state: "cancelled" };
    }) as never);
    await expect(installAppUpdate((progress) => seen.push(progress))).resolves.toEqual({ state: "cancelled" });
    expect(invoke).toHaveBeenCalledWith("cadre_update_install", { attempt: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(seen).toEqual([
      { phase: "downloading", downloaded: 10, total: 40 },
      { phase: "downloading", downloaded: 20, total: null },
    ]);
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("rejects with the host's reason as an Error, and still stops listening", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => {} };
    invoke.mockRejectedValueOnce("the update could not be downloaded: connection reset");
    await expect(installAppUpdate()).rejects.toThrow("the update could not be downloaded: connection reset");
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("cancels the attempt it started, by the same id the install carried", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = { invoke: () => {} };
    let settle: (outcome: unknown) => void = () => {};
    const calls: [string, unknown][] = [];
    invoke.mockImplementation(((command: string, args: unknown) => {
      calls.push([command, args]);
      if (command === "cadre_update_cancel") return Promise.resolve(true);
      return new Promise((resolve) => { settle = resolve; });
    }) as never);
    const pending = installAppUpdate();
    await vi.waitFor(() => expect(calls.map(([command]) => command)).toContain("cadre_update_install"));
    await expect(cancelAppUpdate()).resolves.toBe(true);
    const installArgs = calls.find(([command]) => command === "cadre_update_install")?.[1];
    const cancelArgs = calls.find(([command]) => command === "cadre_update_cancel")?.[1];
    expect(cancelArgs).toEqual({ attempt: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    expect(cancelArgs).toEqual(installArgs);
    settle({ state: "cancelled" });
    await expect(pending).resolves.toEqual({ state: "cancelled" });
  });
});
