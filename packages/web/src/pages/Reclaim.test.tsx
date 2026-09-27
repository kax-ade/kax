import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Reclaim, reclaimPath } from "./Reclaim.js";

/**
 * `/reclaim` (#880): asking for a link, and following one. What the relay does with either is
 * services/api/internal/server/reclaim_test.go; the whole flow against a real `cadre-api` is
 * e2e/signin.spec.ts.
 */

type Call = { path: string; init: RequestInit | undefined };

function stubFetch(route: (path: string) => Response, { verifying = true }: { verifying?: boolean } = {}) {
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("asking for a link", () => {
  it("says reclaim is unavailable, and offers no form, where the deployment sends no mail", async () => {
    const calls = stubFetch(() => json({ ok: true }), { verifying: false });
    render(<Reclaim navigate={vi.fn()} />);
    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("This server does not send email");
    expect(screen.queryByRole("button", { name: "Email me a link" })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("offers no form until the deployment's answer is in", async () => {
    let answer: (value: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) =>
        String(input) === "/auth/config" ? new Promise<Response>((done) => (answer = done)) : Promise.resolve(json({ ok: true })),
      ),
    );
    render(<Reclaim navigate={vi.fn()} />);
    // Held: a form here could be submitted, and would say a link is coming from a relay that sends none.
    await waitFor(() => expect(fetch).toHaveBeenCalledWith("/auth/config", expect.anything()));
    expect(screen.queryByRole("button", { name: "Email me a link" })).toBeNull();
    answer(json({ emailVerificationRequired: true }));
    expect(await screen.findByRole("button", { name: "Email me a link" })).toBeTruthy();
  });

  it("prefills the address it was sent with, posts it, and says what is true whatever it holds", async () => {
    window.history.replaceState(null, "", "/reclaim?email=owner%40example.test");
    const calls = stubFetch(() => json({ ok: true }));
    render(<Reclaim navigate={vi.fn()} />);

    expect(((await screen.findByLabelText("Email")) as HTMLInputElement).value).toBe("owner@example.test");
    await userEvent.setup().click(screen.getByRole("button", { name: "Email me a link" }));

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("If an unconfirmed account uses this address");
    expect(calls.map((call) => call.path)).toEqual(["/auth/reclaim"]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ email: "owner@example.test" });
  });

  it("says a refusal in words", async () => {
    stubFetch(() => json({ error: "Too Many Requests" }, 429));
    render(<Reclaim navigate={vi.fn()} />);
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText("Email"), "owner@example.test");
    await user.click(screen.getByRole("button", { name: "Email me a link" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Too many attempts. Wait a moment and try again.");
  });
});

describe("following a link", () => {
  async function fill(password = "owner password long"): Promise<void> {
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Display name"), "Owner");
    await user.type(screen.getByLabelText("New password"), password);
    await user.type(screen.getByLabelText("Confirm password"), password);
    await user.click(screen.getByRole("button", { name: "Reclaim address" }));
  }

  it("sends the token with the new password, and takes the token out of the address bar", async () => {
    window.history.replaceState(null, "", "/reclaim#token=the-token");
    const calls = stubFetch(() => json({ ok: true }));
    const navigate = vi.fn();
    render(<Reclaim navigate={navigate} />);

    await waitFor(() => expect(location.hash).toBe(""));
    expect(location.pathname).toBe("/reclaim");
    await fill();

    expect((await screen.findByRole("status")).textContent).toBe("The address is yours. Log in with your new password.");
    expect(calls.map((call) => call.path)).toEqual(["/auth/reclaim/confirm"]);
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      token: "the-token",
      password: "owner password long",
      displayName: "Owner",
    });
    await userEvent.setup().click(screen.getByRole("button", { name: "Log in" }));
    expect(navigate).toHaveBeenCalledWith("/login");
  });

  it("says a used or expired link is one, and a confirmed account's address is taken", async () => {
    window.history.replaceState(null, "", "/reclaim#token=spent");
    stubFetch(() => json({ error: "invalid or expired token" }, 400));
    render(<Reclaim navigate={vi.fn()} />);
    await fill();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "This link has already been used or has expired. Ask for a new one.",
    );
    cleanup();

    window.history.replaceState(null, "", "/reclaim#token=confirmed");
    stubFetch(() => json({ error: "email already registered" }, 409));
    render(<Reclaim navigate={vi.fn()} />);
    await fill();
    expect((await screen.findByRole("alert")).textContent).toBe(
      "An account already exists for that email address. Log in instead.",
    );
  });

  it("does not submit a password shorter than the relay's minimum", async () => {
    window.history.replaceState(null, "", "/reclaim#token=t");
    const calls = stubFetch(() => json({ ok: true }));
    render(<Reclaim navigate={vi.fn()} />);
    await fill("short");
    expect((screen.getByRole("button", { name: "Reclaim address" }) as HTMLButtonElement).disabled).toBe(true);
    expect(calls).toHaveLength(0);
  });
});

describe("where the token is read from", () => {
  it("picks up a link opened over the page, which changes only the fragment", async () => {
    window.history.replaceState(null, "", "/reclaim");
    const calls = stubFetch(() => json({ ok: true }));
    render(<Reclaim navigate={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Email me a link" })).toBeTruthy();

    window.history.replaceState(null, "", "/reclaim#token=pasted");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await screen.findByLabelText("New password");
    await waitFor(() => expect(location.hash).toBe(""));
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Display name"), "Owner");
    await user.type(screen.getByLabelText("New password"), "owner password long");
    await user.type(screen.getByLabelText("Confirm password"), "owner password long");
    await user.click(screen.getByRole("button", { name: "Reclaim address" }));
    await screen.findByRole("status");
    expect(JSON.parse(String(calls[0]?.init?.body)).token).toBe("pasted");
  });

  it("takes the same link out of the address bar when it is opened a second time", async () => {
    window.history.replaceState(null, "", "/reclaim#token=twice");
    stubFetch(() => json({ ok: true }));
    render(<Reclaim navigate={vi.fn()} />);
    await waitFor(() => expect(location.hash).toBe(""));
    window.history.replaceState(null, "", "/reclaim#token=twice");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
    await waitFor(() => expect(location.hash).toBe(""));
  });

  it("ignores a token in the query string: links carry it in the fragment", async () => {
    window.history.replaceState(null, "", "/reclaim?token=from-a-log");
    stubFetch(() => json({ ok: true }));
    render(<Reclaim navigate={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Email me a link" })).toBeTruthy();
  });
});

describe("reclaimPath", () => {
  it("carries the typed address, encoded, and nothing when there is none", () => {
    expect(reclaimPath("  a+b@example.test ")).toBe("/reclaim?email=a%2Bb%40example.test");
    expect(reclaimPath("   ")).toBe("/reclaim");
  });
});
