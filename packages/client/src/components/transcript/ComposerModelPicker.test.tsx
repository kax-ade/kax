import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, SessionSummary, SessionEventMsg } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { rememberEndpointModels, resetEndpointModelsCache } from "../useEndpointModels.js";
import { SessionPanel } from "../SessionPanel.js";
import { SWITCH_PENDING_MS } from "./ComposerModelPicker.js";
import { tooltipLabel } from "../../test-support/tooltipLabel.js";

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
    { vendor: "codex", id: "gpt-5-mini", label: "GPT-5 mini", source: "vendor" },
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
function stub(over: Record<string, unknown> = {}): Controller {
  // `unknown` rather than a `Mock<...>` shape: the methods differ in arity and return type, so any
  // one signature would be a lie about the rest. The cast at the end is where the shape is claimed.
  const made = new Map<string, unknown>(Object.entries(over));
  return new Proxy({} as Record<string, unknown>, {
    get(_target, key: string) {
      if (!made.has(key)) made.set(key, vi.fn(async () => undefined));
      return made.get(key);
    },
  }) as unknown as Controller;
}

/**
 * A machine whose claude sessions authenticate through a CADRE profile, with the ids that profile's
 * endpoint actually named.
 *
 * The list is the one measured on 2026-08-25 against this machine's proxy `ANTHROPIC_BASE_URL`:
 * `GET /v1/models` returned twenty-two models of which **two** were claude's, and neither of them is
 * anything `MODEL_ALIASES` points at.
 */
function servingProfile(models: string[]): MachineProvidersSnapshot {
  return {
    providers: [
      {
        vendor: "claude",
        mode: "profile",
        activeProfileId: "p-1",
        profiles: [{ id: "p-1", name: "Proxy", baseUrl: "https://api.example.ai/v1", hasToken: true, models }],
      },
    ],
    models: [],
    harvest: [],
    modelVersions: undefined,
    providerVersions: undefined,
    modelDefaults: undefined,
  };
}

function setup(options: {
  summary?: Partial<SessionSummary>;
  machine?: MachineInfo | undefined;
  /** A turn in flight, as the daemon publishes it. */
  working?: boolean;
  observer?: boolean;
  metadata?: Record<string, unknown>;
  /** What `machine.providers.read` answers. Absent is the ordinary machine: nothing configured. */
  providers?: MachineProvidersSnapshot;
  /** Mount the pane twice, as a split editor does. See the render below. */
  panes?: 2;
} = {}) {
  const store = createSessionStore();
  if (options.machine !== undefined) store.getState().setMachines([options.machine]);
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: {
      sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x",
      status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive",
      model: "claude-opus-5", tracked: true,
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
  if (options.metadata !== undefined) store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
    event: { kind: "status", data: { phase: "session_metadata", ...options.metadata } },
  } satisfies SessionEventMsg);
  const controller = stub(
    options.providers === undefined ? {} : { readMachineProviders: vi.fn(async () => options.providers) },
  );
  render(
    <AppProvider value={{ store, controller }}>
      <SessionPanel sessionId="s-1" />
      {/* A second pane over the same session, exactly as a split editor mounts one, when a case is
          about work the two panes must not duplicate. Off by default because every query here is a
          `getBy*` and two panes make each of them ambiguous. */}
      {options.panes === 2 ? <SessionPanel sessionId="s-1" /> : null}
    </AppProvider>,
  );
  return { controller, store };
}

beforeEach(() => { vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} })); });
afterEach(() => { vi.unstubAllGlobals(); });

const PICKER = /Model for the next message/;
const APPROVALS = /Approvals for this conversation/;

async function openModels(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByLabelText(PICKER));
  const panel = document.querySelector(".effort-panel");
  await user.click(panel!.querySelector<HTMLButtonElement>("button[data-effort-models]")!);
}

/**
 * The approval pill, in a *live* session — the half `PermissionModePicker.test.tsx` cannot cover.
 *
 * That suite renders the component alone and asserts what it draws. These two are about the wiring
 * this pane owns: which command a pick becomes, and that the pill reads the **daemon's** report
 * rather than anything local. The second is the load-bearing one — an optimistic pill would draw
 * "no approvals" over a session the daemon had just refused to unlock.
 */
describe("composer approval mode pill", () => {
  it("switches the live session's approvals with the narrow command, not a rebind", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

    await user.click(screen.getByLabelText(APPROVALS));
    await user.click(await screen.findByRole("option", { name: "Full access" }));

    expect(controller.setPermissionMode).toHaveBeenCalledWith("s-1", "bypass");
  });

  it("shows the mode the daemon reported for this session, not the one last clicked", async () => {
    const user = userEvent.setup();
    setup({ machine: MACHINE, summary: { permissionMode: "bypass" } });

    // Already off, from the summary: another window switched it, or this one did and the daemon
    // agreed. Either way the pill is the daemon's word.
    expect(screen.getByLabelText(APPROVALS).textContent).toContain("Full access");

    // And a click that the daemon has not answered does **not** move it. This is the property that
    // makes a refusal legible: the pill still says what the session really is.
    await user.click(screen.getByLabelText(APPROVALS));
    await user.click(await screen.findByRole("option", { name: "Ask for approval" }));
    expect(screen.getByLabelText(APPROVALS).textContent).toContain("Full access");
  });
});

