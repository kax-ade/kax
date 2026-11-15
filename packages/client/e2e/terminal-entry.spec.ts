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
 * gate stayed invisible. So this drives a **real `cadred`** - the Rust daemon, in its own process -
 * behind the **shipping entry** (`src/main.tsx`, from the built bundle), and checks both shapes a
 * user actually has:
 *
 * - an app-managed session the daemon really started: the switch is there;
 * - a mirror: the switch is correctly absent, and the pane says so *where the switch would be* and
 *   offers the take-over that is the documented escape (§3.3) - which really does produce a session
 *   that can enter a terminal.
 *
 * # What the move out of process changed
 *
 * The daemon used to be built here, so the two shapes were *injected*: `registerDeferredMirror` for
 * the mirror and a `fixedProbe` for the occupancy. Neither method exists across a socket, and the
 * substitutes are the real mechanisms rather than doubles of them:
 *
 * - the mirror is a **Claude transcript on disk**, under a home directory belonging to this test,
 *   discovered by the daemon's own `MirrorDiscovery`;
 * - the occupancy is a **`~/.claude/sessions/<pid>.json` entry naming a process that exists**, read
 *   by the daemon's own `ClaudeLiveness`. So "taking it over stops the process" is now literally
 *   checked: the pid the entry named has to stop existing, which the injected probe could not have
 *   shown at all.
 *
 * Only the agent is faked (`CADRE_FAKE_ADAPTER`, a queue that stays open rather than a `claude`
 * child). Everything between it and the pixels - binding split, summary flattening, roster
 * broadcast, the socket, the store, the workbench - is the shipping code.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  control,
  idleProcess,
  interceptingProxy,
  startDaemon,
  writeClaudeTranscript,
  writeLivenessEntry,
  type DaemonControl,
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

/**
 * One directory for both conversations, and distinct names given afterwards.
 *
 * The CHATS pane lists **one project at a time**, and a session with no `projectId` is grouped by its
 * `cwd` - so two sessions in different directories are two project entries, only one of which is
 * active, and the other is simply not on screen. Sharing a cwd puts both rows in one group; `name`
 * would then be `basename(cwd)` for both, so each is renamed through the daemon's own
 * `session.rename` to keep the rows distinguishable.
 *
 * A real directory rather than the literal `C:/work/cadre` this used to name: the daemon starts an
 * agent in it, and a path that does not exist is a spawn failure rather than a fixture.
 */
const MIRROR_ID = "mirror-1";
const SPAWNED = "spawned-under-cadre";
const MIRRORED = "mirror-of-a-terminal";
/** What the session that *replaces* the mirror is renamed to, once takeover has produced it. */
const TAKEN_OVER = "taken-over-from-the-mirror";

const SPAWNED_LINE = "Started under CADRE.";
const MIRRORED_LINE = "Started in a terminal, outside CADRE.";

let daemon: RunningDaemon | undefined;
let ctl: DaemonControl | undefined;
let proxy: InterceptingProxy | undefined;
let occupant: ReturnType<typeof idleProcess> | undefined;
/**
 * The directories this spec makes, as opposed to the one `startDaemon` makes and removes.
 *
 * A mirror is a transcript on disk and a session runs in a real cwd, so both are made here — and
 * nothing else would ever delete them. One suite run is six of them; a month of them is not.
 */
const scratch: string[] = [];

/** Name a session through the daemon, so the roster row is identifiable. */
function rename(sessionId: string, name: string): void {
  ctl!.send({ type: "session.rename", sessionId, name });
}

/** The daemon's roster, as the daemon reports it. */
async function summaries(): Promise<Record<string, unknown>[]> {
  return ctl!.sessions();
}

/**
 * Every error the daemon has **broadcast** on a session stream, newest last.
 *
 * Read the emphasis before trusting the empty case, because this connection cannot see the refusal
 * that matters. A take-over the daemon declines answers through `reply_error`, which replies *to the
 * connection that sent the command* and deliberately does not broadcast — and that connection is the
 * app's, not this one. So "no error at all" here is silence about a question this socket was never
 * asked, not evidence that nothing was refused. It cost a day of #229 being read as "the take-over
 * did nothing" when the take-over had in fact stopped the process and then deadlocked inside
 * `stop()`. The daemon's *own* output is the thing that shows that class of failure, which is why
 * the throw below carries it too.
 */
