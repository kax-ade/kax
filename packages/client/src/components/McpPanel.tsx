import { useMemo } from "react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { joinHistory } from "./transcript/joinHistory.js";
import { mcpStatusOf, sortForDisplay, summarize, type McpServerRow } from "./transcript/mcp.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * The body of the MCP column: every MCP server the active session has, and where each one stands.
 *
 * Follows `activeSessionId` itself rather than taking a session prop — see `mcpPane.tsx` for why
 * that makes it one tab rather than one per session. Reads the same joined transcript
 * `SessionPanel` reads, because the roster is an event in it: claude's arrives on the init frame,
 * which on a long session has paged out of the live ring and into `history`.
 *
 * Read-only in this cut. The three states it distinguishes are different sentences, not one empty
 * list: no session in front; a session nobody has described (PTY mode, a mirror, an older daemon);
 * and a session the vendor said has no servers.
 */
export function McpPanel() {
  const t = useT();
  const sessionId = useSessionState((s) => s.activeSessionId);
  const live = useSessionState((s) => (sessionId ? s.transcripts.get(sessionId) : undefined)) ?? NO_EVENTS;
  const older = useSessionState((s) => (sessionId ? s.history.get(sessionId)?.events : undefined)) ?? NO_EVENTS;
  const events = useMemo(() => joinHistory(older, live), [older, live]);
  const status = useMemo(() => mcpStatusOf(events), [events]);

  let body;
  if (sessionId === undefined) {
    body = <Empty>{t("session.mcp.noSession")}</Empty>;
  } else if (status === undefined) {
    body = (
      <Empty>
        <p>{t("session.mcp.unknown")}</p>
        <p className="mt-1 text-muted-foreground">{t("session.mcp.unknownHint")}</p>
      </Empty>
    );
  } else if (status.servers.length === 0) {
    body = <Empty>{t("session.mcp.none")}</Empty>;
  } else {
    const summary = summarize(status);
    body = (
      <>
        <p className="px-3 pb-2 text-xs text-muted-foreground" data-testid="mcp-panel-summary">
          {[
            summary.connected > 0 ? t("session.mcp.connected", { count: summary.connected }) : undefined,
            summary.broken > 0 ? t("session.mcp.broken", { count: summary.broken }) : undefined,
            summary.pending > 0 ? t("session.mcp.pending", { count: summary.pending }) : undefined,
          ]
            .filter((part): part is string => part !== undefined)
            .join(" · ") || t("session.mcp.noneYet")}
        </p>
        <ul role="list" className="flex flex-col gap-1 px-2">
          {sortForDisplay(status.servers).map((server) => (
            <ServerCard key={server.name} server={server} />
          ))}
        </ul>
      </>
    );
  }

  return (
    <div
      data-testid="mcp-panel"
      aria-label={t("session.mcp.paneTitle")}
      className="flex h-full flex-col overflow-y-auto bg-background py-3 text-sm text-foreground"
    >
      <h2 className="px-3 pb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
        {t("session.mcp.paneTitle")}
      </h2>
      {body}
      <p className="mt-auto px-3 pt-3 text-xs text-muted-foreground">{t("session.mcp.readOnly")}</p>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <div className="px-3 text-sm text-muted-foreground">{children}</div>;
}

/** One server. Name and error are vendor/user text: rendered as text, never as markup. */
function ServerCard({ server }: { server: McpServerRow }) {
  const t = useT();
  const broken = server.status === "failed" || server.status === "needs-auth";
  return (
    <li
      data-testid="mcp-server"
      data-status={server.status}
      className={`rounded-md border px-2 py-1.5 ${broken ? "border-destructive/50" : "border-border"}`}
    >
      <div className="flex items-center gap-2">
        <span
          aria-hidden
          className={`size-2 shrink-0 rounded-full ${dotClass(server.status)}`}
        />
        <span className="truncate font-mono text-xs">{server.name}</span>
        <span className={`ml-auto shrink-0 text-xs ${broken ? "text-destructive" : "text-muted-foreground"}`}>
          {statusLabel(t, server.status)}
        </span>
      </div>
      <div className="mt-0.5 flex gap-2 pl-4 text-xs text-muted-foreground">
        {server.origin === "session" || server.origin === "vendor" ? (
          <span>{server.origin === "session" ? t("session.mcp.originSession") : t("session.mcp.originVendor")}</span>
        ) : null}
        {server.tools !== undefined ? <span>{t("session.mcp.tools", { count: server.tools })}</span> : null}
      </div>
      {server.error ? (
        <p className="mt-1 whitespace-pre-wrap break-words pl-4 font-mono text-xs text-destructive">
          {server.error}
        </p>
      ) : null}
    </li>
  );
}

function dotClass(status: string): string {
  switch (status) {
    case "connected":
      return "bg-emerald-500";
    case "failed":
    case "needs-auth":
      return "bg-destructive";
    case "pending":
      return "bg-amber-500";
    case "disabled":
      return "bg-muted-foreground/40";
    default:
      return "bg-muted-foreground";
  }
}

/** The five states have words; anything newer is shown as the vendor spelled it. */
function statusLabel(t: ReturnType<typeof useT>, status: string): string {
  switch (status) {
    case "connected":
      return t("session.mcp.statusConnected");
    case "pending":
      return t("session.mcp.statusPending");
    case "failed":
      return t("session.mcp.statusFailed");
    case "needs-auth":
      return t("session.mcp.statusNeedsAuth");
    case "disabled":
      return t("session.mcp.statusDisabled");
    default:
      return status;
  }
}
