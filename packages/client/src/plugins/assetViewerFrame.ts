import { mountAssetViewer } from "@cadre/asset-viewer-3d-plugin/browser";

const root = document.getElementById("root");
if (!root) throw new Error("Asset Viewer 3D root is missing.");

const dispose = mountAssetViewer(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
