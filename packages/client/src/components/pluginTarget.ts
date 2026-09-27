/**
 * The one picker the plugin resolver opens when an entry point stands shallower than a
 * contribution's `scope.min`: "which project?" (or, in principle, which machine or which chat).
 * A module-level request, like `plugins/agentTarget.ts`, so the dialog that draws it can live once
 * in the app shell and the resolver needs no React of its own.
 */

export interface PluginTargetOption {
  /** Opaque to the dialog; the resolver decodes it. */
  key: string;
  title: string;
  subtitle?: string;
}

export interface PluginTargetRequest {
  /** The missing link being chosen, for the dialog's heading. */
  link: "machine" | "project" | "session";
  /** The plugin being opened, for the dialog's description. */
  pluginTitle: string;
  options: PluginTargetOption[];
  /** Explicit host-owned folder selection, using the standard machine path picker. */
  directory?: { machineId: string; initialPath?: string };
  /** The connection the request was made in; the dialog cancels it when that changes. */
  contextId: string;
  finish(key?: string): void;
}

let pending: PluginTargetRequest | undefined;
const listeners = new Set<() => void>();
const emit = () => { for (const listener of listeners) listener(); };
export const pluginTargetRequest = () => pending;
export function onPluginTargetRequest(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** One choice. Dismissal, a connection change, an abort and the timeout all settle it `undefined`. */
export function choosePluginTarget(
  request: Omit<PluginTargetRequest, "finish">,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (pending || signal?.aborted) return Promise.resolve(undefined);
  return new Promise((resolve) => {
    const cancel = () => current.finish();
    const timer = setTimeout(cancel, request.directory ? 600_000 : 120_000);
    const current: PluginTargetRequest = {
      ...request,
      finish(key) {
        if (pending !== current) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        pending = undefined;
        emit();
        resolve(key);
      },
    };
    pending = current;
    signal?.addEventListener("abort", cancel, { once: true });
    emit();
  });
}
