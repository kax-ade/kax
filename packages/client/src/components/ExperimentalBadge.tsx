import { useT } from "../i18n/index.js";
import { cn } from "../lib/utils.js";

/**
 * The one chip that says "this is not finished": beside an experiment in Settings, and beside
 * Gemini wherever a vendor is chosen or shown (#752 - Claude and Codex are the alpha's vendors).
 *
 * One component so the word and its look are the same everywhere; a reader who learns what it means
 * in one place should recognise it in the next.
 */
export function ExperimentalBadge({ className }: { className?: string }) {
  const t = useT();
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center whitespace-nowrap rounded-sm border border-border px-1 py-px text-2xs leading-none tracking-normal text-muted-foreground",
        className,
      )}
    >
      {t("settings.experiments.badge")}
    </span>
  );
}
