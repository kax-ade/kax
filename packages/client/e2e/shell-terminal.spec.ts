/**
 * **A real shell, from the shipping entry, through a real daemon.**
 *
 * Driven from `src/main.tsx` in the built bundle rather than from the scenario harness, because
 * three features this month were green in the harness and unreachable in the app — and this one is
 * *about* reachability: the whole reason it exists is that a user with the app open could not find a
 * terminal. A scenario that seeds `shells` into the store proves nothing about whether pressing a
 * button in the shipped window reaches a shell.
 *
 * **Nothing here is faked at all now.** The daemon is `cadre up` in its own process with a state
 * directory and a home of its own; the shell is a real `cmd.exe`/`sh` under a real PTY; the bytes
 * travel over a real WebSocket and are rendered by real xterm.js. The one thing this file used to
 * supply — the role resolver, standing in for the machine's share table — is gone with the
 * in-process daemon, and one test went with it; see the note where it used to be.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { control, startDaemon, type DaemonControl, type RunningDaemon } from "../src/test-support/rust-daemon.js";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;

/**
 * **The question a missing tab has to answer: did the shell never spawn, or did the spawn's news
 * never reach the panel?**
 *
 * Issue #66 recorded `[data-terminal-tab]` resolving to 0 elements, once in fifteen local runs, and
 * every reproduction attempt since has failed - 80 targeted executions produced nothing. The two
 * explanations have completely different fixes and the failure as reported cannot tell them apart,
 * so the spec records the evidence that can and attaches it to any failing test.
 *
 * It used to journal every `shell.*` frame in either direction, which was cheap when the daemon was
 * an object in this process. Across a socket the equivalent evidence is asked for rather than
 * observed, and it discriminates the same three cases:
 *
 * - the daemon holds **no** terminal and the page shows no refusal → the open never arrived, so the
 *   client never sent it (a dropped send, a socket that was not up);
 * - the daemon holds no terminal and the page **does** show a refusal → the daemon refused it, and
 *   the message on screen says why;
 * - the daemon holds a terminal and there is no tab → the shell exists and the panel did not hear
 *   about it, which is a client-side delivery or render problem and nothing to do with ConPTY.
 *
 * The mechanism found for #66 was the second of those (an open that overtook `client.hello` arrived
 * with no identity and was refused `no-identity`, permanently).
 */
async function daemonTerminals(): Promise<string> {
  if (ctl === undefined) return "(no control connection)";
  const before = ctl.events().length;
  ctl.send({ type: "shell.list" });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const answer = ctl.events().slice(before).find((e) => e.type === "shell.list.result");
    if (answer !== undefined) return `${(answer.terminals as unknown[] | undefined)?.length ?? 0}`;
    await new Promise((r) => setTimeout(r, 50));
  }
  return "(shell.list went unanswered)";
}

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
  // Before the teardown: shutting the daemon down retires every terminal, so a count taken after it
  // is always zero and says nothing about what the daemon held when the assertion failed.
  if (testInfo.status !== testInfo.expectedStatus) {
    const report = [
      `daemon: ${await daemonTerminals()} live terminal(s) at failure`,
      ...(await panelState(page)),
      "daemon output:",
      ...(daemon?.output() ?? "(the daemon never started)").split("\n").map((line) => `  ${line}`),
    ].join("\n");
    await testInfo.attach("shell-terminal-diagnosis", { body: `${report}\n`, contentType: "text/plain" });
    process.stderr.write(`[cadre] ${testInfo.title}:\n${report}\n`);
  }
  ctl?.close();
  ctl = undefined;
  // Every shell this spec opened dies here, whatever the assertions did. §5's contract, and the
  // reason the teardown is a `daemon.shutdown` rather than a kill: a terminated daemon leaves its
  // ConPTY children running.
  await daemon?.stop();
  daemon = undefined;
});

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
  /**
   * The `userId` the stored settings carry, and therefore the one `client.hello` announces.
   *
   * Only the *data* in `localStorage` changes - no app code, no transport shim, no daemon flag. An
   * empty string is a value `loadSettings` accepts without comment (it spreads the persisted fields
   * over the defaults, and nothing validates this one), so it is reachable from a settings file, and
   * it is the one identity the daemon's shell authorizer treats as no identity at all: see
   * `cadre_shell::authorize_shell`, whose comment is "an empty string is the same absence wearing a
   * value's clothes".
   */
  userId?: string;
}

/** How long the socket is held short of `open`. Long enough that first paint cannot lose the race. */
const HANDSHAKE_HOLD_MS = 250;

