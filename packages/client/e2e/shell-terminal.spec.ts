/**
 * **A real shell, from the shipping entry, through a real daemon.**
 *
 * Driven from `src/main.tsx` in the built bundle rather than from the scenario harness, because
 * three features this month were green in the harness and unreachable in the app — and this one is
 * *about* reachability: the whole reason it exists is that a user with the app open could not find a
 * terminal. A scenario that seeds `shells` into the store proves nothing about whether pressing a
 * button in the shipped window reaches a shell.
 *
 * Nothing is faked below the panel. The daemon is a real `ShellManager` behind a real
 * `TransportServer`; the shell is a real `cmd.exe`/`sh` under a real PTY; the bytes travel over a
 * real WebSocket and are rendered by real xterm.js. The one thing supplied by the test is the role
 * resolver, which is where the daemon's composition root would put the machine's share table.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { ShellManager } from "cadred";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type { ClientCommandMsg, DaemonEventMsg, Role } from "@cadre/protocol";
import { homedir } from "node:os";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;

/**
 * **The question a missing tab has to answer: did the shell never spawn, or did the spawn's news
 * never reach the panel?**
 *
 * Issue #66 recorded `[data-terminal-tab]` resolving to 0 elements, once in fifteen local runs, and
 * every reproduction attempt since has failed - 80 targeted executions produced nothing. The two
 * explanations have completely different fixes and the failure as reported cannot tell them apart,
 * so the spec records the evidence that can and attaches it to any failing test.
 *
 * The daemon here is real, which is what makes this cheap: every `shell.*` frame in either direction
 * crosses this file. Read together with `ShellManager.count`, the journal is the discriminator -
 *
 * - no `shell.open` inbound → the client never sent it (a dropped send, a socket that was not up);
 * - `shell.open` in, `shell.error` out → the daemon refused it, **and the message says why**;
 * - `shell.open` in, `shell.opened` out, `count: 1`, no tab → the shell exists and the panel did not
 *   hear about it, which is a client-side delivery or render problem and nothing to do with ConPTY.
 *
 * The mechanism found for #66 was the second of those (an open that overtook `client.hello` arrived
 * with no identity and was refused `no-identity`, permanently). This stays regardless: it costs one
 * array per test and it is the only thing that will make a *different* recurrence legible.
 */
interface Frame {
  /** Milliseconds since the daemon for this test started, so the order and the gaps are both visible. */
  at: number;
  direction: "in" | "out";
  type: string;
  /** The part of the frame worth reading: a refusal's text, a terminal id. */
  detail?: string;
}

let frames: Frame[] = [];
let daemonStartedAt = Date.now();

function record(direction: "in" | "out", type: string, detail?: string): void {
  frames.push({ at: Date.now() - daemonStartedAt, direction, type, ...(detail === undefined ? {} : { detail }) });
}

function detailOf(message: ClientCommandMsg | DaemonEventMsg): string | undefined {
  if ("message" in message && typeof message.message === "string") return message.message;
  if ("terminal" in message && message.terminal !== undefined) return message.terminal.terminalId;
  if ("terminals" in message && Array.isArray(message.terminals)) return `${message.terminals.length} terminal(s)`;
  if ("terminalId" in message && typeof message.terminalId === "string") return message.terminalId;
  // `target` is a union across the protocol - only the shell arm carries a terminal id, and this
  // journal only ever sees `shell.*` frames.
  if ("target" in message && message.target !== undefined && "terminalId" in message.target) {
    return message.target.terminalId;
  }
  return undefined;
}

/**
 * The same context, with its replies journaled.
 *
 * `Object.create` rather than a spread: `TransportServer` assigns `ctx.identity` on the *original*
 * object when a `client.hello` arrives, and a copied one would freeze whatever identity happened to
 * be there when this command was dispatched - which is precisely the fact under investigation.
 */
function journaled(ctx: ReplyContext): ReplyContext {
  const spy: ReplyContext = Object.create(ctx) as ReplyContext;
  spy.reply = (event: DaemonEventMsg) => {
    if (event.type.startsWith("shell.")) record("out", event.type, detailOf(event));
    ctx.reply(event);
  };
  return spy;
}

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

