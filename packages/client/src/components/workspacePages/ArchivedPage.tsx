import { useMemo } from "react";
import { ArchiveRestore, Folder, Inbox } from "lucide-react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { useChatListModel } from "../use-chat-list.js";
import { useMachineRoster } from "../use-sidebar-tree.js";
import { lastActivityAt, relativeTime, sessionTitle } from "../session-list.js";
import { folderName } from "../machine-overview.js";
import { setDoneReason, useIsSessionObserver } from "../session-done.js";
import { useClock } from "../../hooks/useClock.js";
import { PAGE_TITLE } from "../ui/typography.js";
import { buttonVariants } from "../ui/button.js";

/**
 * **Where archived conversations went.**
 *
 * Archiving takes a row out of the chat list rather than sinking it to the bottom, which is the
 * whole of what the gesture is for -- a list a reader can finish. That only works if the filed
 * conversation is still *somewhere*, and this is the somewhere: everything the selected machine has
 * archived, newest first, each with the one action that undoes it.
 *
 * # Scoped to the machine, and reading it live
 *
 * The route carries no machine id. The page shows whatever the switcher is pointed at and follows it
 * when that changes, because the alternative -- capturing the id at open time -- lets the page
 * outlive the switcher's answer and show one box's archive under another box's name. It is the same
 * reason the chat list reads the roster rather than being handed a snapshot of it.
 *
 * # Grouped by nothing
 *
 * Deliberately a flat list, where the chat list groups by project. A reader opens the chat list to
 * *navigate* and opens this to *find one thing* -- and an archive is the place where the project a
 * conversation belonged to is the fact you are least likely to remember about it. The project is on
 * every row instead, beside the folder, so it is available without being the structure.
 */
export function ArchivedPage() {
  const t = useT();
  const model = useChatListModel();
  const { machine } = useMachineRoster();
  const transcripts = useSessionState((s) => s.transcripts);
  const liveEventAt = useSessionState((s) => s.liveEventAt);

  /**
   * This machine's archived conversations, newest first.
   *
   * Read from `buckets` rather than from `state.sessions`, so the project each row names is the one
   * the sidebar would have drawn it under -- the model's own assignment, not a second guess at it.
   */
  const rows = useMemo(() => {
    if (machine === undefined) return [];
    const found: { session: SessionSummary; project: string }[] = [];
    for (const bucket of model.buckets) {
      if (bucket.machineId !== machine.machineId) continue;
      const project = model.entries.find((entry) => entry.key === bucket.entryKey)?.name ?? "";
      for (const session of bucket.sessions) {
        if (session.done === true) found.push({ session, project });
      }
    }
    return found.sort((a, b) =>
      Date.parse(lastActivityAt(b.session, transcripts, liveEventAt))
      - Date.parse(lastActivityAt(a.session, transcripts, liveEventAt)));
  }, [model, machine, transcripts, liveEventAt]);

  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-4 overflow-y-auto p-6">
      <header className="flex min-w-0 items-baseline gap-2">
        <h1 className={PAGE_TITLE}>{t("workspace.nav.archived")}</h1>
        {machine ? (
          <span className="min-w-0 truncate text-sm text-muted-foreground">{machine.name}</span>
        ) : null}
      </header>
      {rows.length === 0 ? (
        /* An empty archive is a *good* state, so it reads as one rather than as a failure: nothing
           has been filed, which is exactly what a reader who has never archived anything expects. */
        <p className="flex items-center gap-2 rounded-md border border-border px-4 py-6 text-sm text-muted-foreground">
          <Inbox className="h-4 w-4 shrink-0" aria-hidden />
          {t("workspace.archivedPage.empty")}
        </p>
      ) : (
        <ul className="flex flex-col gap-1">
          {rows.map(({ session, project }) => (
            <ArchivedRow key={session.sessionId} session={session} project={project} />
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * One archived conversation: what it was about, where it ran, and the way back.
 *
 * The row does **not** open the session. Unarchiving is the only action, deliberately: a filed
 * conversation that could be opened from here would leave the reader looking at a session the
 * sidebar does not list, with no way to tell that from a bug. Restoring it puts it back in the list
 * and the list is where you open it -- one gesture, one outcome.
 */
function ArchivedRow({ session, project }: { session: SessionSummary; project: string }) {
  const t = useT();
  const controller = useController();
  const transcripts = useSessionState((s) => s.transcripts);
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const title = sessionTitle(session, transcripts);
  /*
    The same wall clock the chat list runs. Without it these times were computed once and stayed
    there: a row that said "59s ago" when the page opened went on saying it until some unrelated
    store value happened to change. Raised by an independent review.
  */
  const now = useClock();
  const when = relativeTime(lastActivityAt(session, transcripts, liveEventAt), now);
  /*
    **The same refusal the row's menu predicts**, from the same function.

    `setDoneReason` is what the sidebar's Archive consults, and this page offering the opposite verb
    without it was the two surfaces disagreeing about whether the daemon will act: an observer got an
    enabled Unarchive that bounced, with nothing on screen saying why. Clearing `done` is allowed
    whatever the conversation is doing -- it is the recovery path when a filed one wakes up -- so on
    this page the liveness arm never fires and the role arm is the whole of it. Raised by an
    independent review.
  */
  const isObserver = useIsSessionObserver(session.sessionId);
  const reason = setDoneReason(session.state, isObserver, true);

  return (
    <li className="flex min-w-0 items-center gap-3 rounded-md border border-border px-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="min-w-0 truncate text-sm">{title}</span>
        <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
          <Folder className="h-3 w-3 shrink-0" aria-hidden />
          {/* The folder's own name, with the whole path one hover away -- the rule the session card
              and the project card both follow, because a column of full paths says the same thing
              on every row and buries what differs. */}
          <span className="min-w-0 truncate" title={session.cwd}>{folderName(session.cwd)}</span>
          {project ? <span className="min-w-0 truncate" title={project}>{t("session.chatList.inProject", { name: project })}</span> : null}
        </span>
      </div>
      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{when}</span>
      {/* `aria-disabled`, never `disabled`: a refused control has a reason, and a disabled button
          leaves the focus order -- which puts that reason out of reach of the reader who cannot see
          the greyed ink. The same rule the row's own Archive follows. */}
      <button
        type="button"
        aria-label={t("session.chatList.unarchiveSessionAria", { title })}
        title={reason}
        {...(reason === undefined ? {} : { "aria-disabled": true, "aria-describedby": `${session.sessionId}-why` })}
        className={cn(
          // The compact action's shape and ring, kept on a plain <button> for the aria-disabled rule.
          buttonVariants({ variant: "ghost", size: "xs" }),
          "shrink-0",
          reason === undefined ? "" : "cursor-default opacity-50 hover:bg-transparent",
        )}
        onClick={() => {
          if (reason !== undefined) return;
          controller.setSessionDone(session.sessionId, false);
        }}
      >
        <ArchiveRestore className="h-3.5 w-3.5" aria-hidden />
        {t("session.chatList.unarchive")}
        {reason === undefined ? null : <span id={`${session.sessionId}-why`} className="sr-only">{reason}</span>}
      </button>
    </li>
  );
}
