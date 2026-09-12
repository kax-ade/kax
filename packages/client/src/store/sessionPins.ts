import { loadPins, pinKey } from "./pins.js";

/**
 * Pins are a local sidebar preference, scoped to the machine and session.
 *
 * The encoding and the validation now live in `pins.ts`, which three pin maps share; this module
 * keeps the two names the rest of the client imports. Its shape is unchanged — `sessionPinKey`
 * still produces `JSON.stringify([machineId, sessionId])` and `loadSessionPins` still drops every
 * entry that is not a two-string key mapped to exactly `true`.
 */
export function sessionPinKey(machineId: string, sessionId: string): string {
  return pinKey(machineId, sessionId);
}

export function loadSessionPins(value: unknown): Record<string, true> {
  return loadPins(value, 2);
}
