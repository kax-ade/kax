/**
 * Native subagents in buddy mode - `docs/superpowers/specs/2026-09-03-native-subagents-design.md`.
 *
 * The claims that need a real workbench: a child opens as a **reference** (§2.4), so it lands in the
 * right group with the parent still in the left group and still the active session; and the child's
 * pane is **read-only** (§2.1) - no composer, a note naming the parent. Everything a jsdom test can say
 * about the Summary card and the previewer's list is said in their own unit tests; this file is
 * about where things land and what a child's pane ends in.
 *
 * `serial`, because every case here opens editors into one persisted layout and the enforcement loop
 * reacts to all of them - two cases arranging the same groups at once is the flake the base config
 * warns about.
 */

import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";
import { openSummaryCard } from "./_summary.js";

// Wide enough that buddy mode splits the two groups side by side, which is what these cases assert:
// below a 1448px editor area the right group stacks above the chat (`BUDDY_STACK_BELOW_PX`).
test.use({ viewport: { width: 1920, height: 800 } });

const CHILD = "agent-a1d1f8561a527f516";
const FINISHED = "019ed048-1212-75e2-b6b0-7417d7c26b7f";

test.describe.serial("native subagents in buddy mode", () => {
  test("a subagent opens in the right group, read-only, and the parent keeps the left one", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-open");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    // Left: the parent, as the one session editor I1 allows. Right: the child, as a reference.
    await expect(groups.nth(0).locator(".cadre-session-pane[data-session-id='session-editor']")).toHaveCount(1);
    const pane = groups.nth(1).locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`);
    await expect(pane).toHaveCount(1);
    // The reference keeps its tab - it is the close button - where the chat group hides its own.
    await expect(groups.nth(1).locator(".tabs-container > .tab").filter({ hasText: "Refactor the parser tests" })).toBeVisible();

    // Read-only: no composer anywhere in the child's pane, and the note says why and names the parent.
    await expect(pane.locator("[data-cadre-composer]")).toHaveCount(0);
    const note = pane.locator("[data-testid='subagent-read-only']");
    await expect(note).toBeVisible();
    await expect(note).toContainText("read-only");
    await expect(note).toContainText("session-editor");
    // The parent's pane, beside it, still has its composer.
    await expect(groups.nth(0).locator("[data-cadre-composer]")).toBeVisible();

    // And the parent is still the conversation: the store did not follow the editor.
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  /**
   * The child's pane reads as its parent's sibling, which is two claims about one screen.
   *
   * **The surface colour.** Buddy mode paints `--card` for "this is a conversation" and leaves
   * `--background` to mean "this is a file" (`styles.css`), and the child's pane took the second one
   * - the same `SessionPanel`, a transcript with a header over it, painted as though it were a
   * source file. Compared against the parent's pane rather than against a literal, because the pair
   * is the claim: whatever `--card` resolves to in this theme, both panes are on it.
   *
   * **The attribution of its brief.** A vendor transcript records no author for a human turn, so the
   * pane decides one from the session (`ownsUnattributed`); a subagent is discovered, never spawned,
   * so its brief belongs to the reader exactly as the parent's prompts do. It used to be captioned
   * with the machine owner's name and drawn as a stranger's message, which is what a fixture
   * marking the child `tracked: true` buys - a state the daemon never reports for a discovered
   * session (`cadre-daemon/src/state.rs`).
   */
  test("a subagent's pane wears the conversation colour and owns its brief", async ({ page }) => {
    await gotoScenario(page, "buddy-subagent-open");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const pane = page.locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`);
    // Both panes named by session id rather than by `.first()`: a scenario that opened two children
    // would otherwise let this pass against whichever pane came first in the document while the one
    // the rest of the case is about stayed white.
    const bg = (selector: string) =>
      page.locator(selector).evaluate((el) => {
        // The React root inside the host, which is where `SessionPanel`'s own `bg-background` sits
        // and therefore the node whose resolved colour a reader actually sees.
        const child = el.firstElementChild ?? el;
        return getComputedStyle(child).backgroundColor;
      });
    const chat = await bg(".cadre-session-pane[data-session-id='session-editor']");
    expect(await bg(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`)).toBe(chat);
    /*
      And the pair really is the tinted one, not two panes that agree on white. Both tokens are
      resolved by a probe rather than named as literals: `--card` and `--background` are theme roles
      and their values differ between light and dark, so a hard-coded `rgb(247, 247, 248)` would be
      a second, quieter copy of the palette to keep in step. The inequality is asserted too - it is
      what makes the equality above worth anything.

      The probe is appended **inside the pane** rather than to `document.body`. Today that is the
      same answer either way - `theme/apply.ts` writes every token onto `document.documentElement`,
      which `body` inherits - but the question this asks is "what does `--card` mean *here*", and a
      theme that ever scoped a token to a subtree would make the body's copy a stale literal with no
      way to tell. Resolving it where the pane resolves it cannot drift.
    */
    const tokens = await page
      .locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`)
      .evaluate((host) => {
        const read = (value: string): string => {
          const probe = document.createElement("div");
          probe.style.background = value;
          host.appendChild(probe);
          // `finally`, so a throw between these two lines cannot leave a stray node inside the pane
          // the rest of the case then measures.
          try {
            return getComputedStyle(probe).backgroundColor;
          } finally {
            probe.remove();
          }
        };
        return { card: read("var(--card)"), background: read("var(--background)") };
      });
    expect(tokens.card).not.toBe(tokens.background);
    expect(chat).toBe(tokens.card);

    /*
      The speaker headings, not any text that reads "You". `data-turn-speaker` is the element the
      attribution decides (`transcript/Transcript.tsx`), so asserting on it says what is meant -
      where a bare `getByText` would also be satisfied by an unrelated node whose whole text is that
      word. Both directions are asserted because either alone is weak: the count of "You" catches a
      heading that reverted to the owner's name, and the absence of "Scenario User" catches one that
      says both.
    */
    const speakers = pane.locator("[data-turn-speaker]");
    const own = speakers.filter({ hasText: /^You$/ });
    await expect(own).toHaveCount(1);
    await expect(own).toBeVisible();
    // A RegExp rather than the substring `"Scenario User"`: `hasText` tests the element's whole text
    // for a pattern and merely contains a string, so the string form would also fire on a future
    // fixture named `Scenario User 2` - a name change reported as this regression.
    await expect(speakers.filter({ hasText: /^\s*Scenario\s+User\s*$/ })).toHaveCount(0);
  });

  test("clicking a Summary card row opens that subagent beside the chat", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(1);
    await openSummaryCard(page);
    // Every delegation is listed, running and finished; each child the roster holds is a button.
    const rows = page.locator("[data-testid='summary-card'] button[data-testid='summary-subagent']");
    await expect(rows.filter({ hasText: "Write the migration" })).toHaveCount(1);

    await page.locator(`[data-testid='summary-subagent'][data-session-id='${CHILD}']`).click();

    const pane = page.locator(`[data-cadre-subagent-pane][data-session-id='${CHILD}']`);
    await expect(pane).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    const groups = page.locator(".part.editor > .content .editor-group-container");
    await expect(groups).toHaveCount(2);
    await expect(groups.nth(1).locator("[data-cadre-subagent-pane]")).toHaveCount(1);
    expect(await page.evaluate(() => window.__cadreWorkbench!.activeSessionId())).toBe("session-editor");
  });

  test("a finished subagent's row opens the child too", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-strip");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await openSummaryCard(page);
    const finished = page.locator(`[data-testid='summary-subagent'][data-session-id='${FINISHED}']`);
    await expect(finished).toHaveAttribute("data-status", "done");
    await finished.click();
    await expect(page.locator(`[data-cadre-subagent-pane][data-session-id='${FINISHED}']`)).toBeVisible();
  });

  test("the previewer lists every subagent and opens one in its place", async ({ page }) => {
    await gotoScenario(page, "buddy-subagents-preview");
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());

    const rows = page.locator("[data-testid='preview-subagent-row']");
    await expect(rows).toHaveCount(2);
    // Newest first, and the finished one is listed here where the strip no longer shows it.
    await expect(rows.nth(0)).toContainText("Write the migration");
    await expect(rows.nth(0)).toContainText("ended");
    await expect(rows.nth(1)).toContainText("Refactor the parser tests");

    await rows.nth(0).click();

    // The child arrives in the right group and the placeholder gives way to it, exactly as a file
    // would make it (`planBuddyLayout` closes the placeholder once a real reference is open).
    await expect(page.locator(`[data-cadre-subagent-pane][data-session-id='${FINISHED}']`)).toBeVisible();
    await page.evaluate(() => window.__cadreWorkbench!.buddySettled());
    await expect(page.locator("[data-cadre-preview-empty]")).toHaveCount(0);
    await expect(page.locator(".part.editor > .content .editor-group-container")).toHaveCount(2);
  });
});
