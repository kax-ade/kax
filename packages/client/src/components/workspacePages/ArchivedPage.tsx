import { useCallback, useMemo } from "react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { useChatListModel } from "../use-chat-list.js";
import { useMachineRoster } from "../use-sidebar-tree.js";
import { lastActivityAt, relativeTime, sessionTitle } from "../session-list.js";
import { SessionRow } from "../ChatList.js";
import { pendingFor } from "../transcript/mentions.js";
import { useClock } from "../../hooks/useClock.js";
import { PAGE_TITLE } from "../ui/typography.js";
import { closeWorkspacePage } from "./route.js";
import { reportWorkbenchProblem } from "../../workbench/problems.js";

/** Putting a conversation in the editor area is a workbench call, injected so a jsdom test of this page loads no VS Code. */
export interface ArchivedSessionOpener {
  openSession(sessionId: string): Promise<void>;
}

const workbenchOpener: ArchivedSessionOpener = {
  async openSession(sessionId) {
    const { openSessionEditor } = await import("../../workbench/panes.js");
    await openSessionEditor(sessionId);
  },
};

/**
 * **Where archived conversations went.**
 *
 * Archiving takes a row out of the chat list rather than sinking it to the bottom, which is the
 * whole of what the gesture is for -- a list a reader can finish. That only works if the filed
 * conversation is still *somewhere*, and this is the somewhere: everything the selected machine has
 * archived, newest first.
 *
 * # The chat list's own row
 *
 * Each conversation is drawn by `SessionRow`, the component the chat list draws, so an archived one
 * looks and behaves exactly like the row it was before it was filed: one line, the click opens it,
 * and the row's hover actions and `...` menu are where Unarchive is (the Archive verb, flipped). A
 * page of bordered cards with a second layout and a second set of controls was the first version of
 * this page, and it read as a different product.
 *
 * # Opening a filed conversation, and writing in it
 *
 * Opening one from here puts it in the editor area like any other. The chat list does not show it
 * while it is open -- it is still archived -- and that is what the page's hint is for: **sending a
 * message in it brings it back**. That is the daemon's rule rather than this page's
 * (`State::unfile_on_write`, run by `session.input` once the send is accepted), so it holds whichever
 * surface the message came from, and a refused send leaves the archive as it was.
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
 * conversation belonged to is the fact you are least likely to remember about it. The row's hover
 * card names the machine and the folder, as it does in the chat list.
 */
export function ArchivedPage({ opener = workbenchOpener, showTitle = true }: {
  opener?: ArchivedSessionOpener;
  showTitle?: boolean;
} = {}) {
  const t = useT();
  const controller = useController();
  const model = useChatListModel();
  const { machine } = useMachineRoster();
  const transcripts = useSessionState((s) => s.transcripts);
  const liveEventAt = useSessionState((s) => s.liveEventAt);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const mentions = useSessionState((s) => s.mentions);
  const viewerUserId = useSessionState((s) => s.userId);
  const now = useClock();

  /**
   * This machine's archived conversations, newest first.
   *
   * Read from `buckets` rather than from `state.sessions`, so a row is here exactly when the
   * sidebar's model holds it -- the same automated-session filter, the same machine scoping.
   */
  const rows = useMemo(() => {
    if (machine === undefined) return [];
    const found: SessionSummary[] = [];
    for (const bucket of model.buckets) {
      if (bucket.machineId !== machine.machineId) continue;
      for (const session of bucket.sessions) {
        if (session.done === true) found.push(session);
      }
    }
    return found.sort((a, b) =>
      Date.parse(lastActivityAt(b, transcripts, liveEventAt))
      - Date.parse(lastActivityAt(a, transcripts, liveEventAt)));
  }, [model, machine, transcripts, liveEventAt]);

  /*
    The chat list's open, said the same three ways (`workbench/views.tsx`'s `ChatsView`): the page
    goes, the session is selected, and its tab is put up -- the last explicitly, because pressing the
    row of the conversation that is already active changes no selection for `AppShell` to follow.

    Stable, because `SessionRow` is `memo`ised and this is one of its props.
  */
  const openSession = useCallback((sessionId: string) => {
    closeWorkspacePage();
    controller.openSession(sessionId);
    void opener.openSession(sessionId).catch((error: unknown) => {
      reportWorkbenchProblem(t("workspace.archivedPage.openFailed"), error);
    });
  }, [controller, opener, t]);

  return (
    <div className="mx-auto flex h-full w-full max-w-3xl flex-col gap-3 overflow-y-auto p-6">
      <header className="flex min-w-0 flex-col gap-1">
        <div className="flex min-w-0 items-baseline gap-2">
          {showTitle ? <h1 className={PAGE_TITLE}>{t("workspace.nav.archived")}</h1> : null}
          {machine ? (
            <span className="min-w-0 truncate text-sm text-muted-foreground">{machine.name}</span>
          ) : null}
        </div>
        {rows.length === 0 ? null : (
          <p className="text-xs text-muted-foreground">{t("workspace.archivedPage.hint")}</p>
        )}
      </header>
      {rows.length === 0 ? (
        /* An empty archive is a *good* state, so it reads as one rather than as a failure: nothing
           has been filed, which is exactly what a reader who has never archived anything expects. */
        <p className="text-sm text-muted-foreground">{t("workspace.archivedPage.empty")}</p>
      ) : (
        <ul aria-label={t("workspace.archivedPage.listAria")}>
          {rows.map((session) => (
            <SessionRow
              key={session.sessionId}
              session={session}
              title={sessionTitle(session, transcripts)}
              when={relativeTime(lastActivityAt(session, transcripts, liveEventAt), now)}
              active={session.sessionId === activeSessionId}
              mentions={pendingFor(mentions.get(session.sessionId), viewerUserId)}
              onOpenSession={openSession}
            />
          ))}
        </ul>
      )}
    </div>
  );
}
