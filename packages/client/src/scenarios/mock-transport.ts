import type { ClientCommandMsg, DaemonEventMsg, FolderVerdictMsg } from "@cadre/protocol";

/**
 * What the scenario machine says about a folder when the import page asks (`project.vetFolders`,
 * #1382), by path. A path not in the map is an ordinary folder. Cleared for every scenario.
 */
export const scenarioFolderVerdicts = new Map<string, Omit<FolderVerdictMsg, "path">>();
import type { SessionTransport, TransportInfo } from "@cadre/transport/client";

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

  /**
   * @param reportTransport What `transportInfo()` answers: the data path the scenario seeded.
   *   The controller writes `engine.transportInfo()` into the store after **every** inbound event,
   *   so a mock that reported nothing erased a seeded `direct` / `p2p` the moment it answered any
   *   command - which is how the `machine.environment.check` reply (#1380) took the transport chip
   *   off `local-boot`'s connection page.
   */
  constructor(private readonly reportTransport: () => TransportInfo | undefined = () => undefined) {}

  transportInfo(): TransportInfo {
    // `undefined` when the scenario seeded no transport (a disconnected one), which is exactly what
    // the engine passes on: it reads this as `client?.transportInfo?.()` into a `TransportInfo |
    // undefined` slot. The interface is stricter because every real transport always has a mode.
    return this.reportTransport() as TransportInfo;
  }

  async connect(): Promise<void> {
    return Promise.resolve();
  }

  send(command: ClientCommandMsg): void {
    this.sent.push(command);
    if (command.type === "fs.openNative") {
      // What the daemon answers on the local socket (`crates/cadred/src/native_open.rs`): a script
      // or an executable is refused until the person confirms; anything else "opens". Nothing is
      // opened, of course - the e2e reads `sent` to see what was asked.
      const runs = /\.(sh|bat|cmd|ps1|exe|msi|command|app|js|vbs)$/i.test(command.path);
      queueMicrotask(() => this.emit({
        type: "fs.openNative.result", requestId: command.requestId, machineId: command.machineId, path: command.path,
        ...(command.action === "open" && runs && command.allowExecutable !== true
          ? {
              error: "EACCES opening this file with its default program would run it",
              errorDetail: { code: "EACCES", message: "opening this file with its default program would run it", denied: "executable" },
            }
          : {}),
      }));
    }
    if (command.type === "project.vetFolders") {
      queueMicrotask(() => this.emit({ type: "project.vetFolders.result", machineId: command.machineId,
        requestId: command.requestId, folders: command.paths.map((path) => ({ path, ...scenarioFolderVerdicts.get(path) })) }));
    }
    // The environment check (#1380): a scenario machine has nothing wrong with it unless the scenario
    // says otherwise through its controller, and must not leave Home "checking" for the check's deadline.
    if (command.type === "machine.environment.check") {
      queueMicrotask(() => this.emit({ type: "machine.environment.result", machineId: command.machineId,
        requestId: command.requestId, issues: [] }));
    }
    // Providers also renders inside quick setup. Answer its private read so the setup gate can
    // drain outstanding requests on dismissal instead of waiting for the controller's timeout.
    if (command.type === "machine.providerAccounts.read") {
      queueMicrotask(() => this.emit({ type: "machine.providerAccounts.result", machineId: command.machineId,
        requestId: command.requestId, revision: "scenario-empty", accounts: [], selected: [] }));
    }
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
