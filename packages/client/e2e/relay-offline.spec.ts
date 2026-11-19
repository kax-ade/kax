import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { machineNewChat, selectMachine } from "./_newChat.js";

test("switches back to the local hostname without waiting for the daemon", async ({ page }) => {
  await gotoScenario(page, "workspace-machine-switch", { query: { workspace: "relay" } });
  const picker = page.getByLabel("Switch machine");
  await expect(picker).toContainText("Relay Studio");
  await picker.click();
  await expect(page.getByRole("menuitemradio", { name: /^show / })).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "local workspace" }).click();
  await expect(picker).toContainText("DESKTOP-TEST");
  await expect(picker.getByText("this machine", { exact: true })).toBeVisible();
  await expect(page.getByText(/Connecting to the daemon/).first()).toBeVisible();
});

for (const [windowChrome, selector] of [
  ["right", "[data-window-controls=right]"],
  ["mac", "[data-window-title-bar]"],
]) {
  test(`relay banner stays below ${windowChrome} title bar`, async ({ page }) => {
    await gotoScenario(page, "relay-offline-shell", { query: { windowChrome } });
    const title = page.locator(selector);
    const bar = page.getByTestId("relay-offline-bar");
    await expect(title).toBeVisible();
    await expect(bar).toBeVisible();
    await expect(bar).toHaveCount(1);
    const titleBox = (await title.boundingBox())!;
    const barBox = (await bar.boundingBox())!;
    expect(barBox.x).toBe(0);
    expect(barBox.width).toBe(page.viewportSize()!.width);
    expect(Math.abs(barBox.y - (titleBox.y + titleBox.height))).toBeLessThanOrEqual(1);
    expect((await page.locator('[data-workbench-part="editor"]').boundingBox())!.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);

    if (windowChrome === "right") {
      expect((await page.getByLabel("Switch machine").boundingBox())!.y).toBeGreaterThanOrEqual(barBox.y + barBox.height - 1);
      await page.locator("[data-session-sidebar-toggle=sidebar]").click();
      await expect(page.locator("[data-session-sidebar-toggle=strip]")).toBeVisible();
      await expect(bar).toBeVisible();
      const hiddenTitle = (await title.boundingBox())!;
      expect(hiddenTitle.y).toBe(titleBox.y);
      const hiddenBar = (await bar.boundingBox())!;
      await expect(bar).toHaveCount(1);
      expect(hiddenBar.x).toBe(0);
      expect(hiddenBar.width).toBe(page.viewportSize()!.width);
      expect(Math.abs(hiddenBar.y - (hiddenTitle.y + hiddenTitle.height))).toBeLessThanOrEqual(1);
      expect((await page.locator('[data-workbench-part="editor"]').boundingBox())!.y).toBeGreaterThanOrEqual(hiddenBar.y + hiddenBar.height - 1);
    }
  });
}

/**
 * **A relay workspace whose relay is unreachable.**
 *
 * A browser rather than a component test for the claim the unit tests cannot make: that the three
 * pieces are on screen *together* and agree. The bar says the network is down and dates what is
 * below it; the cached row says which machine is a report rather than an offer; and one row is
 * neither, because the box the reader is sitting at is reached over loopback and can still start a
 * chat. Any two of those without the third is a screen that is confidently wrong about something.
 *
 * Its own file because CI shards by file. Nothing here writes stored state, so it stays
 * `fullyParallel`.
 */
