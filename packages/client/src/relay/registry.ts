import { signDetached } from "@cadre/crypto";
import { MachineInfo, RegistryEvent, type MachineInfo as MachineInfoData, type RegistryEvent as RegistryEventData } from "@cadre/protocol";
import { createRelayWsSocket } from "@cadre/transport/client";
import type { RelayIdentity, RelaySocket, RelaySocketFactory } from "@cadre/transport/client";

export interface RelayRegistryOptions {
  relayUrl: string;
  identity: RelayIdentity;
  onMachines(machines: MachineInfoData[]): void;
  onRegistryEvent(event: RegistryEventData): void;
  fetchImpl?: typeof fetch;
  /**
   * Test seam. Default: {@link createRelayWsSocket}, the relay's raw-WebSocket protocol.
   *
   * `getToken` is the challenge/verify round trip, handed over rather than called once: this
   * connection outlives its first token, and re-minting per attempt is what lets it come back
   * after an outage longer than the token's lifetime.
   */
  socketFactory?: RelaySocketFactory;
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
  let socket: RelaySocket | undefined;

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
      // Spend the token the `/machines` snapshot just used on the first connection attempt, then
      // re-mint per attempt after that. Two challenge/verify round trips to open one socket is a
      // needless cost at every app start; a socket that never re-mints cannot survive an outage
      // longer than one token's life.
      let minted: string | undefined = token;
      const getToken = async (): Promise<string> => {
        if (minted !== undefined) {
          const spent = minted;
          minted = undefined;
          return spent;
        }
        return authenticate();
      };
      const factory = options.socketFactory
        ?? ((url, mint) => createRelayWsSocket({ relayUrl: url, getToken: mint }));
      socket = factory(options.relayUrl, getToken);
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
