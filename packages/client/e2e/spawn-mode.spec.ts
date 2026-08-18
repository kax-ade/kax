/**
 * Can a user **create a session that is already switchable** - and does the daemon really give one back?
 *
 * ## The bug this spec exists for
 *
 * A `pty` session already satisfies "switch between terminal and chat with one agent running":
 * `SessionPanel` builds `viewKinds = ["chat"]` and pushes `"terminal"` when `mode === "pty"`, so both
 * views exist and moving between them is free. `SpawnArgs.mode` and `cols`/`rows` have been in the
 * protocol the whole time and the daemon resolves the adapter by mode. **No spawn UI ever set it**, so
 * every session in the app was born `sdk`, where no terminal exists, and the only route to one was a
 * rebind that restarts the agent.
 *
 * ## Why it is asserted here and not in a component test
 *
 * Because that is exactly how the *previous* increment of this feature reached a user completely
 * unreachable. Every terminal gate but this file and `terminal-entry.spec.ts` boots
 * `scenarios/main.tsx` over a **seeded** store - they write `mode: "pty"` into the store by hand and
 * then check that a terminal appears, which cannot fail when the daemon is never asked. And the surface
 * under test here is the one a user actually reaches: `ProjectSwitcher` -> `SpawnButton` -> `SpawnFlow`,
 * which is now the *only* spawn surface in the client.
 *
 * So this drives the **shipping entry** (`src/main.tsx`, from the built bundle) against a **real
 * `cadred`**: the daemon's own `session.spawn`, its adapter resolution by mode, and the binding it
 * applies all run, and the assertion is on the summary the daemon *broadcast* rather than on anything
 * this client decided.
 *
 * ## The two things that are not the machine this happens to run on
 *
 * - **The agent** is scripted through `CADRE_FAKE_ADAPTER`, which registers under the id of the
 *   driver it replaces — `claude` for a chat spawn, `claude-pty` for a terminal one — so the spawn
 *   path is untouched and no vendor CLI has to be installed. One fake serves one mode, so each test
 *   starts the daemon it needs.
 * - **`daemon.info.result`** is rewritten on the wire for the four tests that are *about* the
 *   advertisement. Which `(vendor, mode)` pairs a daemon offers is a fact about the machine it runs
 *   on — probed from `PATH` and from whether the PTY layer loaded — so a spec about how the client
 *   reacts to that answer cannot get it by choosing a machine, and a daemon flag for it would be a
 *   production switch whose only purpose is to lie. The default here is to **drop** the reply, which
 *   is the older-daemon path the client still has to support: no `adapters` field, and the client
 *   falls back to its vendor constant exactly as it did before the field existed.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DaemonInfoResultMsg, MachineCapability } from "@cadre/protocol";
import {
  control,
  interceptingProxy,
  startDaemon,
  type DaemonControl,
  type FakeAdapterOptions,
  type InterceptingProxy,
  type RunningDaemon,
} from "../src/test-support/rust-daemon.js";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

const SDK_LINE = "Started in chat mode.";
const PTY_LINE = "Started under a terminal.";
const CODEX_LINE = "Started as codex in chat mode.";
/** Bytes only a rendered snapshot can put on screen, so "the terminal view opened" is provable. */
const TERMINAL_BYTES = "claude> ready";

let daemon: RunningDaemon | undefined;
let proxy: InterceptingProxy | undefined;
let ctl: DaemonControl | undefined;
/** The project directory this spec makes, as opposed to the state dir `startDaemon` removes. */
const scratch: string[] = [];

/** The `args` of the one `session.spawn` this page sent, read off the wire. */
function spawnArgs(): Record<string, unknown> {
  const spawns = proxy!.commands().filter((command) => command.type === "session.spawn");
  expect(spawns, "exactly one spawn should have been sent").toHaveLength(1);
  return (spawns[0]!.args ?? {}) as Record<string, unknown>;
}

