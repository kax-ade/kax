import { useSyncExternalStore } from "react";
import type { Vendor } from "@cadre/protocol";
import type { MachineSettingsSection } from "./sections.js";

/**
 * Which machine's settings dialog is open, and where in it.
 *
 * # Why a dialog again (owner, 2026-10-20)
 *
 * Machine settings was a workspace page (design 2026-08-30). It is a dialog of its own now, separate
 * from App settings: App settings is about this app, Machine settings about one machine -- the one
 * the switcher names, or whichever machine a caller opened it for, remote ones included, with each
 * section's own permission rules unchanged.
 *
 * # One dialog at a time
 *
 * App settings and Machine settings are never open together. `AppShell` owns both: App settings is
 * not drawn while this store holds a request, opening App settings closes it, and quick setup or a
 * change of workspace closes it too. Every caller -- App settings' "Machine settings…" entry
 * included -- opens it through `route.ts`'s `openMachineSettings`, so the rule lives in one place.
 *
 * `nonce` is the route store's idea, kept: a second request for the same machine is still a request,
 * and the dialog re-seeds its rail from it ("already on Providers, asked for Permissions").
 */
export interface MachineSettingsRequest {
  readonly machineId: string;
  /** What to call the machine in the header. Carried for the reason `MachineSettingsRoute` carried it. */
  readonly machineName: string;
  readonly section: MachineSettingsSection;
  /** Which agent's page is open under Providers. Meaningless for the other sections. */
  readonly vendor?: Vendor;
  readonly nonce: number;
}

let current: MachineSettingsRequest | undefined;
let nonce = 0;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of [...listeners]) listener();
}

export function openMachineSettingsDialog(options: {
  machineId: string;
  machineName: string;
  section: MachineSettingsSection;
  vendor?: Vendor;
}): void {
  nonce += 1;
  const { machineId, machineName, section, vendor } = options;
  current = { machineId, machineName, section, ...(vendor === undefined ? {} : { vendor }), nonce };
  emit();
}

/** Close the dialog. A no-op when it is not open. */
export function closeMachineSettingsDialog(): void {
  if (current === undefined) return;
  current = undefined;
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const snapshot = (): MachineSettingsRequest | undefined => current;

export function useMachineSettingsDialog(): MachineSettingsRequest | undefined {
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** Read outside React, for callers that open the dialog and want to assert they did. */
export function getMachineSettingsDialog(): MachineSettingsRequest | undefined {
  return current;
}

/** Test hook: close the dialog so one case cannot leak into the next. */
export function resetMachineSettingsDialog(): void {
  current = undefined;
  nonce = 0;
  emit();
}