let shells: ShellManager | undefined;
let daemon: TransportServer | undefined;

/**
 * What the panel is showing, read from the page rather than inferred.
 *
 * The toggle's own label carries the roster size the *client* believes in, which is the number to
 * compare against the daemon's - they disagree exactly when the news did not arrive. Everything here
 * is best-effort: this runs on a test that has already failed, possibly against a page that is gone,
 * and a throw would replace the report with a fixture error.
 */
async function panelState(page: Page): Promise<string[]> {
  const read = async (what: string, get: () => Promise<string>): Promise<string> => {
    try {
      return `  ${what}: ${await get()}`;
    } catch (error) {
      return `  ${what}: unreadable (${(error as Error).message.split("\n")[0]})`;
    }
  };
  return [
    await read("terminals toggle", async () => (await page.getByLabel("terminals").textContent()) ?? "(absent)"),
    await read("tabs in the DOM", async () => String(await page.locator("[data-terminal-tab]").count())),
    await read("refusal on screen", async () => {
      const notice = page.getByLabel("terminal refused");
      return (await notice.count()) === 0 ? "(none)" : ((await notice.textContent()) ?? "(empty)");
    }),
  ];
}

test.afterEach(async ({ page }, testInfo) => {
  // Before the teardown: `stopAll` retires every terminal, so a count taken after it is always zero
  // and says nothing about what the daemon held when the assertion failed.
  if (testInfo.status !== testInfo.expectedStatus) {
    const report = [
      `daemon: ${shells?.count ?? "(no ShellManager)"} live terminal(s) at failure`,
      ...(await panelState(page)),
      `shell frames (ms since the daemon started), ${frames.length} in total:`,
      ...(frames.length === 0
        ? ["  (none - no shell command ever reached the daemon)"]
        : frames.map((f) => `  ${String(f.at).padStart(6)} ${f.direction === "in" ? "->" : "<-"} ${f.type}${f.detail === undefined ? "" : ` ${f.detail}`}`)),
    ].join("\n");
    await testInfo.attach("shell-terminal-diagnosis", { body: `${report}\n`, contentType: "text/plain" });
    process.stderr.write(`[cadre] ${testInfo.title}:\n${report}\n`);
  }
  // Every shell this spec opened dies here, whatever the assertions did. §5's contract, applied to
  // the test process for the same reason it applies to the daemon.
  await shells?.stopAll();
  await daemon?.stop();
  shells = undefined;
  daemon = undefined;
});

/**
 * A daemon that answers `shell.*` and nothing else.
 *
 * `session.list` is answered with an empty roster because the client asks for one on connect and
 * treats silence as a connection that is not working; everything else is dropped, which is what a
 * daemon does with a command it does not implement.
 */
function shellOnlyHost(manager: ShellManager): SessionHost {
  const handlers = new Set<(event: DaemonEventMsg) => void>();
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [] });
        return;
      }
      if (command.type.startsWith("shell.")) {
        record("in", command.type, detailOf(command));
        manager.handle(command, journaled(ctx));
      }
    },
    onEvent(handler) {
      handlers.add(handler);
      return () => handlers.delete(handler);
    },
    onDisconnect(connectionId) {
      manager.onDisconnect(connectionId);
    },
  };
}

interface BootOptions {
  /**
   * Hold the daemon socket in `CONNECTING` for a beat, and press "New terminal" from inside the
   * page the moment the button exists in the DOM.
   *
   * Both halves are needed, and neither is a convenience. A Playwright click costs a round trip and
   * lands hundreds of milliseconds after first paint, by which time the socket is long open; an
   * in-page click lands ~12 ms after the socket is constructed, which on this machine is ~18 ms
   * before it opens - but 18 ms is luck, and a slower machine would open the socket first and take
   * the ordinary path while the test still went green. Withholding the `open` notification makes the
   * window wide enough that the click cannot miss it, on any machine.
   *
   * The wait is a *faithful* slow handshake rather than a fabricated one: `readyState` reports
   * `CONNECTING` throughout, so `TransportClient` buffers exactly as it does against a real daemon
   * whose upgrade is slow, and nothing else about the app, the transport or the daemon is touched.
   */
  pressNewTerminalDuringHandshake?: boolean;
}

