import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { relayAuthenticate, type MachineKeyPinStore } from "@cadre/transport/client";
import type { NormalizedEvent } from "@cadre/adapter/normalize";
import { providerCan, type ArchiveContentsResponse, type SessionEventMsg } from "@cadre/protocol";
import { GitFork, Lock, ShieldAlert, Trash2 } from "lucide-react";
import { ReadOnlyTranscript } from "./transcript/Transcript.js";
import { captureContentAnchor, contentAnchorDrift, type ContentAnchor } from "./transcript/scroll-anchor.js";
import { RecoveryCeremonyDialog } from "./RecoveryCeremonyDialog.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "./ui/dialog.js";
import {
  ArchiveReadError,
  hasOrgUnwrap,
  hasRawReader,
  isPureRawArchive,
  orgSecretOpensArchive,
  readArchive,
  type ArchiveReadResult,
} from "../crypto/archive-reader.js";
import { deleteArchive, getArchiveContents, getMachineRelayKey } from "../relay/archive.js";
import { localMachineKeyPins } from "../relay/machineKeyPins.js";
import { useSessionState } from "../react/context.js";
import { t, useT, type MessageKey } from "../i18n/index.js";
import { selectActiveServer, type JoinedServer } from "../store/context.js";

interface Props {
  sessionId: string;
  fetchImpl?: typeof fetch;
  /**
   * Plaintext bytes per window step, overriding {@link ARCHIVE_WINDOW_BYTES}.
   *
   * Injectable for the same reason `fetchImpl` is: a scenario that had to allocate 8 MB of transcript
   * to show what a seam looks like would not be a scenario anybody runs. Production passes nothing.
   */
  windowBytes?: number;
  /** Producing machine ID from caller context outside `/contents`, verified against the response (#927). */
  expectedMachineId?: string;
  /** Injectable TOFU pin store; production defaults to `localMachineKeyPins(server.relayUrl)`. */
  machineKeyPins?: MachineKeyPinStore;
  /** Show the owner-only Delete archive control. Defaults to true when `onDeleted` is supplied. */
  canDelete?: boolean;
  /** Called after the owner permanently deletes this archive. */
  onDeleted?: () => void;
  /** Called when the viewer asks to fork this archived session. */
  onFork?: () => void;
}

type ArchiveServer = JoinedServer & {
  accessToken?: string;
};

/** The failure the view distinguishes structurally; everything else carries only its message. */
type ArchiveFailure = ArchiveReadError["reason"] | "no-server";

type ViewState =
  | { status: "loading" }
  | { status: "ok"; window: ArchiveReadResult; events: SessionEventMsg[] }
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
  "no-reader": "session.archivedSessionView.failureNoReader",
  "machine-key-mismatch": "session.archivedSessionView.failureMachineKeyMismatch",
  "digest-mismatch": "session.archivedSessionView.failureDigestMismatch",
} as const satisfies Record<ArchiveFailure, MessageKey>;