describe("composer model picker", () => {
  it("keeps occupied mirrors' model and provider switching unavailable", () => {
    setup({ machine: MACHINE, summary: { state: "occupied", tracked: false, permissionMode: "bypass",
      occupant: { kind: "process", pid: 4821, processName: "2.1.280" } } });
    expect(screen.getByTestId("composer-model")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("composer-permission-mode").getAttribute("disabled")).not.toBeNull();
  });

  it("keeps a dead mirror's model unavailable", () => {
    setup({ machine: MACHINE, summary: { state: "dead", tracked: false } });
    expect(screen.getByTestId("composer-model")).toHaveProperty("disabled", true);
  });

  it("locks a suspended chat and explains the explicit resume action", async () => {
    const { controller } = setup({ machine: MACHINE, summary: { state: "dead", suspension: {
      reason: "provider-switched", requestId: "switch-1", targetVendor: "codex", at: new Date().toISOString(), targetSessionId: "fork-1" } } });
    expect(screen.getByRole("textbox", { name: "Message" })).toHaveProperty("disabled", true);
    await userEvent.setup().click(screen.getByTestId("suspended-composer"));
    expect(screen.getByRole("dialog").textContent).toContain("provider restarts when you send");
    await userEvent.setup().click(screen.getByRole("button", { name: "Resume chat" }));
    expect(controller.resumeSession).toHaveBeenCalledWith("s-1");
  });

  it("shows Codex's recorded approval policy without treating it as a CADRE mode", async () => {
    setup({ machine: MACHINE, summary: { vendor: "codex", state: "occupied", permissionMode: undefined,
      occupant: { kind: "process", pid: 4821 } }, metadata: { model: "gpt-5.6-sol", approvalPolicy: "never" } });
    expect(await screen.findByTestId("composer-native-approval-policy")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("composer-native-approval-policy").textContent).toContain("never");
    expect(screen.queryByTestId("composer-permission-mode")).toBeNull();
  });

  it("keeps provider forking disabled for an observer of an occupied session", () => {
    setup({ machine: MACHINE, observer: true, summary: { state: "occupied", permissionMode: "bypass" } });
    expect(screen.queryByTestId("composer-provider")).toBeNull();
  });

  it("does not claim an unreported native approval mode is Ask me", async () => {
    setup({ machine: MACHINE, summary: { state: "occupied", permissionMode: undefined,
      occupant: { kind: "process", pid: 4821 } } });
    await screen.findByTestId("composer-model");
    expect(screen.queryByTestId("composer-permission-mode")).toBeNull();
  });
  /**
   * The one claim about the component itself: a pick becomes `session.setModel`, which the daemon
   * turns into a `T0` rebind. Not `session.rebind` - the narrow command exists so a model picker
   * needs no tier machinery, and sending the general one would make every switch a tier negotiation.
   */
  // As the draft's picker does: "Default" is only explained by the machine's own description.
  it("shows each model's description in the live menu", async () => {
    const user = userEvent.setup();
    const models = MACHINE.models!.map((model) =>
      model.id === "default" ? { ...model, description: "Whatever the CLI is configured for" } : model);
    setup({ machine: { ...MACHINE, models } });

await openModels(user);
    const option = await screen.findByRole("option", { name: /Default/ });
    expect(option.textContent).toContain("Whatever the CLI is configured for");
  });

  /** The session composer stays scoped to its provider, even on an aggregating endpoint. */
  it("lists only the current provider's models from a mixed upstream catalog", async () => {
    const user = userEvent.setup();
    const models = [
      ...MACHINE.models!,
      { vendor: "claude" as const, id: "gpt-6.1-sol", label: "gpt-6.1-sol", source: "vendor" as const, origin: "endpoint" as const },
      { vendor: "claude" as const, id: "gemini-3", label: "Gemini 3", source: "vendor" as const, origin: "endpoint" as const },
      { vendor: "claude" as const, id: "deepseek-v3.2", label: "DeepSeek", source: "vendor" as const, origin: "endpoint" as const },
    ];
    setup({ machine: { ...MACHINE, models } });
await openModels(user);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option").map((row) => row.getAttribute("data-value")))
      .toEqual(["default", "claude-opus-5", "claude-sonnet-5"]);
    expect(within(listbox).getByRole("option", { selected: true }).getAttribute("data-value")).toBe("claude-opus-5");
    expect(document.activeElement).toBe(within(listbox).getByRole("option", { selected: true }));
  });

  it("keeps Codex's menu scoped to OpenAI models", async () => {
    const user = userEvent.setup();
    const models = [...MACHINE.models!,
      { vendor: "codex" as const, id: "claude-opus-5", label: "Opus", source: "vendor" as const, origin: "endpoint" as const },
      { vendor: "codex" as const, id: "gemini-3", label: "Gemini", source: "vendor" as const, origin: "endpoint" as const },
    ];
    setup({ machine: { ...MACHINE, models }, summary: { vendor: "codex", model: "gpt-5-mini", state: "dead" } });
await openModels(user);
    const listbox = await screen.findByRole("listbox");
    expect(within(listbox).getAllByRole("option").map((row) => row.getAttribute("data-value"))).toEqual(["gpt-5", "gpt-5-mini"]);
    expect(within(listbox).getByRole("option", { selected: true }).getAttribute("data-value")).toBe("gpt-5-mini");
  });

  it("keeps a proxied current model selected while hiding other providers' models", async () => {
    const user = userEvent.setup();
    const models = [...MACHINE.models!,
      { vendor: "claude" as const, id: "gpt-6.1-sol", label: "gpt-6.1-sol", source: "vendor" as const, origin: "endpoint" as const },
      { vendor: "claude" as const, id: "gpt-6-sol", label: "gpt-6-sol", source: "vendor" as const, origin: "endpoint" as const },
    ];
    setup({ machine: { ...MACHINE, models }, summary: { model: "gpt-6.1-sol" } });
await openModels(user);
    const selected = await screen.findByRole("option", { selected: true });
    expect(selected.getAttribute("data-value")).toBe("gpt-6.1-sol");
    expect(screen.queryByRole("option", { name: "gpt-6-sol" })).toBeNull();
    expect(document.activeElement).toBe(selected);
  });

  it.each([undefined, "default"])("selects the recorded session model when the binding is %s", async (model) => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE, summary: { model }, metadata: { model: "claude-sonnet-5" } });
    expect(screen.getByTestId("composer-model").textContent).toContain("Sonnet 5");
await openModels(user);
    const selected = await screen.findByRole("option", { selected: true });
    expect(selected.getAttribute("data-value")).toBe("claude-sonnet-5");
    expect(document.activeElement).toBe(selected);
    expect(controller.setModel).not.toHaveBeenCalled();
  });

  it("honors a newer Default binding and can switch back to the previous model", async () => {
    const user = userEvent.setup();
    const { store, controller } = setup({ machine: MACHINE, summary: { model: "claude-sonnet-5" }, metadata: { model: "claude-sonnet-5" } });
await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));
    act(() => {
      store.getState().applyEvent({ type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:03Z",
        event: { kind: "binding_changed", data: { from: { model: "claude-sonnet-5" }, to: { model: "default" } } } });
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, model: "default" } });
    });
    expect(screen.getByTestId("composer-model").textContent).toBe("Default");
