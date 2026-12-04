import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("pending Codex MCP activity is visible without a stale approval banner", async ({ page }) => {
  await gotoScenario(page, "codex-mcp-pending");
  // Without trailing text output, the running round stays folded and surfaces the active MCP call
  // directly while intermediate prose sits behind the round header.
  await expect(page.locator('[data-tool-call="mcp__cua_repl__js"]')).toBeVisible();
  await expect(page.locator('[data-tool-card]')).toHaveCount(0);
  await expect(page.getByText("Permission requested: commandExecution")).toHaveCount(0);
  await expect(page.getByText("Approved by Ann")).toHaveCount(0);
  await page.locator('[data-round-header] button[aria-expanded="false"]').click();
  /*
    `exact`, because the transcript announces itself as well as drawing itself. `Transcript.tsx`'s
    `data-transcript-announcer` is an `sr-only` live region carrying "Agent: <the same words>", and
    it is written a beat after the paragraph (`ANNOUNCE_QUIET_MS`) -- so a substring match here is
    one element locally and two on a slower machine, which is a strict-mode violation that depends
    on the runner rather than on the product. The announcer's speaker prefix is what `exact` rules
    out; the assertion is unchanged in what it claims.
  */
  await expect(page.getByText("The game is running. I am checking its window.", { exact: true })).toBeVisible();
});
