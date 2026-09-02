import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonContext } from "../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { StaleEngineNotice } from "./StaleEngineNotice.js";

const APP = { commit: "bbbbbbb", committedAt: "2026-08-25T12:00:00+00:00" };
const OLDER = { commit: "aaaaaaa", committedAt: "2026-08-01T12:00:00+00:00" };
const NEWER = { commit: "ccccccc", committedAt: "2026-08-30T12:00:00+00:00" };

function status(
  build: { commit: string; committedAt: string } | undefined,
  nonce = "boot-1",
  cadreVersion = "0.1.0",
): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy: "app",
      nonce,
      cadreVersion,
      protocolVersion: "0.1.0",
      nodeVersion: "none",
      capabilities: ["claude"],
      ...(build === undefined ? {} : { build }),
    },
  };
}

function controls(overrides: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return { ...INERT_LOCAL_DAEMON, available: true, status: status(OLDER), ...overrides };
}

function mount(daemon: LocalDaemonControls, app: typeof APP | null = APP, appVersion = "0.1.0") {
  return render(
    <LocalDaemonContext.Provider value={daemon}>
      <StaleEngineNotice appBuild={app} appVersion={appVersion} />
    </LocalDaemonContext.Provider>,
  );
}

describe("StaleEngineNotice", () => {
  /**
   * The whole point of #451: an engine older than the app is *told*, in a sentence naming the fix.
   * Being left to infer it from a feature that appears not to exist is the failure being replaced,
   * so the copy has to carry both revisions and the remedy.
   */
  it("names both revisions and the action that fixes it", () => {
    mount(controls());
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toContain("aaaaaaa");
    expect(notice.textContent).toContain("bbbbbbb");
    // The date, so "older" is a claim the reader can weigh rather than take on trust.
    expect(notice.textContent).toContain("2026-08-01");
    expect(screen.getByRole("button", { name: /restart/i })).toBeTruthy();
  });

  it("restarts the engine when asked, which is what loads the app's own build", () => {
    const restart = vi.fn();
    mount(controls({ restart }));
    fireEvent.click(screen.getByRole("button", { name: /restart/i }));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  /**
   * Dismissal is per **boot**, not forever.
   *
   * Forever would hide it the next time it mattered; every launch would make it un-dismissible
   * nagging. The boot nonce is the natural key: acknowledging *this* engine is a judgement about
   * this process, and the next one is a different process to judge.
   */
  it("stays dismissed for the engine that was dismissed, and returns for the next one", () => {
    const { rerender } = mount(controls());
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    expect(screen.queryByRole("alert")).toBeNull();

    // Same boot, a fresh poll: still dismissed.
    rerender(
      <LocalDaemonContext.Provider value={controls({ status: status(OLDER, "boot-1") })}>
        <StaleEngineNotice appBuild={APP} appVersion="0.1.0" />
      </LocalDaemonContext.Provider>,
    );
    expect(screen.queryByRole("alert")).toBeNull();

    // A restart that did not help: a new boot, still stale, so it is said again.
    rerender(
      <LocalDaemonContext.Provider value={controls({ status: status(OLDER, "boot-2") })}>
        <StaleEngineNotice appBuild={APP} appVersion="0.1.0" />
      </LocalDaemonContext.Provider>,
    );
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  /**
   * Every silence case, at the component boundary rather than only in `engineBuildSkew`: this is
   * the surface a user meets, and "it renders nothing" is the assertion that matters for the
   * multi-machine noise argument. `queryByRole` over the whole screen, not over a `container` —
   * a negative assertion scoped to the wrong node matches nothing whatever the component did.
   */
  it("renders nothing when there is nothing to report", () => {
    mount(controls({ status: status(NEWER) }));
    expect(screen.queryByRole("alert")).toBeNull();

    mount(controls({ status: status(undefined) }));
    expect(screen.queryByRole("alert")).toBeNull();

    mount(controls(), null);
    expect(screen.queryByRole("alert")).toBeNull();

    mount(controls({ available: false }));
    expect(screen.queryByRole("alert")).toBeNull();

    mount(controls({ status: { state: "stopped", url: "ws://127.0.0.1:7878", canStart: true } }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /**
   * A released update moves both the version and the commit, so without this every update would
   * raise two banners for one fact — and this one's Restart has no confirmation step, which would
   * hand the reader a way around the session-loss prompt `DaemonUpdateNotice` exists to put in
   * front of them. The version notice is the one that speaks; this stays for the checkout case,
   * where the commit moves and the version does not.
   */
  it("yields to the version notice when the engine's release differs from the app's", () => {
    mount(controls({ status: status(OLDER, "boot-1", "0.1.0") }), APP, "0.2.0");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still speaks in a checkout, where the version matches and only the commit moved", () => {
    mount(controls({ status: status(OLDER, "boot-1", "0.2.0") }), APP, "0.2.0");
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  /** Nothing is gated on this. It is a diagnostic beside the app, never a door in front of it. */
  it("offers no way to block or disable anything", () => {
    mount(controls());
    const buttons = screen.getAllByRole("button").map((b) => b.textContent ?? "");
    expect(buttons).toHaveLength(2);
    expect(buttons.join(" ")).not.toMatch(/disable|block|quit|ignore feature/i);
  });
});
