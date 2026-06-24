import { cn } from "../lib/utils.js";
import { useSessionState } from "../react/context.js";

export function MachineBadge({ machineId }: { machineId: string }) {
  const machine = useSessionState((s) => s.machines.get(machineId));
  const label = machine?.name ?? machineId;
  const onlineState = machine ? (machine.online ? "online" : "offline") : "local";

  return (
    <span className="inline-flex items-center gap-1 text-[10px] text-muted-foreground">
      <span
        aria-label={onlineState}
        className={cn(
          "h-1.5 w-1.5 rounded-full",
          onlineState === "online" && "bg-emerald-500",
          onlineState === "offline" && "bg-muted-foreground/40",
          onlineState === "local" && "bg-foreground/40",
        )}
      />
      <span>{label}</span>
    </span>
  );
}
