/**
 * Can a reader **find their way to a terminal** - and when they cannot, are they told why?
 *
 * The bug this spec was written for: a user with the app open asked "where is the terminal / chat
 * switch, I cannot find it". Their daemon's roster held 35 conversations, 34 of them `human-started`
 * mirrors and the one app-managed session `ended`; the single running one was a mirror. The only
 * entry point to PTY mode in the whole client was a "Run in a terminal…" button in the session view
 * bar, and it rendered only when `canEnterPty` held - app-managed, running, not an observer, binding
 * mode known. So **no session they had could render it**, the view bar collapsed to `null`, and
 * nothing on screen named a terminal or said why there was none.
 *
 * The entry point is now the `Chat | Terminal` switch itself - asking for the view is the request,
 * and the rebind rides along - so what this spec looks for is that switch rather than a button. The
 * refusals it checks are unchanged, because the daemon still enforces every one of them.
 *
 * Every existing gate for the button, the dialog and the switch seeds `mode` straight into the store
 * (`scenarios/registry.tsx`, `SessionPanel.test.tsx`), which is why a roster that never satisfies the
 * gate stayed invisible. So this drives a **real `SessionManager`** - the daemon's own spawn,
 * `applyBinding` and mirror-registration paths - behind the **shipping entry** (`src/main.tsx`, from
 * the built bundle), and checks both shapes a user actually has:
 *
 * - an app-managed session the daemon really started: the button is there;
 * - a mirror: the button is correctly absent, and the pane says so *where the button would be* and
 *   offers the take-over that is the documented escape (§3.3) - which really does produce a session
 *   that can enter a terminal.
 *
 * Only the agent process is faked (a queue that stays open rather than a `claude` child). Everything
 * between it and the pixels - binding split, summary flattening, roster broadcast, the socket, the
 * store, the workbench - is the shipping code.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { AdapterRegistry, SessionManager } from "cadred";
import { AsyncEventQueue } from "@cadre/adapter";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { TransportServer } from "@cadre/transport";
import { startDistServer, type DistServer } from "./_dist-server.js";

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

/**
 * One directory for both conversations, and distinct names given afterwards.
 *
 * The CHATS pane lists **one project at a time**, and a session with no `projectId` is grouped by its
 * `cwd` - so two sessions in different directories are two project entries, only one of which is
 * active, and the other is simply not on screen. Sharing a cwd puts both rows in one group; `name`
 * would then be `basename(cwd)` for both, so each is renamed through the daemon's own
 * `session.rename` to keep the rows distinguishable.
 */
const CWD = "C:/work/cadre";
const SPAWNED = "spawned-under-cadre";
const MIRRORED = "mirror-of-a-terminal";
/** What the session that *replaces* the mirror is renamed to, once takeover has produced it. */
const TAKEN_OVER = "taken-over-from-the-mirror";

const SPAWNED_LINE = "Started under CADRE.";
const MIRRORED_LINE = "Started in a terminal, outside CADRE.";

/**
 * An agent whose event stream **stays open**, unlike `FakeAdapter`'s.
 *
 * `FakeAdapter` closes its queue as soon as the scripted events are in, and `Session` treats the end
 * of the stream as the end of the session - so a session spawned through it is `ended` almost at
 * once, and every affordance gated on `status === "running"` (which is all of them here) would be
 * absent for the right reason and hide the wrong one.
 */
const queues: AsyncEventQueue<NormalizedEvent>[] = [];

function openAgent(line: string): AgentSession {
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
  };
}

function liveClaudeAdapter(): AgentAdapter {
  return {
    id: "claude",
    vendor: "claude",
    capabilities: { interactiveApprovals: true },
    async start() {
      return openAgent(SPAWNED_LINE);
    },
  };
}

let manager: SessionManager | undefined;
let daemon: TransportServer | undefined;

const SEED_CTX = { connectionId: "seed", reply: () => {} };

/** Name a session through the daemon, so the roster row is identifiable. */
function rename(sessionId: string, name: string): void {
  manager!.handle({ type: "session.rename", sessionId, name }, SEED_CTX);
}

/**
 * A real daemon holding the two shapes the user's roster is made of, and the app booted against it.
 *
 * The spawn goes through `session.spawn` rather than a hand-built summary, because the field the bug
 * turns on (`mode`) is set by `applyBinding` on that path and by nothing else.
 */
/**
 * A liveness probe the test controls.
 *
 * Occupancy has to be **established**, not assumed: a daemon that can see nothing running a
 * discovered conversation derives `dead`, which is writable and awakenable. That is the model, so a
 * test about a *refusal* has to supply the process that causes it.
 */
function fixedProbe(occupant: { kind: "process"; pid: number; cwd?: string } | null) {
  return {
    occupantOf: () => occupant,
    refresh: async () => false,
    stop: async () => null,
  };
}

async function bootAgainstRealDaemon(
  page: Page,
  occupant: { kind: "process"; pid: number; cwd?: string } | null = null,
): Promise<void> {
  const registry = new AdapterRegistry();
  registry.register(liveClaudeAdapter());
  manager = new SessionManager({ registry, liveness: fixedProbe(occupant) });

  manager.handle({ type: "session.spawn", machineId: "local", vendor: "claude", cwd: CWD, args: {} }, SEED_CTX);
  manager.registerDeferredMirror({
    sessionId: "mirror-1",
    machineId: "local",
    vendor: "claude",
    cwd: CWD,
    factory: async () => openAgent(MIRRORED_LINE),
  });
  // The spawn is asynchronous inside the manager; the roster must hold both before the app asks.
  await expect
    .poll(() => manager!.listSessionSummaries().length, { timeout: 10_000 })
    .toBe(2);
  rename("mirror-1", MIRRORED);
  rename(manager.listSessionSummaries().find((s) => s.state === "alive")!.sessionId, SPAWNED);

  daemon = new TransportServer(manager);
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
}

