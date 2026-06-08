import { randomUUID } from "node:crypto";
import type { AgentAdapter } from "@cadre/adapter";
import type { ClientCommandMsg, DaemonEventMsg, SessionSummary, Vendor } from "@cadre/protocol";
import type { ReplyContext } from "@cadre/transport";
import { AdapterRegistry } from "./registry.js";
import { Session } from "./session.js";

export type DaemonEventHandler = (event: DaemonEventMsg) => void;

export interface SessionManagerDeps {
  registry: AdapterRegistry;
  newId?: () => string;
  now?: () => string;
}

export class SessionManager {
  private readonly registry: AdapterRegistry;
  private readonly newId: () => string;
  private readonly now: () => string;
  private readonly sessions = new Map<string, Session>();
  private readonly summaries = new Map<string, SessionSummary>();
  private readonly handlers = new Set<DaemonEventHandler>();

  constructor(deps: SessionManagerDeps) {
    this.registry = deps.registry;
    this.newId = deps.newId ?? (() => randomUUID());
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  onEvent(handler: DaemonEventHandler): () => void {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  handle(command: ClientCommandMsg, ctx: ReplyContext = { reply: () => {} }): void {
    switch (command.type) {
      case "session.spawn":
        this.spawn(command);
        return;
      case "session.input":
        this.input(command);
        return;
      case "permission.decision":
        this.decision(command);
        return;
      case "session.list":
        ctx.reply({ type: "session.list.result", sessions: [...this.summaries.values()] });
        return;
      case "session.attach":
        this.attach(command, ctx);
        return;
    }
  }

  listSessions(): string[] {
    return [...this.sessions.keys()];
  }

  async stop(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    await session.stop();
    this.summaries.delete(sessionId);
  }

  async stopAll(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map((session) => session.stop()));
    this.summaries.clear();
  }

  private emit(event: DaemonEventMsg): void {
    for (const handler of this.handlers) handler(event);
  }

  private emitError(sessionId: string, message: string): void {
    this.emit({
      type: "session.event",
      sessionId,
      seq: 0,
      ts: this.now(),
      event: { kind: "error", data: { message } },
    });
  }

  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const adapter = this.registry.resolve(command.vendor, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(this.newId(), `no adapter for vendor ${command.vendor} (id ${resolvedId})`);
      return;
    }
    const sessionId = this.newId();
    void this.startSession(sessionId, adapter, command);
  }

  private async startSession(
    sessionId: string,
    adapter: AgentAdapter,
    command: Extract<ClientCommandMsg, { type: "session.spawn" }>,
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: command.cwd, args: command.args });
      const summary: SessionSummary = {
        sessionId,
        machineId: command.machineId,
        vendor: command.vendor,
        cwd: command.cwd,
        status: "running",
        startedAt: this.now(),
        lastSeq: -1,
      };
      this.summaries.set(sessionId, summary);
      const session = new Session(
        sessionId,
        agentSession,
        (e) => {
          if (e.type === "session.event" && e.sessionId === sessionId) summary.lastSeq = e.seq;
          this.emit(e);
        },
        this.now,
        {
          onClose: (id, status) => {
            // s is set before sessions in startSession, so it is present here; guard is defensive
            const s = this.summaries.get(id);
            if (s) {
              s.status = status;
              this.emit({ type: "session.lifecycle", sessionId: id, change: status, summary: { ...s } });
            }
          },
        },
      );
      this.sessions.set(sessionId, session);
      this.emit({ type: "session.lifecycle", sessionId, change: "created", summary: { ...summary } });
      session.begin();
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }

  private attach(
    command: Extract<ClientCommandMsg, { type: "session.attach" }>,
    ctx: ReplyContext,
  ): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      // reply to the requester only (not this.emit broadcast) — emitError would broadcast
      ctx.reply({
        type: "session.event",
        sessionId: command.sessionId,
        seq: 0,
        ts: this.now(),
        event: { kind: "error", data: { message: `unknown session ${command.sessionId}` } },
      });
      return;
    }
    for (const event of session.buffered(command.fromSeq)) ctx.reply(event);
  }

  private input(command: Extract<ClientCommandMsg, { type: "session.input" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    void session.send(command.text);
  }

  private decision(command: Extract<ClientCommandMsg, { type: "permission.decision" }>): void {
    const session = this.sessions.get(command.sessionId);
    if (!session) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    void session.respondPermission(command.requestId, command.decision, command.scope);
  }
}

function defaultIdHint(vendor: Vendor): string {
  return vendor === "claude" ? "claude" : "codex-app-server";
}
