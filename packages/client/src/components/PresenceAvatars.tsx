import { useShallow } from "zustand/react/shallow";
import { cn } from "../lib/utils.js";
import { useT } from "../i18n/index.js";
import { useSessionState } from "../react/context.js";
import { UserCard } from "./UserCard.js";

export function PresenceAvatars({ sessionId }: { sessionId: string }) {
  const t = useT();
  const viewers = useSessionState(useShallow((s) => s.presence.get(sessionId) ?? []));
  if (viewers.length === 0) return null;

  const visible = viewers.slice(0, 3);
  const overflow = viewers.length - visible.length;

  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {/*
        Each avatar opens that person's card. This is the surface that most needs one and could
        never have had the editor pane it replaced: two initials in a 14px circle say almost nothing,
        and "who is BE?" is the question the roster provokes.
      */}
      {visible.map((viewer) => (
        <UserCard
          key={viewer.userId}
          userId={viewer.userId}
          label={t("session.profile.openCardAria", { name: viewer.name })}
        >
        <span
          title={`${viewer.name}${viewer.role ? ` - ${viewer.role}` : ""}`}
          className={cn(
            "inline-flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-muted px-0.5 text-[8px] font-medium text-foreground",
            // Kept, and the only ring the sweep left: on a 14px avatar this is the whole of the
            // owner marker, not a decoration on top of one - there is no room for a second fill or
            // a label. State markers stay (the focus ring, `tab.activeBorderTop`); dividers went.
            viewer.role === "owner" && "ring-1 ring-amber-500",
            viewer.role === "observer" && "opacity-60",
          )}
        >
          {viewer.name.slice(0, 2).toUpperCase()}
        </span>
        </UserCard>
      ))}
      {overflow > 0 ? <span className="text-[8px] text-muted-foreground">+{overflow}</span> : null}
    </span>
  );
}
