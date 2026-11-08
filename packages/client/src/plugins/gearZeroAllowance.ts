import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";

export const ALLOWANCE_QUOTE = "cadre-plugin-bridge.gearZero.allowance.quote";
export const ALLOWANCE_CONFIRM = "cadre-plugin-bridge.gearZero.allowance.confirm";
type Quote = { token: string; limit: number; spent: number; held: number; remaining: number; coins: number; server: string; accountId: string; accountName?: string; sessionId: string };
type Envelope = { ok: boolean; value?: Quote };
export async function grantGearZeroAllowance(runtime: PluginHostRuntime, identity: PluginMachineBridgeIdentity, params: Record<string, unknown>, signal: AbortSignal): Promise<unknown> {
  const cancelled = {ok:false,error:{code:"ALLOWANCE_CANCELLED",message:"Allowance review cancelled. No grant was made."}};
  if (!identity.sessionId) throw new Error("Open the Asset Library from a chat to grant an allowance.");
  const review = await runtime.call(identity, ALLOWANCE_QUOTE, {limit:params.limit,environment:params.environment,viewGeneration:params.viewGeneration}) as Envelope;
  if (!review.ok) return review;
  const q = review.value;
  if (signal.aborted) return cancelled;
  if (!q || typeof q.token !== "string" || !/^[a-f0-9]{32}$/.test(q.token) || q.sessionId !== identity.sessionId || q.limit !== params.limit || ![q.limit,q.spent,q.held,q.remaining,q.coins].every(n => Number.isSafeInteger(n) && n >= 0) || q.limit > 200 || q.remaining !== Math.max(0,q.limit-q.spent-q.held) || typeof q.server !== "string" || q.server.length > 256 || typeof q.accountId !== "string" || !q.accountId || q.accountId.length > 256) throw new Error("Invalid allowance quote.");
  const allowed = await confirmPluginAction({nonce:`allowance-${q.token}`,pluginId:identity.pluginId,contributionId:identity.contributionId,instanceId:identity.instanceId ?? "",machineId:identity.machineId,sessionId:identity.sessionId,method:"generation.grant",effect:"gesture",params:{text:`Set this chat's total allowance to ${q.limit} Gear Zero coins\nChat: ${q.sessionId}\nAccount: ${q.accountId}\nEnvironment: ${q.server}\nAlready spent: ${q.spent}; held: ${q.held}; remaining after grant: ${q.remaining}\nBalance read: ${q.coins} coins\nThis does not buy coins or submit a generation. Individual agent tool approvals still apply. Admitted requests may charge after revoke. Interrupted requests retain their reservation until a matching server refund is confirmed.`}}, {pluginName:"Gear Zero Assets",effectLabel:"plugin.confirm.effectAllowance"},signal);
  if (!allowed || signal.aborted) return cancelled;
  if (!runtime.canWrite(identity.machineId,identity.sessionId,identity.workspacePath,identity.contextId)) return {ok:false,error:{code:"PERMISSION_CHANGED",message:"Allowance permission changed. No grant was made."}};
  return runtime.call(identity,ALLOWANCE_CONFIRM,{token:q.token,environment:params.environment,viewGeneration:params.viewGeneration});
}
