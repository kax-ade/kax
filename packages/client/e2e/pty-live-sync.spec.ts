/**
 * **A real `claude`, under a real PTY, driven from the shipping app — restored against the Rust
 * daemon.** Issue #211; the original was deleted by #202 with `packages/daemon`.
 *
 * Every other terminal gate in this repo fakes the agent. `terminal.spec.ts` replaces the transport,
 * `spawn-mode.spec.ts` and `terminal-entry.spec.ts` drive a real `cadred` but hand it
 * `CADRE_FAKE_ADAPTER`, and the scenario harness writes `mode: "pty"` straight into the store. None
 * of them can see the properties this file exists for, because all of them are properties of the
 * *seam between two channels that only a real CLI has*: PTY bytes on one side, the vendor's own
 * JSONL transcript on the other (DESIGN.md §3.1).
 *
 * What runs here, and the whole difference from the original: the daemon is **out of process**. The
 * original constructed a TypeScript `SessionManager` and wrapped `ClaudePtyAdapter` in a spy, so its
 * facts came off objects. Both are gone, so every fact here comes off the wire instead — the roster
 * from `session.list`, the event stream and `pty.snapshot` from a control connection, and the client's
 * own commands from a recording proxy in front of its link (`src/test-support/rust-daemon.ts` has all
 * three) — and the daemon is the shipping `cadre` binary with **no `CADRE_FAKE_ADAPTER`**, so
 * `crates/cadre-adapter/src/pty` launches the real `claude`.
 *
 * **One fact does not survive the move: the PTY child's pid.** #211's sketch expected it on
 * `pty.snapshot` and it is not there — see {@link ptySnapshot} for what replaces the original's
 * `process.kill(pid, 0)` and why an OS process-tree walk was not it.
 *
 * # This suite cannot run on a Preview build, and it says so rather than skipping
 *
 * ACP alignment design **D9** gates `pty` out of Preview: `crates/cadred/src/adapters.rs`'s
 * `registrations()` registers no `claude-pty`, and `packages/protocol/src/binding.ts`'s
 * `VENDOR_MODES` has no `pty` row. So a Preview daemon has no adapter to resolve `mode: "pty"`
 * against, and *none* of the nine cases describes a reachable product state.
 *
 * {@link requireTerminalBinding} therefore **throws**, with the two lines to change, rather than
 * skipping — and the gate it reads is the daemon's **own advertisement**, asked over the wire. Not
 * an environment variable (#245: fifteen tests gated on one nothing sets) and not
 * `TERMINAL_CAPABLE_VENDORS` either, because that constant is the *client's* half of D9 and the
 * client already treats a machine that advertises the pair as beating it
 * (`SpawnModeChoice.terminalAvailability`). The daemon's answer is the fact that decides whether
 * this suite has anything to test, it cannot be set by a test, and it flips the moment the
 * registration line returns — which is what makes this a gate somebody will actually flip.
 *
 * # Two preconditions this machine has to meet, both of which fail loudly
 *
 * 1. **A `claude` on PATH.** Absent, {@link requireTerminalBinding}'s daemon advertises no
 *    `claude/pty` and the throw names it.
 * 2. **A trusted project directory.** Claude Code asks "Quick safety check: is this a project you
 *    created or one you trust?" the first time it starts in an unknown one, and that dialog swallows
 *    every keystroke this suite sends. It is per *path*, so a fresh worktree is not trusted even on
 *    a machine that has run `claude` in the main checkout for months (measured: a temp directory
 *    lands on that dialog, `crates/cadre-daemon/tests/live_terminal.rs` prints it). {@link waitForTui}
 *    detects it and says what to do — run `claude` once in this checkout and answer "Yes, I trust
 *    this folder".
 *
 * # It spends real API calls, so it is not in the default suite
 *
 * `playwright.config.ts` ignores this file and `playwright.pty-live.config.ts` is how it runs
 * (`pnpm --filter @cadre/client test:pty-live`) — the same arrangement `packaged.spec.ts` has, and
 * for a reason of the same kind: a bare `playwright test` must not sweep up a file that needs a
 * credentialled CLI. That matters more than it used to: while `test:e2e` enumerated its specs an
 * unlisted one simply never ran, and this file had never been in the list — #227 (merged as #294)
 * made the suite the `e2e/` directory, so the ignore entry is now the *only* thing keeping a billed,
 * `claude`-dependent spec out of every shard of the CI job (#230) that has neither a CLI nor
 * credentials. Both regexes involved are anchored to the basename; the base config's own comment
 * explains why, and this file's `testMatch` is anchored to match.
 *
 * The two describes split on cost, so a reader can run the free half with
 * `--grep "no turn is taken"`:
 *
 * - **no turn is taken** — the CLI starts, paints, and is read. #254 measured `claude` answering
 *   credential-free at `input_tokens: 0`, and nothing here sends a prompt.
 * - **a real turn is taken** — a real model answers, and two cases run a real `Bash` tool. These
 *   bill. Prompts are therefore one line each and ask for a single word, which is also what makes
 *   the assertions stable.
 *
 * # Two of the original nine are not here, and this is the record of why
 *
 * Both need a fixture that was a **constructor argument of the TypeScript `SessionManager`** and has
 * no out-of-process spelling yet, exactly as #211 says:
 *
 * - **"a pty binding with no transcript explains itself"** needs a `pty` binding whose
 *   `transcriptPath` arg is absent — the reachable configuration behind defect #93. Out of process
 *   the daemon always supplies one: `crates/cadred/src/daemon.rs` installs
 *   `transcripts::VendorTranscripts` unconditionally and its `path_for` returns `Some` for every
 *   Claude session. The adapter side is ready (`pty/adapter.rs` reads `opts.arg_str("transcriptPath")`
 *   and has the `structured: false` branch); what is missing is a way for a spawn to say "none".
 * - **"an expired approval withdraws itself from chat"** needs a compressed
 *   `approval_deadline_ms`. `ClaudePtyDeps` has the field and `registrations()` builds the adapter
 *   with `Default`, i.e. the production 600 s, which a test may not wait for.
 *
 * #211's sketch for both is a spawn-arg override on the pty adapter's own configuration rather than
 * a test-only environment variable, and that is still the right shape — but it is product surface on
 * gated code, so it is deliberately not invented here. Until it lands, the client half of those two
 * cases stays uncovered and this comment is the record.
 *
 * # What running it has already found
 *
 * The three cases in the free describe were run against `claude` 2.1.218 with D9's registration line
 * restored locally, and they pass. The keyboard case passed **pinned to a loss**: opening a terminal
 * view to read it claimed the turn lease, because the CLI answers a cursor query and R3's allowlist
 * excludes cursor reports on purpose. `pty.ts` said that consequence was hypothetical and that focus
 * reports were the only unsolicited input a terminal view sends; both statements were measurements,
 * and this suite falsified them on its first run. That is the class of defect #211 says only this
 * file can see, and it is the argument for keeping it even while it cannot run in CI.
 *
 * Issue #295 then decided the case that pin recorded — `cadred` correlates the answer with the
 * `ESC[6n` that asked for it — so case 5 now asserts "Keyboard free". The inversion is what the pin
 * was for; the `pty.ts` measurements it corrected are unchanged and still true.
 */
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { isTerminalReportOnly } from "@cadre/protocol";
import {
  control,
  interceptingProxy,
  startDaemon,
  type DaemonControl,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";
import { startDistServer, type DistServer } from "./_dist-server.js";

/**
 * The checkout root, and deliberately not a temp directory — see precondition 2 in the header.
 *
 * It is also what makes the derived transcript path checkable: the daemon computes
 * `~/.claude/projects/<cwd with every [:\\/.] replaced by ->/<sessionId>.jsonl`
 * (`crates/cadred/src/transcripts.rs::claude_project_hash_for`), and this suite asserts the file the
 * tail is reading exists rather than re-deriving the rule in TypeScript. The original *did* re-derive
 * it, and its own comment called that the coupling it had lost; reading `existsSync` off the path the
 * daemon reported is the version that cannot drift.
 */
const CWD = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

/** The real home, so `claude` is the authenticated one and the trust decision for {@link CWD} applies. */
function realHome(): string {
  const home = process.env.USERPROFILE ?? process.env.HOME;
  if (home === undefined || home === "") {
    throw new Error("neither USERPROFILE nor HOME is set, so there is no authenticated `claude` to drive");
  }
  return home;
}

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
  await requireTerminalBinding();
});

