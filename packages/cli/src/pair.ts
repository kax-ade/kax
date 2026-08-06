import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { generateSigningKeyPair } from "@cadre/crypto";
import { z } from "zod";
import { DaemonStartError } from "./daemon-control/errors.js";

const RelayConfigSchema = z.object({
  relayUrl: z.string().min(1),
  machineId: z.string().min(1),
  publicKey: z.string().min(1),
  secretKey: z.string().min(1),
  workspaceId: z.string().optional(),
});
export type RelayConfig = z.infer<typeof RelayConfigSchema>;

const BindingSchema = RelayConfigSchema.extend({
  bindingId: z.string().min(1),
  workspaceId: z.string(),
});
export interface Binding extends RelayConfig {
  bindingId: string;
  workspaceId: string;
}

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

function bindingsDir(configDir: string): string {
  return join(configDir, "bindings");
}

function bindingConfigPath(configDir: string, bindingId: string): string {
  return join(bindingsDir(configDir), `${bindingId}.json`);
}

/**
 * A line someone can act on. A `ZodError`'s own message is a multi-line JSON dump whose first line is
 * just `[`, and a `SyntaxError` from `JSON.parse` is already terse, so the two need different
 * treatment — naming the offending field is the whole value of the message.
 */
function describeConfigError(err: unknown): string {
  if (err instanceof z.ZodError) {
    return err.issues
      .slice(0, 3)
      .map((issue) => {
        const where = issue.path.length > 0 ? issue.path.join(".") : "(root)";
        return `${where}: ${issue.message}`;
      })
      .join("; ");
  }
  return err instanceof Error ? err.message : String(err);
}

function readConfigFile<T>(path: string, schema: z.ZodType<T>, label: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    // Absent is a legitimate state: no config means no bindings, which is exactly what a
    // local-only machine looks like.
    return null;
  }
  try {
    return schema.parse(JSON.parse(raw));
  } catch (err) {
    // Present but corrupt is not. Returning null here made a damaged binding indistinguishable from
    // no binding, so the daemon started local-only and the user's relay silently stopped working —
    // and once the daemon is detached, the console line explaining it goes to a log nobody reads.
    // Refusing to start is the honest outcome: the hint says to fix or remove the file.
    throw new DaemonStartError("config-unreadable", `${label} is invalid: ${describeConfigError(err)}`);
  }
}

function readLegacyRelayConfig(configDir: string): RelayConfig | null {
  return readConfigFile(relayConfigPath(configDir), RelayConfigSchema, "relay.json");
}

export function readRelayConfig(configDir: string): RelayConfig | null {
  const [binding] = readBindings(configDir);
  if (!binding) return null;
  const { relayUrl, machineId, publicKey, secretKey, workspaceId } = binding;
  return { relayUrl, machineId, publicKey, secretKey, workspaceId };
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

export function bindingIdFor(relayUrl: string, machineId: string): string {
  return createHash("sha256").update(`${relayUrl}|${machineId}`).digest("hex").slice(0, 12);
}

export function readBindings(configDir = defaultConfigDir()): Binding[] {
  let files: string[];
  try {
    files = readdirSync(bindingsDir(configDir))
      .filter((name) => name.endsWith(".json"))
      .sort();
  } catch {
    files = [];
  }

  if (files.length > 0) {
    return files.flatMap((file) => {
      const bindingId = file.replace(/\.json$/, "");
      const binding = readConfigFile(bindingConfigPath(configDir, bindingId), BindingSchema, `bindings/${file}`);
      return binding ? [binding] : [];
    }).sort((a, b) => a.bindingId.localeCompare(b.bindingId));
  }

  const legacy = readLegacyRelayConfig(configDir);
  if (!legacy) return [];
  return [{
    ...legacy,
    bindingId: bindingIdFor(legacy.relayUrl, legacy.machineId),
    workspaceId: legacy.workspaceId ?? "",
  }];
}

export function appendBinding(configDir: string, binding: Binding): void {
  mkdirSync(bindingsDir(configDir), { recursive: true });
  writeFileSync(bindingConfigPath(configDir, binding.bindingId), JSON.stringify(binding, null, 2), { mode: 0o600 });
}

export function removeBinding(configDir: string, bindingId: string): void {
  try {
    unlinkSync(bindingConfigPath(configDir, bindingId));
    return;
  } catch {
    // Fall through to legacy relay.json removal.
  }
  const legacy = readLegacyRelayConfig(configDir);
  if (legacy && bindingIdFor(legacy.relayUrl, legacy.machineId) === bindingId) {
    try {
      unlinkSync(relayConfigPath(configDir));
    } catch {
      // Missing binding files are already removed.
    }
  }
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
  const body = (await res.json()) as { machineId: string; workspaceId?: string };
  const { machineId } = body;
  const workspaceId = body.workspaceId ?? "";
  const binding: Binding = {
    bindingId: bindingIdFor(relayUrl, machineId),
    relayUrl,
    machineId,
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    workspaceId,
  };
  appendBinding(opts.configDir, binding);
  const configPath = bindingConfigPath(opts.configDir, binding.bindingId);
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
  const binding: Binding = {
    bindingId: bindingIdFor(relayUrl, machineId),
    relayUrl,
    machineId,
    publicKey: keyPair.publicKey,
    secretKey: keyPair.secretKey,
    workspaceId: "",
  };
  appendBinding(opts.configDir, binding);
  const configPath = bindingConfigPath(opts.configDir, binding.bindingId);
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
