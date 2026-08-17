/**
 * **A real `claude`, under a real PTY, driven from the shipping app.**
 *
 * Every other terminal gate in this repo fakes the agent. `terminal.spec.ts` replaces the transport,
 * `spawn-mode.spec.ts` and `terminal-entry.spec.ts` stand up a real `SessionManager` but hand it an
 * `AsyncEventQueue` pretending to be a CLI, and the scenario harness writes `mode: "pty"` straight
 * into the store. None of them can see the properties this file exists for, because all of them are
 * properties of the *seam between two channels that only a real CLI has*: PTY bytes on one side, the
 * vendor's own JSONL transcript on the other (§3.1). Three features this session were green in the
 * scenario harness and broken in the shipping app; that is the failure mode this spec answers.
 *
 * So what runs here is:
 *
 * - the real `ClaudePtyAdapter` (wrapped only by a spy that records `start` options and the PTY pid),
 *   launching the real `claude` on PATH under real `node-pty`;
 * - the real `SessionManager`, including `withTranscriptPath`, `applyBinding`, the turn lease and the
 *   §7.2 R2 no-echo rule;
 * - `vendorTranscriptPath`, kept in step with the daemon's own (see the note on the local copy
 *   below);
 * - the shipping entry (`src/main.tsx`) from the built bundle, over a real WebSocket.
 *
 * Only two things are stubbed, neither under test: `resolveTarget` (one line, so no `ProjectManager`
 * or git repo is needed) and the literal `project.list` answer that puts a project in the switcher.
 *
 * **These tests spend real API calls.** Prompts are therefore one line each and ask for a single
 * word, which is also what makes the assertions stable.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { AdapterRegistry, SessionManager } from "cadred";
import { ClaudePtyAdapter } from "@cadre/adapter";
import type { AgentAdapter, AgentSession, SpawnOptions } from "@cadre/adapter";
import { TransportClient, TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import { isTerminalReportOnly } from "@cadre/protocol";
import type { ClientCommandMsg, ProjectInfo, SessionSummary, Vendor } from "@cadre/protocol";
import { startDistServer, type DistServer } from "./_dist-server.js";

/**
 * Where Claude keeps a session's transcript: `~/.claude/projects/<mangled cwd>/<sessionId>.jsonl`,
 * the cwd mangled by replacing every `[:\\/.]` with `-`.
 *
 * This used to be imported from `packages/cli/src/host.ts` — the daemon's own production answer,
 * deliberately not a copy — so that a change to Claude's on-disk layout broke this spec the way it
 * broke the daemon. That package is gone: the shipping daemon is now Rust, and the same rule lives
 * in `crates/cadred/src/transcripts.rs` (`claude_project_hash_for`), which TypeScript cannot import.
 *
 * So it is a copy, and the coupling it used to have is genuinely lost. Recorded rather than papered
 * over: if Claude changes its layout, the Rust side is what must be fixed and this line is what
 * will keep this spec passing against the old shape. The `SessionManager` under test here is still
 * the TypeScript one from `packages/daemon`, which takes this as an injected dependency, so nothing
 * production reads it either way.
 */
function vendorTranscriptPath(vendor: Vendor, nativeSessionId: string, cwd: string): string | undefined {
  if (vendor !== "claude") return undefined;
  return join(homedir(), ".claude", "projects", cwd.replace(/[:\\/.]/g, "-"), `${nativeSessionId}.jsonl`);
}

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

/**
 * The repo root, and deliberately not a temp directory.
 *
 * Claude Code asks "do you trust the files in this folder?" the first time it starts in an unknown
 * one, and that dialog would swallow every keystroke this spec sends. The repo root is already
 * trusted on any machine that has run `claude` here, so the TUI comes up at its prompt.
 */
const CWD = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

const PROJECT: ProjectInfo = {
  projectId: "project-pty-live",
  machineId: "local",
  name: "cadre",
  path: CWD,
  vcs: {
    kind: "none",
    refKind: "none",
    capabilities: {
      isolation: "none",
      branches: false,
      aheadBehind: false,
      merge: false,
      fileStatus: false,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

/** What the real adapter was asked for, and what it produced - the only spy in the chain. */
interface Launch {
  cols?: number;
  rows?: number;
  pid?: number;
  transcriptPath?: string;
}

let launches: Launch[] = [];
let seen: ClientCommandMsg[] = [];
let manager: SessionManager | undefined;
let daemon: TransportServer | undefined;

/**
 * The production adapter, wrapped so the test can see the process it started.
 *
 * A delegating wrapper rather than a subclass or a hand-written fake: `start` is the whole surface,
 * and what has to stay real is everything inside it (`resolveClaudeExecutable`, `claudePtyArgv`,
 * `ptyChildEnv`, `spawnPty`, `FileTailer`, `normalizeClaudeTranscriptLine`). The pid it records is
 * what makes "one process, two views" provable rather than plausible.
 */
function spyPtyAdapter(deps: ConstructorParameters<typeof ClaudePtyAdapter>[0] = {}): AgentAdapter {
  const real = new ClaudePtyAdapter(deps);
  return {
    id: real.id,
    vendor: real.vendor,
    capabilities: real.capabilities,
    async start(opts: SpawnOptions): Promise<AgentSession> {
      const session = await real.start(opts);
      const args = (opts.args ?? {}) as Record<string, unknown>;
      launches.push({
        cols: opts.cols,
        rows: opts.rows,
        pid: session.pty?.pid,
        transcriptPath: typeof args.transcriptPath === "string" ? args.transcriptPath : undefined,
      });
      return session;
    },
  };
}

function compositeHost(inner: SessionManager, log: ClientCommandMsg[]): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      log.push(command);
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      if (command.type === "worktree.list") {
        ctx.reply({ type: "worktree.list.result", projectId: PROJECT.projectId, worktrees: [] });
        return;
      }
      inner.handle(command, ctx);
    },
    onEvent(handler) {
      return inner.onEvent(handler);
    },
  };
}

