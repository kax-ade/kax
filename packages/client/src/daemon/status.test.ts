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
  daemonVersionSkew,
  engineBuildSkew,
  protocolSkew,
  restartCost,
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

    /** Running is the whole condition now; who started it is covered under "who the app may stop". */
    it("offers Stop for a running daemon and nothing else", () => {
      expect(canOfferStop(running({}, true))).toBe(true);
      expect(canOfferStop(running({ startedBy: "foreground" }, false))).toBe(true);
      // `canStop` absent no longer means "not granted" - the field is not read.
      expect(canOfferStop({ state: "running", url: URL })).toBe(true);
      expect(canOfferStop({ state: "stopped", url: URL, canStart: true })).toBe(false);
      expect(canOfferStop(null)).toBe(false);
    });
  });

  describe("who the app may stop", () => {
    /**
     * **Any running daemon**, which is the withdrawal of D3's adopt-never-kill rule.
     *
     * The old rule read `canStop`, i.e. "the engine says this session started it", and produced the
     * dead end this replaced: a daemon that outlives the app can never be stopped from a later app,
     * because authorship cannot survive the process that had it. `cadre daemon stop` has always
     * stopped any daemon whose token it can read, and the app reads the same token as the same user.
     */
    it("offers Stop for a daemon it did not start", () => {
      for (const startedBy of ["app", "cli", "foreground", "login"] as const) {
        expect(canOfferStop(running({ startedBy, nonce: "somebody-else" } as never, false)), startedBy)
          .toBe(true);
      }
    });

    it("still offers nothing for a daemon that is not running", () => {
      expect(canOfferStop({ state: "stopped", url: URL, canStart: true })).toBe(false);
      expect(canOfferStop(null)).toBe(false);
    });

    /**
     * The origin note is what is left of the old gate, and it is now information rather than an
     * instruction: it used to end in "stop it there" because the app would not do it.
     */
    it("names where a daemon it did not start came from", () => {
      expect(daemonOriginNote(running({ startedBy: "cli", pid: 87408 }, false)))
        .toBe("This daemon was started from a terminal (cadre daemon start, pid 87408).");
      expect(daemonOriginNote(running({ startedBy: "app", pid: 61176 }, false)))
        .toBe("This daemon was started by an earlier CADRE session, pid 61176.");
      // No instruction to go elsewhere, because there is nowhere else to go now.
      for (const startedBy of ["cli", "app", "foreground"] as const) {
        expect(daemonOriginNote(running({ startedBy, pid: 1 }, false)), startedBy)
          .not.toMatch(/stop it there/);
      }
    });

    /**
     * The one case where stopping is not the whole story, and the reason this note still exists: a
     * supervisor puts a `login` daemon straight back, so a Stop that looks like it worked and is
     * undone seconds later has to be predicted rather than explained afterwards.
     */
    it("warns that a supervised daemon comes back", () => {
      const note = daemonOriginNote(running({ startedBy: "login", pid: 4242 } as never, false));
      expect(note).toMatch(/will not keep it stopped/);
      expect(note).toMatch(/cadre daemon disable/);
    });

    it("stays quiet for a daemon this session started", () => {
      expect(daemonOriginNote(running({ startedBy: "app" }, true))).toBeNull();
    });
  });

  describe("origin copy", () => {
    /*
     * These used to assert the words "stop it there", and that instruction is withdrawn with the gate
     * that made it necessary. The origin is still named - a reader deciding whether to stop a daemon
     * wants to know a terminal is watching it - but the app no longer sends them elsewhere to do it.
     */
    it("names the terminal for a hand-run cadre up, and says it is being watched", () => {
      const note = daemonOriginNote(running({ startedBy: "foreground" }, false));
      expect(note).toBe("This daemon was started from a terminal (cadre up, pid 61176), which is watching it.");
    });

    it("names the CLI verb for a cadre daemon start", () => {
      const note = daemonOriginNote(running({ startedBy: "cli" }, false));
      expect(note).toContain("cadre daemon start, pid 61176");
      expect(note).not.toContain("stop it there");
    });

    it("explains an app-started daemon from an earlier session", () => {
      const note = daemonOriginNote(running({ startedBy: "app" }, false));
      expect(note).toContain("earlier CADRE session");
      expect(note).not.toContain("cadre daemon stop");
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

  /**
   * The state an app update deliberately leaves behind: a new `cadre` on disk, the old one still
   * running. See the 2026-08-29 auto-update design §4.
   */
  describe("daemon version skew", () => {
    it("is absent when the running daemon is the version this app ships", () => {
      expect(daemonVersionSkew(running(), "0.1.0")).toBeUndefined();
    });

    it("reports both versions and the session count when they differ", () => {
      expect(daemonVersionSkew(running({ activeSessions: 2 }), "0.2.0")).toEqual({
        expected: "0.2.0",
        actual: "0.1.0",
        activeSessions: 2,
      });
    });

    /**
     * A daemon that predates the field must produce `undefined`, **not** `0`. It is the difference
     * between "nothing will be lost" and "we cannot tell", and the confirmation below hangs on it.
     */
    it("leaves the session count undefined when the daemon does not report one", () => {
      expect(daemonVersionSkew(running(), "0.2.0")?.activeSessions).toBeUndefined();
    });

    /**
     * A bundle built outside Vite reports `"dev"`, which is not a version. Comparing it would fire
     * on every development build forever, which is how a warning becomes furniture.
     */
    it("stays silent for a bundle with no real version", () => {
      expect(daemonVersionSkew(running(), "dev")).toBeUndefined();
      expect(daemonVersionSkew(running(), "")).toBeUndefined();
    });

    /**
     * A daemon *newer* than the app still reports. It is not the update case — it is a separately
     * updated CLI — but the disagreement is the fact worth surfacing, and the remedy offered
     * (restart onto what this app ships) is right in both directions.
     */
    it("reports a daemon newer than the app too", () => {
      expect(daemonVersionSkew(running({ cadreVersion: "0.3.0" }), "0.2.0")).toEqual({
        expected: "0.2.0",
        actual: "0.3.0",
        activeSessions: undefined,
      });
    });

    it("is absent for every non-running state", () => {
      expect(daemonVersionSkew({ state: "stopped", url: URL, canStart: true }, "0.2.0")).toBeUndefined();
      expect(daemonVersionSkew(null, "0.2.0")).toBeUndefined();
    });
  });

  /**
   * What the confirmation step says. The confirmation itself is unconditional — see `restartCost`
   * for why a reported zero does not earn a shortcut — so these three cases are copy selection, not
   * a gate.
   */
  describe("restart cost", () => {
    const skew = (activeSessions: number | undefined) => ({
      expected: "0.2.0",
      actual: "0.1.0",
      activeSessions,
    });

    it("reports the count when the daemon gives one", () => {
      expect(restartCost(skew(1))).toEqual({ kind: "known", count: 1 });
      expect(restartCost(skew(7))).toEqual({ kind: "known", count: 7 });
    });

    /** Zero is a real answer and gets its own sentence — but not its own shortcut. */
    it("distinguishes a reported zero from a missing answer", () => {
      expect(restartCost(skew(0))).toEqual({ kind: "none" });
      expect(restartCost(skew(undefined))).toEqual({ kind: "unknown" });
    });

    /**
     * The case that matters most, and the one an earlier version of this got wrong: an unknown
     * count comes from a daemon too old to report one — precisely the daemon this prompt exists
     * for — so it must never collapse into `none`, which reads as "nothing will be lost".
     */
    it("never reports an unknown count as none", () => {
      expect(restartCost(skew(undefined)).kind).not.toBe("none");
    });
  });

  /**
   * #451. Every case below is a *reason to stay silent* except the first, and that ratio is the
   * design: this fires when an engine on this machine was built from a commit older than the one
   * the app was built from, and in no other circumstance. A diagnostic that also fires for a
   * perfectly normal setup is one people learn to scroll past.
   */
  describe("engine build skew", () => {
    const APP = { commit: "bbbbbbb", committedAt: "2026-08-25T12:00:00+00:00" };
    const older = { commit: "aaaaaaa", committedAt: "2026-08-01T12:00:00+00:00" };
    const newer = { commit: "ccccccc", committedAt: "2026-08-30T12:00:00+00:00" };

    it("reports an engine built from a commit older than the app's", () => {
      expect(engineBuildSkew(running({ build: older }), APP)).toEqual({
        engineCommit: "aaaaaaa",
        engineCommittedAt: "2026-08-01T12:00:00+00:00",
        appCommit: "bbbbbbb",
      });
    });

    /**
     * The asymmetry, stated as a test because it is the decision most likely to be "tidied" later.
     *
     * A *newer* engine is silent. It is the ordinary shape of a machine where `cargo install` ran
     * more recently than the app was packaged, and the protocol degrades in that direction by
     * design — unknown fields are dropped, open enums fall back — so an app talking to a newer
     * engine loses nothing it knows how to ask for. An *older* engine is the one that silently
     * lacks a feature the user is looking for, which is the failure this exists for.
     */
    it("says nothing about an engine newer than the app", () => {
      expect(engineBuildSkew(running({ build: newer }), APP)).toBeUndefined();
    });

    it("says nothing when both were built from the same commit", () => {
      expect(engineBuildSkew(running({ build: APP }), APP)).toBeUndefined();
      // Same revision, different recorded time — a rebase or an amended committer date. The commit
      // is the identity; the timestamp only orders two *different* ones.
      expect(engineBuildSkew(running({ build: { ...APP, committedAt: older.committedAt } }), APP))
        .toBeUndefined();
    });

    /**
     * Absence is "this engine does not say", never "this engine is old".
     *
     * Two real populations answer nothing: an engine predating the field, and a release built from
     * a source tarball with no git to ask. Warning on either would fire on every such install
     * forever, with no action that could clear it.
     */
    it("says nothing when either side names no revision", () => {
      expect(engineBuildSkew(running(), APP)).toBeUndefined();
      expect(engineBuildSkew(running({ build: older }), null)).toBeUndefined();
      expect(engineBuildSkew(running(), null)).toBeUndefined();
    });

    /** An unorderable timestamp is an unanswerable question, and guessing is how skew becomes an
     *  unrelated symptom later — the same rule `protocolCompatibility` applies to an unparsable
     *  version. */
    it("says nothing when a timestamp cannot be ordered", () => {
      expect(engineBuildSkew(running({ build: { commit: "aaaaaaa", committedAt: "yesterday" } }), APP))
        .toBeUndefined();
      expect(engineBuildSkew(running({ build: older }), { commit: "bbbbbbb", committedAt: "soon" }))
        .toBeUndefined();
    });

    it("is absent for every non-running state", () => {
      expect(engineBuildSkew({ state: "stopped", url: URL, canStart: true }, APP)).toBeUndefined();
      expect(engineBuildSkew({ state: "starting", url: URL }, APP)).toBeUndefined();
      expect(engineBuildSkew(null, APP)).toBeUndefined();
    });

    /**
     * Offsets are compared as instants, not as strings.
     *
     * `git log --format=%cI` emits the committer's *local* offset, so the engine's stamp and the
     * app's routinely carry different ones — two builds minutes apart can sort the wrong way
     * lexicographically. This is the case a `<` on the raw strings gets wrong.
     */
    it("compares instants rather than the text of a timestamp", () => {
      // 2026-08-25T09:00+08:00 is 01:00Z — an hour *before* the app's 02:00Z, though it sorts after.
      const engine = { commit: "aaaaaaa", committedAt: "2026-08-25T09:00:00+08:00" };
      const app = { commit: "bbbbbbb", committedAt: "2026-08-25T02:00:00+00:00" };
      expect(engineBuildSkew(running({ build: engine }), app)?.engineCommit).toBe("aaaaaaa");
    });
  });
});
