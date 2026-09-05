import { mountThreeDPreviewer } from "@cadre/3d-previewer-plugin/browser";

const root = document.getElementById("root");
if (!root) throw new Error("3d-previewer root is missing.");

const dispose = mountThreeDPreviewer(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