test.afterAll(async () => {
  await dist.close();
});

/**
 * **The gate, read off the product.** Start a daemon, ask it what it can run, and refuse to pretend.
 *
 * A daemon of its own rather than the one a test boots, because this has to fail *before* the first
 * test rather than inside it: a skipped or failed-late suite is what #211 calls the worst outcome.
 * The daemon is stopped again immediately; nothing is spawned.
 */
async function requireTerminalBinding(): Promise<void> {
  const probe = await startDaemon({ home: realHome() });
  try {
    const ctl = await control(probe.url, "pty-live-gate", "PTY Live Gate");
    try {
      ctl.send({ type: "daemon.info" });
      await expect
        .poll(() => ctl.events().some((e) => e.type === "daemon.info.result"), {
          timeout: 30_000,
          message: "the daemon never answered daemon.info",
        })
        .toBe(true);
      const info = [...ctl.events()].reverse().find((e) => e.type === "daemon.info.result")!;
      const adapters = (info.adapters ?? []) as { vendor?: string; mode?: string }[];
      const advertised = adapters.some((a) => a.vendor === "claude" && a.mode === "pty");
      if (!advertised) {
        throw new Error(
          "this `cadre` advertises no claude/pty adapter, so nothing here has a product state to "
          + `test. It advertises: ${JSON.stringify(adapters)}.\n`
          + "Two causes, and the daemon's own words are in its log either way:\n"
          + "  1. D9's Preview gate is still down. Restore `ClaudePtyAdapter` to `registrations()` "
          + "in `crates/cadred/src/adapters.rs` and the `pty` row to `VENDOR_MODES` in "
          + "`packages/protocol/src/binding.ts`; D9 documents both as one line each.\n"
          + "  2. No `claude` on PATH on this machine, which the pty adapter's probe reports as "
          + "unavailable. Install Claude Code, or point CADRE_CLAUDE_PATH at the executable.\n"
          + `daemon output:\n${probe.output()}`,
        );
      }
    } finally {
      ctl.close();
    }
  } finally {
    await probe.stop();
  }
}

let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
/**
 * The app's own link, recorded.
 *
 * The original read the client's commands off a `SessionHost` spy it had wrapped around its
 * in-process `SessionManager`. Out of process the equivalent is the transport itself, so the page is
 * pointed at a proxy that rewrites nothing (`(m) => m`) and only *records*. That is what makes "the
 * CLI sent unsolicited `pty.input` and the daemon did not read it as typing" a claim about the real
 * client rather than about a mock — see the keyboard case.
 */
let proxy: InterceptingProxy | undefined;

