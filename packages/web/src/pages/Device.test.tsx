import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Device } from "./Device.js";
import { Verify } from "./Verify.js";

/**
 * `/verify` and `/device`, the two pages a person arrives at from somewhere else -- a mailed link,
 * a `cadre login` prompt -- and therefore never sees the app's own navigation.
 *
 * Both are one round trip and a sentence, so what is worth pinning is which sentence: the relay's
 * wire values (`invalid or expired token`, `invalid request`) are the ones most likely to reach a
 * user here, because there is no form to hide them behind.
 */

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(route: (path: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return route(String(input));
    }),
  );
  return calls;
}

/** The body the page sent to `/auth/device/approve`, parsed. */
function approvalBody(): Record<string, unknown> {
  const call = (vi.mocked(fetch).mock.calls as [RequestInfo | URL, RequestInit | undefined][]).find(
    ([input]) => String(input) === "/auth/device/approve",
  );
  return JSON.parse(String(call?.[1]?.body ?? "{}")) as Record<string, unknown>;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

describe("the verify page", () => {
  it("redeems the token from the link and says so", async () => {
    const calls = stubFetch(() => json({ ok: true }));
    window.history.replaceState(null, "", "/verify?token=abc123");
    render(<Verify navigate={vi.fn()} />);

    expect(await screen.findByText("Email verified. You can now log in.")).toBeTruthy();
    // The token is a credential in a URL: it must be sent, and encoded rather than concatenated.
    expect(calls[0]).toBe("/auth/verify?token=abc123");
  });

  it("says a used or stale link is used or stale, without claiming to know which", async () => {
    stubFetch(() => json({ error: "invalid or expired token" }, 400));
    window.history.replaceState(null, "", "/verify?token=spent");
    render(<Verify navigate={vi.fn()} />);

    const status = await screen.findByRole("status");
    expect(status.textContent).toContain("already been used or has expired");
    expect(status.textContent).not.toContain("invalid or expired token");
  });

  it("says the link is missing a token at all, without asking the relay", async () => {
    const calls = stubFetch(() => json({ ok: true }));
    window.history.replaceState(null, "", "/verify");
    render(<Verify navigate={vi.fn()} />);

    expect(await screen.findByText("Missing verification token.")).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it("announces the outcome politely", async () => {
    // The text changes after a round trip with focus nowhere near it, so a screen reader needs the
    // live region to hear it at all.
    stubFetch(() => json({ ok: true }));
    window.history.replaceState(null, "", "/verify?token=abc123");
    render(<Verify navigate={vi.fn()} />);

    const status = await screen.findByRole("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
  });
});

describe("the device page", () => {
  // While approving, the region says so in the neutral hint colour; success green is the outcome's.
  it("says it is approving in a neutral colour, then the outcome in green", async () => {
    let release: (response: Response) => void = () => undefined;
    stubFetch(() => new Promise<Response>((resolve) => { release = resolve; }));
    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device?user_code=ABCD-1234");
    render(<Device navigate={vi.fn()} />);
    const region = screen.getByRole("status");

    await userEvent.setup().click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(region.textContent).toBe("Approving..."));
    expect(region.className).toBe("hint");
    release(json({ ok: true }));
    await waitFor(() => expect(region.textContent).toBe("Device approved. You can return to the app."));
    expect(region.className).toBe("success");
  });

  it("approves the code and tells the user they can go back", async () => {
    const calls = stubFetch(() => json({ ok: true }));

    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device?user_code=ABCD-1234");
    render(<Device navigate={vi.fn()} />);
    // Mounted, empty, before anything happens: a status region that arrives with its text is
    // commonly not announced.
    expect(screen.getByRole("status").textContent).toBe("");

    await userEvent.setup().click(screen.getByRole("button", { name: "Approve" }));
    expect(await screen.findByText("Device approved. You can return to the app.")).toBeTruthy();
    expect(calls).toEqual(["/auth/device/approve"]);
    // The code from the URL, not something the page invented.
    expect(approvalBody()).toEqual({ userCode: "ABCD-1234" });
  });

  it("sends an expired code back to log in, rather than stranding a dead token", async () => {
    // Access tokens live five minutes and this page keeps no refresh token, so a 401 here means
    // "sign in again", not "approval failed".
    stubFetch(() => json({ error: "unauthorized" }, 401));
    localStorage.setItem("cadre.relay.token", "expired-token");
    window.history.replaceState(null, "", "/device?user_code=ABCD-1234");
    const navigate = vi.fn();
    render(<Device navigate={navigate} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "Approve" }));

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(`/login?next=${encodeURIComponent("/device?user_code=ABCD-1234")}`),
    );
    expect(localStorage.getItem("cadre.relay.token")).toBeNull();
  });

  it("says an unknown or already-used code is no longer valid", async () => {
    stubFetch(() => json({ error: "invalid request" }, 400));
    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device?user_code=STALE-0000");
    render(<Device navigate={vi.fn()} />);

    await userEvent.setup().click(screen.getByRole("button", { name: "Approve" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("That code is not valid any more.");
    expect(alert.textContent).not.toContain("invalid request");
  });

  it("does not offer to approve when there is no code in the URL", () => {
    stubFetch(() => json({ ok: true }));
    localStorage.setItem("cadre.relay.token", "session-token");
    window.history.replaceState(null, "", "/device");
    render(<Device navigate={vi.fn()} />);

    expect(screen.getByText(/This link has no device code/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  });

  it("sends an anonymous visitor to log in, remembering which code they were approving", async () => {
    stubFetch(() => json({ ok: true }));
    window.history.replaceState(null, "", "/device?user_code=ABCD-1234");
    const navigate = vi.fn();
    render(<Device navigate={navigate} />);

    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith(`/login?next=${encodeURIComponent("/device?user_code=ABCD-1234")}`),
    );
  });
});
