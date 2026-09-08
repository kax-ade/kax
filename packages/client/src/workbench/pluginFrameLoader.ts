/**
 * The loader frame document, fetched once at boot and handed to `iframe.srcdoc` for every plugin
 * frame the pane builds.
 *
 * The app ships **one** frame document, `/plugin-frames/plugin-frame-loader.html`
 * (`plugins/frameLoader.ts`, built by `vite.plugin.config.ts` into `dist-plugin/`): it is the one
 * inline script the shipped CSP names a hash for (`scripts/plugin-frame-csp.mjs`), and a package's
 * own frame document -- which may have been installed after the policy was compiled into the app --
 * is never hashed. Instead the host posts that document to the loader (`pluginBridge.ts`'s
 * `attachPluginBridge`, with the document `pluginAssets.ts` read from the machine), which checks it
 * (`planDocument`: no `<script src>`, at least one module, at most 32 MiB) and runs its module
 * scripts as `blob:` imports. So the check this module applies at boot is on the loader itself, and
 * the packages' documents are checked by the loader, at the moment they are handed over.
 *
 * Why `srcdoc` and not a URL: the frame is `sandbox="allow-scripts"` with no `allow-same-origin`,
 * so its document must be able to run without fetching anything -- an opaque origin matches
 * `'self'` for nothing, cannot fetch a `blob:` this page minted (blob URLs are origin-bound), and a
 * loopback `http://` server is mixed content under WebKit's secure `tauri://` page (a black pane
 * on macOS). And Tauri's IPC classifies a frame by the URL its message arrives from: every URL this
 * app serves itself, custom schemes included, counts as local and would inherit this window's
 * capabilities, while `about:srcdoc` is remote and refused. The frame inherits this page's CSP.
 *
 * The loader is a static file every build ships, the web build included, so nothing here is gated
 * on the target: a build that does not ship it is `blocked`, and no frame is created.
 */

import { isSelfContainedPluginDocument } from "../plugins/frameLoader.js";

export { isSelfContainedPluginDocument };

/**
 * Where the loader document is served from: by the `cadre-plugin-frames` vite plugin from
 * `dist-plugin/` in dev, and emitted into `dist/plugin-frames/` by the build. Root-relative, because
 * the page fetching it varies (`index.html` in the app, `scenarios.html` under the harness).
 */
export const PLUGIN_FRAME_LOADER_URL = "/plugin-frames/plugin-frame-loader.html";

export type PluginFrameLoaderState =
  | { kind: "pending" }
  | { kind: "ready"; srcdoc: string }
  | { kind: "blocked" };

let state: PluginFrameLoaderState = { kind: "pending" };
let waiters: Array<() => void> = [];
let started = false;

function settle(next: PluginFrameLoaderState): void {
  state = next;
  const pending = waiters;
  waiters = [];
  for (const wake of pending) wake();
}

export function pluginFrameLoaderState(): PluginFrameLoaderState {
  return state;
}

export function whenPluginFrameLoaderResolved(): Promise<void> {
  if (state.kind !== "pending") return Promise.resolve();
  return new Promise((resolve) => {
    waiters.push(resolve);
  });
}

/**
 * Resolve the loader document once. A 404, a document that is not self-contained, and a fetch that
 * throws all settle to `blocked`.
 */
export async function resolvePluginFrameLoader(fetchImpl: typeof fetch = fetch): Promise<void> {
  if (started) return;
  started = true;
  try {
    const response = await fetchImpl(PLUGIN_FRAME_LOADER_URL);
    const html = response.ok ? await response.text() : "";
    settle(isSelfContainedPluginDocument(html) ? { kind: "ready", srcdoc: html } : { kind: "blocked" });
  } catch {
    settle({ kind: "blocked" });
  }
}

export function resetPluginFrameLoaderForTest(): void {
  started = false;
  state = { kind: "pending" };
  waiters = [];
}

export function setPluginFrameLoaderForTest(next: PluginFrameLoaderState): void {
  started = true;
  settle(next);
}
