/** Pins are a local sidebar preference, scoped to the machine and session. */
export function sessionPinKey(machineId: string, sessionId: string): string {
  return JSON.stringify([machineId, sessionId]);
}

export function loadSessionPins(value: unknown): Record<string, true> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const pins: Record<string, true> = {};
  for (const [key, pinned] of Object.entries(value)) {
    if (pinned !== true) continue;
    try {
      const ids: unknown = JSON.parse(key);
      if (Array.isArray(ids) && ids.length === 2 && ids.every((id) => typeof id === "string" && id.length > 0)) {
        pins[sessionPinKey(ids[0], ids[1])] = true;
      }
    } catch { /* Ignore malformed settings entries. */ }
  }
  return pins;
}
