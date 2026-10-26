import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { SendFailureNotice } from "./SendFailureNotice.js";

function mount(onResend?: (draft: string) => void) {
  const store = createSessionStore();
  store.getState().setSendFailure("s-1", {
    sessionId: "s-1",
    what: "Your message was not sent",
    draft: "run the migration",
    draftMentions: [{ userId: "u-ada", name: "Ada" } as never],
  });
  render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <SendFailureNotice sessionId="s-1" {...(onResend ? { onResend } : {})} />
    </AppProvider>,
  );
  return store;
}

describe("SendFailureNotice", () => {
  it("sends the reader's text again by hand, and clears itself first", () => {
    const onResend = vi.fn();
    const store = mount(onResend);

    fireEvent.click(screen.getByRole("button", { name: "Send again" }));

    // With the people it mentioned, so they are told this time too.
    expect(onResend).toHaveBeenCalledWith("run the migration", [{ userId: "u-ada", name: "Ada" }]);
    expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
  });

  it("offers no resend where the surface did not ask for one", () => {
    // The terminal shows the same notice for a refused keystroke; "again" would mean something else.
    mount();

    expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
    expect(screen.getByText("run the migration")).toBeDefined();
  });
});