test.describe("a relay workspace with an unreachable relay", () => {
  test("says the network is down, and how old what is on screen is", async ({ page }) => {
    await gotoScenario(page, "relay-offline");

    const bar = page.getByRole("status").filter({ hasText: "Relay network disconnected" });
    await expect(bar).toBeVisible();
    // The host, so a reader on more than one relay knows which. And a date, because a read-only
    // screen with no date on it looks exactly like a workspace that has gone quiet.
    await expect(bar).toContainText("relay.test");
    await expect(bar).toContainText(/as of \d+m ago/);
    // The way out is on the bar, not hidden in settings.
    await expect(bar.getByRole("button", { name: "retry connecting to the relay network" })).toBeVisible();
  });

  /*
    The mark moved with the machine. There is no machine row to carry it; the switcher names the box
    the window is scoped to, so that is where "what you are looking at is a snapshot" has to be said.

    A snapshot taken while the relay was answering records `online: true`, and that is exactly the
    claim that has stopped being checkable -- so a cached row reports **no** liveness rather than the
    stale one it holds. `seeded` also clears `known`, which is what makes the menu say so in as many
    words. Both halves, or the sidebar is confidently wrong about the one machine it is showing.
  */
  test("marks the machine it can no longer reach, and dates the mark", async ({ page }) => {
    await gotoScenario(page, "relay-offline");

    /*
      One opening, read then clicked. Radix closes on select and restores focus asynchronously, and
      its dismiss layer swallows a `pointerdown` that lands in that window -- so opening the menu
      again immediately after a selection reliably opens nothing.
    */
    await page.getByLabel("Switch machine").click();
    const entry = page.getByRole("menuitemradio", { name: "show Travel Laptop", exact: true });
    await expect(entry).toContainText("liveness unknown");
    await expect(entry).not.toContainText("online");
    await entry.click();

    const trigger = page.getByLabel("Switch machine");
    await expect(trigger).toContainText("Travel Laptop");
    await expect(trigger.getByText("cached")).toBeVisible();
  });

  test("keeps its sessions listed, because they are what the reader came back for", async ({ page }) => {
    await gotoScenario(page, "relay-offline");
    // Scoped to the cached machine, which is where that conversation is: an outage is exactly when a
    // reader goes looking at the box they cannot reach, and finding it empty is what this rejects.
    await selectMachine(page, "Travel Laptop");
    const chats = page.getByLabel("chats", { exact: true });
    await expect(chats.getByRole("button", { name: /^open session Reviewed on the laptop/ })).toBeVisible();
  });

  test("still offers a new chat on this machine, and refuses one on the cached machine", async ({ page }) => {
    await gotoScenario(page, "relay-offline");

    /*
      The two halves of the feature in one assertion pair.

      This box is dialled over loopback while the relay is down, so its `+` works - refusing it would
      take away the one thing that still works. The cached machine's `+` refuses *reachably*:
      `aria-disabled` rather than the native attribute, so the button keeps its place in the focus
      order and the sentence explaining the refusal can actually be read.
    */
    await selectMachine(page, "Studio Workstation");
    const here = machineNewChat(page, "Studio Workstation");
    await expect(here).not.toHaveAttribute("aria-disabled", "true");

    // One `+` exists at a time -- the one for the machine in scope -- so the pair is read by
    // switching rather than by looking at two rows.
    await selectMachine(page, "Travel Laptop");
    const there = machineNewChat(page, "Travel Laptop");
    await expect(there).toHaveAttribute("aria-disabled", "true");
    expect(await there.evaluate((el: HTMLButtonElement) => el.disabled)).toBe(false);
    await there.focus();
    await expect(there).toBeFocused();
  });

  test("renders a cached conversation read-only, with the reason where the composer was", async ({ page }) => {
    await gotoScenario(page, "relay-offline-conversation");

    // The transcript is *there*: a read-only pane with nothing in it would be a worse answer than a
    // stale one, since the conversation is what the reader opened it for.
    await expect(page.getByText(/relay network is disconnected, so this conversation is read-only/i)).toBeVisible();
    /*
      All three, by role: the field, the send, and the model picker.

      `getByLabel("Message")` is a *substring* match and catches "Model for the next message" and
      "Send message" too — which is how this assertion first came to be ambiguous. Naming each one
      is better than narrowing to one anyway: a disabled field beside a live Send is a message the
      reader believes they sent, and a model chosen for a conversation that cannot be written to is
      a change with nothing to apply it to.
    */
    await expect(page.getByRole("textbox", { name: "Message" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Send message" })).toBeDisabled();
    await expect(page.getByTestId("composer-model")).toBeDisabled();
  });
});
