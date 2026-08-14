/**
 * Can a user **create a session that is already switchable** - and does the daemon really give one back?
 *
 * ## The bug this spec exists for
 *
 * A `pty` session already satisfies "switch between terminal and chat with one agent running":
 * `SessionPanel` builds `viewKinds = ["chat"]` and pushes `"terminal"` when `mode === "pty"`, so both
 * views exist and moving between them is free. `SpawnArgs.mode` and `cols`/`rows` have been in the
 * protocol the whole time and `SessionManager.spawn` resolves the adapter by mode. **No spawn UI ever
 * set it**, so every session in the app was born `sdk`, where no terminal exists, and the only route to
 * one was a T1 rebind that restarts the agent.
 *
 * ## Why it is asserted here and not in a component test
 *
 * Because that is exactly how the *previous* increment of this feature reached a user completely
 * unreachable. Every terminal gate but this file and `terminal-entry.spec.ts` boots
 * `scenarios/main.tsx` over a **seeded** store - they write `mode: "pty"` into the store by hand and
 * then check that a terminal appears, which cannot fail when the daemon is never asked. And the surface
 * under test here is the one a user actually reaches: `ProjectSwitcher` -> `SpawnButton` -> `SpawnFlow`,
 * which is now the *only* spawn surface in the client. There was a second one, `SessionSpawnControls`,
 * mounted in scenarios and unit tests and in no shipping surface at all - so it had to be given this
 * same choice defensively, and a choice offered only there would have repeated the original defect
 * exactly. It has been deleted rather than left as that trap.
 *
 * So this drives the **shipping entry** (`src/main.tsx`, from the built bundle) against a **real
 * `SessionManager`**: the daemon's own `session.spawn`, `reservedCliFlag`, `resolveForMode`,
 * `startManaged` and `applyBinding` all run, and the assertion is on the summary the daemon *broadcast*
 * rather than on anything this client decided. Only two things are faked, and neither is under test:
 * the agent process (a queue that stays open instead of a real `claude` under a real PTY) and the
 * project lookup (`resolveTarget`, one line, so no git repo has to exist on disk).
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { AdapterRegistry, SessionManager } from "cadred";
import { AsyncEventQueue } from "@cadre/adapter";
import type { AgentAdapter, AgentSession, NormalizedEvent, PtyChannel } from "@cadre/adapter";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type { ClientCommandMsg, DaemonInfoResultMsg, MachineCapability, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

const CWD = "C:/work/cadre";

/**
 * A project with **no isolation**, so `SpawnFlow` offers no "Run in" level and `buildTarget()` returns
 * `{ kind: "project" }`. The interface choice is what is under test; a worktree step in front of it
 * would only add a way for the test to fail for an unrelated reason.
 */
