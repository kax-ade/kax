import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { NodeRuntimeResolutionMsg } from "@cadre/protocol";
import { LocalDaemonProvider } from "../../daemon/context.js";
import type { LocalDaemon } from "../../platform/localDaemon.js";
import { AppProvider } from "../../react/context.js";
import type { Controller, MachineNodeSnapshot } from "../../store/controller.js";
import { createSessionStore } from "../../store/store.js";
import { NodeRuntimeSettings } from "./NodeRuntimeSettings.js";

/**
 * Settings › Connection › Node runtime. What is pinned: the three resolutions a reader meets (a
 * system Node in use, nothing found, a configured path that does not work) each say the right
 * thing; Save carries the CAS token and spells an empty box as `null`; Download is offered only
 * when the managed runtime is not what is running, and reports the daemon's refusal verbatim; and
 * the section does not exist without a local daemon.
 */

const NOTHING: NodeRuntimeResolutionMsg = {
  node: null,
  configured: null,
  system: null,
  systemError: "no `node` on PATH",
  managed: null,
  managedVersion: "22.12.0",
  minimumMajor: 22,
};

const SYSTEM: NodeRuntimeResolutionMsg = {
  ...NOTHING,
  node: { path: "/opt/homebrew/bin/node", version: "22.12.0", source: "system" },
  system: { path: "/opt/homebrew/bin/node", version: "22.12.0", source: "system" },
  systemError: null,
};

const BROKEN_CONFIGURED: NodeRuntimeResolutionMsg = {
  ...SYSTEM,
  configured: { path: "/old/nvm/node", version: null, error: "is Node v18.20.4; v22 or newer is needed" },
};

const MANAGED: NodeRuntimeResolutionMsg = {
  ...NOTHING,
  node: { path: "/home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
  managed: { path: "/home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node", version: "22.12.0", source: "managed" },
};

const snapshot = (resolution: NodeRuntimeResolutionMsg, version = "v1"): MachineNodeSnapshot => ({ resolution, version, installing: false });

function daemonStub(): LocalDaemon {
  return {
    async paths() { return { nativeCli: "cadre", stateDir: "/state", isDev: false }; },
    async status() { return { state: "running" as const, url: "ws://127.0.0.1:7878", canStop: true }; },
    async start() { return { state: "running" as const, url: "ws://127.0.0.1:7878", canStop: true }; },
    async stop() { return { state: "stopped" as const, url: "ws://127.0.0.1:7878", canStart: true }; },
    async logs() { return ""; },
    async reveal() { /* nothing to reveal in a test */ },
  } as unknown as LocalDaemon;
}

/**
 * **Returns once the local daemon has answered, and issue #735 is why.**
 *
 * `LocalDaemonProvider` mounts with no status and learns `running` from its first probe. The section
 * re-reads on that edge (the first effect in `NodeRuntimeSettings` depends on the daemon's state)
 * and clears its snapshot while it does, so for one round trip **every row is unmounted**. When the
 * first read landed before the edge, a case could see the resolved section, pass a `waitFor` on one
 * radio, and then find `radio("bundled")` gone on the very next line: `Cannot read properties of
 * null (reading 'disabled')`, on `main` at 72ceb801. #688 fixed a different race in this file.
 *
 * The edge happens exactly once per mount (the status stays `running`), and it is the second call
 * of `readMachineNode`, so waiting for that call puts every assertion after the only blank the
 * section will have. With no local daemon there is no edge and nothing to wait for.
 *
 * What it does **not** do is wait for the section to come back: the snapshot stays `undefined`
 * until that second read resolves, so a bare synchronous assertion straight after `await mount()`
 * would still read an unmounted row. Every case here awaits `status()`, `field()` or a `waitFor`
 * first, which is what closes the gap — and is why the cases that assert on a radio do so through
 * `waitFor` rather than a plain `expect`.
 */
async function daemonAnswered(reads: { mock: { calls: unknown[] } }) {
  // Two *or more*: the guarantee wanted here is ordering, not a count, and an equality would
  // time out unhelpfully if a future effect added a read.
  await waitFor(() => { expect(reads.mock.calls.length).toBeGreaterThanOrEqual(2); });
}

async function mount(overrides: Partial<Controller> = {}, daemon: LocalDaemon | null = daemonStub()) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ], "local");
  const controller = {
    readMachineNode: vi.fn(async () => snapshot(SYSTEM)),
    writeMachineNode: vi.fn(async () => snapshot(SYSTEM, "v2")),
    installMachineNode: vi.fn(async () => snapshot(MANAGED, "v1")),
    ...overrides,
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <LocalDaemonProvider daemon={daemon} onRunning={() => {}}>
        <NodeRuntimeSettings />
      </LocalDaemonProvider>
    </AppProvider>,
  );
  if (daemon !== null) await daemonAnswered(vi.mocked(controller.readMachineNode));
  return controller;
}

