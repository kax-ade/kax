import { localEvidenceScope } from "../evidence/localCustody.js";
import { selectViewerUserId } from "../store/context.js";
import { pluginWorkspace, type PluginWriteState } from "../plugins/hostInstall.js";
import { prepareEvidenceDelivery } from "../plugins/evidenceDelivery.js";
import { registerImageEvidenceHost, type StaticEvidenceHostDeps } from "../plugins/imageEvidenceHost.js";
/** Product UI, codecs, IDB and host review; staging, daemon and native pixels are explicit doubles. */
export function installSpotEvidenceFixture(store: { getState(): PluginWriteState }): StaticEvidenceHostDeps {
  const staged: { path: string; bytes: number }[] = [];
  const scopeFor: StaticEvidenceHostDeps["scopeFor"] = identity => {
    const state = store.getState(), workspace = pluginWorkspace(state, identity);
    return workspace ? localEvidenceScope(selectViewerUserId(state), identity.machineId, workspace) : undefined;
  };
  const deps: StaticEvidenceHostDeps = { store, scopeFor,
    prepare: (identity, draft, sourceCurrent) => prepareEvidenceDelivery({ store, scopeFor, sourceCurrent,
      makeDir: async () => {}, writeFile: async (_machine, path, bytes) => { staged.push({ path, bytes: bytes.length }); } }, identity, draft),
  };
  registerImageEvidenceHost(deps);
  window.__cadreSpotEvidenceFixture = { staged, async openImage() {
    const { registerImagePane } = await import("../workbench/imagePane.js");
    const path = "C:/work/cadre/assets/models/robot/robot.png";
    await (await registerImagePane()).open({ key: path, name: "robot.png", source: { kind: "file", machineId: "machine-studio", path, mime: "image/png" } });
  } };
  return deps;
}
/** A real decodable still labelled as fixture pixels; no desktop/native capture claim. */
export function spotFixtureCapture() {
  const canvas = document.createElement("canvas"); canvas.width = 800; canvas.height = 450;
  const ctx = canvas.getContext("2d")!; ctx.fillStyle = "#143e48"; ctx.fillRect(0, 0, 800, 450);
  ctx.fillStyle = "#4ca17b"; ctx.fillRect(0, 315, 800, 135); ctx.fillStyle = "#ffc15a"; ctx.fillRect(350, 230, 68, 85);
  ctx.fillStyle = "white"; ctx.font = "24px sans-serif"; ctx.fillText("Scenario pixels · daemon and native doubles", 30, 48);
  return { mime: "image/png", width: 800, height: 450, base64: canvas.toDataURL("image/png").split(",")[1] };
}
declare global { interface Window { __cadreSpotEvidenceFixture?: { staged: { path: string; bytes: number }[]; openImage(): Promise<void> } } }
