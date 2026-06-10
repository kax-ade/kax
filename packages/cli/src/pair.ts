import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import nacl from "tweetnacl";

export interface RelayConfig {
  relayUrl: string;
  machineId: string;
  publicKey: string; // base64
  secretKey: string; // base64
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

export function relayConfigPath(configDir: string): string {
  return join(configDir, "relay.json");
}

export function readRelayConfig(configDir: string): RelayConfig | null {
  try {
    return JSON.parse(readFileSync(relayConfigPath(configDir), "utf8")) as RelayConfig;
  } catch {
    return null;
  }
}

export function defaultConfigDir(): string {
  return process.env.CADRE_CONFIG_DIR ?? join(homedir(), ".cadre");
}

export async function runPair(opts: {
  relayUrl: string; code: string; name: string; configDir: string; fetchImpl?: typeof fetch;
}): Promise<{ machineId: string; configPath: string }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const relayUrl = opts.relayUrl.replace(/\/$/, "");
  const keyPair = nacl.sign.keyPair();
  const res = await fetchImpl(`${relayUrl}/enroll/machine`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ code: opts.code, publicKey: b64(keyPair.publicKey), name: opts.name }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(`pairing failed (${res.status}): ${body.error ?? "unknown error"}`);
  }
  const { machineId } = (await res.json()) as { machineId: string };
  const config: RelayConfig = {
    relayUrl, machineId, publicKey: b64(keyPair.publicKey), secretKey: b64(keyPair.secretKey),
  };
  mkdirSync(opts.configDir, { recursive: true });
  const configPath = relayConfigPath(opts.configDir);
  writeFileSync(configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
  return { machineId, configPath };
}
