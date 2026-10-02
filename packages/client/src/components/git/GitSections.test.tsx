/**
 * The Summary card's git sections, as a reader sees them (#1134).
 *
 * Two questions the card's own tests never asked: **whose** commits the Commits section lists, and
 * whether the Issues section ever claims an issue exists on a commit subject's say alone. Both are
 * answered from the rendered DOM over a scripted controller, so the assertions are about what a
 * person reads rather than about the model's return values.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { VcsCommit, VcsRemoteResultMsg, VcsSummaryResultMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { GitSections } from "./GitSections.js";
import { resetGitView } from "./useGitView.js";

function commit(n: number): VcsCommit {
  const sha = String(n).padStart(2, "0").repeat(20);
  return { sha, shortSha: sha.slice(0, 7), subject: `commit ${n}`, author: "a", at: "2026-10-02T00:00:00Z" };
}

const BRANCH = Array.from({ length: 10 }, (_, i) => commit(10 - i));

function renderGit(repo: Record<string, unknown>, remote: Partial<VcsRemoteResultMsg> = {}) {
  resetGitView();
  const store = createSessionStore();
  const controller = {
    readVcsSummary: vi.fn(async (): Promise<VcsSummaryResultMsg> => ({
      type: "vcs.summary.result",
      requestId: "r",
      sessionId: "s",
      repo: { repoName: "r", root: "/r", branch: "main", isWorktree: false, changes: [], commits: BRANCH, ...repo } as never,
    })),
    readVcsRemote: vi.fn(async (): Promise<VcsRemoteResultMsg> => ({
      type: "vcs.remote.result",
      requestId: "r",
      sessionId: "s",
      github: { owner: "o", repo: "r" },
      prs: [],
      ...remote,
    })),
  };
  return render(
    <AppProvider value={{ store, controller } as never}>
      <GitSections sessionId="s" />
    </AppProvider>,
  );
}

function commitsSection(): HTMLElement {
  return document.querySelector<HTMLElement>("[data-summary-section='git-commits']")!;
}

afterEach(() => resetGitView());

describe("the Commits section", () => {
  /** **The owner's case.** Ten on the branch, two by this chat: two rows, titled as the chat's. */
  it("lists only the commits this chat made, and keeps the branch behind a disclosure", async () => {
    renderGit({ sessionCommits: [commit(7), commit(4)], sessionCommitsComplete: true });
    await waitFor(() => expect(screen.getAllByTestId("summary-git-session-commit")).toHaveLength(2));
    const section = commitsSection();
    expect(within(section).getByText("Commits by this chat")).toBeTruthy();
    expect(screen.getAllByTestId("summary-git-session-commit").map((row) => row.textContent)).toEqual([
      expect.stringContaining("commit 7"),
      expect.stringContaining("commit 4"),
    ]);
    // The branch's history is not on screen until asked for, and then it is all of it.
    expect(screen.queryAllByTestId("summary-git-commit")).toHaveLength(0);
    const disclosure = screen.getByTestId("summary-git-branch-history");
    expect(disclosure.getAttribute("aria-expanded")).toBe("false");
    expect(disclosure.textContent).toBe("Branch history (10 commits)");
    fireEvent.click(disclosure);
    expect(screen.getAllByTestId("summary-git-commit").length).toBeGreaterThan(0);
    expect(screen.queryByTestId("summary-git-session-commits-partial")).toBeNull();
  });

  /** None by this chat is said in words — never by showing the branch in its place. */
  it("says so when this chat made no commits, rather than showing the branch", async () => {
    renderGit({ sessionCommits: [], sessionCommitsComplete: true });
    await waitFor(() => expect(screen.getByTestId("summary-git-no-session-commits")).toBeTruthy());
    expect(screen.getByTestId("summary-git-no-session-commits").textContent).toBe(
      "This chat has not committed on this branch",
    );
    expect(screen.queryAllByTestId("summary-git-commit")).toHaveLength(0);
    expect(screen.queryAllByTestId("summary-git-session-commit")).toHaveLength(0);
  });

  it("says when the chat's record was not read to its start", async () => {
    renderGit({ sessionCommits: [commit(9)], sessionCommitsComplete: false });
    await waitFor(() => expect(screen.getByTestId("summary-git-session-commits-partial")).toBeTruthy());
  });

  /** **An empty list is not proof unless the search was exhaustive.** With a partial search the
   *  sentence is "none were found", never "this chat has not committed". */
  it("does not claim the chat has not committed when the search was partial", async () => {
    renderGit({ sessionCommits: [], sessionCommitsComplete: false });
    await waitFor(() => expect(screen.getByTestId("summary-git-no-session-commits")).toBeTruthy());
    expect(screen.getByTestId("summary-git-no-session-commits").textContent).toBe(
      "No commits by this chat were found",
    );
    expect(screen.getByTestId("summary-git-session-commits-partial")).toBeTruthy();
  });

  /** **A flag the wire did not carry is not an affirmative answer.** `sessionCommits` without
   *  `sessionCommitsComplete` (the field is optional) must not read as "the search was exhaustive". */
  it("does not read an absent completeness flag as proof the chat never committed", async () => {
    renderGit({ sessionCommits: [] });
    await waitFor(() => expect(screen.getByTestId("summary-git-no-session-commits")).toBeTruthy());
    expect(screen.getByTestId("summary-git-no-session-commits").textContent).toBe(
      "No commits by this chat were found",
    );
    expect(screen.getByTestId("summary-git-session-commits-partial")).toBeTruthy();
  });

  /** An older daemon cannot say whose they are: the branch's list, under a title that is not "this chat". */
  it("falls back to the branch's history, titled as the branch's, when the daemon could not say", async () => {
    renderGit({});
    await waitFor(() => expect(screen.getAllByTestId("summary-git-commit").length).toBeGreaterThan(0));
    const section = commitsSection();
    expect(within(section).getByText("Commits")).toBeTruthy();
    expect(within(section).queryByText("Commits by this chat")).toBeNull();
    expect(screen.queryByTestId("summary-git-branch-history")).toBeNull();
  });
});

