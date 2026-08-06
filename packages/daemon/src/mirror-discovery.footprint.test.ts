import { describe, it, expect, afterEach } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const here = dirname(fileURLToPath(import.meta.url));
const CHILD = join(here, "testing", "footprint-child.ts");

const MIB = 1024 * 1024;
// CI runs 2 roots x 5 x 4MiB (~1s of fixture writes); a nightly job can raise these
// for the T1/T2 numbers proper. The bound must not move when they do.
const N = Number(process.env.CADRE_FOOTPRINT_TEST_N ?? 5);
const MB = Number(process.env.CADRE_FOOTPRINT_TEST_MB ?? 4);
const EXTRA_ROOTS = Number(process.env.CADRE_FOOTPRINT_TEST_ROOTS ?? 0);

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function tmpRoot(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-footprint-"));
  dirs.push(d);
  return d;
}

/** One transcript of ~mib MiB. Includes the p100 case (a 1.3MB line) and a record
 * with an unrecognised type, which is what drives the transcript_line/raw path. */
function transcriptBody(vendor: "claude" | "codex", sessionId: string, mib: number): string {
  const line = (record: unknown) => JSON.stringify(record) + "\n";
  const claudeRecord = (text: string) => ({ type: "user", cwd: "/tmp/p", sessionId, message: { role: "user", content: [{ type: "text", text }] } });
  const codexRecord = (text: string) => ({ timestamp: "2026-06-08T10:00:00Z", type: "event_msg", payload: { type: "agent_message", message: text } });
  const record = vendor === "claude" ? claudeRecord : codexRecord;

  const head = vendor === "claude"
    ? line(claudeRecord("first"))
    : line({ timestamp: "2026-06-08T10:00:00Z", type: "session_meta", payload: { id: sessionId, cwd: "/tmp/p", originator: "codex-tui" } });
  const unknown = line({ timestamp: "2026-06-08T10:00:00Z", type: "cadre-unrecognised", payload: { note: "x".repeat(1024) } });
  const huge = line(record("h".repeat(1_300_000)));
  const filler = line(record("f".repeat(4096)));

  const parts = [head, unknown, huge];
  let size = parts.reduce((n, p) => n + p.length, 0);
  while (size < mib * MIB) { parts.push(filler); size += filler.length; }
  return parts.join("");
}

async function seedTranscripts(roots: { vendor: "claude" | "codex"; dir: string; n: number; mib: number }[]): Promise<void> {
  for (const [r, root] of roots.entries()) {
    for (let i = 0; i < root.n; i += 1) {
      const sessionId = `019ea295-811a-7ec2-9e24-84a4b0e${String(r)}${String(i).padStart(4, "0")}`;
      if (root.vendor === "claude") {
        const dir = join(root.dir, "-tmp-p");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `${sessionId}.jsonl`), transcriptBody("claude", sessionId, root.mib));
      } else {
        const dir = join(root.dir, "2026", "06", "08");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `rollout-2026-06-08T10-00-0${i}-${sessionId}.jsonl`), transcriptBody("codex", sessionId, root.mib));
      }
    }
  }
}

interface Footprint { rss: number; heapUsed: number; external: number; starts: number; mirrors: number }

async function measure(roots: { vendor: "claude" | "codex"; dir: string }[]): Promise<Footprint> {
  const { stdout } = await run(
    process.execPath,
    ["--expose-gc", "--import", "tsx", CHILD, JSON.stringify({ roots })],
    { cwd: join(here, "..", ".."), maxBuffer: 4 * MIB },
  );
  const line = stdout.trim().split("\n").at(-1) ?? "";
  return JSON.parse(line) as Footprint;
}

describe("MirrorDiscovery footprint", () => {
  // One budget for the whole daemon, not one per source: the caps are global, so
  // neither more transcripts nor more vendor roots may move these numbers.
  const HEAP_BUDGET = 20 * MIB;
  const EXTERNAL_BUDGET = 5 * MIB;

  it("scans two vendor roots of large transcripts without reading them", async () => {
    const claudeDir = await tmpRoot();
    const codexDir = await tmpRoot();
    await seedTranscripts([
      { vendor: "claude", dir: claudeDir, n: N, mib: MB },
      { vendor: "codex", dir: codexDir, n: N, mib: MB },
    ]);

    const result = await measure([{ vendor: "claude", dir: claudeDir }, { vendor: "codex", dir: codexDir }]);
    expect(result.mirrors).toBe(N * 2);
    expect(result.starts).toBe(0);
    expect(result.heapUsed).toBeLessThan(HEAP_BUDGET);
    expect(result.external).toBeLessThan(EXTERNAL_BUDGET);
  }, 120_000);

  it("holds the same bound with four times the transcripts", async () => {
    const claudeDir = await tmpRoot();
    const codexDir = await tmpRoot();
    await seedTranscripts([
      { vendor: "claude", dir: claudeDir, n: N * 4, mib: MB },
      { vendor: "codex", dir: codexDir, n: N * 4, mib: MB },
    ]);

    const result = await measure([{ vendor: "claude", dir: claudeDir }, { vendor: "codex", dir: codexDir }]);
    expect(result.mirrors).toBe(N * 8);
    expect(result.starts).toBe(0);
    expect(result.heapUsed).toBeLessThan(HEAP_BUDGET);
    expect(result.external).toBeLessThan(EXTERNAL_BUDGET);
  }, 180_000);

  it("holds the same bound with a third vendor root", async () => {
    const claudeDir = await tmpRoot();
    const codexDir = await tmpRoot();
    const futureDir = await tmpRoot(); // a third vendor is one array entry away
    await seedTranscripts([
      { vendor: "claude", dir: claudeDir, n: N, mib: MB },
      { vendor: "codex", dir: codexDir, n: N, mib: MB },
      { vendor: "claude", dir: futureDir, n: N + EXTRA_ROOTS, mib: MB },
    ]);

    const result = await measure([
      { vendor: "claude", dir: claudeDir },
      { vendor: "codex", dir: codexDir },
      { vendor: "claude", dir: futureDir },
    ]);
    expect(result.mirrors).toBe(N * 3 + EXTRA_ROOTS);
    expect(result.starts).toBe(0);
    expect(result.heapUsed).toBeLessThan(HEAP_BUDGET);
    expect(result.external).toBeLessThan(EXTERNAL_BUDGET);
  }, 180_000);
});
