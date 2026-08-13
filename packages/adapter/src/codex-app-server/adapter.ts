import { spawn } from "node:child_process";
import { AsyncEventQueue } from "../internal/queue.js";
import { codexAvailability } from "../availability.js";
import { JsonRpcClient, type Transport } from "./client.js";
import {
  codexAppServerEnv,
  codexSpawnError,
  resolveCodexAppServerCommand,
  type CodexAppServerCommand,
} from "./executable.js";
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
  /** The `codex` this adapter would spawn, resolved without spawning it. */
  readonly probe = codexAvailability;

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
  private threadId: string | undefined;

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
    // codex app-server handshake (verified against codex-cli 0.133): initialize →
    // initialized notification → thread/start (fresh) OR thread/resume when
    // opts.args.resumeThreadId is set (returns the thread to run turns on).
    await this.client.request("initialize", {
      clientInfo: { name: "cadre", title: null, version: "0.0.0" },
      capabilities: null,
    });
    this.client.notify("initialized");
    const resumeThreadId =
      typeof opts.args?.resumeThreadId === "string" ? opts.args.resumeThreadId : undefined;
    // Omitted entirely when the binding names no model, so a thread started without one is the
    // byte-identical request that ships today.
    const model = opts.model === undefined ? {} : { model: opts.model };
    if (resumeThreadId) {
      const result = (await this.client.request("thread/resume", {
        threadId: resumeThreadId,
        cwd: opts.cwd,
        approvalPolicy: "on-request",
        ...model,
      })) as { thread?: { id?: string } } | undefined;
      this.threadId = result?.thread?.id ?? resumeThreadId;
    } else {
      const result = (await this.client.request("thread/start", {
        cwd: opts.cwd,
        approvalPolicy: "on-request",
        ...model,
      })) as { thread?: { id?: string } } | undefined;
      this.threadId = result?.thread?.id;
    }
  }

  get vendorSessionId(): string | undefined {
    return this.threadId;
  }

  async send(text: string): Promise<void> {
    if (!this.threadId) return;
    await this.client.request("turn/start", {
      threadId: this.threadId,
      input: [{ type: "text", text, text_elements: [] }],
    });
  }

  /**
   * The one adapter that can. `acceptForSession` below is the vendor's own persistent allow, so
   * "don't ask again for this session" is a promise this session actually keeps — see
   * {@link AgentSession.sessionScopedApprovals} for why every other adapter declines the scope
   * rather than quietly treating it as a one-shot.
   */
  readonly sessionScopedApprovals = true;

  async respondPermission(requestId: string, decision: "allow" | "deny", scope: "once" | "session"): Promise<void> {
    const req = this.approvals.get(requestId);
    if (!req) return;
    this.approvals.delete(requestId);
    // Two reply dialects (live-validated against codex-cli 0.133): the v2
    // item/*/requestApproval requests deserialize a CommandExecutionRequestApprovalResponse
    // ("accept" | "acceptForSession" | "decline" | "cancel" | ...) and REJECT the legacy
    // "approved"/"denied" variants; the legacy execCommandApproval/applyPatchApproval
    // requests use "approved"/"denied".
    const method = (req as any).method as string;
    const value = method.startsWith("item/")
      ? decision === "allow"
        ? scope === "session" ? "acceptForSession" : "accept"
        : "decline"
      : decision === "allow" ? "approved" : "denied";
    this.client.respond((req as any).id, { decision: value });
  }

  async stop(): Promise<void> {
    this.client.close();
    this.events.close();
  }
}

/**
 * The `codex` this spawns is resolved rather than left to the OS (see `./executable.ts`): the
 * `CADRE_CODEX_PATH` override exists precisely for machines where `codex` is not on `PATH`, and
 * until now it moved only the `codex-sdk` driver — not this one, which is what `codex` maps to.
 * A bare `codex` remains the last resort, so an install the OS can find and this walk cannot is
 * spawned exactly as it is today.
 */
function defaultConnect(opts: SpawnOptions): JsonRpcClient {
  const resolved = resolveCodexAppServerCommand();
  const env = codexAppServerEnv(resolved.pathDirs, process.env, process.platform, opts.env);
  const child = spawn(resolved.command, ["app-server"], {
    cwd: opts.cwd,
    stdio: ["pipe", "pipe", "inherit"],
    // Omitted unless there are sidecars to prepend, so the child keeps inheriting this process's
    // environment as it always has rather than receiving a snapshot of it.
    ...(env === undefined ? {} : { env }),
  });
  const transport = stdioTransport(child, resolved);
  return new JsonRpcClient(transport);
}

function stdioTransport(
  child: ReturnType<typeof spawn>,
  resolved: CodexAppServerCommand,
): Transport {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  let failure: Error | undefined;
  // A child that never started still has pipes, so the spawn failure and the doomed writes to them
  // both arrive as `error` events — unhandled, they are an uncaught exception that takes the daemon
  // down with `ENOENT` and no hint of what to do about it.
  child.on("error", (err) => {
    failure = codexSpawnError(err, resolved);
    incoming.close();
  });
  child.stdin?.on("error", () => {});
  child.stdout?.on("error", () => {});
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
    failure: () => failure,
  };
}