await openModels(user);
    expect((await screen.findByRole("option", { selected: true })).getAttribute("data-value")).toBe("default");
    await user.click(screen.getByRole("option", { name: "Sonnet 5" }));
    expect(controller.setModel).toHaveBeenLastCalledWith("s-1", "claude-sonnet-5");
  });

  it("honors a stopped session's lifecycle-only Default selection", async () => {
    const user = userEvent.setup();
    const { store, controller } = setup({ machine: MACHINE, summary: { state: "dead", model: "claude-sonnet-5" }, metadata: { model: "claude-sonnet-5" } });
await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));
    act(() => {
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, model: "default" } });
    });
    expect(screen.getByTestId("composer-model").textContent).toBe("Default");
await openModels(user);
    expect((await screen.findByRole("option", { selected: true })).getAttribute("data-value")).toBe("default");
    await user.click(screen.getByRole("option", { name: "Sonnet 5" }));
    expect(controller.setModel).toHaveBeenLastCalledWith("s-1", "claude-sonnet-5");
  });

  it("keeps an explicit session binding ahead of older recorded metadata", async () => {
    const user = userEvent.setup();
    setup({ machine: MACHINE, summary: { model: "claude-opus-5" }, metadata: { model: "claude-sonnet-5" } });
await openModels(user);
    expect((await screen.findByRole("option", { selected: true })).getAttribute("data-value")).toBe("claude-opus-5");
  });

  it("restores one tab stop and focus when the highlighted model is hidden", async () => {
    const user = userEvent.setup();
    const { store } = setup({ machine: MACHINE });
await openModels(user);
    const sonnet = await screen.findByRole("option", { name: "Sonnet 5" });
    act(() => { sonnet.focus(); });
    act(() => { store.getState().setHiddenModels("local", "claude", ["claude-sonnet-5"]); });
    expect(screen.queryByRole("option", { name: "Sonnet 5" })).toBeNull();
    const opus = screen.getByRole("option", { name: "Opus 5" });
    expect(document.activeElement).toBe(opus);
    expect(screen.getAllByRole("option").filter((row) => row.tabIndex === 0)).toEqual([opus]);
    act(() => { store.getState().setHiddenModels("local", "claude", []); });
  });

  it("draws a menu of only Claude's own models flat, with no headings", async () => {
    const user = userEvent.setup();
    setup({ machine: MACHINE });
await openModels(user);
    const listbox = await screen.findByRole("listbox");
    expect(listbox.querySelectorAll("[data-model-family]")).toHaveLength(0);
    expect(within(listbox).queryByText("Claude models")).toBeNull();
  });

  // A row is at most two lines: the name with its id beside it, then a description only if one exists.
  it("puts the id on the name's line and adds no second line without a description", async () => {
    const user = userEvent.setup();
    const models = MACHINE.models!.map((model) =>
      model.id === "claude-sonnet-5" ? { ...model, description: "Fast and capable" } : model);
    setup({ machine: { ...MACHINE, models } });

await openModels(user);
    const opus = await screen.findByRole("option", { name: /Opus 5/ });
    const id = within(opus).getByTestId("model-id");
    expect(id.textContent).toBe("claude-opus-5");
    // The id shares a line with the label: both live in the same first-line row.
    expect(within(opus).getByText("Opus 5").parentElement!.contains(id)).toBe(true);
    // No description, no second line: the column holds the first line only.
    expect(within(opus).getByText("Opus 5").parentElement!.parentElement!.childElementCount).toBe(1);

    const sonnet = screen.getByRole("option", { name: /Sonnet 5/ });
    const description = within(sonnet).getByText("Fast and capable");
    expect(description.className).toContain("line-clamp-1");
    expect(within(sonnet).getByText("Sonnet 5").parentElement!.parentElement!.childElementCount).toBe(2);

    // The id and the description are the option's accessible description, not just hover text.
    const describedBy = (option: HTMLElement) =>
      (option.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean)
        .map((id) => document.getElementById(id)?.textContent).join(" | ");
    expect(describedBy(opus)).toBe("claude-opus-5");
    expect(describedBy(sonnet)).toBe("claude-sonnet-5 | Fast and capable");
  });

  it("switches the live session's model in place when one is picked", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

await openModels(user);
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

await openModels(user);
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

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));
await openModels(user);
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

