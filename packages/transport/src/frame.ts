import { decodeClientCommand, decodeDaemonEvent, decodeDaemonEventTolerant } from "@cadre/protocol";
import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";

export function encodeFrame(message: ClientCommandMsg | DaemonEventMsg): string {
  return JSON.stringify(message);
}

export function decodeClientFrame(raw: string): ClientCommandMsg | null {
  const parsed = tryParse(raw);
  if (parsed === FAILED) return null;
  const result = decodeClientCommand(parsed);
  return result.success ? result.data : null;
}

/**
 * Decode a daemon event, repairing a plugin roster per entry rather than dropping it whole.
 *
 * The tolerant path only ever runs for a frame the strict parse refused, so every other event is
 * decoded exactly as before and pays for this with one failed `safeParse` it was going to make
 * anyway. See `decodeDaemonEventTolerant` for what the repair does and why a roster is the one
 * event that gets it.
 */
export function decodeDaemonFrame(raw: string): DaemonEventMsg | null {
  const parsed = tryParse(raw);
  if (parsed === FAILED) return null;
  const result = decodeDaemonEvent(parsed);
  if (result.success) return result.data;
  if (typeof parsed === "object" && parsed !== null && (parsed as { type?: unknown }).type === "machine.plugins.result") {
    return decodeDaemonEventTolerant(parsed);
  }
  return null;
}

const FAILED = Symbol("parse-failed");

function tryParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return FAILED;
  }
}
