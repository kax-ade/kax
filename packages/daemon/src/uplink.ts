import nacl from "tweetnacl";
import { io, type Socket } from "socket.io-client";
import type { RegistrySession, SessionSummary } from "@cadre/protocol";

export interface RelayUplinkOptions {
  relayUrl: string;
  machineId: string; // relay-assigned machine id (from `cadre pair`)
  publicKey: string; // base64 ed25519
  secretKey: string; // base64 ed25519
  listSessions: () => SessionSummary[];
  /** Subscribe to lifecycle changes; cb receives an object carrying the updated summary. Returns unsubscribe. */
  onLifecycle: (cb: (event: { summary: SessionSummary }) => void) => () => void;
  fetchImpl?: typeof fetch;
  socketFactory?: (url: string, token: string) => Socket;
}

const b64decode = (text: string) => new Uint8Array(Buffer.from(text, "base64"));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

/** Placeholder-encrypted metadata blob (real E2E key distribution lands in 0b). The relay treats it as opaque bytes. */
export function summaryToRegistrySession(summary: SessionSummary, relayMachineId: string): RegistrySession {
  const status = summary.status === "running" ? "running" : summary.status === "error" ? "error" : "ended";
  return {
    sessionId: summary.sessionId,
    machineId: relayMachineId,
    class: summary.class,
    status,
    encryptedMeta: Buffer.from(JSON.stringify({ vendor: summary.vendor, cwd: summary.cwd })).toString("base64"),
    updatedAt: new Date().toISOString(),
  };
}

export class RelayUplink {
  private socket?: Socket;
  private unsubscribe?: () => void;

  constructor(private readonly options: RelayUplinkOptions) {}

  async start(): Promise<void> {
    const { relayUrl, machineId, publicKey, secretKey } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;

    const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ publicKey }),
    });
    if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
    const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };

    const signature = b64(nacl.sign.detached(b64decode(nonce), b64decode(secretKey)));
    const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId, signature }),
    });
    if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
    const { token } = (await verifyRes.json()) as { token: string };

    const socket = this.options.socketFactory
      ? this.options.socketFactory(relayUrl, token)
      : io(relayUrl, { auth: { token }, transports: ["websocket"] });
    this.socket = socket;

    socket.on("connect", () => {
      const sessions = this.options.listSessions().map((s) => summaryToRegistrySession(s, machineId));
      socket.emit("uplink", { type: "uplink.hello", sessions });
    });

    this.unsubscribe = this.options.onLifecycle((event) => {
      socket.emit("uplink", {
        type: "uplink.session.upsert",
        session: summaryToRegistrySession(event.summary, machineId),
      });
    });

    if (this.options.socketFactory) {
      // injected fakes connect explicitly; let the queued 'connect' fire before returning
      (socket as unknown as { connect?: () => void }).connect?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.socket?.disconnect();
  }
}
