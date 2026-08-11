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
import { ClaudePtyAdapter, type ClaudePtyDeps } from "./adapter.js";
import { PtyApprovalGate } from "./approval-gate.js";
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
  /** Everything the TUI painted, concatenated. */
  screen: () => string;
}

async function startClaude(over: Partial<ClaudePtyDeps> & { args?: Record<string, unknown> } = {}): Promise<Live> {
  const sessionId = randomUUID();
  const path = transcriptPath(sessionId);
  const { args: extraArgs, ...deps } = over;
  const session = await new ClaudePtyAdapter(deps).start({
    cwd: CWD,
    cols: 120,
    rows: 36,
    args: { sessionId, transcriptPath: path, pollMs: 100, ...(extraArgs ?? {}) },
  });
  const events: NormalizedEvent[] = [];
  void (async () => {
    for await (const event of session.events) events.push(event);
  })();
  // Every byte the TUI painted, so a claim about what the *terminal* showed is evidence rather than
  // inference — the approval tests below need to say what a human at the keyboard could see.
  const screen: string[] = [];
  session.pty?.onData((chunk) => { screen.push(Buffer.from(chunk).toString("utf8")); });
  await settle(6_000);
  return { session, events, path, screen: () => screen.join("") };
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

/**
 * **Remote approvals, against the real binary.**
 *
 * The spike measured that a `PreToolUse` hook fires, blocks and overrides `bypassPermissions`. These
 * tests measure the thing the spike explicitly did *not*: that CADRE's own shim, gate and session
 * plumbing turn that into an allow, a deny, and — the one that matters — a refusal when the daemon
 * is gone. A fake CLI can prove none of the three: whether `claude` honours the decision, whether it
 * really waits, and whether exit 2 beats `bypassPermissions` are all decisions made inside somebody
 * else's process.
 *
 * `~/.claude/settings.json` on the machine this was written on sets `defaultMode: bypassPermissions`,
 * which makes these the *strongest* form of the claim rather than a weaker one: the CLI would
 * otherwise run every one of these tools without asking anybody.
 *
 * Nothing is written to `~/.claude`. The hook arrives as inline `--settings` on the command line and
 * the endpoint through the child's environment; the user's own settings are read by the CLI and
 * never touched by this file.
 */
const DEADLINES = { approvalDeadlineMs: 90_000, shimDeadlineMs: 120_000, hookTimeoutSeconds: 180 };

/** Wait for `predicate`, or fail naming what was being waited for. */
async function until<T>(get: () => T | undefined, what: string, timeoutMs: number): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = get();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await settle(250);
  }
}

function firstRequest(live: Live): { requestId: string; tool: string } | undefined {
  const event = live.events.find((e) => e.kind === "permission_request");
  return event === undefined ? undefined : (event.data as { requestId: string; tool: string });
}

function resultFor(live: Live, requestId: string): { output: string; isError: boolean } | undefined {
  const event = live.events.find((e) =>
    e.kind === "tool_result" && (e.data as { toolCallId?: string }).toolCallId === requestId);
  return event === undefined ? undefined : (event.data as { output: string; isError: boolean });
}

/** The words the model is asked to produce, so a `Bash` call is the only way to produce them. */
const MARKER = "cadre-live-marker-8f21";
const TOOL_PROMPT = `Run this exact command with the Bash tool: echo ${MARKER}`;

