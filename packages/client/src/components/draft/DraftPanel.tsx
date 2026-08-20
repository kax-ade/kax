import { useEffect, useId, useMemo, useState } from "react";
import { SendHorizontal, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING, FOCUS_RING_ALWAYS } from "../ui/focus.js";
import { PathPicker } from "../PathPicker.js";
import { MoveFolderConfirm } from "../MoveFolderConfirm.js";
import { addFolder } from "../addFolder.js";
import type { FolderClaim } from "../folderClaims.js";
import { vendorAvailability, VendorUnavailableNote } from "../SpawnModeChoice.js";
import { useChatListModel } from "../use-chat-list.js";
import { useAvailableModels } from "../useAvailableModels.js";
import { closeDraftPane } from "../../workbench/openDraft.js";
import { DraftStrip } from "./DraftStrip.js";
import { draftBlocker, folderOptions, resolveModel, resolveRunIn, selectedFolder, sendDraft } from "./draftSpawn.js";

/**
 * A chat before it exists.
 *
 * The pane that replaced `SpawnFlow`'s modal (design 2026-08-21 §3.6). The dialog collected folder,
 * vendor, interface and worktree, spawned, and closed -- leaving an empty session to then type into.
 * Two steps for what the vendors' own apps do in one. Here the composer *is* the flow: the strip above
 * the input carries the choices, and Send starts the session and delivers the message into it.
 *
 * ## How this gets a tab
 *
 * Through the session editor, under a synthetic id -- see `workbench/draftPane.ts` for the reasoning
 * and for the two properties that make it safe. What matters here is the consequence: this component
 * is mounted by `panes.tsx` with nothing but a `machineId`, so everything else is read from the store.
 *
 * ## What it does *not* do
 *
 * It never clears the draft. The draft is retired in exactly one place -- the controller, when the
 * `created` answering this spawn arrives (`pendingFirstMessages`) -- because that is the only moment
 * the text has provably landed somewhere. A spawn that fails after `addDaemonProject` leaves
 * everything on screen exactly as it was, which is the entire reason the text is persisted (D6).
 */
