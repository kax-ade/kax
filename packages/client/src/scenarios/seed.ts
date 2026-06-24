import type {
  MachineInfo,
  PresenceViewer,
  SessionEventMsg,
  SessionSummary,
  Vendor,
  Viewer,
} from "@cadre/protocol";
import type { StoreApi } from "zustand/vanilla";
import type { SessionState } from "../store/store.js";

export const FIXED_NOW = "2026-06-15T09:30:00.000Z";
const BASE_TIME = Date.parse(FIXED_NOW);

export type SeedTranscriptEvent = {
  kind: SessionEventMsg["event"]["kind"];
  data: unknown;
};

function fixedTimestamp(offsetSeconds: number): string {
  return new Date(BASE_TIME + offsetSeconds * 1000).toISOString();
}

export function seedMachines(store: StoreApi<SessionState>, machines: MachineInfo[]): void {
  store.getState().setMachines(machines);
}

export function seedSession(
  store: StoreApi<SessionState>,
  summary: SessionSummary,
  options: { active?: boolean } = {},
): void {
  store.getState().applyEvent({
    type: "session.lifecycle",
    sessionId: summary.sessionId,
    change: summary.status === "error" ? "error" : summary.status === "ended" ? "ended" : "created",
    summary,
  });
  if (options.active) store.getState().setActiveSession(summary.sessionId);
}

export function seedTranscript(
  store: StoreApi<SessionState>,
  sessionId: string,
  events: SeedTranscriptEvent[],
): void {
  events.forEach((event, seq) => {
    store.getState().applyEvent({
      type: "session.event",
      sessionId,
      seq,
      ts: fixedTimestamp(seq),
      event,
    });
  });
}

export function seedPresence(
  store: StoreApi<SessionState>,
  sessionId: string,
  viewers: PresenceViewer[],
): void {
  store.getState().applyEvent({ type: "presence", sessionId, viewers });
}

export function seedTurn(
  store: StoreApi<SessionState>,
  sessionId: string,
  holder: Viewer | null,
  expiresAt: string | null,
): void {
  store.getState().applyEvent({ type: "turn", sessionId, holder, expiresAt });
}

export function machine(
  id: string,
  name: string,
  online: boolean,
  capabilities: Vendor[],
): MachineInfo {
  return {
    machineId: id,
    name,
    online,
    lastSeenAt: FIXED_NOW,
    capabilities,
  };
}

export function claudeSession(
  id: string,
  cwd: string,
  overrides: Partial<SessionSummary> = {},
): SessionSummary {
  return {
    sessionId: id,
    machineId: "machine-local",
    vendor: "claude",
    cwd,
    name: id,
    status: "running",
    startedAt: FIXED_NOW,
    lastSeq: -1,
    class: "app-managed",
    ...overrides,
  };
}

export function mirrorSession(id: string): SessionSummary {
  return claudeSession(id, "C:/work/cadre", {
    machineId: "machine-studio",
    class: "human-started",
    lastSeq: 2,
  });
}

export function transcriptSample(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    { kind: "user_message", data: { userId: "gui-scenario", name: "You", text: "Review the sidebar layout." } },
    { kind: "assistant_text", data: { text: "I found the session list and transcript rendering paths." } },
    { kind: "tool_call", data: { id: "tool-1", name: "Read", input: { file_path: "packages/client/src/App.tsx" } } },
    { kind: "tool_result", data: { toolCallId: "tool-1", content: "AppShell renders the client frame." } },
    { kind: "assistant_text", data: { text: "Next I will tighten the focused scenarios around real store state." } },
  ];
}

export function permissionRequestEvent(requestId: string, tool: string): SeedTranscriptEvent {
  return {
    kind: "permission_request",
    data: {
      requestId,
      tool,
      details: { command: "pnpm --filter @cadre/client test" },
    },
  };
}

