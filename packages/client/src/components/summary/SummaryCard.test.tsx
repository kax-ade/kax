import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen, within, waitFor } from "@testing-library/react";
import { useRef, useState } from "react";
import type { PluginManifestMsg, SessionEventMsg, SessionSummary } from "@cadre/protocol";

const openedSubagent = vi.hoisted(() => vi.fn(async (_id: string) => {}));
vi.mock("../openSubagent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../openSubagent.js")>()),
  openSubagent: openedSubagent,
}));
import { AppProvider } from "../../react/context.js";
import { createSessionStore, flushConfigWritesForTests, settingsFromDocument } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import { FileLinkProvider, type FileLinkHost } from "../transcript/fileLinks.js";
import type { GalleryImage } from "../chatImages/source.js";
import { SummaryCard, SummaryPopoverRoot, SummaryToggle, useSummaryContent } from "./SummaryCard.js";
import { loadSummaryCardSections } from "./summaryModel.js";
import { resetChatPanelRegistry, useSummaryCard } from "./useSummaryCard.js";

const controller = {} as unknown as Controller;

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s", seq, ts: `2026-09-28T10:00:${String(seq).padStart(2, "0")}Z`, event: { kind, data } };
}

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-28T09:00:00Z", lastSeq: -1, state: "dead", ...extra,
  };
}

const PLAN = evt(2, "plan", {
  entries: [
    { content: "Read the spec", status: "completed", priority: "medium" },
    { content: "Write the card", status: "in_progress", priority: "high" },
    { content: "Ship it", status: "pending", priority: "medium" },
  ],
});

/** Everything the card can list: a plan, two delegations, a background shell, a file and a server. */
const FULL: SessionEventMsg[] = [
  evt(1, "user_message", { text: "go" }),
  PLAN,
  evt(3, "tool_call", { toolCallId: "toolu_a", name: "Agent", input: { description: "Refactor the tests" } }),
  evt(4, "tool_call", { toolCallId: "toolu_b", name: "Agent", input: { description: "Write the migration" } }),
  evt(5, "tool_result", { toolCallId: "toolu_b", output: "done", agentId: "bbb" }),
  evt(6, "tool_call", { toolCallId: "toolu_sh", name: "Bash", input: { command: "pnpm test", description: "Run the suite" } }),
  evt(7, "tool_result", { toolCallId: "toolu_sh", output: "", backgroundTaskId: "task-1" }),
  evt(8, "tool_call", { toolCallId: "toolu_w", name: "Write", input: { file_path: "src/card.tsx", content: "x" } }),
  evt(9, "tool_result", { toolCallId: "toolu_w", output: "ok" }),
  evt(11, "tool_call", { toolCallId: "toolu_i", name: "Write", input: { file_path: "out/chart.png", content: "" } }),
  evt(12, "tool_result", { toolCallId: "toolu_i", output: "ok" }),
  evt(10, "mcp_status", { servers: [{ name: "github", status: "connected", tools: 12 }] }),
];

const SESSIONS = [
  summary("s"),
  summary("agent-bbb", { parentSessionId: "s", name: "Write the migration" }),
];

/** One chat panel as `SessionPanel` wires it: toggle in the header, card over the transcript. */
function Panel({
  events,
  onOpenMcp = () => {},
  onOpenSubagent,
  onOpenShell,
  onOpenDiff = () => {},
  onOpenImage = () => {},
}: {
  events: readonly SessionEventMsg[];
  onOpenMcp?: () => void;
  onOpenSubagent?: (id: string) => void;
  onOpenShell?: (id: string, task: string) => void;
  onOpenDiff?: (id: string, path: string) => void;
  onOpenImage?: (image: GalleryImage) => void;
}) {
  const [element, setElement] = useState<HTMLDivElement | null>(null);
  const content = useSummaryContent("s", events);
  const state = useSummaryCard(element);
  const toggle = useRef<HTMLButtonElement>(null);
  return (
    <SummaryPopoverRoot state={state}>
      <div ref={setElement} data-testid="panel">
        <header>
          <SummaryToggle ref={toggle} state={state} controls="card" />
        </header>
        /*
          No style at all: the transcript area used to be given `summaryReserveStyle`'s reserve, and
          the card is a floating panel over a centred column now, so there is nothing to set. The
          absence is what the mode cases assert on - see the `--summary-card-reserve` expectations.
        */
        <div data-testid="transcript-area">
          <p data-testid="outside">the conversation</p>
          <input data-testid="outside-field" aria-label="composer" />
          <SummaryCard
            id="card"
            sessionId="s"
            content={content}
            state={state}
            toggle={toggle}
            onOpenMcp={onOpenMcp}
            onOpenDiff={onOpenDiff}
            onOpenImage={onOpenImage}
            {...(onOpenSubagent ? { onOpenSubagent } : {})}
            {...(onOpenShell ? { onOpenShell } : {})}
          />
        </div>
      </div>
    </SummaryPopoverRoot>
  );
}

const host: FileLinkHost = {
  machineId: "m-1",
  machineName: "m-1",
  scope: { cwd: "/repo", roots: [] },
  open: vi.fn(async () => {}),
  stat: vi.fn(async () => true),
};