/** Every normalized event the daemon **broadcast**, so a claim about the client can exclude the daemon. */
function daemonEvents(): { kind: string; data: Record<string, unknown> }[] {
  return (ctl?.events() ?? [])
    .filter((e) => e.type === "session.event")
    .map((e) => e.event as { kind?: string; data?: Record<string, unknown> } | undefined)
    .filter((event): event is { kind: string; data?: Record<string, unknown> } => event?.kind !== undefined)
    .map((event) => ({ kind: event.kind, data: event.data ?? {} }));
}

/**
 * The `pty.snapshot` the daemon answers an attach with.
 *
 * **It carries no pid, and #211's own fix sketch was wrong to say it does** — `PtySnapshot` is
 * `{ cols, rows, seq, dataB64, truncated }` and nothing in the protocol publishes the PTY child's
 * pid for an app-managed session (`session.list`'s occupant `pid` is the *foreign* process a mirror
 * found, a different thing). So the original's strongest assertion — `process.kill(pid, 0)` proving
 * one process across four view switches — has no out-of-process spelling, and the case below proves
 * the same claim by the four facts that *are* on the wire: the ring's `seq` never restarting, the
 * session identity holding, exactly one alive session, and the screen still carrying what it carried
 * before the switches. A restart resets every one of them.
 *
 * Recorded rather than worked around: the honest fix, if the pid is wanted, is a field on
 * `pty.snapshot` — not an OS process-tree walk inside a spec.
 */
async function ptySnapshot(sessionId: string): Promise<{ cols: number; rows: number; seq: number }> {
  const before = ctl!.events().length;
  ctl!.send({ type: "pty.attach", sessionId });
  await expect
    .poll(() => ctl!.events().slice(before).some((e) => e.type === "pty.snapshot"), {
      timeout: 30_000,
      message: "pty.attach was never answered with a snapshot, so the binding has no terminal",
    })
    .toBe(true);
  const snapshot = [...ctl!.events()].reverse().find((e) => e.type === "pty.snapshot")!;
  return snapshot as unknown as { cols: number; rows: number; seq: number };
}

async function bootAgainstRealDaemon(page: Page): Promise<void> {
  // A daemon process, a project registration, a real CLI start and the built bundle all sit in front
  // of the first assertion; see the same note in `terminal-entry.spec.ts`.
  test.setTimeout(600_000);
  daemon = await startDaemon({ home: realHome() });
  ctl = await control(daemon.url, "live-user", "Live User");
  // The project the switcher offers, registered the way a user registers one. Named `cadre` in the
  // dialog because a project registered from a directory takes that directory's name — and this one
  // is the checkout, so `basename(CWD)` is what the button says.
  ctl.send({ type: "project.add", machineId: "local", path: CWD, requestId: "pty-live-add" });
  await expect
    .poll(() => ctl!.events().some((e) => e.type === "project.lifecycle"), {
      timeout: 60_000,
      message: "the daemon never registered the project",
    })
    .toBe(true);

  proxy = await interceptingProxy(daemon.url);
  const settings = {
    daemonUrl: proxy.url,
    userId: "live-user",
    name: "Live User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    servers: [],
    pinnedWorkspaces: [],
    // The keyboard row this suite asserts on is the turn-lock experiment, off by default
    // (Settings › Experiments, #752), so the stored settings switch it on.
    turnLockExperiment: true,
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);
  await expect(page.getByRole("region", { name: "chats" }), "the CHATS view never rendered").toBeVisible({
    timeout: 60_000,
  });
}

/**
 * Reap the real CLI — the daemon owns the tree, so the teardown order is what matters.
 *
 * The original killed the adapter's pid itself, because it held the `SessionManager` and therefore
 * the pid. Out of process `RunningDaemon.stop` is what owns the tree (`taskkill /T` on Windows, the
 * process group elsewhere), and it is the only thing here that can end a real `claude`: nothing
 * publishes the child's pid, so this cannot address it directly. See {@link ptySnapshot}.
 *
 * The daemon is therefore stopped **last and unconditionally**, after the two sockets: a `close`
 * that rejects or hangs must not be able to skip the one call that ends a process. A real `claude`
 * that outlives a test holds a PTY and its transcript tailer keeps appending to the event stream the
 * *next* test reads.
 */
test.afterEach(async () => {
  try {
    ctl?.close();
    ctl = undefined;
    await proxy?.close();
    proxy = undefined;
  } finally {
    await daemon?.stop();
    daemon = undefined;
  }
});

/**
 * Spawn a terminal-backed session the way a user does, and return the daemon's own summary.
 *
 * **There is no longer a UI control that asks for one**, and that is a decision rather than a
 * regression: design 2026-08-21 D10 dropped the interface (chat/terminal) choice when `SpawnFlow` was
 * replaced by the composer, because under the same Preview pty gate this suite already refuses to run
 * under, `TERMINAL_CAPABLE_VENDORS` is empty and the control had one selectable value.
 *
 * So this throws rather than clicking selectors that are gone, in the style
 * {@link requireTerminalBinding} established: whoever flips the gate reads the two things to restore
 * instead of a timeout on a radio nobody removed by accident. `SpawnModeChoice` was kept for exactly
 * this - it is still tested, still translated, and has no caller.
 */
