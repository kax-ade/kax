import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SpawnFlow } from "./SpawnFlow.js";

function makeController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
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
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
  };
}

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

describe("SpawnFlow (VCS project)", () => {
  it("spawns into a new worktree from the project's defaultRef by default", () => {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [gitProject] });
    store.getState().applyEvent({ type: "worktree.list.result", projectId: "p-1", worktrees: [wt] });
    const controller = makeController();
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);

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
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={gitProject} onClose={vi.fn()} /></AppProvider>);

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
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={plainProject} onClose={vi.fn()} /></AppProvider>);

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
 * a user actually reaches (`ProjectSwitcher` -> `SpawnButton` -> here), which is why the choice has to
 * work *here* and not only in the sidebar.
 */
describe("SpawnFlow (interface choice)", () => {
  function renderFlow(controller = makeController()) {
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
    render(<AppProvider value={{ store, controller }}><SpawnFlow project={plainProject} onClose={vi.fn()} /></AppProvider>);
    return controller;
  }

  it("is born in chat by default, sending no mode - the pre-existing default, unchanged", () => {
    const controller = renderFlow();
    expect(screen.getByRole("radio", { name: "Chat" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: /^spawn$/i }));
    expect(controller.spawnTo).toHaveBeenCalledWith({ kind: "project", projectId: "p-2" }, "claude", {}, "m-1");
  });

  it("sends mode pty with the chosen size when a terminal is asked for", async () => {
    const user = userEvent.setup();
    const controller = renderFlow();

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByRole("radio", { name: /120 × 36/ }));
    // The button names what it is about to fix for the life of the binding (§7.3).
    await user.click(screen.getByRole("button", { name: /Spawn in a terminal at 120 × 36/ }));

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { mode: "pty", cols: 120, rows: 36 },
      "m-1",
    );
  });

  it("reverts to chat when the vendor is switched to one with no pty adapter", async () => {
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
  it("merges the mode args alongside a checkout's own, without displacing them", async () => {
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
        <SpawnFlow project={plainProject} checkout={checkout} onClose={vi.fn()} />
      </AppProvider>,
    );

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByRole("radio", { name: /100 × 30/ }));
    await user.click(screen.getByRole("button", { name: /Spawn in a terminal at 100 × 30/ }));

    // The checkout's own keys survive, and the mode keys arrive beside them - neither clobbers the other.
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-2" },
      "claude",
      { checkoutId: "c-1", orgProjectId: "org-p-1", mode: "pty", cols: 100, rows: 30 },
      "m-remote",
    );
  });

  /**
   * The third merge site: "Browse new path…", which registers a daemon project and a checkout and *then*
   * spawns. Its own test because it is a different call site with its own object literal, and the review
   * point applies to it identically.
   */
  it("carries the mode args through the browse-and-create path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [plainProject] });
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
    const orgProject = {
      projectId: "org-p-9", workspaceId: "w-1", name: "notes",
      createdAt: "2026-08-10T00:00:00.000Z", checkouts: [],
    };
    render(
      <AppProvider value={{ store, controller }}>
        <SpawnFlow project={plainProject} orgProject={orgProject} onClose={vi.fn()} />
      </AppProvider>,
    );

    await user.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    await user.click(screen.getByRole("radio", { name: /120 × 36/ }));
    await user.click(screen.getByRole("button", { name: /Browse new path/ }));
    /*
      Driven through `PathPicker`'s own Select button rather than by calling the handler: this branch only
      runs after the picker resolves, and a test that skipped the picker would not be exercising the path
      the user takes. `browseDir` is stubbed above to land the picker on `/picked`.
    */
    const select = await screen.findByRole("button", { name: "Select" });
    await user.click(select);

    await vi.waitFor(() => {
      expect(controller.spawnTo).toHaveBeenCalledWith(
        { kind: "project", projectId: "p-new" },
        "claude",
        { checkoutId: "c-new", orgProjectId: "org-p-9", mode: "pty", cols: 120, rows: 36 },
        "m-1",
      );
    });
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
        <SpawnFlow project={plainProject} checkout={checkout} onClose={vi.fn()} />
      </AppProvider>,
    );
    return controller;
  }

  // "neither value it offered", not "no permission mode is deliverable": `acceptEdits` and `plan`
  // are real and would reach the CLI. These two labels simply were not among them.
  it("offers no Permissions control, because neither value it offered was one the CLI accepts", () => {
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
          project={plainProject}
          orgProject={{
            projectId: "org-p-9", workspaceId: "w-1", name: "notes",
            createdAt: "2026-08-10T00:00:00.000Z", checkouts: [],
          }}
          onClose={vi.fn()}
        />
      </AppProvider>,
    );

    await user.click(screen.getByRole("button", { name: /Browse new path/ }));
    await user.click(await screen.findByRole("button", { name: "Select" }));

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