describe.skipIf(!RUN)("ClaudePtyAdapter remote approvals against a real claude", () => {
  /**
   * A real tool call, blocked, routed to CADRE, and allowed — with the CLI in `bypassPermissions`.
   *
   * The `⎿ Waiting…` assertion is the answer to "what does the terminal show while a remote decision
   * is pending", and it is a correctness claim rather than a cosmetic one: `PreToolUse` renders the
   * pending call and **no prompt**, so a local human cannot answer the same question a remote viewer
   * is answering. (`PermissionRequest` does show its prompt concurrently — one of the four measured
   * reasons it is not the gate.) What a local human can still do is press Esc, which interrupts the
   * turn; that is an interrupt in the record, not a decision, and it is the residue of §8.1 that
   * remains unattributable.
   */
  it("blocks a real tool call, raises it to CADRE, and runs it once allowed", async () => {
    const live = await startClaude(DEADLINES);
    try {
      await live.session.send(TOOL_PROMPT);
      const request = await until(() => firstRequest(live), "the tool call to reach CADRE", 180_000);
      expect(request.tool).toBe("Bash");
      // The id is the CLI's own `tool_use_id`, which is what makes the whole existing routing work.
      expect(request.requestId).toMatch(/^toolu_/);
      // The terminal is holding, with no prompt of its own for a local human to race.
      expect(live.screen()).toContain("Waiting…");
      expect(live.screen()).not.toContain("Do you want to");

      await live.session.respondPermission(request.requestId, "allow", "once", {
        userId: "u-live", name: "Live Reviewer",
      });
      const result = await until(() => resultFor(live, request.requestId), "the tool result", 180_000);
      expect(result.isError).toBe(false);
      expect(result.output).toContain(MARKER);
    } finally {
      await stop(live);
    }
  }, 420_000);

  /**
   * A deny, and the denier's name **in the model's context** — the §8.1 attribution gap closed.
   *
   * Two separate claims, and both are asserted: the command did not run (the tool result is an
   * error), and the reason CADRE composed is the text the model was handed.
   */
  it("refuses a real tool call on a deny, and hands the model the denier's name", async () => {
    const live = await startClaude(DEADLINES);
    try {
      await live.session.send(TOOL_PROMPT);
      const request = await until(() => firstRequest(live), "the tool call to reach CADRE", 180_000);
      await live.session.respondPermission(request.requestId, "deny", "once", {
        userId: "u-live", name: "Live Reviewer",
      });
      const result = await until(() => resultFor(live, request.requestId), "the tool result", 180_000);
      expect(result.isError).toBe(true);
      // Verbatim. `permissionDecisionReason` is what the CLI puts in the tool result the model reads.
      expect(result.output).toContain("CADRE: Live Reviewer (u-live) denied this tool call in CADRE");
      // ...and the command really did not run: nothing produced the marker as *output*.
      expect(result.output).not.toContain(`${MARKER}\n`);
    } finally {
      await stop(live);
    }
  }, 420_000);

  /**
   * **Expiry, end to end: nobody answers, the call is refused, and the question is withdrawn.**
   *
   * The refusal half was already true. The withdrawal half is what this test exists for: before it,
   * "the CLI has been told no" was known only inside `SessionApprovals`, so `cadred` kept the id in
   * its pending ledger, an escalation could still be in flight, and every attached client kept
   * rendering an actionable Allow / Deny for a decision that could no longer land. A user could
   * click Allow on a tool call that had been refused ten minutes earlier and learn so only
   * afterwards.
   *
   * Deliberately against the real binary rather than a fake: what is being claimed is that the CLI
   * really was blocked for the whole deadline and really did refuse the call at the end of it, and
   * that the withdrawal describes something that actually happened rather than a timer firing beside
   * a tool that ran anyway. `~/.claude/settings.json` here sets `defaultMode: bypassPermissions`, so
   * fail-open would mean the marker in the output.
   */
  it("withdraws the request when nobody answers, and refuses the call", async () => {
    // Compressed but still legally ordered (daemon < shim < hook, ≥ 10 s apart): a live test may not
    // wait ten minutes for the production deadline.
    const live = await startClaude({ approvalDeadlineMs: 15_000, shimDeadlineMs: 25_000, hookTimeoutSeconds: 40 });
    try {
      await live.session.send(TOOL_PROMPT);
      const request = await until(() => firstRequest(live), "the tool call to reach CADRE", 180_000);
      expect(request.tool).toBe("Bash");
      // Nobody decides. Nothing below is triggered by this test other than the passage of time.
      const withdrawn = await until(
        () => live.events.find((e) => e.kind === "permission_withdrawn"),
        "the withdrawal",
        120_000,
      );
      expect(withdrawn.data).toEqual({
        requestId: request.requestId,
        cause: "expired",
        reason: "nobody answered within 15s, so Bash was refused",
      });
      // No identity, ever: that is the whole reason this is not an `approval_resolved`.
      expect(JSON.stringify(withdrawn.data)).not.toContain("userId");

      // ...and the CLI really refused it, under `bypassPermissions`.
      const result = await until(() => resultFor(live, request.requestId), "the tool result", 180_000);
      expect(result.isError).toBe(true);
      expect(result.output).toContain("no one answered within 15s");
      expect(result.output).not.toContain(`${MARKER}
`);
    } finally {
      await stop(live);
    }
  }, 420_000);

  /**
   * **The security property: the daemon dies mid-prompt and the tool is refused, not run.**
   *
   * This is the case the spike could not close. It measured that hook failure is fail-*open* three
   * ways — exit 127, `ECONNREFUSED` through an `http` hook, and a hook timeout — each of which ran
   * the tool under `bypassPermissions`. It also measured that a `command` hook exiting 2 is
   * fail-closed, and said explicitly that this "does **not** prove that a real shim converts
   * connection refusal, a crashed daemon, a malformed reply, or its own deadline into exit 2 — that
   * is implementation work". This test is that proof, for the shape that matters most: the endpoint
   * disappearing while a decision is outstanding.
   *
   * The gate is torn down rather than the whole daemon because that is the *narrower* fault: the CLI
   * keeps running, the session keeps its transcript, and the only thing that changed is that the
   * approval endpoint stopped answering. A whole-process kill would prove the same thing with more
   * moving parts and a less specific conclusion.
   */
  it("refuses the tool call when the approval endpoint dies with the decision outstanding", async () => {
    const gate = new PtyApprovalGate();
    const live = await startClaude({ ...DEADLINES, approvalGate: gate });
    try {
      await live.session.send(TOOL_PROMPT);
      const request = await until(() => firstRequest(live), "the tool call to reach CADRE", 180_000);

      // The daemon goes away with the question open and nobody having answered it.
      await gate.stop();

      const result = await until(() => resultFor(live, request.requestId), "the tool result", 180_000);
      // Under `bypassPermissions`, fail-open here would mean `isError: false` and the marker in the
      // output. That is precisely spike run `P2`, and precisely what must not happen.
      expect(result.isError).toBe(true);
      expect(result.output).not.toContain(`${MARKER}\n`);
      // ...and the user is told why, in words that name the cause and the fix.
      expect(`${result.output}${live.screen()}`).toMatch(/CADRE refused this tool call|hook error/);
    } finally {
      await stop(live);
    }
  }, 420_000);
});
