import type { ClientCommandMsg, DaemonEventMsg, Vendor } from "@cadre/protocol";
import type { SessionTransport } from "@cadre/transport";
import { formatEvent } from "./format.js";

export type PermissionPolicy = "allow" | "deny" | "prompt";

export type RunSessionStart =
  /** `model` and `endpoint` are the binding's (design §2), not adapter passthrough. */
  | { mode: "spawn"; vendor: Vendor; cwd: string; adapterId?: string; model?: string; endpoint?: string }
  | { mode: "attach"; sessionId: string };

export interface RunSessionOptions {
  client: SessionTransport;
  start: RunSessionStart;
  permissions: PermissionPolicy;
  userId: string;
  name: string;
  lock: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  input: AsyncIterable<string>;
}

export async function runSession(options: RunSessionOptions): Promise<void> {
  const { client, start, permissions, userId, name, lock, stdout, stderr, input } = options;

  let sessionId: string | undefined = start.mode === "attach" ? start.sessionId : undefined;
  let counter = 0;
  const buffered: string[] = [];
  let awaitingPromptAnswer: ((line: string) => void) | undefined;
  /**
   * The request the y/N above is waiting on, so a withdrawal can take the question back.
   *
   * Held beside the closure rather than inside it: the closure's job is to answer, and the thing
   * that has to be compared against an incoming `permission_withdrawn` is the id. Without it the
   * next line the user typed - a message, most likely - would be eaten as an answer to a request
   * that no longer exists, and sent as a decision the daemon then refuses.
   */
  let awaitingRequestId: string | undefined;
  let turnAcquired = false;

  const acquireTurn = (): void => {
    if (!lock || !sessionId || turnAcquired) return;
    client.send({ type: "turn.acquire", sessionId });
    turnAcquired = true;
  };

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
      // Only for a run that actually takes part in the token. A session started without `--lock`
      // never acquires it, so every acquire and idle-expiry by *other* people produced a line about
      // a lock this run is not playing for — noise on a line-oriented interface.
      if (lock) stderr(event.holder ? `🔑 held by ${event.holder.name}` : "🔑 keyboard free");
      return;
    }
    if (event.type !== "session.event") return;
    const { kind, data } = event.event;
    const d = (data ?? {}) as Record<string, unknown>;

    if (start.mode === "spawn" && kind === "status" && d.phase === "spawned") {
      sessionId = event.sessionId;
      acquireTurn();
      for (const line of buffered) sendInput(line);
      buffered.length = 0;
      return;
    }
    if (kind === "permission_request") {
      const requestId = String(d.requestId ?? "");
      if (permissions === "allow") return respond(requestId, "allow");
      if (permissions === "deny") return respond(requestId, "deny");
      stderr(`${formatEvent(event)} — approve? [y/N]`);
      awaitingRequestId = requestId;
      awaitingPromptAnswer = (line) => respond(requestId, /^y(es)?$/i.test(line.trim()) ? "allow" : "deny");
      return;
    }
    if (kind === "permission_withdrawn") {
      // Said out loud, because the alternative is a prompt that silently stops meaning anything: a
      // user who has been staring at `? Bash — approve? [y/N]` for ten minutes needs to be told the
      // question was taken away, not left to discover it by answering.
      const requestId = String(d.requestId ?? "");
      stderr(`↩ ${requestId} withdrawn: ${String(d.reason ?? "it can no longer be answered")}`);
      if (awaitingRequestId === requestId) {
        awaitingRequestId = undefined;
        awaitingPromptAnswer = undefined;
      }
      return;
    }
    if (kind === "approval_resolved") {
      // Somebody else's decision is news; this run's own is not. `--permissions allow|deny` answers
      // every prompt silently and then printed "u-1 approved r-3" back at itself for each one, and
      // the interactive path echoed the y/N the user had just typed.
      if (d.userId === userId) return;
      const verb = d.decision === "allow" ? "approved" : "denied";
      stdout(`${String(d.name ?? d.userId ?? "?")} ${verb} ${String(d.requestId ?? "")}`);
      return;
    }
    if (kind === "error") stderr(formatEvent(event));
    else stdout(formatEvent(event));
  });

  try {
    await client.connect();
    client.send({ type: "client.hello", userId, name });
    if (start.mode === "spawn") {
      client.send({
        type: "session.spawn",
        machineId: "cli",
        vendor: start.vendor,
        cwd: start.cwd,
        args: {
          ...(start.adapterId === undefined ? {} : { adapterId: start.adapterId }),
          ...(start.model === undefined ? {} : { model: start.model }),
          ...(start.endpoint === undefined ? {} : { endpoint: start.endpoint }),
        },
      });
    } else {
      client.send({ type: "session.attach", sessionId: start.sessionId, fromSeq: 0 });
      acquireTurn();
    }
    for await (const line of input) {
      if (awaitingPromptAnswer) {
        const answer = awaitingPromptAnswer;
        awaitingPromptAnswer = undefined;
        awaitingRequestId = undefined;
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
    if (turnAcquired && sessionId) client.send({ type: "turn.release", sessionId });
    unsubscribe();
    await client.close();
  }
}
