import { PTY_GATED } from "../test-support/pty-gate.js";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { b64, generateSigningKeyPair } from "@cadre/crypto";
import { AppProvider } from "../react/context.js";
import type { JoinedServer, MachineRow } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SpawnFlow } from "./SpawnFlow.js";
import { pathOption } from "./session-list.js";
import { resetMachineOwnershipCache } from "./use-machine-ownership.js";

function makeController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    connectActive: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    resizePty: vi.fn(),
    openShell: vi.fn(),
    listShells: vi.fn(),
    shellAttach: vi.fn(() => () => {}),
    shellResync: vi.fn(),
    sendShellInput: vi.fn(),
    resizeShell: vi.fn(),
    claimShell: vi.fn(),
    closeShell: vi.fn(),
    enterPtyMode: vi.fn(),
    decide: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    makeDir: vi.fn(async () => {}),
    writeFile: vi.fn(async () => {}),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    renameWorkspace: vi.fn(async () => {}),
    createWorkspaceInvite: vi.fn(async () => ({ code: "", workspaceId: "", role: "member" as const, expiresAt: "" })),
    listWorkspaceMembers: vi.fn(async () => []),
    addWorkspaceMember: vi.fn(async () => {}),
    setWorkspaceMemberRole: vi.fn(async () => {}),
    removeWorkspaceMember: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
  };
}

const kp = generateSigningKeyPair();

const gitProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "/repo",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: true,
      needsConnection: false,
    },
  },
  defaultRef: "main",
  health: "ok",
};

const plainProject: ProjectInfo = {
  projectId: "p-2",
  machineId: "m-1",
  name: "notes",
  path: "/notes",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none",
      branches: false,
      aheadBehind: false,
      merge: false,
      fileStatus: false,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

const wt: WorktreeInfo = {
  worktreeId: "w-1",
  projectId: "p-1",
  ref: "main",
  path: "/repo",
  isPrimary: true,
  status: { state: "clean", changedFiles: 0 },
  lastActivityAt: "2026-06-24T08:00:00Z",
};

/**
 * The machine this GUI is attached to, advertised in the "local" context.
 *
 * Present in the org cases below because ownership is what unlocks "New path...", and the local
 * machine is the one answer to it that costs no request - see `useMachineOwnership`. Without it a
 * relay project would render the select and nothing else, which is the correct behaviour for
 * somebody else's machine and the wrong fixture for these.
 */
const localRow: MachineRow = {
  machineId: "m-1", name: "Studio Workstation", online: true,
  lastSeenAt: "2026-06-24T08:00:00Z", capabilities: [],
};

const orgProject = {
  projectId: "org-p-9", workspaceId: "w-1", name: "notes",
  createdAt: "2026-08-10T00:00:00.000Z", checkouts: [],
};

beforeEach(() => {
  resetMachineOwnershipCache();
});

describe("SpawnFlow (VCS project)", () => {
  it("spawns into a new worktree from the project's defaultRef by default", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow machineId="m-1" entryName="cadre" paths={[pathOption(gitProject)]} onClose={vi.fn()} /></AppProvider>);

    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-1", base: "main" },
      "claude",
      {},
      "m-1",
    );
  });

  it("spawns into an existing worktree when selected", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow machineId="m-1" entryName="cadre" paths={[pathOption(gitProject)]} onClose={vi.fn()} /></AppProvider>);

    await user.click(screen.getByLabelText(/run in/i));
    await user.click(await screen.findByText("main (primary)"));
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "worktree.existing", worktreeId: "w-1" }, "claude", {}, "m-1");
  });
});

describe("SpawnFlow (plain project)", () => {
  it("spawns at the project root (no worktree level)", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow machineId="m-1" entryName="notes" paths={[pathOption(plainProject)]} onClose={vi.fn()} /></AppProvider>);

    expect(screen.queryByLabelText(/run in/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /spawn/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {}, "m-1");
  });
});

/**
 * The reachability half of PTY mode (§7.1).
 *
 * `SpawnArgs.mode` and `cols`/`rows` existed in the protocol and `SessionManager.spawn` resolved the
 * adapter by mode, but no spawn surface ever set one - so every session was born `sdk`, a mode with no
 * terminal, and the only way to one was a T1 rebind that restarts the agent. This dialog is the surface
 * a user actually reaches (the `+` on a machine row -> here), which is why the choice has to
 * work *here* and not only in the sidebar.
 */