await openModels(user);
      await user.click(await screen.findByRole("option", { name: "Default" }));
      expect(controller.setModel).toHaveBeenCalledTimes(1);

      // Nothing has answered, and the daemon's word never moved. Past any plausible round trip.
      await act(async () => { await vi.advanceTimersByTimeAsync(SWITCH_PENDING_MS + 1); });
await openModels(user);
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

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));

    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, model: "claude-sonnet-5" },
      });
    });

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));

    expect(controller.setModel).toHaveBeenNthCalledWith(2, "s-1", "default");
  });

  /** ...and a genuine change of mind inside the same window is still a second command. */
  it("sends the second choice when the mind changes before the daemon has answered", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE });

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Default" }));
await openModels(user);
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

await openModels(user);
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
   * #1418: a turn in flight no longer kills the picker. The daemon holds a pick made now for the end
   * of the turn, so the menu opens and the pick goes out as the ordinary `session.setModel`.
   */
  it("switches while a turn is in flight, for the next turn", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE, working: true, summary: { modelSwitchDefers: true } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Sonnet 5" }));

    expect(controller.setModel).toHaveBeenCalledWith("s-1", "claude-sonnet-5");
    // Nothing is claimed until the daemon says it is holding the pick.
    expect(screen.queryByTestId("composer-model-next-turn")).toBeNull();
  });

  /**
   * The hint is the daemon's word: `pendingModel` on the summary. The trigger shows the waiting pick
   * - it is what the next message runs under - and the hint says it is not the one answering now.
   */
  it("says a model held for the next turn takes effect next turn", () => {
    setup({ machine: MACHINE, working: true, summary: { pendingModel: "claude-sonnet-5", modelSwitchDefers: true } });
    expect(screen.getByLabelText(PICKER).textContent).toContain("Sonnet 5");
    const hint = screen.getByTestId("composer-model-next-turn");
    expect(hint.textContent).toBe("Takes effect next turn");
    expect(tooltipLabel(hint)).toContain("Sonnet 5");
  });

  /**
   * Re-picking the running model is "never mind", and it has to be expressible: the trigger shows the
   * waiting pick, so the running model is a *change* Radix raises and the daemon answers by
   * withdrawing the waiting one.
   */
  it("can take a waiting pick back by choosing the running model", async () => {
    const user = userEvent.setup();
    const { controller, store } = setup({ machine: MACHINE, working: true, summary: { pendingModel: "claude-sonnet-5", modelSwitchDefers: true } });

await openModels(user);
    await user.click(await screen.findByRole("option", { name: "Opus 5" }));
    expect(controller.setModel).toHaveBeenCalledWith("s-1", "claude-opus-5");

    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { ...store.getState().sessions.get("s-1")!, pendingModel: undefined },
      });
    });
    expect(screen.queryByTestId("composer-model-next-turn")).toBeNull();
    expect(screen.getByLabelText(PICKER).textContent).toContain("Opus 5");
  });

  /**
   * An older daemon applies a mid-turn `session.setModel` at once, into the reply in flight. Against
   * one (no `modelSwitchDefers` on its summaries) the picker still waits for the turn.
   */
  it("explains the in-place wait while allowing a managed provider fork", () => {
    setup({ machine: MACHINE, working: true });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);
    expect(screen.getByText("Wait for the current turn to finish before changing the model.")).toBeDefined();
  });

  /** The engine stays idle-only (#1418 keeps it so): forking to another vendor mid-turn is refused. */
  it("keeps the engine picker closed while a turn is in flight", () => {
    setup({ machine: MACHINE, working: true });
    expect(screen.queryByTestId("composer-provider")).toBeNull();
  });

  /**
   * The effort pill is on every chat, and on one the reader cannot write to it is shown but dead, so
   * no level can be chosen there.
   */
  it("allows effort mid-turn while model switching is unavailable", async () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    const user = userEvent.setup();
    const { store, controller } = setup({ machine: { ...MACHINE, models: MACHINE.models!.map((m) => ({ ...m, efforts: ["low", "high"] })) }, working: true });
    await user.click(screen.getByTestId("composer-model"));
    const dial = await screen.findByRole("slider");
    fireEvent.keyDown(dial, { key: "End" });
    expect(store.getState().sessionEfforts["s-1"]).toBe("high");
    await user.click(screen.getByRole("button", { name: "Opus 5" }));
    const option = await screen.findByRole("option", { name: "Sonnet 5" });
    expect(option.getAttribute("aria-disabled")).toBe("true");
    await user.click(option);
    expect(controller.setModel).not.toHaveBeenCalled();
    act(() => { store.getState().setEffort("claude", "s-1", "default"); });
  });

  it("shows an observer the combined model and effort button, disabled", () => {
    setup({ machine: { ...MACHINE, models: MACHINE.models!.map((m) => ({ ...m, efforts: ["low", "high"] })) }, observer: true });
    expect(screen.getByTestId("composer-model")).toHaveProperty("disabled", true);
  });

  /** A session running a CLI `[1m]` id is on its model's row, with 1M on. */
  it("puts a session running a [1m] model on its model's row, at 1M", () => {
    const models = [
      ...MACHINE.models!,
      { vendor: "claude" as const, id: "sonnet", label: "Sonnet", source: "vendor" as const },
      { vendor: "claude" as const, id: "sonnet[1m]", label: "Sonnet (1M context)", source: "vendor" as const },
    ];
    setup({ machine: { ...MACHINE, models }, summary: { model: "sonnet[1m]" } });
    expect(screen.getByLabelText(PICKER).textContent).toContain("Sonnet · 1M");
  });

  const SONNET_BOTH = [
    ...MACHINE.models!,
    { vendor: "claude" as const, id: "sonnet", label: "Sonnet", source: "vendor" as const },
    { vendor: "claude" as const, id: "sonnet[1m]", label: "Sonnet 5 (1M context)", source: "vendor" as const },
  ];

  /** The 1M chip on a row switches the session to that model at 1M — once, not also to the plain row. */
  it("switches to a model's 1M form from the chip on its row", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: { ...MACHINE, models: SONNET_BOTH } });
