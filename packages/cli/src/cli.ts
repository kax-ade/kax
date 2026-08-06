import { hostname } from "node:os";
import { parseArgs } from "node:util";
import type { DaemonEventMsg, MachineInfo, SessionSummary, Vendor } from "@cadre/protocol";
import type { PeerFactory } from "@cadre/transport";
import { MultiMachineTransport, RelayTransportClient, TransportClient, relayAuthenticate, type SessionTransport } from "@cadre/transport";
import { startDaemon } from "./daemon.js";
import { clearDaemonErrorFile, writeDaemonErrorFile } from "./daemon-control/error-file.js";
import { classifyStartFailure, EXIT_CODE_FOR_KIND, EXIT_OK } from "./daemon-control/errors.js";
import { FileLogSink } from "./daemon-control/log-sink.js";
import { ensureStateDir } from "./daemon-control/paths.js";
import { fetchMachines, resolveSessionMachine } from "./fanout.js";
import { defaultConfigDir, readBindings, readUserConfig, removeBinding, runDeviceLogin, runEnrollMachine, runLogin, runPair } from "./pair.js";
import { runSession, type PermissionPolicy } from "./session-client.js";
import type { ShutdownSignal } from "./shutdown.js";

/** WebRTC is an optimization: if the native binding is unavailable, stay on the socket floor. */
async function loadNodePeerFactory(): Promise<PeerFactory | undefined> {
  try {
    return (await import("@cadre/transport/webrtc-node")).createNodePeer;
  } catch {
    return undefined;
  }
}

export type ParsedCommand =
  | { cmd: "up"; port: number; mirror: boolean }
  | { cmd: "pair"; url: string; code: string; name: string }
  | { cmd: "login"; url: string; code: string; name: string }
  | { cmd: "login-key"; url: string; authKey: string; name: string }
  | { cmd: "login-device"; url: string; name: string }
  | { cmd: "bindings" }
  | { cmd: "logout"; relayUrl: string; workspaceId?: string }
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy; name?: string; lock: boolean; machine?: string; relayOnly: boolean }
  | { cmd: "ps"; url?: string }
  | { cmd: "attach"; sessionId: string; url?: string; permissions: PermissionPolicy; relayOnly: boolean; name?: string }
  | { cmd: "users" }
  | { cmd: "share"; machineId: string; userId: string; role: "collaborator" | "observer" }
  | { cmd: "error"; message: string };

const USAGE = [
  "usage:",
  "  cadre up [--port <n>] [--no-mirror]",
  "  cadre pair <relay-url> <code> [--name <machine-name>]",
  "  cadre login <relay-url> --key <auth-key> [--name <machine-name>]",
  "  cadre login <relay-url> [--name <display-name>]",
  "  cadre login <relay-url> <code> [--name <display-name>]",
  "  cadre bindings",
  "  cadre logout --relay <relay-url> [--workspace <workspace-id>]",
  "  cadre users",
  "  cadre share <machineId> <userId> [--role collaborator|observer]",
  "  cadre ps [--url <relay-url>]",
  "  cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]",
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--url <ws-url>] [--machine <machineId>] [--relay-only] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]",
].join("\n");

