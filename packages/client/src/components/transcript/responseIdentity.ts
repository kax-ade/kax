import type { SessionEventMsg, Vendor } from "@cadre/protocol";
import { isSubagentEvent } from "../../store/subagents.js";

export interface ResponseIdentity { vendor?: Vendor; model?: string; reasoningEffort?: string }

/** Snapshot each prompt; metadata reported during its answer belongs to that response. */
export function responseIdentities(events: readonly SessionEventMsg[], fallback: ResponseIdentity = {}): Map<number, ResponseIdentity> {
  const identities = new Map<number, ResponseIdentity>();
  // The current binding's model cannot establish what an older response used.
  const current: ResponseIdentity = fallback.vendor === undefined ? {} : { vendor: fallback.vendor };
  let active: number | undefined;
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    if (isSubagentEvent(event)) continue;
    if (event.event.kind === "user_message") {
      active = index;
      identities.set(index, { ...current });
      continue;
    }
    const data = event.event.data as Record<string, unknown> | undefined;
    if (!data || typeof data !== "object") continue;
    const binding = event.event.kind === "binding_changed";
    const metadata = event.event.kind === "status" && (data.phase === "session_metadata" || data.phase === "init");
    if (binding || metadata) {
      const source = binding ? data.to as Record<string, unknown> | undefined : data;
      if (!source || typeof source !== "object") continue;
      const vendor = source.vendor === "claude" || source.vendor === "codex" || source.vendor === "gemini" ? source.vendor : undefined;
      if (vendor !== undefined && vendor !== current.vendor) {
        delete current.model;
        delete current.reasoningEffort;
        current.vendor = vendor;
      }
      const model = typeof source.model === "string" && source.model.trim() ? source.model : undefined;
      const effort = typeof source.reasoningEffort === "string" && source.reasoningEffort.trim() ? source.reasoningEffort : undefined;
      if (model !== undefined && model !== current.model) delete current.reasoningEffort;
      if (model !== undefined) current.model = model;
      if (effort !== undefined) current.reasoningEffort = effort;
      if (!binding && data.phase !== "init" && active !== undefined) identities.set(active, { ...current });
      if (binding) active = undefined;
    }
    if ((event.event.kind === "state_update" && data.state === "idle")
      || (event.event.kind === "status" && ["result", "turn_duration", "away_summary", "task_complete", "turn_aborted"].includes(String(data.phase)))) active = undefined;
  }
  return identities;
}