function daemonErrors(): string[] {
  return ctl!
    .events()
    .filter((e) => e.type === "session.event")
    .map((e) => (e.event as { kind?: string; data?: { message?: string } } | undefined))
    .filter((event) => event?.kind === "error")
    .map((event) => event?.data?.message ?? "(no message)");
}

/**
 * A real daemon holding the two shapes the user's roster is made of, and the app booted against it.
 *
 * The spawn goes through `session.spawn` rather than a hand-built summary, because the field the bug
 * turns on (`mode`) is set by the daemon's own binding path and by nothing else.
 *
 * `occupied` decides whether anything is executing the mirrored conversation. Occupancy has to be
 * **established**, not assumed: a daemon that can see nothing running a discovered conversation
 * derives `dead`, which is writable and awakenable. That is the model, so a test about a *refusal*
 * has to supply the process that causes it.
 */
async function bootAgainstRealDaemon(page: Page, options: { occupied: boolean }): Promise<void> {
  /**
   * Playwright's 30 s default was set when the daemon was an object in this process. It is a
   * process now, and before the first assertion this test pays for a `cargo build` no-op, a daemon
   * start, a filesystem walk that has to *find* the mirror, and the built bundle booting - none of
   * which is what any assertion here is about. At 30 s the budget expires inside the take-over poll
   * and the failure reads as "the take-over never happened" when the take-over had not been
   * reached.
   */
  test.setTimeout(180_000);
  const cwd = mkdtempSync(join(tmpdir(), "cadre-entry-"));
  const home = mkdtempSync(join(tmpdir(), "cadre-entry-home-"));
  scratch.push(cwd, home);
  writeClaudeTranscript(home, { sessionId: MIRROR_ID, cwd, assistantText: MIRRORED_LINE });
  if (options.occupied) {
    occupant = idleProcess();
    writeLivenessEntry(home, { pid: occupant.pid, sessionId: MIRROR_ID, cwd });
  }

  daemon = await startDaemon({
    home,
    mirror: true,
    // An agent whose event stream **stays open**. A closed one is a session that has `ended` almost
    // at once, and every affordance gated on `status === "running"` - which is all of them here -
    // would then be absent for the right reason and hide the wrong one.
    fake: { scripted: [{ kind: "assistant_text", data: { text: SPAWNED_LINE } }], keepOpen: true },
  });
  ctl = await control(daemon.url);
  ctl.send({ type: "session.spawn", machineId: "local", vendor: "claude", cwd, args: {} });

  // Both shapes must be on the roster before the app asks for it: the spawn is asynchronous inside
  // the daemon, and the mirror has to be walked off disk.
  await expect
    .poll(async () => (await ctl!.sessions()).length, {
      timeout: 60_000,
      message: "the daemon never held both a spawned session and a discovered mirror",
    })
    .toBe(2);
  const rows = await summaries();
  rename(MIRROR_ID, MIRRORED);
  rename(rows.find((s) => s.sessionId !== MIRROR_ID)!.sessionId as string, SPAWNED);

  /**
   * **A machine that can run Claude in a terminal, said rather than inherited.**
   *
   * `canEnterPty` consults what the *machine* advertises, so with no `claude` on `PATH` the daemon's
   * probe drops the vendor from `capabilities` and its `claude/pty` pair with it — and the client
   * correctly replaces every affordance this spec is about with "This machine can run Claude, but not
   * in a terminal". That is right behaviour and the wrong fixture: it made these three tests pass on
   * a developer machine with the CLI installed and fail on a CI runner without one, which is a test
   * whose subject is the roster deciding its result from the runner's `PATH`.
   *
   * Which `(vendor, mode)` pairs a machine offers is a fact about that machine, so it is stated here
   * and asserted where it belongs — `spawn-mode.spec.ts` owns the advertisement itself, including
   * every refusal drawn from a machine that cannot. `unavailable` is dropped for the same reason:
   * left in place it names a vendor this fixture has just claimed works.
   */
  proxy = await interceptingProxy(daemon.url, (message) => {
    if (message.type !== "daemon.info.result") return message;
    return {
      ...message,
      capabilities: ["claude"],
      adapters: [
        { vendor: "claude", mode: "sdk" },
        { vendor: "claude", mode: "pty" },
      ],
      unavailable: undefined,
    };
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
}

test.afterEach(async () => {
  ctl?.close();
  ctl = undefined;
  await proxy?.close();
  proxy = undefined;
  // Graceful: `daemon.shutdown` stops the agent this spec started. A kill would leave it behind.
  await daemon?.stop();
  daemon = undefined;
  occupant?.stop();
  occupant = undefined;
  // After the daemon: a running one holds a log and a session cwd, and Windows refuses to remove a
  // directory something has open.
  for (const path of scratch.splice(0)) rmSync(path, { recursive: true, force: true, maxRetries: 3 });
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
  await bootAgainstRealDaemon(page, { occupied: false });
  await openSession(page, SPAWNED);

  await expect(page.getByText(SPAWNED_LINE)).toBeVisible({ timeout: 20_000 });
  // The affordance itself, on a summary whose `mode` the daemon decided.
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeVisible();
});

/**
 * **Occupied**: a process CADRE does not manage is running the conversation.
 *
 * There is no terminal here and there cannot be - the process is not CADRE's to rebind - so the
 * pane names the process in **one line over the locked composer**, where a reader looks for "why
 * can I not type here", and that line is the control: clicking it asks before it stops anything.
 * The view bar says nothing about it any more: it used to carry a second copy of the sentence and
 * the button, and two copies read as two warnings. Read-only is a consequence of that occupancy,
 * not a category the session was born into.
 */
test("an occupied session names the process, and taking it over runs it here in place", async ({ page }) => {
  await bootAgainstRealDaemon(page, { occupied: true });
  const pid = occupant!.pid;
  await openSession(page, MIRRORED);

  await expect(page.getByText(MIRRORED_LINE)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toHaveCount(0);
  await expect(page.getByRole("note", { name: "terminal unavailable" })).toHaveCount(0);

  // The composer is there and locked, not replaced.
  await expect(page.getByRole("textbox", { name: "Message" })).toBeDisabled();
  // The pid, not a category: CADRE knows which process it is about to end, so it says which — and
  // **what** it is. The occupant here is a real `node` the fixture spawned (`idleProcess`), so the
  // name the daemon read off the OS has to be node's own executable name, beside the pid. This is
  // the one place the OS reader is exercised end to end rather than through a fake.
  const exe = process.execPath.split(/[\\/]/).pop()!;
  await expect(page.locator("[data-occupied-process]")).toHaveAccessibleName(new RegExp(`${exe.replace(/\./g, "\\.")}, process ${pid}`));
  const region = page.getByRole("button", {
    name: "Take over", exact: true,
  });
  await expect(region, "an occupied session names what is running it, over the composer").toBeVisible();
  // One control for one command, now that the bar's copy is gone.
  await expect(page.getByRole("button", { name: /take over/i })).toHaveCount(1);

  /**
   * ...and the line is *readable*, not merely in the DOM. `toBeVisible` does not see an ellipsis -
   * a `truncate` or `whitespace-nowrap` on this control would clip the affordance ("click to take
   * over") first, and an assertion that passes on clipped text would police the wording while
   * losing the way out.
   */
  // Narrow first, or the check cannot fail: at the default 1280 the line fits, so a `truncate` put
  // back on it would clip nothing here and the guard would pass on the very styling it exists to
  // catch. A pane this size is also the case that matters - split editors are the point.
  await page.setViewportSize({ width: 820, height: 800 });
  const clipped = await page.locator("[data-occupied-composer-notice]").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
  expect(clipped, "the line is cut off - the way to take over is what gets lost").toBe(false);
  await page.setViewportSize({ width: 1280, height: 800 });

  /**
   * The escape is reachable from the same place - and it is an **in-place** escape.
   *
   * The old take-over minted a new session id and forked the transcript, so the roster grew a
   * second row and one conversation's history landed in two files. It stays at two sessions here:
   * the spawned one, and this conversation now awake under the same id.
   *
   * It asks first. The dialog names the process and says what stopping it means, and the confirm
   * is named for what it ends.
   */
  await region.click();
  const dialog = page.getByRole("dialog", { name: "Take over this conversation?" });
  await expect(dialog).toContainText(new RegExp(`being run by \\S+, process ${pid}`));
  // The confirm is the bare verb (#1241); the process it stops is named, in bold, in the sentence.
  await expect(dialog.locator("strong")).toHaveText(new RegExp(`^\\S+, process ${pid}$`));
  await dialog.getByRole("button", { name: "Take over", exact: true }).click();
  await expect(dialog).toHaveCount(0);

  /**
   * **And here the platforms genuinely differ**, which the injected probe this test used to carry
   * concealed: it answered `stop: async () => null`, so a take-over always "succeeded".
   *
   * A real take-over asks the occupying process to stop and waits for it (§5(b)) — and on Windows
   * `DefaultProcessProbe::request_stop` returns `false` unconditionally, because the only stop the
   * platform offers kills the process mid-write, which is how a transcript gets truncated. So the
   * shipping daemon **refuses** here and says why. That is the product, not a gap in the fixture,
   * and asserting the POSIX outcome on Windows would be asserting something no user gets.
   */
  if (process.platform === "win32") {
    await expect(
      page.getByText(/cannot ask pid \d+ to stop gracefully on Windows/i),
      "the refusal has to reach the person who pressed the button, with its reason",
    ).toBeVisible({ timeout: 30_000 });
    // Nothing was taken: the conversation is still the other process's.
    const refused = await summaries();
    expect(refused.find((s) => s.sessionId === MIRROR_ID)!.state).toBe("occupied");
    expect(occupant!.alive(), "a refused take-over must not have signalled anything").toBe(true);
    return;
  }

  await expect
    .poll(async () => (await summaries()).filter((s) => s.state === "alive" && s.status === "running").length, {
      timeout: 30_000,
      message: "the take-over never produced a second live session",
    })
    .toBe(2)
    .catch((error: Error) => {
      // Re-thrown with everything the daemon said — both channels, because they carry different
      // failures and this test cannot see the more likely one. `daemonErrors` reads the broadcast
      // stream on *this* connection (see its note: a refusal is a reply to the app's connection, so
      // it never appears here), while the daemon's stdout/stderr is where a panic, a store failure,
      // or the deadlocked `stop()` of #229 leaves its trace. Without the second, an awakening that
      // never returns is indistinguishable from one that was never attempted.
      const refusals = daemonErrors();
      throw new Error(
        `${error.message}\n\nthe daemon broadcast: ${refusals.length === 0 ? "(nothing)" : refusals.join("; ")}`
          + `\n\nand its own output was:\n${daemon?.output() ?? "(no daemon)"}`,
      );
    });
  const after = await summaries();
  expect(after).toHaveLength(2);
  expect(after.map((s) => s.sessionId)).toContain(MIRROR_ID);
  // The occupancy was **ended** rather than routed around, and the pid the registry named is where
  // that is checkable. The injected probe could not have shown it at all.
  await expect
    .poll(() => occupant!.alive(), { timeout: 30_000, message: `the take-over left pid ${pid} running` })
    .toBe(false);

  // And the loop closes in the UI: the awakened conversation offers the terminal it could not.
  const awakened = after.find((s) => s.sessionId === MIRROR_ID)!;
  expect(awakened.mode, "an awakened conversation must be rebindable").toBe("sdk");
  rename(MIRROR_ID, TAKEN_OVER);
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
  await bootAgainstRealDaemon(page, { occupied: false });
  await openSession(page, MIRRORED);

  await expect(page.getByText(MIRRORED_LINE)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("note", { name: "terminal unavailable" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Terminal", exact: true })).toBeVisible();
  // And it is not read-only: the composer takes input, which is what awakens it.
  await expect(page.getByPlaceholder("Type a message...")).toBeVisible();
});