async function spawnTerminalSession(page: Page): Promise<Record<string, unknown>> {
  void page;
  throw new Error(
    "There is no spawn-time terminal choice in the client (design 2026-08-21 D10). To restore this "
      + "suite: put `SpawnModeChoice` back onto the composer card (`components/draft/DraftControls.tsx`) "
      + "and have Send merge `spawnModeArgs(...)` into the args `sendDraft` builds.",
  );
  await expect
    .poll(async () => (await ctl!.sessions()).filter((s) => s.state === "alive").length, {
      timeout: 120_000,
      message: "the daemon never reported a live session for this spawn",
    })
    .toBe(1);
  return (await ctl!.sessions()).find((s) => s.state === "alive")!;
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
  ).toHaveCount(1, { timeout: 30_000 });
}

function screen(page: Page) {
  return page.locator(".xterm-rows");
}

/**
 * Wait for the TUI to reach its prompt, so a keystroke is not swallowed by a starting CLI.
 *
 * Polled through a state machine rather than asserted with `toContainText`, so that the failure this
 * machine can actually produce is *named* instead of arriving as a 90-second timeout on a banner:
 * an untrusted directory puts `claude` on its "Quick safety check" dialog, which absorbs input, and
 * a test that then reports "the TUI never painted its banner" sends the reader looking at the
 * terminal channel for a problem in the checkout's trust state.
 */
