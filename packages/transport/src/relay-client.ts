import { io, type Socket } from "socket.io-client";
import {
  boxOpen, convertPublicKey, convertSecretKey, secretboxOpen, secretboxSeal, signDetached,
} from "@cadre/crypto";
import { KeyGrant, Presence, RelayFrame, type ClientCommandMsg, type DaemonEventMsg } from "@cadre/protocol";
import { decodeDaemonFrame } from "./frame.js";
import type { SessionTransport } from "./session-transport.js";

export interface RelayIdentity {
  userId: string;
  publicKey: string; // base64 ed25519 (user identity, from `cadre login` / GUI relay settings)
  secretKey: string; // base64 ed25519
}

export interface RelayTransportClientOptions {
  relayUrl: string;
  machineId: string;
  identity: RelayIdentity;
  fetchImpl?: typeof fetch;
  /** Injectable for tests. Default: socket.io-client. */
  ioFactory?: (url: string, opts: { auth: { token: string }; transports: string[] }) => Socket;
}

const MACHINE_SCOPE_COMMANDS = new Set(["client.hello", "session.list", "session.spawn"]);

/** Authenticate a user keypair against the 0a relay REST surface. Exported for the GUI registry client. */
export async function relayAuthenticate(
  relayUrl: string, publicKey: string, secretKey: string, fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const challengeRes = await fetchImpl(`${relayUrl}/auth/challenge`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ publicKey }),
  });
  if (!challengeRes.ok) throw new Error(`relay challenge failed: ${challengeRes.status}`);
  const { challengeId, nonce } = (await challengeRes.json()) as { challengeId: string; nonce: string };
  const verifyRes = await fetchImpl(`${relayUrl}/auth/verify`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ challengeId, signature: signDetached(nonce, secretKey) }),
  });
  if (!verifyRes.ok) throw new Error(`relay auth failed: ${verifyRes.status}`);
  return ((await verifyRes.json()) as { token: string }).token;
}

export class RelayTransportClient implements SessionTransport {
  private socket?: Socket;
  private token = "";
  private machineKey?: string;
  private readonly sessionKeys = new Map<string, string>();
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();
  private readonly joinedSessions = new Set<string>();
  private refetching = false;

  constructor(private readonly options: RelayTransportClientOptions) {}

  async connect(): Promise<void> {
    const { relayUrl, machineId, identity } = this.options;
    const fetchImpl = this.options.fetchImpl ?? fetch;
    this.token = await relayAuthenticate(relayUrl, identity.publicKey, identity.secretKey, fetchImpl);

    const factory = this.options.ioFactory ?? ((url, opts) => io(url, opts));
    const socket = factory(relayUrl, { auth: { token: this.token }, transports: ["websocket"] });
    this.socket = socket;
    socket.on("presence", (raw: unknown) => {
      const parsed = Presence.safeParse(raw);
      if (!parsed.success) return;
      for (const handler of this.handlers) handler(parsed.data);
    });

    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("connect_error", (err: Error) => reject(new Error(`relay connect failed: ${err.message}`)));
    });

    const joined = await new Promise<{ ok: boolean }>((resolve) =>
      socket.emit("room", { type: "machine.join", machineId }, resolve),
    );
    if (!joined.ok) throw new Error("machine.join denied");

    socket.on("frame", (raw: unknown) => this.onFrame(raw));
    socket.on("key.grant", (raw: unknown) => {
      const parsed = KeyGrant.safeParse((raw as { grant?: unknown })?.grant);
      if (parsed.success) this.acceptGrant(parsed.data);
    });

    await this.fetchGrants();

    // Relay restart resilience (spec §9): socket.io auto-reconnects, but room membership
    // is per-connection - re-join everything and re-fetch grants on every later connect.
    socket.on("connect", () => {
      socket.emit("room", { type: "machine.join", machineId }, () => undefined);
      for (const sessionId of this.joinedSessions) {
        socket.emit("room", { type: "session.join", sessionId }, () => undefined);
      }
      void this.fetchGrants();
    });
  }

  send(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    if (command.type === "session.attach") {
      this.joinedSessions.add(command.sessionId);
      // Join the room first: replayed events broadcast to the room, so membership must precede the frame.
      socket.emit("room", { type: "session.join", sessionId: command.sessionId }, () => this.emitFrame(command));
      return;
    }
    this.emitFrame(command);
    if (command.type === "session.detach") {
      this.joinedSessions.delete(command.sessionId);
      socket.emit("room", { type: "session.leave", sessionId: command.sessionId });
    }
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    this.socket?.disconnect();
    this.socket = undefined;
  }

  private keyFor(command: ClientCommandMsg): string | undefined {
    if (MACHINE_SCOPE_COMMANDS.has(command.type)) return this.machineKey;
    return this.sessionKeys.get((command as { sessionId: string }).sessionId);
  }

  private emitFrame(command: ClientCommandMsg): void {
    const socket = this.socket;
    if (!socket) return;
    const key = this.keyFor(command);
    if (!key) {
      void this.refetchOnce(); // key may have been granted since connect
      return;
    }
    const sealed = secretboxSeal(JSON.stringify(command), key);
    const scope = MACHINE_SCOPE_COMMANDS.has(command.type) ? "machine" : "session";
    socket.emit("frame", {
      type: "relay.frame", scope, machineId: this.options.machineId,
      ...(scope === "session" ? { sessionId: (command as { sessionId: string }).sessionId } : {}),
      nonce: sealed.nonce, ciphertext: sealed.ciphertext,
    });
  }

  private onFrame(raw: unknown): void {
      const parsed = RelayFrame.safeParse(raw);
    if (!parsed.success || parsed.data.machineId !== this.options.machineId) return;
    const frame = parsed.data;
    const key = frame.scope === "machine" ? this.machineKey : this.sessionKeys.get(frame.sessionId ?? "");
    if (!key) {
      void this.refetchOnce();
      return; // dropped - the daemon's grant may still be in flight
    }
    const plain = secretboxOpen({ nonce: frame.nonce, ciphertext: frame.ciphertext }, key);
    if (plain === null) return;
    const event = decodeDaemonFrame(plain);
    if (!event) return;
    for (const handler of this.handlers) handler(event);
  }

  private acceptGrant(grant: KeyGrant): void {
    const senderCurve = convertPublicKey(grant.senderPublicKey);
    if (!senderCurve) return;
    const key = boxOpen(
      { ciphertext: grant.boxedKey, nonce: grant.nonce },
      senderCurve, convertSecretKey(this.options.identity.secretKey),
    );
    if (!key) return;
    if (grant.scope === "machine") this.machineKey = key;
    else if (grant.sessionId) this.sessionKeys.set(grant.sessionId, key);
  }

  private async fetchGrants(): Promise<void> {
    const fetchImpl = this.options.fetchImpl ?? fetch;
    const res = await fetchImpl(`${this.options.relayUrl}/machines/${this.options.machineId}/keys`, {
      headers: { authorization: `Bearer ${this.token}` },
    });
    if (!res.ok) return;
    const grants = (await res.json()) as unknown[];
    for (const raw of grants) {
      const parsed = KeyGrant.safeParse(raw);
      if (parsed.success) this.acceptGrant(parsed.data);
    }
  }

  private async refetchOnce(): Promise<void> {
    if (this.refetching) return;
    this.refetching = true;
    try {
      await this.fetchGrants();
    } finally {
      // allow another refetch after this one settles (one-shot per miss burst)
      this.refetching = false;
    }
  }
}
