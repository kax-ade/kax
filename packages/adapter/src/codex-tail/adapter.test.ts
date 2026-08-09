import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexTailAdapter } from "./adapter.js";
import { ReadOnlySessionError } from "../claude-tail/adapter.js";
import type { NormalizedEvent } from "../types.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmpFile(content: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-cxtail-")); dirs.push(d);
  const p = join(d, "sess.jsonl"); await writeFile(p, content); return p;
}
async function take(events: AsyncIterable<NormalizedEvent>, n: number): Promise<NormalizedEvent[]> {
  const out: NormalizedEvent[] = [];
  for await (const e of events) { out.push(e); if (out.length === n) break; }
  return out;
}

describe("CodexTailAdapter", () => {
  it("normalizes an agent_message rollout line into assistant_text", async () => {
    const path = await tmpFile(JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "hi" } }) + "\n");
    const session = await new CodexTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "assistant_text", data: { text: "hi" } });
    await session.stop();
  });

  it("drops an unclassifiable line instead of emitting raw JSON", async () => {
    const path = await tmpFile(
      JSON.stringify({ type: "cadre_unknown_record", payload: { type: "wat" } }) + "\n" +
        JSON.stringify({ type: "event_msg", payload: { type: "agent_message", message: "hi" } }) + "\n",
    );
    const session = await new CodexTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev).toEqual({ kind: "assistant_text", data: { text: "hi" } });
    await session.stop();
  });

  it("keeps the raw line under args.rawUnknownLines (debug escape hatch)", async () => {
    const path = await tmpFile(JSON.stringify({ type: "cadre_unknown_record", payload: { type: "wat" } }) + "\n");
    const session = await new CodexTailAdapter().start({
      cwd: "/x",
      args: { transcriptPath: path, pollMs: 10, rawUnknownLines: true },
    });
    const [ev] = await take(session.events, 1);
    expect(ev.kind).toBe("transcript_line");
    await session.stop();
  });

  it("rejects writes (read-only)", async () => {
    const path = await tmpFile("");
    const session = await new CodexTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    await expect(session.send("x")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await expect(session.respondPermission("r", "allow", "once")).rejects.toBeInstanceOf(ReadOnlySessionError);
    await session.stop();
  });

  it("declares vendor codex and interactiveApprovals false", () => {
    const a = new CodexTailAdapter();
    expect(a.vendor).toBe("codex");
    expect(a.capabilities.interactiveApprovals).toBe(false);
  });
});
