import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { SessionEventMsg } from "@cadre/protocol";
import {
  EMPTY_TAIL,
  announcedSpeaker,
  ReadOnlyTranscript,
  TranscriptComposer,
  TranscriptRuntimeProvider,
  TranscriptThread,
  liveWindowStart,
  nextAnnouncement,
  windowStart,
} from "./Transcript.js";
import { UNKNOWN_TOOL_NAME } from "./convert.js";
import type { LogLevel } from "./levels.js";
import { createStagingAttachmentAdapter } from "./attachmentAdapter.js";
import type { RoundHistoryState } from "./roundHistory.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

function mount(
  events: SessionEventMsg[],
  props: {
    onSend?: (text: string) => void;
    disabled?: boolean;
    viewerUserId?: string;
    ownsUnattributed?: boolean;
    unattributedAuthor?: { userId?: string; name?: string };
    onlyHumanIsReader?: boolean;
    logLevel?: LogLevel;
  } = {},
) {
  return render(
    // `trace` unless a case says otherwise, so these stay tests of **rendering**. Most of the rows
    // below are machinery the shipped default withholds, and defaulting to `info` here would turn
    // half this file into a second copy of the filter's own tests - passing for the wrong reason,
    // since an empty tree satisfies most "does not contain" assertions. The filter is covered in
    // `convert.test.ts`, and the two cases that check it through the component ask for a level.
    <TranscriptRuntimeProvider events={events} sessionId="s-1" logLevel="trace" {...props}>
      <TranscriptThread />
      <TranscriptComposer />
    </TranscriptRuntimeProvider>,
  );
}

/**
 * The bubble a turn is drawn in: the box with the fill and the border, not the alignment wrapper
 * outside it and not the block element inside it.
 *
 * The climb is what markdown rendering costs this helper. A turn's text now lives in a `<p>` (or a
 * `<li>`, or a `<pre>`) inside the bubble rather than directly in it, so `getByText` lands one or
 * two levels deep. `rounded-lg` is `BUBBLE`'s own; the markdown blocks use `rounded-md`/`rounded`.
 */
function bubbleFor(text: string): HTMLElement {
  const node = screen.getByText(text) as HTMLElement;
  return node.closest<HTMLElement>("[class*='rounded-lg']") ?? node;
}

/** The `MessagePrimitive.Root` a part belongs to - the element that decides the side. */
function turnFor(text: string): HTMLElement {
  const root = bubbleFor(text).closest<HTMLElement>("[class*='items-']");
  if (!root) throw new Error(`no aligned turn wrapper around ${text}`);
  return root;
}

/**
 * The disclosure on a **tool call**, as opposed to the one on the run that contains it.
 *
 * The header's words are a translated verb and the call's target (`Read a.ts`), not the vendor's
 * tool name, and a group header above several calls is a button too. So the call is found by
 * `data-tool-call`, the handle that exists for exactly this. See `ToolCall.tsx`.
 */
function callHeader(container: HTMLElement, toolName: string): HTMLElement {
  const button = container.querySelector<HTMLElement>(`[data-tool-call="${toolName}"] button`);
  if (!button) throw new Error(`no disclosure on the ${toolName} call`);
  return button;
}

/** Every turn's speaker, in document order, whether or not it is drawn on screen. */
function allSpeakers(): string[] {
  return [...document.querySelectorAll("[data-turn-speaker]")].map((el) => el.textContent ?? "");
}

/**
 * Open every folded run of tool calls, for the tests that count individual calls.
 *
 * A run of consecutive calls is one row until it is opened (requirement 6), so a test measuring how
 * many calls the *window* holds has to get past the fold first. Clicking the run's own button rather
 * than reaching into its state, so this exercises the same path a reader does — and so a run that
 * stopped being openable would fail these tests rather than quietly returning zero.
 */
function expandEveryToolRun(container: HTMLElement): void {
  for (const run of container.querySelectorAll<HTMLElement>("[data-tool-run]")) {
    const toggle = run.querySelector<HTMLButtonElement>(":scope > button");
    if (toggle?.getAttribute("aria-expanded") === "false") fireEvent.click(toggle);
  }
}

/** Only the speakers a sighted reader sees: `SpeakerName` hides the rest with `sr-only`. */
function visibleSpeakers(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-turn-speaker]")]
    .filter((el) => !el.className.includes("sr-only"))
    .map((el) => el.textContent ?? "");
}

