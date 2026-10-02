/**
 * A session's git, as sections of the Summary card (#1063).
 *
 * **This file is the plugin boundary.** The owner asked for branch, worktree, commits, uncommitted
 * changes and (best-effort) issues and PRs beside the plan and the subagents; a separate agent is
 * deciding whether all of that belongs in a plugin instead. It is built so that the answer is a
 * *move* rather than a rewrite:
 *
 * - the whole feature is **one component taking a session id** (`GitSections`), with no prop the
 *   card has to compute and no import of the card's own code;
 * - it reads its data through **one hook pair** (`useGitSummary`/`useGitRemote`) over **one daemon
 *   command set** (`vcs.summary`/`vcs.diff`/`vcs.remote`), all in `useGitView.ts`;
 * - the presentation kit it shares with the card's other sections (`SectionKit.tsx`) is a plain
 *   module, not a card-internal component;
 * - it opens a diff through the same `openReview`/`reviewTarget` path the Review tab already uses,
 *   so a plugin could host it without the Review tab changing.
 *
 * Moving this into `plugins/` is therefore: lift `components/git/`, keep the two commands, and
 * render `GitSections` from a widget host instead of from `SummaryBody`. Nothing here reaches into
 * `SessionPanel`, the store's git slices or the theme beyond the tokens.
 *
 * # The session's commits, not the branch's (#1134)
 *
 * The Commits section leads with the commits **this chat made**, which the daemon reads off the
 * session's own transcript: a shell call that ran `git commit` (or `cherry-pick`/`revert`) and
 * whose output carries git's `[<branch> <sha>]` line. Not a time window, which would claim every
 * commit anyone made while the chat was open. The branch's own history stays one click away
 * under a disclosure, and is what the section falls back to - titled as the branch's - when the
 * daemon could not read the transcript at all.
 *
 * # Issues, and what they are not
 *
 * The owner asked for issues. Shown: the `#N` the branch's recent commit subjects reference, **as
 * the forge resolves them** - `gh` asks GitHub which numbers are issues, because a `#` names a pull
 * request as often as an issue, and only confirmed issues become rows. Where `gh` cannot answer, the
 * numbers are shown as *references* with a sentence saying nobody checked them. Mentions in the
 * transcript are not used: they may name any repository, and reading one as an issue is a guess.
 */

import { useState } from "react";
import { CircleDot, ExternalLink, FileDiff as FileDiffIcon, GitBranch, GitCommitHorizontal, Hash, RefreshCw } from "lucide-react";
import { useT } from "../../i18n/index.js";
import { cn } from "../../lib/utils.js";
import { platform } from "../../platform/index.js";
import { setReviewTarget } from "../../diff/reviewTarget.js";
import { buttonVariants } from "../ui/button.js";
import { FOCUS_RING } from "../ui/focus.js";
import { Overflow, Row, Section, SectionGroup } from "../summary/SectionKit.js";
import { commitTarget, issueRows, safeHttpUrl, worktreeTarget, type RepoView } from "./gitModel.js";
import type { VcsCommit } from "@cadre/protocol";
import { useGitRemote, useGitSummary, type GitRemoteState } from "./useGitView.js";

export interface GitSectionsProps {
  readonly sessionId: string
  /** Open one diff in the right panel. Defaults to the Review tab. */
  readonly onOpenDiff?: (sessionId: string, target: string) => void | Promise<void>
  /**
   * False for a pane that must not read the checkout (a read-only child, an archived session).
   * The sections then render nothing at all rather than a permanent "reading git…".
   */
  readonly enabled?: boolean
}

/**
 * The session's git, or nothing.
 *
 * Nothing is drawn for a folder that is not a repository, a subagent's own pane, or an archive read
 * in the page - a card in a scratch directory should not grow four sections saying "no git here".
 * A *refusal* or a `git` failure **is** shown, because that is a fact about the session the reader
 * may need to act on, and hiding it would make the card look like the feature is not implemented.
 */
