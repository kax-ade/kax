import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Login } from "./Login.js";

/**
 * The login page.
 *
 * The case that gives this file its reason is the last block: an off-origin `next` is not an open
 * redirect -- `pushState` refuses it -- but it used to throw *after* the token was stored, into the
 * handler that reports a failed login, so a user who had just signed in was told they had not
 * (#751).
 */

type Call = { path: string; init: RequestInit | undefined };

function stubFetch(route: (path: string) => Response | Promise<Response>, { verifying = true }: { verifying?: boolean } = {}) {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      // The page's read of the deployment, answered here and not recorded: see auth-config.ts.
      if (String(input) === "/auth/config") return json({ emailVerificationRequired: verifying });
      calls.push({ path: String(input), init });
      return route(String(input));
    }),
  );
  return calls;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const SESSION = { token: "session-token", refreshToken: "refresh", userId: "u1", displayName: "A Person" };

async function signIn(email = "person@example.test", password = "correct horse battery"): Promise<void> {
  const user = userEvent.setup();
  await user.type(screen.getByLabelText("Email"), email);
  await user.type(screen.getByLabelText("Password"), password);
  await user.click(screen.getByRole("button", { name: "Log in" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("reclaiming an address (#880)", () => {
  it("links to the reclaim page with the address already typed", async () => {
    stubFetch(() => json(SESSION));
    const navigate = vi.fn();
    render(<Login navigate={navigate} />);
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Email"), "owner@example.test");
    await user.click(screen.getByRole("link", { name: "Someone else registered your email address?" }));
    expect(navigate).toHaveBeenCalledWith("/reclaim?email=owner%40example.test");
  });

  it("does not offer reclaim where the deployment sends no mail", async () => {
    stubFetch(() => json(SESSION), { verifying: false });
    render(<Login navigate={vi.fn()} />);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/auth/config", expect.anything()));
    await userEvent.setup().type(screen.getByLabelText("Email"), "owner@example.test");
    expect(screen.queryByRole("link", { name: "Someone else registered your email address?" })).toBeNull();
  });
});

describe("logging in", () => {
  it("stores the token and navigates to the welcome page by default", async () => {
    stubFetch(() => json(SESSION));
    const navigate = vi.fn();
    render(<Login navigate={navigate} />);
    await signIn();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
  });

  // The button is disabled while the request is in flight, so its "Logging in..." label has no
  // focus to be read from. A status region says it, and is silent before and after.
  it("announces the sign-in while it is in flight", async () => {
    let release: (response: Response) => void = () => undefined;
    stubFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
    const navigate = vi.fn();
    render(<Login navigate={navigate} />);
    // Mounted and empty before the click: a region that arrives holding its words is usually not
    // read. The same node then carries the busy words, and empties again once the request settles.
    const [region, ...others] = screen.getAllByRole("status");
    expect(others).toHaveLength(0);
    expect(region!.textContent).toBe("");
    await signIn();

    await waitFor(() => expect(region!.textContent).toBe("Logging in..."));
    expect(screen.getAllByRole("status")).toEqual([region]);
    release(json(SESSION));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    await waitFor(() => expect(region!.textContent).toBe(""));
  });

  it("sends the trimmed address, so a trailing space does not become a 401", async () => {
    const calls = stubFetch(() => json(SESSION));
    render(<Login navigate={vi.fn()} />);
    await signIn("  person@example.test  ");

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      email: "person@example.test",
      password: "correct horse battery",
    });
  });

  it("says the password does not match, in words rather than in 'unauthorized'", async () => {
    stubFetch(() => json({ error: "unauthorized" }, 401));
    render(<Login navigate={vi.fn()} />);
    await signIn();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("That email and password do not match an account.");
    expect(alert.textContent).not.toContain("unauthorized");
  });

  it("passes a 403 through as the verification sentence an unconfirmed account needs", async () => {
    stubFetch(() => json({ error: "email not verified" }, 403));
    render(<Login navigate={vi.fn()} />);
    await signIn();

    expect((await screen.findByRole("alert")).textContent).toBe(
      "Check your email and confirm your address before logging in.",
    );
  });
});

describe("next=", () => {
  it("navigates to a same-origin path after a successful sign-in", async () => {
    stubFetch(() => json(SESSION));
    window.history.replaceState(null, "", "/login?next=%2Fdevice%3Fuser_code%3DABCD-1234");
    const navigate = vi.fn();
    render(<Login navigate={navigate} />);
    await signIn();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/device?user_code=ABCD-1234"));
  });

  it("falls back to the welcome page for an off-origin next, signed in and without an error", async () => {
    stubFetch(() => json(SESSION));
    window.history.replaceState(null, "", `/login?next=${encodeURIComponent("https://evil.example/steal")}`);
    const navigate = vi.fn();
    render(<Login navigate={navigate} />);
    await signIn();

    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/"));
    // The three assertions that are the defect: signed in, told nothing is wrong, and not sent away.
    expect(localStorage.getItem("cadre.relay.token")).toBe("session-token");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(navigate).not.toHaveBeenCalledWith("https://evil.example/steal");
  });

  it("carries the validated next through to the register link", async () => {
    // A user who landed on /login?next=... and chooses "Create account" must still be sent back to
    // where they were going -- and an off-origin one must not survive the round trip either.
    const user = userEvent.setup();
    const navigate = vi.fn();
    window.history.replaceState(null, "", "/login?next=%2Fdevice%3Fuser_code%3DABCD-1234");
    render(<Login navigate={navigate} />);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(navigate).toHaveBeenCalledWith(`/register?next=${encodeURIComponent("/device?user_code=ABCD-1234")}`);

    cleanup();
    window.history.replaceState(null, "", `/login?next=${encodeURIComponent("https://evil.example/steal")}`);
    render(<Login navigate={navigate} />);
    await user.click(screen.getByRole("button", { name: "Create account" }));
    expect(navigate).toHaveBeenLastCalledWith("/register?next=%2F");
  });
});