/** The summary the *daemon* broadcast for the one app-managed session, once it exists. */
async function spawnedSummary(): Promise<Record<string, unknown>> {
  await expect
    .poll(async () => (await ctl!.sessions()).filter((s) => s.state === "alive").length, {
      timeout: 30_000,
      message: "the daemon never reported a live session for this spawn",
    })
    .toBe(1);
  return (await ctl!.sessions()).find((s) => s.state === "alive")!;
}

/**
 * `daemon.info.result`, with the three fields that decide *which* refusal the client draws.
 *
 * `capabilities` defaults to both vendors - a machine that can launch everything it has an adapter
 * for - because that is what makes a missing `claude/pty` pair a PTY-layer fault. The tests that
 * are about a **missing CLI** override it, since the daemon drops the vendor from `capabilities` and
 * its `(vendor, mode)` pairs in the same probe pass: the same advertisement, a different cause.
 *
 * **`unavailable` is stated - as `[]` - rather than left to the daemon, and leaving it out is the
 * defect this default exists to end.** The rewrite is `{ ...message, ...advertised }`, so every
 * field this function does not name survives from the real daemon, and `unavailable` is the most
 * machine-dependent field on the message: it carries the resolver's refusal for every vendor whose
 * CLI is not installed on the runner. `vendorAvailability` reads it *first*, ahead of
 * `capabilities` - so on a machine with no Claude Code the client saw `capabilities: ["claude",
 * "codex"]` and an `unavailable` entry naming `claude`, resolved `cli-missing`, and disabled the
 * Terminal radio a test was about to click. That is CI, where the runner has no vendor CLI at all,
 * and it is exactly the "a fact about the machine it runs on" this rewrite exists to remove: the
 * header above promises a total advertisement, and two fields out of three is not one.
 */
function daemonInfoAdvertising(
  adapters: MachineCapability[],
  extra: Partial<Pick<DaemonInfoResultMsg, "capabilities" | "unavailable">> = {},
): Partial<DaemonInfoResultMsg> {
  return { adapters, capabilities: ["claude", "codex"], unavailable: [], ...extra };
}

interface BootOptions {
  /** Which driver the fake stands in for. Chat unless a test spawns a terminal. */
  fake?: FakeAdapterOptions;
  /**
   * What the daemon is made to advertise. Omitted, `daemon.info.result` is **dropped** — the
   * older-daemon path, where the client has no `adapters` to read and uses its vendor constant.
   */
  advertise?: Partial<DaemonInfoResultMsg>;
  /**
   * Start the daemon on a machine that **cannot resolve `claude`** — the runner CI uses, where no
   * vendor CLI is installed and the daemon reports the vendor in `unavailable`.
   *
   * `CADRE_CLAUDE_PATH` pointed at a path inside this boot's own scratch directory, which was
   * created empty moments earlier: an explicit override is fatal rather than skipped, and a
   * freshly-made unique directory is the only way to be *certain* nothing answers. A fixed name
   * under `tmpdir()` would be a shared path, and one stray executable at it would turn this guard
   * off silently on the machine that has it — which is precisely the "green for the wrong reason"
   * this option exists to prevent. Codex caught that in review.
   */
  claudeUnresolvable?: boolean;
}