describe("transcript rendering", () => {
  it("loads later indexed conversations at the current page's end without a button", async () => {
    const events = [
      evt(0, "user_message", { text: "first" }),
      evt(1, "assistant_text", { text: "answer" }),
    ];
    const advance = vi.fn();
    const history = {
      initialLoading: false, events, historyEvents: [], liveEvents: [],
      rounds: [
        { key: "s-1:0:0", index: 0, prompt: "first", outcome: undefined },
        { key: "s-1:2:0", index: 1, prompt: "later", outcome: undefined },
      ],
      summaries: new Map(), byId: new Map(), loading: new Set(), errors: new Map(), hasMore: new Set(), loaded: new Set(),
      hasLater: true, advance, reveal: vi.fn(), followLatest: vi.fn(), extend: vi.fn(), expand: vi.fn(), retry: vi.fn(), loadMore: vi.fn(),
    } satisfies RoundHistoryState;
    render(<TranscriptRuntimeProvider events={events} sessionId="s-1" roundHistory={history}>
      <TranscriptThread />
    </TranscriptRuntimeProvider>);
    const viewport = document.querySelector<HTMLElement>("[data-transcript-viewport]")!;
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 500 },
      scrollHeight: { configurable: true, value: 1000 },
      scrollTop: { configurable: true, value: 500, writable: true },
    });
    fireEvent.scroll(viewport);
    await waitFor(() => expect(advance).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("Later conversations")).toBeNull();
  });

  /**
   * The blank pane, which was reported as "opening a session shows a white screen".
   *
   * A conversation the daemon lists with a transcript drew an empty scroll box while its events
   * were in flight — and drew the same empty scroll box forever if they never came. Nothing on
   * screen distinguished those from a hung window, so the state most in need of explaining was the
   * one with no words on it.
   */
  it("says the conversation is loading rather than drawing an empty pane", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1">
        <TranscriptThread pending />
      </TranscriptRuntimeProvider>,
    );
    // Found by its words and then checked for liveness, rather than by role: `TranscriptAnnouncer`
    // is a `status` region too, and `getByRole("status")` matches both. The two never speak at once
    // — the announcer reads the tail of a transcript, and this only exists while there is none.
    const notice = screen.getByText(/Loading this conversation/u);
    expect(notice.closest('[role="status"]')).not.toBeNull();
  });

  it("says nothing once the transcript is here", () => {
    // The other half, and the one a `pending` flag gets wrong by defaulting to true: a conversation
    // with events must not carry a loading line under them.
    mount([evt(0, "assistant_text", { text: "hello world" })]);
    expect(screen.queryByText(/Loading this conversation/u)).toBeNull();
  });

  it("renders assistant text and tool calls", () => {
    mount([evt(0, "assistant_text", { text: "hello world" }), evt(1, "tool_call", { name: "Bash" })]);
    expect(screen.getByText("hello world")).toBeDefined();
    // One quiet line per call (#1029): the verb in words, and no target because the call carried no
    // input. The vendor name stays the handle tests find the call by.
    const row = document.querySelector('[data-tool-call="Bash"]');
    expect(row?.getAttribute("data-tool-kind")).toBe("shell");
    expect(row?.textContent).toContain("Running");
  });

  it("renders a session summary as expanded, unframed markdown", () => {
    const { container } = mount([
      evt(0, "status", { phase: "away_summary", detail: "## Ready for review\n\nThe **parser fix** is ready." }),
    ]);
    expect(screen.getByRole("heading", { name: "Ready for review" })).toBeDefined();
    expect(container.querySelector("strong")?.textContent).toBe("parser fix");
    expect(screen.queryByRole("button", { name: "Info: Session summary" })).toBeNull();
    expect(container.querySelector("[data-log-card]")).toBeNull();
  });

  it("keeps long session summaries fully expanded", () => {
    const detail = "A line from the session summary.\n".repeat(80);
    const { container } = mount([evt(0, "status", { phase: "away_summary", detail })]);
    const output = screen.getByRole("region", { name: "Session summary" });
    expect(output.hasAttribute("data-tool-output-folded")).toBe(false);
    expect(output.textContent).toBe(detail.trimEnd());
    expect(container.querySelector("[data-log-card]")).toBeNull();
    expect(screen.queryByRole("button", { name: "Show full output" })).toBeNull();
  });

  /**
   * The mirror normalizers put a compaction summary and a local command's stdout in
   * `status.detail`. Rendering only `phase` dropped every one of them - present on the wire,
   * invisible on screen - which reads as the transcript having lost them.
   *
   * A model's *thinking* arrives the same way and is deliberately not the example here: it is
   * gathered into a block of its own (below), and these two are about every other detail.
   */
  it("renders a status detail rather than dropping it", () => {
    mount([evt(0, "status", { phase: "compacting", detail: "weighing two designs" })]);
    fireEvent.click(screen.getByRole("button", { name: "Info: compacting" }));
    expect(screen.getByText(/weighing two designs/)).toBeDefined();
  });

  it("folds a status detail into a disclosure instead of flooding the log", () => {
    // Whatever its length, which is the change: a detail under 200 characters used to render on the
    // line, and that is the mechanism that put a vendor's raw marker in front of a reader.
    for (const detail of ["x".repeat(400), "short enough to have fitted"]) {
      const { container, unmount } = mount([evt(0, "status", { phase: "compacting", detail })]);
      const toggle = screen.getByRole("button", { name: "Info: compacting" });
      expect(toggle.getAttribute("aria-expanded")).toBe("false");
      expect(container.querySelector("[data-tool-output]")).toBeNull();
      fireEvent.click(toggle);
      expect(container.querySelector("[data-tool-output]")!.textContent).toBe(detail);
      unmount();
    }
  });

  /**
   * A turn's reasoning arrives as one thinking status per block, and one row per status buried the
   * conversation it belonged to. The run is one quiet grey aside instead, bounded to three lines -
   * which is what stops it burying anything, now that the arrow that used to is gone.
   */
  it("gathers a run of thinking into one clamped block", () => {
    const { container } = mount([
      evt(0, "status", { phase: "thinking", detail: "weighing two designs" }),
      evt(1, "status", { phase: "thinking", detail: "the second one is cheaper" }),
      evt(2, "status", { phase: "thinking", detail: "going with it" }),
    ]);

    // One header for the run, saying how much of it there is.
    expect(screen.getByText("Thinking")).toBeDefined();
    expect(screen.getByText("3 steps")).toBeDefined();
    // And no `<details>` at all: the reasoning is on screen rather than behind an arrow.
    expect(container.querySelectorAll("details")).toHaveLength(0);

    // Bounded, though - `line-clamp-3` is the whole reason this is not the wall of text it replaced,
    // and it is the one property a stylesheet change could silently drop.
    const body = container.querySelector("[aria-expanded]")!.nextElementSibling!;
    expect(body.className).toContain("line-clamp-3");
    // In order, and not a `[status] thinking` row in sight.
    expect(body.textContent).toContain("weighing two designs");
    expect(body.textContent).toContain("going with it");
    expect(screen.queryByText(/\[status\] thinking/)).toBeNull();
  });

  /**
   * The click is also the whole of the streaming story. `Disclosure` is given no `open` prop here,
   * so React never writes the attribute and no re-render for a newly arrived segment can shut a
   * block the reader opened. That end of it cannot be driven through the component - assistant-ui's
   * external store does not pick up a re-rendered `events` prop under Testing Library, as the
   * windowing and announcer tests both record - so what gets pinned is the absence of the attribute
   * React would otherwise be fighting the reader over.
   */
  it("unclamps the thinking block when its header is clicked, and then owns the state itself", () => {
    const { container } = mount([evt(0, "status", { phase: "thinking", detail: "weighing two designs" })]);
    const header = container.querySelector("[aria-expanded]")!;
    const body = header.nextElementSibling!;
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(body.className).toContain("line-clamp-3");
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("true");
    // The clamp comes off, or the reader clicks and nothing whatsoever happens.
    expect(body.className).not.toContain("line-clamp-3");
  });

  it("renders a row with no payload as one activity line without a toggle", () => {
    const { container } = mount([evt(0, "status", { phase: "compact_summary" })]);
    expect(screen.getByText("Context compacted, with a summary")).toBeDefined();
    expect(container.querySelector("[data-log-header][aria-expanded]")).toBeNull();
    expect(container.querySelector("details")).toBeNull();
    // The word that used to be the marker is gone from the transcript entirely.
    expect(container.textContent).not.toContain("[status]");
  });

  /**
   * The phase a reader complained about, and the shape of the fix.
   *
   * It rendered as `[status] interrupted [Request interrupted by user]`: a wire enum, then the same
   * fact again in the vendor's punctuation. Now it is one translated sentence, and the marker's
   * payload is dropped rather than folded, because for this phase the payload *is* the label - a
   * disclosure that opens onto a paraphrase costs a click and teaches the reader to stop clicking.
   */
  it("draws an interruption as prose, with the vendor's marker nowhere on screen", () => {
    const { container } = mount([
      evt(0, "status", { phase: "interrupted", detail: "[Request interrupted by user]" }),
    ]);
    expect(screen.getByText("Turn interrupted")).toBeDefined();
    expect(container.textContent).not.toContain("Request interrupted by user");
    expect(container.querySelector("details")).toBeNull();
  });

  /**
   * A payload that is *not* a restatement is kept - behind a disclosure, never on the line.
   *
   * This is the general rule and the one above is the exception to it. `local_command_stdout`'s
   * payload used to sit inline: `[status] local_command_stdout <local-command-stdout>Set model
   * to…</local-command-stdout>`, tags included, 107 times across the local corpus.
   */
  it("puts a real payload behind a disclosure rather than on the line", () => {
    const { container } = mount([
      evt(0, "status", {
        phase: "local_command_stdout",
        detail: "<local-command-stdout>Set model to `claude-opus-5`</local-command-stdout>",
      }),
    ]);
    const toggle = screen.getByRole("button", { name: "Trace: Command output" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector("[data-tool-output]")).toBeNull();
    fireEvent.click(toggle);
    expect(container.querySelector("[data-tool-output]")!.textContent).toContain("Set model to `claude-opus-5`");
  });

  it("keeps warnings and errors explicit in words and severity icon colour", () => {
    const { container } = mount([
      evt(0, "error", { message: "529 overloaded" }),
      evt(1, "status", { phase: "wire_drift", detail: "turn/completed changed shape" }),
      evt(2, "status", { phase: "compact_boundary", detail: "Conversation compacted" }),
    ]);
    expect(screen.getByText("Error:").className).toContain("text-destructive");
    expect(screen.getByText("529 overloaded")).toBeDefined();
    expect(screen.getByRole("button", { name: "Warning: Vendor reply shape changed" })).toBeDefined();
    expect(screen.getByText("Warning:").className).toContain("text-warn");
    expect(container.querySelector('[data-machinery-row="error"] [data-log-icon]')?.getAttribute("class")).toContain("text-destructive");
    expect(screen.getByText("Conversation compacted").closest("[data-machinery-row]")!.className).toContain("text-muted-foreground");
    expect(container.textContent).not.toMatch(/\[(error|warn|info)\]/);
  });

  /**
   * The filter, through the component rather than through the converter, because a prop that is
   * accepted and then dropped on the floor typechecks perfectly.
   */
  it("withholds rows below the level the reader asked for", () => {
    const events = [
      evt(0, "status", { phase: "hook_started" }),
      evt(1, "status", { phase: "interrupted", detail: "[Request interrupted by user]" }),
      evt(2, "assistant_text", { text: "carrying on" }),
    ];
    const quiet = mount(events, { logLevel: "info" });
    expect(screen.getByText("Turn interrupted")).toBeDefined();
    expect(quiet.container.textContent).not.toContain("hook_started");
    quiet.unmount();

    // One notch down and the machinery is back - withheld, never deleted.
    const loud = mount(events, { logLevel: "debug" });
    expect(loud.container.textContent).toContain("hook_started");
  });

  /**
   * Defect #93: a chat view that will never receive anything explains itself here, where the
   * conversation would have been. The daemon has always said why (`structured: false` plus a
   * reason); until now nothing rendered it, so the user got `[status] running` and an empty pane
   * beside a perfectly healthy terminal.
   */
  it("says why a session's chat has nothing in it, instead of printing the phase", () => {
    mount([evt(0, "status", { phase: "running", structured: false, reason: "no transcript path; terminal bytes only" })]);
    expect(screen.getByText(/no transcript to show/)).toBeDefined();
    expect(screen.getByText(/terminal bytes only/)).toBeDefined();
    // ...and points at the view that does work.
    expect(screen.getByText(/terminal view still shows/i)).toBeDefined();
  });

  it("says when the transcript starts arriving after all, so the warning is not the last word", () => {
    mount([
      evt(0, "status", { phase: "running", structured: false, reason: "nothing written 10s after a message" }),
      evt(1, "status", { phase: "running", structured: true, reason: "transcript is being read after all" }),
    ]);
    expect(screen.getByText(/receiving this session's transcript again/)).toBeDefined();
  });

  it("keeps the raw line reachable for transcript_line fallback events", () => {
    const { container } = mount([evt(0, "transcript_line", { raw: "some raw line" })]);
    // Behind the disclosure: the whole row is a raw payload, which is what the `raw_unknown_lines`
    // debug hatch produces, and it has no line of its own worth drawing.
    fireEvent.click(screen.getByRole("button", { name: "Trace: Raw transcript line" }));
    expect(container.querySelector("[data-tool-output]")!.textContent).toContain("some raw line");
  });

  /**
   * Every `data-*` part needs a renderer or it renders as literally nothing, so this asserts one
   * per converter part type rather than trusting the map.
   *
   * Four part types now where there were eleven: seven aside types collapsed into `cadre-log`,
   * which is what made a single severity filter possible at all - a reader cannot be asked to opt
   * out of eight part types one at a time.
   */
  it("renders a component for every data part the converter emits", () => {
    const { container } = mount([
      evt(0, "status", { phase: "compact_summary" }),
      evt(1, "transcript_line", { text: "raw tail line" }),
      evt(2, "error", { message: "boom" }),
      evt(3, "permission_request", { requestId: "r-1", tool: "Bash" }),
      evt(4, "approval_resolved", { requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow" }),
      evt(5, "plan", { entries: [{ content: "read the spec", priority: "medium", status: "pending" }] }),
      evt(6, "status", { phase: "thinking", detail: "weighing it up" }),
      evt(7, "binding_changed", { tier: "T0", to: { model: "opus" }, restarted: false }),
    ]);
    expect(screen.getByText("Context compacted, with a summary")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Trace: Raw transcript line" }));
    expect(container.textContent).toContain("raw tail line");
    expect(screen.getByText("boom")).toBeDefined();
    expect(screen.getByText("Permission requested for Bash")).toBeDefined();
    expect(screen.getByText("Ada approved r-1")).toBeDefined();
    // The plan is the one part whose renderer draws nothing (#1063): its rows live in the Summary
    // card. What this test is for - that the part is *registered* - is held by the absence of the
    // `DataFallback` row, which is what an unregistered part would draw instead.
    expect(screen.queryByTestId("plan-part")).toBeNull();
    expect(container.textContent).not.toContain("[cadre-plan]");
    expect(screen.getByText("Thinking")).toBeDefined();
    expect(screen.getByText("Switched model to opus")).toBeDefined();
  });

  /**
   * A phase no build has classified keeps the vendor's own word.
   *
   * That is the honest rendering rather than a gap: the wire name is the string a reader can search
   * the vendor's own source for, where an invented English sentence would be worse than useless.
   * `info` by the fallback, because the frame carried a payload somebody wrote.
   */
  it("draws an unlabelled phase as the vendor's own word", () => {
    const { container } = mount([
      evt(0, "status", { phase: "some_subtype_from_a_later_release", detail: "with something to say" }),
    ]);
    const toggle = screen.getByRole("button", { name: "Info: some_subtype_from_a_later_release" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(container.textContent).not.toContain("[info]");
  });

  /**
   * A model switch is a change the reader made a click earlier, from the picker on the composer
   * below - so what the transcript owes them is a sentence, not the event that carried it. It used
   * to render as `[status] switched to opus` over an open block of `{ tier, from, to }` JSON, which
   * is wire shape shown back to someone who had just chosen a model by name.
   *
   * It carries an `[info]` marker now and did not before, which was a deliberate ask: the row is
   * one of the machinery asides, so it belongs in the same vocabulary as the rest of them and under
   * the same filter. The *payload* is still gone - a marker naming a severity is not the JSON block
   * this row was cut down from.
   */
  it("draws a model switch as one grey machinery row with no payload", () => {
    const { container } = mount([
      evt(0, "binding_changed", {
        tier: "T0",
        from: { vendor: "claude", mode: "sdk", model: "sonnet" },
        to: { vendor: "claude", mode: "sdk", model: "opus" },
        restarted: false,
        lost: [],
      }),
    ]);
    const line = screen.getByText("Switched model to opus").closest<HTMLElement>("[data-machinery-row]")!;
    // `text-center` until the machinery rows moved into the tool column, and `ml-2` until that band
    // was pulled onto the prose's own edge (#1094). What is left to check here is that it is drawn as
    // a machinery row at all — jsdom reports every box as 0×0, so where the row actually lands is
    // `e2e/log-row-alignment.spec.ts`'s business rather than this file's.
    expect(line.dataset["machineryRow"]).toBe("info");
    expect(line.className).not.toContain("ml-2");
    expect(line.querySelector("[data-log-header]")!.className).toContain("px-1");
    expect(line.className).toContain("text-muted-foreground");
    // Nothing to unfold: the pair it moved between is not on screen in any form.
    expect(container.querySelector("details")).toBeNull();
    expect(container.textContent).not.toContain("[status]");
    expect(container.textContent).not.toContain("sonnet");
  });

  /**
   * **Who switched it, by name — never `You`, and never an id.**
   *
   * A shared machine's scrollback is read by several people, and it is the same bytes for all of
   * them: "You switched the model" would render differently per viewer, so two of them discussing
   * the same line would be discussing two different sentences. The name is the one rendering that
   * means the same thing to everybody, and it is what `ApprovalResolvedPart` already does one line
   * away for exactly this reason.
   */
  it("names whoever asked for the model switch, before the switch itself", () => {
    mount([
      evt(0, "binding_changed", {
        tier: "T0",
        from: { vendor: "claude", mode: "sdk", model: "sonnet" },
        to: { vendor: "claude", mode: "sdk", model: "opus" },
        restarted: false,
        by: { userId: "u-ada", name: "Ada" },
      }),
    ]);
    const line = screen.getByText("Ada switched the model to opus").closest<HTMLElement>("[data-machinery-row]")!;
    expect(line.dataset["machineryRow"]).toBe("info");
    expect(line.className).toContain("text-muted-foreground");
    // The id is the daemon's business, not the reader's.
    expect(document.body.textContent).not.toContain("u-ada");
  });

  /**
   * The unattributed reading, which every archive written before `by` existed produces — and so does
   * a local rebind whose connection never identified itself. It must read as a *fact about the
   * session* rather than as a missing field: the old sentence, unchanged, is exactly that.
   */
  it("keeps the plain sentence when the rebind names nobody", () => {
    mount([
      evt(0, "binding_changed", {
        tier: "T0",
        from: { vendor: "claude", mode: "sdk", model: "sonnet" },
        to: { vendor: "claude", mode: "sdk", model: "opus" },
        restarted: false,
      }),
    ]);
    expect(screen.getByText("Switched model to opus")).toBeDefined();
    expect(document.body.textContent).not.toContain("undefined");
    expect(document.body.textContent).not.toContain("anonymous");
  });

  it("names the actor on a mode change and on a restart too", () => {
    const { unmount } = mount([
      evt(0, "binding_changed", { tier: "T1", to: { mode: "pty" }, restarted: false, by: { userId: "u-1", name: "Bo" } }),
    ]);
    expect(screen.getByText("Bo switched to pty")).toBeDefined();
    unmount();

    mount([
      evt(0, "binding_changed", {
        tier: "T1",
        to: { mode: "pty" },
        restarted: true,
        lost: ["replay buffer"],
        by: { userId: "u-1", name: "Bo" },
      }),
    ]);
    expect(screen.getByText("Bo restarted it on pty - lost replay buffer")).toBeDefined();
  });

  /** The one thing the cull kept, and as words: a move that cost something has to say so inline. */
  it("names the mode when a rebind carries no model, and what the restart gave up", () => {
    mount([
      evt(0, "binding_changed", {
        tier: "T1",
        from: { vendor: "claude", mode: "sdk" },
        to: { vendor: "claude", mode: "pty" },
        restarted: true,
        lost: ["replay buffer"],
      }),
    ]);
    expect(screen.getByText("Restarted on pty - lost replay buffer")).toBeDefined();
  });

  /**
   * ACP reasoning (#231) renders as the reasoning the mirror already renders: `agent_thought_chunk`
   * folds into the same thinking block a run of `status { phase: "thinking" }` does, so the SDK
   * path and the transcript path are indistinguishable on screen instead of drawing the same
   * thought two ways.
   */
  it("renders a streamed thought as one thinking block rather than one row per chunk", () => {
    mount([
      evt(0, "agent_thought_chunk", { text: "two designs, " }),
      evt(1, "agent_thought_chunk", { text: "and the second is cheaper" }),
    ]);
    expect(screen.getByText(/two designs, and the second is cheaper/)).toBeDefined();
    // One block, and one *step* inside it. A chunk is a fragment of a thought rather than a thought,
    // so the header must not offer a step count: "2 steps" would report one sentence as two.
    expect(screen.queryAllByText("Thinking")).toHaveLength(1);
    expect(screen.queryAllByText(/steps/)).toHaveLength(0);
    // And no bare marker survives beside it.
    expect(screen.queryAllByText(/\[status\] thinking/)).toHaveLength(0);
  });

  /**
   * **The plan draws nothing in the transcript at all** (#1063). The Goals checklist and the
   * progress it used to summarise are the Summary card's now, and the owner's follow-up was that the
   * one surviving line - `[plan] 2/5` - was itself the frame to remove. Three plan shapes, because
   * each took a different branch of the renderer it replaced: entries, all-completed entries, and a
   * cleared plan.
   */
  it("draws no plan row, whatever the plan says", () => {
    for (const entries of [
      [
        { content: "read the spec", priority: "medium", status: "completed" },
        { content: "write the code", priority: "high", status: "in_progress" },
        { content: "ship it", priority: "low", status: "from-a-newer-daemon" },
      ],
      [{ content: "only one", priority: "high", status: "completed" }],
      [],
    ]) {
      const { container, unmount } = mount([evt(0, "plan", { entries })]);
      expect(screen.queryByTestId("plan-part")).toBeNull();
      expect(container.querySelector("[data-machinery-row='plan']")).toBeNull();
      // Not a fallback row either: the part is registered and renders `null`.
      expect(container.textContent).not.toContain("[cadre-plan]");
      // And no checklist leaked into the scrollback in its place.
      expect(screen.queryByText(/read the spec/)).toBeNull();
      expect(screen.queryByText(/\[plan\]/)).toBeNull();
      unmount();
    }
  });

  /**
   * Occupancy renders as one status row per turn, not one per update. A meter on the session header
   * is the better home and is still unbuilt, so this is the interim answer rather than the final one
   * - but a level that restates itself must not stack up, which is what this pins.
   */
  it("shows one occupancy row for a burst of usage updates, not one each", () => {
    mount([
      evt(0, "assistant_text", { text: "hello world" }),
      evt(1, "usage_update", { used: 12000, size: 200000 }),
      evt(2, "usage_update", { used: 13500, size: 200000 }),
      evt(3, "usage_update", { used: 14800, size: 200000 }),
    ]);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/Context 14800\/200000 tokens/)).toBeDefined();
    // The superseded readings are gone, not stacked above it. Scoped to the row's own line rather
    // than the whole tree: the newest reading's disclosure legitimately holds `"used": 14800`, and a
    // body search would match that.
    const rows = [...document.querySelectorAll("summary, div")].map((n) => n.textContent ?? "");
    expect(rows.filter((text) => /Context \d+\/200000/.test(text)).join(" ")).not.toMatch(/12000|13500/);
  });

  /**
   * Multi-human sessions are the case a chat layout is most likely to get wrong: the reader's own
   * turns go right and filled, everybody else's go left, named, and in a different bubble. The
   * author itself still comes from `metadata.custom`, which nothing but this renderer reads.
   */
  /**
   * **Every human turn is on the right, and it is named.**
   *
   * This used to assert the opposite for the reader's own turn ("on the right with *no* name
   * label"), because the side was the attribution: mine right, everyone else left. That could not
   * survive a session with more than two participants in it. "Left" meant another person, an
   * unattributed human *and* the agent all at once, so position — the one cue a reader takes in
   * without reading — distinguished nothing. It says exactly one thing now: right is a human.
   *
   * Which is why the name is no longer conditional. With the side carrying no identity, a run of
   * unlabelled bubbles would change author silently in the middle.
   */
  it("puts the reader's own turn on the right, under You", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], { viewerUserId: "u-2" });
    expect(screen.getByText("ship it")).toBeDefined();
    expect(turnFor("ship it").className).toContain("items-end");
    expect(bubbleFor("ship it").className).toContain("bg-primary");
    // The focus ring inside the reader's own bubble is the bubble's text colour: `--ring` is the
    // primary colour, so a focused link there drew primary on primary.
    expect(bubbleFor("ship it").className).toContain("[--ring:var(--primary-foreground)]");
    // "You", not the name it was sent under: for a local install that name was often its random id.
    expect(visibleSpeakers()).toEqual(["You"]);
  });

  it("puts another human's turn on the right too, named, in a bubble that is not the agent's", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(turnFor("ship it").className).toContain("items-end");
    expect(screen.getByText("Grace")).toBeDefined();
    // The fill is what tells the two humans apart now that the side does not, so it still has to
    // differ from the agent's — and from the reader's own, which the next test pins.
    expect(bubbleFor("ship it").className).not.toBe(bubbleFor("shipping").className);
  });

  /**
   * The two human fills stay distinct, which is load-bearing in a way it was not before: side used
   * to carry "whose is this" and now colour is the only thing that does.
   */
  it("draws the reader's own turn in a different fill from another person's", () => {
    const mine = render(
      <TranscriptRuntimeProvider
        events={[evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })]}
        sessionId="s-1"
        viewerUserId="u-2"
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    const mineClass = mine.container.querySelector<HTMLElement>('[data-turn="user"]')!.className;
    mine.unmount();
    const theirs = render(
      <TranscriptRuntimeProvider
        events={[evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })]}
        sessionId="s-1"
        viewerUserId="u-9"
      >
        <TranscriptThread />
      </TranscriptRuntimeProvider>,
    );
    expect(theirs.container.querySelector<HTMLElement>('[data-turn="user"]')!.className).not.toBe(mineClass);
  });

  /**
   * An unknown reader must not have someone else's words attributed to them. The *fill* is what
   * carries that now — the turn is still on the right, like every human turn — and the name is
   * still theirs rather than "You".
   */
  it("treats a turn as another human's when the reader is unknown", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })]);
    expect(turnFor("ship it").className).toContain("items-end");
    expect(bubbleFor("ship it").className).toContain("bg-primary/25");
    expect(screen.getByText("Grace")).toBeDefined();
  });

  it("names every turn in a run by one person, and tightens the continuations", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "user_message", { userId: "u-2", name: "Grace", text: "please" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getByText("ship it")).toBeDefined();
    expect(screen.getByText("please")).toBeDefined();
    /*
      Both labels visible, where this used to assert exactly one.

      The single label was the counterpart of the side rule: a run read as one block because it sat
      in one column under one heading. With every human turn in the same column that grouping no
      longer identifies anybody, so dropping the second name would leave a bubble whose author a
      reader has to scroll *up* to discover. `grouped` still tightens the spacing, which is the part
      of it that was about rhythm rather than about attribution.
    */
    expect(visibleSpeakers()).toEqual(["Grace", "Grace"]);
    expect(allSpeakers()).toEqual(["Grace", "Grace"]);
    expect(turnFor("ship it").className).toContain("mt-4");
    expect(turnFor("please").className).toContain("mt-1");
  });

  /**
   * `convert.ts` coerces a missing `userId`/`name` to `""`, so an id-only comparison would fold
   * two anonymous-but-differently-named people into one block and hide the second name.
   */
  it("does not group two different people who both arrive without an id", () => {
    mount(
      [
        evt(0, "user_message", { name: "Grace", text: "ship it" }),
        evt(1, "user_message", { name: "Alan", text: "not yet" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.getByText("Alan")).toBeDefined();
    expect(turnFor("not yet").className).toContain("mt-4");
  });

  /**
   * A turn carries what the person typed and, when they differ, what the model was actually sent -
   * an expanded slash command, a prepended AGENTS.md. The bubble is the human's words; the payload
   * sits behind a disclosure so an agent stays debuggable without putting words in someone's mouth.
   */
  it("shows the typed text in the bubble and the sent payload behind a disclosure", () => {
    const full = `<agents-instructions>${"x".repeat(500)}</agents-instructions>\nship it`;
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it", fullText: full, injected: [{ kind: "agents_instructions", chars: 521 }] })],
      { viewerUserId: "u-2" },
    );
    expect(screen.getByText("ship it")).toBeDefined();
    // The payload is present but collapsed, and the summary says how much was added.
    const details = container.querySelector("details");
    expect(details).not.toBeNull();
    expect(details?.open).toBe(false);
    expect(screen.getByText(/full input sent to the model/)).toBeDefined();
    expect(screen.getByText(/521/)).toBeDefined();
  });

  it("offers no disclosure when the payload is exactly what was typed", () => {
    const { container } = mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], {
      viewerUserId: "u-2",
    });
    expect(container.querySelector("details")).toBeNull();
  });

  /**
   * A long typed prompt is drawn whole (#1078, the owner: "always show full user prompt").
   *
   * Replaces the clamp test. The old one was measured from a real transcript - the largest human
   * turns run 290-499 characters - and the conclusion it drew was that they bury the reply. The
   * owner's answer is that the wall is the message: the reader of a long prompt is its author, and
   * a control pressed on every turn costs more than the scroll it saves.
   */
  it("draws a long human turn in full, with no control", () => {
    const long = `${"word ".repeat(120)}end`;
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: long })], { viewerUserId: "u-2" });

    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    // The whole turn, and its last word - which only an unclamped render reaches.
    expect(screen.getByText(long)).toBeDefined();
    expect(bubbleFor(long).textContent).toContain("end");
    expect(bubbleFor(long).textContent).not.toContain("…");
  });

  it("draws a 5,000-character prompt in full, with nothing to press", () => {
    // The owner's own shape of a wall - a pasted document rather than a typed sentence.
    const huge = Array.from({ length: 100 }, (_, i) => `Paragraph ${i}: ${"lorem ipsum dolor sit amet ".repeat(15)}`).join(
      "\n\n",
    );
    expect(huge.length).toBeGreaterThan(5000);
    const { container } = mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: huge })]);
    expect(container.textContent).toContain("Paragraph 99");
    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
    expect(screen.queryByRole("button", { name: "Show less" })).toBeNull();
    // Nothing written on the way: there is no state for this turn at all any more.
    expect(container.textContent).not.toContain("…\nParagraph");
  });

  it("leaves a short human turn and every agent turn unclamped", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: `${"word ".repeat(120)}end` }),
      ],
      { viewerUserId: "u-2" },
    );
    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
    expect(screen.getByText(`${"word ".repeat(120)}end`)).toBeDefined();
  });

  /**
   * "What I typed" and "what the model received" are different questions, and removing the prompt
   * clamp leaves the **second** control standing: it is the only thing that can answer "what was
   * the agent actually sent", and collapsing the two is how injected machine output comes to read
   * as something a person said (#1078 removed the first, not this one).
   */
  it("keeps the payload disclosure, and no longer offers a prompt toggle beside it", () => {
    const long = `${"word ".repeat(120)}end`;
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: long, fullText: `<agents-instructions/>\n${long}`, injected: [{ kind: "agents_instructions", chars: 22 }] })],
      { viewerUserId: "u-2" },
    );
    expect(container.querySelector("details")).not.toBeNull();
    expect(screen.getByText(/full input sent to the model/)).toBeDefined();
    // The prompt itself is on screen in full, not behind a control - the two are now one control
    // apart where they used to be two.
    expect(screen.getByText(long)).toBeDefined();
    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
  });

  /** A rewritten slash command strips nothing, so the toggle must not be gated on `injected`. */
  it("still offers the payload when nothing was stripped", () => {
    const { container } = mount(
      [evt(0, "user_message", { userId: "u-2", name: "Grace", text: "/model fable", fullText: "<command-name>model</command-name>", injected: [] })],
      { viewerUserId: "u-2" },
    );
    expect(container.querySelector("details")).not.toBeNull();
  });

  /**
   * A turn nobody can attribute is headed **"Unknown user"** - never the role noun "Human". A turn is
   * headed by who wrote it ("You" locally, a user name over a relay); where that is not known, it
   * says so. This is the archive reader's case, a relay too old to name an owner, and an owner row
   * that could not be read. Still not "Another person", which asserted a stranger.
   */
  it("says an unknown user, never Human, when nobody can say who typed", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9" });
    expect(screen.getByText("ship it")).toBeDefined();
    expect(screen.getByText("Unknown user")).toBeDefined();
    expect(screen.queryByText(/another person/i)).toBeNull();
    expect(screen.queryByText(/\bhuman\b/i)).toBeNull();
  });

  /** A local window: every human turn is the reader's, attributed or not. */
  it("calls every human turn You when the reader is the only human", () => {
    mount([
      evt(0, "user_message", { text: "ship it" }),
      evt(1, "user_message", { text: "and this", userId: "someone-else", name: "Someone" }),
    ], { viewerUserId: "u-9", onlyHumanIsReader: true });
    // Both turns, exactly: the attributed one too, which would otherwise read "Someone".
    const headings = [...document.querySelectorAll("[data-turn-speaker]")].map((n) => n.textContent);
    expect(headings).toEqual(["You", "You"]);
    expect(screen.queryByText("Someone")).toBeNull();
    expect(screen.queryByText("Unknown user")).toBeNull();
    expect(screen.queryByText(/\bhuman\b/i)).toBeNull();
  });

  /**
   * The mirrored case as it actually renders now: the vendor file records no author, so the label
   * comes from the machine's owner. Only that host's owner can reach its keyboard, which is what
   * makes the substitution sound.
   *
   * The **card** is asserted alongside the name because it is the second half of the fix: the id
   * turns a heading that was dead text into something a reader can click to ask "who is this".
   */
  it("names an unattributed turn after the machine's owner", () => {
    mount([evt(0, "user_message", { text: "ship it" })], {
      viewerUserId: "u-9",
      unattributedAuthor: { userId: "u-2", name: "Grace" },
    });
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.getByLabelText("about Grace")).toBeDefined();
    expect(screen.queryByText("Unknown user")).toBeNull();
    // Still not the reader's: naming the author says nothing about whose turn it is.
    expect(bubbleFor("ship it").className).toContain("bg-primary/25");
  });

  /**
   * An owner the relay could name but could not resolve a *name* for keeps the fallback rather than
   * printing a raw user id, and gets no card either - `SpeakerName` has nothing to head it with.
   */
  it("keeps the fallback for an owner with an id and no name", () => {
    mount([evt(0, "user_message", { text: "ship it" })], {
      viewerUserId: "u-9",
      unattributedAuthor: { userId: "u-2" },
    });
    expect(screen.getByText("Unknown user")).toBeDefined();
    expect(screen.queryByLabelText(/^about/)).toBeNull();
  });

  /**
   * A name with no id behind it - a relay that resolved the display name for an owner row it has
   * since lost - heads the turn as plain text. The same posture an `@mention` minted on a foreign
   * relay gets: print what is known, open no card about an id nothing can resolve.
   */
  it("heads a turn with an owner name that carries no id, without a card", () => {
    mount([evt(0, "user_message", { text: "ship it" })], {
      viewerUserId: "u-9",
      unattributedAuthor: { name: "Grace" },
    });
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.queryByLabelText("about Grace")).toBeNull();
  });

  /**
   * A mirrored session on this machine: the transcript file records no identity for whoever typed,
   * but "human-started, here" says it was the reader. Their own words must not come back drawn as
   * a stranger's, which is what the fabricated `human` author used to cause.
   */
  it("claims an unattributed turn when the session was typed on this machine", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9", ownsUnattributed: true });
    expect(turnFor("ship it").className).toContain("items-end");
    expect(bubbleFor("ship it").className).toContain("bg-primary");
    expect(screen.getByText("You")).toBeDefined();
  });

  /**
   * `You`, not the reader's own display name, and the caller is what guarantees it: `SessionPanel`
   * withholds `unattributedAuthor` exactly when the turn is the reader's. Asserted here rather than
   * only there because the provider is the seam a future caller would get wrong -- passing both
   * would silently swap `You` for a name, and the precedence rule inside `humanSpeaker` would let it.
   */
  it("says You rather than a name for a session the reader owns", () => {
    mount([evt(0, "user_message", { text: "ship it" })], {
      viewerUserId: "u-2",
      ownsUnattributed: true,
    });
    expect(screen.getByText("You")).toBeDefined();
    expect(screen.queryByText("Unknown user")).toBeNull();
  });

  /*
    Asserted on the **fill** rather than on the side, which is where ownership moved when every human
    turn went to the right. `bg-primary/25` is somebody else's; the solid `bg-primary` is the
    reader's. Sides no longer answer this question, so a side assertion would pass for both.
  */
  it("does not claim an unattributed turn when the session is mirrored from elsewhere", () => {
    mount([evt(0, "user_message", { text: "ship it" })], { viewerUserId: "u-9", ownsUnattributed: false });
    expect(bubbleFor("ship it").className).toContain("bg-primary/25");
  });

  /**
   * The session-level rule answers only for turns with *no* author. A turn naming somebody else
   * still belongs to them, whatever kind of session it arrived in - otherwise a shared mirror
   * would hand the reader every participant's words.
   */
  it("never lets the session rule override an explicit author", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], {
      viewerUserId: "u-9",
      ownsUnattributed: true,
    });
    expect(bubbleFor("ship it").className).toContain("bg-primary/25");
    expect(screen.getByText("Grace")).toBeDefined();
  });

  /**
   * The machine's owner is an inference about the *host*; a stamped author is a fact about the
   * *message*. So a turn CADRE attributed keeps its author even where the owner is known and
   * differs - which is every turn typed through the desktop on somebody else's shared machine.
   */
  it("lets a stamped author outrank the machine's owner", () => {
    mount([evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" })], {
      viewerUserId: "u-9",
      unattributedAuthor: { userId: "u-5", name: "Dave" },
    });
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.queryByText("Dave")).toBeNull();
  });

  /** A user turn after an agent turn is a new block, whoever spoke last. */
  it("does not group a turn that follows the agent", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
        evt(2, "user_message", { userId: "u-2", name: "Grace", text: "please" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getAllByText("Grace")).toHaveLength(2);
    expect(turnFor("please").className).toContain("mt-4");
  });

  it("names both people when two humans alternate", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-2", name: "Grace", text: "ship it" }),
        evt(1, "user_message", { userId: "u-3", name: "Alan", text: "not yet" }),
      ],
      { viewerUserId: "u-9" },
    );
    expect(screen.getByText("Grace")).toBeDefined();
    expect(screen.getByText("Alan")).toBeDefined();
  });

  /**
   * Closed, a call is its header line and nothing else; opened, its card holds every line of the
   * output, **wrapped** (#1029). Codex's reference cuts long lines and scrolls sideways; here a long
   * line breaks at the edge and long output is capped vertically with its own scroll.
   *
   * Asserted on the declarations because jsdom has no layout; `e2e/tool-row-wrap.spec.ts` measures
   * the real boxes.
   */
  it("shows a closed tool call as its header alone, and every line wrapped once opened", () => {
    const long = `${"x".repeat(400)}\n${"y".repeat(400)}\n${"z".repeat(400)}\n${"w".repeat(400)}`;
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "a.ts" } }),
      evt(1, "tool_result", { toolCallId: "t-1", output: long }),
    ]);
    const output = () => container.querySelector('[data-tool-call="Read"] [data-tool-output][aria-label="Output"]');

    expect(output()).toBeNull();
    expect(container.querySelector("[data-tool-card]")).toBeNull();
    expect(callHeader(container, "Read").textContent).toContain("a.ts");

    fireEvent.click(callHeader(container, "Read"));
    const block = output()!;
    for (const first of ["x", "y", "z", "w"]) expect(block.textContent).toContain(first.repeat(400));
    expect(block.className).toContain("whitespace-pre-wrap");
    expect(block.className).toContain("[overflow-wrap:anywhere]");
    // 1,600 characters is past the fold, so it is clipped - never scrolled (#1064) - and offers the rest.
    expect(block.className).toContain("max-h-64");
    expect(block.className).toContain("overflow-hidden");
    expect(block.className).not.toMatch(/overflow-(y-)?(auto|scroll)/);
    expect(block.hasAttribute("tabindex")).toBe(false);
    const more = container.querySelector<HTMLButtonElement>("[data-tool-output-toggle]")!;
    expect(more.textContent).toBe("Show full output");
    fireEvent.click(more);
    // Unfolded: no cap at all, and `clip` rather than `hidden` - neither is a scroll box (#1064).
    expect(output()!.className).not.toContain("max-h-64");
    expect(output()!.className).toContain("overflow-clip");
    expect(output()!.className).not.toMatch(/overflow-(y-)?(auto|scroll)/);
  });

  it("folds a tool result onto its call and expands both halves together", () => {
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Read", input: { file_path: "src/App.tsx" } }),
      evt(1, "tool_result", { toolCallId: "t-1", output: { ok: true } }),
    ]);

    // Closed, neither the input nor the result is on screen - the header is the whole row. Asserted
    // before the click so this cannot pass whether or not expanding does anything.
    expect(screen.queryByText(/"ok": true/)).toBeNull();
    expect(screen.queryByText(/file_path/)).toBeNull();

    fireEvent.click(callHeader(container, "Read"));
    expect(screen.getByText(/file_path/)).toBeDefined();
    expect(screen.getByText(/"ok": true/)).toBeDefined();
  });

  it("renders an orphaned tool result without inventing a call line", () => {
    // An orphan has no header to click, so its output is drawn outright: there is no disclosure to
    // put it behind, and hiding it would leave a row that says nothing at all.
    mount([evt(0, "tool_result", { toolCallId: "t-missing", output: "stranded output" })]);
    expect(screen.getByText("stranded output")).toBeDefined();
    expect(document.querySelector("[data-tool-call]")).toBeNull();
  });

  it("labels a failed tool result as an error rather than as ok", () => {
    const { container } = mount([
      evt(0, "tool_call", { toolCallId: "t-1", name: "Bash" }),
      evt(1, "tool_result", { toolCallId: "t-1", output: "CADRE refused the call", isError: true }),
    ]);
    // The icon's colour is decorative; the failure is said in words twice over: an `sr-only` status
    // inside the toggle, and a visible word outside the truncated target (itself `aria-hidden`, so
    // the toggle's name says it once).
    const header = callHeader(container, "Bash");
    expect(header.querySelector(".sr-only")?.textContent).toContain("failed");
    const visible = container.querySelector("[data-tool-failed]");
    expect(visible?.textContent).toBe("Failed");
    expect(visible?.getAttribute("aria-hidden")).toBe("true");
    expect(visible?.closest(".truncate")).toBeNull();
    expect(container.querySelector('[data-tool-call="Bash"]')?.getAttribute("data-tool-state")).toBe("failed");
    expect(screen.queryByText("succeeded")).toBeNull();

    fireEvent.click(header);
    expect(screen.getByText("CADRE refused the call")).toBeDefined();
  });
});

