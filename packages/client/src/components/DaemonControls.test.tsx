import type { ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LocalDaemonContext } from "../daemon/context.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus } from "../platform/localDaemon.js";
import { DaemonActions, LocalDaemonSettings } from "./DaemonControls.js";

const URL = "ws://127.0.0.1:7878";

function runningStatus(
  startedBy: "app" | "cli" | "foreground" = "app",
  canStop = true,
  protocolVersion = "0.1.0",
): DaemonStatus {
  return {
    state: "running",
    url: URL,
    canStop,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy,
      cadreVersion: "0.1.0",
      protocolVersion,
      nodeVersion: "v22.14.0",
      capabilities: ["claude", "codex"],
    },
  };
}

function controls(overrides: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    available: true,
    status: null,
    paths: { engineEntry: "C:/app/engine/cadre.js", stateDir: "C:/Users/dev/.cadre", isDev: false },
    busy: null,
    actionError: null,
    logLines: null,
    start: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    refresh: vi.fn(),
    loadLogs: vi.fn(),
    revealLog: vi.fn(),
    ...overrides,
  };
}

function mount(node: ReactElement, value: LocalDaemonControls) {
  return render(<LocalDaemonContext.Provider value={value}>{node}</LocalDaemonContext.Provider>);
}

describe("DaemonActions (the DaemonUnavailable actions seam)", () => {
  it("renders nothing where there is no local daemon to manage", () => {
    const { container } = mount(<DaemonActions />, controls({ available: false, status: { state: "stopped", url: URL, canStart: true } }));
    expect(container.textContent).toBe("");
  });

  it("offers Start for a stopped daemon and calls the control library", () => {
    const start = vi.fn();
    mount(<DaemonActions />, controls({ status: { state: "stopped", url: URL, canStart: true }, start }));

    const button = screen.getByLabelText("start daemon");
    expect(button.textContent).toBe("Start daemon");
    expect((button as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(button);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it("shows a start in flight as a disabled, busy button", () => {
    const start = vi.fn();
    mount(<DaemonActions />, controls({ status: { state: "stopped", url: URL, canStart: true }, busy: "start", start }));

    const button = screen.getByLabelText("start daemon") as HTMLButtonElement;
    expect(button.textContent).toContain("Starting");
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(start).not.toHaveBeenCalled();
  });

  it("treats the engine's own starting state as in flight too", () => {
    mount(<DaemonActions />, controls({ status: { state: "starting", url: URL } }));
    expect((screen.getByLabelText("start daemon") as HTMLButtonElement).disabled).toBe(true);
  });

  it("says it is still probing before the first status lands", () => {
    mount(<DaemonActions />, controls({ status: null }));
    expect(screen.getByText(/Checking for a local daemon/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
  });

  it("renders a failure verbatim with its hint, and never offers Start", () => {
    mount(<DaemonActions />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "node-missing",
          message: "CADRE needs Node.js 22 or newer to run the local engine, and couldn't find it.",
          hint: "Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.",
        },
      },
    }));

    expect(screen.getByText(/couldn't find it/)).toBeDefined();
    expect(screen.getByText(/set CADRE_NODE/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
  });

  it("shows the log tail inline and offers the full tail plus the log folder", () => {
    const loadLogs = vi.fn();
    const revealLog = vi.fn();
    mount(<DaemonActions />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "crash-on-start",
          message: "The engine started and then exited (code 1).",
          hint: "Check the daemon log for the failure that follows the last start banner.",
          logTail: ["2026-08-06T10:00:00.000Z INFO  daemon === start ===", "2026-08-06T10:00:01.000Z FATAL daemon boom"],
        },
      },
      loadLogs,
      revealLog,
    }));

    const tail = screen.getByLabelText("daemon log tail");
    expect(tail.textContent).toContain("FATAL daemon boom");

    fireEvent.click(screen.getByLabelText("show full daemon log"));
    expect(loadLogs).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText("open daemon log folder"));
    expect(revealLog).toHaveBeenCalledTimes(1);
  });

  it("does not offer a full tail for a failure that never reached the engine", () => {
    mount(<DaemonActions />, controls({
      status: { state: "failed", url: URL, error: { kind: "node-missing", message: "no Node" } },
    }));

    expect(screen.queryByLabelText("show full daemon log")).toBeNull();
    expect(screen.queryByLabelText("daemon log tail")).toBeNull();
    // The state folder is still reachable: config-unreadable and friends need it (8.4).
    expect(screen.getByLabelText("open daemon log folder")).toBeDefined();
  });

  it("prefers loaded log lines over the tail the failure carried", () => {
    mount(<DaemonActions />, controls({
      status: { state: "failed", url: URL, error: { kind: "crash-on-start", message: "boom", logTail: ["old line"] } },
      logLines: ["fresh line"],
    }));

    const tail = screen.getByLabelText("daemon log tail");
    expect(tail.textContent).toContain("fresh line");
    expect(tail.textContent).not.toContain("old line");
  });

  it("offers a port change instead of a start when something else holds the port", () => {
    const onOpenSettings = vi.fn();
    mount(<DaemonActions onOpenSettings={onOpenSettings} />, controls({
      status: {
        state: "failed",
        url: URL,
        error: {
          kind: "port-in-use",
          message: "Port 7878 is in use by pid 4216 (node.exe), which is not a CADRE daemon.",
          hint: "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.",
        },
      },
    }));

    expect(screen.getByText(/pid 4216 \(node\.exe\)/)).toBeDefined();
    expect(screen.queryByLabelText("start daemon")).toBeNull();
    fireEvent.click(screen.getByLabelText("change daemon port"));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it("shows where to stop an adopted foreground daemon and offers no Stop (D3)", () => {
    mount(<DaemonActions />, controls({ status: runningStatus("foreground", false) }));

    expect(screen.getByLabelText("daemon origin").textContent)
      .toBe("This daemon was started from a terminal (cadre up, pid 61176) - stop it there.");
    expect(screen.queryByLabelText("stop daemon")).toBeNull();
    expect(screen.queryByLabelText("restart daemon")).toBeNull();
  });

  it("offers Stop for a daemon this session started", () => {
    const stop = vi.fn();
    mount(<DaemonActions />, controls({ status: runningStatus("app", true), stop }));

    expect(screen.queryByLabelText("daemon origin")).toBeNull();
    fireEvent.click(screen.getByLabelText("stop daemon"));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  // Restart used to require a *version skew* on top of the stop rule, which left a matching daemon
  // with no way to be restarted at all. It is a stop plus a start: the stop rule is the whole gate.
  it("offers Restart wherever Stop is, with no version skew to unlock it", () => {
    const restart = vi.fn();
    mount(<DaemonActions />, controls({ status: runningStatus("app", true), restart }));

    expect(screen.queryByLabelText("daemon protocol skew")).toBeNull();
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("reports a refused action", () => {
    mount(<DaemonActions />, controls({
      status: runningStatus("foreground", false),
      actionError: "This daemon was not started by this app, so CADRE will not stop it.",
    }));
    expect(screen.getByText(/will not stop it/)).toBeDefined();
  });
});

describe("LocalDaemonSettings", () => {
  it("renders nothing where there is no local daemon to manage", () => {
    const { container } = mount(<LocalDaemonSettings />, controls({ available: false, status: runningStatus() }));
    expect(container.textContent).toBe("");
  });

  it("reports a running daemon's identity and offers Stop when this session started it", () => {
    const stop = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), stop }));

    const state = screen.getByLabelText("daemon state");
    expect(state.textContent).toContain("running");
    expect(state.textContent).toContain("pid 61176");
    expect(screen.getByText(/v22\.14\.0/)).toBeDefined();
    expect(screen.getByText(/claude, codex/)).toBeDefined();

    fireEvent.click(screen.getByLabelText("stop daemon"));
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("shows the origin of an adopted foreground daemon and refuses to offer Stop", () => {
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("foreground", false) }));

    expect(screen.getByLabelText("daemon origin").textContent).toContain("stop it there");
    expect(screen.queryByLabelText("stop daemon")).toBeNull();
  });

  it("warns about protocol skew and offers Restart only when it may stop the daemon", () => {
    const restart = vi.fn();
    const { unmount } = mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true, "0.0.9"), restart }));

    const skew = screen.getByLabelText("daemon protocol skew");
    expect(skew.textContent).toContain("speaks protocol 0.0.9");
    expect(skew.textContent).toContain("expects 0.1.0");
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
    unmount();

    mount(<LocalDaemonSettings />, controls({ status: runningStatus("foreground", false, "0.0.9") }));
    expect(screen.getByLabelText("daemon protocol skew").textContent).toContain("restart it where you started it");
    expect(screen.queryByLabelText("restart daemon")).toBeNull();
  });

  // The settings block is where a user goes to manage the daemon, so the everyday restart - no
  // mismatch, nothing wrong, just start it again - has to be reachable here without one.
  it("offers Restart for a matching daemon this session started", () => {
    const restart = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: runningStatus("app", true), restart }));

    expect(screen.queryByLabelText("daemon protocol skew")).toBeNull();
    expect(screen.getByLabelText("stop daemon")).toBeDefined();
    fireEvent.click(screen.getByLabelText("restart daemon"));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it("offers Start when nothing is listening", () => {
    const start = vi.fn();
    mount(<LocalDaemonSettings />, controls({ status: { state: "stopped", url: URL, canStart: true }, start }));

    expect(screen.getByLabelText("daemon state").textContent).toContain("stopped");
    fireEvent.click(screen.getByLabelText("start daemon"));
    expect(start).toHaveBeenCalledTimes(1);
  });
});
