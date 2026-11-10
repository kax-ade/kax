/**
 * Retained client state after visiting chats, independent of renderer warm-up or allocator RSS.
 * From packages/client: node --expose-gc --import tsx perf/session-memory.mjs
 * Each chat receives 1 MiB of unique replay plus 1 MiB of paged history, then closes.
 * GC is measurement only; the app must release its references without requesting GC.
 */
import { createSessionStore } from "../src/store/store.ts";
import { createController } from "../src/store/controller.ts";

if (!global.gc) throw new Error("Run with --expose-gc");
const listeners = new Set();
const engine = {
  send: () => true,
  onEvent: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
  sendBinary: () => false, onBinary: () => () => {}, canReceiveBinary: () => true,
  connect() {}, connectWith() {}, disconnect() {}, status: () => "connected", transportInfo: () => undefined,
};
const store = createSessionStore();
const controller = createController(store, engine, { historyPrefetch: false });
store.getState().setConnection("connected");
const stamp = "2026-11-05T00:00:00Z";
const emit = (event) => { for (const fn of listeners) fn(event); };
const rows = Array.from({ length: 40 }, (_, i) => ({ sessionId: `memory-${i}`, machineId: "m",
  vendor: "claude", adapterId: "claude-tail", cwd: "/repo", state: "dead", status: "ended", name: `Conversation ${i + 1}`,
  lastSeq: 0, startedAt: stamp, modifiedAt: stamp }));
emit({ type: "session.list.result", sessions: rows });
function event(sessionId, seq, source) {
  // A parsed string owns its backing storage; repeat/concat alone can hide the retention in ropes.
  const text = JSON.parse(JSON.stringify(`${source}-${sessionId}-${seq}:` + "x".repeat(16 * 1024)));
  return { type: "session.event", sessionId, seq, ts: stamp, event: { kind: "assistant_text", data: { text } } };
}
function measure(visited) {
  global.gc();
  const state = store.getState();
  const eventCount = [...state.transcripts.values(), ...[...state.history.values()].map((h) => h.events)]
    .reduce((n, events) => n + events.length, 0);
  console.log(JSON.stringify({ visited, heapMiB: +(process.memoryUsage().heapUsed / 2 ** 20).toFixed(2),
    transcripts: state.transcripts.size, history: state.history.size, retainedEvents: eventCount }));
}
measure(0);
for (let i = 0; i < rows.length; i++) {
  const sessionId = rows[i].sessionId;
  controller.attach(sessionId);
  for (let seq = 0; seq < 64; seq++) emit(event(sessionId, seq, "replay"));
  await new Promise((r) => setTimeout(r, 20));
  store.getState().applyHistoryPage(sessionId, { events: Array.from({ length: 64 }, (_, seq) => event(sessionId, seq, "history")), hasMore: false });
  controller.detach(sessionId);
  await new Promise((r) => setTimeout(r, 0));
  if ((i + 1) % 10 === 0) measure(i + 1);
}
controller.dispose?.();
