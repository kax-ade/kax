/**
 * **Creating a chat, from the shipping bundle against a real daemon.**
 *
 * ## What this spec used to be, and why it shrank
 *
 * It was about the spawn-time interface choice: `SpawnArgs.mode` and `cols`/`rows` had been in the
 * protocol the whole time and the daemon resolved the adapter by mode, but no spawn UI ever set one -
 * so every session was born `sdk` and the only route to a terminal was a rebind that restarts the
 * agent. Six cases drove `SpawnFlow`'s `Chat` / `Terminal + chat` radios and the three refusal notes
 * around them.
 *
 * **That control is gone** (design 2026-08-21 D10): under the Preview pty gate
 * `TERMINAL_CAPABLE_VENDORS` is empty, so it had one selectable value, and the composer that replaced
 * `SpawnFlow` does not carry it. `SpawnModeChoice` is retained with its own unit tests and no caller;
 * `pty-live-sync.spec.ts` names the two lines that put it back. What is left here are the three claims
 * that survive: a default spawn is still a chat session and still sends no args, the provider chosen in
 * the strip is the vendor the daemon spawns, and - new with the composer - the typed message really
 * becomes the session's first turn.
 *
 * ## Why it is asserted here and not in a component test
 *
 * Because that is exactly how the *previous* increment of this feature reached a user completely
 * unreachable. Every terminal gate but this file and `terminal-entry.spec.ts` boots
 * `scenarios/main.tsx` over a **seeded** store - they write `mode: "pty"` into the store by hand and
 * then check that a terminal appears, which cannot fail when the daemon is never asked. And the surface
 * under test here is the one a user actually reaches: the `+` on a machine row -> a draft chat, which
 * is the *only* spawn surface in the client.
 *
 * So this drives the **shipping entry** (`src/main.tsx`, from the built bundle) against a **real
 * `cadred`**: the daemon's own `session.spawn`, its adapter resolution by mode, and the binding it
 * applies all run, and the assertion is on the summary the daemon *broadcast* rather than on anything
 * this client decided.
 *
 * ## The two things that are not the machine this happens to run on
 *
 * - **The agent** is scripted through `CADRE_FAKE_ADAPTER`, which registers under the id of the
 *   driver it replaces — `claude` for a chat spawn, `codex` for a codex one — so the spawn
 *   path is untouched and no vendor CLI has to be installed. One fake serves one mode, so each test
 *   starts the daemon it needs.
 * - **`daemon.info.result`** is rewritten on the wire for the one test that is *about* the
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
import { newChatOnAnyMachine } from "./_newChat.js";

let dist: DistServer;

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

const SDK_LINE = "Started in chat mode.";
const CODEX_LINE = "Started as codex in chat mode.";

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
  // Named `cadre` because a project registered from a directory takes that directory's name, and
  // the folder dropup shows the path.
  const root = mkdtempSync(join(tmpdir(), "cadre-spawn-"));
  scratch.push(root);
  mkdirSync(join(root, "cadre"), { recursive: true });
  const workspace = join(root, "cadre");

  daemon = await startDaemon({
    /*
      **The scripted greeting is followed by a settle**, and the second event is load-bearing rather
      than tidiness. `assistant_text` classifies as `Start` (`cadre_protocol::lifecycle`), so a fake
      that says something and then stops leaves the session `running` for the rest of its life —
      which no real agent does, and which a client now behaves differently towards: a message typed
      into a session the lifecycle calls busy waits for the turn boundary (design 2026-09-01). Without
      the settle, the draft's first message would queue behind a turn that never ends.
    */
    fake: options.fake ?? {
      scripted: [
        { kind: "assistant_text", data: { text: SDK_LINE } },
        { kind: "status", data: { phase: "result" } },
      ],
      keepOpen: true,
    },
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

/**
 * Open the machine's draft chat the way a user does: the `+` on the machine row.
 *
 * The strip is the marker rather than a dialog title, because there is no dialog: the pane lives in
 * the editor part, so its arrival is what proves the tab really opened.
 */
async function openDraft(page: Page): Promise<void> {
  await newChatOnAnyMachine(page);
  await expect(page.getByRole("group", { name: "new chat settings" })).toBeVisible({ timeout: 30_000 });
}

