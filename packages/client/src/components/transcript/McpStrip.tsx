import { useMemo } from "react";
import { Plug } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { mcpStatusOf, summarize } from "./mcp.js";

/**
 * One line above the board: `3 MCP servers connected · 1 failed`. Clicking it opens the MCP column.
 *
 * Renders `null` when the session has said nothing about MCP (`mcpStatusOf` is `undefined`) **and**
 * when it has said it has none: a session with no servers gains no chrome, exactly as `AgentBoard`
 * draws nothing for a session with no plan. The column is still reachable from the palette for
 * either, and says which of the two it is.
 *
 * Deliberately a summary and not the list — the list is the column's job, and this row sits between
 * the loop and the plan where a person is about to type. Same memo bargain as the board:
 * `insertBySeq` returns the same array when nothing changed.
 */
export function McpStrip({
  events,
  onOpen,
}: {
  events: readonly SessionEventMsg[];
  onOpen: () => void;
}) {
  const t = useT();
  const status = useMemo(() => mcpStatusOf(events), [events]);
  if (status === undefined || status.servers.length === 0) return null;

  const summary = summarize(status);
  const parts = [
    summary.connected > 0 ? t("session.mcp.connected", { count: summary.connected }) : undefined,
    summary.broken > 0 ? t("session.mcp.broken", { count: summary.broken }) : undefined,
    summary.pending > 0 ? t("session.mcp.pending", { count: summary.pending }) : undefined,
  ].filter((part): part is string => part !== undefined);
  const label = parts.length === 0 ? t("session.mcp.noneYet") : parts.join(" · ");

  return (
    <div
      data-testid="mcp-strip"
      data-connected={summary.connected}
      data-broken={summary.broken}
      aria-label={t("session.mcp.stripAria")}
      className="mx-2 mb-1 rounded-md border border-border text-xs"
    >
      <button
        type="button"
        title={t("session.mcp.open")}
        onClick={onOpen}
        className="flex w-full items-center gap-1.5 px-2 py-1 text-left text-muted-foreground hover:text-foreground"
      >
        <Plug
          aria-hidden
          className={`size-3.5 shrink-0 ${summary.broken > 0 ? "text-destructive" : ""}`}
        />
        <span className="truncate">{label}</span>
      </button>
    </div>
  );
}