/*
  A panel wide enough to pin the card. It has to be at least `SUMMARY_CARD_BREAKPOINT_PX` (1448),
  which is where the *margin* the centred column leaves beside it is wide enough to hold the card —
  not a remembered literal, which is how this same helper went stale when the breakpoint moved from
  1100. At 1500 the margin is (1500 - 800) / 2 = 350px, against the card's 300px plus air, so the
  card pins with room to spare.
*/
let width = 1500;

/** Radix arms its outside-press listener, and returns focus on close, a task after the change. */
const tick = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });

function mount(
  opts: {
    events?: readonly SessionEventMsg[];
    sessions?: SessionSummary[];
    panels?: number;
    store?: ReturnType<typeof createSessionStore>;
  } & Omit<Parameters<typeof Panel>[0], "events"> = {},
) {
  const store = opts.store ?? createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions: opts.sessions ?? SESSIONS });
  const panels = opts.panels ?? 1;
  const { events = FULL, panels: _p, store: _s, sessions: _ss, ...rest } = opts;
  const view = render(
    <AppProvider value={{ store, controller }}>
      <FileLinkProvider sessionId="s" host={host}>
        {Array.from({ length: panels }, (_, index) => (
          <Panel key={index} events={events} {...rest} />
        ))}
      </FileLinkProvider>
    </AppProvider>,
  );
  return { store, ...view };
}

beforeEach(() => {
  width = 1500;
  resetChatPanelRegistry();
  // jsdom lays nothing out: every panel is as wide as the test says.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () => ({ width, height: 800, top: 0, left: 0, right: width, bottom: 800, x: 0, y: 0, toJSON() {} }) as DOMRect,
  );
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  resetChatPanelRegistry();
});

const card = () => screen.queryByTestId("summary-card");
const toggle = () => screen.getByTestId("summary-toggle");

/**
 * Make sure the card is on screen, whichever shell the mode chose.
 *
 * A wide panel pins it **open** by default, so clicking the toggle there would close it -- which is
 * how a test asserting on its contents ends up looking at a null card. This clicks only when there
 * is nothing to click at.
 */
function openCard(): void {
  if (card() === null) fireEvent.click(toggle());
}

describe("the Summary card's modes", () => {
  it("is pinned open by default in a wide panel of its own", () => {
    mount();
    expect(card()?.getAttribute("data-mode")).toBe("wide");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-controls")).toBe("card");
    /*
      **Nothing is asserted here about the transcript's geometry, and saying so is the point.**

      The card used to publish `--summary-card-reserve` and this case checked the value. It publishes
      nothing now, so an assertion on the property would be tautological: the fixture supplies no
      style, so of course the style is empty - it would pass whatever `SessionPanel` did, which is
      worse than no assertion at all. An independent review caught that this had been left as a check
      of the fixture rather than of the product.

      The disappearance is asserted where it can actually be measured, against real layout rather
      than jsdom (which lays out nothing): `e2e/transcript-rounds.spec.ts` holds that the live scroll
      box's two margins are equal and that the reserve computes to 0. That is the check with teeth;
      repeating it in a fixture that owns both sides of the comparison would only pretend to.
    */
  });

  it("is hidden by default below the breakpoint, and the toggle opens it as a popover", async () => {
    width = 900;
    mount();
    expect(card()).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(toggle().getAttribute("aria-controls")).toBeNull();
    expect(screen.getByTestId("transcript-area").style.getPropertyValue("--summary-card-reserve")).toBe("");

    fireEvent.click(toggle());
    expect(card()?.getAttribute("data-mode")).toBe("narrow");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    // Opened by the reader, so focus moves into it.
    await waitFor(() => expect(card()!.contains(document.activeElement)).toBe(true));

    fireEvent.click(toggle());
    expect(card()).toBeNull();
  });

  it("closes the popover on Escape and returns focus to the toggle", async () => {
    width = 900;
    mount();
    fireEvent.click(toggle());
    await tick();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await tick();
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(toggle());
  });

  it("closes the popover on a press outside it, leaving focus where the reader went", async () => {
    width = 900;
    mount();
    fireEvent.click(toggle());
    await tick();
    const outside = screen.getByTestId("outside-field");
    fireEvent.pointerDown(outside);
    outside.focus();
    await tick();
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(outside);
  });

  it("hides the card by default in every pane of a multi-panel layout, however wide", () => {
    mount({ panels: 2 });
    expect(screen.queryAllByTestId("summary-card")).toHaveLength(0);
    const toggles = screen.getAllByTestId("summary-toggle");
    expect(toggles.map((button) => button.getAttribute("data-mode"))).toEqual(["narrow", "narrow"]);
    // Opening one pane's card leaves the other pane's alone.
    fireEvent.click(toggles[0]!);
    expect(toggles.map((button) => button.getAttribute("aria-expanded"))).toEqual(["true", "false"]);
  });
});