function failureMessage(reason: ArchiveFailure, values?: { vendor: string }): string {
  return reason === "no-reader"
    ? t(FAILURE_KEYS[reason], { vendor: values?.vendor ?? "" })
    : t(FAILURE_KEYS[reason]);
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

/**
 * Where the transcript's scroll box and its window marker are, without importing either.
 *
 * These two attributes are `Transcript.tsx`'s, and reading them from out here is deliberate. The
 * archive's "the reader has reached the beginning of what is loaded" is one step *past* the
 * transcript's own windowing: the transcript holds messages back until `start === 0`, and only then
 * is the top of the scroll box the top of the conversation. `data-holding-back` is present exactly
 * while it is still holding some back, so its absence is the signal — and reading it costs nothing
 * where a prop would mean editing a file another track is rewriting this week.
 */
const VIEWPORT_ATTR = "data-transcript-viewport";
const WINDOW_MARKER_ATTR = "data-transcript-window";
const HOLDING_BACK_ATTR = "data-holding-back";
/**
 * The id of the first message the transcript has mounted. `Transcript.tsx` publishes it on the same
 * marker; see the constant of the same name there for why it exists, and the restore layout effect
 * below for what this view does with it.
 */
const HEAD_ATTR = "data-transcript-head";

/**
 * How close to the top of the loaded history the reader gets before the next window step is
 * fetched. Larger than the transcript's own 600px lookahead on purpose: this step crosses a network,
 * so it wants a head start the purely local one does not.
 */
const SEAM_LOOKAHEAD_PX = 900;

/** How long a pending scroll anchor waits for its step to render before giving up. */
const ANCHOR_LEASH_MS = 4000;

/**
 * The `seq` the **last** event of an archive gets, with earlier events counting down from it.
 *
 * Counting backwards is the whole point, and it is not a stylistic choice. `seq` is what every
 * message id derives from (`convert.ts`, `makeId`), so numbering forwards from zero would renumber
 * the entire transcript the moment older history is prepended: every id changes, every message
 * remounts, and the reader's scroll position — the thing they were scrolling up to keep — is
 * discarded. Numbered from the end, the tail keeps the ids it had and only the newly prepended
 * events take numbers, which is exactly the property the design's byte-offset ordering key exists
 * for. (A real transcript byte offset is not reachable here: `NormalizedEvent` does not carry one,
 * and putting it there is Track B's protocol change. This gives the same monotonic, prepend-stable
 * ordering with no wire change.)
 *
 * Non-negative, because `OUT_OF_BAND_SEQ = -1` already means "not part of the ordered stream"
 * (`protocol/src/events.ts`). The base is far above any archive this page will hold: the 32 MB
 * plaintext ceiling cannot yield more than ~16M events even if every record were two bytes.
 */
export const ARCHIVE_SEQ_END = 1_000_000_000;

export function ArchivedSessionView({
  sessionId,
  fetchImpl = fetch,
  windowBytes,
  expectedMachineId,
  machineKeyPins,
  canDelete,
  onDeleted,
  onFork,
}: Props) {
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
  // A scalar, so no equality check is needed - unlike `server` above, this cannot be a fresh
  // reference per publish and so cannot re-trigger the load effect.
  const logLevel = useSessionState((s) => s.logLevel);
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
  /** The pane, so the effects below can find the transcript's scroll box without a ref through it. */
  const pane = useRef<HTMLDivElement>(null);
  /**
   * The window as last read, for the scroll handler.
   *
   * A ref beside the state rather than a closure over it: the handler is bound once (see the effect)
   * and must not be rebound per step, and `loadMore` is the one thing about the window that changes.
   */
  const held = useRef<ArchiveReadResult | undefined>(undefined);
  /** One step in flight at a time; a scroll listener fires far faster than a network round trip. */
  const stepping = useRef<ArchiveReadResult | undefined>(undefined);
  /**
   * Where the reader was when a step was asked for, so the prepended history does not move them.
   *
   * Three things, and they answer three different questions. `head` is the *arrival* signal - see
   * the restore effect. `content` is the *offset*: a box in the transcript and where it sat, which
   * is what the restore actually puts back. The two heights are the fallback for a viewport that
   * had nothing to anchor to, and are the only thing left of what this used to be.
   */
  const anchor = useRef<
    { scrollTop: number; scrollHeight: number; head: string | null; content: ContentAnchor | undefined } | undefined
  >(undefined);
  const [extending, setExtending] = useState(false);
  /** Why the last step did not happen. Never replaces the transcript - see `loadEarlier`. */
  const [stepProblem, setStepProblem] = useState<string>();
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string>();

  const keyInputs = useMemo(
    () => ({ ...loadLocalKeys(server), ...(orgSecretKeyB64 !== undefined ? { orgSecretKeyB64 } : {}) }),
    [server, orgSecretKeyB64],
  );

  useEffect(() => {
    let cancelled = false;

    async function load(): Promise<void> {
      setState({ status: "loading" });
      held.current = undefined;
      stepping.current = undefined;
      anchor.current = undefined;
      setExtending(false);
      setContents(undefined);
      setStepProblem(undefined);
      if (!server) {
        setState({ status: "error", reason: "no-server", message: failureMessage("no-server") });
        return;
      }

      let vendor = "";
      try {
        const token = server.accessToken ?? await relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, fetchImpl);
        const archiveContents = await getArchiveContents(server.relayUrl, token, sessionId, fetchImpl);
        vendor = archiveContents.archive.vendor;
        if (!cancelled) setContents(archiveContents);
        const pins = machineKeyPins ?? localMachineKeyPins(server.relayUrl);
        const relayGrantPublicKey = !isPureRawArchive(archiveContents) && archiveContents.archive.machineId
          ? await getMachineRelayKey(server.relayUrl, token, archiveContents.archive.machineId, fetchImpl)
          : undefined;
        const result = await readArchive(archiveContents, {
          ...keyInputs,
          fetchImpl,
          machineKeyPins: pins,
          ...(relayGrantPublicKey !== undefined ? { relayGrantPublicKey } : {}),
          ...(expectedMachineId !== undefined ? { expectedMachineId } : {}),
          ...(windowBytes !== undefined ? { windowBytes } : {}),
        });
        if (cancelled) return;
        held.current = result;
        setState({ status: "ok", window: result, events: toSessionEventMsgs(sessionId, result.events) });
      } catch (err) {
        if (cancelled) return;
        // A non-`ArchiveReadError` is a relay/REST failure, and `relayFailure` has already turned it
        // into a sentence with the relay's own detail and what to do about the status. Pass it
        // through rather than flattening it to a token.
        setState(
          err instanceof ArchiveReadError
            ? {
                status: "error",
                reason: err.reason,
                // The vendor is the one thing a `no-reader` failure has to name: it is the answer to
                // "a reader for what?".
                message: failureMessage(err.reason, { vendor }),
              }
            : { status: "error", message: err instanceof Error ? err.message : String(err) },
        );
      }
    }

    void load();
    return () => {
      cancelled = true;
      held.current = undefined;
      stepping.current = undefined;
    };
  }, [server, fetchImpl, keyInputs, sessionId, windowBytes, expectedMachineId, machineKeyPins]);

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    if (!server || deleting) return;
    setDeleting(true);
    setDeleteError(undefined);
    try {
      const token = server.accessToken ?? await relayAuthenticate(server.relayUrl, server.publicKey, server.secretKey, fetchImpl);
      await deleteArchive(server.relayUrl, token, sessionId, fetchImpl);
      setConfirmDeleteOpen(false);
      onDeleted?.();
    } catch (err) {
      setDeleteError(err instanceof Error ? err.message : String(err));
    } finally {
      setDeleting(false);
    }
  }, [server, deleting, fetchImpl, sessionId, onDeleted]);

  /**
   * One step further up the file, prepended into the transcript that is already on screen.
   *
   * A failed step is **not** allowed to take the transcript with it. The reader is looking at
   * history they successfully decrypted; replacing it with "cannot open this archive" because a
   * presigned URL expired - they live 300 s (`DefaultArchiveURLTTL`) - would throw away the working
   * half of the pane over the broken half. The problem is reported beside the seam instead.
   */
  const loadEarlier = useCallback(async (): Promise<void> => {
    /*
     * The window this step was asked of, kept so the answer can be dropped if the pane has moved on.
     * `load` clears `held` before it re-reads, so an identity check covers both a retarget to another
     * session and a re-read of this one - and without it a step in flight would land its stale
     * transcript on top of whatever replaced it.
     */
    const asked = held.current;
    const more = asked?.loadMore;
    if (asked === undefined || more === undefined || stepping.current === asked) return;
    stepping.current = asked;
    setStepProblem(undefined);
    setExtending(true);
    const viewport = pane.current?.querySelector<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (viewport) {
      anchor.current = {
        scrollTop: viewport.scrollTop,
        scrollHeight: viewport.scrollHeight,
        head: transcriptHead(pane.current),
        content: captureContentAnchor(viewport, pane.current?.querySelector(`[${WINDOW_MARKER_ATTR}]`)),
      };
    }
    try {
      const next = await more();
      if (held.current !== asked) return;
      held.current = next;
      setState({ status: "ok", window: next, events: toSessionEventMsgs(sessionId, next.events) });
    } catch (err) {
      if (held.current !== asked) return;
      anchor.current = undefined;
      setStepProblem(err instanceof ArchiveReadError ? failureMessage(err.reason) : String(err));
    } finally {
      if (stepping.current === asked) {
        stepping.current = undefined;
        setExtending(false);
      }
    }
  }, [sessionId]);

  /**
   * Ask for the next step when the reader reaches the top of what is loaded.
   *
   * Two conditions, and the second is what keeps this from firing over history that is already in
   * the page: the transcript does its own windowing, so while its marker still carries
   * `data-holding-back` the top of the scroll box is not the beginning of the conversation. Only
   * once it holds nothing back does a scroll to the top mean "there is no more, fetch some".
   */
  useEffect(() => {
    if (state.status !== "ok") return undefined;
    const viewport = pane.current?.querySelector<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport) return undefined;
    const onScroll = () => {
      if (viewport.scrollTop > SEAM_LOOKAHEAD_PX) return;
      const marker = pane.current?.querySelector(`[${WINDOW_MARKER_ATTR}]`);
      if (marker?.hasAttribute(HOLDING_BACK_ATTR)) return;
      void loadEarlier();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    return () => viewport.removeEventListener("scroll", onScroll);
  }, [loadEarlier, state.status]);

  /**
   * Put the reader back where they were once the prepended history has actually rendered.
   *
   * **The arrival signal is the first mounted message's id, and it may not be a height.** This used
   * to fire on the first `viewport.scrollHeight !== saved.scrollHeight`, and a height is something
   * anything can forge. The anchor is captured *before* the `await` in `loadEarlier`, so every late
   * reflow in the round trip that follows satisfied that test - a webfont settling is the known one,
   * and it changes the content's height while mutating no DOM and leaving the scroll box's own
   * border box alone (which is exactly the shape #498 fixed one layer down, in `Transcript.tsx`).
   * The anchor was spent on the reflow, `anchor.current` was cleared, and the page it was taken for
   * then landed with nothing to compensate it: the reader was pushed down by the *whole* prepended
   * page having asked to read the thing at the top of it.
   *
   * The worst interleaving needs no MutationObserver at all to reach. `setState` with the new window
   * re-runs this effect one commit *before* the runtime republishes the messages, so the synchronous
   * `restore()` below runs against a viewport that has grown by the reflow and not by the page - the
   * one moment at which a height difference is guaranteed to be a lie.
   *
   * `data-transcript-head` is the transcript's own signal, published on the window marker for
   * exactly this reader (see `HEAD_ATTR` in `Transcript.tsx`). A reflow cannot move it, and a step
   * that decodes to no new events correctly fails to fire rather than restoring against a growth
   * that was somebody else's.
   *
   * **It is the head of what is *mounted*, though, and that is one invariant short of "a prepend
   * happened" - hence the `data-holding-back` check beside it.** The transcript windows its own
   * messages, and `liveWindowStart` slides that window down to the tail once the conversation passes
   * `WINDOW_STEP` **while the reader is at the bottom**. A reader who asked for a step and then
   * scrolled back down to the end can therefore have the head move because messages were dropped off
   * the *top*, which is the one non-prepend way this id changes; restoring against it would be
   * arithmetic over a window that shrank. `data-holding-back` is present exactly when the transcript
   * is holding messages back, and it is absent at capture by construction - the scroll handler above
   * refuses to fetch while it is there - so its presence at restore time says the window slid, and
   * the anchor is dropped rather than spent. Nothing is lost by dropping it: that reader is at the
   * end, where assistant-ui re-pins on the same mutation anyway.
   *
   * **The offset is a box, not a height, and that is what closed the residual this used to carry.**
   * `saved.content` is the topmost message the reader could see and where its top edge sat inside
   * the viewport; the restore measures that same element again, after everything has settled, and
   * moves `scrollTop` by the difference. Every reflow in the round trip is then either above the
   * anchor - in which case it really did move the reader and is compensated in full - or below it,
   * in which case it did not and is correctly ignored. The height arithmetic could not tell those
   * apart: it added the whole document's growth, so a reflow *anywhere* was charged to the reader,
   * and this docblock recorded that as a residual bounded by the reflow (measured at 364px on a
   * cold browser, where `Hanken Grotesk` settles at 22px per assistant bubble across this fixture).
   * It was written off as unclosable because that reflow lands in the **same frame** as the prepend
   * and no re-measure can get in front of it - true of a height, and not true of an element, whose
   * second measurement is taken after the frame rather than during it. See
   * `transcript/scroll-anchor.ts`, and `e2e/archive-window.spec.ts` for the case that poses it.
   *
   * The height arithmetic survives as the fallback for a viewport with nothing to anchor to, and
   * preserves distance from the *bottom* - which is what makes a late restore harmless there:
   * applied to a viewport whose height has not changed it restores the offset to itself.
   * `[overflow-anchor:none]` on the viewport means the browser will not do this for us - it is
   * disabled deliberately, because browser anchoring defeats the transcript's own tail-following.
   *
   * The observer is the awkward half and it is not optional: `useExternalStoreRuntime` republishes
   * its adapter from a passive effect *inside* the transcript, so the commit that carries the new
   * messages never re-renders this component. `attributes` with `subtree`, because the marker the id
   * is published on is a descendant of the scroll box - and `childList` **as well**, which is not
   * belt-and-braces: an attribute set on a node at the moment it is created records no attribute
   * mutation, so a marker that was replaced rather than updated would be missed by the filter alone.
   * Every extra wake-up costs one string comparison, which is the whole of `restore`'s first line.
   * The timeout is a leash rather than a fallback - a step whose content never lands should give the
   * anchor up rather than pounce on an unrelated prepend minutes later.
   */
  useLayoutEffect(() => {
    const saved = anchor.current;
    if (saved === undefined) return undefined;
    const viewport = pane.current?.querySelector<HTMLElement>(`[${VIEWPORT_ATTR}]`);
    if (!viewport) {
      anchor.current = undefined;
      return undefined;
    }
    const restore = (): boolean => {
      if (transcriptHead(pane.current) === saved.head) return false;
      anchor.current = undefined;
      // The head moved because the transcript's own window slid down, not because history arrived.
      // Dropped, not applied - see the docblock.
      const marker = pane.current?.querySelector(`[${WINDOW_MARKER_ATTR}]`);
      if (marker?.hasAttribute(HOLDING_BACK_ATTR) === true) return true;
      const drift = contentAnchorDrift(viewport, saved.content);
      viewport.scrollTop = drift === undefined
        ? saved.scrollTop + (viewport.scrollHeight - saved.scrollHeight)
        : viewport.scrollTop + drift;
      return true;
    };
    if (restore()) return undefined;
    const observer = new MutationObserver(() => {
      if (restore()) observer.disconnect();
    });
    observer.observe(viewport, { childList: true, subtree: true, attributes: true, attributeFilter: [HEAD_ATTR] });
    const leash = setTimeout(() => {
      observer.disconnect();
      anchor.current = undefined;
    }, ANCHOR_LEASH_MS);
    return () => {
      observer.disconnect();
      clearTimeout(leash);
    };
  }, [state]);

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
  const encodingPosture = archiveEncodingPosture(contents);
  const isPartialArchive = contents?.archive.status === "partial";
  const allowDelete = (canDelete ?? onDeleted !== undefined)
    && contents !== undefined
    && server !== undefined
    && contents.archive.ownerUserId === server.userId;

  return (
    <div ref={pane} className="flex min-h-0 flex-1 flex-col">
      {encodingPosture !== undefined ? (
        <div
          data-archive-mode={encodingPosture}
          role={encodingPosture === "encrypted" ? undefined : "status"}
          className={
            encodingPosture === "encrypted"
              ? "flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
              : "flex flex-wrap items-center justify-between gap-2 border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-warn"
          }
        >
          <span className="flex items-center gap-1.5">
            {encodingPosture === "encrypted" ? <Lock aria-hidden className="h-3.5 w-3.5 shrink-0" /> : <ShieldAlert aria-hidden className="h-3.5 w-3.5 shrink-0" />}
            {tr(
              encodingPosture === "mixed"
                ? "session.archivedSessionView.modeMixedBanner"
                : encodingPosture === "raw"
                  ? "session.archivedSessionView.modeRawBanner"
                  : "session.archivedSessionView.modeEncryptedBadge",
            )}
          </span>
          {(onFork !== undefined || allowDelete) ? (
            <div className="flex items-center gap-2">
              {onFork !== undefined ? (
                <Button type="button" variant="outline" size="sm" onClick={onFork}>
                  <GitFork aria-hidden className="h-3.5 w-3.5" />
                  {tr("session.archivedSessionView.forkArchive")}
                </Button>
              ) : null}
              {allowDelete ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="text-destructive"
                  onClick={() => {
                    setDeleteError(undefined);
                    setConfirmDeleteOpen(true);
                  }}
                >
                  <Trash2 aria-hidden className="h-3.5 w-3.5" />
                  {tr("session.archivedSessionView.deleteArchive")}
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
      {isPartialArchive ? (
        <div
          data-archive-status="partial"
          role="status"
          className="border-b border-warn/40 bg-warn/10 px-3 py-1.5 text-xs text-warn"
        >
          {tr("session.archivedSessionView.statusPartialBanner")}
        </div>
      ) : null}
      {confirmDeleteOpen ? (
        <Dialog open onOpenChange={(next) => { if (!next && !deleting) setConfirmDeleteOpen(false); }}>
          <DialogContent className="max-w-md">
            <DialogHeader>
              <DialogTitle>{tr("session.archivedSessionView.deleteArchiveConfirmTitle")}</DialogTitle>
              <DialogDescription>{tr("session.archivedSessionView.deleteArchiveConfirmBody")}</DialogDescription>
            </DialogHeader>
            {deleteError ? <p role="alert" className="text-xs text-destructive">{deleteError}</p> : null}
            <DialogFooter>
              <Button type="button" variant="outline" disabled={deleting} onClick={() => setConfirmDeleteOpen(false)}>
                {tr("session.archivedSessionView.deleteArchiveCancel")}
              </Button>
              <Button type="button" variant="destructive" disabled={deleting} onClick={() => void handleConfirmDelete()}>
                {tr(deleting ? "session.archivedSessionView.deletingArchive" : "session.archivedSessionView.deleteArchiveConfirmCta")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
      {state.window.windowStart > 0 && hasRawReader(state.window.vendor) ? (
        <ArchiveSeam window={state.window} extending={extending} problem={stepProblem} onLoadEarlier={loadEarlier} />
      ) : null}
      {/* The reader's own setting applies to an archive too: the filter is in the converter, which
          the live path and the decrypted-in-page path share. */}
      {state.window.projection !== undefined && !state.window.projection.complete ? (
        // A projection says how much of the session it holds, in its own terms. A partial one is
        // said out loud rather than presented as the whole conversation.
        <div
          data-archive-projection-partial
          role="status"
          className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
        >
          {tr("session.archivedSessionView.failureProjectionPartial", {
            omitted: String(state.window.projection.omittedEvents),
          })}
        </div>
      ) : null}
      {state.window.projection !== undefined && state.window.projection.missingMedia > 0 ? (
        // Media the session carried whose bytes the archive does not hold — over its budget, too
        // large, or never on this machine. Each one is marked where it was; this says how many.
        <div
          data-archive-media-missing
          role="status"
          className="border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
        >
          {tr("session.archivedSessionView.mediaMissing", { count: state.window.projection.missingMedia })}
        </div>
      ) : null}
      {state.window.atifDocument !== undefined ? (
        <ExportAtif document={state.window.atifDocument} sessionId={sessionId} />
      ) : null}
      <ReadOnlyTranscript
        responseIdentity={{ vendor: state.window.vendor }}
        events={state.events}
        sessionId={sessionId}
        viewerUserId={server?.userId}
        logLevel={logLevel}
      />
    </div>
  );
}

/**
 * **Export as ATIF**: the archive's portable transcript as the bundle an ATIF consumer reads —
 * `trajectory.json` beside the `images/` its parts name (`crypto/atif-bundle.ts`) — zipped and
 * saved through the same export path an image uses. Built on click, not before: it re-encodes every
 * image, and most readers never ask for it.
 *
 * It saves the **decrypted** history. That is the point of the action, and it is said on the button
 * so it is never a surprise: the file is no longer end-to-end encrypted once it is on disk.
 */
function ExportAtif({ document, sessionId }: { document: string; sessionId: string }) {
  const tr = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const exportBundle = async () => {
    setBusy(true);
    setFailed(false);
    try {
      const [{ atifBundleZip }, { saveStudioExport }] = await Promise.all([
        import("../crypto/atif-bundle.js"),
        import("../platform/studio-export.js"),
      ]);
      await saveStudioExport(`${sessionId}.atif.zip`, "application/zip", atifBundleZip(document));
    } catch {
      // A bundle past what a zip without zip64 can hold, or a save the platform refused.
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div data-archive-export className="flex items-center justify-end gap-2 border-b border-border px-3 py-1.5 text-xs text-muted-foreground">
      <span role={failed ? "alert" : undefined}>
        {tr(failed ? "session.archivedSessionView.exportAtifFailed" : "session.archivedSessionView.exportAtifNote")}
      </span>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void exportBundle()}>
        {tr("session.archivedSessionView.exportAtif")}
      </Button>
    </div>
  );
}

/**
 * The seam: **earlier history exists and is not on screen**, said out loud.
 *
 * This is the whole difference between what ships here and the truncation issue #224 refused to
 * render. That refusal was right about its own case - a silently shortened transcript is
 * indistinguishable from a short conversation, and a partial Claude file can resolve its DAG
 * differently from the whole one, so it can be wrong about which messages were really sent. A marked
 * suffix is a different artifact: the reader is told where the record starts, told how much of it
 * they have, and given the way to ask for more. The alternative on a 67 MB session is not a complete
 * transcript, it is no transcript at all.
 *
 * The Claude caveat is named rather than buried because it is the one residual the marker cannot
 * remove: a rewind whose surviving version lies above the window can no longer be told from the
 * draft it replaced, so an edited prompt can appear more than once up here. Exact for every branch
 * point *inside* the window; honest about the one class that is not.
 *
 * `role="status"` so a reader who cannot see the bar is told when it changes - which is exactly when
 * a step has landed and the numbers moved.
 */
function ArchiveSeam({
  window: held,
  extending,
  problem,
  onLoadEarlier,
}: {
  window: ArchiveReadResult;
  extending: boolean;
  problem: string | undefined;
  onLoadEarlier: () => void;
}) {
  const tr = useT();
  return (
    <div
      data-archive-seam
      role="status"
      className="flex flex-wrap items-center gap-x-2 gap-y-1 border-b border-border px-3 py-1.5 text-xs text-muted-foreground"
    >
      <span>
        {tr("session.archivedSessionView.seamNote", {
          size: formatBytes(held.bytesRead),
          total: formatBytes(held.declaredTotalBytes),
        })}
      </span>
      {providerCan(held.vendor, "rewindCaveat") ? <span>{tr("session.archivedSessionView.seamRewindCaveat")}</span> : null}
      {held.loadMore !== undefined ? (
        <Button type="button" variant="outline" size="sm" disabled={extending} onClick={onLoadEarlier}>
          {tr(extending ? "session.archivedSessionView.loadingEarlier" : "session.archivedSessionView.loadEarlier")}
        </Button>
      ) : (
        <span>{tr("session.archivedSessionView.seamAtCapacity")}</span>
      )}
      {problem !== undefined ? <span className="text-destructive">{problem}</span> : null}
    </div>
  );
}

/**
 * The archive's normalized events as the wire messages the transcript renderer consumes.
 *
 * **`seq` is position and `ts` is the vendor's own instant, and the two are separate questions on
 * purpose.** `seq` is position: the archive is the vendor's file in file order, so file order *is*
 * the order, and it stays the order however the instants inside sort. A rewound or merged transcript
 * really does hold stamps that go backwards (10 of 8,780 sampled real Claude records do), and
 * re-sorting the log by clock to hide that would reorder a conversation nobody reordered.
 *
 * **Position is counted back from {@link ARCHIVE_SEQ_END}, not forward from zero**, and that is what
 * makes a windowed read possible at all: the reader holds the *end* of the file and prepends older
 * history as they scroll up, so a forward index would renumber every event already on screen at
 * every step. See {@link ARCHIVE_SEQ_END} for what that costs - every message id derives from `seq`.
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
  const end = ARCHIVE_SEQ_END - events.length;
  return events.map(({ occurredAt, ...event }, index) => ({
    type: "session.event",
    sessionId,
    seq: end + index,
    ts: occurredAt ?? new Date(0).toISOString(),
    event,
  }));
}

/**
 * The id of the transcript's first mounted message, or `null` while there is no transcript to ask.
 *
 * `null` for both "no marker yet" and "a marker carrying no id" on purpose: the only thing the
 * restore does with this value is compare it with the one captured beside the anchor, and both of
 * those states mean the same thing there - nothing has been prepended since. A marker that later
 * gains the attribute compares unequal and is a real arrival, which is the case a mounting
 * transcript actually produces.
 */
function transcriptHead(pane: HTMLElement | null): string | null {
  return pane?.querySelector(`[${WINDOW_MARKER_ATTR}]`)?.getAttribute(HEAD_ATTR) ?? null;
}

function archiveEncodingPosture(contents: ArchiveContentsResponse | undefined): "raw" | "mixed" | "encrypted" | undefined {
  if (contents === undefined) return undefined;
  const hasRawChunk = contents.chunks.some((chunk) => chunk.encoding === "raw");
  const hasSealedChunk = contents.chunks.some((chunk) => chunk.encoding !== "raw");
  const hasRawProj = contents.projection?.encoding === "raw";
  const hasSealedProj = contents.projection !== undefined && contents.projection.encoding !== "raw";
  const hasRaw = hasRawChunk || hasRawProj || (contents.chunks.length === 0 && contents.archive.archiveMode === "raw");
  const hasSealed = hasSealedChunk || hasSealedProj;
  if (hasRaw && hasSealed) return "mixed";
  if (hasRaw) return "raw";
  return "encrypted";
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
