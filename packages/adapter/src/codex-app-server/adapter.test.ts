import { describe, it, expect, vi } from "vitest";
import { AsyncEventQueue } from "../internal/queue.js";
import { JsonRpcClient } from "./client.js";
import { CodexAppServerAdapter } from "./adapter.js";
import type { JsonRpcMessage } from "./protocol.js";
import type { NormalizedEvent } from "../types.js";

function fakeClient() {
  const incoming = new AsyncEventQueue<JsonRpcMessage>();
  const sent: JsonRpcMessage[] = [];
  const close = vi.fn();
  const client = new JsonRpcClient(
    { send: (m) => sent.push(m), messages: incoming, close },
    {},
  );
  // initialize/thread/turn requests resolve immediately by auto-responding.
  // thread/start must return a thread so the session captures a threadId.
  const origRequest = client.request.bind(client);
  (client as any).request = (method: string, params?: unknown) => {
    const p = origRequest(method, params);
    const last = sent[sent.length - 1];
    const result =
      method === "thread/start"
        ? { thread: { id: "t-1" } }
        : method === "thread/resume"
          ? { thread: { id: "t-resumed" } }
          : {};
    if (last && "id" in last) incoming.push({ jsonrpc: "2.0", id: last.id, result });
    return p;
  };
  return { incoming, sent, close, client };
}

async function take(it: AsyncIterable<NormalizedEvent>, n: number): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const x of it) { out.push(x); if (out.length >= n) break; }
  return out;
}

describe("CodexAppServerAdapter", () => {
  it("advertises codex identity with interactive approvals", () => {
    const { client } = fakeClient();
    const a = new CodexAppServerAdapter({ connect: () => client });
    expect(a.id).toBe("codex-app-server");
    expect(a.vendor).toBe("codex");
    expect(a.capabilities.interactiveApprovals).toBe(true);
  });

  it("streams normalized notifications", async () => {
    const { incoming, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    incoming.push({
      jsonrpc: "2.0",
      method: "item/completed",
      params: { item: { id: "msg-1", type: "agentMessage", text: "hi" } },
    });
    expect(await take(session.events, 1)).toEqual([{ kind: "assistant_text", data: { text: "hi" } }]);
  });

  it("sends a turn/start with the captured threadId on input", async () => {
    const { sent, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    await session.send("hello");
    const turn = sent.find((m) => (m as any).method === "turn/start") as any;
    expect(turn).toBeDefined();
    expect(turn.params).toEqual({ threadId: "t-1", input: [{ type: "text", text: "hello", text_elements: [] }] });
  });

  it("carries the binding's model into thread/start and thread/resume", async () => {
    const fresh = fakeClient();
    await new CodexAppServerAdapter({ connect: () => fresh.client }).start({ cwd: "/x", model: "gpt-5" });
    expect((fresh.sent.find((m) => (m as any).method === "thread/start") as any).params.model).toBe("gpt-5");

    const resumed = fakeClient();
    await new CodexAppServerAdapter({ connect: () => resumed.client }).start({
      cwd: "/x", model: "gpt-5", args: { resumeThreadId: "t-existing" },
    });
    expect((resumed.sent.find((m) => (m as any).method === "thread/resume") as any).params.model).toBe("gpt-5");
  });

  it("omits model when the binding names none, so the request is byte-identical to today's", async () => {
    const { sent, client } = fakeClient();
    await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    // toStrictEqual, not toEqual: an unconditional `{ model: opts.model }` puts `model: undefined`
    // on the wire, which toEqual would wave through.
    expect((sent.find((m) => (m as any).method === "thread/start") as any).params)
      .toStrictEqual({ cwd: "/x", approvalPolicy: "on-request" });
  });

  it("exposes the started thread id as vendorSessionId", async () => {
    const { client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    expect(session.vendorSessionId).toBe("t-1");
  });

  it("resumes an existing thread via thread/resume when args.resumeThreadId is set", async () => {
    const { sent, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({
      cwd: "/x",
      args: { resumeThreadId: "t-existing" },
    });
    const resume = sent.find((m) => (m as any).method === "thread/resume") as any;
    expect(resume).toBeDefined();
    expect(resume.params.threadId).toBe("t-existing");
    // must not also start a fresh thread
    expect(sent.find((m) => (m as any).method === "thread/start")).toBeUndefined();
    expect(session.vendorSessionId).toBe("t-resumed");
  });

  it("falls back to the requested resumeThreadId when thread/resume omits thread.id", async () => {
    const { incoming, sent, client } = fakeClient();
    // Bypass the fakeClient auto-response by re-pointing to the real underlying
    // JsonRpcClient.prototype.request for this client instance, then supply our
    // own response (with no thread.id) only for thread/resume.
    const realRequest = JsonRpcClient.prototype.request.bind(client);
    (client as any).request = (method: string, params?: unknown) => {
      const p = realRequest(method, params);
      const last = sent[sent.length - 1];
      const result =
        method === "thread/resume"
          ? {} // omit thread.id to exercise the ?? fallback
          : method === "thread/start"
            ? { thread: { id: "t-1" } }
            : {};
      if (last && "id" in last) incoming.push({ jsonrpc: "2.0", id: last.id, result });
      return p;
    };
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({
      cwd: "/x",
      args: { resumeThreadId: "t-existing" },
    });
    expect(session.vendorSessionId).toBe("t-existing");
  });

  it("turns an approval server-request into permission_request and replies on decision", async () => {
    const { incoming, sent, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    incoming.push({ jsonrpc: "2.0", id: 77, method: "execCommandApproval", params: { command: "rm" } });
    const [perm] = await take(session.events, 1);
    expect(perm.kind).toBe("permission_request");
    expect((perm.data as any).requestId).toBe("77");
    await session.respondPermission("77", "allow", "once");
    const reply = sent.find((m) => "id" in m && (m as any).id === 77 && "result" in m);
    expect(reply).toBeDefined();
    // legacy dialect keeps approved/denied
    expect((reply as any).result).toEqual({ decision: "approved" });
  });

  it("replies to item/*/requestApproval in the v2 dialect (accept / acceptForSession / decline)", async () => {
    // codex-cli 0.133 rejects the legacy "approved" variant on item/* requests
    // (live-validated: unknown variant `approved`, expected `accept` | `acceptForSession` | ... | `decline` | `cancel`)
    const { incoming, sent, client } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    const push = (id: number) =>
      incoming.push({ jsonrpc: "2.0", id, method: "item/commandExecution/requestApproval", params: { itemId: `c-${id}` } });
    const replyFor = (id: number) => (sent.find((m) => "id" in m && (m as any).id === id && "result" in m) as any)?.result;

    push(1);
    await take(session.events, 1);
    await session.respondPermission("1", "allow", "once");
    expect(replyFor(1)).toEqual({ decision: "accept" });

    push(2);
    await take(session.events, 1);
    await session.respondPermission("2", "allow", "session");
    expect(replyFor(2)).toEqual({ decision: "acceptForSession" });

    push(3);
    await take(session.events, 1);
    await session.respondPermission("3", "deny", "once");
    expect(replyFor(3)).toEqual({ decision: "decline" });
  });

  it("stop() closes the transport (would kill the child process)", async () => {
    const { client, close } = fakeClient();
    const session = await new CodexAppServerAdapter({ connect: () => client }).start({ cwd: "/x" });
    await session.stop();
    expect(close).toHaveBeenCalledOnce();
  });
});
