/**
 * What a file link in a transcript does when it is clicked, hovered, and when it cannot work.
 *
 * Small and separate for the reason `mention-badge.test.tsx` states: the suite shards by file. The
 * host is injected whole rather than seeded into a store — every rule under test here is about the
 * *link*, and a fake host is a smaller fixture than a session, a machine and two projects.
 *
 * **The rule these exist for is that the machine decides what is a link**, so most of the cases
 * below are about a `stat` that says no: the path stays words, and nothing about it invites a
 * press. The exceptions — a tool call's own `file_path` — are at the bottom, where they can be read
 * as the deliberate handful they are.
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FileLink,
  FileLinkProvider,
  resetMachineHomes,
  resetVerifiedFiles,
  type FileLinkHost,
} from "./fileLinks.js";
import { parseFileRef, trustedFileRef, type FileRef } from "./filePaths.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { resetWorkbenchFileSystems, setWorkbenchFileSystems } from "../../workbench/services.js";

function hostWith(overrides: Partial<FileLinkHost> = {}): FileLinkHost {
  return {
    machineId: "m-1",
    machineName: "workstation",
    scope: {
      cwd: "/work/cadre",
      roots: [{ kind: "project", path: "/work/cadre" }],
      pathStyle: "posix",
    },
    open: vi.fn(async () => {}),
    stat: vi.fn(async () => true),
    ...overrides,
  };
}

function mount(text: string, host: FileLinkHost | undefined, unverified = false, target?: FileRef) {
  const fileRef = target ?? (unverified ? trustedFileRef(text) : parseFileRef(text));
  if (fileRef === undefined) throw new Error(`${text} is not a path by the grammar`);
  return render(
    <FileLinkProvider sessionId="s-1" host={host}>
      <FileLink target={fileRef} unverified={unverified}>
        {text}
      </FileLink>
    </FileLinkProvider>,
  );
}

/** The link, by the handle the component hangs on it. */
function link(container: HTMLElement): HTMLElement {
  const found = container.querySelector<HTMLElement>("[data-cadre-file-link]");
  if (!found) throw new Error("no file link rendered");
  return found;
}

function hasLink(container: HTMLElement): boolean {
  return container.querySelector("[data-cadre-file-link]") !== null;
}

