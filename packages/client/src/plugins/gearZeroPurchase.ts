import { purchaseDisclosure, type PurchaseQuote } from "./gearZeroQuote.js";
import { confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginMachineBridgeIdentity } from "../workbench/pluginBridge.js";

export const GEAR_ZERO_PURCHASE_QUOTE = "kax-plugin-bridge.gearZero.purchase.quote";
export const GEAR_ZERO_PURCHASE_CONFIRM = "kax-plugin-bridge.gearZero.purchase.confirm";

type Envelope<T> = { ok: true; value: T } | { ok: false; error: unknown };
/** The frame supplies an asset ID; all spending disclosure comes from a fresh daemon quote. */
export async function purchaseGearZeroAsset(runtime: PluginHostRuntime, identity: PluginMachineBridgeIdentity, params: Record<string, unknown>, signal: AbortSignal, isCurrent?: () => boolean): Promise<unknown> {
  const review = await runtime.call(identity, GEAR_ZERO_PURCHASE_QUOTE, { assetId: params.assetId, environment: params.environment, viewGeneration: params.viewGeneration }) as Envelope<PurchaseQuote>;
  if (!review.ok) return review;
  const quote = review.value;
  if (signal.aborted) return {ok:false,error:{code:"PURCHASE_CANCELLED",message:"Purchase cancelled. Nothing was submitted."}};
  const text = purchaseDisclosure(quote, params);
  const allowed = await confirmPluginAction({
    nonce: `purchase-${quote.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId,
    instanceId: identity.instanceId ?? "", machineId: identity.machineId, method: "assets.purchase", effect: "gesture",
    params: { text },
  }, { pluginName: "Gear Zero Assets", effectLabel: "plugin.confirm.effectPurchase" }, signal);
  if (!allowed || signal.aborted) return {ok:false,error:{code:"PURCHASE_CANCELLED",message:"Purchase cancelled. Nothing was submitted."}};
  if ((isCurrent && !isCurrent()) || !runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) return {ok:false,error:{code:"PERMISSION_CHANGED",message:"Purchase permission changed. Nothing was submitted."}};
  return runtime.call(identity, GEAR_ZERO_PURCHASE_CONFIRM, { token: quote.token, environment: params.environment, viewGeneration: params.viewGeneration });
}
