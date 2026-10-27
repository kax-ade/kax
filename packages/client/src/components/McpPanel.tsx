import { useEffect, useMemo, useState } from "react";
import { vendorCanRequeryMcp, type SessionEventMsg } from "@cadre/protocol";
import { useT } from "../i18n/index.js";
import { useController, useSessionState } from "../react/context.js";
import { Button } from "./ui/button.js";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "./ui/dialog.js";
import { joinHistory } from "./transcript/joinHistory.js";
import { mcpStatusOf, sortForDisplay, summarize, type McpServerRow } from "./transcript/mcp.js";
import { SECTION_LABEL } from "./ui/typography.js";
import { Tooltip } from "./ui/tooltip.js";

const NO_EVENTS: SessionEventMsg[] = [];

/**
 * The body of the MCP column: every MCP server the active session has, and where each one stands.
 *
 * Follows `activeSessionId` itself rather than taking a session prop — see `mcpPane.tsx` for why
 * that makes it one tab rather than one per session. Reads the same joined transcript
 * `SessionPanel` reads, because the roster is an event in it: claude's arrives on the init frame,
 * which on a long session has paged out of the live ring and into `history`.
 *
 * The three empty states it distinguishes are different sentences, not one empty list: no session
 * in front; a session nobody has described (PTY mode, a mirror, an older daemon); and a session the
 * vendor said has no servers.
 *
 * # The one control, and why it is two acts
 *
 * Each row carries a refresh, and what it does depends on the vendor rather than on the row:
 *
 * - **codex** can be asked for its roster again (`mcpServerStatus/list`), so the control sends
 *   `session.mcp.refresh`. It is a re-query — a server that failed to start is reported failed
 *   again — and the vendor answers about the whole list, which the tooltip says rather than letting
 *   a per-row spinner imply a per-row call.
 * - **claude** reports its roster once, on the `init` frame, and has no control request that would
 *   ask for another. So the control offers what would actually work: restarting the agent, behind a
 *   confirmation, which re-reads the config and launches the servers again.
 *
 * Which one a session gets is read from `vendorCanRequeryMcp` **before** the click, deliberately.
 * The daemon refuses a vendor that cannot be asked, but its refusal arrives as a transcript event
 * rather than as an answer to the command, so a control that learned from the refusal would be a
 * control that looks broken for one whole vendor.
 *
 * Adding, removing and signing into a server are still absent, and still for `mcpPane.tsx`'s
 * reason: each is a write to a vendor's config or a request no vendor exposes to CADRE.
 */
