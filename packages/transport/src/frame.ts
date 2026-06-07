import { decodeClientCommand, decodeDaemonEvent } from "@cadre/protocol";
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

export function decodeDaemonFrame(raw: string): DaemonEventMsg | null {
  const parsed = tryParse(raw);
  if (parsed === FAILED) return null;
  const result = decodeDaemonEvent(parsed);
  return result.success ? result.data : null;
}

const FAILED = Symbol("parse-failed");

function tryParse(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return FAILED;
  }
}
