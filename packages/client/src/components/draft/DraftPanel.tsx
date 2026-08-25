import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { SendHorizontal, Trash2 } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../ui/dialog.js";
import { FOCUS_RING, FOCUS_RING_ALWAYS } from "../ui/focus.js";
import { MachineSettingsModal } from "../machine/MachineSettingsModal.js";
import { vendorAvailability, VendorUnavailableNote } from "../SpawnModeChoice.js";
import { COMPOSER_FOCUS_ATTR } from "../transcript/Transcript.js";
import { useChatListModel } from "../use-chat-list.js";
import { modelIdToSend, useAvailableModels } from "../useAvailableModels.js";
import { closeDraftPane, openDraftPane } from "../../workbench/openDraft.js";
import { ATTACH_REASONS, AttachButton, AttachmentChips } from "./DraftAttachments.js";
import { DraftControls } from "./DraftControls.js";
import { RecentFolders } from "./RecentFolders.js";
import { useDraftAttachments, withAttachmentPaths, type AttachBlocker } from "./draftAttach.js";
import {
  draftBlocker,
  folderHasIsolation,
  folderOptions,
  machineFolderGroups,
  resolveModel,
  resolveRunIn,
  selectedFolder,
  sendDraft,
  worktreeRunIn,
} from "./draftSpawn.js";
import type { DraftChat } from "../../store/drafts.js";
import { LOCAL_MACHINE } from "../../store/controller.js";
import { normalizePath } from "../machine-overview.js";

/**
 * A chat before it exists.
 *
 * The pane that replaced `SpawnFlow`'s modal (design 2026-08-21 §3.6). The dialog collected folder,
 * vendor, interface and worktree, spawned, and closed -- leaving an empty session to then type into.
 * Two steps for what the vendors' own apps do in one. Here the composer *is* the flow: the card
 * carries the choices, and Send starts the session and delivers the message into it.
 *
 * ## The shape of the surface (D4, amended 2026-08-21)
 *
 * The composer sits in the **middle of the pane**, with the controls inside the card under the field
 * and the recent folders under that. The first cut docked a strip of four dropdowns above an input
 * pinned to the bottom edge, over an empty region that said "New chat" -- which drew a transcript
 * that happens to have nothing in it rather than a place to start one. Nothing about the flow changed
 * with the layout: the same four choices, resolved the same way, feeding the same Send.
 *
 * ## How this gets a tab
 *
 * Through the session editor, under a synthetic id -- see `workbench/draftPane.ts` for the reasoning
 * and for the two properties that make it safe. What matters here is the consequence: this component
 * is mounted by `panes.tsx` with nothing but a `machineId`, so everything else is read from the store.
 *
 * ## What it does *not* do
 *
 * It never clears the draft on a send. The draft is retired in exactly one place -- the controller,
 * when the `created` answering this spawn arrives (`pendingFirstMessages`) -- because that is the only
 * moment the text has provably landed somewhere. A spawn that fails after `addDaemonProject` leaves
 * everything on screen exactly as it was, which is the entire reason the text is persisted (D6).
 */
