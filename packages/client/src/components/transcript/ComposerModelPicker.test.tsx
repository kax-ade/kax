import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { SessionPanel } from "../SessionPanel.js";
import { SWITCH_PENDING_MS } from "./ComposerModelPicker.js";

/**
 * The composer's model picker, driven through `SessionPanel` rather than in isolation.
 *
 * Mounted through the pane on purpose: three of the four things this control has to get right are
 * *wiring* - it is dead in exactly the states the field is, dead while a turn is in flight, and
 * absent from no vendor - and a test that rendered the component with hand-written props would
 * assert the props rather than the rule. The fourth (the switch reaches the daemon as
 * `session.setModel`) is the only one about the component itself.
 */

const MACHINE: MachineInfo = {
  machineId: "local",
  name: "Studio",
  online: true,
  capabilities: ["claude", "codex"],
  lastSeenAt: "2026-06-09T09:00:00.000Z",
  models: [
    { vendor: "claude", id: "default", label: "Default", source: "vendor" },
    { vendor: "claude", id: "claude-opus-5", label: "Opus 5", source: "vendor" },
    { vendor: "claude", id: "claude-sonnet-5", label: "Sonnet 5", source: "vendor" },
    { vendor: "codex", id: "gpt-5", label: "GPT-5", source: "vendor" },
  ],
};

/**
 * Every method a `vi.fn()`, made on demand.
 *
 * A Proxy rather than the sixty-line literal `SessionPanel.test.tsx` keeps: this file asserts on one
 * method and the pane calls a dozen on mount (`attach`, `detach`, ...), so an explicit stub here
 * would be a list that grows every time the pane learns to call something new - and its failure mode
 * is `controller.x is not a function` in a test about model switching.
 */
function stub(): Controller {
  // `unknown` rather than a `Mock<...>` shape: the methods differ in arity and return type, so any
  // one signature would be a lie about the rest. The cast at the end is where the shape is claimed.
  const made = new Map<string, unknown>();
  return new Proxy({} as Record<string, unknown>, {
    get(_target, key: string) {
      if (!made.has(key)) made.set(key, vi.fn(async () => undefined));
      return made.get(key);
    },
  }) as unknown as Controller;
}

function setup(options: {
  summary?: Partial<SessionSummary>;
  machine?: MachineInfo | undefined;
  /** A turn in flight, as the daemon publishes it. */
  working?: boolean;
  observer?: boolean;
} = {}) {
  const store = createSessionStore();
  if (options.machine !== undefined) store.getState().setMachines([options.machine]);
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive",
      model: "claude-opus-5",
      ...options.summary,
    },
  });
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
    event: { kind: "assistant_text", data: { text: "hello world" } },
  });
  if (options.working === true) {
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "state_update", data: { state: "running" } },
    });
  }
  if (options.observer === true) {
    // The presence row alone is not enough: the role is `viewers.find(v => v.userId === myUserId)`,
    // so a store with no identity reads every row as somebody else's and falls back to collaborator.
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
  }
  const controller = stub();
  render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
  return { controller, store };
}

const PICKER = /Model for the next message/;

