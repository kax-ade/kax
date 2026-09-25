import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { pickOption } from "../test-support/select.js";
import { PresenceAvatars } from "./PresenceAvatars.js";

function noop(): Controller {
  return {} as unknown as Controller;
}

function seeded(viewers: Array<{ userId: string; name: string; role?: "owner" | "collaborator" | "observer"; verified?: boolean }>) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "presence", sessionId: "s-1", viewers });
  return render(
    <AppProvider value={{ store, controller: noop() }}>
      <PresenceAvatars sessionId="s-1" />
    </AppProvider>,
  );
}

describe("PresenceAvatars", () => {
  it("renders one face per viewer up to 3, then a count", () => {
    seeded([
      { userId: "u-1", name: "Alice", role: "owner" },
      { userId: "u-2", name: "Bob", role: "collaborator" },
      { userId: "u-3", name: "Charlie", role: "observer" },
      { userId: "u-4", name: "Dana", role: "collaborator" },
    ]);

    // One letter, not two: this is a face at 20px on a 40px title strip, and the two-letter badge it
    // replaced is exactly the thing nobody could decode.
    expect(screen.getByText("A")).toBeDefined();
    expect(screen.getByText("B")).toBeDefined();
    expect(screen.getByText("C")).toBeDefined();
    expect(screen.queryByText("D")).toBeNull();
    expect(screen.getByText("+1")).toBeDefined();
  });

  it("renders nothing when no viewers are present", () => {
    const store = createSessionStore();
    const { container } = render(
      <AppProvider value={{ store, controller: noop() }}><PresenceAvatars sessionId="s-empty" /></AppProvider>,
    );

    expect(container.firstChild).toBeNull();
  });

  /*
    The announcement duty the deleted `Viewing:` strip carried, which is the half of this change that
    is easy to lose: the faces are `aria-hidden` (a picture repeats a name a screen reader is already
    given), so without a plain sentence in the status region a reader relying on one would be told
    nothing at all when somebody joined the session they are typing into.
  */
  it("names every viewer in a polite status region, overflow included", () => {
    seeded([
      { userId: "u-1", name: "Alice", role: "owner" },
      { userId: "u-2", name: "Bob", role: "collaborator" },
      { userId: "u-3", name: "Charlie", role: "observer" },
      { userId: "u-4", name: "Dana", role: "collaborator" },
    ]);

    const region = screen.getByRole("status", { name: "viewers" });
    expect(region.textContent).toContain("Viewing: Alice, Bob, Charlie, Dana");
  });

  /*
    Owner and observer are marked on the face itself, because at this size there is no room for the
    labelled row they get inside the card. Asserted through the class rather than a glyph: the ring
    *is* the marker now, so a change that dropped it would otherwise pass silently.
  */
  it("rings the owner and dims an observer", () => {
    seeded([
      { userId: "u-1", name: "Alice", role: "owner" },
      { userId: "u-3", name: "Charlie", role: "observer" },
    ]);

    expect(screen.getByText("A").className).toContain("ring-warn");
    expect(screen.getByText("C").className).toContain("opacity-60");
    expect(screen.getByText("C").className).not.toContain("ring-warn");
  });

  /** Each face opens that person's card, which is where the role control and the facts now live. */
  it("wraps each face in a trigger naming who it is about", () => {
    seeded([{ userId: "u-1", name: "Alice", role: "owner" }]);

    expect(screen.getByRole("button", { name: "about Alice" })).toBeDefined();
  });

  /*
    The `+N` opens the people it is hiding, and that is not polish.

    `UserProfile` is now the *only* place in the app a session role can be granted -- the share
    dialog does not offer one -- so an inert count would leave an owner with five viewers unable to
    change the fifth one's role at all. It was a bare `<span>` when this component was written,
    which was harmless only while the role control still lived in the strip beside it.
  */
  it("opens a card for a hidden viewer from the overflow count", async () => {
    const store = createSessionStore();
    store.getState().setUserId("u-1");
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Alice", role: "owner", verified: true },
        { userId: "u-2", name: "Bob", role: "collaborator", verified: true },
        { userId: "u-3", name: "Charlie", role: "observer", verified: true },
        { userId: "u-4", name: "Dana", role: "collaborator", verified: true },
      ],
    });
    const controller = { grantRole: vi.fn() } as unknown as Controller;
    render(
      <AppProvider value={{ store, controller }}>
        <PresenceAvatars sessionId="s-1" />
      </AppProvider>,
    );

    const more = screen.getByRole("button", { name: "1 more viewer" });
    fireEvent.click(more);

    // Dana is in the overflow, so her name and her own card trigger are behind it.
    const hidden = await screen.findByRole("button", { name: "about Dana" });
    fireEvent.click(hidden);

    // And the whole point: the owner can reach her role from here.
    const trigger = await screen.findByLabelText("role for Dana");
    await pickOption(userEvent.setup(), trigger, "Observer");
    expect((controller as unknown as { grantRole: ReturnType<typeof vi.fn> }).grantRole)
      .toHaveBeenCalledWith("s-1", "u-4", "observer");
  });
});

/**
 * A viewer the relay did not verify is marked as such, without a click.
 *
 * The strip this component replaced drew a `✓` beside every verified name; moving the fact into
 * `UserProfile` put it one click deep, and a daemon-declared viewer can assert any `userId` and
 * `name` -- so an unmarked roster shows a name of somebody's choosing beside the real owner of that
 * id's picture. Asserted on the accessible name as well as the class, because the visual mark is
 * not something a screen reader has.
 */
describe("viewers the relay has not verified", () => {
  it("marks them, and says so in the accessible name", () => {
    // A *relay* context, because only a relay verifies anybody -- see the component.
    const store = createSessionStore();
    const context = emptyContext("relay", "srv-1");
    context.relayUrl = "wss://relay.example";
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: "srv-1" });
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-real", name: "Bea", role: "collaborator", verified: true },
        { userId: "u-spoof", name: "Bea", role: "collaborator" },
      ],
    });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <PresenceAvatars sessionId="s-1" />
      </AppProvider>,
    );

    expect(screen.getByLabelText("about Bea")).toBeTruthy();
    const unverified = screen.getByLabelText("about Bea (not verified by the relay)");
    expect(unverified.querySelector(".grayscale")).toBeTruthy();
  });

  // A person's verification does not change with their place in the roster: the fourth viewer, in
  // the overflow list, is marked exactly as the first three are.
  it("marks an unverified viewer in the overflow list the same way", async () => {
    const store = createSessionStore();
    const context = emptyContext("relay", "srv-1");
    context.relayUrl = "wss://relay.example";
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: "srv-1" });
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-1", name: "Ann", role: "collaborator", verified: true },
        { userId: "u-2", name: "Ben", role: "collaborator", verified: true },
        { userId: "u-3", name: "Cat", role: "collaborator", verified: true },
        { userId: "u-4", name: "Dee", role: "collaborator" },
      ],
    });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <PresenceAvatars sessionId="s-1" />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "1 more viewer" }));
    const hidden = await screen.findByRole("button", { name: "about Dee (not verified by the relay)" });
    expect(hidden.querySelector(".grayscale")).toBeTruthy();
  });
});
