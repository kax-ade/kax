import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { relayAuthenticate } from "@cadre/transport/client";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import type { ArchiveContentsResponse, SessionEventMsg } from "@cadre/protocol";
import { ReadOnlyTranscript } from "./transcript/Transcript.js";
import { RecoveryCeremonyDialog } from "./RecoveryCeremonyDialog.js";
import { Button } from "./ui/button.js";
import { ArchiveReadError, hasOrgUnwrap, orgSecretOpensArchive, readArchive } from "../crypto/archive-reader.js";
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

/** The failure the view distinguishes structurally; everything else carries only its message. */
type ArchiveFailure = ArchiveReadError["reason"] | "no-relay-account";

type ViewState =
  | { status: "loading" }
  | { status: "ok"; events: SessionEventMsg[] }
  | { status: "error"; reason?: ArchiveFailure; message: string };

/**
 * What each machine-readable reason means to the person who cannot open their archive.
 *
 * The view used to print the reason token itself - "Cannot open this archive: no-unwrap-secret" -
 * and mapped everything that was not an `ArchiveReadError` to the literal string `"unknown"`,
 * discarding the message. That threw away exactly the useful half: the relay wrappers already build
 * human text (`relay/errors.ts`, `relayFailure`), so a failed fetch arrives explaining itself and
 * was replaced with a word that explains nothing.
 */
const FAILURE_TEXT: Record<ArchiveFailure, string> = {
  "no-relay-account": "This archive lives on a relay and you are not signed in to one. Sign in, then open it again.",
  "no-key": "None of the keys this archive was sealed to are yours - it has not been shared with this account.",
  "no-unwrap-secret":
    "This account holds no secret that can unwrap the archive's key. If your organisation configured recovery, the ceremony below can supply it.",
  "decrypt-failed": "The archive's contents did not decrypt. A chunk is corrupt, or it was written by a build this one cannot read.",
  "fetch-failed": "The archive's encrypted chunks could not be downloaded from the relay.",
  "too-large": "This archive is larger than this client will open in one page, so none of it has been rendered.",
};

/**
 * The one failure whose text is not a constant: a size refusal is only useful if it names **both**
 * numbers - how big this archive is, and how big is too big (#224). `FAILURE_TEXT` above is the
 * fallback for a `too-large` that arrives without them.
 *
 * And it says that nothing was rendered, because nothing was: a truncated transcript is
 * indistinguishable from a short session everywhere in this UI, and Claude's DAG reconstruction
 * makes a prefix worse than incomplete - it can resolve parents differently from the whole file, so
 * it can be wrong about which messages were really sent. Refusing out loud is the honest state.
 */
