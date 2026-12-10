import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionEventMsg, SessionRoundSummaryMsg } from "@cadre/protocol";

import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { roundSlot } from "../../store/roundMemory.js";
import type { RoundHistoryState } from "./roundHistory.js";
import { TranscriptRuntimeProvider, TranscriptThread } from "./Transcript.js";

/**
 * Requirement 5(c): the reader's expansion choice, and the moment a round ending discards it.
 *
 * Its own file, and a **unit** test rather than an e2e one, for one reason: this is about a state
 * *transition* — running to finished — and the scenario harness seeds a store once and cannot flip
 * it. Driving `TranscriptThread`'s `running` prop is exactly that flip, and nothing else can produce
 * it in a test.
 *
 * Every case below asserts the **store** as well as the DOM. That is deliberate: "the round looks
 * collapsed" is satisfied by a component that never wrote anything, and the property that keeps the
 * settings document from growing is that the entry is *deleted* rather than set to the default. A
 * DOM-only assertion here would be the kind of test that passes without exercising what it names.
 */

const SESSION = "s-1";

/** A prompt, a tool call, and an answer: one round with work worth folding. */
function events(): SessionEventMsg[] {
  return [
    {
      type: "session.event", sessionId: SESSION, seq: 0, ts: "2026-09-01T10:00:00.000Z",
      event: { kind: "user_message", data: { userId: "u", name: "You", text: "run the suite" } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 1, ts: "2026-09-01T10:00:05.000Z",
      event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "pnpm test" } } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 2, ts: "2026-09-01T10:02:00.000Z",
      event: { kind: "tool_result", data: { toolCallId: "t-1", output: "3358 passed" } },
    },
    {
      type: "session.event", sessionId: SESSION, seq: 3, ts: "2026-09-01T10:02:04.000Z",
      event: { kind: "assistant_text", data: { text: "Green." } },
    },
  ];
}

/** The round's key is its prompt's message id, which `convert.ts` mints from session, seq and index. */
const ROUND_KEY = `${SESSION}:0:0`;