const PROJECT: ProjectInfo = {
  projectId: "project-spawn-mode",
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

const SDK_LINE = "Started in chat mode.";
const PTY_LINE = "Started under a terminal.";
const CODEX_LINE = "Started as codex in chat mode.";
/** Bytes only a rendered snapshot can put on screen, so "the terminal view opened" is provable. */
const TERMINAL_BYTES = "claude> ready";

const queues: AsyncEventQueue<NormalizedEvent>[] = [];

function openAgent(line: string, pty?: PtyChannel): AgentSession {
  const queue = new AsyncEventQueue<NormalizedEvent>();
  queues.push(queue);
  queue.push({ kind: "assistant_text", data: { text: line } });
  return {
    events: queue,
    async send() {},
    async respondPermission() {},
    async stop() {
      queue.close();
    },
    ...(pty ? { pty } : {}),
  };
}

/**
 * A PTY channel that reports its current size and emits one line.
 *
 * `cols`/`rows` are **getters over mutable state**, because the terminal follows the pane now: the
 * view measures itself, sends `pty.resize`, and the daemon re-broadcasts a snapshot built from these
 * two fields. A channel that reported the size it was spawned at would make every viewer letterbox
 * against a geometry the child no longer has - which is exactly the defect the real `node-pty`
 * channel avoids the same way.
 */
function fakePtyChannel(cols: number, rows: number): PtyChannel {
  const listeners = new Set<(chunk: Uint8Array) => void>();
  let size = { cols, rows };
  setTimeout(() => {
    for (const l of listeners) l(new TextEncoder().encode(`${TERMINAL_BYTES}\r\n`));
  }, 50);
  return {
    get cols() { return size.cols; },
    get rows() { return size.rows; },
    pid: 4242,
    onData(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    write() {},
    resize(nextCols, nextRows) { size = { cols: nextCols, rows: nextRows }; },
  };
}

/** The `sdk` adapter: no `mode` in its capabilities, which is what makes it the `sdk` one. */
function sdkAdapter(): AgentAdapter {
  return {
    id: "claude",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      return openAgent(SDK_LINE);
    },
  };
}

/**
 * A `codex` adapter, and `sdk`-only on purpose - §5.3 closes PTY mode for Codex with measured evidence
 * (its interactive TUI cannot be pinned to a session id before its first byte), so there is no codex PTY
 * adapter anywhere in the codebase. Registered here so the codex test can prove the *fallback* works
 * rather than only that a refusal happens.
 */
function codexAdapter(): AgentAdapter {
  return {
    // `codex-app-server`, not `codex`: `AdapterRegistry.resolve` falls back to
    // `DEFAULT_ADAPTER_BY_VENDOR`, which names that id for this vendor. Registered under any other id
    // the daemon refuses the spawn outright - which is how this test first failed, and a useful reminder
    // that the by-vendor default is a real part of the path a chat spawn takes.
    id: "codex-app-server",
    vendor: "codex",
    capabilities: { interactiveApprovals: true },
    async start() {
      return openAgent(CODEX_LINE);
    },
  };
}

/**
 * The `pty` adapter, faked at exactly the seam `ClaudePtyAdapter` occupies.
 *
 * `mode: "pty"` in `capabilities` is the whole registration - it is what `registry.resolveForMode`
 * matches on, and therefore what a spawn carrying `mode: "pty"` has to find. `interactiveApprovals:
 * false` is the honest declaration the real one makes for the reason §8.1 gives: the TUI owns its own
 * prompt, and no `permission_request` is ever produced in this mode.
 *
 * Faked rather than real because `node-pty` and a real `claude` binary are not what this spec is about,
 * and both are covered where they belong. What is real here is everything between the click and the
 * broadcast summary.
 */
function ptyAdapter(started: { cols?: number; rows?: number }): AgentAdapter {
  return {
    id: "claude-pty",
    vendor: "claude",
    capabilities: { interactiveApprovals: false, mode: "pty" as const },
    async start(opts) {
      // Recorded so the test can prove the size reached the *adapter*, not merely the wire.
      started.cols = opts.cols;
      started.rows = opts.rows;
      return openAgent(PTY_LINE, fakePtyChannel(opts.cols ?? 80, opts.rows ?? 24));
    },
  };
}

let manager: SessionManager | undefined;
let daemon: TransportServer | undefined;
/** What this daemon answers `daemon.info` with, or `undefined` for a daemon that answers nothing. */
let advertised: DaemonInfoResultMsg | undefined;
let started: { cols?: number; rows?: number } = {};
/**
 * Every command the daemon received, so the **request** can be asserted and not just its effect.
 *
 * Added after a review pointed out that `expect(started.cols).toBeUndefined()` proved nothing about a chat
 * spawn: `started` is written only by `ptyAdapter.start`, and a chat spawn never reaches that adapter - so
 * a request wrongly carrying `cols`/`rows` would have left it undefined and passed. The wire args are the
 * only place that claim is observable.
 */
let seen: ClientCommandMsg[] = [];

/** The `args` of the one `session.spawn` this page sent. */
function spawnArgs(): Record<string, unknown> {
  const spawns = seen.filter((command) => command.type === "session.spawn");
  expect(spawns, "exactly one spawn should have been sent").toHaveLength(1);
  return (spawns[0] as Extract<ClientCommandMsg, { type: "session.spawn" }>).args as Record<string, unknown>;
}

/**
 * The real manager for everything about sessions, and a literal answer for `project.list`.
 *
 * Standing up a real `ProjectManager` would need a `VcsRegistry`, a store and a git repo on disk, none
 * of which touches `mode`. `resolveTarget` is a documented injection point on `SessionManager` for
 * exactly this, so the project lookup is the one line that is stubbed and the spawn path is untouched.
 */
function compositeHost(manager: SessionManager, seen: ClientCommandMsg[]): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      seen.push(command);
      /**
       * The mode advertisement, answered the way the real composition root answers it
       * (`cli/src/daemon.ts` builds this in `controlHost`, above the session core).
       *
       * `advertised` is left `undefined` by default, so every test that does not opt in exercises the
       * **older-daemon** path: no reply, `adapters` absent, and the client falls back to its vendor
       * constant exactly as it did before the field existed. `manager.handle` ignores `daemon.info`
       * outright - its switch has no default - so the silence is real rather than arranged.
       */
      if (command.type === "daemon.info") {
        if (advertised !== undefined) ctx.reply(advertised);
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      if (command.type === "worktree.list") {
        ctx.reply({ type: "worktree.list.result", projectId: PROJECT.projectId, worktrees: [] });
        return;
      }
      manager.handle(command, ctx);
    },
    onEvent(handler) {
      return manager.onEvent(handler);
    },
  };
}

