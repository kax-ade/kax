import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App, navigate } from "./App.js";

/**
 * The router, with the **real** `navigate`.
 *
 * The page tests hand each page a spy, which is right for asserting *where* a page navigates and
 * useless for the #751 defect: the spy never throws, and the defect was `history.pushState` throwing
 * a `SecurityError` on an off-origin URL *after* the sign-in had succeeded. Only the real function
 * reproduces that, so this file drives it.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("navigate", () => {
  it("is pushState, which throws on another origin -- the reason next= must be validated", () => {
    // Pinned so the premise of next.ts cannot quietly change: if this ever stops throwing, an
    // unvalidated `next` becomes an open redirect rather than a wrong error message.
    expect(() => navigate("https://evil.example/steal")).toThrow();
  });
});

describe("signing in with an off-origin next", () => {
  it("lands on the welcome page, signed in, with no error", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path) => json(path === "/auth/config" ? { emailVerificationRequired: false } : { token: "session-token", refreshToken: "r", userId: "u1" })));
    window.history.replaceState(null, "", `/login?next=${encodeURIComponent("https://evil.example/steal")}`);
    const user = userEvent.setup();
    render(<App />);

    await user.type(await screen.findByLabelText("Email"), "person@example.test");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Log in" }));

    // The welcome page, which is the only page with a "Register" button.
    await screen.findByRole("button", { name: "Register" });
    expect(window.location.pathname).toBe("/");
    expect(window.location.origin).toBe("http://localhost:3000");
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("follows a same-origin next through the real router", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path) => json(path === "/auth/config" ? { emailVerificationRequired: false } : { token: "session-token", refreshToken: "r", userId: "u1" })));
    window.history.replaceState(null, "", `/login?next=${encodeURIComponent("/device?user_code=ABCD-1234")}`);
    const user = userEvent.setup();
    render(<App />);

    await user.type(await screen.findByLabelText("Email"), "person@example.test");
    await user.type(screen.getByLabelText("Password"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "Log in" }));

    await waitFor(() => expect(window.location.pathname).toBe("/device"));
    expect(await screen.findByText("ABCD-1234")).toBeTruthy();
  });
});
