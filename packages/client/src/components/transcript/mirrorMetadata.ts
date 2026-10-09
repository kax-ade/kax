import type { PermissionMode, SessionEventMsg } from "@cadre/protocol";
import { isSubagentEvent } from "../../store/subagents.js";

/** The latest values the vendor recorded, independent of the machine's defaults for new chats. */
export function mirrorMetadata(events: readonly SessionEventMsg[]): { model?: string; permissionMode?: PermissionMode; approvalPolicy?: string } {
  let model: string | undefined;
  let approvalPolicy: string | undefined;
  let permissionMode: PermissionMode | undefined;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    if (isSubagentEvent(event) || event.event.kind !== "status") continue;
    const data = event.event.data as { phase?: unknown; model?: unknown; permissionMode?: unknown; approvalPolicy?: unknown } | undefined;
    if (data?.phase !== "session_metadata") continue;
    if (model === undefined && typeof data.model === "string" && data.model.trim()) model = data.model;
    if (permissionMode === undefined && typeof data.permissionMode === "string" && data.permissionMode.trim()) {
      const mode = data.permissionMode;
      // Native Claude's gate names; preserve any newer name so the picker labels it unknown.
      permissionMode = mode === "bypassPermissions" ? "bypass" : mode === "default" ? "ask" : mode;
    }
    if (approvalPolicy === undefined && typeof data.approvalPolicy === "string" && data.approvalPolicy.trim()) {
      approvalPolicy = data.approvalPolicy;
    }
    if (model !== undefined && (permissionMode !== undefined || approvalPolicy !== undefined)) break;
  }
  return { ...(model === undefined ? {} : { model }), ...(permissionMode === undefined ? {} : { permissionMode }), ...(approvalPolicy === undefined ? {} : { approvalPolicy }) };
}