async function waitForTui(page: Page): Promise<void> {
  await expect
    .poll(
      async () => {
        const text = (await screen(page).textContent()) ?? "";
        if (/Quick safety check|trust this folder/.test(text)) {
          return `claude is on its trust dialog for ${CWD}. Run \`claude\` once in this directory `
            + "and answer \"Yes, I trust this folder\"; the decision is per path, so a fresh "
            + "worktree needs its own.";
        }
        return /Claude Code v|for shortcuts|bypass permissions/.test(text) ? "at the prompt" : "starting";
      },
      { timeout: 120_000, message: "the real claude TUI never reached its prompt" },
    )
    .toBe("at the prompt");
  // The input box is drawn a frame or two after the screen is up.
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
 * both the anchor for document order and the answer to "what does this app call the person who typed
 * this". `bg-primary` on the bubble and `items-end` on the row are the two visual halves of "mine" —
 * checked separately from the label because they are set by different code.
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

/** A prompt whose answer is a single word that does not occur in the prompt itself. */
const TUI_PROMPT = "Reply with the plural of goose only";
/** Case-insensitive: a real model answers "Geese" as readily as "geese", and the case is not the claim. */
const TUI_ANSWER = /geese/i;
const CHAT_PROMPT = "Reply with the plural of mouse only";
const CHAT_ANSWER = /mice/i;

test.describe("a real claude under a real PTY, and no turn is taken", () => {
  /**
   * **Case 1 of #211's nine, minus its turn** — which is in the billed describe below as "a turn
   * typed in the TUI reaches chat". Everything here costs nothing: starting the CLI, painting it,
   * and switching views.
   */
  test("terminal mode runs one real claude, and chat and terminal are two views of it", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);

    // 1. The daemon made it a PTY binding, and it really has a terminal: `pty.attach` was answered
    //    with a snapshot at a real geometry, which only a live PTY child produces.
    expect(summary.mode, "the spawn did not produce a pty binding").toBe("pty");
    const before = await ptySnapshot(sessionId);
    expect(before.cols, "the binding reported no terminal width").toBeGreaterThan(0);
    expect(before.rows).toBeGreaterThan(0);

    await openTheSession(page);
    // Both views, no rebind offered: the binding was born switchable.
    await expect(viewSwitch(page).getByRole("button", { name: "Chat" })).toBeVisible({ timeout: 30_000 });
    await expect(viewSwitch(page).getByRole("button", { name: "Terminal" })).toBeVisible();

    // 2. Real bytes from that process, in the shipping terminal view.
    await show(page, "Terminal", sessionId);
    await waitForTui(page);
    await expect(screen(page)).toContainText(/Claude|claude/);

    /*
      3. The daemon did **not** report a missing structure channel — defect #93's symptom, and the
      only thing about the transcript that is observable without a turn.

      Deliberately a negative, and deliberately not a `structured: true` assertion: there is no such
      event on the happy path. `pty/adapter.rs` emits `status { structured: true }` only to *retract*
      an earlier silence warning, so waiting for one waits forever on a perfectly healthy binding —
      measured, by an earlier draft of this line. The positive claim needs a turn to write the
      transcript, and it is made in the billed describe where one is taken.
    */
    const unstructured = daemonEvents().filter((e) => e.data.structured === false);
    expect(
      unstructured.map((e) => e.data.reason),
      "the daemon reported a pty binding with no structure channel — see defect #93",
    ).toEqual([]);

    /*
      4. **One process, two views.** Four switches, and the agent was never restarted — proved by the
      four facts the wire carries, because the pid is not one of them (see {@link ptySnapshot}). A
      restart would reset the byte ring's `seq` to the start of a fresh one, mint a new session and
      conversation id, move `startedAt`, and repaint an empty screen. None of them moves.
    */
    await show(page, "Chat", sessionId);
    await show(page, "Terminal", sessionId);
    await show(page, "Chat", sessionId);
    await show(page, "Terminal", sessionId);
    const afterSnapshot = await ptySnapshot(sessionId);
    expect(
      afterSnapshot.seq,
      "the byte ring restarted, so this is a second PTY and not the one that was opened",
    ).toBeGreaterThanOrEqual(before.seq);
    // The screen still carries what the first paint put there, which a restarted CLI could not.
    await expect(screen(page)).toContainText(/Claude|claude/);
    const after = (await ctl!.sessions()).find((s) => s.state === "alive")!;
    expect(after.sessionId).toBe(sessionId);
    expect(after.conversationId).toBe(summary.conversationId);
    expect(after.startedAt).toBe(summary.startedAt);
    expect(after.mode).toBe("pty");
    // ...and exactly one session, so "the same one" cannot be a second one that replaced it.
    expect((await ctl!.sessions()).filter((s) => s.state === "alive")).toHaveLength(1);

    expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
  });

  /**
   * **Case 5, and it was pinned to a loss until issue #295 decided it.** The inversion the old note
   * named has happened; this is what it now asserts and why.
   *
   * The property it was written for: opening a terminal view to *read* it leaves the keyboard alone.
   * The defect it was written for: opening one *took* the turn lease with nobody having typed, so a
   * reader held the keyboard for 70 seconds and everyone else was refused, under a status bar
   * claiming "You hold the keyboard" about an act they never performed.
   *
   * The chain:
   *
   * - the Claude TUI turns **focus reporting** on and asks for the **cursor position**, and
   *   `xterm.js` answers both through the same `onData` event a keystroke arrives on;
   * - `TerminalView` forwards every `onData` chunk as `pty.input`, which is right: the program asked;
   * - `cadred` claims the turn on `pty.input` unless the chunk is *nothing but* emulator answers
   *   (§7.2 R3 puts enforcement there and nowhere else).
   *
   * **What this suite measured, and it is unchanged.** Against `claude` 2.1.218 through the shipping
   * client, the unsolicited frames are `ESC[1;1R`, `ESC[I`, `ESC[1;1R`, `ESC[I`, `ESC[I` — a
   * **Cursor Position Report** and three focus reports. `isTerminalReportOnly` classifies the focus
   * reports and still **refuses the CPR**, and that refusal is still right: xterm encodes modified F3
   * as `CSI 1 ; 2 R`, so nothing that sees only those bytes can tell an answer from a keypress.
   *
   * **What changed is that `cadred` stopped deciding it from the bytes.** A report is a report only
   * if something asked for it: the daemon counts the `ESC[6n` queries the child sends downstream and
   * admits exactly that many cursor reports back. So the assertion below is inverted from the loss
   * this case used to pin — the reader does **not** hold the keyboard — while the assertion that
   * `isTerminalReportOnly` refuses those same bytes stays exactly as it was. Both are true at once,
   * and holding them together is the point: shape alone still says "keystroke", context says
   * "answer", and only the daemon has the context.
   *
   * The counterweight — an unsolicited `CSI 1;2R` still claiming the turn, so modified F3 is not
   * silently swallowed — is fenced where it can be driven exactly, in
   * `crates/cadre-daemon/tests/pty.rs`. A live CLI cannot be made to *not* ask for the cursor on
   * demand.
   *
   * This is the one case in the file that **cannot** be expressed against a fake at all: the bytes it
   * classifies are ones a real TUI decides to send.
   */
  test("merely opening the terminal view leaves the keyboard alone, cursor report and all", async ({ page }) => {
    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await expect(page.getByRole("status", { name: "keyboard" })).toContainText("Keyboard free", { timeout: 30_000 });

    await show(page, "Terminal", sessionId);
    await waitForTui(page);

    // Nothing was typed — and yet the app sent `pty.input`. That is still true and still has to be:
    // these are the terminal's own answers, the daemon must deliver them, and it must not read
    // intent into them. If this count ever reaches zero the assertion below proves nothing at all.
    const frames = proxy!
      .commands()
      .filter((c) => c.type === "pty.input")
      .map((c) => String(c.dataB64 ?? ""));
    expect(frames.length, "no unsolicited pty.input — the report hypothesis is wrong").toBeGreaterThan(0);
    const decoded = frames.map((b64) => Buffer.from(b64, "base64"));
    /*
      Every byte of it is still an *emulator answer*, and that half of the claim is unchanged: if the
      CLI ever starts sending something else unsolicited — a keystroke, a paste, anything a person
      could have produced — this is where it becomes visible instead of arriving as a mysterious
      lease. The vocabulary is the two DEC replies measured above, spelled out rather than
      regex-matched loosely, so a third one is a failure here and not a shrug.
    */
    const answers = decoded.map((bytes) => bytes.toString("latin1"));
    expect(
      // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
      answers.every((text) => /^(?:\x1b\[[IO]|\x1b\[\d+;\d+R)+$/.test(text)),
      `the CLI sent unsolicited input that is neither a focus nor a cursor report: ${JSON.stringify(answers)}`,
    ).toBe(true);
    /*
      ...and at least one of them is the cursor report, which is what makes the outcome below a test
      of the #295 correlation rather than of the focus reports that were never in doubt. Asserted
      separately so that a CLI which stops asking for the cursor says so here — one assertion, one
      reason — rather than letting the outcome assertion below pass for the wrong reason.
    */
    expect(
      // eslint-disable-next-line no-control-regex -- a control character, matched on purpose
      answers.some((text) => /\x1b\[\d+;\d+R/.test(text)),
      "the CLI no longer answers a cursor query, so the outcome below no longer tests #295",
    ).toBe(true);
    /*
      **And shape alone still calls that chunk a keystroke — deliberately.** `CSI 1;2R` is modified
      F3, so a classifier that sees only the bytes must refuse a cursor report, and this one does. The
      daemon admits it anyway, because it counted the `ESC[6n` that asked for it. This assertion is
      the one that would flip if somebody "fixed" #295 by widening the allowlist instead — the change
      that silently swallows modified F3 for everybody.
    */
    expect(
      decoded.every((bytes) => isTerminalReportOnly(bytes)),
      "a cursor report is being classified by its shape, which swallows modified F3 — the daemon "
      + "should admit it by correlating the query instead (#295)",
    ).toBe(false);

    await show(page, "Chat", sessionId);
    /*
      **The decision (#295).** Nothing was typed, so nobody holds the keyboard — even though the
      terminal answered a cursor query on the reader's behalf, and even though those bytes are
      indistinguishable from a keypress. This case was pinned to the opposite outcome until the
      daemon learned to correlate the answer with the query; see the note above this test.
    */
    await expect(
      page.getByRole("status", { name: "keyboard" }),
      "opening a terminal view to read it claimed the turn lease — the `ESC[6n` the CLI sent is not "
      + "being correlated with the answer coming back (#295)",
    ).toContainText("Keyboard free", { timeout: 30_000 });
  });

  /**
   * **Case 4.** Typing in chat while somebody else holds the turn must be **visibly refused**
   * (§7.2 R3) — and the message must come back.
   *
   * The other writer is a **real second WebSocket** to the same daemon, which out of process is the
   * only kind there is. That matters for the reason a review gave the original: the lease keys on
   * connection identity, and the daemon derives `anon-<connectionId>` for a direct connection with
   * no relay account, so the contest is a genuine one between two identities.
   *
   * Chat only, and the terminal view is deliberately never opened: opening it used to take the lease
   * for this connection, which would have made the contest disappear before it started. (It no
   * longer does — see the case above — but the contest is cleaner without a second claimant either
   * way.)
   *
   * **The draft assertion is the other half of the defect**: the refusal was visible and the
   * reader's message was *gone*. `controller.sendInput`'s failure callback fires only when the
   * transport could not carry the command, a daemon-side refusal arrives as an ordinary `error`
   * event, and assistant-ui clears its composer on submit — so the text existed nowhere in the app
   * by the time the error landed. `cadred` echoes the refused `session.input`'s `clientMsgId` on the
   * refusal, which is what lets the notice carry the words back.
   */
  test("typing in chat while another connection holds the turn is refused out loud", async ({ page }) => {
    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await expect(page.getByRole("status", { name: "keyboard" })).toContainText("Keyboard free", { timeout: 30_000 });

    const other = await control(daemon!.url, "other-user", "Other User");
    try {
      other.send({ type: "turn.acquire", sessionId });

      // First the app has to *show* that somebody else has the keyboard.
      await expect(page.getByRole("status", { name: "keyboard" })).toContainText(/holds the keyboard/, {
        timeout: 30_000,
      });
      await sendFromComposer(page, "this must not reach the agent");

      // Refused, and said so — not swallowed. In the transcript, in the daemon's own words.
      await expect(
        page.getByText(/\[error\].*holds the turn/),
        "the refusal was swallowed",
      ).toBeVisible({ timeout: 30_000 });
      // ...and handed back, which is what stops the reader retyping it from memory.
      const notice = page.getByRole("alert", { name: "not sent" });
      await expect(notice, "the refusal reached no dismissable notice").toContainText(/holds the turn/, {
        timeout: 30_000,
      });
      await expect(notice, "the refused message was not handed back").toContainText("this must not reach the agent");
      /*
        ...and it really did not reach the CLI. Given time to arrive: the transcript tail polls on a
        silence window, so an accepted turn would have been written by the CLI and normalized well
        inside this budget — asserting the absence the instant the error appears would prove nothing.
      */
      await page.waitForTimeout(8_000);
      expect(daemonEvents().filter((e) => e.kind === "user_message")).toEqual([]);
    } finally {
      other.close();
    }
  });
});

test.describe("a real turn is taken, so this describe spends real API calls", () => {
  /**
   * **Case 1's turn half, and case 2.** A turn typed at the TUI reaches chat through the transcript
   * tail; a turn typed in chat lands **once**, in order, attributed, with the tail as its only
   * writer.
   */
  test("a turn typed in chat lands once, in order, and the tail is its only writer", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(String(err)));

    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await show(page, "Terminal", sessionId);
    await waitForTui(page);

    // A turn driven from the TUI, by keystroke, exactly as a human at the terminal drives it...
    await typeInTerminal(page, TUI_PROMPT);
    await expect(screen(page), "the real model never answered in the terminal").toContainText(TUI_ANSWER, {
      timeout: 240_000,
    });
    // ...and the chat view is fed by the transcript tail, not by anything the client did.
    await show(page, "Chat", sessionId);
    await expect(page.getByText(TUI_PROMPT), "the TUI turn never reached chat").toBeVisible({ timeout: 90_000 });
    await expect(page.getByText(TUI_ANSWER).first()).toBeVisible({ timeout: 90_000 });
    // The file the tail is reading really exists — a wrongly derived path could not produce the
    // above, but saying so here is what turns a timeout into a diagnosis.
    const transcript = daemonEvents()
      .map((e) => e.data.transcriptPath)
      .find((path): path is string => typeof path === "string");
    if (transcript !== undefined) expect(existsSync(transcript)).toBe(true);

    await sendFromComposer(page, CHAT_PROMPT);

    // **No duplication (§7.2 R2).** The turn appears when the tail catches up, and appears *once* —
    // not once optimistically and again from the transcript. Counted over rendered turns rather than
    // over the string, because two renders of one turn is exactly the failure.
    await expect
      .poll(async () => (await turns(page)).filter((t) => t.text.includes(CHAT_PROMPT)).length, { timeout: 180_000 })
      .toBe(1);
    // Give a late duplicate time to arrive: one written by the client would already be here, and one
    // written by the tail would land within a poll or two.
    await page.waitForTimeout(5_000);
    expect((await turns(page)).filter((t) => t.text.includes(CHAT_PROMPT)).length).toBe(1);
    // And exactly one on the wire too, so "once on screen" cannot be a de-duplicating renderer
    // hiding a daemon that emitted it twice.
    expect(
      daemonEvents().filter((e) => e.kind === "user_message" && String(e.data.text) === CHAT_PROMPT),
    ).toHaveLength(1);

    // **Ordering.** Chat trails the terminal by a whole block, which is expected; what it must never
    // do is reorder. The answer must come after the prompt that caused it.
    await expect
      .poll(async () => (await turns(page)).some((t) => t.roles.includes("assistant") && CHAT_ANSWER.test(t.text)), {
        timeout: 240_000,
      })
      .toBe(true);
    const rendered = await turns(page);
    const promptAt = rendered.findIndex((t) => t.text.includes(CHAT_PROMPT));
    const answerAt = rendered.findIndex((t) => t.roles.includes("assistant") && CHAT_ANSWER.test(t.text));
    expect(promptAt).toBeGreaterThanOrEqual(0);
    expect(answerAt, "the answer was rendered before the prompt that caused it").toBeGreaterThan(promptAt);

    /**
     * **Attribution.** The turn the reader typed in *this* composer is rendered as theirs.
     *
     * §7.2 R2 forbids an optimistic echo, so nothing the *client* knows about who typed this
     * survives — the turn reaches it only through the transcript tail, and the vendor transcript
     * records no identity. The daemon closes that: `input` parks the sender and stamps it onto the
     * tail's own `user_message` when the text comes back. R2 still holds, and because the *daemon*
     * does it a second participant sees "Live User" rather than a turn that looks unattributed to
     * them and self-authored to her.
     */
    const mine = rendered[promptAt]!;
    expect(
      { speaker: mine.speaker, align: mine.align, filled: mine.filled },
      "the reader's own PTY turn is no longer rendered as theirs — see the note above",
    ).toEqual({ speaker: "You", align: "right", filled: true });

    expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
  });

  /**
   * **Case 3.** A message over the CLI's paste threshold, which used to be typed and never submitted.
   *
   * `PtySession::send` wrote `${text}\r` as **one** PTY write, and Claude Code's TUI treats a burst
   * that size as a *paste*: the CR landed in its composer as a newline instead of submitting.
   * Measured against the real CLI (2.1.218): 40, 56 and 60 characters submit; 64 and 72 do not, 0/3
   * and 0/4 respectively; splitting the same 72 characters into a text write and a separate CR 80 ms
   * later submits 3/3. The boundary is a burst size, not anything about the text.
   *
   * §7.2 R2 is what made it *silent*: the client renders nothing of its own for a PTY turn, so a
   * chat-only reader saw an empty composer, no turn, no error, no draft and no reply.
   *
   * It asserts the consequence of the fix — **the turn submits** — and deliberately not the delay
   * that achieves it: `DEFAULT_SUBMIT_DELAY_MS` is a guess about somebody else's paste heuristic,
   * which may move by version and by platform, and a test that pinned the number would fail for a
   * CLI that still works.
   */
  const LONG_PROMPT = "Reply with the plural of goose only, one single word, lower case";

  test("a chat message over the CLI's paste threshold is submitted, not left in the editor", async ({ page }) => {
    expect(LONG_PROMPT.length, "the prompt has to be over the measured boundary").toBeGreaterThanOrEqual(64);

    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await show(page, "Terminal", sessionId);
    await waitForTui(page);

    await show(page, "Chat", sessionId);
    await sendFromComposer(page, LONG_PROMPT);

    // The turn reaches the log — which in this mode can only mean the CLI submitted it and wrote it
    // to its transcript, since §7.2 R2 forbids the client and the daemon from putting it there.
    await expect
      .poll(() => daemonEvents().filter((e) => e.kind === "user_message").map((e) => e.data.text), { timeout: 180_000 })
      .toEqual([LONG_PROMPT]);
    // ...and it is rendered, once.
    await expect
      .poll(async () => (await turns(page)).filter((t) => t.text.includes(LONG_PROMPT)).length, { timeout: 90_000 })
      .toBe(1);
    // Nothing was refused and nothing was handed back: this is the success path end to end.
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByPlaceholder(/Type a message/)).toHaveValue("");

    /**
     * And the model answers it, which no amount of text sitting unsent in an editor could produce.
     *
     * Polled through a state machine so that the one other way this can fail is *named*: a CLI that
     * dies mid-turn produces exactly the same "element not found", and a timeout that blames the
     * renderer for a process which exited sends the next reader looking in the wrong place.
     */
    await expect
      .poll(
        async () => {
          const exited = daemonEvents().find((e) => e.kind === "status" && e.data.phase === "exited");
          if (exited !== undefined) return `the CLI exited (code ${String(exited.data.exitCode)}) before answering`;
          const answered = (await turns(page)).some((t) => t.roles.includes("assistant") && TUI_ANSWER.test(t.text));
          return answered ? "answered" : "waiting";
        },
        { timeout: 240_000 },
      )
      .toBe("answered");
  });

  /**
   * **Cases 7 and 8.** A real tool call, in a terminal session, answered from chat.
   *
   * The old suite asserted that `permission_request` was *never emitted* in `pty` mode, and it was
   * right: the event came only from the SDK adapters, a vendor transcript records the decision's
   * *outcome* rather than the question, and the daemon arms its pending-request ledger on that event
   * alone. So in `pty` mode the GUI prompt, the ledger and Phase 3c/3e were unreachable — the tool
   * ran, and the only place anyone could have been asked was inside the TUI.
   *
   * A `PreToolUse` hook (`crates/cadre-adapter/src/pty/approval_hook.rs`) restores the event on the
   * CLI's own `tool_use_id`, so this is the inversion: the prompt arrives in chat, a click answers
   * it, and the tool then runs or does not.
   *
   * **What makes this the strong form of the claim**: a machine whose `~/.claude/settings.json` sets
   * `defaultMode: bypassPermissions` would otherwise run this tool without asking anyone, so a
   * prompt appearing at all is CADRE's gate overriding the CLI's own mode.
   */
  const TOOL_MARKER = "cadre-e2e-marker-4417";
  const TOOL_PROMPT = `Run this exact command with the Bash tool: echo ${TOOL_MARKER}`;

  /** The request id of the pending approval the daemon raised, once it has. */
  function pendingRequestId(): string | undefined {
    const raised = daemonEvents().find((e) => e.kind === "permission_request");
    return raised === undefined ? undefined : String(raised.data.requestId ?? "");
  }

  /** The tool result the CLI wrote for that id — the text the model itself reads back. */
  function toolResultFor(requestId: string): { output: string; isError: boolean } | undefined {
    const result = daemonEvents().find((e) => e.kind === "tool_result" && e.data.toolCallId === requestId);
    return result === undefined
      ? undefined
      : { output: String(result.data.output ?? ""), isError: result.data.isError === true };
  }

  test("a tool call in a terminal session raises a prompt in chat, and Allow runs it", async ({ page }) => {
    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await show(page, "Terminal", sessionId);
    await waitForTui(page);

    // Driven from the TUI by keystroke, so nothing about this turn came through CADRE's own send
    // path — the gate has to work for a turn the agent's own operator typed at the terminal.
    await typeInTerminal(page, TOOL_PROMPT);

    // 1. The event that used to be impossible, carrying the CLI's own `tool_use_id`.
    await expect
      .poll(() => pendingRequestId(), { timeout: 300_000, message: "no permission_request reached the daemon" })
      .toMatch(/^toolu_/);
    const requestId = pendingRequestId()!;
    expect(daemonEvents().find((e) => e.kind === "permission_request")?.data.tool).toBe("Bash");

    // 2. The terminal is holding with **no prompt of its own**, so a local human cannot race the
    //    remote decision. (`PermissionRequest` renders its prompt concurrently; `PreToolUse` does
    //    not, which is one of the four measured reasons it is the gate.)
    await expect(screen(page)).not.toContainText("Do you want to");

    // 3. ...and the question is in chat, where a remote colleague can answer it.
    await show(page, "Chat", sessionId);
    const prompt = page.getByRole("alertdialog", { name: "Permission request" });
    await expect(prompt, "the approval prompt never rendered in chat").toBeVisible({ timeout: 90_000 });
    await expect(prompt).toContainText("Permission requested: Bash");

    await page.getByRole("button", { name: "Allow" }).click();

    // 4. Recorded as an act, attributed — which is the half §8.1 said `pty` mode could not have.
    await expect
      .poll(() => daemonEvents().filter((e) => e.kind === "approval_resolved").map((e) => e.data), { timeout: 60_000 })
      .toContainEqual(expect.objectContaining({ requestId, decision: "allow", userId: "live-user" }));
    // The decision remains in the transcript; the composer only shows unresolved approvals.
    await expect(prompt).toBeHidden({ timeout: 60_000 });

    // 5. And the tool actually ran: the marker is in the CLI's own tool result.
    await expect
      .poll(() => toolResultFor(requestId), { timeout: 300_000, message: "the allowed tool never produced a result" })
      .toMatchObject({ isError: false });
    expect(toolResultFor(requestId)!.output).toContain(TOOL_MARKER);
  });

  /**
   * Deny, and the denier's name in the model's own context.
   *
   * The reason string is composed by CADRE (`describe_decider`), never supplied by the client:
   * `permission.decision` carries no free-text field, and this text is handed to the model verbatim,
   * so a client-supplied reason would be an untrusted string on a path into the model's context.
   * What this pins is that CADRE's version of it — including *who* — is what the CLI wrote into the
   * tool result.
   */
  test("Deny refuses the tool call, and the model is told who refused it", async ({ page }) => {
    await bootAgainstRealDaemon(page);
    const summary = await spawnTerminalSession(page);
    const sessionId = String(summary.sessionId);
    await openTheSession(page);
    await show(page, "Terminal", sessionId);
    await waitForTui(page);
    await typeInTerminal(page, TOOL_PROMPT);

    await expect.poll(() => pendingRequestId(), { timeout: 300_000 }).toMatch(/^toolu_/);
    const requestId = pendingRequestId()!;

    await show(page, "Chat", sessionId);
    const prompt = page.getByRole("alertdialog", { name: "Permission request" });
    await expect(prompt).toBeVisible({ timeout: 90_000 });
    await page.getByRole("button", { name: "Deny" }).click();
    await expect(prompt).toBeHidden({ timeout: 60_000 });

    // The tool did not run, and the reason names the person — in the text the model reads back.
    await expect
      .poll(() => toolResultFor(requestId), { timeout: 300_000, message: "the denied tool never produced a result" })
      .toMatchObject({ isError: true });
    const result = toolResultFor(requestId)!;
    expect(result.output).toContain("Live User (live-user) denied this tool call in CADRE");
    expect(result.output, "the command ran despite the denial").not.toContain(`${TOOL_MARKER}\n`);
  });
});
