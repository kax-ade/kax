import { expect, test } from "./_fixtures.js";
import type { Locator, Page } from "@playwright/test";
import { PROTOCOL_VERSION } from "@cadre/protocol";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gotoScenario } from "./_ready";
import { newChatOnMachine } from "./_newChat.js";

const here = fileURLToPath(new URL(".", import.meta.url));
const TAURI_CONF = resolve(here, "..", "src-tauri", "tauri.conf.json");

/**
 * The version this build ships, read where `vite.config.ts` reads it. The fixture daemon reports
 * the same value (a matched daemon is the ordinary case), so an assertion on the versions line has
 * to follow the product version rather than freeze one — the literal `0.1.0` it used to carry was
 * true for every build ever made until the 0.2 line, and then false for all of them.
 */
const APP_VERSION: string = JSON.parse(readFileSync(TAURI_CONF, "utf8")).version;

/**
 * The bubble a turn's text is drawn in.
 *
 * Markdown rendering put block elements between a turn's text and the box that carries its fill,
 * border and padding, so `getByText` now lands *inside* the bubble and its box is inset by the
 * bubble's `px-3`. Every geometry assertion below is a claim about where the bubble sits, so they
 * climb to it. `data-turn` is on the two bubble components in `transcript/parts.tsx` and exists
 * for exactly this: after markdown there is no longer a class or a text node that reliably
 * identifies the box rather than something inside it.
 */
function bubbleOf(text: Locator): Locator {
  return text.locator("xpath=ancestor-or-self::*[@data-turn][1]");
}

/**
 * The **message column**: the transcript's box with its margin taken off.
 *
 * Every "is this turn on the right" claim below used to measure against the scroll box's border box
 * and allow a 24px slack, which was the old `px-4` plus a little. The round work made the margin
 * `padding-inline: max(1rem,5%)` — deliberately larger, and deliberately a *function of the pane* —
 * so a fixed slack against the border box now fails for the feature rather than for a defect.
 *
 * Reading the padding instead keeps the assertions saying what they always said, and makes them
 * independent of what the margin happens to be: a turn is right-aligned when it ends at the column's
 * right edge, whatever that edge is.
 */
async function columnOf(viewport: Locator): Promise<{ left: number; right: number; width: number }> {
  const outer = await viewport.boundingBox();
  const padding = await viewport.evaluate((el) => {
    const style = getComputedStyle(el);
    return { left: Number.parseFloat(style.paddingLeft),
      right: Number.parseFloat(style.paddingRight) + (el as HTMLElement).offsetWidth - el.clientWidth };
  });
  const left = outer!.x + padding.left;
  const right = outer!.x + outer!.width - padding.right;
  return { left, right, width: right - left };
}

/** Slack for a border, a rounded corner and sub-pixel layout — not for a margin. */
const EDGE_SLACK = 6;

/**
 * Open every finished round's work, and every folded run of tool calls inside it.
 *
 * A finished round folds its tool calls away and a run of consecutive calls is one row until it is
 * opened, so a test about **what a tool call looks like** has to get past both first. Without this
 * those tests fail with "element(s) not found", which reads as a broken renderer rather than as a
 * default they were written before.
 *
 * Driven by clicking the real controls, so a fold that stopped being openable fails these tests
 * rather than quietly leaving them measuring nothing.
 */
async function openTheWork(page: Page): Promise<void> {
  for (const header of await page.locator("[data-round-header] button[aria-expanded='false']").all()) {
    await header.click();
  }
  for (const run of await page.locator("[data-tool-run] > button[data-tool-toggle='false']").all()) {
    await run.click();
  }
}

/**
 * The connection state and its endpoint, reached through the one accessible name they carry.
 *
 * Scoped rather than asserted page-wide: "the page contains `ws://127.0.0.1:7878` somewhere" is a
 * different claim from "the connection page names it", and the daemon url is also drawn by the
 * daemon-unavailable panel and the app settings dialog.
 */
function connectionBar(page: Page): Locator {
  return page.getByRole("status", { name: "connection state" }).locator("xpath=..");
}

/**
 * Open Workspace settings on its Connection page, and hand back the block that names the endpoint.
 *
 * This used to be a header strip, read without asking. It is a section of a page now, which is the
 * point of the restructure - but the claims below are unchanged, and they are the ones worth keeping:
 * the endpoint on screen is the one the active context would dial, and a context whose server is gone
 * says so. Driven through the dropdown rather than by rendering the page directly, because "can a user
 * get to it" is half of what moving it risked.
 *
 * The dropdown it is driven through is the **machine** switcher since 2026-09-12 — the top box selects
 * a machine, not a project — and `Workspace settings…` is one of the rows that came with it when
 * `ProjectSwitcher` was retired. Which control carries the row is not what these tests are about; that
 * a user can still reach the page from the sidebar is.
 */
async function openConnectionPage(page: Page): Promise<Locator> {
  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitem", { name: "workspace settings" }).click();
  // One section at a time since the page grew a rail, so Connection is a row to press.
  await page
    .getByRole("navigation", { name: "workspace settings sections" })
    .getByRole("button", { name: "Connection", exact: true })
    .click();
  await expect(page.getByRole("status", { name: "connection state" })).toBeVisible();
  return connectionBar(page);
}

test("permission prompt exposes allow and deny actions", async ({ page }) => {
  await gotoScenario(page, "permission-prompt");
  await expect(page.getByRole("button", { name: "Allow" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Deny" })).toBeVisible();
});

/**
 * The failed spawn, in the **real shell**.
 *
 * `SpawnFailureNotice`'s own unit tests mount the component directly, so all of them stay green with
 * the element deleted from `AppShell` - which is precisely the state the item describes (a refusal
 * with nowhere to render). Codex pointed that out. This scenario renders the whole app over a seeded
 * store, so it fails if the notice is not mounted where a user would see it.
 */
test("a refused spawn is reported in the shell, under the switcher that raised it", async ({ page }) => {
  await gotoScenario(page, "spawn-failed");
  const notice = page.getByRole("alert", { name: "spawn failed" });
  await expect(notice).toBeVisible();
  await expect(notice).toContainText("no adapter for vendor codex (id codex-app-server)");

  // Above the chat list and below the switcher: the answer belongs beside the Spawn button that
  // asked the question, not in a corner of the editor.
  const switcher = page.getByLabel("Switch machine");
  const [noticeBox, switcherBox] = [await notice.boundingBox(), await switcher.boundingBox()];
  expect(noticeBox!.y).toBeGreaterThan(switcherBox!.y);

  await notice.getByRole("button", { name: "Dismiss" }).click();
  await expect(page.getByRole("alert", { name: "spawn failed" })).toHaveCount(0);
});


/**
 * The list's shape, inverted (design 2026-09-12): it groups by **project**, not by host.
 *
 * The scope chain above it is workspace → machine → project → session, so one machine's sessions are
 * what this list holds and the headings are free to be the axis a reader navigates by. The host
 * headings this test was named for are gone, and so is the second machine's row: `Travel Laptop` is
 * something you *switch to*, which is asserted in the org case below rather than here.
 *
 * Everything after the headings is unchanged and is the larger half of the test: a row is one line
 * carrying a dot, a title and a time, the dot leads, the title is the cell that gives way, and no
 * path is on any row.
 */
test("sidebar chat list groups by project, dates rows and keeps paths off them", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats).toBeVisible();
  // The Projects pane is retired: its browsing was duplicated here and in the switcher, and its
  // actions moved rather than being dropped.
  await expect(page.getByRole("region", { name: "projects" })).toHaveCount(0);

  // Project headings, and most-recent-first inside the busy one. `<h3>` rather than a text match:
  // the machine switcher above the list also carries the word `cadre` in its tooltip, and a bare
  // `getByText` would be satisfied by a project name appearing anywhere at all.
  const headings = chats.getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: /^cadre$/ })).toHaveCount(1);
  await expect(headings.filter({ hasText: /^api$/ })).toHaveCount(1);
  // ...and the machine is no longer one of them. It is the selector above, not a heading below.
  await expect(headings.filter({ hasText: "Studio Workstation" })).toHaveCount(0);
  await expect(headings.filter({ hasText: "Travel Laptop" })).toHaveCount(0);
  // One machine at a time, which is the cost the inversion pays: the laptop's session is not listed.
  await expect(chats.getByRole("button", { name: /^open session .*Port the CLI smoke test/ })).toHaveCount(0);

  const rows = chats.locator("li button[aria-label^='open session']");
  const titles = await rows.allInnerTexts();
  expect(titles[0]).toContain("Fix the transport race");
  expect(titles[0]).toContain("2m ago");

  // One line: the shared status/provider slot, title and time. The provider's accessible
  // description adds no visible cell; its icon replaces the status dot only on hover.
  const first = rows.first();
  const cells = first.locator("> :not(.sr-only)");
  await expect(cells).toHaveCount(3);
  const box = await first.boundingBox();
  expect(box!.height).toBeLessThan(36);
  const dot = first.locator("[data-session-status-dot] > span");
  const dotBox = (await dot.boundingBox())!;
  const timeBox = (await first.locator("[data-session-time]").boundingBox())!;
  expect(dotBox.x).toBeLessThan(timeBox.x);
  // The dot leads the *title* too, which is the claim worth pinning: "first child" alone would still
  // hold if the row's flow direction were reversed under it.
  const titleBox = (await cells.nth(1).boundingBox())!;
  expect(dotBox.x + dotBox.width).toBeLessThanOrEqual(titleBox.x);
  // The dot is decorative now, with the status stated in words in the row's own accessible name:
  // an `aria-label` on the button **replaces** its children, so labelling the dot did not expose it.
  await expect(dot).toHaveAttribute("title", "running session");
  await expect(first).toHaveAttribute("aria-label", /running/);
  await expect(chats.getByLabel("read-only")).toHaveCount(0);

  // Neither the dot nor the time is pushed out of the row: a `dot.x < time.x` check alone passes
  // just as happily when both have overflowed off the end of a narrow sidebar.
  expect(dotBox.x).toBeGreaterThanOrEqual(box!.x);
  expect(timeBox.x + timeBox.width).toBeLessThanOrEqual(box!.x + box!.width);
  expect(timeBox.y).toBeGreaterThanOrEqual(box!.y);
  expect(timeBox.y + timeBox.height).toBeLessThanOrEqual(box!.y + box!.height);

  // ...because the title is the one cell that gives way. The long one really is clipped.
  const longTitle = chats.getByText("Why does the relay drop frames after a reconnect?");
  expect(await longTitle.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true);

  // The complaint this redesign fixes: no checkout path on any row. It is said once, on the project
  // heading's card (`e2e/sidebar-grouping.spec.ts` reads it there), which is the only surface that can
  // say *every* folder a project owns rather than the one field the switcher used to carry.
  //
  // The switcher's own line moved with the scope chain: it names the **machine** now, and its tooltip
  // is the workspace and that machine rather than a path.
  const switcher = page.getByLabel("Switch machine");
  await expect(switcher).toContainText("Studio Workstation");
  await expect(switcher).toHaveAccessibleDescription(/Studio Workstation$/);
  await expect(chats.getByText("C:/work/cadre")).toHaveCount(0);

  // A session with neither a name nor a user message still reads.
  await expect(chats.getByText("Untitled session").first()).toBeVisible();
  await expect(chats.getByText("Why does the relay drop frames after a reconnect?")).toBeVisible();
});

// The rail is a workspace switcher (§4.1/D4): every icon in it is somewhere to go, so no pane
// toggle belongs there - and with the file tree deleted there is nothing left to toggle either.
// Chats is the sidebar container's only view and is registered `canToggleVisibility: false`.
test("the rail carries no section toggles", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");
  await expect(page.getByRole("region", { name: "chats" })).toBeVisible();
  await expect(page.getByRole("button", { name: "toggle chats" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "toggle projects" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "toggle explorer" })).toHaveCount(0);
  // The switcher is not one of the panes; it sits above them and stays.
  await expect(page.getByLabel("Switch machine")).toBeVisible();
});