describe("transcript composer", () => {
  // `ComposerRuntimeCore.send` awaits its (empty) attachment tasks before calling `onNew`, so the
  // send lands a microtask later even with no attachments configured.
  it("submits trimmed text on Enter and clears the input", async () => {
    const onSend = vi.fn();
    mount([], { onSend });
    const box = screen.getByPlaceholderText<HTMLTextAreaElement>("Type a message...");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hi"));
    expect(box.value).toBe("");
  });

  it("disables the input when the session cannot take input", () => {
    mount([], { onSend: vi.fn(), disabled: true });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(true);
  });

  it("leaves the input enabled for a session that can take input", () => {
    mount([], { onSend: vi.fn() });
    expect(screen.getByRole<HTMLTextAreaElement>("textbox").disabled).toBe(false);
  });

  /**
   * Submission was Enter-only, which is not reachable for switch access or some dictation setups,
   * and is not discoverable at all. The button follows the same send rule Enter does.
   */
  it("offers a Send control that follows the same rule as Enter", async () => {
    const onSend = vi.fn();
    mount([], { onSend });
    const send = screen.getByRole("button", { name: "Send message" });
    // Nothing typed: the same state in which Enter does nothing.
    expect((send as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "  ship it  " } });
    expect((send as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(send);
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("ship it"));
  });

  /** The placeholder was the accessible name, and a placeholder is gone as soon as there is text. */
  it("keeps an accessible name after the first keystroke", () => {
    mount([], { onSend: vi.fn() });
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.getAttribute("aria-label")).toBe("Message");
    fireEvent.change(box, { target: { value: "half a thought" } });
    // The placeholder is still the e2e selector, and no longer the only name.
    expect(box.getAttribute("placeholder")).toBe("Type a message...");
    expect(screen.getByLabelText("Message")).toBe(box);
  });

  /** A disabled composer used to explain itself with `opacity-50` and nothing else. */
  it("says why it cannot be typed in, and points the description at the field", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" disabled>
        <TranscriptComposer reason="You are an observer in this session." />
      </TranscriptRuntimeProvider>,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/observer/i);
  });

  /**
   * The note must be *reachable*, not merely present: it is the answer to "why can I not type", and
   * a paragraph a screen reader never reaches does not answer it. So this asserts the wiring through
   * `aria-describedby`, the way the observer case above does, rather than that the words exist
   * somewhere in the document.
   *
   * It deliberately does not pin the exact phrasing. The previous assertion matched `/read-only/i`
   * against copy that read "Read-only mirror - this session was started outside CADRE", and so was
   * holding in place both the deleted `mirror` concept and the origin-based justification that
   * `SessionState` replaced.
   */
  it("describes a read-only composer with a reachable note, and disables it", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" disabled>
        <TranscriptComposer readOnly />
      </TranscriptRuntimeProvider>,
    );
    const box = screen.getByRole<HTMLTextAreaElement>("textbox");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/cannot be written/i);
  });
});

