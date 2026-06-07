import { spawn } from "node:child_process";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient, type Transport } from "./client.js";
import { isApprovalMethod, type JsonRpcMessage } from "./protocol.js";
import { normalizeAppServerNotification } from "./normalize.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export interface CodexAppServerDeps {
  connect: (opts: SpawnOptions) => JsonRpcClient;
}

export class CodexAppServerAdapter implements AgentAdapter {
  readonly id = "codex-app-server";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: true };

  constructor(
    private readonly deps: CodexAppServerDeps = { connect: defaultConnect },
  ) {}

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const session = new CodexAppServerSession(this.deps.connect(opts));
    await session.init(opts);
    return session;
  }
}

class CodexAppServerSession implements AgentSession {
  readonly events = new AsyncEventQueue<NormalizedEvent>();
  private readonly approvals = new Map<string, JsonRpcMessage>();

  constructor(private readonly client: JsonRpcClient) {
    this.client.setHandlers({
      onNotification: (m: JsonRpcMessage) => {
        for (const ev of normalizeAppServerNotification((m as any).method, (m as any).params)) {
          this.events.push(ev);
        }
      },
      onServerRequest: (m: JsonRpcMessage) => {
        const method = (m as any).method as string;
        if (!isApprovalMethod(method)) return;
        const requestId = String((m as any).id);
        this.approvals.set(requestId, m);
        this.events.push({ kind: "permission_request", data: { requestId, tool: method, input: (m as any).params } });
      },
    });
    this.client.start();
  }

  async init(opts: SpawnOptions): Promise<void> {
    await this.client.request("initialize", { clientInfo: { name: "cadre-adapter" }, cwd: opts.cwd });
  }

  async send(text: string): Promise<void> {
    this.client.notify("turn/start", { input: text });
  }

  async respondPermission(requestId: string, decision: "allow" | "deny", _scope: "once" | "session"): Promise<void> {
    const req = this.approvals.get(requestId);
    if (!req) return;
    this.approvals.delete(requestId);
    this.client.respond((req as any).id, { decision: decision === "allow" ? "approved" : "denied" });
  }

  async stop(): Promise<void> {
    this.client.close();
    this.events.close();
  }
}

function defaultConnect(opts: SpawnOptions): JsonRpcClient {
  const child = spawn("codex", ["app-server"], { cwd: opts.cwd, stdio: ["pipe", "pipe", "inherit"] });
  const transport = stdioTransport(child);
  return new JsonRpcClient(transport);
}

function stdioTransport(child: ReturnType<typeof spawn>): Transport {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  let buffer = "";
  child.stdout!.setEncoding("utf8");
  child.stdout!.on("data", (chunk: string) => {
    buffer += chunk;
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        try {
          incoming.push(JSON.parse(line) as JsonRpcMessage);
        } catch {
          // ignore non-JSON lines
        }
      }
    }
  });
  child.on("close", () => incoming.close());
  return {
    send: (m) => child.stdin!.write(JSON.stringify(m) + "\n"),
    messages: incoming,
    close: () => { child.kill(); },
  };
}