describe("SpawnFlow (interface choice)", () => {
  function renderFlow(controller = makeController()) {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    render(<AppProvider value={{ store, controller }}><SpawnFlow machineId="m-1" entryName="notes" paths={[pathOption(plainProject)]} onClose={vi.fn()} /></AppProvider>);
    return controller;
  }

  it("is born in chat by default, sending no mode - the pre-existing default, unchanged", () => {
    const controller = renderFlow();
    expect(screen.getByRole("radio", { name: "Chat" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {}, "m-1");
  });

  it.skipIf(PTY_GATED)("sends mode pty and no size when a terminal is asked for", async () => {
    const user = userEvent.setup();
    const controller = renderFlow();

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    // No size to pick and none to name: the button used to read "Spawn in a terminal at 120 × 36"
    // because the size was fixed for the life of the binding and this was the last chance to
    // notice it. The terminal fits the pane it opens in now.
    await user.click(screen.getByRole("button", { name: /Spawn in a terminal/ }));

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { mode: "pty" },
      "m-1",
    );
  });

  it.skipIf(PTY_GATED)("reverts to chat when the vendor is switched to one with no pty adapter", async () => {
    const user = userEvent.setup();
    const controller = renderFlow();

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByLabelText(/vendor/i));
    await user.click(await screen.findByText("codex"));

    /**
     * The radio has to *follow*, not merely be ignored at send time. `effectiveSpawnInterface` is
     * applied in render as well as in the args for exactly this reason: reconciling it in an effect
     * would leave one render where the control says "Terminal + chat" and the outgoing args say
     * otherwise - and that is the render the user clicks Spawn in.
     */
    expect(screen.getByRole("radio", { name: "Chat" }).getAttribute("aria-checked")).toBe("true");
    expect((screen.getByRole("radio", { name: "Terminal + chat" }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("note", { name: "terminal unavailable for vendor" }).textContent)
      .toMatch(/Only Claude can run in a terminal/i);

    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "codex", {}, "m-1");
  });

  /**
   * The **checkout** branch, which merges the mode args into a populated object rather than an empty one.
   *
   * Found by review: every other terminal test goes through the plain-project branch, whose args are
   * `{ ...modeArgs() }` alone - so deleting the spread from *this* branch left the entire suite, unit and
   * end-to-end, green. Two merge sites means two tests.
   */
  it.skipIf(PTY_GATED)("merges the mode args alongside a checkout's own, without displacing them", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    const controller = makeController();
    const checkout = {
      checkoutId: "c-1",
      projectId: "org-p-1",
      machineId: "m-remote",
      path: "/remote/notes",
      daemonProjectId: "p-2",
      createdAt: "2026-08-10T00:00:00.000Z",
    };
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-remote"
          entryName="notes"
          paths={[pathOption(plainProject, checkout)]}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByRole("button", { name: /Spawn in a terminal/ }));

    // The checkout's own keys survive, and the mode key arrives beside them - neither clobbers the other.
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { checkoutId: "c-1", orgProjectId: "org-p-1", mode: "pty" },
      "m-remote",
    );
  });

  /**
   * The third merge site: "New path…", which registers a daemon project and a checkout and *then*
   * spawns. Its own test because it is a different call site with its own object literal, and the review
   * point applies to it identically.
   */
  it.skipIf(PTY_GATED)("carries the mode args through the browse-and-create path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    store.getState().setMachines([localRow]);
    const controller = makeController();
    (controller.addDaemonProject as ReturnType<typeof vi.fn>).mockResolvedValue({ projectId: "p-new", path: "/picked" });
    (controller.browseRoots as ReturnType<typeof vi.fn>).mockResolvedValue({
      home: "/picked", roots: [{ name: "picked", path: "/picked" }], separator: "/",
    });
    (controller.browseDir as ReturnType<typeof vi.fn>).mockResolvedValue({
      machineId: "m-1", path: "/picked", parent: null, entries: [],
    });
    (controller.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValue({
      checkoutId: "c-new", projectId: "org-p-9", machineId: "m-1", path: "/picked",
      daemonProjectId: "p-new", createdAt: "2026-08-10T00:00:00.000Z",
    });
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-1"
          entryName="notes"
          paths={[pathOption(plainProject)]}
          orgProject={orgProject}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByRole("button", { name: /New path/ }));
    /*
      Driven through `PathPicker`'s own Select button rather than by calling the handler: this branch only
      runs after the picker resolves, and a test that skipped the picker would not be exercising the path
      the user takes. `browseDir` is stubbed above to land the picker on `/picked`.
    */
    const select = await screen.findByRole("button", { name: "Select" });
    await user.click(select);

    /*
      The picker no longer spawns on its own. What it returns becomes the selected path, and the two
      registration writes happen on Spawn - so the vendor and the interface that are sent are the
      ones on screen when the reader agreed to them, rather than whatever the dialog happened to be
      showing when a directory was double-clicked.
    */
    expect(screen.getByLabelText("path").textContent).toContain("/picked");
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Spawn in a terminal/ }));

    await vi.waitFor(() => {
      expect(controller.spawnTo).toHaveBeenCalledWith(
        { kind: "project", projectId: "p-new" },
        "claude",
        { checkoutId: "c-new", orgProjectId: "org-p-9", mode: "pty" },
        "m-1",
      );
    });
  });
});