// One entry point for adding a project, plus a pointer to it. An empty sidebar that says nothing
// leaves a first-run user with no way to guess where projects come from; a second button inside the
// list would be a second home. The one home is the `+` in the PROJECTS title bar, after the Codex
// app -- it was an item in the machine menu, where nobody found it -- and the sentence points there.
test("an empty sidebar points at the + in the Projects header rather than offering a second control", async ({ page }) => {
  await gotoScenario(page, "connected-empty");

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats).toContainText("No projects yet");
  await expect(chats).toContainText("+ beside Projects");
  await expect(chats.getByRole("button", { name: /add project/i })).toHaveCount(0);

  // The entry point it names is really there, in the section's own title bar -- drawn by `ChatList`
  // into VS Code's strip, and visible without a hover while nothing is listed...
  const title = page.locator(".part.sidebar .composite.title");
  await expect(title.getByRole("heading", { name: "Projects", exact: true })).toBeVisible();
  await expect(title.getByRole("button", { name: "add project", exact: true })).toBeVisible();
  // ...in place of VS Code's own label and codicon, which would otherwise read as a second title.
  await expect(title.locator(".title-label")).toBeHidden();
  await expect(title.locator(".codicon-add")).toHaveCount(0);
  // ...and it is the only one: the machine menu no longer carries it.
  await page.getByLabel("Switch machine").click();
  await expect(page.getByRole("menu")).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "add project" })).toHaveCount(0);
});

/**
 * Every action the Projects pane owned has a new home, and this is the half that
 * landed on the sidebar. Merge and discard are the other half; they are on
 * `SessionHeader`, on the session that holds a worktree.
 *
 * Spawn moved three times. A project is a name, so the `+` cannot sit on it; it went to the machine
 * rows, and with the 2026-09-12 inversion the machine rows became the switcher - so the machine-level
 * `+` is now the one beside the switcher trigger, still naming the machine it starts on and still
 * opening a **draft chat** rather than a dialog (design 2026-08-21 §3.6). The row it puts in the list
 * is what this asserts: the editor tab it also opens is `interactions.spec.ts`'s.
 *
 * The health half moved the other way, down onto the project heading that now exists to hold it. It
 * is asserted in both halves deliberately: the **mark** is what a reader sees without doing anything,
 * and the **button** is the fix — which now lives in the heading's card, and was briefly reachable
 * from nowhere at all when `ProjectSwitcher`, its previous home, was retired.
 */
test("the sidebar carries a new chat per machine, and marks a project whose VCS cannot be reached", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  // One click beside the switcher, and a placeholder row appears in that machine's list for the draft.
  await newChatOnMachine(page, "Studio Workstation");
  await expect(page.getByRole("button", { name: /open the new chat on Studio Workstation/ })).toBeVisible();

  await gotoScenario(page, "sidebar-project-unhealthy");
  // Marked while the card is shut: "why is nothing working in this project" must be answerable
  // without hovering a heading you had no reason to hover.
  const heading = page.getByRole("region", { name: "chats" })
    .getByRole("heading", { level: 3 })
    .filter({ hasText: /^cadre/ });
  await expect(heading).toContainText("offline");
  // And the fix is one hover away, on the card the heading opens. Hovered, not clicked: a click on
  // the name folds the project.
  await heading.locator("[data-project-fold]").hover();
  await expect(page.getByRole("button", { name: "reconnect cadre" })).toBeVisible();
});

/**
 * The switcher's own menu in a relay workspace, after the inversion.
 *
 * `permissions for …` is no longer here — it is a *project*-scoped action, so it went down onto the
 * project heading's `⋯` with `Share…` and health, and is asserted in the test below. What is left
 * here is what belongs to a machine or to the workspace, which is the half this scenario opens on.
 */
test("the machine switcher carries the roster and new workspace in a relay workspace", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-machine-menu");

  // The roster, one row per machine, each stating its liveness in a word. The ONLINE / OFFLINE
  // headings the chat list used to stack are gone: eleven rows under two headings is a heavier
  // structure than eleven rows that each say where they stand.
  const studio = page.getByRole("menuitemradio", { name: "show Studio Workstation" });
  await expect(studio).toBeVisible();
  await expect(studio).toContainText("online");
  await expect(page.getByRole("menuitemradio", { name: "show Travel Laptop" })).toBeVisible();

  await expect(page.getByRole("menuitem", { name: "new workspace" })).toBeVisible();
  // "Add checkout..." is gone: the path is chosen per session now, so a checkout with no session to
  // run in it is a registration nobody asked for. See `OrgDialogs.tsx`.
  await expect(page.getByRole("menuitem", { name: "add checkout" })).toHaveCount(0);
});

/**
 * Permissions, at their new address.
 *
 * The claim is unchanged and is still the one worth keeping: one org project checked out on two
 * machines yields **one item per machine**, named after the machine rather than guessing which
 * checkout was meant. Only the surface moved — from the retired project switcher onto the heading
 * that is now the project — and the item is still reachable from the sidebar in one gesture.
 *
 * Read on the heading rather than in the machine menu because it is a fact about the project: both
 * items are there while the list is scoped to Studio, because the *project* spans both boxes even
 * though the list shows one of them.
 */
test("a project's menu reaches the permissions of every machine it is checked out on", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");

  await page.getByRole("button", { name: "actions for cadre" }).click();
  await expect(page.getByRole("menuitem", { name: "permissions for Studio Workstation" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "permissions for Travel Laptop" })).toBeVisible();
});

/**
 * The three kinds of entry, each with a heading of its own.
 *
 * This used to read them off the project switcher's menu, which is where they were *chosen*. Nothing
 * chooses a project now — `activeProjectKey` is derived from the focused tab — so the surface that
 * has to distinguish a registered project from a directory nobody registered from the pathless
 * catch-all is the list itself, and that is where the claim moves rather than being dropped.
 *
 * The inferred one's path comes with it, onto the card. That is the one fact the old menu row carried
 * that a name alone cannot: two same-named directories are told apart by where they are.
 */
test("the chat list gives registered, inferred and pathless entries their own headings", async ({ page }) => {
  await gotoScenario(page, "sidebar-default");

  const headings = page.getByRole("region", { name: "chats" }).getByRole("heading", { level: 3 });
  await expect(headings.filter({ hasText: /^cadre$/ })).toHaveCount(1);
  await expect(headings.filter({ hasText: /^api$/ })).toHaveCount(1);
  await expect(headings.filter({ hasText: "Not in project" })).toHaveCount(1);

  // The directory nobody registered says where it is, on the card - the one place a path is shown.
  // Hovered: a click on the name folds the project, and the card opens on rest.
  await headings.filter({ hasText: /^api$/ }).locator("[data-project-fold]").hover();
  await expect(page.getByRole("dialog")).toContainText("D:/scratch/api");
});

/**
 * One org project on two machines, read the way the new scope chain reads it.
 *
 * The old claim was "one entry with both hosts under it" - both machines' sessions listed at once,
 * under host headings inside the project. That is exactly what the inversion trades away: the machine
 * is single-select, so a project spanning two boxes is seen **one box at a time**. The entry is still
 * one entry, which is the half worth keeping, and this asserts it by switching: the same heading holds
 * a different machine's sessions rather than a second heading appearing beside it.
 */
test("one org project spanning two machines is one heading, one machine at a time", async ({ page }) => {
  await gotoScenario(page, "sidebar-org-project");

  const chats = page.getByRole("region", { name: "chats" });
  const cadre = chats.getByRole("heading", { level: 3 }).filter({ hasText: /^cadre$/ });
  await expect(cadre).toHaveCount(1);
  await expect(chats.getByRole("button", { name: /^open session .*Fix the transport race/ })).toBeVisible();
  // The laptop's checkout of the same project is not on screen: it is a machine away, not a heading away.
  await expect(chats.getByRole("button", { name: /^open session .*Port the CLI smoke test/ })).toHaveCount(0);
  // The other workspace's project is out of scope entirely - and that has nothing to do with the
  // machine, so it must stay out of scope after the switch below as well.
  await expect(chats.getByText("Side quest")).toHaveCount(0);

  await page.getByLabel("Switch machine").click();
  await page.getByRole("menuitemradio", { name: "show Travel Laptop" }).click();

  // Still one heading, still called `cadre` - and now holding the other checkout's session.
  await expect(cadre).toHaveCount(1);
  await expect(chats.getByRole("button", { name: /^open session .*Port the CLI smoke test/ })).toBeVisible();
  await expect(chats.getByRole("button", { name: /^open session .*Fix the transport race/ })).toHaveCount(0);
  await expect(chats.getByText("Side quest")).toHaveCount(0);
});

/*
  `an unregistered directory scopes the window like a project` is **deleted**, not re-pointed.

  Its subject was the mechanism this design removes: choosing an entry in the top switcher narrowed
  the chat list to it, and an unregistered directory did that as well as a registered project did.
  Nothing selects a project any more - `activeProjectKey` is derived from the focused editor tab -
  so there is no window for a directory to scope, and any rewrite of the assertions would have been a
  new test wearing the old name.

  What survived of it is the half that was never about scoping: an unregistered directory is named
  after its folder and its path is reachable. That is asserted above, on the heading and the card.
*/

test("transport p2p scenario shows privacy indicator", async ({ page }) => {
  await gotoScenario(page, "transport-p2p");
  await openConnectionPage(page);
  await expect(page.getByLabel("transport")).toContainText("P2P");
  await expect(page.getByText("relay-only")).toBeVisible();
});

/**
 * What a mirror tells its reader, asserted on the surfaces that ship.
 *
 * This used to open with `getByLabel(/read-only/i)` - a badge drawn by `SessionSidebar`, which no
 * shipping surface mounted. The badge is gone with that component and is deliberately not re-homed:
 * `ChatList`, the list the app really renders, carries "no badge of any kind" by an explicit
 * decision. So the two facts a reader needs are the two the pane states, and they are both here.
 */
test("an occupied session locks the composer with explicit actions, and asks before it stops the process", async ({ page }) => {
  await gotoScenario(page, "occupied-session");
  // The composer is drawn and locked, not replaced by a notice.
  await expect(page.getByRole("textbox", { name: "Message" })).toBeDisabled();
  // One control. The view bar used to carry a second take-over beside its own copy of the
  // explanation, and the two read as two warnings; now the line over the composer is the only
  // place either is said, so a loose /take over/i has exactly one thing to match - and it is the
  // line itself, naming the pid, because CADRE knows which process it is about to end.
  await expect(page.getByRole("button", { name: /take over/i })).toHaveCount(1);
  const region = page.getByRole("button", { name: "Take over", exact: true });
  await expect(region).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Fork chat", exact: true })).toBeVisible();
  // Nothing is stopped without asking. The dialog carries the cwd and the caveat the line left out.
  await region.click();
  const dialog = page.getByRole("dialog", { name: "Take over this conversation?" });
  await expect(dialog).toContainText(/claude\.exe, process 4821, working in \/home\/dev\/acme/i);
  await expect(dialog).toContainText(/finish what it is writing and exit/i);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("note", { name: "terminal unavailable" })).toHaveCount(0);
});

/**
 * The mirrored-session ownership rule, measured on both sides of the fact that decides it.
 *
 * A transcript on disk records no identity for whoever typed, so these turns carry no author at
 * all. The session says whose they are: a conversation CADRE is not executing, **on this machine**,
 * was typed by the reader; the same session read from another machine was not. Geometry, because "right"
 * and "left" is the entire claim - and the same transcript is used for both, so nothing but the
 * session can be producing the difference.
 */
