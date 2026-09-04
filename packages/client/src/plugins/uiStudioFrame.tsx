import { mountUiStudio } from "@cadre/ui-studio-plugin/browser";
import "./uiStudioFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("UI Studio root is missing.");

const dispose = await mountUiStudio(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
