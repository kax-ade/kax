import type { MachineProvider, ProviderExecutable } from "@cadre/protocol";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineProvidersSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { executableBlocksPage, ProvidersSection } from "./ProvidersSection.js";

/**
 * **"Executable / CLI"** — how a machine finds each vendor's program, and the rule that the rest of
 * the page waits for one.
 *
 * Its own file for the reason `CLAUDE.md` gives about spec size. What it pins: the three methods are
 * offered like the auth modes, each sends the one command with the right token, and auth and models
 * are hidden exactly when the daemon says nothing usable was found — never when it merely could not
 * confirm a version, which is the half of the rule that keeps a correct CLI from being locked out.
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

function snapshot(executable: ProviderExecutable | undefined): MachineProvidersSnapshot {
  const providers: MachineProvider[] = [
    { vendor: "claude", mode: "cli", profiles: [], ...(executable === undefined ? {} : { executable }) },
    { vendor: "codex", mode: "cli", profiles: [] },
    { vendor: "gemini", mode: "cli", profiles: [] },
  ];
  return {
    providers,
    models: [],
    harvest: [
      { vendor: "claude", outcome: "ok" },
      { vendor: "codex", outcome: "ok" },
      { vendor: "gemini", outcome: "ok" },
    ],
    modelVersions: [],
    providerVersions: [],
    modelDefaults: [],
  };
}

function stubController(first: ProviderExecutable | undefined, over: Partial<Controller> = {}): Controller {
  return {
    readMachineProviders: vi.fn(async () => snapshot(first)),
    writeMachineProviders: vi.fn(async () => snapshot(first)),
    writeMachineProviderExecutable: vi.fn(async () => snapshot(first)),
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

describe("ProvidersSection - Executable / CLI", () => {
  it("is called Executable / CLI and offers the three methods as a radio list", async () => {
    mount(stubController(FOUND));
    expect(await screen.findByText("Executable / CLI")).toBeTruthy();
    const group = screen.getByRole("radiogroup", { name: "how CADRE finds the Claude executable" });
    const radios = group.querySelectorAll('input[type="radio"]');
    expect([...radios].map((radio) => (radio as HTMLInputElement).value)).toEqual(["auto", "path", "env"]);
    expect((screen.getByRole("radio", { name: /Auto-detect/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("hides authentication and models until a program is found", async () => {
    mount(
      stubController({
        method: "env",
        envVar: "CADRE_CLAUDE_PATH",
        state: "missing",
        detail: "CADRE_CLAUDE_PATH is not set in the CADRE daemon's environment",
        configVersion: "exec-1",
      }),
    );
    expect(await screen.findByText(/Authentication and models appear here once CADRE can find Claude/)).toBeTruthy();
    expect(screen.queryByText("Authentication")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh" })).toBeNull();
    // The method list stays, because it is how the page gets fixed.
    expect(screen.getByRole("radio", { name: /Environment variable/ })).toBeTruthy();
    expect(screen.getByText("CADRE_CLAUDE_PATH is not set for the daemon. Set it and restart the daemon to use this.")).toBeTruthy();
  });

  it("hides them for a program whose --version failed outright, and says why", async () => {
    mount(
      stubController({
        ...FOUND,
        version: undefined,
        raw: undefined,
        method: "path",
        configuredPath: "/opt/tools/blob",
        path: "/opt/tools/blob",
        state: "rejected",
        detail: "/opt/tools/blob --version exited with exit status: 126: cannot execute binary file",
      }),
    );
    expect(await screen.findByText(/This cannot be launched as Claude/)).toBeTruthy();
    expect(screen.queryByText("Authentication")).toBeNull();
  });

  it("keeps them for a program it could not date: unverified is accepted, never a lock-out", async () => {
    mount(
      stubController({
        ...FOUND,
        version: undefined,
        raw: "Claude Code (preview build)",
        state: "unverified",
        detail: "--version answered with no recognisable version",
      }),
    );
    expect(await screen.findByText("Authentication")).toBeTruthy();
    expect(screen.getByText("Found, but its version could not be confirmed. It will still be used.")).toBeTruthy();
  });

  it("shows an identity doubt as a warning beside an accepted program", async () => {
    mount(
      stubController({
        ...FOUND,
        path: "/opt/homebrew/bin/node",
        raw: "v26.9.0",
        version: "26.9.0",
        warning: "Neither its --version output nor its file name mentions Claude Code.",
      }),
    );
    expect(await screen.findByText(/nor its file name mentions Claude Code/)).toBeTruthy();
    expect(screen.getByText("Authentication")).toBeTruthy();
  });

  it("sends a method change with the token the choice on screen came with", async () => {
    const controller = stubController({ ...FOUND, envValue: "/opt/claude/claude" });
    mount(controller);
    await userEvent.click(await screen.findByRole("radio", { name: /Environment variable/ }));
    await waitFor(() =>
      expect(controller.writeMachineProviderExecutable).toHaveBeenCalledWith("m-1", "claude", { method: "env" }, "exec-1"),
    );
  });

  it("refuses the variable method while the variable is unset, and says why", async () => {
    const controller = stubController(FOUND);
    mount(controller);
    const env = (await screen.findByRole("radio", { name: /Environment variable/ })) as HTMLInputElement;
    expect(env.disabled).toBe(true);
    expect(screen.getByText(/CADRE_CLAUDE_PATH is not set for the daemon/)).toBeTruthy();
  });

  it("opens the path row without committing a method that has no path yet", async () => {
    // Committing "path" with nothing named would hide auth and stop every new session until the
    // form was finished — so choosing the row only opens it.
    const controller = stubController(FOUND);
    mount(controller);
    await userEvent.click(await screen.findByRole("radio", { name: /^Path/ }));
    expect(await screen.findByRole("textbox", { name: "path to the Claude executable" })).toBeTruthy();
    expect(controller.writeMachineProviderExecutable).not.toHaveBeenCalled();
    // Only one radio is checked while the row is open.
    const checked = screen
      .getAllByRole("radio")
      .filter((radio) => (radio as HTMLInputElement).name === "provider-executable-claude" && (radio as HTMLInputElement).checked);
    expect(checked.map((radio) => (radio as HTMLInputElement).value)).toEqual(["path"]);
    // And the auth half is still on screen: nothing has changed on the machine.
    expect(screen.getByText("Authentication")).toBeTruthy();
  });

  it("lets a path stored earlier be committed again after switching back to it", async () => {
    const controller = stubController({ ...FOUND, configuredPath: "/opt/claude/bin/claude" });
    mount(controller);
    await userEvent.click(await screen.findByRole("radio", { name: /^Path/ }));
    const field = await screen.findByRole("textbox", { name: "path to the Claude executable" });
    expect((field as HTMLInputElement).value).toBe("/opt/claude/bin/claude");
    await userEvent.click(screen.getByRole("button", { name: "use this path for Claude" }));
    await waitFor(() =>
      expect(controller.writeMachineProviderExecutable).toHaveBeenCalledWith(
        "m-1",
        "claude",
        { method: "path", path: "/opt/claude/bin/claude" },
        "exec-1",
      ),
    );
  });

  it("sends a typed path only when Use this path is pressed", async () => {
    const onPath = { ...FOUND, method: "path" as const, configuredPath: "/old/claude" };
    const controller = stubController(onPath);
    mount(controller);
    const field = await screen.findByRole("textbox", { name: "path to the Claude executable" });
    expect((field as HTMLInputElement).value).toBe("/old/claude");
    await userEvent.clear(field);
    await userEvent.type(field, "/opt/claude/bin/claude");
    expect(controller.writeMachineProviderExecutable).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "use this path for Claude" }));
    await waitFor(() =>
      expect(controller.writeMachineProviderExecutable).toHaveBeenCalledWith(
        "m-1",
        "claude",
        { method: "path", path: "/opt/claude/bin/claude" },
        "exec-1",
      ),
    );
  });

  it("offers a file browser for the path", async () => {
    mount(stubController({ ...FOUND, method: "path" }));
    expect(await screen.findByRole("button", { name: "browse this machine for the Claude executable" })).toBeTruthy();
  });

  it("re-reads while the machine is still dating what it found, and stops once it has", async () => {
    const checking = { ...FOUND, version: undefined, raw: undefined, state: "checking" as const };
    const read = vi
      .fn<[], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot(checking))
      .mockResolvedValue(snapshot(FOUND));
    mount(stubController(checking, { readMachineProviders: read }));
    expect(await screen.findByText("Checking…")).toBeTruthy();
    expect(await screen.findByText("v2.1.251", {}, { timeout: 3000 })).toBeTruthy();
    const settled = read.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(read.mock.calls.length).toBe(settled);
  });

  it("does not poll, or claim to be checking, a program whose --version timed out", async () => {
    // Unverified for good: the same fields as "not asked yet" except the state, which is the point.
    const timedOut = {
      ...FOUND,
      version: undefined,
      raw: undefined,
      state: "unverified" as const,
      detail: "/usr/local/bin/claude --version did not answer within 10s",
    };
    const read = vi.fn(async () => snapshot(timedOut));
    mount(stubController(timedOut, { readMachineProviders: read }));
    expect(await screen.findByText(/did not answer within 10s/)).toBeTruthy();
    expect(screen.queryByText("Checking…")).toBeNull();
    expect(screen.getByText("Found, but its version could not be confirmed. It will still be used.")).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not let a poll that was in flight undo a newer write", async () => {
    const checking = { ...FOUND, version: undefined, raw: undefined, state: "checking" as const, envValue: "/v/claude" };
    let releasePoll: (value: MachineProvidersSnapshot) => void = () => {};
    const read = vi
      .fn<[], Promise<MachineProvidersSnapshot>>()
      .mockResolvedValueOnce(snapshot(checking))
      .mockImplementationOnce(() => new Promise((resolve) => (releasePoll = resolve)));
    const afterWrite = { ...FOUND, method: "env" as const, envValue: "/v/claude", configVersion: "exec-2" };
    const write = vi.fn(async () => snapshot(afterWrite));
    mount(stubController(checking, { readMachineProviders: read, writeMachineProviderExecutable: write }));
    await screen.findByText("Checking…");
    // The poll goes out...
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2), { timeout: 3000 });
    // ...the reader changes the method, and the write's answer lands first...
    await userEvent.click(screen.getByRole("radio", { name: /Environment variable/ }));
    await waitFor(() =>
      expect((screen.getByRole("radio", { name: /Environment variable/ }) as HTMLInputElement).checked).toBe(true),
    );
    // ...then the stale poll settles, describing the machine before the write.
    releasePoll(snapshot(checking));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((screen.getByRole("radio", { name: /Environment variable/ }) as HTMLInputElement).checked).toBe(true);
  });

  it("offers no methods to a daemon that predates the choice", async () => {
    mount(stubController({ path: "/usr/local/bin/claude", version: "2.1.251" }));
    expect(await screen.findByText("/usr/local/bin/claude")).toBeTruthy();
    expect(screen.queryByRole("radiogroup", { name: "how CADRE finds the Claude executable" })).toBeNull();
    expect(screen.getByText("Authentication")).toBeTruthy();
  });
});

describe("executableBlocksPage", () => {
  it("blocks only on the daemon's word that nothing usable was found", () => {
    expect(executableBlocksPage(undefined)).toBe(false);
    expect(executableBlocksPage({ ...FOUND, state: "missing" })).toBe(true);
    expect(executableBlocksPage({ ...FOUND, state: "rejected" })).toBe(true);
    expect(executableBlocksPage({ ...FOUND, state: "unverified" })).toBe(false);
    expect(executableBlocksPage({ ...FOUND, state: "checking" })).toBe(false);
    expect(executableBlocksPage({ ...FOUND, state: "ok" })).toBe(false);
    // A daemon with the field but not the state: found iff a path resolved.
    expect(executableBlocksPage({ detail: "not found" })).toBe(true);
    expect(executableBlocksPage({ path: "/usr/bin/claude" })).toBe(false);
  });
});