test("a mirror typed at this machine puts the reader's turns on the right", async ({ page }) => {
  await gotoScenario(page, "mirror-local-turns");
  const viewport = page.getByLabel("transcript");
  const turn = bubbleOf(viewport.getByText("Fix it and add the regression."));
  const [turnBox, column] = await Promise.all([turn.boundingBox(), columnOf(viewport)]);

  expect(column.right - (turnBox!.x + turnBox!.width)).toBeLessThan(EDGE_SLACK);
  expect(turnBox!.x).toBeGreaterThan(column.left + column.width / 2);
  // No label: the side already says whose it is, and there is no name to show anyway.
  await expect(viewport.getByText("human", { exact: true })).toHaveCount(0);
});

/**
 * **The side no longer says whose a turn is; the fill does.**
 *
 * This asserted `x - left < EDGE_SLACK` — an unclaimed turn on the *left*. Every human turn is on
 * the right now, whoever typed it, because "left" was carrying three meanings at once in a session
 * with more than two participants: another person, an unattributed human, and the agent. So the
 * claim moves to the thing that still distinguishes them, which is the fill: `bg-primary/25` is
 * somebody else's turn, the solid `bg-primary` is the reader's.
 *
 * Asserted against the sibling scenario's bubble rather than against a colour literal, because the
 * two fills are theme-derived and a literal here would pin one of the six themes.
 */
test("a mirror from another machine is not drawn as the reader's own", async ({ page }) => {
  await gotoScenario(page, "mirror-remote-turns");
  const viewport = page.getByLabel("transcript");
  const theirs = bubbleOf(viewport.getByText("Fix it and add the regression."));
  const [theirsBox, column, theirsFill] = await Promise.all([
    theirs.boundingBox(),
    columnOf(viewport),
    theirs.evaluate((el) => getComputedStyle(el).backgroundColor),
  ]);
  // On the right like every human turn...
  expect(column.right - (theirsBox!.x + theirsBox!.width)).toBeLessThan(EDGE_SLACK);

  // ...and drawn in a different fill from the same turn in a session this machine is driving.
  await gotoScenario(page, "mirror-local-turns");
  const mineFill = await bubbleOf(page.getByLabel("transcript").getByText("Fix it and add the regression."))
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(theirsFill).not.toBe(mineFill);
});

/**
 * A long typed prompt is drawn **whole** (#1078, the owner: "always show full user prompt").
 *
 * What this replaces asserted the opposite - a preview, a control, and that expanding moved
 * nothing - so the parts worth keeping are kept: the turn is still on the right, still inside the
 * measure, and its whole text is on screen with no control anywhere near it. The test that named
 * the removed feature is gone rather than rewritten, because "there is no toggle" is one assertion
 * and the interesting claim is that the *last words* of a 600-character prompt are on screen.
 */
test("a long prompt is drawn in full, with no control to reveal it", async ({ page }) => {
  await gotoScenario(page, "long-prompt");
  const viewport = page.getByLabel("transcript");
  /**
   * By `data-turn`, not by its opening words. The prompt begins "1. ", so CommonMark reads it as an
   * ordered list and the "1." becomes a *marker* rather than text - a text locator would miss it.
   */
  const bubble = viewport.locator("[data-turn=user]").filter({ hasText: "we should only show the files" });

  // No control of either name, on any turn: the whole feature is gone, not merely defaulted off.
  await expect(page.getByRole("button", { name: /show the whole prompt/i })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show less" })).toHaveCount(0);

  // The end of the turn, which only the *last* of the prompt's five numbered points reaches. A
  // truncated or re-clamped render would keep the opening and drop this.
  await expect(viewport.getByText(/every single time/)).toBeVisible();
  await expect(viewport.getByText(/however long it runs\./)).toBeVisible();
  expect(await bubble.innerText()).not.toContain("…");

  // Still the reader's own turn, on the right and inside the column, however tall it grows.
  const box = (await bubble.boundingBox())!;
  const column = await columnOf(viewport);
  expect(column.right - (box.x + box.width)).toBeLessThan(EDGE_SLACK);
  expect(box.x).toBeGreaterThanOrEqual(column.left - EDGE_SLACK);

  // And the agent's reply below it - longer still - is drawn in full as it always was.
  await expect(viewport.getByText(/The prompt above is the third one, folded\./)).toBeVisible();
});

/**
 * The measure does not move when the webfonts land.
 *
 * The cause of #38, fenced where it cannot hide. The failure above only reproduced when the
 * collapsed bubble happened to be measured before the font swap, which is a race: on a warm cache
 * the assertion passes with the bug fully present, which is exactly how `max-w-[min(75ch,80%)]`
 * survived review. So this holds the font files until the transcript has been measured once, then
 * releases them and measures the same element again. `ch` fails it by 63px every run; a measure
 * that does not read glyph metrics cannot.
 *
 * Every bubble is checked, not only the prompt under test: `MEASURE` is one shared constant, so a
 * regression reaching the agent's side alone would still be the same bug.
 */
test("the transcript's measure survives the webfont swap", async ({ page }) => {
  let released = false;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = () => {
      released = true;
      resolve();
    };
  });
  // Held, not delayed by a timer: a slow runner would outlast any delay worth waiting for, and the
  // test would then pass without ever having seen the fallback face - green for the wrong reason.
  await page.route(/\.(?:woff2?|ttf)(?:\?.*)?$/, async (route) => {
    await held;
    await route.continue();
  });

  await gotoScenario(page, "long-prompt");
  const viewport = page.getByLabel("transcript");
  const bubble = viewport.locator("[data-turn=user]").filter({ hasText: "we should only show the files" });
  /**
   * The caps, and a reference `75ch` beside them.
   *
   * The `ch` probe is what stops this passing vacuously. "The width did not change" is only worth
   * asserting if the typographic ground under it *did*, and a font that 404s leaves
   * `document.fonts.status` at `loaded` with every metric still the fallback's - so the probe is
   * the evidence that the swap actually happened, and the caps are the claim.
   */
  const measure = () =>
    page.evaluate(() => {
      const probe = document.createElement("div");
      probe.style.cssText = "position:absolute;visibility:hidden;width:75ch";
      const bubble = document.querySelector<HTMLElement>("[data-turn=user]")!;
      bubble.append(probe);
      const ch75 = probe.getBoundingClientRect().width;
      probe.remove();
      return {
        status: document.fonts.status,
        ch75,
        caps: [...document.querySelectorAll<HTMLElement>("[data-turn]")].map(
          (el) => getComputedStyle(el).maxWidth,
        ),
      };
    });

  try {
    await expect(bubble).toBeVisible();
    const fallback = await measure();
    // The precondition, asserted rather than assumed: if the page ever stops loading a webfont
    // after first paint this test is measuring nothing, and it should say so instead of passing.
    expect(fallback.status).toBe("loading");
    const before = (await bubble.boundingBox())!.width;

    release();
    await page.evaluate(() => document.fonts.ready);
    const loaded = await measure();
    const after = (await bubble.boundingBox())!.width;

    // The ground moved: `75ch` is 525px in the fallback face and 588px in Hanken Grotesk. If this
    // ever stops being true the test below has nothing left to prove and should be re-derived
    // rather than trusted.
    expect(loaded.ch75).not.toBeCloseTo(fallback.ch75, 0);

    // The measure did not. Spelled out rather than only compared to itself: a `max-w-[...]` that
    // Tailwind stopped emitting would compute to `none` in both states and compare equal.
    expect(after).toBeCloseTo(before, 0);
    expect(loaded.caps).toEqual(fallback.caps);
    /*
      The measure is the **pane** now — `calc(100% - 2rem)` — rather than 75 characters resolved to
      588px, so it is immune to the font swap by construction instead of by arithmetic done
      carefully in one typographic context. The claim above is unchanged and this is still worth
      pinning for the reason it always was: a `max-w-[...]` Tailwind stopped emitting would compute
      to `none` in both states and compare equal, so "it did not move" needs a value beside it.

      The `75ch` probe above stays as well. It no longer has anything to do with the measure, and
      that is exactly why it is still the right precondition: it is the evidence the typographic
      ground moved at all, which is what stops this passing vacuously.
    */
    /*
      `100%`, and the gutter it replaced moved rather than vanished. `MEASURE` used to carry
      `calc(100% - 2rem)` — the margin *and* the cap in one place — and the round work put the margin
      on the scroll box as `padding-inline: max(1rem,5%)`, leaving the cap to say only "no wider than
      the column". Keeping both would have inset the column twice.

      Still the right thing to pin, and for a slightly stronger version of the original reason: a
      `max-w-[...]` Tailwind stopped emitting computes to `none`, which would compare equal across
      the swap and pass this test with the measure gone. `100%` is also font-independent by
      construction rather than by arithmetic, which is what the `ch` it replaced was not.
    */
    expect(new Set(loaded.caps)).toEqual(new Set(["100%"]));
  } finally {
    // Idempotent, and unconditional: a failure above would otherwise leave the route holding a
    // font request while Playwright's own failure screenshot waits on `document.fonts.ready`, and
    // the deadlock would be reported as a timeout instead of as the assertion that broke.
    if (!released) release();
  }
});

test("archived session renders decrypted transcript", async ({ page }) => {
  await gotoScenario(page, "archived-session");
  // `exact`, because the `aria-live` announcer carries the same sentence prefixed with the
  // speaker ("Agent: Archived transcript restored..."). A substring match resolves to both that
  // sr-only status node and the visible paragraph, and strict mode then fails the assertion -
  // but only when it lands while the announcement is still posted, which a fast machine usually
  // misses and a CI runner does not.
  await expect(
    page.getByText("Archived transcript restored from the object store.", { exact: true }),
  ).toBeVisible();
});

test("relay picker shows machine capability chips", async ({ page }) => {
  await gotoScenario(page, "relay-picker");
  await expect(page.getByText("codex").first()).toBeVisible();
});

