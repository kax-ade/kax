import type { Page } from "@playwright/test";
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

/**
 * "Branch in new chat" (#1027) in a real browser: every entry point opens the one dialog, and what
 * leaves the client names the point it was opened from.
 *
 * The scenario's transport never answers, so the dialog stays on "Branching…" after Branch; the
 * subject is the command, which is what the daemon acts on. Small and on its own for CI's per-file
 * sharding; each case boots its own scenario, so the file stays parallel.
 */

async function branchCommands(page: Page): Promise<Array<Record<string, unknown>>> {
  return page.evaluate(() =>
    (window.__cadreScenario?.sent ?? [])
      .filter((command) => command.type === "session.branch")
      .map((command) => command as unknown as Record<string, unknown>),
  );
}

test("the answer's Branch button sends a branch at that message, on the source's own provider", async ({ page }) => {
  await gotoScenario(page, "branch-message-actions");
  const row = page.locator("[data-message-actions='assistant']").last();
  await expect(row.getByRole("button", { name: "Copy" })).toBeVisible();
  await row.getByTestId("message-branch").click();

  const dialog = page.getByTestId("branch-dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByTestId("branch-method")).toContainText("Continues natively in claude");
  await dialog.getByRole("textbox").fill("Now tighten the header too.");
  await dialog.getByTestId("branch-submit").click();

  await expect.poll(async () => (await branchCommands(page)).length).toBe(1);
  const [sent] = await branchCommands(page);
  expect(sent).toMatchObject({
    sourceSessionId: "session-claude",
    vendor: "claude",
    followUp: "Now tighten the header too.",
    at: { space: "live", side: "assistant" },
  });
  expect(typeof (sent!.at as { seq: unknown }).seq).toBe("number");
  // Same machine, same folder: the daemon defaults both, so neither travels.
  expect(sent!.cwd).toBeUndefined();
  expect(sent!.seed).toBeUndefined();
  // The source is only read: nothing was sent into it.
  const inputs = await page.evaluate(() =>
    (window.__cadreScenario?.sent ?? []).filter((command) => command.type === "session.input").length,
  );
  expect(inputs).toBe(0);
});

test("a prompt's Branch button pre-fills the prompt, to edit and resend", async ({ page }) => {
  await gotoScenario(page, "branch-message-actions");
  const prompt = page.locator("[data-message-actions='user']").first();
  // The `hover()` that stood here is gone, but this click is **not** the guard against the row
  // returning to a hover gate: `click()` puts the pointer on the button, which lifts such a gate
  // anyway, and `opacity-0` does not stop a hit test. The guard is `message-actions.spec.ts`'s
  // pre-hover assertion on the row's opacity and hit-testing, which no click can satisfy for it.
  await prompt.getByTestId("message-branch").click();
  const dialog = page.getByTestId("branch-dialog");
  await expect(dialog).toContainText("before this prompt");
  await expect(dialog.getByRole("textbox")).toHaveValue("Review the sidebar layout.");
  await dialog.getByTestId("branch-submit").click();
  await expect.poll(async () => (await branchCommands(page)).length).toBe(1);
  const [sent] = await branchCommands(page);
  expect(sent).toMatchObject({ at: { space: "live", side: "user" }, followUp: "Review the sidebar layout." });
});

test("the header's Branch from here branches the whole conversation", async ({ page }) => {
  await gotoScenario(page, "branch-message-actions");
  await page.getByTestId("session-header-more").click();
  await page.getByTestId("session-header-branch").click();
  const dialog = page.getByTestId("branch-dialog");
  await expect(dialog).toContainText("this whole conversation");
  await dialog.getByTestId("branch-submit").click();
  await expect.poll(async () => (await branchCommands(page)).length).toBe(1);
  const [sent] = await branchCommands(page);
  expect(sent!.at).toBeUndefined();
});

test("a branched chat's header links back to its source and warns when it was shortened", async ({ page }) => {
  await gotoScenario(page, "session-header-branched");
  const lines = page.getByTestId("session-branched-from");
  await expect(lines).toHaveCount(2);
  await expect(lines.first()).toContainText("Branched from Trim the archive manifest");
  await expect(lines.first().getByRole("button", { name: /Open Trim the archive manifest/ })).toBeVisible();
  await expect(lines.nth(1)).toContainText("claude to codex");
  await expect(lines.nth(1).getByText("Older messages were shortened", { exact: false })).toHaveCount(1);
});
