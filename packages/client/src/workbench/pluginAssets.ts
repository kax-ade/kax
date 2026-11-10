/**
 * Package files -- a contribution's frame document, the icon -- read from the machine that holds
 * the package, through whatever source is installed.
 *
 * Two sources exist. In the app it is the engine (`plugins/pluginAssetClient.ts`): a
 * `machine.plugins.asset.read` to the machine the tab names, answered in `plugin.asset.chunk`
 * frames. Under the scenario harness, which has no daemon, it is a `fetch` of the dev server's
 * `/plugin-frames/<id>/<path>` copy of each built package (`scenarios/main.tsx`). Everything above
 * this seam -- the pane building a frame, the sidebar drawing an icon -- reads through
 * {@link readPluginAsset} and never learns which one answered.
 *
 * Cached for the page's life by (machine, plugin, version, path). The version is in the key on
 * purpose: a package directory never changes under one version, so a re-read of the same version
 * can only return the same bytes, while an upgrade the roster reports as a new version must not be
 * served the old document. A failure is evicted, so the next read retries rather than replaying
 * the refusal.
 */
export interface PluginAssetSource {
  read(machineId: string, pluginId: string, path: string): Promise<Uint8Array>;
}

/** Thrown by a read before any source was installed -- a boot-order bug, not a machine's answer. */
export const PLUGIN_ASSET_SOURCE_MISSING = "no plugin asset source is installed";

let source: PluginAssetSource | undefined;
const cache = new Map<string, Promise<Uint8Array>>();
/** Cache entries that have already answered with bytes, as opposed to ones still in flight. */
const answered = new WeakSet<Promise<Uint8Array>>();
/** Per-machine overrides of {@link source}: see {@link routePluginAssetsForMachine}. */
const routes = new Map<string, PluginAssetSource>();
/** Bumped per machine whenever its route changes, so a drawn icon knows to read again. */
const routeVersions = new Map<string, number>();
const routeListeners = new Set<() => void>();

/**
 * Install the source every read goes through -- every read for a machine with no route of its own
 * ({@link routePluginAssetsForMachine}) -- dropping whatever the previous one answered: a new
 * source may be a new connection, and so a new set of machines. The returned uninstaller clears the
 * seam only if this source is still the one installed, so a stale teardown never removes its
 * successor.
 */
export function setPluginAssetSource(next: PluginAssetSource | undefined): () => void {
  source = next;
  cache.clear();
  return () => {
    if (source !== next) return;
    source = undefined;
    cache.clear();
  };
}

/**
 * Read one machine's package files through `machineSource` rather than the installed source, until
 * the returned function is called -- the asset half of `routePluginControllerByMachine` (#1007).
 *
 * The installed source is the *workspace's* engine. In a relay workspace that engine may have no
 * way to reach this computer at all, while the Plugin Store holds a loopback connection of its own
 * that does; without this, a local package's `icon.svg` was asked of the relay and drew the
 * contribution-kind fallback. So whichever connection owns a machine registers here for it, and
 * every read for that machine -- an icon, a frame document -- takes that connection.
 *
 * Installing a route and removing one both change which connection a read for that machine takes,
 * so each drops that machine's reads **still in flight** -- one pending on the old path may be one
 * that can never answer: the workspace engine that does not reach this computer, or a loopback
 * connection the closing Store is about to drop -- and bumps the machine's route version
 * ({@link pluginAssetRouteVersion}) so an icon that gave up, or is waiting on such a read, asks
 * again over the new path. Bytes that already arrived are kept: a package directory never changes
 * under one version, so they are the right bytes whichever connection carried them. A stale remover
 * -- the route has since been replaced -- does nothing.
 */
export function routePluginAssetsForMachine(machineId: string, machineSource: PluginAssetSource): () => void {
  routes.set(machineId, machineSource);
  rerouted(machineId);
  return () => {
    if (routes.get(machineId) !== machineSource) return;
    routes.delete(machineId);
    rerouted(machineId);
  };
}

function rerouted(machineId: string): void {
  for (const [key, entry] of [...cache]) {
    if (key.startsWith(`${machineId}\u0000`) && !answered.has(entry)) cache.delete(key);
  }
  routeVersions.set(machineId, (routeVersions.get(machineId) ?? 0) + 1);
  for (const listener of [...routeListeners]) listener();
}

/** How many times `machineId`'s route has changed: a dependency for a reader that retries. */
export function pluginAssetRouteVersion(machineId: string | undefined): number {
  return machineId === undefined ? 0 : routeVersions.get(machineId) ?? 0;
}

/** Called whenever {@link pluginAssetRouteVersion} may have changed, for `useSyncExternalStore`. */
export function subscribePluginAssetRoutes(listener: () => void): () => void {
  routeListeners.add(listener);
  return () => { routeListeners.delete(listener); };
}

/** The bytes of one package file, from the cache, the machine's route, or the installed source. */
export function readPluginAsset(machineId: string, pluginId: string, version: string, path: string): Promise<Uint8Array> {
  // NUL-separated: none of the four parts can contain it, so no two tuples share a key.
  const key = `${machineId}\u0000${pluginId}\u0000${version}\u0000${path}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const active = routes.get(machineId) ?? source;
  if (!active) return Promise.reject(new Error(PLUGIN_ASSET_SOURCE_MISSING));
  const pending: Promise<Uint8Array> = active.read(machineId, pluginId, path).then((bytes) => {
    answered.add(pending);
    return bytes;
  }, (error: unknown) => {
    // Evict only *this* entry: a source swap has already cleared the cache and a successor may have
    // filled the key since, and a stale rejection must not take the live answer down with it.
    if (cache.get(key) === pending) cache.delete(key);
    throw error;
  });
  cache.set(key, pending);
  return pending;
}

/** {@link readPluginAsset}, decoded as UTF-8 — a frame, SVG icon or checked skill Markdown. */
export async function readPluginAssetText(machineId: string, pluginId: string, version: string, path: string): Promise<string> {
  return new TextDecoder().decode(await readPluginAsset(machineId, pluginId, version, path));
}

export function resetPluginAssetsForTest(): void {
  source = undefined;
  cache.clear();
  routes.clear();
  routeVersions.clear();
}
