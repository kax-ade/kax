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

test.beforeAll(async () => {
  dist = await startDistServer();
});

test.afterAll(async () => {
  await dist.close();
});

let shells: ShellManager | undefined;
let daemon: TransportServer | undefined;

test.afterEach(async () => {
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
      if (command.type.startsWith("shell.")) manager.handle(command, ctx);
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

async function boot(page: Page, roleFor: () => Role | undefined = () => "owner"): Promise<void> {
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
