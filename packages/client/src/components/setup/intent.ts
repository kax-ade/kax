import type { QuickSetupTarget } from "../../store/quickSetup.js";

export interface QuickSetupIntent {
  target: QuickSetupTarget;
  fromSettings: boolean;
}
const listeners = new Set<(intent: QuickSetupIntent) => void>();
export function requestQuickSetup(target: QuickSetupTarget = "full", fromSettings = false): void {
  for (const listener of listeners) listener({ target, fromSettings });
}
export function onQuickSetup(listener: (intent: QuickSetupIntent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
