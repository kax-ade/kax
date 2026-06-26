import { useEffect, useMemo, useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import type { SessionEventMsg } from "@cadre/protocol";
import { TranscriptView } from "./TranscriptView.js";
import { ArchiveReadError, readArchive } from "../crypto/archive-reader.js";
import { getArchiveContents } from "../relay/archive.js";
import { useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, type ContextIdentity, type PersistedRelayAccount } from "../store/context.js";

interface Props {
  sessionId: string;
  fetchImpl?: typeof fetch;
}

type ArchiveAccount = PersistedRelayAccount & {
  accessToken?: string;
};

type ViewState =
  | { status: "loading" }
  | { status: "ok"; events: SessionEventMsg[] }
  | { status: "error"; error: string };

export function ArchivedSessionView({ sessionId, fetchImpl = fetch }: Props) {
  const account = useSessionState(selectArchiveAccount);
  const [state, setState] = useState<ViewState>({ status: "loading" });

  const keyInputs = useMemo(() => loadLocalKeys(account), [account]);

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      setState({ status: "loading" });
      if (!account) {
        setState({ status: "error", error: "no-relay-account" });
        return;
      }

      try {
        const token = account.accessToken ?? await relayAuthenticate(account.relayUrl, account.publicKey, account.secretKey, fetchImpl);
        const contents = await getArchiveContents(account.relayUrl, token, sessionId, fetchImpl);
        const result = await readArchive(contents, { ...keyInputs, fetchImpl });
        if (!cancelled) setState({ status: "ok", events: toSessionEventMsgs(sessionId, result.events) });
      } catch (err) {
        if (cancelled) return;
        const reason = err instanceof ArchiveReadError ? err.reason : "unknown";
        setState({ status: "error", error: reason });
      }
    }

    void load();
    return () => {
      cancelled = true;
    };
  }, [account, fetchImpl, keyInputs, sessionId]);

  if (state.status === "loading") {
    return <div data-scenario-loading className="p-3 text-sm text-muted-foreground">Loading archive...</div>;
  }
  if (state.status === "error") {
    return <div className="p-3 text-sm text-muted-foreground">Cannot open this archive: {state.error}</div>;
  }
  return <TranscriptView events={state.events} />;
}

export function toSessionEventMsgs(sessionId: string, events: NormalizedEvent[]): SessionEventMsg[] {
  return events.map((event, seq) => ({
    type: "session.event",
    sessionId,
    seq,
    ts: new Date(0).toISOString(),
    event,
  }));
}

function loadLocalKeys(account: ArchiveAccount | undefined): { uskB64?: string; deviceSecretKeyB64?: string } {
  const out: { uskB64?: string; deviceSecretKeyB64?: string } = {};
  const usk = account?.usk ?? account?.recoverySecretKey;
  if (usk !== undefined) out.uskB64 = usk;
  if (account?.secretKey !== undefined) out.deviceSecretKeyB64 = account.secretKey;
  return out;
}

function selectArchiveAccount(state: Parameters<typeof selectActiveRelayAccount>[0]): ArchiveAccount | undefined {
  const account = selectActiveRelayAccount(state);
  if (!account) return undefined;
  const identity = state.contexts.get(state.active.contextId)?.identity as ContextIdentity | undefined;
  const out: ArchiveAccount = { ...account };
  if (identity?.accessToken !== undefined) out.accessToken = identity.accessToken;
  if (out.usk === undefined && identity?.usk !== undefined) out.usk = identity.usk;
  if (out.recoverySecretKey === undefined && identity?.recoverySecretKey !== undefined) out.recoverySecretKey = identity.recoverySecretKey;
  if (out.recoveryPublicKey === undefined && identity?.recoveryPublicKey !== undefined) out.recoveryPublicKey = identity.recoveryPublicKey;
  return out;
}
