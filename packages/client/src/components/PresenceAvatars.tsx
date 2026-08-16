import { useShallow } from "zustand/react/shallow";
import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";

export function PresenceAvatars({ sessionId }: { sessionId: string }) {
  const viewers = useSessionState(useShallow((s) => s.presence.get(sessionId) ?? []));
  if (viewers.length === 0) return null;

  const visible = viewers.slice(0, 3);
  const overflow = viewers.length - visible.length;

  return (
    <span className="inline-flex shrink-0 items-center gap-0.5">
      {visible.map((viewer) => (
        <span
          key={viewer.userId}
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
      ))}
      {overflow > 0 ? <span className="text-[8px] text-muted-foreground">+{overflow}</span> : null}
    </span>
  );
}
