import type { MachineProvider } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProvidersSection } from "./ProvidersSection.js";

/**
 * **"Ask the endpoint"** — discovery, from the button to the write it produces (#450).
 *
 * Its own file rather than another two hundred lines of `MachineSettingsModal.test.tsx`, for the
 * reason `CLAUDE.md` gives about spec size: CI shards by file, and that one is already the biggest
 * on this surface. It renders `ProvidersSection` directly, because none of what is pinned here
 * involves the rail or the modal.
 *
 * What these cases exist to stop, in the order the requirements state them:
 *
 * - a **network call on a render**. The page must be able to load, and every other control on it be
 *   usable, without anything having reached a third-party host;
 * - a **failed fetch that writes anyway** — the "do not half-populate" rule, which here means the
 *   second round trip must not happen at all;
 * - a **write that skips the version guard**, which is #419's compare-and-swap and the only thing
 *   standing between two editors and a lost credential;
 * - a **discovered list presented as validated**, which the page's own sentence has to deny.
 */

const PROFILE = { id: "p1", name: "Proxy", baseUrl: "https://gw.example/v1", hasToken: true, models: ["typed-by-hand"] };

const PROVIDERS: MachineProvider[] = [
  { vendor: "claude", mode: "profile", activeProfileId: "p1", profiles: [PROFILE] },
  { vendor: "codex", mode: "cli", profiles: [] },
  { vendor: "gemini", mode: "cli", profiles: [] },
];

function snapshot(over: Partial<MachineProvidersSnapshot> = {}): MachineProvidersSnapshot {
  return {
    providers: PROVIDERS,
    models: [],
    harvest: [{ vendor: "claude", outcome: "ok" }],
    modelVersions: [{ vendor: "claude", version: "v-models-1" }],
    providerVersions: [{ vendor: "claude", version: "v-auth-1" }],
    modelDefaults: [],
    ...over,
  };
}

/** What the endpoint this feature was measured against really answers, trimmed to four ids. */
const DISCOVERED = {
  vendor: "claude" as const,
  profileId: "p1",
  endpoint: "http://192.0.2.20:18789/v1/models",
  modelIds: ["claude-fable-5", "claude-opus-5", "gpt-5.6-sol", "gpt-image-2"],
  reported: 4,
};

