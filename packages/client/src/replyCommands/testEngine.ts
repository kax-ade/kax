import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { Engine } from "../engine/engine.js";
/** In-memory wire shared by reply-command unit tests and the browser scenario. */
export function commandTestEngine() {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  const reconnects = new Set<() => void>();
  const sent: ClientCommandMsg[] = [];
  let accepts = true;
  const engine = {
    onEvent: (handler: (event: DaemonEventMsg) => void) => { handlers.add(handler); return () => { handlers.delete(handler); }; },
    onReconnect: (handler: () => void) => { reconnects.add(handler); return () => { reconnects.delete(handler); }; },
    send: (command: ClientCommandMsg) => { sent.push(command); return accepts; },
    status: () => "connected" as const,
  } as Engine;
  return { engine, sent, refuse: () => { accepts = false; }, fire: (event: DaemonEventMsg) => { for (const h of handlers) h(event); }, reconnect: () => { for (const h of reconnects) h(); } };
}
