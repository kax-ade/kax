import { pluginHostRuntime, setPluginHostRuntime } from "../plugins/hostRuntime.js";
import { MESSAGE_CONFIRM, MESSAGE_QUOTE, MESSAGE_REVOKE, MESSAGE_STATUS } from "../plugins/gearZeroMessageCoins.js";

declare global {
  interface Window {
    __messageCoinsFixture?: {
      submissions: string[];
      confirms: number;
      uncertain: boolean;
      accept(): void;
      propose(words: string, limit: number): void;
    };
  }
}
/** Native receipt/billing double; composer, destination binding and owner dialog are production UI. */
export function installGearZeroMessageCoinsFixture(): void {
  const previous = pluginHostRuntime()!;
  const quotes = new Map<string, Record<string, unknown>>();
  let receipt: { id: string; text: string; accountId: string; server: string } | undefined;
  let pending = false;
  let limit = 0;
  let proposal: { receiptId: string; words: string; limit: number } | undefined;
  const fixture = {
    submissions: [] as string[], confirms: 0, uncertain: false,
    accept() { pending = false; },
    propose(words: string, coins: number) {
      if (!receipt || !receipt.text.includes(words)) throw new Error("Proposal must quote accepted text.");
      proposal = { receiptId: receipt.id, words, limit: coins };
    },
  };
  window.__messageCoinsFixture = fixture;
  setPluginHostRuntime({
    ...previous,
    async call(identity, method, raw) {
      if (![MESSAGE_STATUS, MESSAGE_QUOTE, MESSAGE_CONFIRM, MESSAGE_REVOKE].includes(method)) return previous.call(identity, method, raw);
      const params = (raw ?? {}) as Record<string, unknown>;
      const ok = (value: unknown) => ({ ok: true, value });
      if (method === MESSAGE_STATUS) return ok({
        mode: receipt ? "message" : "standing", paused: pending, pendingDeliveries: pending ? 1 : 0,
        receipt: pending ? undefined : receipt, proposal,
        allowance: { limit, spent: 0, held: 0, remaining: limit },
      });
      if (method === MESSAGE_QUOTE) {
        const spoken = typeof params.words === "string";
        const text = spoken ? receipt?.text : params.text;
        if (!text || spoken && (pending || !String(text).includes(String(params.words)))) return { ok: false, error: { message: "No current accepted exact words." } };
        const token = crypto.randomUUID().replaceAll("-", "");
        const q = { token, kind: spoken ? "spoken" : "send", text, words: params.words ?? null,
          limit: Number(params.limit ?? (spoken ? 50 : 0)), spent: 0, held: 0, remaining: Number(params.limit ?? (spoken ? 50 : 0)),
          coins: 100, sessionId: identity.sessionId, machineId: identity.machineId, project: identity.workspacePath,
          accountId: "owner-account", server: "https://zero.example" };
        quotes.set(token, q);
        return ok(q);
      }
      if (method === MESSAGE_REVOKE) { limit = 0; return ok({ revoked: true }); }
      const quote = quotes.get(String(params.token));
      quotes.delete(String(params.token));
      if (!quote) return { ok: false, error: { message: "Review expired." } };
      fixture.confirms += 1;
      limit = Number(quote.limit);
      if (quote.kind === "send") {
        fixture.submissions.push(String(quote.text));
        receipt = { id: crypto.randomUUID(), text: String(quote.text), accountId: "owner-account", server: "https://zero.example" };
        pending = true;
      }
      if (fixture.uncertain) throw new Error("Native reply deliberately lost after submission.");
      return ok({ submitted: true });
    },
  });
}
