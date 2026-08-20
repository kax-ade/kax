import { describe, expect, it, vi } from "vitest";
import type { ProjectInfo, WorktreeInfo } from "@cadre/protocol";
import { pathOption } from "../session-list.js";
import type { DraftChat } from "../../store/drafts.js";
import {
  draftBlocker,
  draftTarget,
  folderHasIsolation,
  folderOptions,
  modelArgs,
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
    const base = { folder: undefined, vendorAvailable: true, text: "" };
    expect(draftBlocker(draft(), base)).toBe("folder");
    expect(draftBlocker(draft({ path: gitProject.path }), { ...base, folder: pathOption(gitProject) }))
      .toBe("provider");
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude" }),
      { ...base, folder: pathOption(gitProject) },
    )).toBe("model");
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { ...base, folder: pathOption(gitProject) },
    )).toBe("text");
  });

  it("is undefined - Send live - only once all four exist", () => {
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { folder: pathOption(gitProject), vendorAvailable: true, text: "do the thing" },
    )).toBeUndefined();
  });

  /** Whitespace is not a message. A composer that sent `"   "` would start a turn saying nothing. */
  it("treats blank text as no text", () => {
    expect(draftBlocker(
      draft({ path: gitProject.path, vendor: "claude", model: "default" }),
      { folder: pathOption(gitProject), vendorAvailable: true, text: "  \n " },
    )).toBe("text");
  });

  /**
   * The one blocker that outranks the unset controls, because it is the only one choosing a folder
   * cannot fix - and telling somebody to pick a folder for a spawn that would be refused anyway is a
   * wasted step.
   */
  it("reports an unrunnable provider before anything else", () => {
    expect(draftBlocker(draft({ vendor: "claude" }), { folder: undefined, vendorAvailable: false, text: "" }))
      .toBe("unavailable");
  });

  /** No vendor chosen is not an unavailable vendor: there is nothing yet for the machine to refuse. */
  it("does not report unavailable before a provider is chosen", () => {
    expect(draftBlocker(draft(), { folder: undefined, vendorAvailable: false, text: "" })).toBe("folder");
  });

  /**
   * A path whose project has since been unregistered is a selection with nothing behind it. Read from
   * the resolved folder rather than from `draft.path`, or Send would have nowhere to run.
   */
  it("reports a folder whose project has gone as no folder", () => {
    expect(draftBlocker(
      draft({ path: "C:/gone", vendor: "claude", model: "default" }),
      { folder: undefined, vendorAvailable: true, text: "hi" },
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

  it("registers both a daemon project and an org checkout for a folder nothing knows about", async () => {
    const controller = stub();
    await sendDraft({
      machineId: "m-1",
      draft: draft({ path: "C:/picked", vendor: "claude", model: "default" }),
      folder: { path: "C:/picked" },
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
      orgProject: { ...orgProject, checkouts: [] },
      text: "words worth keeping",
      controller,
    })).rejects.toThrow("the relay refused the checkout");

    expect(controller.spawnTo).not.toHaveBeenCalled();
  });
});