export function DraftPanel({ machineId }: { machineId: string }) {
  const t = useT();
  const controller = useController();
  const draft = useSessionState((s) => s.drafts[machineId]);
  const drafts = useSessionState((s) => s.drafts);
  const lastFolders = useSessionState((s) => s.lastFolders);
  const setDraft = useSessionState((s) => s.setDraft);
  const longContext = useSessionState((s) => s.longContext);
  const setLongContext = useSessionState((s) => s.setLongContext);
  const discardDraft = useSessionState((s) => s.discardDraft);
  const machine = useSessionState(useShallow((s) => s.machines.get(machineId)));
  const machines = useSessionState(useShallow((s) => [...s.machines.values()]));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const machineProjects = useMemo(
    () => projects.filter((project) => project.machineId === machineId),
    [projects, machineId],
  );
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
  /**
   * Whether this window is scoped to a relay, which decides whether `local` is a machine.
   *
   * Keyed on the active context's `kind`, the way `useAddProjectTarget` keys the same question: a
   * relay context reaches this box under its *relay* machine id, while the direct daemon connection
   * seeds the roster with the synthesized `local` and every daemon project carries it. Offering both
   * is offering the same directories twice, one group named after a bare id -- and moving a draft to
   * `local` from a workspace produces a spawn target the workspace cannot name.
   *
   * In a purely local context `local` is the only machine there is, so it stays.
   */
  const relayScoped = useSessionState((s) => s.contexts.get(s.active.contextId)?.kind !== "local");
  /**
   * The same question as `folders`, asked of **every** machine, for the folder control's menu.
   *
   * The two are not redundant. `folders` is what `draft.path` resolves against and is deliberately
   * this machine's set: a draft's path only ever names a folder on the machine whose draft it is, and
   * choosing one elsewhere *moves the draft* rather than pointing it across the network. `groups` is
   * the wider set the menu offers, because folding the machine choice into the folder choice is what
   * removed a control from the row.
   */
  const groups = useMemo(
    () => machineFolderGroups({
      hosts, projects, machines, machineId,
      ...(relayScoped ? { omit: [LOCAL_MACHINE.machineId] } : {}),
    }),
    [hosts, projects, machines, machineId, relayScoped],
  );
  /**
   * Where sessions have actually been started, newest first, for the quick-start chips.
   *
   * Read from the store's own sessions rather than from `hosts[].sessions`, which is the same list
   * **scoped to the active project entry** (see `HostGroup.paths`). That scope is right for a chat
   * list showing one project and wrong here: the whole value of a chip is offering the folder the
   * reader was in before this one, which is by definition not the folder they are looking at.
   *
   * `modifiedAt` is the field that means "last worked on"; a daemon older than it sends only
   * `startedAt`. Sessions with no cwd at all - a mirror the daemon found no directory for - carry
   * nothing to offer and are dropped here rather than filtered out downstream as a mystery.
   */
  const recent = useMemo(
    () =>
      [...sessions]
        .sort((a, b) => at(b) - at(a))
        .filter((session) => session.cwd !== "")
        .map((session) => ({ machineId: session.machineId, cwd: session.cwd })),
    [sessions],
  );

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** A cross-machine folder whose target already holds writing. See {@link MigrateConfirm}. */
  const [confirmMove, setConfirmMove] = useState<{ machineId: string; path: string } | undefined>();
  const errorId = useId();
  const reasonId = useId();
  /**
   * Whether this pane has finished with its draft, in either of the three ways that can happen.
   *
   * It exists because the draft going away means two opposite things, and the pane cannot tell them
   * apart from `drafts[machineId] === undefined` alone:
   *
   * - **Not created yet.** A pane can in principle be opened for a machine that has no draft yet, and
   *   then it has to mint one or it renders a permanently empty shell.
   * - **Retired.** The spawn succeeded -- the controller discards it on the `created` that delivered
   *   the message -- or the reader discarded it, or it moved to another machine. Minting another one
   *   there would put an empty draft straight back in the tab they just emptied, *and* a fresh
   *   placeholder row under the machine, one render after the thing they asked for appeared.
   *
   * So it is set by the three acts that retire a draft, and it gates the mint below. `false` again is
   * not needed: a pane whose draft is retired closes, and a re-opened one is a fresh component.
   */
  const [finished, setFinished] = useState(false);
  /**
   * Whether this pane has ever held a draft, which is the second thing gating the mint.
   *
   * `finished` covers the three retirements the pane performs itself. It does **not** cover the
   * fourth way a draft can vanish underneath a mounted pane: the tab being closed with no folder
   * chosen, which the store discards on the way out (`closeDraft`). That discard publishes before
   * the pane unmounts, so with `finished` alone the mint effect gets one last render in which it
   * sees an absent draft, no reason not to replace it, and puts an empty one straight back -- which
   * is the whole of what closing an unfilled new chat was supposed to throw away.
   *
   * A ref rather than state: nothing renders differently for it, and it must be true *during* the
   * render that first sees a draft rather than one render later.
   */
  const held = useRef(draft !== undefined);
  if (draft !== undefined) held.current = true;

  useEffect(() => {
    if (draft === undefined && !finished && !held.current) setDraft(machineId, {});
  }, [draft, finished, machineId, setDraft]);



  /**
   * Close the tab once the draft it holds is gone for good.
   *
   * Not part of the handlers, because only one of them knows when: a successful Send returns while the
   * spawn is still in flight, and the draft is retired later, by the controller, on the `created` that
   * proves the message was delivered. So this waits for the store rather than guessing, which also
   * covers the discard and the move for free.
   */
  useEffect(() => {
    if (finished && draft === undefined) void closeDraftPane(machineId);
  }, [finished, draft, machineId]);

  /**
   * The draft's selections, **resolved against what exists right now**, in one place.
   *
   * This is the pane's most load-bearing paragraph. A draft is durable and everything it names can go
   * away underneath it: a project unregistered, a worktree merged, a model that belonged to the vendor
   * the reader has since switched away from. Resolved in two places, the controls and Send disagree -
   * the control draws its placeholder because Radix matched no item, while Send stays live and passes
   * the dead value to the daemon, which refuses it seconds after the click. That defect existed once
   * per control (folder, model, worktree) and this is the single answer to all three: resolve here,
   * hand the resolved values *down* to the controls and *across* to `sendDraft`, and neither can drift.
   */
  const text = draft?.text ?? "";
  /**
   * The folder a draft that has not chosen one **resolves to** anyway.
   *
   * Preference order: the folder this machine's chats were last pointed at, then the first folder the
   * machine offers. A new chat therefore opens ready to send rather than opening a menu -- including
   * for the machine that has exactly one folder, where the question had one possible answer.
   *
   * **Resolved, not written.** Setting `draft.path` here was the first attempt and it broke something
   * unrelated: `draftIsDurable` is "has a path", so every pane was born durable, closing an untouched
   * new chat stopped discarding it (`closeDraft`), and every machine ever visited accumulated a stored
   * draft. A default is a presentation of an unanswered question, not an answer -- so it lives here,
   * beside the other `resolve*` calls, and the draft stays empty until the reader does something.
   *
   * Both candidates go through `selectedFolder` below, so a remembered path whose folder has since
   * been unregistered simply does not resolve -- the same protection the chips rely on.
   */
  const fallbackPath = useMemo(() => {
    const remembered = lastFolders[machineId];
    const kept = folders.find((option) => normalizePath(option.path) === normalizePath(remembered ?? ""));
    return kept?.path ?? folders[0]?.path;
  }, [folders, lastFolders, machineId]);
  const folder = selectedFolder(folders, draft?.path ?? fallbackPath);
  const worktrees = useSessionState(
    useShallow((s) => s.worktrees.get(folder?.project?.projectId ?? "") ?? []),
  );
  const models = useAvailableModels(machineId, draft?.vendor);
  const model = resolveModel(draft?.model, models);
  /*
    The id this spawn would actually send, which is the model **and** the modifier.

    Resolved here for the same reason the folder and the run-in are (see the block above): the
    controls render it and Send acts on it, and a second derivation is a second chance for the two to
    disagree. `modelIdToSend` only ever chooses between two ids the machine advertised, so a stored
    preference of `true` cannot produce a suffix for a model that has no 1M variant.
  */
  const selectedModel = models.find((option) => option.id === model);
  const modelToSend = selectedModel === undefined ? undefined : modelIdToSend(selectedModel, longContext);
  const runIn = resolveRunIn(draft?.runIn, worktrees);
  const availability = vendorAvailability(machine, draft?.vendor ?? "claude");
  const blocker = draftBlocker(draft, {
    folder,
    model,
    vendorAvailable: draft?.vendor === undefined || availability.available,
    text,
  });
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

  /**
   * Where an attached file would land, and why it cannot when it cannot.
   *
   * Attachments are written **into the session's own working directory** (see `attachmentAdapter` for
   * why that rather than a temp directory), so this surface can only offer a paperclip once it knows
   * what that directory will be. Three cases:
   *
   * - No folder chosen: nothing to answer with.
   * - A folder that cannot isolate: the directory *is* the folder, whatever `runIn` says - `runIn`
   *   resolves to `worktree.new` for those too, and `draftTarget` ignores it.
   * - A folder that can: an existing worktree carries its own `path`, and a **new** one does not
   *   exist until the spawn cuts it. That last case is the one the reader has to be told about,
   *   because it is the default for every git repository.
   */
  const place = attachPlace(folder?.path, folderHasIsolation(folder), runIn, worktrees);
  const makeDir = useCallback(
    // Wrapped rather than handed over by reference, for the reason `SessionPanel` gives: these are
    // methods on the controller object, and a bare reference would be a hostage to the day one of
    // them starts reading `this`.
    (id: string, path: string) => controller.makeDir(id, path),
    [controller],
  );
  const writeFile = useCallback(
    (id: string, path: string, bytes: Uint8Array, opts?: { overwrite?: boolean }) =>
      controller.writeFile(id, path, bytes, opts),
    [controller],
  );
  const attachments = useDraftAttachments({
    machineId,
    cwd: place.cwd,
    blocker: place.blocker,
    pathStyle: machine?.pathStyle,
    makeDir,
    writeFile,
  });

  /**
   * Files that are held but have nowhere to land, which is a **reason Send is dead**, not a nuance.
   *
   * The paperclip goes dead the instant the working directory stops being knowable - picking
   * `worktree.new` under `run in` is the everyday way to get there - but anything already attached
   * stays attached, and its chips stay on screen. Sending in that state would deliver the message
   * with the files quietly dropped, so this promotes the paperclip's own sentence to the reason line
   * and stops the send. The alternative, dropping the chips when the folder moves, throws away a
   * choice the reader made without being asked.
   */
  const stranded = attachments.attachments.length > 0 ? attachments.blocker : undefined;

  /**
   * The one line that explains a dead Send, in the shape `composerReason` established (D7).
   *
   * `unavailable` is the exception that gets a whole note rather than a line: it is the only blocker
   * whose fix is off-screen (install a CLI, or pick another machine), and `VendorUnavailableNote`
   * already carries the daemon's own sentence naming the executable it looked for.
   *
   * The draft's own blockers come first: a chat with no folder is not a chat with stranded files, it
   * is a chat with no folder, and naming the second while the first is unfixed would send the reader
   * after the wrong control.
   */
  const reason = blocker === "unavailable"
    ? undefined
    : blocker !== undefined
      ? t(REASONS[blocker])
      : stranded !== undefined
        ? t(ATTACH_REASONS[stranded])
        : undefined;
  const sendable =
    !inFlight
    && blocker === undefined
    && stranded === undefined
    && draft !== undefined
    && folder !== undefined
    && model !== undefined;

  /**
   * Retire this pane's draft, in the one order that does not resurrect it.
   *
   * `setFinished` **first**: `discardDraft` publishes synchronously, so setting the flag afterwards
   * would leave one render in which the mint effect sees an absent draft and no reason not to replace
   * it - putting an empty draft straight back into the tab that was just emptied. Both callers (the
   * discard button and the move below) need exactly this, which is why it is a function.
   */
  const retire = useCallback(() => {
    setFinished(true);
    discardDraft(machineId);
  }, [discardDraft, machineId]);

  /**
   * Move this draft to another machine, and take the tab with it.
   *
   * Drafts are one per machine (D5) and that is unchanged; a folder on another machine is therefore
   * not something *this* draft can hold, so choosing one moves the whole thing. `text`, `vendor` and
   * `model` carry over - the message is the reason any of this is durable, and an unavailable model
   * resolves to unset on the other side exactly as it does here. `runIn` does not: a worktree id names
   * a worktree on the machine being left.
   */
  function move(target: string, path: string) {
    if (draft === undefined) return;
    /*
      A machine no group names is not a machine. Folder values are composite -- `machineId␟path` --
      and although every one of them is minted from `groups`, decoding validates only the shape: an
      id carrying the separator itself would decode truncated, and a value left over from an older
      layout would decode to a machine that has since gone. Either would mint a draft nobody can
      reach and open a `draft:<id>` tab for a machine that does not exist. Falling through does
      nothing, which is the right amount of nothing.
    */
    if (!groups.some((group) => group.machineId === target)) return;
    // Before the retire, because the retire is what unmounts this pane and takes the held files with
    // it. Parked for the pane opening below rather than handed to it: the two are never alive at once.
    attachments.handOff(target);
    retire();
    setDraft(target, {
      // Every field, `undefined` included, because `putDraft` merges into whatever the target holds
      // and this is a replace. A spread of `draft` would leave the target's own vendor or text in
      // place wherever this draft simply has not set one.
      path,
      vendor: draft.vendor,
      model: draft.model,
      /*
        The one field that is *not* replaced when this draft has none.

        A move with no writing of its own now happens without asking (see `pickFolder`), so blanking
        the target's text here would be the silent data loss the dialog used to stand in front of.
        Carrying `undefined` is right when this draft has writing -- the reader is moving it, and the
        confirm has already been answered -- and wrong when it does not.
      */
      ...(hasText(draft) ? { text: draft.text } : {}),
      runIn: undefined,
    });
    /*
      Open the replacement, and let the retirement effect above close this one.

      Not `close` then `open`, and not both from here. The effect closes this pane the moment it sees
      the discard, so a second `closeDraftPane` in this function was one of two things racing to do
      the same job; ordering the open first is what makes the pair of tabs overlap rather than gap.
      No `catch`: `openDraftPane` reports its own failures through `reportWorkbenchProblem` and never
      rejects, so a handler here would be unreachable.
    */
    void openDraftPane(target);
  }

  /** A folder was chosen, here or elsewhere. See {@link move} for the elsewhere. */
  function pickFolder(target: string, path: string) {
    if (inFlight) return;
    if (target === machineId) {
      // `runIn` goes with the folder: a `worktree.existing:<id>` remembered for one repository names
      // a worktree the next one has never heard of, and the spawn would be refused by the daemon
      // with a message about an id nobody typed.
      setDraft(machineId, { path, runIn: undefined });
      return;
    }
    /*
      Asked only when there is writing on **both** sides, because that is the only case where moving
      destroys something.

      It used to be gated on the target holding *content*, and content counted a folder or a model --
      so picking a folder elsewhere, from a draft you had not typed a word into, asked permission to
      throw away a folder choice. A dialog that appears when nothing is at stake is one people learn
      to click through, which costs the one that matters its meaning.
    */
    if (hasText(draft) && hasText(drafts[target])) {
      setConfirmMove({ machineId: target, path });
      return;
    }
    move(target, path);
  }

  async function send() {
    // `modelToSend` rather than `model`: the two are defined together by construction (the option is
    // found by the resolved id), and naming the one that is actually sent is what keeps the guard and
    // the payload the same fact rather than two.
    if (draft === undefined || folder === undefined || modelToSend === undefined || blocker !== undefined) return;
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
      /*
        The bytes go up *now*, inside the same await as the spawn, and the paths they landed at are
        appended to the message. Staging at the paperclip instead would write into somebody's checkout
        for a chat that may never be sent - a draft can sit for days - and the working directory can
        still move underneath it when the folder or the worktree changes. A failed write rejects here
        and the message stays unsent, which is the point: a prompt naming a file that is not there is
        reported by the agent as its own failure to read a path the person never typed.
      */
      const staged = await attachments.stage();
      await sendDraft({
        machineId,
        draft,
        folder,
        model: modelToSend,
        runIn,
        orgProject: active?.orgProject,
        text: withAttachmentPaths(text.trim(), staged),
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

  return (
    /*
      Scrolled by the outer element, centred by the inner one, and that pairing is deliberate. Auto
      margins inside a flex column centre a tall child by clipping its *top* -- unreachable, because
      a scroll container cannot scroll above its content box. `min-h-full` plus `justify-center`
      centres while the content fits and grows past the fold when it does not.
    */
    <div className="h-full overflow-y-auto bg-background">
      <div className="flex min-h-full flex-col items-center justify-center gap-5 px-6 py-10">
        <h1 className="text-center text-2xl font-medium tracking-tight">{t("spawn.draft.greeting")}</h1>

        {/*
          One bordered block holding the field, the chips and the controls, and the ring is on the
          block rather than the field: the card *is* the input, which is what stops four dropdowns
          under a text box from reading as a form. `max-w-2xl` is the same measure the transcript
          gives a message, so the two composers line up.
        */}
        <div className={cn("w-full max-w-2xl rounded-xl border border-border bg-card", FOCUS_RING_ALWAYS)}>
          <AttachmentChips
            attachments={attachments.attachments}
            disabled={inFlight}
            onRemove={attachments.remove}
          />
          {/*
            A controlled `<textarea>` rather than assistant-ui's composer, and that is D6 rather than
            a shortcut. The draft's text is *store state* - written on every keystroke, persisted, and
            restored into this field when the tab comes back - and the library's composer owns its
            text internally with no supported way to drive it from outside. Syncing the two would mean
            reaching into runtime internals for a field this pane has no thread behind anyway.
          */}
          <textarea
            rows={3}
            autoFocus
            /*
              What `panes.tsx` looks for when a tab is re-activated. `autoFocus` only covers the first
              mount, so without this, clicking back onto an open draft left the caret nowhere.
            */
            {...{ [COMPOSER_FOCUS_ATTR]: "" }}
            aria-label={t("spawn.draft.messageAria")}
            aria-describedby={[reason !== undefined ? reasonId : "", error !== undefined ? errorId : ""]
              .filter((id) => id !== "")
              .join(" ") || undefined}
            placeholder={t("spawn.draft.placeholder")}
            value={text}
            // Frozen while the spawn this text belongs to is in flight, for the reason the controls
            // are: `sendDraft` carries the text from the render Send was pressed in, so a keystroke
            // after that would be a field showing something the session will never receive.
            disabled={inFlight}
            onChange={(event) => setDraft(machineId, { text: event.target.value })}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter breaks the line - `submitMode="enter"`, the same contract
              // `TranscriptComposer` gives a live session, so the muscle memory transfers.
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              if (sendable) void send();
            }}
            // No ring of its own: the card carries it, and two would be two boxes.
            className="max-h-48 w-full resize-none bg-transparent px-3 pb-1 pt-3 text-sm outline-none placeholder:text-muted-foreground disabled:opacity-60"
          />

          <div className="flex items-end gap-1 px-2 pb-2">
            {draft !== undefined ? (
              <DraftControls
                draft={draft}
                groups={groups}
                folder={folder}
                worktrees={worktrees}
                models={models}
                model={model}
                longContext={longContext}
                onLongContext={setLongContext}
                runIn={runIn}
                machine={machine}
                /*
                  Frozen while a send is in flight, and that is a correctness gate rather than polish.
                  `sendDraft` closed over *this* render's folder, model and text, so a selection changed
                  mid-flight would be controls showing one thing while a spawn carrying another is on
                  the wire - and the `created` that lands retires the draft by machine id regardless,
                  taking the newer selections with it.
                */
                disabled={inFlight}
                attach={
                  <AttachButton
                    blocker={attachments.blocker}
                    disabled={inFlight}
                    onFiles={(files) => void attachments.add(files)}
                  />
                }
                onPatch={(patch) => setDraft(machineId, patch)}
                onPickFolder={pickFolder}
                onAddFolder={() => setSettingsOpen(true)}
              />
            ) : null}
            <span className="flex-1" />
            <button
              type="button"
              aria-label={t("spawn.draft.sendAria")}
              disabled={!sendable}
              onClick={() => void send()}
              className={cn(
                "flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground disabled:opacity-40",
                FOCUS_RING,
              )}
            >
              <SendHorizontal className="h-3.5 w-3.5" aria-hidden />
            </button>
          </div>
        </div>

        <div className="flex w-full max-w-2xl flex-col items-center gap-1 text-center">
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
          {/* The adapter's own complaint - a file too big, or a write the machine refused. */}
          {attachments.problem !== undefined ? (
            <p role="alert" className="text-[11px] text-destructive">
              {attachments.problem}
            </p>
          ) : null}
          {error !== undefined ? (
            <p id={errorId} role="alert" className="text-[11px] text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <RecentFolders
          groups={groups}
          recent={recent}
          machineId={machineId}
          selected={folder?.path}
          disabled={inFlight}
          onPick={pickFolder}
        />

        {/*
          The way out. A draft is durable, so without this the only way to be rid of one is to send
          it - and the placeholder row would sit under the machine forever.

          **Not offered once a send is in flight**, because by then there is nothing left to discard:
          the message is queued against the spawn's `requestId` inside the controller and will be
          delivered when the `created` arrives, whatever this store entry says. A button that appeared
          to cancel a message it cannot cancel is worse than no button.
        */}
        <button
          type="button"
          aria-label={t("spawn.draft.discardAria")}
          disabled={inFlight}
          onClick={retire}
          className={cn(
            "rounded p-1 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-40",
            FOCUS_RING,
          )}
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden />
        </button>
      </div>

      {/*
        `Add folder…` goes to machine settings, not to a picker of its own (§3.4, §3.6).

        That section is the one place that lists, adds and removes this machine's folders, and it
        already carries the browse button, the discovered-folder offers and the claim check. Opening a
        second picker here would be a second way to do the one thing the design deliberately gave one
        home -- and the reader arriving from an empty menu is exactly the reader who benefits from
        seeing what is already registered.

        Chosen afterwards rather than here: adding a folder does not select it. The menu repopulates
        from the store, so the choice is one more click in the place the reader is already looking.
      */}
      {settingsOpen ? (
        <MachineSettingsModal
          open
          machineId={machineId}
          machineName={machine?.name ?? host?.name ?? machineId}
          onClose={() => setSettingsOpen(false)}
        />
      ) : null}

      {confirmMove !== undefined ? (
        <MigrateConfirm
          machineName={machineName(groups, machines, confirmMove.machineId)}
          onCancel={() => setConfirmMove(undefined)}
          onConfirm={() => {
            const target = confirmMove;
            setConfirmMove(undefined);
            move(target.machineId, target.path);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * "That machine already has an unsent chat -- replace it?"
 *
 * Shaped after `MoveFolderConfirm`, for the reason that one gives: there is no reusable confirm
 * primitive here and the two that exist are not the same shape, so this follows the Dialog-based one
 * rather than inventing a third.
 */
function MigrateConfirm({
  machineName,
  onCancel,
  onConfirm,
}: {
  machineName: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent showCloseButton={false} className="max-w-md">
        <DialogHeader>
          <DialogTitle className="text-sm">
            {t("spawn.draft.migrateConfirmTitle", { machine: machineName })}
          </DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {t("spawn.draft.migrateConfirmBody", { machine: machineName })}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t("spawn.draft.migrateCancel")}
          </Button>
          <Button onClick={onConfirm}>{t("spawn.draft.migrateConfirmCta")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Where a file attached to this draft would be written, and why it could not be.
 *
 * Pure, and exported for its own test: the three branches are the whole of decision 5 and driving
 * them through a rendered `Select` would test Radix instead. See the caller for the branches.
 */
export function attachPlace(
  folderPath: string | undefined,
  isolates: boolean,
  runIn: string,
  worktrees: readonly { worktreeId: string; path: string }[],
): { cwd: string | undefined; blocker: AttachBlocker | undefined } {
  if (folderPath === undefined) return { cwd: undefined, blocker: "folder" };
  if (!isolates) return { cwd: folderPath, blocker: undefined };
  const worktree = worktrees.find((candidate) => worktreeRunIn(candidate) === runIn);
  // `resolveRunIn` has already mapped a worktree that no longer exists back to `worktree.new`, so
  // this is the *new* worktree rather than a stale id - a directory the spawn has not cut yet.
  if (worktree === undefined) return { cwd: undefined, blocker: "newWorktree" };
  return { cwd: worktree.path, blocker: undefined };
}

/** Whether a draft holds anything worth a confirm before it is replaced. */
function hasContent(draft: DraftChat | undefined): boolean {
  if (draft === undefined) return false;
  return (draft.text ?? "") !== ""
    || draft.path !== undefined
    || draft.vendor !== undefined
    || draft.model !== undefined;
}

/**
 * Writing, specifically -- not "anything has been chosen".
 *
 * What a cross-machine move can destroy is prose somebody typed; a folder or a model is a selection
 * they can remake in one click, and treating those as losses is what made the confirm fire in cases
 * with nothing at stake. {@link hasContent} stays for the questions that really are about "is this
 * draft worth keeping at all".
 */
function hasText(draft: DraftChat | undefined): boolean {
  return (draft?.text ?? "") !== "";
}

/** A machine's own name for the confirm, from whichever source has one. Its id is the last resort. */
function machineName(
  groups: readonly { machineId: string; name: string }[],
  machines: readonly { machineId: string; name: string }[],
  machineId: string,
): string {
  return (
    groups.find((group) => group.machineId === machineId)?.name
    ?? machines.find((row) => row.machineId === machineId)?.name
    ?? machineId
  );
}

/**
 * When a session was last worked on, for the recency sort across machines.
 *
 * `lastActivityAt` is the chat list's own answer and is a better one - it also consults the
 * transcript and the live-event witness - but it needs both of those maps, and this is deciding the
 * order of at most four chips. Timestamps are ISO strings on the wire; an unparseable one sorts last
 * rather than throwing.
 */
function at(session: { startedAt: string; modifiedAt?: string | undefined }): number {
  const parsed = Date.parse(session.modifiedAt ?? session.startedAt);
  return Number.isNaN(parsed) ? 0 : parsed;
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