async function boot(page: Page, options: BootOptions = {}): Promise<void> {
  // The daemon is a process now, and its first start pays for a `cargo build` no-op as well. See
  // the same note in `terminal-entry.spec.ts`.
  test.setTimeout(180_000);
  daemon = await startDaemon();
  ctl = await control(daemon.url, "diagnostics", "Diagnostics");
  const settings = {
    daemonUrl: daemon.url,
    userId: options.userId ?? "boot-user",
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
  return (await page.locator(".xterm-rows").first().innerText()).replace(/ /g, " ");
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
  await boot(page, { pressNewTerminalDuringHandshake: true });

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

/**
 * **A refusal the daemon really made, on screen, in the daemon's own words.**
 *
 * The join that #202's migration lost, restored with the one refusal a loopback caller can still
 * provoke - and it is not the role one. See the note under this test for why no suite can provoke
 * that, relay or no relay.
 *
 * Every step is real: the daemon is `cadre up`, the decision is `cadre_shell::authorize_shell`, the
 * words are `ShellDenialReason::NoIdentity`'s, and the only thing this test arranges is a stored
 * `userId` of `""` - which the daemon accepts as an identity and its authorizer then reads as
 * *nobody*. What that exercises is the whole chain no other test covers: the daemon's `shell.error`
 * crossing the socket, `controller.ts` mapping it onto `setShellError` (a line with no unit test at
 * all - nothing in `src/**` sends a `shell.error` through the controller), and `ShellPanelStrip`
 * rendering it where a person is looking. `ShellPanel.test.tsx` starts one step past that: it calls
 * `setShellError` itself, so it cannot see a refusal that never reached the store.
 *
 * **It is also the fence that makes its neighbour mean something.** "A terminal asked for before the
 * socket opens is not lost" asserts `terminal refused` has count *zero*; if the notice never
 * rendered at all, that assertion would be green forever, and the refusal it guards against is this
 * very `no-identity` one - the mechanism of issue #66. The pair has to pass together: a client that
 * stopped saying hello in time fails the other one, and a panel that stopped reporting refusals
 * fails this one. Neither is satisfiable by getting the other wrong.
 */
test("a refusal from the daemon is reported on screen, in the daemon's own words", async ({ page }) => {
  await boot(page, { userId: "" });
  await page.getByLabel("terminals").click();
  await page.getByLabel("new terminal").click();

  // The authorizer's fixed text for `no-identity`, quoted from `cadre-shell/src/authorizer.rs`. The
  // exact words are the assertion because a refusal a person cannot act on is the failure this
  // channel exists to prevent - "something went wrong" would pass a substring check and tell nobody
  // what to do.
  await expect(page.getByLabel("terminal refused")).toHaveText(
    "a terminal needs an identified caller; send client.hello first",
    { timeout: 20_000 },
  );
  // …and the refusal was real: no terminal opened behind it.
  await expect(page.locator("[data-terminal-tab]")).toHaveCount(0);
  expect(await daemonTerminals()).toBe("0");
});

/**
 * **Deleted with the in-process daemon, and *not* recoverable with a relay: "a caller whose role is
 * not owner is refused, and told why on screen".**
 *
 * It worked by handing the `ShellManager` a `roleFor` that answered `collaborator`. There is no such
 * seam across a socket, and issue #212's proposal - a relay-authenticated client holding a share
 * role below `owner` - does not produce that refusal either. Measured rather than argued, in
 * `crates/cadred/src/shell.rs`
 * (`a_relay_caller_is_refused_for_locality_and_a_local_one_is_owner_whatever_the_share_says`):
 *
 * - `authorize_shell` checks **locality before role**, and every relay caller's server-measured
 *   `local` is false, so a relay principal hears `terminals are local-only in this release` - a
 *   different refusal with a different message from the one the deleted test asserted;
 * - `local_owner_role_resolver` consults the share table only for a `relay:` connection id, which
 *   only the relay path mints, so a loopback caller is `owner` whatever the table says.
 *
 * The role branch therefore needs a caller that is *both* server-verified local *and*
 * relay-namespaced, and no transport produces one. (`shell.*` is not routed over a relay binding at
 * all - see `crates/cadred/src/host.rs` - which is the second, independent reason.) So the refusal
 * is unreachable end to end by construction, not for want of infrastructure, and it stays where the
 * resolver can be injected: `crates/cadre-shell/src/manager_tests.rs`,
 * `…role does not permit a terminal on this machine`.
 *
 * What #212 actually named as uncovered - a daemon refusal *reaching* this panel - is covered by the
 * test above. The sliver left is that one refusal *reason* is never seen crossing the wire, and it
 * is the same wire, the same `shell.error` and the same renderer for all five of them: the reason is
 * a `&'static str` chosen inside the authorizer, which `manager_tests.rs` pins per reason.
 */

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
