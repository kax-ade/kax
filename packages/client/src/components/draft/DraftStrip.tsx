import { FolderOpen } from "lucide-react";
import { useShallow } from "zustand/react/shallow";
import type { Vendor } from "@cadre/protocol";
import { useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select.js";
import { useAvailableModels } from "../useAvailableModels.js";
import { vendorAvailability } from "../SpawnModeChoice.js";
import type { SpawnPathOption } from "../session-list.js";
import type { DraftChat } from "../../store/drafts.js";
import { DRAFT_VENDORS, folderHasIsolation, selectedFolder, worktreeRunIn } from "./draftSpawn.js";

/**
 * The sentinel value of the `Add folder…` entry.
 *
 * A value rather than a separate control, because the choice a reader is making is "which folder" and
 * "one that is not listed yet" is one of the answers. `:` keeps it out of the space of absolute paths
 * on every platform CADRE runs on, so it can never collide with a real option.
 */
export const ADD_FOLDER_VALUE = "draft:add-folder";

/**
 * The controls a chat needs before it can exist, docked above the composer input.
 *
 * **Layout B** (design 2026-08-21 §2 D4): a strip *above* the field rather than inline with it or in
 * the pane header. Above, because these are properties of the message about to be sent and a header
 * would read as properties of the pane; and not inline, because four controls plus a growing textarea
 * on one row is a row that reflows while somebody types into it.
 *
 * **Everything unset is neutral** (D7). No warning colour, no red ring, no asterisk: a chat nobody
 * has configured yet is a new chat, not an error, and the one thing that reports incompleteness is
 * the disabled Send and the single line of text beside it -- exactly as `composerReason` does for a
 * session that cannot be typed into.
 *
 * **There is no interface (chat/terminal) control** (D10). `TERMINAL_CAPABLE_VENDORS` is empty under
 * the Preview pty gate, so the choice `SpawnFlow` offered has one selectable value; it returns with
 * the gate rather than living here as a radio pair that cannot move.
 */
export function DraftStrip({
  machineId,
  draft,
  folders,
  onPatch,
  onAddFolder,
}: {
  machineId: string;
  draft: DraftChat;
  /** Every folder a session could start in on this machine. See `folderOptions`. */
  folders: readonly SpawnPathOption[];
  onPatch: (patch: Partial<DraftChat>) => void;
  /** Opens the route that registers a folder. See `DraftPanel` for where that goes and why. */
  onAddFolder: () => void;
}) {
  const t = useT();
  const machine = useSessionState(useShallow((s) => s.machines.get(machineId)));
  const models = useAvailableModels(machineId, draft.vendor);
  /*
    `selectedFolder`, not an `===` on `draft.path`, and the same resolution `DraftPanel` uses for the
    same reason: a persisted path can be spelt `C:\Repo\` where the daemon now reports `C:/Repo`. With
    two resolutions the trigger showed "Folder" -- unset -- over a draft Send was perfectly happy to
    spawn, which is the strip and the button disagreeing about what is chosen.
  */
  const selected = selectedFolder(folders, draft.path);
  const project = selected?.project;
  const worktrees = useSessionState(useShallow((s) => s.worktrees.get(project?.projectId ?? "") ?? []));
  const showWorktree = folderHasIsolation(selected);

  return (
    <div
      // `flex-wrap`: a narrow pane puts the worktree control on a second line rather than squeezing
      // four triggers until the paths in them are unreadable.
      className="flex flex-wrap items-center gap-1 px-2 pt-2"
      role="group"
      aria-label={t("spawn.draft.stripAria")}
    >
      <Select
        // The *resolved* option's path, so the trigger reads back the option it selected rather than
        // the string that was stored. See `selected` above.
        value={selected?.path ?? ""}
        onValueChange={(next) => {
          if (next === ADD_FOLDER_VALUE) onAddFolder();
          // The worktree choice belongs to the *folder*: a `worktree.existing:<id>` remembered for
          // one repository names a worktree the next one has never heard of, and the spawn would be
          // refused by the daemon with a message about an id nobody typed.
          else onPatch({ path: next, runIn: undefined });
        }}
      >
        <SelectTrigger aria-label={t("spawn.draft.folderAria")} className={TRIGGER}>
          <FolderOpen className="mr-1 h-3 w-3 shrink-0 opacity-70" aria-hidden />
          <SelectValue placeholder={t("spawn.draft.folderPlaceholder")} />
        </SelectTrigger>
        <SelectContent side="top">
          {folders.map((option) => (
            <SelectItem key={option.path} value={option.path}>
              {option.path}
            </SelectItem>
          ))}
          <SelectItem value={ADD_FOLDER_VALUE}>{t("spawn.draft.addFolder")}</SelectItem>
        </SelectContent>
      </Select>

      <Select value={draft.vendor ?? ""} onValueChange={(next) => onPatch({ vendor: next as Vendor })}>
        <SelectTrigger aria-label={t("spawn.draft.providerAria")} className={TRIGGER}>
          <SelectValue placeholder={t("spawn.draft.providerPlaceholder")} />
        </SelectTrigger>
        <SelectContent side="top">
          {/*
            Both vendors, always, with the one this machine cannot run **disabled rather than
            absent** - `SpawnFlow` made the argument and it is unchanged: a control that is simply
            missing for a reason nobody states is indistinguishable from one that is broken, and
            `capabilities` is legitimately empty on a healthy machine until `daemon.info.result`
            lands. The ids are the wire enum and are proper nouns, so they are not translated.
          */}
          {DRAFT_VENDORS.map((vendor) => (
            <SelectItem key={vendor} value={vendor} disabled={!vendorAvailability(machine, vendor).available}>
              {vendor}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      <Select
        value={draft.model ?? ""}
        onValueChange={(next) => onPatch({ model: next })}
        // Not "no models exist": a provider that has not been chosen has nothing to list, and a
        // dead trigger says that better than an empty menu the reader has to open to find out.
        disabled={models.length === 0}
      >
        <SelectTrigger aria-label={t("spawn.draft.modelAria")} className={TRIGGER}>
          <SelectValue placeholder={t("spawn.draft.modelPlaceholder")} />
        </SelectTrigger>
        <SelectContent side="top">
          {models.map((model) => (
            <SelectItem key={model.id} value={model.id}>
              {model.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>

      {/*
        The fourth control, and only for a folder whose VCS reports isolation (D9). Absent for a
        plain directory rather than disabled, because "run in a worktree" is not a thing that folder
        can ever do - and a strip that grows a dead control for every non-git folder is the widening
        this decision exists to avoid.
      */}
      {showWorktree && project ? (
        <Select value={draft.runIn ?? "worktree.new"} onValueChange={(next) => onPatch({ runIn: next })}>
          <SelectTrigger aria-label={t("spawn.draft.worktreeAria")} className={TRIGGER}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent side="top">
            <SelectItem value="worktree.new">
              {t("spawn.draft.newWorktree", {
                refKind: project.vcs.refKind,
                base: project.defaultRef ?? t("spawn.draft.defaultRef"),
              })}
            </SelectItem>
            {/*
              Two renderings rather than a key with an optional tail, exactly as the dialog had it: a
              worktree that is not primary shows its ref and nothing else, so there is no sentence to
              translate.
            */}
            {worktrees.map((worktree) => (
              <SelectItem key={worktree.worktreeId} value={worktreeRunIn(worktree)}>
                {worktree.isPrimary ? t("spawn.draft.worktreePrimary", { ref: worktree.ref }) : worktree.ref}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
    </div>
  );
}

/**
 * One trigger shape for all four, and deliberately not the field shape.
 *
 * `SelectTrigger`'s own class is `h-9 w-full` -- right for a stacked form, wrong for a toolbar, where
 * four full-width rows is the dialog this replaced. `w-auto` lets each control be as wide as its
 * content and `max-w` stops a deep path pushing the rest off the strip.
 */
const TRIGGER = cn(
  "h-7 w-auto max-w-[16rem] gap-1 px-2 text-xs shadow-none",
  // No border and no fill until it is hovered or open: the strip is chrome above a text field, and
  // four outlined boxes over one is a form. Neutral in every state (D7).
  "bg-transparent hover:bg-accent data-[state=open]:bg-accent",
);
