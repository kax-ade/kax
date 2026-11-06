import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GalleryImage, LoadedImage } from "../components/chatImages/source.js";
import type { PluginWriteState } from "./hostInstall.js";

const observed = vi.hoisted(() => ({ mounted: 0, disposed: 0, cleared: 0, writable: true, viewer: "viewer", availability: [] as [boolean, boolean, string | undefined][] }));
vi.mock("@cadre/game-preview-plugin/evidence", () => ({ SpotEvidenceView: class {
  root: HTMLElement;
  constructor(host: HTMLElement) { observed.mounted++; this.root = document.createElement("section"); host.append(this.root); }
  setAvailable(evidence: boolean, running: boolean, reason?: string) { observed.availability.push([evidence, running, reason]); }
  dispose() { observed.disposed++; }
} }));
vi.mock("../evidence/storage.js", () => ({ EvidenceRepository: class { close() {} } }));
vi.mock("../evidence/staticSurface.js", () => ({ StaticEvidenceSurface: class { clear() { observed.cleared++; } } }));
vi.mock("./hostInstall.js", () => ({ pluginTargetWritable: () => observed.writable }));

let resolveStyle: () => void;
let rejectStyle: (reason: Error) => void;
let cleanup: (() => void) | undefined;
beforeEach(() => {
  vi.resetModules(); observed.mounted = 0; observed.disposed = 0; observed.cleared = 0; observed.writable = true; observed.viewer = "viewer"; observed.availability = [];
  const style = new Promise<void>((resolve, reject) => { resolveStyle = resolve; rejectStyle = reject; });
  vi.doMock("@cadre/game-preview-plugin/evidence.css?inline", async () => { await style; return { default: ".spot-evidence{color:red}" }; });
});
afterEach(() => { cleanup?.(); cleanup = undefined; document.body.replaceChildren(); vi.doUnmock("@cadre/game-preview-plugin/evidence.css?inline"); });
async function mount() {
  const { registerImageEvidenceHost } = await import("./imageEvidenceHost.js");
  const { mountImageEvidence } = await import("../workbench/imageEvidence.js");
  const host = document.createElement("div"); document.body.append(host);
  const state = { active: { contextId: "local" }, sessions: new Map([["session", { machineId: "machine", cwd: "/project" }]]) } as unknown as PluginWriteState;
  const unregister = registerImageEvidenceHost({ store: { getState: () => state }, scopeFor: () => ({ viewerId: observed.viewer, machineIdentity: "machine", workspace: "/project" }), prepare: async () => {} });
  const dispose = mountImageEvidence(host, { source: { kind: "file", machineId: "machine", path: "/project/image.png" } } as GalleryImage, { mime: "image/png", bytes: new Uint8Array([1]) } as unknown as LoadedImage);
  expect(dispose).toBeTypeOf("function");
  cleanup = () => { dispose?.(); unregister(); };
  return { host, dispose: dispose! };
}
it("mounts image evidence only after its browser stylesheet resolves", async () => {
  const { host } = await mount(); expect(observed.mounted).toBe(0); expect(host.textContent).toContain("Preparing");
  resolveStyle(); await vi.waitFor(() => expect(observed.mounted).toBe(1));
  expect(host.querySelector("style")?.textContent).toContain("color:red"); expect(host.textContent).not.toContain("Preparing");
});
it("does not mount a view or stylesheet after disposal", async () => {
  const { host, dispose } = await mount(); dispose(); resolveStyle(); await vi.dynamicImportSettled();
  expect(observed.mounted).toBe(0); expect(host.childElementCount).toBe(0);
});
it("does not mount a view after access is revoked during loading", async () => {
  await mount(); observed.writable = false; resolveStyle(); await vi.dynamicImportSettled();
  expect(observed.mounted).toBe(0);
});
it("does not mount a view after the local viewer changes during loading", async () => {
  await mount(); observed.viewer = "other"; resolveStyle(); await vi.dynamicImportSettled();
  expect(observed.mounted).toBe(0);
});
it("disposes and removes an already mounted view", async () => {
  const { host, dispose } = await mount(); resolveStyle(); await vi.waitFor(() => expect(observed.mounted).toBe(1));
  dispose(); expect(observed.disposed).toBe(1); expect(host.childElementCount).toBe(0); expect(observed.cleared).toBe(1);
});
it("clears and disables mounted evidence when the local viewer changes", async () => {
  await mount(); resolveStyle(); await vi.waitFor(() => expect(observed.mounted).toBe(1)); observed.viewer = "other";
  await vi.waitFor(() => expect(observed.availability.at(-1)).toEqual([false, false, "Image evidence access is unavailable."]));
  expect(observed.cleared).toBeGreaterThan(0);
});
it("reports stylesheet load failure without mounting image evidence", async () => {
  const { host } = await mount(); rejectStyle(new Error("unavailable"));
  await vi.waitFor(() => expect(host.textContent).toContain("could not load")); expect(observed.mounted).toBe(0);
});
