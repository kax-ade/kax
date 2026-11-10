import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";

export const ALLOWANCE_QUOTE = "cadre-plugin-bridge.gearZero.allowance.quote";
export const ALLOWANCE_CONFIRM = "cadre-plugin-bridge.gearZero.allowance.confirm";
type Build = { id: string; owner: string; machineId: string; project: string; title: string };
type Quote = { token: string; limit: number; spent: number; held: number; remaining: number; coins: number; server: string; accountId: string; accountName?: string; sessionId: string; build?: Build | null };
type Envelope = { ok: boolean; value?: Quote };
export async function grantGearZeroAllowance(runtime: PluginHostRuntime, identity: PluginMachineBridgeIdentity, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const cancelled = { ok: false, error: { code: "ALLOWANCE_CANCELLED", message: "Allowance review cancelled. No grant was made." } };
  if (!identity.sessionId && typeof params.buildId !== "string") throw new Error("Open the Asset Library from a chat, or select a native build to grant an allowance.");
  const target = { ...(params.buildId === undefined ? {} : { buildId: params.buildId }) };
  const review = await runtime.call(identity, ALLOWANCE_QUOTE, { limit: params.limit, environment: params.environment, viewGeneration: params.viewGeneration, ...target }) as Envelope;
  if (!review.ok) return review;
  const q = review.value;
  if (signal.aborted) return cancelled;
  if (!q || typeof q.token !== "string" || !/^[a-f0-9]{32}$/.test(q.token) || q.limit !== params.limit
    || ![q.limit, q.spent, q.held, q.remaining, q.coins].every(n => Number.isSafeInteger(n) && n >= 0)
    || q.limit > 200 || q.remaining !== Math.max(0, q.limit - q.spent - q.held)
    || typeof q.server !== "string" || q.server.length > 256
    || typeof q.accountId !== "string" || !q.accountId || q.accountId.length > 256) throw new Error("Invalid allowance quote.");
  const build = q.build;
  if (build) {
    if (typeof build.id !== "string" || !/^[a-f0-9-]{36}$/.test(build.id) || q.sessionId !== `build:${build.id}`
      || (params.buildId !== undefined && params.buildId !== build.id) || build.machineId !== identity.machineId
      || typeof build.owner !== "string" || !build.owner || build.owner.length > 256
      || typeof build.project !== "string" || !build.project.startsWith("/") || build.project.length > 4096
      || typeof build.title !== "string" || !build.title || build.title.length > 200) throw new Error("Invalid native build allowance quote.");
  } else if (params.buildId !== undefined || q.sessionId !== identity.sessionId) throw new Error("Invalid allowance quote: the target changed.");
  const label = build ? `Build: ${build.title}\nBuild ID: ${build.id}\nProject: ${build.project}\nOwner: ${build.owner}\nMachine: ${build.machineId}` : `Chat: ${q.sessionId}`;
  const allowed = await confirmPluginAction({
    nonce: `allowance-${q.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId,
    instanceId: identity.instanceId ?? "", machineId: identity.machineId, sessionId: identity.sessionId,
    method: "generation.grant", effect: "gesture",
    params: { text: `Set this ${build ? "build" : "chat"}'s total allowance to ${q.limit} Gear Zero coins\n${label}\nAccount: ${q.accountId}\nEnvironment: ${q.server}\nAlready spent: ${q.spent}; held: ${q.held}; remaining after grant: ${q.remaining}\nBalance read: ${q.coins} coins\nThis does not buy coins or submit a generation. Individual agent tool approvals still apply. Admitted requests may charge after revoke. Interrupted requests retain their reservation until a matching server refund is confirmed.` },
  }, { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectAllowance" }, signal);
  if (!allowed || signal.aborted) return cancelled;
  if (!runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) return { ok: false, error: { code: "PERMISSION_CHANGED", message: "Allowance permission changed. No grant was made." } };
  return runtime.call(identity, ALLOWANCE_CONFIRM, { token: q.token, environment: params.environment, viewGeneration: params.viewGeneration, ...target });
}
