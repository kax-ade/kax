import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MachineInfo, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../../react/context.js";
import type { Controller } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { DraftPanel } from "./DraftPanel.js";

/**
 * The 1M-context switch on the new-chat composer.
 *
 * #408 settled that **`[1m]` is a modifier rather than a model**, took its rows off the machine
 * settings list, and left the other half to this: the choice belongs beside the model picker in the
 * chat UI, on by default, and it is what decides which of two advertised ids a spawn sends.
 *
 * Driven through `DraftPanel` rather than the control in isolation, because every claim worth making
 * is about *the id the spawn carries* - a test of the switch's own checked state would assert a prop.
 */

/**
 * The strings a live `claude 2.1.218` advertises, measured on 2026-08-25, with the daemon's floor
 * merged under them because that harvest did not succeed.
 *
 * Used verbatim rather than invented, and `haiku` is why: the CLI offered `[1m]` for opus and sonnet
 * and **not** for haiku. A fixture of made-up ids would let a switch that appends the suffix to
 * anything photograph perfectly well.
 */
const STUDIO: MachineInfo = {
  machineId: "m-1", name: "Studio", online: true,
  capabilities: ["claude", "codex"], lastSeenAt: "2026-06-15T09:00:00.000Z",
  models: [
    { vendor: "claude", id: "default", label: "Default", source: "vendor" },
    { vendor: "claude", id: "opus[1m]", label: "Opus (1M context)", source: "vendor" },
    { vendor: "claude", id: "sonnet", label: "Sonnet", source: "vendor" },
    { vendor: "claude", id: "sonnet[1m]", label: "Sonnet (1M context)", source: "vendor" },
    { vendor: "claude", id: "haiku", label: "Haiku", source: "vendor" },
    { vendor: "claude", id: "claude-opus-5[1m]", label: "Opus 5 (1M context)", source: "custom" },
    { vendor: "codex", id: "gpt-5.6-sol", label: "GPT-5.6 Sol", source: "vendor" },
  ],
};

