import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { SessionPanel } from "../SessionPanel.js";

/**
 * The 1M-context switch on a **live** session's composer, beside the model picker.
 *
 * The one thing that differs from the new-chat card, and it is the whole design: **this switch does
 * not read the stored preference.** The picker beside it shows the model the *daemon* reports and is
 * deliberately never optimistic; the modifier is part of that same id, so reading a preference here
 * would draw a switch describing what somebody wants rather than what the session is running. The
 * preference is what a new chat *starts* from, and nothing else.
 *
 * That is also what answers "a preference that survives into a session whose model has no 1M form":
 * it cannot, because it is not consulted, and the id sent is chosen from what the machine advertised.
 */

const STUDIO: MachineInfo = {
  machineId: "local", name: "Studio", online: true,
  capabilities: ["claude", "codex"], lastSeenAt: "2026-06-09T09:00:00.000Z",
  models: [
    { vendor: "claude", id: "default", label: "Default", source: "vendor" },
    { vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor" },
    { vendor: "claude", id: "sonnet[1m]", label: "Sonnet (1M context)", source: "vendor" },
    { vendor: "claude", id: "haiku", label: "Haiku", source: "vendor" },
    { vendor: "codex", id: "gpt-5.6-sol", label: "GPT-5.6 Sol", source: "vendor" },
  ],
};

/** Every method a `vi.fn()`, made on demand. See `ComposerModelPicker.test.tsx` on why a Proxy. */
function stub(): Controller {
  const made = new Map<string, unknown>();
  return new Proxy({} as Record<string, unknown>, {
    get(_target, key: string) {
      if (!made.has(key)) made.set(key, vi.fn(async () => undefined));
      return made.get(key);
    },
  }) as unknown as Controller;
}

function setup(summary: Partial<SessionSummary> = {}, machine: MachineInfo | undefined = STUDIO) {
  const store = createSessionStore();
  if (machine !== undefined) store.getState().setMachines([machine]);
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive",
      model: "sonnet[1m]",
      ...summary,
    },
  });
  const controller = stub();
  render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
  return { controller, store };
}

const toggle = () => screen.getByLabelText("1M context") as HTMLButtonElement;
const picker = () => screen.getByLabelText(/Model for the next message/);

describe("the 1M-context switch on a live session", () => {
  it.each(["claude-opus-5-5", "claude-sonnet-5", "claude-fable-5", "claude-opus-5[1m]"])("hides the obsolete context switch for %s", (model) => {
    setup({ model });
    expect(screen.queryByLabelText("1M context")).toBeNull();
    expect(picker()).toBeDefined();
  });

  /**
   * The picker holds the model, the switch holds the context window - so a session running
   * `sonnet[1m]` reads as *Sonnet, 1M on* rather than as a model whose name has punctuation in it.
   */
  it("reads the modifier off the model the daemon reports", () => {
    setup();
    expect(picker().textContent).toContain("Sonnet");
    expect(picker().textContent).not.toContain("[1m]");
    expect(toggle().getAttribute("aria-checked")).toBe("true");
  });

  /** Turning it off is a `session.setModel` to the plain sibling, like any other switch of model. */
  it("switches the running session to the plain id when it is turned off", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await user.click(toggle());

    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet");
  });

  /** ...and on again is the sibling the vendor advertised, never a string assembled here. */
  it("switches back to the vendor's own 1M id when it is turned on", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ model: "sonnet" });

    expect(toggle().getAttribute("aria-checked")).toBe("false");
    await user.click(toggle());

    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet[1m]");
  });

  /**
   * A model with no 1M sibling, in a session started at 1M on another model. The switch is dead and
   * says why rather than sitting grey - and, crucially, "on" does not carry over.
   */
  it("goes unavailable, with a reason, on a model that has no 1M form", () => {
    setup({ model: "haiku" });
    expect(toggle().disabled).toBe(true);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Haiku has no 1M-context option.")).toBeDefined();
  });

  /**
   * Picking a model carries the switch's *current* state onto it, because the switch and the picker
   * are two halves of one id. Off plus Sonnet is `sonnet`; anything else would be the composer
   * changing a setting the reader did not touch.
   */
  it("carries the switch's state onto a newly picked model", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ model: "haiku" });

    await user.click(picker());
    await user.click(await screen.findByRole("option", { name: "Sonnet" }));

    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet");
  });

  /**
   * A session running a 1M id the machine **no longer advertises a sibling for**.
   *
   * Raised by an independent review. Matching the running `sonnet[1m]` to the plain `sonnet` row by
   * base id alone is a match on spelling rather than on evidence: if a later harvest keeps `sonnet`
   * and drops `sonnet[1m]`, that row can no longer produce the id this session is actually running,
   * and the switch would read *off and dead* over a session that is at 1M right now. So the match is
   * on the row's `longContextId`, and a running id no row can produce falls back to being its own
   * row - on, locked, and true.
   */
  it("keeps saying 1M when the advertisement has dropped the sibling the session runs", () => {
    setup({ model: "sonnet[1m]" }, {
      ...STUDIO,
      models: STUDIO.models!.filter((model) => model.id !== "sonnet[1m]"),
    });
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(toggle().disabled).toBe(true);
    expect(picker().textContent).toContain("sonnet[1m]");
  });

  /** The refusals the picker already has are the switch's too: a control it cannot use is dead. */
  it("is dead in the states the picker is dead in", () => {
    setup({ vendor: "codex", model: "gpt-5.6-sol" });
    // Codex has no 1M model at all, so there is nothing to draw.
    expect(screen.queryByLabelText("1M context")).toBeNull();
  });

  /**
   * **A stopped conversation is one you are about to restart, so the switch is live.**
   *
   * This case used to assert the opposite, and it did it over a summary the daemon never publishes:
   * `status: "ended"` with the fixture's `state: "alive"`. `status` is the liveness of a binding and
   * `state` is what executes the conversation, and `state_of` cannot return `alive` for a session
   * whose process is gone — so the test was pinning a combination that does not occur, and the pane
   * read the field that made every *real* stopped session unwritable.
   *
   * The real shape is `state: "dead"`, and it is writable: sending resumes the conversation, and the
   * model chosen here is the one it resumes *under* — `session.setModel` on a dead conversation is a
   * rebind that the daemon answers by awakening it with that model (`ops.rs::awaken` takes the
   * rebind target's `model`). A dead switch would be the pane refusing the one moment when choosing
   * a model is most useful.
   */
  it("stays live on a stopped session, because the choice is what it resumes under", () => {
    setup({ status: "ended", state: "dead" });
    expect(toggle().disabled).toBe(false);
    expect(screen.queryByText("This session cannot be written to from here.")).toBeNull();
  });
});