/** Every normalized event the daemon broadcast, so a claim about the *client* can exclude the daemon. */
let daemonEvents: { kind: string; data: Record<string, unknown> }[] = [];

interface BootOptions {
  /**
   * Whether the daemon tells the binding where the transcript is. Omitting it is the reachable
   * configuration behind defect #93: `vendorTranscriptPath` is an optional `SessionManager` dep, and
   * a host that does not supply it (or a vendor whose layout is not derivable) leaves the PTY with
   * bytes and no structure channel.
   */
  withTranscript?: boolean;
  /**
   * Compress the gate's deadline, for the one test that is *about* a request expiring.
   *
   * Production is 600 s and a test may not wait for it. The three deadlines keep their required
   * ordering and margins (`MIN_DEADLINE_MARGIN_MS`) — the adapter refuses to start otherwise, which
   * is itself the fence against getting this wrong.
   */
  approvalDeadlineMs?: number;
}

async function bootAgainstRealDaemon(page: Page, options: BootOptions = {}): Promise<void> {
  launches = [];
  seen = [];
  daemonEvents = [];
  const registry = new AdapterRegistry();
  registry.register(spyPtyAdapter(
    options.approvalDeadlineMs === undefined
      ? {}
      : {
        approvalDeadlineMs: options.approvalDeadlineMs,
        shimDeadlineMs: options.approvalDeadlineMs + 10_000,
        hookTimeoutSeconds: Math.ceil((options.approvalDeadlineMs + 20_000) / 1000) + 1,
      },
  ));
  manager = new SessionManager({
    registry,
    resolveTarget: async () => ({ cwd: CWD, projectId: PROJECT.projectId }),
    ...(options.withTranscript === false ? {} : { vendorTranscriptPath }),
  });
  manager.onEvent((event) => {
    if (event.type === "session.event") {
      daemonEvents.push({ kind: event.event.kind, data: (event.event.data ?? {}) as Record<string, unknown> });
    }
  });

  daemon = new TransportServer(compositeHost(manager, seen), { port: 0 });
  await daemon.start();

  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
    userId: "live-user",
    name: "Live User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    relayAccounts: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);
  await expect(page.getByRole("region", { name: "chats" }), "the CHATS view never rendered").toBeVisible({
    timeout: 30_000,
  });
}

/**
 * Kill the real CLI **first**, and prove it died.
 *
 * Ordering and the `finally` are both deliberate, from a review finding: with `daemon.stop()` first
 * and no `finally`, a transport whose close handshake rejects or times out would leave `stopAll`
 * unreached - and then a real `claude` process and a 250 ms transcript tailer outlive the run, one
 * per test, each still holding a PTY and appending to the module-level `daemonEvents` the *next*
 * test reads. Verified rather than assumed: the pid the adapter reported has to stop existing.
 */
test.afterEach(async () => {
  const pids = launches.map((l) => l.pid).filter((pid): pid is number => typeof pid === "number");
  try {
    await manager?.stopAll();
    manager = undefined;
  } finally {
    await daemon?.stop();
    daemon = undefined;
  }
  for (const pid of pids) {
    await expect
      .poll(
        () => {
          try {
            process.kill(pid, 0);
            return "alive";
          } catch {
            return "gone";
          }
        },
        { timeout: 20_000, message: `the real claude (pid ${pid}) survived the test` },
      )
      .toBe("gone");
  }
});

/** Spawn a terminal-backed session the way a user does, and return the daemon's own summary. */
async function spawnTerminalSession(page: Page): Promise<SessionSummary> {
  await page.getByRole("button", { name: "new session in cadre" }).click();
  await expect(page.getByText(/Spawn in cadre/)).toBeVisible({ timeout: 15_000 });
  await page.getByRole("radio", { name: "Terminal + chat" }).click();
  await page.getByRole("button", { name: /Spawn in a terminal/ }).click();
  await expect
    .poll(() => manager!.listSessionSummaries().filter((s) => s.state === "alive").length, { timeout: 30_000 })
    .toBe(1);
  return manager!.listSessionSummaries().find((s) => s.state === "alive")!;
}

async function openTheSession(page: Page): Promise<void> {
  await page
    .getByRole("region", { name: "chats" })
    .getByRole("button", { name: /^open session /, exact: false })
    .first()
    .click();
}

function viewSwitch(page: Page) {
  return page.getByRole("group", { name: "session views" });
}

