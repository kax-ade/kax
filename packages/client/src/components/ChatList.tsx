import { useEffect, useState } from "react";
import { Pencil } from "lucide-react";
import type { SessionSummary } from "@cadre/protocol";
import { useController, useSessionState } from "../react/context.js";
import { cn } from "../lib/utils.js";
import { VendorIcon } from "./VendorIcon.js";
import { useChatListModel } from "./use-chat-list.js";
import { lastActivityAt, relativeTime, sessionTitle } from "./session-list.js";

const STATUS: Record<string, string> = {
  running: "bg-ok",
  ended: "bg-muted-foreground",
  error: "bg-destructive",
};

/**
 * How often the rows re-date themselves. Half a minute, so "just now" is never more than ~30s stale
 * at the one boundary a person is watching; every coarser boundary (m -> h -> d) is far enough away
 * that the same tick lands well inside it.
 */
const CLOCK_INTERVAL_MS = 30_000;

/**
 * A wall clock that ticks while it is mounted.
 *
 * `relativeTime` is computed during render, so with nothing subscribed changing - the idle sidebar,
 * which is most of the time - a row that said "just now" still said it hours later. One timer for
 * the whole list, not one per row, and it is bound to the mounted list: the sidebar unmounts this
 * section when the rail hides it, so a hidden chat section runs no timer at all.
 */
function useClock(intervalMs: number = CLOCK_INTERVAL_MS): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [intervalMs]);
  return now;
}

/**
 * The conversation list, scoped to the project the switcher above it selects and grouped by the
 * machine each session runs on.
 *
 * Deliberately two lines and no path: within one project every session shares the checkout, so a
 * path on the row is a column of identical text. What differs is what the session is about and when
 * it last moved.
 */
export function ChatList({
  onOpenSession,
  heading = true,
}: {
  onOpenSession: (sessionId: string) => void;
  /**
   * False when the list is a VS Code view pane: the pane already draws a
   * collapsible "CHATS" header, so ours would be the same word twice.
   */
  heading?: boolean;
}) {
  const { hosts } = useChatListModel();
  const transcripts = useSessionState((s) => s.transcripts);
  const activeSessionId = useSessionState((s) => s.activeSessionId);
  const now = useClock();

  return (
    <section aria-label="chats" className="flex min-h-0 flex-auto flex-col">
      {heading ? (
        <h2 className="px-3 pb-1 pt-2 text-[10px] uppercase tracking-wider text-muted-foreground">Chats</h2>
      ) : null}
      <div className="scrollbar-monaco min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {hosts.length === 0 ? (
          <p className="px-2 py-2 text-xs text-muted-foreground">No sessions in this project</p>
        ) : null}
        {hosts.map((host) => (
          <div key={host.machineId} className="mb-1">
            <h3 className="flex items-center gap-1.5 px-2 py-1 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              <span
                aria-label={host.online ? "online" : "offline"}
                className={cn("h-1.5 w-1.5 shrink-0 rounded-full", host.online ? "bg-ok" : "bg-muted-foreground")}
              />
              <span className="min-w-0 truncate">{host.name}</span>
            </h3>
            <ul>
              {host.sessions.map((session) => (
                <SessionRow
                  key={session.sessionId}
                  session={session}
                  title={sessionTitle(session, transcripts)}
                  when={relativeTime(lastActivityAt(session, transcripts), now)}
                  active={session.sessionId === activeSessionId}
                  onOpenSession={onOpenSession}
                />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}

function SessionRow({
  session,
  title,
  when,
  active,
  onOpenSession,
}: {
  session: SessionSummary;
  title: string;
  when: string;
  active: boolean;
  onOpenSession: (sessionId: string) => void;
}) {
  const controller = useController();
  const [draft, setDraft] = useState<string | undefined>();

  function commit() {
    const next = draft?.trim();
    if (next && next !== session.name) controller.renameSession(session.sessionId, next);
    setDraft(undefined);
  }

  if (draft !== undefined) {
    return (
      <li className="px-1 py-1">
        <input
          autoFocus
          aria-label="session name"
          className="w-full rounded border border-border bg-background px-2 py-1 text-sm outline-none"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.key === "Enter") commit();
            if (event.key === "Escape") setDraft(undefined);
          }}
        />
      </li>
    );
  }

  return (
    <li className={cn("group relative rounded-md hover:bg-accent/60", active && "bg-accent")}>
      <button
        type="button"
        aria-label={`open session ${title}`}
        className="flex w-full min-w-0 items-start gap-2 rounded-md py-1.5 pl-2 pr-7 text-left"
        onClick={() => onOpenSession(session.sessionId)}
      >
        <VendorIcon vendor={session.vendor} className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-sm">{title}</span>
            <span
              aria-label={`${session.status} session`}
              className={cn("h-1.5 w-1.5 shrink-0 rounded-full", STATUS[session.status] ?? "bg-muted-foreground")}
            />
          </span>
          <span className="flex items-center gap-2 text-[10px] text-muted-foreground">
            <span className="shrink-0">{when}</span>
            {session.class === "human-started" ? (
              <span
                role="img"
                aria-label="read-only"
                className="ml-auto shrink-0 rounded border border-border px-1 text-[9px] uppercase tracking-wide"
              >
                read-only
              </span>
            ) : null}
          </span>
        </span>
      </button>
      <button
        type="button"
        aria-label={`rename session ${title}`}
        title="Rename"
        className="absolute right-1 top-1 rounded p-1 text-muted-foreground opacity-0 hover:bg-accent hover:text-foreground focus:opacity-100 group-hover:opacity-100"
        onClick={() => setDraft(session.name)}
      >
        <Pencil className="h-3 w-3" aria-hidden />
      </button>
    </li>
  );
}
