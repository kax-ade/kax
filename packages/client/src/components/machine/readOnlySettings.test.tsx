import type { MachineModel, MachineProvider, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";
import type { MachineSettingsSection } from "../workspacePages/route.js";

/**
 * **Machine settings are read-only unless the relay says you may write here.**
 *
 * A member the role grid put at `read` could still press Remove, Add and Browse: the relay refused
 * the write afterwards, so the page offered a change it could not make and reported it as a failure
 * rather than as a permission. What is pinned here is that the controls are *genuinely disabled* --
 * not that a later save fails -- and that the two ways of not knowing (a local machine, an access
 * fetch that has not landed) leave the page working exactly as it did.
 *
 * The verdict is `GET /machines/access`'s and nothing else's. `relay/permissions.ts` says why: "a
 * second implementation in the browser would disagree the moment either moved", and a settings page
 * that locked itself on a rule it invented would be that disagreement with the lock on it.
 *
 * Its own file rather than more cases in `MachineSettingsModal.test.tsx`: CI shards by file and that
 * one is already 569 lines. Nothing here shares mutable state.
 */

const MODELS: MachineModel[] = [
  { vendor: "claude", id: "claude-opus-4", label: "Opus 4", source: "vendor" },
  { vendor: "claude", id: "claude-next-preview", label: "claude-next-preview", source: "custom" },
];

/** One vendor already configured with a profile, so the auth half has controls to lock too. */
const PROVIDERS: MachineProvider[] = [
  {
    vendor: "claude",
    mode: "cli",
    profiles: [{ id: "p1", name: "Proxy", baseUrl: "https://x/v1", hasToken: true, models: [] }],
    reference: { path: "/home/u/.claude.json", entries: [{ key: "account.email", value: "a@example.com" }] },
  },
];

const SNAPSHOT: MachineProvidersSnapshot = {
  providers: PROVIDERS,
  models: MODELS,
  harvest: [{ vendor: "claude", outcome: "ok" }],
  modelVersions: [{ vendor: "claude", version: "v-claude-1" }],
  providerVersions: [{ vendor: "claude", version: "v-claude-auth-1" }],
  modelDefaults: [],
};

function project(): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "C:/work/cadre",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: {
        isolation: "worktree", branches: true, aheadBehind: true,
        merge: true, fileStatus: true, stage: true, needsConnection: false,
      },
    },
    defaultRef: "main",
    health: "ok",
  } as ProjectInfo;
}

function session(): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "m-1",
    vendor: "claude",
    cwd: "D:/scratch/api",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive",
  } as SessionSummary;
}

function stubController(): Controller {
  return {
    removeProject: vi.fn(),
    addDaemonProject: vi.fn(async (_m: string, path: string) => ({ projectId: "p-new", path })),
    // The Node.js page asks this; it is not what these cases are about.
    readMachineNode: vi.fn(async () => ({ resolution: { node: null, configured: null, system: null, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 }, version: "v0", installing: false })),
    // General's default-name field asks this on mount; a reader without manage sees it disabled.
    readMachineName: vi.fn(async () => ({ name: null, hostname: "studio-host", version: "v1" })),
    readMachineModels: vi.fn(async () => ({ models: MODELS, modelVersions: [], modelDefaults: [] })),
    writeMachineModels: vi.fn(async () => ({ models: MODELS, modelVersions: [], modelDefaults: [] })),
    readMachineProviders: vi.fn(async () => SNAPSHOT),
    writeMachineProviders: vi.fn(async () => SNAPSHOT),
    discoverProviderModels: vi.fn(async () => ({
      vendor: "claude" as const,
      profileId: "p1",
      endpoint: "https://gw.example/v1/models",
      modelIds: [],
      reported: 0,
    })),
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({ machineId: "m-1", path, parent: null, entries: [] })),
  } as unknown as Controller;
}

function mount(section: MachineSettingsSection, permission?: "none" | "read" | "write") {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
  store.getState().applyEvent({ type: "session.list.result", sessions: [session()] });
  if (permission !== undefined) store.getState().setMachineAccess([{ machineId: "m-1", permission }]);
  const controller = stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section, nonce: 1, ...(section === "providers" ? { vendor: "claude" as const } : {}) }}
      />
    </AppProvider>,
  );
  return controller;
}

const disabled = (label: string) => (screen.getByLabelText(label) as HTMLButtonElement).disabled;
const button = (text: string) => screen.getByText(text).closest("button") as HTMLButtonElement;

/**
 * The detected list is a dialog now (design 2026-09-02), so its Add is reached through the button
 * that opens it. At `read` that button is itself disabled, which is the assertion; the rows behind
 * it can only be checked in the states where it opens.
 */
async function openDetected() {
  await userEvent.click(button("Select from detected…"));
  await screen.findByText("Detected folders on Studio");
}

