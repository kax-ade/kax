import { confirmPluginAction, MESSAGE_COINS_EFFECT } from "./pluginConfirm.js";
import type { PluginHostRuntime } from "./hostRuntime.js";
import type { PluginIdentity } from "./pluginClient.js";

const PREFIX = "cadre-plugin-bridge.gearZero.message.";
export const MESSAGE_STATUS = `${PREFIX}status`;
export const MESSAGE_QUOTE = `${PREFIX}quote`;
export const MESSAGE_CONFIRM = `${PREFIX}confirm`;
export const MESSAGE_REVOKE = `${PREFIX}revoke`;
type Quote = { token: string; kind: "send" | "spoken"; text: string; words: string | null; limit: number; spent: number; held: number; remaining: number; coins: number; sessionId: string; machineId: string; project: string; server: string; accountId: string };
export function messageResult<T>(raw: unknown): T {
  const result = raw as { ok?: boolean; value?: T; error?: { message?: string } };
  if (!result?.ok) throw new Error(result?.error?.message ?? "Native message review failed.");
  return result.value as T;
}
export async function reviewMessageCoins(runtime: PluginHostRuntime, identity: PluginIdentity, params: Record<string, unknown>, signal: AbortSignal, dispatching: () => void): Promise<unknown | undefined> {
  const q = messageResult<Quote>(await runtime.call(identity, MESSAGE_QUOTE, params));
  const spoken = typeof params.words === "string";
  if (!q || !/^[a-f0-9]{32}$/.test(q.token) || q.kind !== (spoken ? "spoken" : "send")
    || q.sessionId !== identity.sessionId || q.machineId !== identity.machineId || q.project !== identity.workspacePath
    || typeof q.text !== "string" || !q.text || new TextEncoder().encode(q.text).length > 32768
    || (spoken ? q.words !== params.words || !q.text.includes(q.words!) : q.text !== params.text || q.words !== null)
    || q.limit !== (params.limit ?? (spoken ? 50 : 0)) || ![q.limit, q.spent, q.held, q.remaining, q.coins].every(n => Number.isSafeInteger(n) && n >= 0)
    || q.limit > 200 || q.remaining !== Math.max(0, q.limit - q.spent - q.held)
    || typeof q.accountId !== "string" || !q.accountId || q.accountId.length > 256 || typeof q.server !== "string" || !q.server || q.server.length > 256) throw new Error("The native message review did not match this input and destination.");
  if (signal.aborted) return undefined;
  if (q.limit > 0 || spoken) {
    const allowed = await confirmPluginAction({ nonce: `message-${q.token}`, pluginId: identity.pluginId, contributionId: identity.contributionId, instanceId: identity.instanceId ?? "", machineId: identity.machineId, sessionId: identity.sessionId,
      method: spoken ? "message.spokenGrant" : "message.send", effect: "gesture", params: { text: `${spoken ? "Set the accepted message's total allowance" : "Send this exact message with an allowance"}: ${q.limit} Gear Zero coins\nMachine: ${q.machineId}\nChat: ${q.sessionId}\nProject: ${q.project}\nAccount: ${q.accountId}\nEnvironment: ${q.server}\nSpent: ${q.spent}; held: ${q.held}; remaining: ${q.remaining}\nBalance read: ${q.coins} coins\nExact message:\n${q.text}${spoken ? `\nExact quoted words:\n${q.words}` : ""}\nThis replaces the same message's finite total; it does not add a second purse. New accepted input pauses prior funding. Queued input is not accepted. Uncertain submissions are never automatically retried.` } }, { pluginName: "Gear Zero Assets", effectLabel: MESSAGE_COINS_EFFECT }, signal);
    if (!allowed || signal.aborted) return undefined;
  }
  if (!runtime.canWrite(identity.machineId, identity.sessionId, identity.workspacePath, identity.contextId)) throw new Error("Message permission changed. Nothing was submitted.");
  dispatching();
  return messageResult(await runtime.call(identity, MESSAGE_CONFIRM, { token: q.token, ...(params.environment === undefined ? {} : { environment: params.environment }) }));
}
