import { beforeEach, describe, expect, it, vi } from "vitest";
import { prepareEvidenceDelivery } from "./evidenceDelivery.js";
import { evidenceComposers } from "../evidence/composer.js";
import { choosePluginTarget } from "../components/pluginTarget.js";
import { reviewEvidence } from "../evidence/review.js";
import { document, scope, seal } from "../evidence/test-support.js";
import type { PluginWriteState } from "./hostInstall.js";
const authority = vi.hoisted(() => ({ write: true, eligible: true }));
vi.mock("../components/pluginTarget.js", () => ({ choosePluginTarget: vi.fn(async () => "chat-a") }));
vi.mock("../evidence/review.js", () => ({ reviewEvidence: vi.fn(async () => true) }));
vi.mock("./hostInstall.js", () => ({
  pluginTargetWritable: () => authority.write,
  pluginWorkspace: () => "/work/game",
  pluginAgentSessions: () => authority.eligible ? [{ sessionId: "chat-a", cwd: "/work/game", name: "Exact chat" }] : [],
}));
const identity = { pluginId: "cadre.game-preview", contributionId: "cadre.game-preview.editor", instanceId: "tab-a", machineId: "machine-a", workspacePath: "/work/game", contextId: "local" };
async function setup() {
  const image = await seal(), draft = { document: document(image, { mark: undefined }), evidence: [image], revision: 1, saved: true };
  const state = { active: { contextId: "local" }, machines: new Map() } as unknown as PluginWriteState;
  let source = true;
  const deps = { store: { getState: () => state }, scopeFor: () => scope, sourceCurrent: () => source,
    makeDir: vi.fn(async () => {}), writeFile: vi.fn(async () => {}) };
  vi.spyOn(evidenceComposers, "snapshot").mockReturnValue({ version: 4, empty: true });
  vi.spyOn(evidenceComposers.outbox, "intent").mockResolvedValue();
  vi.spyOn(evidenceComposers, "insert").mockResolvedValue();
  return { deps, draft, revoke: () => { source = false; } };
}
beforeEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); authority.write = true; authority.eligible = true; vi.mocked(reviewEvidence).mockResolvedValue(true); vi.mocked(choosePluginTarget).mockResolvedValue("chat-a"); });
describe("reviewed unsent evidence delivery", () => {
  it("chooses exact destination, reviews final staged paths, journals then inserts with a live source predicate", async () => {
    const s = await setup(); expect(await prepareEvidenceDelivery(s.deps, identity, s.draft)).toMatchObject({ status: "inserted", sessionId: "chat-a" });
    expect(choosePluginTarget).toHaveBeenCalledTimes(1); expect(reviewEvidence).toHaveBeenCalledTimes(2);
    const final = vi.mocked(reviewEvidence).mock.calls[1][0]; expect(final.text).toContain(".cadre/attachments/"); expect(final.destination).toContain("chat-a");
    expect(vi.mocked(evidenceComposers.outbox.intent).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(evidenceComposers.insert).mock.invocationCallOrder[0]);
    const insertion = vi.mocked(evidenceComposers.insert).mock.calls[0]; expect(insertion[4]).toBe(4); expect(insertion[5]!()).toBe(true); s.revoke(); expect(insertion[5]!()).toBe(false);
  });
  it("does no staging for a nonempty composer", async () => {
    const s = await setup(); vi.mocked(evidenceComposers.snapshot).mockReturnValue({ empty: false, version: 4 });
    expect(await prepareEvidenceDelivery(s.deps, identity, s.draft)).toMatchObject({ status: "pending" });
    expect(s.deps.writeFile).not.toHaveBeenCalled(); expect(evidenceComposers.insert).not.toHaveBeenCalled();
  });
  it.each(["source", "destination", "role"])("refuses %s revocation after staging review", async revoked => {
    const s = await setup(); vi.mocked(reviewEvidence).mockImplementationOnce(async () => { if (revoked === "source") s.revoke(); else if (revoked === "destination") authority.eligible = false; else authority.write = false; return true; });
    await expect(prepareEvidenceDelivery(s.deps, identity, s.draft)).rejects.toThrow(/changed before staging/);
    expect(s.deps.writeFile).not.toHaveBeenCalled(); expect(evidenceComposers.outbox.intent).not.toHaveBeenCalled();
  });
  it("rechecks after each staged write and preserves the composer", async () => {
    const s = await setup(); s.deps.writeFile.mockImplementation(async () => { s.revoke(); });
    await expect(prepareEvidenceDelivery(s.deps, identity, s.draft)).rejects.toThrow(/staging authority changed/);
    expect(evidenceComposers.insert).not.toHaveBeenCalled();
  });
  it("retains inspectable intent after source revocation during its commit", async () => {
    const s = await setup(); vi.mocked(evidenceComposers.outbox.intent).mockImplementation(async () => { s.revoke(); });
    expect(await prepareEvidenceDelivery(s.deps, identity, s.draft)).toMatchObject({ status: "pending-inspection" });
    expect(evidenceComposers.insert).not.toHaveBeenCalled();
  });
});