/**
 * Files into the composer, by the two routes people actually use.
 *
 * Both are library code - `ComposerPrimitive.Input`'s paste handler and
 * `ComposerPrimitive.AttachmentDropzone`'s drop handler - and both do nothing at all unless
 * `capabilities.attachments` is true, which is exactly `!!adapters.attachments` on the runtime.
 * So these cases are about the wiring: that the adapter reaches the runtime, that what it stages
 * comes back out in the text handed to `onSend`, and that a composer nobody may type in cannot be
 * dropped on either.
 *
 * The events are hand-built because jsdom implements neither `DataTransfer` nor `ClipboardEvent`'s
 * file list; `dataTransfer`/`clipboardData` are defined onto a plain `Event`, which is the same
 * shape the library's own dropzone test uses.
 */
describe("transcript composer attachments", () => {
  function png(name = "shot.png"): File {
    return new File(["not really a png"], name, { type: "image/png" });
  }

  function dropOf(files: File[]): Event {
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { files, types: ["Files"] },
      configurable: true,
    });
    return event;
  }

  function pasteOf(files: File[]): Event {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { files }, configurable: true });
    return event;
  }

  /** The real staging adapter over a machine that accepts everything, so paths look like paths. */
  function withAdapter(props: { disabled?: boolean } = {}) {
    const onSend = vi.fn();
    const writes: string[] = [];
    const attachments = createStagingAttachmentAdapter({
      machineId: "m1",
      cwd: "/w/proj",
      makeDir: async () => {},
      writeFile: async (_machineId: string, path: string) => { writes.push(path); },
    });
    render(
      <TranscriptRuntimeProvider
        events={[]}
        sessionId="s-1"
        onSend={onSend}
        attachments={attachments}
        {...props}
      >
        <TranscriptComposer />
      </TranscriptRuntimeProvider>,
    );
    return { onSend, writes };
  }

  it("takes a pasted image", async () => {
    withAdapter();
    fireEvent(screen.getByRole("textbox"), pasteOf([png()]));
    await waitFor(() => expect(screen.getByText("shot.png")).toBeDefined());
  });

  it("takes a dropped file", async () => {
    withAdapter();
    // Fired at the field rather than at the wrapper: `drop` bubbles, and the dropzone listens in
    // the capture phase, so a file let go over the text box passes through it exactly as it does in
    // a browser. It also keeps the test off a selector for an element that has no name of its own.
    fireEvent(screen.getByRole("textbox"), dropOf([new File(["log"], "server.log", { type: "text/plain" })]));
    await waitFor(() => expect(screen.getByText("server.log")).toBeDefined());
  });

  /**
   * The whole point of the feature, in one assertion: the bytes go to the machine and the message
   * says where. The path is matched by shape rather than spelled out because the stamp in it is a
   * clock reading, and the thing under test is that the *same* path was written and sent.
   */
  it("stages the file and sends its path alongside the typed text", async () => {
    const { onSend, writes } = withAdapter();
    const box = screen.getByRole("textbox");
    fireEvent(box, pasteOf([png()]));
    await waitFor(() => expect(screen.getByText("shot.png")).toBeDefined());
    fireEvent.change(box, { target: { value: "what is wrong here" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    await waitFor(() => expect(onSend).toHaveBeenCalled());
    const sent = String(onSend.mock.calls[0]?.[0]);
    expect(sent).toMatch(/^what is wrong here\n\n\/w\/proj\/\.cadre\/attachments\/\d{8}-\d{6}-\d+[a-z0-9]{5}-shot\.png$/);
    expect(writes).toContain(sent.split("\n\n")[1]);
  });

  /** A screenshot pasted with nothing typed is still a message: "look at this" is implied. */
  it("sends the path alone when nothing was typed", async () => {
    const { onSend } = withAdapter();
    fireEvent(screen.getByRole("textbox"), pasteOf([png()]));
    await waitFor(() => expect(screen.getByText("shot.png")).toBeDefined());
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    await waitFor(() => expect(onSend).toHaveBeenCalled());
    expect(String(onSend.mock.calls[0]?.[0])).toMatch(/^\/w\/proj\/\.cadre\/attachments\//);
  });

  /**
   * An observer's composer must refuse files too, and this is **not** covered by `isDisabled`.
   *
   * The dropzone reads `capabilities.attachments` and its own `disabled` prop and never asks
   * whether the thread is disabled; the paste handler reads `addAttachmentOnPaste` and the same
   * capability. So both gates are this component's to close, and without them a viewer who cannot
   * type could still push a file onto somebody else's machine.
   */
  it("refuses both routes while the composer is disabled", async () => {
    withAdapter({ disabled: true });
    fireEvent(screen.getByRole("textbox"), pasteOf([png()]));
    fireEvent(screen.getByRole("textbox"), dropOf([png("dragged.png")]));
    await waitFor(() => expect(screen.getByRole("textbox")).toHaveProperty("disabled", true));
    expect(screen.queryByText("shot.png")).toBeNull();
    expect(screen.queryByText("dragged.png")).toBeNull();
    // Present but dead, the way Send is: the capability exists on this composer, it is this moment
    // that does not allow it. Absent would say the session cannot take files at all.
    expect(screen.getByRole("button", { name: "Attach a file" })).toHaveProperty("disabled", true);
  });

  /**
   * No adapter, no paperclip - hidden rather than disabled.
   *
   * `useComposerAddAttachment` reports disabled only for `!composer.isEditing`, which a thread
   * composer never is, so a button rendered here unconditionally would be a live control that
   * opens a file picker and then silently discards what the user chose.
   */
  it("offers no attach button when there is nowhere to put a file", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" onSend={vi.fn()}>
        <TranscriptComposer />
      </TranscriptRuntimeProvider>,
    );
    expect(screen.queryByRole("button", { name: "Attach a file" })).toBeNull();
  });

  /** A refusal has to be reachable from the field, not merely printed near it. */
  it("says why a file did not attach, where the field points", () => {
    render(
      <TranscriptRuntimeProvider events={[]} sessionId="s-1" onSend={vi.fn()}>
        <TranscriptComposer problem="huge.bin is 91 MB. Attachments are limited to 32 MB." />
      </TranscriptRuntimeProvider>,
    );
    const box = screen.getByRole("textbox");
    const ids = (box.getAttribute("aria-describedby") ?? "").split(" ").filter((id) => id !== "");
    const described = ids.map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(described).toMatch(/limited to 32 MB/);
    expect(screen.getByRole("alert").textContent).toMatch(/huge\.bin/);
  });
});

