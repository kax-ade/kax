/**
 * Does the real application entry actually boot?
 *
 * Every other gate in this repo loads `scenarios.html`, which mounts components through
 * `src/scenarios/registry.tsx` and never evaluates `src/main.tsx`. So the application's own entry —
 * theme bootstrap, the workbench initialisation, the boot connect, the local-daemon provider, and
 * the `createRoot(...).render(...)` that depends on all of them having not thrown — had no
 * end-to-end coverage at all. A blank window is exactly the failure that hides there: every unit
 * test, screenshot and scenario stays green because none of them load the page the user opens.
 *
 * This runs against the **built** output rather than the dev server, because the production bundle
 * is what ships and has already been observed to differ (the TextMate worker behaves differently
 * under it).
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type {
  ClientCommandMsg,
  DaemonEventMsg,
  ProjectInfo,
  SessionSummary,
} from "@cadre/protocol";
import { startDistServer, type DistServer } from "./_dist-server.js";
import { newChatOnAnyMachine } from "./_newChat.js";
import { minutesAgo } from "../src/scenarios/seed.js";

/**
 * **When these sessions last moved, relative to the run — never a date written in the source.**
 *
 * The sidebar narrows every machine to the last seven days by default
 * (`DEFAULT_MACHINE_SESSION_VIEW`, `store/machineSessionView.ts`), and the horizon is measured on
 * `lastActivityAt`, which is `modifiedAt` when the daemon supplies one. So a fixture stamped
 * `2026-08-10` is not a fixed input at all: it is an input that decays, silently, into a session the
 * list is *right* to hide. These four cases were written when that literal was inside the window and
 * went red a week later — with `the daemon's session never reached the chat list`, the one thing
 * that had not happened — and the pane underneath them said so all along:
 * `No sessions in the last 7 days`, beside a `Show all` button.
 *
 * `minutesAgo` is the same helper the scenario fixtures already date themselves with
 * (`src/scenarios/seed.ts`), for the same reason.
 */
const STARTED_AT = minutesAgo(120);
const MODIFIED_AT = minutesAgo(90);

let server: DistServer;
let origin: string;

test.beforeAll(async () => {
  server = await startDistServer();
  origin = server.origin;
});

test.afterAll(async () => {
  await server.close();
});

test("the application entry renders rather than leaving a blank page", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await page.goto(`${origin}/index.html`);
  // The shell is the first thing the user sees; if main.tsx threw, #root stays empty forever.
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  const rendered = await page.evaluate(() => document.getElementById("root")?.innerHTML.length ?? 0);
  expect(rendered, "#root should contain a real tree, not a stub").toBeGreaterThan(1_000);

  // A module-level throw in the entry aborts evaluation before render, so surface it plainly rather
  // than as an unexplained empty root.
  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

test("the shell's own chrome is present, not just some DOM", async ({ page }) => {
  await page.goto(`${origin}/index.html`);
  await expect(page.locator("#root")).not.toBeEmpty({ timeout: 15_000 });

  /*
   * Something recognisably CADRE, so a rendered error page cannot pass as success. That used to be
   * the wordmark in the top strip, and the strip was deleted - so the claim moved onto the two
   * pieces of chrome that are unmistakably this app and that no error page has: the workspace rail
   * down the side, and the switcher naming the workspace the window is scoped to.
   */
  await expect(page.getByRole("navigation", { name: "workspaces" })).toBeVisible();
  await expect(page.getByLabel("Switch machine")).toBeVisible();
});

// ---------------------------------------------------------------------------
// The app with a daemon behind it
// ---------------------------------------------------------------------------

/**
 * Why the two tests above were not enough, and why this section exists.
 *
 * Both of them assert that *something* rendered. Neither says a word about the thing the window is
 * for: the list of conversations, and opening one. So the app could - and did - boot to a shell
 * with an empty CHATS pane while all 237 e2e tests stayed green, because every other spec loads
 * `scenarios.html`, whose entry (`src/scenarios/main.tsx`) seeds the store *before* it starts the
 * workbench and never runs `src/main.tsx`'s ordering at all.
 *
 * These drive the real entry against a real WebSocket daemon (the same `TransportServer` cadred
 * serves on), reached the way the app reaches one: `daemonUrl` out of persisted settings, dialled by
 * `bootConnect`. Three separate facts are asserted separately, because they fail for different
 * reasons and a single "it works" assertion cannot tell them apart:
 *
 * 0. the two workbench **parts** are attached - the regression this section was written for left
 *    them empty, and the CHATS pane's own DOM *existed* inside the detached sidebar the whole time,
 *    so an existence check on the pane would have passed while the window showed nothing;
 * 1. the CHATS **pane** is on screen - a failed or late view registration leaves nowhere for the
 *    list to render, which looks identical to an empty list;
 * 2. the list **populates** - the daemon's roster reached the pane's React tree;
 * 3. a session **opens** and its transcript has content - the editor part, the pane bridge and the
 *    windowed transcript all work against a store that was filled after the workbench came up.
 */

const SESSION: SessionSummary = {
  sessionId: "boot-session",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Fix the boot ordering",
  projectId: "project-boot",
  status: "running",
  startedAt: STARTED_AT,
  modifiedAt: MODIFIED_AT,
  lastSeq: 1,
  state: "alive" as const,
};

const PROJECT: ProjectInfo = {
  projectId: "project-boot",
  machineId: "local",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: {
      isolation: "worktree",
      branches: true,
      aheadBehind: true,
      merge: true,
      fileStatus: true,
      stage: false,
      needsConnection: false,
    },
  },
  health: "ok",
};