test.afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
  await manager?.stopAll();
  manager = undefined;
  for (const queue of queues.splice(0)) queue.close();
});

/** Open a conversation from the CHATS pane the way a user does, and wait for its pane. */
async function openSession(page: Page, name: string, status = "running"): Promise<void> {
  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });
  await chats.getByRole("button", { name: `open session ${name}, ${status},`, exact: false }).first().click();
}

test("a session the daemon really started offers the way into a terminal", async ({ page }) => {
  await bootAgainstRealDaemon(page);
  await openSession(page, SPAWNED);

  await expect(page.getByText(SPAWNED_LINE)).toBeVisible({ timeout: 20_000 });
  // The affordance itself, on a summary whose `mode` came from the daemon's own `applyBinding`.
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeVisible();
});

/**
 * **Occupied**: a process CADRE does not manage is running the conversation.
 *
 * There is no terminal here and there cannot be - the process is not CADRE's to rebind - so the
 * pane says so *where the button would be*, names the process, and offers the take-over that stops
 * it. Read-only is a consequence of that occupancy, not a category the session was born into.
 */
test("an occupied session names the process, and taking it over runs it here in place", async ({ page }) => {
  await bootAgainstRealDaemon(page, { kind: "process", pid: 4821, cwd: CWD });
  await openSession(page, MIRRORED);

  await expect(page.getByText(MIRRORED_LINE)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toHaveCount(0);

  const note = page.getByRole("note", { name: "terminal unavailable" });
  await expect(note, "an occupied session offers no terminal and says nothing about it").toBeVisible();
  // The pid, not a category: CADRE knows which process it is about to end, so it says which.
  await expect(note).toContainText(/pid 4821/);
  await expect(note).toContainText(/take over/i);

  /**
   * ...and the sentence is *readable*, not merely in the DOM. `toContainText` reads `textContent`,
   * which an ellipsis does not remove - and this note is one row in a bar, so `truncate` is the
   * obvious styling and the caveat that qualifies the take-over is at the end of the sentence,
   * first to go. An assertion that passes on clipped text would police the wording while losing the
   * warning.
   */
  const sentence = note.locator("span").first();
  await expect(sentence).toBeVisible();
  await expect(sentence).toContainText(/stop/i);
  // Narrow first, or the check cannot fail: at the default 1280 the sentence fits, so a `truncate`
  // put back on it would clip nothing here and the guard would pass on the very styling it exists
  // to catch. A pane this size is also the case that matters - split editors are the point.
  await page.setViewportSize({ width: 820, height: 800 });
  const clipped = await sentence.evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(clipped, "the explanation is cut off - the take-over caveat is what gets lost").toBe(false);
  await page.setViewportSize({ width: 1280, height: 800 });

  /**
   * The escape is reachable from the same place - and it is an **in-place** escape.
   *
   * The old take-over minted a new session id and forked the transcript, so the roster grew a
   * second row and one conversation's history landed in two files. It stays at two sessions here:
   * the spawned one, and this conversation now awake under the same id.
   */
  await note.getByRole("button", { name: /take over/i }).click();
  await expect
    .poll(
      () => manager!.listSessionSummaries().filter((s) => s.state === "alive" && s.status === "running").length,
      { timeout: 20_000 },
    )
    .toBe(2);
  expect(manager!.listSessionSummaries()).toHaveLength(2);
  expect(manager!.listSessionSummaries().map((s) => s.sessionId)).toContain("mirror-1");

  // And the loop closes in the UI: the awakened conversation offers the terminal it could not.
  const awakened = manager!.listSessionSummaries().find((s) => s.sessionId === "mirror-1")!;
  expect(awakened.mode, "an awakened conversation must be rebindable").toBe("sdk");
  rename(awakened.sessionId, TAKEN_OVER);
  await openSession(page, TAKEN_OVER);
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeVisible({ timeout: 20_000 });
});

/**
 * **Dead**: nothing is running the conversation, and that is the state the old model could not
 * represent at all - `human-started` made it read-only forever, so writing to it needed a ritual.
 *
 * There is no take-over to press, because there is nothing to take it from - and there is no
 * warning either, because there is nothing to warn about. The pane used to say "Nothing is running
 * this conversation. Opening a terminal resumes it here, in place", which was a promise with no
 * control behind it: `canEnterPty` required `alive`, so a dead session had no terminal entry at all.
 * The sentence is gone and the control is there, which is the direction that closes the gap.
 */
test("a dead session offers the terminal itself, with nothing to take over and nothing to warn about", async ({ page }) => {
  await bootAgainstRealDaemon(page, null);
  await openSession(page, MIRRORED);

  await expect(page.getByText(MIRRORED_LINE)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("note", { name: "terminal unavailable" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeVisible();
  // And it is not read-only: the composer takes input, which is what awakens it.
  await expect(page.getByPlaceholder("Type a message...")).toBeVisible();
});