/**
 * **Spawn, gated on whether the target machine can run the vendor at all.**
 *
 * The dialog has known this since #49 - it disables the Terminal radio and states the reason in the
 * daemon's own words - and then offered a live Spawn button underneath, which sent the spawn the
 * paragraph above it had just said would be refused. The daemon answered with the same refusal a few
 * seconds later and none of the sentences.
 *
 * Four machines, because the shapes are genuinely different on the wire and only one of them is the
 * one everybody fixtures: a local daemon carries `unavailable` with the resolver's message, a relay
 * machine carries `capabilities` and nothing else (`VendorUnavailable` is `daemon.info`-only), and a
 * machine that has simply not answered yet looks like a machine that runs nothing. Gating on the
 * third would disable Spawn on every healthy install for the window before `daemon.info.result`
 * lands, which is a worse failure than the one being fixed - so it has a test of its own.
 */
describe("SpawnFlow (vendor unavailable on the target machine)", () => {
  function renderOn(machine: MachineRow, controller = makeController()): Controller {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    store.getState().setMachines([machine]);
    render(<AppProvider value={{ store, controller }}><SpawnFlow machineId="m-1" entryName="notes" paths={[pathOption(plainProject)]} onClose={vi.fn()} /></AppProvider>);
    return controller;
  }

  const row = (over: Partial<MachineRow> = {}): MachineRow => ({
    machineId: "m-1", name: "Studio Workstation", online: true, lastSeenAt: "2026-06-24T08:00:00Z",
    capabilities: [], ...over,
  });

  const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, "
    + "or set CADRE_CLAUDE_PATH to the full path of the executable.";

  it.skipIf(PTY_GATED)("disables Spawn, and says so at the button, when the local daemon named the vendor", () => {
    const controller = renderOn(row({
      capabilities: ["codex"],
      adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }));

    const button = screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    // ...and the reason is reachable *from the button*, not only from the note three rows above it:
    // a disabled button takes no hover, carries no title and is out of the tab order, so without
    // this association the explanation exists only for readers who happen to look below it.
    const note = screen.getByRole("note", { name: "spawn unavailable, no usable cli" });
    /*
      **Both** notes, because the cause is in the other one. This note states the consequence and
      leaves the daemon's sentence to the Interface note (see below), so a reader who follows only
      the button would otherwise hear that the spawn would be refused and nothing about the install
      that would fix it. `aria-describedby` takes a list; the sighted reader gets the same by
      looking up.
    */
    const above = screen.getByRole("note", { name: "terminal unavailable, no usable cli" });
    expect(button.getAttribute("aria-describedby")).toBe(`${note.id} ${above.id}`);
    // The machine by name, because this dialog spawns onto a checkout's machine as readily as the
    // local one and "this machine" is wrong for every relay target.
    expect(note.textContent).toMatch(/Studio Workstation cannot run Claude/i);

    /*
      **The daemon's sentence is on screen once**, and this assertion exists because the first render
      of this fix put it there twice - all five lines of it, under Interface and again under Run in,
      inside a dialog 360px wide. Two identical paragraphs read as a bug in the app rather than a
      fact about the machine, so the note at the button states the consequence and leaves the cause
      to the one place that was already carrying it.
    */
    expect(screen.getByRole("note", { name: "terminal unavailable, no usable cli" }).textContent).toContain(said);
    expect(note.textContent).not.toContain(said);

    // The click that used to reach the daemon reaches nothing.
    fireEvent.click(button);
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  /**
   * The relay shape: `capabilities` says *that*, and there is no `unavailable` to say *why*, because
   * the protocol does not carry it off the machine (`VendorUnavailable` is `daemon.info` only). The
   * gate still has to close - it is the same refusal - and nothing may be invented in place of the
   * sentence the daemon did not send.
   */
  it.skipIf(PTY_GATED)("disables Spawn for a machine that enumerated its vendors and left this one out", () => {
    renderOn(row({ capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }] }));

    expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(true);
    const note = screen.getByRole("note", { name: "spawn unavailable, no usable cli" });
    expect(note.textContent).toMatch(/Studio Workstation cannot run Claude/i);
    expect(note.textContent).not.toContain(said);
    // The fixes are still stated, from facts the resolvers own rather than a paraphrase of a search
    // this client did not perform - by the note that is already there for this vendor.
    expect(screen.getByRole("note", { name: "terminal unavailable, no usable cli" }).textContent)
      .toMatch(/CADRE_CLAUDE_PATH/);
  });

  /**
   * **The refusal following the vendor select.**
   *
   * The interface note above says the machine cannot run the vendor for `claude` and for `codex` alike
   * now, and that is a change: `codex` used to get the *vendor* sentence there ("Only Claude can run in
   * a terminal"), which was about terminals and said nothing about whether this machine had Codex - so
   * the note at the button had to carry the whole reason itself. D9 emptied the vendor table,
   * `cli-missing` was ungated to keep the daemon's sentence on screen at all, and both vendors now
   * reach it. What still has to hold is that the reason is reachable *from the button* and that the
   * daemon's paragraph appears exactly once.
   */
  it("follows the vendor select, and points at the note that explains the refusal", async () => {
    const user = userEvent.setup();
    const controller = renderOn(row({
      capabilities: ["claude"],
      adapters: [{ vendor: "claude", mode: "pty" }],
      unavailable: [{ vendor: "codex", reason: "Codex CLI was not found on PATH (looked for codex.exe)." }],
    }));

    // Claude runs here, so the button is live before the switch - this is not a dialog that refuses
    // everything.
    expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(false);

    await user.click(screen.getByLabelText(/vendor/i));
    await user.click(await screen.findByText("codex"));

    const button = screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const note = screen.getByRole("note", { name: "spawn unavailable, no usable cli" });
    expect(note.textContent).toMatch(/Studio Workstation cannot run Codex/i);
    /*
      The daemon's paragraph is on screen once, in the interface note, and the button points at it.
      This used to assert the opposite arrangement - the whole reason *here*, and no interface note at
      all - which was right while `codex` could not reach the `cli-missing` arm. What the assertion
      protects is unchanged and is why it is two-sided: one copy of the paragraph, and a screen reader
      that follows only the disabled button still hears the fix.
    */
    const above = screen.getByRole("note", { name: "terminal unavailable, no usable cli" });
    expect(above.textContent).toContain("Codex CLI was not found on PATH");
    expect(note.textContent).not.toContain("Codex CLI was not found on PATH");
    expect(button.getAttribute("aria-describedby")).toBe(`${note.id} ${above.id}`);
    fireEvent.click(button);
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  /**
   * The same vendor across a relay, where the daemon's sentence does not travel - so the fallback has
   * to name the executable and the variable itself, from facts the resolvers own rather than from a
   * search this client did not perform.
   *
   * It reads that fallback off the interface note now rather than off the button's, for the reason
   * given two tests up: with `cli-missing` ungated, `codex` reaches the same arm `claude` does, and the
   * cause belongs to whichever note is carrying it - once.
   */
  it("names the codex executable and its path variable when no reason crossed the relay", async () => {
    const user = userEvent.setup();
    renderOn(row({ capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "pty" }] }));

    await user.click(screen.getByLabelText(/vendor/i));
    await user.click(await screen.findByText("codex"));

    expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByRole("note", { name: "spawn unavailable, no usable cli" }).textContent)
      .toMatch(/Studio Workstation cannot run Codex/i);
    const above = screen.getByRole("note", { name: "terminal unavailable, no usable cli" });
    expect(above.textContent).toMatch(/codex/);
    expect(above.textContent).toMatch(/CADRE_CODEX_PATH/);
  });

  /**
   * **Silence is not a refusal**, and this is the test that stops the fix being worse than the bug.
   *
   * `capabilities` is `[]` on three quite different machines: one that runs nothing, one whose
   * daemon predates the probe (`MachineInfo` defaults the field to `[]` on the wire), and the local
   * row in the window between `connectLocal` seeding it and `daemon.info.result` landing. A gate
   * that read `[]` as "runs nothing" would put a dead Spawn button in front of every healthy install
   * for that window, and there would be no sentence anywhere that could honestly explain it.
   */
  it("still spawns on a machine that has not said what it can run", () => {
    const controller = renderOn(row());

    const button = screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    expect(screen.queryByRole("note", { name: "spawn unavailable, no usable cli" })).toBeNull();
    fireEvent.click(button);
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {}, "m-1");
  });

  /**
   * The other button that spawns. "New path…" registers a daemon project and a checkout and
   * *then* calls `spawnTo`, so leaving it live would reach the same refusal after two writes that
   * cannot be undone - and it is a separate `disabled` expression, which is exactly how the Spawn
   * gate came to be missing in the first place.
   */
  it("disables the browse-and-spawn path for the same reason", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    store.getState().setMachines([row({ capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }] })]);
    render(
      <AppProvider value={{ store, controller: makeController() }}>
        <SpawnFlow
          machineId="m-1"
          entryName="notes"
          paths={[pathOption(plainProject)]}
          orgProject={orgProject}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    const browse = screen.getByRole("button", { name: /New path/ }) as HTMLButtonElement;
    expect(browse.disabled).toBe(true);
    // Described as well as disabled - the same association the Spawn button gets, because a screen
    // reader that lands here does not get the other button's description for free.
    expect(browse.getAttribute("aria-describedby"))
      .toContain(screen.getByRole("note", { name: "spawn unavailable, no usable cli" }).id);
  });

  /**
   * **The picker outlives the click that opened it**, and this path writes before it spawns.
   *
   * Disabling the button that opens it is not the whole gate: what the picker returns leads to
   * `spawn()` registering a daemon project and creating a checkout - neither undone by the refusal
   * that follows - and the roster can move in between. A machine reconnecting, or a
   * `daemon.info.result` landing on a row that had said nothing yet, both arrive as ordinary state
   * updates while the picker is open.
   *
   * Found by review, not by use: the first version of this fix checked availability in render only,
   * so a picker opened one frame earlier still had a live Select.
   */
  it("takes the open path picker away when the target stops being able to run the vendor", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    // Says nothing yet, so the dialog gives it the benefit of the doubt and Browse is live.
    store.getState().setMachines([row()]);
    const controller = makeController();
    (controller.browseRoots as ReturnType<typeof vi.fn>).mockResolvedValue({
      home: "/picked", roots: [{ name: "picked", path: "/picked" }], separator: "/",
    });
    (controller.browseDir as ReturnType<typeof vi.fn>).mockResolvedValue({
      machineId: "m-1", path: "/picked", parent: null, entries: [],
    });
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-1"
          entryName="notes"
          paths={[pathOption(plainProject)]}
          orgProject={orgProject}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: /New path/ }));
    expect(await screen.findByRole("button", { name: "Select" })).toBeDefined();

    // ...and now the daemon answers.
    store.getState().setMachines([row({ capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }] })]);

    await vi.waitFor(() => {
      expect(screen.queryByRole("button", { name: "Select" })).toBeNull();
    });
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.createCheckout).not.toHaveBeenCalled();
    expect(screen.getByRole("note", { name: "spawn unavailable, no usable cli" })).toBeDefined();
  });
});

