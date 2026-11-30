import type {
  OrgProjectNode,
  PermissionMode,
  ProjectInfo,
  SpawnTargetMsg,
  Vendor,
  WorktreeInfo,
} from "@cadre/protocol";
import { PROVIDERS, PROVIDER_IDS } from "@cadre/protocol";
import type { FirstIntent, FirstMessage } from "../../store/controller.js";
import type { DraftChat } from "../../store/drafts.js";
import type { DraftLocationReceipt } from "../../store/draftLocations.js";
import { DEFAULT_MODEL_ID } from "../modelIdentity.js";
import { normalizePath } from "../machine-overview.js";
import type { SpawnPathOption } from "../session-list.js";

/**
 * The decisions the composer strip makes, as functions rather than as render code.
 *
 * All of this used to live inside `SpawnFlow`, tangled up with the dialog that collected it. Pulled
 * out because the composer needs the same answers from two places -- the strip, which renders them,
 * and Send, which acts on them -- and a second derivation is a second chance for the button and the
 * sentence beside it to disagree. `SpawnFlow` had exactly that defect twice (see the notes it carried
 * on `availability`).
 */

/**
 * The vendors the composer offers.
 *
 * `gemini` is in the `Vendor` enum and is deliberately **not** here: `SpawnFlow` never offered it, no
 * adapter launches it, and the strip is not the place to discover that. Widening this is a product
 * change with a driver behind it, not a list edit.
 */
export const DRAFT_VENDORS: readonly Vendor[] = PROVIDER_IDS.filter((vendor) => PROVIDERS[vendor].newChat);

/**
 * Why Send is dead, in the order the reasons override each other.
 *
 * Ordered by *what the reader has to do next*, which is why `unavailable` outranks the unset
 * controls: a machine that cannot run the chosen provider is not fixed by choosing a folder, and
 * telling somebody to pick a folder when the spawn would be refused anyway is a wasted step. After
 * that it is the strip left to right, then the message -- so the sentence walks the reader along the
 * row rather than jumping about it.
 *
 * `undefined` means Send is live. There is deliberately no "ready" member: a note that says nothing
 * is the absence of a note (D7 -- an empty draft is not an error state).
 */
export type DraftBlocker = "unavailable" | "folder" | "provider" | "model" | "text";

export function draftBlocker(
  draft: DraftChat | undefined,
  options: {
    /**
     * The **resolved** selections, never the stored ones. A draft is durable and everything it names
     * can go away underneath it - a project unregistered, a worktree merged, a model that belonged to
     * the other vendor - so reading `draft.path`/`draft.model` here is what let Send stay live over a
     * strip that was showing a placeholder. `undefined` is the honest answer for all of them: not
     * chosen, so say which control to touch.
     */
    folder: SpawnPathOption | undefined;
    model: string | undefined;
    vendorAvailable: boolean;
    text: string;
  },
): DraftBlocker | undefined {
  if (draft?.vendor !== undefined && !options.vendorAvailable) return "unavailable";
  if (options.folder === undefined) return "folder";
  if (draft?.vendor === undefined) return "provider";
  if (options.model === undefined) return "model";
  if (options.text.trim() === "") return "text";
  return undefined;
}

/**
 * Every folder a session could be started in on one machine.
 *
 * Two sources, because either can exist without the other. `hostPaths` is what the active project
 * offers on this machine and is the only one carrying org checkouts -- including a checkout whose
 * `daemonProjectId` is still `null`, which is a path registered on the relay that this machine has
 * never been told about. `machineProjects` is every folder the *machine* has registered, which is the
 * set §3.6 names and the one a folder added through the strip lands in even when it belongs to no
 * project the switcher is currently showing.
 *
 * `hostPaths` wins a collision, and that ordering is load-bearing rather than arbitrary: its entry
 * carries the checkout, and dropping that would make the spawn register a second one.
 */
export function folderOptions(
  hostPaths: readonly SpawnPathOption[],
  machineProjects: readonly ProjectInfo[],
): SpawnPathOption[] {
  const options: SpawnPathOption[] = [];
  const seen = new Set<string>();
  for (const option of hostPaths) {
    const key = normalizePath(option.path);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push(option);
  }
  for (const project of machineProjects) {
    const key = normalizePath(project.path);
    if (seen.has(key)) continue;
    seen.add(key);
    options.push({ path: project.path, project });
  }
  return options;
}