function mount(running: boolean) {
  const store = createSessionStore();
  const controller = {} as Controller;
  const view = render(
    <AppProvider value={{ store, controller }}>
      <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
        <TranscriptThread running={running} />
      </TranscriptRuntimeProvider>
    </AppProvider>,
  );
  const rerender = (next: boolean) =>
    view.rerender(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
          <TranscriptThread running={next} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
  return { store, view, rerender };
}

/**
 * The round's fold control.
 *
 * Scoped to `[data-round-header]` rather than taking the round's first `button[aria-expanded]`, which
 * is what this reached for first and which is wrong: with a store behind the transcript the speaker's
 * name is a `UserCard` trigger, and that carries `aria-expanded` and comes first in the round.
 */
function header(): HTMLElement {
  const found = document.querySelector<HTMLElement>(`[data-round="${ROUND_KEY}"] [data-round-header] button`);
  if (!found) throw new Error("no round header");
  return found;
}

function expanded(): boolean {
  return header().getAttribute("aria-expanded") === "true";
}

function override(store: ReturnType<typeof createSessionStore>): boolean | undefined {
  return store.getState().roundMemory[roundSlot(SESSION, ROUND_KEY)];
}

describe("a round's expansion", () => {
  it("shows only the latest text output while running, with no entry written", () => {
    const { store, view } = mount(true);
    expect(expanded()).toBe(false);
    // Nothing stored: agreeing with the default is not a choice, and storing one per round would
    // grow a document that is rewritten whole on every write.
    expect(override(store)).toBeUndefined();
    expect(screen.getByText("Green.")).toBeDefined();
    expect(view.container.querySelector("[data-tool-run]")).toBeNull();
    expect(view.container.querySelector("[data-tool-card]")).toBeNull();
  });

  it("expands the latest tool group when a running round has no text output, without expanding any tool detail", () => {
    const sid = "s-tool-only";
    const store = createSessionStore();
    const controller = {} as Controller;
    const toolOnly: SessionEventMsg[] = [
      {
        type: "session.event", sessionId: sid, seq: 0, ts: "2026-09-01T10:00:00.000Z",
        event: { kind: "user_message", data: { userId: "u", name: "You", text: "check the repo" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 1, ts: "2026-09-01T10:00:02.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "git status" } } },
      },
      {
        type: "session.event", sessionId: sid, seq: 2, ts: "2026-09-01T10:00:04.000Z",
        event: { kind: "tool_result", data: { toolCallId: "t-1", output: "clean" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 3, ts: "2026-09-01T10:00:05.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-2", name: "Bash", input: { command: "pnpm test" } } },
      },
    ];
    const { container } = render(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={toolOnly} sessionId={sid}>
          <TranscriptThread running={true} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(container.querySelector("[data-round-header] button")?.getAttribute("aria-expanded")).toBe("false");
    expect(store.getState().roundMemory[roundSlot(sid, `${sid}:0:0`)]).toBeUndefined();
    const groupToggle = container.querySelector<HTMLButtonElement>("[data-tool-run] > button");
    expect(groupToggle).not.toBeNull();
    expect(groupToggle!.getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelectorAll("[data-tool-call]")).toHaveLength(2);
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(container.querySelector("[data-tool-diff]")).toBeNull();
  });

  it("never auto-expands an orphaned tool result's detail frame while running", () => {
    const sid = "s-orphan-running";
    const store = createSessionStore();
    const controller = {} as Controller;
    const orphanRunning: SessionEventMsg[] = [
      {
        type: "session.event", sessionId: sid, seq: 0, ts: "2026-09-01T10:00:00.000Z",
        event: { kind: "user_message", data: { userId: "u", name: "You", text: "keep going" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 1, ts: "2026-09-01T10:00:03.000Z",
        event: { kind: "tool_result", data: { toolCallId: "t-earlier", output: "hidden detail until clicked" } },
      },
    ];
    const { container } = render(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={orphanRunning} sessionId={sid}>
          <TranscriptThread running={true} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(screen.queryByText("hidden detail until clicked")).toBeNull();
    const toggle = container.querySelector<HTMLButtonElement>("[data-tool-run] button[data-tool-toggle]");
    expect(toggle).not.toBeNull();
    fireEvent.click(toggle!);
    expect(container.querySelector("[data-tool-card]")).not.toBeNull();
    expect(screen.getByText("hidden detail until clicked")).toBeDefined();
  });

  it("keeps earlier in-flight tool groups collapsed when latest text output is present", () => {
    const sid = "s-inflight-with-text";
    const store = createSessionStore();
    const controller = {} as Controller;
    const withText: SessionEventMsg[] = [
      {
        type: "session.event", sessionId: sid, seq: 0, ts: "2026-09-01T10:00:00.000Z",
        event: { kind: "user_message", data: { userId: "u", name: "You", text: "status?" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 1, ts: "2026-09-01T10:00:01.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "ls" } } },
      },
      {
        type: "session.event", sessionId: sid, seq: 2, ts: "2026-09-01T10:00:02.000Z",
        event: { kind: "tool_result", data: { toolCallId: "t-1", output: "ok" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 3, ts: "2026-09-01T10:00:03.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-2", name: "Bash", input: { command: "watch" } } },
      },
      {
        type: "session.event", sessionId: sid, seq: 4, ts: "2026-09-01T10:00:04.000Z",
        event: { kind: "assistant_text", data: { text: "Watcher started." } },
      },
    ];
    const { container } = render(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={withText} sessionId={sid}>
          <TranscriptThread running={true} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(screen.getByText("Watcher started.")).toBeDefined();
    expect(container.querySelector("[data-tool-run]")).toBeNull();
    // Even if the reader manually opens the round, the earlier tool group stays folded by default.
    const roundToggle = container.querySelector<HTMLButtonElement>("[data-round-header] button")!;
    fireEvent.click(roundToggle);
    const groupToggle = container.querySelector<HTMLButtonElement>("[data-tool-run] > button");
    expect(groupToggle).not.toBeNull();
    expect(groupToggle!.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-tool-card]")).toBeNull();
  });

  it("folds a finished round's work with no entry written either", () => {
    const { store } = mount(false);
    expect(expanded()).toBe(false);
    expect(override(store)).toBeUndefined();
    // The answer is still on screen; it is the work that is gone.
    expect(screen.getByText("Green.")).toBeDefined();
  });

  it("shows a history dot for a single finished round", () => {
    mount(false);
    expect(document.querySelectorAll("[data-round-nav] button")).toHaveLength(1);
    expect(expanded()).toBe(false);
  });

  it("shows a working history dot when the loaded transcript begins mid-reply", () => {
    render(<TranscriptRuntimeProvider sessionId={SESSION} events={events().slice(1)}>
      <TranscriptThread running={true} />
    </TranscriptRuntimeProvider>);
    const dots = document.querySelectorAll<HTMLButtonElement>("[data-round-nav] button");
    expect(dots).toHaveLength(1);
    expect(dots[0]!.getAttribute("data-round-dot")).toBe(document.querySelector("[data-round]")!.getAttribute("data-round"));
    fireEvent.click(dots[0]!);
    expect(screen.getByText("Green.")).toBeDefined();
  });

  it.each(["away_summary", "compact_summary", "compacted"])("keeps %s markdown visible when the round's work folds", (phase) => {
    render(<TranscriptRuntimeProvider sessionId={SESSION} events={[...events(), {
      type: "session.event", sessionId: SESSION, seq: 4, ts: "2026-09-01T10:02:05Z",
      event: { kind: "status", data: { phase, detail: "## Rebuild complete\n\nReady." } },
    }]}><TranscriptThread running={false} /></TranscriptRuntimeProvider>);
    expect(screen.getByRole("heading", { name: "Rebuild complete" })).toBeDefined();
    expect(screen.getByText("Ready.")).toBeDefined();
  });

  it("records a disagreement, and drops it again when the reader agrees back", () => {
    const { store } = mount(false);
    fireEvent.click(header());
    expect(expanded()).toBe(true);
    expect(override(store)).toBe(true);

    fireEvent.click(header());
    expect(expanded()).toBe(false);
    // Deleted rather than stored as `false`. This is the property that makes the memory self-pruning.
    expect(override(store)).toBeUndefined();
  });

  it("collapses a round that ends, and discards the choice the reader made while it ran", () => {
    // The whole of 5(c). The reader expanded a running round, then let it finish: the choice was
    // about watching work happen and must not outlive it.
    const { store, rerender } = mount(true);
    fireEvent.click(header());
    expect(expanded()).toBe(true);
    expect(override(store)).toBe(true);

    rerender(false);
    expect(expanded()).toBe(false);
    expect(override(store)).toBeUndefined();
  });

  it("folds the active tool group once latest text output arrives while still running", async () => {
    const sid = "s-tool-to-text";
    const store = createSessionStore();
    const controller = {} as Controller;
    const base: SessionEventMsg[] = [
      {
        type: "session.event", sessionId: sid, seq: 0, ts: "2026-09-01T10:00:00.000Z",
        event: { kind: "user_message", data: { userId: "u", name: "You", text: "diagnose it" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 1, ts: "2026-09-01T10:00:01.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-1", name: "Bash", input: { command: "ls" } } },
      },
      {
        type: "session.event", sessionId: sid, seq: 2, ts: "2026-09-01T10:00:02.000Z",
        event: { kind: "tool_result", data: { toolCallId: "t-1", output: "a.ts" } },
      },
      {
        type: "session.event", sessionId: sid, seq: 3, ts: "2026-09-01T10:00:03.000Z",
        event: { kind: "tool_call", data: { toolCallId: "t-2", name: "Read", input: { file_path: "a.ts" } } },
      },
      {
        type: "session.event", sessionId: sid, seq: 4, ts: "2026-09-01T10:00:04.000Z",
        event: { kind: "tool_result", data: { toolCallId: "t-2", output: "export {}" } },
      },
    ];
    const renderWith = (evts: SessionEventMsg[]) => (
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={evts} sessionId={sid}>
          <TranscriptThread running={true} />
        </TranscriptRuntimeProvider>
      </AppProvider>
    );
    const view = render(renderWith(base));
    expect(view.container.querySelector("[data-tool-run] > button")?.getAttribute("aria-expanded")).toBe("true");
    expect(view.container.querySelector("[data-tool-card]")).toBeNull();

    view.rerender(renderWith([
      ...base,
      {
        type: "session.event", sessionId: sid, seq: 5, ts: "2026-09-01T10:00:05.000Z",
        event: { kind: "assistant_text", data: { text: "Checked the workspace; all good." } },
      },
    ]));
    await waitFor(() => {
      expect(view.container.textContent).toContain("Checked the workspace; all good.");
    });
    expect(view.container.querySelector("[data-tool-run]")).toBeNull();
    expect(view.container.querySelector("[data-tool-card]")).toBeNull();
  });

  it("does not discard a remembered choice when a finished round merely mounts", () => {
    /*
      The guard `useAutoCollapseOnEnd` seeds its ref for, and the one most easily got wrong. Every
      round in a scrollback mounts already-finished; if that read as "just ended", opening a
      conversation would silently wipe every remembered "keep this one open" on the first commit -
      and the feature would look like it simply did not persist.
    */
    const { store } = mount(false);
    fireEvent.click(header());
    expect(override(store)).toBe(true);

    // A fresh mount over the same store, which is what reopening the pane is.
    const controller = {} as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <TranscriptRuntimeProvider events={events()} sessionId={SESSION}>
          <TranscriptThread running={false} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(override(store)).toBe(true);
    // Both copies read it, so every header on the page must agree the round is open.
    const headers = [...document.querySelectorAll(`[data-round="${ROUND_KEY}"] [data-round-header] button`)];
    expect(headers).toHaveLength(2);
    expect(headers.every((el) => el.getAttribute("aria-expanded") === "true")).toBe(true);
  });
});

/**
 * The words on the header row, and the one case that still borrows the old ones.
 *
 * These fixtures carry **no** `state_update`, which is what an archive written before lifecycle edges
 * were recorded looks like — and it is the branch the round header degrades through, so it needs its
 * own coverage rather than being the accident of a fixture that forgot something.
 */
describe("a round header with no lifecycle edge behind it", () => {
  /** The same events, with the tool result turned into a failure. */
  function withFailedCall(): SessionEventMsg[] {
    const all = events();
    all[2] = {
      type: "session.event", sessionId: SESSION, seq: 2, ts: "2026-09-01T10:02:00.000Z",
      event: { kind: "tool_result", data: { toolCallId: "t-1", output: "ENOENT", isError: true } },
    };
    return all;
  }

  /*
    **Its own session id, and that is not decoration.** A round's fold choice is remembered per
    session *and* per round, and the tests above deliberately store one under `SESSION`'s only round.
    Reusing that id here made a folded round render expanded — the earlier test's remembered click,
    arriving in a case that is about the default. Found the hard way.
  */
  const OWN = "s-closing";
  const OWN_ROUND = `${OWN}:0:0`;

  function show(all: SessionEventMsg[]) {
    return render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <TranscriptRuntimeProvider events={all.map((e) => ({ ...e, sessionId: OWN }))} sessionId={OWN}>
          <TranscriptThread running={false} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
  }

  /*
    **A failed step is the step's verdict, not the round's.** With no lifecycle edge the header used
    to fall back to the tool-level inference — red row, "something failed" — which on a live mirrored
    session (where every round is edgeless) put that phrase on the round line for any step that
    errored, directly above the tool-run row saying the same words about the step that did. The round
    line now says neither; the run row, which this also checks, still does.
  */
  it("leaves a failed step's verdict to the tool-run row, off the round line", () => {
    const { container } = show(withFailedCall());
    expect(container.querySelector(`[data-round="${OWN_ROUND}"][data-round-failed]`)).toBeNull();
    expect(container.querySelector("[data-round-header]")?.textContent).not.toContain("something failed");
  });

  /*
    The words did not vanish, they moved: on a round that *ended* on the failed step, the run survives
    the fold as the closing slot (below), and its own row carries the verdict. No click, deliberately —
    a fold choice is remembered through the config store, and a click here would leak into the tests
    around it (see `OWN` above for the last time that happened).
  */
  it("still says which step failed, on that step's own row", () => {
    const { container } = show(withFailedCall().slice(0, 3));
    expect(container.querySelector("[data-round-header]")?.textContent).not.toContain("something failed");
    // A lone call has no group header (#1029), so the verdict is on the call's own line.
    expect(container.querySelector("[data-tool-call] [data-tool-failed]")).not.toBeNull();
  });

  /*
    **A round that stopped mid-work did not finish, and the row has to say so.**

    It used to read as a bare duration — "cooked for 3s, 1 tool use" — which is exactly what a round
    that completed quietly looks like, so the one state a reader needs told apart from "done" was the
    one that looked most like it. `effectiveOutcome` infers `cancelled` from the absence of an answer;
    the wire still wins wherever it said anything.
  */
  it("calls a round that stopped mid-work cancelled", () => {
    // Prompt, one call, and nothing after it: the round has no answer and never reported an end.
    const all = events().slice(0, 2);
    const { container } = show(all);
    const row = container.querySelector("[data-round-header]")?.textContent ?? "";
    expect(row).toContain("cancelled");
    expect(row).not.toContain("done");
    // The outcome sits apart from the truncated duration and count, so a narrow pane cuts those
    // first and never the word that says how the round ended.
    const outcome = container.querySelector("[data-round-header] [data-round-status]");
    expect(outcome?.textContent).toContain("cancelled");
    expect(outcome?.closest(".truncate")).toBeNull();
  });

  /*
    **And it shows what it was doing when it stopped.** Folding used to leave such a round as its
    header alone — it has no answer, and every call is intermediate — so the round a reader most
    wants to look at showed least. The closing run survives the fold and is drawn open.
  */
  it("keeps the last tool use on screen, and open, with the round folded", () => {
    const { container } = show(events().slice(0, 2));
    const round = container.querySelector(`[data-round="${OWN_ROUND}"]`)!;
    // The round itself is folded...
    expect(round.querySelector("[data-round-header] button")?.getAttribute("aria-expanded")).toBe("false");
    // ...and its last act is still there, expanded rather than behind a second click.
    const run = round.querySelector("[data-tool-run]");
    expect(run).not.toBeNull();
    // A lone call has no group header to fold behind (#1029): the call's own line is drawn outright.
    expect(run!.querySelector(":scope > button")).toBeNull();
    expect(round.querySelector('[data-tool-call="Bash"]')).not.toBeNull();
  });

  it("says nothing about the outcome of a round that merely has no edge", () => {
    const { container } = show(events());
    const row = container.querySelector("[data-round-header]")?.textContent ?? "";
    expect(row).toContain("cooked for");
    // No verdict invented from silence, and no leftover failure claim either.
    expect(row).not.toContain("done");
    expect(row).not.toContain("something failed");
  });
});

/**
 * The same silence, on a conversation that may still be going.
 *
 * The cases above are an **archive**: over by definition, so a round that ends on work was cut off.
 * A mirror of a human-driven session is the same shape of transcript — no `state_update`, because the
 * daemon never feeds its lifecycle a re-read file — and is *not* over: its newest round has no answer
 * because the agent is still working on it. `SessionPanel` says so with `settled={false}`, and the
 * header must then not call that round cancelled. It did: a live session nine tool uses into a round
 * read "cooked for 8m 6s, 9 tool uses, cancelled" with the work folded away.
 */
describe("the newest round of a conversation whose liveness is unknown", () => {
  const OWN = "s-unsettled";

  function show(all: SessionEventMsg[]) {
    return render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <TranscriptRuntimeProvider events={all.map((e) => ({ ...e, sessionId: OWN }))} sessionId={OWN}>
          <TranscriptThread running={false} settled={false} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
  }

  it("is not called cancelled for stopping on work, because nothing says it stopped", () => {
    // Prompt and one call with no result: exactly what a mirror looks like mid-tool.
    const { container } = show(events().slice(0, 2));
    const row = container.querySelector("[data-round-header]")?.textContent ?? "";
    expect(row).toContain("cooked for");
    expect(row).not.toContain("cancelled");
    expect(container.querySelector("[data-round-failed]")).toBeNull();
  });

  it("still calls an earlier round cancelled, because the next prompt closed it", () => {
    const all = events().slice(0, 2);
    all.push({
      type: "session.event", sessionId: OWN, seq: 2, ts: "2026-09-01T10:03:00.000Z",
      event: { kind: "user_message", data: { userId: "u", name: "You", text: "try again" } },
    });
    const { container } = show(all);
    const rows = [...container.querySelectorAll("[data-round-header]")].map((el) => el.textContent ?? "");
    expect(rows).toHaveLength(2);
    // The first round ended on work and a prompt followed it: cut off, whatever the stream says.
    expect(rows[0]).toContain("cancelled");
    // The second is the one that may still be going.
    expect(rows[1]).not.toContain("cancelled");
  });

  it("does not auto-expand a tool group in a settled finished round even if a call has no result", () => {
    const sid = "s-settled-incomplete-group";
    const all: SessionEventMsg[] = [
      { type: "session.event", sessionId: sid, seq: 0, ts: "2026-09-01T10:00:00.000Z", event: { kind: "user_message", data: { text: "check" } } },
      { type: "session.event", sessionId: sid, seq: 1, ts: "2026-09-01T10:00:01.000Z", event: { kind: "tool_call", data: { toolCallId: "u-1", name: "Bash", input: { command: "ls" } } } },
      { type: "session.event", sessionId: sid, seq: 2, ts: "2026-09-01T10:00:02.000Z", event: { kind: "tool_result", data: { toolCallId: "u-1", output: "ok" } } },
      { type: "session.event", sessionId: sid, seq: 3, ts: "2026-09-01T10:00:03.000Z", event: { kind: "tool_call", data: { toolCallId: "u-2", name: "Read", input: { file_path: "a.ts" } } } },
    ];
    const { container } = render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <TranscriptRuntimeProvider events={all} sessionId={sid}>
          <TranscriptThread running={false} settled={true} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    const groupToggle = container.querySelector<HTMLButtonElement>("[data-tool-run-grouped] > button[data-tool-toggle]");
    expect(groupToggle).not.toBeNull();
    expect(groupToggle?.getAttribute("data-tool-toggle")).toBe("false");
    expect(container.querySelectorAll("[data-tool-call]")).toHaveLength(0);
    expect(container.querySelectorAll("[data-tool-card]")).toHaveLength(0);
  });
});

describe("indexed round preview", () => {
  it("does not render a Response preview label for a truncated indexed round summary", () => {
    const sid = "s-truncated-preview";
    const prompt: SessionRoundSummaryMsg["head"] = {
      seq: 0, ts: "2026-09-01T10:00:00.000Z",
      event: { kind: "user_message", data: { userId: "u", name: "You", text: "summarize the log" } },
    };
    const response: SessionRoundSummaryMsg["head"] = {
      seq: 3, ts: "2026-09-01T10:02:04.000Z",
      event: { kind: "assistant_text", data: { text: "Here is the summary." } },
    };
    const roundEvents: SessionEventMsg[] = [
      { type: "session.event", sessionId: sid, ...prompt },
      { type: "session.event", sessionId: sid, ...response },
    ];
    const summary: SessionRoundSummaryMsg = {
      id: "r-1",
      head: prompt,
      tail: response,
      prompt,
      response,
      startedAt: prompt.ts,
      endedAt: response.ts,
      toolCalls: 1,
      complete: true,
      truncated: true,
      outcome: "done",
    };
    const history: RoundHistoryState = {
      initialLoading: false,
      events: roundEvents,
      historyEvents: roundEvents,
      liveEvents: [],
      rounds: [{ key: summary.id, index: 0, prompt: "summarize the log", outcome: "done" }],
      summaries: new Map([[`${sid}:0:0`, summary]]),
      byId: new Map([[summary.id, summary]]),
      loading: new Set(),
      errors: new Map(),
      loaded: new Set(),
      hasLater: false,
      advance: vi.fn(),
      reveal: vi.fn(),
      followLatest: vi.fn(),
      extend: vi.fn(),
      expand: vi.fn(),
      retry: vi.fn(),
    };
    render(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <TranscriptRuntimeProvider events={roundEvents} sessionId={sid} roundHistory={history}>
          <TranscriptThread running={false} />
        </TranscriptRuntimeProvider>
      </AppProvider>,
    );
    expect(screen.getByText("Here is the summary.")).toBeDefined();
    expect(screen.queryByText(/response preview/i)).toBeNull();
  });
});
