import { useId, useMemo } from "react";
import { Plug } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { COMPOSER_ICON_BUTTON } from "../composer-chrome.js";
import { Tooltip } from "../ui/tooltip.js";
import { mcpStatusOf, summarize } from "./mcp.js";

/**
 * The composer's plug button. Its accessible name carries the full status summary; visually it is
 * only the small plug glyph beside Attach, matching the rest of the composer's icon-only chrome.
 *
 * Renders `null` when the session has said nothing about MCP (`mcpStatusOf` is `undefined`) **and**
 * when it has said it has none: a session with no servers gains no chrome, exactly as the Summary card
 * lists no section for a session with no plan. The column is still reachable from the palette for
 * either, and says which of the two it is.
 *
 * The list is the column's job. Same memo bargain as the board: `insertBySeq` returns the same array
 * when nothing changed.
 */
export function McpStrip({
  events,
  onOpen,
}: {
  events: readonly SessionEventMsg[];
  onOpen: () => void;
}) {
  const t = useT();
  const statusId = useId();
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
    <Tooltip label={`${t("session.mcp.open")}: ${label}`} anchorClassName="shrink-0">
      <button
        type="button"
        data-testid="mcp-strip"
        data-connected={summary.connected}
        data-broken={summary.broken}
        aria-label={t("session.mcp.open")}
        aria-describedby={statusId}
        onClick={onOpen}
        className={cn(COMPOSER_ICON_BUTTON, "relative")}
      >
        <Plug
          aria-hidden
          className={`size-3.5 shrink-0 ${summary.broken > 0 ? "text-destructive" : ""}`}
        />
        {/*
          The failed count, drawn on the plug. The old strip said "1 failed" in words; without this the
          only visible sign of a dead server would be the icon's colour, which a title tooltip does not
          rescue on a screen nobody hovers. Decorative for assistive tech: the description says it.
        */}
        {summary.broken > 0 ? (
          <span
            aria-hidden
            data-testid="mcp-strip-broken"
            className="absolute -right-0.5 -top-0.5 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-destructive px-0.5 text-2xs font-semibold leading-none text-destructive-foreground"
          >
            {summary.broken}
          </span>
        ) : null}
        <span id={statusId} className="sr-only">{label}</span>
      </button>
    </Tooltip>
  );
}
