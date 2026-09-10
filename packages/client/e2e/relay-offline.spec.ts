import { expect, test } from "./_fixtures.js";
import { gotoScenario } from "./_ready";
import { machineNewChat } from "./_newChat.js";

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

  test("marks the machine it can no longer reach, and dates the mark", async ({ page }) => {
    await gotoScenario(page, "relay-offline");
    const chats = page.getByLabel("chats", { exact: true });

    const cached = chats.getByRole("heading", { name: /Travel Laptop/ });
    await expect(cached).toBeVisible();
    await expect(chats.getByText("cached")).toBeVisible();
    /*
      Under OFFLINE, and the row walks the heading back.

      A snapshot taken while the relay was answering records `online: true`, and that is exactly the
      claim that has stopped being checkable - so the row reports no liveness at all rather than
      carrying the stale one, which is what puts it here. Both halves, or the pane is confidently
      wrong about one machine in it.
    */
    await expect(
      chats.getByRole("group", { name: "offline machines" }).getByRole("heading", { name: /Travel Laptop/ }),
    ).toBeVisible();
    await expect(cached).toHaveAttribute("title", "liveness unknown");
  });

  test("keeps its sessions listed, because they are what the reader came back for", async ({ page }) => {
    await gotoScenario(page, "relay-offline");
    const chats = page.getByLabel("chats", { exact: true });
    // An emptied sidebar is what an outage used to amount to. The rows stay, dated.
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
    const here = machineNewChat(page, "Studio Workstation");
    await expect(here).not.toHaveAttribute("aria-disabled", "true");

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
