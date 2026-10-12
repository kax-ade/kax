import type { MachineProvider } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProvidersSection } from "./ProvidersSection.js";

/**
 * **Re-reading a vendor's model list**, from the button and from the page opening onto a stale one.
 *
 * The gap this closes is a consequence of the harvest being *correct*, which is why nothing looked
 * broken. A model list comes from a session's own handshake and is memoised on the vendor
 * executable's size and mtime, so a `claude` that updates itself in place **correctly drops its own
 * entry** — the old build's list may name models the new one retired. What refills it is the next
 * session, and until one runs the machine advertises only the built-in floor. Opening this page
 * after an upgrade is exactly when a reader looks and exactly when nothing has run.
 *
 * Its own file rather than more of `providerDiscovery.test.tsx`, for the reason `CLAUDE.md` gives
 * about spec size, and because the two are easy to confuse and must not be: discovery asks a
 * *third-party endpoint* over HTTP which ids it serves, and this asks the machine to re-read what
 * the **CLI itself** reports. Different source, different cost, different command.
 */

const PROVIDERS: MachineProvider[] = [
  { vendor: "claude", mode: "cli", profiles: [] },
  { vendor: "codex", mode: "cli", profiles: [] },
  { vendor: "gemini", mode: "cli", profiles: [] },
];

function snapshot(over: Partial<MachineProvidersSnapshot> = {}): MachineProvidersSnapshot {
  return {
    providers: PROVIDERS,
    models: [],
    // `ok` for every vendor by default, so a case that wants the automatic harvest has to say so.
    harvest: [
      { vendor: "claude", outcome: "ok" },
      { vendor: "codex", outcome: "ok" },
      { vendor: "gemini", outcome: "ok" },
    ],
    modelVersions: [{ vendor: "claude", version: "v-1" }],
    providerVersions: [{ vendor: "claude", version: "v-auth-1" }],
    modelDefaults: [],
    ...over,
  };
}

function stubController(over: Partial<Controller> = {}): Controller {
  return {
    readMachineProviders: vi.fn(async () => snapshot()),
    writeMachineProviders: vi.fn(async () => snapshot()),
    writeMachineProviderExecutable: vi.fn(async () => snapshot()),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    ...over,
  } as unknown as Controller;
}

function mount(controller: Controller) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-27T00:00:00.000Z" },
  ]);
  render(
    <AppProvider value={{ store, controller }}>
      <ProvidersSection machineId="m-1" machineName="Studio" vendor="claude" />
    </AppProvider>,
  );
}

describe("ProvidersSection - re-reading a vendor's model list", () => {
  it("starts no vendor process until somebody presses Refresh", async () => {
    // The same hard rule discovery has, for a stronger reason: this one starts a process on the
    // reader's own machine. A page render must never do that.
    const controller = stubController();
    mount(controller);
    expect(await screen.findByRole("button", { name: "Refresh" })).toBeTruthy();
    expect(controller.refreshMachineModels).not.toHaveBeenCalled();
  });

  it("harvests the vendor whose list is on screen, and re-reads after", async () => {
    const controller = stubController();
    mount(controller);
    const button = await screen.findByRole("button", { name: "Refresh" });
    const readsBefore = (controller.readMachineProviders as ReturnType<typeof vi.fn>).mock.calls.length;

    await userEvent.click(button);

    // Named, never broadcast: this page is showing claude's list, so it is claude's list that is
    // re-read. A refresh with no vendor would harvest codex and gemini too, which is two more
    // vendor processes for an answer nobody is looking at.
    expect(controller.refreshMachineModels).toHaveBeenCalledWith("m-1", "claude");
    // And the page re-reads, because the harvest changes what the *providers* snapshot says. Taking
    // the models from the refresh's answer and the rest from the older read is how the two come to
    // describe different instants.
    await waitFor(() => {
      expect((controller.readMachineProviders as ReturnType<typeof vi.fn>).mock.calls.length)
        .toBeGreaterThan(readsBefore);
    });
  });

  /**
   * The automatic case: the daemon has attempted **no** harvest for this vendor, which after an
   * upgrade is the ordinary state rather than an error.
   */
  it("harvests unasked when the daemon has never harvested this vendor", async () => {
    const controller = stubController({
      // No `claude` entry at all — `harvestNotice` reads that as `harvestNever`.
      readMachineProviders: vi.fn(async () => snapshot({ harvest: [{ vendor: "codex", outcome: "ok" }] })),
    });
    mount(controller);

    await waitFor(() => {
      expect(controller.refreshMachineModels).toHaveBeenCalledWith("m-1", "claude");
    });
  });

  /**
   * **Once**, and this is the case that makes the automatic harvest safe to have at all.
   *
   * A refresh that files no outcome — a machine with no `claude` installed — leaves the harvest
   * entry absent, which is the very condition that triggered it. Without a guard the page would
   * harvest, re-read, see "never" again and harvest for ever, starting a process each time.
   */
  it("does not harvest again when the refresh changed nothing", async () => {
    const never = snapshot({ harvest: [{ vendor: "codex", outcome: "ok" }] });
    const controller = stubController({
      // Every read answers "never harvested", exactly as a machine with no claude would.
      readMachineProviders: vi.fn(async () => never),
    });
    mount(controller);

    await waitFor(() => {
      expect(controller.refreshMachineModels).toHaveBeenCalledTimes(1);
    });
    // Long enough for a second pass to have happened if the guard were missing: the re-read the
    // first harvest triggers is what would arm it.
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(controller.refreshMachineModels).toHaveBeenCalledTimes(1);
  });

  /**
   * A harvest the daemon *did* attempt and could not complete is not repeated unasked.
   *
   * `timed-out`, `empty` and `vendor-error` all mean the machine tried and has something to say.
   * Harvesting again on sight would spend a vendor process to be told the same thing — so those get
   * the button, which is a person deciding it is worth another go.
   */
  it("leaves a failed harvest alone until somebody asks", async () => {
    const controller = stubController({
      readMachineProviders: vi.fn(async () =>
        snapshot({ harvest: [{ vendor: "claude", outcome: "timed-out" }] })),
    });
    mount(controller);
    expect(await screen.findByRole("button", { name: "Refresh" })).toBeTruthy();
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    expect(controller.refreshMachineModels).not.toHaveBeenCalled();
  });
});

