import type { MachineProvider, MachineProviderCliPlanMsg, ProviderExecutable } from "@cadre/protocol";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { ProvidersSection } from "./ProvidersSection.js";

/**
 * **Update Claude / Update Codex** runs the vendor's own update command on the machine, after a
 * confirmation that lists every process it will close. What this pins: pressing the button changes
 * nothing by itself; the dialog names the command and each process, CADRE's own and the rest; only
 * Confirm runs the update; and a vendor with no update command still gets its install page.
 */

const FOUND: ProviderExecutable = {
  path: "/usr/local/bin/claude",
  version: "2.1.251",
  raw: "2.1.251 (Claude Code)",
  method: "auto",
  envVar: "CADRE_CLAUDE_PATH",
  state: "ok",
  configVersion: "exec-1",
};

const PLAN: MachineProviderCliPlanMsg = {
  type: "machine.providerCli.planned",
  machineId: "m-1",
  requestId: "r-1",
  vendor: "claude",
  command: ["/usr/local/bin/claude", "update"],
  processes: [
    { pid: 2008, executable: "/Users/u/.local/share/claude/versions/2.1.251", cwd: "/Users/u/src/atlas" },
    { pid: 4101, executable: "/usr/local/bin/claude" },
  ],
  sessions: 2,
  sessionIds: ["s-1", "s-2"],
};

function snapshot(vendor: "claude" | "gemini"): MachineProvidersSnapshot {
  const providers: MachineProvider[] = (["claude", "codex", "gemini"] as const).map((v) => ({
    vendor: v,
    mode: "cli",
    profiles: [],
    ...(v === vendor ? { executable: { ...FOUND, path: `/usr/local/bin/${v}` } } : {}),
  }));
  return {
    providers,
    models: [],
    harvest: providers.map((p) => ({ vendor: p.vendor, outcome: "ok" as const })),
    modelVersions: [],
    providerVersions: [],
    modelDefaults: [],
  };
}

function mount(vendor: "claude" | "gemini", over: Partial<Controller> = {}) {
  const controller = {
    readMachineProviders: vi.fn(async () => snapshot(vendor)),
    writeMachineProviders: vi.fn(async () => snapshot(vendor)),
    writeMachineProviderExecutable: vi.fn(async () => snapshot(vendor)),
    refreshMachineModels: vi.fn(async () => ({ models: [], modelVersions: [], modelDefaults: [] })),
    planProviderCliUpdate: vi.fn(async () => PLAN),
    updateProviderCli: vi.fn(async (_machineId: string, _plan: MachineProviderCliPlanMsg, onOutput?: (text: string) => void) => {
      onOutput?.("Checking for updates...\n");
      onOutput?.("Successfully updated from 2.1.251 to version 2.1.290\n");
      return {
      type: "machine.providerCli.updated" as const,
      machineId: "m-1",
      requestId: "r-2",
      vendor: "claude" as const,
      sessions: 2,
      ended: 2,
      survivors: [],
      unconfirmed: [],
      output: "Checking for updates...\nSuccessfully updated from 2.1.251 to version 2.1.290\n",
      };
    }),
    ...over,
  } as unknown as Controller;
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-27T00:00:00.000Z" },
  ]);
  // One of the plan's two chats is on this client's roster and one is not, so the dialog shows
  // both ways a chat is named: its title, and its id when there is no row to read one from.
  store.setState({
    sessions: new Map([["s-1", {
      sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "/Users/u/src/atlas",
      name: "Fix the login bug", status: "running", startedAt: "2026-08-27T00:00:00.000Z",
      lastSeq: -1, state: "alive" as const,
    }]]),
  });
  render(
    <AppProvider value={{ store, controller }}>
      <ProvidersSection machineId="m-1" machineName="Studio" vendor={vendor} />
    </AppProvider>,
  );
  return controller;
}