/**
 * The Permissions select, and why there is not one.
 *
 * It offered `prompt` / `allow` and sent the choice as `args.permissionMode` - on the **checkout**
 * branches only. The daemon passes the key through untouched and the Claude adapter spreads it into
 * the SDK's `query` options, which turns it into `--permission-mode <value>`. Neither value is one
 * the CLI accepts. Measured through that exact path:
 *
 *     Claude Code process exited with code 1. stderr: error: option '--permission-mode <mode>'
 *     argument 'prompt' is invalid. Allowed choices are acceptEdits, auto, bypassPermissions,
 *     default, dontAsk, plan.
 *
 * So this is not the usual "a setting that quietly does nothing": a `claude` chat spawn into a relay
 * checkout died at startup, and only into a checkout - which is why it survived. (A `codex` spawn was
 * unharmed, because nothing on that path reads the key at all: `CodexAppServerSession.init` sends
 * `approvalPolicy: "on-request"` literally.) `SpawnFlow`'s header records why no value replaces it.
 *
 * Two assertions, because either alone can pass while the bug is live: a control could be removed
 * from the dialog while the key was still hard-coded into the args, and the key could be removed
 * while the control stayed on screen offering a choice with no effect at all.
 */
describe("SpawnFlow (no permission mode)", () => {
  const checkout = {
    checkoutId: "c-1",
    projectId: "org-p-1",
    machineId: "m-remote",
    path: "/remote/notes",
    daemonProjectId: "p-2",
    createdAt: "2026-08-10T00:00:00.000Z",
  };

  function renderCheckoutFlow(): Controller {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    const controller = makeController();
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-remote"
          entryName="notes"
          paths={[pathOption(plainProject, checkout)]}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );
    return controller;
  }

  // "neither value it offered", not "no permission mode is deliverable": `acceptEdits` and `plan`
  // are real and would reach the CLI. These two labels simply were not among them.
  it.skipIf(PTY_GATED)("offers no Permissions control, because neither value it offered was one the CLI accepts", () => {
    renderCheckoutFlow();
    // The vendor select is still there, so this is not asserting an unrendered dialog.
    expect(screen.getByLabelText(/vendor/i)).toBeDefined();
    expect(screen.queryByLabelText(/permissions/i)).toBeNull();
  });

  it("sends no permissionMode on the checkout branch, where the invalid value used to kill the spawn", () => {
    const controller = renderCheckoutFlow();
    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));

    const args = (controller.spawnTo as ReturnType<typeof vi.fn>).mock.calls[0]![2] as Record<string, unknown>;
    expect(Object.keys(args)).not.toContain("permissionMode");
    // ...and the branch still carries what it is actually for.
    expect(args).toEqual({ checkoutId: "c-1", orgProjectId: "org-p-1" });
  });

  it("sends no permissionMode through the browse-and-create path either", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    store.getState().setMachines([localRow]);
    const controller = makeController();
    (controller.addDaemonProject as ReturnType<typeof vi.fn>).mockResolvedValue({ projectId: "p-new", path: "/picked" });
    (controller.browseRoots as ReturnType<typeof vi.fn>).mockResolvedValue({
      home: "/picked", roots: [{ name: "picked", path: "/picked" }], separator: "/",
    });
    (controller.browseDir as ReturnType<typeof vi.fn>).mockResolvedValue({
      machineId: "m-1", path: "/picked", parent: null, entries: [],
    });
    (controller.createCheckout as ReturnType<typeof vi.fn>).mockResolvedValue({
      checkoutId: "c-new", projectId: "org-p-9", machineId: "m-1", path: "/picked",
      daemonProjectId: "p-new", createdAt: "2026-08-10T00:00:00.000Z",
    });
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-1"
          entryName="notes"
          paths={[pathOption(plainProject)]}
          orgProject={orgProject}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: /New path/ }));
    await user.click(await screen.findByRole("button", { name: "Select" }));
    await user.click(screen.getByRole("button", { name: /^spawn$/i }));

    await vi.waitFor(() => {
      expect(controller.spawnTo).toHaveBeenCalledWith(
        { kind: "project", projectId: "p-new" },
        "claude",
        { checkoutId: "c-new", orgProjectId: "org-p-9" },
        "m-1",
      );
    });
  });
});