/** How long the socket is held short of `open`. Long enough that first paint cannot lose the race. */
const HANDSHAKE_HOLD_MS = 250;

async function boot(
  page: Page,
  roleFor: () => Role | undefined = () => "owner",
  options: BootOptions = {},
): Promise<void> {
  frames = [];
  daemonStartedAt = Date.now();
  shells = new ShellManager({ roleFor, isElevated: () => false, defaultCwd: () => homedir() });
  daemon = new TransportServer(shellOnlyHost(shells));
  await daemon.start();
  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
    userId: "boot-user",
    name: "Boot User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    relayAccounts: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  if (options.pressNewTerminalDuringHandshake === true) {
    await page.addInitScript((holdMs: number) => {
      /**
       * A WebSocket whose `open` is withheld for `holdMs`, `readyState` included.
       *
       * Installed before the app's bundle evaluates, which is what makes it take: `client.ts` reads
       * `globalThis.WebSocket` once, at module scope. Only the *notification* is delayed - the real
       * socket connects normally underneath, so the daemon sees an ordinary connection.
       */
      const Native = window.WebSocket;
      const CONNECTING = 0;
      class HeldOpen extends Native {
        private released = false;
        private readonly openListeners: ((event: Event) => void)[] = [];
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          super.addEventListener("open", () => {
            setTimeout(() => {
              this.released = true;
              for (const listener of this.openListeners) listener(new Event("open"));
            }, holdMs);
          }, { once: true });
        }
        override get readyState(): number {
          return this.released ? super.readyState : CONNECTING;
        }
        override addEventListener(type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions): void {
          // Only `open` is intercepted; `message`, `error` and `close` pass straight through, so a
          // failing connection still fails the same way and at the same time.
          if (type === "open" && typeof listener === "function") { this.openListeners.push(listener); return; }
          super.addEventListener(type, listener, options);
        }
      }
      (window as unknown as { WebSocket: unknown }).WebSocket = HeldOpen;

      const observer = new MutationObserver(() => {
        const toggle = document.querySelector('[aria-label="terminals"]');
        const open = document.querySelector('[aria-label="new terminal"]');
        if (!(toggle instanceof HTMLElement) || !(open instanceof HTMLElement)) return;
        observer.disconnect();
        toggle.click();
        open.click();
      });
      // `document`, not `document.documentElement`: an init script runs before the document is
      // parsed, so `documentElement` is still null here and `observe` would throw - silently, since
      // nothing in the page is waiting on this script.
      observer.observe(document, { childList: true, subtree: true });
    }, HANDSHAKE_HOLD_MS);
  }
  await page.goto(`${dist.origin}/index.html`);
  await expect(page.getByLabel("terminals")).toBeVisible({ timeout: 20_000 });
}

/** Everything xterm has rendered in the panel. */
async function screen(page: Page): Promise<string> {
  return (await page.locator(".xterm-rows").first().innerText()).replace(/ /g, " ");
}

test("a user can find a terminal, run a command in it, and read the answer", async ({ page }) => {
  await boot(page);
  await page.getByLabel("terminals").click();
  await page.getByLabel("new terminal").click();

  // A real shell, started by the real daemon: the tab appears only once `shell.opened` comes back.
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(1, { timeout: 20_000 });
  await expect(page.getByLabel("shell terminal")).toBeVisible();
  const terminal = page.locator(".xterm-helper-textarea").first();
  await terminal.click();

  // A marker the terminal's own echo cannot contain: the joined form exists only if a program
  // computed it. `echo hello` would appear on screen whether or not anything ran.
  await terminal.pressSequentially(`node -e "console.log('CADRE' + 'PANEL' + 'OK')"`);
  await terminal.press("Enter");
  await expect.poll(() => screen(page), { timeout: 60_000 }).toContain("CADREPANELOK");
});

