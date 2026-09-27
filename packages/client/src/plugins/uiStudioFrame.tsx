import { mountUiStudio } from "@cadre/ui-studio-plugin/browser";
import "./uiStudioFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("UI Studio root is missing.");

// Not awaited at top level, for the reason `assetStudioFrame.tsx` gives: the mount resolves on the
// host's `init`, which the loader's handshake sends only after this module has finished evaluating.
void mountUiStudio(root).then((dispose) => {
  window.addEventListener("pagehide", () => dispose(), { once: true });
});