describe("updating a provider's CLI", () => {
  it("lists every process it will close and updates only once confirmed", async () => {
    const user = userEvent.setup();
    const controller = mount("claude");
    await user.click(await screen.findByRole("button", { name: "Update Claude" }));

    const dialog = await screen.findByRole("dialog");
    expect(controller.planProviderCliUpdate).toHaveBeenCalledWith("m-1", "claude");
    expect(controller.updateProviderCli).not.toHaveBeenCalled();
    expect(within(dialog).getByText("/usr/local/bin/claude update")).toBeTruthy();
    expect(within(dialog).getByText(/2 CADRE chats using Claude will be stopped/)).toBeTruthy();
    // Which chats, by name, and that the next message carries each one on (#1371).
    expect(within(dialog).getByText(/your next message in each resumes it on the new version/)).toBeTruthy();
    const chats = within(within(dialog).getByRole("list", { name: "CADRE chats using Claude that will be stopped" }))
      .getAllByRole("listitem")
      .map((li) => li.textContent);
    expect(chats).toEqual(["Fix the login bug", "s-2"]);
    // One row per process: the program and its release, the folder it works in, and its PID. The
    // program's own path is only the tooltip -- the working folder is what tells two chats apart.
    const rows = within(within(dialog).getByRole("list", { name: /processes will be closed/ })).getAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(rows[0]!.textContent).toBe("claudev2.1.251/Users/u/src/atlasPID 2008");
    expect(rows[0]!.getAttribute("title")).toBeNull();
    expect(rows[0]!.querySelector("[data-tooltip-label]")?.getAttribute("data-tooltip-label")).toBe("/Users/u/src/atlas\n/Users/u/.local/share/claude/versions/2.1.251");
    // A process whose folder the daemon could not read says so rather than leaving a gap.
    expect(rows[1]!.textContent).toBe("claudefolder unknownPID 4101");

    await user.click(within(dialog).getByRole("button", { name: "Close and update" }));
    // The confirmed plan travels back: the daemon closes only what was shown.
    await waitFor(() => expect(controller.updateProviderCli).toHaveBeenCalledWith("m-1", PLAN, expect.any(Function)));
    // The dialog stays open with the command's own output, streamed, then the outcome under it.
    const log = await screen.findByRole("log", { name: "Update output" });
    expect((log as HTMLTextAreaElement).readOnly).toBe(true);
    await waitFor(() => expect((log as HTMLTextAreaElement).value).toBe("Checking for updates...\nSuccessfully updated from 2.1.251 to version 2.1.290\n"));
    expect(await screen.findByText(/Claude updated\. Closed 2 process/)).toBeTruthy();
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    // The page re-reads, so the version it shows is the new one.
    await waitFor(() => expect(controller.readMachineProviders).toHaveBeenCalledTimes(2));
  });

  it("shows the output from the answer when the daemon streamed none", async () => {
    const user = userEvent.setup();
    mount("claude", {
      updateProviderCli: vi.fn(async () => ({
        type: "machine.providerCli.updated" as const,
        machineId: "m-1",
        requestId: "r-2",
        vendor: "claude" as const,
        sessions: 0,
        ended: 0,
        survivors: [],
        unconfirmed: [],
        output: "Claude is up to date",
      })),
    });
    await user.click(await screen.findByRole("button", { name: "Update Claude" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Close and update" }));
    const log = await screen.findByRole("log", { name: "Update output" });
    await waitFor(() => expect((log as HTMLTextAreaElement).value).toBe("Claude is up to date"));
  });

  it("does nothing when cancelled", async () => {
    const user = userEvent.setup();
    const controller = mount("claude");
    await user.click(await screen.findByRole("button", { name: "Update Claude" }));
    await user.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(controller.updateProviderCli).not.toHaveBeenCalled();
  });

  it("says why when the daemon refuses", async () => {
    const user = userEvent.setup();
    mount("claude", {
      planProviderCliUpdate: vi.fn(async () => {
        throw new Error("only the machine's owner can update Claude on it");
      }),
    });
    await user.click(await screen.findByRole("button", { name: "Update Claude" }));
    expect((await screen.findByRole("alert")).textContent).toContain("only the machine's owner can update Claude");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("plans an in-place update for Antigravity via agy update", async () => {
    const user = userEvent.setup();
    const controller = mount("gemini");
    await user.click(await screen.findByRole("button", { name: "Update Antigravity" }));
    expect(controller.planProviderCliUpdate).toHaveBeenCalledWith("m-1", "gemini");
  });
});
