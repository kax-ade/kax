import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { pathOption } from "../session-list.js";
import type { DraftChat } from "../../store/drafts.js";
import {
  draftBlocker,
  draftTarget,
  folderHasIsolation,
  folderOptions,
  machineFolderGroups,
  modelArgs,
  resolveModel,
  resolveRunIn,
  selectedFolder,
  sendDraft,
} from "./draftSpawn.js";

const gitProject: ProjectInfo = {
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
};

const plainProject: ProjectInfo = {
  ...gitProject,
  projectId: "p-2",
  name: "notes",
  path: "C:/work/notes",
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none", branches: false, aheadBehind: false,
      merge: false, fileStatus: false, stage: false, needsConnection: false,
    },
  },
  defaultRef: undefined,
};

const checkout = {
  checkoutId: "co-1",
  projectId: "org-1",
  machineId: "m-1",
  path: "C:/work/cadre",
  daemonProjectId: null,
  createdAt: "2026-08-10T00:00:00.000Z",
};

const orgProject = {
  projectId: "org-1", workspaceId: "ws-1", name: "cadre",
  createdAt: "2026-08-10T00:00:00.000Z", checkouts: [checkout],
};

function draft(over: Partial<DraftChat> = {}): DraftChat {
  return { machineId: "m-1", ...over };
}

function stub() {
  return {
    addDaemonProject: vi.fn(async () => ({ projectId: "p-new", path: "C:/picked" })),
    createCheckout: vi.fn(async () => ({ checkoutId: "co-new" })),
    spawnTo: vi.fn(),
  };
}

describe("draftBlocker", () => {
  it("names the strip's controls left to right, then the message", () => {
    const base = { folder: undefined, model: undefined, vendorAvailable: true, text: "" };
    expect(draftBlocker(draft(), base)).toBe("folder");
    expect(draftBlocker(draft({ path: gitProject.path }), { ...base, folder: pathOption(gitProject) }))
      .toBe("provider");
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude" }),
      { ...base, folder: pathOption(gitProject) },
    )).toBe("model");
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { ...base, folder: pathOption(gitProject), model: "default" },
    )).toBe("text");
  });

  /**
   * The **resolved** model, not `draft.model`, and this is the case that proves it matters: a draft
   * that names a model the chosen provider does not offer is a control the strip draws as unset, so
   * Send has to agree. Reading `draft.model` left Send live over a blank control and passed the other
   * vendor's id straight through.
   */
  it("reports a model the provider does not offer as no model", () => {
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "codex", model: "claude-opus-4-6" }),
      { folder: pathOption(gitProject), model: undefined, vendorAvailable: true, text: "go" },
    )).toBe("model");
  });

  it("is undefined - Send live - only once all four exist", () => {
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { folder: pathOption(gitProject), model: "default", vendorAvailable: true, text: "do the thing" },
    )).toBeUndefined();
  });

  /** Whitespace is not a message. A composer that sent `"   "` would start a turn saying nothing. */
  it("treats blank text as no text", () => {
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { folder: pathOption(gitProject), model: "default", vendorAvailable: true, text: "  \n " },
    )).toBe("text");
  });

  /**
   * The one blocker that outranks the unset controls, because it is the only one choosing a folder
   * cannot fix - and telling somebody to pick a folder for a spawn that would be refused anyway is a
   * wasted step.
   */
  it("reports an unrunnable provider before anything else", () => {
    expect(draftBlocker(draft({ vendor: "claude" }), { folder: undefined, model: undefined, vendorAvailable: false, text: "" }))
      .toBe("unavailable");
  });

  /** No vendor chosen is not an unavailable vendor: there is nothing yet for the machine to refuse. */
  it("does not report unavailable before a provider is chosen", () => {
    expect(draftBlocker(draft(), { folder: undefined, model: undefined, vendorAvailable: false, text: "" })).toBe("folder");
  });

  /**
   * A path whose project has since been unregistered is a selection with nothing behind it. Read from
   * the resolved folder rather than from `draft.path`, or Send would have nowhere to run.
   */
  it("reports a folder whose project has gone as no folder", () => {
    expect(draftBlocker(
      draft({ path: "C:/gone", vendor: "claude", model: "default" }),
      { folder: undefined, model: "default", vendorAvailable: true, text: "hi" },
    )).toBe("folder");
  });
});

