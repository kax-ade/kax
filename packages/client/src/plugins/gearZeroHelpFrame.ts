import { CadreBridge } from "@cadre/plugin-frame-runtime";
import { HelpView } from "../../../../plugins/gear-zero-sync/help-view.js";
import "../../../../plugins/gear-zero-sync/browser.css";

const view = new HelpView(document.body, new CadreBridge({ label: "Zero 房间协助", callTimeoutMs: 40_000 }));
void view.start();
window.addEventListener("pagehide", () => view.dispose(), { once: true });