// #40: with no *active* server this popover used to render a relay-URL / invite-code /
// display-name join form that POSTed to `/enroll/user` - a route the relay does not serve, so the
// only reachable outcome was `enroll failed (404)`. Asserted in a real browser because the form's
// absence is the fix, and the state is reachable in the shipping app: the Machines page of workspace
// settings is offered in every context, so a user on a server who is viewing the local one sees
// exactly this.
test("relay controls name the working path instead of offering a dead join form", async ({ page }) => {
  await gotoScenario(page, "relay-controls-no-workspace");

  await expect(page.getByText("No server for this workspace")).toBeVisible();
  await expect(page.getByText(/pick or add one in the sidebar/i)).toBeVisible();
  // On a server already - repeating the corner's join advice here would be its own lie. Matched
  // case-insensitively so a lowercase rewording cannot slip past the assertion.
  await expect(page.getByText(/join a server/i)).toHaveCount(0);

  await expect(page.getByPlaceholder("invite code")).toHaveCount(0);
  await expect(page.getByPlaceholder("relay url")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Join" })).toHaveCount(0);
});

/**
 * Sign-in goes to a relay this build actually carries, without being asked which.
 *
 * In a real browser rather than jsdom because the value under test is a Vite `define`, and vitest
 * resolves the config in its own mode -- the constant it sees is never the one the dev server
 * bakes in. `officialRelay.test.ts` pins the define per mode; this pins what the define turns into
 * on screen. Both exist because the regression is invisible: an empty define means the dialog
 * opens on the *address box* instead, which looks like a design decision rather than a missing
 * value.
 */
test("sign-in contacts the dev relay this build was served with", async ({ page }) => {
  await gotoScenario(page, "signin-relay-step-dev-default");

  /*
   * The relay being contacted, named on screen. The scenario holds the probe open so this line
   * stays put; answered, it would be replaced by the password form within one request.
   *
   * Derived rather than hardcoded because the env var is the supported override: a distribution
   * that sets CADRE_OFFICIAL_RELAY_URL and then runs the suite would otherwise fail this test for
   * doing exactly what it is meant to do. Unset -- every run today -- this is the dev server's
   * own proxied origin.
   *
   * Port 3000 even though the scenarios server listens on 3100, and that is not a bug: the define
   * is baked from `server.port`, so it names the origin `pnpm dev` serves, which is the origin a
   * developer signs in against. Nothing signs in here -- this scenario's fetch never answers.
   *
   * Matched as a host because that is what the sentence carries: the whole URL would assert the
   * catalog's wording as much as the define.
   */
  const url = new URL(process.env.CADRE_OFFICIAL_RELAY_URL || "http://localhost:3000");
  await expect(page.getByRole("status")).toContainText(url.host);
  // The regression this replaces an assertion about a radio with: with an empty define there is
  // no official screen at all, so the dialog would open on the box instead.
  await expect(page.getByLabel("invite link or address")).toHaveCount(0);
  // And the way out to a relay of one's own is on screen from the first frame, not only once the
  // probe has finished -- a probe that never answers must not be a dead end either.
  await expect(page.getByRole("button", { name: "Use a custom relay" })).toBeVisible();
});

test("relay controls name the rail's join when no server is joined", async ({ page }) => {
  await gotoScenario(page, "relay-controls-signed-out");
  await expect(page.getByText(/not on a server/i)).toBeVisible();
  // The corner, not the foot of the sidebar: the footer's "Sign in" is gone and the one door onto a
  // server is the rail's server button, so advice naming anything else sends the reader nowhere.
  await expect(page.getByText(/join a server from the corner of the rail/i)).toBeVisible();
  await expect(page.getByRole("button", { name: "Join" })).toHaveCount(0);
});

/**
 * The rail answers "what is on the server I am looking at". The scenario joins two servers and
 * connects both, so the second one's workspace exists, is reachable, and still must not be in the
 * stack: it is not a place you can go from here, and a rail that offered it would switch servers
 * under a control that looks like a workspace.
 */
test("the workspace rail lists the active server's workspaces and no other server's", async ({ page }) => {
  await gotoScenario(page, "workspace-rail");
  const rail = page.getByRole("navigation", { name: "workspaces" });
  await expect(rail.getByRole("button", { name: "local workspace" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "Acme" })).toHaveAttribute("aria-current", "true");
  await expect(rail.getByRole("button", { name: "Side", exact: true })).toHaveCount(0);
});

/**
 * The other half of that claim, and the point of the whole round: the corner is what changes which
 * server the rail is showing, and the stack has to swap wholesale when it does. Both directions are
 * asserted - the new server's workspace arrives *and* the old one leaves - because a rail that
 * accumulated both would pass an "is it visible" check while showing two servers at once.
 */
test("switching servers swaps the rail to that server's workspaces", async ({ page }) => {
  await gotoScenario(page, "workspace-rail");
  const rail = page.getByRole("navigation", { name: "workspaces" });
  // By attribute rather than by role: Radix's menu is modal, so once it is open the trigger is
  // `aria-hidden` and unreachable through the a11y tree.
  const corner = page.locator('button[aria-label="servers"]');
  await corner.click();

  await page.getByRole("menuitemradio", { name: "switch to side-relay.test (as Side Scenario User)" }).click();

  await expect(rail.getByRole("button", { name: "Side", exact: true })).toHaveAttribute("aria-current", "true");
  await expect(rail.getByRole("button", { name: "Acme" })).toHaveCount(0);
  /*
    The window went with it: switching server lands on that membership's own pinned workspace, so the
    scope the rest of the shell reads has moved too.

    Read off the switcher's tooltip. This used to read `Side Project` - the *project* name - off the
    project switcher's trigger, and there is no project in that box any more; the workspace it is
    scoped to is the first half of the tooltip the line has always carried, and the workspace is the
    thing "landed on that membership's own pinned workspace" was ever about. `^Side\b` rather than a
    substring, because `Side` also names a rail button and a server row on this page.
  */
  await expect(page.getByLabel("Switch machine")).toHaveAccessibleDescription(/^Side\b/);
});

/**
 * The other half of the layout contract, and the half the overflow scenario cannot see: with only
 * a workspace or two, `+` must stay against the last of them rather than drift to the foot of the
 * rail. A `flex-1` on the workspace column is all it takes - the column eats the free space and
 * delivers `+` next to Settings, where it reads as app chrome instead of the end of the workspace
 * list. Invisible in an overflowing rail, where the column is full height either way.
 */
test("a rail with room to spare keeps `+` against the last workspace", async ({ page }) => {
  await gotoScenario(page, "workspace-rail");
  const rail = page.getByRole("navigation", { name: "workspaces" });
  const lastWorkspace = rail.getByRole("button", { name: "Acme" });
  const add = rail.getByRole("button", { name: "add workspace" });
  const settings = rail.getByRole("button", { name: "open settings" });

  const [pinBox, addBox, settingsBox] = await Promise.all([
    lastWorkspace.boundingBox(), add.boundingBox(), settings.boundingBox(),
  ]);

  expect(addBox!.y - (pinBox!.y + pinBox!.height), "`+` drifted away from the last workspace")
    .toBeLessThan(24);
  expect(settingsBox!.y - (addBox!.y + addBox!.height), "`+` sank to the footer")
    .toBeGreaterThan(100);
});

/**
 * The rail's layout contract, which only exists once one server holds more workspaces than fit: `+`
 * is the end of the workspace list, so it has to sit under them and stay there while they scroll,
 * and the server/settings footer has to stay pinned to the floor beneath it. Geometry is the
 * assertion because the defect this guards is geometric - `+` lived *inside* the scroll region and
 * slid out of reach, and a `flex-1` on the workspace column later shoved it down beside Settings.
 * Both render fine with any number that happen to fit, which is why the scenario overflows on purpose.
 */
test("an overflowing rail scrolls its workspaces under a fixed `+` and footer", async ({ page }) => {
  await gotoScenario(page, "workspace-rail-overflow");
  const rail = page.getByRole("navigation", { name: "workspaces" });
  const pins = rail.locator("div.overflow-y-auto");
  const add = rail.getByRole("button", { name: "add workspace" });
  const settings = rail.getByRole("button", { name: "open settings" });

  await expect(add).toBeVisible();
  const overflow = await pins.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(overflow, "the scenario's workspaces all fit, so it proves nothing about overflow").toBeGreaterThan(0);

  const box = async (locator: typeof add) => (await locator.boundingBox())!;
  const [railBox, pinsBox, addBox, settingsBox] = await Promise.all([
    box(rail), box(pins), box(add), box(settings),
  ]);

  expect(addBox.y, "`+` overlaps the workspace column instead of following it")
    .toBeGreaterThanOrEqual(pinsBox.y + pinsBox.height - 1);
  expect(settingsBox.y, "the footer is not below `+`").toBeGreaterThan(addBox.y + addBox.height);
  expect(
    railBox.y + railBox.height - (settingsBox.y + settingsBox.height),
    "the footer floated off the bottom of the rail",
  ).toBeLessThan(20);

  // The workspaces move; `+` does not. Anything else means it is still riding the scroll region.
  await pins.evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const firstWorkspace = rail.getByRole("button", { name: "Team 1", exact: true });
  await expect
    .poll(async () => (await firstWorkspace.boundingBox())!.y, { message: "the workspace column did not scroll" })
    .toBeLessThan(pinsBox.y);
  expect((await add.boundingBox())!.y, "`+` scrolled away with the workspaces").toBeCloseTo(addBox.y, 0);
});

/**
 * The switcher, on the case that motivated it (#194): two of your identities on one server. Before
 * contexts were keyed by membership, `relay.test` named one identity, so the second was unreachable
 * - the row could not exist, and selecting it would have reconnected as the first. It survives the
 * rename because a server is a membership, not a host: two rows can share a `relayUrl`.
 *
 * The assertion is what the *window* is scoped to afterwards, not what the menu said: the corner's
 * initial and tooltip come from the active context's membership, and the workspace marked
 * `aria-current` in the rail comes from the new scope. Both have to move together, or the shell is
 * showing one identity's workspaces under another's name.
 */
test("the switcher moves between two identities on the same server", async ({ page }) => {
  await gotoScenario(page, "server-switcher");
  // Located by attribute rather than by role: Radix's menu is modal, so while it is open everything
  // outside it - the trigger included - is `aria-hidden` and unreachable through the a11y tree.
  const corner = page.locator('button[aria-label="servers"]');
  await expect(corner).toHaveText("S");

  // Host first on both rows, because a row names a server now - so the host is what repeats here and
  // the identity under it is what tells the two apart.
  const mine = page.getByRole("menuitemradio", { name: "switch to relay.test (as Scenario User)" });
  const theirs = page.getByRole("menuitemradio", { name: "switch to relay.test (as Wilhelmina Featherstonehaugh)" });
  // The current one is announced as checked rather than only coloured.
  await expect(mine).toHaveAttribute("aria-checked", "true");
  await expect(theirs).toHaveAttribute("aria-checked", "false");

  await theirs.click();

  // Where you are now, both halves of it.
  await expect(corner).toHaveText("W");
  await expect(corner).toHaveAttribute("title", "relay.test · Wilhelmina Featherstonehaugh");
  // And what is on offer there: that membership's own workspace, and *not* the one you came from -
  // gone from the stack rather than merely unselected, because the rail lists one server at a time.
  const rail = page.getByRole("navigation", { name: "workspaces" });
  await expect(rail.getByRole("button", { name: "Review Board" })).toHaveAttribute("aria-current", "true");
  await expect(rail.getByRole("button", { name: "Acme" })).toHaveCount(0);
});

test("multi-human presence shows viewer and turn state", async ({ page }) => {
  // The turn-lock row is an experiment, off by default (Settings › Experiments, #752); the scenario
  // switches it on. The viewers strip is not gated and is asserted the same.
  await gotoScenario(page, "multi-human-presence");

  // The roster is faces on the header now, so what is asserted here is the *sentence* behind them:
  // the strip that used to print these names was `role="status"` and that duty moved with them, so
  // a change that drew the circles and dropped the announcement would otherwise pass.
  await expect(page.getByRole("status", { name: "viewers" }))
    .toContainText("Viewing: Scenario User, Bea, Cal");

  await expect(page.getByText(/Bea holds the keyboard/)).toBeVisible();
  // A countdown, not a wall-clock time: the scenario seeds the lease 9.5 minutes out, and the
  // indicator's own arithmetic is what turns that into "10m left". The value this replaced was
  // `HH:MM` in **UTC**, so every reader outside UTC was shown a lease hours from where it really was.
  await expect(page.getByLabel("turn lease")).toHaveText(/10m left/);

  // The role control and the verified fact are one click deeper than they used to be - that is the
  // trade the header row bought - so this walks the path a person walks rather than asserting they
  // are gone. The reader is the session owner, so Bea's role is a control and not a sentence.
  await page.getByRole("button", { name: "about Bea" }).click();
  await expect(page.getByLabel("role for Bea")).toBeVisible();
  await expect(page.getByText("relay-verified")).toBeVisible();
});

/**
 * The multi-human case, measured rather than eyeballed: in a session with two people the reader's
 * own turns must sit on the opposite side of the transcript from the other human's, and the agent
 * must share the other human's side without sharing their bubble. Geometry is the assertion
 * because that is the whole claim - a class-name check would pass with everything in one column.
 */
test("two humans in one session are drawn on opposite sides, the agent with neither", async ({ page }) => {
  await gotoScenario(page, "multi-human-chat");

  const viewport = page.getByLabel("transcript");
  const mine = bubbleOf(viewport.getByText("Take the second one."));
  const theirs = bubbleOf(viewport.getByText("That matches what I saw on the laptop yesterday."));
  const agent = bubbleOf(viewport.getByText(/Moving the acknowledgement/));

  const [mineBox, theirsBox, agentBox, column] = await Promise.all([
    mine.boundingBox(),
    theirs.boundingBox(),
    agent.boundingBox(),
    columnOf(viewport),
  ]);

  // Edges, not the midpoint: "starts past the centre" is only true of a bubble narrower than half
  // the pane, so it would stop meaning anything the moment someone types a long message.
  const { left, right } = column;
  /*
    **Both humans on the right, the agent on the left** — which is a change of what a side means.

    It used to be mine-right / theirs-left, and that reading does not survive a session with more
    than two participants in it: "left" was the other human, an unattributed human *and* the agent at
    once, so the one cue a reader takes in without reading distinguished nothing. Position now says
    exactly one thing — right is a human — and who the human is comes from the name above the bubble
    and the fill behind it, which are the two channels that can carry more than two values.
  */
  expect(right - (mineBox!.x + mineBox!.width)).toBeLessThan(EDGE_SLACK);
  expect(right - (theirsBox!.x + theirsBox!.width)).toBeLessThan(EDGE_SLACK);
  // The agent keeps the left gutter, which is what the humans are now distinguished *from*.
  expect(agentBox!.x - left).toBeLessThan(EDGE_SLACK);
  expect(mineBox!.x).toBeGreaterThan(agentBox!.x);
  // ...and nothing spans the pane, or "sides" would mean nothing. Every bubble, not just one.
  for (const box of [mineBox!, theirsBox!, agentBox!]) {
    expect(box.width).toBeLessThan(column.width * 0.9);
  }

  /*
    **Both humans named on screen**, where this used to assert only the other one.

    The reader's own turn went unlabelled because its side said whose it was. With every human turn in
    one column that is no longer true, so the name is the only thing identifying a speaker — and the
    reader's own label is **"You"**, not the name the turn was sent under. That reversal is deliberate
    (`humanSpeaker`): the name on a local turn is whatever this install happened to be called when it
    sent it, and for most people that is a random id, so a transcript that named the reader `Ada` would
    be naming them a handle they never chose. The fixture still sends `Ada` on those two turns, which is
    what makes this assertion able to fail: a label that went back to reading the name would come back
    as `Ada` here.

    `:not(.sr-only)` still matters: every turn carries its speaker for a linear reading (see
    `e2e/a11y.spec.ts`), and a bare `getByText` counts those hidden labels too.
  */
  const named = await viewport.locator("[data-turn-speaker]:not(.sr-only)").allTextContents();
  expect(new Set(named)).toEqual(new Set(["You", "Bea"]));

  /*
    Same side as the agent, different bubble — and what says so has **changed sides**.

    The history is worth keeping because it is three designs deep. This first read the *border*
    colour, because the two left-hand bubbles were `bg-background` and `bg-muted` and the runtime
    themes collapse muted/accent/card onto one surface value, leaving the outline to carry it. The
    outlines went, and it became a claim about three distinct *fills* — the other human a 25%
    `primary` tint, the agent a neutral `accent` wash, the reader's own turn solid `primary` —
    composited onto the pane, because two of the three were translucent and `rgba(a, 0.08)` and
    `rgba(b, 0.25)` are different strings however close their pixels land.

    The round work removed the agent's fill entirely (requirement 3): an agent reply is most of what
    a conversation *is*, so filling it drew a box round "the content" and left the short human turns
    competing with it. So the claim is now sharper rather than weaker, and it is two claims:

    - the two **humans** still have distinct fills, held apart composited, for exactly the reason
      above — that comparison caught a 15% tint separating from its neighbour by 11/255 in Warm
      Refined, and nothing about it has stopped being true;
    - the **agent** has *no* fill, which is the thing that now distinguishes it. Asserted rather than
      merely not-asserted: a bubble creeping back onto the agent's side is precisely the regression
      this design is a decision against, and it would otherwise be invisible here.
  */
  const paintOf = (locator: typeof mine) =>
    locator.evaluate((el) => {
      const parse = (value: string) => (value.match(/[\d.]+/g) ?? []).map(Number);
      const own = parse(getComputedStyle(el).backgroundColor);
      // The first ancestor that actually paints, which is what a translucent bubble composites onto.
      let behind: number[] = [255, 255, 255, 1];
      for (let node = el.parentElement; node; node = node.parentElement) {
        const candidate = parse(getComputedStyle(node).backgroundColor);
        if ((candidate[3] ?? 1) === 1 && candidate.length >= 3) { behind = candidate; break; }
      }
      const alpha = own.length > 3 ? own[3]! : 1;
      return {
        declared: getComputedStyle(el).backgroundColor,
        composited: [0, 1, 2].map((i) => Math.round(own[i]! * alpha + behind[i]! * (1 - alpha))),
      };
    });
  const [minePaint, theirsPaint, agentPaint] = await Promise.all([paintOf(mine), paintOf(theirs), paintOf(agent)]);
  const declared = [minePaint.declared, theirsPaint.declared];
  expect(new Set(declared).size, declared.join(" / ")).toBe(2);
  // Neither human's may be transparent: a dropped `color-mix()` reads as a distinct value here
  // (`rgba(0, 0, 0, 0)`) and would sail through the comparison above.
  for (const fill of declared) expect(fill).not.toBe("rgba(0, 0, 0, 0)");
  // The agent's *is* transparent, and that is the design rather than a dropped rule.
  expect(agentPaint.declared).toBe("rgba(0, 0, 0, 0)");
  // 20 of 255 in the widest channel: below the 21 the weakest built-in pair measures, above the 18
  // the rejected 15% tint reached, so it fails on a regression towards each other without pinning
  // the exact strengths.
  const humanDelta = Math.max(
    ...minePaint.composited.map((v, k) => Math.abs(v - theirsPaint.composited[k]!)),
  );
  expect(
    humanDelta,
    `mine rgb(${minePaint.composited}) vs theirs rgb(${theirsPaint.composited})`,
  ).toBeGreaterThanOrEqual(20);

  // Tool machinery stays monospace on the agent's side rather than becoming speech. Behind the
  // round's fold now, so it has to be opened before it can be measured.
  await openTheWork(page);
  const centre = left + column.width / 2;
  const tool = page.locator('[data-tool-call="Read"]').first();
  await expect(tool).toBeVisible();
  const toolBox = (await tool.boundingBox())!;
  expect(toolBox.x).toBeLessThan(centre);

  // A machinery row is still on screen, and its payload is still *reachable* - a pass before last
  // dropped every detail on the floor, and this is what guards against that.
  //
  // `compacting` keeps the vendor's own phase in a tool-style activity header. Its payload is
  // mounted when opened, and one click brings it into the machinery column.
  //
  // **Its left edge, where this used to assert its centre.** The row was drawn centred in the pane
  // until the machinery rows moved into the tool column - see `e2e/log-row-alignment.spec.ts`. The
  // centre reading survived the move almost intact (measured 658 against a column centre of 654,
  // the four pixels being half the `ml-2`), which is exactly why it is the wrong thing to measure:
  // a row spanning the column has a centre near the column's whether or not it is centred *on* it.
  //
  // Both activity and tool headers hang their icons on the prose's padded edge (#1094).
  const status = viewport.getByRole("button", { name: "Info: compacting", exact: true });
  await expect(status).toBeVisible();
  const statusBox = (await status.locator("[data-log-icon]").boundingBox())!;
  const runIcon = (await tool.locator("button svg").first().boundingBox())!;
  expect(Math.abs(statusBox.x - runIcon.x)).toBeLessThanOrEqual(1);

  const detail = viewport.getByText(/Dropped 12 tool results/);
  await expect(detail).toBeHidden();
  await status.click();
  await expect(detail).toBeVisible();

  // The turn's three thinking statuses are one block with one header, and the reasoning reads as
  // quiet grey text under it rather than sitting behind an arrow. A regression here is not subtle:
  // it is three status lines shoved between two turns, which is the wall this bounds.
  const thinkingHeader = viewport.locator("[aria-expanded]").filter({ hasText: "Thinking" });
  await expect(thinkingHeader).toHaveCount(1);
  await expect(thinkingHeader.getByText("3 steps")).toBeVisible();
  // The first line is on screen, which is the whole point of dropping the arrow.
  await expect(viewport.getByText(/keep a pending window/)).toBeVisible();

  // Bounded, though - measured rather than asserted from the class name, because a clamp that a
  // stylesheet change stopped applying keeps the class and stops clipping. `scrollHeight` past
  // `clientHeight` is the direct statement that content is being withheld.
  /*
    Reached through the header's own `aria-controls`, not through `[aria-expanded] + div`.

    That sibling selector used to be unambiguous and is not any more: `SpeakerName` wraps a
    *visible* speaker heading in a `UserCard`, whose Radix `PopoverTrigger` carries `aria-expanded`
    and is immediately followed by that person's bubble (#472). So in a two-human transcript the
    selector resolved to two elements - the other human's bubble and this body - and Playwright's
    strict mode refused, correctly. The second element is intended: the heading opens a profile
    card, which is the feature.

    `aria-controls` is the relation `ThinkingPart` itself declares between the button and the block
    it clamps (`transcript/parts.tsx`), so this asks for exactly the element the product says the
    header governs rather than for whatever happens to sit next to it. `thinkingHeader` is already
    pinned to one match above, and `useId()` produces ids containing `:`, hence the attribute
    selector rather than `#id`.
  */
  const thinkingBodyId = await thinkingHeader.getAttribute("aria-controls");
  /*
    A thrown guard rather than `expect(...).toBeTruthy()`, because that does not narrow `string |
    null` - so a missing attribute would build `[id="null"]` and go looking for whatever happens to
    carry that id. Raised by an independent review.
  */
  if (thinkingBodyId === null || thinkingBodyId === "") {
    throw new Error("the Thinking header should name the block it clamps through aria-controls");
  }
  const thinkingBody = viewport.locator(`[id="${thinkingBodyId}"]`);
  await expect(thinkingBody).toHaveCount(1);
  const clamped = (await thinkingBody.boundingBox())!;
  const withheld = await thinkingBody.evaluate((el) => el.scrollHeight - el.clientHeight);
  expect(withheld).toBeGreaterThan(0);

  // …and reachable: the reader who wants the rest clicks once and gets all of it, in order.
  await thinkingHeader.click();
  await expect(viewport.getByText(/hold the frame until the peer/)).toBeVisible();
  const expanded = (await thinkingBody.boundingBox())!;
  expect(expanded.height).toBeGreaterThan(clamped.height);
  expect(await thinkingBody.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  await thinkingHeader.click();

  // Nothing runs off the side of its own box. The fixture's tool output ends in an unbroken
  // 80-character path, which is exactly what a part that lost `break-words` when the viewport
  // stopped supplying it would push past the edge. Checked per element rather than on the viewport
  // alone: the boxes clip their own overflow, so a clipped line never reaches the viewport's
  // `scrollWidth` and a top-level check stays green while text is being cut off inside.
  const overflowing = () =>
    viewport.evaluate((root) =>
      [root, ...root.querySelectorAll<HTMLElement>("*")]
        // `sr-only` is a 1px box that clips its text on purpose - that is what makes it invisible -
        // so it overflows by construction and says nothing about layout.
        .filter((node) => !node.classList.contains("sr-only"))
        /*
          And so does a row that ends in an ellipsis. A collapsed tool preview is one row per line
          by design - three lines, whatever length they are - so `scrollWidth > clientWidth` is the
          feature rather than the defect there, exactly as it is for `sr-only`.

          Filtered on the *declaration* rather than on a class name: `text-overflow: ellipsis` is
          the box saying "I cut on purpose", which is the property this check wants to exempt, and
          it cannot drift the way a class list can. Everything without it is still held to the rule
          - which is the case this test was written for, a part that lost `break-words` when the
          viewport stopped supplying it and pushed an 80-character path past the edge.
        */
        .filter((node) => getComputedStyle(node).textOverflow !== "ellipsis")
        .filter((node) => node.scrollWidth > node.clientWidth + 1)
        .map((node) => `${node.tagName}.${node.className}`),
    );
  expect(await overflowing()).toEqual([]);
  // Again narrow, which is where the gutter is worth the least and therefore worth checking.
  await page.setViewportSize({ width: 520, height: 800 });
  expect(await overflowing()).toEqual([]);
  const narrowBox = (await viewport.boundingBox())!;
  const narrowAgent = (await agent.boundingBox())!;
  /*
    A gutter survives, stated in pixels rather than as a fraction.

    This was `<= 85%` of the pane, from the measure's old `80%` arm. The measure is the pane less a
    fixed `2rem` now, so at 520px a bubble is legitimately ~88% of it and a proportional bound says
    nothing about what the gutter is *for*: leaving an edge the eye can tell "mine" from "theirs"
    by. That is a distance, so it is asserted as one - and a fixed gutter is exactly the thing a
    percentage would stop pinning as the pane grows.
  */
  expect(narrowBox.width - narrowAgent.width).toBeGreaterThanOrEqual(24);
});

test("local boot is usable with no server joined and no login gate", async ({ page }) => {
  await gotoScenario(page, "local-boot");

  // The gate is open: no login overlay, and the editor part is mounted.
  await expect(page.getByLabel("relay sign-in required")).toHaveCount(0);
  await expect(page.getByLabel("daemon unavailable")).toHaveCount(0);
  await expect(page.locator("[data-workbench-part='editor'] .part")).toBeVisible();

  // One synthesized host, named in the switcher that scopes the list to it, and the local session
  // listed under the project it runs in - no "Unknown machine" anywhere.
  const chats = page.getByLabel("chats", { exact: true });
  await expect(chats).toBeVisible();
  await expect(page.getByLabel("Switch machine")).toContainText("This machine");
  await expect(chats.getByRole("heading", { level: 3 }).filter({ hasText: /^cadre$/ })).toHaveCount(1);
  await expect(chats.getByRole("button", { name: /open session/i }).first()).toBeVisible();
  await expect(chats.getByText("Unknown machine")).toHaveCount(0);
  // The complaint this redesign fixes: a row shows a title, never the working directory.
  await expect(chats.getByText(/C:[\\/]/)).toHaveCount(0);

  // The two ways *onto* a server both render at zero servers, which is the defect this round started
  // from - they used to appear only once you had arrived, so nobody could.
  await expect(page.getByRole("button", { name: "sign in" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "servers" })).toBeVisible();
  await expect(page.getByRole("button", { name: "add workspace" })).toBeVisible();

  const bar = await openConnectionPage(page);
  await expect(page.getByLabel("transport")).toContainText("Direct");
  // §7.2: local mode's endpoint is the daemon, and the connection page keeps naming it.
  await expect(bar.getByText("ws://127.0.0.1:7878", { exact: true })).toBeVisible();
  // Nor does it call the local context unjoined: there is nothing to join to run it.
  await expect(bar.getByText("not joined", { exact: true })).toHaveCount(0);
});

/**
 * The desktop as the local-only release ships it: remote workspaces are an experiment, off, so the
 * rail is this machine and Settings - no server corner, no `+`, nothing that leads to a sign-in.
 */
test("local-only shows no way onto a server", async ({ page }) => {
  await gotoScenario(page, "local-only");
  const rail = page.getByRole("navigation", { name: "workspaces" });
  await expect(rail.getByRole("button", { name: "local workspace" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "open settings" })).toBeVisible();
  await expect(rail.getByRole("button", { name: "servers" })).toHaveCount(0);
  await expect(rail.getByRole("button", { name: "add workspace" })).toHaveCount(0);
});

/**
 * §7.2's label half, in the shell. This read `daemonUrl` from every context, so it named a local
 * daemon beside a chat list grouped by two *remote* machines - the first thing read when a connection
 * is wrong, pointing at a process that is not the one that failed.
 */
test("a relay workspace's connection page names the relay, not the local daemon", async ({ page }) => {
  await gotoScenario(page, "relay-disconnected");
  const bar = await openConnectionPage(page);

  await expect(page.getByRole("status", { name: "connection state" })).toHaveText("Disconnected");
  await expect(bar.getByText("http://relay.test", { exact: true })).toBeVisible();
  await expect(bar.getByText("ws://127.0.0.1:7878", { exact: true })).toHaveCount(0);
  // The server is joined here - the relay was simply never dialled - so nothing says otherwise.
  await expect(bar.getByText("not joined", { exact: true })).toHaveCount(0);
});

/**
 * Leaving a server leaves its context behind (`removeServer` drops the membership and its pins, not
 * the context), and this page is reachable outside the login gate. Naming the daemon here would be
 * the original bug; naming the relay alone would read as a relay that is down.
 */
test("a relay context whose server is gone names the relay and says not joined", async ({ page }) => {
  await gotoScenario(page, "relay-signed-out");
  const bar = await openConnectionPage(page);

  await expect(bar.getByText("http://relay.test", { exact: true })).toBeVisible();
  await expect(bar.getByText("ws://127.0.0.1:7878", { exact: true })).toHaveCount(0);
  await expect(bar.getByText("not joined", { exact: true })).toBeVisible();
});

/**
 * The scenario has no `localDaemon` at all - the web build, and any host with no local process to
 * manage. `cadre up` is not the lesser advice there, it is the only advice that works, so it stays
 * and no Settings route is offered: that section renders nothing without a daemon to manage.
 */
test("no daemon reachable, and none this app can manage, keeps the cadre up hint", async ({ page }) => {
  await gotoScenario(page, "local-daemon-unreachable");

  const panel = page.getByLabel("daemon unavailable");
  await expect(panel).toBeVisible();
  await expect(panel.getByText("No daemon reachable")).toBeVisible();
  const url = panel.getByText("ws://127.0.0.1:7878");
  await expect(url).toBeVisible();
  await expect(url).toHaveClass(/font-mono/);
  await expect(panel.getByText("cadre up")).toBeVisible();
  await expect(panel.getByLabel("open daemon settings")).toHaveCount(0);
  // And nothing opened itself over it: there is nothing in Settings to act on here.
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // Not a login problem, and the rail stays interactive outside the overlay.
  await expect(page.getByLabel("relay sign-in required")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "add workspace" })).toBeVisible();
});