export function McpPanel() {
  const t = useT();
  const sessionId = useSessionState((s) => s.activeSessionId);
  const session = useSessionState((s) => (sessionId ? s.sessions.get(sessionId) : undefined));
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
            /*
              Keyed by session *and* name. A roster is folded out of the transcript, so a dead
              session keeps showing the one it last reported; switching between two sessions that
              both run a server called `perforce` — which is the normal case, since a machine's
              config is shared — would otherwise let React reconcile the two cards as one and carry
              the first session's in-flight state, and its open confirmation, onto the second.
            */
            <ServerCard
              key={`${sessionId}:${server.name}`}
              server={server}
              sessionId={sessionId}
              canRequery={vendorCanRequeryMcp(session?.vendor)}
              // Only a live session can be asked anything. A dead one still has a roster to show —
              // it is in the transcript — but every command against it is refused by the daemon,
              // and a session with no summary is one this build cannot name the vendor of, so it
              // cannot say which of the two acts the control would perform either.
              actionable={session?.state === "alive"}
              rosterSeq={status.seq}
            />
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
      <h2 className={`${SECTION_LABEL} px-3 pb-2`}>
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
function ServerCard({
  server,
  sessionId,
  canRequery,
  actionable,
  rosterSeq,
}: {
  server: McpServerRow;
  sessionId: string;
  /** Whether this session's vendor can be asked for its roster again — see {@link McpPanel}. */
  canRequery: boolean;
  /** Whether this session can be asked anything at all: live, and known well enough to name. */
  actionable: boolean;
  /** The seq of the `mcp_status` these rows came from — see {@link McpStatus.seq}. */
  rosterSeq: number;
}) {
  const t = useT();
  const controller = useController();
  const broken = server.status === "failed" || server.status === "needs-auth";
  const [asking, setAsking] = useState(false);
  const [confirming, setConfirming] = useState(false);

  /*
    The waiting state is cleared by a *new roster*, not by a timer, not by the click, and not by
    the rows changing identity.

    The evidence has to come through the store, because `send` reports whether a frame left the
    client and never what the agent said. But `server` is the wrong signal for it: these rows are
    re-folded whenever the transcript array changes identity, which on a live session is every
    token of output — so keying on them would clear "checking…" a few milliseconds after the click
    on any busy session, whatever the vendor had answered. The seq only moves when an `mcp_status`
    really arrived.
  */
  useEffect(() => {
    setAsking(false);
  }, [rosterSeq]);

  /*
    The other way out of "checking…", because a roster is not guaranteed to arrive at all.

    A refusal — an observer, a session that died between the render and the click, a codex whose
    `mcpServerStatus/list` timed out — reaches the transcript as an `error`, never as a new roster,
    so the wait above would last for the rest of the session and leave the control disabled with
    it. **This is a bound, not a verdict**: it restores the row to the status the vendor last
    reported, which is exactly what is still known to be true. The bound sits above the adapter's
    own `MCP_LIST_TIMEOUT` (15s), so a slow-but-working vendor is never given up on early.
  */
  useEffect(() => {
    if (!asking) return undefined;
    const timer = setTimeout(() => setAsking(false), 20_000);
    return () => clearTimeout(timer);
  }, [asking]);

  const refresh = () => {
    if (canRequery) {
      setAsking(true);
      controller.refreshMcp(sessionId);
      return;
    }
    // A restart is never silent (§4.2), so the consent is asked for here — and the command that
    // performs it says `acceptTier: "T1"`, which is the daemon's half of the same rule.
    setConfirming(true);
  };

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
        <span role="status" className={`ml-auto shrink-0 text-xs ${broken ? "text-destructive" : "text-muted-foreground"}`}>
          {asking ? t("session.mcp.refreshing") : statusLabel(t, server.status)}
        </span>
        <Tooltip label={t(canRequery ? "session.mcp.refreshHint" : "session.mcp.reconnectHint")}><Button
          variant="ghost"
          size="icon"
          className="size-6 shrink-0 text-muted-foreground"
          data-testid="mcp-refresh"
          aria-label={t(canRequery ? "session.mcp.refreshAria" : "session.mcp.reconnectAria", {
            name: server.name,
          })}
          disabled={asking || !actionable}
          onClick={refresh}
        >
          <RefreshGlyph />
        </Button></Tooltip>
      </div>
      {confirming ? (
        <RestartConfirm
          name={server.name}
          onCancel={() => setConfirming(false)}
          onConfirm={() => {
            setConfirming(false);
            /*
              The restart waits too, and it is the more important of the two to guard: a second
              `acceptTier: "T1"` is a second process kill, where a second re-query is only a second
              question. The new agent reports its roster on its own `init` frame, which moves the
              seq and releases this — and the bound above covers a restart that never lands.
            */
            setAsking(true);
            controller.restartAgent(sessionId);
          }}
        />
      ) : null}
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

/**
 * The confirmation in front of a restart.
 *
 * Shaped after `MoveFolderConfirm`, and for its reason: there is no reusable confirm primitive
 * here, so this follows the Dialog-based one rather than inventing a third shape. It also says what
 * *survives* — a confirm that states only the frightening half gets declined for the wrong reason,
 * and here the reassurance is the load-bearing part: a T1 rebind keeps the conversation, the seq
 * stream and the replay ring, so "restart" does not mean "start over".
 */
function RestartConfirm({
  name,
  onCancel,
  onConfirm,
}: {
  name: string;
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
          <DialogTitle>{t("session.mcp.restartTitle")}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">{t("session.mcp.restartBody", { name })}</p>
        <div className="flex justify-end gap-2">
          <Button variant="outline" onClick={onCancel}>
            {t("session.mcp.restartCancel")}
          </Button>
          <Button onClick={onConfirm}>{t("session.mcp.restartConfirm")}</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Inline rather than an icon dependency, matching the panel's other hand-drawn marks. */
function RefreshGlyph() {
  return (
    <svg aria-hidden viewBox="0 0 16 16" className="size-3" fill="none" stroke="currentColor" strokeWidth="1.5">
      <path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9" strokeLinecap="round" />
      <path d="M13.5 2.5V5H11" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function dotClass(status: string): string {
  switch (status) {
    case "connected":
      return "bg-ok";
    case "failed":
    case "needs-auth":
      return "bg-destructive";
    case "pending":
      return "bg-warn";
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