describe("what the Summary card remembers", () => {
  /**
   * jsdom lays nothing out, so the width is the first measurement and the mode is decided by
   * `setReviewTarget`-free inputs alone: the panel is either wide (a single panel) or not. The
   * *content* is no longer an input at all (#1063), which is what these cases now hold: the mode
   * has one shape and entering it is what resets a pane's own choice.
   */
  it("starts a mode over from its default each time the pane enters it, with no stale focus request", () => {
    const store = createSessionStore();
    const element = document.createElement("div");
    const { result, rerender } = renderHook(({ el }: { el: HTMLElement }) => useSummaryCard(el), {
      initialProps: { el: element },
      wrapper: ({ children }) => <AppProvider value={{ store, controller }}>{children}</AppProvider>,
    });
    expect([result.current.mode, result.current.open]).toEqual(["wide", true]);

    act(() => result.current.setOpen(false));
    expect(result.current.open).toBe(false);
    act(() => result.current.setOpen(true));

    // A narrower panel: a new element, because the width is measured when an element is attached
    // (jsdom lays nothing out, so the hook re-reads the mocked box). Content is no longer an input.
    width = 900;
    rerender({ el: document.createElement("div") });
    expect(result.current.mode).toBe("narrow");
    // A pinned card opening asked for no focus; nothing carries over into the popover.
    expect(result.current.takeFocusRequest()).toBe(false);

    // While this pane is narrow, the wide default changes elsewhere; re-entering wide honours it.
    // 1500, not the old 1440: this has to be *above* `SUMMARY_CARD_BREAKPOINT_PX` (1448), and a
    // literal that only cleared the previous breakpoint is how this went stale before.
    act(() => store.getState().setSummaryCardDefault("wide", false));
    width = 1500;
    rerender({ el: document.createElement("div") });
    expect([result.current.mode, result.current.open]).toEqual(["wide", false]);
  });

  it("remembers closing it in wide mode, for the next chat", () => {
    const { store, unmount } = mount();
    expect(within(card()!).queryByTestId("summary-close")).toBeNull();
    act(() => toggle().focus());
    fireEvent.click(toggle());
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(toggle());
    expect(store.getState().summaryCard.wide).toBe(false);
    unmount();

    mount({ store });
    expect(card()).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });

  it("remembers opening it in narrow mode, without taking focus when it opens by itself", () => {
    width = 900;
    const { store, unmount } = mount();
    fireEvent.click(toggle());
    expect(store.getState().summaryCard.narrow).toBe(true);
    unmount();

    mount({ store });
    expect(card()?.getAttribute("data-mode")).toBe("narrow");
    expect(card()!.contains(document.activeElement)).toBe(false);
  });
});