test("a failed connect shows the reason verbatim and no cadre up hint", async ({ page }) => {
  await gotoScenario(page, "local-daemon-failed");

  const panel = page.getByLabel("daemon unavailable");
  await expect(panel.getByText("Couldn't connect to the daemon")).toBeVisible();
  await expect(panel.getByText("invalid url scheme")).toBeVisible();
  await expect(panel.getByText("ws://127.0.0.1:7878")).toBeVisible();
  await expect(panel.getByText("cadre up")).toHaveCount(0);
});

/**
 * The one door, over a working local shell.
 *
 * The dialog opening is not the assertion; a `+` that opened an empty box would be the
 * first-run dead end this replaced. What matters is that a user on no server finds
 * something to press.
 */
test("the rail's add button opens the workspace dialog with a way forward", async ({ page }) => {
  await gotoScenario(page, "local-sign-in-modal");

  const dialog = page.getByRole("dialog", { name: "Add a workspace" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: /join a server/i })).toBeVisible();
});

/*
 * The device flow's "browser refused" recovery test (#47) lived here and is gone with the
 * device flow itself: the desktop signs in with a password now, so there is no browser hop to
 * refuse. The server routes remain and the flow returns as a QR / mobile approval in its own
 * issue, which is where that test's replacement belongs -- reinstating it here would be
 * asserting a code path this application no longer has.
 */

