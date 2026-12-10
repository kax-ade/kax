import { useEffect, useMemo, useState } from "react";
import type { WorktreeInfo } from "@cadre/protocol";
import { AlertTriangle, Archive, GitBranch, MessageSquarePlus, Play, Plus, RefreshCw, SquareArrowOutUpRight, Trash2, Unlink } from "lucide-react";
import { useController, useStoreApi, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { Button } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { HIT_TARGET_24 } from "../ui/hit-target.js";
import type { ProjectEntry } from "../session-list.js";
import { useMachineWritable } from "../MachinePermissionIcon.js";
import { relativeTime } from "../session-list.js";
import { WorktreeCreateDialog } from "./WorktreeCreateDialog.js";
import { WorktreeRemoveDialog } from "./WorktreeRemoveDialog.js";
import { classifyWorktreeFailure } from "./worktreeErrors.js";
import { IdleWorktreesDialog } from "./IdleWorktreesDialog.js";
import { stillIdle } from "./idleWorktrees.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

/**
 * **A project's linked checkouts, and everything that acts on them** (#1138).
 *
 * This is the second section of project settings, which is the home the modal was built for: it is
 * where a project is *about*, reached from the heading that names it, and its rail was written to take
 * more than one page. The alternatives were worse, and the placement is the largest product decision
 * in this change:
 *
 * - **The project card** — the hover popover on a heading — already lists the project's folders, and
 *   that is a *glance*, not a workspace: it closes on blur, so it can hold neither a form nor a
 *   confirmation, and a removal that starts in a popover has to finish in a dialog owned by something
 *   outside it.
 * - **The sidebar rows** would make worktrees primary navigation. On a repository with a dozen of
 *   them — the normal state of a busy repo, and the state this feature exists for — that buries the
 *   conversations the list is for, and every worktree that has never run a chat becomes a permanent
 *   empty row.
 * - **The Explorer** already shows the worktrees that have *sessions* (`workbench/roots.ts`), and it
 *   is a file tree: creating and removing checkouts are not file operations, and the tree cannot show
 *   the ones with no session, which are exactly the ones a reader needs this page to find.
 *
 * The page reads the store's `worktrees` map, which the controller fills for every project that
 * reports isolation, and asks for a fresh listing when it opens — see {@link WorktreesSection}'s
 * effect for why the map alone is not enough.
 *
 * # What is drawn for what
 *
 * - A project whose VCS does not isolate gets a sentence and **no list**. "No worktrees" is a claim
 *   about a repository, and a plain folder has no such thing to say.
 * - A repository with none gets the empty state plus what a worktree is, because that is the moment
 *   the concept has to be explained and the button beside it is the answer.
 * - A worktree whose directory is gone is drawn as missing and offers only removal: nothing can run
 *   there, so "new chat" and "review" would be buttons that lead to a failure.
 */
export function WorktreesSection({ entry }: { entry: ProjectEntry }) {
  const t = useT();
  const controller = useController();
  const project = entry.checkouts[0]?.project;
  /*
    **The write gate, read once for the whole page.** `worktree.create`/`worktree.remove` need the
    machine's owner or a collaborator (#867, and the daemon refuses the rest), and a draft's spawn is
    gated the same way — so a principal that cannot write cannot create, remove, or start a chat here.
    It is asked of the *machine* the project lives on, because that is what the relay answers about and
    what the daemon enforces. `useMachineWritable` is the same predicate the rest of the app gates on.
  */
  const writable = useMachineWritable(project?.machineId ?? "");
  const worktrees = useSessionState((s) => (project ? s.worktrees.get(project.projectId) : undefined));
  const statuses = useSessionState((s) => s.worktreeStatuses);
  const sessions = useSessionState((s) => s.sessions);
  const [creating, setCreating] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [removing, setRemoving] = useState<WorktreeInfo>();
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [error, setError] = useState<string>();

  const projectId = project?.projectId;
  const listable = project !== undefined && project.vcs.capabilities.isolation !== "none";

  /*
    The listing is a **read of the disk**, so it is asked for on open rather than trusted from the map.
    The map is kept fresh by `worktree.lifecycle` and by the watcher's `worktree.status`, and neither
    covers a worktree somebody cut with `git worktree add` in a terminal: git does not tell CADRE, and
    no listing this client has seen since would include it.

    Keyed on the project id, so switching projects in the rail refetches rather than showing the
    previous project's rows under the new project's name.
  */
  useEffect(() => {
    if (projectId !== undefined && listable) controller.listWorktrees(projectId);
  }, [controller, projectId, listable]);

  if (!listable) {
    // The sentence rather than a hidden section: a reader who has heard the word "worktree" and came
    // looking deserves to be told why there is no page, not left wondering whether they missed it.
    return (
      <p className="text-xs text-muted-foreground" data-worktrees-unavailable="">
        {t("project.worktrees.notRepo")}
      </p>
    );
  }

  const rows = worktrees ?? [];
  /*
    **"No worktrees" means no *linked* worktrees, and the main checkout is not one.** The daemon's
    listing always contains the main checkout — it is the row the others are compared against — so a
    repository that has never had a worktree cut from it still lists one row, and an empty state keyed
    on `rows.length` would never appear for exactly the reader it is written for. (Found by the unit
    test that asserts the sentence, which is why it is written as the sentence rather than as "no
    rows".)
  */
  const linked = rows.filter((worktree) => !worktree.isPrimary);
  const idleCount = rows.filter((worktree) => stillIdle(worktree, statuses.get(worktree.worktreeId), sessions)).length;

  return (
    <div className="grid gap-3" data-worktrees-section="">
      <div className="flex items-center justify-between gap-2">
        <span className="text-2xs text-muted-foreground">
          {worktrees === undefined ? t("project.worktrees.loading") : null}
        </span>
        <div className="flex items-center gap-1">
          <Tooltip label={t("project.worktrees.reloadAria")}><button
            type="button"
            aria-label={t("project.worktrees.reloadAria")}
            className={cn(
              "flex h-6 w-6 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground",
              HIT_TARGET_24,
              FOCUS_RING,
            )}
            onClick={() => projectId !== undefined && controller.listWorktrees(projectId)}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden />
          </button></Tooltip>
          {/*
            **Absent, not disabled, for a role that cannot create.** A disabled button whose reason is
            on another part of the screen is the worse answer — and the relay's own answer is what says
            so (`machineAccess`), not a rule computed here. The sentence is rendered once, under the
            list, rather than as a tooltip on a control that cannot be reached.
          */}
          {/* #1385: the batch cleanup, offered only when there is something idle to clean up. */}
          {writable && idleCount > 0 && project !== undefined ? (
            <Button variant="outline" size="xs" data-worktrees-clean-up="" onClick={() => setCleaning(true)}>
              <Archive aria-hidden />
              {t("project.worktrees.cleanUpCta", { count: idleCount })}
            </Button>
          ) : null}
          {writable ? (
            <Button
              variant="outline"
              size="xs"
              aria-label={t("project.worktrees.newAria")}
              data-worktree-create=""
              onClick={() => setCreating(true)}
            >
              <Plus aria-hidden />
              {t("project.worktrees.newCta")}
            </Button>
          ) : null}
        </div>
      </div>

      {/* One line, one purpose: a removal or creation that worked says so and stays said until the
          next action. `role="status"` because it is not an error and must not be announced as one. */}
      {error !== undefined && error !== "" ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {notice ?? ""}
      </p>

      {linked.length === 0 ? (
        <div className="rounded-md border border-border p-3" data-worktrees-empty="">
          <p className="text-xs">{t("project.worktrees.empty")}</p>
          <p className="pt-1 text-xs text-muted-foreground">{t("project.worktrees.emptyHint")}</p>
        </div>
      ) : null}

      {/* Said once, for a principal that may read this page and change nothing on it. Without it an
          observer sees a list with no controls and no explanation, which reads as a bug in the app. */}
      {writable ? null : (
        <p className="text-2xs text-muted-foreground" data-worktrees-readonly="">
          {t("project.worktrees.readOnly")}
        </p>
      )}

      {rows.length > 0 ? (
        <ul className="grid gap-1">
          {rows.map((worktree) => (
            <WorktreeRow
              key={worktree.worktreeId}
              worktree={worktree}
              status={statuses.get(worktree.worktreeId) ?? worktree.status}
              machineId={project?.machineId}
              writable={writable}
              onRemove={() => setRemoving(worktree)}
            />
          ))}
        </ul>
      ) : null}

      {creating && projectId !== undefined ? (
        <WorktreeCreateDialog
          project={entry.name}
          defaultBase={project?.defaultRef}
          refKind={project?.vcs.refKind ?? "branch"}
          busy={busy}
          onSubmit={async (ref, base) => {
            setBusy(true);
            setError(undefined);
            setNotice(undefined);
            try {
              const created = await controller.createWorktree(projectId, ref, base);
              setCreating(false);
              setNotice(t("project.worktrees.created", { ref: created.ref, path: created.path }));
            } catch (err) {
              // The classifier decides **where** the failure goes as well as what it says: a refused
              // name belongs under the field the reader is still looking at (the dialog renders it
              // from the rethrow), and everything else belongs above the list.
              const failure = classifyWorktreeFailure(err, ref);
              if (failure.kind === "other") setError(t("project.worktrees.createFailed", { reason: failure.message }));
              throw err;
            } finally {
              setBusy(false);
            }
          }}
          onClose={() => {
            setCreating(false);
            setError(undefined);
          }}
        />
      ) : null}
      {cleaning && project !== undefined ? (
        <IdleWorktreesDialog machineId={project.machineId} projectId={project.projectId} onClose={() => setCleaning(false)} />
      ) : null}
      {removing !== undefined ? (
        <WorktreeRemoveDialog
          worktree={removing}
          status={statuses.get(removing.worktreeId) ?? removing.status}
          busy={busy}
          onSubmit={async (deleteRef, force) => {
            setBusy(true);
            setError(undefined);
            setNotice(undefined);
            try {
              const gone = await controller.removeWorktree(removing.worktreeId, deleteRef, force);
              setRemoving(undefined);
              setNotice(t("project.worktrees.removed", { ref: gone.ref }));
            } catch (err) {
              setError(t("project.worktrees.removeFailed", { reason: err instanceof Error ? err.message : String(err) }));
              throw err;
            } finally {
              setBusy(false);
            }
          }}
          onClose={() => {
            setRemoving(undefined);
            setError(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * One worktree: where it is, what state it is in, and what may be done with it.
 *
 * **The main checkout is a row too**, deliberately: it is what the others are compared against, and
 * the daemon's own listing includes it. It is drawn without a remove action, and the row says which
 * checkout it is rather than explaining a disabled button in a tooltip.
 */
function WorktreeRow({
  worktree,
  status,
  machineId,
  writable,
  onRemove,
}: {
  worktree: WorktreeInfo;
  status: WorktreeInfo["status"];
  machineId: string | undefined;
  /** Passed down from the section, so one page reads the relay's answer once. See there. */
  writable: boolean;
  onRemove: () => void;
}) {
  const t = useT();
  const store = useStoreApi();
  const controller = useController();
  const sessions = useSessionState((s) => s.sessions);
  const used = useMemo(
    () => [...sessions.values()].some((session) => session.worktreeId === worktree.worktreeId),
    [sessions, worktree.worktreeId],
  );
  const [hint, setHint] = useState<string>();
  const missing = worktree.missing === true;
  const idle = stillIdle(worktree, status, sessions);

  /**
   * Start a chat in *this* worktree — the folder and the isolation choice are one decision.
   *
   * `path` is the checkout, which is what makes the spawn run *there*, and `runIn` is
   * `worktree.existing:<id>`, which is what tells the daemon this path is already a worktree of this
   * project rather than a folder to cut a new one from. Setting the path alone would send
   * `worktree.new` and have the daemon try to create a second checkout of the same branch — which it
   * then refuses, as a confusing failure for a button that read like "open".
   *
   * Seeded **only when the machine has no draft**, which is `useOpenNewChat`'s rule and for its
   * reason: merging into an existing draft would move a half-written message into another folder
   * behind the reader's back. A machine that already has one is focused, and its folder control
   * already shows where it will run.
   */
  function startChat(): void {
    if (machineId === undefined) return;
    const state = store.getState();
    if (state.drafts[machineId] === undefined) {
      state.setDraft(machineId, { path: worktree.path, runIn: worktreeRunIn(worktree) });
    }
    void import("../../workbench/openDraft.js").then(({ openDraftPane }) => openDraftPane(machineId));
  }

  /**
   * The conversation's own view of this checkout's changes.
   *
   * Two steps, and both are the *existing* machinery rather than a second way in: `controller.openReview`
   * is the daemon's validation of the worktree id (the same call the session header makes), and the
   * session's **diff view** is what renders this checkout — `DiffSummary` reads the `worktree.status`
   * file list, and each file it lists opens the Review tab at `worktree:<path>`, which is the target
   * `#1063` defined. So "review changes" lands a reader on the list of what changed, one click from
   * the diffs, rather than on an arbitrary file.
   *
   * It needs a conversation, because a Review tab belongs to one. A worktree with no session says so
   * instead — see the caller.
   */
  async function openChanges(sessionId: string): Promise<void> {
    controller.openReview(worktree.worktreeId);
    const { openSessionEditor } = await import("../../workbench/panes.js");
    await openSessionEditor(sessionId, "diff");
  }

  const session = [...sessions.values()].find((candidate) => candidate.worktreeId === worktree.worktreeId);

  return (
    <li
      className="rounded-md border border-border px-2 py-1.5"
      data-worktree={worktree.worktreeId}
      data-worktree-state={missing ? "missing" : status.state}
      data-worktree-primary={worktree.isPrimary ? "" : undefined}
    >
      <div className="flex items-center gap-2">
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 truncate text-xs font-medium">{worktree.ref}</span>
        {worktree.isPrimary ? (
          <span className="shrink-0 rounded bg-accent px-1 text-2xs text-muted-foreground">{t("project.worktrees.main")}</span>
        ) : null}
        {missing ? (
          <span className="flex shrink-0 items-center gap-1 rounded bg-destructive/10 px-1 text-2xs text-destructive">
            <Unlink className="h-2.5 w-2.5" aria-hidden />
            {t("project.worktrees.missing")}
          </span>
        ) : null}
        {/* #1385: the daemon's verdict that removing it loses nothing and nobody is in it. */}
        {idle ? (
          <Tooltip label={t("project.worktrees.idleHint")} anchorClassName="shrink-0">
            <span
              className="flex shrink-0 items-center gap-1 rounded bg-accent px-1 text-2xs text-muted-foreground"
              data-worktree-idle=""
            >
              <Archive className="h-2.5 w-2.5" aria-hidden />
              {t("project.worktrees.idleBadge")}
            </span>
          </Tooltip>
        ) : null}
        <span className="flex-1" />
        <RowActions
          worktree={worktree}
          missing={missing}
          writable={writable}
          hint={hint}
          onStartChat={() => {
            setHint(undefined);
            startChat();
          }}
          onOpenChanges={() => {
            if (session === undefined) {
              setHint(t("project.worktrees.reviewNeedsChat"));
              return;
            }
            setHint(undefined);
            void openChanges(session.sessionId);
          }}
          onRemove={onRemove}
        />
      </div>
      {/* Truncated from the *front*, the way the project card does it: the leaf is what tells two
          checkouts of one repository apart. */}
      <FilePathTooltip label={worktree.path} anchorClassName="block min-w-0">
        <p dir="rtl" className="truncate text-left font-mono text-2xs text-muted-foreground">
          {worktree.path}
        </p>
      </FilePathTooltip>
      <p className="flex flex-wrap items-center gap-x-2 text-2xs text-muted-foreground">
        <StateLine status={status} missing={missing} />
        {used ? (
          <span className="flex items-center gap-1" data-worktree-in-use="">
            <Play className="h-2.5 w-2.5" aria-hidden />
            {t("project.worktrees.inUse")}
          </span>
        ) : null}
        <span>
          {/* A **relative** stamp, from the sidebar's own formatter: the field is `modifiedAt` of the
              last session here, and "2026-10-01T18:40:00.000Z" is a fact about a timestamp rather
              than an answer to "is anybody using this". `relativeTime` also owns the locale's
              abbreviations and the switch to a date past a week, so this row and the chat rows cannot
              disagree about how a moment is said. */}
          {worktree.lastActivityAt !== undefined
            ? t("project.worktrees.lastActivity", { when: relativeTime(worktree.lastActivityAt) })
            : t("project.worktrees.neverUsed")}
        </span>
      </p>
    </li>
  );
}

/** Clean / dirty / conflicted, in words. The count is the fact; colour is not the only carrier. */
function StateLine({ status, missing }: { status: WorktreeInfo["status"]; missing: boolean }) {
  const t = useT();
  if (missing) return <span>{t("project.worktrees.missingHint")}</span>;
  if (status.state === "conflict") {
    return (
      <span className="flex items-center gap-1 text-destructive">
        <AlertTriangle className="h-2.5 w-2.5" aria-hidden />
        {t("project.worktrees.conflicted")}
      </span>
    );
  }
  if (status.state === "clean") return <span>{t("project.worktrees.clean")}</span>;
  return (
    <span className="text-foreground">
      {status.changedFiles === 1
        ? t("project.worktrees.dirty_one", { count: 1 })
        : t("project.worktrees.dirty_other", { count: status.changedFiles })}
    </span>
  );
}

/**
 * What may be done with one worktree — and each action is offered only where it can work.
 *
 * - **New chat here** pre-fills the draft with this checkout *and* its isolation, so the spawn lands
 *   in this worktree rather than cutting a second one. It is gated by the same role table as the two
 *   write actions, because starting an agent is `session.spawn` — which #867 refuses to an observer.
 * - **Review changes** opens the conversation's view of this checkout, and needs a conversation to
 *   own the tab: a worktree with no chat says so rather than opening an empty panel.
 * - **Remove…** is absent on the main checkout, and absent for a role that cannot write. It is *not*
 *   disabled for a worktree a chat is running in: the daemon refuses that one, and the confirmation
 *   is where the reader is told — a control disabled with no way to find out why is the worse answer
 *   when the reason is about the state of something else on screen (see `WorktreeRemoveDialog`).
 */
function RowActions({
  worktree,
  missing,
  writable,
  hint,
  onStartChat,
  onOpenChanges,
  onRemove,
}: {
  worktree: WorktreeInfo;
  missing: boolean;
  writable: boolean;
  hint: string | undefined;
  onStartChat: () => void;
  onOpenChanges: () => void;
  onRemove: () => void;
}) {
  const t = useT();
  const action = (
    icon: React.ReactNode,
    label: string,
    aria: string,
    onClick: () => void,
    testid: string,
    danger = false,
  ) => (
    <Tooltip label={label}>
      <button
        type="button"
        aria-label={aria}
        data-worktree-action={testid}
        className={cn(
          "flex h-6 items-center gap-1 rounded px-1.5 text-2xs text-muted-foreground hover:bg-accent hover:text-foreground",
          HIT_TARGET_24,
          FOCUS_RING,
          danger && "hover:text-destructive",
        )}
        onClick={onClick}
      >
        {icon}
        <span className="hidden sm:inline">{label}</span>
      </button>
    </Tooltip>
  );

  return (
    <div className="flex shrink-0 items-center gap-0.5">
      {hint !== undefined ? <span className="pr-1 text-2xs text-muted-foreground">{hint}</span> : null}
      {missing || !writable ? null : (
        <>
          {action(
            <MessageSquarePlus className="h-3.5 w-3.5" aria-hidden />,
            t("project.worktrees.openChat"),
            t("project.worktrees.openChatAria", { ref: worktree.ref }),
            onStartChat,
            "chat",
          )}
          {action(
            <SquareArrowOutUpRight className="h-3.5 w-3.5" aria-hidden />,
            t("project.worktrees.review"),
            t("project.worktrees.reviewAria", { ref: worktree.ref }),
            onOpenChanges,
            "review",
          )}
        </>
      )}
      {worktree.isPrimary || !writable
        ? null
        : action(
            <Trash2 className="h-3.5 w-3.5" aria-hidden />,
            t("project.worktrees.remove"),
            missing
              ? t("project.worktrees.missingRemoveAria", { ref: worktree.ref })
              : t("project.worktrees.removeAria", { ref: worktree.ref }),
            onRemove,
            "remove",
            true,
          )}
    </div>
  );
}

/** The `runIn` value that names a worktree, spelled as `draftSpawn.ts` spells it. */
function worktreeRunIn(worktree: { worktreeId: string }): string {
  return `worktree.existing:${worktree.worktreeId}`;
}
