import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";

/** "+12 −3", in the `ok` and `destructive` tokens. Zero sides are still shown, as Codex does. */
export function DiffCounts({ added, removed, className }: { added: number; removed: number; className?: string }) {
  const t = useT();
  return (
    <span
      className={cn("inline-flex gap-1 font-mono text-xs tabular-nums", className)}
      aria-label={t("session.review.countsAria", { added, removed })}
      data-diff-counts={`+${added} -${removed}`}
    >
      <span aria-hidden className="text-ok">+{added}</span>
      <span aria-hidden className="text-destructive">−{removed}</span>
    </span>
  );
}