async function bootAgainstRealDaemon(page: Page, options: BootOptions = {}): Promise<void> {
  // A daemon process, a project registration and the built bundle all sit in front of the first
  // assertion. See the same note in `terminal-entry.spec.ts`.
  test.setTimeout(180_000);
  // Named `cadre` because the dialog says "Spawn in <project>", and a project registered from a
  // directory takes that directory's name.
  const root = mkdtempSync(join(tmpdir(), "cadre-spawn-"));
  scratch.push(root);
  mkdirSync(join(root, "cadre"), { recursive: true });
  const workspace = join(root, "cadre");

  daemon = await startDaemon({
    fake: options.fake ?? { scripted: [{ kind: "assistant_text", data: { text: SDK_LINE } }], keepOpen: true },
    ...(options.claudeUnresolvable === true ? { env: { CADRE_CLAUDE_PATH: join(root, "no-such-claude") } } : {}),
  });
  // The project the switcher offers, registered the way a user registers one. `vcs.kind` comes back
  // `none` for a plain directory, which is the no-isolation project this spec wants: `SpawnFlow`
  // offers no "Run in" level, so the interface choice under test is the only one on screen.
  ctl = await control(daemon.url, "spawn-mode", "Spawn Mode");
  ctl.send({ type: "project.add", machineId: "local", path: workspace, requestId: "spawn-mode-add" });
  await expect
    .poll(() => ctl!.events().some((e) => e.type === "project.lifecycle"), {
      timeout: 30_000,
      message: "the daemon never registered the project",
    })
    .toBe(true);

  const advertised = options.advertise;
  proxy = await interceptingProxy(daemon.url, (message) => {
    if (message.type !== "daemon.info.result") return message;
    // Dropped rather than answered: a daemon older than the field says nothing, and that silence is
    // the path every shipped client still has to take.
    if (advertised === undefined) return null;
    return { ...message, ...advertised };
  });

  const settings = {
    daemonUrl: proxy.url,
    userId: "boot-user",
    name: "Boot User",
    themeId: "quiet-editorial",
    themeMode: "dark",
    servers: [],
    pinnedWorkspaces: [],
  };
  await page.addInitScript(
    ([key, value]) => window.localStorage.setItem(key as string, value as string),
    ["cadre.settings", JSON.stringify(settings)] as const,
  );
  await page.goto(`${dist.origin}/index.html`);
  // The workbench has to be up before the spawn button can be clicked.
  await expect(page.getByRole("region", { name: "chats" }), "the CHATS view never rendered").toBeVisible({
    timeout: 30_000,
  });
}

