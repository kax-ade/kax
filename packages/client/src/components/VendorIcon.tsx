import { Layers, Sparkles, SquareTerminal, type LucideIcon } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { cn } from "../lib/utils.js";

/**
 * What the icon slot on a session row can hold.
 *
 * `Vendor` is the protocol's enum and today has exactly two members, so only those two ever reach
 * this component. `"mixed"` is here for the row that later stands for several vendors at once; it
 * costs one map entry now and saves changing every call site's type then. No vendor that the
 * protocol does not express is invented here - widening `Vendor` widens this automatically.
 */
export type VendorSlot = Vendor | "mixed";

const ICONS: Record<VendorSlot, { icon: LucideIcon; label: string }> = {
  claude: { icon: Sparkles, label: "claude" },
  codex: { icon: SquareTerminal, label: "codex" },
  mixed: { icon: Layers, label: "mixed" },
};

export function VendorIcon({ vendor, className }: { vendor: VendorSlot; className?: string }) {
  const { icon: Icon, label } = ICONS[vendor];
  return (
    <span
      role="img"
      aria-label={`${label} session`}
      title={label}
      className={cn(
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] border border-border bg-muted/60 text-muted-foreground",
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
    </span>
  );
}