export function parseCliArgs(argv: string[]): ParsedCommand {
  const [sub, ...rest] = argv;
  try {
    if (sub === "up") {
      // parseArgs has no --no-x negation, so the flag is declared literally.
      const { values } = parseArgs({
        args: rest,
        options: { port: { type: "string" }, "no-mirror": { type: "boolean" } },
        allowPositionals: false,
      });
      return { cmd: "up", port: values.port ? Number(values.port) : 7878, mirror: !values["no-mirror"] };
    }
    if (sub === "users") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "users" };
    }
    if (sub === "bindings") {
      parseArgs({ args: rest, options: {}, allowPositionals: false });
      return { cmd: "bindings" };
    }
    if (sub === "logout") {
      const { values } = parseArgs({
        args: rest,
        options: { relay: { type: "string" }, workspace: { type: "string" } },
        allowPositionals: false,
      });
      if (!values.relay) return { cmd: "error", message: "usage: cadre logout --relay <relay-url> [--workspace <workspace-id>]" };
      return {
        cmd: "logout",
        relayUrl: values.relay,
        ...(values.workspace ? { workspaceId: values.workspace } : {}),
      };
    }
    if (sub === "share") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { role: { type: "string" } },
      });
      const [machineId, userId] = positionals;
      if (!machineId || !userId) return { cmd: "error", message: "usage: cadre share <machineId> <userId> [--role collaborator|observer]" };
      const role = values.role ?? "collaborator";
      if (role !== "collaborator" && role !== "observer") {
        return { cmd: "error", message: "--role must be collaborator or observer" };
      }
      return { cmd: "share", machineId, userId, role };
    }
    if (sub === "ps") {
      const { values } = parseArgs({
        args: rest,
        options: { url: { type: "string" } },
        allowPositionals: false,
      });
      return { cmd: "ps", ...(values.url ? { url: values.url } : {}) };
    }
    if (sub === "attach") {
      const { values, positionals } = parseArgs({
        args: rest,
        options: {
          url: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
          "relay-only": { type: "boolean" },
        },
        allowPositionals: true,
      });
      const [sessionId, extra] = positionals;
      if (!sessionId || extra) {
        return { cmd: "error", message: "usage: cadre attach <sessionId> [--url <relay-url>] [--permissions allow|deny|prompt] [--relay-only] [--name <display-name>]" };
      }
      const permissions = values.permissions ?? "prompt";
      if (permissions !== "allow" && permissions !== "deny" && permissions !== "prompt") {
        return { cmd: "error", message: "--permissions must be allow, deny, or prompt" };
      }
      return {
        cmd: "attach",
        sessionId,
        permissions,
        relayOnly: values["relay-only"] ?? false,
        ...(values.url ? { url: values.url } : {}),
        ...(values.name ? { name: values.name } : {}),
      };
    }
    if (sub === "spawn") {
      const { values } = parseArgs({
        args: rest,
        options: {
          vendor: { type: "string" },
          cwd: { type: "string" },
          adapter: { type: "string" },
          url: { type: "string" },
          machine: { type: "string" },
          permissions: { type: "string" },
          name: { type: "string" },
          lock: { type: "boolean" },
          "relay-only": { type: "boolean" },
        },
        allowPositionals: false,
      });
      if (values.vendor !== "claude" && values.vendor !== "codex") {
        return { cmd: "error", message: "--vendor must be claude or codex" };
      }
      const permissions = values.permissions ?? "prompt";
      if (permissions !== "allow" && permissions !== "deny" && permissions !== "prompt") {
        return { cmd: "error", message: "--permissions must be allow, deny, or prompt" };
      }
      return {
        cmd: "spawn",
        vendor: values.vendor,
        cwd: values.cwd ?? process.cwd(),
        adapterId: values.adapter,
        url: values.url ?? "ws://127.0.0.1:7878",
        permissions,
        name: values.name,
        lock: values.lock ?? false,
        relayOnly: values["relay-only"] ?? false,
        ...(values.machine ? { machine: values.machine } : {}),
      };
    }
    if (sub === "pair") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { name: { type: "string" } },
      });
      const [url, code] = positionals;
      if (!url || !code) return { cmd: "error", message: "usage: cadre pair <relay-url> <code> [--name <machine-name>]" };
      return { cmd: "pair", url, code, name: values.name ?? hostname() };
    }
    if (sub === "login") {
      const { values, positionals } = parseArgs({
        args: rest, allowPositionals: true,
        options: { name: { type: "string" }, key: { type: "string" } },
      });
      const [url, code, extra] = positionals;
      if (values.key !== undefined) {
        if (!url || code || extra) return { cmd: "error", message: "usage: cadre login <relay-url> --key <auth-key> [--name <machine-name>]" };
        return { cmd: "login-key", url, authKey: values.key, name: values.name ?? hostname() };
      }
      if (!url) return { cmd: "error", message: "usage: cadre login <relay-url> [--name <display-name>]" };
      if (!code) return { cmd: "login-device", url, name: values.name ?? hostname() };
      if (extra) return { cmd: "error", message: "usage: cadre login <relay-url> <code> [--name <display-name>]" };
      return { cmd: "login", url, code, name: values.name ?? hostname() };
    }
    return { cmd: "error", message: `unknown command: ${sub ?? "(none)"}` };
  } catch (err) {
    return { cmd: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

export interface CliIo {
  stdout(line: string): void;
  stderr(line: string): void;
  input: AsyncIterable<string>;
  userId: string;
  name: string;
  /** Resolves with the signal that asked for the shutdown, when there was one (§7.5). */
  waitForShutdown(): Promise<ShutdownSignal | void>;
}

const PS_GRACE_MS = 1500;

function addPsSummary(sessions: Map<string, Map<string, SessionSummary>>, summary: SessionSummary): void {
  const machineSessions = sessions.get(summary.machineId) ?? new Map<string, SessionSummary>();
  machineSessions.set(summary.sessionId, summary);
  sessions.set(summary.machineId, machineSessions);
}

function printPsRoster(
  machines: MachineInfo[],
  sessions: Map<string, Map<string, SessionSummary>>,
  stdout: (line: string) => void,
): void {
  for (const machine of machines) {
    const state = machine.online ? "online" : "offline";
    const caps = machine.online ? `  caps=${machine.capabilities.join(",")}` : "";
    stdout(`${machine.name}  ${machine.machineId}  ${state}${caps}`);
    if (!machine.online) continue;

    const machineSessions = [...(sessions.get(machine.machineId)?.values() ?? [])];
    if (machineSessions.length === 0) {
      stdout("  (no sessions)");
      continue;
    }

    for (const session of machineSessions) {
      const readOnly = session.class === "human-started" ? "  [read-only]" : "";
      stdout(`  ${session.sessionId}  ${session.vendor}  ${session.status}  ${session.cwd}${readOnly}`);
    }
  }
}

/**
 * Enforcement of the loopback token is opt-in until the app carries it (§12.3, work item B9).
 * The daemon always *mints* one into `daemon.lock`; requiring it before the clients that cannot yet
 * read the lock file — the desktop app's local connect, and `cadre spawn --url ws://127.0.0.1:…` —
 * have been taught to send it would lock them out of every local session.
 */
function requireLoopbackToken(): boolean {
  return ["1", "true"].includes(process.env.CADRE_REQUIRE_TOKEN ?? "");
}

/**
 * `cadre up` — the foreground daemon, and the process a detached start (§7.4) actually runs. It owns
 * the state-dir lock (§7.6), the file log (§8) and the one-shot `daemon.error.json` (§8.4), because
 * a detached daemon has no other way to report why it never came up.
 */
async function runUp(parsed: Extract<ParsedCommand, { cmd: "up" }>, io: CliIo): Promise<number> {
  const stateDir = ensureStateDir(defaultConfigDir());
  const sink = FileLogSink.open({ stateDir });
  sink.patchConsole();
  sink.installFatalHandlers();
  try {
    // --no-mirror > config.json mirror.enabled > default on. See DESIGN.md §6.2.
    const handle = await startDaemon({
      port: parsed.port,
      mirror: parsed.mirror,
      relay: true,
      lock: true,
      requireToken: requireLoopbackToken(),
    });
    const info = handle.info();
    sink.banner({ ...info });
    clearDaemonErrorFile(stateDir);
    io.stdout(`cadre daemon listening on ${info.url}`);
    // Either a signal (§7.5) or a client's daemon.shutdown; both run the real shutdown path.
    const reason = await Promise.race([io.waitForShutdown(), handle.shutdownRequested]);
    sink.write("INFO", "cadred", `shutting down (${reason ?? "daemon.shutdown"})`);
    await handle.stop();
    return EXIT_OK;
  } catch (err) {
    const failure = classifyStartFailure(err);
    writeDaemonErrorFile(stateDir, { ...failure, logTail: sink.tail() });
    sink.write("ERROR", "cadred", `start failed (${failure.kind}): ${failure.message}`);
    io.stderr(`error: ${failure.message}`);
    io.stderr(`hint: ${failure.hint}`);
    return EXIT_CODE_FOR_KIND[failure.kind];
  } finally {
    sink.close();
  }
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.cmd === "error") {
    io.stderr(parsed.message);
    io.stderr(USAGE);
    return 2;
  }

  if (parsed.cmd === "up") {
    return runUp(parsed, io);
  }

  if (parsed.cmd === "pair") {
    try {
      const { machineId, configPath } = await runPair({
        relayUrl: parsed.url, code: parsed.code, name: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`paired as machine ${machineId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "login") {
    try {
      const { userId, configPath } = await runLogin({
        relayUrl: parsed.url, code: parsed.code, displayName: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`logged in as user ${userId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "login-key") {
    try {
      const { machineId, workspaceId, configPath } = await runEnrollMachine({
        relayUrl: parsed.url, authKey: parsed.authKey, name: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`paired as machine ${machineId} in workspace ${workspaceId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "login-device") {
    try {
      const { userId, configPath } = await runDeviceLogin({
        relayUrl: parsed.url, displayName: parsed.name, configDir: defaultConfigDir(),
      });
      io.stdout(`logged in as user ${userId}; config written to ${configPath}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "bindings") {
    for (const binding of readBindings(defaultConfigDir())) {
      io.stdout(`${binding.bindingId}  ${binding.relayUrl}  ${binding.workspaceId}  ${binding.machineId}`);
    }
    return 0;
  }

  if (parsed.cmd === "logout") {
    const configDir = defaultConfigDir();
    let removed = 0;
    for (const binding of readBindings(configDir)) {
      if (binding.relayUrl !== parsed.relayUrl) continue;
      if (parsed.workspaceId !== undefined && binding.workspaceId !== parsed.workspaceId) continue;
      removeBinding(configDir, binding.bindingId);
      removed += 1;
    }
    io.stdout(`removed ${removed} binding${removed === 1 ? "" : "s"}`);
    return 0;
  }

  if (parsed.cmd === "ps") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in - run `cadre login <relay-url> <code>` first");
      return 1;
    }
    try {
      const relayUrl = parsed.url ?? user.relayUrl;
      const token = await relayAuthenticate(relayUrl, user.publicKey, user.secretKey);
      const machines = await fetchMachines(relayUrl, token);
      const transport = new MultiMachineTransport({
        relayUrl,
        identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
        clientHello: { userId: user.userId, name: user.displayName },
      });
      const sessions = new Map<string, Map<string, SessionSummary>>();
      const unsubscribe = transport.onEvent((event: DaemonEventMsg) => {
        if (event.type !== "session.list.result") return;
        for (const session of event.sessions) addPsSummary(sessions, session);
      });
      try {
        await transport.connect();
        for (const machine of machines) {
          if (machine.online) await transport.addMachine(machine.machineId);
        }
        await new Promise((resolve) => setTimeout(resolve, PS_GRACE_MS));
        printPsRoster(machines, sessions, io.stdout);
      } finally {
        unsubscribe();
        await transport.close();
      }
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "attach") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in - run `cadre login <relay-url> <code>` first");
      return 1;
    }
    try {
      const relayUrl = parsed.url ?? user.relayUrl;
      const token = await relayAuthenticate(relayUrl, user.publicKey, user.secretKey);
      const machineId = await resolveSessionMachine(relayUrl, token, parsed.sessionId);
      if (machineId === null) {
        io.stderr(`session ${parsed.sessionId} not found on any accessible machine`);
        return 1;
      }
      const client = new RelayTransportClient({
        relayUrl,
        machineId,
        identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
        peerFactory: await loadNodePeerFactory(),
        relayOnly: parsed.relayOnly,
      });
      await runSession({
        client,
        start: { mode: "attach", sessionId: parsed.sessionId },
        permissions: parsed.permissions,
        userId: io.userId,
        name: parsed.name ?? io.name,
        lock: false,
        stdout: io.stdout,
        stderr: io.stderr,
        input: io.input,
      });
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (parsed.cmd === "users" || parsed.cmd === "share") {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in - run `cadre login <relay-url> <code>` first");
      return 1;
    }
    try {
      const token = await relayAuthenticate(user.relayUrl, user.publicKey, user.secretKey);
      if (parsed.cmd === "users") {
        const res = await fetch(`${user.relayUrl}/users`, { headers: { authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`relay users failed: ${res.status}`);
        const users = (await res.json()) as { userId: string; displayName: string; online: boolean }[];
        for (const u of users) io.stdout(`${u.userId}  ${u.displayName}${u.online ? "  (online)" : ""}`);
        return 0;
      }
      const res = await fetch(`${user.relayUrl}/machines/${parsed.machineId}/shares`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ userId: parsed.userId, role: parsed.role }),
      });
      if (!res.ok) throw new Error(`relay share failed: ${res.status}`);
      io.stdout(`shared ${parsed.machineId} with ${parsed.userId} as ${parsed.role}`);
      return 0;
    } catch (err) {
      io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  let client: SessionTransport;
  if (parsed.machine) {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in - run `cadre login <relay-url> <code>` first");
      return 1;
    }
    client = new RelayTransportClient({
      relayUrl: user.relayUrl,
      machineId: parsed.machine,
      identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
      peerFactory: await loadNodePeerFactory(),
      relayOnly: parsed.relayOnly,
    });
  } else {
    client = new TransportClient(parsed.url);
  }
  try {
    await runSession({
      client,
      start: { mode: "spawn", vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId },
      permissions: parsed.permissions,
      userId: io.userId,
      name: parsed.name ?? io.name,
      lock: parsed.lock,
      stdout: io.stdout,
      stderr: io.stderr,
      input: io.input,
    });
    return 0;
  } catch (err) {
    io.stderr(`error: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}
