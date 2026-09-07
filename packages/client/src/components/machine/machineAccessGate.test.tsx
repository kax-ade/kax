import type { MachineModel, MachineProvider, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { MachineSettingsPage } from "../workspacePages/MachineSettingsPage.js";

/**
 * **Three answers, not two: writable, refused, and "we do not know".**
 *
 * `readOnlySettings.test.tsx` pins the middle one. This file pins the third, which is the state the
 * bug report actually hit: on somebody else's machine, `GET /machines/access` never landed, the map
 * stayed empty, and an empty map meant *editable* -- so the page offered a Remove that the daemon
 * then refused. A failed fetch and a fetch still in flight were the same silence, and both failed
 * open.
 *
 * What is pinned here:
 *
 * - a **local** machine is never gated on a relay answer, however the relay is doing (#404's own
 *   reason for failing open, kept intact);
 * - a relay answer still **in flight** leaves the page editable, so an owner is never told they
 *   lack access while the first fetch is running;
 * - a relay fetch that **failed** locks the page, says so, and offers a retry -- optimism during a
 *   load is reasonable, permanent optimism after a failure is not.
 *
 * Still nothing here derives a permission. The relay's resolved `effective` is the only verdict;
 * this is about which of the three states the client is in, which is a fact about the *fetch*.
 */

const RELAY_URL = "http://relay.test";
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

const MODELS: MachineModel[] = [{ vendor: "claude", id: "claude-opus-4", label: "Opus 4", source: "vendor" }];
const PROVIDERS: MachineProvider[] = [{ vendor: "claude", mode: "cli", profiles: [], reference: undefined }];
const SNAPSHOT: MachineProvidersSnapshot = {
  providers: PROVIDERS,
  models: MODELS,
  harvest: [{ vendor: "claude", outcome: "ok" }],
  modelVersions: [{ vendor: "claude", version: "v-1" }],
  providerVersions: [{ vendor: "claude", version: "v-a-1" }],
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

function stubController(): Controller {
  return {
    removeProject: vi.fn(),
    addDaemonProject: vi.fn(async (_m: string, path: string) => ({ projectId: "p-new", path })),
    // The Node.js page asks this; it is not what these cases are about.
    readMachineNode: vi.fn(async () => ({ resolution: { node: null, configured: null, system: null, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 }, version: "v0", installing: false })),
    // General's default-name field asks this on mount; not what these cases are about either.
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
    refreshMachineAccess: vi.fn(async () => {}),
    browseRoots: vi.fn(async () => ({ home: "/home/u", roots: [{ name: "/", path: "/" }], separator: "/" })),
    browseDir: vi.fn(async (_m: string, path: string) => ({ machineId: "m-1", path, parent: null, entries: [] })),
  } as unknown as Controller;
}

/** `where: "local"` is the machine the user is sitting at; `"relay"` is somebody else's. */
function mount(where: "local" | "relay", seed?: (store: ReturnType<typeof createSessionStore>) => void) {
  const store = createSessionStore();
  if (where === "relay") {
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  }
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
  // One unclaimed folder, so "Select from detected…" has something to open onto and its disabled
  // state below is the access gate's doing rather than an empty list's.
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [{
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "D:/scratch/api", name: "", status: "running",
      startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive",
    } as SessionSummary],
  });
  seed?.(store);
  const controller = stubController();
  render(
    <AppProvider value={{ store, controller }}>
      <MachineSettingsPage
        route={{ page: "machine", machineId: "m-1", machineName: "Studio", section: "general", nonce: 1 }}
      />
    </AppProvider>,
  );
  return controller;
}

const disabled = (label: string) => (screen.getByLabelText(label) as HTMLButtonElement).disabled;

const UNKNOWN = "CADRE does not know what you may do on this machine, so its settings are read-only until it does.";
const CHECKING = "Checking what you may do on this machine…";