/**
 * A second session, running in a terminal, so the PTY view is exercised on the entry that ships.
 *
 * `mode: "pty"` is what gates the terminal entry in the view switch, exactly as a worktree gates the
 * diff. Its own session rather than a rebind of the first: this spec is about the app coming up and
 * rendering, not about the rebind path, which `e2e/terminal.spec.ts` drives.
 */
const PTY_SESSION: SessionSummary = {
  sessionId: "boot-terminal",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Run it in a terminal",
  projectId: "project-boot",
  status: "running",
  startedAt: minutesAgo(115),
  modifiedAt: minutesAgo(89),
  lastSeq: 0,
  state: "alive" as const,
  mode: "pty",
};

/** One line of agent output, so "the pane opened" and "the pane has content" stay distinguishable. */
const TRANSCRIPT_LINE = "The ordering invariant is restored.";

/** The same, for the byte channel: text that can only be on screen if the snapshot was rendered. */
const TERMINAL_LINE = "42 passed";

/**
 * The smallest daemon that can answer a boot: a roster, a project list, and a transcript on attach.
 *
 * Deliberately the real `TransportServer` rather than a hand-rolled socket, so the frame encoding,
 * the protocol-version handshake and the reply routing are the ones cadred uses.
 */
function stubDaemonHost(received: ClientCommandMsg[] = []): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      received.push(command);
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [SESSION, PTY_SESSION] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      /**
       * The terminal channel, answered the way `PtyBridge` answers it: exactly one snapshot, then
       * deltas. `seq: -1` on the snapshot is what a bridge reports for a ring with nothing in it yet,
       * so the first chunk is seq 0 - the off-by-one this client has to get right.
       */
      if (command.type === "pty.attach") {
        ctx.reply({
          type: "pty.snapshot",
          sessionId: command.sessionId,
          cols: 80,
          rows: 24,
          seq: -1,
          dataB64: Buffer.from("$ pnpm test\r\n").toString("base64"),
          truncated: false,
        } satisfies DaemonEventMsg);
        ctx.reply({
          type: "pty.output",
          sessionId: command.sessionId,
          seq: 0,
          dataB64: Buffer.from(`${TERMINAL_LINE}\r\n`).toString("base64"),
        } satisfies DaemonEventMsg);
        return;
      }
      if (command.type === "session.attach") {
        ctx.reply({
          type: "session.event",
          sessionId: command.sessionId,
          seq: 1,
          // The summary's own stamp, for the reason `MODIFIED_AT` gives: a literal here would be a
          // second thing in this file that rots with the calendar.
          ts: MODIFIED_AT,
          event: { kind: "assistant_text", data: { text: TRANSCRIPT_LINE } },
        } satisfies DaemonEventMsg);
        /**
         * The activity edge, replayed on attach exactly as `manager.ts` does for a session with a
         * terminal - and **on `session.attach`**, not on `pty.attach`: `pty.activity` is broadcast
         * precisely so a chat-only view never has to subscribe to the bytes (§7.2 R1).
         *
         * This is the only place in the suite where the signal crosses a real socket and protocol's
         * own decoder, which is the half a mock transport cannot exercise.
         */
        if (command.sessionId === PTY_SESSION.sessionId) {
          ctx.reply({ type: "pty.activity", sessionId: command.sessionId, idle: false } satisfies DaemonEventMsg);
        }
      }
    },
    onEvent() {
      return () => {};
    },
  };
}

