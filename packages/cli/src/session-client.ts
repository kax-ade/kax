import type { ClientCommandMsg, DaemonEventMsg, Vendor } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport";
import { formatEvent } from "./format.js";

export type PermissionPolicy = "allow" | "deny" | "prompt";

export interface RunSessionOptions {
  client: SessionTransport;
  spawn: { vendor: Vendor; cwd: string; adapterId?: string };
  permissions: PermissionPolicy;
  userId: string;
  name: string;
  lock: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>;
}

export async function runSession(options: RunSessionOptions): Promise<void> {
  const { client, spawn, permissions, userId, name, lock, stdout, stderr, input } = options;

  let sessionId: string | undefined;
  let counter = 0;
  const buffered: string[] = [];
  let awaitingPromptAnswer: ((line: string) => void) | undefined;

  const sendInput = (text: string): void => {
    if (!sessionId) return;
    const command: ClientCommandMsg = {
      type: "session.input",
      sessionId,
      userId,
      text,
      clientMsgId: `${userId}-${counter++}`,
    };
    client.send(command);
  };

  const respond = (requestId: string, decision: "allow" | "deny"): void => {
    if (!sessionId) return;
    const command: ClientCommandMsg = {
      type: "permission.decision",
      sessionId,
      requestId,
      userId,
      decision,
      scope: "once",
    };
    client.send(command);
  };

  const unsubscribe = client.onEvent((event: DaemonEventMsg) => {
    if (event.type === "turn") {
      stderr(event.holder ? `🔑 held by ${event.holder.name}` : "🔑 keyboard free");
      return;
    }
    if (event.type !== "session.event") return;
    const { kind, data } = event.event;
    const d = (data ?? {}) as Record<string, unknown>;

    if (kind === "status" && d.phase === "spawned") {
      sessionId = event.sessionId;
      if (lock) client.send({ type: "turn.acquire", sessionId });
      for (const line of buffered) sendInput(line);
      buffered.length = 0;
      return;
    }
    if (kind === "permission_request") {
      const requestId = String(d.requestId ?? "");
      if (permissions === "allow") return respond(requestId, "allow");
      if (permissions === "deny") return respond(requestId, "deny");
      stderr(`${formatEvent(event)} — approve? [y/N]`);
      awaitingPromptAnswer = (line) => respond(requestId, /^y(es)?$/i.test(line.trim()) ? "allow" : "deny");
      return;
    }
    if (kind === "approval_resolved") {
      const verb = d.decision === "allow" ? "approved" : "denied";
      stdout(`${String(d.name ?? d.userId ?? "?")} ${verb} ${String(d.requestId ?? "")}`);
      return;
    }
    if (kind === "error") stderr(formatEvent(event));
    else stdout(formatEvent(event));
  });

  const spawnCommand: ClientCommandMsg = {
    type: "session.spawn",
    machineId: "cli",
    vendor: spawn.vendor,
    cwd: spawn.cwd,
    args: spawn.adapterId ? { adapterId: spawn.adapterId } : {},
  };

  try {
    await client.connect();
    client.send({ type: "client.hello", userId, name });
    client.send(spawnCommand);
    for await (const line of input) {
      if (awaitingPromptAnswer) {
        const answer = awaitingPromptAnswer;
        awaitingPromptAnswer = undefined;
        answer(line);
        continue;
      }
      if (!sessionId) {
        buffered.push(line);
        continue;
      }
      sendInput(line);
    }
  } finally {
    if (lock && sessionId) client.send({ type: "turn.release", sessionId });
    unsubscribe();
    await client.close();
  }
}