/** The option the draft's remembered path names, or `undefined` when nothing holds it any more. */
export function selectedFolder(
  options: readonly SpawnPathOption[],
  path: string | undefined,
): SpawnPathOption | undefined {
  if (path === undefined) return undefined;
  const target = normalizePath(path);
  return options.find((option) => normalizePath(option.path) === target);
}

/**
 * Whether the chosen folder can hold a worktree, which is what decides if the fourth control exists
 * at all (D9).
 *
 * Asked of the **daemon project**, because `vcs.capabilities` comes from that record: an org checkout
 * this machine has never registered has nothing to ask, so its spawn runs in the directory itself.
 */
export function folderHasIsolation(option: SpawnPathOption | undefined): boolean {
  return option?.project !== undefined && option.project.vcs.capabilities.isolation !== "none";
}

/**
 * `SpawnFlow.buildTarget`, moved verbatim in behaviour.
 *
 * The `runIn` encoding is the dialog's (`"worktree.new"` / `"worktree.existing:<id>"`) and stays that
 * way because it is what `DraftChat.runIn` persists -- a stored draft written by this build has to
 * keep meaning the same thing to the next one.
 */
export function draftTarget(
  projectId: string,
  project: ProjectInfo | undefined,
  runIn: string | undefined,
): SpawnTargetMsg {
  if (runIn === "project" || project === undefined || project.vcs.capabilities.isolation === "none") {
    return { kind: "project", projectId };
  }
  if (runIn === undefined || runIn === "worktree.new") {
    return project.defaultRef
      ? { kind: "worktree.new", projectId, base: project.defaultRef }
      : { kind: "worktree.new", projectId };
  }
  const [, worktreeId = ""] = runIn.split(":");
  return { kind: "worktree.existing", worktreeId };
}

/**
 * The `runIn` value that names a worktree.
 *
 * Structural in its parameter rather than taking a whole `WorktreeInfo`, because two callers ask it
 * of something narrower: the attach placement only needs an id and a path, and a test of it should
 * not have to mint a status block and a timestamp to say which worktree it means.
 */
export function worktreeRunIn(worktree: { worktreeId: string }): string {
  return `worktree.existing:${worktree.worktreeId}`;
}

/**
 * The `runIn` a draft *effectively* has, given the worktrees that exist now.
 *
 * A draft is durable, and a worktree is not: `worktree.existing:w-9` outlives the worktree it names,
 * whether it was merged, discarded or belongs to a project the reader has since re-pointed the draft
 * away from. Left unresolved, that value was one more way for the strip and Send to disagree -- Radix
 * matched no item and drew the placeholder, while `draftTarget` happily sent the dead id and the
 * daemon refused it after the click.
 *
 * So both read this instead, and both land on `"worktree.new"`, which is the one answer that is always
 * available for a folder that can isolate at all.
 */
export function resolveRunIn(runIn: string | undefined, worktrees: readonly WorktreeInfo[]): string {
  if (runIn === undefined || runIn === "worktree.new") return "worktree.new";
  return worktrees.some((worktree) => worktreeRunIn(worktree) === runIn) ? runIn : "worktree.new";
}

/**
 * The model a draft *effectively* has, given what the machine offers for the chosen vendor.
 *
 * The same problem as {@link resolveRunIn} and a sharper consequence: switching provider leaves the
 * previous vendor's model id in the draft, and `"claude-opus-4-6"` is not a thing codex can be asked
 * for. The strip showed its placeholder while Send stayed live and passed the id through to the wrong
 * vendor, to be refused by a process rather than by the control that chose it.
 *
 * # An unmade choice is `default`, not nothing
 *
 * It used to answer `undefined` for a draft nobody had touched, so the picker drew a placeholder and
 * Send reported `model` as the blocker — a new chat could not be sent until somebody opened a menu
 * and picked the entry that means *"do what you would have done anyway"*. That is the reported
 * defect, and `default` is the answer to it rather than a guess: it is a real advertised id on every
 * vendor (claude's `initialize` lists it; the built-in floor leads with it), it is the id a spawn
 * omitting `model` was always equivalent to, and {@link modelArgs} still drops it from the wire.
 *
 * **The fallback is `default` and never some other concrete model**, which is the line this must not
 * cross. Substituting an id the reader did not pick would send a spawn nobody asked for; substituting
 * the sentinel changes nothing about what is sent. A machine that has configured a default of its own
 * applies it on the machine (`MachineModelDefault`), where it belongs and where every spawn sees it.
 *
 * # And `undefined` still exists, for the one case it is true of
 *
 * A list with no `default` in it is a provider nobody has chosen — `models` is empty until one is —
 * and selecting an id no list carries would put Radix back to drawing a placeholder over a value Send
 * would pass on, which is the disagreement this function exists to end. So the fallback is offered
 * only when the list actually offers it.
 */