function failureText(err: ArchiveReadError): string {
  if (err.reason !== "too-large" || err.tooLarge === undefined) return FAILURE_TEXT[err.reason];
  /*
   * Neither number is stated as a plain fact, because neither is one.
   *
   * `manifest` is the relay's stored `totalBytes`, and the relay never sees a payload byte (#168/
   * #169) so it cannot have checked it - "reports itself as" is the whole difference between
   * describing the archive and repeating a server's claim about it.
   *
   * `received` counts only the chunks decrypted before the read stopped, so it is a floor on the
   * real size rather than the size; "at least" keeps that number honest too.
   */
  const size = err.tooLarge.source === "received"
    ? `is at least ${formatBytes(err.tooLarge.bytes)}`
    : `reports itself as ${formatBytes(err.tooLarge.bytes)}`;
  return `This archive ${size}, larger than the ${formatBytes(err.tooLarge.limitBytes)} this client will open in one page. `
    + "None of it has been rendered: a partial transcript cannot be told apart from a short conversation.";
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`;
  const [value, unit] = bytes < 1024 * 1024 ? [bytes / 1024, "KB"] : [bytes / (1024 * 1024), "MB"];
  // `Number(...)` drops a pointless ".0", so the 32 MB ceiling reads as "32 MB".
  return `${Number(value.toFixed(1))} ${unit}`;
}

export function ArchivedSessionView({ sessionId, fetchImpl = fetch }: Props) {
  /**
   * `useShallow`, and it is the difference between reading an archive once and reading it forever.
   *
   * `selectArchiveAccount` merges the persisted account with the context identity, so it **builds a
   * new object on every call** - and zustand publishes a new state object for every write, including
   * every transcript line of every unrelated session. Without an equality check each of those is a
   * fresh `account` reference, which invalidates `keyInputs`, which re-runs the load effect, whose
   * first statement is `setState({ status: "loading" })`: the pane reverted to "Loading archive...",
   * re-authenticated against the relay, re-fetched `/archives/:id/contents`, re-downloaded every chunk
   * and decrypted them again. At the ~25 events/second a live session produces, it never finished.
   *
   * The values are flat strings, so a shallow comparison is exact: the reference changes only when one
   * of the keys or the token actually does - which is precisely when the archive must be read again.
   */
  const account = useSessionState(useShallow(selectArchiveAccount));
  const [state, setState] = useState<ViewState>({ status: "loading" });
  // Break-glass: an org-recovery archive is only readable with the reconstructed org
  // secret, which no persisted account holds. The ceremony below supplies it.
  const [orgSecretKeyB64, setOrgSecretKeyB64] = useState<string>();
  const [ceremonyOpen, setCeremonyOpen] = useState(false);
  // Kept so the ceremony can check its reconstruction against this archive's own org wrap
  // (issue #143). Without a check a mistyped share yields a key that opens nothing and the user is
  // told the *archive* is corrupt; checking against `archive.orgRecoveryPublicKey` instead would
  // be worse, since that is the workspace's current key and this archive may predate a rotation.
  const [contents, setContents] = useState<ArchiveContentsResponse>();

  const keyInputs = useMemo(
    () => ({ ...loadLocalKeys(account), ...(orgSecretKeyB64 !== undefined ? { orgSecretKeyB64 } : {}) }),
    [account, orgSecretKeyB64],
  );

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      setState({ status: "loading" });
      if (!account) {
        setState({ status: "error", reason: "no-relay-account", message: FAILURE_TEXT["no-relay-account"] });
        return;
      }

      try {
        const token = account.accessToken ?? await relayAuthenticate(account.relayUrl, account.publicKey, account.secretKey, fetchImpl);
        const archiveContents = await getArchiveContents(account.relayUrl, token, sessionId, fetchImpl);
        if (!cancelled) setContents(archiveContents);
        const result = await readArchive(archiveContents, { ...keyInputs, fetchImpl });
        if (!cancelled) setState({ status: "ok", events: toSessionEventMsgs(sessionId, result.events) });
      } catch (err) {
        if (cancelled) return;
        // A non-`ArchiveReadError` is a relay/REST failure, and `relayFailure` has already turned it
        // into a sentence with the relay's own detail and what to do about the status. Pass it
        // through rather than flattening it to a token.
        setState(
          err instanceof ArchiveReadError
            ? { status: "error", reason: err.reason, message: failureText(err) }
            : { status: "error", message: err instanceof Error ? err.message : String(err) },
        );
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
      <div role="alert" className="space-y-2 p-3 text-sm text-muted-foreground">
        <div className="font-medium text-foreground">Cannot open this archive</div>
        <div>{state.message}</div>
        {/*
          * An archive with no org wrap has no quorum that opens it, so the offer would be a dead
          * end - and the wrap is also what the ceremony checks its result against, so the button
          * and the check appear together.
          */}
        {state.reason === "no-unwrap-secret" && orgSecretKeyB64 === undefined && contents !== undefined && hasOrgUnwrap(contents) ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setCeremonyOpen(true)}>
            Recover with org key
          </Button>
        ) : null}
        {ceremonyOpen && contents !== undefined ? (
          <RecoveryCeremonyDialog
            flow="org-key"
            check={(secretB64) => orgSecretOpensArchive(contents, secretB64)}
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
