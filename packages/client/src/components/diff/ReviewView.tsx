import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronRight, GitBranch, Search } from "lucide-react";
import { useController, useSessionState } from "../../react/context.js";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { FOCUS_RING_FIELD, FOCUS_RING_INSET } from "../ui/focus.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuLabel,
} from "../ui/dropdown-menu.js";
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover.js";
import { relativeTime } from "../session-list.js";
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
import { useGitDiff, useGitSummary } from "../git/useGitView.js";
import { diffToFileDiffs, VCS_COMMIT_PREFIX, VCS_WORKTREE_PREFIX } from "../git/gitModel.js";
import { CommandPreviewView } from "./CommandPreview.js";
import { DisclosureBody } from "../ui/DisclosureBody.js";
import { FilePathTooltip, Tooltip } from "../ui/tooltip.js";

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
  const target = useReviewTarget(sessionId);
  const gitTarget = target.scope.kind === "diff" ? target.scope.target : "";
  const [menuOpened, setMenuOpened] = useState(false);
  const gitSummary = useGitSummary(sessionId, known && (menuOpened || gitTarget !== "") && typeof controller.readVcsSummary === "function").state;
  // Subscribed for as long as the tab is open, as `SessionPanel` is: a Review restored or kept open
  // without its chat would otherwise show a transcript nobody is receiving. Counted by the
  // controller, so the chat and the Review attaching together is one subscription.
  useEffect(() => {
    if (!known) return;
    controller.attach(sessionId);
    return () => controller.detach(sessionId);
  }, [controller, sessionId, known]);
  const git = useGitDiff(sessionId, gitTarget, gitTarget !== "", target.nonce);
  const resolved = useMemo(() => resolveScope(edits, target.scope), [edits, target.scope]);
  const value = resolved.value;
  // The daemon's answer when it has one; the resolved (empty) list while it is still coming, so the
  // header counts do not jump when it lands.
  const files = useMemo(
    () => (gitTarget === "" ? resolved.files : git.result === undefined ? resolved.files : diffToFileDiffs(git.result)),
    [gitTarget, resolved.files, git.result],
  );
  const sum = useMemo(() => totals(files), [files]);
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
    if (target.scope.kind === "last") return t("session.review.lastTurn");
    if (value === "session") return t("session.review.wholeSession");
    if (value.startsWith("tool:")) return t("session.review.toolCall");
    // A git target, said in words: `worktree:src/app.ts` is the file's uncommitted changes;
    // `commit:<sha>` is that commit's own message, which the answer carries.
    if (gitTarget === "uncommitted:" || gitTarget.startsWith(VCS_WORKTREE_PREFIX)) return t("session.review.uncommitted");
    if (gitTarget === "staged:") return t("session.review.staged");
    if (gitTarget === "unstaged:") return t("session.review.unstaged");
    if (gitTarget.startsWith(VCS_COMMIT_PREFIX)) return t("session.review.committed");
    if (gitTarget.startsWith("branch:")) return t("session.review.branch");
    const key = value.slice("turn:".length);
    if (key === lastKey) return t("session.review.lastTurn");
    const turn = edits.turns.find((x) => x.key === key);
    return t("session.review.turn", { number: turn?.number ?? 0 });
  })();

  const choose = (next: string) => {
    if (next === "last") setReviewTarget(sessionId, { scope: { kind: "last" } });
    else if (next === "session") setReviewTarget(sessionId, { scope: { kind: "session" } });
    else if (next.startsWith("turn:")) setReviewTarget(sessionId, { scope: { kind: "turn", key: next.slice(5) } });
    else if (next.startsWith("diff:")) setReviewTarget(sessionId, { scope: { kind: "diff", target: next.slice(5) } });
  };
  const turns = useMemo(() => [...edits.turns].reverse(), [edits.turns]);
  const repo = gitSummary.repo;
  const refs = repo?.comparisonRefs;
  const current = repo?.branch ? "refs/heads/" + repo.branch : "HEAD";
  const head = refs?.includes(current) ? current : "HEAD";
  const defaultBranch = ["branch", repo?.comparisonBase ?? refs?.find((ref) => ref !== head) ?? "HEAD", head].join(":");
  const comparison = gitTarget.startsWith("branch:") ? gitTarget.split(":") : undefined;
  const commits = useMemo(
    () => [...new Map([...(repo?.commits ?? []), ...(repo?.sessionCommits ?? [])].map((commit) => [commit.sha, commit])).values()]
      .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
    [repo?.commits, repo?.sessionCommits],
  );
  const selected = comparison ? "diff:branch"
    : target.scope.kind === "last" || (lastKey !== undefined && value === "turn:" + lastKey) ? "last" : value;
  const branchChoice = comparison === undefined ? "diff:" + defaultBranch : "diff:branch";
  const branchBase = comparison?.[1];
  const branchHead = comparison?.[2];
  const compare = (base: string, headRef: string) => choose("diff:" + ["branch", base, headRef].join(":"));

  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-foreground" data-review-view={sessionId}>
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-divider px-3 py-1.5 text-xs">
        <div className="inline-flex shrink-0 items-center gap-1 rounded-full border border-divider p-0.5 pr-2">
        <DropdownMenu onOpenChange={(open) => { if (open) setMenuOpened(true); }}>
          <DropdownMenuTrigger
            aria-label={t("session.review.scopeAria")}
            className={cn("inline-flex h-7 items-center gap-1 rounded-full bg-accent/60 px-2.5 font-medium hover:bg-accent", FOCUS_RING_INSET)}
            data-review-scope=""
            data-review-git-scope={gitTarget || undefined}
          >
            {scopeLabel}
            <ChevronDown aria-hidden className="h-3.5 w-3.5 text-muted-foreground" />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-48">
            <DropdownMenuRadioGroup value={selected} onValueChange={choose}>
              <DropdownMenuRadioItem indicator="check-end" value="last">{t("session.review.lastTurn")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
              <DropdownMenuSub>
                <DropdownMenuSubTrigger>{t("session.review.turns")}</DropdownMenuSubTrigger>
                <DropdownMenuSubContent side="left" align="start" className="max-h-[min(24rem,var(--available-height))] w-80 max-w-[calc(100vw-1rem)]">
                  <DropdownMenuRadioGroup value={value} onValueChange={choose}>
                    {turns.map((turn) => (
                      <DropdownMenuRadioItem key={turn.key} value={"turn:" + turn.key} className="gap-2">
                        <span className="shrink-0 font-medium">{t("session.review.turn", { number: turn.number })}</span>
                        <span className="min-w-0 flex-1 truncate text-muted-foreground">{turn.prompt}</span>
                        <DiffCounts added={turn.added} removed={turn.removed} />
                      </DropdownMenuRadioItem>
                    ))}
                    {turns.length > 0 && <DropdownMenuSeparator />}
                    <DropdownMenuRadioItem value="session">{t("session.review.wholeSession")}</DropdownMenuRadioItem>
                  </DropdownMenuRadioGroup>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            <DropdownMenuSeparator />
            <DropdownMenuRadioGroup value={selected} onValueChange={choose}>
              <DropdownMenuRadioItem indicator="check-end" disabled={!refs} value="diff:uncommitted:">{t("session.review.uncommittedScope")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem indicator="check-end" disabled={!refs} value="diff:unstaged:">{t("session.review.unstaged")}</DropdownMenuRadioItem>
              <DropdownMenuRadioItem indicator="check-end" disabled={!refs} value="diff:staged:">{t("session.review.staged")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{t("session.review.committed")}</DropdownMenuSubTrigger>
              <DropdownMenuSubContent side="left" align="start" className="max-h-[min(20rem,var(--available-height))] w-[28rem] max-w-[calc(100vw-1rem)]">
                <DropdownMenuRadioGroup value={selected} onValueChange={choose}>
                  {commits.length ? commits.map((commit) => (
                    <DropdownMenuRadioItem indicator="check-end" key={commit.sha} value={"diff:" + VCS_COMMIT_PREFIX + commit.sha}>
                      <Tooltip label={commit.subject} anchorClassName="min-w-0 flex-1">
                        <span className="min-w-0 flex-1 truncate">{commit.subject || commit.shortSha}</span>
                      </Tooltip>
                      <Tooltip label={commit.at} anchorClassName="shrink-0">
                        <span className="shrink-0 text-xs text-muted-foreground">{relativeTime(commit.at)}</span>
                      </Tooltip>
                    </DropdownMenuRadioItem>
                  )) : <DropdownMenuLabel>{t(gitSummary.load === "loading" ? "summary.git.loading" : "session.review.noCommits")}</DropdownMenuLabel>}
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuRadioGroup value={selected} onValueChange={choose}>
              <DropdownMenuRadioItem indicator="check-end" disabled={!refs?.length} value={branchChoice}>{t("session.review.branch")}</DropdownMenuRadioItem>
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DiffCounts added={sum.added} removed={sum.removed} />
        </div>
        {branchBase && branchHead && <div data-review-compare="" className="flex min-w-0 items-center gap-1 rounded-full border border-divider p-0.5">
          <BranchPicker refs={refs ?? []} value={branchBase} label={t("session.review.baseBranch")} onPick={(base) => compare(base, branchHead)} />
          <ArrowRight aria-hidden className="size-3 shrink-0 text-muted-foreground" />
          <BranchPicker refs={refs ?? []} value={branchHead} label={t("session.review.headBranch")} onPick={(headRef) => compare(branchBase, headRef)} />
        </div>}
        <span className="ml-auto shrink-0 text-2xs text-muted-foreground">{t("session.review.fileCount", { count: files.length })}</span>
      </div>
      {/* `relative`, so it is its files' offset parent and `offsetTop` is a position in this list. */}
      {toolStatus !== undefined && (
        <p role="status" className="shrink-0 border-b border-divider px-3 py-1.5 text-xs text-warn">
          {toolStatus === "failed" ? t("session.review.toolFailed") : t("session.review.toolPending")}
        </p>
      )}
      {gitTarget !== "" && git.result?.truncated && <p role="status" className="shrink-0 border-b border-divider px-3 py-1.5 text-xs text-warn">{t("session.review.partialDiff")}</p>}
      <div ref={listRef} className="relative min-h-0 flex-1 overflow-y-auto" data-review-files="" data-review-source={gitTarget === "" ? "edits" : "git"}>
        {git.load === "loading" && gitTarget !== "" ? (
          <p data-testid="review-git-loading" className="p-4 text-xs text-muted-foreground">{t("summary.git.loading")}</p>
        ) : (git.error !== undefined || git.result?.error !== undefined) && gitTarget !== "" ? (
          <p data-testid="review-git-error" className="p-4 text-xs text-destructive">
            {t("summary.git.failed", { reason: git.error ?? git.result?.error ?? "" })}
          </p>
        ) : files.length === 0 ? (
          <p className="p-4 text-xs text-muted-foreground">{t(gitTarget ? "session.review.noGitChanges" : "session.review.empty")}</p>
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
                  <FilePathTooltip label={file.path} anchorClassName="min-w-0">
                    <span className="min-w-0 truncate font-mono">
                      <span className="text-muted-foreground">{dir}</span>
                      <span className="font-medium">{name}</span>
                    </span>
                  </FilePathTooltip>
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

function shortRef(ref: string) {
  return ref.replace(/^refs\/(heads|remotes)\//u, "");
}

function BranchPicker({ refs, value, label, onPick }: { refs: readonly string[]; value: string; label: string; onPick: (ref: string) => void }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement>(null);
  const matches = [...new Set([value, ...refs])].filter((ref) => shortRef(ref).toLowerCase().includes(query.trim().toLowerCase()));
  return <Popover open={open} onOpenChange={(next) => { setOpen(next); if (next) setQuery(""); }}>
    <Tooltip label={shortRef(value)} anchorClassName="min-w-0">
      <PopoverTrigger aria-label={label} className="inline-flex h-7 min-w-0 max-w-full items-center gap-1 rounded-full px-2.5 font-medium hover:bg-accent">
        <span className="truncate">{shortRef(value)}</span>
        <ChevronDown aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      </PopoverTrigger>
    </Tooltip>
    <PopoverContent align="end" initialFocus={search} className="w-72 max-w-[calc(100vw-1rem)] p-1.5" aria-label={label}>
      <label className="flex items-center gap-2 px-2 py-1.5">
        <Search aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        <input ref={search} value={query} onChange={(event) => setQuery(event.target.value)} placeholder={t("session.review.searchBranches")}
          aria-label={t("session.review.searchBranches")} className={cn("w-full rounded-sm bg-transparent text-sm", FOCUS_RING_FIELD)} />
      </label>
      <div className="max-h-64 overflow-y-auto scrollbar-monaco">
        {matches.length === 0 && <p className="px-2 py-1.5 text-xs text-muted-foreground">{t("session.review.noBranches")}</p>}
        {matches.map((ref) => (
          <Tooltip key={ref} label={ref} anchorClassName="block w-full">
            <button type="button" aria-pressed={ref === value}
              className={cn("flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent", FOCUS_RING_INSET)}
              onClick={() => { onPick(ref); setOpen(false); }}>
              <GitBranch aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{shortRef(ref)}</span>
              {ref === value && <Check aria-hidden className="size-3.5 shrink-0" />}
            </button>
          </Tooltip>
        ))}
      </div>
    </PopoverContent>
  </Popover>;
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
    <Tooltip label={label} anchorClassName="min-w-0 max-w-40 shrink">
      <span className={cn("min-w-0 truncate text-xs", tone)}>
        {label}
      </span>
    </Tooltip>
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