export function GitSections({ sessionId, onOpenDiff = defaultOpenDiff, enabled = true }: GitSectionsProps) {
  const t = useT();
  const { state, refresh } = useGitSummary(sessionId, enabled);
  const remote = useGitRemote(sessionId, enabled && state.repo !== undefined);
  if (!enabled) return null;
  if (state.load === "loading" && state.repo === undefined) {
    return (
      <Section id="git-branch" title={t("summary.git.branchTitle")}>
        <p data-testid="summary-git-loading" className="px-1 pb-1 text-xs text-muted-foreground">
          {t("summary.git.loading")}
        </p>
      </Section>
    );
  }
  if (state.repo === undefined) {
    // Not a repo is an ordinary answer and draws nothing; a failure says what failed.
    if (state.error === undefined) return null;
    return (
      <Section id="git-branch" title={t("summary.git.branchTitle")}>
        <p data-testid="summary-git-error" className="px-1 pb-1 text-xs text-destructive">
          {t("summary.git.failed", { reason: state.error })}
        </p>
      </Section>
    );
  }
  return (
    <>
      {/*
        **One "Git" section** (owner, 2026-10-02: "branch + commits + changes should all belong to
        the 'Git' section ... and can be collapsed together"). The daemon answered with a repository,
        so the three session-git sections are drawn under one title that folds them away in a single
        press. Their own folds survive inside it.

        Issues and PRs stay outside the group: they are the forge's, best-effort, and they are
        already absent rather than empty when `gh` cannot answer -- under a "Git" title their absence
        would read as git being broken rather than as the forge being unreachable.
      */}
      <SectionGroup id="git" title={t("summary.git.groupTitle")}>
        <BranchSection repo={state.repo} onRefresh={refresh} />
        <CommitsSection repo={state.repo} sessionId={sessionId} onOpenDiff={onOpenDiff} />
        <ChangesSection repo={state.repo} sessionId={sessionId} onOpenDiff={onOpenDiff} />
      </SectionGroup>
      <RemoteSections remote={remote} />
      <IssuesSection remote={remote} />
    </>
  );
}

/**
 * `worktree:<path>` / `commit:<sha>` in the session's Review tab, which is one tab per session
 * (`diff/reviewTarget.ts`). Imported lazily like every other pane opener, so the git sections cost
 * nothing on a chat whose card is closed.
 */
function defaultOpenDiff(sessionId: string, target: string): Promise<void> {
  // The target first, then the tab: `openReviewEditor` opens or focuses the session's one Review
  // tab, and setting the target after it would show the previous diff for one frame.
  setReviewTarget(sessionId, { scope: { kind: "diff", target } });
  return import("../../workbench/reviewPane.js").then(({ openReviewEditor }) => openReviewEditor(sessionId));
}

/**
 * The branch line, ahead/behind, and the worktree's parent when the checkout is a linked one.
 *
 * # Ahead/behind is against the **upstream**, and now says so (#1157)
 *
 * `↑0 ↓62` on a checkout whose `main` is genuinely 62 commits behind `origin/main` is correct, and it
 * read as a bug because the row showed two bare numbers and nothing else: on a checkout the owner
 * believes is current, "62 down" invites the reading that the *number* is wrong (a stale ref, the
 * wrong base) rather than the reading that the local branch is behind its remote. The comparand was
 * only ever in the `aria-label`, so a sighted reader never saw "behind origin/main".
 *
 * Naming it on the line is the whole fix: the number becomes a fact about the checkout they can act
 * on (fetch, or pull), instead of an unexplained figure. It is **not** a re-definition of the
 * comparison -- see the daemon's `git_view.rs`, which compares against `@{upstream}` and nothing
 * else, and a branch with no upstream is still "no upstream" rather than a divergence against a
 * default branch the local checkout may not even share.
 */
