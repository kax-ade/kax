import { mountDesktopPet } from "@cadre/desktop-pet-plugin/browser";

const root = document.getElementById("root");
if (!root) throw new Error("Desktop Pet root is missing.");

const dispose = mountDesktopPet(root);
window.addEventListener("pagehide", () => dispose(), { once: true });