describe("folderOptions", () => {
  it("lists the active project's paths and every other folder the machine has registered", () => {
    const options = folderOptions([pathOption(gitProject)], [gitProject, plainProject]);
    expect(options.map((option) => option.path)).toEqual([gitProject.path, plainProject.path]);
  });

  /**
   * The host entry wins, and it has to: it carries the org checkout, and dropping that would make the
   * spawn register a second one over the same directory.
   */
  it("keeps the host entry when both sources name one folder, differing only in case", () => {
    const options = folderOptions(
      [{ path: "c:\\work\\cadre\\", checkout }],
      [gitProject],
    );
    expect(options).toHaveLength(1);
    expect(options[0]!.checkout).toBe(checkout);
  });
});

describe("selectedFolder", () => {
  it("matches through normalization, so a stored path spelt either way still resolves", () => {
    const options = folderOptions([], [gitProject]);
    expect(selectedFolder(options, "c:/work/cadre/")?.project).toBe(gitProject);
    expect(selectedFolder(options, undefined)).toBeUndefined();
    expect(selectedFolder(options, "C:/work/elsewhere")).toBeUndefined();
  });
});

describe("folderHasIsolation", () => {
  it("is true only for a daemon project whose VCS can isolate", () => {
    expect(folderHasIsolation(pathOption(gitProject))).toBe(true);
    expect(folderHasIsolation(pathOption(plainProject))).toBe(false);
    // A checkout this machine has never registered has no `capabilities` to ask.
    expect(folderHasIsolation({ path: checkout.path, checkout })).toBe(false);
    expect(folderHasIsolation(undefined)).toBe(false);
  });
});

describe("draftTarget", () => {
  it("cuts a new worktree from the project's defaultRef by default", () => {
    expect(draftTarget("p-1", gitProject, undefined)).toEqual({
      kind: "worktree.new", projectId: "p-1", base: "main",
    });
  });

  it("omits the base when the project has named no default ref", () => {
    expect(draftTarget("p-1", { ...gitProject, defaultRef: undefined }, "worktree.new"))
      .toEqual({ kind: "worktree.new", projectId: "p-1" });
  });

  it("decodes `worktree.existing:<id>` as SpawnFlow encoded it", () => {
    expect(draftTarget("p-1", gitProject, "worktree.existing:w-9"))
      .toEqual({ kind: "worktree.existing", worktreeId: "w-9" });
  });

  it("runs in the directory itself for a project with no isolation, whatever runIn says", () => {
    expect(draftTarget("p-2", plainProject, "worktree.new")).toEqual({ kind: "project", projectId: "p-2" });
    expect(draftTarget("p-2", undefined, "worktree.new")).toEqual({ kind: "project", projectId: "p-2" });
  });
});

/**
 * The two resolvers that keep the strip and Send from disagreeing.
 *
 * A draft is durable and everything it names can go away underneath it. Both answer "unset" rather
 * than "the stored value" for something that no longer exists, because unset is what the control is
 * already showing - and a Send that disagreed with the control sent a dead id to be refused by a
 * process rather than by the control that chose it.
 */
describe("resolveRunIn", () => {
  const worktree: WorktreeInfo = {
    worktreeId: "w-1", projectId: "p-1", ref: "main", path: "C:/work/cadre", isPrimary: true,
    status: { state: "clean", changedFiles: 0 }, lastActivityAt: "2026-08-10T00:00:00.000Z",
  };

  it("keeps a worktree that still exists", () => {
    expect(resolveRunIn("worktree.existing:w-1", [worktree])).toBe("worktree.existing:w-1");
  });

  it("falls back to a new worktree for one that has been merged or discarded", () => {
    expect(resolveRunIn("worktree.existing:w-gone", [worktree])).toBe("worktree.new");
    expect(resolveRunIn("worktree.existing:w-1", [])).toBe("worktree.new");
  });

  it("answers `worktree.new` for an unset choice", () => {
    expect(resolveRunIn(undefined, [worktree])).toBe("worktree.new");
    expect(resolveRunIn("worktree.new", [])).toBe("worktree.new");
  });
});

