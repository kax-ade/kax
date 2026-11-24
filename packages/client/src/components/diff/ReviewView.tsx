import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_INSET } from "../ui/focus.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.js";
import {
  aggregateEdits,
  displayPath,
  splitDisplayPath,
  totals,
  type FileDiff,
  type SessionEdits,
} from "../../diff/fileEdits.js";
import { setReviewTarget, useReviewTarget, type ReviewScope } from "../../diff/reviewTarget.js";
import { DiffBlock } from "./DiffBlock.js";
import { DiffCounts } from "./DiffCounts.js";
import { useSessionEdits } from "./useSessionEdits.js";
import { useGitDiff } from "../git/useGitView.js";
import { diffToFileDiffs, VCS_COMMIT_PREFIX, VCS_WORKTREE_PREFIX } from "../git/gitModel.js";
import { CommandPreviewView } from "./CommandPreview.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";

export { useSessionEdits };

interface ResolvedScope {
  /** The radio value of the scope menu. */
  value: string;
  files: FileDiff[];
}

/**
 * Resolve a scope against the session's edits. A turn that no longer exists falls back to "last".
 *
 * A `diff` scope is not resolved here: its files come from the daemon (`vcs.diff`), which the caller
 * reads instead, and passing one in yields no files rather than a wrong answer from the edits.
 */
export function resolveScope(edits: SessionEdits, scope: ReviewScope): ResolvedScope {
  switch (scope.kind) {
    case "diff":
      return { value: `diff:${scope.target}`, files: [] };
    case "session":
      // The turns' edits in the order they ran: re-aggregating each turn's *files* would replay a
      // rename chain out of order and merge two files into one.
      return { value: "session", files: aggregateEdits(edits.turns.flatMap((turn) => turn.edits)) };
    case "tool":
      return { value: `tool:${scope.toolCallId}`, files: aggregateEdits(edits.byToolCall.get(scope.toolCallId) ?? []) };
    case "command":
      return { value: "command", files: [] };
    case "turn": {
      const turn = edits.turns.find((t) => t.key === scope.key);
      if (turn) return { value: `turn:${turn.key}`, files: turn.files };
      return resolveScope(edits, { kind: "last" });
    }
    case "last": {
      const last = edits.turns[edits.turns.length - 1];
      return { value: last ? `turn:${last.key}` : "session", files: last?.files ?? [] };
    }
  }
}

/**
 * The Review tab: one session's file edits, scoped to a turn, a tool call, or the whole session.
 *
 * Reads only the session's own events from the store (`sessionEdits`), so what it can show is
 * exactly what its reader may read of that session and nothing of any other - see the header of
 * `diff/fileEdits.ts`.
 */
export function ReviewView({ sessionId }: { sessionId: string }) {
  const target = useReviewTarget(sessionId);
  return target.scope.kind === "command"
    ? <CommandPreviewView key={target.nonce} details={target.scope.details} />
    : <ReviewFilesView sessionId={sessionId} />;
}

