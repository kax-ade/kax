/**
 * The shared git store (#1063): when it reads, when it re-reads, and what it does with a failure.
 *
 * Its own file because the module is stateful in a way the card's own tests cannot reach - the maps
 * are module-level and outlive a render, and the behaviours below are about *sequences* (a failure
 * then a retry, a target change then a render) rather than about one snapshot of the DOM. Five real
 * defects lived here and none of them was visible from the card's test.
 */

import { describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import { resetGitView, useGitDiff, useGitRemote, useGitSummary, visibleDiff, type DiffState } from "./useGitView.js";

/** A controller whose git reads are scripted, so a test can make one fail and the next succeed. */
function fakeController(over: Partial<Record<"readVcsSummary" | "readVcsRemote" | "readVcsDiff", unknown>> = {}) {
  const store = createSessionStore();
  return {
    store,
    controller: {
      readVcsSummary: vi.fn(async () => ({ type: "vcs.summary.result", requestId: "r", sessionId: "s", notRepo: true })),
      readVcsRemote: vi.fn(async () => ({ type: "vcs.remote.result", requestId: "r", sessionId: "s", unavailable: "no gh" })),
      readVcsDiff: vi.fn(async () => ({ type: "vcs.diff.result", requestId: "r", sessionId: "s", target: "t", files: [] })),
      ...over,
    } as never,
  };
}

function wrapper(controller: unknown, store: unknown) {
  return ({ children }: { children: React.ReactNode }) => (
    <AppProvider value={{ store, controller } as never}>{children}</AppProvider>
  );
}

const REPO = {
  repoName: "gear-cadre",
  root: "/repo",
  branch: "main",
  isWorktree: false,
  commits: [],
  changes: [],
};

describe("useGitSummary", () => {
  it("reads once on mount, and does not re-read on a re-render", async () => {
    resetGitView();
    const { controller, store } = fakeController({
      readVcsSummary: vi.fn(async () => ({ type: "vcs.summary.result", requestId: "r", sessionId: "s", repo: REPO })),
    });
    const { result, rerender } = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });

    await waitFor(() => expect(result.current.state.load).toBe("ready"));
    expect(result.current.state.repo?.branch).toBe("main");
    rerender();
    // The whole point of the module-level store: a re-render is not a new question.
    expect((controller as { readVcsSummary: ReturnType<typeof vi.fn> }).readVcsSummary).toHaveBeenCalledTimes(1);
  });

  /**
   * **The owner's "still shows all commits" (#1157).** The maps are module state and outlive the
   * page's daemon: a card first read against an engine that predates the session-scoped commits
   * (#1141) held the branch's history under "Commits", and nothing re-read after the engine was
   * replaced. A fresh mount revalidates now, so the answer follows the daemon.
   *
   * Falsified: without the forced revalidate the second mount leaves the stale answer on screen and
   * this fails on `branch` staying `old`.
   */
  it("revalidates on mount rather than holding an answer for the life of the page", async () => {
    resetGitView();
    const readVcsSummary = vi.fn(async () => ({ type: "vcs.summary.result", requestId: "r", sessionId: "s", repo: { ...REPO, branch: "old" } }));
    const { controller, store } = fakeController({ readVcsSummary });
    const first = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(first.result.current.state.repo?.branch).toBe("old"));
    // The engine changes underneath, as a dev restart does: the same session now answers differently.
    readVcsSummary.mockImplementation(async () => ({ type: "vcs.summary.result", requestId: "r", sessionId: "s", repo: { ...REPO, branch: "new" } }));
    first.unmount();
    const second = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });
    // The held answer paints first, then the revalidation replaces it.
    await waitFor(() => expect(second.result.current.state.repo?.branch).toBe("new"));
    expect(readVcsSummary).toHaveBeenCalledTimes(2);
  });

  /**
   * A revalidated summary that names **another branch** must not leave the previous branch's pull
   * requests on screen beside it (raised by an independent review). `prs[].branch` is the branch
   * `gh` answered for, so a mismatch is the one case that re-reads the remote -- and a match is not
   * a second `gh` call, which is the whole reason the remote is not forced on every mount.
   */
  it("re-reads the remote when the branch moved, and not when it did not", async () => {
    resetGitView();
    let branch = "main";
    const readVcsSummary = vi.fn(async () => ({ type: "vcs.summary.result", requestId: "r", sessionId: "s", repo: { ...REPO, branch } }));
    const readVcsRemote = vi.fn(async () => ({ type: "vcs.remote.result", requestId: "r", sessionId: "s", prs: [{ number: 1, title: "a PR", branch: "main", url: "https://example.test/1" }] }));
    const { controller, store } = fakeController({ readVcsSummary, readVcsRemote });
    // Both hooks, as the card mounts them: the remote read is `useGitRemote`'s.
    const useBoth = () => ({ summary: useGitSummary("s", true), remote: useGitRemote("s", true) });
    const first = renderHook(useBoth, { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(first.result.current.summary.state.repo?.branch).toBe("main"));
    await waitFor(() => expect(readVcsRemote).toHaveBeenCalledTimes(1));
    // The same branch: a remount revalidates the summary but does not pay for `gh` again.
    first.unmount();
    const same = renderHook(useBoth, { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(same.result.current.summary.state.load).toBe("ready"));
    await waitFor(() => expect(readVcsRemote).toHaveBeenCalledTimes(1));
    // Another branch: the held PRs are the old branch's, so the remote is re-read.
    branch = "feature/x";
    same.unmount();
    const moved = renderHook(useBoth, { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(moved.result.current.summary.state.repo?.branch).toBe("feature/x"));
    await waitFor(() => expect(readVcsRemote).toHaveBeenCalledTimes(2));
  });

  it("does not read at all when it is disabled", async () => {    resetGitView();
    const { controller, store } = fakeController();
    const { result } = renderHook(() => useGitSummary("s", false), { wrapper: wrapper(controller, store) });
    // A tick, so an effect that was going to run, would have.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((controller as { readVcsSummary: ReturnType<typeof vi.fn> }).readVcsSummary).not.toHaveBeenCalled();
    expect(result.current.state.load).toBe("idle");
  });

  /**
   * **A failure is not an answer to cache.** The way out of a failed read is closing and reopening
   * the card, and an earlier cut skipped every later load once one had finished - so a daemon that
   * was briefly unreachable left the section dead with no way to ask again.
   */
  it("retries after a failure rather than caching it for the session", async () => {
    resetGitView();
    const readVcsSummary = vi
      .fn()
      .mockRejectedValueOnce(new Error("daemon went away"))
      .mockResolvedValue({ type: "vcs.summary.result", requestId: "r", sessionId: "s", repo: REPO });
    const { controller, store } = fakeController({ readVcsSummary });

    const first = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(first.result.current.state.load).toBe("failed"));
    expect(first.result.current.state.error).toContain("daemon went away");
    first.unmount();

    // A second mount - the reader reopening the card - asks again.
    const second = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(second.result.current.state.load).toBe("ready"));
    expect(second.result.current.state.repo?.branch).toBe("main");
    expect(readVcsSummary).toHaveBeenCalledTimes(2);
  });

  it("re-reads the remote on refresh, so a branch switch cannot leave the old PRs", async () => {
    resetGitView();
    const readVcsRemote = vi.fn(async () => ({ type: "vcs.remote.result", requestId: "r", sessionId: "s", unavailable: "no gh" }));
    const { controller, store } = fakeController({ readVcsRemote });
    const { result } = renderHook(() => useGitSummary("s", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(result.current.state.load).toBe("ready"));

    const before = readVcsRemote.mock.calls.length;
    act(() => result.current.refresh());
    await waitFor(() => expect(readVcsRemote.mock.calls.length).toBeGreaterThan(before));
  });

  it("refuses to refresh when it is disabled", async () => {
    resetGitView();
    const { controller, store } = fakeController();
    const { result } = renderHook(() => useGitSummary("s", false), { wrapper: wrapper(controller, store) });
    act(() => result.current.refresh());
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((controller as { readVcsSummary: ReturnType<typeof vi.fn> }).readVcsSummary).not.toHaveBeenCalled();
  });
});

