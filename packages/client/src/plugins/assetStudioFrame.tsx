import { mountAssetStudio } from "@cadre/asset-studio-plugin/browser";
import "./assetStudioFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("Asset Studio root is missing.");

const dispose = await mountAssetStudio(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
