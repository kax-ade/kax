import type { PluginIdentity } from "./pluginClient.js";

export interface PluginAgentTargetRequest {
  identity: PluginIdentity;
  text: string;
  finish(sessionId?: string): void;
}
let pending: PluginAgentTargetRequest | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
export const pluginAgentTarget = () => pending;
export function onPluginAgentTarget(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** One explicit send intent. Cancellation, frame disposal and timeout settle the same promise. */
export function choosePluginAgentTarget(identity: PluginIdentity, text: string, signal?: AbortSignal): Promise<string | undefined> {
  if (pending || signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const cancel = () => request.finish();
    const timer = setTimeout(cancel, 120_000);
    const request: PluginAgentTargetRequest = { identity, text, finish(sessionId) {
      if (pending !== request) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      pending = undefined;
      emit();
      resolve(sessionId);
    } };
    pending = request;
    signal?.addEventListener("abort", cancel, { once: true });
    emit();
  });
}