test("the Daemon page keeps the local fields and drops the relay toggle", async ({ page }) => {
  await gotoScenario(page, "local-relay-ui-absent");

  // A caller asking for the retired `connection` still lands here — the alias `normalizeSection`
  // keeps (design 2026-09-06 §3), asserted through the scenario that passes it.
  await expect(page.locator("[aria-label='settings sections'] [aria-current=page]")).toHaveText("Daemon");
  await expect(page.getByLabel("daemon url")).toBeVisible();
  // The machine's name is not on Engine any more (design 2026-09-07 §D3): it is the daemon's
  // configuration, edited on the General page every machine has -- listed under This machine here.
  await expect(page.getByLabel("default machine name", { exact: true })).toHaveCount(0);
  // And the person's name is gone: it wrote an identity that nothing reads (§D4).
  await expect(page.getByLabel("display name")).toHaveCount(0);
  await expect(page.getByLabel("relay-only (hide IP from peers)")).toHaveCount(0);

  // Through the rail's door to this box's Machine settings, a dialog of its own (owner, 2026-10-20),
  // landing on its General section. `exact`, because the Save button beside the field is "save
  // default machine name" and a substring match resolves to both.
  await page.locator("[aria-label='settings sections'] [data-settings-open-machine]").click();
  const machine = page.locator("[data-cadre-machine-settings]");
  await expect(machine).toBeVisible();
  await expect(machine.getByRole("button", { name: "General", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(machine.getByLabel("default machine name", { exact: true })).toBeVisible();
});

/**
 * The scenario dismisses the Settings dialog the app opened itself, so this is the panel a user
 * sees after closing it.
 *
 * The seam is still additive - Retry is the panel's own - but the terminal hint is gone: where this
 * app can start a daemon, `cadre up` sent the user away from the Start button in the same row.
 */
test("a stopped daemon offers Start in the panel's actions seam", async ({ page }) => {
  await gotoScenario(page, "daemon-stopped");

  const panel = page.getByLabel("daemon unavailable");
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel("retry daemon connection")).toBeVisible();
  await expect(panel.getByText("cadre up")).toHaveCount(0);
  await expect(panel.getByLabel("open daemon settings")).toBeVisible();

  const start = panel.getByLabel("start daemon");
  await expect(start).toBeVisible();
  await expect(start).toBeEnabled();
  await expect(start).toHaveText("Start daemon");
});

/**
 * What the request this shipped for became (design 2026-09-06 D1): a daemonless launch **starts a
 * daemon**, rather than opening Settings so the reader can press Start themselves.
 *
 * Nothing is clicked to reach this state - the scenario only renders the app. The scenario's `start`
 * never resolves, which is what holds the window in the state being asserted; the call itself is
 * recorded, so "it started one by itself" is checked rather than inferred from the copy.
 */
test("a daemonless launch starts a daemon by itself and says so", async ({ page }) => {
  await gotoScenario(page, "daemon-opens-settings");

  const panel = page.getByLabel("engine starting");
  await expect(panel).toBeVisible();
  await expect(panel).toContainText("Starting the engine");
  // The explanation the old panel never gave: what the engine is, and why it outlives the window.
  await expect(panel).toContainText("keeps running after you close this window");
  await expect(panel).toContainText("ws://127.0.0.1:7878");

  // The start really happened, and exactly once.
  const calls = await page.evaluate(() => window.__cadreDaemonCalls ?? []);
  expect(calls.filter((call) => call === "start")).toHaveLength(1);

  // And no Settings dialog over the top of it: the app no longer sends the reader somewhere to
  // press a button it has already pressed.
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Nor the sidebar notice, which would announce the same thing a second time with its own button.
  await expect(page.getByText("The engine on this machine isn't running")).toHaveCount(0);
});

/**
 * The sidebar goes quiet while the engine is down (design 2026-09-06 §D6).
 *
 * All four rows open a page that needs a daemon to answer, so with none running they are four ways
 * to get lost. Refused *reachably* - `aria-disabled` with the reason on the title - rather than
 * removed from the focus order.
 */
test("the workspace nav is inert while no engine is running", async ({ page }) => {
  await gotoScenario(page, "daemon-stopped");

  const search = page.getByRole("button", { name: "Search", exact: true });
  await expect(search).toHaveAttribute("aria-disabled", "true");
  await expect(search).toHaveAccessibleDescription("Not available until the engine is running");
  await search.click({ force: true });
  await expect(page.locator("[data-cadre-workspace-dialog='search']")).toHaveCount(0);

  // The way to change the daemon URL stays open: that is the one thing a failed start needs.
  await expect(page.getByLabel("open settings")).toBeVisible();
});

/**
 * A start in flight replaces the failure panel rather than sitting inside it (design 2026-09-06
 * §5.1).
 *
 * The scenario presses Start and the start never settles. What used to be asserted here was the
 * *button* going disabled and reading "Starting…" - which it still does in Settings › Connection,
 * where `DaemonControls` keeps it and its own unit suite covers it. Over the editor area the whole
 * panel changes instead, because "no daemon reachable" is a description of the previous moment once
 * one is being started.
 */
test("a start in flight replaces the failure panel with one that says so", async ({ page }) => {
  await gotoScenario(page, "daemon-starting");

  await expect(page.getByLabel("engine starting")).toBeVisible();
  await expect(page.getByLabel("daemon unavailable")).toHaveCount(0);
  // No second invitation to do the thing already happening.
  await expect(page.getByLabel("start daemon")).toHaveCount(0);
});

test("a start with no Node reports the engine's reason and hint, and offers no start", async ({ page }) => {
  await gotoScenario(page, "daemon-error-node-missing");

  const failure = page.getByLabel("daemon failure");
  await expect(failure).toContainText("CADRE needs Node.js 22 or newer");
  await expect(failure).toContainText("set CADRE_NODE");
  await expect(page.getByLabel("start daemon")).toHaveCount(0);
});

test("a Node below the gate is refused on open, naming the version found and the one required", async ({ page }) => {
  await gotoScenario(page, "daemon-error-node-too-old");

  // Nothing is clicked: this is the state the window opens in on a machine whose Node is too old.
  const failure = page.getByLabel("daemon failure");
  await expect(failure).toContainText("Found Node v18.20.4");
  await expect(failure).toContainText("CADRE needs Node.js 22 or newer");
  await expect(failure).toContainText("Upgrade to Node.js 22 or newer");
  await expect(page.getByLabel("start daemon")).toHaveCount(0);
});

test("a port held by a stranger names it and offers a port change, never a start", async ({ page }) => {
  await gotoScenario(page, "daemon-error-port-in-use");

  await expect(page.getByLabel("daemon failure")).toContainText("in use by pid 4216 (node.exe)");
  await expect(page.getByLabel("change daemon port")).toBeVisible();
  await expect(page.getByLabel("start daemon")).toHaveCount(0);
  // And Settings did not open itself over the diagnosis: this panel is the only thing that names
  // the offender, carries the log affordances and offers the port change.
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a crash on start shows the log tail inline with the log affordances", async ({ page }) => {
  await gotoScenario(page, "daemon-error-crash-on-start");

  await expect(page.getByLabel("daemon failure")).toContainText("started and then exited (code 1)");
  const tail = page.getByLabel("daemon log tail");
  await expect(tail).toBeVisible();
  await expect(tail).toContainText("FATAL daemon Error: EPERM");
  await expect(page.getByLabel("open daemon log folder")).toBeVisible();
  await expect(page.getByLabel("show full daemon log")).toBeVisible();
});

/*
  Rewritten to the semantics #347 introduced, not to a preference of this change.

  That PR ("let the app stop any daemon, withdrawing adopt-never-kill") deliberately made Stop and
  Restart available for *any* running daemon - `DaemonControls.mirrorStatus` says so in as many
  words, "now that Stop is offered for any daemon", and `status.ts` records that the gate "used to
  require `canStop`". It left this assertion, and the scenario's own description, behind; both said
  no Stop was offered, so `main` was red on a test contradicting the code it tested.

  What survives the rewrite is the half that was never about the buttons: an adopted daemon still has
  to say *where* it came from, because "running, started by something else" is the state a reader
  cannot otherwise account for.
*/
test("an adopted foreground daemon says where it came from, and can still be stopped", async ({ page }) => {
  await gotoScenario(page, "daemon-adopted-foreground");

  const block = page.getByLabel("local daemon");
  await expect(block).toBeVisible();
  await expect(block.getByLabel("daemon state")).toContainText("running");
  // Visible *and* exact. `toHaveText` is satisfied by an element that is present but hidden, so text
  // alone would let the note be styled out of existence while this case stayed green - the same
  // silent loss of disclosure, arriving through CSS rather than through logic.
  const origin = block.getByLabel("daemon origin");
  await expect(origin).toBeVisible();
  await expect(origin)
    .toHaveText("This daemon was started from a terminal (cadre up, pid 61176), which is watching it.");
  // Both, and together: they share one gate (`canOfferStop`), so an assertion on only one of them
  // would keep passing if that gate came back for the other.
  //
  // `toBeEnabled` rather than a count, because a count of 1 is satisfied by a button that is present
  // and unpressable - which is exactly how the withdrawn gating would look if it came back as a
  // `disabled` attribute instead of a missing element.
  await expect(page.getByLabel("stop daemon")).toBeEnabled();
  await expect(page.getByLabel("restart daemon")).toBeEnabled();
});

// Not "the one case Stop is offered" any more — #347 offers it for every running daemon, and the
// case above asserts exactly that. What is still particular to an app-started daemon is the
// *silence*: `daemonOriginNote` returns null when this session started it, so there is no note to
// read, which is the `toHaveCount(0)` below.
test("a daemon this app started offers Stop and names no origin", async ({ page }) => {
  await gotoScenario(page, "daemon-app-started");

  const block = page.getByLabel("local daemon");
  await expect(block.getByLabel("daemon state")).toHaveText("running");
  await expect(block.locator("dt", { hasText: "Process ID" }).locator("+ dd")).toHaveText("61176");
  await expect(block.locator("dt", { hasText: "Port" }).locator("+ dd")).toHaveText("7878");
  // The daemon's own version under its own name, and no Node: `cadred` spawns `claude`/`codex`
  // directly, so `nodeVersion` is the sentinel and the segment is dropped. This used to read
  // `node none (rust cadred 0.0.0)` — cadred's version inside the Node field.
  await expect(block.getByLabel("daemon versions")).toHaveText(`cadred ${APP_VERSION} · protocol ${PROTOCOL_VERSION} - claude, codex`);
  await expect(page.getByLabel("stop daemon")).toBeVisible();
  await expect(page.getByLabel("daemon origin")).toHaveCount(0);
  // Restart travels with Stop. This daemon's protocol matches the app's, which used to be enough
  // to hide the button entirely - the only way to reach a restart was to have a mismatched daemon.
  await expect(page.getByLabel("restart daemon")).toBeVisible();
  await expect(page.getByLabel("daemon protocol skew")).toHaveCount(0);
});

test("protocol skew warns and offers Restart while keeping the connection", async ({ page }) => {
  await gotoScenario(page, "daemon-version-skew");

  await expect(page.getByLabel("daemon protocol skew"))
    .toContainText(`This daemon speaks protocol 0.0.9; the app expects ${PROTOCOL_VERSION}.`);
  await expect(page.getByLabel("restart daemon")).toBeVisible();
  // Kept, not refused: the panel is for a broken connection and this connection is fine.
  await expect(page.getByLabel("daemon unavailable")).toHaveCount(0);
});

test("tool-calls scenario exposes tool inputs and results", async ({ page }) => {
  await gotoScenario(page, "tool-calls");
  // The round has finished, so its calls are folded away. This test is about what a call *shows*,
  // not about the fold — `transcript-rounds.spec.ts` owns that — so open the work first.
  await openTheWork(page);

  // The header names the file without being asked, which is the point of the rewrite: the path
  // used to be reachable only by opening a JSON payload.
  const read = page.locator('[data-tool-call="Read"]').first();
  await expect(read).toContainText("packages/client/src/components/TranscriptView.tsx");

  /*
    **Closed is the header alone now** — requirement 7 of the round work. This used to assert three
    lines of the result on screen and the rest behind a `… +N lines` count; both are gone, because a
    round that greps and edits its way through a refactor makes twenty calls and three rows each is
    sixty rows of machinery between two sentences.

    So the claim moves rather than weakens: neither the result nor the input is on screen before the
    click, and both are after it. Asserting the *absence* first is what stops this passing whether or
    not expanding does anything.
  */
  await expect(read).not.toContainText("currently routes every event through lineFor");
  await expect(read).not.toContainText("file_path");
  await read.getByRole("button").first().click();
  await expect(read).toContainText("file_path");
  await expect(read).toContainText("currently routes every event through lineFor");

  const summarize = page.locator('[data-tool-call="Summarize"]').first();
  await summarize.getByRole("button").first().click();
  await expect(summarize).toContainText('"complete": true');
});

/**
 * Distinct TextMate colour classes, and the colour each one paints.
 *
 * Counting *classes* rather than rendered colours matters: bracket-pair
 * colourisation paints several colours onto spans that are all still `mtk1`, so
 * a colour count alone stays green with the grammars completely dead.
 */
async function tokenClasses(page: import("@playwright/test").Page): Promise<Record<string, string>> {
  return page.evaluate(() => {
    const out: Record<string, string> = {};
    for (const el of document.querySelectorAll(".monaco-editor .view-line [class*='mtk']")) {
      const match = /(?:^|\s)(mtk\d+)(?:\s|$)/.exec(el.className);
      if (match) out[match[1]!] = getComputedStyle(el).color;
    }
    return out;
  });
}

/** The editor's painted background, and the CADRE token it is meant to match. */
async function editorVsAppBackground(page: import("@playwright/test").Page): Promise<[string, string]> {
  // Wait for the thing being measured. The `!` below used to stand in for this, which made the
  // test race the editor's first paint: under full-suite load the element is not there yet,
  // `getComputedStyle(null)` throws, and the failure reads as a type error rather than "too early".
  await page.waitForSelector(".monaco-editor-background", { state: "attached" });
  return page.evaluate(() => {
    const probe = document.createElement("div");
    probe.style.color = getComputedStyle(document.documentElement).getPropertyValue("--background");
    document.body.appendChild(probe);
    const token = getComputedStyle(probe).color;
    probe.remove();
    const painted = getComputedStyle(document.querySelector(".monaco-editor-background")!).backgroundColor;
    return [painted, token] as [string, string];
  });
}

test("editor scenario highlights with TextMate grammars under the CADRE theme", async ({ page }) => {
  await gotoScenario(page, "editor-file");
  await expect(page.locator(".monaco-editor")).toBeVisible();
  await expect(page.getByText("loadBudgets")).toBeVisible();

  // One class would mean the grammars never registered and every token fell back
  // to the editor foreground - which is exactly how this shipped broken once.
  const classes = await tokenClasses(page);
  expect(Object.keys(classes).length).toBeGreaterThanOrEqual(4);
  // Not just "some colours": the light theme's comment green, so a different
  // colouring source cannot satisfy this by accident.
  expect(Object.values(classes)).toContain("rgb(0, 128, 0)");

  const [painted, token] = await editorVsAppBackground(page);
  expect(painted).toBe(token);
});

test("editor scenario follows the dark CADRE background, not Monaco's default", async ({ page }) => {
  await gotoScenario(page, "editor-theme-dark");
  // Prove the app really is in dark mode before comparing anything to it.
  await expect(page.locator("html")).toHaveAttribute("data-mode", "dark");

  const [painted, token] = await editorVsAppBackground(page);
  expect(painted).toBe(token);
  // vs-dark's stock #1e1e1e - a match here means the theme service overrode us.
  expect(painted).not.toBe("rgb(30, 30, 30)");

  const classes = await tokenClasses(page);
  expect(Object.keys(classes).length).toBeGreaterThanOrEqual(4);
  // The dark palette's comment green, distinct from the light theme's.
  expect(Object.values(classes)).toContain("rgb(96, 139, 78)");
});

test("editor dirty tab marks the file tab unsaved", async ({ page }) => {
  // VS Code's own unsaved marker replaces DockTab's dot: the tab gains `.dirty`,
  // and a clean buffer must not have it. See e2e/workbench.spec.ts for why
  // `files.autoSave` has to be `off` for this to be visible at all.
  await gotoScenario(page, "editor-file");
  await expect(page.locator(".tab.dirty")).toHaveCount(0);

  await gotoScenario(page, "editor-dirty-tab");
  await expect(page.getByText("unsaved scenario edit")).toBeVisible();
  await expect(page.locator(".tab.dirty")).toHaveCount(1);
  await expect(page.locator(".tab.dirty")).toContainText("sample.ts");
});

/**
 * Markdown in the transcript.
 *
 * Three properties, and two of them are about what does *not* happen: raw HTML must not become
 * markup, and a link must not take the webview with it. The third is the visible one - agent
 * output is drawn as a document rather than as its source.
 */
test.describe("transcript markdown", () => {
  test("renders an agent turn as markdown rather than as its source", async ({ page }) => {
    await gotoScenario(page, "markdown-transcript");
    const transcript = page.getByLabel("transcript");

    // `h4`/`h5`, not `h2`/`h3`: a chat heading is demoted two levels so a turn cannot claim
    // to be the page title - see the heading ladder in `components/markdown/Markdown.tsx`.
    await expect(transcript.locator("h4", { hasText: "What I found" })).toBeVisible();
    await expect(transcript.locator("h5", { hasText: "Options" })).toBeVisible();
    await expect(transcript.locator("ol li")).toHaveCount(2);
    /*
      Scoped to the **agent's** turn, and that scoping is load-bearing now (#1078). The fixture's
      second human turn also opens a fence, and until the prompt clamp was removed that turn was
      drawn as plain text - so `pre code` matched once, on the agent's block, by accident. With the
      clamp gone both fences are real code blocks and an unscoped locator is a strict-mode
      violation. The claim is about the agent's markdown, so say so.
    */
    await expect(transcript.locator("[data-turn=assistant] pre code")).toContainText("socket.write(frame)");
    await expect(transcript.locator("table tbody tr")).toHaveCount(2);
    await expect(transcript.locator("blockquote")).toContainText("stop being a lie");
    // The defect that started this: an agent bubble reading `forward.ts`, backticks and all.
    await expect(transcript.getByText("`forward.ts`")).toHaveCount(0);
    await expect(transcript.locator("code", { hasText: "forward.ts" }).first()).toBeVisible();
  });

  test("shows embedded HTML as text and never as an element", async ({ page }) => {
    await gotoScenario(page, "markdown-transcript");
    const transcript = page.getByLabel("transcript");
    // Not rendered...
    await expect(transcript.locator("b")).toHaveCount(0);
    // ...and not swallowed either: a refusal the reader cannot see is a different bug.
    await expect(transcript.getByText("<b>markup</b>", { exact: false })).toBeVisible();
  });

  /**
   * Links, and what "opens externally" has to mean to be worth asserting.
   *
   * The weak version of this test checks only that the page did not navigate. A handler that
   * calls `preventDefault()` and forwards nothing passes it - that is a link which silently does
   * nothing, and it looks identical from outside. So every case below reads back the exact URL
   * the platform was handed (`window.__cadreOpenExternal`), and the no-navigation assertions
   * stay as the other half rather than as the whole thing.
   */
  test.describe("markdown links", () => {
    /** Every URL handed to `platform.openExternal`, in order. */
    const opened = (page: Page) => page.evaluate(() => window.__cadreOpenExternal ?? []);

    test("hands the exact URL to the platform, by click, middle click and keyboard alike", async ({ page }) => {
      await gotoScenario(page, "markdown-transcript");
      const before = page.url();
      const popups: string[] = [];
      page.on("popup", (popup) => popups.push(popup.url()));
      const transcript = page.getByLabel("transcript");

      await transcript.getByRole("link", { name: "the relay notes" }).click();
      // A middle click is a different event, and cancelling only `click` would leave it as a
      // second route to navigating the webview away.
      await transcript.getByRole("link", { name: "the relay notes" }).click({ button: "middle" });
      // Keyboard activation goes through the same handler and must not be a third route out.
      await transcript.getByRole("link", { name: "the wire format" }).focus();
      await page.keyboard.press("Enter");

      expect(await opened(page)).toEqual([
        "https://example.test/relay",
        "https://example.test/relay",
        "https://example.test/wire",
      ]);
      expect(page.url()).toBe(before);
      expect(popups).toEqual([]);
      await expect(transcript.locator("h4", { hasText: "What I found" })).toBeVisible();
    });

    test("shows the real destination when the label names a different one", async ({ page }) => {
      await gotoScenario(page, "markdown-transcript");
      const transcript = page.getByLabel("transcript");
      const link = transcript.locator("a[data-markdown-link-conceals]");

      await expect(link).toHaveCount(1);
      // On screen, not only in a tooltip: a reader who copies what they see must not copy the lie.
      await expect(link.locator("[data-markdown-link-destination]")).toHaveText("(relay-notes.test)");
      await link.click();
      // And it still goes where the href says, not where the label claims.
      expect(await opened(page)).toEqual(["https://relay-notes.test/relay"]);
    });

    test("leaves no anchor at all for a target it will not open", async ({ page }) => {
      await gotoScenario(page, "markdown-transcript");
      const transcript = page.getByLabel("transcript");

      // `javascript:` and a fragment: two targets this app cannot open, neither of which may leave
      // an `href` in the DOM for a bypassed handler to follow.
      //
      // **The relative path is no longer among them.** `./notes.md` names a file, and a file is
      // something this app *can* open now - in the editor rather than in a browser (see
      // `e2e/file-links.spec.ts`). So it moved from this list to the assertion below rather than
      // being dropped: the rule here is "no unopenable target keeps an href", and that still holds.
      for (const label of ["run this", "further up"]) {
        const inert = transcript.locator("[data-markdown-link=inert]", { hasText: label });
        await expect(inert).toHaveCount(1);
        await inert.click();
      }
      const file = transcript.locator("[data-cadre-file-link]", { hasText: "the local notes" });
      await expect(file).toHaveCount(1);
      // Its label names no file, so the real destination is on screen beside it - the same rule the
      // concealed-destination case above asserts for `http` links, and for the same reason.
      await expect(file.locator("[data-cadre-file-destination]")).toHaveText("(./notes.md)");
      await expect(transcript.locator("a[href^='javascript:']")).toHaveCount(0);
      await expect(transcript.locator("a[href='./notes.md']")).toHaveCount(0);
      await expect(transcript.locator("a[href='#what-i-found']")).toHaveCount(0);
      expect(await opened(page)).toEqual([]);
    });
  });

  /**
   * A human turn that opens a fence it never closes is markdown like any other (#1078). It used to
   * be the counter-example that kept the *preview* plain text: a cut at a character count lands
   * inside the fence, and an unterminated one swallows the rest of the message. With the cut gone
   * there is one rendering path, so the assertion is now simply that a human turn's fence is a real
   * `<pre>` from the first paint rather than literal backticks.
   */
  test("renders a human turn's unclosed fence as a code block", async ({ page }) => {
    await gotoScenario(page, "markdown-transcript");
    const transcript = page.getByLabel("transcript");
    // The `sql` fence is in the *user* bubble - the reader's own turn, drawn whole.
    const bubble = transcript.locator("[data-turn=user]").filter({ hasText: "WHERE session_id" });
    await expect(bubble.locator("pre code")).toContainText("SELECT session_id");
    // And the literal backticks are gone: nothing was left as unparsed text.
    expect(await bubble.innerText()).not.toContain("```");
    await expect(transcript.getByRole("button", { name: /show the whole prompt/i })).toHaveCount(0);
  });
});

/**
 * The *content* half of markdown parity: highlighting, maths and images.
 *
 * All three land after the first paint, and all three have a failure mode that looks like success
 * from the DOM alone - correctly-classed grey code, a formula that is really its own TeX source,
 * a placeholder chip where a diagram should be. So the assertions here are on **computed colour**
 * and on painted `src` values rather than on class names.
 */
test.describe("markdown document", () => {
  const REMOTE = "https://diagrams.example.test/scheduler.png";

  /** A 1x1 PNG, so a click-to-load can be answered without leaving the machine. */
  const ONE_PIXEL = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );

  /** Every distinct computed colour among a fence's token spans. */
  async function fenceColours(page: Page): Promise<string[]> {
    return page.evaluate(() => {
      const fence = document.querySelector('[data-markdown-fence="tokenized"]');
      const spans = [...(fence?.querySelectorAll("span") ?? [])];
      return [...new Set(spans.map((span) => getComputedStyle(span).color))];
    });
  }

  for (const [scenario, mode] of [
    ["markdown-document", "light"],
    ["markdown-document-dark", "dark"],
  ] as const) {
    /**
     * The assertion the spec asked for by name. A resolved language id does not prove a grammar
     * loaded, and `mtk*` classes are only styled because the TextMate service writes an *unscoped*
     * stylesheet into `<head>` - an undocumented property this feature depends on entirely. Class
     * presence would pass with all of that broken; distinct colours would not.
     */
    test(`${mode}: a fence is coloured by the workbench theme, not merely classed`, async ({ page }) => {
      await gotoScenario(page, scenario);
      const fence = page.locator('[data-markdown-fence="tokenized"]');
      await expect(fence).toHaveCount(1);
      await expect(fence).toHaveAttribute("data-markdown-fence-language", "ts");

      const colours = await fenceColours(page);
      // More than one colour is the whole claim: one colour is an unloaded grammar or an
      // unstyled class, and both render as a grey block that still passes a class assertion.
      expect(colours.length, `token colours in ${mode}: ${colours.join(", ")}`).toBeGreaterThanOrEqual(4);

      // And they are this theme's colours, not the other one's painted on the wrong background:
      // every token has to be legible against the block it sits in.
      const background = await fence.evaluate((node) => getComputedStyle(node).backgroundColor);
      const luminance = (colour: string) => {
        const [r, g, b] = colour.match(/\d+/g)!.map(Number) as [number, number, number];
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const back = luminance(background);
      for (const colour of colours) {
        expect(Math.abs(luminance(colour) - back), `${colour} on ${background}`).toBeGreaterThan(40);
      }
    });
  }

  test("typesets maths rather than showing its source", async ({ page }) => {
    await gotoScenario(page, "markdown-document");
    // Inline and display, both of them.
    await expect(page.locator(".katex")).toHaveCount(4);
    // MathML for assistive technology, beside the visual HTML.
    await expect(page.locator(".katex-mathml math").first()).toBeAttached();
    // The delimiters are gone from the prose, which is what "rendered" means here.
    await expect(page.getByText("$\\sum", { exact: false })).toHaveCount(0);
    // `trust: false`: KaTeX's own route from author text to markup produces nothing.
    await expect(page.locator("[data-markdown] a")).toHaveCount(0);
  });

  test("draws the document's own images and nothing else", async ({ page }) => {
    const requested: string[] = [];
    page.on("request", (request) => requested.push(request.url()));
    await gotoScenario(page, "markdown-document");

    const painted = page.locator('img[data-markdown-image="painted"]');
    await expect(painted).toHaveCount(2);
    for (const src of await painted.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("src")))) {
      // A `data:` URL, always: the shipped CSP is `img-src 'self' data:`.
      expect(src?.startsWith("data:image/")).toBe(true);
    }
    // The remote one has not been fetched, and is not an `<img>` at all.
    expect(requested.filter((url) => url.includes("diagrams.example.test"))).toEqual([]);
    await expect(page.locator(`img[src="${REMOTE}"]`)).toHaveCount(0);
  });

  test("fetches a remote image only when the reader asks, and paints it from bytes", async ({ page }) => {
    let hits = 0;
    await page.route("**/diagrams.example.test/**", async (route) => {
      hits += 1;
      await route.fulfill({ status: 200, contentType: "image/png", body: ONE_PIXEL });
    });
    await gotoScenario(page, "markdown-document");

    const button = page.locator("button[data-markdown-image]");
    await expect(button).toHaveCount(1);
    // Informed consent: the host it would talk to is on screen before the click.
    await expect(button.locator("[data-markdown-image-action]")).toHaveText("load from diagrams.example.test");
    expect(hits).toBe(0);

    await button.click();
    const loaded = page.locator('img[data-markdown-image-source="remote"]');
    await expect(loaded).toHaveCount(1);
    expect(hits).toBe(1);
    // Painted from a `data:` URL rather than by pointing the element at the network.
    expect(await loaded.getAttribute("src")).toMatch(/^data:image\/png;base64,/);
  });
});
