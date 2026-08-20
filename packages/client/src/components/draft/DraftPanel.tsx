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
import { DraftStrip } from "./DraftStrip.js";
import { draftBlocker, folderOptions, selectedFolder, sendDraft } from "./draftSpawn.js";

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
   * A draft the store does not have yet.
   *
   * Reached two ways, and both are ordinary. The tab is in the persisted editor layout, so a reload
   * re-opens it before anything has put a draft back; and a draft can be discarded from a *different*
   * surface while this pane is open. Creating an empty one is the honest answer to both -- the pane's
   * whole purpose is to hold an unsent chat for this machine, so an absent one is a blank, not an
   * error. The alternative (rendering "this draft is gone") would be a dead tab the reader has to
   * close by hand.
   */
  useEffect(() => {
    if (draft === undefined) setDraft(machineId, {});
  }, [draft, machineId, setDraft]);

  const text = draft?.text ?? "";
  const folder = selectedFolder(folders, draft?.path);
  const availability = vendorAvailability(machine, draft?.vendor ?? "claude");
  const blocker = draftBlocker(draft, {
    folder,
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
  const sendable = !busy && blocker === undefined && draft !== undefined && folder !== undefined;

  async function send() {
    if (draft === undefined || folder === undefined || blocker !== undefined) return;
    setBusy(true);
    setError(undefined);
    try {
      await sendDraft({
        machineId,
        draft,
        folder,
        orgProject: active?.orgProject,
        text: text.trim(),
        controller,
      });
    } catch (err) {
      // Left on screen with the draft untouched. The person's message is still in the field, which
      // is the point: `addDaemonProject` can succeed and `createCheckout` fail, and a composer that
      // had cleared itself optimistically would have thrown the message away in that window.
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
            machineId={machineId}
            draft={draft}
            folders={folders}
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
          */}
          <button
            type="button"
            aria-label={t("spawn.draft.discardAria")}
            onClick={() => discardDraft(machineId)}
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
