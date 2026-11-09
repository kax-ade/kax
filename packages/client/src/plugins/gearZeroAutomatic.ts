import { AUTOMATIC_SPENDING_EFFECT, confirmPluginAction } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginIdentity } from "./pluginClient.js";
import { messageResult } from "./gearZeroMessageCoins.js";
const PREFIX = "cadre-plugin-bridge.gearZero.automatic.";
export const AUTOMATIC_STATUS = `${PREFIX}status`;
export const AUTOMATIC_QUOTE = `${PREFIX}quote`;
export const AUTOMATIC_CONFIRM = `${PREFIX}confirm`;
export const AUTOMATIC_DISABLE = `${PREFIX}disable`;
type Quote = { token: string; accountId: string; server: string; coins: number };
export async function enableAutomaticSpending(runtime: PluginHostRuntime, identity: PluginIdentity, environment: string, signal: AbortSignal): Promise<boolean> {
  const q = messageResult<Quote>(await runtime.call(identity, AUTOMATIC_QUOTE, { environment }));
  if (!q || !/^[a-f0-9]{32}$/.test(q.token) || q.server !== environment || typeof q.accountId !== "string" || !q.accountId || q.accountId.length > 256 || !Number.isSafeInteger(q.coins) || q.coins < 0) throw new Error("The native Settings review changed. Refresh Settings.");
  if (signal.aborted) return false;
  const approved = await confirmPluginAction({ nonce: `automatic-${q.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId, instanceId: identity.instanceId ?? "", machineId: identity.machineId, method: "settings.automaticSpending", effect: "gesture", params: { text: `Enable automatic Gear Zero spending with NO TOTAL COIN LIMIT
Machine: ${identity.machineId}
Account: ${q.accountId}
Environment: ${q.server}
Balance read: ${q.coins} coins
Every generation requested by chats, native builds, Toolbox and game ideas on this machine may spend from this account without another coin-budget review. Real account balance and unresolved holds still apply. Existing agent tool approvals still apply. This stays enabled for this login across restarts until disabled here. Disable stops new dispatch; already admitted requests may charge. Finite message, chat and build purses keep their separate spending records. This does not buy coins or submit a generation.` } }, { pluginName: "Gear Zero Assets", effectLabel: AUTOMATIC_SPENDING_EFFECT }, signal);
  if (!approved || signal.aborted) return false;
  if (!runtime.canWrite(identity.machineId, undefined, undefined, identity.contextId)) throw new Error("Owner permission changed. Refresh Settings.");
  messageResult(await runtime.call(identity, AUTOMATIC_CONFIRM, { environment: q.server, token: q.token }));
  return true;
}