describe("the Summary card's sections", () => {
  it("lists the plan, the subagents, the background commands, the outputs and the sources", () => {
    mount();
    const sections = [...card()!.querySelectorAll("[data-summary-section]")].map((node) => node.getAttribute("data-summary-section"));
    expect(sections).toEqual(["plan", "subagents", "outputs", "shells", "sources"]);

    const items = screen.getAllByTestId("summary-plan-item");
    expect(items.map((item) => item.getAttribute("data-status"))).toEqual(["completed", "in_progress", "pending"]);
    // The task the agent is on is the one highlighted, and says so without the colour.
    expect(items[1]!.getAttribute("aria-current")).toBe("step");
    expect(items[1]!.textContent).toContain("in progress:");
    expect(items[0]!.className).toContain("line-through");
    expect(within(card()!).getByText("1/3")).toBeDefined();

    const agents = screen.getAllByTestId("summary-subagent");
    expect(agents.map((row) => [row.textContent?.includes("Refactor the tests") || row.textContent?.includes("Write the migration"), row.getAttribute("data-status")]))
      .toEqual([[true, "running"], [true, "done"]]);
    const outputs = screen.getAllByTestId("summary-output");
    expect(outputs.map((row) => row.getAttribute("data-kind"))).toEqual(["image", "file"]);
    expect(outputs[1]!.getAttribute("data-path")).toBe("src/card.tsx");
    expect(screen.getByTestId("summary-source").textContent).toContain("github");
  });

  it("says a plan status this build does not know is unknown, rather than guessing one", () => {
    mount({
      events: [evt(1, "plan", { entries: [{ content: "ship it", status: "from-a-newer-daemon", priority: "low" }] })],
      sessions: [summary("s")],
    });
    const item = screen.getByTestId("summary-plan-item");
    expect(item.textContent).toContain("status unknown:");
    expect(item.getAttribute("aria-current")).toBeNull();
  });

  /**
   * A cleared plan (`entries: []`) means the agent has no plan now, so **the section is not drawn**.
   *
   * This is the owner's correction of 2026-10-01: "if goal / loop / subagent are empty, hide this
   * section in the panel". #1063 had each of the three render a quiet "No plan yet" line, on the
   * earlier ask that the card show in a brand-new chat; what that gave was three empty states in
   * every fresh chat. A cleared plan is not a plan with a `0/0` readout for the same reason as
   * before — that would claim the agent is still working to something it has abandoned — and now it
   * is also not a section saying so.
   */
  it("draws no Goals section for a cleared plan", () => {
    mount({ events: [evt(1, "plan", { entries: [] })], sessions: [summary("s")] });
    expect(screen.queryByTestId("summary-plan")).toBeNull();
    expect(card()!.querySelector("[data-summary-section='plan']")).toBeNull();
  });

  /**
   * #1063 asked for the card itself to be shown in an empty chat, and the owner has since narrowed
   * that to the *card* rather than its sections (2026-10-01): "if goal / loop / subagent are empty,
   * hide this section in the panel". So the card is still pinned and still on screen in a chat where
   * nothing has happened — and it now names only what it actually has.
   */
  it("is pinned in a wide panel with nothing in it, and lists only what it has", () => {
    mount({ events: [evt(1, "user_message", { text: "hi" })], sessions: [summary("s")] });
    expect(card()).not.toBeNull();
    expect(toggle().getAttribute("data-mode")).toBe("wide");
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    const sections = [...card()!.querySelectorAll("[data-summary-section]")].map((node) => node.getAttribute("data-summary-section"));
    /*
      Outputs alone: Goals, Loop and Subagents are all empty here and all three are hidden now. The
      plan's and subagents' "No plan yet" lines are gone with them.
    */
    expect(sections).toEqual(["outputs"]);
    expect(card()!.querySelectorAll("[data-testid='summary-section-empty']")).toHaveLength(1);
    expect(card()!.textContent).not.toContain("No plan yet");
    expect(card()!.textContent).not.toContain("No subagents");
    expect(card()!.textContent).toContain("No files written yet");
  });

  it("hides an empty Goals, Loop or Subagents section but keeps the one that has rows", () => {
    mount({ events: [evt(1, "user_message", { text: "hi" }), PLAN], sessions: [summary("s")] });
    const sections = [...card()!.querySelectorAll("[data-summary-section]")].map((node) => node.getAttribute("data-summary-section"));
    // The plan is real; the loop and the subagents have nothing and are absent.
    expect(sections).toEqual(["plan", "outputs"]);
    expect(screen.getByTestId("summary-plan")).toBeDefined();
    expect(card()!.querySelectorAll("[data-testid='summary-section-empty']")).toHaveLength(1);
  });

  it("folds a long list behind the shared dots and count control", () => {
    const many = Array.from({ length: 7 }, (_, index) => [
      evt(index * 2 + 1, "tool_call", { toolCallId: `w${index}`, name: "Write", input: { file_path: `/repo/f${index}.ts` } }),
      evt(index * 2 + 2, "tool_result", { toolCallId: `w${index}`, output: "ok" }),
    ]).flat();
    mount({ events: many });
    expect(screen.getAllByTestId("summary-output")).toHaveLength(5);
    const more = screen.getByTestId("summary-more");
    expect(more.textContent).toContain("2 more");
    expect(more.querySelector("[data-reveal-more-rest]")).not.toBeNull();
    fireEvent.click(more);
    expect(screen.getAllByTestId("summary-output")).toHaveLength(7);
  });
});

describe("opening what the Summary card lists", () => {
  it("opens one titled Core row per Codex child when spawns return task names", () => {
    const onOpenSubagent = vi.fn();
    const events = ["audit", "verify"].flatMap((task, index) => [
      evt(index * 2 + 1, "tool_call", { toolCallId: task, name: "spawn_agent", input: { task_name: task, message: "Task brief" } }),
      evt(index * 2 + 2, "tool_result", { toolCallId: task, output: JSON.stringify({ task_name: task }) }),
    ]);
    mount({ events, onOpenSubagent, sessions: [summary("s"),
      summary("child-a", { vendor: "codex", parentSessionId: "s", subagentPath: "/root/audit", title: "Audit worktrees" }),
      summary("child-b", { vendor: "codex", parentSessionId: "s", subagentPath: "/root/verify", title: "Verify results" }),
    ] });
    const core = card()!.querySelector<HTMLElement>("[data-summary-group='core']")!;
    const rows = within(core).getAllByTestId("summary-subagent");
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("Audit worktrees"), expect.stringContaining("Verify results")]);
    fireEvent.click(rows[0]!);
    expect(onOpenSubagent).toHaveBeenCalledWith("child-a");
  });

  it("opens a subagent through the guarded panel open when nothing is injected (#1035)", () => {
    openedSubagent.mockClear();
    mount();
    const agents = screen.getAllByTestId("summary-subagent");
    fireEvent.click(agents[1]!);
    // `useOpenSubagentInPanel("s")`: a child of this session, so it reaches the workbench open.
    expect(openedSubagent).toHaveBeenCalledWith("agent-bbb");
  });


  it("opens a subagent, a background command, a file's diff, an image and the MCP servers in the right panel", async () => {
    const onOpenSubagent = vi.fn();
    const onOpenShell = vi.fn();
    const onOpenMcp = vi.fn();
    const onOpenDiff = vi.fn();
    const onOpenImage = vi.fn();
    mount({ onOpenSubagent, onOpenShell, onOpenMcp, onOpenDiff, onOpenImage });

    // Only the delegation whose child the roster holds is a button.
    const agents = screen.getAllByTestId("summary-subagent");
    expect(agents[0]!.tagName).toBe("LI");
    fireEvent.click(agents[1]!);
    expect(onOpenSubagent).toHaveBeenCalledWith("agent-bbb");

    fireEvent.click(screen.getByTestId("summary-shell"));
    expect(onOpenShell).toHaveBeenCalledWith("s", "task-1");

    const [image, file] = screen.getAllByTestId("summary-output");
    // A file opens at its diff in the Review tab; an image opens as itself.
    fireEvent.click(file!);
    expect(onOpenDiff).toHaveBeenCalledWith("s", "src/card.tsx");
    fireEvent.click(image!);
    expect(onOpenImage).toHaveBeenCalledWith(expect.objectContaining({
      name: "chart.png",
      source: { kind: "file", machineId: "m-1", path: "/repo/out/chart.png", mime: "image/png" },
    }));

    fireEvent.click(screen.getByTestId("summary-source"));
    expect(onOpenMcp).toHaveBeenCalled();
  });
});

