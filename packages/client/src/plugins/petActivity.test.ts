import { afterEach, describe, expect, it, vi } from "vitest";
import { createPetActivityTracker, PET_ACTIVITY_IDLE_MS, PET_ACTIVITY_TYPING_MS, petActivityFor } from "./petActivity.js";

const base = { foreground: true, typingTarget: false, typingUntil: 0, lastInteractionAt: 1_000, now: 1_000 };

describe("petActivityFor", () => {
  it("sleeps when the page is not in the foreground", () => {
    expect(petActivityFor({ ...base, foreground: false })).toBe("idle");
  });

  it("mirrors typing while an input event is still fresh", () => {
    expect(petActivityFor({
      ...base,
      typingTarget: true,
      typingUntil: base.now + PET_ACTIVITY_TYPING_MS,
    })).toBe("typing");
  });

  it("shows the viewing scene after typing settles", () => {
    expect(petActivityFor({
      ...base,
      typingTarget: true,
      typingUntil: base.now - 1,
    })).toBe("viewing");
  });

  it("goes idle after the recent interaction window expires", () => {
    expect(petActivityFor({
      ...base,
      now: base.lastInteractionAt + PET_ACTIVITY_IDLE_MS + 1,
    })).toBe("idle");
  });
});

describe("createPetActivityTracker", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("tracks composer input, window focus, and cleanup", () => {
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    let now = 1_000;
    const tracker = createPetActivityTracker(document, window, () => now);
    const composer = document.createElement("textarea");
    composer.setAttribute("data-cadre-composer", "");
    document.body.append(composer);
    composer.focus();

    expect(tracker.current()).toBe("viewing");
    composer.dispatchEvent(new Event("input", { bubbles: true }));
    expect(tracker.current()).toBe("typing");
    now += PET_ACTIVITY_TYPING_MS + 1;
    expect(tracker.current()).toBe("viewing");

    window.dispatchEvent(new Event("blur"));
    expect(tracker.current()).toBe("idle");
    window.dispatchEvent(new Event("focus"));
    expect(tracker.current()).toBe("viewing");

    tracker.dispose();
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
    expect(tracker.current()).toBe("viewing");
  });
});