describe("machine settings, when the relay has not answered", () => {
  /*
    The report, reproduced. Another user's machine, reached over a relay whose `GET /machines/access`
    failed: before this fix every control was live and the write was refused after the click.
  */
  it("locks the page when the access fetch failed", () => {
    mount("relay", (store) => { store.getState().setMachineAccessFailed(SERVER_ID); });
    expect(disabled("stop tracking C:/work/cadre")).toBe(true);
    expect((screen.getByText("Browse…").closest("button") as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText("Select from detected…").closest("button") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
  });

  /* Not a dead end: the fetch has no retry of its own, so the page has to offer one. */
  it("offers a retry, and asks the relay again when it is pressed", async () => {
    const controller = mount("relay", (store) => { store.getState().setMachineAccessFailed(SERVER_ID); });
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(controller.refreshMachineAccess).toHaveBeenCalled();
  });

  /*
    And pressing it does **not** reopen the page for the length of the retry.

    `pending` is the optimistic status, and optimism is only ever justified by ignorance: after a
    failure the client is not ignorant, it has been told the fetch does not work. Letting a retry
    re-enter `pending` would unlock every control until the reply landed -- and the org-tree retry
    calls the same refresh on a timer, so it would be a lock flickering open on its own rather than
    a moment the user chose. (Raised by an independent review.)
  */
  it("stays locked while the retry it offered is in flight", () => {
    mount("relay", (store) => {
      store.getState().setMachineAccessFailed(SERVER_ID);
      // What `refreshMachineAccess` does at the top of the retry it was just asked for.
      store.getState().setMachineAccessPending(SERVER_ID);
    });
    expect(disabled("stop tracking C:/work/cadre")).toBe(true);
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  /*
    And a *pending* fetch is not a failed one. #404 rejected failing closed partly because it would
    lock an owner whose access fetch had not run yet, and that reason is still sound: optimism for
    the length of one request is reasonable, and it is the only thing on screen that says so.
  */
  it("stays editable while the first fetch is still in flight, and says it is checking", () => {
    mount("relay", (store) => { store.getState().setMachineAccessPending(SERVER_ID); });
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    expect(screen.getByText(CHECKING)).toBeTruthy();
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  /*
    The other half of #404's reasoning, and the one that must not regress: a machine you are sitting
    at is not a machine you need a relay's permission to configure. There is no relay in a local
    context, so there is nothing to have failed and nothing to say about it.
  */
  it("leaves the local machine alone, with no relay and nothing to say", () => {
    mount("local");
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  /*
    And stays alone even with a failure written against it. Nothing in the product can put a local
    context into `failed` -- `refreshMachineAccess` always addresses a relay -- but this is the
    guarantee stated as a guarantee rather than as a side effect of that: a machine you are sitting
    at does not need a relay's permission, so no relay outcome may lock it. Without the local branch
    the page would go read-only here, which is #404's first objection to failing closed.
  */
  it("leaves the local machine alone even when a relay answer failed", () => {
    mount("local", (store) => { store.getState().setMachineAccessFailed(); });
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    expect((screen.getByText("Browse…").closest("button") as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByText("Select from detected…").closest("button") as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(UNKNOWN)).toBeNull();
  });

  /* A relay that answered `write` is the ordinary case and keeps working. */
  it("leaves a machine the relay says is writable alone", () => {
    mount("relay", (store) => { store.getState().setMachineAccess([{ machineId: "m-1", permission: "write" }], SERVER_ID); });
    expect(disabled("stop tracking C:/work/cadre")).toBe(false);
    expect(screen.queryByText(UNKNOWN)).toBeNull();
    expect(screen.queryByText(CHECKING)).toBeNull();
  });

  /*
    An answer that landed and did not mention this machine is not permission either. The relay lists
    exactly the machines it will answer for (`ListMachinesForUser`, byte for byte `GET /machines`),
    so a row missing from a *successful* answer is a machine the relay declined to speak about --
    which is unknown, not write. Guessing `none` here would be the browser deriving a permission,
    which `relay/permissions.ts` forbids; guessing `write` is the bug this file exists for.
  */
  it("locks a machine missing from an answer that did land", () => {
    mount("relay", (store) => { store.getState().setMachineAccess([{ machineId: "m-other", permission: "write" }], SERVER_ID); });
    expect(disabled("stop tracking C:/work/cadre")).toBe(true);
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
  });
});
