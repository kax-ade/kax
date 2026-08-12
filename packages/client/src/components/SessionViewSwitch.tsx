import type { SessionViewKind } from "../workbench/sessionEditorInput.js";

const LABELS: Record<SessionViewKind, string> = {
  chat: "Chat",
  terminal: "Terminal",
  diff: "Diff",
};

/**
 * `chat | terminal | diff`, for one session.
 *
 * Each entry **changes what this pane is showing**, and that is the whole of it: the three views are
 * one editor (`workbench/sessionEditorInput.ts`), so switching is pane state and no tab opens,
 * closes or moves. It used to open or focus a *tab* of that kind, because the view was part of
 * editor identity - which is how asking for a terminal came to leave a reader with two tabs called
 * the same thing.
 *
 * The current kind is always listed even when its own condition no longer holds. A pane showing a
 * terminal whose binding has since gone back to `sdk`, or a diff whose worktree was removed, must
 * still show the reader where they are; dropping the entry they are looking at would leave a switch
 * that disagrees with the pane above it.
 */
export function SessionViewSwitch({
  current,
  kinds,
  onOpenView,
}: {
  current: SessionViewKind;
  /** The kinds this session can be looked at as, in render order. */
  kinds: readonly SessionViewKind[];
  onOpenView: (kind: SessionViewKind) => void;
}) {
  return (
    <div role="group" aria-label="session views" className="flex gap-0.5">
      {kinds.map((kind) => {
        const active = kind === current;
        return (
          <button
            key={kind}
            type="button"
            // `aria-current`, not `disabled`: the entry the reader is on has to stay reachable by
            // keyboard, and a disabled button is removed from the tab order.
            aria-current={active ? "page" : undefined}
            className={
              active
                ? "rounded bg-accent px-2 font-medium text-accent-foreground"
                : "rounded px-2 text-muted-foreground hover:bg-accent hover:text-accent-foreground"
            }
            onClick={() => onOpenView(kind)}
          >
            {LABELS[kind]}
          </button>
        );
      })}
    </div>
  );
}