let daemon: TransportServer | undefined;
/** Every command the stub received, so a keystroke's journey out of the app can be asserted. */
let received: ClientCommandMsg[] = [];

/** Point the app's persisted `daemonUrl` at the stub, before any of its own scripts run. */
async function bootAgainstStubDaemon(page: Page): Promise<void> {
  received = [];
  daemon = new TransportServer(stubDaemonHost(received), { port: 0 });
  await daemon.start();
  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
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
  await page.goto(`${origin}/index.html`);
}

test.afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

test("the real entry shows the daemon's conversations, and opens one", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  // 0. Both parts are attached. `.part` is VS Code's own class on the element it moves into our
  //    slot, so an empty wrapper here means React positioned a box that nothing ever filled - which
  //    is a window with no sidebar and no editor in it, and no thrown error to explain that.
  for (const part of ["sidebar", "editor"]) {
    await expect(
      page.locator(`[data-workbench-part='${part}'] .part`),
      `the ${part} part never attached - did an effect sample "is the workbench started" before it was?`,
    ).toHaveCount(1, { timeout: 30_000 });
  }

  // 1. The pane is on screen. `ChatList` is not a child of `AppShell`: it is mounted through a
  //    registered VS Code custom view, so this failing means the registration, the portal or the
  //    whole workbench start did not happen - not that the list is empty.
  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });

  /*
    2. The list populates from the daemon's roster.

    Read off the *switcher*, not the list: the machine is the window's scope now, so "This machine"
    is the name on the control above the chats rather than a heading inside them. The claim is
    unchanged -- a roster arrived and the window is pointed at it -- and stating it here is what
    tells a genuinely empty list apart from one whose daemon never answered.
  */
  await expect(page.getByLabel("Switch machine")).toContainText("This machine", { timeout: 15_000 });
  const row = chats.getByRole("button", { name: /^open session Fix the boot ordering/ });
  await expect(row, "the daemon's session never reached the chat list").toBeVisible();

  // 3. Opening it produces a session pane with the transcript in it. `toHaveCount(1)`, because the
  //    pane host is what the editor part mounts our React tree into.
  await row.click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });
  await expect(page.getByText(TRANSCRIPT_LINE)).toBeVisible({ timeout: 15_000 });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * The new chat, on the entry that ships: highlighted while it is open, gone when it is closed.
 *
 * Both halves live in `AppShell`'s mirror of the active editor, and `AppShell` is mounted by nothing
 * but the real entry - the scenarios page starts the workbench itself and never installs it. So the
 * store rules (`store.test.ts`) and the row's wash (`sidebar-panes.test.tsx`) are unit-tested, and
 * the wire between them is only observable here.
 *
 * The wash is asserted as a class because that is what the mirror produces; `styles.test.ts` is what
 * proves the class compiles to a real declaration.
 */