/**
 * `daemon.info.result`, with the two fields that decide *which* refusal the client draws.
 *
 * `capabilities` defaults to both vendors - a machine that can launch everything it has an adapter
 * for - because that is what makes a missing `claude/pty` pair a `node-pty` fault. The tests that
 * are about a **missing CLI** override it, since the daemon drops the vendor from `capabilities` and
 * its `(vendor, mode)` pairs in the same probe pass: the same advertisement, a different cause.
 */
function daemonInfoAdvertising(
  adapters: MachineCapability[],
  extra: Partial<Pick<DaemonInfoResultMsg, "capabilities" | "unavailable">> = {},
): DaemonInfoResultMsg {
  return {
    type: "daemon.info.result",
    pid: process.pid,
    port: 0,
    url: "ws://127.0.0.1:0",
    stateDir: "C:/state",
    logFile: "C:/state/daemon.log",
    nonce: "e2e-nonce",
    cadreVersion: "0.0.0",
    protocolVersion: "1.0.0",
    nodeVersion: process.version,
    startedBy: "cli",
    startedAt: "2026-08-06T00:00:00.000Z",
    capabilities: ["claude", "codex"],
    adapters,
    bindings: [],
    ...extra,
  };
}

async function bootAgainstRealDaemon(page: Page, info?: DaemonInfoResultMsg): Promise<void> {
  started = {};
  seen = [];
  advertised = info;
  const registry = new AdapterRegistry();
  registry.register(sdkAdapter());
  registry.register(codexAdapter());
  registry.register(ptyAdapter(started));
  manager = new SessionManager({
    registry,
    resolveTarget: async () => ({ cwd: CWD, projectId: PROJECT.projectId }),
  });

  daemon = new TransportServer(compositeHost(manager, seen), { port: 0 });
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
  await page.goto(`${dist.origin}/index.html`);
  // The workbench has to be up before the spawn button can be clicked.
  await expect(page.getByRole("region", { name: "chats" }), "the CHATS view never rendered").toBeVisible({
    timeout: 30_000,
  });
}

test.afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await manager?.stopAll();
  manager = undefined;
  for (const queue of queues.splice(0)) queue.close();
});

/** Open the spawn dialog the way a user does: the `+` beside the project switcher. */
async function openSpawnDialog(page: Page): Promise<void> {
  await page.getByRole("button", { name: "new session in cadre" }).click();
  await expect(page.getByText(/Spawn in cadre/)).toBeVisible({ timeout: 15_000 });
}