await openModels(user);
    const sonnet = await screen.findByRole("option", { name: /^Sonnet$/ });
    await user.click(within(sonnet).getByTestId("model-1m-switch"));
    expect(controller.setModel).toHaveBeenCalledTimes(1);
    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet[1m]");
  });

  /** Clicking the chosen model's row while it runs at 1M picks it without 1M. */
  it("turns 1M off when the chosen model's row is clicked", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: { ...MACHINE, models: SONNET_BOTH }, summary: { model: "sonnet[1m]" } });
await openModels(user);
    await user.click(await screen.findByRole("option", { name: /^Sonnet$/ }));
    expect(controller.setModel).toHaveBeenCalledTimes(1);
    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet");
  });

  /** The keyboard reaches the switch through the row: Right arrow is 1M, Left is not. */
  it("picks a model at 1M with Right arrow on its row", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: { ...MACHINE, models: SONNET_BOTH } });
await openModels(user);
    const sonnet = await screen.findByRole("option", { name: /^Sonnet$/ });
    fireEvent.keyDown(sonnet, { key: "ArrowRight" });
    expect(controller.setModel).toHaveBeenCalledTimes(1);
    expect(controller.setModel).toHaveBeenCalledWith("s-1", "sonnet[1m]");
    // And says so to a screen reader.
    expect(sonnet.textContent).toContain("press Right arrow to use it");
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
   * `session.setModel` against a `dead` conversation saves the choice without starting an agent.
   * The next input resumes the conversation with that model.
   */
  it("still switches a stopped session, because that is the model it resumes under", () => {
    setup({ machine: MACHINE, summary: { status: "ended", state: "dead" } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);
  });

  it.each(["claude", "codex"] as const)("selects the next model for an exited %s session even with stale activity", async (vendor) => {
    const user = userEvent.setup();
    const model = vendor === "claude" ? "claude-sonnet-5" : "gpt-5-mini";
    const label = vendor === "claude" ? "Sonnet 5" : "GPT-5 mini";
    const { controller, store } = setup({ machine: MACHINE, working: true,
      summary: { vendor, model: vendor === "claude" ? "claude-opus-5" : "gpt-5", status: "ended", state: "dead" } });

    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);
await openModels(user);
    await user.click(await screen.findByRole("option", { name: label }));
    expect(controller.setModel).toHaveBeenCalledWith("s-1", model);
    expect(controller.sendInput).not.toHaveBeenCalled();
    act(() => store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { ...store.getState().sessions.get("s-1")!, model } }));
    expect(screen.getByLabelText(PICKER).textContent).toContain(label);
  });

  it("does not let an observer select the next model of an exited Codex session", () => {
    setup({ machine: MACHINE, observer: true, summary: { vendor: "codex", status: "ended", state: "dead" } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", true);
  });

  /**
   * #998 §2: Codex and Gemini are un-deadened for live model switching via confirmed T1
   * `session.rebind { to: { model }, acceptTier: "T1" }` rather than a silent switch.
   */
  it("asks confirmation before restarting Codex to switch models via T1 rebind", async () => {
    const user = userEvent.setup();
    const { controller } = setup({ machine: MACHINE, summary: { vendor: "codex", model: "gpt-5" } });
    expect(screen.getByLabelText(PICKER)).toHaveProperty("disabled", false);
    await openModels(user);
    await user.click(await screen.findByRole("option", { name: "GPT-5 mini" }));
    expect(controller.setModel).not.toHaveBeenCalled();
    expect(controller.rebindModel).not.toHaveBeenCalled();
    expect(screen.getByTestId("model-rebind-dialog")).toBeDefined();
    await user.click(screen.getByTestId("model-rebind-confirm"));
    expect(controller.rebindModel).toHaveBeenCalledWith("s-1", "gpt-5-mini");
    expect(controller.setModel).not.toHaveBeenCalled();
  });
});

