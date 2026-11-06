import { pluginBridgeBinaryResult, PluginBridgeRefusal, registerMachinePluginBridgeMethod, type PluginBridgeIdentity } from "../workbench/pluginBridge.js";
import { requirePluginHostRuntime } from "./hostRuntime.js";
import { focusSyncEnvironment, syncEnvironment } from "./gearZeroSyncTasks.js";

const PLUGIN = "cadre.gear-zero-sync", EDITOR = "cadre.gear-zero-sync.arcade";
type Prepared = { token: string; project: string; environment: string; text: string; expires: number };
const binary = (response: unknown) => pluginBridgeBinaryResult(new TextEncoder().encode(JSON.stringify(response)), { encoding: "json" });
const key = (identity: PluginBridgeIdentity, token: string) => JSON.stringify([identity, token]);
const refuse = () => new PluginBridgeRefusal("Review this Arcade change again.");

/** Host-owned custody: the frame never supplies the disclosure shown by the gesture gate. */
export function registerGearZeroArcadeBridge(options: { isLocal(identity: PluginBridgeIdentity): boolean }): () => void {
  const reviews = new Map<string, Prepared>();
  const disposers = ["arcade.inspect", "arcade.prepare", "arcade.commit"].map(method => registerMachinePluginBridgeMethod(PLUGIN, EDITOR, method, {
    requiresWrite: true,
    effect: method === "arcade.commit" ? "gesture" : "read",
    prepare: method !== "arcade.commit" ? undefined : (params, identity) => {
      const token = (params as { token?: unknown } | null)?.token;
      if (typeof token !== "string") throw refuse();
      const id = key(identity, token), review = reviews.get(id);
      reviews.delete(id); // Refusal/cancellation also requires a fresh review.
      if (!review || Date.now() >= review.expires || !options.isLocal(identity)) throw refuse();
      return Object.freeze({ ...review });
    },
    handler: async (params, identity) => {
      const runtime = requirePluginHostRuntime();
      if (!options.isLocal(identity) || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) throw refuse();
      if (!params || typeof params !== "object" || Array.isArray(params) || JSON.stringify(params).length > 16_000) throw refuse();
      if (method === "arcade.commit") {
        const review = params as Prepared;
        if (Date.now() >= review.expires || (syncEnvironment(identity) !== undefined && syncEnvironment(identity) !== review.environment)) throw refuse();
        return binary(await runtime.call(identity, method, { token: review.token, project: review.project, environment: review.environment }));
      }
      const input = params as Record<string, unknown>;
      const values = { ...input, environment: input.environment ?? syncEnvironment(identity), project: input.project ?? "." };
      const result = await runtime.call(identity, method, values) as { ok?: boolean; value?: { token?: string; snapshot?: Record<string, unknown>; action?: string; allowRemix?: boolean } };
      if (method === "arcade.prepare" && result.ok) {
        const p = result.value, s = p?.snapshot, token = p?.token;
        if (!s || typeof token !== "string" || typeof s.server !== "string" || typeof s.title !== "string" || typeof s.gameId !== "string" || typeof s.accountId !== "string" || typeof values.project !== "string") throw refuse();
        const v = s.uploadedVersion as { id?: string; number?: number } | undefined;
        const effect = p?.action === "publish" ? `Publish uploaded version ${v?.number ?? ""} (${v?.id ?? ""}) to public Arcade.`
          : p?.action === "remix" && typeof p.allowRemix === "boolean" ? `${p.allowRemix ? "Allow" : "Disallow"} other players to remix this game.` : undefined;
        if (!effect) throw refuse();
        const text = `${effect}\nGame: ${s.title} (${s.gameId})\nEnvironment: ${s.server}\nAccount: ${s.accountId}${p?.action === "publish" ? "\nPlayer notifications: off." : ""}`;
        for (const [id, review] of reviews) if (review.expires <= Date.now()) reviews.delete(id);
        if (reviews.size >= 64) reviews.clear();
        reviews.set(key(identity, token), { token, project: values.project, environment: s.server, text, expires: Date.now() + 120_000 });
        focusSyncEnvironment(identity, s.server);
      }
      return binary(result);
    },
  }));
  return () => { reviews.clear(); disposers.forEach(dispose => dispose()); };
}
