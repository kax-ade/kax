import { mountPbrRender } from "@cadre/pbr-render-plugin/browser";

const root = document.getElementById("root");
if (!root) throw new Error("PBR Render root is missing.");

const dispose = mountPbrRender(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