/** Pick one of the strip's four dropups by its accessible name. */
async function pick(page: Page, control: string, option: string | RegExp): Promise<void> {
  await page.getByRole("combobox", { name: control }).click();
  await page.getByRole("option", { name: option }).click();
}

/**
 * Fill the strip in, leaving the message to the caller.
 *
 * The folder is chosen by *position* rather than by path: the one registered project is a temporary
 * directory whose name this test does not know, and the only other entry is `Add folder…`.
 */
async function fillStrip(page: Page, vendor: "claude" | "codex"): Promise<void> {
  await page.getByRole("combobox", { name: "folder" }).click();
  await page.getByRole("option").first().click();
  await pick(page, "provider", vendor);
  await pick(page, "model", "Default");
}

test("the default spawn is still a chat session, and the daemon says so", async ({ page }) => {
  await bootAgainstRealDaemon(page);
  await openDraft(page);

  // Send is dead and one line says which control is next (D7). Neutral, not an error: this is what a
  // brand-new chat looks like.
  //
  // **The folder is already chosen, so the line names the provider rather than the folder.** #392
  // made a new chat preselect this machine's last-used folder, falling back to one from the list —
  // and this fixture registers exactly one project, so there is nothing to disambiguate. Asserting
  // `reasonFolder` here outlived that change and left `client e2e` red on `main`, which is why the
  // preselection itself is now pinned below rather than only its consequence: a regression that
  // stopped preselecting would otherwise turn this back into the old assertion and look correct.
  // The pair is what pins the preselection, and it takes both halves: `reasonProvider` alone would
  // still be reached by a build that had stopped preselecting *and* gained a second missing control,
  // and `reasonFolder`'s absence alone would be satisfied by the line disappearing altogether. A
  // `not.toHaveText("")` on the combobox reads stronger than it is — an unchosen one carries a
  // placeholder — so it is deliberately not here.
  await expect(page.getByRole("button", { name: "start chat" })).toBeDisabled();
  await expect(page.getByText("Choose a provider.")).toBeVisible();
  await expect(page.getByText("Choose a folder to work in.")).toHaveCount(0);

  /**
   * And the strip carries **no interface control** (D10), asserted from the shipping entry because
   * that is where the radios were visible.
   *
   * `TERMINAL_CAPABLE_VENDORS` is empty under the Preview pty gate, so `Chat` / `Terminal + chat` had
   * one selectable value; the pair returns with the gate. The folder control is checked alongside so
   * this cannot pass by finding an empty pane.
   */
  await expect(page.getByRole("combobox", { name: "folder" })).toBeVisible();
  await expect(page.getByRole("radio", { name: "Terminal + chat" })).toHaveCount(0);

  await fillStrip(page, "claude");
  await page.getByRole("textbox", { name: "message" }).fill("say hello");
  await page.getByRole("button", { name: "start chat" }).click();

  const summary = await spawnedSummary();
  expect(summary.mode, "the default spawn must stay sdk").toBe("sdk");
  /**
   * And the request carried **no mode, no size and no model** - asserted on the wire args, which is
   * the only place this is observable. Not `mode: "sdk"` and not `model: "default"` either: omitting
   * both keeps the daemon on its by-vendor resolution branch and the vendor on its own default,
   * byte-identical to every spawn sent before these controls existed.
   */
  expect(spawnArgs()).toEqual({});
});

/**
 * **The message the person typed becomes the session's first turn**, end to end.
 *
 * The one property the composer-first design adds and the one nothing below the browser can prove.
 * `SpawnArgs` has no initial-prompt field and the daemon has no pending-input queue, so the text is
 * held against the spawn's `requestId` and sent through the ordinary `session.input` on the `created`
 * that echoes it (design 2026-08-21 §3.6). Every link in that chain is out of this page's control -
 * the daemon mints the session, echoes the id, and broadcasts the lifecycle - which is exactly why it
 * is asserted here rather than against a mocked controller.
 */
