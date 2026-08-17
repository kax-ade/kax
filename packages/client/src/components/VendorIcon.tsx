import { Gem, Layers, Sparkles, SquareTerminal, type LucideIcon } from "lucide-react";
import type { Vendor } from "@cadre/protocol";
import { cn } from "../lib/utils.js";

/**
 * What the icon slot on a session row can hold.
 *
 * `Vendor` is the protocol's enum, so only its members ever reach this component. `"mixed"` is
 * here for the row that later stands for several vendors at once; it costs one map entry now and
 * saves changing every call site's type then. No vendor that the protocol does not express is
 * invented here - widening `Vendor` widens this automatically, and the `Record` below is what
 * makes that widening a *build failure* rather than a blank square at runtime. It just was one:
 * `gemini` (ACP alignment design D11) landed here as a missing key, which is the intended cost of
 * the enum staying closed.
 */
export type VendorSlot = Vendor | "mixed";

const ICONS: Record<VendorSlot, { icon: LucideIcon; label: string }> = {
  claude: { icon: Sparkles, label: "claude" },
  codex: { icon: SquareTerminal, label: "codex" },
  gemini: { icon: Gem, label: "gemini" },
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
        // `rounded-sm` (`var(--radius-sm)`), not a fixed 5px: `--radius` is theme-supplied and the
        // built-ins range from 0.375rem to 0.8rem, so a hard-coded corner is right for one theme and
        // wrong for the rest. The small step is correct for a 20px box - it stays squarer than the
        // rows and panels around it at whatever scale the theme sets.
        // `bg-accent`, not the `bg-muted/60` this had under its border: the chat list sits on a
        // `bg-card` panel and the runtime themes resolve `--muted` and `--card` to the same value,
        // so a wash of muted over card painted the parent's own colour and the tile existed only as
        // its ring. The translucent accent composites one step in from whatever row is behind it.
        "flex h-5 w-5 shrink-0 items-center justify-center rounded-sm bg-accent text-muted-foreground",
        className,
      )}
    >
      <Icon className="h-3 w-3" aria-hidden />
    </span>
  );
}
