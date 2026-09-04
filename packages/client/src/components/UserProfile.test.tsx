import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { emptyContext } from "../store/context.js";
import { pickOption } from "../test-support/select.js";
import { UserProfile } from "./UserProfile.js";

function makeController() {
  return { grantRole: vi.fn() } as unknown as Controller & { grantRole: ReturnType<typeof vi.fn> };
}

type Role = "owner" | "collaborator" | "observer";

/**
 * A store where `me` is on the roster of `s-1` with the given role, beside one other person.
 *
 * `setUserId` is what makes the card's "am I the owner *here*" question answerable at all -
 * without it the reader is nobody, `mayGrant` is false for everyone, and every case in this file
 * would pass for the wrong reason.
 */
function seed(myRole: Role, theirRole: Role = "collaborator") {
  const store = createSessionStore();
  store.getState().setUserId("u-me");
  store.getState().applyEvent({
    type: "presence",
    sessionId: "s-1",
    viewers: [
      { userId: "u-me", name: "Me", role: myRole, verified: true },
      { userId: "u-them", name: "Bea", role: theirRole, verified: true },
    ],
  });
  return store;
}

function show(store: ReturnType<typeof createSessionStore>, controller: Controller, props: Record<string, unknown>) {
  return render(
    <AppProvider value={{ store, controller }}>
      <UserProfile userId="u-them" {...props} />
    </AppProvider>,
  );
}

describe("UserProfile as the home of the role control", () => {
  /*
    The control the deleted `Viewing:` strip carried, under the same condition it applied inline.
  */
  it("offers an owner a role control for somebody else, and grants on the session it was opened from", async () => {
    const controller = makeController();
    show(seed("owner"), controller, { sessionId: "s-1" });

    // The rendered label rather than a `.value`: the control is a Radix trigger now, so what it
    // exposes is the selected row's text. See `test-support/select.ts`.
    const trigger = screen.getByLabelText("role for Bea");
    expect(trigger.textContent).toBe("Collaborator");
    await pickOption(userEvent.setup(), trigger, "Observer");
    expect(controller.grantRole).toHaveBeenCalledWith("s-1", "u-them", "observer");
  });

  it("gives a collaborator the read-only fact instead", () => {
    show(seed("collaborator"), makeController(), { sessionId: "s-1" });

    expect(screen.queryByLabelText("role for Bea")).toBeNull();
    expect(screen.getByText("Collaborator")).toBeDefined();
  });

  /*
    An owner who demoted themselves would be the last owner gone from a session nobody else can
    grant on. The strip refused it and so does the card.
  */
  it("never offers an owner a control over their own role", () => {
    const store = seed("owner");
    render(
      <AppProvider value={{ store, controller: makeController() }}>
        <UserProfile userId="u-me" sessionId="s-1" />
      </AppProvider>,
    );

    expect(screen.queryByLabelText("role for Me")).toBeNull();
  });

  /*
    A card opened from a mention or the machine list has no session, so there is nothing `grantRole`
    could be called with - and an owner elsewhere must not be handed a control that would guess.
  */
  it("stays read-only when the card was not opened from a session", () => {
    show(seed("owner"), makeController(), {});

    expect(screen.queryByLabelText("role for Bea")).toBeNull();
  });

  /*
    A role is a fact about one session, so a card opened from `s-1` must not print the one from `s-2`.

    The lookup walks every session's roster, because it is also what answers "is this person online
    at all" for a card opened from a mention. That fallback is right for the *status* row and wrong
    for the *role* row: somebody can be an owner next door and an observer here, or -- as below --
    absent here entirely. Reporting the neighbouring role would be bad enough on its own; pairing it
    with a control that grants into `s-1` would let an owner change a role they were never shown.
  */
  it("does not report a role from a session other than the one it was opened from", () => {
    const store = createSessionStore();
    store.getState().setUserId("u-me");
    // I own s-1. Bea is not in it -- she is watching s-2, as its owner.
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-me", name: "Me", role: "owner", verified: true }],
    });
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-2",
      viewers: [{ userId: "u-them", name: "Bea", role: "owner", verified: true }],
    });

    const controller = makeController();
    show(store, controller, { sessionId: "s-1" });

    // She is online -- that much is true of the person rather than of the session.
    expect(screen.getByText("Online")).toBeDefined();
    // But not "Owner", which is only true of s-2.
    expect(screen.queryByText("Owner")).toBeNull();
    expect(screen.queryByLabelText("role for Bea")).toBeNull();
  });

  /*
    The tick the strip drew beside a name, now a labelled row. The glyph meant "the relay
    authenticated them, rather than a daemon merely reporting them", which is a security-relevant
    distinction nobody could read off a check mark.
  */
  it("spells out what the strip's bare tick meant", () => {
    show(seed("collaborator"), makeController(), { sessionId: "s-1" });

    expect(screen.getByText("relay-verified")).toBeDefined();
  });
});

/**
 * The reader's identity in a **relay** session, which is the only place role granting happens.
 *
 * Every other fixture in this file makes the two ids the same string -- `setUserId("u-me")` and a
 * roster that also says `u-me` -- so it cannot tell `state.userId` from `selectViewerUserId`, and
 * neither could the scenario registry (`setUserId("gui-scenario")` beside a `RELAY_USER` whose id
 * is also `gui-scenario`). That is why reading the wrong one survived review.
 *
 * Here they differ, as they always do in production: `state.userId` is the per-install
 * `gui-xxxxxx` and the roster carries relay ids. A card that compares against the local id finds
 * the reader nowhere in the roster, so `mayGrant` is false and the `<select>` never renders --
 * which took role granting out of the product entirely, this card being the only way in.
 */
describe("the role control, in a relay session", () => {
  const SERVER_ID = "srv-1";

  function seedRelay(myRole: Role) {
    const store = createSessionStore();
    // The per-install id, which no other participant has ever seen.
    store.getState().setUserId("gui-abc123");
    store.getState().addServer({
      serverId: SERVER_ID,
      relayUrl: "wss://relay.example",
      userId: "u-relay-me",
      publicKey: "pk",
      secretKey: "sk",
      displayName: "Me",
    });
    const context = emptyContext("relay", SERVER_ID);
    context.relayUrl = "wss://relay.example";
    context.identity = { userId: "u-relay-me", publicKey: "pk", secretKey: "sk", displayName: "Me" };
    store.getState().upsertContext(context);
    store.getState().setActiveScope({ contextId: SERVER_ID });
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [
        { userId: "u-relay-me", name: "Me", role: myRole, verified: true },
        { userId: "u-them", name: "Bea", role: "collaborator", verified: true },
      ],
    });
    return store;
  }

  it("offers the owner a role control, using the relay identity rather than the local one", () => {
    show(seedRelay("owner"), makeController(), { sessionId: "s-1" });
    expect(screen.getByRole("combobox")).toBeTruthy();
  });

  it("still refuses it to a collaborator", () => {
    show(seedRelay("collaborator"), makeController(), { sessionId: "s-1" });
    expect(screen.queryByRole("combobox")).toBeNull();
  });
});
