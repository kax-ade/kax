import { expect } from "@playwright/test";
import { test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";

test("native 1M models need no switch and send the plain model id", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-native-1m");
  await expect(page.getByRole("combobox", { name: "model", exact: true })).toContainText("Opus 4.7");
  await expect(page.getByRole("switch", { name: "1M context" })).toHaveCount(0);
  await page.getByRole("button", { name: "start chat", exact: true }).click();
  await expect.poll(() => page.evaluate(() =>
    window.__cadreScenario?.sent.find((command) => command.type === "session.spawn")
  )).toMatchObject({ type: "session.spawn", args: { model: "claude-opus-4-7" } });
});

/**
 * The 1M-context switch, in a **real browser** rather than in jsdom.
 *
 * The component suite already proves what each state sends; what it cannot prove is the half this
 * file is for: that the control is a real, focusable, keyboard-operable switch. jsdom's `userEvent`
 * will happily click an element no browser would let you reach with a keyboard, and this control is
 * a hand-rolled `role="switch"` button rather than the `ui/switch` primitive - so "it behaves like a
 * switch" is a claim worth checking against an engine that implements focus for itself.
 *
 * Two cases, one scenario each, and no shared state between them: nothing here writes a setting a
 * later case reads, so this file does not need `describe.serial`.
 */

test("the 1M switch is reachable and operable from the keyboard", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-on");

  const toggle = page.getByRole("switch", { name: "1M context" });
  await expect(toggle).toHaveAttribute("aria-checked", "true");

  /*
    **Tabbed to, not `focus()`ed**, which an independent review was right to insist on: a
    programmatic focus lands on an element that has been taken out of the tab order with
    `tabIndex={-1}`, so the test it was in would have gone on passing over a control no keyboard
    could reach. Starting from the model picker beside it makes this an assertion about the composer
    row's order as well - the switch is the next stop after the model it modifies.
  */
  await page.getByRole("combobox", { name: "model" }).focus();
  await page.keyboard.press("Tab");
  await expect(toggle).toBeFocused();

  // Then flipped with Space, the activation a `switch` is required to answer.
  await page.keyboard.press("Space");

  await expect(toggle).toHaveAttribute("aria-checked", "false");
});

test("an unsupported model leaves the switch off, dead and explained", async ({ page }) => {
  await gotoScenario(page, "spawn-draft-1m-unsupported");

  const toggle = page.getByRole("switch", { name: "1M context" });
  await expect(toggle).toBeDisabled();
  // Off, not merely dimmed: "on by default" must never render as on for a model that cannot take it.
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  // And the reason is in the accessibility tree, because a disabled control is not focusable and its
  // own description would therefore never be announced on it.
  await expect(page.getByText("Haiku has no 1M-context option.")).toBeAttached();
});
