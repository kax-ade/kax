/**
 * **The mode badge's disclosure has to be the thing under the cursor, not merely on screen.**
 *
 * `session-mode-badge.spec.ts` already covers what the panel says, that the keyboard opens it, and
 * that it stays inside a narrow pane. All three passed while the panel was **invisible in the real
 * application**, because both claims a scenario can make are claims about *boxes*: `toBeVisible()`
 * asks Playwright for size and computed visibility and gets a yes for an element painted behind
 * another one or cut off by an ancestor's `overflow`, and `boundingBox()` reports the rect the
 * element *would* occupy either way. Neither is paint order and neither is clipping.
 *
 * So the assertion here is a **hit test**: `document.elementFromPoint` at the panel's own centre,
 * which is the same question the browser asks when the reader clicks, and the only one that
 * distinguishes "rendered" from "reachable". `no-blank-file.spec.ts` uses it for the same class of
 * claim.
 *
 * And it runs against the **real entry** rather than a scenario, which is the other half of why the
 * defect shipped. In buddy mode `SessionHeader` is portaled into the editor group's `.title` strip
 * (`workbench/panes.tsx`, `titleBarSlot`) - a 40px-tall box that VS Code gives `overflow: hidden`
 * and that `styles.css` relies on to clip the group's top corners. Nothing under
 * `src/scenarios/` reproduces that ancestor, so a panel that was `absolute` inside the header row
 * looked perfect in every fixture and was cut off entirely in the window that ships.
 */
import { test, expect } from "./_fixtures.js";
import type { Page } from "@playwright/test";
import { TransportServer, type ReplyContext, type SessionHost } from "@cadre/transport";
import type { ClientCommandMsg, ProjectInfo, SessionSummary } from "@cadre/protocol";
import { startDistServer, type DistServer } from "./_dist-server.js";
import { minutesAgo } from "../src/scenarios/seed.js";

/**
 * **When this session last moved, relative to the run — never a date written in the source.**
 *
 * The sidebar narrows every machine to the last seven days by default
 * (`DEFAULT_MACHINE_SESSION_VIEW`), measured on `modifiedAt`, so a literal timestamp here is an
 * input that decays into a session the list is *right* to hide. Both cases in this file went red on
 * the calendar rather than on the code: the click that opens the panel waited thirty seconds for a
 * row the pane had already replaced with `No sessions in the last 7 days`.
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

const SESSION: SessionSummary = {
  sessionId: "badge-session",
  machineId: "local",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Read the gate paragraph",
  projectId: "project-badge",
  status: "running",
  startedAt: STARTED_AT,
  modifiedAt: MODIFIED_AT,
  lastSeq: 24,
  state: "alive" as const,
};

const PROJECT: ProjectInfo = {
  projectId: "project-badge",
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
 * **A transcript long enough to be behind the panel**, which is the condition the scenario fixture
 * was missing: with nothing rendered under the header there is nothing for a buried panel to be
 * buried *by*, so a hit test on an empty pane passes whatever the stacking rules do.
 */
const TRANSCRIPT_LINES = 24;
const TRANSCRIPT_LINE = "The ordering invariant is restored, and the seam is painted by the tab bar.";

function stubDaemonHost(): SessionHost {
  return {
    handle(command: ClientCommandMsg, ctx: ReplyContext) {
      if (command.type === "session.list") {
        ctx.reply({ type: "session.list.result", sessions: [SESSION] });
        return;
      }
      if (command.type === "project.list") {
        ctx.reply({ type: "project.list.result", projects: [PROJECT] });
        return;
      }
      if (command.type === "session.attach") {
        for (let seq = 1; seq <= TRANSCRIPT_LINES; seq++) {
          ctx.reply({
            type: "session.event",
            sessionId: command.sessionId,
            seq,
            ts: MODIFIED_AT,
            event: { kind: "assistant_text", data: { text: `${seq}. ${TRANSCRIPT_LINE}` } },
          });
        }
      }
    },
    onEvent() {
      return () => {};
    },
  };
}

