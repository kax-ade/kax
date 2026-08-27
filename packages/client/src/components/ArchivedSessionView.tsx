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
import { t, useT, type MessageKey } from "../i18n/index.js";
import { selectActiveServer, type JoinedServer } from "../store/context.js";

interface Props {
  sessionId: string;
  fetchImpl?: typeof fetch;
}

type ArchiveServer = JoinedServer & {
  accessToken?: string;
};

/** The failure the view distinguishes structurally; everything else carries only its message. */
type ArchiveFailure = ArchiveReadError["reason"] | "no-server";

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
 *
 * The map holds **keys, not sentences**: a `Record<ArchiveFailure, string>` of text at module scope
 * would resolve once at import and keep serving the language that was loaded then. {@link
 * failureMessage} does the lookup at the moment the failure is turned into state.
 */
const FAILURE_KEYS = {
  "no-server": "session.archivedSessionView.failureNoServer",
  "no-key": "session.archivedSessionView.failureNoKey",
  "no-unwrap-secret": "session.archivedSessionView.failureNoUnwrapSecret",
  "decrypt-failed": "session.archivedSessionView.failureDecryptFailed",
  "fetch-failed": "session.archivedSessionView.failureFetchFailed",
  "too-large": "session.archivedSessionView.failureTooLarge",
} as const satisfies Record<ArchiveFailure, MessageKey>;

function failureMessage(reason: ArchiveFailure): string {
  return t(FAILURE_KEYS[reason]);
}

/**
 * The one failure whose text is not a constant: a size refusal is only useful if it names **both**
 * numbers - how big this archive is, and how big is too big (#224). `FAILURE_KEYS` above is the
 * fallback for a `too-large` that arrives without them.
 *
 * And it says that nothing was rendered, because nothing was: a truncated transcript is
 * indistinguishable from a short session everywhere in this UI, and Claude's DAG reconstruction
 * makes a prefix worse than incomplete - it can resolve parents differently from the whole file, so
 * it can be wrong about which messages were really sent. Refusing out loud is the honest state.
 */
function failureText(err: ArchiveReadError): string {
  if (err.reason !== "too-large" || err.tooLarge === undefined) return failureMessage(err.reason);
  /*
   * Neither number is stated as a plain fact, because neither is one.
   *
   * `manifest` is the relay's stored `totalBytes`, and the relay never sees a payload byte (#168/
   * #169) so it cannot have checked it - "reports itself as" is the whole difference between
   * describing the archive and repeating a server's claim about it.
   *
   * `received` counts only the chunks decrypted before the read stopped, so it is a floor on the
   * real size rather than the size; "at least" keeps that number honest too.
   *
   * Two whole keys rather than one sentence with an interpolated clause. "is at least" and "reports
   * itself as" are verb phrases, and a language whose verb does not sit there cannot be served by
   * translating them apart from the sentence they govern; the duplicated tail is the cheap half of
   * that trade.
   */
  return t(
    err.tooLarge.source === "received"
      ? "session.archivedSessionView.tooLargeReceived"
      : "session.archivedSessionView.tooLargeManifest",
    { size: formatBytes(err.tooLarge.bytes), limit: formatBytes(err.tooLarge.limitBytes) },
  );
}

