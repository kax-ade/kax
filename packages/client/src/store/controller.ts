import type { StoreApi } from "zustand/vanilla";
import type { Role, Vendor } from "@cadre/protocol";
import { RelayTransportClient, createBrowserPeer } from "@cadre/transport/client";
import type { Engine } from "../engine/engine.js";
import type { SessionState } from "./store.js";

export interface Controller {
  connect(): Promise<void>;
  connectRelay(machineId: string): Promise<void>;
  disconnect(): Promise<void>;
  spawn(vendor: Vendor, cwd: string): void;
  openSession(sessionId: string): void;
  attach(sessionId: string): void;
  detach(sessionId: string): void;
  sendInput(sessionId: string, text: string): void;
  decide(sessionId: string, requestId: string, decision: "allow" | "deny"): void;
  takeover(sessionId: string): void;
  grantRole(sessionId: string, userId: string, role: Role): void;
  acquireTurn(sessionId: string): void;
  releaseTurn(sessionId: string): void;
}

export function createController(store: StoreApi<SessionState>, engine: Engine): Controller {
  let msgCounter = 0;
  let selectOnNextCreate = false;

  function openSession(sessionId: string) {
    store.getState().setActiveSession(sessionId);
    engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
  }

  engine.onEvent((event) => {
    store.getState().applyEvent(event);
    if (event.type === "session.lifecycle" && event.change === "created" && selectOnNextCreate) {
      selectOnNextCreate = false;
      openSession(event.sessionId);
    }
  });

  return {
    async connect() {
      const { daemonUrl, userId, name, setConnection } = store.getState();
      setConnection("connecting");
      try {
        await engine.connect(daemonUrl);
        setConnection("connected");
        engine.send({ type: "client.hello", userId, name });
        engine.send({ type: "session.list" });
      } catch (err) {
        setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async connectRelay(machineId: string) {
      const { relayUser } = store.getState();
      if (!relayUser) throw new Error("no relay user configured");
      store.getState().setConnection("connecting");
      try {
        await engine.connectWith(new RelayTransportClient({
          relayUrl: relayUser.relayUrl,
          machineId,
          identity: { userId: relayUser.userId, publicKey: relayUser.publicKey, secretKey: relayUser.secretKey },
          peerFactory: typeof RTCPeerConnection === "undefined" ? undefined : createBrowserPeer,
          relayOnly: relayUser.relayOnly,
        }));
        store.getState().setConnection("connected");
        engine.send({ type: "client.hello", userId: relayUser.userId, name: relayUser.displayName });
        engine.send({ type: "session.list" });
      } catch (err) {
        store.getState().setConnection("error", err instanceof Error ? err.message : String(err));
      }
    },
    async disconnect() {
      await engine.disconnect();
      store.getState().setConnection("disconnected");
    },
    spawn(vendor, cwd) {
      selectOnNextCreate = true;
      engine.send({ type: "session.spawn", machineId: "gui", vendor, cwd, args: {} });
    },
    openSession,
    attach(sessionId) {
      engine.send({ type: "session.attach", sessionId, fromSeq: 0 });
    },
    detach(sessionId) {
      engine.send({ type: "session.detach", sessionId });
    },
    sendInput(sessionId, text) {
      const { userId } = store.getState();
      engine.send({ type: "session.input", sessionId, userId, text, clientMsgId: `${userId}-${++msgCounter}` });
    },
    decide(sessionId, requestId, decision) {
      const { userId } = store.getState();
      engine.send({ type: "permission.decision", sessionId, requestId, userId, decision, scope: "once" });
    },
    takeover(sessionId) {
      const { userId } = store.getState();
      // Best-effort follow: selects/attaches the next app-managed session created
      // (shared with spawn). Not correlated to this exact takeover — see plan out-of-scope.
      selectOnNextCreate = true;
      engine.send({ type: "session.takeover", sessionId, userId, clientMsgId: `${userId}-${++msgCounter}` });
    },
    grantRole(sessionId, userId, role) {
      engine.send({ type: "role.grant", sessionId, userId, role });
    },
    acquireTurn(sessionId) {
      engine.send({ type: "turn.acquire", sessionId });
    },
    releaseTurn(sessionId) {
      engine.send({ type: "turn.release", sessionId });
    },
  };
}
