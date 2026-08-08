import { execFile } from "node:child_process";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { PROTOCOL_VERSION, isProtocolCompatible, type DaemonInfoResultMsg } from "@cadre/protocol";
import { TransportClient } from "@cadre/transport";
import { hintFor, type PortConflict } from "./errors.js";

/**
 * The §7.2 probe: classify whatever is (or is not) at `daemonUrl` in three escalating steps, and
 * never guess. P1 is a TCP connect, P2 is the `daemon.info` handshake, P3 is consistency — the boot
 * nonce and the protocol version.
 *
 * The rule the rest of the design rests on: **adopt what answers, refuse what does not, start
 * nothing over the top of either** (D4). A port that accepts TCP but fails P2 is a conflict to be
 * reported with the offender's pid, not a port to rebind (§7.7).
 */
export const TCP_PROBE_TIMEOUT_MS = 500;
export const INFO_PROBE_TIMEOUT_MS = 1_500;

/** D1: one daemon, one URL. The default the CLI and the app both start from. */
export const DEFAULT_DAEMON_PORT = 7878;
export const DEFAULT_DAEMON_URL = `ws://127.0.0.1:${DEFAULT_DAEMON_PORT}`;

/** P1: something is listening. Cheapest possible check, and the only one that is free of protocol. */
export function tcpAccepting(host: string, port: number, timeoutMs = TCP_PROBE_TIMEOUT_MS): Promise<boolean> {
  if (!Number.isInteger(port) || port <= 0) return Promise.resolve(false);
  return new Promise((resolve) => {
    const socket = createConnection({ host, port });
    const settle = (accepting: boolean): void => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(accepting);
    };
    socket.setTimeout(timeoutMs, () => settle(false));
    socket.once("connect", () => settle(true));
    socket.once("error", () => settle(false));
  });
}

/**
 * P2: ask the daemon to identify itself. Answered before authentication by design (§12.3), so the
 * `token` is optional here too — it is passed when known so the connection is not dropped by a
 * daemon that requires one for anything further.
 *
 * **The probe deliberately does not declare `protocolVersion` in its hello.** A versioned hello is
 * gated, and a gated hello against an incompatible daemon is closed before `daemon.info` can
 * answer — which would turn the one case the probe exists to diagnose ("running, but speaking a
 * version you cannot use") into the least useful classification it has ("not a CADRE daemon").
 * The probe is a diagnostic, not a session client: it reports skew, and the gate on the connections
 * that carry real commands does the refusing.
 *
 * The timeout covers the **whole** exchange including the WebSocket upgrade, because the case this
 * has to survive is a listener that accepts the TCP connection and then never speaks: `connect()`
 * alone would stay pending forever and take the caller's event loop with it.
 */
export async function requestDaemonInfo(
  url: string,
  options: { token?: string; timeoutMs?: number } = {},
): Promise<DaemonInfoResultMsg | null> {
  const client = new TransportClient(url);
  let timer: NodeJS.Timeout | undefined;
  try {
    const answered = new Promise<DaemonInfoResultMsg | null>((resolve) => {
      client.onEvent((event) => {
        if (event.type === "daemon.info.result") resolve(event);
      });
    });
    const expired = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), options.timeoutMs ?? INFO_PROBE_TIMEOUT_MS);
    });
    const exchange = (async () => {
      await client.connect();
      client.send({
        type: "client.hello",
        userId: "cadre-probe",
        name: "cadre-probe",
        ...(options.token === undefined ? {} : { token: options.token }),
      });
      client.send({ type: "daemon.info" });
      return await answered;
    })().catch(() => null);
    // Refused, not a WebSocket, or closed mid-handshake: all "does not speak CADRE".
    return await Promise.race([exchange, expired]);
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

export interface DaemonUrlParts {
  host: string;
  port: number;
}

/** `ws://127.0.0.1:7878` → `{ host, port }`. Throws rather than probing a URL it misread. */
export function parseDaemonUrl(url: string): DaemonUrlParts {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error(`invalid daemon url: ${url}`);
  }
  if (parsed.hostname.length === 0) throw new Error(`invalid daemon url: ${url}`);
  return {
    // `new URL` keeps the brackets on an IPv6 literal; a TCP connect must not see them.
    host: parsed.hostname.replace(/^\[|\]$/g, ""),
    port: parsed.port.length > 0 ? Number(parsed.port) : DEFAULT_DAEMON_PORT,
  };
}

export type { PortConflict };