async function show(page: Page, view: "Chat" | "Terminal", sessionId: string): Promise<void> {
  await viewSwitch(page).getByRole("button", { name: view }).click();
  await expect(
    page.locator(
      `[data-cadre-session-pane][data-session-kind='${view === "Chat" ? "chat" : "terminal"}']`
      + `[data-session-id='${sessionId}']`,
    ),
  ).toHaveCount(1, { timeout: 20_000 });
}

function screen(page: Page) {
  return page.locator(".xterm-rows");
}

/**
 * Wait for the TUI to reach its prompt, so a keystroke is not swallowed by a starting CLI.
 *
 * The banner is the marker rather than the footer hint: the footer's wording is version- and
 * settings-dependent (this machine's `defaultMode: bypassPermissions` puts "bypass permissions on"
 * where another machine shows "? for shortcuts"), while the version banner is painted once the
 * screen is up. The settle after it is for the input box, which is drawn a frame or two later.
 */
async function waitForTui(page: Page): Promise<void> {
  await expect(screen(page), "the real claude TUI never painted its banner").toContainText(/Claude Code v/, {
    timeout: 90_000,
  });
  await page.waitForTimeout(2_500);
}

/** Type into the terminal exactly as a user does: xterm's hidden textarea, one keystroke per char. */
async function typeInTerminal(page: Page, text: string): Promise<void> {
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.type(text, { delay: 25 });
  await page.keyboard.press("Enter");
}

async function sendFromComposer(page: Page, text: string): Promise<void> {
  await page.getByPlaceholder(/Type a message/).fill(text);
  await page.keyboard.press("Enter");
}

/**
 * The transcript as a reader sees it: one entry per rendered turn, in document order, carrying the
 * things the design uses to say *whose* turn it is.
 *
 * `data-turn-speaker` is on every turn (it is the screen-reader label, `Transcript.tsx`), so it is
 * both the anchor for document order and the answer to "what does this app call the person who
 * typed this". `bg-primary` on the bubble and `items-end` on the row are the two visual halves of
 * "mine" - checked separately from the label because they are set by different code.
 */
async function turns(page: Page): Promise<{ speaker: string; align: string; filled: boolean; roles: string[]; text: string }[]> {
  return page.evaluate(() => {
    const out: { speaker: string; align: string; filled: boolean; roles: string[]; text: string }[] = [];
    for (const speaker of Array.from(document.querySelectorAll("[data-turn-speaker]"))) {
      const root = speaker.parentElement;
      if (root === null) continue;
      const parts = Array.from(root.querySelectorAll("[data-turn]"));
      out.push({
        speaker: speaker.textContent ?? "",
        align: root.className.includes("items-end") ? "right" : "left",
        filled: parts.some((p) => p.classList.contains("bg-primary")),
        roles: parts.map((p) => p.getAttribute("data-turn") ?? ""),
        text: parts.map((p) => p.textContent ?? "").join("\n"),
      });
    }
    return out;
  });
}

async function shot(page: Page, name: string): Promise<void> {
  await page.screenshot({ path: `screenshots/${name}.png`, fullPage: false });
}

/** A prompt whose answer is a single word that does not occur in the prompt itself. */
const TUI_PROMPT = "Reply with the plural of goose only";
/** Case-insensitive: a real model answers "Geese" as readily as "geese", and the case is not the claim. */
const TUI_ANSWER = /geese/i;
const CHAT_PROMPT = "Reply with the plural of mouse only";
const CHAT_ANSWER = /mice/i;