test("a new chat highlights its own row, and closing it unfilled throws it away", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  const chats = page.getByRole("region", { name: "chats" });
  const session = chats.getByRole("button", { name: /^open session Fix the boot ordering/ });
  await expect(session).toBeVisible({ timeout: 30_000 });

  // A session first, so the draft has a highlight to take away from something.
  await session.click();
  await expect(session.locator("xpath=ancestor::li[1]")).toHaveClass(/bg-row-selected/);

  await newChatOnAnyMachine(page);
  const draftRow = chats.getByRole("button", { name: /^open the new chat on / });
  await expect(draftRow).toBeVisible({ timeout: 15_000 });

  // The editor area shows the draft, so the draft's row is the lit one and the session's is not.
  await expect(draftRow.locator("xpath=ancestor::li[1]")).toHaveClass(/bg-row-selected/);
  await expect(session.locator("xpath=ancestor::li[1]")).not.toHaveClass(/bg-row-selected/);

  /*
    The new chat takes the page, as a conversation does in buddy mode: no tab beside the chat it
    replaced, and its name and close button in the strip the tab used to fill (`DraftTitleBar`).
  */
  await expect(page.locator("[data-draft-title-bar]")).toBeVisible();
  await expect(page.getByRole("tab", { name: /New chat/ })).toBeHidden();

  /*
    Nothing was chosen, so closing the draft is how you throw it away. The row going with it is the
    visible half of that rule - `store.test.ts` pins the other half, which is that nothing was
    written to the settings document either.
  */
  await page.getByRole("button", { name: "Close and discard this new chat" }).click();
  await expect(draftRow).toHaveCount(0, { timeout: 15_000 });

  /*
    And the chat you were on is what you land back on. Buddy mode's left group holds exactly one
    session editor, so opening the new chat *replaced* the session's tab rather than sitting beside
    it; without something putting it back, closing the draft would leave an empty editor area under
    a sidebar still pointing at the session.
  */
  await expect(page.locator("[data-cadre-session-pane][data-session-id='boot-session']")).toBeVisible({
    timeout: 15_000,
  });
  await expect(session.locator("xpath=ancestor::li[1]")).toHaveClass(/bg-row-selected/);

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * Clicking the chat you came from, while the new chat is the one on screen.
 *
 * The sidebar's row calls `Controller.openSession`, which is idempotent - and opening a draft never
 * moved `activeSessionId`, so the session you pressed `+` from is *still* the active one. Clicking
 * its row therefore said nothing new to the store, the effect keyed on that value never re-ran, and
 * the draft stayed on screen: the one chat in the list you could not get back to was the one you had
 * just left. Any *other* row worked, which is why this reads as "same machine is broken" - the chat
 * you came from is on the machine you are looking at.
 *
 * Here rather than in a unit suite for the reason the test above gives: the wire between the store
 * and the editor area is `AppShell`'s, and nothing but the real entry mounts it.
 */
test("clicking the chat you came from puts it back, and throws the unsent draft away", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  const chats = page.getByRole("region", { name: "chats" });
  const session = chats.getByRole("button", { name: /^open session Fix the boot ordering/ });
  const pane = page.locator("[data-cadre-session-pane][data-session-id='boot-session']");
  await expect(session).toBeVisible({ timeout: 30_000 });

  await session.click();
  await expect(pane).toBeVisible({ timeout: 15_000 });

  // The draft replaces it, because buddy mode's left group holds exactly one session editor.
  await newChatOnAnyMachine(page);
  const draftRow = chats.getByRole("button", { name: /^open the new chat on / });
  await expect(draftRow).toBeVisible({ timeout: 15_000 });
  await expect(pane).toHaveCount(0);

  /*
    With something typed into it, which is the reader's actual position: the message is written and
    they have thought better of sending it. An empty draft would prove less - the surface has more
    reason to stop you when there is something to lose, and a confirmation raised here is a click
    that does not switch.
  */
  await page.getByRole("textbox", { name: "message" }).fill("never mind");

  // And clicking the row you started from brings it back, with no send and nothing to confirm.
  await session.click();
  await expect(pane).toBeVisible({ timeout: 15_000 });
  /*
    Exactly one pane, not merely one visible. The click opens the editor itself and `AppShell`'s
    mirror opens it again from the store, so the two are only safe because `panes.openSession`
    resolves to the tab already there (`SessionEditorInput.matches` is `sessionId` alone). A second
    pane for one session is what that being untrue would look like.
  */
  await expect(pane).toHaveCount(1);
  await expect(session.locator("xpath=ancestor::li[1]")).toHaveClass(/bg-row-selected/);
  await expect(draftRow).toHaveCount(0, { timeout: 15_000 });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});

/**
 * The terminal, on the entry that ships.
 *
 * Every other terminal gate loads `scenarios.html`, whose entry starts the workbench *before* it
 * renders. A view that works there and not in the app is precisely the failure this repo has already
 * shipped once - the parts came up empty because an effect sampled "is the workbench started" a single
 * time - so the terminal is opened here the way a user opens it: click the session, click Terminal in
 * the view switch, and let the editor part build the pane.
 */
