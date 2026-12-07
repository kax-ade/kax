import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { SendHorizontal } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import { useController, useSessionState, useStoreApi } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import {
  COMPOSER_CARD,
  COMPOSER_FIELD,
  COMPOSER_SEND,
  COMPOSER_TOOLBAR,
} from "../composer-chrome.js";
import { openMachineSettings, openNewProject } from "../workspacePages/route.js";
import { vendorAvailability, VendorUnavailableNote } from "../SpawnModeChoice.js";
import { COMPOSER_FOCUS_ATTR } from "../transcript/Transcript.js";
import { SlashCommandMenu } from "../transcript/SlashCommandMenu.js";
import { parseSlashInput } from "../transcript/slashCommands.js";
import { useChatListModel } from "../use-chat-list.js";
import { modelOptionFor, useAvailableModels } from "../useAvailableModels.js";
import { closeDraftPane } from "../../workbench/openDraft.js";
import { MAX_DRAFT_TEXT, draftIsDurable, draftTextOverflows } from "../../store/drafts.js";
import { ATTACH_REASONS, AttachButton, AttachmentChips } from "./DraftAttachments.js";
import { DraftFolderPicker, type DraftFolderGroup, type DraftLocationMenu } from "./DraftFolderPicker.js";
import { DraftAddFolderDialog } from "./DraftAddFolderDialog.js";
import { useAddProjectTarget } from "../project/addProjectTarget.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { draftLocationKey } from "../../store/draftLocations.js";
import { DraftModelControl } from "./DraftModelControl.js";
import { PermissionModePicker } from "../PermissionModePicker.js";
import { candidatePaths } from "../session-list.js";
import { EnhancePromptButton } from "../EnhancePrompt.js";
import { VENDOR_LABELS } from "../machine/sections.js";
import { RecentFolders } from "./RecentFolders.js";
import { useDraftAttachments, withAttachmentPaths, type AttachBlocker } from "./draftAttach.js";
import { openWorkspacePage } from "../workspacePages/route.js";
import { draftIntent, draftLocalRefusal, useDraftCommands } from "./draftCommands.js";
import {
  draftBlocker,
  resolveModel,
  selectedFolder,
  sendDraft,
  worktreeRunIn,
} from "./draftSpawn.js";
import type { MachineFolderGroup } from "./draftSpawn.js";
import { Tooltip } from "../ui/tooltip.js";
import { usePlanReview } from "../PlanReview.js";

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
  const store = useStoreApi();
  const draft = useSessionState((s) => s.drafts[machineId]);
  const locationKey = useSessionState((s) => draftLocationKey(s.active, machineId));
  const remembered = useSessionState((s) => s.lastChatLocations[locationKey]);
  const setDraft = useSessionState((s) => s.setDraft);
  const machine = useSessionState(useShallow((s) => s.machines.get(machineId)));
  const sessions = useSessionState(useShallow((s) => [...s.sessions.values()]));
  const projects = useSessionState(useShallow((s) => [...s.projects.values()]));
  const { entries, hosts } = useChatListModel();
  const host = hosts.find((candidate) => candidate.machineId === machineId);
  const online = machine?.online ?? host?.online ?? false;
  const machineWritable = useMachineWritable(machineId);
  const addProject = useAddProjectTarget();
  const orgWorkspace = addProject.kind === "org" ? addProject.workspace.workspaceId : undefined;
  const [locationMenu, setLocationMenu] = useState<DraftLocationMenu>();
  const [folderTarget, setFolderTarget] = useState<{ projectKey: string; scope: string }>();
  const folderTargetEntry = folderTarget?.scope === locationKey ? entries.find((entry) => entry.key === folderTarget.projectKey) : undefined;
  const projectGroups = useMemo<DraftFolderGroup[]>(() => {
    const daemonProjects = new Map(projects.map((project) => [`${project.machineId}:${project.projectId}`, project]));
    return entries.flatMap((project) => {
      if (project.kind === "none") return [];
      const folders = candidatePaths(project, daemonProjects).get(machineId) ?? [];
      const orgProject = project.orgProject;
      if (orgProject === undefined && folders.length === 0) return [];
      return [{
        key: project.key, name: project.name, folders,
        canAddFolder: online && machineWritable && project.kind === "registered"
          && (orgProject !== undefined ? orgProject.workspaceId === orgWorkspace : addProject.kind === "local"),
      }];
    });
  }, [entries, projects, machineId, online, machineWritable, orgWorkspace, addProject.kind]);
  const folders = useMemo(() => projectGroups.flatMap((group) => group.folders), [projectGroups]);
  /**
   * The folder control's menu: **this machine's folders, and only this machine's.**
   *
   * The same `folders` the pane resolves `draft.path` against, wrapped in the group shape the control
   * and the chips both read. Those were once two different sets -- `folders` for resolving, and a
   * wider every-machine roster for the menu, because choosing a folder elsewhere *moved the draft
   * there*. Moving is gone (a chat starts on the machine you start it under), so the two questions
   * have one answer, and the menu can no longer offer a folder that resolves to nothing.
   *
   * Empty rather than a headed but empty group when the machine has registered nothing: the control
   * still offers `Add folder…`, which is the only useful thing to say at that point.
   */
  const groups = useMemo<MachineFolderGroup[]>(
    () =>
      folders.length === 0
        ? []
        : [{
            machineId,
            // The machine's own name from whichever source has one, its id as the last resort - the
            // same order the settings modal below takes it in.
            name: machine?.name ?? host?.name ?? machineId,
            online: host?.online ?? machine?.online ?? false,
            folders,
          }],
    [folders, machineId, machine?.name, machine?.online, host?.name, host?.online],
  );
  /**
   * Where sessions have actually been started, newest first, for the quick-start chips.
   *
   * Read from the store's own sessions rather than from `hosts[].sessions`, which is the same list
   * **scoped to the active project entry** (see `HostGroup.paths`). That scope is right for a chat
   * list showing one project and wrong here: the whole value of a chip is offering the folder the
   * reader was in before this one, which is by definition not the folder they are looking at.
   *
   * Sessions on **other** machines stay in, and `RecentFolders` drops them: a chip only ever names a
   * folder on the draft's own machine now, and which machine that is belongs beside the folders being
   * matched against rather than duplicated here.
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
  const errorId = useId();
  const reasonId = useId();
  const overflowId = useId();
  /**
   * Whether this pane has sent, and so is finished with its draft.
   *
   * It exists because the draft going away means two opposite things, and the pane cannot tell them
   * apart from `drafts[machineId] === undefined` alone:
   *
   * - **Not created yet.** A pane can in principle be opened for a machine that has no draft yet, and
   *   then it has to mint one or it renders a permanently empty shell.
   * - **Retired.** The spawn succeeded, and the controller discarded it on the `created` that
   *   delivered the message. Minting another one there would put an empty draft straight back in the
   *   tab that just emptied, *and* a fresh placeholder row under the machine, one render after the
   *   thing the reader asked for appeared.
   *
   * Sending is now the only act that retires a draft from in here -- the discard button and the
   * cross-machine move both went with the controls above -- so `send` is the only writer, and it
   * gates the mint below. It goes `false` again on a failed send, so the retry is possible.
   */
  const [finished, setFinished] = useState(false);
  /**
   * Whether this pane has ever held a draft, which is the second thing gating the mint.
   *
   * `finished` covers the send. It does **not** cover the other way a draft can vanish underneath a
   * mounted pane: the tab being closed, which the store discards on the way out (`closeDraft`). That
   * discard publishes before the pane unmounts, so with `finished` alone the mint effect gets one last
   * render in which it sees an absent draft, no reason not to replace it, and puts an empty one
   * straight back -- which is the whole of what closing an unsent new chat is meant to throw away.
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
   * Not part of `send`, because `send` does not know when: it returns while the spawn is still in
   * flight, and the draft is retired later, by the controller, on the `created` that proves the
   * message was delivered. So this waits for the store rather than guessing.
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
   * Prefer the last successful chat's location, then an available folder on this machine.
   *
   * **Resolved, not written.** Setting `draft.path` here was the first attempt and it broke something
   * unrelated: `draftIsDurable` is "has a path", so every pane was born durable, closing an untouched
   * new chat stopped discarding it (`closeDraft`), and every machine ever visited accumulated a stored
   * draft. A default is a presentation of an unanswered question, not an answer -- so it lives here,
   * beside the other `resolve*` calls, and the draft stays empty until the reader does something.
   *
   * The remembered pair goes through `selectedFolder` below, so a path whose folder has since
   * been unregistered simply does not resolve -- the same protection the chips rely on.
   */
  // Resolve a remembered pair only in the same project; the same path can belong to another project.
  const rememberedGroup = projectGroups.find((group) => group.key === remembered?.projectKey);
  const rememberedFolder = selectedFolder(rememberedGroup?.folders ?? [], remembered?.path);
  const hasDraftLocation = draft?.projectKey !== undefined || draft?.path !== undefined || draft?.locationCleared === true;
  const selectedProject = hasDraftLocation
    ? projectGroups.find((group) => draft?.projectKey === undefined
      ? selectedFolder(group.folders, draft?.path) !== undefined : group.key === draft.projectKey)
    : (rememberedGroup?.folders.length ? rememberedGroup : projectGroups.find((group) => group.folders.length > 0));
  const folder = hasDraftLocation ? selectedFolder(selectedProject?.folders ?? [], draft?.path)
    : rememberedFolder ?? selectedProject?.folders[0];
  const models = useAvailableModels(machineId, draft?.vendor);
  const model = resolveModel(draft?.model, models);
  /*
    The id this spawn would actually send: the row's own id, exactly as the machine advertised it.
    Resolved here, beside the folder and the run-in, so the controls and Send read one answer.
  */
  // The stored id is sent as is: it is either a row's own id or that row's 1M variant.
  const selectedModel = modelOptionFor(models, model);
  const modelToSend = selectedModel === undefined ? undefined : model;
  const effort = useSessionState((s) => draft?.effort ?? (draft?.vendor === undefined ? undefined : s.effortByVendor[draft.vendor]));
  /*
    The `/` menu's two inputs. The command list is the machine's answer for this vendor and folder
    (`commands.list`), CADRE's six until it lands; the model rows are the same list the model control
    draws, so `/model` cannot complete to an id the control would not show. See `draftCommands.ts`.
  */
  const slashCommands = useDraftCommands(controller, machineId, draft?.vendor, folder?.path);
  const modelChoices = useMemo(() => models.map((option) => ({ id: option.id, label: option.label })), [models]);
  const localRefusal = useMemo(() => draftLocalRefusal(t), [t]);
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
  const place: { cwd: string | undefined; blocker: AttachBlocker | undefined } = {
    cwd: folder?.path,
    blocker: folder === undefined ? "folder" : undefined,
  };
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
      ? t(blocker === "folder" && selectedProject === undefined ? "spawn.draft.reasonProject" : REASONS[blocker])
      : stranded !== undefined
        ? t(ATTACH_REASONS[stranded])
        : undefined;
  /**
   * Whether this message is longer than what a restart would bring back (#438).
   *
   * The store used to cut the text at 8 KiB, and because the field below is *controlled by that
   * string*, the cut was to what the person was looking at: a pasted spec snapped back mid-paste and
   * `send` delivered the prefix, with nothing on screen admitting a limit existed. The live-session
   * composer has no such cap -- it persists nothing -- so the same paste worked one pane over, which
   * made the loss read as a glitch rather than a rule.
   *
   * Nothing is cut here now. What is bounded is the settings document, which is rewritten whole on
   * every write, and this is the line that says so. Deliberately **not** a blocker: the message is
   * delivered in full, so refusing the send would invent a second loss to explain the first.
   *
   * Gated on the draft being durable, because a folderless draft is not written down at all
   * (`draftIsDurable`) -- promising that a prefix of it comes back would be worse than saying
   * nothing, and the reason line already names the folder as the thing to fix.
   */
  const overflow = draftIsDurable(draft) && draftTextOverflows(text);
  const sendable =
    !inFlight
    && blocker === undefined
    && stranded === undefined
    && draft !== undefined
    && folder !== undefined
    && model !== undefined;
  const planning = usePlanReview({
    machineId, request: text,
    identity: JSON.stringify([selectedProject?.key, folder?.path, draft?.vendor, modelToSend, effort, draft?.permissionMode, attachments.attachments.map((file) => file.id)]),
    ...(folder?.path === undefined ? {} : { context: `${draft?.vendor ?? "claude"} chat in ${folder.path}` }),
    disabled: !sendable,
    dispatch: (approved) => { void send(approved); },
  });

  /**
   * A folder was chosen, which is now only ever a folder on this machine.
   *
   * It used to be able to name another machine's, and then the whole draft moved there -- drafts are
   * one per machine (D5), so a folder elsewhere was not something *this* draft could hold. That was
   * the machine control in disguise, and both it and the chips reached it in one click, which is why
   * a confirm dialog stood in front of it. All three are gone: to start a chat somewhere else, start
   * it there. The picker only offers folders on the draft's machine.
   */
  function pickFolder(projectKey: string, path: string) {
    if (inFlight || planning.locked) return;
    setDraft(machineId, { path, projectKey, runIn: undefined, locationCleared: undefined });
  }

  async function send(approvedText?: string) {
    // `modelToSend` rather than `model`: the two are defined together by construction (the option is
    // found by the resolved id), and naming the one that is actually sent is what keeps the guard and
    // the payload the same fact rather than two.
    if (draft === undefined || selectedProject === undefined || folder === undefined || modelToSend === undefined || blocker !== undefined) return;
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
    /*
      **A CADRE command is understood before anything is spawned**, through the same parser the
      session composer uses — one reading of the string, as `slashCommands.ts` insists. `/model <id>`
      changes the draft and spawns nothing; `/goal`, `/loop` spawn with no first message and ride the
      spawn as an intent; the rest is a reason on the line. A vendor command, or plain text, parses to
      nothing and travels as the first message exactly as before.
    */
    const message = approvedText ?? text;
    const intent = parseSlashInput(message.trim(), slashCommands);
    const outcome = intent === undefined ? undefined : draftIntent(intent, t);
    if (outcome !== undefined && outcome.kind !== "spawn") {
      setFinished(false);
      setBusy(false);
      if (outcome.kind === "model") setDraft(machineId, { model: outcome.id, text: "" });
      else if (outcome.kind === "share") {
        setDraft(machineId, { text: "" });
        openWorkspacePage("settings", "machines");
      } else setError(outcome.message);
      return;
    }
    /*
      A command spawns with **no message**, and attached files are named in the message — so files
      beside a command would be uploaded into the new session's folder and then referred to by
      nothing. Refused before the upload rather than after it, and with the files kept: the reader
      chose them. Raised by an independent review.
    */
    if (outcome !== undefined && attachments.attachments.length > 0) {
      setFinished(false);
      setBusy(false);
      setError(t("spawn.draft.attachWithCommand"));
      return;
    }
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
        runIn: "project",
        orgProject: undefined,
        draftLocation: { key: locationKey, location: { projectKey: selectedProject.key, path: folder.path } },
        effort: draft.effort,
        ...(outcome === undefined
          ? { text: withAttachmentPaths(message.trim(), staged) }
          : { text: undefined, firstIntent: outcome.intent }),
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
        <h1 className="text-center font-display text-2xl font-semibold tracking-tight">{t("spawn.draft.greeting")}</h1>

        {/*
          One bordered block holding the field, the chips and the controls, and the ring is on the
          block rather than the field: the card *is* the input, which is what stops four dropdowns
          under a text box from reading as a form. `max-w-2xl` (42rem) is this screen's own width: there is
          no transcript here to line up with, unlike the session composer, which takes the chat's
          column (`chat-column`, #1085).

          `COMPOSER_CARD` rather than the classes written out here, because the live session's
          composer is now this same card and the two must not drift; see `composer-chrome.ts`. It also
          carries the ring that this line only *claimed* to: `FOCUS_RING_ALWAYS` is a `focus:` variant
          and a `div` is not focusable, so the card had been drawing no ring at all while the field
          inside it held focus.
        */}
        {/*
          `data-cadre-composer-root` and `relative`, for the `/` menu: the typeahead finds its field by
          walking up to this attribute (see `composerTypeahead.ts`), and the listbox is positioned
          against it — above the card, as the session composer's is above its own root.
        */}
        <div data-cadre-composer-root className={cn("relative w-full max-w-2xl", COMPOSER_CARD)}>
          {planning.card}
          <div className="px-2 pt-2">
            <DraftFolderPicker
              groups={projectGroups}
              project={selectedProject}
              folder={folder}
              disabled={inFlight || planning.locked}
              online={online}
              menu={locationMenu}
              onMenu={setLocationMenu}
              onPickProject={(projectKey) => {
                if (projectKey === selectedProject?.key) return;
                setDraft(machineId, { projectKey, path: undefined, runIn: undefined });
              }}
              onPickFolder={pickFolder}
              onClearProject={() => setDraft(machineId, {
                projectKey: undefined, path: undefined, runIn: undefined, locationCleared: true,
              })}
              onClearFolder={() => setDraft(machineId, {
                projectKey: selectedProject?.key, path: undefined, runIn: undefined, locationCleared: true,
              })}
              onAddProject={addProject.kind === "org" || (addProject.kind === "local" && online && machineWritable)
                ? () => openNewProject(addProject, undefined, {
                  machineId,
                  onCreated: (projectKey) => {
                    if (draftLocationKey(store.getState().active, machineId) !== locationKey) return;
                    setDraft(machineId, { projectKey, path: undefined, runIn: undefined });
                    setLocationMenu("folder");
                  },
                }) : undefined}
              onAddFolder={(projectKey) => setFolderTarget({ projectKey, scope: locationKey })}
            />
            {folderTargetEntry === undefined ? null : (
              <DraftAddFolderDialog entry={folderTargetEntry} machineId={machineId}
                machineName={machine?.name ?? host?.name ?? machineId} scopeKey={locationKey}
                onClose={() => {
                  setFolderTarget(undefined);
                  setLocationMenu("folder");
                }}
                onAdded={(path) => {
                  pickFolder(folderTargetEntry.key, path);
                  setFolderTarget(undefined);
                }}
              />
            )}
          </div>
          <SlashCommandMenu
            commands={slashCommands}
            vendorName={draft?.vendor ?? "claude"}
            localRefusal={localRefusal}
            models={modelChoices}
            disabled={inFlight || planning.locked}
          />
          <AttachmentChips
            attachments={attachments.attachments}
            disabled={inFlight || planning.locked}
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
            {...(attachments.blocker === undefined && !inFlight && !planning.locked
              ? { "data-cadre-attach-images": "" } : {})}
            onPaste={(event) => {
              if (attachments.blocker !== undefined || inFlight || planning.locked) return;
              const images = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
              if (images.length === 0) return;
              event.preventDefault();
              void attachments.add(images);
            }}
            aria-label={t("spawn.draft.messageAria")}
            aria-describedby={[
              reason !== undefined ? reasonId : "",
              // Described as well as drawn: a reader who cannot see the line is exactly the one the
              // silence cost the most.
              overflow ? overflowId : "",
              error !== undefined ? errorId : "",
            ]
              .filter((id) => id !== "")
              .join(" ") || undefined}
            placeholder={t("spawn.draft.placeholder")}
            value={text}
            // Frozen while the spawn this text belongs to is in flight, for the reason the controls
            // are: `sendDraft` carries the text from the render Send was pressed in, so a keystroke
            // after that would be a field showing something the session will never receive.
            disabled={inFlight || planning.locked}
            readOnly={planning.locked}
            onChange={(event) => setDraft(machineId, { text: event.target.value })}
            onKeyDown={(event) => {
              // Enter sends, Shift+Enter breaks the line - `submitMode="enter"`, the same contract
              // `TranscriptComposer` gives a live session, so the muscle memory transfers.
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              if (sendable && planning.requestSend()) void send();
            }}
            // No ring of its own: the card carries it, and two would be two boxes. `max-h-48` on top
            // of the shared field shape because this is a plain `<textarea>` with a fixed `rows`
            // rather than an autosizing one, so nothing else bounds how far a long paste grows it.
            className={cn(COMPOSER_FIELD, "max-h-48")}
          />

          <div className={COMPOSER_TOOLBAR}>
            <AttachButton
              blocker={attachments.blocker}
              disabled={inFlight || planning.locked}
              onFiles={(files) => { if (!planning.locked) void attachments.add(files); }}
            />
            <div className="flex min-w-0 items-center">
              <PermissionModePicker
                draft
                vendor={draft?.vendor}
                mode={draft?.permissionMode}
                disabled={inFlight || planning.locked}
                onChange={(permissionMode) => setDraft(machineId, { permissionMode })}
              />
            </div>
            <div className="flex min-w-0 max-w-full flex-1 flex-wrap items-center justify-end gap-1">
            {/*
              Enhance prompt (#1001), before Send. It runs on **the machine this chat will start on**
              -- this pane's `machineId` -- and renders nothing unless that machine has it switched
              on. Frozen with the field while the spawn is in flight, for the field's reason.
            */}
            <EnhancePromptButton
              machineId={machineId}
              draft={text}
              disabled={inFlight || planning.locked}
              context={
                folder?.path !== undefined
                  ? `${VENDOR_LABELS[draft?.vendor ?? "claude"]} chat in ${folder.path}`
                  : `${VENDOR_LABELS[draft?.vendor ?? "claude"]} chat`
              }
            />
            {draft === undefined ? null : (
              <DraftModelControl
                draft={draft}
                machine={machine}
                models={models}
                model={model}
                disabled={inFlight || planning.locked}
                onPatch={(patch) => setDraft(machineId, patch)}
                onConfigureProviders={() => openMachineSettings({ machineId, machineName: machine?.name ?? host?.name ?? machineId, section: "providers" })}
              />
            )}
            {planning.action}
            <Tooltip label={t("spawn.draft.sendAria")}><button
              type="button"
              aria-label={t("spawn.draft.sendAria")}
              disabled={!sendable || planning.locked}
              onClick={() => { if (planning.requestSend()) void send(); }}
              className={COMPOSER_SEND}
            >
              <SendHorizontal className="h-3.5 w-3.5" aria-hidden />
            </button></Tooltip>
            </div>
          </div>
        </div>

        <div className="flex w-full max-w-2xl flex-col items-center gap-1 text-center">
          {/*
            Neutral, not destructive (D7). `text-muted-foreground` is the same weight the read-only
            note carries on a live session: nothing here has gone wrong.
          */}
          {reason !== undefined ? (
            <p id={reasonId} className="text-xs text-muted-foreground">
              {reason}
            </p>
          ) : null}
          {/*
            Neutral, like the reason above it, and for a stronger version of the same argument:
            nothing has gone wrong and nothing is being refused. `role="status"` because it appears
            *while somebody is typing into the field it describes*, and a `aria-describedby` change
            alone is not announced to a reader who is already focused there.
          */}
          {overflow ? (
            <p id={overflowId} role="status" className="text-xs text-muted-foreground">
              {t("spawn.draft.overflowNote", { limit: MAX_DRAFT_TEXT })}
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
            <p role="alert" className="text-xs text-destructive">
              {attachments.problem}
            </p>
          ) : null}
          {error !== undefined ? (
            <p id={errorId} role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}
        </div>

        <RecentFolders
          groups={groups}
          recent={recent}
          machineId={machineId}
          selected={folder?.path}
          disabled={inFlight || planning.locked}
          onPick={(_target, path) => {
            const group = projectGroups.find((group) => group.key === selectedProject?.key && selectedFolder(group.folders, path))
              ?? projectGroups.find((group) => selectedFolder(group.folders, path));
            if (group !== undefined) pickFolder(group.key, path);
          }}
        />
      </div>

    </div>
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

/**
 * When a session was last worked on, for the recency sort behind the chips.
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
