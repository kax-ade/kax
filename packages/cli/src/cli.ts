import { hostname } from "node:os";
import { parseArgs } from "node:util";
import type { Vendor } from "@cadre/protocol";
import { RelayTransportClient, TransportClient, type SessionTransport } from "@cadre/transport";
import { startDaemon } from "./daemon.js";
import { defaultConfigDir, readUserConfig, runLogin, runPair } from "./pair.js";
import { runSession, type PermissionPolicy } from "./session-client.js";

export type ParsedCommand =
  | { cmd: "up"; port: number }
  | { cmd: "pair"; url: string; code: string; name: string }
  | { cmd: "login"; url: string; code: string; name: string }
  | { cmd: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; url: string; permissions: PermissionPolicy; name?: string; lock: boolean; machine?: string }
  | { cmd: "error"; message: string };

const USAGE = [
  "usage:",
  "  cadre up [--port <n>]",
  "  cadre pair <relay-url> <code> [--name <machine-name>]",
  "  cadre login <relay-url> <code> [--name <display-name>]",
  "  cadre spawn --vendor claude|codex [--adapter <id>] [--cwd <path>] [--url <ws-url>] [--machine <machineId>] [--permissions allow|deny|prompt] [--name <display-name>] [--lock]",
].join("\n");

export function parseCliArgs(argv: string[]): ParsedCommand {
  const [sub, ...rest] = argv;
  try {
    if (sub === "up") {
      const { values } = parseArgs({ args: rest, options: { port: { type: "string" } }, allowPositionals: false });
      return { cmd: "up", port: values.port ? Number(values.port) : 7878 };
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
        options: { name: { type: "string" } },
      });
      const [url, code] = positionals;
      if (!url || !code) return { cmd: "error", message: "usage: cadre login <relay-url> <code> [--name <display-name>]" };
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
  waitForShutdown(): Promise<void>;
}

export async function main(argv: string[], io: CliIo): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.cmd === "error") {
    io.stderr(parsed.message);
    io.stderr(USAGE);
    return 2;
  }

  if (parsed.cmd === "up") {
    const handle = await startDaemon({ port: parsed.port, mirror: true, relay: true });
    io.stdout(`cadre daemon listening on ws://127.0.0.1:${handle.port}`);
    await io.waitForShutdown();
    await handle.stop();
    return 0;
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

  let client: SessionTransport;
  if (parsed.machine) {
    const user = readUserConfig(defaultConfigDir());
    if (!user) {
      io.stderr("error: not logged in — run `cadre login <relay-url> <code>` first");
      return 1;
    }
    client = new RelayTransportClient({
      relayUrl: user.relayUrl,
      machineId: parsed.machine,
      identity: { userId: user.userId, publicKey: user.publicKey, secretKey: user.secretKey },
    });
  } else {
    client = new TransportClient(parsed.url);
  }
  try {
    await runSession({
      client,
      spawn: { vendor: parsed.vendor, cwd: parsed.cwd, adapterId: parsed.adapterId },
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
