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
 * - the **production** `vendorTranscriptPath` from `packages/cli/src/host.ts`, imported rather than
 *   copied, so a change to Claude's on-disk layout breaks this the way it breaks the daemon;
 * - the shipping entry (`src/main.tsx`) from the built bundle, over a real WebSocket.
 *
 * Only two things are stubbed, neither under test: `resolveTarget` (one line, so no `ProjectManager`
 * or git repo is needed) and the literal `project.list` answer that puts a project in the switcher.
 *
 * **These tests spend real API calls.** Prompts are therefore one line each and ask for a single
 * word, which is also what makes the assertions stable.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { test, expect, type Page } from "@playwright/test";
import { AdapterRegistry, SessionManager } from "cadred";
import { ClaudePtyAdapter } from "@cadre/adapter";
import type { AgentAdapter, AgentSession, SpawnOptions } from "@cadre/adapter";
import { TransportClient, TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type { ClientCommandMsg, ProjectInfo, SessionSummary } from "@cadre/protocol";
// The daemon's own answer to "where does Claude keep this session's transcript", not a copy of it.
import { vendorTranscriptPath } from "../../cli/src/host.js";
import { startDistServer, type DistServer } from "./_dist-server.js";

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
function spyPtyAdapter(): AgentAdapter {
  const real = new ClaudePtyAdapter();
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
}

async function bootAgainstRealDaemon(page: Page, options: BootOptions = {}): Promise<void> {
  launches = [];
  seen = [];
  daemonEvents = [];
  const registry = new AdapterRegistry();
  registry.register(spyPtyAdapter());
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
  await page.getByRole("radio", { name: /120 × 36/ }).click();
  await page.getByRole("button", { name: /Spawn in a terminal at 120 × 36/ }).click();
  await expect
    .poll(() => manager!.listSessionSummaries().filter((s) => s.class === "app-managed").length, { timeout: 30_000 })
    .toBe(1);
  return manager!.listSessionSummaries().find((s) => s.class === "app-managed")!;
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

  // 1. The daemon made it a PTY binding, carried the size the *dialog* was clicked to all the way
  //    into the real adapter's `start` options, and told the binding where the transcript is. The
  //    mode and the transcript path are the daemon's own work; the size is this test's choice,
  //    asserted at the far end of the journey rather than at the near one.
  expect(summary.mode, "the spawn did not produce a pty binding").toBe("pty");
  expect(launches).toHaveLength(1);
  expect(launches[0]!.cols).toBe(120);
  expect(launches[0]!.rows).toBe(36);
  expect(launches[0]!.transcriptPath, "the daemon gave the binding no structure channel").toBe(
    vendorTranscriptPath("claude", summary.sessionId, CWD),
  );
  const pid = launches[0]!.pid;
  expect(typeof pid, "the real adapter produced no PTY").toBe("number");

  await openTheSession(page);
  // Both views, no rebind offered: the binding was born switchable.
  await expect(viewSwitch(page).getByRole("button", { name: "Chat" })).toBeVisible({ timeout: 20_000 });
  await expect(viewSwitch(page).getByRole("button", { name: "Terminal" })).toBeVisible();
  await expect(page.getByRole("button", { name: /Run in a terminal/ })).toHaveCount(0);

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
  const after = manager!.listSessionSummaries().find((s) => s.class === "app-managed")!;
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
   * **Attribution - and this is a defect, pinned rather than asserted away.**
   *
   * The reader typed this in *this* composer, and the app rendered it as somebody else's: on the
   * left, outlined instead of filled, and named "Another person" to a screen reader. Measured, not
   * inferred - the expectation below is the *observed* value.
   *
   * Why it happens, all three links verified in the source:
   *
   * 1. §7.2 R2 forbids an optimistic echo, so the client throws away the one thing that knows who
   *    typed this (`manager.input`, the `ptyBridges` branch: `void session.send(...)` and no
   *    `emitUserMessage`). The turn reaches the client only via the tail.
   * 2. The vendor transcript records no identity, so `humanTurn` emits
   *    `user_message { text }` with no author (`adapter/src/mirror/transcript.ts:86`).
   * 3. `useUserTurn` therefore falls through to the session-level rule, and that rule -
   *    `ownsUnattributed`, which exists for exactly this - is `class === "human-started"` in
   *    `SessionPanel.tsx:79`. An app-managed PTY session is never that, so it claims nothing.
   *
   * The right rendering is `{ speaker: "You", align: "right", filled: true }`: this session's PTY is
   * on this machine, the reader is the only writer the daemon let through (they hold the lease), and
   * the client sent the text itself. **If this expectation starts failing because the values are the
   * "You" ones, the defect has been fixed and this assertion should be inverted, not deleted.**
   */
  const mine = rendered[promptAt]!;
  expect(
    { speaker: mine.speaker, align: mine.align, filled: mine.filled },
    "the rendering of the reader's own PTY turn changed - see the defect note above",
  ).toEqual({ speaker: "Another person", align: "left", filled: false });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * A message the composer accepted, typed into the TUI, and never submitted.
 *
 * `PtySession.send` writes `${text}\r` as **one** PTY write (`adapter/src/pty/adapter.ts:234`), and
 * Claude Code's TUI treats a burst that size as a *paste*: the CR lands in the composer as a newline
 * instead of submitting. Measured against the real CLI (2.1.218) through the real adapter: 40, 56 and
 * 60 characters submit; 64 and 72 do not, 0/3 and 0/4 respectively; splitting the same 72 characters
 * into a text write and a separate CR 80 ms later submits 3/3. So the boundary is a burst size, not
 * anything about the text.
 *
 * What makes it a *silent* loss rather than a slow send is §7.2 R2: the client renders nothing of its
 * own for a PTY turn, so a chat-only reader sees an empty composer, no turn, no error, and no reply.
 */
const LOST_PROMPT = "Reply with the plural of goose only, one single word, lower case";

test("a chat message over the CLI's paste threshold is typed but never sent, and nothing says so", async ({ page }) => {
  test.setTimeout(600_000);
  expect(LOST_PROMPT.length, "the prompt has to be over the measured boundary").toBeGreaterThanOrEqual(64);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);

  await show(page, "Chat", summary.sessionId);
  await sendFromComposer(page, LOST_PROMPT);

  // Long enough for a turn to complete twice over. Nothing arrives, because nothing was submitted.
  await page.waitForTimeout(30_000);
  expect(
    daemonEvents.filter((e) => e.kind === "user_message"),
    "the CLI did submit the turn - the paste threshold has moved",
  ).toEqual([]);
  expect((await turns(page)).filter((t) => t.text.includes(LOST_PROMPT))).toEqual([]);
  // ...and the app says nothing at all about it: no error, no pending state, no draft handed back.
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(page.getByPlaceholder(/Type a message/)).toHaveValue("");
  await shot(page, "pty-live-05-chat-lost-message-defect");

  // The proof it was *typed*: the text is sitting in the TUI's own composer, one view away.
  await show(page, "Terminal", summary.sessionId);
  await expect(screen(page), "the keystrokes never reached the CLI either").toContainText("plural of goose", {
    timeout: 20_000,
  });
  await shot(page, "pty-live-06-terminal-holds-the-unsent-message");

  /**
   * **The positive control**, added after a review pointed out what silence alone cannot distinguish:
   * a healthy CLI that is merely slow would also produce no `user_message` for 30 seconds.
   *
   * So press Return, alone, into the same terminal - nothing else, no retyped text. The turn submits
   * within seconds, which proves three things at once: the CLI was responsive the whole time, the
   * text really was sitting in its editor unsubmitted, and the only thing missing from
   * `PtySession.send` was a CR that did not arrive in the same write as the text.
   */
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("Enter");
  await expect
    .poll(() => daemonEvents.filter((e) => e.kind === "user_message").map((e) => e.data.text), { timeout: 120_000 })
    .toEqual([LOST_PROMPT]);
});

/**
 * Typing in chat while somebody else holds the turn must be **visibly refused** (§7.2 R3).
 *
 * The other writer is a **real second WebSocket** to the same daemon, not a hand-built `ReplyContext`
 * passed to `manager.handle`. A review pointed out that the shortcut bypasses the transport's own
 * connection identity - which is precisely the thing the lease keys on, since `identityOf` derives
 * `anon-<connectionId>` for a direct connection with no relay account. Over a real socket the
 * connection id is minted by the server, so the contest is a genuine one between two identities.
 *
 * Chat only, and the terminal view is deliberately never opened: opening it takes the lease for this
 * connection (see the test below), which would make the contest disappear before it started. The PTY
 * bridge the lease check keys on (`manager.input`: `if (this.ptyBridges.has(...))`) is armed when the
 * session is registered (`manager.ts:1104`), not when a client attaches, so nothing is missing here.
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

    // Refused, and said so - not swallowed.
    await expect(page.getByText(/holds the turn/), "the refusal was swallowed").toBeVisible({ timeout: 20_000 });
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
 * **Opening a terminal view takes the turn lease, with nobody having typed.** Pinned as a defect.
 *
 * Found while writing the test above, which could not create a contested lease because the app had
 * already claimed it. The chain, all of it verified:
 *
 * - the Claude TUI queries the terminal on startup (`\e[>0q`, XTVERSION, among others);
 * - `xterm.js` answers such queries *itself*, and dispatches the answer through the same `onData`
 *   event as a keystroke;
 * - `TerminalView` forwards every `onData` chunk as `pty.input` (`TerminalView.tsx:230`);
 * - `manager.ptyInput` calls `claimTurn` for every `pty.input` (§7.2 R3, `manager.ts:1184`).
 *
 * So a person who opens a terminal tab to *read* it holds the keyboard for the next 70 seconds, and
 * every other participant is refused. The bar even says "You hold the keyboard", which is a claim
 * about an action the user did not take. The lease is supposed to be taken deliberately - there is a
 * "Take the keyboard" button for it.
 */
test("merely opening the terminal view claims the keyboard, without a keystroke", async ({ page }) => {
  test.setTimeout(300_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await expect(page.getByRole("status", { name: "keyboard" })).toContainText("Keyboard free", { timeout: 20_000 });

  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);
  // Nothing was typed - and yet `pty.input` was sent. These are xterm's *answers* to the TUI's
  // terminal-capability queries, not keystrokes, which is exactly why claiming a lease on them is
  // wrong: the daemon cannot tell one from the other, so it must not treat either as intent.
  const unsolicited = seen.filter((c) => c.type === "pty.input");
  expect(unsolicited.length, "no unsolicited pty.input - the terminal query hypothesis is wrong").toBeGreaterThan(0);

  await show(page, "Chat", summary.sessionId);
  await expect(
    page.getByRole("status", { name: "keyboard" }),
    "opening a terminal no longer takes the lease - the defect may be fixed",
  ).toContainText("You hold the keyboard", { timeout: 20_000 });
  await shot(page, "pty-live-09-lease-taken-by-opening-the-terminal");
});

/**
 * Defect #93: a PTY binding with no transcript to tail says so, and the client renders none of it.
 *
 * `adapter/src/pty/adapter.ts:210` emits `status { phase: "running", structured: false, reason: … }`
 * for exactly this case. `convert.ts`'s `status` branch keeps `phase` and `detail` and drops
 * everything else, and `grep structured packages/client/src` finds only comments - so the reason
 * cannot reach a renderer. The user gets a chat view that is empty for good and never says why.
 */
test("a pty binding with no transcript explains itself to the daemon and not to the user", async ({ page }) => {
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
  await expect(page.getByText("[status] running")).toBeVisible({ timeout: 20_000 });
  // ...and the client shows the phase and throws the reason away.
  await expect(page.getByText(/terminal bytes only/)).toHaveCount(0);
  await expect(page.getByText(/no transcript/i)).toHaveCount(0);
  await shot(page, "pty-live-08-chat-blank-no-transcript-defect");
  // Deliberately *no* approval assertions here. This session never runs a tool, so "no Allow button
  // appeared" would hold in a build where approvals worked perfectly - a review called that out, and
  // it was right. The approvals claim is made on a session that really uses a tool, below.
});

/**
 * A real tool call, run by the agent in the terminal, arriving in chat as a *record* and never as a
 * decision - the approvals half of §8.1, shown rather than argued.
 *
 * The producers of `permission_request` are `adapter/src/claude/adapter.ts:74` and
 * `codex-app-server/adapter.ts:51`, both structured-API adapters. `normalizeClaudeTranscriptLine`
 * has no branch that emits one, because a vendor transcript records the *decision's outcome*, not
 * the question. `daemon/src/manager.ts:1060` arms `trackPendingRequest` and `scheduleEscalation`
 * only on that event, so in `pty` mode the GUI prompt, the pending-request ledger and the Phase
 * 3c/3e escalation path are all unreachable - the tool runs, and the only place anyone could have
 * been asked is inside the TUI.
 *
 * **The limit of what this proves, stated because a review asked for it.** `~/.claude/settings.json`
 * on this machine sets `defaultMode: bypassPermissions`, so the TUI does not prompt for this tool
 * either - the split-screen "a prompt in the terminal, nothing in CADRE" cannot be photographed
 * without editing the user's settings. What *is* established: a real tool ran, chat rendered it from
 * the tail, and over the whole life of the session the daemon emitted no `permission_request` at all -
 * which is the event every approval surface is armed by, so its absence is not a snapshot that a
 * transient prompt could have slipped past.
 */
test("a tool call reaches chat as a record, and no permission_request is ever emitted", async ({ page }) => {
  test.setTimeout(600_000);

  await bootAgainstRealDaemon(page);
  const summary = await spawnTerminalSession(page);
  await openTheSession(page);
  await show(page, "Terminal", summary.sessionId);
  await waitForTui(page);

  // Short enough to clear the CLI's paste threshold (see the defect above), and read-only.
  await typeInTerminal(page, "Run: node -e 1+1");
  // The *named* tool, not merely "some tool call": a poll on the count alone would have been
  // satisfied by any tool the agent chose, including one this prompt did not ask for.
  await expect
    .poll(() => daemonEvents.filter((e) => e.kind === "tool_call").map((e) => e.data.name), { timeout: 240_000 })
    .toContain("Bash");

  await show(page, "Chat", summary.sessionId);
  // The record: the tail's `tool_call` is rendered, so chat is not blind to what the agent did.
  await expect(page.getByText(/\[tool\] Bash/).first()).toBeVisible({ timeout: 60_000 });
  await shot(page, "pty-live-10-chat-tool-call-no-approval");

  // The decision: never asked for, over the whole session, by the only event that could ask.
  expect(daemonEvents.filter((e) => e.kind === "permission_request")).toEqual([]);
  await expect(page.getByRole("button", { name: "Allow" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Deny" })).toHaveCount(0);
  await expect(page.getByText(/\[permission\]/)).toHaveCount(0);
});
