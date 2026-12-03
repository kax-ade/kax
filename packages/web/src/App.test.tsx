import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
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

async function finishResponse(finish: (response: Response) => void, response: Response): Promise<void> {
  await act(async () => {
    finish(response);
    // Let the request parse the response and handle its result before checking for side effects.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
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

  it("shows and submits the current device code after navigating and going back", async () => {
    const fetchApproval = vi.fn(async (_path: RequestInfo | URL, _init?: RequestInit) => json({ ok: true }));
    vi.stubGlobal("fetch", fetchApproval);
    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device?user_code=FIRST");
    render(<App />);

    act(() => navigate("/device?user_code=SECOND"));
    expect(await screen.findByText("SECOND")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Device approved/)).toBeTruthy();
    expect(fetchApproval.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ userCode: "SECOND" }));

    window.history.back();
    expect(await screen.findByText("FIRST")).toBeTruthy();
    expect(screen.queryByText(/Device approved/)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText(/Device approved/)).toBeTruthy();
    expect(fetchApproval.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ userCode: "FIRST" }));
  });

  it("ignores an expired-token response from an approval for an earlier code", async () => {
    let finishApproval!: (response: Response) => void;
    const fetchApproval = vi.fn(() => new Promise<Response>((resolve) => { finishApproval = resolve; }));
    vi.stubGlobal("fetch", fetchApproval);
    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device?user_code=FIRST");
    render(<App />);
    await userEvent.click(screen.getByRole("button", { name: "Approve" }));

    act(() => navigate("/device?user_code=SECOND"));
    expect(await screen.findByText("SECOND")).toBeTruthy();
    await finishResponse(finishApproval, json({ error: "unauthorized" }, 401));
    expect(window.location.pathname).toBe("/device");
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
  });

  it("reports only the outcome for the current verification token", async () => {
    let finishFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => { finishFirst = resolve; });
    const fetchRoute = vi.fn(async (path: RequestInfo | URL) => {
      if (path === "/auth/config") return json({ emailVerificationRequired: true });
      if (path === "/auth/verify?token=first") return first;
      return json({ ok: true });
    });
    vi.stubGlobal("fetch", fetchRoute);
    window.history.replaceState(null, "", "/verify?token=first");
    render(<App />);
    await waitFor(() => expect(fetchRoute).toHaveBeenCalledWith("/auth/verify?token=first", expect.anything()));

    act(() => navigate("/verify?token=second"));
    expect(await screen.findByText("Email verified. You can now log in.")).toBeTruthy();
    expect(fetchRoute).toHaveBeenCalledWith("/auth/verify?token=second", expect.anything());
    await finishResponse(finishFirst, json({ error: "invalid or expired token" }, 400));
    expect(screen.getByRole("status").textContent).toBe("Email verified. You can now log in.");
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