test("the typed message is delivered into the session the spawn created", async ({ page }) => {
  await bootAgainstRealDaemon(page);
  await openDraft(page);
  await fillStrip(page, "claude");
  await page.getByRole("textbox", { name: "message" }).fill("port the shell subsystem");
  await page.getByRole("button", { name: "start chat" }).click();

  const summary = await spawnedSummary();

  /*
    On the wire, addressed to the session the daemon actually created - which is the half a component
    test cannot see, because the id does not exist until the daemon answers.
  */
  await expect
    .poll(
      () =>
        proxy!
          .commands()
          .filter((command) => command.type === "session.input" && command.sessionId === summary.sessionId)
          .map((command) => command.text),
      { timeout: 30_000, message: "the draft's text never reached the daemon" },
    )
    .toEqual(["port the shell subsystem"]);

  // And the daemon accepted it: the turn is in its own event stream, not merely in our optimistic echo.
  await expect
    .poll(
      () =>
        ctl!
          .events()
          .some(
            (event) =>
              event.type === "session.event"
              && event.sessionId === summary.sessionId
              // `event.event` is `unknown` on the control stream, as every consumer of an event
              // payload in this repo reads it. Structural, so a shape change fails here rather than
              // in a cast that silently matches nothing.
              && (event.event as { kind?: unknown }).kind === "user_message",
          ),
      { timeout: 30_000, message: "the daemon never recorded the draft's message as a turn" },
    )
    .toBe(true);

  // Nothing refused anything on the way.
  await expect(page.getByRole("alert", { name: "spawn failed" })).toHaveCount(0);
});

/**
 * The provider chosen in the strip is the vendor the daemon spawns.
 *
 * Kept from the interface-choice suite this file used to be, because it is the one claim there that
 * survives D10: the strip's provider select is a *client-side* list (`DRAFT_VENDORS`) and its
 * availability gate reads a roster row the controller assembled out of `daemon.info.result`, so it is
 * exactly the kind of claim that can quietly stop matching the daemon. The five cases about the
 * terminal radio and its refusal notes are gone with the control - `SpawnModeChoice` keeps its own
 * unit tests, and `pty-live-sync.spec.ts` names the two lines that restore the choice.
 */
test("the provider chosen in the strip is the vendor the daemon spawns", async ({ page }) => {
  await bootAgainstRealDaemon(page, {
    // Settled for the same reason the default above is.
    fake: {
      vendor: "codex",
      scripted: [
        { kind: "assistant_text", data: { text: CODEX_LINE } },
        { kind: "status", data: { phase: "turn/completed" } },
      ],
      keepOpen: true,
    },
    /*
      **This daemon cannot resolve `claude`, deliberately - it is the machine CI runs on.**

      The fake stands in for `codex`, so the *real* Claude driver is registered and probed, and a
      runner with no Claude Code installed puts a `claude` entry in `unavailable`. Made unconditional
      rather than left to whatever is on `PATH`, so the advertisement below is the only thing deciding
      what the strip offers - which is what keeps this test honest on a developer machine that has the
      CLI and on a runner that does not.
    */
    claudeUnresolvable: true,
    advertise: daemonInfoAdvertising([{ vendor: "codex", mode: "sdk" }], { capabilities: ["codex"] }),
  });
  await openDraft(page);

  /*
    `claude` is offered and **disabled** rather than absent: a control that is simply missing for a
    reason nobody states is indistinguishable from one that is broken, and `capabilities` is
    legitimately empty on a healthy machine until `daemon.info.result` lands.
  */
  await page.getByRole("combobox", { name: "provider" }).click();
  await expect(page.getByRole("option", { name: "claude" })).toHaveAttribute("data-disabled", "");
  await page.getByRole("option", { name: "codex" }).click();

  await page.getByRole("combobox", { name: "folder" }).click();
  await page.getByRole("option").first().click();
  await pick(page, "model", "Default");
  await page.getByRole("textbox", { name: "message" }).fill("start on the ingest rewrite");
  await page.getByRole("button", { name: "start chat" }).click();

  const summary = await spawnedSummary();
  expect(summary.vendor).toBe("codex");
  expect(summary.mode, "a chat session, not a refusal").toBe("sdk");
  expect(spawnArgs()).toEqual({});
  await expect(page.getByRole("alert", { name: "spawn failed" })).toHaveCount(0);
});