test("terminal mode runs one real claude, and chat and terminal are two views of it", async ({ page }) => {
  test.setTimeout(600_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);

  // 1. The daemon made it a PTY binding and told it where the transcript is. **No size travels with
  //    the spawn** any more - the dialog has none to pick, because the terminal fits the pane it
  //    opens in - so the child is born at the protocol default and is resized once it is on screen.
  expect(summary.mode, "the spawn did not produce a pty binding").toBe("pty");
  expect(launches).toHaveLength(1);
  expect(launches[0]!.cols).toBeUndefined();
  expect(launches[0]!.rows).toBeUndefined();
  expect(launches[0]!.transcriptPath, "the daemon gave the binding no structure channel").toBe(
    vendorTranscriptPath("claude", summary.sessionId, CWD),
  );
  const pid = launches[0]!.pid;
  expect(typeof pid, "the real adapter produced no PTY").toBe("number");

  await openTheSession(page);
  // Both views, no rebind offered: the binding was born switchable.
  await expect(viewSwitch(page).getByRole("button", { name: "Chat" })).toBeVisible({ timeout: 20_000 });
  await expect(viewSwitch(page).getByRole("button", { name: "Terminal" })).toBeVisible();

  // 2. Real bytes from that process, in the shipping terminal view.
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  await expect(screen(page)).toContainText("Claude Code");
  await shot(page, "pty-live-01-terminal-real-claude");

  // 3. A turn driven from the TUI, by keystroke, exactly as a human at the terminal drives it.
  await typeInTerminal(page, TUI_PROMPT);
  await expect(screen(page), "the real model never answered in the terminal").toContainText(TUI_ANSWER, {
    timeout: 180_000,
  });
  await shot(page, "pty-live-02-terminal-tui-turn");

  // ...and the chat view is fed by the transcript tail, not by anything the client did.
  await show(page, "Chat", summary.sessionId);
  await expect(page.getByText(TUI_PROMPT), "the TUI turn never reached chat").toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(TUI_ANSWER).first()).toBeVisible({ timeout: 60_000 });
  await shot(page, "pty-live-03-chat-tail-of-tui-turn");
  // The file the tail is reading really exists - a wrongly derived path could not produce the above,
  // but saying so here is what turns a timeout into a diagnosis.
  expect(existsSync(launches[0]!.transcriptPath!)).toBe(true);

  // 4. **One process, two views.** Three switches, and the agent was never restarted: one `start`
  //    call, the same pid still alive, the same conversation id.
  await show(page, "Terminal", summary.sessionId);
  await show(page, "Chat", summary.sessionId);
  await show(page, "Terminal", summary.sessionId);
  await show(page, "Chat", summary.sessionId);
  expect(launches, "switching views restarted the agent").toHaveLength(1);
  expect(() => process.kill(pid!, 0), "the PTY process died across the switches").not.toThrow();
  const after = manager!.listSessionSummaries().find((s) => s.state === "alive")!;
  expect(after.sessionId).toBe(summary.sessionId);
  expect(after.conversationId).toBe(summary.conversationId);
  expect(after.startedAt).toBe(summary.startedAt);
  expect(after.mode).toBe("pty");

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

test("a turn typed in chat lands once, in order, and the tail is its only writer", async ({ page }) => {
  test.setTimeout(600_000);
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);

  await show(page, "Chat", summary.sessionId);
  await sendFromComposer(page, CHAT_PROMPT);

  // **No duplication (§7.2 R2).** The turn appears when the tail catches up, and appears *once* -
  // not once optimistically and again from the transcript. Counted over rendered turns rather than
  // over the string, because two renders of one turn is exactly the failure.
  await expect
    .poll(async () => (await turns(page)).filter((t) => t.text.includes(CHAT_PROMPT)).length, { timeout: 120_000 })
    .toBe(1);
  // Give a late duplicate time to arrive: the tail polls every 250 ms, so a second copy written by
  // the client would already be here, and one written by the tail would land within a poll or two.
  await page.waitForTimeout(3_000);
  expect((await turns(page)).filter((t) => t.text.includes(CHAT_PROMPT)).length).toBe(1);
  // And exactly one on the wire too, so "once on screen" cannot be a de-duplicating renderer hiding
  // a daemon that emitted it twice.
  expect(daemonEvents.filter((e) => e.kind === "user_message" && String(e.data.text) === CHAT_PROMPT)).toHaveLength(1);

  // **Ordering.** Chat trails the terminal by a whole block, which is expected; what it must never
  // do is reorder. The answer must come after the prompt that caused it.
  await expect
    .poll(async () => (await turns(page)).some((t) => t.roles.includes("assistant") && CHAT_ANSWER.test(t.text)), {
      timeout: 180_000,
    })
    .toBe(true);
  const rendered = await turns(page);
  const promptAt = rendered.findIndex((t) => t.text.includes(CHAT_PROMPT));
  const answerAt = rendered.findIndex((t) => t.roles.includes("assistant") && CHAT_ANSWER.test(t.text));
  expect(promptAt).toBeGreaterThanOrEqual(0);
  expect(answerAt, "the answer was rendered before the prompt that caused it").toBeGreaterThan(promptAt);
  await shot(page, "pty-live-04-chat-composer-turn");

  /**
   * **Attribution.** The turn the reader typed in *this* composer is rendered as theirs.
   *
   * This assertion was pinned to the wrong values - `{ "Another person", left, outlined }` - because
   * that is what the app really did, and the note here said to invert it rather than delete it when
   * the defect was fixed. This is that inversion.
   *
   * What was broken, and where it is fixed:
   *
   * 1. §7.2 R2 forbids an optimistic echo, so nothing the *client* knows about who typed this
   *    survives: the turn reaches it only through the transcript tail.
   * 2. The vendor transcript records no identity, so `humanTurn` emits `user_message { text }` with
   *    no author (`adapter/src/mirror/transcript.ts`).
   * 3. `useUserTurn` therefore fell through to `ownsUnattributed`, which is gated on the session
   *    *not* being `alive` - and a PTY session CADRE is running always is.
   *
   * The fix is at (1), in the daemon: `manager.input` parks the sender and `Session.expectUserMessage`
   * stamps it onto the tail's own `user_message` when the text comes back. R2 still holds - the tail
   * is still the only writer of the log, and nothing is emitted on send - and because the *daemon*
   * does it, a second participant sees "Alice" rather than a turn that looks unattributed to them
   * and self-authored to her. Widening the client-side `ownsUnattributed` gate would have got this
   * one screen right and that one wrong.
   */
  const mine = rendered[promptAt]!;
  expect(
    { speaker: mine.speaker, align: mine.align, filled: mine.filled },
    "the reader's own PTY turn is no longer rendered as theirs - see the note above",
  ).toEqual({ speaker: "You", align: "right", filled: true });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * A message over the CLI's paste threshold, which used to be typed and never submitted.
 *
 * `PtySession.send` wrote `${text}\r` as **one** PTY write, and Claude Code's TUI treats a burst that
 * size as a *paste*: the CR landed in its composer as a newline instead of submitting. Measured
 * against the real CLI (2.1.218) through the real adapter: 40, 56 and 60 characters submit; 64 and 72
 * do not, 0/3 and 0/4 respectively; splitting the same 72 characters into a text write and a separate
 * CR 80 ms later submits 3/3. The boundary is a burst size, not anything about the text.
 *
 * §7.2 R2 is what made it *silent*: the client renders nothing of its own for a PTY turn, so a
 * chat-only reader saw an empty composer, no turn, no error, no draft and no reply.
 *
 * This test was pinned to that loss and its note said to invert it, not delete it. So it now asserts
 * the consequence of the fix - **the turn submits** - and deliberately not the delay that achieves
 * it: `DEFAULT_SUBMIT_DELAY_MS` is a guess about somebody else's paste heuristic, which may move by
 * version and by platform, and a test that pinned the number would fail for a CLI that still works.
 */
const LONG_PROMPT = "Reply with the plural of goose only, one single word, lower case";

test("a chat message over the CLI's paste threshold is submitted, not left in the editor", async ({ page }) => {
  test.setTimeout(600_000);
  expect(LONG_PROMPT.length, "the prompt has to be over the measured boundary").toBeGreaterThanOrEqual(64);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);

  await show(page, "Chat", summary.sessionId);
  await sendFromComposer(page, LONG_PROMPT);

  // The turn reaches the log - which in this mode can only mean the CLI submitted it and wrote it to
  // its transcript, since §7.2 R2 forbids the client and the daemon from putting it there.
  await expect
    .poll(() => daemonEvents.filter((e) => e.kind === "user_message").map((e) => e.data.text), { timeout: 120_000 })
    .toEqual([LONG_PROMPT]);
  // ...and it is rendered, once, as the reader's own.
  await expect.poll(async () => (await turns(page)).filter((t) => t.text.includes(LONG_PROMPT)).length, {
    timeout: 60_000,
  }).toBe(1);
  // Nothing was refused and nothing was handed back: this is the success path end to end.
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByPlaceholder(/Type a message/)).toHaveValue("");
  await shot(page, "pty-live-05-chat-long-message-submitted");

  /**
   * And the model answers it, which no amount of text sitting unsent in an editor could produce.
   *
   * Polled through a state machine rather than asserted with `toBeVisible`, so that the one other
   * way this can fail is *named*: a CLI that dies mid-turn produces exactly the same "element not
   * found", and a timeout that blames the renderer for a process which exited sends the next reader
   * looking in the wrong place. The exit code is what tells a crash from a `/exit`.
   */
  await expect
    .poll(
      async () => {
        const exited = daemonEvents.find((e) => e.kind === "status" && e.data.phase === "exited");
        if (exited !== undefined) return `the CLI exited (code ${String(exited.data.exitCode)}) before answering`;
        const answered = (await turns(page)).some((t) => t.roles.includes("assistant") && TUI_ANSWER.test(t.text));
        return answered ? "answered" : "waiting";
      },
      { timeout: 180_000 },
    )
    .toBe("answered");
  await show(page, "Terminal", summary.sessionId);
  await shot(page, "pty-live-06-terminal-shows-the-submitted-turn");
});