export function resolveModel(model: string | undefined, models: readonly { id: string }[]): string | undefined {
  // A row's 1M variant is that row at 1M, so a draft that stored `sonnet[1m]` keeps it.
  if (model !== undefined && models.some((option) => option.id === model || (option as { longContextId?: string }).longContextId === model)) return model;
  return models.some((option) => option.id === DEFAULT_MODEL_ID) ? DEFAULT_MODEL_ID : undefined;
}

/**
 * `SpawnArgs.model`, or nothing at all.
 *
 * `"default"` is dropped rather than sent, and that is the difference between this and a naive
 * pass-through. It is claude's own id for its default entry (design §5.1) but it is not a model name
 * every adapter will accept, and the spawn every surface sent before this control existed carried no
 * `model` key -- so omitting it keeps the default path byte-identical instead of making "Default"
 * mean "pass the literal string `default` to the vendor".
 */
export function modelArgs(model: string | undefined): Record<string, string> {
  return model === undefined || model === DEFAULT_MODEL_ID ? {} : { model };
}

/**
 * `SpawnArgs.permissionMode`, or nothing at all.
 *
 * `ask` is dropped for {@link modelArgs}' reason and one of its own. The reason it shares: a spawn
 * that carries no mode is exactly the spawn every surface sent before this control existed, so the
 * default path stays byte-identical instead of newly asserting a value. Its own reason is that
 * `ask` is what *absence* already means on the wire (`DEFAULT_PERMISSION_MODE`), so sending it
 * would be a second spelling of one state — and the daemon's `permission_mode_grants_all` is
 * deliberately written so that neither spelling can grant anything.
 */
export function permissionModeArgs(mode: PermissionMode | undefined): Record<string, string> {
  return mode === undefined || mode === "ask" ? {} : { permissionMode: mode };
}

/** The three writes a send may need, so a test supplies three functions instead of a store. */
export interface DraftSpawnController {
  addDaemonProject(machineId: string, path: string): Promise<{ projectId: string; path: string }>;
  createCheckout(
    projectId: string,
    body: { machineId: string; path: string; daemonProjectId?: string },
  ): Promise<{ checkoutId: string }>;
  spawnTo(
    target: SpawnTargetMsg,
    vendor: Vendor,
    args: Record<string, unknown>,
    machineId?: string,
    firstMessage?: FirstMessage,
    firstIntent?: FirstIntent,
    draftLocation?: DraftLocationReceipt,
  ): void;
}

/**
 * Start the session a draft describes, and hand the controller the message to deliver into it.
 *
 * `SpawnFlow.spawn()`'s sequence, unchanged: a path the daemon already holds spawns with nothing
 * awaited before it, and the other two register what is missing first -- a checkout whose machine
 * never registered the directory needs a daemon project, and a path nothing knows about needs that
 * plus the org checkout record.
 *
 * **Nothing here clears the draft, and that is the whole design.** A throw from either write leaves
 * the draft and its text exactly as they were (D6), so the person's message survives a spawn that
 * failed halfway. The draft is retired by the controller when the `created` that answers *this*
 * spawn arrives -- see `pendingFirstMessages` in `controller.ts` -- which is the only moment at which
 * the text has actually been delivered somewhere.
 */