/**
 * **What a row is allowed to call the model it will run** (#454).
 *
 * The reported defect is one word long: the menu said `Opus`, and did not say which. The mechanism
 * that would have said is `MODEL_ALIASES`, and on this machine's endpoint it is wrong — it points
 * `opus` at `claude-opus-5-5`, which `GET {ANTHROPIC_BASE_URL}/v1/models` does not serve and a live
 * spawn refused as "may not exist or you may not have access". So these cases are about **evidence**,
 * not about spelling: which source a row is allowed to be named from, and what it says when the two
 * lists it can see disagree.
 *
 * Driven through `SessionPanel` for the reason the file's other cases are: the endpoint answer
 * arrives through the controller, and a test that handed `ModelIdLine` a prop would assert the prop.
 */
describe("what the picker calls a model", () => {
  /** Nothing in the module cache may cross between cases, or the first answer names every later row. */
  beforeEach(() => {
    resetEndpointModelsCache();
  });

  /**
   * A machine whose claude harvest succeeded, so the menu holds the CLI's own **aliases**. This is
   * the shape the report came from: three friendly words and no id anywhere.
   */
  const ALIASES: MachineInfo = {
    ...MACHINE,
    models: [
      { vendor: "claude", id: "default", label: "Default", source: "vendor" },
      // What the CLI says `opus` runs: the only source CADRE takes that from.
      { vendor: "claude", id: "opus", label: "Opus", source: "vendor", resolvedModel: "claude-opus-5-5" },
      { vendor: "claude", id: "claude-opus-5-5", label: "Opus 5.5", source: "vendor" },
    ],
  };

  async function open(user: ReturnType<typeof userEvent.setup>) {
await openModels(user);
    return (await screen.findAllByRole("option")).map((option) => option.textContent ?? "");
  }

  /**
   * The string a spawn sends is always on the row, and beside it what the CLI says it runs: the
   * alias is what a person knows the model by, the complete id is which model that is today.
   */
  it("puts the alias a spawn will send, and what it runs, under the vendor's name for it", async () => {
    const user = userEvent.setup();
    setup({ machine: ALIASES, summary: { model: "opus" } });
    // The alias, and what it runs for whoever hovers or reads it out.
    expect(await open(user)).toContain("Opusopus · opus → claude-opus-5-5");
  });

  /** Without the CLI's word, an alias is shown as itself: CADRE keeps no table to guess with. */
  it("never spells an alias out without the CLI's word", async () => {
    const user = userEvent.setup();
    const unresolved: MachineInfo = {
      ...ALIASES,
      models: ALIASES.models!.map(({ resolvedModel: _resolved, ...model }) => model),
    };
    setup({ machine: unresolved, summary: { model: "opus" } });
    const rows = await open(user);
    expect(rows).toContain("Opusopus");
    expect(rows.join("|")).not.toContain("opus →");
  });

  /**
   * Rung 2: the endpoint's own list is the only source that knows what will run, so it — and only it
   * — may put a complete id on a row. `sent as opus` is #409's rule kept visible: the name is the
   * snapshot, the wire is the pointer.
   */
  it("shows the complete id when the endpoint listed what the alias points at", async () => {
    const user = userEvent.setup();
    setup({
      machine: ALIASES,
      summary: { model: "opus" },
      providers: servingProfile(["claude-opus-5-5", "claude-fable-5"]),
    });
    await vi.waitFor(async () =>
      expect(await open(user)).toContain("Opusopus · opus → claude-opus-5-5 · listed by https://api.example.ai/v1, sent as opus"),
    );
  });

  /**
   * The disagreement, surfaced rather than hidden: an advertised id the endpoint's list does not
   * name. Worded about the *list* — `/v1/models` names complete ids, and `set_model` answers success
   * for ids no vendor serves, so nothing here may promise a refusal.
   */
  it("says when the endpoint did not list an advertised id", async () => {
    const user = userEvent.setup();
    setup({ machine: ALIASES, summary: { model: "opus" }, providers: servingProfile(["claude-opus-5"]) });
    await vi.waitFor(async () =>
      expect(await open(user)).toContain("Opus 5.5claude-opus-5-5 · https://api.example.ai/v1 did not list this id"),
    );
  });

  /** `default` is exempt from all of it: it never reaches a vendor, so no endpoint can list it. */
  it("leaves the default row unnamed and unaccused", async () => {
    const user = userEvent.setup();
    setup({ machine: ALIASES, summary: { model: "opus" }, providers: servingProfile(["claude-opus-5"]) });
    await vi.waitFor(async () => expect(await open(user)).toContain("Default"));
  });

  /**
   * **The wire is untouched.** Everything above is a display, and the one thing #409 settled is that
   * a spawn sends the advertised string. Picking the row that now *reads* `claude-opus-5-5` must
   * still send `opus`.
   */
  it("sends the advertised string however the row is named", async () => {
    const user = userEvent.setup();
    const { controller } = setup({
      machine: ALIASES,
      summary: { model: "default" },
      providers: servingProfile(["claude-opus-5-5"]),
    });
    await vi.waitFor(async () =>
      expect(await open(user)).toContain("Opusopus · opus → claude-opus-5-5 · listed by https://api.example.ai/v1, sent as opus"),
    );
    await user.click(await screen.findByRole("option", { name: "Opus" }));
    expect(controller.setModel).toHaveBeenCalledWith("s-1", "opus");
  });

  /**
   * A profile that has never been asked stores `[]`, which is not an endpoint saying "nothing". Read
   * as an answer it would accuse every row on the machine, so it is read as silence.
   */
  it("treats a profile nobody has asked as unknown rather than as an empty list", async () => {
    const user = userEvent.setup();
    setup({ machine: ALIASES, summary: { model: "opus" }, providers: servingProfile([]) });
    const rows = (await open(user)).join("|");
    expect(rows).toContain("Opusopus");
    expect(rows).not.toContain("did not list");
  });

  /**
   * A custom id is its own label, so the line would repeat it — "mine — mine", which the Providers
   * page's default picker already refuses. Suppressed only while there is nothing else to add.
   */
  it("does not repeat an id that is already the row's label", async () => {
    const user = userEvent.setup();
    setup({
      machine: {
        ...MACHINE,
        models: [{ vendor: "claude", id: "my-proxy-model", label: "my-proxy-model", source: "custom" }],
      },
      summary: { model: "my-proxy-model" },
    });
    expect(await open(user)).toEqual(["my-proxy-model"]);
  });

  /**
   * **A stored profile that is not the one in use says nothing about this session.**
   *
   * `cadred::providers::session_env` injects nothing under `cli` or `settings-file`, so the vendor
   * resolves its own endpoint and the profile's list describes a gateway this session will never
   * talk to. Naming rows from it would be the same confidently-wrong claim as the alias table,
   * sourced one step further away.
   */
  it("ignores a profile the machine is not authenticating with", async () => {
    const user = userEvent.setup();
    const cliMode = servingProfile(["claude-opus-5-5"]);
    setup({
      machine: ALIASES,
      summary: { model: "opus" },
      providers: { ...cliMode, providers: [{ ...cliMode.providers[0]!, mode: "cli" }] },
    });
    const rows = (await open(user)).join("|");
    expect(rows).toContain("Opusopus");
    expect(rows).not.toContain("listed by");
  });

  it("does not offer a Quick Setup placeholder as a live provider profile", async () => {
    const user = userEvent.setup();
    const providers = servingProfile(["claude-opus-5"]);
    providers.providers[0]!.profiles = [
      { id: "default-claude", name: "Claude", baseUrl: "", hasToken: false, models: [] },
      { id: "proxy", name: "Proxy", baseUrl: "https://api.example.ai/v1", hasToken: true, models: [] },
    ];
    setup({ machine: ALIASES, summary: { model: "opus" }, providers });
    await openModels(user);

    expect(await screen.findByRole("button", { name: "Proxy" })).toBeTruthy();
    expect(screen.getAllByRole("button", { name: "Claude" })).toHaveLength(1);
  });

  /**
   * **A newer reading reaches a menu that is already on screen.**
   *
   * The machine-settings modal covers the app rather than replacing it, so the composer behind it
   * stays mounted while the active profile is changed or the endpoint is asked again. A cache keyed
   * by machine cannot tell that happened, so without this the row would go on *confirming a complete
   * id* from a gateway the next session will not talk to — worse than stale, because it is a naming
   * claim. (Raised by an independent review.)
   */
  it("re-names its rows when the providers page hands over a newer reading", async () => {
    const user = userEvent.setup();
    setup({ machine: ALIASES, summary: { model: "opus" } });
await openModels(user);
    const before = (await screen.findAllByRole("option")).map((o) => o.textContent ?? "").join("|");
    expect(before).toContain("Opusopus · opus → claude-opus-5-5");
    expect(before).not.toContain("listed by");

    act(() => {
      rememberEndpointModels("local", servingProfile(["claude-opus-5-5"]));
    });

    await vi.waitFor(() => {
      const after = screen.getAllByRole("option").map((o) => o.textContent ?? "").join("|");
      expect(after).toContain("Opusopus · opus → claude-opus-5-5 · listed by https://api.example.ai/v1, sent as opus");
    });
  });

  /**
   * One read per machine however many panes are open.
   *
   * **Two panes, and that is load-bearing**: with one, the effect runs once whether or not anything
   * is cached, so a single-pane assertion of "called once" passes against a hook with no cache at
   * all. It was written that way first and survived the mutation that deleted the cache, which is
   * the whole reason this fixture mounts a split editor.
   */
  it("asks each machine's endpoint once however many panes are open", async () => {
    const { controller } = setup({
      machine: ALIASES,
      summary: { model: "opus" },
      providers: servingProfile(["claude-opus-5-5"]),
      panes: 2,
    });
    await vi.waitFor(() => expect(controller.readMachineProviders).toHaveBeenCalled());
    expect(controller.readMachineProviders).toHaveBeenCalledTimes(1);
  });

  it("names the provider beside the model and offers a fork", () => {
    const { store } = setup({ machine: MACHINE });
    act(() => store.getState().applyEvent({ type: "session.event", sessionId: "s-1", seq: 1,
      ts: new Date().toISOString(), event: { kind: "state_update", data: { state: "idle" } } }));
    const provider = screen.getByTestId("composer-model").querySelector('[data-provider-icon="claude"]');
    expect(provider).not.toBeNull();
    expect(screen.queryByTestId("composer-provider")).toBeNull();
    expect(screen.getByLabelText(PICKER).getAttribute("data-disabled")).toBeNull();
  });

  it("shows the provider of a codex session as codex", () => {
    setup({ machine: MACHINE, summary: { vendor: "codex", model: "gpt-5" } });
    expect(screen.getByTestId("composer-model").querySelector('[data-provider-icon="codex"]')).not.toBeNull();
  });
});


it.each(["high", undefined])("reads occupied reasoning %s from the transcript instead of the local default", (reasoningEffort) => {
  const machine = { ...MACHINE, models: [{ vendor: "codex" as const, id: "gpt-5", label: "GPT-5", source: "vendor" as const, efforts: ["low", "high"] }] };
  const { store } = setup({ machine, summary: { vendor: "codex", state: "occupied", model: "gpt-5" }, metadata: { model: "gpt-5", approvalPolicy: "never", ...(reasoningEffort ? { reasoningEffort } : {}) } });
  act(() => store.getState().setEffort("codex", "s-1", "low"));
  expect(screen.getByTestId("composer-model-effort").textContent).toBe(reasoningEffort ? "High" : "Default");
});


it("shows Default for an occupied session even when the machine advertises no effort catalog", () => {
  setup({ machine: undefined, summary: { vendor: "codex", state: "occupied", model: "gpt-5" }, metadata: { model: "gpt-5", approvalPolicy: "never" } });
  expect(screen.getByTestId("composer-model-effort").textContent).toBe("Default");
});
