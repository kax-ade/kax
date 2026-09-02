/**
 * Where the Asset Studio plugin frame's document is served from, resolved once per page and read
 * synchronously everywhere else.
 *
 * # The security property this exists to preserve
 *
 * `pluginPane.ts`'s `createFrame` sandboxes the plugin iframe to `allow-scripts` with no
 * `allow-same-origin`, and that was never enough on its own: WebView2 injects Tauri's IPC
 * bootstrap into every frame regardless of `sandbox`, so what actually decides whether an
 * `invoke` from that frame is honoured is Tauri's own IPC origin check, not the DOM attribute.
 * `packages/client/src-tauri/src/plugin_asset_server.rs`'s header has the whole argument; the
 * short version is that a frame served from `tauri://localhost` is `Origin::Local` and inherits
 * this window's `core:default` capability, while a frame served from the isolated loopback
 * server it starts is `Origin::Remote` and no capability grants that origin anything.
 *
 * Which means: **in a packaged build, a frame must never be created before this module knows the
 * answer is `"isolated"`.** Falling back to the same-origin path "just until resolution finishes"
 * would transiently reintroduce exactly the defect this fix closes. `pluginPane.ts`'s
 * `PluginFrameController` treats `"pending"` (and `"blocked"`) as it already treats an unread
 * plugin roster -- no frame is built, and none is torn down, until an answer arrives.
 *
 * # The four states
 *
 * - `"pending"` -- {@link resolvePluginAssetOrigin} has not yet settled. No frame may load.
 * - `"same-origin"` -- there is no Tauri IPC bridge (browser/scenario harness only). A Tauri
 *   window, including `tauri dev`, must never settle here: its plugin URL uses a distinct
 *   loopback origin so Tauri's ACL classifies the frame as remote.
 * - `{ kind: "isolated", url }` -- a packaged build; `url` is the one document the loopback
 *   server will ever answer, learned through {@link resolvePluginAssetOrigin} and never
 *   constructed by string-joining anything on this side.
 * - `"blocked"` -- the remote web target (plugins are local-only in v1), the `invoke` failed, or
 *   the Rust side reports its loopback server could not start. All mean "no frame", not fallback.
 */

declare const CADRE_TARGET: string | undefined;

export type PluginAssetOriginState =
  | { kind: "pending" }
  | { kind: "same-origin" }
  | { kind: "isolated"; url: string }
  | { kind: "blocked" };

/** What `cadre_plugin_asset_origin` resolves to, mirroring `main.rs`'s `PluginAssetOriginResponse`. */
interface RustPluginAssetOriginResponse {
  kind: "isolated";
  url?: string;
}

let state: PluginAssetOriginState = { kind: "pending" };
let waiters: Array<() => void> = [];
let started = false;

function settle(next: PluginAssetOriginState): void {
  state = next;
  const pending = waiters;
  waiters = [];
  for (const wake of pending) wake();
}

/** The current answer. Synchronous, because every caller needs it inside a non-async reconcile. */
export function pluginAssetOriginState(): PluginAssetOriginState {
  return state;
}

/** Resolves once {@link pluginAssetOriginState} stops being `"pending"` -- whatever it becomes. */
export function whenPluginAssetOriginResolved(): Promise<void> {
  if (state.kind !== "pending") return Promise.resolve();
  return new Promise((resolve) => waiters.push(resolve));
}

/**
 * Ask the host once, at boot. Idempotent: a second call while the first is still in flight, or
 * after it has settled, does nothing -- there is exactly one answer for the life of the page.
 *
 * Called from `main.tsx` before the workbench renders anything a user could open a plugin tab
 * from, so the ordinary case never observably passes through `"pending"` at all. Never thrown
 * from: a rejection here must not be an unhandled one that takes the whole boot down over a
 * feature that is allowed to simply not be available.
 */
export async function resolvePluginAssetOrigin(): Promise<void> {
  if (started) return;
  started = true;
  if (typeof CADRE_TARGET !== "undefined" && CADRE_TARGET === "web") {
    settle({ kind: "blocked" });
    return;
  }
  if (typeof window === "undefined" || !("__TAURI_INTERNALS__" in window)) {
    settle({ kind: "same-origin" });
    return;
  }
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const response = await invoke<RustPluginAssetOriginResponse>("cadre_plugin_asset_origin");
    settle(response.kind === "isolated" && response.url ? { kind: "isolated", url: response.url } : { kind: "blocked" });
  } catch {
    // Either the command rejected (`main.rs`'s `Blocked` case) or a version skew means it does
    // not exist yet -- both are refusals to load the plugin frame, never permission to guess.
    settle({ kind: "blocked" });
  }
}

/** Test hook: undo {@link resolvePluginAssetOrigin} so a fresh case can drive it again. */
export function resetPluginAssetOriginForTest(): void {
  started = false;
  state = { kind: "pending" };
  waiters = [];
}

/** Test hook: settle the state directly, without a real `invoke`. */
export function setPluginAssetOriginForTest(next: PluginAssetOriginState): void {
  started = true;
  settle(next);
}