/**
 * **The page stays where it is through a Refresh.** The re-read after a harvest used to blank the
 * snapshot, so the whole page became "Loading…" and back — one line tall for a round trip, which
 * clamped the settings scroll to the top and lost the reader's place every time.
 */
describe("ProvidersSection - a Refresh keeps the page on screen", () => {
  it("never swaps the list for the loading line while it re-reads", async () => {
    let answer: (value: MachineProvidersSnapshot) => void = () => {};
    const models = [{ vendor: "claude" as const, id: "claude-opus-5-5", label: "Opus 5.5", source: "vendor" as const }];
    const readMachineProviders = vi
      .fn<[string], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot({ models }))
      .mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const controller = stubController({ readMachineProviders } as unknown as Partial<Controller>);
    mount(controller);
    await userEvent.click(await screen.findByRole("button", { name: "Refresh" }));

    await waitFor(() => expect(readMachineProviders).toHaveBeenCalledTimes(2));
    // The second read is out and unanswered: the list must still be there, and no loading line.
    expect(screen.getByText("Opus 5.5")).toBeTruthy();
    expect(screen.queryByText(/^Loading/)).toBeNull();
    // And the answer, when it lands, does replace what was kept.
    answer(snapshot({ models: [{ ...models[0]!, id: "claude-opus-6", label: "Opus 6" }] }));
    expect(await screen.findByText("Opus 6")).toBeTruthy();
    expect(screen.queryByText("Opus 5.5")).toBeNull();
  });
});

/** **Filtering by source**: a chip per tag present, all on by default, a row shown if any tag is on. */
describe("ProvidersSection - filtering models by source", () => {
  const models = [
    { vendor: "claude" as const, id: "claude-opus-5-5", label: "Opus 5.5", source: "vendor" as const },
    { vendor: "claude" as const, id: "claude-opus-5-5", label: "claude-opus-5-5", source: "custom" as const },
    { vendor: "claude" as const, id: "my-proxy-model", label: "My proxy", source: "custom" as const },
  ];

  it("shows every source by default and hides a row only when all its tags are off", async () => {
    const controller = stubController({ readMachineProviders: vi.fn(async () => snapshot({ models })) });
    mount(controller);
    const filter = await screen.findByRole("group", { name: "show models from these sources" });
    const cli = screen.getByRole("button", { name: "CLI", pressed: true });
    const user = screen.getByRole("button", { name: "User", pressed: true });
    // Only the tags some row carries: nothing here came from an endpoint or the built-in table.
    expect(filter.textContent).not.toMatch(/Upstream|Built-in/);
    expect(screen.getByText("Opus 5.5")).toBeTruthy();
    expect(screen.getByText("My proxy")).toBeTruthy();

    await userEvent.click(user);
    expect(screen.getByRole("button", { name: "User", pressed: false })).toBeTruthy();
    // `claude-opus-5-5` is the CLI's as well as the user's, so it stays; the proxy is only the user's.
    expect(screen.getByText("Opus 5.5")).toBeTruthy();
    expect(screen.queryByText("My proxy")).toBeNull();

    await userEvent.click(cli);
    expect(screen.getByText("No model comes from the sources selected above.")).toBeTruthy();
  });
});

describe("ProvidersSection - the default picker names a model as the list does", () => {
  it("shows a custom id by the name somebody gave it", async () => {
    const models = [{ vendor: "claude" as const, id: "my-proxy-model", label: "My proxy", source: "custom" as const }];
    const controller = stubController({
      readMachineProviders: vi.fn(async () =>
        snapshot({ models, modelDefaults: [{ vendor: "claude", modelId: "my-proxy-model" }] })),
    });
    mount(controller);
    const picker = await screen.findByRole("combobox", { name: "the model Claude starts with on this machine" });
    expect(picker.textContent).toBe("My proxy — my-proxy-model");
  });
});
