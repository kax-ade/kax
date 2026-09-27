import { mountAssetStudio } from "@cadre/asset-studio-plugin/browser";
import "./assetStudioFrame.css";

const root = document.getElementById("root");
if (!root) throw new Error("2D Asset Studio root is missing.");

/*
  Not awaited at top level. `mountAssetStudio` resolves only once the host's `init` has arrived
  (`bridge.connect()`), and under the loader (`frameLoader.ts`) the host sends `init` only after this
  module's `import()` has resolved -- so a module that awaits the mount before finishing evaluation
  waits for a message the host is waiting on it to be ready for. `connect()` registers its listener
  synchronously, which is all the handshake needs from this module before it settles.
*/
void mountAssetStudio(root).then((dispose) => {
  window.addEventListener("pagehide", () => dispose(), { once: true });
});
