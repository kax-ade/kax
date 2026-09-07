import { mountPixelStudio } from "../test-support/pixelLegacyFrame.js";
import "./asepriteFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("Pixel Studio root is missing.");
const dispose = await mountPixelStudio(root);
window.addEventListener("pagehide", dispose, { once: true });