const status = async () => screen.findByTestId("node-runtime-status");
const field = async () => {
  await status();
  if (screen.queryByLabelText("node path") === null) await userEvent.setup().click(radio("custom"));
  return (await screen.findByLabelText("node path")) as HTMLInputElement;
};
/** One source row's radio — the picker replaced a bare path field (design 2026-09-06 §4). */
const radio = (source: "system" | "custom" | "bundled") =>
  document.querySelector(`[data-node-source="${source}"] input[type=radio]`) as HTMLInputElement;

async function typePath(user: ReturnType<typeof userEvent.setup>, path: string) {
  const input = await field();
  await user.clear(input);
  await user.type(input, path);
}

describe("the Node runtime section", () => {
  it("updates the diagnostics for an unchecked draft and a saved invalid path", async () => {
    const user = userEvent.setup();
    const invalid = { ...SYSTEM, configured: { path: "/missing/node", version: null, error: "could not run it: No such file or directory" } };
    const controller = await mount({ writeMachineNode: vi.fn(async () => snapshot(invalid, "v2")) });
    await typePath(user, "/missing/node");
    const details = screen.getByTestId("node-runtime-status");
    expect(details.textContent).toContain("Not checked");
    expect(details.querySelector("dd.break-all")?.textContent).toBe("/missing/node");
    expect(details.querySelector("dd.break-all")?.getAttribute("title")).toBeNull();
    expect(details.querySelector("dd.font-mono")?.textContent).toBe("—");
    expect(controller.writeMachineNode).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(details.textContent).toContain("Unavailable"));
    expect(details.textContent).toContain(invalid.configured.error);
    expect(details.querySelector("dd.font-mono")?.textContent).toBe("—");
    expect(radio("custom").checked).toBe(true);
    expect(controller.writeMachineNode).toHaveBeenCalledWith("local", "/missing/node", "v1");
    expect((screen.getByLabelText("node path") as HTMLInputElement).value).toBe("/missing/node");
  });

  it("settles Bundled and closes a Path draft when the write broadcasts before it returns", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    const initial = { ...SYSTEM, managed: MANAGED.managed };
    const bundled = { ...initial, node: { ...MANAGED.managed!, source: "configured" as const }, configured: { path: MANAGED.managed!.path, version: "22.12.0", error: null } };
    let finish!: (next: MachineNodeSnapshot) => void;
    const reads = vi.fn(async () => snapshot(initial));
    const controller = {
      readMachineNode: reads,
      writeMachineNode: vi.fn(() => new Promise<MachineNodeSnapshot>((resolve) => { finish = resolve; })),
    } as unknown as Controller;
    render(<AppProvider value={{ store, controller }}>
      <LocalDaemonProvider daemon={daemonStub()} onRunning={() => {}}><NodeRuntimeSettings /></LocalDaemonProvider>
    </AppProvider>);
    await daemonAnswered(reads);
    await field();
    await user.click(radio("bundled"));
    act(() => store.getState().setMachineNodeRuntime("local", bundled));
    await act(async () => { finish(snapshot(bundled, "v2")); });
    await waitFor(() => expect(screen.queryByLabelText("node path")).toBeNull());
    expect(radio("bundled").checked).toBe(true);
    expect(radio("bundled").disabled).toBe(false);
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(screen.getByTestId("node-runtime-status").querySelector("dd.break-all")?.textContent).toBe(MANAGED.managed!.path);
  });

  it("shows auto-detected path and version and keeps the editor inside the Path choice", async () => {
    await mount();
    await status();
    expect(document.querySelector('[data-node-source="system"]')?.textContent).toContain("/opt/homebrew/bin/node");
    expect(document.querySelector('[data-node-source="system"]')?.textContent).toContain(`v${SYSTEM.system?.version}`);
    const input = await field();
    expect(input.closest('[data-node-source]')?.getAttribute("data-node-source")).toBe("custom");
  });
  it("shows runtime diagnostics alongside the shared configuration controls", async () => {
    await mount();
    await status();
    expect(screen.queryByText("Minimum Node.js")).toBeNull();
    expect(screen.getByText("Runtime status")).toBeDefined();
    expect(screen.queryByText("Source", { exact: true })).toBeNull();
    expect(screen.queryByText("Download version")).toBeNull();
    expect(screen.queryByText(/is too old/)).toBeNull();
    const details = screen.getByTestId("node-runtime-status");
    expect(details.compareDocumentPosition(screen.getByRole("radiogroup")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByText("/opt/homebrew/bin/node")).toHaveLength(1);
  });

  it.each(["18.20.4", "21.9.0", "22.0.0", "26.9.0"])("warns only when the active Node %s is below the minimum", async (version) => {
    const runtime: NodeRuntimeResolutionMsg = {
      ...SYSTEM,
      node: { ...SYSTEM.node!, version },
      system: { ...SYSTEM.system!, version },
    };
    await mount({ readMachineNode: vi.fn(async () => snapshot(runtime)) });
    await status();
    const warning = screen.queryByText(`Node.js ${version} is too old. Update to 22 or newer.`);
    expect(warning !== null).toBe(Number(version.split(".")[0]) < 22);
  });

  it("does not warn about the active runtime when only an inactive configured path is too old", async () => {
    await mount({ readMachineNode: vi.fn(async () => snapshot(BROKEN_CONFIGURED)) });
    await status();
    expect(screen.queryByText(/Node.js .* is too old/)).toBeNull();
    expect(screen.getByText(BROKEN_CONFIGURED.configured!.error!)).toBeTruthy();
  });

  it("unlocks a completed write after a runtime broadcast triggers a reread", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    let finish!: (next: MachineNodeSnapshot) => void;
    const reads = vi.fn(async () => snapshot(SYSTEM));
    const controller = {
      readMachineNode: reads,
      writeMachineNode: vi.fn(() => new Promise<MachineNodeSnapshot>((resolve) => { finish = resolve; })),
    } as unknown as Controller;
    render(<AppProvider value={{ store, controller }}>
      <LocalDaemonProvider daemon={daemonStub()} onRunning={() => {}}><NodeRuntimeSettings /></LocalDaemonProvider>
    </AppProvider>);
    await daemonAnswered(reads);
    await typePath(user, "/new/node");
    await user.keyboard("{Enter}");
    await waitFor(() => { expect(controller.writeMachineNode).toHaveBeenCalled(); });
    const updated = { ...SYSTEM, configured: { path: "/new/node", version: "22.12.0", error: null } };
    reads.mockImplementation(async () => snapshot(updated, "v2"));
    const before = reads.mock.calls.length;
    act(() => store.getState().setMachineNodeRuntime("local", updated));
    expect(reads.mock.calls.length).toBe(before);
    await act(async () => { finish(snapshot(updated, "v2")); });
    await waitFor(() => { expect(radio("system").disabled).toBe(false); });
  });

  it("shows a prefilled field only while Path is selected without writing until saved", async () => {
    const user = userEvent.setup();
    const controller = await mount({ writeMachineNode: vi.fn(async () => { throw new Error("disconnected"); }) });
    await status();
    expect(screen.queryByLabelText("node path")).toBeNull();
    await user.click(radio("custom"));
    expect((await field()).value).toBe(SYSTEM.system!.path);
    expect(radio("custom").checked).toBe(true);
    expect(controller.writeMachineNode).not.toHaveBeenCalled();
    await user.click(radio("system"));
    expect(screen.queryByLabelText("node path")).toBeNull();
    expect(controller.writeMachineNode).not.toHaveBeenCalled();
    expect(radio("system").checked).toBe(true);
    await user.click(radio("custom"));
    expect((await field()).value).toBe(SYSTEM.system!.path);
  });

  it("leaves a custom draft when a download commits the bundled source", async () => {
    const user = userEvent.setup();
    const bundled = { ...MANAGED, configured: { path: MANAGED.managed!.path, version: "22.12.0", error: null } };
    await mount({ installMachineNode: vi.fn(async () => snapshot(bundled, "v2")) });
    await typePath(user, "/draft/node");
    await user.click(screen.getByLabelText("download node runtime"));
    expect(await screen.findByText("Downloaded Node v22.12.0.")).toBeDefined();
    expect(radio("bundled").checked).toBe(true);
    expect(screen.queryByLabelText("node path")).toBeNull();
    await user.click(radio("custom"));
    expect((await field()).value).toBe(MANAGED.system?.path ?? "");
  });

  it("keeps a rejected new path open so it can be corrected and saved", async () => {
    const user = userEvent.setup();
    const writeMachineNode = vi.fn()
      .mockRejectedValueOnce(new Error("Node executable was not found"))
      .mockResolvedValueOnce(snapshot({ ...SYSTEM, configured: { path: "/valid/node", version: "22.12.0", error: null } }));
    await mount({ writeMachineNode });
    await typePath(user, "/missing/node");
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Node executable was not found")).toBeDefined();
    const draft = screen.getByLabelText("node path") as HTMLInputElement;
    expect(draft.value).toBe("/missing/node");
    expect(screen.getByTestId("node-runtime-status").textContent).toContain("Unavailable");
    expect(screen.getByTestId("node-runtime-status").getAttribute("aria-label")).toBe("Unavailable");
    expect(radio("custom").checked).toBe(true);
    await user.clear(draft);
    await user.type(draft, "/valid/node");
    await user.keyboard("{Enter}");
    await waitFor(() => { expect(screen.getByTestId("node-runtime-status").textContent).toContain("Available"); });
    expect(screen.queryByText("Saved.")).toBeNull();
    expect(writeMachineNode).toHaveBeenLastCalledWith("local", "/valid/node", "v1");
  });

  // A remote machine this reader may see but not manage: every control is disabled, and a sentence
  // says why -- attached to the radiogroup, so a screen reader hears it with the choice.
  it("says why the controls are disabled on a machine the reader cannot manage", async () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
      { machineId: "remote", name: "Studio", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    const controller = { readMachineNode: vi.fn(async () => snapshot(SYSTEM)) } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonProvider daemon={daemonStub()} onRunning={() => {}}>
          <NodeRuntimeSettings machineId="remote" />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    const note = await screen.findByText("Only the machine's owner and this workspace's admins can change its Node runtime.");
    expect(screen.getByRole("radiogroup").getAttribute("aria-describedby")).toBe(note.id);
  });

  it("says which Node is in use and where it came from", async () => {
    await mount();
    expect((await status()).getAttribute("aria-label")).toBe("Using the system Node v22.12.0 at /opt/homebrew/bin/node");
    expect(screen.getByTestId("node-runtime-status").querySelector("dd.break-all")?.textContent).toBe("/opt/homebrew/bin/node");
    expect(screen.queryByText("Source", { exact: true })).toBeNull();
    // Nothing configured, so System is the selected row (design 2026-09-06 §4.1).
    await waitFor(() => { expect(radio("system").checked).toBe(true); });
    // Bundled is not downloaded, so it cannot be chosen and the download is offered on its row.
    expect(radio("bundled").disabled).toBe(true);
    expect((await screen.findByLabelText("download node runtime")).textContent).toBe("Download");
  });

  /*
    **The evidence lines are awaited, like every other assertion in this file.**

    They were `getByText`, and they were the only *synchronous* content assertions here after an
    async read -- `status()` and `field()` both use `findBy*`. That inconsistency
    reddened `main`: the second case below failed the `node` job on 399cd44e with "Unable to find an
    element with the text: The configured path ...", while the file passed alone every time, which is
    the signature of a race rather than of a missing line.

    Why the first assertion can pass while the next one fails is worth stating, because it is not
    obvious: `status()` is a `findByTestId` and the section renders `null` until the read resolves,
    so reaching it at all proves the resolved snapshot rendered *once*. It does not pin the DOM
    still. The section re-renders whenever the store's own `nodeRuntime` row moves under it (see
    `NodeRuntimeSettings`' second effect, which re-reads when the row and the snapshot disagree), and
    a `getByText` that runs between the two commits sees a list that is momentarily rebuilt.

    Awaiting removes the assumption instead of widening a timeout. It weakens nothing: a line that
    never appears still fails the case, and fails it saying the same thing.
  */
  it("says that nothing was found, and lists the daemon's source diagnosis below the choices", async () => {
    await mount({ readMachineNode: vi.fn(async () => snapshot(NOTHING)) });
    expect((await status()).getAttribute("aria-label")).toBe("Node.js was not found on this machine.");
    // The resolver's own sentence remains verbatim in the diagnostics below the choices.
    expect(await screen.findByText("no `node` on PATH")).toBeDefined();
    await waitFor(() => { expect(radio("system").disabled).toBe(true); });
  });

  it("names an unusable configured path and keeps Path selected without an extra fallback line", async () => {
    await mount({ readMachineNode: vi.fn(async () => snapshot(BROKEN_CONFIGURED)) });
    expect((await status()).getAttribute("aria-label")).toBe("Unavailable");
    expect(screen.getByTestId("node-runtime-status").textContent).toContain("Unavailable");
    expect(screen.getByTestId("node-runtime-status").textContent).not.toContain("Using the system Node");
    expect(await screen.findByText("is Node v18.20.4; v22 or newer is needed")).toBeDefined();
    expect((await field()).value).toBe("/old/nvm/node");
    /*
      Selection follows what the machine is **set to**, not what it is running. The daemon fell back
      to the system Node, and a picker that followed that would move the reader's selection to a row
      they never chose — and the next Save would make the accident permanent.

      Custom also stays *selectable* while broken: a reader has to be able to see and correct their
      own bad path.
    */
    await waitFor(() => { expect(radio("custom").checked).toBe(true); });
    expect(radio("custom").disabled).toBe(false);
  });

  it("saves the typed path with the token from the read", async () => {
    const user = userEvent.setup();
    // `mount` finishes the daemon's initial status/read effects before typing: the status
    // transition replaces the first input, leaving userEvent holding a detached node.
    const controller = await mount();
    await typePath(user, "/usr/local/bin/node");
    // Nineteen keystrokes, each of which yields to the event loop: on a loaded CI runner the
    // default one-second window is not always enough, and the failure then reads as the field
    // never taking the text (`expected '' to be '/usr/local/bin/node'`).
    await waitFor(
      () => { expect((screen.getByLabelText("node path") as HTMLInputElement).value).toBe("/usr/local/bin/node"); },
      { timeout: 5000 },
    );
    await user.keyboard("{Enter}");
    // The click starts an async write; asserting the spy straight after it is a race the runner
    // loses often enough to redden a merge.
    await waitFor(() => { expect(controller.writeMachineNode).toHaveBeenCalledWith("local", "/usr/local/bin/node", "v1"); });
    await waitFor(() => { expect(radio("system").disabled).toBe(false); });
    expect(screen.queryByText("Saved.")).toBeNull();
  });

  /**
   * **Clearing is choosing System now**, not emptying the box.
   *
   * The field used to spell an empty box as `null` on the wire. That reads badly beside a radio: the
   * reader would blank a text input to change which of three rows applies, and the row they were
   * moving *to* was never named. Selecting System writes the same `null` and says what it means.
   */
  it("writes null when System is chosen, carrying the token from the last answer", async () => {
    const user = userEvent.setup();
    const controller = await mount({ readMachineNode: vi.fn(async () => snapshot(BROKEN_CONFIGURED)) });
    await waitFor(() => { expect(radio("custom").checked).toBe(true); });
    await user.click(radio("system"));
    await waitFor(() => { expect(controller.writeMachineNode).toHaveBeenLastCalledWith("local", null, "v1"); });
  });

  /**
   * **Choosing Bundled writes the managed binary's own path** (§D6).
   *
   * This is the whole reason the redesign needed no protocol change. `cadred` resolves configured →
   * system → managed, so clearing can never *reach* the bundled runtime while a system Node exists;
   * pointing the configured path at it is what selects it, and `selectedNodeSource` reads that back.
   */
  it("writes the managed path when Bundled is chosen", async () => {
    const user = userEvent.setup();
    const withBoth = { ...SYSTEM, managed: MANAGED.managed };
    const controller = await mount({ readMachineNode: vi.fn(async () => snapshot(withBoth)) });
    await waitFor(() => { expect(radio("bundled").disabled).toBe(false); });
    await user.click(radio("bundled"));
    await waitFor(() => {
      expect(controller.writeMachineNode).toHaveBeenLastCalledWith(
        "local",
        "/home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node",
        "v1",
      );
    });
  });

  /**
   * The Custom box holds a **custom** path.
   *
   * Under a Bundled selection the configured path is CADRE's own downloaded binary; prefilling the
   * box with it presented that file as something the reader had typed, and left a Save that would
   * rewrite the identical value.
   */
  it("prefills Path from auto-detect even when the configured path is the bundled one", async () => {
    const withBoth = {
      ...SYSTEM,
      configured: { path: MANAGED.managed!.path, version: "22.12.0", error: null },
      managed: MANAGED.managed,
    };
    await mount({ readMachineNode: vi.fn(async () => snapshot(withBoth)) });
    await waitFor(() => { expect(radio("bundled").checked).toBe(true); });
    expect((await field()).value).toBe(SYSTEM.system!.path);
  });

  /**
   * **The clicked row is checked immediately**, not when the write comes back.
   *
   * `selected` is derived from the snapshot, which does not move until the round trip finishes — so
   * without a pending selection React re-rendered the *previous* row as checked while the group sat
   * disabled. Against a machine reached over the relay that reads as the click having been ignored.
   * Raised by an independent review.
   */
  it("checks the clicked row while its write is still in the air", async () => {
    const user = userEvent.setup();
    let settle: ((value: MachineNodeSnapshot) => void) | undefined;
    const withBoth = { ...SYSTEM, managed: MANAGED.managed };
    await mount({
      readMachineNode: vi.fn(async () => snapshot(withBoth)),
      writeMachineNode: vi.fn(() => new Promise<MachineNodeSnapshot>((resolve) => { settle = resolve; })),
    });
    await waitFor(() => { expect(radio("system").checked).toBe(true); });

    await user.click(radio("bundled"));
    // Still in flight — the snapshot has not moved, and the row the reader pressed is the one shown.
    expect(radio("bundled").checked).toBe(true);
    expect(radio("system").checked).toBe(false);

    await act(async () => {
      settle?.(snapshot({ ...withBoth, configured: { path: MANAGED.managed!.path, version: "22.12.0", error: null } }, "v2"));
    });
    await waitFor(() => { expect(radio("bundled").checked).toBe(true); });
  });

  /** And a write that fails puts the selection back where the machine actually has it. */
  it("returns the selection to the machine's own state when a write fails", async () => {
    const user = userEvent.setup();
    const withBoth = { ...SYSTEM, managed: MANAGED.managed };
    await mount({
      readMachineNode: vi.fn(async () => snapshot(withBoth)),
      writeMachineNode: vi.fn(async () => { throw new Error("the daemon refused"); }),
    });
    await waitFor(() => { expect(radio("system").checked).toBe(true); });

    await user.click(radio("bundled"));
    await waitFor(() => { expect(screen.getByLabelText("node runtime error").textContent).toBe("the daemon refused"); });
    // Snapped back beside the error, rather than leaving a radio claiming a state nobody has.
    expect(radio("system").checked).toBe(true);
    expect(radio("bundled").checked).toBe(false);
  });

  /**
   * The bundled runtime can be **updated**, not only installed.
   *
   * The old page offered Download whenever the managed runtime was not what was running, which kept
   * a re-download reachable by accident; gating it on "nothing installed" removed the only route to
   * a newer bundled Node once an older one was on disk.
   */
  it("offers an update when the installed bundled Node is not the version CADRE ships", async () => {
    await mount({
      readMachineNode: vi.fn(async () =>
        snapshot({ ...SYSTEM, managed: MANAGED.managed, managedVersion: "22.20.0" })),
    });
    expect((await screen.findByLabelText("download node runtime")).textContent).toBe("Update");
  });

  it("offers nothing on the Bundled row once it holds the version CADRE ships", async () => {
    await mount({ readMachineNode: vi.fn(async () => snapshot({ ...SYSTEM, managed: MANAGED.managed })) });
    // Await the resolved section first: the rows do not exist until the read lands, so a `waitFor`
    // on the radio itself dereferences `null` rather than waiting for it.
    await status();
    await waitFor(() => { expect(radio("bundled")?.disabled).toBe(false); });
    expect(screen.queryByLabelText("download node runtime")).toBeNull();
  });

  /** The file explorer the field never had: it fills the box and commits nothing by itself. */
  it("browses this machine for a Node, and leaves saving to the reader", async () => {
    const user = userEvent.setup();
    const controller = await mount();
    await field();
    await user.click(await screen.findByLabelText("browse this machine for a Node.js executable"));
    // `PathPicker` browses the machine over the protocol; its own suite owns the tree. What this
    // owns is that the button opens it and that opening it changed nothing.
    expect(await screen.findByRole("dialog")).toBeDefined();
    expect(controller.writeMachineNode).not.toHaveBeenCalled();
  });

  it("downloads on request, then shows the managed Node in use and offers no second download", async () => {
    const user = userEvent.setup();
    const controller = await mount({ readMachineNode: vi.fn(async () => snapshot(NOTHING)) });
    await user.click(await screen.findByLabelText("download node runtime"));
    await waitFor(() => { expect(controller.installMachineNode).toHaveBeenCalledWith("local"); });
    await waitFor(() => {
      expect(screen.getByTestId("node-runtime-status").getAttribute("aria-label"))
        .toBe("Using the downloaded Node v22.12.0 at /home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node");
    });
    expect(screen.getByText("Downloaded Node v22.12.0.")).toBeDefined();
    expect(screen.queryByLabelText("download node runtime")).toBeNull();
  });

  it("reports the daemon's refusal of a download verbatim", async () => {
    const user = userEvent.setup();
    await mount({
      readMachineNode: vi.fn(async () => snapshot(NOTHING)),
      installMachineNode: vi.fn(async () => { throw new Error("Node.js could not be installed: node-v22.12.0-linux-x64.tar.gz did not match its published SHA-256"); }),
    });
    await user.click(await screen.findByLabelText("download node runtime"));
    expect((await screen.findByLabelText("node runtime error")).textContent)
      .toContain("did not match its published SHA-256");
    // Still offered: a failed download is a reason to try again, not to hide the button.
    expect((screen.getByLabelText("download node runtime") as HTMLButtonElement).disabled).toBe(false);
  });

  /**
   * Another window installed or chose a Node: the daemon broadcast the new resolution and the
   * controller wrote it onto the machine row. This window's section must not go on showing the
   * old one -- and it re-reads rather than adopting the row, because the row has no CAS token.
   */
  it("reads again when the machine row's resolution moves under it", async () => {
    const reads = vi.fn(async () => snapshot(NOTHING));
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], "local");
    render(
      <AppProvider value={{ store, controller: { readMachineNode: reads } as unknown as Controller }}>
        <LocalDaemonProvider daemon={daemonStub()} onRunning={() => {}}>
          <NodeRuntimeSettings />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    // Let the daemon's `undefined -> running` edge happen first: it re-reads too (see `mount`), and
    // that read is not the one under test.
    await daemonAnswered(reads);
    expect((await status()).getAttribute("aria-label")).toBe("Node.js was not found on this machine.");
    const before = reads.mock.calls.length;

    // The same resolution landing on the row is not news.
    act(() => store.getState().setMachineNodeRuntime("local", { ...NOTHING }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads.mock.calls.length).toBe(before);

    // A different one is: the section asks again and shows what came back.
    reads.mockImplementation(async () => snapshot(MANAGED, "v2"));
    act(() => store.getState().setMachineNodeRuntime("local", MANAGED));
    await waitFor(() => { expect(reads.mock.calls.length).toBe(before + 1); });
    await waitFor(() => {
      expect(screen.getByTestId("node-runtime-status").getAttribute("aria-label"))
        .toBe("Using the downloaded Node v22.12.0 at /home/me/.cadre/node/node-v22.12.0-linux-x64/bin/node");
    });
  });

  /**
   * A remote machine's runtime, from its Machine Settings page: the same section, asking that
   * machine's daemon, with the controls offered only to a viewer the relay says may manage it. No
   * local daemon is involved -- and none is required.
   */
  function mountRemote(manage: boolean) {
    const store = createSessionStore();
    const server = { serverId: "https://relay.example#u-1", relayUrl: "https://relay.example", userId: "u-1", publicKey: "p", secretKey: "s", displayName: "Ada" };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setMachines([
      { machineId: "m-far", name: "Far box", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
    ], server.serverId);
    store.getState().setMachineAccess([{ machineId: "m-far", permission: "write", manage }], server.serverId);
    const controller = {
      readMachineNode: vi.fn(async () => snapshot(NOTHING)),
      writeMachineNode: vi.fn(async () => snapshot(NOTHING, "v2")),
      installMachineNode: vi.fn(async () => snapshot(MANAGED)),
    } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonProvider daemon={null} onRunning={() => {}}>
          <NodeRuntimeSettings machineId="m-far" />
        </LocalDaemonProvider>
      </AppProvider>,
    );
    return controller;
  }

  it("asks a remote machine's daemon, with no local daemon at all, and offers the controls to a manager", async () => {
    const user = userEvent.setup();
    const controller = mountRemote(true);
    expect((await status()).getAttribute("aria-label")).toBe("Node.js was not found on this machine.");
    expect(controller.readMachineNode).toHaveBeenCalledWith("m-far");
    await user.click(screen.getByLabelText("download node runtime"));
    await waitFor(() => { expect(controller.installMachineNode).toHaveBeenCalledWith("m-far"); });
  });

  it("shows a remote machine's runtime read-only to a viewer who may not manage it", async () => {
    mountRemote(false);
    expect((await status()).textContent).toContain("Unavailable");
    expect(radio("custom").disabled).toBe(true);
    expect(screen.queryByLabelText("node path")).toBeNull();
    expect((screen.getByLabelText("download node runtime") as HTMLButtonElement).disabled).toBe(true);
  });

  it("renders nothing without a local daemon, or while the daemon has not answered", async () => {
    await mount({}, null);
    expect(screen.queryByTestId("node-runtime-settings")).toBeNull();
  });
});