function stubController(over: Partial<Controller> = {}): Controller {
  return {
    readMachineProviders: vi.fn(async () => snapshot()),
    writeMachineProviders: vi.fn(async () => snapshot()),
    discoverProviderModels: vi.fn(async () => DISCOVERED),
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

const ASK = "ask the Proxy endpoint which models it serves";

describe("ProvidersSection - asking an endpoint what it serves", () => {
  it("asks nothing until somebody presses the button", async () => {
    // **The hard requirement.** A page render must never be behind a request to a third-party
    // host, so this is asserted after the page has fully loaded and not merely on first paint.
    const controller = stubController();
    mount(controller);
    expect(await screen.findByLabelText(ASK)).toBeTruthy();
    // Everything else on the page is usable, which is the other half of "never blocks anything".
    expect(screen.getByLabelText("remove the Proxy profile from Claude")).toBeTruthy();
    expect(controller.discoverProviderModels).not.toHaveBeenCalled();
  });

  it("stores what the endpoint reported, through the same version-guarded write as any other edit", async () => {
    const controller = stubController();
    mount(controller);
    await userEvent.click(await screen.findByLabelText(ASK));

    await waitFor(() => expect(controller.writeMachineProviders).toHaveBeenCalled());
    expect(controller.discoverProviderModels).toHaveBeenCalledWith("m-1", "claude", "p1");
    const [machineId, vendor, config, expectedVersion] = vi.mocked(controller.writeMachineProviders).mock.calls[0]!;
    expect(machineId).toBe("m-1");
    expect(vendor).toBe("claude");
    // **#419's token, not a second mechanism.** Without it the daemon writes unconditionally and
    // the second of two people editing this machine drops the first one's profile -- and the
    // credential in it.
    expect(expectedVersion).toBe("v-auth-1");
    // Replaced, not merged: the field answers "what does this endpoint serve", and the endpoint has
    // just answered it. Keeping `typed-by-hand` would be a second unaccountable catalogue.
    expect(config.profiles[0]?.models).toEqual(DISCOVERED.modelIds);
    // The rest of the profile is untouched, and pointedly carries no token: the read shape has none,
    // so absence means "keep the stored one".
    expect(config.profiles[0]?.name).toBe("Proxy");
    expect(config.profiles[0]).not.toHaveProperty("token");
  });

  it("says what came back, naming the endpoint and the count", async () => {
    // The count is the whole reason to say anything: it is how a person sees that the floor was
    // wrong about their endpoint.
    mount(stubController());
    await userEvent.click(await screen.findByLabelText(ASK));
    expect(
      await screen.findByText("http://192.0.2.20:18789/v1/models reports 4 model ids."),
    ).toBeTruthy();
  });

  it("says how many were dropped when the endpoint named more than a profile can hold", async () => {
    // A list that looks complete and is not is worse than a short one that says so.
    const controller = stubController({
      discoverProviderModels: vi.fn(async () => ({ ...DISCOVERED, reported: 130 })),
    });
    mount(controller);
    await userEvent.click(await screen.findByLabelText(ASK));
    expect(
      await screen.findByText(
        "http://192.0.2.20:18789/v1/models reports 130 model ids, of which the first 4 fit on a profile.",
      ),
    ).toBeTruthy();
  });

  it("never claims the ids were stored, because the write that stores them can still be refused", async () => {
    /*
      The answer arrives on one round trip and the write that keeps it is a second, so a report
      saying "now stored" is a promise the sentence cannot keep. Here the write is refused --
      #419's conflict, the case the token exists for -- and the page must say so rather than
      show a green "stored" beside its own red "not saved". (Raised by an independent review.)
    */
    let refuse: (reason: Error) => void = () => {};
    const controller = stubController({
      writeMachineProviders: vi.fn(
        () => new Promise<MachineProvidersSnapshot>((_resolve, reject) => { refuse = reject; }),
      ),
    });
    mount(controller);
    await userEvent.click(await screen.findByLabelText(ASK));

    /*
      **Read while the write is still in flight**, which is the only window this property lives in:
      a refused write makes the page re-read, and the re-read unmounts the report entirely. A test
      that waited for the failure notice would find the report already gone and pass however the
      sentence was worded — which is exactly the false green this repository keeps being bitten by.
    */
    const report = await screen.findByText(/reports 4 model ids/);
    expect(report.textContent).not.toMatch(/stored/);

    refuse(new Error("this machine's provider configuration changed while you were editing it"));
    expect(await screen.findByText(/That change was not saved/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/stored on this profile/);
  });

  it("writes nothing when the endpoint declines, and says the profile is as it was", async () => {
    // "Do not half-populate", as the client half of it: the write is a *second* round trip, so a
    // failed fetch means it simply never happens. The daemon's own sentence is shown verbatim,
    // because "404" and "wrong token" are different afternoons.
    const controller = stubController({
      discoverProviderModels: vi.fn(async () => {
        throw new Error("https://gw.example/v1/models answered HTTP 404, so this endpoint does not offer a model list");
      }),
    });
    mount(controller);
    await userEvent.click(await screen.findByLabelText(ASK));
    expect(await screen.findByText(/Nothing was stored: .*HTTP 404/)).toBeTruthy();
    expect(controller.writeMachineProviders).not.toHaveBeenCalled();
    // And the list on screen is the one that was there before.
    expect(screen.getByText("models: typed-by-hand")).toBeTruthy();
  });

  it("refuses to ask a profile that names no endpoint, and says why", async () => {
    // A profile exists to name somebody else's endpoint. Falling back to the vendor's own API
    // would be a request to a host nobody configured here.
    const providers: MachineProvider[] = [
      { vendor: "claude", mode: "profile", activeProfileId: "p1", profiles: [{ ...PROFILE, baseUrl: undefined }] },
    ];
    const controller = stubController({ readMachineProviders: vi.fn(async () => snapshot({ providers })) });
    mount(controller);
    const button = (await screen.findByLabelText(ASK)) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // The reason is on screen and linked, not only in a title a disabled button cannot show.
    expect(document.getElementById(button.getAttribute("aria-describedby") ?? "")?.textContent).toBe(
      "Add a base URL to this profile first — there is no endpoint to ask.",
    );
    expect(controller.discoverProviderModels).not.toHaveBeenCalled();
  });

  it("never presents what came back as validated", async () => {
    // `set_model` answers success for an id no vendor serves and an aggregating proxy may route one
    // it never advertised, so the claim has to be denied in both directions -- and denied *before*
    // anyone presses the button, not only after.
    mount(stubController());
    const lead = await screen.findByText(/Ask the endpoint. makes Studio request/);
    expect(lead.textContent).toContain("using the token stored with it");
    expect(lead.textContent).toContain("it is not a promise that an id works");
    expect(lead.textContent).toContain("an id it omits may still work");
  });

  it("keeps the rest of the page usable while one endpoint is being asked", async () => {
    // Seconds against somebody else's gateway. Greying out the page for that would be
    // indistinguishable from the page having broken -- "background with the page usable" is what
    // this feature is allowed to be, and this is the fence on it.
    let release: (value: typeof DISCOVERED) => void = () => {};
    const controller = stubController({
      discoverProviderModels: vi.fn(
        () => new Promise<typeof DISCOVERED>((resolve) => { release = resolve; }),
      ),
    });
    mount(controller);
    await userEvent.click(await screen.findByLabelText(ASK));
    expect(await screen.findByText("Asking…")).toBeTruthy();
    expect((screen.getByLabelText("remove the Proxy profile from Claude") as HTMLButtonElement).disabled).toBe(false);
    const modes = screen.getByLabelText("how Claude sessions authenticate");
    expect((modes.querySelector("input[value='cli']") as HTMLInputElement).disabled).toBe(false);
    release(DISCOVERED);
    await waitFor(() => expect(screen.queryByText("Asking…")).toBeNull());
  });

  it("offers no way to ask from a machine this user may only read", async () => {
    // The daemon refuses it from anyone but the owner, because the request spends that machine's
    // credential. The page must not offer a control whose only outcome is that refusal.
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-27T00:00:00.000Z" },
    ]);
    store.getState().setMachineAccess([{ machineId: "m-1", permission: "read" }]);
    const controller = stubController();
    render(
      <AppProvider value={{ store, controller }}>
        <ProvidersSection machineId="m-1" machineName="Studio" vendor="claude" />
      </AppProvider>,
    );
    const button = (await screen.findByLabelText(ASK)) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    await userEvent.click(button, { pointerEventsCheck: 0 });
    expect(controller.discoverProviderModels).not.toHaveBeenCalled();
  });
});

describe("ProvidersSection - the probe line", () => {
  // The probe's result interpolates a raw error -- a path, an endpoint, a token -- into a flex row.
  // A flex item's min-content is what overflows, so the line takes `min-w-0` and breaks anywhere.
  it("lets a long unbroken probe result wrap inside the settings column", async () => {
    mount(stubController());
    const row = await screen.findByTestId("provider-probe-claude");
    const line = row.querySelector('[role="status"]')!;
    expect(line.className).toContain("min-w-0");
    expect(line.className).toContain("[overflow-wrap:anywhere]");
  });
});