export function DraftPanel({ machineId }: { machineId: string }) {
  const t = useT();
  const controller = useController();
  const draft = useSessionState((s) => s.drafts[machineId]);
  const setDraft = useSessionState((s) => s.setDraft);
  const discardDraft = useSessionState((s) => s.discardDraft);
  const machine = useSessionState(useShallow((s) => s.machines.get(machineId)));
  const machineProjects = useSessionState(
    useShallow((s) => [...s.projects.values()].filter((project) => project.machineId === machineId)),
  );
  const orgTree = useSessionState((s) => s.org);
  const allProjects = useSessionState(useShallow((s) => [...s.projects.values()]));
  /*
    The active project's paths on this machine, which is the only source that carries org checkouts -
    including one whose `daemonProjectId` is still null. Read through the same model the chat list
    reads, so the folder list and the row that opened this pane can never disagree about what exists.
  */
  const { active, hosts } = useChatListModel();
  const host = hosts.find((candidate) => candidate.machineId === machineId);
  const folders = useMemo(
    () => folderOptions(host?.paths ?? [], machineProjects),
    [host?.paths, machineProjects],
  );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [browseOpen, setBrowseOpen] = useState(false);
  /**
   * A claim the picked path collided with, held while the confirm is on screen. See `addFolder`.
   *
   * The **picked** path travels with it rather than being read back off the draft: nothing has been
   * selected yet at this point in the sequence, so the confirm would otherwise name whichever folder
   * happened to be chosen before the browse.
   */
  const [pendingMove, setPendingMove] = useState<{
    path: string;
    claim: FolderClaim;
    resolve: (ok: boolean) => void;
  }>();
  const errorId = useId();
  const reasonId = useId();
  /**
   * Whether this pane has finished with its draft, in either of the two ways that can happen.
   *
   * It exists because the draft going away means two opposite things, and the pane cannot tell them
   * apart from `drafts[machineId] === undefined` alone:
   *
   * - **Not created yet.** A reload reopens the tab from the persisted editor layout before anything
   *   has put a draft back, so the pane has to mint one or it renders a permanently empty shell.
   * - **Retired.** Either the spawn succeeded -- the controller discards it on the `created` that
   *   delivered the message -- or the reader discarded it. Minting another one there would put an
   *   empty draft straight back in the tab they just emptied, *and* a fresh placeholder row under the
   *   machine, one render after the session they asked for appeared.
   *
   * So it is set by the two acts that retire a draft, and it gates the mint below. `false` again is
   * not needed: a pane whose draft is retired closes, and a re-opened one is a fresh component.
   */
  const [finished, setFinished] = useState(false);

  useEffect(() => {
    if (draft === undefined && !finished) setDraft(machineId, {});
  }, [draft, finished, machineId, setDraft]);

  /**
   * Close the tab once the draft it holds is gone for good.
   *
   * Not part of the two handlers, because only one of them knows when: a successful Send returns
   * while the spawn is still in flight, and the draft is retired later, by the controller, on the
   * `created` that proves the message was delivered. So this waits for the store rather than
   * guessing, which also covers the discard for free.
   */
  useEffect(() => {
    if (finished && draft === undefined) void closeDraftPane(machineId);
  }, [finished, draft, machineId]);

  /**
   * The draft's selections, **resolved against what exists right now**, in one place.
   *
   * This is the pane's most load-bearing paragraph. A draft is durable and everything it names can go
   * away underneath it: a project unregistered, a worktree merged, a model that belonged to the vendor
   * the reader has since switched away from. Resolved in two places, the strip and Send disagree - the
   * control draws its placeholder because Radix matched no item, while Send stays live and passes the
   * dead value to the daemon, which refuses it seconds after the click. That defect existed once per
   * control (folder, model, worktree) and this is the single answer to all three: resolve here, hand
   * the resolved values *down* to the strip and *across* to `sendDraft`, and neither can drift.
   */
  const text = draft?.text ?? "";
  const folder = selectedFolder(folders, draft?.path);
  const worktrees = useSessionState(
    useShallow((s) => s.worktrees.get(folder?.project?.projectId ?? "") ?? []),
  );
  const models = useAvailableModels(machineId, draft?.vendor);
  const model = resolveModel(draft?.model, models);
  const runIn = resolveRunIn(draft?.runIn, worktrees);
  const availability = vendorAvailability(machine, draft?.vendor ?? "claude");
  const blocker = draftBlocker(draft, {
    folder,
    model,
    vendorAvailable: draft?.vendor === undefined || availability.available,
    text,
  });
  /**
   * The one line that explains a dead Send, in the shape `composerReason` established (D7).
   *
   * `unavailable` is the exception that gets a whole note rather than a line: it is the only blocker
   * whose fix is off-screen (install a CLI, or pick another machine), and `VendorUnavailableNote`
   * already carries the daemon's own sentence naming the executable it looked for.
   */
  const reason = blocker === undefined || blocker === "unavailable"
    ? undefined
    : t(REASONS[blocker]);
  /**
   * Whether a send is in flight, in the sense that matters: **one draft may produce one spawn.**
   *
   * `busy` alone was not that. It clears the moment `sendDraft` returns, which is when the spawn is on
   * the wire and not when it is answered - so across a relay's latency Send re-armed itself over a
   * draft that was already spawning, and a second click produced a second session with a second copy
   * of the same message. `finished` is what closes it: it is set before anything is awaited, and only
   * un-set by a failure.
   */
  const inFlight = busy || finished;
  const sendable = !inFlight && blocker === undefined && draft !== undefined && folder !== undefined && model !== undefined;

  async function send() {
    if (draft === undefined || folder === undefined || model === undefined || blocker !== undefined) return;
    /**
     * `finished` **before the await**, and that ordering is the whole fix.
     *
     * Setting it after `sendDraft` resolved was a race with the store: `engine.send` dispatches
     * synchronously on a direct daemon connection, so `created` can arrive - and the controller can
     * retire the draft - *inside* `spawnTo`, before this function's continuation runs. React was then
     * free to commit a render with the draft gone and `finished` still false, at which point the mint
     * effect above put an empty draft back and a placeholder row with it, one render after the real
     * session appeared. Committing first makes the window impossible rather than unlikely.
     */
    setFinished(true);
    setBusy(true);
    setError(undefined);
    try {
      await sendDraft({
        machineId,
        draft,
        folder,
        model,
        runIn,
        orgProject: active?.orgProject,
        text: text.trim(),
        controller,
      });
    } catch (err) {
      // Left on screen with the draft untouched, and the pane re-armed. The person's message is still
      // in the field, which is the point: `addDaemonProject` can succeed and `createCheckout` fail,
      // and a composer that had cleared itself optimistically would have thrown it away in that
      // window. `finished` goes back too, or Send would stay dead and the retry be impossible.
      setFinished(false);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  /**
   * `Add folder…`, and where it is *supposed* to go.
   *
   * The design routes this at machine settings (§3.4), whose "Local folders" section is the one place
   * that lists, adds and removes them. `MachineSettingsModal` is track C of the same design and is not
   * on this branch, so this opens `PathPicker` directly -- the same picker that section will use, with
   * the same `select="directory"`, through the same `addFolder` claim check (§3.2). When track C
   * lands, the body of this function becomes "open machine settings on the folders section" and
   * nothing else here changes.
   */
  async function registerFolder(path: string): Promise<void> {
    setBrowseOpen(false);
    setBusy(true);
    setError(undefined);
    try {
      const outcome = await addFolder(
        { machineId, path, ...(active?.orgProject === undefined ? {} : { orgProject: active.orgProject }) },
        { projects: allProjects, org: orgTree },
        controller,
        // Awaited in the middle of the sequence, after the claim is known and before anything is
        // sent - which is why this is a promise a dialog resolves rather than a flag.
        (claim) => new Promise<boolean>((resolve) => setPendingMove({ path, claim, resolve })),
      );
      // A cancelled move changes nothing, including the selection: the reader declined, so the
      // folder they were looking at is still the folder they had.
      if (outcome.kind !== "cancelled") setDraft(machineId, { path, runIn: undefined });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingMove(undefined);
      setBusy(false);
    }
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/*
        The transcript body, which for a draft is empty by construction. Not `Transcript` with zero
        events: that mounts an assistant-ui runtime and a windowed message list to render nothing, and
        the one thing this space has to do is say what the strip below it is for.
      */}
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1 px-6 text-center">
        <p className="text-sm font-medium">{t("spawn.draft.emptyTitle")}</p>
        <p className="max-w-sm text-xs text-muted-foreground">
          {t("spawn.draft.emptyBody", { machine: machine?.name ?? host?.name ?? machineId })}
        </p>
      </div>

      <div className="shrink-0 border-t border-border">
        {draft !== undefined ? (
          <DraftStrip
            draft={draft}
            folders={folders}
            worktrees={worktrees}
            models={models}
            model={model}
            runIn={runIn}
            machine={machine}
            /*
              Frozen while a send is in flight, and that is a correctness gate rather than polish.
              `sendDraft` closed over *this* render's folder, model and text, so a selection changed
              mid-flight would be a strip showing one thing while a spawn carrying another is on the
              wire - and the `created` that lands retires the draft by machine id regardless, taking
              the newer selections with it.
            */
            disabled={inFlight}
            onPatch={(patch) => setDraft(machineId, patch)}
            onAddFolder={() => setBrowseOpen(true)}
          />
        ) : null}

        {/*
          `bg-accent` on the field and `FOCUS_RING_ALWAYS` around it, matching `TranscriptComposer`:
          the composer of a draft chat and the composer of a live one are the same affordance and must
          not look like two.

          A controlled `<textarea>` rather than assistant-ui's composer, and that is D6 rather than a
          shortcut. The draft's text is *store state* - written on every keystroke, persisted, and
          restored into this field when the tab comes back - and the library's composer owns its text
          internally with no supported way to drive it from outside. Syncing the two would mean
          reaching into runtime internals for a field this pane has no thread behind anyway.
        */}
        <div className="flex items-end gap-2 p-2">
          <textarea
            rows={1}
            autoFocus
            aria-label={t("spawn.draft.messageAria")}
            aria-describedby={[reason !== undefined ? reasonId : "", error !== undefined ? errorId : ""]
              .filter((id) => id !== "")
              .join(" ") || undefined}
            placeholder={t("spawn.draft.placeholder")}
            value={text}
            // Frozen while the spawn this text belongs to is in flight, for the reason the strip is:
            // `sendDraft` carries the text from the render Send was pressed in, so a keystroke after
            // that would be a field showing something the session will never receive.
            disabled={inFlight}
            onChange={(event) => setDraft(machineId, { text: event.target.value })}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter breaks the line - `submitMode="enter"`, the same contract
              // `TranscriptComposer` gives a live session, so the muscle memory transfers.
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              if (sendable) void send();
            }}
            className={cn(
              "h-control min-w-0 flex-1 resize-none rounded-md bg-accent px-3 py-1.5 text-sm",
              FOCUS_RING_ALWAYS,
            )}
          />
          <button
            type="button"
            aria-label={t("spawn.draft.sendAria")}
            disabled={!sendable}
            onClick={() => void send()}
            className={cn(
              "h-control shrink-0 rounded-md bg-primary px-2.5 text-primary-foreground disabled:opacity-50",
              FOCUS_RING,
            )}
          >
            <SendHorizontal className="size-4" aria-hidden />
          </button>
        </div>

        <div className="flex items-start justify-between gap-2 px-2 pb-2">
          <div className="min-w-0 flex-1">
            {/*
              Neutral, not destructive (D7). `text-muted-foreground` is the same weight the read-only
              note carries on a live session: nothing here has gone wrong.
            */}
            {reason !== undefined ? (
              <p id={reasonId} className="text-[11px] text-muted-foreground">
                {reason}
              </p>
            ) : null}
            {blocker === "unavailable" && draft?.vendor !== undefined ? (
              <VendorUnavailableNote
                vendor={draft.vendor}
                {...(machine?.name === undefined ? {} : { machineName: machine.name })}
                {...(availability.detail === undefined ? {} : { detail: availability.detail })}
              />
            ) : null}
            {error !== undefined ? (
              <p id={errorId} role="alert" className="text-[11px] text-destructive">
                {error}
              </p>
            ) : null}
          </div>
          {/*
            The way out. A draft is durable, so without this the only way to be rid of one is to send
            it - and the placeholder row would sit under the machine forever.

            **Not offered once a send is in flight**, because by then there is nothing left to
            discard: the message is queued against the spawn's `requestId` inside the controller and
            will be delivered when the `created` arrives, whatever this store entry says. A button
            that appeared to cancel a message it cannot cancel is worse than no button.
          */}
          <button
            type="button"
            aria-label={t("spawn.draft.discardAria")}
            disabled={inFlight}
            onClick={() => {
              // The flag first: `discardDraft` publishes synchronously, so setting it afterwards
              // would leave one render in which the mint effect sees an absent draft and no reason
              // not to replace it.
              setFinished(true);
              discardDraft(machineId);
            }}
            className={cn(
              "shrink-0 rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground",
              FOCUS_RING,
            )}
          >
            <Trash2 className="h-3.5 w-3.5" aria-hidden />
          </button>
        </div>
      </div>

      {browseOpen ? (
        <PathPicker
          machineId={machineId}
          select="directory"
          {...(draft?.path === undefined ? {} : { initialPath: draft.path })}
          onSelect={(path) => void registerFolder(path)}
          onCancel={() => setBrowseOpen(false)}
        />
      ) : null}
      {pendingMove !== undefined && pendingMove.claim.kind !== "free" ? (
        <MoveFolderConfirm
          path={pendingMove.path}
          holder={pendingMove.claim.project.name}
          onCancel={() => pendingMove.resolve(false)}
          onConfirm={() => pendingMove.resolve(true)}
        />
      ) : null}
    </div>
  );
}

/**
 * One key per blocker, resolved during render.
 *
 * A table of `MessageKey`s rather than of sentences, for the reason every other module here gives:
 * a `const` of translated strings resolves at import and keeps whatever language was active then.
 */
const REASONS = {
  folder: "spawn.draft.reasonFolder",
  provider: "spawn.draft.reasonProvider",
  model: "spawn.draft.reasonModel",
  text: "spawn.draft.reasonText",
} as const;