describe("resolveModel", () => {
  const models = [{ id: "default" }, { id: "claude-opus-4-6" }];

  it("keeps a model the provider offers", () => {
    expect(resolveModel("claude-opus-4-6", models)).toBe("claude-opus-4-6");
  });

  /**
   * Degrades to **unset**, not to the default. Switching provider leaves the previous vendor's id in
   * the draft, and quietly substituting a model the reader did not pick would send a spawn nobody
   * asked for - where unset makes Send say "Choose a model." and stop.
   */
  it("reports a model the provider does not offer as unset", () => {
    expect(resolveModel("claude-opus-4-6", [{ id: "default" }])).toBeUndefined();
    expect(resolveModel("default", [])).toBeUndefined();
    expect(resolveModel(undefined, models)).toBeUndefined();
  });
});

/**
 * `"default"` is claude's own id for its default entry, not a model name every adapter accepts - and
 * the spawn every surface sent before this control existed carried no `model` key at all. Sending the
 * literal string would change what "Default" means from "the vendor decides" to "pass `default`".
 */
describe("modelArgs", () => {
  it("omits the default rather than sending it, and passes anything else through", () => {
    expect(modelArgs("default")).toEqual({});
    expect(modelArgs(undefined)).toEqual({});
    expect(modelArgs("claude-opus-4-6")).toEqual({ model: "claude-opus-4-6" });
  });
});

describe("sendDraft", () => {
  /**
   * A folder the daemon already holds spawns with nothing awaited before it, exactly as the dialog
   * did - which is what stops anything moving between the click and the send.
   */
  it("spawns synchronously for a registered folder, carrying the text", () => {
    const controller = stub();
    void sendDraft({
      machineId: "m-1",
      draft: draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      folder: pathOption(gitProject),
      model: "default",
      runIn: "worktree.new",
      orgProject: undefined,
      text: "start here",
      controller,
    });

    expect(controller.addDaemonProject).not.toHaveBeenCalled();
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-1", base: "main" },
      "claude",
      {},
      "m-1",
      "start here",
    );
  });

  it("registers a daemon project for a checkout this machine has never been told about", async () => {
    const controller = stub();
    await sendDraft({
      machineId: "m-1",
      draft: draft({ path: checkout.path, vendor: "codex", model: "gpt-5.6-sol" }),
      folder: { path: checkout.path, checkout },
      model: "gpt-5.6-sol",
      runIn: "worktree.new",
      orgProject,
      text: "go",
      controller,
    });

    expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", checkout.path);
    // The checkout already exists, so nothing creates a second one.
    expect(controller.createCheckout).not.toHaveBeenCalled();
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-new" },
      "codex",
      { checkoutId: "co-1", orgProjectId: "org-1", model: "gpt-5.6-sol" },
      "m-1",
      "go",
    );
  });

  /**
   * **The folder's own checkout outranks whatever project the switcher is showing.**
   *
   * `SpawnFlow` took them the other way round and could: it was keyed on `entry.key`, so its
   * `orgProject` and its path list always came from the same entry. A draft is durable and the
   * switcher moves under it, so the old precedence sent `checkoutId` from the project the folder
   * belongs to beside `orgProjectId` from the one that happened to be selected at Send - a spawn
   * attributed to a project that does not hold the checkout it names.
   */
  it("attributes the spawn to the project the checkout belongs to, not the active one", async () => {
    const controller = stub();
    await sendDraft({
      machineId: "m-1",
      draft: draft({ path: checkout.path, vendor: "claude", model: "default" }),
      folder: { path: checkout.path, checkout: { ...checkout, daemonProjectId: "p-1" } },
      model: "default",
      runIn: "worktree.new",
      // The switcher has moved on to a different project since this draft was composed.
      orgProject: { ...orgProject, projectId: "org-elsewhere", name: "elsewhere" },
      text: "go",
      controller,
    });

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-1" },
      "claude",
      { checkoutId: "co-1", orgProjectId: "org-1" },
      "m-1",
      "go",
    );
  });

  it("registers both a daemon project and an org checkout for a folder nothing knows about", async () => {
    const controller = stub();
    await sendDraft({
      machineId: "m-1",
      draft: draft({ path: "C:/picked", vendor: "claude", model: "default" }),
      folder: { path: "C:/picked" },
      model: "default",
      runIn: "worktree.new",
      orgProject: { ...orgProject, checkouts: [] },
      text: "go",
      controller,
    });

    expect(controller.addDaemonProject).toHaveBeenCalledWith("m-1", "C:/picked");
    expect(controller.createCheckout).toHaveBeenCalledWith("org-1", {
      machineId: "m-1", path: "C:/picked", daemonProjectId: "p-new",
    });
    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "project", projectId: "p-new" },
      "claude",
      { checkoutId: "co-new", orgProjectId: "org-1" },
      "m-1",
      "go",
    );
  });

  /**
   * The failure that made persisting the text worth doing: `addDaemonProject` succeeds and
   * `createCheckout` does not, halfway through. Nothing here may clear anything -- the draft is
   * retired by the controller, on the `created` that proves the message landed.
   */
  it("propagates a failed write without spawning", async () => {
    const controller = stub();
    controller.createCheckout.mockRejectedValue(new Error("the relay refused the checkout"));

    await expect(sendDraft({
      machineId: "m-1",
      draft: draft({ path: "C:/picked", vendor: "claude", model: "default" }),
      folder: { path: "C:/picked" },
      model: "default",
      runIn: "worktree.new",
      orgProject: { ...orgProject, checkouts: [] },
      text: "words worth keeping",
      controller,
    })).rejects.toThrow("the relay refused the checkout");

    expect(controller.spawnTo).not.toHaveBeenCalled();
  });
});

