import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateSigningKeyPair } from "@cadre/crypto";
import { z } from "zod";

const RelayConfigSchema = z.object({
  relayUrl: z.string().min(1),
  machineId: z.string().min(1),
  publicKey: z.string().min(1),
  secretKey: z.string().min(1),
});
export type RelayConfig = z.infer<typeof RelayConfigSchema>;

const UserConfigSchema = z.object({
  relayUrl: z.string().min(1),
  userId: z.string().min(1),
  publicKey: z.string().min(1),
  secretKey: z.string().min(1),
  displayName: z.string().min(1),
});
export type UserConfig = z.infer<typeof UserConfigSchema>;

export function relayConfigPath(configDir: string): string {
  return join(configDir, "relay.json");
}

function readConfigFile<T>(path: string, schema: z.ZodType<T>, label: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  try {
    return schema.parse(JSON.parse(raw));
  } catch {
    console.error(`[cadre] ${label} is invalid — re-run the pairing/login command to regenerate it`);
    return null;
  }
}

export function readRelayConfig(configDir: string): RelayConfig | null {
  return readConfigFile(relayConfigPath(configDir), RelayConfigSchema, "relay.json");
}

export function userConfigPath(configDir: string): string {
  return join(configDir, "user.json");
}

export function readUserConfig(configDir: string): UserConfig | null {
  return readConfigFile(userConfigPath(configDir), UserConfigSchema, "user.json");
}

export function defaultConfigDir(): string {
  return process.env.CADRE_CONFIG_DIR ?? join(homedir(), ".cadre");
}

export async function runEnrollMachine(opts: {
  relayUrl: string;
  authKey: string;
  name: string;
  configDir: string;
  fetchImpl?: typeof fetch;
}): Promise<{ machineId: string; workspaceId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = generateSigningKeyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/machine`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ authKey: opts.authKey, publicKey: keyPair.publicKey, name: opts.name }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`enroll failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { machineId, workspaceId } = (await res.json()) as { machineId: string; workspaceId: string };
  const config: RelayConfig = { relayUrl, machineId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = relayConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { machineId, workspaceId, configPath };
}

export async function runDeviceLogin(opts: {
  relayUrl: string;
  configDir: string;
  displayName?: string;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => void;
  delayMs?: (ms: number) => Promise<void>;
  pollLimit?: number;
}): Promise<{ userId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const delayMs = opts.delayMs ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const openBrowser = opts.openBrowser ?? ((url: string) => {
    // @ts-expect-error optional dependency; print the URL when it is not installed.
    void import("open").then((open) => open.default(url)).catch(() => console.log(`open this URL: ${url}`));
  });
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = generateSigningKeyPair();
  const startRes = await fetchImpl(`${relayUrl}/auth/device/start`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ deviceKind: "cli", devicePublicKey: keyPair.publicKey }),
  });
  if (!startRes.ok) {
    const body = (await startRes.json().catch(() => ({}))) as { error?: string };
    throw new Error(`device login start failed (${startRes.status}): ${body.error ?? "unknown error"}`);
  }
  const start = (await startRes.json()) as {
    deviceCode: string; userCode: string; verificationUrl: string; interval: number; expiresAt: string;
  };
  openBrowser(start.verificationUrl);

  let poll: { status: "authorization_pending" | "denied" | "expired" | "ok"; token?: string; refreshToken?: string; userId?: string };
  const pollLimit = opts.pollLimit ?? 200;
  for (let i = 0; i < pollLimit; i += 1) {
    const pollRes = await fetchImpl(`${relayUrl}/auth/device/poll`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ deviceCode: start.deviceCode }),
    });
    if (!pollRes.ok) {
      const body = (await pollRes.json().catch(() => ({}))) as { error?: string };
      throw new Error(`device login poll failed (${pollRes.status}): ${body.error ?? "unknown error"}`);
    }
    poll = (await pollRes.json()) as typeof poll;
    if (poll.status !== "authorization_pending") {
      if (poll.status === "ok") {
        if (!poll.userId) throw new Error("device login succeeded without userId");
        const config: UserConfig = {
          relayUrl, userId: poll.userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey,
          displayName: opts.displayName ?? poll.userId,
        };
        mkdirSync(opts.configDir, { recursive: true });
        const configPath = userConfigPath(opts.configDir);
        writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
        return { userId: poll.userId, configPath };
      }
      throw new Error(`device login ${poll.status}`);
    }
    await delayMs(start.interval * 1000);
  }
  throw new Error("device login timed out");
}

/** @deprecated Use runEnrollMachine with a workspace auth key. */
export async function runPair(opts: {
  relayUrl: string; code: string; name: string; configDir: string; fetchImpl?: typeof fetch;
}): Promise<{ machineId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = generateSigningKeyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/machine`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: opts.code, publicKey: keyPair.publicKey, name: opts.name }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`pairing failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { machineId } = (await res.json()) as { machineId: string };
  const config: RelayConfig = {
    relayUrl, machineId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey,
  };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = relayConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { machineId, configPath };
}

export async function runLogin(opts: {
  relayUrl: string; code: string; displayName: string; configDir: string; fetchImpl?: typeof fetch;
}): Promise<{ userId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = generateSigningKeyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/user`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: opts.code, publicKey: keyPair.publicKey, displayName: opts.displayName }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`login failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { userId } = (await res.json()) as { userId: string };
  const config: UserConfig = {
    relayUrl, userId, publicKey: keyPair.publicKey, secretKey: keyPair.secretKey, displayName: opts.displayName,
  };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = userConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { userId, configPath };
}