function BranchSection({ repo, onRefresh }: { repo: RepoView; onRefresh: () => void }) {
  const t = useT();
  const branch = repo.branch === "" ? t("summary.git.detached", { sha: repo.detachedSha ?? "" }) : repo.branch;
  const divergence =
    repo.upstream === undefined
      ? t("summary.git.noUpstream")
      : t("summary.git.aheadBehindAgainst", {
          ahead: repo.ahead ?? 0,
          behind: repo.behind ?? 0,
          upstream: repo.upstream,
        });
  const aria =
    repo.upstream === undefined
      ? `${branch}, ${t("summary.git.noUpstream")}`
      : t("summary.git.aheadBehindAria", { ahead: repo.ahead ?? 0, behind: repo.behind ?? 0, upstream: repo.upstream });
  return (
    <Section
      id="git-branch"
      title={t("summary.git.branchTitle")}
      aside={
        <button
          type="button"
          data-testid="summary-git-refresh"
          aria-label={t("summary.git.refresh")}
          title={t("summary.git.refresh")}
          onClick={onRefresh}
          className={cn(
            buttonVariants({ variant: "ghost", size: "icon" }),
            "ml-auto h-5 w-5 shrink-0 text-muted-foreground hover:text-foreground [&_svg]:size-3",
            FOCUS_RING,
          )}
        >
          <RefreshCw aria-hidden />
        </button>
      }
    >
      <div data-testid="summary-git-branch" aria-label={aria} className="flex flex-col gap-0.5 px-1 pb-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <GitBranch aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          {/* The branch name is repository data, from git: text, never markup. */}
          <span className="min-w-0 truncate font-mono text-xs" title={repo.branch === "" ? undefined : repo.branch}>
            {branch}
          </span>
        </span>
        <span className="flex min-w-0 items-center gap-1.5 text-2xs text-muted-foreground">
          <span className="shrink-0" data-testid="summary-git-repo">{repo.repoName}</span>
          {repo.isWorktree ? (
            <span className="min-w-0 truncate" data-testid="summary-git-worktree" title={repo.mainRoot}>
              {t("summary.git.worktreeOf", { repo: repo.mainRoot === undefined ? repo.repoName : baseName(repo.mainRoot) })}
            </span>
          ) : null}
          {repo.upstream === undefined ? null : (
            <span className="min-w-0 truncate" data-testid="summary-git-divergence" title={repo.upstream}>
              {divergence}
            </span>
          )}
        </span>
      </div>
    </Section>
  );
}

/**
 * The commits this chat made, then the branch's history behind a disclosure (#1134).
 *
 * Three states, and each says what it is:
 *
 * - **The daemon read the transcript** (`sessionCommits` present): the section is "Commits by this
 *   chat", and its rows are exactly those - possibly none, which is said in words rather than by
 *   showing the branch instead. The branch's history is a folded disclosure underneath.
 * - **It could not** (an older daemon, a session with no transcript on the machine): the section
 *   is titled for what it then shows - the branch's commits - so nothing on screen claims they are
 *   this chat's.
 * - Either way, a click on a row opens that commit's diff in the Review tab.
 */
