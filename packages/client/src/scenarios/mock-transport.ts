import type { ClientCommandMsg, DaemonEventMsg } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport/client";

export interface ScenarioHandle {
  sent: ClientCommandMsg[];
  emit(event: DaemonEventMsg): void;
}

declare global {
  interface Window {
    __cadreScenario?: ScenarioHandle;
  }
}

export class MockSessionTransport implements SessionTransport {
  public readonly sent: ClientCommandMsg[] = [];
  private readonly handlers = new Set<(event: DaemonEventMsg) => void>();

  async connect(): Promise<void> {
    return Promise.resolve();
  }

  send(command: ClientCommandMsg): void {
    this.sent.push(command);
    if (command.type === "session.rounds") {
      queueMicrotask(() => this.emit({ type: "session.rounds.result", machineId: command.machineId,
        requestId: command.requestId, sessionId: command.sessionId, count: 0, rounds: [], events: [], hasMore: false }));
    }
  }

  onEvent(handler: (event: DaemonEventMsg) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  async close(): Promise<void> {
    return Promise.resolve();
  }

  emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  handle(): ScenarioHandle {
    return {
      sent: this.sent,
      emit: (event) => this.emit(event),
    };
  }
}