describe("composer model picker", () => {
  /**
   * The one claim about the component itself: a pick becomes `session.setModel`, which the daemon
   * turns into a `T0` rebind. Not `session.rebind` - the narrow command exists so a model picker
   * needs no tier machinery, and sending the general one would make every switch a tier negotiation.
   */
  it("switches the live session's model in place when one is picked", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));

    expect(controller.setModel).toHaveBeenCalledWith("s-1", "default");
  });

  /**
   * The trigger reports the daemon's model, so it is never a claim about a switch that has not
   * landed. Asserted *after* a pick rather than on the initial render, because the initial value
   * alone would pass just as happily against a trigger that jumps to whatever was last clicked -
   * which is the behaviour this exists to rule out.
   */
  it("shows the model the daemon reports, not the last one picked", async () => {
    const user = userEvent.setup();
    const { store } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));
    expect(screen.getByLabelText(PICKER).textContent).toContain("Opus 5");

    // ...and it moves when, and only when, the daemon says it has. `created`, not an `updated` that
    // does not exist: a rebind re-emits the lifecycle it already had with the new summary behind it
    // (`rebind.rs` calls `emit_lifecycle(.., Created, ..)` on the way out), and the store upserts.
    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, model: "default" },
      });
    });
    expect(screen.getByLabelText(PICKER).textContent).toContain("Default");
  });

  /**
   * One switch in flight is one command, however many times it is picked.
   *
   * The trigger keeps showing the daemon's model while a switch is in flight, so a second pick of
   * the model already requested looks to the component like a change - and `current` alone would
   * make it one, sending the same command twice for a single decision.
   */
  it("sends one command when the model already in flight is picked again", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));
    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));

    expect(controller.setModel).toHaveBeenCalledTimes(1);
  });

  /**
   * ...and the window **closes**, which is the half that was missing.
   *
   * The dedup keys on the model last sent, and that entry used to be cleared only by a report that
   * *agreed* with it. A switch the daemon refuses never produces one - a refused `session.setModel`
   * is a targeted `reply_error` that correlates with nothing in `sentText`, so it writes no send
   * failure and moves no summary - and neither does one the transport dropped. The entry therefore
   * outlived the round trip it was documented to cover, and every later pick of that same model was
   * swallowed: the one action a user takes after being told "Your model change was not sent".
   */
  it("lets the model be picked again once the switch has provably not happened", async () => {
    // `shouldAdvanceTime`, not a bare `useFakeTimers`: Radix's Select drives its own open/close on
    // timers, so a frozen clock hangs the menu and every case after this one in the file with it.
    // This keeps real time flowing and only borrows the ability to jump the deadline.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime.bind(vi) });
      const { controller } = setup({ machine: MACHINE });

      await user.click(screen.getByLabelText(PICKER));
      await user.click(await screen.findByRole("option", { name: "Default" }));
      expect(controller.setModel).toHaveBeenCalledTimes(1);

      // Nothing has answered, and the daemon's word never moved. Past any plausible round trip.
      await act(async () => { await vi.advanceTimersByTimeAsync(SWITCH_PENDING_MS + 1); });
      await user.click(screen.getByLabelText(PICKER));
      await user.click(await screen.findByRole("option", { name: "Default" }));

      expect(controller.setModel).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * Any report answers the pick, not only an agreeing one.
   *
   * A report of some *third* model is still the daemon having spoken since the command went out, so
   * it ends the window - and it has to, because the trigger now shows that third model and the
   * suppressed one is an ordinary forward choice from it.
   */
  it("stops suppressing a model once the daemon reports a different one", async () => {
    const user = userEvent.setup();
    const { controller, store } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));

    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, model: "claude-sonnet-5" },
      });
    });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));

    expect(controller.setModel).toHaveBeenNthCalledWith(2, "s-1", "default");
  });

  /** ...and a genuine change of mind inside the same window is still a second command. */
  it("sends the second choice when the mind changes before the daemon has answered", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Default" }));
    await user.click(screen.getByLabelText(PICKER));
    await user.click(await screen.findByRole("option", { name: "Sonnet 5" }));

    expect(controller.setModel).toHaveBeenNthCalledWith(1, "s-1", "default");
    expect(controller.setModel).toHaveBeenNthCalledWith(2, "s-1", "claude-sonnet-5");
  });

  /**
   * The prepend is a fallback, not an addition: a machine that has advertised the running model
   * already must not produce it twice - once from the advertisement, once from the summary - which
   * would put two rows with the same value in one `Select`.
   */
  it("does not repeat the running model when the machine already advertises it", async () => {
    const user = userEvent.setup();
    setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(PICKER));
    // The whole list, not `{ name: "Opus 5" }`: a duplicate arrives labelled with the raw id rather
    // than the advertisement's label, so a query by name would find one of the two and agree.
    const labels = (await screen.findAllByRole("option")).map((o) => o.textContent);
    // Label **and id** per row (#454). `Default` has none: it is never sent, so there is no id.
    expect(labels).toEqual(["Default", "Opus 5claude-opus-5", "Sonnet 5claude-sonnet-5"]);
  });

  /**
   * A daemon restarted since this session began has harvested no model list, and the session goes on
   * running one anyway. A trigger showing the `Model` placeholder over a live model would be the
   * same lie `DraftControls` resolves its value to avoid.
   */
  it("shows the running model even when the machine has advertised no list", () => {
    setup({ machine: undefined });
    expect(screen.getByLabelText(PICKER).textContent).toContain("claude-opus-5");
  });

  /**
   * §4.2 makes a rebind require an idle conversation, so a switch attempted mid-turn is refused with
   * "rebind requires an idle conversation". Refusing it here is the difference between a control that
   * does nothing and a refusal in the tab the reader has just left.
   */
  it("will not switch while a turn is in flight", () => {
    setup({ machine: MACHINE, working: true });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", true);
    expect(screen.getByText("Wait for the current turn to finish before changing the model.")).toBeDefined();
  });

  /** #251's rule: never offer a control the daemon exists to refuse. */
  it("offers an observer no switch", () => {
    setup({ machine: MACHINE, observer: true });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", true);
    // And says which of the reasons it is, rather than sitting grey.
    expect(screen.getByText("This session cannot be written to from here.")).toBeDefined();
  });

  /**
   * **A stopped conversation still takes a model**, because the model is what its resume runs under.
   *
   * The case this replaces asserted the opposite over a summary the daemon never publishes -
   * `status: "ended"` beside the fixture's `state: "alive"`. `state_of` cannot return `alive` for a
   * session whose process is gone, so the combination does not occur; what the assertion actually
   * pinned was the pane reading `status`, which made every real stopped session unwritable.
   *
   * `session.setModel` against a `dead` conversation is a rebind the daemon answers by awakening it
   * with that model (`ops.rs::awaken` honours the rebind target's `model`), so the control works.
   */
  it("still switches a stopped session, because that is the model it resumes under", () => {
    setup({ machine: MACHINE, summary: { status: "ended", state: "dead" } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);
  });

  /**
   * The session-liveness design §7 requires a per-vendor difference to "be reported, not hidden", and
   * this pane learnt it the expensive way over `Terminal`: offered for Codex exactly as for Claude,
   * with the boundary explained afterwards by a daemon refusal. Only Claude registers
   * `can_set_model: true` (`crates/cadred/src/adapters.rs`), so a Codex switch would cost `T1` - a
   * restart - and `session.setModel` accepts `T0`, so it is refused. The control says so instead.
   */
  it("reports that Codex cannot change model in place rather than dropping the control", () => {
    setup({ machine: MACHINE, summary: { vendor: "codex", model: "gpt-5" } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", true);
    expect(screen.getByText("Codex cannot change model without restarting the agent.")).toBeDefined();
  });
});