/** The summary the *daemon* broadcast for the one app-managed session, once it exists. */
async function spawnedSummary(): Promise<SessionSummary> {
  await expect
    .poll(() => manager!.listSessionSummaries().filter((s) => s.state === "alive").length, { timeout: 20_000 })
    .toBe(1);
  return manager!.listSessionSummaries().find((s) => s.state === "alive")!;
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
   * `registry.resolve` branch, byte-identical to every spawn sent before this control existed.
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

  await bootAgainstRealDaemon(page);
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
   * 1. The **daemon** made it a PTY binding. `mode` on the summary is written by `applyBinding` and by
   *    nothing else, and `resolveForMode` is what had to find the pty adapter - so this failing means
   *    the client's `mode` never reached the wire, which is the original bug precisely.
   */
  const summary = await spawnedSummary();
  expect(summary.mode, "the spawn did not produce a pty binding").toBe("pty");

  // 2. ...and carrying **no size**, on the wire and in the adapter's own `start` options. A size here
  //    would be a guess about a pane that did not exist when the dialog was open; the terminal fits
  //    itself once it is on screen (step 6).
  expect(spawnArgs()).toEqual({ mode: "pty" });
  expect(started).toEqual({ cols: undefined, rows: undefined });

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
  // Neither of them cost a restart, because the binding was born this way - `enterPtyMode` is not
  // sent when the session is already a PTY.
  // And the standing note is the corrected, measured one - block-granular, not "a whole turn".
  await expect(page.getByLabel("transcript granularity")).toContainText("only when a whole block finishes");

  // 5. Switching really opens the terminal, and the daemon's bytes render in it.
  await views.getByRole("button", { name: "Terminal" }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-kind='terminal'][data-session-id='${summary.sessionId}']`),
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
 * that can quietly stop matching the daemon. Here the registry really has no `codex` pty adapter, so if
 * the client ever sent `mode: "pty"` for codex the daemon would refuse the spawn and no session would
 * appear at all - which this test would catch as a missing summary.
 */
test("codex is offered no terminal, and still spawns as a chat session", async ({ page }) => {
  await bootAgainstRealDaemon(page);
  await openSpawnDialog(page);

  await page.getByRole("radio", { name: "Terminal + chat" }).click();
  await page.getByRole("combobox", { name: "vendor" }).click();
  await page.getByRole("option", { name: "codex" }).click();

  // Visible, disabled, and explained - not silently missing.
  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toBeDisabled();
  await expect(page.getByRole("note", { name: "terminal unavailable for vendor" }))
    .toContainText("Only Claude can run in a terminal");
  // The selection **follows** rather than being ignored at send time, so the control and the outgoing
  // args cannot disagree in the render the user clicks Spawn in.
  await expect(page.getByRole("radio", { name: "Chat", exact: true })).toHaveAttribute("aria-checked", "true");

  /**
   * And it really spawns - the fallback is a working chat session, not a refusal.
   *
   * This is the assertion that keeps the vendor fallback honest. This daemon answers no `daemon.info`,
   * so `adapters` never arrives and the client is on its client-side constant - the pre-advertisement
   * path, still live for every older daemon. If the client ever sent `mode: "pty"` for codex the
   * daemon's `resolveForMode("codex", "pty")` would find nothing and answer with an error instead of a
   * session - and no summary would appear here at all.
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
 * The per-machine half, which no constant could ever answer.
 *
 * `claude` has a PTY adapter *in the codebase*; whether it loaded **on this machine** is a different
 * question, and before `adapters` the client could not ask it - `node-pty` failing to load left a
 * daemon that looks identical to a healthy one in a `Vendor[]`, so the dialog offered Terminal and the
 * user found out from a refusal *after* committing to the choice.
 *
 * Here the daemon advertises `claude` in `sdk` only - the shape a `node-pty`-less install really
 * produces - and the assertion is that the shipping bundle disables the option up front and names the
 * *machine*, not the vendor. Saying "Only Claude can run in a terminal" over a Claude spawn would be
 * false, which is why the two sentences are distinct.
 */
test("a daemon that advertises no pty adapter disables Terminal, and blames the machine", async ({ page }) => {
  await bootAgainstRealDaemon(page, daemonInfoAdvertising([
    { vendor: "claude", mode: "sdk" },
    { vendor: "codex", mode: "sdk" },
  ]));
  await openSpawnDialog(page);

  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toBeDisabled();
  const note = page.getByRole("note", { name: "terminal unavailable on machine" });
  await expect(note).toContainText("This machine can run Claude, but not in a terminal");
  await expect(note).toContainText("node-pty");
  await expect(page.getByRole("note", { name: "terminal unavailable for vendor" })).toHaveCount(0);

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
  await bootAgainstRealDaemon(page, daemonInfoAdvertising([
    { vendor: "claude", mode: "sdk" },
    { vendor: "claude", mode: "pty" },
    { vendor: "codex", mode: "sdk" },
  ]));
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
  await bootAgainstRealDaemon(page, daemonInfoAdvertising(
    [{ vendor: "codex", mode: "sdk" }],
    { capabilities: ["codex"], unavailable: [{ vendor: "claude", reason: said }] },
  ));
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
  await expect(page.getByRole("note", { name: "terminal unavailable for vendor" })).toHaveCount(0);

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