describe("the Issues section", () => {
  /** Confirmed issues only, with their state; titled for where they came from. */
  it("lists the issues the forge confirmed among the commits' references", async () => {
    renderGit({}, {
      referencedNumbers: [1134, 1061],
      issues: [{ number: 1134, title: "show this chat's commits", url: "https://github.com/o/r/issues/1134", state: "OPEN" }],
    });
    await waitFor(() => expect(screen.getAllByTestId("summary-git-issue")).toHaveLength(1));
    const section = document.querySelector<HTMLElement>("[data-summary-section='git-issues']")!;
    expect(within(section).getByText("Issues referenced by commits")).toBeTruthy();
    const row = screen.getByTestId("summary-git-issue");
    expect(row.getAttribute("data-number")).toBe("1134");
    expect(row.getAttribute("data-state")).toBe("open");
    // #1061 was referenced and is not an issue (a pull request): not drawn, not as a reference either.
    expect(screen.queryAllByTestId("summary-git-reference")).toHaveLength(0);
    expect(screen.queryByTestId("summary-git-references-unchecked")).toBeNull();
  });

  /** **Without `gh`, nothing is called an issue.** Numbers, titled as references, with the caveat. */
  it("shows unchecked numbers as references when the forge could not be asked", async () => {
    renderGit({}, {
      prs: undefined,
      unavailable: "gh is not available on this machine",
      referencedNumbers: [12, 40],
      issuesUnavailable: "gh is not available on this machine",
    });
    await waitFor(() => expect(screen.getAllByTestId("summary-git-reference")).toHaveLength(2));
    const section = document.querySelector<HTMLElement>("[data-summary-section='git-issues']")!;
    expect(within(section).getByText("References in commits")).toBeTruthy();
    expect(within(section).queryByText("Issues referenced by commits")).toBeNull();
    expect(screen.queryAllByTestId("summary-git-issue")).toHaveLength(0);
    expect(screen.getByTestId("summary-git-references-unchecked").textContent).toContain("GitHub could not be asked");
  });

  it("draws nothing when no commit references a number", async () => {
    renderGit({}, { issues: [], referencedNumbers: undefined });
    await waitFor(() => expect(screen.getByTestId("summary-git-branch")).toBeTruthy());
    expect(document.querySelector("[data-summary-section='git-issues']")).toBeNull();
  });

  /** The forge's `url` is an unvalidated string; a non-http one is never handed to the OS. */
  it("does not make a row openable for a non-http url", async () => {
    renderGit({}, {
      referencedNumbers: [5],
      issues: [{ number: 5, title: "hostile", url: "javascript:alert(1)", state: "OPEN" }],
    });
    await waitFor(() => expect(screen.getByTestId("summary-git-issue")).toBeTruthy());
    expect(screen.getByTestId("summary-git-issue").tagName).toBe("LI");
  });
});

