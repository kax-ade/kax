import { useEffect, useMemo, useRef, useState } from "react";
import { Terminal } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useController, useSessionState } from "../react/context.js";
import { relativeTime, sessionTitle } from "./session-list.js";
import { agentBoard, type ShellRow } from "./transcript/board.js";
import { shellStatusLabel } from "./transcript/shellStatus.js";
import { joinHistory } from "./transcript/joinHistory.js";

/** Product names, untranslated - see `SessionPanel`'s copy of the same table. */
const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", gemini: "Gemini" };
const NO_EVENTS: readonly SessionEventMsg[] = [];

/** How often a pane asks for more while its row is running. One small frame per second per pane. */
export const SHELL_POLL_MS = 1000;
/** Keep the log bounded: a command that prints for an hour is still a page, not a heap. */
const LOG_MAX_CHARS = 2 * 1024 * 1024;

export type ReadTaskOutput = (sessionId: string, taskId: string, offset?: number) => Promise<{ text: string; offset: number; size: number }>;

/**
 * A background shell's output, read-only, beside the chat
 * (`docs/superpowers/specs/2026-09-07-claude-shells-design.md` §2.6).
 *
 * The row — label, command, status, times — is read off the **parent's transcript** with the same
 * `agentBoard` the board and the strip use, so the three cannot disagree about whether the command
 * is still running. The text is read from the daemon by `(sessionId, taskId, offset)`: the tail
 * first, then only what was appended, once a second while the row is running and once when it is
 * not. Nothing here subscribes; a closed tab simply stops asking.
 *
 * The log follows its end unless the reader has scrolled up, which is the one rule a terminal
 * viewer needs. It ends in a sentence, not a composer: this is something the agent started, and the
 * chat is where to steer it.
 */
export function ShellPanel({
  sessionId,
  taskId,
  readOutput,
  pollMs = SHELL_POLL_MS,
}: {
  sessionId: string;
  taskId: string;
  /** Injected by tests; the controller's `readTaskOutput` otherwise. */
  readOutput?: ReadTaskOutput;
  pollMs?: number;
}) {
  const t = useT();
  const controller = useController();
  /*
    Stable across renders, and that is load-bearing: `read` is a dependency of the polling effect
    below, so a closure rebuilt per render restarted the effect on every `setLog` and read again at
    once - measured at 1,322 requests in 200 ms against a 60 ms interval. (Raised by an independent
    review.)
  */
  const read = useMemo<ReadTaskOutput>(
    () => readOutput ?? ((s, k, o) => controller.readTaskOutput(s, k, o)),
    [readOutput, controller],
  );

  const session = useSessionState((s) => s.sessions.get(sessionId));
  const parentTitle = useSessionState((s) => {
    const parent = s.sessions.get(sessionId);
    return parent === undefined ? undefined : sessionTitle(parent, s.transcripts);
  });
  const live = useSessionState((s) => s.transcripts.get(sessionId)) ?? NO_EVENTS;
  const older = useSessionState((s) => s.history.get(sessionId)?.events) ?? NO_EVENTS;
  const events = useMemo(() => joinHistory(older, live), [older, live]);
  const row: ShellRow | undefined = useMemo(
    () => agentBoard(events).shells.find((candidate) => candidate.taskId === taskId),
    [events, taskId],
  );
  const running = row?.status === "running";

  const [log, setLog] = useState("");
  const [error, setError] = useState<string | undefined>();
  const offsetRef = useRef<number | undefined>(undefined);

  /*
    One poller for the life of the pane, re-armed when the row stops running: while running it
    asks every `pollMs`; once the row has ended it asks exactly once more, for the tail the last
    poll missed. Read requests are serialised by the `busy` flag so a slow machine does not stack
    them. A reply is applied only if this effect is still the live one (`cancelled`).
  */
  useEffect(() => {
    let cancelled = false;
    let busy = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (busy || cancelled) return;
      busy = true;
      try {
        const window = await read(sessionId, taskId, offsetRef.current);
        if (cancelled) return;
        offsetRef.current = window.offset;
        setError(undefined);
        if (window.text.length > 0) {
          setLog((was) => {
            const next = was + window.text;
            return next.length > LOG_MAX_CHARS ? next.slice(next.length - LOG_MAX_CHARS) : next;
          });
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        busy = false;
      }
      if (!cancelled && running) timer = setTimeout(() => void tick(), pollMs);
    };
    void tick();
    return () => {
      cancelled = true;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [read, sessionId, taskId, running, pollMs]);

  // Follow the tail unless the reader has scrolled up to read something.
  const logRef = useRef<HTMLPreElement>(null);
  const followRef = useRef(true);
  useEffect(() => {
    const node = logRef.current;
    if (node && followRef.current) node.scrollTop = node.scrollHeight;
  }, [log]);
  const onScroll = () => {
    const node = logRef.current;
    if (!node) return;
    followRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 8;
  };

  const vendorName = VENDOR_LABELS[session?.vendor ?? ""] ?? session?.vendor ?? "Claude";
  const status = row === undefined ? undefined : shellStatusLabel(t, row);

  return (
    <div data-testid="shell-panel" data-task-id={taskId} className="flex h-full min-h-0 flex-col text-sm">
      <header className="shrink-0 border-b border-border px-3 py-2">
        <div className="flex items-center gap-2">
          <Terminal aria-hidden className="size-4 shrink-0 text-muted-foreground" />
          {/* The label and command are model output — text, never markup. */}
          <h2 className="truncate font-medium" data-testid="shell-label">
            {row?.label ?? taskId}
          </h2>
          {status !== undefined ? (
            <span
              data-testid="shell-status"
              className={`ml-auto shrink-0 text-xs ${row?.status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {status}
              {running && row ? ` · ${t("session.shells.startedAgo", { when: relativeTime(row.startedAt) })}` : ""}
            </span>
          ) : null}
        </div>
        {row ? (
          <pre className="mt-1 max-h-16 overflow-auto whitespace-pre-wrap break-all font-mono text-xs text-muted-foreground">{row.command}</pre>
        ) : (
          <p role="note" className="mt-1 text-xs text-muted-foreground">{t("session.shells.unknown")}</p>
        )}
      </header>
      <pre
        ref={logRef}
        onScroll={onScroll}
        data-testid="shell-log"
        aria-live="polite"
        className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-xs"
      >
        {log.length > 0 ? log : error === undefined ? <span className="text-muted-foreground">{t("session.shells.empty")}</span> : null}
      </pre>
      {error !== undefined ? (
        <p role="alert" data-testid="shell-unavailable" className="m-2 rounded-md bg-accent px-3 py-2 text-xs text-destructive">
          {t("session.shells.unavailable", { reason: error })}
        </p>
      ) : null}
      {/*
        The same sentence a subagent's pane ends in, for the same reason: this is what the pane
        *is*, and the parent's name is a link to the chat that can actually talk to it.
      */}
      <p
        role="note"
        data-testid="shell-read-only"
        aria-label={t("session.shells.readOnlyAria")}
        className="m-2 shrink-0 rounded-md bg-accent px-3 py-2 text-xs text-muted-foreground"
      >
        {t("session.shells.readOnly", { vendor: vendorName })}{" "}
        <button type="button" className="underline hover:text-foreground" onClick={() => controller.openSession(sessionId)}>
          {t("session.subagents.openParent", { title: parentTitle ?? sessionId })}
        </button>
      </p>
    </div>
  );
}