describe("read-only transcript", () => {
  it("renders events with no composer at all", () => {
    render(<ReadOnlyTranscript events={[evt(0, "assistant_text", { text: "archived hello" })]} sessionId="s-1" />);
    expect(screen.getByText("archived hello")).toBeDefined();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  /**
   * The archive reader mounts this with **no `AppProvider` above it**, so anything the renderer
   * reaches for through context has to have a working default. `usePlatform` does (the module
   * platform), which is what lets a markdown link still know where to open; a hook that threw
   * here would take the whole archive view down and only in the archive view.
   */
  it("renders markdown without an AppProvider above it", () => {
    const { container } = render(
      <ReadOnlyTranscript
        events={[evt(0, "assistant_text", { text: "# Archived\n\nwith `code` and [a link](https://x.test/)" })]}
        sessionId="s-1"
      />,
    );
    // `h3`: a chat heading is demoted two levels so a turn cannot claim to be the page title.
    expect(container.querySelector("h3")?.textContent).toBe("Archived");
    expect(container.querySelector("code")?.textContent).toBe("code");
    expect(container.querySelector("a[data-markdown-link=external]")).not.toBeNull();
  });
});

/**
 * Markdown on the chat surface.
 *
 * The renderer itself is covered in `markdown/Markdown.test.tsx`; what is asserted here is the
 * *wiring* - which turns get it, and what the clamped preview does about it.
 */
describe("transcript markdown", () => {
  it("renders an agent turn as markdown", () => {
    const { container } = mount([
      evt(0, "assistant_text", { text: "## Done\n\nEdited `forward.ts`:\n\n```ts\nconst a = 1;\n```" }),
    ]);
    // `## Done` renders as `h4` - see `Markdown.tsx`'s heading ladder for why a chat demotes.
    expect(container.querySelector("h4")?.textContent).toBe("Done");
    expect(container.querySelector("pre code")?.textContent).toContain("const a = 1;");
    // The screenshot that started this: literal backticks in an agent bubble.
    expect(container.textContent).not.toContain("`forward.ts`");
  });

  it("renders a short human turn as markdown too", () => {
    const { container } = mount([evt(0, "user_message", { text: "please fix `forward.ts`" })]);
    expect(container.querySelector("code")?.textContent).toBe("forward.ts");
  });

  /**
   * A human turn is parsed as markdown from the first paint, however long (#1078).
   *
   * This used to be the counter-example that kept the *preview* plain text - the cut landed inside
   * the fence, and an open fence swallows the rest of the message into a code block. With the cut
   * gone there is one rendering path, so the fence is a real `<pre>` immediately, and the literal
   * backticks are nowhere on screen.
   */
  it("parses a long human turn's fence as markdown from the first paint", () => {
    const text = `\`\`\`sql\nSELECT ${"col, ".repeat(60)}\nFROM t;\n\`\`\``;
    expect(text.length).toBeGreaterThan(240);
    const { container } = mount([evt(0, "user_message", { text })]);
    expect(container.querySelector("pre")).not.toBeNull();
    expect(container.querySelector("pre")!.textContent).toContain("SELECT col");
    expect(container.textContent).not.toContain("```sql");
    expect(screen.queryByRole("button", { name: /show the whole prompt/i })).toBeNull();
  });
});

/**
 * The live window.
 *
 * The runtime builds a per-message resource graph for every message it holds, and that is a linear
 * term paid on every streamed token whether or not the message is on screen. So the transcript
 * hands `useExternalStoreRuntime` a window of the conversation rather than the conversation.
 *
 * The unit is what these pin hardest. Windowing over the *thread's* message ids - which is what
 * this used to do - is defeated by exactly the ordinary case: `joinExternalMessages` folds a
 * contiguous assistant run into one message, and `assistant_text`, `tool_call` and `tool_result` all
 * carry the assistant role, so a long autonomous run is a single id and every part of it mounts.
 */
describe("transcript windowing", () => {
  const turns = (count: number): SessionEventMsg[] =>
    Array.from({ length: count }, (_, i) =>
      evt(i, "user_message", { userId: "u-1", name: "Ada", text: `turn ${i}` }));

  it("mounts only the newest window of a long transcript", () => {
    const { container } = mount(turns(400));

    // 400 user turns are 400 messages: a user role flushes the assistant run, so none are joined.
    expect(container.querySelectorAll("[data-turn=user]")).toHaveLength(120);
    expect(screen.queryByText("turn 0")).toBeNull();
    expect(screen.queryByText("turn 279")).toBeNull();
    expect(screen.getByText("turn 280")).toBeDefined();
    expect(screen.getByText("turn 399")).toBeDefined();
    expect(container.querySelector("[data-holding-back]")?.getAttribute("data-holding-back")).toBe("280");
  });

  /**
   * The window is the *thread*, not a subset of it that has been rendered - and this is the only
   * assertion that can tell the two apart from the DOM.
   *
   * `selectGroupedWithPrevious` asks the thread for `messages[index - 1]`. Held back by the renderer,
   * turn 280 has turn 279 behind it and reads as a continuation. Held back by the runtime, it is the
   * first message there is, and opens a block. A rendering-only window passes every other assertion
   * here and fails this one.
   *
   * **Read off the spacing, not off the headings.** It used to assert one visible speaker across all
   * 120 mounted turns, which was the same fact seen through the rule that suppressed a continuation's
   * name. That rule is gone — every human turn is named now, because the side stopped saying who was
   * speaking — so the surviving consequence of `grouped` is the margin: `mt-4` opens a block, `mt-1`
   * continues one.
   */
  it("makes the window the whole of what the runtime holds, not a slice of what it renders", () => {
    mount(turns(400));
    expect(turnFor("turn 280").className).toContain("mt-4");
    // And its neighbour is a continuation, so the assertion above is about the window's edge rather
    // than about every turn having opened a block.
    expect(turnFor("turn 281").className).toContain("mt-1");
  });

  /**
   * **The nav rail indexes the conversation; the window only decides what is mounted.**
   *
   * The rail was built from the *runtime's* rounds, which is the window — so a four-hundred-round
   * conversation offered a rail of a hundred and twenty dots and gave no sign that the other two
   * hundred and eighty existed. A control whose whole job is "here is everything, jump to any of it"
   * was quietly answering for a slice.
   *
   * The two assertions have to be made together. "400 dots" alone would also pass if the window had
   * been abandoned and every message mounted, which is the cost the window exists to avoid — so the
   * mounted count is pinned in the same breath.
   */
  it("puts a dot on the rail for every round, including the ones the window holds back", () => {
    const { container } = mount(turns(400));
    expect(container.querySelectorAll("[data-round-dot]")).toHaveLength(400);
    expect(container.querySelectorAll("[data-turn=user]")).toHaveLength(120);
  });

  /**
   * A dot for a round that is not mounted has nothing to scroll to, so pressing it used to do
   * nothing at all — the rail grew the dots and stayed just as useless for the rounds that needed
   * them. Clicking mounts back to it.
   */
  it("mounts a held-back round when its dot is pressed", async () => {
    const { container } = mount(turns(400));
    expect(screen.queryByText("turn 0")).toBeNull();
    const first = container.querySelector<HTMLElement>("[data-round-dot]")!;
    await act(async () => { fireEvent.click(first); });
    await waitFor(() => expect(screen.getByText("turn 0")).toBeDefined());
  });

  /** A transcript that fits must render exactly what it rendered before the window existed. */
  it("holds nothing back from a transcript that fits, and marks no sentinel", () => {
    const { container } = mount(turns(20));
    expect(container.querySelectorAll("[data-turn=user]")).toHaveLength(20);
    expect(screen.getByText("turn 0")).toBeDefined();
    expect(container.querySelector("[data-holding-back]")).toBeNull();
  });

  /**
   * The window's arithmetic, which the DOM cannot show: assistant-ui's external store does not
   * pick up a re-rendered `events` prop under Testing Library (it does not today either, with or
   * without the window), so the two properties that decide whether a reader keeps their place are
   * asserted on the function that decides them.
   */
  it("extends downwards as output arrives, and never slices past a shorter transcript", () => {
    // 200 messages, window of 120: the reader is looking at 80..199.
    expect(windowStart(80, 200)).toBe(80);
    // One more arrives. The start does not move, so nothing on screen moves either.
    expect(windowStart(80, 201)).toBe(80);
    expect(windowStart(80, 400)).toBe(80);
    // The same pane, retargeted at a transcript shorter than the request it accumulated.
    expect(windowStart(80, 100)).toBe(0);
    expect(windowStart(80, 0)).toBe(0);
    // A fresh window on a long transcript holds back everything but the newest step.
    expect(windowStart(880, 1000)).toBe(880);
  });

  /**
   * The defect the unit change exists for, and the ordinary shape of an autonomous session: a run
   * of agent output with no human turn in it anywhere.
   *
   * The whole run is **one** message - asserted here, because that is the thing that made the old
   * id window a no-op - and the window still has to bound how much of it is live. Measured before
   * the change: 4,000 pure-assistant events put 11,025 nodes under the viewport and the window
   * reported it was holding back nothing at all.
   */
  it("bounds a long assistant run, which the join collapses into a single message", () => {
    const { container } = mount(
      Array.from({ length: 400 }, (_, i) => evt(i, "assistant_text", { text: `step ${i}` })),
    );

    expect(container.querySelectorAll("[data-turn-speaker]")).toHaveLength(1);
    expect(container.querySelectorAll("[data-turn=assistant]")).toHaveLength(120);
    expect(screen.queryByText("step 0")).toBeNull();
    expect(screen.queryByText("step 279")).toBeNull();
    expect(screen.getByText("step 280")).toBeDefined();
    expect(screen.getByText("step 399")).toBeDefined();
    expect(container.querySelector("[data-holding-back]")?.getAttribute("data-holding-back")).toBe("280");
  });

  /**
   * A run of tool calls is the same shape and the same message, so it bounds the same way - and it
   * is the one where slicing could have been visibly wrong.
   *
   * The result of a call made *above* the window has nowhere to fold, and a converter that only saw
   * the window would call it an orphan and draw a `[tool] unknown` line for a call that plainly
   * happened. The conversion stays whole-array precisely so it does not: the result rides on its own
   * call part, which is above the window, so it renders nowhere rather than wrongly.
   */
  it("bounds a run of tool calls, and invents no orphan for a result whose call is held back", () => {
    const events: SessionEventMsg[] = [
      evt(0, "tool_call", { toolCallId: "long-running", name: "Bash", input: { command: "sleep" } }),
      ...Array.from({ length: 300 }, (_, i) =>
        evt(i + 1, "tool_call", { toolCallId: `t-${i}`, name: "Read", input: { file_path: `f-${i}.ts` } })),
      evt(400, "tool_result", { toolCallId: "long-running", output: "slept" }),
    ];
    const { container } = mount(events);

    expect(container.querySelectorAll("[data-turn-speaker]")).toHaveLength(1);
    // A run of consecutive calls is now one folded row (requirement 6), and this transcript is
    // nothing *but* such a run - so the calls have to be opened before they can be counted. The
    // window bound is what this test is about, and it is unchanged by the fold.
    expandEveryToolRun(container);
    // 120 live entries: the last 119 `tool_call`s plus the `tool_result`, which folds into a call
    // that is not here and therefore draws nothing of its own.
    expect(container.querySelectorAll('[data-tool-call="Read"]')).toHaveLength(119);
    expect(container.querySelector(`[data-tool-call="${UNKNOWN_TOOL_NAME}"]`)).toBeNull();
    expect(screen.queryByText("slept")).toBeNull();
    expect(container.querySelector("[data-holding-back]")?.getAttribute("data-holding-back")).toBe("182");
  });

  /**
   * The window that would otherwise render nothing at all, and strand the reader there.
   *
   * A tool result is not a message - the library folds it into the call it names and ignores it when
   * that call is elsewhere - so a window made entirely of results has no content, no scrollbar, no
   * scroll event, and therefore no way to ask for the calls above it. 120 parallel calls followed by
   * their 120 results is the input. `windowHead` backs the window off onto the last real message
   * instead, so the calls those results belong to come with them.
   */
  it("never opens a window on nothing, when the newest step is all tool results", () => {
    const events: SessionEventMsg[] = [
      ...Array.from({ length: 120 }, (_, i) =>
        evt(i, "tool_call", { toolCallId: `c-${i}`, name: "Read", input: { file_path: `f-${i}.ts` } })),
      ...Array.from({ length: 120 }, (_, i) => evt(200 + i, "tool_result", { toolCallId: `c-${i}`, output: `body ${i}` })),
    ];
    const { container } = mount(events);

    // Backed off onto call 119, so the window is that call plus every result - each of which now has
    // the call it folds into. Nothing renders as an orphan and nothing renders empty.
    expect(container.querySelector("[data-holding-back]")?.getAttribute("data-holding-back")).toBe("119");
    // One call, under one run header — a lone call is a run of one, so that every call in the
    // transcript sits at the same indent. See `ToolRun.tsx`.
    expect(container.querySelectorAll('[data-tool-call="Read"]')).toHaveLength(1);
    expect(container.querySelectorAll("[data-tool-run]")).toHaveLength(1);
    expect(container.querySelector(`[data-tool-call="${UNKNOWN_TOOL_NAME}"]`)).toBeNull();
    // Its output is behind the header now (requirement 7), so the click is what proves the result
    // really came with the call it folds into rather than being dropped.
    fireEvent.click(callHeader(container, "Read"));
    expect(screen.getByText("body 119")).toBeDefined();
  });

  /**
   * The tail rule, which has to hold on the render it is needed rather than on the commit after.
   *
   * A pane mounted before its backfill lands goes from nothing to thousands of messages in one
   * render. Deciding the window in an effect hands the runtime every one of them first - one frame
   * of exactly the cost the window exists to prevent, on the path where the transcript is longest.
   */
  it("follows the tail from the bottom, and only from the bottom", () => {
    // A conversation that arrives all at once, under a reader who has not scrolled anywhere.
    expect(liveWindowStart(0, 10_000, true)).toBe(9880);
    // The slack: the window is not moved for every message, only once the tail has run past it by
    // a whole `WINDOW_SLACK`. In between it simply holds a few more than a step.
    expect(liveWindowStart(9880, 10_000, true)).toBe(9880);
    expect(liveWindowStart(9880, 10_020, true)).toBe(9880);
    expect(liveWindowStart(9880, 10_040, true)).toBe(9920);
    // A reader who has scrolled up keeps their window wherever they put it, however much arrives.
    expect(liveWindowStart(0, 10_000, false)).toBe(0);
    expect(liveWindowStart(880, 10_000, false)).toBe(880);
    // And still never past the end.
    expect(liveWindowStart(880, 100, false)).toBe(0);
    expect(liveWindowStart(880, 100, true)).toBe(0);
  });
});

/**
 * What the transcript is, and when it speaks.
 *
 * A screen reader gets the transcript as one linear stream, so two things have to be true that the
 * visual design does not need: the region has to identify itself as a log, and each turn has to name
 * its speaker. And the announcements have to be keyed to *completed* output - a live region over
 * streaming tokens reads the reader a partial sentence per token and never lets them finish one.
 */
describe("transcript accessibility", () => {
  it("is a log, and does not announce its own content", () => {
    mount([evt(0, "assistant_text", { text: "hello" })]);
    const log = screen.getByRole("log");
    expect(log.getAttribute("aria-label")).toBe("transcript");
    // The liveness is deliberately off here: the announcer below owns announcements, and `log`
    // implies `polite`, so leaving it implicit is a per-token flood.
    expect(log.getAttribute("aria-live")).toBe("off");
  });

  it("names the speaker of every turn, including the reader's own", () => {
    mount(
      [
        evt(0, "user_message", { userId: "u-1", name: "Ada", text: "ship it" }),
        evt(1, "assistant_text", { text: "shipping" }),
      ],
      { viewerUserId: "u-1" },
    );
    // "You" for the reader's own turn, on screen as well as in the tree; everyone else is named.
    expect(allSpeakers()).toEqual(["You", "Agent"]);
    expect(visibleSpeakers()).toEqual(["You"]);
  });

  /**
   * A turn nobody can attribute — no author on the message and no owner from the session, which is
   * the archive reader's case. The label describes what is known and no more, and it is drawn:
   * with the side no longer distinguishing the agent from a person, a bubble with no heading at all
   * would be the one row whose speaker is unstated on screen.
   *
   * `Unknown user` and not `Another person`, which claimed a stranger nothing here establishes.
   */
  it("calls an unattributed human turn what it is instead of inventing a participant", () => {
    mount([evt(0, "user_message", { text: "mirrored, nobody recorded who typed" })]);
    expect(allSpeakers()).toEqual(["Unknown user"]);
    expect(visibleSpeakers()).toEqual(["Unknown user"]);
  });

  /**
   * ...and the ordinary mirrored case, which now has a name in it: the session supplies the host's
   * owner, so the accessible heading names a person rather than a role. Screen-reader parity is the
   * point of asserting both trees — the name is the identification for every reader.
   */
  it("announces the machine's owner for a mirrored turn", () => {
    mount([evt(0, "user_message", { text: "mirrored, typed by the owner" })], {
      unattributedAuthor: { userId: "u-2", name: "Grace" },
    });
    expect(allSpeakers()).toEqual(["Grace"]);
    expect(visibleSpeakers()).toEqual(["Grace"]);
  });

  /** The reader's own unattributed turn — the session they are driving from their own keyboard. */
  it("says 'You' only when the turn carries no name at all and the reader owns it", () => {
    mount([evt(0, "user_message", { text: "typed here" })], { ownsUnattributed: true });
    expect(allSpeakers()).toEqual(["You"]);
  });

  it("announces a turn once it stops arriving, and never mid-token", () => {
    vi.useFakeTimers();
    // Fake timers also drive `requestAnimationFrame`, which is where assistant-ui's viewport calls
    // `scrollTo` - absent in jsdom, and nothing this test is about.
    const scrollTo = Element.prototype.scrollTo;
    Element.prototype.scrollTo = () => {};
    try {
      const view = render(
        <TranscriptRuntimeProvider events={[evt(0, "assistant_text", { text: "the answer is " })]} sessionId="s-1">
          <TranscriptThread />
        </TranscriptRuntimeProvider>,
      );
      const region = view.container.querySelector("[data-transcript-announcer]")!;
      expect(region.getAttribute("aria-live")).toBe("polite");

      // Mid-stream: nothing has been said yet, so there is nothing to announce.
      act(() => { vi.advanceTimersByTime(500); });
      expect(region.textContent).toBe("");

      // The stream goes quiet. Now it is an utterance.
      act(() => { vi.advanceTimersByTime(600); });
      expect(region.textContent).toBe("Agent: the answer is");
    } finally {
      Element.prototype.scrollTo = scrollTo;
      vi.useRealTimers();
    }
  });
});

/**
 * What the announcer decides, at the seam where it can be driven.
 *
 * Streaming cannot be reproduced through the component: assistant-ui's external store does not pick
 * up a re-rendered `events` prop under Testing Library (the windowing tests document the same
 * limitation), so the debounce is asserted on the component above and the *content* decision here.
 */
describe("transcript announcements", () => {
  const encode = (key: string, speaker: string, text: string) => `${key} ${speaker} ${text}`;

  it("announces a whole new turn", () => {
    const { words, tail } = nextAnnouncement(encode("m-1", "Agent", "the answer is forty two"), EMPTY_TAIL);
    expect(words).toBe("the answer is forty two");
    expect(tail).toEqual({ key: "m-1", speaker: "Agent", text: "the answer is forty two" });
  });

  it("announces only the new words when a turn resumes", () => {
    const first = nextAnnouncement(encode("m-1", "Agent", "the answer is"), EMPTY_TAIL);
    const second = nextAnnouncement(encode("m-1", "Agent", "the answer is forty two"), first.tail);
    // Not the whole reply again: an `aria-atomic` region would read every word a second time.
    expect(second.words).toBe("forty two");
  });

  it("announces a different turn that happens to say the same thing", () => {
    const first = nextAnnouncement(encode("m-1", "Ada", "again"), EMPTY_TAIL);
    const second = nextAnnouncement(encode("m-2", "Ada", "again"), first.tail);
    expect(second.words).toBe("again");
  });

  it("says nothing when a turn has not grown", () => {
    const first = nextAnnouncement(encode("m-1", "Agent", "done"), EMPTY_TAIL);
    expect(nextAnnouncement(encode("m-1", "Agent", "done"), first.tail).words).toBe("");
  });

  it("keeps text that contains the separator it encodes with", () => {
    // Agent output is not sanitized, and `split` would have truncated the announcement at the NUL.
    const { words } = nextAnnouncement(encode("m-1", "Agent", "before after"), EMPTY_TAIL);
    expect(words).toBe("before after");
  });

  it("says nothing at all for an empty tail", () => {
    expect(nextAnnouncement("", EMPTY_TAIL).words).toBe("");
  });
});

describe("#893 notices and attribution", () => {
  it("draws a local approval as claimed and unverified", async () => {
    const { container } = mount([
      evt(0, "approval_resolved", {
        requestId: "r-1", userId: "u-1", name: "Ada", decision: "allow", scope: "once", origin: "local",
      }),
    ]);
    await waitFor(() => expect(container.textContent).toContain("Ada (local, unverified) approved r-1"));
  });

  it("says file writes are disabled for an over-broad working directory, with the daemon's reason", async () => {
    const { container } = mount([
      evt(0, "status", {
        phase: "fs_writes_disabled",
        reason: "It is your home directory, which is too broad for CADRE to write files in.",
      }),
    ]);
    await waitFor(() => expect(container.textContent).toContain("File writes are disabled for this working directory"));
    expect(container.textContent).toContain("your home directory");
  });
});


/**
 * **The announcer says what the heading says.** It read the stored author on its own, so a local
 * reader heard their install's name where the heading said "You", a mirrored turn lost its owner,
 * and a turn with an empty name was announced as ": ship it".
 */
describe("announcedSpeaker", () => {
  const t = ((key: string) => ({
    "session.transcript.you": "You",
    "session.transcript.unnamedSpeaker": "Unknown user",
    "session.transcript.agentSpeaker": "Agent",
  } as Record<string, string>)[key] ?? key) as unknown as Parameters<typeof announcedSpeaker>[2];
  const user = (id: string, name: string) => `u\u0001${id}\u0001${name}`;

  it("is You for every human turn in local mode", () => {
    expect(announcedSpeaker(user("gui-abc123", "gui-abc123"), { onlyHumanIsReader: true }, t)).toBe("You");
    expect(announcedSpeaker(user("", ""), { onlyHumanIsReader: true }, t)).toBe("You");
  });

  it("names the machine's owner for an unattributed turn over a relay", () => {
    expect(announcedSpeaker(user("", ""), { unattributedAuthor: { userId: "u-g", name: "Grace" } }, t)).toBe("Grace");
  });

  it("says an unknown user, never an empty speaker or Human", () => {
    const said = announcedSpeaker(user("", ""), {}, t);
    expect(said).toBe("Unknown user");
    expect(said).not.toMatch(/human/i);
  });

  it("is the agent for an agent turn", () => {
    expect(announcedSpeaker("a", {}, t)).toBe("Agent");
  });
});
