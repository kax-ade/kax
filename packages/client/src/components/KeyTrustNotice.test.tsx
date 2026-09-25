import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LocalDaemonContext } from "../daemon/context.js";
import { INERT_LOCAL_DAEMON, type LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonBinding, DaemonStatus } from "../platform/localDaemon.js";
import { KeyTrustNotice } from "./KeyTrustNotice.js";

function status(bindings: DaemonBinding[] | undefined): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 1,
      port: 7878,
      stateDir: "/tmp/.cadre",
      logFile: "/tmp/.cadre/logs/daemon.log",
      startedBy: "app",
      nonce: "boot-1",
      cadreVersion: "0.1.0",
      protocolVersion: "0.1.0",
      nodeVersion: "none",
      capabilities: [],
      ...(bindings === undefined ? {} : { bindings }),
    },
  };
}

function binding(trustAlerts?: string[]): DaemonBinding {
  return { bindingId: "b-1", relayUrl: "https://relay.example", machineId: "m-1", ...(trustAlerts ? { trustAlerts } : {}) };
}

function mount(daemon: Partial<LocalDaemonControls>) {
  return render(
    <LocalDaemonContext.Provider value={{ ...INERT_LOCAL_DAEMON, available: true, ...daemon }}>
      <KeyTrustNotice />
    </LocalDaemonContext.Provider>,
  );
}

describe("KeyTrustNotice", () => {
  /** #924: a refusal the engine made reaches the owner, with the engine's own sentence. */
  it("shows every refused key the engine reports", () => {
    mount({ status: status([binding(["relay: refusing to seal to a sharee device key (device=d-7)"])]) });
    const notice = screen.getByRole("alert");
    expect(notice.textContent).toContain("device=d-7");
    expect(notice.textContent).toMatch(/refused to share keys/i);
  });

  it("says nothing when no binding reports a refusal, or the engine predates the field", () => {
    mount({ status: status([binding()]) });
    expect(screen.queryByRole("alert")).toBeNull();
    mount({ status: status(undefined) });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  /** Dismissal hides what was read; a different refusal is new and brings it back. */
  it("stays dismissed for the lines that were dismissed, and returns for new ones", () => {
    const { rerender } = mount({ status: status([binding(["first"])]) });
    fireEvent.click(screen.getByRole("button", { name: /dismiss/i }));
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(
      <LocalDaemonContext.Provider
        value={{ ...INERT_LOCAL_DAEMON, available: true, status: status([binding(["first", "second"])]) }}
      >
        <KeyTrustNotice />
      </LocalDaemonContext.Provider>,
    );
    expect(screen.getByRole("alert").textContent).toContain("second");
  });

  it("summarises beyond the first three", () => {
    mount({ status: status([binding(["a", "b", "c", "d", "e"])]) });
    expect(screen.getByRole("alert").textContent).toMatch(/2 more/);
  });
});

// The refusals past the first three are readable, not only counted; and a new set starts collapsed.
describe("KeyTrustNotice disclosure", () => {
  it("reveals the rest on request, and collapses again for a new set", () => {
    const { rerender } = mount({ status: status([binding(["a", "b", "c", "d", "e"])]) });
    fireEvent.click(screen.getByRole("button", { name: /2 more/ }));
    expect(screen.getByRole("alert").textContent).toContain("e");
    rerender(
      <LocalDaemonContext.Provider value={{ ...INERT_LOCAL_DAEMON, available: true, status: status([binding(["v", "w", "x", "y", "z"])]) }}>
        <KeyTrustNotice />
      </LocalDaemonContext.Provider>,
    );
    expect(screen.getByRole("alert").textContent).not.toContain("z");
    expect(screen.getByRole("button", { name: /2 more/ })).toBeDefined();
  });
});
