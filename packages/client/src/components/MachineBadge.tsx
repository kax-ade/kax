import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";
import { Tooltip } from "./ui/tooltip.js";

export function MachineBadge({ machineId }: { machineId: string }) {
  const machine = useSessionState((s) => s.machines.get(machineId));
  const label = machine?.name ?? machineId;
  const onlineState = machine ? (machine.online ? "online" : "offline") : "local";

  return (
    <span className="inline-flex items-center gap-1 text-2xs text-muted-foreground">
      <Tooltip label={onlineState} anchorClassName="shrink-0">
        <span
          role="img"
          aria-label={onlineState}
          className={cn(
            "h-1.5 w-1.5 rounded-full",
            onlineState === "online" && "bg-ok",
            onlineState === "offline" && "bg-muted-foreground/40",
            onlineState === "local" && "bg-foreground/40",
          )}
        />
      </Tooltip>
      <span>{label}</span>
    </span>
  );
}