test("the real entry opens a terminal tab and renders the daemon's bytes into it", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  await bootAgainstStubDaemon(page);

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });
  await chats.getByRole("button", { name: /^open session Run it in a terminal/ }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${PTY_SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });

  // The switch offers the terminal because the *binding* is a PTY, and clicking it changes what this
  // pane shows - **in the same tab**. It used to open a second tab for the same session, because the
  // view was part of editor identity; the reader was then left with two tabs called the same thing.
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  await page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Terminal" }).click();
  await expect(page.locator(".tabs-container .tab")).toHaveCount(1);
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-kind='terminal'][data-session-id='${PTY_SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });

  // The bytes are on screen: the snapshot, and the delta that followed it.
  const rows = page.locator(".xterm-rows");
  await expect(rows).toContainText("pnpm test", { timeout: 15_000 });
  await expect(rows).toContainText(TERMINAL_LINE);

  /**
   * Back to the transcript - **by the view switch, since there is only one tab now** - for the one
   * fact only the shipping entry can prove.
   *
   * **The live activity light** (§7.2 R1), from the `pty.activity` this stub replays on attach the
   * way `cadred` does. This transcript lags the terminal by a block boundary, so the standing note
   * says that and the light says whether the terminal is working *now*. Every other gate for it uses
   * the mock transport, which skips `decodeDaemonEvent` - so this is the one that would fail if the
   * frame did not survive the wire.
   *
   * A third assertion lived here and is gone with the surface it named: `Size: 80 × 24…`, the button
   * that restarted the agent to change the geometry. `SessionSummary` carries no `cols`/`rows`, so
   * its label was proof that a real `pty.snapshot` had reached the store through the production
   * transport - a good assertion about a control that should not exist. The bytes on screen above
   * carry the same proof, through the same frame.
   */
  await page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Chat" }).click();
  await expect(page.getByLabel("transcript granularity")).toContainText("only when a whole block finishes");
  await expect(page.getByLabel("terminal activity")).toHaveAttribute("data-pty-activity", "busy");

  /**
   * And back to the terminal, which puts the keyboard *in it* with nothing focusing it by hand.
   *
   * The editor pane focuses one opted-in element (`workbench/panes.tsx`), and until PTY mode landed
   * the only marker it knew was the transcript composer - so a terminal would have taken focus on
   * the container and typed nowhere. Driven through something other than the switch, because it is
   * the pane's own `focus()` that is under test and a click on a switch button lands on the button.
   *
   * **The chat's row, not its tab.** This used to click the tab, and the tab is gone: buddy mode
   * hides the session group's tab strip (#429), so the click waited thirty seconds on an element
   * that is in the DOM and will never be visible. The row is the gesture that replaced it - `#433`
   * made it open the editor itself, deliberately without a `kind` so that clicking a conversation
   * cannot drag a reader out of the terminal they were working in - and it reaches `focus()` by the
   * same route the tab did, `openSessionEditor` without `preserveFocus`. The view assertion below
   * the focus one is therefore load-bearing twice over: it says the row put the keyboard in the
   * terminal *and* left the terminal on screen.
   */
  await page.getByRole("group", { name: "session views" }).getByRole("button", { name: "Terminal" }).click();
  await chats.getByRole("button", { name: /^open session Run it in a terminal/ }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-kind='terminal'][data-session-id='${PTY_SESSION.sessionId}']`),
  ).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-cadre-terminal")))
    .toBe("");

  // And typing into it reaches the daemon as `pty.input` - the half a screenshot cannot show.
  await page.keyboard.press("Enter");
  await expect
    .poll(() => received.filter((command) => command.type === "pty.input").length)
    .toBeGreaterThan(0);
  expect(received.find((command) => command.type === "pty.input")).toMatchObject({
    sessionId: PTY_SESSION.sessionId,
    // base64 of CR: the raw byte a terminal sends for Enter.
    dataB64: "DQ==",
  });

  expect(pageErrors, `the entry threw: ${pageErrors[0] ?? ""}`).toEqual([]);
});
