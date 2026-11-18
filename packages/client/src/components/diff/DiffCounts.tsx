import { cn } from "../../lib/utils.js";

/** "+12 −3", in the `ok` and `destructive` tokens. Zero sides are still shown, as Codex does. */
export function DiffCounts({ added, removed, className }: { added: number; removed: number; className?: string }) {
  return (
    <span
      className={cn("inline-flex gap-1 font-mono text-xs tabular-nums", className)}
      data-diff-counts={`+${added} -${removed}`}
    >
      <span className="text-ok">+{added}</span>
      <span className="text-destructive">−{removed}</span>
    </span>
  );
}