/**
 * Typing in chat while somebody else holds the turn must be **visibly refused** (§7.2 R3) - and the
 * message must come back.
 *
 * The other writer is a **real second WebSocket** to the same daemon, not a hand-built `ReplyContext`
 * passed to `manager.handle`. A review pointed out that the shortcut bypasses the transport's own
 * connection identity - which is precisely the thing the lease keys on, since `identityOf` derives
 * `anon-<connectionId>` for a direct connection with no relay account. Over a real socket the
 * connection id is minted by the server, so the contest is a genuine one between two identities.
 *
 * Chat only, and the terminal view is deliberately never opened: opening it used to take the lease
 * for this connection, which would have made the contest disappear before it started. (It no longer
 * does - see the test below - but the contest is cleaner without a second claimant either way.) The
 * PTY bridge the lease check keys on (`manager.input`: `if (this.ptyBridges.has(...))`) is armed when
 * the session is registered, not when a client attaches, so nothing is missing here.
 *
 * **The draft assertion is new**, and is the other half of a defect this file used to record only in
 * passing: the refusal was visible and the reader's message was *gone*. `controller.sendInput`'s
 * failure callback fires only when the transport could not carry the command, a daemon-side refusal
 * arrives as an ordinary `error` event, and assistant-ui clears its composer on submit - so the text
 * existed nowhere in the app by the time the error landed. `cadred` now echoes the refused
 * `session.input`'s `clientMsgId` on the refusal, which is what lets the notice carry the words back.
 */
