import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeTailAdapter, ReadOnlySessionError } from "./adapter.js";
import type { NormalizedEvent } from "../types.js";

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

  it("falls back to transcript_line for unrecognized lines", async () => {
    const path = await tmpFile(JSON.stringify({ type: "summary", summary: "x" }) + "\n");
    const session = await new ClaudeTailAdapter().start({ cwd: "/x", args: { transcriptPath: path, pollMs: 10 } });
    const [ev] = await take(session.events, 1);
    expect(ev.kind).toBe("transcript_line");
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