test.afterEach(async () => {
  ctl?.close();
  ctl = undefined;
  await proxy?.close();
  proxy = undefined;
  await daemon?.stop();
  daemon = undefined;
  // After the daemon: a session's cwd is open while it runs, and Windows refuses to remove a
  // directory something has open.
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

/** Open the spawn dialog the way a user does: the `+` beside the project switcher. */
async function openSpawnDialog(page: Page): Promise<void> {
  await page.getByRole("button", { name: "new session in cadre" }).click();
  await expect(page.getByText(/Spawn in cadre/)).toBeVisible({ timeout: 15_000 });
}

test("the default spawn is still a chat session, and the daemon says so", async ({ page }) => {
  await bootAgainstRealDaemon(page);
  await openSpawnDialog(page);

  // The choice is present and defaults to Chat - the deliberate default (§3), not an accident.
  await expect(page.getByRole("radio", { name: "Chat", exact: true })).toHaveAttribute("aria-checked", "true");

  /**
   * ...and the dialog offers **no Permissions select**, asserted from the shipping entry because that
   * is where it was visible.
   *
   * It sent `args.permissionMode` as `prompt` / `allow`, which the daemon forwards and the Claude
   * adapter spreads into the SDK's `query` options - i.e. `--permission-mode prompt` on the CLI,
   * which the CLI refuses ("Allowed choices are acceptEdits, auto, bypassPermissions, default,
   * dontAsk, plan") by exiting 1 before a session exists. Only the checkout branches sent it, so an
   * ordinary local spawn like this one never hit it, which is exactly how a control that could not
   * work stayed on screen. The vendor select is checked alongside so this cannot pass by finding an
   * empty dialog.
   */
  await expect(page.getByRole("combobox", { name: "vendor" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "permissions" })).toHaveCount(0);

  await page.getByRole("button", { name: /^Spawn$/ }).click();

  const summary = await spawnedSummary();
  expect(summary.mode, "the default spawn must stay sdk").toBe("sdk");
  /**
   * And the request carried **no mode and no size** - asserted on the wire args, which is the only place
   * this is observable. Not `mode: "sdk"` either: omitting the key keeps the daemon on its by-vendor
   * resolution branch, byte-identical to every spawn sent before this control existed.
   */
  expect(spawnArgs()).toEqual({});
});

/**
 * The whole point: spawn with the new option and confirm the session comes back `mode: "pty"` and its
 * pane offers **both** views.
 */
test("spawning with Terminal + chat produces a pty session whose pane offers both views", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstRealDaemon(page, {
    fake: {
      scripted: [{ kind: "assistant_text", data: { text: PTY_LINE } }],
      keepOpen: true,
      pty: { output: `${TERMINAL_BYTES}\r\n` },
    },
    /*
      **The advertisement is required now, and D9 is why.** `pty` is gated out of `VENDOR_MODES` for
      Preview, so the client's own table offers a terminal to nobody and the Terminal radio is disabled
      without a machine that says otherwise. The fake registers a real pty adapter under `pty:` above,
      so this pair is a true statement about *this* daemon rather than a fiction - and it is exactly
      what a build with the gate lifted advertises.
    */
    advertise: daemonInfoAdvertising([
      { vendor: "claude", mode: "sdk" },
      { vendor: "claude", mode: "pty" },
    ]),
  });
  await openSpawnDialog(page);

  // Choose the terminal. There is no size to choose any more: the terminal fits the pane it opens
  // in, so the spawn carries a mode and nothing else.
  await page.getByRole("radio", { name: "Terminal + chat" }).click();

  /*
    The costs are on screen at the moment of the decision, including the one nobody can discover
    later. This used to assert "No Allow / Deny prompt appears in CADRE" and "never routed or
    escalated to other people", both true while `pty` mode produced no `permission_request` at all.
    Remote approvals made them false, so the pin moved to the cost that replaced them rather than
    being dropped — an agent stopped on an unanswered approval looks exactly like a hung one, which
    is the same class of surprise the old wording existed to prevent.
  */
  const costs = page.getByRole("list", { name: "terminal mode costs" });
  await expect(costs).toContainText("wait for an Allow / Deny here");
  await expect(costs).toContainText("left alone stops rather than carrying on");

  await page.getByRole("button", { name: /Spawn in a terminal/ }).click();

  /**
   * 1. The **daemon** made it a PTY binding. `mode` on the summary is written by the binding the
   *    daemon applied and by nothing else, and resolution by mode is what had to find the pty
   *    adapter - so this failing means the client's `mode` never reached the wire, which is the
   *    original bug precisely.
   */
  const summary = await spawnedSummary();
  expect(summary.mode, "the spawn did not produce a pty binding").toBe("pty");

  // 2. ...and carrying **no size**, on the wire and in the adapter's own `start` options. A size here
  //    would be a guess about a pane that did not exist when the dialog was open; the terminal fits
  //    itself once it is on screen (step 6). The adapter's side is read from the fake's observation
  //    file, which records the geometry it was asked for.
  expect(spawnArgs()).toEqual({ mode: "pty" });
  const started = daemon!.observations().find((o) => o.type === "start");
  expect(started, "the spawn never reached the adapter at all").toBeDefined();
  expect(started).toMatchObject({ type: "start" });
  expect((started as { cols?: number }).cols).toBeUndefined();
  expect((started as { rows?: number }).rows).toBeUndefined();

  // 3. The session opens, and its transcript has the agent's line in it - the structure channel works.
  await page
    .getByRole("region", { name: "chats" })
    .getByRole("button", { name: new RegExp(`^open session `), exact: false })
    .first()
    .click();
  await expect(page.getByText(PTY_LINE)).toBeVisible({ timeout: 20_000 });

  /**
   * 4. **Both views are reachable, with no rebind.** This is the user's actual request: one agent, two
   *    views, switching free. The switch is only rendered with more than one kind in it, so its holding
   *    both entries *is* the assertion - and neither of them cost a restart, because the binding was
   *    born this way.
   */
  const views = page.getByRole("group", { name: "session views" });
  await expect(views.getByRole("button", { name: "Chat" })).toBeVisible();
  await expect(views.getByRole("button", { name: "Terminal" })).toBeVisible();
  // And the standing note is the corrected, measured one - block-granular, not "a whole turn".
  await expect(page.getByLabel("transcript granularity")).toContainText("only when a whole block finishes");

  // 5. Switching really opens the terminal, and the daemon's bytes render in it.
  await views.getByRole("button", { name: "Terminal" }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-kind='terminal'][data-session-id='${summary.sessionId as string}']`),
  ).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator(".xterm-rows")).toContainText(TERMINAL_BYTES, { timeout: 20_000 });

  /**
   * 6. ...and the terminal **fits the pane**, end to end.
   *
   * The whole round trip: the view measures its pane, sends `pty.resize`, the daemon resizes the
   * child and re-broadcasts a snapshot, and the view renders the new grid. A number bigger than the
   * 80 columns the child was born at is the only thing that can produce this, so it cannot pass by
   * coincidence - and it is what the size picker used to be for.
   */
  const frame = page.locator("[data-terminal-scale]");
  await expect.poll(
    async () => Number(await frame.getAttribute("data-terminal-cols")),
    { timeout: 20_000 },
  ).toBeGreaterThan(80);

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * The vendor that has no PTY adapter, checked against the daemon rather than against the client's
 * belief about it.
 *
 * `vendorSupportsTerminal` is a client-side constant (nothing on the wire advertises which *modes* a
 * machine can execute - `MachineInfo.capabilities` is a `Vendor[]`), so it is exactly the kind of claim
 * that can quietly stop matching the daemon. The daemon really has no `codex` pty adapter — §5.3 closes
 * PTY mode for Codex with measured evidence, and the fake refuses to stand in for a driver that does
 * not exist — so if the client ever sent `mode: "pty"` for codex the spawn would be refused and no
 * session would appear at all, which this test catches as a missing summary.
 */
test("codex is offered no terminal, and still spawns as a chat session", async ({ page }) => {
  await bootAgainstRealDaemon(page, {
    fake: { vendor: "codex", scripted: [{ kind: "assistant_text", data: { text: CODEX_LINE } }], keepOpen: true },
    /*
      **This daemon cannot resolve `claude`, deliberately - it is the machine CI runs on.**

      The fake stands in for `codex` here, so the *real* Claude driver is registered and probed, and
      a runner with no Claude Code installed puts a `claude` entry in `unavailable`. That entry used
      to survive the rewrite below and outrank its `capabilities`, which disabled the Terminal radio
      this test clicks and hung it for the full timeout - green on any developer machine with the CLI
      installed, red on every runner without it.

      So the condition is made unconditional rather than left to whatever is on `PATH`: with it, the
      advertisement's `unavailable: []` is the only thing keeping this test green, and dropping that
      field again fails here as loudly as it failed in CI. Nothing in this test launches Claude - the
      spawn is a codex one - so the unresolvable path costs it nothing else.
    */
    claudeUnresolvable: true,
    // Claude's terminal is advertised so the radio starts enabled and the *switch* to codex is what
    // disables it, which is the behaviour under test. Without it D9 disables the radio for both vendors
    // and this test would pass without ever exercising the vendor reconciliation.
    advertise: daemonInfoAdvertising([
      { vendor: "claude", mode: "sdk" },
      { vendor: "claude", mode: "pty" },
      { vendor: "codex", mode: "sdk" },
    ]),
  });
  await openSpawnDialog(page);

  await page.getByRole("radio", { name: "Terminal + chat" }).click();
  await page.getByRole("combobox", { name: "vendor" }).click();
  await page.getByRole("option", { name: "codex" }).click();

  // Visible, disabled, and explained - not silently missing. The sentence is the Preview gate now
  // rather than "Only Claude can run in a terminal": D9 made that false of Claude as well.
  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toBeDisabled();
  await expect(page.getByRole("note", { name: "terminal unavailable, no adapter" }))
    .toContainText("gated off for the CADRE Preview");
  // The selection **follows** rather than being ignored at send time, so the control and the outgoing
  // args cannot disagree in the render the user clicks Spawn in.
  await expect(page.getByRole("radio", { name: "Chat", exact: true })).toHaveAttribute("aria-checked", "true");

  /**
   * And it really spawns - the fallback is a working chat session, not a refusal.
   *
   * This is the assertion that keeps the vendor fallback honest: the client dropped the terminal it
   * had been asked for, and what it sent instead has to be a spawn the daemon accepts.
   *
   * This paragraph used to say `daemon.info.result` was dropped on the wire here and that the client
   * was therefore on its client-side constant. It is not: this test advertises, deliberately, so the
   * radio starts enabled - `bootAgainstRealDaemon` drops the reply only when `advertise` is omitted,
   * which is the *first* test in this file. Test 1 is the pre-advertisement path.
   */
  await page.getByRole("button", { name: /^Spawn$/ }).click();
  const summary = await spawnedSummary();
  expect(summary.vendor).toBe("codex");
  expect(summary.mode, "codex must fall back to a chat session, not be refused").toBe("sdk");
  // The terminal choice was dropped before it reached the wire, rather than sent and refused.
  expect(spawnArgs()).toEqual({});
  await expect(page.getByRole("alert", { name: "spawn failed" })).toHaveCount(0);
});

/**
 * **What a Preview build shows for a healthy machine, and what it must not show.**
 *
 * This test asserted the per-machine half no constant could answer: a daemon advertising `claude` in
 * `sdk` only is the shape a failed `node-pty` load really produces, and the dialog named *the machine*
 * rather than the vendor because "Only Claude can run in a terminal" over a Claude spawn would be
 * false. D9 gated `pty` out of `VENDOR_MODES` for Preview, which makes that arm unreachable - it needs
 * a terminal-capable vendor - and makes the *other* sentence false as well.
 *
 * So the subject moved to the thing that would now go wrong: this machine resolved the CLI, so nothing
 * on screen may blame `node-pty` or send the reader to a different machine. Both are what the reader
 * would act on, and both would waste their time while the gate stands.
 */
test("a healthy machine is told the mode is gated, not that node-pty failed", async ({ page }) => {
  await bootAgainstRealDaemon(page, {
    advertise: daemonInfoAdvertising([
      { vendor: "claude", mode: "sdk" },
      { vendor: "codex", mode: "sdk" },
    ]),
  });
  await openSpawnDialog(page);

  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toBeDisabled();
  const note = page.getByRole("note", { name: "terminal unavailable, no adapter" });
  await expect(note).toContainText("gated off for the CADRE Preview");
  await expect(note).toContainText("no other machine running this build will differ");
  await expect(note).not.toContainText("node-pty");
  await expect(page.getByRole("note", { name: "terminal unavailable on machine" })).toHaveCount(0);

  // ...and the spawn that follows is an ordinary chat session, with no `mode` on the wire at all.
  await page.getByRole("button", { name: /^Spawn$/ }).click();
  const summary = await spawnedSummary();
  expect(summary.mode).toBe("sdk");
  expect(spawnArgs()).toEqual({});
});

/**
 * The same advertisement, the other way: a daemon that *does* declare the pty adapter keeps the option
 * live and the spawn keeps working, so the gate above cannot pass by disabling Terminal everywhere.
 */
test("a daemon that advertises the pty adapter still offers Terminal, and it still spawns one", async ({ page }) => {
  await bootAgainstRealDaemon(page, {
    fake: { scripted: [{ kind: "assistant_text", data: { text: PTY_LINE } }], keepOpen: true, pty: { output: TERMINAL_BYTES } },
    advertise: daemonInfoAdvertising([
      { vendor: "claude", mode: "sdk" },
      { vendor: "claude", mode: "pty" },
      { vendor: "codex", mode: "sdk" },
    ]),
  });
  await openSpawnDialog(page);

  const terminal = page.getByRole("radio", { name: "Terminal + chat" });
  await expect(terminal).toBeEnabled();
  await terminal.click();
  await page.getByRole("button", { name: /Spawn in a terminal/ }).click();

  const summary = await spawnedSummary();
  expect(summary.mode).toBe("pty");
  expect(spawnArgs()).toEqual({ mode: "pty" });
});

/**
 * The **third** reason, and the one the shipping copy used to get wrong.
 *
 * A machine that cannot launch the vendor's CLI advertises exactly what the test above it
 * advertises - no `claude/pty` pair - because availability is probed: the daemon drops a vendor from
 * `capabilities` and drops its `(vendor, mode)` pairs in the same pass. The two are told apart only
 * by `capabilities`, and explained by `unavailable`, which carries the resolver's own sentence.
 *
 * Asserted from the shipping bundle rather than in a component test because that is where the two
 * cases actually meet: the note is drawn from a roster row the *controller* assembled out of
 * `daemon.info.result`, and the field it needs was being parsed off the wire and then dropped on the
 * floor. A component test handed a ready-made prop cannot see that.
 */
test("a daemon that cannot find the CLI names the CLI, and never node-pty", async ({ page }) => {
  const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code "
    + "(https://docs.claude.com/en/docs/claude-code/setup), or set CADRE_CLAUDE_PATH to the full path of the executable.";
  await bootAgainstRealDaemon(page, {
    advertise: daemonInfoAdvertising(
      [{ vendor: "codex", mode: "sdk" }],
      { capabilities: ["codex"], unavailable: [{ vendor: "claude", reason: said }] },
    ),
  });
  await openSpawnDialog(page);

  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toBeDisabled();
  const note = page.getByRole("note", { name: "terminal unavailable, no usable cli" });
  // The consequence, before the reader falls back to Chat and fails there too.
  await expect(note).toContainText("This machine cannot run Claude at all");
  await expect(note).toContainText("not in a terminal, and not in a chat");
  // The daemon's own sentence, carried rather than paraphrased - it names the search and the fixes.
  await expect(note).toContainText(said);
  // ...and the diagnosis that would have sent them to a native module is gone.
  await expect(note).not.toContainText("node-pty");
  await expect(page.getByRole("note", { name: "terminal unavailable on machine" })).toHaveCount(0);
  // ...and the Preview gate is not what is said either, which is a claim D9 made worth asserting: the
  // gate arm used to outrank `cli-missing`, so this reader was shown a paragraph about a product
  // decision while their actual problem was an install the daemon had already diagnosed.
  await expect(page.getByRole("note", { name: "terminal unavailable, no adapter" })).toHaveCount(0);

  /*
    ...and the button underneath it agrees, which it did not until #77.

    This dialog disabled the Terminal radio, printed the sentence above, and then offered a live
    Spawn button that sent exactly the spawn the sentence said would be refused - so the app's answer
    arrived twice, once in words and once, seconds later and wordlessly, from the daemon. Asserted
    through the shipping bundle for the same reason the note is: the gate reads a roster row the
    *controller* assembled out of `daemon.info.result`, and the machine that produced it here is a
    real daemon rather than a fixture.
  */
  const spawn = page.getByRole("button", { name: "Spawn", exact: true });
  await expect(spawn).toBeDisabled();
  const refusal = page.getByRole("note", { name: "spawn unavailable, no usable cli" });
  await expect(refusal).toContainText("cannot run Claude");
  await expect(refusal).toContainText("this spawn would be refused");
  // The consequence here and the cause above it, said **once** - the first render of this printed
  // all five lines of the daemon's sentence twice in a dialog 360px wide, which reads as a bug in
  // the app rather than a fact about the machine.
  await expect(refusal).not.toContainText(said);
  /*
    The association is what makes a disabled button - no hover, no title, out of the tab order -
    explain itself to somebody who cannot see the paragraph beside it. **Both** ids, in order:
    the consequence at the button, then the cause under Interface, so a reader who follows only
    the button hears the fix as well as the refusal.
  */
  await expect(spawn).toHaveAttribute(
    "aria-describedby",
    `${await refusal.getAttribute("id")} ${await note.getAttribute("id")}`,
  );
});
