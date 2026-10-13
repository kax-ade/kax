/**
 * The extension broker: an owner plugin's frame asks for every contribution to one of its own
 * extension points, and the host gathers them from the contributors' services.
 *
 * # Why the host, and why only the owner may ask
 *
 * Plugins never message each other. The owner names a point it declared (`extensionPoint`), the host
 * reads the machine's roster for enabled, unblocked packages whose `extension` targets that point,
 * and calls each one's declared `handler` on its **own** service, as an ordinary `plugin.call` made
 * with the viewer's own connection. So the daemon applies every check it applies to any call -- the
 * plugin is on, it is not blocked, the contribution's scope, the viewer's role on the session -- and
 * a contributor never borrows the owner's authority or the owner the contributor's. A frame may only
 * ask about a point **it owns**: otherwise any plugin could fan a call out to every forge's service.
 *
 * # Read handlers only
 *
 * A handler whose service method is declared `write` is not called. Contributions are data the owner
 * draws; an action with remote effects belongs to the contributor's own surface and its own
 * confirmation. See the composition design, "Host-mediated composition".
 *
 * # Failures are per contributor
 *
 * One slow or failing forge cannot hide another's rows: each contributor settles to its own
 * `ready` or `error`, and a blocked or incompatible one is reported `unavailable` with the daemon's
 * own sentence rather than left out, so the owner can say why something is missing.
 */
import type { MachinePluginStateMsg, PluginContributionExtensionMsg, PluginManifestMsg } from "@cadre/protocol";
import type { PluginBridgeCallRequest, PluginBridgeIdentity, PluginBridgeMethodRegistration } from "../workbench/pluginBridge.js";

export const PLUGIN_EXTENSIONS_QUERY = "cadre-plugin-bridge.extensions.query";
/** Each contributor's answer is held to this many JSON bytes; one past it is reported as an error. */
export const PLUGIN_EXTENSION_MAX_BYTES = 24 * 1024;
export const PLUGIN_EXTENSION_TIMEOUT_MS = 20_000;
/** A point can gather at most this many contributions; the rest are reported `unavailable`. */
export const PLUGIN_EXTENSION_MAX_CONTRIBUTORS = 8;

export interface PluginExtensionDeps {
  /** The machine's roster as the host last read it. */
  roster(machineId: string): readonly MachinePluginStateMsg[];
  /** One `plugin.call` with the viewer's own connection, exactly as a frame's own service forward. */
  call(identity: PluginBridgeIdentity, method: string, params: unknown, timeoutMs: number): Promise<unknown>;
}

export type PluginExtensionOutcome =
  | { pluginId: string; pluginName: string; extensionId: string; status: "ready"; value: unknown }
  | { pluginId: string; pluginName: string; extensionId: string; status: "error" | "unavailable"; message: string };

/** `<plugin id>.<one segment>`: the daemon's `extensions::owned_by`, word for word. */
export function ownsPoint(point: string, pluginId: string): boolean {
  if (!point.startsWith(`${pluginId}.`)) return false;
  const rest = point.slice(pluginId.length + 1);
  return rest.length > 0 && !rest.includes(".");
}

function readHandler(manifest: PluginManifestMsg, handler: string): boolean {
  const service = manifest.contributions.find((contribution) => contribution.kind === "service");
  return service?.kind === "service" && service.methods?.some((method) => method.name === handler && method.access === "read") === true;
}

function byteLength(value: unknown): number | undefined {
  try { return new TextEncoder().encode(JSON.stringify(value ?? null)).length; } catch { return undefined; }
}