describe("machine settings, read-only", () => {
  it.each(["read", "none"] as const)("disables every folder control at %s", async (permission) => {
    mount("general", permission);
    expect(disabled("stop tracking C:/work/cadre")).toBe(true);
    expect(button("Browse…").disabled).toBe(true);
    expect(button("Select from detected…").disabled).toBe(true);
  });

  /*
    And says which of the two it is. Telling somebody with *no* access that their access is
    "read-only" is a smaller lie than the one this PR started from and the same kind: it contradicts
    the badge on the machine's own row, and it describes a permission the relay did not grant.
    (Raised by an independent review.)
  */
  it.each([
    ["read", "Your access to this machine is read-only, so its settings cannot be changed here."],
    ["none", "You have no access to this machine, so nothing here can be changed."],
  ] as const)("names %s rather than calling both read-only", (permission, sentence) => {
    mount("general", permission);
    expect(screen.getByText(sentence)).toBeTruthy();
  });

  /*
    The point of disabling rather than letting the save fail: a disabled control sends nothing. A
    click on it is not a request the relay has to refuse, and it is not an error line the reader has
    to interpret.
  */
  it("sends nothing when a read-only control is clicked", async () => {
    const controller = mount("general", "read");
    await userEvent.click(screen.getByLabelText("stop tracking C:/work/cadre"));
    await userEvent.click(button("Select from detected…"));
    expect(screen.queryByText("Detected folders on Studio")).toBeNull();
    expect(controller.removeProject).not.toHaveBeenCalled();
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
  });

  it("leaves the folder controls alone at write", async () => {
    mount("general", "write");
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    await openDetected();
    expect(disabled("register D:/scratch/api")).toBe(false);
    expect(screen.queryByText("Your access to this machine is read-only, so its settings cannot be changed here.")).toBeNull();
  });

  /*
    And at *no answer at all*, which is not the same thing as a refusal: the map is empty until the
    first `GET /machines/access` lands, and it stays empty forever on a local daemon, where there is
    no relay to ask and one user to ask about. Locking the page on silence would make machine
    settings unusable for every local-only user, which is most of them.
  */
  it("stays editable while the access answer is unknown", async () => {
    mount("general");
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    await openDetected();
    expect(disabled("register D:/scratch/api")).toBe(false);
  });

  it("disables the model editor at read, and leaves the list readable", async () => {
    mount("providers", "read");
    await screen.findByLabelText("remove claude-next-preview from Claude");
    expect(disabled("remove claude-next-preview from Claude")).toBe(true);
    expect(disabled("add the Claude model id")).toBe(true);
    expect((screen.getByLabelText("add a Claude model id") as HTMLInputElement).disabled).toBe(true);
    // Still a list, still legible: read access is read access, and hiding what is there would be a
    // second, larger refusal than the one the relay made.
    expect(screen.getByText("Opus 4")).toBeTruthy();
  });

  /**
   * The auth half, which is the new surface and the one where a missed `disabled` would be worst: a
   * clickable radio on a machine somebody may only read is an offer to change **credentials**.
   */
  it("disables every auth control at read, and still shows what the vendor has", async () => {
    mount("providers", "read");
    const modes = await screen.findByLabelText("how Claude sessions authenticate");
    for (const radio of modes.querySelectorAll("input[type=radio]")) {
      expect((radio as HTMLInputElement).disabled).toBe(true);
    }
    expect((screen.getByLabelText("use the Proxy profile for Claude") as HTMLInputElement).disabled).toBe(true);
    expect(disabled("remove the Proxy profile from Claude")).toBe(true);
    expect(disabled("add a Claude profile")).toBe(true);
    // Including the disclosure that would reveal the form, so the page does not offer to open a
    // credential editor it would then refuse to save.
    expect(disabled("show the form for adding a Claude profile")).toBe(true);
    for (const field of ["Name", "Base URL", "API key / setup token", "Model ids"]) {
      expect((screen.getByLabelText(field) as HTMLInputElement).disabled).toBe(true);
    }
    // And the read-only half is still there: this is the account the machine is actually using.
    expect(screen.getByText("a@example.com")).toBeTruthy();
  });

  it("leaves the model editor alone at write", async () => {
    mount("providers", "write");
    await screen.findByLabelText("remove claude-next-preview from Claude");
    expect(disabled("remove claude-next-preview from Claude")).toBe(false);
    expect((screen.getByLabelText("add a Claude model id") as HTMLInputElement).disabled).toBe(false);
    expect(disabled("remove the Proxy profile from Claude")).toBe(false);
  });

  /**
   * **The machine default is a machine setting, so it obeys the same verdict as every other one.**
   *
   * Its own case rather than a line in the two above, because the two answers are what this file is
   * about: `read` locks it, `write` does not, and neither is recomputed here — `useMachineWritable`
   * is the seam and this asserts what it produced.
   */
  it("follows the relay's verdict on the default model", async () => {
    mount("providers", "read");
    const locked = await screen.findByLabelText("the model Claude starts with on this machine");
    expect((locked as HTMLSelectElement).disabled).toBe(true);
    cleanup();

    mount("providers", "write");
    const open = await screen.findByLabelText("the model Claude starts with on this machine");
    expect((open as HTMLSelectElement).disabled).toBe(false);
  });

  it("does not send a model write from a read-only page", async () => {
    const controller = mount("providers", "none");
    await screen.findByLabelText("remove claude-next-preview from Claude");
    await userEvent.click(screen.getByLabelText("remove claude-next-preview from Claude"));
    await waitFor(() => expect(controller.readMachineProviders).toHaveBeenCalled());
    expect(controller.writeMachineModels).not.toHaveBeenCalled();
  });

  it("does not send an auth write from a read-only page", async () => {
    const controller = mount("providers", "none");
    await screen.findByLabelText("use the Proxy profile for Claude");
    await userEvent.click(screen.getByLabelText("use the Proxy profile for Claude"));
    await userEvent.click(screen.getByLabelText("remove the Proxy profile from Claude"));
    await waitFor(() => expect(controller.readMachineProviders).toHaveBeenCalled());
    expect(controller.writeMachineProviders).not.toHaveBeenCalled();
  });
});
