import { useEffect } from "react";
import { useController, useSessionState } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import type { PromptEnhancementSnapshot } from "../store/context.js";

/**
 * Machines whose `machine.promptEnhancement.read` is in the air, per controller, so that every
 * composer and settings page mounting at once for one machine costs one read rather than one each.
 */
const reading = new WeakMap<Controller, Set<string>>();

/**
 * One machine's prompt-enhancement snapshot (#1001), as the machine row holds it -- asked for once
 * when nothing is known yet, and kept current afterwards by every `machine.promptEnhancement.result`
 * the controller hears, the daemon's broadcast after another window's write included.
 *
 * `undefined` means "not known yet", which the composer treats as "do not offer the action": an
 * Enhance button that appears and then vanishes on a machine where it is off would be worse than one
 * that appears a moment late where it is on. A daemon too old to answer stays `undefined`, and the
 * action never appears there.
 */
export function usePromptEnhancement(machineId: string | undefined): PromptEnhancementSnapshot | undefined {
  const controller = useController();
  const snapshot = useSessionState((s) => (machineId === undefined ? undefined : s.machines.get(machineId)?.promptEnhancement));
  // The row must exist before a read is worth sending: the answer is filed on it.
  const known = useSessionState((s) => (machineId === undefined ? false : s.machines.has(machineId)));
  useEffect(() => {
    if (machineId === undefined || !known || snapshot !== undefined) return;
    let inFlight = reading.get(controller);
    if (inFlight === undefined) {
      inFlight = new Set();
      reading.set(controller, inFlight);
    }
    if (inFlight.has(machineId)) return;
    inFlight.add(machineId);
    const settled = inFlight;
    void controller
      .readPromptEnhancement(machineId)
      // An older daemon never answers; the action simply does not appear there.
      .catch(() => undefined)
      .finally(() => settled.delete(machineId));
  }, [controller, machineId, known, snapshot]);
  return snapshot;
}