describe("the Branch section", () => {
  /**
   * **The owner's "0 up 62 down" (#1157).** The number is right; what was missing is what it is a
   * number *about*. `↓62` against an unnamed comparand reads as a wrong figure on a checkout the
   * reader believes is current; against `origin/main` it reads as a fact they can act on.
   */
  it("names what ahead/behind is measured against", async () => {
    renderGit({ upstream: "origin/main", ahead: 0, behind: 62 });
    await waitFor(() => expect(screen.getByTestId("summary-git-divergence")).toBeTruthy());
    const divergence = screen.getByTestId("summary-git-divergence");
    expect(divergence.textContent).toContain("62");
    expect(divergence.textContent).toContain("origin/main");
    // The tooltip names it in full even when the row truncates.
    expect(divergence.getAttribute("title")).toBe("origin/main");
  });

  /** No upstream is an answer, not a divergence against a default branch the checkout may not share. */
  it("says `no upstream` and draws no divergence when the branch tracks nothing", async () => {
    renderGit({ branch: "feature/x", upstream: undefined, ahead: undefined, behind: undefined });
    await waitFor(() => expect(screen.getByTestId("summary-git-branch")).toBeTruthy());
    expect(screen.queryByTestId("summary-git-divergence")).toBeNull();
    // The sentence survives for a screen reader on the row itself rather than being dropped.
    expect(screen.getByTestId("summary-git-branch").getAttribute("aria-label")).toContain("no upstream");
  });
});

describe("the Git group", () => {
  /**
   * **The owner's fourth item (#1157).** Branch, commits and changes are one collapsible section
   * rather than three top-level ones, and the inner sections keep their own ids and folds.
   */
  it("groups the branch, the commits and the changes under one foldable title", async () => {
    renderGit({ upstream: "origin/main", ahead: 1, behind: 0 });
    await waitFor(() => expect(screen.getByTestId("summary-git-divergence")).toBeTruthy());
    const group = document.querySelector<HTMLElement>("[data-summary-group='git']")!;
    expect(group).toBeTruthy();
    // All three are inside the group, not siblings of it.
    for (const id of ["git-branch", "git-commits", "git-changes"]) {
      expect(group.querySelector(`[data-summary-section='${id}']`)).toBeTruthy();
    }
    // Folding the group hides all three at once, and the fold is remembered by the group's id.
    fireEvent.click(group.querySelector("[data-testid='summary-group-toggle']")!);
    expect(group.getAttribute("data-folded")).toBe("");
    for (const id of ["git-branch", "git-commits", "git-changes"]) {
      expect(group.querySelector(`[data-summary-section='${id}']`)).toBeNull();
    }
  });

  /** The forge's sections are not git's: they stay outside and are never hidden by the group's fold. */
  it("leaves the pull requests and issues outside the group", async () => {
    renderGit({ upstream: "origin/main" }, {
      referencedNumbers: [5],
      issues: [{ number: 5, title: "an issue", url: "https://example.test/5", state: "OPEN" }],
      prs: [{ number: 7, title: "a PR", url: "https://example.test/7" }],
    });
    await waitFor(() => expect(screen.getByTestId("summary-git-issue")).toBeTruthy());
    const group = document.querySelector<HTMLElement>("[data-summary-group='git']")!;
    expect(group.querySelector("[data-summary-section='git-issues']")).toBeNull();
    expect(group.querySelector("[data-summary-section='git-prs']")).toBeNull();
  });
});