beforeEach(() => {
  resetVerifiedFiles();
  resetMachineHomes();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("FileLink", () => {
  it("renders plain text when nothing could open the file", () => {
    // An archived conversation: no session in the store, so no machine to read from. A link that
    // could never open anything is worse than the text it replaced.
    const { container } = mount("src/App.tsx", undefined);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.textContent).toBe("src/App.tsx");
  });

  /**
   * **The owner's bug, in one case.** A path-shaped word the machine does not have is not a link:
   * no underline, no pointer, nothing to press and nothing to open.
   */
  it("renders a path the machine does not have as plain text, with nothing clickable", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const { container } = mount("src/gone.ts", host);
    expect(hasLink(container)).toBe(false);

    await waitFor(() => expect(host.stat).toHaveBeenCalled());
    // Waited for the answer, and the answer changed nothing: still prose.
    await act(async () => {});
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
    expect(container.textContent).toBe("src/gone.ts");
  });

  it("underlines a path only once the machine confirms it", async () => {
    let answer: (value: boolean | undefined) => void = () => {};
    const host = hostWith({
      stat: vi.fn(() => new Promise<boolean | undefined>((resolve) => { answer = resolve; })),
    });
    const { container } = mount("src/App.tsx", host);

    // Never a broken link and never a spinner: until the answer lands the text is just text.
    expect(hasLink(container)).toBe(false);
    expect(container.textContent).toBe("src/App.tsx");

    await act(async () => {
      answer(true);
    });
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre/src/App.tsx");
  });

  it("opens the resolved absolute path on the session's machine", async () => {
    const host = hostWith();
    const { container } = mount("src/App.tsx", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/App.tsx", undefined);
  });

  it("passes a line and column through to the editor", async () => {
    const host = hostWith();
    const { container } = mount("src/App.tsx:42:7", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/src/App.tsx", {
      line: 42,
      column: 7,
    });
  });

  it("marks a file outside the project, and says where it is", async () => {
    const { container } = mount("/tmp/scratch/report.md", hostWith());
    await waitFor(() => expect(hasLink(container)).toBe(true));
    const anchor = link(container);
    expect(anchor.getAttribute("data-cadre-file-scope")).toBe("outside");
    expect(anchor.querySelector("[data-cadre-file-outside]")).not.toBeNull();
    // The mark is only honest if it names the full path, folder and machine - "outside this project"
    // on its own tells the reader less than the path already did.
    const tooltipAnchor = anchor.closest("[data-tooltip-anchor]");
    expect(tooltipAnchor?.getAttribute("data-tooltip-label")).toContain("/tmp/scratch/report.md");
    expect(tooltipAnchor?.getAttribute("data-tooltip-label")).toContain("/tmp/scratch");
    expect(tooltipAnchor?.getAttribute("data-tooltip-label")).toContain("workstation");
    expect(anchor.getAttribute("title")).toBeNull();
  });

  it("leaves a file inside the project unmarked", async () => {
    const { container } = mount("src/App.tsx", hostWith());
    await waitFor(() => expect(hasLink(container)).toBe(true));
    const anchor = link(container);
    expect(anchor.getAttribute("data-cadre-file-scope")).toBe("cwd");
    expect(anchor.querySelector("[data-cadre-file-outside]")).toBeNull();
  });

  /**
   * The resolution order, made observable: a path that is not at the cwd but *is* inside a worktree
   * of the same project is a real file, and it is the one the link opens — not the cwd candidate
   * the writer did not mean. A single-root fixture cannot pose this, because the cwd is the root.
   */
  it("opens the candidate that exists, not the first one tried", async () => {
    const host = hostWith({
      scope: {
        cwd: "/work/cadre",
        roots: [{ kind: "worktree", path: "/work/cadre-feat" }],
        pathStyle: "posix",
      },
      stat: vi.fn(async (_machine: string, path: string) => path === "/work/cadre-feat/src/b.ts"),
    });
    const { container } = mount("src/b.ts", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    // Tried the cwd first, was told no, then found it in the worktree — and opens *that* path.
    expect(host.stat).toHaveBeenCalledWith("m-1", "/work/cadre/src/b.ts");
    expect(host.stat).toHaveBeenCalledWith("m-1", "/work/cadre-feat/src/b.ts");
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre-feat/src/b.ts");
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre-feat/src/b.ts", undefined);
  });

  it("stats once for the same path across repeats", async () => {
    const host = hostWith();
    const view = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await waitFor(() => expect(view.container.querySelectorAll("[data-cadre-file-link]")).toHaveLength(3));
    // One question for three links, and it stays one however many times they re-render.
    expect(host.stat).toHaveBeenCalledTimes(1);
  });

  /**
   * A reference resolves against the cwd *and* every root, and the misses are the common case. Asked
   * one at a time, a transcript of links is a transcript of round trips - 256 of them for the long
   * conversation this was measured on, seconds of blank underlines on a busy daemon.
   */
  it("asks about every candidate at once rather than one round trip after another", async () => {
    let inFlight = 0;
    let peak = 0;
    const host = hostWith({
      scope: {
        cwd: "/work/cadre",
        roots: [
          { kind: "worktree", path: "/work/a" },
          { kind: "worktree", path: "/work/b" },
          { kind: "project", path: "/work/c" },
        ],
        pathStyle: "posix",
      },
      stat: vi.fn(async (_machine: string, path: string) => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 5));
        inFlight -= 1;
        return path === "/work/c/src/b.ts";
      }),
    });
    const { container } = mount("src/b.ts", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    // Four candidates, one answer - and they overlapped instead of queueing.
    expect(host.stat).toHaveBeenCalledTimes(4);
    expect(peak).toBeGreaterThan(1);
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/c/src/b.ts");
  });

  it("never has more than a page's worth of stats in the air", async () => {
    let inFlight = 0;
    let peak = 0;
    const names = Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`);
    const host = hostWith({
      stat: vi.fn(async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return true;
      }),
    });
    const view = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        {names.map((name) => (
          <FileLink key={name} target={{ path: name }}>
            {name}
          </FileLink>
        ))}
      </FileLinkProvider>,
    );
    await waitFor(() => expect(view.container.querySelectorAll("[data-cadre-file-link]")).toHaveLength(names.length));
    // Every link is answered, and the pool kept the burst bounded rather than firing all 40.
    expect(host.stat).toHaveBeenCalledTimes(names.length);
    expect(peak).toBeLessThanOrEqual(8);
  });

  /**
   * The candidates are asked together, so they come back in whatever order they finish. The rule is
   * still the sequential one - **the first candidate in resolve order that exists** - and this is
   * the case that proves it: the later candidate answers first and is still not the answer.
   */
  it("keeps the earlier candidate when a later one answers first", async () => {
    const host = hostWith({
      scope: {
        cwd: "/work/cadre",
        roots: [
          { kind: "worktree", path: "/work/near" },
          { kind: "project", path: "/work/far" },
        ],
        pathStyle: "posix",
      },
      stat: vi.fn(async (_machine: string, path: string) => {
        // The *later* candidate is the quick one, so answering in completion order would pick it.
        if (path === "/work/cadre/src/b.ts") return false;
        if (path === "/work/far/src/b.ts") return true;
        await new Promise((resolve) => setTimeout(resolve, 20));
        return true;
      }),
    });
    const { container } = mount("src/b.ts", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/near/src/b.ts");
  });

  it("reports unknown for the whole probe when one candidate could not be asked", async () => {
    const host = hostWith({
      scope: {
        cwd: "/work/cadre",
        roots: [{ kind: "worktree", path: "/work/a" }],
        pathStyle: "posix",
      },
      stat: vi.fn(async (_machine: string, path: string) => {
        if (path === "/work/a/src/b.ts") return undefined;
        return false;
      }),
    });
    const { container } = mount("src/b.ts", host);
    // Neither linked (nothing confirmed) nor remembered as missing: the next reader asks again.
    await waitFor(() => expect(host.stat).toHaveBeenCalledTimes(2));
    expect(hasLink(container)).toBe(false);
    mount("src/b.ts", host);
    await waitFor(() => expect(host.stat).toHaveBeenCalledTimes(4));
  });

  it("does not blame the file when the stat itself fails", async () => {
    const host = hostWith({
      stat: vi.fn(async () => {
        throw new Error("transport died");
      }),
    });
    const { container } = mount("src/App.tsx", host);
    await act(async () => {});
    // An unknown answer leaves the text alone rather than turning it into a link that may not work;
    // nothing is cached as missing, so a later attempt can still succeed.
    expect(hasLink(container)).toBe(false);
    expect(host.stat).toHaveBeenCalledTimes(1);
  });

  it("does not mark a file missing when the daemon refuses to look", async () => {
    // `false` from `fileExists` means the file is not there. A refusal means it never looked — and
    // reporting that as missing would unlink a file the reader can see in the conversation.
    const host = hostWith({ stat: vi.fn(async () => undefined) });
    const { container } = mount("src/App.tsx", host);
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
    expect(container.textContent).toBe("src/App.tsx");
  });

  /**
   * The other half of the caching rule: a **negative** answer is remembered too, so a transcript
   * that names the same missing file twenty times asks once — and it is forgotten sooner than a
   * positive one, so a file the agent creates two messages later starts linking.
   */
  it("stops asking about a path it has already been told is missing", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const view = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/gone.ts" }}>src/gone.ts</FileLink>
        <FileLink target={{ path: "src/gone.ts" }}>src/gone.ts</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(view.container.querySelectorAll("[data-cadre-file-link]")).toHaveLength(0);
    expect(host.stat).toHaveBeenCalledTimes(1);
  });

  it("links a file that appears after the negative answer has expired", async () => {
    vi.useFakeTimers();
    let exists = false;
    const host = hostWith({
      stat: vi.fn(async () => exists),
    });
    const { container, rerender } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/new.ts" }}>src/new.ts</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
    expect(host.stat).toHaveBeenCalledTimes(1);

    // The agent writes it. Still plain, because the negative answer is what was remembered.
    exists = true;
    rerender(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/new.ts" }}>src/new.ts</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(1);
    expect(hasLink(container)).toBe(false);

    // Past the missing TTL, the next mount asks again and now finds it.
    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });
    rerender(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/new.ts" }}>src/new.ts</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(2);
    expect(hasLink(container)).toBe(true);
  });

  it("keeps a confirmed file linked without asking again", async () => {
    vi.useFakeTimers();
    const host = hostWith();
    const view = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(1);

    // Well past the missing TTL: a file that exists stays existing for much longer.
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    view.rerender(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(1);
    expect(view.container.querySelector("[data-cadre-file-link]")).not.toBeNull();
  });

  /**
   * **The TTL is a timer, not a hope.** Nothing about a transcript nobody is editing changes, so an
   * effect that only re-ran on a dependency change would never consult the clock again — and the
   * one case the shorter negative TTL exists for, a file the agent creates two messages later,
   * would never fire. No rerender in this case: time passes, and the link has to notice.
   */
  it("re-checks a missing file once its TTL passes, with no rerender in between", async () => {
    vi.useFakeTimers();
    let exists = false;
    const host = hostWith({ stat: vi.fn(async () => exists) });
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/new.ts" }}>src/new.ts</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
    expect(host.stat).toHaveBeenCalledTimes(1);

    exists = true;
    await act(async () => {
      vi.advanceTimersByTime(16_000);
    });
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(2);
    expect(hasLink(container)).toBe(true);
  });

  /**
   * The negative TTL is the only thing that expires on its own here, and a *positive* answer that
   * has expired must not blink the link out while it is re-checked — the reader would see a file
   * they were just told about turn back into prose for a frame.
   */
  it("does not unlink a confirmed file while re-checking it", async () => {
    vi.useFakeTimers();
    const host = hostWith();
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(hasLink(container)).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    expect(hasLink(container)).toBe(true);
  });

  /**
   * **A component reused across two targets must not wear the first one's answer.** React keys a
   * list by position, so a transcript that re-renders a link in the same slot hands this component a
   * new `target`; without the answer carrying its key, the second path would draw with the first
   * one's `absolute` — underlined, clickable, and opening the wrong file.
   */
  it("does not carry a confirmation across to a different target", async () => {
    const host = hostWith({ stat: vi.fn(async (_m, path) => path.endsWith("a.ts")) });
    const { container, rerender } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "a.ts" }}>a.ts</FileLink>
      </FileLinkProvider>,
    );
    await waitFor(() => expect(hasLink(container)).toBe(true));
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre/a.ts");

    rerender(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "b.ts" }}>b.ts</FileLink>
      </FileLinkProvider>,
    );
    // `b.ts` is not there, so it is prose — and it never wore `a.ts`'s path on the way.
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.textContent).toBe("b.ts");
    await act(async () => {});
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
  });

  /**
   * The cache key is the resolved question, not the spelling of it. Two sessions with different
   * working directories that both write `src/App.tsx` are asking about two different files, and a
   * cache that merged them would answer the second with the first's path.
   */
  it("does not share an answer between two working directories", async () => {
    const seen: string[] = [];
    const stat = vi.fn(async (_m: string, path: string) => {
      seen.push(path);
      return path === "/work/one/src/App.tsx";
    });
    const scopeOf = (cwd: string) => ({ cwd, roots: [{ kind: "project" as const, path: cwd }], pathStyle: "posix" as const });
    const first = render(
      <FileLinkProvider sessionId="s-1" host={hostWith({ scope: scopeOf("/work/one"), stat })}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await waitFor(() => expect(hasLink(first.container)).toBe(true));
    expect(link(first.container).getAttribute("data-cadre-file-link")).toBe("/work/one/src/App.tsx");

    const second = render(
      <FileLinkProvider sessionId="s-2" host={hostWith({ scope: scopeOf("/work/two"), stat })}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    // Asked about the second directory rather than answered out of the first's cache — and the
    // answer is its own, so the file only `one` has is prose here.
    expect(seen).toContain("/work/two/src/App.tsx");
    expect(second.container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(second.container.textContent).toBe("src/App.tsx");
  });

  /**
   * A directory is not a file and not a missing file either — `archive.ts/` is not the thing a link
   * opens, and reporting it as missing would be a claim the machine never made.
   */
  /**
   * **The re-check matters as much as the first check.** A file confirmed five minutes ago is
   * re-checked, and if the machine cannot be reached that time — a refusal, a transport error, a
   * machine briefly offline — the reader must keep the link they were shown. Only a *decided* miss
   * takes an underline away.
   */
  it("keeps a confirmed file linked when the re-check cannot find out", async () => {
    vi.useFakeTimers();
    let answer: boolean | undefined = true;
    const host = hostWith({ stat: vi.fn(async () => answer) });
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(hasLink(container)).toBe(true);

    // The re-check, past the positive TTL, comes back unknown rather than missing.
    answer = undefined;
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(2);
    expect(hasLink(container)).toBe(true);
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre/src/App.tsx");
  });

  it("does unlink a confirmed file once the re-check says it is really gone", async () => {
    vi.useFakeTimers();
    let answer: boolean | undefined = true;
    const host = hostWith({ stat: vi.fn(async () => answer) });
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(hasLink(container)).toBe(true);

    answer = false;
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
    expect(container.textContent).toBe("src/App.tsx");
  });

  /**
   * A cached answer's life is measured **from when it was learned**, not from when this mount read
   * it — otherwise scrolling a transcript back to a link would restart the clock, and a file the
   * agent wrote in between would never get its underline.
   */
  it("does not restart a cached answer's TTL on remount", async () => {
    vi.useFakeTimers();
    const host = hostWith({ stat: vi.fn(async () => false) });
    const view = (key: string) => (
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/gone.ts" }}>{key}</FileLink>
      </FileLinkProvider>
    );
    const first = render(view("gone.ts"));
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(1);
    first.unmount();

    // Fourteen seconds later, a fresh mount reads the same cached miss...
    await act(async () => {
      vi.advanceTimersByTime(14_000);
    });
    const second = render(view("gone.ts"));
    expect(host.stat).toHaveBeenCalledTimes(1);

    // ...and re-checks one second later, when the entry itself expires — not fifteen.
    await act(async () => {
      vi.advanceTimersByTime(1_500);
    });
    await act(async () => {});
    expect(host.stat).toHaveBeenCalledTimes(2);
    second.unmount();
  });

  /**
   * **A miss is not undone by a later unknown.** The re-check chain has three outcomes and two
   * timers, so this walks it: a **cached positive** is on screen (which is what makes the mount's
   * own closure carry an answer), a re-check confirms the miss so the link goes, and a later
   * re-check comes back unknown — where the link must *stay* gone. Reading the previous answer off
   * the mount closure rather than off the last settle answers with the cached positive here, and a
   * file the machine already denied comes back on screen.
   */
  it("does not resurrect a confirmed miss when a later re-check is unknown", async () => {
    vi.useFakeTimers();
    let answer: boolean | undefined = true;
    const host = hostWith({ stat: vi.fn(async () => answer) });
    const view = (
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>
    );
    // Populate the cache with a positive, then remount so the effect starts from it.
    const first = render(view);
    await act(async () => {});
    expect(hasLink(first.container)).toBe(true);
    first.unmount();

    const second = render(view);
    expect(hasLink(second.container)).toBe(true);

    answer = false;
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    await act(async () => {});
    expect(hasLink(second.container)).toBe(false);

    answer = undefined;
    await act(async () => {
      vi.advanceTimersByTime(20_000);
    });
    await act(async () => {});
    expect(vi.mocked(host.stat).mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(hasLink(second.container)).toBe(false);
    expect(second.container.textContent).toBe("src/App.tsx");
  });

  /**
   * A candidate the machine **denied** is not rescued by another candidate it merely could not ask
   * about. Otherwise a link confirmed at `A` would survive a re-check in which `A` itself came back
   * `false` and only the second candidate was unknown.
   */
  it("does not keep a shown path that its own re-check denied", async () => {
    vi.useFakeTimers();
    let phase: "ok" | "mixed" = "ok";
    const host = hostWith({
      scope: { cwd: "/work/cadre", roots: [{ kind: "worktree", path: "/work/feat" }], pathStyle: "posix" },
      stat: vi.fn(async (_m, path) => {
        if (phase === "ok") return true;
        // The shown candidate denies; the alternative cannot be asked about.
        return path.startsWith("/work/cadre") ? false : undefined;
      }),
    });
    const { container } = render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "src/App.tsx" }}>src/App.tsx</FileLink>
      </FileLinkProvider>,
    );
    await act(async () => {});
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre/src/App.tsx");

    phase = "mixed";
    await act(async () => {
      vi.advanceTimersByTime(6 * 60_000);
    });
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
  });

  it("renders a directory as prose rather than as a missing file", async () => {
    const host = hostWith({ stat: vi.fn(async () => undefined) });
    const { container } = mount("src/archive.ts", host);
    await act(async () => {});
    expect(hasLink(container)).toBe(false);
    expect(container.textContent).toBe("src/archive.ts");
  });

  it("asks the machine the session is on, not this one", async () => {
    // A remote session: the host carries the machine the conversation is on, and every stat and
    // every open goes there. Nothing here has a client-side fallback to fall back to.
    const host = hostWith({ machineId: "m-remote", machineName: "builder" });
    const { container } = mount("src/App.tsx", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    expect(host.stat).toHaveBeenCalledWith("m-remote", "/work/cadre/src/App.tsx");
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-remote", "/work/cadre/src/App.tsx", undefined);
  });

  it("says why an open failed rather than doing nothing visible", async () => {
    const host = hostWith({
      open: vi.fn(async () => {
        throw new Error("Could not read /work/cadre/src on this machine.");
      }),
    });
    const { container } = mount("src/App.tsx", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    fireEvent.click(link(container));
    await waitFor(() =>
      expect(link(container).closest("[data-tooltip-anchor]")?.getAttribute("data-tooltip-label")).toContain(
        "Could not read",
      ),
    );
  });

  it("shows a styled full-path tooltip on hover and keyboard focus without a duplicate native title", async () => {
    const { container } = mount("src/App.tsx:42", hostWith());
    await waitFor(() => expect(hasLink(container)).toBe(true));
    const anchor = link(container);
    expect(anchor.getAttribute("title")).toBeNull();
    const tooltipAnchor = anchor.closest("[data-tooltip-anchor]")!;
    expect(tooltipAnchor.getAttribute("data-tooltip-label")).toBe("/work/cadre/src/App.tsx:42");

    fireEvent.pointerEnter(tooltipAnchor);
    await waitFor(() =>
      expect(document.body.querySelector("[role=tooltip]")?.textContent).toBe("/work/cadre/src/App.tsx:42"),
    );

    fireEvent.pointerLeave(tooltipAnchor);
    await waitFor(() => expect(document.body.querySelector("[role=tooltip]")).toBeNull());

    // Keyboard focus (`:focus-visible`) opens the tooltip immediately without hovering.
    const origMatches = anchor.matches.bind(anchor);
    vi.spyOn(anchor, "matches").mockImplementation((sel) =>
      sel === ":focus-visible" ? true : origMatches(sel),
    );
    fireEvent.focus(anchor);
    expect(document.body.querySelector("[role=tooltip]")?.textContent).toBe("/work/cadre/src/App.tsx:42");
  });

  it("keeps the resolved full-path tooltip when a file does not exist", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const { container } = render(
      <FileLinkProvider sessionId="s-missing-tooltip" host={host}>
        <FileLink target={{ path: "src/deleted.ts", line: 9 }} fallbackTooltip="src/deleted.ts:9">
          deleted.ts
        </FileLink>
      </FileLinkProvider>,
    );
    await waitFor(() => expect(host.stat).toHaveBeenCalled());
    expect(hasLink(container)).toBe(false);
    const tooltipAnchor = container.querySelector("[data-tooltip-anchor]")!;
    expect(tooltipAnchor.getAttribute("data-tooltip-label")).toBe("/work/cadre/src/deleted.ts:9");
    expect(container.textContent).toBe("deleted.ts");
  });

  it("renders a path it cannot resolve as text", () => {
    // No cwd, and a relative path: there is no base to join it to, and the daemon refuses a path
    // that is not fully qualified. Guessing one is exactly what that refusal exists to prevent.
    const host = hostWith({ scope: { cwd: "", roots: [], pathStyle: "posix" } });
    const { container } = mount("src/App.tsx", host);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(container.textContent).toBe("src/App.tsx");
  });

  it("resolves a home-relative path against the machine's home", async () => {
    const host = hostWith({ scope: { cwd: "/work/cadre", roots: [], home: "/home/me" } });
    const { container } = mount("~/.cadre/config.json", host);
    await waitFor(() => expect(hasLink(container)).toBe(true));
    expect(host.stat).toHaveBeenCalledWith("m-1", "/home/me/.cadre/config.json");
  });

  it("leaves a home-relative path alone when the home is not known", () => {
    const host = hostWith({ scope: { cwd: "/work/cadre", roots: [] } });
    const { container } = mount("~/.cadre/config.json", host);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
    expect(host.stat).not.toHaveBeenCalled();
  });

  /**
   * **The deliberate exception.** A tool call's own `file_path` is not a reading of prose — the
   * vendor's schema named the file the tool acted on — so it links whether or not this machine can
   * be asked. An agent writing into a path this client cannot stat is exactly when the reader most
   * wants to look, and a check that takes the underline away would hide it.
   */
  it("links an authoritative tool-call path even when the check fails", async () => {
    const host = hostWith({
      stat: vi.fn(async () => {
        throw new Error("transport died");
      }),
    });
    const { container } = mount("scripts/build", host, true);
    expect(link(container).getAttribute("data-cadre-file-link")).toBe("/work/cadre/scripts/build");
    expect(link(container).hasAttribute("data-cadre-file-unverified")).toBe(true);
    // And it is not asked about at all: the answer would not change the rendering.
    expect(host.stat).not.toHaveBeenCalled();
  });

  it("links an authoritative path the machine says is missing", async () => {
    const host = hostWith({ stat: vi.fn(async () => false) });
    const { container } = mount("scripts/build", host, true);
    expect(hasLink(container)).toBe(true);
    fireEvent.click(link(container));
    expect(host.open).toHaveBeenCalledWith("m-1", "/work/cadre/scripts/build", undefined);
  });

  it("still renders an authoritative path as prose with no machine behind it", () => {
    const { container } = mount("scripts/build", undefined, true);
    expect(container.querySelector("[data-cadre-file-link]")).toBeNull();
  });
});

describe("FileLinkProvider", () => {
  it("hands the host to every link below it", async () => {
    const host = hostWith();
    render(
      <FileLinkProvider sessionId="s-1" host={host}>
        <FileLink target={{ path: "a.ts" }}>a.ts</FileLink>
        <FileLink target={{ path: "b.ts" }}>b.ts</FileLink>
      </FileLinkProvider>,
    );
    await waitFor(() => expect(screen.getAllByRole("button")).toHaveLength(2));
  });

  /**
   * **A share grant is not a home directory.** `fs.roots` answers with the daemon user's home for an
   * owner, but with the caller's *first grant* for a scoped caller — and expanding `~/.cadre/x.json`
   * to `/srv/project/x.json` would confirm and open an unrelated file that merely sits there, with
   * all the confidence of a right answer. The response says which it is, and this drives the real
   * provider over a store so the `scoped` flag is what decides.
   */
  it("takes a home from an unscoped answer and none from a scoped one", async () => {
    /*
      A filesystem that holds the file at **both** places a `~` could land, so the only thing that
      can keep the scoped case plain is the flag — not an absent seam, which would make the rendering
      prose for a reason that has nothing to do with the rule under test.
    */
    setWorkbenchFileSystems(() => ({
      stat: async () => ({ size: 1, isDir: false }),
    }) as unknown as ReturnType<Parameters<typeof setWorkbenchFileSystems>[0]>);
    const view = (scoped: boolean) => {
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [
          {
            sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/work/cadre",
            name: "s", status: "running", startedAt: "2026-09-28T10:00:00Z", lastSeq: -1, state: "dead",
          },
        ],
      });
      const controller = {
        browseRoots: vi.fn(async () => ({ home: "/home/you", roots: [], separator: "/", scoped })),
      } as unknown as Controller;
      return render(
        <AppProvider value={{ store, controller }}>
          <FileLinkProvider sessionId="s-1">
            <FileLink target={{ path: "~/.cadre/config.json" }}>~/.cadre/config.json</FileLink>
          </FileLinkProvider>
        </AppProvider>,
      );
    };

    // Scoped: the `home` the daemon returned is a grant, so it is refused and the path is prose —
    // even though the filesystem above would have confirmed a file there.
    const scoped = view(true);
    await act(async () => {});
    await act(async () => {});
    expect(scoped.container.querySelector("[data-cadre-file-link]")).toBeNull();
    scoped.unmount();

    // Unscoped: the same field really is the home, and the same path links.
    resetMachineHomes();
    resetVerifiedFiles();
    const unscoped = view(false);
    await waitFor(() => expect(unscoped.container.querySelector("[data-cadre-file-link]")).not.toBeNull());
    expect(
      unscoped.container.querySelector("[data-cadre-file-link]")?.getAttribute("data-cadre-file-link"),
    ).toBe("/home/you/.cadre/config.json");
    unscoped.unmount();
    resetWorkbenchFileSystems();
  });
});
