import { describe, it, expect } from "vitest";
import { ClientCommand, ClientHello } from "./commands.js";
import { DaemonEvent, DaemonInfoResult } from "./events.js";

const info = {
  type: "daemon.info.result",
  pid: 4242,
  port: 7878,
  url: "ws://127.0.0.1:7878",
  stateDir: "C:/Users/u/.cadre",
  logFile: "C:/Users/u/.cadre/logs/daemon.log",
  nonce: "boot-abc123",
  cadreVersion: "0.0.0",
  protocolVersion: "1",
  nodeVersion: "v26.2.0",
  startedBy: "app",
  startedAt: "2026-08-06T12:00:00.000Z",
  capabilities: ["claude", "codex"],
  bindings: [{ bindingId: "b1", relayUrl: "https://relay.test", machineId: "m-1" }],
};

describe("daemon control messages", () => {
  it("accepts daemon.info and daemon.shutdown in the command union", () => {
    expect(ClientCommand.safeParse({ type: "daemon.info" }).success).toBe(true);
    expect(ClientCommand.safeParse({ type: "daemon.shutdown" }).success).toBe(true);
  });

  it("accepts daemon.info.result and the shutdown ack in the event union", () => {
    expect(DaemonEvent.safeParse(info).success).toBe(true);
    expect(DaemonEvent.safeParse({ type: "daemon.shutdown.ack", accepted: true }).success).toBe(true);
    expect(DaemonEvent.safeParse({
      type: "daemon.shutdown.ack", accepted: false, reason: "2 sessions running",
    }).success).toBe(true);
  });

  // The nonce is what distinguishes a live lock holder from a recycled pid (§7.6), so a result
  // without one must not parse — otherwise the lock's crash-recovery rule loses its tie-breaker.
  it("rejects a result missing the boot nonce", () => {
    const { nonce, ...withoutNonce } = info;
    expect(nonce).toBeDefined();
    expect(DaemonInfoResult.safeParse(withoutNonce).success).toBe(false);
  });

  it("rejects an unknown startedBy", () => {
    expect(DaemonInfoResult.safeParse({ ...info, startedBy: "systemd" }).success).toBe(false);
  });

  // `login` is the fourth origin: an OS mechanism started it, so a client must not offer Stop —
  // a supervisor puts it straight back, and `cadre daemon disable` is the real action.
  it("accepts login as an origin", () => {
    expect(DaemonInfoResult.safeParse({ ...info, startedBy: "login" }).success).toBe(true);
  });

  // Bindings are ids and URLs only; no secret ever rides in daemon.info.result.
  it("keeps key material out of bindings", () => {
    const parsed = DaemonInfoResult.parse(info);
    const keys = Object.keys(parsed.bindings[0]!);
    expect(keys).toEqual(["bindingId", "relayUrl", "machineId"]);
    expect(JSON.stringify(parsed)).not.toMatch(/secret|privateKey/i);
  });

  /**
   * `capabilities` says what a machine can launch; `unavailable` says why a supported vendor is not
   * in it. Optional in both directions: a daemon that predates the field sends nothing, and absent
   * has to mean "not reported" rather than "nothing is missing" — the fields that report an absence
   * are exactly the ones whose own absence must not be read as a claim.
   */
  it("carries the unavailable vendors, and parses a daemon that does not report them", () => {
    const withMissing = DaemonInfoResult.parse({
      ...info,
      capabilities: ["claude"],
      unavailable: [{ vendor: "codex", reason: "Codex CLI was not found on PATH (looked for codex)." }],
    });
    expect(withMissing.unavailable).toEqual([
      { vendor: "codex", reason: "Codex CLI was not found on PATH (looked for codex)." },
    ]);
    expect(DaemonInfoResult.parse(info).unavailable).toBeUndefined();
    // A reason is the whole point of the field, so an empty one is not a legal way to report one.
    expect(DaemonInfoResult.safeParse({ ...info, unavailable: [{ vendor: "codex", reason: "" }] }).success)
      .toBe(false);
    expect(DaemonInfoResult.safeParse({ ...info, unavailable: [{ vendor: "codex" }] }).success).toBe(false);
  });

  /**
   * The local daemon answers "how do I read your paths?" too, and for the same reason a relayed one
   * does: the client addresses every machine through one `cadre://` provider, so reading the field
   * for remote machines and `navigator.platform` for the local one would be the #33 bug with a
   * branch in front of it.
   */
  it("carries the daemon's own path rules, absently on a daemon that predates them", () => {
    expect(DaemonInfoResult.parse({ ...info, pathStyle: "windows" }).pathStyle).toBe("windows");
    expect(DaemonInfoResult.parse({ ...info, pathStyle: "posix" }).pathStyle).toBe("posix");
    expect(DaemonInfoResult.parse(info).pathStyle).toBeUndefined();
    // An unrecognised style degrades to "did not say" instead of failing the whole result, which is
    // what keeps a newer daemon readable by this client at all.
    expect(DaemonInfoResult.safeParse({ ...info, pathStyle: "vms" }).success).toBe(true);
    expect(DaemonInfoResult.parse({ ...info, pathStyle: "vms" }).pathStyle).toBeUndefined();
  });

  it("treats the client.hello token as optional so an untokened daemon keeps working", () => {
    expect(ClientHello.safeParse({ type: "client.hello", userId: "u-1", name: "U" }).success).toBe(true);
    const withToken = ClientHello.safeParse({ type: "client.hello", userId: "u-1", name: "U", token: "t" });
    expect(withToken.success).toBe(true);
    expect(ClientHello.safeParse({
      type: "client.hello", userId: "u-1", name: "U", token: "",
    }).success).toBe(false);
  });
});
