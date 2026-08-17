import { describe, expect, it } from "vitest";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import type { DaemonStatus } from "../platform/localDaemon.js";
import {
  DAEMON_POLL_INTERVAL_MS,
  adoptStopRights,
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

    /**
     * The runtime gate lives in Rust (`src-tauri/src/node.rs`), because nothing else runs before it:
     * on a machine with no supported Node the engine cannot report that it could not be started.
     * That failure therefore arrives as a rejected `cadre_exec`, and Tauri rejects a
     * `Result<_, String>` with the **bare string** — not an `Error` — so the two cases above are
     * both half of this one. These payloads are byte-for-byte what `NodeError::to_json()` emits;
     * `node.rs`'s `both_failures_reach_the_gui_as_the_error_shape_the_panel_renders` holds the other
     * end. Before the gate existed the app spawned bare `node` and this surfaced as
     * `could not run the engine (node): …(os error 2)` under kind `unknown` — visible, but naming
     * neither Node, nor a version, nor anything to do about it.
     */
    it("unwraps the Rust runtime gate's refusal, which arrives as a bare string", () => {
      const missing = daemonStatusFromError(
        '{"error":{"hint":"Install Node.js 22 or newer, or set CADRE_NODE to a specific node executable.","kind":"node-missing","message":"CADRE needs Node.js 22 or newer to run the local engine, and could not find it. Tried: C:\\\\Program Files\\\\nodejs\\\\node.exe"}}',
        URL,
      );
      expect(missing.state).toBe("failed");
      expect(missing.error?.kind).toBe("node-missing");
      expect(missing.error?.message).toContain("Node.js 22 or newer");
      expect(missing.error?.hint).toContain("CADRE_NODE");

      const tooOld = daemonStatusFromError(
        '{"error":{"hint":"Upgrade to Node.js 22 or newer, or set CADRE_NODE to a newer node executable.","kind":"node-too-old","message":"Found Node v18.20.4 at C:\\\\Program Files\\\\nodejs\\\\node.exe — CADRE needs Node.js 22 or newer."}}',
        URL,
      );
      expect(tooOld.error?.kind).toBe("node-too-old");
      expect(tooOld.error?.message).toContain("v18.20.4");
      expect(tooOld.error?.hint).toContain("Upgrade to Node.js 22");
    });

    /**
     * JSON that parses but is not the contract - which is the shape a *different* failure takes,
     * not a hypothetical: anything that prints an `{ error }` object of its own reaches here.
     *
     * The test above only covers text that is not JSON at all, so both shape checks in
     * `describedFailure` can be deleted with the suite green. The consequence is not an exception
     * the next layer would catch: `kind` and `message` are simply `undefined`, `DaemonUnavailable`
     * renders a failure with a blank reason, and the raw text that *did* say something is thrown
     * away. `{"error": null}` is the third case for the same reason and a worse one - reading
     * `.kind` off it throws, so the probe rejects instead of rendering anything at all.
     */
    it("falls back to the raw text for JSON whose error is not the engine's shape", () => {
      for (const payload of ['{"error":{}}', '{"error":"boom"}', '{"error":null}']) {
        const status = daemonStatusFromError(new Error(payload), URL);
        expect(status.error?.kind, payload).toBe("unknown");
        // The reason a user reads is the text the engine actually printed, not an empty string.
        expect(status.error?.message, payload).toBe(payload);
      }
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

  describe("stop rights the engine forgets between processes", () => {
    const OURS = "49eb288d80e6422d90b7e47b6e6402dc";

    /**
     * The measured behaviour this exists for: `daemon start` answers `canStop: true`, and a status
     * poll moments later answers `false` for the very same daemon, because the engine's
     * `startedHere` set lives in a one-shot process. Without re-assertion the Stop and Restart
     * buttons appear on start and vanish at the next poll.
     */
    it("restores Stop for a daemon this session started but the poll reports as not ours", () => {
      const polled = running({ startedBy: "cli", nonce: OURS }, false);
      expect(canOfferStop(polled)).toBe(false);
      expect(canOfferStop(adoptStopRights(polled, OURS))).toBe(true);
    });

    it("leaves a daemon this session never started alone", () => {
      const theirs = running({ startedBy: "cli", nonce: "somebody-else" }, false);
      expect(adoptStopRights(theirs, OURS)).toBe(theirs);
      // And an empty set is the state of a session that has started nothing.
      expect(adoptStopRights(running({ nonce: OURS }, false), null)).toHaveProperty(
        "canStop",
        false,
      );
    });

    /**
     * A supervised daemon reports an origin this union does not name (`login`). Matching the nonce
     * must not be enough: an OS supervisor puts that daemon straight back, so offering Stop would
     * promise something that does not hold.
     */
    it("never grants rights over a foreground or supervised daemon", () => {
      for (const startedBy of ["foreground", "login"] as const) {
        const supervised = running({ startedBy, nonce: OURS } as never, false);
        expect(adoptStopRights(supervised, OURS), startedBy).toBe(supervised);
      }
    });

    it("does not invent rights for a daemon that is not running, or one with no nonce", () => {
      const stopped: DaemonStatus = { state: "stopped", url: URL, canStart: true };
      expect(adoptStopRights(stopped, OURS)).toBe(stopped);
      const anonymous = running({ startedBy: "cli" }, false);
      expect(adoptStopRights(anonymous, OURS)).toBe(anonymous);
    });

    /** An empty nonce is not an identity, and must not match an equally empty owned one. */
    it("treats an empty nonce as no identity on either side", () => {
      const blank = running({ startedBy: "cli", nonce: "" }, false);
      expect(adoptStopRights(blank, "")).toBe(blank);
      expect(adoptStopRights(blank, OURS)).toBe(blank);
      expect(adoptStopRights(running({ startedBy: "cli", nonce: OURS }, false), "")).toHaveProperty(
        "canStop",
        false,
      );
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