/**
 * Which machines the folder menu offers, and the one it must not.
 *
 * In a relay context the same physical box is reachable under two identities: its relay machine id,
 * and the synthesized `local` the direct daemon connection is seeded with. Daemon projects carry the
 * latter, so the menu grew a second group -- named after a bare id, holding the same directories --
 * and choosing a folder from it would move the draft to a "machine" the workspace does not know.
 */
describe("machineFolderGroups", () => {
  const local: ProjectInfo = { ...gitProject, projectId: "p-local", machineId: "local", path: "C:/work/cadre" };
  const remote: ProjectInfo = { ...gitProject, projectId: "p-remote", machineId: "m-2", path: "D:/laptop/notes" };

  it("groups every machine that holds a folder", () => {
    const groups = machineFolderGroups({
      hosts: [], projects: [local, remote], machines: [{ machineId: "m-2", name: "Laptop" }], machineId: "m-2",
    });
    expect(groups.map((group) => group.machineId).sort()).toEqual(["local", "m-2"]);
  });

  it("omits the machines it is told to omit", () => {
    const groups = machineFolderGroups({
      hosts: [], projects: [local, remote], machines: [{ machineId: "m-2", name: "Laptop" }], machineId: "m-2",
      omit: ["local"],
    });
    expect(groups.map((group) => group.machineId)).toEqual(["m-2"]);
    // And the folder that only existed under it is gone with it, rather than reappearing unowned.
    expect(groups.flatMap((group) => group.folders.map((folder) => folder.path))).toEqual(["D:/laptop/notes"]);
  });

  it("never omits the draft's own machine, whatever it is asked", () => {
    // A draft whose own machine were dropped would have no folder it could legally point at, and the
    // panel would offer a menu that cannot satisfy its own Send.
    const groups = machineFolderGroups({
      hosts: [], projects: [local], machines: [], machineId: "local", omit: ["local"],
    });
    expect(groups.map((group) => group.machineId)).toEqual(["local"]);
  });
});