function CommitsSection({
  repo,
  sessionId,
  onOpenDiff,
}: {
  repo: RepoView
  sessionId: string
  onOpenDiff: (sessionId: string, target: string) => void | Promise<void>
}) {
  const t = useT();
  const [showBranch, setShowBranch] = useState(false);
  const row = (commit: VcsCommit, testId: string) => (
    <Row
      key={commit.sha}
      testId={testId}
      data={{ sha: commit.sha }}
      title={t("summary.git.openCommit", { sha: commit.shortSha, subject: commit.subject })}
      onOpen={() => void onOpenDiff(sessionId, commitTarget(commit.sha))}
    >
      <GitCommitHorizontal aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate" title={commit.subject}>{commit.subject}</span>
      <span className="shrink-0 font-mono text-2xs text-muted-foreground">{commit.shortSha}</span>
    </Row>
  );
  const branchList = repo.commits.length === 0 ? (
    <p data-testid="summary-git-no-commits" className="px-1 pb-1 text-xs text-muted-foreground">
      {t("summary.git.noCommits")}
    </p>
  ) : (
    <Overflow items={[...repo.commits]} render={(commit) => row(commit, "summary-git-commit")} />
  );

  if (repo.sessionCommits === undefined) {
    // The daemon could not say which are this chat's, so the title says whose they are.
    return (
      <Section id="git-commits" title={t("summary.git.commitsTitle")}>
        {branchList}
      </Section>
    );
  }
  const mine = repo.sessionCommits;
  return (
    <Section id="git-commits" title={t("summary.git.sessionCommitsTitle")}>
      {mine.length === 0 ? (
        /*
          **"Has not committed" is a claim the search has to have earned.** `sessionCommitsComplete`
          is the daemon saying it read the whole transcript *and* walked the branch to its end; when
          it is false an empty list means only that nothing was *found*, and saying otherwise is the
          confident wrong answer this section exists to avoid.
        */
        <p data-testid="summary-git-no-session-commits" className="px-1 pb-1 text-xs text-muted-foreground">
          {repo.sessionCommitsComplete ? t("summary.git.noSessionCommits") : t("summary.git.noSessionCommitsFound")}
        </p>
      ) : (
        <Overflow items={[...mine]} render={(commit) => row(commit, "summary-git-session-commit")} />
      )}
      {repo.sessionCommitsComplete ? null : (
        <p data-testid="summary-git-session-commits-partial" className="px-1 pb-1 text-2xs text-muted-foreground">
          {t("summary.git.sessionCommitsPartial")}
        </p>
      )}
      {repo.commits.length === 0 ? null : (
        <>
          <button
            type="button"
            data-testid="summary-git-branch-history"
            aria-expanded={showBranch}
            onClick={() => setShowBranch((was) => !was)}
            className={cn("mt-0.5 rounded-sm px-1 text-xs text-muted-foreground hover:text-foreground", FOCUS_RING)}
          >
            {repo.commitsTruncated
              ? t("summary.git.branchHistoryTruncated", { count: repo.commits.length })
              : t("summary.git.branchHistory", { count: repo.commits.length })}
          </button>
          {showBranch ? branchList : null}
        </>
      )}
    </Section>
  );
}

/** The working tree's changed files; a click opens that file's uncommitted diff beside the chat. */
function ChangesSection({
  repo,
  sessionId,
  onOpenDiff,
}: {
  repo: RepoView
  sessionId: string
  onOpenDiff: (sessionId: string, target: string) => void | Promise<void>
}) {
  const t = useT();
  return (
    <Section id="git-changes" title={t("summary.git.changesTitle")}>
      {repo.changes.length === 0 ? (
        <p data-testid="summary-git-clean" className="px-1 pb-1 text-xs text-muted-foreground">
          {t("summary.git.clean")}
        </p>
      ) : (
        <Overflow
          items={[...repo.changes]}
          render={(change) => (
            <Row
              key={change.path}
              testId="summary-git-change"
              data={{ path: change.path, status: change.status }}
              title={t("summary.git.openChange", { name: baseName(change.path) })}
              onOpen={() => void onOpenDiff(sessionId, worktreeTarget(change.path))}
            >
              <FileDiffIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="min-w-0 flex-1 truncate">{baseName(change.path)}</span>
              <span className="shrink-0 font-mono text-2xs tabular-nums">
                {change.binary === true ? (
                  <span className="text-muted-foreground">{t("summary.git.binary")}</span>
                ) : change.added === undefined && change.removed === undefined ? null : (
                  <>
                    <span className="text-ok">+{change.added ?? 0}</span>{" "}
                    <span className="text-destructive">−{change.removed ?? 0}</span>
                  </>
                )}
              </span>
            </Row>
          )}
        />
      )}
    </Section>
  );
}