export type ProbeResult =
  | { state: "stopped"; url: string }
  | {
      state: "running";
      url: string;
      info: DaemonInfoResultMsg;
      /** P3: `false` when a local `daemon.lock` exists and records a different boot (§7.2). */
      nonceMatchesLock: boolean;
      /**
       * P3: present when the daemon speaks a different protocol version. The *probe* never refuses
       * (§7.2) — it reports. `compatible` says what a real client connection would do about it:
       * false means a versioned `client.hello` to this daemon is refused with
       * `daemon.protocol.mismatch`, true means the difference is patch-level and harmless.
       */
      skew?: { expected: string; actual: string; compatible: boolean };
    }
  | {
      state: "failed";
      url: string;
      kind: "port-in-use";
      reason: string;
      hint: string;
      conflict?: PortConflict;
    };

export interface ProbeOptions {
  url?: string;
  /** The loopback token, when the caller could read it from `daemon.lock` (§12.3). */
  token?: string;
  /**
   * The nonce a local `daemon.lock` records, for P3. Passed in rather than read here: `daemon.info`
   * is the only source of a daemon's identity, and a loopback-forwarded daemon has no local lock
   * (§7.2).
   */
  expectedNonce?: string;
  expectedProtocolVersion?: string;
  tcpTimeoutMs?: number;
  infoTimeoutMs?: number;
  /** Shell out to resolve the offending pid/process name for a port conflict (§7.7). */
  resolveConflict?: boolean;
}

export async function probeDaemon(options: ProbeOptions = {}): Promise<ProbeResult> {
  const url = options.url ?? DEFAULT_DAEMON_URL;
  const { host, port } = parseDaemonUrl(url);

  if (!(await tcpAccepting(host, port, options.tcpTimeoutMs))) return { state: "stopped", url };

  const info = await requestDaemonInfo(url, {
    ...(options.token === undefined ? {} : { token: options.token }),
    ...(options.infoTimeoutMs === undefined ? {} : { timeoutMs: options.infoTimeoutMs }),
  });

  if (info === null) {
    const conflict = options.resolveConflict === true ? await resolvePortOwner(port) : null;
    const owner = conflict === null ? "another process" : `pid ${conflict.pid} (${conflict.processName})`;
    return {
      state: "failed",
      url,
      kind: "port-in-use",
      reason: `port ${port} is in use by ${owner}, which is not a CADRE daemon`,
      hint: hintFor("port-in-use"),
      ...(conflict === null ? {} : { conflict }),
    };
  }

  const expected = options.expectedProtocolVersion ?? PROTOCOL_VERSION;
  return {
    state: "running",
    url,
    info,
    nonceMatchesLock: options.expectedNonce === undefined ? true : options.expectedNonce === info.nonce,
    ...(info.protocolVersion === expected
      ? {}
      : { skew: { expected, actual: info.protocolVersion, compatible: isProtocolCompatible(expected, info.protocolVersion) } }),
  };
}

const run = promisify(execFile);

/** How long the OS is given to name a port's owner. Diagnostics must never block a verb for long. */
const PORT_OWNER_TIMEOUT_MS = 8_000;

/**
 * §7.7: who holds this port? Diagnostics only — the answer is copy for the user, never a decision
 * input, because "not a CADRE daemon" was already established by P2 failing.
 */
export async function resolvePortOwner(port: number): Promise<PortConflict | null> {
  try {
    return process.platform === "win32" ? await windowsPortOwner(port) : await unixPortOwner(port);
  } catch {
    // No PowerShell, no `lsof`, or a permission refusal: report the conflict without the offender.
    return null;
  }
}

async function windowsPortOwner(port: number): Promise<PortConflict | null> {
  const script = [
    `$c = Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue |`,
    "Select-Object -First 1;",
    "if ($null -ne $c) {",
    "  $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue;",
    "  Write-Output \"$($c.OwningProcess)`t$(if ($null -ne $p) { $p.ProcessName } else { 'unknown' })\"",
    "}",
  ].join(" ");
  const { stdout } = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    timeout: PORT_OWNER_TIMEOUT_MS,
    windowsHide: true,
  });
  const [pid, name] = stdout.trim().split("\t");
  if (pid === undefined || pid.length === 0) return null;
  return { pid: Number(pid), processName: name ?? "unknown", port };
}

async function unixPortOwner(port: number): Promise<PortConflict | null> {
  const { stdout } = await run("lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], {
    timeout: PORT_OWNER_TIMEOUT_MS,
  });
  // `-F` output is one field per line, prefixed by its tag: `p<pid>`, `c<command>`.
  let pid: number | undefined;
  let name: string | undefined;
  for (const line of stdout.split("\n")) {
    if (line.startsWith("p") && pid === undefined) pid = Number(line.slice(1));
    else if (line.startsWith("c") && name === undefined) name = line.slice(1);
  }
  if (pid === undefined || Number.isNaN(pid)) return null;
  return { pid, processName: name ?? "unknown", port };
}