/**
 * A contributed section: a plugin's frame inside the card, in host-drawn chrome.
 *
 * The frame itself cannot load in jsdom (the loader, the port and the document read are all
 * `pluginBridge.test.ts`'s and `pluginPane.test.ts`'s business). What this case is about is the
 * *card's* half: that a `panelSection` in the roster becomes a section, that the host draws its
 * chrome rather than the plugin, and that collapsing it takes the frame host away -- which is what
 * tears a frame down, since a hidden-but-live frame would keep the port that is its authority.
 */
describe("a contributed section", () => {
  const SECTION = {
    kind: "panelSection", panel: "summary", id: "acme.notes.commits", title: "Commits",
    entry: "frame/notes.html", scope: { min: "session", max: "session" }, sizeHint: "compact",
  };
  const manifest = (contribution: unknown): PluginManifestMsg => ({
    id: "acme.notes", name: "Notes", version: "1.0.0", engines: { cadre: "*" },
    permissions: [], contributions: [contribution],
  } as unknown as PluginManifestMsg);

  /**
   * A store whose machine reports this plugin. `enabled` is the *machine's* answer and the
   * installed record is the person's, so both are set: that pairing is the two enablement layers a
   * section goes through, and setting only one would let a broken offer rule pass.
   */
  function seeded(contribution: unknown, enabled = true) {
    const store = createSessionStore();
    store.setState({ installedPlugins: ["acme.notes"] });
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio", online: true, capabilities: [],
      lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [{ manifest: manifest(contribution), enabled }],
    }]);
    return store;
  }

  it("draws a panelSection from the roster, in the host's chrome, beside the built-in ones", () => {
    mount({ store: seeded(SECTION) });
    openCard();

    const node = card()!.querySelector("[data-cadre-plugin-section]");
    expect(node).not.toBeNull();
    expect(node!.getAttribute("data-cadre-plugin-section")).toBe("acme.notes:acme.notes.commits");
    // The host draws the title row, so the section cannot look unlike a built-in one.
    expect(node!.querySelector("h3")!.textContent).toContain("Commits");
    // And it is in the same list as the built-ins, drawn after every one of them.
    const ids = [...card()!.querySelectorAll("[data-summary-section]")].map((n) => n.getAttribute("data-summary-section"));
    expect(ids.at(-1)).toBe("plugin:acme.notes:acme.notes.commits");
  });

  it("is absent while the machine has the plugin off, and appears when it turns it on", () => {
    mount({ store: seeded(SECTION, false) });
    openCard();
    expect(card()!.querySelector("[data-cadre-plugin-section]")).toBeNull();

    cleanup();
    mount({ store: seeded(SECTION) });
    openCard();
    expect(card()!.querySelector("[data-cadre-plugin-section]")).not.toBeNull();
  });

  it("collapses to its title row and takes the frame host away with it", () => {
    mount({ store: seeded(SECTION) });
    openCard();
    const section = () => card()!.querySelector("[data-cadre-plugin-section]")!;
    expect(section().querySelector("[data-cadre-plugin-section-body]")).not.toBeNull();

    // `sizeHint: "compact"` is what makes the control exist at all.
    const collapse = within(section() as HTMLElement).getByTestId("summary-section-toggle-acme.notes-acme.notes.commits");
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(collapse);

    // The title row stays -- the section is still findable -- and the body does not. A hidden-but-
    // live frame would keep its MessagePort, which is the authority to call host methods.
    expect(section().querySelector("h3")!.textContent).toContain("Commits");
    expect(section().querySelector("[data-cadre-plugin-section-body]")).toBeNull();
    expect(within(section() as HTMLElement).getByTestId("summary-section-toggle-acme.notes-acme.notes.commits")
      .getAttribute("aria-expanded")).toBe("false");
  });

  it("has no collapse control when the manifest asks for full room", () => {
    const { sizeHint: _dropped, ...noHint } = SECTION;
    mount({ store: seeded(noHint) });
    openCard();
    const section = card()!.querySelector("[data-cadre-plugin-section]") as HTMLElement;
    expect(within(section).queryByTestId("summary-section-toggle-acme.notes-acme.notes.commits")).toBeNull();
  });

  it("opens a section again when a roster update takes its collapse control away", async () => {
    // The reader's collapse state is keyed by section id and outlives a roster write, so a section
    // re-declared from `compact` to `full` would stay collapsed with no control to expand it --
    // a section the reader can never get back. The card derives `collapsed` from what the manifest
    // says now, so the two cannot disagree.
    const store = seeded(SECTION);
    mount({ store });
    openCard();
    const collapse = () => screen.queryByTestId("summary-section-toggle-acme.notes-acme.notes.commits");
    fireEvent.click(collapse()!);
    expect(collapse()!.getAttribute("aria-expanded")).toBe("false");
    expect(card()!.querySelector("[data-cadre-plugin-section-body]")).toBeNull();

    // The machine re-reports the same plugin with the section asking for full room.
    const { sizeHint: _dropped, ...full } = SECTION;
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio", online: true, capabilities: [],
      lastSeenAt: "2026-09-03T00:00:00.000Z", plugins: [{ manifest: manifest(full), enabled: true }],
    }]);
    // The store notifies synchronously; the section list is derived in a memo, so the re-render is
    // the next commit.
    await tick();

    // No control, and therefore no collapse: the body is back.
    expect(collapse()).toBeNull();
    expect(card()!.querySelector("[data-cadre-plugin-section-body]")).not.toBeNull();
  });

  it("draws in a chat where nothing else has happened", () => {
    /*
      A contributed section draws in a fresh chat rather than only in one that already has content:
      gating it on the built-ins having something to say would be a section a reader could never
      reach in a new session, which is where they would most want it.

      The built-ins' own empty lines are **gone** as of 2026-10-01 ("if goal / loop / subagent are
      empty, hide this section in the panel"), so this is the counterpart to that: the card is still
      drawn in an empty chat and the plugin's section is still reachable there. Outputs keeps its
      empty line, so `summary-section-empty` is not zero -- only the three the owner named are gone.
    */
    mount({ store: seeded(SECTION), events: [evt(1, "user_message", { text: "hi" })] });
    openCard();
    // No plan and no loop, so neither section is drawn...
    expect(card()!.querySelector("[data-summary-section='plan']")).toBeNull();
    expect(card()!.querySelector("[data-summary-section='loop']")).toBeNull();
    /*
      **Subagents is a different question, and it is drawn here.** The default roster holds two
      children of this session, and the section is session-wide: it lists every delegation the chat
      ever made, roster children included, not only those in the loaded transcript. So "empty" for
      this section means the roster is empty too, which is the case the case below covers.
    */
    expect(card()!.querySelector("[data-summary-section='subagents']")).not.toBeNull();
    // ...and the contributed section is there regardless.
    expect(card()!.querySelector("[data-cadre-plugin-section]")).not.toBeNull();
  });
});

