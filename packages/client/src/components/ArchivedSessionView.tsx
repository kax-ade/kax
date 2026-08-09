import { useEffect, useMemo, useState } from "react";
import { relayAuthenticate } from "@cadre/transport/client";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import type { SessionEventMsg } from "@cadre/protocol";
import { ReadOnlyTranscript } from "./transcript/Transcript.js";
import { RecoveryCeremonyDialog } from "./RecoveryCeremonyDialog.js";
import { Button } from "./ui/button.js";
import { ArchiveReadError, readArchive } from "../crypto/archive-reader.js";
import { getArchiveContents } from "../relay/archive.js";
import { useSessionState } from "../react/context.js";
import { selectActiveRelayAccount, type PersistedRelayAccount } from "../store/context.js";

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
  // Break-glass: an org-recovery archive is only readable with the reconstructed org
  // secret, which no persisted account holds. The ceremony below supplies it.
  const [orgSecretKeyB64, setOrgSecretKeyB64] = useState<string>();
  const [ceremonyOpen, setCeremonyOpen] = useState(false);

  const keyInputs = useMemo(
    () => ({ ...loadLocalKeys(account), ...(orgSecretKeyB64 !== undefined ? { orgSecretKeyB64 } : {}) }),
    [account, orgSecretKeyB64],
  );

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
    return (
      <div className="space-y-2 p-3 text-sm text-muted-foreground">
        <div>Cannot open this archive: {state.error}</div>
        {state.error === "no-unwrap-secret" && orgSecretKeyB64 === undefined ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setCeremonyOpen(true)}>
            Recover with org key
          </Button>
        ) : null}
        {ceremonyOpen ? (
          <RecoveryCeremonyDialog
            flow="org-key"
            onRecovered={(secretB64) => {
              setCeremonyOpen(false);
              setOrgSecretKeyB64(secretB64); // retries the read via keyInputs
            }}
            onClose={() => setCeremonyOpen(false)}
          />
        ) : null}
      </div>
    );
  }
  // No controller behind an archive: `ReadOnlyTranscript` supplies the rejecting `onNew` the
  // adapter demands and renders no composer, so the transcript is genuinely read-only.
  // The account whose keys opened the archive is also the reader, so their own turns in the
  // replayed conversation still sit on their side of it.
  return <ReadOnlyTranscript events={state.events} sessionId={sessionId} viewerUserId={account?.userId} />;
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
  const identity = state.contexts.get(state.active.contextId)?.identity;
  const out: ArchiveAccount = { ...account };
  if (identity?.accessToken !== undefined) out.accessToken = identity.accessToken;
  if (out.usk === undefined && identity?.usk !== undefined) out.usk = identity.usk;
  if (out.recoverySecretKey === undefined && identity?.recoverySecretKey !== undefined) out.recoverySecretKey = identity.recoverySecretKey;
  if (out.recoveryPublicKey === undefined && identity?.recoveryPublicKey !== undefined) out.recoveryPublicKey = identity.recoveryPublicKey;
  return out;
}
