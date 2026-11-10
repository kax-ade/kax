import { useState } from "react";
import type { StoreApi } from "zustand/vanilla";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";
import type { SessionState } from "../store/store.js";
import { SessionPanel } from "../components/SessionPanel.js";
import { useSessionState } from "../react/context.js";
import type { MockSessionTransport } from "./mock-transport.js";

/** Unique payloads made on attach, not held by the fixture after a pane closes. */
export function seedMemorySessions(store: StoreApi<SessionState>, mock: MockSessionTransport): void {
  const replay = new URLSearchParams(window.location.search).get("memoryReplay") !== "off";
  const ts = "2026-11-05T00:00:00Z";
  const sessions: SessionSummary[] = Array.from({ length: 40 }, (_, i) => ({
    sessionId: `memory-${i}`, machineId: "local", vendor: "claude", adapterId: "claude-tail", cwd: "C:/work/cadre",
    name: `Conversation ${i + 1}`, state: "dead", status: "ended", lastSeq: 0, startedAt: ts, modifiedAt: ts,
  }));
  store.getState().applyEvent({ type: "session.list.result", sessions });
  function events(sessionId: string, source: string): SessionEventMsg[] {
    return Array.from({ length: 64 }, (_, seq) => ({ type: "session.event", sessionId, seq,
      ts: new Date(Date.parse(ts) + seq * 1000).toISOString(),
      event: seq % 8 === 0 ? { kind: "user_message", data: { text: `${source} ${sessionId} turn ${seq}` } }
        : { kind: "assistant_text", data: { text: JSON.parse(JSON.stringify(`${source} ${sessionId} ${seq}: ` + "sample response ".repeat(1024))) } },
    }));
  }
  const send = mock.send.bind(mock);
  mock.send = (command) => {
    send(command);
    if (command.type === "session.attach" && replay) {
      queueMicrotask(() => { for (const event of events(command.sessionId, "Replay")) mock.emit(event); });
    }
    if (command.type === "session.history") {
      queueMicrotask(() => mock.emit({ type: "session.history.result", requestId: command.requestId,
        sessionId: command.sessionId, machineId: command.machineId,
        events: events(command.sessionId, "History"), hasMore: false }));
    }
  };
}

export function SessionMemoryScenario() {
  const [selected, setSelected] = useState<number>();
  const [next, setNext] = useState(0);
  const retained = useSessionState((state) => JSON.stringify({
    transcripts: state.transcripts.size, history: state.history.size, review: state.roundHistoryViews.size,
  }));
  return <div className="flex h-full flex-col">
    <div className="flex shrink-0 items-center gap-4 border-b p-2">
      <button onClick={() => { setSelected(next); setNext((next + 1) % 40); }}>Open next session</button>
      <button disabled={selected === undefined} onClick={() => setSelected(undefined)}>Close session</button>
      <button onClick={() => setSelected(0)}>Reopen first session</button>
      <output aria-label="Retained sessions">{retained}</output>
    </div>
    {selected === undefined ? <div className="p-4">No session open</div>
      : <SessionPanel key={selected} sessionId={`memory-${selected}`} />}
  </div>;
}
