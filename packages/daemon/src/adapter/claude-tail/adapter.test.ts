import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, appendFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeTailAdapter, ReadOnlySessionError } from "./adapter.js";
import type { AgentSession, NormalizedEvent } from "../types.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmpFile(content: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-ctail-"));
  dirs.push(d);
  const path = join(d, "sess.jsonl");
  await writeFile(path, content);
  return path;
}
async function take(events: AsyncIterable<NormalizedEvent>, n: number): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const e of events) { out.push(e); if (out.length === n) break; }
  return out;
}

/**
 * A real branched transcript, extracted from `~/.claude/projects` (Claude Code
 * 2.1.218) with the payloads scrubbed and the DAG left byte-identical. Its first
 * 42 records carry, in one file, the two shapes the reconstruction has to tell
 * apart:
 *
 *  - **a rewind** — four `user` records share one `parentUuid` because the human
 *    edited and re-sent the same prompt three times before running it; only the
 *    last one's subtree continues;
 *  - **parallel tool calls** — one assistant message written as several chained
 *    records (same `message.id`), each answered by its own `tool_result` record,
 *    which forks the chain without branching the conversation. The two results
 *    even land in the reverse of the order the calls were made.
 */
const BRANCHED_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/claude-branched.jsonl", import.meta.url));

/** Everything the mirror emits for a static file: the backfill plus a few polls. */
async function drain(session: AgentSession, ms = 200): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  const pump = (async () => { for await (const e of session.events) out.push(e); })();
  await new Promise((r) => setTimeout(r, ms));
  await session.stop();
  await pump;
  return out;
}

const textsOf = (events: NormalizedEvent[], kind: string): string[] =>
  events.filter((e) => e.kind === kind).map((e) => String((e.data as { text?: unknown }).text));

describe("ClaudeTailAdapter", () => {
  it("normalizes recognized transcript lines into real event kinds", async () => {
    const path = await tmpFile(
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }) + "\n",
    );
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "assistant_text", data: { text: "hi" } });
    await session.stop();
  });

  it("drops bookkeeping and unclassifiable lines instead of emitting raw JSON", async () => {
    // The first three lines of every real transcript are `last-prompt`, `mode`
    // and `permission-mode`; they used to make the first screenful pure JSON.
    const path = await tmpFile(
      [
        JSON.stringify({ type: "last-prompt", lastPrompt: "hi", leafUuid: "u", sessionId: "s" }),
        JSON.stringify({ type: "mode", mode: "normal", sessionId: "s" }),
        JSON.stringify({ type: "permission-mode", permissionMode: "bypassPermissions", sessionId: "s" }),
        JSON.stringify({ type: "cadre_unknown_record", sessionId: "s" }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }),
      ].join("\n") + "\n",
    );
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "assistant_text", data: { text: "hi" } });
    await session.stop();
  });

  it("keeps the raw line under args.rawUnknownLines (debug escape hatch)", async () => {
    const path = await tmpFile(JSON.stringify({ type: "cadre_unknown_record", sessionId: "s" }) + "\n");
    const session = await new ClaudeTailAdapter().start({
      cwd: "/x",
      args: { transcriptPath: path, pollMs: 10, rawUnknownLines: true },
    });
    const [ev] = await take(session.events, 1);
    expect(ev.kind).toBe("transcript_line");
    await session.stop();
  });

  it("mirrors a human turn as user_message", async () => {
    const path = await tmpFile(
      JSON.stringify({ type: "user", message: { role: "user", content: "ok" }, sessionId: "s" }) + "\n",
    );
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "user_message", data: { text: "ok" } });
    await session.stop();
  });

  it("rejects writes (read-only)", async () => {
    const path = await tmpFile("");
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    await expect(session.send("hello")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await expect(session.respondPermission("r", "allow", "once")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await session.stop();
  });

  it("declares interactiveApprovals: false", () => {
    expect(new ClaudeTailAdapter().capabilities.interactiveApprovals).toBe(false);
  });
});

describe("ClaudeTailAdapter on a branched transcript", () => {
  it("mirrors the surviving branch of a real rewind, not every branch in file order", async () => {
    const session = await new ClaudeTailAdapter().start({
      cwd: "/repo",
      args: { transcriptPath: BRANCHED_FIXTURE, pollMs: 10 },
    });
    const events = await drain(session);

    // The human edited one prompt three times before sending it. File order shows
    // all four; the conversation contains one.
    expect(textsOf(events, "user_message")).toEqual([
      "/model",
      "final: show the map tab on mobile, add the site name to the header, link the logo home, and keep the desktop layout unchanged",
    ]);
  });

  it("keeps every parallel tool call and its result, which fork the chain without branching the conversation", async () => {
    const session = await new ClaudeTailAdapter().start({
      cwd: "/repo",
      args: { transcriptPath: BRANCHED_FIXTURE, pollMs: 10 },
    });
    const events = await drain(session);

    // Six tool_use blocks live on the surviving branch, each in its own record,
    // four of them siblings of a record that also carries a tool_result child.
    const calls = events.filter((e) => e.kind === "tool_call");
    const results = events.filter((e) => e.kind === "tool_result");
    expect(calls).toHaveLength(6);
    expect(results).toHaveLength(5); // the sixth call is the fixture's last record
    // Every result pairs with a call that was emitted.
    const callIds = new Set(calls.map((e) => (e.data as { toolCallId: string }).toolCallId));
    for (const r of results) expect(callIds.has((r.data as { toolCallId: string }).toolCallId)).toBe(true);
  });

  it("says so when a live conversation is rewound instead of silently interleaving the branches", async () => {
    const first = await readFile(BRANCHED_FIXTURE, "utf8");
    const lines = first.split("\n").filter((l) => l.length > 0);
    // Everything up to and including the first of the four competing prompts.
    const head = lines.slice(0, 11);
    const path = await tmpFile(head.join("\n") + "\n");
    const session = await new ClaudeTailAdapter().start({ cwd: "/repo", args: { transcriptPath: path, pollMs: 10 } });
    const out: NormalizedEvent[] = [];
    const pump = (async () => { for await (const e of session.events) out.push(e); })();
    await new Promise((r) => setTimeout(r, 80));
    // ... then the human rewinds and re-sends an edited prompt.
    await appendFile(path, lines[18] + "\n");
    await new Promise((r) => setTimeout(r, 120));
    await session.stop();
    await pump;

    // The first prompt was already on the wire, so it cannot be unsent — but the
    // reader is told the conversation moved rather than being shown two prompts.
    expect(textsOf(out, "user_message")).toEqual([
      "/model",
      "draft one: show the map tab on mobile",
      "draft two: show the map tab on mobile, and add the site name to the header",
    ]);
    const phases = out.filter((e) => e.kind === "status").map((e) => (e.data as { phase: string }).phase);
    expect(phases).toContain("rewound");
  });
});