/** Gather every contribution to `point`, settled per contributor. */
export async function queryExtensions(
  identity: PluginBridgeIdentity,
  point: string,
  params: unknown,
  deps: PluginExtensionDeps,
): Promise<PluginExtensionOutcome[]> {
  if (identity.machineId === undefined) throw new Error(`${PLUGIN_EXTENSIONS_QUERY} needs a machine: this frame is not bound to one`);
  if (!ownsPoint(point, identity.pluginId)) throw new Error(`${identity.pluginId} does not own ${point}`);
  const roster = deps.roster(identity.machineId);
  const owner = roster.find((plugin) => plugin.manifest.id === identity.pluginId);
  if (owner?.manifest.contributions.some((c) => c.kind === "extensionPoint" && c.id === point) !== true) {
    throw new Error(`${identity.pluginId} declares no extension point ${point}`);
  }
  const contributors: Array<{ plugin: MachinePluginStateMsg; extension: PluginContributionExtensionMsg }> = [];
  for (const plugin of roster) {
    if (!plugin.enabled || plugin.manifest.id === identity.pluginId) continue;
    for (const contribution of plugin.manifest.contributions) {
      if (contribution.kind === "extension" && contribution.target === point) contributors.push({ plugin, extension: contribution });
    }
  }
  contributors.sort((a, b) => a.plugin.manifest.id.localeCompare(b.plugin.manifest.id) || a.extension.id.localeCompare(b.extension.id));
  return await Promise.all(contributors.map(async ({ plugin, extension }, index): Promise<PluginExtensionOutcome> => {
    const base = { pluginId: plugin.manifest.id, pluginName: plugin.manifest.name, extensionId: extension.id };
    if (index >= PLUGIN_EXTENSION_MAX_CONTRIBUTORS) return { ...base, status: "unavailable", message: "Too many plugins extend this point." };
    if (plugin.blocked !== undefined && plugin.blocked.length > 0) return { ...base, status: "unavailable", message: plugin.blocked.join(" ") };
    if (!readHandler(plugin.manifest, extension.handler)) return { ...base, status: "unavailable", message: `${plugin.manifest.name}'s ${extension.handler} is not a read method.` };
    try {
      const value = await deps.call({
        pluginId: plugin.manifest.id,
        contributionId: extension.id,
        // A fresh instance per call: a broker call is stateless, and must not be routed as though it
        // were the owner frame's own instance.
        instanceId: `extension:${extension.id}`,
        machineId: identity.machineId,
        ...(identity.sessionId === undefined ? {} : { sessionId: identity.sessionId }),
        ...(identity.workspacePath === undefined ? {} : { workspacePath: identity.workspacePath }),
      }, extension.handler, { point, params: params ?? null }, PLUGIN_EXTENSION_TIMEOUT_MS);
      // Service replies carry the router's envelope, `{ ok: true, value }` or `{ ok: false, error }`.
      const envelope = value as { ok?: unknown; value?: unknown; error?: { message?: unknown } } | null;
      if (envelope?.ok === false) {
        const message = typeof envelope.error?.message === "string" ? envelope.error.message : `${plugin.manifest.name} could not answer.`;
        return { ...base, status: "error", message };
      }
      const answer = envelope?.ok === true ? envelope.value : value;
      const size = byteLength(answer);
      if (size === undefined || size > PLUGIN_EXTENSION_MAX_BYTES) return { ...base, status: "error", message: `${plugin.manifest.name} answered more than this point accepts.` };
      return { ...base, status: "ready", value: answer };
    } catch (error) {
      return { ...base, status: "error", message: error instanceof Error ? error.message : String(error) };
    }
  }));
}

/** The bridge registration for {@link PLUGIN_EXTENSIONS_QUERY}, or `undefined` for any other method. */
export function pluginExtensionRegistration(
  request: PluginBridgeCallRequest,
  deps: PluginExtensionDeps | undefined,
): PluginBridgeMethodRegistration | undefined {
  if (request.method !== PLUGIN_EXTENSIONS_QUERY) return undefined;
  return {
    effect: "read",
    handler: async (params, identity) => {
      if (deps === undefined) throw new Error("this host does not compose plugin extensions");
      const point = (params as { point?: unknown } | null | undefined)?.point;
      if (typeof point !== "string" || point.length === 0 || point.length > 160) throw new Error(`${PLUGIN_EXTENSIONS_QUERY} needs a point name`);
      const inner = (params as { params?: unknown }).params;
      return { contributions: await queryExtensions(identity, point, inner, deps) };
    },
  };
}
