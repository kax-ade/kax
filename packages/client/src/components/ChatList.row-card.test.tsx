import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SessionRow } from "./ChatList.js";

/**
 * **A session row's card is for the row, not for its buttons** (`hoverCard.ts`).
 *
 * The row carries Pin, Archive and `...`, each with its own tooltip. The card used to open after
 * resting anywhere on the row -- including on one of those -- and cover the label saying what the
 * button does. It now opens only over the rest of the row, and closes when the pointer reaches a
 * button after a short crossing grace period. Its own file because the delays are the behaviour.
 */

const session: SessionSummary = {
  sessionId: "s-1",
  machineId: "m-1",
  vendor: "claude",
  cwd: "C:/work/cadre",
  name: "Fix the transport race",
  status: "running",
  startedAt: "2026-06-15T09:00:00.000Z",
  lastSeq: -1,
  state: "alive" as const,
};

function mount(summary: SessionSummary = session) {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: { setSessionDone: vi.fn() } as unknown as Controller }}>
      <ul>
        <SessionRow session={summary} title="Fix the transport race" when="2m ago" active={false} mentions={0} onOpenSession={vi.fn()} />
      </ul>
    </AppProvider>,
  );
}

const card = () => screen.queryByLabelText("details for Fix the transport race");
const row = () => screen.getByRole("button", { name: /^open session Fix the transport race/ });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("the session row's card", () => {
  it.each(["claude", "codex", "gemini"] as const)("places the %s provider in the status slot, separate from the timestamp", (vendor) => {
    mount({ ...session, vendor });
    const provider = row().querySelector("[data-session-provider]")!;
    expect(provider.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon")).toBe(vendor);
    expect(provider.querySelector("[data-session-status-dot]")).not.toBeNull();
    expect(provider.textContent).not.toContain("2m ago");
    expect(row().querySelector("[data-session-time]")?.textContent).toBe("2m ago");
  });
  it.each([ ["claude", "Claude"], ["codex", "Codex"], ["gemini", "Gemini"] ] as const)("names the %s provider and recorded model", (vendor, label) => {
    mount({ ...session, vendor, model: "custom-model" });
    fireEvent.pointerOver(row());
    advance(750);
    expect(within(card()!).getByText(label)).toBeDefined();
    expect(within(card()!).getByText("custom-model")).toBeDefined();
  });

  it("shows the recorded endpoint without URL credentials", () => {
    mount({ ...session, endpoint: "https://alice:secret@gateway.example/v1?api_key=secret#secret" });
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()!.textContent).toContain("https://gateway.example/v1");
    expect(card()!.textContent).not.toContain("secret");
  });

  it("opens after the pointer rests on the row", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()).not.toBeNull();
  });

  it.each([
    ["pin session Fix the transport race"],
    ["archive session Fix the transport race"],
    ["more actions for Fix the transport race"],
  ])("does not open while the pointer rests on %s", (name) => {
    mount();
    fireEvent.pointerOver(screen.getByRole("button", { name }));
    advance(1000);
    expect(card()).toBeNull();
  });

  it("closes after resting on a row action, and cancels a pending open", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    expect(card()).not.toBeNull();
    fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    advance(250);
    expect(card()).toBeNull();

    fireEvent.pointerOver(row());
    advance(400);
    fireEvent.pointerOver(screen.getByRole("button", { name: "more actions for Fix the transport race" }));
    advance(1000);
    expect(card()).toBeNull();
  });

  it("does not restart its countdown as the pointer moves between the row's own children", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(500);
    fireEvent.pointerOver(row().querySelector("span")!);
    advance(250);
    expect(card()).not.toBeNull();
  });

  it("stays open across the actions and gap into the card, then closes after leaving it", () => {
    mount();
    fireEvent.pointerOver(row());
    advance(750);
    fireEvent.pointerOver(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    fireEvent.pointerLeave(row().closest("li")!);
    advance(100);
    fireEvent.pointerEnter(card()!);
    advance(300);
    expect(card()).not.toBeNull();
    fireEvent.pointerLeave(card()!);
    advance(250);
    expect(card()).toBeNull();
  });

  it("keeps the card while focus moves between the row and card and closes on focus outside", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    expect(document.activeElement).toBe(card());
    fireEvent.pointerLeave(row().closest("li")!);
    advance(300);
    expect(card()).not.toBeNull();
    act(() => row().focus());
    expect(card()).not.toBeNull();
    fireEvent.blur(row(), { relatedTarget: document.body });
    expect(card()).toBeNull();
  });

  it("returns card focus to the row on Escape without reopening", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    expect(document.activeElement).toBe(card());
    fireEvent.keyDown(card()!, { key: "Escape" });
    advance(0);
    expect(card()).toBeNull();
    expect(document.activeElement).toBe(row());
    advance(1000);
    expect(card()).toBeNull();
  });

  it("keeps the card when focus returns to the row and the pointer leaves", () => {
    mount();
    act(() => row().focus());
    advance(750);
    fireEvent.keyDown(row(), { key: "ArrowRight" });
    act(() => row().focus());
    fireEvent.pointerLeave(row().closest("li")!);
    advance(300);
    expect(document.activeElement).toBe(row());
    expect(card()).not.toBeNull();
  });
});

/**
 * #998 §4: a mirrored conversation a live process holds reads **running**, and ended only once
 * nothing holds it. Both vendors, because the rule is about occupancy, not about whose file it is.
 */
describe("a mirrored row's status", () => {
  const statusOf = () => row().querySelector("[data-session-status-dot] span")?.getAttribute("title");

  it.each(["claude", "codex"] as const)("shows a %s mirror a live process holds as running, even when it reads ended", (vendor) => {
    mount({ ...session, vendor, status: "ended", state: "occupied", tracked: false });
    expect(statusOf()).toContain("running");
    expect(row().getAttribute("aria-label")).toContain("running");
  });

  it.each(["claude", "codex"] as const)("shows a %s mirror nothing holds as ended", (vendor) => {
    mount({ ...session, vendor, status: "ended", state: "dead", tracked: false });
    expect(statusOf()).toContain("ended");
    expect(row().getAttribute("aria-label")).toContain("ended");
  });

  it("leaves an occupied session's error alone", () => {
    mount({ ...session, status: "error", state: "occupied", tracked: false });
    expect(statusOf()).toContain("error");
  });
});
