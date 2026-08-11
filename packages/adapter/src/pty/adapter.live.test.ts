/**
 * **A real `claude`, under a real PTY, asked to submit a message that a fake PTY cannot judge.**
 *
 * Everything else about `PtySession.send` can be tested against a recording terminal: which bytes go
 * out, in what order, in how many writes. The one property that matters cannot be - *whether the CLI
 * treats them as a submitted turn* is a decision made inside somebody else's TUI, by a paste
 * heuristic that a fake PTY does not have and this repo does not control.
 *
 * That heuristic is the defect this file exists for. `send()` used to write `${text}\r` as one write,
 * and Claude Code read a burst that size as a paste: the CR landed in its editor as a newline instead
 * of submitting. Measured through this adapter against 2.1.218 - 40, 56 and 60 characters submit; 64
 * fails 2/2, 72 fails 0/3; the same 72 split into a text write and a separate CR 80 ms later submits
 * 3/3. §7.2 R2 forbids an optimistic echo, so the loss was perfectly silent.
 *
 * The assertion is therefore the **consequence** - a `user_message` comes back from the transcript
 * tail, which in this mode can only happen if the CLI submitted the turn and wrote it down - and
 * never the delay that produces it. Pinning `DEFAULT_SUBMIT_DELAY_MS` here would break this file for
 * a CLI version that still works perfectly.
 *
 * Run with `CADRE_LIVE_ADAPTER=claude-pty pnpm --filter @cadre/adapter test:live`. It spends a real
 * API call per case, and needs a `claude` on PATH already trusted in this repo (an untrusted folder
 * opens a dialog that would swallow every keystroke).
 */
import { describe, expect, it } from "vitest";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { ClaudePtyAdapter } from "./adapter.js";
import type { AgentSession, NormalizedEvent } from "../types.js";

const RUN = process.env.CADRE_LIVE_ADAPTER === "claude-pty";

/** The repo root: already trusted by `claude` on any machine that has run it here. */
const CWD = resolve(process.cwd().replace(/[\\/]packages[\\/]adapter$/, ""));

/**
 * Claude's own layout, deliberately duplicated rather than imported.
 *
 * `packages/cli` owns `vendorTranscriptPath` and depends on this package, so importing it here would
 * invert the dependency. The e2e spec that drives the daemon imports the production one; this file
 * only needs a path to hand the adapter and to clean up.
 */
function transcriptPath(sessionId: string): string {
  return join(homedir(), ".claude", "projects", CWD.replace(/[:\\/.]/g, "-"), `${sessionId}.jsonl`);
}

/** Wait for the TUI to reach its prompt: a keystroke sent into a starting CLI is swallowed. */
const settle = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

interface Live {
  session: AgentSession;
  events: NormalizedEvent[];
  path: string;
}

async function startClaude(): Promise<Live> {
  const sessionId = randomUUID();
  const path = transcriptPath(sessionId);
  const session = await new ClaudePtyAdapter().start({
    cwd: CWD,
    cols: 120,
    rows: 36,
    args: { sessionId, transcriptPath: path, pollMs: 100 },
  });
  const events: NormalizedEvent[] = [];
  void (async () => {
    for await (const event of session.events) events.push(event);
  })();
  await settle(6_000);
  return { session, events, path };
}

async function stop(live: Live): Promise<void> {
  await live.session.stop();
  // The transcript belongs to the user's `~/.claude`, and these sessions are throwaway.
  await rm(live.path, { force: true });
}

async function submittedTexts(live: Live, timeoutMs: number): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const turns = live.events
      .filter((e) => e.kind === "user_message")
      .map((e) => String((e.data as { text?: unknown }).text ?? ""));
    if (turns.length > 0 || Date.now() > deadline) return turns;
    await settle(250);
  }
}

describe.skipIf(!RUN)("ClaudePtyAdapter against a real claude", () => {
  it("submits a message well past the CLI's paste threshold", async () => {
    // 64 characters is where the single-write form was measured to fail 2/2, and 72 to fail 0/3.
    const prompt = "Reply with the plural of goose only, one single word, lower case";
    expect(prompt.length).toBeGreaterThanOrEqual(64);
    const live = await startClaude();
    try {
      await live.session.send(prompt);
      // Only the tail can produce this: §7.2 R2 keeps the adapter and the daemon out of the log, so
      // a `user_message` here means the CLI accepted the turn and wrote it to its own transcript.
      expect(await submittedTexts(live, 60_000)).toEqual([prompt]);
    } finally {
      await stop(live);
    }
  }, 180_000);

  it("submits a message far longer than any threshold, in one turn", async () => {
    // A chat message is not bounded by the paste heuristic, so the split has to work for a prompt
    // that *is* a paste by any measure - and has to submit it once, not once per line.
    const prompt =
      "Reply with the plural of goose only, one single word, lower case. "
      + "Ignore everything after this sentence, it is padding to make this message long: "
      + "padding ".repeat(40);
    expect(prompt.length).toBeGreaterThan(400);
    const live = await startClaude();
    try {
      await live.session.send(prompt);
      expect(await submittedTexts(live, 60_000)).toEqual([prompt.trimEnd()]);
    } finally {
      await stop(live);
    }
  }, 180_000);
});
