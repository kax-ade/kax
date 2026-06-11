import { io, type Socket } from "socket.io-client";
import { signDetached } from "@cadre/crypto";
import { MachineInfo, RegistryEvent, type MachineInfo as MachineInfoData, type RegistryEvent as RegistryEventData } from "@cadre/protocol";
import type { RelayIdentity } from "@cadre/transport/client";

export interface RelayRegistryOptions {
  relayUrl: string;
  identity: RelayIdentity;
  onMachines(machines: MachineInfoData[]): void;
  onRegistryEvent(event: RegistryEventData): void;
  fetchImpl?: typeof fetch;
  ioFactory?: (url: string, opts: { auth: { token: string }; transports: string[] }) => Socket;
  /** Test seam: replaces ed25519 signing (default @cadre/crypto signDetached). */
  signImpl?: (nonceB64: string, secretKeyB64: string) => string;
}

export interface RelayRegistry {
  start(): Promise<void>;
  stop(): void;
}

export function createRelayRegistry(options: RelayRegistryOptions): RelayRegistry {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sign = options.signImpl ?? signDetached;
  let socket: Socket | undefined;

  async function authenticate(): Promise<string> {
    const challengeRes = await fetchImpl(`${options.relayUrl}/auth/challenge`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey: options.identity.publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
    const verifyRes = await fetchImpl(`${options.relayUrl}/auth/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature: sign(nonce, options.identity.secretKey) }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    return ((await verifyRes.json()) as { token: string }).token;
  }

  return {
    async start() {
      const token = await authenticate();
      const machinesRes = await fetchImpl(`${options.relayUrl}/machines`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (machinesRes.ok) {
        const machines = ((await machinesRes.json()) as unknown[]).flatMap((raw) => {
          const parsed = MachineInfo.safeParse(raw);
          return parsed.success ? [parsed.data] : [];
        });
        options.onMachines(machines);
      }
      const factory = options.ioFactory ?? ((url, opts) => io(url, opts));
      socket = factory(options.relayUrl, { auth: { token }, transports: ["websocket"] });
      socket.on("registry", (raw: unknown) => {
        const parsed = RegistryEvent.safeParse(raw);
        if (parsed.success) options.onRegistryEvent(parsed.data);
      });
    },
    stop() {
      socket?.disconnect();
      socket = undefined;
    },
  };
}
