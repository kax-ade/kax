import { mountGodotDesign } from "@cadre/godot-ui-design-plugin/browser";
import "./godotUiDesignFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("Godot Design root is missing.");

const dispose = await mountGodotDesign(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