function ReviewFilesView({ sessionId }: { sessionId: string }) {
  const t = useT();
  const controller = useController();
  const known = useSessionState((s) => s.sessions.has(sessionId));
  const cwd = useSessionState((s) => s.sessions.get(sessionId)?.cwd);
  const edits = useSessionEdits(sessionId);
  // Subscribed for as long as the tab is open, as `SessionPanel` is: a Review restored or kept open
  // without its chat would otherwise show a transcript nobody is receiving. Counted by the
  // controller, so the chat and the Review attaching together is one subscription.
  useEffect(() => {
    if (!known) return;
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId, known]);
  const target = useReviewTarget(sessionId);
  /*
    A git scope reads the daemon instead of the transcript (#1063). The hook is called on every render
    (rules of hooks) with an empty target when the tab is showing edits, and `enabled` keeps it from
    asking: a session whose Review tab is open on a turn must make no `git` call at all.
  */
  const gitTarget = target.scope.kind === "diff" ? target.scope.target : "";
  const git = useGitDiff(sessionId, gitTarget, gitTarget !== "");
  const resolved = resolveScope(edits, target.scope);
  const value = resolved.value;
  // The daemon's answer when it has one; the resolved (empty) list while it is still coming, so the
  // header counts do not jump when it lands.
  const files = gitTarget === "" ? resolved.files : git.result === undefined ? resolved.files : diffToFileDiffs(git.result);
  const sum = totals(files);
  const toolStatus =
    target.scope.kind === "tool"
      ? (edits.byToolCall.get(target.scope.toolCallId) ?? []).find((e) => e.status !== "applied")?.status
      : undefined;
  const lastKey = edits.turns[edits.turns.length - 1]?.key;

  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const fileRefs = useRef(new Map<string, HTMLElement>());
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!target.path) return;
    // Opened at a file: make sure it is expanded, then bring it into view.
    setCollapsed((prev) => {
      if (!prev.has(target.path!)) return prev;
      const next = new Set(prev);
      next.delete(target.path!);
      return next;
    });
    // The list's own scroll only. `scrollIntoView` scrolls every scrollable ancestor too, and in the
    // workbench that shifted the whole window - tab strip, chat and all - off its layout.
    const el = fileRefs.current.get(target.path);
    const list = listRef.current;
    if (el && list) list.scrollTop = el.offsetTop;
    // `nonce` makes a repeated request for the same file scroll again.
  }, [target.path, target.nonce, value]);

  const scopeLabel = (() => {
    if (value === "session") return t("session.review.wholeSession");
    if (value.startsWith("tool:")) return t("session.review.toolCall");
    // A git target, said in words: `worktree:src/app.ts` is the file's uncommitted changes;
    // `commit:<sha>` is that commit's own message, which the answer carries.
    if (gitTarget.startsWith(VCS_WORKTREE_PREFIX)) return t("session.review.uncommitted");
    if (gitTarget.startsWith(VCS_COMMIT_PREFIX)) return t("session.review.commit");
    const key = value.slice("turn:".length);
    if (key === lastKey) return t("session.review.lastTurn");
    const turn = edits.turns.find((x) => x.key === key);
    return t("session.review.turn", { number: turn?.number ?? 0 });
  })();

  const choose = (next: string) => {
    if (next === "session") setReviewTarget(sessionId, { scope: { kind: "session" } });
    else if (next.startsWith("turn:")) setReviewTarget(sessionId, { scope: { kind: "turn", key: next.slice(5) } });
  };

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-review-view={sessionId}>
      <div className="flex shrink-0 items-center gap-2 border-b border-divider px-3 py-1.5 text-xs">
        {gitTarget === "" ? (
        <DropdownMenu>
          <DropdownMenuTrigger
            aria-label={t("session.review.scopeAria")}
            className={cn("inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium hover:bg-accent", FOCUS_RING_INSET)}
            data-review-scope=""
          >
            {scopeLabel}
            <ChevronDown aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-80 max-w-sm overflow-y-auto">
            <DropdownMenuRadioGroup value={value} onValueChange={choose}>
              {[...edits.turns].reverse().map((turn) => (
                <DropdownMenuRadioItem key={turn.key} value={`turn:${turn.key}`} className="gap-2">
                  <span className="shrink-0 font-medium">
                    {turn.key === lastKey ? t("session.review.lastTurn") : t("session.review.turn", { number: turn.number })}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">{turn.prompt}</span>
                  <DiffCounts added={turn.added} removed={turn.removed} />
                </DropdownMenuRadioItem>
              ))}
              {edits.turns.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuRadioItem value="session">{t("session.review.wholeSession")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        ) : (
          // A git diff has no scopes to choose between; the label says which one is open, and the
          // way back to the session's own edits is the card or the turn summary that opened it.
          <span data-review-git-scope={gitTarget} className="inline-flex h-7 items-center gap-1 rounded-md px-2 font-medium">
            {scopeLabel}
          </span>
        )}
        <DiffCounts added={sum.added} removed={sum.removed} />
        <span className="ml-auto text-2xs text-muted-foreground">{t("session.review.fileCount", { count: files.length })}</span>
      </div>
      {/* `relative`, so it is its files' offset parent and `offsetTop` is a position in this list. */}
      {toolStatus !== undefined && (
        <p role="status" className="shrink-0 border-b border-divider px-3 py-1.5 text-xs text-warn">
          {toolStatus === "failed" ? t("session.review.toolFailed") : t("session.review.toolPending")}
        </p>
      )}
      <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto" data-review-files="" data-review-source={gitTarget === "" ? "edits" : "git"}>
        {git.load === "loading" && gitTarget !== "" ? (
          <p data-testid="review-git-loading" className="p-4 text-xs text-muted-foreground">{t("summary.git.loading")}</p>
        ) : (git.error !== undefined || git.result?.error !== undefined) && gitTarget !== "" ? (
          <p data-testid="review-git-error" className="p-4 text-xs text-destructive">
            {t("summary.git.failed", { reason: git.error ?? git.result?.error ?? "" })}
          </p>
        ) : files.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">{t("session.review.empty")}</p>
        ) : (
          files.map((file) => {
            const shown = displayPath(file.path, cwd);
            const { dir, name } = splitDisplayPath(shown);
            const isCollapsed = collapsed.has(file.path);
            const toggle = () =>
              setCollapsed((prev) => {
                const next = new Set(prev);
                if (next.has(file.path)) next.delete(file.path);
                else next.add(file.path);
                return next;
              });
            return (
              <section
                key={file.path}
                ref={(el) => {
                  if (el) fileRefs.current.set(file.path, el);
                  else fileRefs.current.delete(file.path);
                }}
                data-review-file={file.path}
                className="border-b border-divider"
              >
                <button
                  type="button"
                  onClick={toggle}
                  aria-expanded={!isCollapsed}
                  title={file.path}
                  /*
                    The hover tint is **layered over** `bg-background`, not swapped for it: `--accent`
                    is translucent, so `hover:bg-accent` made this sticky header see-through and the
                    diff scrolling under it showed through the file name.
                  */
                  className={cn(
                    "sticky top-0 z-20 flex w-full items-center gap-1.5 bg-background px-3 py-1.5 text-left text-xs hover:bg-[linear-gradient(var(--accent),var(--accent))]",
                    FOCUS_RING_INSET,
                  )}
                >
                  {isCollapsed ? (
                    <ChevronRight aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  ) : (
                    <ChevronDown aria-hidden className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 truncate font-mono">
                    <span className="text-muted-foreground">{dir}</span>
                    <span className="font-medium">{name}</span>
                  </span>
                  <ChangeBadge file={file} cwd={cwd} />
                  {file.rewritten && <RewrittenBadge />}
                  <DiffCounts added={file.added} removed={file.removed} className="ml-1 shrink-0" />
                </button>
                <DisclosureBody open={!isCollapsed}><FileBody file={file} /></DisclosureBody>
              </section>
            );
          })
        )}
      </div>
    </div>
  );
}

function ChangeBadge({ file, cwd }: { file: FileDiff; cwd: string | undefined }) {
  const t = useT();
  if (file.change === "modified") return null;
  const label =
    file.change === "added"
      ? t("session.review.added")
      : file.change === "deleted"
        ? t("session.review.deleted")
        : t("session.review.renamedFrom", { path: file.oldPath ? displayPath(file.oldPath, cwd) : "" });
  const tone = file.change === "added" ? "text-ok" : file.change === "deleted" ? "text-destructive" : "text-warn";
  // Shrinkable and bounded: a rename names a whole path, which must not push the file's own name and
  // counts out of a narrow panel. The full path stays on hover.
  return (
    <span title={label} className={cn("min-w-0 max-w-40 shrink truncate text-xs", tone)}>
      {label}
    </span>
  );
}

function RewrittenBadge() {
  const t = useT();
  return <span className="min-w-0 max-w-40 shrink truncate text-xs text-warn">{t("session.review.rewritten")}</span>;
}

function FileBody({ file }: { file: FileDiff }) {
  const t = useT();
  if (file.binary) return <p className="px-3 pb-2 text-xs text-muted-foreground">{t("session.review.binary")}</p>;
  const lines = file.edits.reduce((n, e) => n + e.hunks.reduce((m, h) => m + h.lines.length, 0), 0);
  if (lines === 0) return <p className="px-3 pb-2 text-xs text-muted-foreground">{t("session.review.noLines")}</p>;
  return <DiffBlock path={file.path} edits={file.edits} />;
}
