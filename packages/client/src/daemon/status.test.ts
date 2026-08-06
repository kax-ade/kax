import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { DaemonStatus } from "../platform/localDaemon.js";
import {
  DAEMON_POLL_INTERVAL_MS,
  canOfferStart,
  canOfferStop,
  daemonOriginNote,
  daemonPortFromUrl,
  daemonStatusFromError,
  protocolSkew,
} from "./status.js";

const URL = "ws://127.0.0.1:7878";

function running(overrides: Partial<NonNullable<DaemonStatus["info"]>> = {}, canStop = true): DaemonStatus {
  return {
    state: "running",
    url: URL,
    canStop,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy: "app",
      cadreVersion: "0.1.0",
      protocolVersion: PROTOCOL_VERSION,
      nodeVersion: "v22.14.0",
      capabilities: ["claude", "codex"],
      ...overrides,
    },
  };
}

describe("daemon status helpers", () => {
  it("polls every 10 s, as the spec's single probe cadence", () => {
    expect(DAEMON_POLL_INTERVAL_MS).toBe(10_000);
  });

  it("takes the probe port from the url the app dials, so both agree", () => {
    expect(daemonPortFromUrl("ws://127.0.0.1:7878")).toBe(7878);
    expect(daemonPortFromUrl("ws://localhost:7984/")).toBe(7984);
    expect(daemonPortFromUrl("ws://127.0.0.1")).toBeUndefined();
    expect(daemonPortFromUrl("not a url")).toBeUndefined();
  });

  describe("daemonStatusFromError", () => {
    it("unwraps the engine's { error } JSON, which is the only way a failure reaches the UI", () => {
      const payload = JSON.stringify({
        error: {
          kind: "port-in-use",
          message: "Port 7878 is in use by pid 4216 (node.exe), which is not a CADRE daemon.",
          hint: "Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.",
          conflict: { pid: 4216, processName: "node.exe", port: 7878 },
        },
      });

      const status = daemonStatusFromError(new Error(payload), URL);

      expect(status.state).toBe("failed");
      expect(status.url).toBe(URL);
      expect(status.error?.kind).toBe("port-in-use");
      expect(status.error?.message).toContain("pid 4216 (node.exe)");
      expect(status.error?.hint).toContain("Change the daemon port");
    });

    it("keeps a log tail when the engine sent one", () => {
      const status = daemonStatusFromError(
        new Error(JSON.stringify({
          error: {
            kind: "crash-on-start",
            message: "The engine started and then exited (code 1).",
            hint: "Check the daemon log for the failure that follows the last start banner.",
            logTail: ["2026-08-06T10:00:00.000Z INFO  daemon === start ===", "2026-08-06T10:00:01.000Z FATAL daemon boom"],
          },
        })),
        URL,
      );

      expect(status.error?.logTail).toHaveLength(2);
      expect(status.error?.logTail?.[1]).toContain("FATAL");
    });

    it("falls back to the raw message for anything that is not the engine's contract", () => {
      const status = daemonStatusFromError(new Error("window.__TAURI_INTERNALS__ is undefined"), URL);

      expect(status.state).toBe("failed");
      expect(status.error?.kind).toBe("unknown");
      expect(status.error?.message).toBe("window.__TAURI_INTERNALS__ is undefined");
    });

    it("survives a non-Error rejection", () => {
      expect(daemonStatusFromError("nope", URL).error?.message).toBe("nope");
    });
  });

  describe("what the UI may offer", () => {
    it("offers Start only for a stopped daemon that can be started", () => {
      expect(canOfferStart({ state: "stopped", url: URL, canStart: true })).toBe(true);
      expect(canOfferStart({ state: "stopped", url: URL, canStart: false })).toBe(false);
      expect(canOfferStart({ state: "stopped", url: URL })).toBe(true);
      // Never on a failure: port-in-use must not be answered by starting another daemon (7.7).
      expect(canOfferStart({ state: "failed", url: URL, error: { kind: "port-in-use", message: "x" } })).toBe(false);
      expect(canOfferStart(running())).toBe(false);
      expect(canOfferStart(null)).toBe(false);
    });

    it("offers Stop only for a running daemon this session started (D3)", () => {
      expect(canOfferStop(running({}, true))).toBe(true);
      expect(canOfferStop(running({ startedBy: "foreground" }, false))).toBe(false);
      // Absent means "not granted": the app never guesses its way into a stop.
      expect(canOfferStop({ state: "running", url: URL })).toBe(false);
      expect(canOfferStop({ state: "stopped", url: URL, canStart: true })).toBe(false);
      expect(canOfferStop(null)).toBe(false);
    });
  });

  describe("origin copy", () => {
    it("names the terminal for a hand-run cadre up and says to stop it there", () => {
      const note = daemonOriginNote(running({ startedBy: "foreground" }, false));
      expect(note).toBe("This daemon was started from a terminal (cadre up, pid 61176) - stop it there.");
    });

    it("names the CLI verb for a cadre daemon start", () => {
      const note = daemonOriginNote(running({ startedBy: "cli" }, false));
      expect(note).toContain("cadre daemon start, pid 61176");
      expect(note).toContain("stop it there");
    });

    it("explains an app-started daemon from an earlier session", () => {
      const note = daemonOriginNote(running({ startedBy: "app" }, false));
      expect(note).toContain("earlier CADRE session");
      expect(note).toContain("cadre daemon stop");
    });

    it("says nothing about origin when this session owns the daemon", () => {
      expect(daemonOriginNote(running({}, true))).toBeNull();
      expect(daemonOriginNote({ state: "stopped", url: URL, canStart: true })).toBeNull();
      expect(daemonOriginNote(null)).toBeNull();
    });
  });

  describe("protocol skew", () => {
    it("is absent when the daemon speaks this build's protocol", () => {
      expect(protocolSkew(running())).toBeUndefined();
    });

    it("reports both versions when they differ", () => {
      expect(protocolSkew(running({ protocolVersion: "0.0.9" }))).toEqual({
        expected: PROTOCOL_VERSION,
        actual: "0.0.9",
      });
    });

    it("is absent for every non-running state", () => {
      expect(protocolSkew({ state: "stopped", url: URL, canStart: true })).toBeUndefined();
      expect(protocolSkew(null)).toBeUndefined();
    });
  });
});