const PROJECT: ProjectInfo = {
  projectId: "p-1", machineId: "m-1", name: "cadre", path: "C:/work/cadre",
  vcs: {
    kind: "git", refKind: "branch",
    capabilities: {
      isolation: "worktree", branches: true, aheadBehind: true,
      merge: true, fileStatus: true, stage: true, needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

function setup() {
  const store = createSessionStore();
  store.getState().setMachines([STUDIO]);
  store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
  const controller = {
    spawnTo: vi.fn(),
    addDaemonProject: vi.fn(async () => ({ projectId: "p-1", path: PROJECT.path })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-1" })),
    // See `DraftPanel.test.tsx`'s stub: the menu asks the endpoint, and nothing is the honest answer
    // for a machine with no CADRE profile.
    readMachineProviders: vi.fn(async () => undefined),
    listCommands: vi.fn(async () => []),
    // Prompt enhancement's read (#1001): switched off, the answer a machine that never opened the
    // page gives, so the composer's Enhance action stays out of these cases.
    readPromptEnhancement: vi.fn(async () => ({ settings: { enabled: false }, version: "v0", ready: false, blocked: "disabled" as const })),
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <DraftPanel machineId="m-1" />
    </AppProvider>,
  );
  return { store, controller };
}

async function choose(user: ReturnType<typeof userEvent.setup>, control: RegExp, option: string | RegExp) {
  await user.click(screen.getByLabelText(control));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** The model a spawn actually carried, or `undefined` when the key was dropped. */
function spawnedModel(controller: Controller): string | undefined {
  const calls = (controller.spawnTo as unknown as ReturnType<typeof vi.fn>).mock.calls;
  return (calls[0]?.[2] as Record<string, string> | undefined)?.model;
}

const toggle = () => screen.getByLabelText("1M context") as HTMLButtonElement;

async function sendWith(user: ReturnType<typeof userEvent.setup>, model: string | RegExp) {
  await choose(user, /provider/i, "claude");
  await choose(user, /model/i, model);
  await user.type(screen.getByLabelText("message"), "port the shell subsystem");
  await user.click(screen.getByLabelText("start chat"));
}

beforeEach(() => localStorage.clear());

describe("the 1M-context switch on a new chat", () => {
  /**
   * The product decision, end to end: 1M is on unless somebody says otherwise, and what "on" means is
   * the sibling id **the vendor advertised** - `sonnet[1m]`, not a string this client assembled from a
   * base id and a hope.
   */
  it("spawns at 1M by default, sending the id the vendor advertised", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await sendWith(user, "Sonnet");

    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(spawnedModel(controller)).toBe("sonnet[1m]");
  });

  /** ...and off is the plain string, which is the other id the machine advertised for that model. */
  it("sends the plain id once the switch is turned off", async () => {
    const user = userEvent.setup();
    const { controller, store } = setup();

    await choose(user, /provider/i, "claude");
    await choose(user, /model/i, "Sonnet");
    await user.click(toggle());
    await user.type(screen.getByLabelText("message"), "port the shell subsystem");
    await user.click(screen.getByLabelText("start chat"));

    expect(spawnedModel(controller)).toBe("sonnet");
    // And the choice outlives the draft: it is a `~/.cadre/gui` setting, not per-chat state.
    expect(store.getState().longContext).toBe(false);
  });

  /**
   * The gate, and the reason it is evidence rather than a guess. Haiku 4.5 is a 200K model and the
   * CLI offers no `haiku[1m]`; sending one would invent an id nobody has ever served. "On by default"
   * must not mean "on for a model that cannot take it", so the switch is *unavailable* here rather
   * than merely off - and it says which model it is talking about instead of being greyed in silence.
   */
  it("refuses 1M for a model the vendor offers no 1M sibling for", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await sendWith(user, "Haiku");

    expect(toggle().disabled).toBe(true);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Haiku has no 1M-context option.")).toBeDefined();
    expect(spawnedModel(controller)).toBe("haiku");
  });

  /**
   * `default` is exempt from every rule about the suffix: it is CADRE's sentinel, the spawn drops the
   * `model` key entirely for it, and there is no model whose context window this could be about.
   */
  it("has nothing to offer for the default sentinel", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await sendWith(user, "Default");

    expect(toggle().disabled).toBe(true);
    expect(toggle().getAttribute("aria-checked")).toBe("false");
    expect(screen.getByText("Default lets the agent pick its own model, which sets its own context window."))
      .toBeDefined();
    expect(spawnedModel(controller)).toBeUndefined();
  });

  /**
   * A custom id that **is** the 1M variant, with no plain sibling advertised beside it -
   * `claude-opus-5[1m]` is exactly what the local CLI reports. There is no off state to offer, so the
   * switch is on and locked, and the id travels verbatim.
   */
  it("locks the switch on for an id that is already the 1M variant", async () => {
    const user = userEvent.setup();
    const { controller } = setup();

    await sendWith(user, "Opus 5 (1M context)");

    expect(toggle().disabled).toBe(true);
    expect(toggle().getAttribute("aria-checked")).toBe("true");
    expect(spawnedModel(controller)).toBe("claude-opus-5[1m]");
  });

  /**
   * Hidden rather than permanently dead for a vendor that has no 1M model at all. The repo's rule is
   * "a per-vendor difference is reported, not hidden" - but that is about a control the reader could
   * expect; codex has never served a `[1m]` id, so a switch there names a concept that does not exist
   * for it, and a dead control in a four-control row is worse than none.
   */
  it("draws no switch at all for a vendor with no 1M models", async () => {
    const user = userEvent.setup();
    setup();

    await choose(user, /provider/i, "codex");
    await choose(user, /model/i, "GPT-5.6 Sol");

    expect(screen.queryByLabelText("1M context")).toBeNull();
  });

  /**
   * The picker offers the *model*; the switch offers the context window. Listing `sonnet` and
   * `sonnet[1m]` as two models beside a switch would be the same decision twice over, and the two
   * would disagree the moment somebody set them against each other. `opus[1m]` stays because no plain
   * `opus` was advertised - folding it would delete a model rather than a spelling.
   */
  it("lists one row per model, not one per advertised string", async () => {
    const user = userEvent.setup();
    setup();

    await choose(user, /provider/i, "claude");
    await user.click(screen.getByLabelText(/model/i));

    // Each row is its label **and the id under it** (#454): the vendor's display name alone does not
    // say which Opus. `Default` carries none, because it is never sent and no endpoint lists it.
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual([
      "Default",
      "Opus (1M context)opus[1m]",
      "Sonnet" + "sonnet",
      "Haiku" + "haiku",
      "Opus 5 (1M context)claude-opus-5[1m]",
    ]);
  });
});