test("typing in chat while another connection holds the turn is refused out loud", async ({ page }) => {
  test.setTimeout(300_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await expect(page.getByRole("status", { name: "keyboard" })).toContainText("Keyboard free", { timeout: 20_000 });

  const other = new TransportClient(`ws://127.0.0.1:${daemon!.port}`);
  try {
    await other.connect();
    other.send({ type: "turn.acquire", sessionId: summary.sessionId });

    // First the app has to *show* that somebody else has the keyboard.
    await expect(page.getByRole("status", { name: "keyboard" })).toContainText(/holds the keyboard/, {
      timeout: 20_000,
    });
    await sendFromComposer(page, "this must not reach the agent");

    // Refused, and said so - not swallowed. In the transcript, in the daemon's own words.
    await expect(
      page.getByText(/\[error\].*holds the turn/),
      "the refusal was swallowed",
    ).toBeVisible({ timeout: 20_000 });
    // ...and handed back, which is what stops the reader retyping it from memory.
    const notice = page.getByRole("alert", { name: "not sent" });
    await expect(notice, "the refusal reached no dismissable notice").toContainText(/holds the turn/, {
      timeout: 20_000,
    });
    await expect(notice, "the refused message was not handed back").toContainText("this must not reach the agent");
    await shot(page, "pty-live-07-chat-refused-while-lease-held");
    /**
     * ...and it really did not reach the CLI. Given time to arrive: the transcript tail polls every
     * 250 ms, so an accepted turn would have been written by the CLI and normalized well inside this
     * window - asserting the absence the instant the error appears would prove nothing.
     */
    await page.waitForTimeout(5_000);
    expect(daemonEvents.filter((e) => e.kind === "user_message")).toEqual([]);
  } finally {
    await other.close();
  }
});

/**
 * **Opening a terminal view to read it leaves the keyboard alone.**
 *
 * Pinned the other way round first: opening a terminal *took* the turn lease with nobody having
 * typed, so a reader held the keyboard for 70 seconds and everyone else was refused, under a status
 * bar claiming "You hold the keyboard" about an act they never performed. The note said to invert
 * this assertion when it was fixed rather than delete it, because the byte channel below it is the
 * only place the regression can be caught.
 *
 * The chain, with the first link corrected by measurement (the original said "capability queries";
 * the bytes below say otherwise, and are printed by this test's own assertion):
 *
 * - the Claude TUI turns **focus reporting** on, and `xterm.js` reports focus through the same
 *   `onData` event as a keystroke - two `ESC [ I` chunks per opened terminal, and nothing else;
 * - `TerminalView` forwards every `onData` chunk as `pty.input`, which is right: the program asked;
 * - `manager.ptyInput` called `claimTurn` on every one of them, which was not.
 *
 * The fix is in `cadred` (§7.2 R3 puts enforcement there and nowhere else): `isTerminalReportOnly`
 * classifies a chunk that is *nothing but* emulator reports, and those are delivered without being
 * read as an act of typing. A client-side filter would have fixed this client only - and would have
 * had to drop the answer, which a terminal must not do.
 */
test("merely opening the terminal view does not claim the keyboard", async ({ page }) => {
  test.setTimeout(300_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await expect(page.getByRole("status", { name: "keyboard" })).toContainText("Keyboard free", { timeout: 20_000 });

  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  // Nothing was typed - and yet `pty.input` was sent. That is still true and still has to be: these
  // are the terminal's own answers, the daemon must deliver them, and it must not read intent into
  // them. If this count ever reaches zero the test below proves nothing at all.
  const unsolicited = seen.filter((c) => c.type === "pty.input");
  expect(unsolicited.length, "no unsolicited pty.input - the report hypothesis is wrong").toBeGreaterThan(0);
  // Named, so a CLI that starts sending something *else* unsolicited is a visible change here rather
  // than a silent one: every byte of it has to be a report, or the lease is claimed again.
  expect(
    unsolicited.every((c) => isTerminalReportOnly(Buffer.from((c as { dataB64: string }).dataB64, "base64"))),
    "the CLI sent unsolicited input that is not a terminal report",
  ).toBe(true);

  await show(page, "Chat", summary.sessionId);
  await expect(
    page.getByRole("status", { name: "keyboard" }),
    "opening a terminal took the turn lease again",
  ).toContainText("Keyboard free", { timeout: 20_000 });
  await shot(page, "pty-live-09-reading-a-terminal-leaves-the-keyboard-free");
});

/**
 * Defect #93: a PTY binding with no transcript to tail says so - **to the user**, now.
 *
 * `adapter/src/pty/adapter.ts` emits `status { phase: "running", structured: false, reason: … }` for
 * exactly this case, and `convert.ts`'s `status` branch used to keep `phase` and `detail` and drop
 * everything else, so the reason could not reach a renderer: the user got `[status] running` over a
 * chat view that would stay empty for the life of the session, beside a perfectly healthy terminal.
 * The two "the client shows none of it" assertions below were pinned to that and are inverted here.
 */
test("a pty binding with no transcript explains itself, in the chat view that has nothing in it", async ({ page }) => {
  test.setTimeout(300_000);

  await bootAgainstRealDaemon(page, { withTranscript: false });
  const summary = await spawnTerminalSession(page);
  expect(launches[0]!.transcriptPath, "this test needs a binding with no structure channel").toBeUndefined();

  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  // The terminal is perfectly healthy, which is what makes the silence in chat so confusing.
  await expect(screen(page)).toContainText("Claude Code");

  // The daemon *did* explain it.
  await expect
    .poll(() => daemonEvents.filter((e) => e.data.structured === false).map((e) => e.data.reason), { timeout: 30_000 })
    .toEqual(["no transcript path; terminal bytes only"]);

  await show(page, "Chat", summary.sessionId);
  // ...and so does the client, where the conversation would have been - the daemon's own reason,
  // verbatim, plus the pointer to the view that does work.
  await expect(page.getByText(/terminal bytes only/)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText(/no transcript to show/i)).toBeVisible();
  // The bare phase line is gone: `[status] running` was the whole of what a user used to be told.
  await expect(page.getByText("[status] running")).toHaveCount(0);
  await shot(page, "pty-live-08-chat-says-why-there-is-no-transcript");
  // Deliberately *no* approval assertions here. This session never runs a tool, so "no Allow button
  // appeared" would hold in a build where approvals worked perfectly - a review called that out, and
  // it was right. The approvals claim is made on a session that really uses a tool, below.
});

/**
 * **A real tool call, in a terminal session, answered from chat.**
 *
 * This test was pinned to the opposite claim and its note said to invert it rather than delete it.
 * The old version asserted that `permission_request` was *never emitted*, and it was right: the
 * event came only from `adapter/src/claude/adapter.ts:74` and `codex-app-server/adapter.ts:51`,
 * `normalizeClaudeTranscriptLine` has no branch that produces one (a vendor transcript records the
 * decision's *outcome*, not the question), and `daemon/src/manager.ts` arms both
 * `trackPendingRequest` and `scheduleEscalation` on that event alone. So in `pty` mode the GUI
 * prompt, the pending-request ledger and Phase 3c/3e were unreachable — the tool ran, and the only
 * place anyone could have been asked was inside the TUI.
 *
 * A `PreToolUse` hook (`adapter/src/pty/approval-hook.ts`) restores the event on the CLI's own
 * `tool_use_id`, so this is the inversion: the prompt arrives in chat, a click answers it, and the
 * tool then runs.
 *
 * **What makes this the strong form of the claim**: `~/.claude/settings.json` on this machine sets
 * `defaultMode: bypassPermissions`, so the CLI would otherwise run this tool without asking anyone.
 * A prompt appearing at all is therefore CADRE's gate overriding the CLI's own mode, which is the
 * property the spike measured and this test exercises end to end through the shipping app.
 */
const TOOL_MARKER = "cadre-e2e-marker-4417";
const TOOL_PROMPT = `Run this exact command with the Bash tool: echo ${TOOL_MARKER}`;

/** The request id of the pending approval the daemon raised, once it has. */
function pendingRequestId(): string | undefined {
  const raised = daemonEvents.find((e) => e.kind === "permission_request");
  return raised === undefined ? undefined : String(raised.data.requestId ?? "");
}

/** The tool result the CLI wrote for that id — the text the model itself reads back. */
function toolResultFor(requestId: string): { output: string; isError: boolean } | undefined {
  const result = daemonEvents.find((e) => e.kind === "tool_result" && e.data.toolCallId === requestId);
  return result === undefined
    ? undefined
    : { output: String(result.data.output ?? ""), isError: result.data.isError === true };
}

test("a tool call in a terminal session raises a prompt in chat, and Allow runs it", async ({ page }) => {
  test.setTimeout(600_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);

  // Driven from the TUI by keystroke, so nothing about this turn came through CADRE's own send path
  // — the gate has to work for a turn the agent's own operator typed at the terminal.
  await typeInTerminal(page, TOOL_PROMPT);

  // 1. The event that used to be impossible, carrying the CLI's own `tool_use_id`.
  await expect
    .poll(() => pendingRequestId(), { timeout: 240_000, message: "no permission_request reached the daemon" })
    .toMatch(/^toolu_/);
  const requestId = pendingRequestId()!;
  expect(daemonEvents.find((e) => e.kind === "permission_request")?.data.tool).toBe("Bash");

  // 2. The terminal is holding with **no prompt of its own**, so a local human cannot race the
  //    remote decision. (`PermissionRequest` renders its prompt concurrently; `PreToolUse` does not,
  //    which is one of the four measured reasons it is the gate.)
  await expect(screen(page)).toContainText("Waiting…", { timeout: 60_000 });
  await expect(screen(page)).not.toContainText("Do you want to");
  await shot(page, "pty-live-11-terminal-waits-with-no-prompt-of-its-own");

  // 3. ...and the question is in chat, where a remote colleague can answer it.
  await show(page, "Chat", summary.sessionId);
  const prompt = page.getByRole("alertdialog", { name: "Permission request" });
  await expect(prompt, "the approval prompt never rendered in chat").toBeVisible({ timeout: 60_000 });
  await expect(prompt).toContainText("Permission requested: Bash");
  await shot(page, "pty-live-12-chat-approval-prompt-for-a-terminal-session");

  await page.getByRole("button", { name: "Allow" }).click();

  // 4. Recorded as an act, attributed — which is the half §8.1 said `pty` mode could not have.
  await expect
    .poll(() => daemonEvents.filter((e) => e.kind === "approval_resolved").map((e) => e.data), { timeout: 30_000 })
    .toContainEqual(expect.objectContaining({ requestId, decision: "allow", userId: "live-user" }));
  // Not `prompt` any more: `PermissionPrompt` drops `role="alertdialog"` for `role="status"` once a
  // decision lands, which is right (it has stopped demanding an answer) and is why the resolved
  // state is located by its text.
  await expect(page.getByText("Approved by Live User")).toBeVisible({ timeout: 30_000 });

  // 5. And the tool actually ran: the marker is in the CLI's own tool result.
  await expect
    .poll(() => toolResultFor(requestId), { timeout: 240_000, message: "the allowed tool never produced a result" })
    .toMatchObject({ isError: false });
  expect(toolResultFor(requestId)!.output).toContain(TOOL_MARKER);
  await shot(page, "pty-live-13-chat-approved-and-the-tool-ran");
});

/**
 * Deny, and the denier's name in the model's own context.
 *
 * The reason string is composed by CADRE (`describeDecider`), never supplied by the client:
 * `permission.decision` carries no free-text field, and this text is handed to the model verbatim,
 * so a client-supplied reason would be an untrusted string on a path into the model's context. What
 * this test pins is that CADRE's version of it — including *who* — is what the CLI wrote into the
 * tool result.
 */
test("Deny refuses the tool call, and the model is told who refused it", async ({ page }) => {
  test.setTimeout(600_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  await typeInTerminal(page, TOOL_PROMPT);

  await expect.poll(() => pendingRequestId(), { timeout: 240_000 }).toMatch(/^toolu_/);
  const requestId = pendingRequestId()!;

  await show(page, "Chat", summary.sessionId);
  const prompt = page.getByRole("alertdialog", { name: "Permission request" });
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await page.getByRole("button", { name: "Deny" }).click();
  await expect(page.getByText("Denied by Live User")).toBeVisible({ timeout: 30_000 });
  await shot(page, "pty-live-14-chat-denied-by-a-named-reviewer");

  // The tool did not run, and the reason names the person — in the text the model reads back.
  await expect
    .poll(() => toolResultFor(requestId), { timeout: 240_000, message: "the denied tool never produced a result" })
    .toMatchObject({ isError: true });
  const result = toolResultFor(requestId)!;
  expect(result.output).toContain("Live User (live-user) denied this tool call in CADRE");
  expect(result.output, "the command ran despite the denial").not.toContain(`${TOOL_MARKER}\n`);
  await show(page, "Terminal", summary.sessionId);
  await shot(page, "pty-live-15-terminal-shows-the-denial");
});

/**
 * **The prompt goes away on its own, in the shipping app, with nobody clicking anything.**
 *
 * The defect this closes was not that the tool ran — it was refused correctly all along — but that
 * *nothing downstream was told*. `cadred` kept the id in its pending ledger, an escalation could
 * still be in flight, and this bar kept its Allow and Deny buttons live for a decision that could no
 * longer land. A user could sit down at a session, click Allow on a plausible-looking request, and
 * only then be told the call had been refused ten minutes earlier.
 *
 * Everything here is real: a real `claude` under a real PTY makes a real `Bash` call, the gate's
 * deadline (compressed) refuses it, and the only thing this test does between the prompt appearing
 * and the prompt standing down is *wait*.
 */
test("an expired approval withdraws itself from chat, with nobody clicking", async ({ page }) => {
  test.setTimeout(600_000);

  await bootAgainstRealDaemon(page, { approvalDeadlineMs: 20_000 });
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  await typeInTerminal(page, TOOL_PROMPT);

  await expect.poll(() => pendingRequestId(), { timeout: 240_000 }).toMatch(/^toolu_/);
  const requestId = pendingRequestId()!;

  // 1. The question is in chat, actionable, exactly as it should be while it is still a question.
  await show(page, "Chat", summary.sessionId);
  const prompt = page.getByRole("alertdialog", { name: "Permission request" });
  await expect(prompt).toBeVisible({ timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
  await shot(page, "pty-live-16-chat-approval-prompt-before-it-expires");

  // 2. Nobody answers. The gate refuses the call and says so on the wire — an event of its own,
  //    carrying no identity, because nobody decided anything.
  await expect
    .poll(() => daemonEvents.filter((e) => e.kind === "permission_withdrawn").map((e) => e.data), { timeout: 120_000 })
    .toContainEqual(expect.objectContaining({ requestId, cause: "expired" }));
  expect(
    JSON.stringify(daemonEvents.filter((e) => e.kind === "permission_withdrawn")),
    "a withdrawal must never be able to name a decider",
  ).not.toContain("userId");
  // ...and no `approval_resolved` was manufactured for it. This is the whole reason the withdrawal
  // is its own event kind: the audit trail has to stay able to say nobody decided.
  expect(daemonEvents.filter((e) => e.kind === "approval_resolved")).toEqual([]);

  // 3. The buttons are gone from the shipping app, without a click, and the bar says why.
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Deny" })).toHaveCount(0);
  await expect(page.getByRole("alertdialog", { name: "Permission request" })).toHaveCount(0);
  await expect(page.getByText(/nobody answered within 20s/).first()).toBeVisible();
  // Never phrased as somebody's decision.
  await expect(page.getByText(/Approved by|Denied by/)).toHaveCount(0);
  await shot(page, "pty-live-17-chat-approval-prompt-withdrew-itself");

  // 4. And the CLI really refused the call, under `bypassPermissions`.
  await expect
    .poll(() => toolResultFor(requestId), { timeout: 240_000, message: "the expired tool never produced a result" })
    .toMatchObject({ isError: true });
  expect(toolResultFor(requestId)!.output).not.toContain(`${TOOL_MARKER}\n`);
});