/**
 * The card's remembered fold and the Subagents section's three states (#1077).
 *
 * The owner's bug was that a collapse did not survive the card closing and reopening. Everything
 * here goes through the **store**, not component state, so each case is really asking "is this in
 * the document the app reloads from" - which is why the last one reads `localStorage` directly.
 */
describe("the card's remembered state", () => {
  const section = (id: string) => document.querySelector(`[data-summary-section="${id}"]`) as HTMLElement;
  const sectionToggle = (id: string) => within(section(id)).getByTestId("summary-section-toggle");

  /*
    **One state for both kinds of section**, which is the integration #1077 asked for. A plugin's
    section used to keep its collapse in a `useState<ReadonlySet<string>>` in the card body: it
    survived a remount but not the card closing, and the owner's report is precisely that the fold
    has to survive that. Both now read `summaryCardSections`, so neither can drift from the other.
  */
  it("stores a plugin section's fold in the same place as a built-in one", () => {
    const store = createSessionStore();
    store.setState({ installedPlugins: ["acme.notes"] });
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio", online: true, capabilities: [],
      lastSeenAt: "2026-09-03T00:00:00.000Z",
      plugins: [{
        manifest: {
          id: "acme.notes", name: "Notes", version: "1.0.0", engines: { cadre: "*" }, permissions: [],
          contributions: [{
            kind: "panelSection", panel: "summary", id: "acme.notes.commits", title: "Commits",
            entry: "frame/notes.html", scope: { min: "session", max: "session" }, sizeHint: "compact",
          }],
        },
        enabled: true,
      }],
    }] as never);
    /*
      `PLAN` is in the events because the built-in this pairs with has to actually be drawn: Goals is
      hidden when the session has no plan (2026-10-01), so an event list without one would leave
      `sectionToggle("plan")` on a null element and the test failing for the wrong reason.
    */
    mount({ store, events: [evt(1, "user_message", { text: "hi" }), PLAN] });

    // A built-in and a plugin section, folded in turn.
    fireEvent.click(sectionToggle("plan"));
    fireEvent.click(screen.getByTestId("summary-section-toggle-acme.notes-acme.notes.commits"));
    expect(store.getState().summaryCardSections).toEqual({ plan: true, "acme.notes:acme.notes.commits": true });

    // The plugin section's id is the one the roster minted, and it round-trips through the loader
    // even though this module cannot enumerate it.
    expect(loadSummaryCardSections({ ...store.getState().summaryCardSections })).toEqual({
      plan: true, "acme.notes:acme.notes.commits": true,
    });
  });

  it("folds a section, and it is still folded after the card closes and reopens", () => {
    width = 900;
    mount();
    // Closed to begin with, below the breakpoint; open it on the reader's own click.
    fireEvent.click(toggle());
    expect(section("plan").getAttribute("data-folded")).toBeNull();
    expect(sectionToggle("plan").getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(sectionToggle("plan"));
    expect(section("plan").getAttribute("data-folded")).toBe("");
    expect(sectionToggle("plan").getAttribute("aria-expanded")).toBe("false");
    // The body is gone, and `aria-controls` with it - an id naming a missing element is an error.
    expect(screen.queryByTestId("summary-plan")).toBeNull();
    expect(sectionToggle("plan").getAttribute("aria-controls")).toBeNull();

    // Close the card and open it again. The clamp's whole complaint was that this lost the fold.
    fireEvent.click(toggle());
    expect(card()).toBeNull();
    fireEvent.click(toggle());
    expect(card()).not.toBeNull();
    expect(section("plan").getAttribute("data-folded")).toBe("");
    expect(screen.queryByTestId("summary-plan")).toBeNull();
  });

  it("keeps each section's fold independent, and unfolding one restores just that one", () => {
    mount();
    fireEvent.click(sectionToggle("subagents"));
    fireEvent.click(sectionToggle("sources"));

    expect(section("subagents").getAttribute("data-folded")).toBe("");
    expect(section("sources").getAttribute("data-folded")).toBe("");
    expect(section("plan").getAttribute("data-folded")).toBeNull();
    expect(section("outputs").getAttribute("data-folded")).toBeNull();

    fireEvent.click(sectionToggle("subagents"));
    expect(section("subagents").getAttribute("data-folded")).toBeNull();
    // The neighbour is untouched: unfolding one section is not a reset of the rest.
    expect(section("sources").getAttribute("data-folded")).toBe("");
  });

  it("survives a restart: a store built from what was written shows the same fold", async () => {
    const { store } = mount();
    fireEvent.click(sectionToggle("subagents"));
    fireEvent.click(sectionToggle("outputs"));
    await flushConfigWritesForTests();

    // What the next launch reads. `settingsFromDocument` is the boot path's own parser, so this is
    // the whole round trip rather than a read of the in-memory map.
    const written = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    const reloaded = createSessionStore({ settings: settingsFromDocument(JSON.stringify(written)) });
    expect(reloaded.getState().summaryCardSections).toEqual({ subagents: true, outputs: true });

    // Unfolding removes the entry rather than storing `false`, so an untouched section never
    // accumulates one — and the document stays as small as the reader's actual choices.
    fireEvent.click(sectionToggle("subagents"));
    await flushConfigWritesForTests();
    const after = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(after.summaryCardSections).toEqual({ outputs: true });
    expect(store.getState().summaryCardSections).toEqual({ outputs: true });
  });


  it("writes nothing while the card merely renders, and nothing on a fold that undoes itself", async () => {
    mount();
    // Rendering the card - every section, every row - must not write. If a section wrote its
    // "expanded" on mount the document would carry an entry per section on every fresh install.
    await flushConfigWritesForTests();
    // Nothing at all: rendering the card - every section, every row - must not write. If a section
    // wrote its "expanded" on mount, a fresh install would carry an entry per section before the
    // reader had touched anything.
    expect(localStorage.getItem("cadre.settings")).toBeNull();

    // A press writes; pressing again withdraws the entry rather than storing `false`, so a reader
    // who folds and unfolds leaves the document exactly as they found it.
    fireEvent.click(sectionToggle("subagents"));
    await flushConfigWritesForTests();
    const folded = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(folded.summaryCardSections).toEqual({ subagents: true });

    fireEvent.click(sectionToggle("subagents"));
    await flushConfigWritesForTests();
    const unfolded = JSON.parse(localStorage.getItem("cadre.settings") ?? "{}") as Record<string, unknown>;
    expect(unfolded.summaryCardSections).toEqual({});
  });
});

