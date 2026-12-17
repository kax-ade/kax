import { allowanceDisclosure, type AllowanceQuote } from "./gearZeroQuote.js";
import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";

export const ALLOWANCE_QUOTE = "kax-plugin-bridge.gearZero.allowance.quote";
export const ALLOWANCE_CONFIRM = "kax-plugin-bridge.gearZero.allowance.confirm";
type Envelope = { ok: boolean; value?: AllowanceQuote };
export async function grantGearZeroAllowance(runtime: PluginHostRuntime, identity: PluginMachineBridgeIdentity, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const cancelled = { ok: false, error: { code: "ALLOWANCE_CANCELLED", message: "Allowance review cancelled. No grant was made." } };
  if (!identity.sessionId && typeof params.buildId !== "string") throw new Error("Open the Asset Library from a chat, or select a native build to grant an allowance.");
  const target = { ...(params.buildId === undefined ? {} : { buildId: params.buildId }) };
  const review = await runtime.call(identity, ALLOWANCE_QUOTE, { limit: params.limit, environment: params.environment, viewGeneration: params.viewGeneration, ...target }) as Envelope;
  if (!review.ok) return review;
  const q = review.value;
  if (signal.aborted) return cancelled;
  if (!q) throw new Error("Invalid allowance quote.");
  const text = allowanceDisclosure(q, params, identity);
  const allowed = await confirmPluginAction({
    nonce: `allowance-${q.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId,
    instanceId: identity.instanceId ?? "", machineId: identity.machineId, sessionId: identity.sessionId,
    method: "generation.grant", effect: "gesture",
    params: { text },
  }, { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectAllowance" }, signal);
  if (!allowed || signal.aborted) return cancelled;
  if (!runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) return { ok: false, error: { code: "PERMISSION_CHANGED", message: "Allowance permission changed. No grant was made." } };
  return runtime.call(identity, ALLOWANCE_CONFIRM, { token: q.token, environment: params.environment, viewGeneration: params.viewGeneration, ...target });
}
