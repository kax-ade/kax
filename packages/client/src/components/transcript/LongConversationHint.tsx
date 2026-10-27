/**
 * "This conversation is getting long — consider a new one", above the composer (#1383).
 *
 * Shown when the session's own context reading crosses {@link LONG_CONVERSATION_RATIO} (see
 * `longConversation.ts`), with the one action that answers it — a new chat in the same folder on the
 * same machine — and a dismiss. Dismissing holds until the reading climbs another tenth, so a reader
 * who chose to continue is not asked again on every turn, and is asked again once it matters more.
 *
 * Renders nothing for a session that has reported no usage, so the ordinary session pays no layout.
 */

import { useMemo, useState } from "react";
import { MessageSquarePlus, X } from "lucide-react";
import type { SessionEventMsg } from "@cadre/protocol";
import { useT } from "../../i18n/index.js";
import { Button } from "../ui/button.js";
import { contextUsageOf, isLongConversation } from "./longConversation.js";
import { Tooltip } from "../ui/tooltip.js";

/** The occupancy a dismissal was made at, per session, for the life of the window. */
const dismissedAt = new Map<string, number>();

/** How much further the context must fill before a dismissed hint comes back. */
const REMIND_AFTER = 0.1;

/** Test seam: forget every dismissal. */
export function resetLongConversationDismissalsForTests(): void {
  dismissedAt.clear();
}

export function LongConversationHint({
  sessionId,
  events,
  onNewChat,
}: {
  sessionId: string;
  events: readonly SessionEventMsg[];
  /** Absent when no new chat can be started from here; the hint then only explains. */
  onNewChat?: () => void;
}) {
  const t = useT();
  const usage = useMemo(() => contextUsageOf(events), [events]);
  const [, rerender] = useState(0);
  if (!isLongConversation(usage)) return null;
  // Held until the reading has grown a full tenth of the window past where it was dismissed — not
  // merely crossed the next tenth, which a dismissal at 69% would do at 70%.
  const dismissed = dismissedAt.get(sessionId);
  if (dismissed !== undefined && usage.ratio < dismissed + REMIND_AFTER) return null;
  const percent = Math.round(usage.ratio * 100);

  return (
    <div
      role="status"
      data-testid="long-conversation-hint"
      data-percent={percent}
      className="mb-1 flex items-start gap-2 rounded-md border border-border bg-accent px-3 py-2 text-xs text-muted-foreground"
    >
      <div className="min-w-0 flex-1">
        <div className="font-medium text-foreground">{t("session.longConversation.title", { percent })}</div>
        <div className="mt-0.5">{t("session.longConversation.body")}</div>
      </div>
      {onNewChat ? (
        <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1 px-2 text-xs" onClick={onNewChat} data-testid="long-conversation-new-chat">
          <MessageSquarePlus aria-hidden className="size-3.5" />
          {t("session.longConversation.newChat")}
        </Button>
      ) : null}
      <Tooltip label={t("session.longConversation.dismiss")}><Button
        size="sm"
        variant="ghost"
        className="h-7 w-7 shrink-0 p-0"
        aria-label={t("session.longConversation.dismiss")}
        data-testid="long-conversation-dismiss"
        onClick={() => { dismissedAt.set(sessionId, usage.ratio); rerender((n) => n + 1); }}
      >
        <X aria-hidden className="size-3.5" />
      </Button></Tooltip>
    </div>
  );
}