describe("the Subagents section's three states", () => {
  /** `n` running delegations and `m` finished ones, as the roster and transcript would report. */
  function fanOut(running: number, done: number): SessionEventMsg[] {
    const events: SessionEventMsg[] = [evt(1, "user_message", { text: "go" })];
    for (let i = 0; i < running + done; i += 1) {
      const id = `toolu_${i}`;
      events.push(evt(10 + i * 2, "tool_call", { toolCallId: id, name: "Agent", input: { description: `agent ${i}` } }));
      // Only the finished ones get a result, which is what makes the roster report them done.
      if (i >= running) events.push(evt(11 + i * 2, "tool_result", { toolCallId: id, output: "done", agentId: `agt${i}` }));
    }
    return events;
  }

  const rows = () => screen.getAllByTestId("summary-subagent");

  it("shows every running agent and no control when there are four", () => {
    mount({ events: fanOut(4, 0), sessions: [summary("s")] });
    expect(rows()).toHaveLength(4);
    expect(screen.queryByTestId("summary-subagents-more-running")).toBeNull();
    expect(screen.queryByTestId("summary-subagents-more-done")).toBeNull();
  });

  it("folds to five running agents and offers the other two", () => {
    mount({ events: fanOut(7, 0), sessions: [summary("s")] });
    expect(rows()).toHaveLength(5);
    expect(screen.getByTestId("summary-subagents-more-running").textContent).toBe("2 more running agents");

    fireEvent.click(screen.getByTestId("summary-subagents-more-running"));
    // State two: every running agent, and the control that got here is gone.
    expect(rows()).toHaveLength(7);
    expect(screen.queryByTestId("summary-subagents-more-running")).toBeNull();
  });

  it("names the completed agents the third state would add, and shows all of them", () => {
    mount({ events: fanOut(7, 30), sessions: [summary("s")] });
    fireEvent.click(screen.getByTestId("summary-subagents-more-running"));
    expect(screen.getByTestId("summary-subagents-more-done").textContent).toBe("25 more completed agents");

    fireEvent.click(screen.getByTestId("summary-subagents-more-done"));
    // Every one of the 37, held by the card's own scroll region - there is no row cap to make the
    // controls' counts a lie, and no second scroll box (see `subagentGroups`).
    expect(rows()).toHaveLength(37);
    expect(screen.queryByTestId("summary-subagents-more-done")).toBeNull();
    expect(screen.queryByTestId("summary-subagents-more-running")).toBeNull();
  });

  it("reaches the third state from the first when five or fewer are running", () => {
    mount({ events: fanOut(2, 30), sessions: [summary("s")] });
    expect(screen.queryByTestId("summary-subagents-more-running")).toBeNull();
    fireEvent.click(screen.getByTestId("summary-subagents-more-done"));
    expect(rows()).toHaveLength(32);
  });

  /*
    **The fold and the view are independent**, which is how the two states this card remembers
    interact: the fold hides the section, the view says how far its list is unfolded. Folding
    Subagents must not reset the view, or unfolding it again would show a different list.
  */
  it("keeps the subagents view through a fold and an unfold of the section", () => {
    const { store } = mount({ events: fanOut(7, 0), sessions: [summary("s")] });
    fireEvent.click(screen.getByTestId("summary-subagents-more-running"));
    expect(rows()).toHaveLength(7);

    const toggle = () =>
      within(document.querySelector("[data-summary-section='subagents']") as HTMLElement).getByTestId("summary-section-toggle");
    fireEvent.click(toggle());
    expect(screen.queryAllByTestId("summary-subagent")).toHaveLength(0);
    // Folded, and the view is untouched underneath.
    expect(store.getState().summarySubagents).toEqual({ s: "allRunning" });

    fireEvent.click(toggle());
    expect(rows()).toHaveLength(7);
  });

  it("keeps the state per session, and across a close and a reopen", () => {
    const { store } = mount({ events: fanOut(7, 0), sessions: [summary("s")] });
    fireEvent.click(screen.getByTestId("summary-subagents-more-running"));
    expect(store.getState().summarySubagents).toEqual({ s: "allRunning" });

    fireEvent.click(toggle());
    fireEvent.click(toggle());
    expect(rows()).toHaveLength(7);
    // A second panel on a different session is not carried along by the first one's state.
    expect(store.getState().summarySubagents["another"]).toBeUndefined();
  });

  it("draws no Subagents section, and no control, when the session has none", () => {
    /*
      The inverse of what this case used to hold. It asserted the quiet "No subagents" line, on
      #1063's ask that the empty panel be shown; the owner replaced that on 2026-10-01 ("if goal /
      loop / subagent are empty, hide this section in the panel"). So there is no body to fold and
      no title to fold it with: the section is absent rather than empty.
    */
    mount({ events: [evt(1, "user_message", { text: "go" })], sessions: [summary("s")] });
    expect(card()!.querySelector("[data-summary-section='subagents']")).toBeNull();
  });

});

describe("the header toggle while history is being read", () => {
  const state = { mode: "narrow" as const, layout: "popover" as const, open: false, setOpen: () => {}, takeFocusRequest: () => false };
  function Toggle({ reading }: { reading?: boolean }) {
    return (
      <SummaryPopoverRoot state={state}>
        <SummaryToggle state={state} controls="card" {...(reading === undefined ? {} : { reading })} />
      </SummaryPopoverRoot>
    );
  }

  it("marks the toggle and says so in its name while reading", () => {
    render(<Toggle reading />);
    expect(screen.getByTestId("summary-toggle-reading")).toBeTruthy();
    expect(toggle().hasAttribute("data-reading")).toBe(true);
    expect(toggle().getAttribute("aria-label")).toMatch(/reading history/);
  });

  it("draws no mark once the reading is done", () => {
    render(<Toggle />);
    expect(screen.queryByTestId("summary-toggle-reading")).toBeNull();
    expect(toggle().hasAttribute("data-reading")).toBe(false);
    expect(toggle().getAttribute("aria-label")).not.toMatch(/reading history/);
  });
});
