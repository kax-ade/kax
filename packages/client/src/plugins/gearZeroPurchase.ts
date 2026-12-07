import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";

export const GEAR_ZERO_PURCHASE_QUOTE = "cadre-plugin-bridge.gearZero.purchase.quote";
export const GEAR_ZERO_PURCHASE_CONFIRM = "cadre-plugin-bridge.gearZero.purchase.confirm";

type Quote = { token: string; cost: number; coins: number; server: string; accountId: string; accountName?: string; assetId: string };
type Envelope<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** The frame supplies an asset ID; all spending disclosure comes from a fresh daemon quote. */
export async function purchaseGearZeroAsset(runtime: PluginHostRuntime, identity: PluginMachineBridgeIdentity, params: Record<string, unknown>, signal: AbortSignal, isCurrent?: () => boolean): Promise<unknown> {
  const review = await runtime.call(identity, GEAR_ZERO_PURCHASE_QUOTE, { assetId: params.assetId, environment: params.environment, viewGeneration: params.viewGeneration }) as Envelope<Quote>;
  if (!review.ok) return review;
  const quote = review.value;
  if (signal.aborted) return {ok:false,error:{code:"PURCHASE_CANCELLED",message:"Purchase cancelled. Nothing was submitted."}};
  if (typeof quote.token !== "string" || !/^[a-f0-9]{32}$/.test(quote.token) || !Number.isSafeInteger(quote.cost) || quote.cost < 0 || !Number.isSafeInteger(quote.coins) || quote.coins < quote.cost || typeof quote.server !== "string" || quote.server.length > 256 || typeof quote.accountId !== "string" || quote.accountId.length > 256 || quote.assetId !== params.assetId || quote.assetId.length > 256) throw new Error("Invalid purchase quote.");
  const name = typeof quote.accountName === "string" ? quote.accountName.replace(/[\r\n]/g," ").slice(0,120) : quote.accountId;
  const allowed = await confirmPluginAction({
    nonce: `purchase-${quote.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId,
    instanceId: identity.instanceId ?? "", machineId: identity.machineId, method: "assets.purchase", effect: "gesture",
    params: { text: `${quote.cost === 0 ? "Confirm current ownership" : `Spend exactly ${quote.cost} Gear Zero coins`}\nAsset: ${quote.assetId}\nAccount: ${name} (${quote.accountId})\nEnvironment: ${quote.server}\nBalance read: ${quote.coins} coins\nThis buys account ownership only. Import is separate. A later download failure does not refund a purchase. An uncertain reply will not be automatically retried.` },
  }, { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectPurchase" }, signal);
  if (!allowed || signal.aborted) return {ok:false,error:{code:"PURCHASE_CANCELLED",message:"Purchase cancelled. Nothing was submitted."}};
  if ((isCurrent && !isCurrent()) || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) return {ok:false,error:{code:"PERMISSION_CHANGED",message:"Purchase permission changed. Nothing was submitted."}};
  return runtime.call(identity, GEAR_ZERO_PURCHASE_CONFIRM, { token: quote.token, environment: params.environment, viewGeneration: params.viewGeneration });
}