/**
 * **A terminal asked for before the socket finished opening.**
 *
 * The mechanism behind issue #66, and a product bug rather than a test one: `AppShell` renders the
 * panel unconditionally, so "New terminal" is live before `bootConnect` has a connection. A command
 * issued then is *buffered* by `TransportClient` and flushed inside the socket's own `open`
 * listener - a microtask ahead of the caller's continuation, which is where `client.hello` used to
 * be sent from. So the open arrived first, on a connection the daemon had no identity for, and
 * `authorizeShell` refused it `no-identity`. Permanently: nothing re-issues an open, and the roster
 * the panel asks for on connect is empty because the shell was never created.
 *
 * Measured before the fix on this machine: 3 runs, 3 failures, the daemon seeing
 * `shell.open, shell.error, client.hello` in that order every time. After: 5 runs, 5 passes, and
 * the daemon sees `shell.open, shell.opened`.
 *
 * The window is *made* rather than raced for - see `pressNewTerminalDuringHandshake`. A test that
 * relied on beating the socket by 18 ms would go green on a slower machine by taking the ordinary
 * path, which is the same as not running.
 */
test("a terminal asked for before the socket opens is not lost", async ({ page }) => {
  await boot(page, () => "owner", { pressNewTerminalDuringHandshake: true });

  await expect(page.locator("[data-terminal-tab]")).toHaveCount(1, { timeout: 20_000 });
  // The refusal an unidentified open produced, said out loud rather than inferred from the count -
  // "no tab" and "a tab that took a moment" look the same to `toHaveCount`, and only one of them is
  // this bug.
  await expect(page.getByLabel("terminal refused")).toHaveCount(0);
});

test("several terminals at once, each with its own screen", async ({ page }) => {
  await boot(page);
  await page.getByLabel("terminals").click();
  await page.getByLabel("new terminal").click();
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(1, { timeout: 20_000 });
  await page.getByLabel("new terminal").click();
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(2, { timeout: 20_000 });

  const tabs = page.locator("[data-terminal-tab]");
  const first = await tabs.nth(0).getAttribute("data-terminal-tab");
  const second = await tabs.nth(1).getAttribute("data-terminal-tab");
  expect(first).not.toBe(second);

  // The newest is selected, which is what somebody who just pressed the button is looking for.
  const terminal = page.locator(".xterm-helper-textarea").first();
  await terminal.click();
  await terminal.pressSequentially(`node -e "console.log('SECOND' + 'ONLY')"`);
  await terminal.press("Enter");
  await expect.poll(() => screen(page), { timeout: 60_000 }).toContain("SECONDONLY");

  // Switching tabs remounts, and the other terminal's screen does not carry the first one's output.
  await tabs.nth(0).click();
  await expect.poll(() => screen(page), { timeout: 20_000 }).not.toContain("SECONDONLY");
});

test("a caller whose role is not owner is refused, and told why on screen", async ({ page }) => {
  // The refusal a client cannot argue with: the role is the daemon's answer, and the panel's only
  // job is to say so - a terminal renders no transcript for it to land in.
  //
  // Worth knowing which operation is refused here: the panel asks `shell.list` on connect, and that
  // is refused too, so the notice is already up before the click. That is the feature rather than a
  // weakness of the test - refusing only `shell.open` and leaving `list` reachable is the bypass
  // §4 names, so a build that authorized only `open` would still fail the `toHaveCount(0)` below.
  await boot(page, () => "collaborator");
  await page.getByLabel("terminals").click();
  await page.getByLabel("new terminal").click();
  await expect(page.getByLabel("terminal refused")).toContainText("role does not permit", { timeout: 20_000 });
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(0);
});

test("a terminal survives a reload, because ownership is by principal and not by connection", async ({ page }) => {
  await boot(page);
  await page.getByLabel("terminals").click();
  await page.getByLabel("new terminal").click();
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(1, { timeout: 20_000 });
  const before = await page.locator("[data-terminal-tab]").first().getAttribute("data-terminal-tab");

  await page.reload();
  await expect(page.getByLabel("terminals")).toBeVisible({ timeout: 20_000 });
  // The panel asks for the roster on connect; the count in the toggle proves the daemon still has it.
  await expect(page.getByLabel("terminals")).toHaveText("Terminal (1)", { timeout: 20_000 });
  await page.getByLabel("terminals").click();
  await expect(page.locator("[data-terminal-tab]").first()).toHaveAttribute("data-terminal-tab", before!);
});
