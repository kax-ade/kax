import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonContext } from "../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { DaemonStoppedNotice } from "./DaemonStoppedNotice.js";

const URL = "ws://127.0.0.1:7878";

function stopped(canStart = true): DaemonStatus {
  return { state: "stopped", url: URL, canStart };
}

function running(): DaemonStatus {
  return {
    state: "running",
    url: URL,
    canStop: true,
    info: {
      pid: 1, port: 7878, stateDir: "C:/Users/dev/.cadre", logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy: "app", nonce: "boot-1", cadreVersion: "0.1.0", protocolVersion: "0.1.0",
      nodeVersion: "none", capabilities: ["claude"],
    },
  };
}

function controls(overrides: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return { ...INERT_LOCAL_DAEMON, available: true, status: stopped(), ...overrides };
}

function mount(daemon: LocalDaemonControls, props: { hidden?: boolean; onOpenSettings?: () => void } = {}) {
  const view = render(
    <LocalDaemonContext.Provider value={daemon}>
      <DaemonStoppedNotice hidden={props.hidden} onOpenSettings={props.onOpenSettings ?? (() => {})} />
    </LocalDaemonContext.Provider>,
  );
  const rerender = (next: LocalDaemonControls) =>
    view.rerender(
      <LocalDaemonContext.Provider value={next}>
        <DaemonStoppedNotice hidden={props.hidden} onOpenSettings={props.onOpenSettings ?? (() => {})} />
      </LocalDaemonContext.Provider>,
    );
  return { view, rerender };
}

describe("DaemonStoppedNotice", () => {
  it("says the engine is not running and offers to start it", () => {
    const start = vi.fn();
    mount(controls({ start }));
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toContain("isn't running");
    fireEvent.click(screen.getByRole("button", { name: "Start engine" }));
    expect(start).toHaveBeenCalledTimes(1);
  });

  /**
   * The three states that mean "not running", and the two that must draw nothing. `starting` stays
   * on screen so the button can say so; a probe that has not settled (`status: null`) says nothing,
   * because "checking" is not "stopped" and a banner that flashed on every launch would be ignored
   * by the time it mattered.
   */
  it("draws for stopped, failed and starting, and not for running or an unsettled probe", () => {
    const { rerender } = mount(controls({ status: null }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(controls({ status: running() }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(controls({ status: stopped() }));
    expect(screen.getByRole("alert").dataset.state).toBe("stopped");
    rerender(controls({ status: { state: "starting", url: URL } }));
    expect(screen.getByRole("alert").dataset.state).toBe("starting");
    expect(screen.getByRole("button", { name: "Starting…" }).hasAttribute("disabled")).toBe(true);
    rerender(controls({ status: { state: "failed", url: URL, canStart: true, error: { kind: "port-in-use", message: "port 7878 is held by pid 4242 (node.exe)" } } }));
    const failed = screen.getByRole("alert");
    expect(failed.textContent).toContain("failed to start");
    expect(failed.textContent).toContain("pid 4242");
  });

  it("does nothing on a platform with no local engine, or while the overlay is saying the same thing", () => {
    mount({ ...INERT_LOCAL_DAEMON, available: false });
    expect(screen.queryByRole("alert")).toBeNull();
    mount(controls(), { hidden: true });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("opens Settings → Connection, where the diagnosis and the other controls are", () => {
    const onOpenSettings = vi.fn();
    mount(controls(), { onOpenSettings });
    fireEvent.click(screen.getByRole("button", { name: "Open settings" }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("hides the start button for an engine this app may not start, and keeps the rest", () => {
    mount(controls({ status: stopped(false) }));
    expect(screen.queryByRole("button", { name: "Start engine" })).toBeNull();
    expect(screen.getByRole("button", { name: "Open settings" })).toBeTruthy();
  });

  /**
   * Dismissal is per episode. It must survive re-renders while the engine stays down (or the banner
   * would nag on every 10s poll), and it must **end** once the engine has run again, so that a later
   * stop is announced — the problem came back, and so does the notice.
   */
  it("stays dismissed while the engine is down, and comes back after it has run again", () => {
    const { rerender } = mount(controls());
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(controls({ status: stopped() }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(controls({ status: running() }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(controls({ status: stopped() }));
    expect(screen.getByRole("alert")).toBeTruthy();
  });

  describe("an unresponsive engine (#1368)", () => {
    const wedged: DaemonStatus = {
      state: "failed",
      url: URL,
      error: { kind: "unresponsive", message: "the CADRE daemon on port 7878 (pid 56132) is running but not responding" },
    };

    it("says it is not responding, offers no Start, and restarts only after a confirmation", () => {
      const restart = vi.fn();
      const start = vi.fn();
      mount(controls({ status: wedged, restart, start }));
      const notice = screen.getByRole("alert");
      expect(notice.textContent).toContain("not responding");
      expect(notice.textContent).not.toContain("failed to start");
      expect(screen.queryByRole("button", { name: "Start engine" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Restart engine" }));
      expect(restart).not.toHaveBeenCalled();
      expect(screen.getByTestId("daemon-restart-confirm").textContent).toContain("interrupts every conversation");
      fireEvent.click(screen.getByRole("button", { name: "Restart" }));
      expect(restart).toHaveBeenCalledTimes(1);
      expect(start).not.toHaveBeenCalled();
    });

    it("lets the confirmation be cancelled", () => {
      const restart = vi.fn();
      mount(controls({ status: wedged, restart }));
      fireEvent.click(screen.getByRole("button", { name: "Restart engine" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(restart).not.toHaveBeenCalled();
      expect(screen.queryByTestId("daemon-restart-confirm")).toBeNull();
    });
  });

  describe("an automatic restart (#1368)", () => {
    it("is announced once the engine is back, and goes when dismissed", () => {
      const dismissAutoRestart = vi.fn();
      mount(controls({ status: running(), autoRestart: { kind: "restarted", at: 1 }, dismissAutoRestart }));
      const notice = screen.getByTestId("daemon-auto-restarted-notice");
      expect(notice.textContent).toContain("restarted automatically");
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      expect(dismissAutoRestart).toHaveBeenCalledTimes(1);
    });

    it("says when it gave up", () => {
      mount(controls({ status: stopped(), autoRestart: { kind: "gave-up" } }));
      expect(screen.getByRole("alert").textContent).toContain("keeps stopping");
    });
  });
});