/**
 * Pull requests open on this branch, when `gh` could answer.
 *
 * The whole section is absent - not empty - when `gh` is missing, unauthenticated or failed,
 * because "no pull requests" and "we could not ask" are different sentences and only one of them
 * is something the reader can trust.
 */
function RemoteSections({ remote }: { remote: GitRemoteState }) {
  const t = useT();
  const prs = remote.prs ?? [];
  if (remote.github === undefined || remote.unavailable !== undefined) return null;
  if (prs.length === 0) return null;
  return (
    <Section id="git-prs" title={t("summary.git.prsTitle")}>
      <ul role="list">
        {prs.map((pr) => (
          <Row
            key={pr.url}
            testId="summary-git-pr"
            data={{ number: String(pr.number) }}
            title={t("summary.git.openLink", { title: pr.title })}
            onOpen={() => void platform.openExternal(pr.url).catch(() => undefined)}
          >
            <ExternalLink aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="min-w-0 flex-1 truncate">{pr.title}</span>
            <span className="shrink-0 font-mono text-2xs text-muted-foreground">#{pr.number}</span>
          </Row>
        ))}
      </ul>
    </Section>
  );
}

/**
 * The issues this branch's recent commits reference (#1134).
 *
 * Absent when no commit subject carries a `#N`. With `gh` able to answer, the rows are the issues
 * GitHub confirmed - a number that is a pull request, or that the repository does not have, is not
 * drawn. Without it, the numbers are drawn as references under a title that says so, with a line
 * saying they were not checked: the section never claims an issue exists on a commit subject's say.
 */
function IssuesSection({ remote }: { remote: GitRemoteState }) {
  const t = useT();
  if (remote.github === undefined) return null;
  const { rows, unchecked } = issueRows(remote);
  if (rows.length === 0) return null;
  return (
    <Section id="git-issues" title={t(unchecked ? "summary.git.referencesTitle" : "summary.git.issuesTitle")}>
      <ul role="list">
        {rows.map((row) => {
          if (row.kind === "reference") {
            return (
              <Row key={row.number} testId="summary-git-reference" data={{ number: String(row.number) }}>
                <Hash aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 flex-1 truncate font-mono text-xs">#{row.number}</span>
              </Row>
            );
          }
          const url = safeHttpUrl(row.url);
          const state = row.state === undefined ? undefined : row.state.toUpperCase() === "OPEN" ? "open" : row.state.toUpperCase() === "CLOSED" ? "closed" : undefined;
          return (
            <Row
              key={row.number}
              testId="summary-git-issue"
              data={{ number: String(row.number), ...(state === undefined ? {} : { state }) }}
              title={t("summary.git.openLink", { title: row.title })}
              onOpen={url === undefined ? undefined : () => void platform.openExternal(url).catch(() => undefined)}
            >
              <CircleDot aria-hidden className={cn("size-3.5 shrink-0", state === "open" ? "text-ok" : "text-muted-foreground")} />
              <span className="min-w-0 flex-1 truncate">{row.title}</span>
              {state === undefined ? null : (
                <span className="shrink-0 text-2xs text-muted-foreground">
                  {t(state === "open" ? "summary.git.issueOpen" : "summary.git.issueClosed")}
                </span>
              )}
              <span className="shrink-0 font-mono text-2xs text-muted-foreground">#{row.number}</span>
            </Row>
          );
        })}
      </ul>
      {unchecked ? (
        <p data-testid="summary-git-references-unchecked" className="px-1 pb-1 text-2xs text-muted-foreground">
          {t("summary.git.referencesUnchecked")}
        </p>
      ) : null}
    </Section>
  );
}

function baseName(path: string): string {
  const parts = path.split(/[/\\]/u).filter((part) => part !== "");
  return parts.at(-1) ?? path;
}