export async function sendDraft(params: {
  machineId: string;
  draft: DraftChat;
  folder: SpawnPathOption;
  /** Resolved by the caller against what exists now. See {@link resolveModel}, {@link resolveRunIn}. */
  model: string;
  runIn: string;
  orgProject: OrgProjectNode | undefined;
  effort?: string | undefined;
  draftLocation?: DraftLocationReceipt;
  /** The first message, or nothing when the line was a CADRE command (`firstIntent` carries it). */
  text: string | undefined;
  /** A `/goal` or `/loop` typed in the draft, run once the session exists. See `controller.ts`. */
  firstIntent?: FirstIntent;
  controller: DraftSpawnController;
}): Promise<void> {
  const { machineId, draft, folder, model, runIn, orgProject, text, firstIntent, effort, controller } = params;
  if (draft.vendor === undefined) return;
  /**
   * **The folder's own checkout outranks the active project**, which is the reverse of the order
   * `SpawnFlow` used, and the reversal is the point.
   *
   * The dialog could take them in either order because it was keyed on `entry.key`: a change of
   * selected project gave a *fresh* dialog, so its `orgProject` and its path list always came from
   * the same entry. A draft has no such key - it is durable, per machine, and the switcher can move
   * under it - so with the old precedence, composing in project A and switching to B before pressing
   * Send sent `checkoutId` from A beside `orgProjectId` from B: a spawn attributed to a project that
   * does not hold the checkout it names. Taking the checkout's own project makes the pair internally
   * consistent whatever the switcher is showing.
   *
   * `orgProject` still decides where a folder with *no* checkout is filed, because a path nothing has
   * registered has no project of its own to name.
   */
  const orgProjectId = folder.checkout?.projectId ?? orgProject?.projectId;
  // `?? undefined`: a checkout's `daemonProjectId` is nullable on the wire, and `null` here would
  // read as "already registered" and skip the write that registers it.
  let projectId = folder.project?.projectId ?? folder.checkout?.daemonProjectId ?? undefined;
  let checkoutId = folder.checkout?.checkoutId;

  if (projectId === undefined) {
    projectId = (await controller.addDaemonProject(machineId, folder.path)).projectId;
  }
  if (orgProject && checkoutId === undefined) {
    checkoutId = (
      await controller.createCheckout(orgProject.projectId, {
        machineId,
        path: folder.path,
        daemonProjectId: projectId,
      })
    ).checkoutId;
  }

  const args = {
    ...(checkoutId !== undefined && orgProjectId !== undefined ? { checkoutId, orgProjectId } : {}),
    ...modelArgs(model),
    ...permissionModeArgs(draft.permissionMode),
  };
  const target = draftTarget(projectId, folder.project, runIn);
  // Five arguments or six, never a trailing `undefined`: a command and a message are different
  // spawns, and the call should read that way at the seam a test asserts on.
  //
  // The message goes as a `FirstMessage` and **with no origin**, which is right rather than merely
  // convenient: this is the human draft composer, so there is no plugin to name. A plugin that ever
  // starts a chat supplies one through the same field — see `FirstMessage` in `store/controller.ts`
  // (#1110). `text` is `""` on the command arm, which is already excluded by the branch.
  const firstMessage = firstIntent === undefined ? { text: text ?? "", ...(effort === undefined ? {} : { effort }) } : undefined;
  if (params.draftLocation !== undefined) {
    controller.spawnTo(target, draft.vendor, args, machineId, firstMessage, firstIntent, params.draftLocation);
  } else if (firstIntent === undefined) {
    controller.spawnTo(target, draft.vendor, args, machineId, firstMessage);
  } else controller.spawnTo(target, draft.vendor, args, machineId, undefined, firstIntent);
}

/**
 * One machine's folders, as the folder control groups them.
 *
 * The control folds the machine choice into the folder choice (the `+` used to ask for a machine
 * first, then a folder on it), so the machine is a *heading* in one menu rather than a control of
 * its own.
 *
 * **The heading survived the menu going single-machine.** It once separated several machines; now
 * there is only ever the draft's own, and it is still the row carrying that machine's name, its
 * offline marker and the access icon -- and on a shared machine none of those three are things the
 * reader already knows. A group of one is a heading with a list under it, which is what it was.
 */
export interface MachineFolderGroup {
  machineId: string;
  /** The machine's own name, never translated. Falls back to its id when nothing has named it. */
  name: string;
  online: boolean;
  folders: SpawnPathOption[];
}

/**
 * The separator inside a folder option's `Select` value.
 *
 * The control's value has to carry *both* halves of the choice - which machine, which folder - and
 * Radix values are plain strings. U+241F is the printable glyph for "unit separator": it is not a
 * path character on any platform CADRE runs on and it is not in a relay-minted machine id, so the
 * split below can never land inside either half. It also carries no `:`, so it cannot collide with
 * `DraftControls`' `ADD_FOLDER_VALUE` sentinel.
 */
const FOLDER_VALUE_SEP = "␟";

export function encodeFolderValue(machineId: string, path: string): string {
  return `${machineId}${FOLDER_VALUE_SEP}${path}`;
}

/**
 * Read a folder value back, or `undefined` for anything that is not one.
 *
 * Defensive rather than asserting: the sentinel entry and any future one flow through the same
 * `onValueChange`, and a control that threw on an unrecognised value would take the pane with it.
 */
export function decodeFolderValue(value: string): { machineId: string; path: string } | undefined {
  const at = value.indexOf(FOLDER_VALUE_SEP);
  if (at <= 0) return undefined;
  const path = value.slice(at + FOLDER_VALUE_SEP.length);
  return path === "" ? undefined : { machineId: value.slice(0, at), path };
}
