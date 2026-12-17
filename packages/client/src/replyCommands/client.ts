import type { ClientCommandMsg, DaemonEventMsg, ReplyCommandInfo } from "@kax/protocol";

interface CommandEngine {
  status(): string;
  send(command: ClientCommandMsg): boolean;
  onEvent(listener: (event: DaemonEventMsg) => void): () => void;
  onStatusChange?(listener: (status: string) => void): () => void;
  onReconnect?(listener: () => void): () => void;
}

export interface CommandRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly sourceId: string;
  readonly command: string;
  readonly info?: ReplyCommandInfo | undefined;
  readonly output: string;
  readonly error?: string | undefined;
  readonly problem?: "notSent" | "noAck" | undefined;
  readonly uncertain: boolean;
}
const MAX_OUTPUT = 262144;
// The daemon adds a bounded terminal-mode preamble to its 256 KiB byte ring.
const MAX_SNAPSHOT = MAX_OUTPUT + 4096;
const key = (sessionId: string, sourceId: string) => JSON.stringify([sessionId, sourceId]);
/** A controller-owned correlator; mounting a fence never starts a process. */
export class ReplyCommandClient {
  private serverHistoryFull = false;
  private readonly runs = new Map<string, CommandRun>();
  private readonly bySource = new Map<string, string>();
  private readonly listeners = new Set<() => void>();
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly awaitingSnapshot = new Set<string>();
  private readonly decoders = new Map<string, TextDecoder>();
  private readonly disposeHandlers: (() => void)[];
  constructor(private readonly engine: CommandEngine, private readonly newId: () => string = () => crypto.randomUUID()) {
    this.disposeHandlers = [engine.onEvent((event) => this.receive(event))];
    const status = engine.onStatusChange?.((next) => {
      if (next === "connected") this.reattach();
      this.notify();
    });
    if (status) this.disposeHandlers.push(status);
    const reconnect = engine.onReconnect?.(() => this.reattach());
    if (reconnect) this.disposeHandlers.push(reconnect);
  }
  subscribe = (listener: () => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };
  get(sessionId: string, sourceId: string): CommandRun | undefined {
    const id = this.bySource.get(key(sessionId, sourceId));
    return id ? this.runs.get(id) : undefined;
  }
  hasCapacity = () => !this.serverHistoryFull && this.runs.size < 128;
  connected = () => this.engine.status() === "connected";
  start(sessionId: string, sourceId: string, command: string): void {
    const previous = this.get(sessionId, sourceId);
    if (previous && (previous.uncertain || previous.info?.status === "running")) return;
    if (!this.hasCapacity()) return;
    const runId = this.newId();
    const run: CommandRun = { runId, sessionId, sourceId, command, output: "", uncertain: true };
    this.runs.set(runId, run);
    this.bySource.set(key(sessionId, sourceId), runId);
    this.notify();
    this.expectReply(runId);
    if (!this.engine.send({ type: "reply.command.run", runId, sessionId, sourceId, command })) {
      this.clearTimer(runId);
      this.update(runId, { problem: "notSent", uncertain: false });
    }
  }
  stop(runId: string): void { this.send({ type: "reply.command.stop", runId }, runId); }
  check(runId: string): void { this.expectReply(runId); this.send({ type: "reply.command.attach", runId }, runId); }
  input(runId: string, text: string): void {
    const data = new TextEncoder().encode(text);
    for (let offset = 0; offset < data.length; offset += 16000) {
      this.send({ type: "reply.command.input", runId, dataB64: btoa(String.fromCharCode(...data.subarray(offset, offset + 16000))) }, runId);
    }
  }
  resize(runId: string, cols: number, rows: number): void {
    this.send({ type: "reply.command.resize", runId, cols, rows }, runId);
  }
  reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.serverHistoryFull = false;
    this.timers.clear(); this.runs.clear(); this.bySource.clear(); this.decoders.clear(); this.awaitingSnapshot.clear(); this.notify();
  }
  dispose(): void { this.reset(); for (const dispose of this.disposeHandlers) dispose(); this.listeners.clear(); }
  private send(command: ClientCommandMsg, runId: string): void {
    if (!this.engine.send(command)) this.update(runId, { problem: "notSent", uncertain: true });
  }
  private reattach(): void { for (const run of this.runs.values()) this.check(run.runId); }
  private expectReply(runId: string): void {
    this.clearTimer(runId);
    this.timers.set(runId, setTimeout(() => {
      this.timers.delete(runId);
      this.update(runId, { problem: "noAck", uncertain: true });
    }, 10000));
  }
  private clearTimer(runId: string): void { const timer = this.timers.get(runId); if (timer) clearTimeout(timer); this.timers.delete(runId); }
  private update(runId: string, patch: Partial<CommandRun>): void {
    const run = this.runs.get(runId);
    if (!run) return;
    this.runs.set(runId, { ...run, ...patch }); this.notify();
  }
  private notify(): void { for (const listener of this.listeners) listener(); }
  /** Native bridges already route binary frames, without the wire envelope. */
  terminalData(terminalId: string, dataB64: string, snapshot: boolean): void {
    this.receive({ type: snapshot ? "shell.snapshot" : "shell.output", terminalId, dataB64 });
  }
  private receive(event: DaemonEventMsg | { type: "shell.output" | "shell.snapshot"; terminalId: string; dataB64: string }): void {
    if (event.type === "reply.command.state") {
      const existing = this.runs.get(event.run.runId);
      if (!existing || existing.sessionId !== event.run.sessionId || existing.sourceId !== event.run.sourceId || existing.command !== event.run.command) return;
      // Attach replies can race completion. A retained run never returns to an earlier lifecycle.
      if (existing.info && existing.info.status !== "running" && event.run.status !== existing.info.status) return;
      if (existing.info?.exitCode !== undefined && event.run.exitCode === undefined) return;
      this.clearTimer(existing.runId);
      this.update(existing.runId, { info: event.run, uncertain: false, error: undefined, problem: undefined });
    } else if (event.type === "reply.command.error") {
      if (this.runs.has(event.runId) && event.message.startsWith("reply command history is full")) this.serverHistoryFull = true;
      this.clearTimer(event.runId);
      this.update(event.runId, { error: event.message, problem: undefined, uncertain: false, ...(event.message === "no such reply command" ? { info: undefined } : {}) });
    } else if (event.type === "shell.snapshot" || event.type === "shell.output") {
      const run = [...this.runs.values()].find((r) => r.info?.terminalId === event.terminalId);
      if (!run) return;
      if (event.type === "shell.output" && this.awaitingSnapshot.has(run.runId)) return;
      if (event.type === "shell.snapshot") this.awaitingSnapshot.delete(run.runId);
      let bytes: Uint8Array;
      try { bytes = Uint8Array.from(atob(event.dataB64), (c) => c.charCodeAt(0)); } catch { return; }
      let decoder = this.decoders.get(run.runId);
      if (!decoder || event.type === "shell.snapshot") { decoder = new TextDecoder(); this.decoders.set(run.runId, decoder); }
      const text = decoder.decode(bytes, { stream: true });
      const output = (event.type === "shell.snapshot" ? "" : run.output) + text;
      if (event.type === "shell.snapshot") {
        // A snapshot already starts at the daemon's safe escape boundary. Never request another
        // snapshot recursively when the mode preamble puts it just above the ring's byte limit.
        if (output.length <= MAX_SNAPSHOT) this.update(run.runId, { output });
      } else if (output.length > MAX_SNAPSHOT) {
        // The daemon's PTY ring chooses an escape-sequence boundary. Cutting a string here could
        // leave an OSC or CSI half-open in the emulator, so replace it with an authorized snapshot.
        this.awaitingSnapshot.add(run.runId);
        this.send({ type: "reply.command.attach", runId: run.runId }, run.runId);
      } else this.update(run.runId, { output });
    }
  }
}