/** The arithmetic is untouched - only the unit is a catalog value. */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${t("session.archivedSessionView.unitBytes")}`;
  const [value, unit] = bytes < 1024 * 1024
    ? [bytes / 1024, t("session.archivedSessionView.unitKb")]
    : [bytes / (1024 * 1024), t("session.archivedSessionView.unitMb")];
  // `Number(...)` drops a pointless ".0", so the 32 MB ceiling reads as "32 MB".
  return `${Number(value.toFixed(1))} ${unit}`;
}

export function ArchivedSessionView({ sessionId, fetchImpl = fetch }: Props) {
  /**
   * `useShallow`, and it is the difference between reading an archive once and reading it forever.
   *
   * `selectArchiveServer` merges the persisted server with the context identity, so it **builds a
   * new object on every call** - and zustand publishes a new state object for every write, including
   * every transcript line of every unrelated session. Without an equality check each of those is a
   * fresh `server` reference, which invalidates `keyInputs`, which re-runs the load effect, whose
   * first statement is `setState({ status: "loading" })`: the pane reverted to "Loading archive...",
   * re-authenticated against the relay, re-fetched `/archives/:id/contents`, re-downloaded every chunk
   * and decrypted them again. At the ~25 events/second a live session produces, it never finished.
   *
   * The values are flat strings, so a shallow comparison is exact: the reference changes only when one
   * of the keys or the token actually does - which is precisely when the archive must be read again.
   */
  const tr = useT();
  const server = useSessionState(useShallow(selectArchiveServer));
  const [state, setState] = useState<ViewState>({ status: "loading" });
  // Break-glass: an org-recovery archive is only readable with the reconstructed org
  // secret, which no persisted server holds. The ceremony below supplies it.
  const [orgSecretKeyB64, setOrgSecretKeyB64] = useState<string>();
  const [ceremonyOpen, setCeremonyOpen] = useState(false);
  // Kept so the ceremony can check its reconstruction against this archive's own org wrap
  // (issue #143). Without a check a mistyped share yields a key that opens nothing and the user is
  // told the *archive* is corrupt; checking against `archive.orgRecoveryPublicKey` instead would
  // be worse, since that is the workspace's current key and this archive may predate a rotation.
  const [contents, setContents] = useState<ArchiveContentsResponse>();

  const keyInputs = useMemo(
    () => ({ ...loadLocalKeys(server), ...(orgSecretKeyB64 !== undefined ? { orgSecretKeyB64 } : {}) }),
    [server, orgSecretKeyB64],
  );

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      setState({ status: "loading" });
      if (!server) {
        setState({ status: "error", reason: "no-server", message: failureMessage("no-server") });
        return;
      }

      try {
        const token = server.accessToken ?? await relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, fetchImpl);
        const archiveContents = await getArchiveContents(server.relayUrl, token, sessionId, fetchImpl);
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
  }, [server, fetchImpl, keyInputs, sessionId]);

  if (state.status === "loading") {
    return (
      <div data-scenario-loading className="p-3 text-sm text-muted-foreground">
        {tr("session.archivedSessionView.loading")}
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div role="alert" className="space-y-2 p-3 text-sm text-muted-foreground">
        <div className="font-medium text-foreground">{tr("session.archivedSessionView.cannotOpen")}</div>
        <div>{state.message}</div>
        {/*
          * An archive with no org wrap has no quorum that opens it, so the offer would be a dead
          * end - and the wrap is also what the ceremony checks its result against, so the button
          * and the check appear together.
          */}
        {state.reason === "no-unwrap-secret" && orgSecretKeyB64 === undefined && contents !== undefined && hasOrgUnwrap(contents) ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setCeremonyOpen(true)}>
            {tr("session.archivedSessionView.recoverWithOrgKey")}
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
  // The identity whose keys opened the archive is also the reader, so their own turns in the
  // replayed conversation still sit on their side of it.
  return <ReadOnlyTranscript events={state.events} sessionId={sessionId} viewerUserId={server?.userId} />;
}

/**
 * The archive's normalized events as the wire messages the transcript renderer consumes.
 *
 * **`seq` is the array index and `ts` is the vendor's own instant, and the two are separate
 * questions on purpose.** `seq` is position: the archive is the vendor's file in file order, so the
 * index *is* the order, and it stays the index however the instants inside sort. A rewound or merged
 * transcript really does hold stamps that go backwards (10 of 8,780 sampled real Claude records do),
 * and re-sorting the log by clock to hide that would reorder a conversation nobody reordered.
 *
 * `ts` was `new Date(0)` — 1970-01-01, for every event of every archived session — which is issue
 * #455: the times were false, and #447's separators had no calendar-day change and no hour-long gap
 * to find anywhere in the transcript. `occurredAt` is what the normalizer read out of the record
 * (`packages/adapter/src/mirror/transcript.ts`, `vendorTimestamp`).
 *
 * **The epoch is kept as the fallback, and that is what leaves an older archive rendering.** An
 * archive is the vendor's transcript copied verbatim, so a stamp is either in the bytes or nowhere —
 * there is no clock worth asking about a file written months ago on another machine, and `Date.now()`
 * here would be the same lie in a fresher costume. So an unstamped record keeps exactly the epoch
 * `ts` it has always had: `SessionEventMsg.ts` stays a valid instant, the renderer keeps working,
 * and the one thing that changes is that records which *do* carry a stamp now use it.
 */
export function toSessionEventMsgs(sessionId: string, events: NormalizedEvent[]): SessionEventMsg[] {
  return events.map(({ occurredAt, ...event }, seq) => ({
    type: "session.event",
    sessionId,
    seq,
    ts: occurredAt ?? new Date(0).toISOString(),
    event,
  }));
}

function loadLocalKeys(server: ArchiveServer | undefined): { uskB64?: string; deviceSecretKeyB64?: string } {
  const out: { uskB64?: string; deviceSecretKeyB64?: string } = {};
  const usk = server?.usk ?? server?.recoverySecretKey;
  if (usk !== undefined) out.uskB64 = usk;
  if (server?.secretKey !== undefined) out.deviceSecretKeyB64 = server.secretKey;
  return out;
}

function selectArchiveServer(state: Parameters<typeof selectActiveServer>[0]): ArchiveServer | undefined {
  const server = selectActiveServer(state);
  if (!server) return undefined;
  const identity = state.contexts.get(state.active.contextId)?.identity;
  const out: ArchiveServer = { ...server };
  if (identity?.accessToken !== undefined) out.accessToken = identity.accessToken;
  if (out.usk === undefined && identity?.usk !== undefined) out.usk = identity.usk;
  if (out.recoverySecretKey === undefined && identity?.recoverySecretKey !== undefined) out.recoverySecretKey = identity.recoverySecretKey;
  if (out.recoveryPublicKey === undefined && identity?.recoveryPublicKey !== undefined) out.recoveryPublicKey = identity.recoveryPublicKey;
  return out;
}