/**
 * **The path is a property of the session, not of the project.**
 *
 * A relay project is a name (`createOrgProject` takes no path), so the dialog is where a directory is
 * chosen: from what the target machine already holds, and - on a machine this user owns - from the
 * filesystem. The spawn then registers whatever is missing on the way, which is why these cases
 * assert on the *writes* as much as on the spawn: a checkout that a machine has never registered
 * needs a daemon project and must not acquire a second checkout record.
 */
describe("SpawnFlow (path chosen per session)", () => {
  const registered = {
    checkoutId: "c-a", projectId: "org-p-9", machineId: "m-1", path: "/notes",
    daemonProjectId: "p-2", createdAt: "2026-08-10T00:00:00.000Z",
  };
  /** Named by the relay, never registered on the machine - so it has no `ProjectInfo` behind it. */
  const unregistered = {
    checkoutId: "c-b", projectId: "org-p-9", machineId: "m-1", path: "/second",
    daemonProjectId: null, createdAt: "2026-08-10T00:00:00.000Z",
  };

  function renderPaths(controller = makeController()): Controller {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    store.getState().setMachines([localRow]);
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-1"
          entryName="notes"
          paths={[pathOption(plainProject, registered), { path: "/second", checkout: unregistered }]}
          orgProject={orgProject}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );
    return controller;
  }

  it("spawns into the first path with no writes, because nothing is missing there", () => {
    const controller = renderPaths();

    expect(screen.getByLabelText("path").textContent).toContain("/notes");
    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));

    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.createCheckout).not.toHaveBeenCalled();
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { checkoutId: "c-a", orgProjectId: "org-p-9" },
      "m-1",
    );
  });

  /**
   * The gap `indexOrg` leaves: it attaches a checkout to a project entry only when the checkout has a
   * `daemonProjectId` *and* the machine reported that project, so a checkout the relay knows about and
   * the machine has not registered reaches this dialog with no `ProjectInfo`. It is still a path a
   * session can run in - it just needs registering first, and it keeps the checkout it already has.
   */
  it("registers the daemon project for a checkout the machine never reported, and reuses the checkout", async () => {
    const user = userEvent.setup();
    const controller = makeController();
    (controller.addDaemonProject as ReturnType<typeof vi.fn>).mockResolvedValue({ projectId: "p-new", path: "/second" });
    renderPaths(controller);

    await user.click(screen.getByLabelText("path"));
    await user.click(await screen.findByText("/second"));
    // No daemon project behind this path, so there are no vcs capabilities to ask about a worktree.
    expect(screen.queryByLabelText(/run in/i)).toBeNull();
    await user.click(screen.getByRole("button", { name: /^spawn$/i }));

    await vi.waitFor(() => {
      expect(controller.spawnTo).toHaveBeenCalledWith(
        { kind: "project", projectId: "p-new" },
        "claude",
        { checkoutId: "c-b", orgProjectId: "org-p-9" },
        "m-1",
      );
    });
    expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "/second");
    expect(controller.createCheckout).not.toHaveBeenCalled();
  });

  /**
   * Browsing to a directory that is already on the list is an ordinary way to arrive at it - the
   * picker opens *at* the chosen path - so it selects that entry rather than adding a second one.
   * Appending it anyway put two items with the same value in the select, and the one the reader then
   * picked was the registered checkout while the dialog believed it was holding a brand-new path.
   */
  it("selects a listed path the picker lands on again instead of offering it twice", async () => {
    const user = userEvent.setup();
    const controller = makeController();
    (controller.browseRoots as ReturnType<typeof vi.fn>).mockResolvedValue({
      home: "/notes", roots: [{ name: "notes", path: "/notes" }], separator: "/",
    });
    (controller.browseDir as ReturnType<typeof vi.fn>).mockResolvedValue({
      machineId: "m-1", path: "/notes", parent: null, entries: [],
    });
    renderPaths(controller);

    await user.click(screen.getByRole("button", { name: /New path/ }));
    await user.click(await screen.findByRole("button", { name: "Select" }));

    await user.click(screen.getByLabelText("path"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["/notes", "/second"]);
    await user.keyboard("{Escape}");

    // And it is still the *registered* path, so the spawn writes nothing.
    await user.click(screen.getByRole("button", { name: /^spawn$/i }));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.createCheckout).not.toHaveBeenCalled();
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { checkoutId: "c-a", orgProjectId: "org-p-9" },
      "m-1",
    );
  });

  /**
   * The registering write is gated at the *write*, not only at the control that leads to it.
   *
   * A path with neither a checkout nor a daemon project behind it is one only the picker produces, and
   * the picker is offered on machines this user owns. Ownership is asked of the relay, so the answer
   * can arrive - or change - after the option is in hand; a dialog holding such a path on a machine
   * that is not this user's must not register a directory there whatever route the option took.
   */
  it("will not register a path nobody knows about on a machine this user does not own", async () => {
    const store = createSessionStore();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1",
      publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: "Owner",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setMachines([{ ...localRow, machineId: "m-remote", name: "Ada's Laptop" }], server.serverId);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      return { ok: false, status: 401, json: async () => ({}), text: async () => "" };
    }) as unknown as typeof fetch;
    const controller = makeController();

    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow
          machineId="m-remote"
          entryName="notes"
          paths={[{ path: "/orphan" }]}
          orgProject={orgProject}
          onClose={vi.fn()}
          fetchImpl={fetchImpl}
        />
      </AppProvider>,
    );

    // The path is selectable - it is on the list this dialog was handed - and spawning it is not.
    expect(screen.getByLabelText("path").textContent).toContain("/orphan");
    await vi.waitFor(() => {
      expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(true);
    });
    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));
    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.spawnTo).not.toHaveBeenCalled();
  });

  /** Requirement 4: on your own machine the filesystem is offered beside the list. */
  it("offers a new path on a machine this user owns", () => {
    const store = createSessionStore();
    store.getState().setMachines([localRow]);
    render(
      <AppProvider value={{ store, controller: makeController() }}>
        <SpawnFlow machineId="m-1" entryName="notes" paths={[]} orgProject={orgProject} onClose={vi.fn()} />
      </AppProvider>,
    );

    expect(screen.getByRole("button", { name: /New path/ })).toBeDefined();
    expect(screen.getByText(/Nothing is checked out on Studio Workstation/)).toBeDefined();
    // Nothing to spawn into *yet* - the offer above is what changes that.
    expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  /**
   * The other half of requirement 4, and the one that has to fail closed: on somebody else's machine
   * the list is the whole offer. The relay conceals "not yours" as a 401, so this is what that reads
   * as - and it says which of the two reasons it is rather than showing a dead button.
   */
  it("says only the owner can add a path on a machine this user does not own", async () => {
    const store = createSessionStore();
    const server: JoinedServer = {
      serverId: "http://relay.test#u-1", relayUrl: "http://relay.test", userId: "u-1",
      publicKey: kp.publicKey, secretKey: kp.secretKey, displayName: "Owner",
    };
    store.getState().addServer(server);
    store.getState().ensureContextForServer(server);
    store.getState().setActiveScope({ contextId: server.serverId });
    store.getState().setMachines([{ ...localRow, machineId: "m-remote", name: "Ada's Laptop" }], server.serverId);
    const fetchImpl = vi.fn(async (url: string) => {
      if (url.endsWith("/auth/challenge")) {
        return { ok: true, status: 200, json: async () => ({ challengeId: "c-1", nonce: b64(new Uint8Array(32)) }) };
      }
      if (url.endsWith("/auth/verify")) return { ok: true, status: 200, json: async () => ({ token: "tok-1" }) };
      return { ok: false, status: 401, json: async () => ({}), text: async () => "" };
    }) as unknown as typeof fetch;

    render(
      <AppProvider value={{ store, controller: makeController() }}>
        <SpawnFlow
          machineId="m-remote"
          entryName="notes"
          paths={[]}
          orgProject={orgProject}
          onClose={vi.fn()}
          fetchImpl={fetchImpl}
        />
      </AppProvider>,
    );

    await screen.findByText(/only that machine's owner can add a path there/);
    expect(screen.queryByRole("button", { name: /New path/ })).toBeNull();
    expect((screen.getByRole("button", { name: /^spawn$/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});