describe("useGitRemote", () => {
  it("carries github coordinates and the pull requests", async () => {
    resetGitView();
    const { controller, store } = fakeController({
      readVcsRemote: vi.fn(async () => ({
        type: "vcs.remote.result",
        requestId: "r",
        sessionId: "s",
        github: { owner: "AlayaGear", repo: "gear-cadre" },
        prs: [{ number: 1063, title: "the card", url: "https://example/1063" }],
      })),
    });
    const { result } = renderHook(() => useGitRemote("s", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(result.current.load).toBe("ready"));
    expect(result.current.github).toEqual({ owner: "AlayaGear", repo: "gear-cadre" });
    expect(result.current.prs?.[0]?.number).toBe(1063);
  });
});

describe("useGitDiff", () => {
  /**
   * **The answer carries the question it answers.**
   *
   * Asserted on {@link visibleDiff} rather than through the hook, because the hook cannot show the
   * frame this exists for: `act()` flushes the effect that clears the stale answer, so a hook test
   * reports green with the key check deleted - measured, which is why the decision is a function.
   */
  it("hands back a matching answer, and never a stale one", () => {
    const held: DiffState = {
      load: "ready",
      key: "s\u0000commit:aaa",
      result: { type: "vcs.diff.result", requestId: "a", sessionId: "s", target: "commit:aaa", files: [] },
    };
    // The question it answered: the result comes back.
    expect(visibleDiff(held, "s\u0000commit:aaa", "commit:aaa").result?.target).toBe("commit:aaa");

    // **Another question: the held result is withheld, and the pane is told it is fetching.**
    // Without this the render that first shows `commit:bbb` paints `commit:aaa`'s patch under its
    // label.
    const switched = visibleDiff(held, "s\u0000commit:bbb", "commit:bbb");
    expect(switched.result).toBeUndefined();
    expect(switched.load).toBe("loading");
    // A different *session* with the same target is a different question too.
    expect(visibleDiff(held, "other\u0000commit:aaa", "commit:aaa").result).toBeUndefined();

    // And with no target at all, nothing is claimed to be loading.
    expect(visibleDiff(held, "s\u0000", "").load).toBe("idle");
  });

  it("fetches a target, then another, and stops asking when the tab closes", async () => {
    resetGitView();
    const readVcsDiff = vi.fn(async (_sessionId: string, target: string) => ({
      type: "vcs.diff.result",
      requestId: target,
      sessionId: "s",
      target,
      files: [],
    }));
    const { controller, store } = fakeController({ readVcsDiff });
    const { result, rerender, unmount } = renderHook(({ target }) => useGitDiff("s", target, true), {
      initialProps: { target: "commit:aaa" },
      wrapper: wrapper(controller, store),
    });
    await waitFor(() => expect(result.current.result?.target).toBe("commit:aaa"));
    rerender({ target: "commit:bbb" });
    await waitFor(() => expect(result.current.result?.target).toBe("commit:bbb"));

    const asked = (controller as { readVcsDiff: ReturnType<typeof vi.fn> }).readVcsDiff.mock.calls.length;
    unmount();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // Nothing asks again after the pane is gone: a leak here reads as a daemon woken for a tab the
    // reader closed.
    expect((controller as { readVcsDiff: ReturnType<typeof vi.fn> }).readVcsDiff.mock.calls.length).toBe(asked);
  });

  it("asks for nothing when disabled or given no target", async () => {
    resetGitView();
    const { controller, store } = fakeController();
    renderHook(() => useGitDiff("s", "", true), { wrapper: wrapper(controller, store) });
    renderHook(() => useGitDiff("s", "commit:aaa", false), { wrapper: wrapper(controller, store) });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect((controller as { readVcsDiff: ReturnType<typeof vi.fn> }).readVcsDiff).not.toHaveBeenCalled();
  });

  it("surfaces a rejection as an error rather than throwing out of render", async () => {
    resetGitView();
    const { controller, store } = fakeController({
      readVcsDiff: vi.fn(async () => {
        throw new Error("this machine is not shared with you");
      }),
    });
    const { result } = renderHook(() => useGitDiff("s", "commit:aaa", true), { wrapper: wrapper(controller, store) });
    await waitFor(() => expect(result.current.load).toBe("failed"));
    expect(result.current.error).toContain("not shared with you");
  });
});
