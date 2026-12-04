/**
 * The rendered twin of `src/components/iconButtonTooltips.test.ts` (frameless design, 2026-10-27,
 * §7): every visible button that shows no text and names itself through `aria-label` sits inside
 * the app's `<Tooltip>`. This catches what the source guard cannot see - a button built by a helper
 * in another file - on the surfaces a person meets first.
 *
 * Close buttons are the exception the other way round (owner, 2026-10-28): drawn as lucide's `x`,
 * they never sit in one. An `x` that removes an item from a list is not a close button.
 */
import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready.js";

for (const [scenario, query] of [
  ["workbench-shell", {}],
  ["buddy-split", {}],
  ["workbench-session-sidebar-hidden", { windowChrome: "right" }],
] as const) {
  test(`icon-only buttons have tooltips, close buttons none: ${scenario}`, async ({ page }) => {
    await gotoScenario(page, scenario, { query });
    const wrong = await page.evaluate(() =>
      [...document.querySelectorAll<HTMLElement>("button, [role=button]")]
        .filter((el) => {
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
          // Only *our* controls: VS Code's own action bars carry its hover service.
          if (el.closest(".monaco-workbench .monaco-action-bar, .monaco-workbench .tabs-container, .monaco-list, .monaco-editor")) return false;
          const label = el.getAttribute("aria-label");
          if (label === null || (el.textContent ?? "").trim() !== "") return false;
          // Mirror the source allowlist in `src/components/iconButtonTooltips.test.ts`:
          // Projects heading actions and project-row hover actions deliberately omit tooltips.
          if (
            label === "Projects menu"
            || label === "add project"
            || /^(actions for |New chat in |Open folders for )/.test(label)
          ) return false;
          const tooltipped = el.closest("[data-tooltip-anchor]") !== null;
          const close = el.querySelector("svg.lucide-x") !== null && !/remove|unstage/i.test(label);
          return close ? tooltipped : !tooltipped;
        })
        .map((el) => el.getAttribute("aria-label")));
    expect(wrong).toEqual([]);
  });
}

/*
  Chromium and WebKit both deliver pointer events to a disabled button (checked against WebKit 27.2
  too), so the tooltip's span hears the pointer arrive with no help - this pins that it stays so.
*/
test("a disabled icon button still explains itself on hover", async ({ page }) => {
  await gotoScenario(page, "workbench-shell");
  const send = page.getByRole("button", { name: "Send message" });
  await expect(send).toBeDisabled();
  await send.hover({ force: true });
  await expect(page.getByRole("tooltip")).toHaveText("Send message");
});