let daemon: TransportServer | undefined;

test.afterEach(async () => {
  await daemon?.stop();
  daemon = undefined;
});

/** Boot the shipping entry against a stub daemon, and open the one session it offers. */
async function openTheSession(page: Page): Promise<void> {
  daemon = new TransportServer(stubDaemonHost(), { port: 0 });
  await daemon.start();
  const settings = {
    daemonUrl: `ws://127.0.0.1:${daemon.port}`,
    userId: "badge-user",
    name: "Badge User",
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

  const chats = page.getByRole("region", { name: "chats" });
  await expect(chats, "the CHATS view never rendered - did the workbench start?").toBeVisible({
    timeout: 30_000,
  });
  await chats.getByRole("button", { name: /^open session Read the gate paragraph/ }).click();
  await expect(
    page.locator(`[data-cadre-session-pane][data-session-id='${SESSION.sessionId}']`),
  ).toHaveCount(1, { timeout: 15_000 });
  // The transcript is really behind it, so a pass cannot come from an empty pane.
  await expect(page.getByText(`${TRANSCRIPT_LINES}. ${TRANSCRIPT_LINE}`)).toBeVisible({ timeout: 15_000 });
}

function badge(page: Page) {
  return page.locator("[data-testid='session-mode-badge'] button");
}

function panel(page: Page) {
  return page.locator("[data-testid='session-mode-badge-panel']");
}

/**
 * What the browser finds at a point, described the way a failure needs to read: the id of the panel
 * if the panel is there, and otherwise enough of the intruder to name it.
 */
async function hitAt(page: Page, x: number, y: number, panelId: string) {
  return page.evaluate(
    ({ x, y, panelId }) => {
      const element = document.elementFromPoint(x, y);
      if (!element) return { inPanel: false, describe: "nothing at all" };
      const inPanel = element.closest(`#${CSS.escape(panelId)}`) !== null;
      const path: string[] = [];
      for (let node: Element | null = element; node && path.length < 6; node = node.parentElement) {
        path.push(`${node.tagName.toLowerCase()}${node.className ? `.${String(node.className).split(/\s+/).slice(0, 3).join(".")}` : ""}`);
      }
      return { inPanel, describe: path.join(" < ") };
    },
    { x, y, panelId },
  );
}

test("the opened panel is what the reader's cursor lands on, over a full transcript", async ({ page }) => {
  await openTheSession(page);

  await badge(page).click();
  await expect(panel(page)).toHaveCount(1);
  const panelId = await panel(page).evaluate((el) => el.id);
  const box = await panel(page).boundingBox();
  expect(box, "the disclosure has no box at all").not.toBeNull();
  expect(box!.width, "the panel collapsed to nothing").toBeGreaterThan(100);
  expect(box!.height, "the panel collapsed to nothing").toBeGreaterThan(40);

  /*
    Three points, not one. The centre is the honest summary, but a panel clipped by a 40px title bar
    keeps a *sliver* at the top - so a centre-only assertion could be satisfied by a strip of panel
    while the paragraph under it was gone. The bottom-inset point is the one that fails when an
    ancestor clips, and the top one is the one that fails when a sibling paints over the whole thing.
  */
  const points = [
    { name: "centre", x: box!.x + box!.width / 2, y: box!.y + box!.height / 2 },
    { name: "top", x: box!.x + box!.width / 2, y: box!.y + 4 },
    { name: "bottom", x: box!.x + box!.width / 2, y: box!.y + box!.height - 4 },
  ];
  for (const point of points) {
    const hit = await hitAt(page, point.x, point.y, panelId);
    expect(
      hit.inPanel,
      `at the panel's ${point.name} the browser hits ${hit.describe} - the disclosure is painted `
        + "behind it or clipped away from it, so its text is unreachable",
    ).toBe(true);
  }

  // And the paragraph is genuinely in there rather than the box merely being large.
  await expect(panel(page)).toContainText(/Token-by-token chat with Allow \/ Deny prompts here/);
});

/**
 * **A `fixed` panel anchored to a rect that has moved is worse than one that is buried**, because
 * the reader can see it and it is describing somewhere the badge no longer is. Escaping the clipping
 * ancestor costs the panel the geometry an `absolute` box gets for free, so the rect is re-read on
 * scroll, on resize and on a `ResizeObserver` over the row - and this is the case that says so.
 *
 * **A window resize is not that case, and finding that out is the point of this comment.** It was
 * the obvious gesture and it fences nothing: shrinking the viewport moves the row's right edge and
 * the viewport's right edge by the same amount, so a stale viewport-relative `right` lands exactly
 * where a fresh one would. Measured, with repositioning removed entirely: `panel.right=830`,
 * `row.right=842` - the correct gutter, from a placement computed for a window 380px wider. A test
 * written on that gesture passes with the feature deleted.
 *
 * What moves the anchor **alone** is a second column: the file previewer takes half the editor part
 * and the session's group gives up its right-hand half, with the window untouched. `Ctrl+\` is the
 * route (`splitGuard.ts` answers the Split Editor family with the previewer), and a panel that never
 * re-measured stays where the wide group put it - hanging over the previewer, outside the pane whose
 * header it is describing.
 */
test("the panel follows its anchor when a second column takes half the pane", async ({ page }) => {
  // Wide enough that the previewer goes *beside* the chat: below a 1448px editor area buddy mode
  // stacks it above (`BUDDY_STACK_BELOW_PX`), the chat keeps its full width, and the anchor this
  // case is about never moves - at the config's 1280 this passed vacuously from 2ace9fddd on.
  await page.setViewportSize({ width: 1920, height: 800 });
  await openTheSession(page);

  await badge(page).click();
  await expect(panel(page)).toHaveCount(1);
  const panelId = await panel(page).evaluate((el) => el.id);

  await page.keyboard.press("ControlOrMeta+\\");
  // The previewer's group, which is what narrows the session's.
  await expect(page.locator(".editor-group-container")).toHaveCount(2, { timeout: 15_000 });

  // The header row, not the name's parent: the name sits in its own name-wide cell now (#1535), and
  // that cell's right edge is nowhere near the pane's. `session-mode-badge.spec.ts` reads it this way.
  const row = page.getByLabel("session name").locator("xpath=ancestor::div[1]");
  await expect
    .poll(async () => (await panel(page).boundingBox())?.x ?? -1, {
      message: "the panel never re-measured after the pane narrowed",
    })
    .toBeLessThan((await row.boundingBox())!.x + (await row.boundingBox())!.width);

  const box = await panel(page).boundingBox();
  const pane = await row.boundingBox();
  // Inside the *narrowed* row, at both edges - the narrow-pane rule restated at a width the original
  // placement never saw, which is exactly when arithmetic on a stale rect goes wrong.
  expect(box!.x).toBeGreaterThanOrEqual(pane!.x);
  expect(box!.x + box!.width).toBeLessThanOrEqual(pane!.x + pane!.width);
  /*
    And the right edge is *at* the gutter rather than merely inside it. Containment alone would be
    satisfied by a panel that had drifted anywhere leftward - including by a placement that never
    re-measured and happened to land inside the new bounds - so the exact offset is what says the
    rect was read again. `PANEL_GUTTER_PX` in `SessionModeBadge.tsx`; 1px of tolerance for the
    sub-pixel widths a flex row produces.
  */
  expect(Math.abs((box!.x + box!.width) - (pane!.x + pane!.width - 12))).toBeLessThanOrEqual(1);

  // And still the thing under the cursor, which the first test's argument applies to unchanged.
  const hit = await hitAt(page, box!.x + box!.width / 2, box!.y + box!.height / 2, panelId);
  expect(hit.inPanel, `after the split the browser hits ${hit.describe}`).toBe(true);
});
