// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setToken } from "../api.js";
import { consumePendingNext, peekPendingNext } from "../next.js";
import { Join } from "./Join.js";

function futureJwt(): string {
  const header = btoa(JSON.stringify({ alg: "EdDSA", typ: "JWT" }));
  const payload = btoa(JSON.stringify({ sub: "u-1", exp: Math.floor(Date.now() / 1000) + 3600 }));
  return `${header}.${payload}.sig`;
}

describe("Join page", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
    setToken(null);
    consumePendingNext();
  });

  it("shows no workspace preview before sign-in and preserves code through login/register", () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const navigate = vi.fn();

    render(<Join code="ABCD2345EFGH6789" navigate={navigate} />);

    // Unauthenticated preview policy: zero network calls for workspace metadata.
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("link", { name: "Open in CADRE app" }).getAttribute("href")).toContain(
      "cadre://join?code=ABCD2345EFGH6789",
    );

    fireEvent.click(screen.getByRole("button", { name: "Log in" }));
    expect(navigate).toHaveBeenCalledWith("/login?next=%2Fjoin%3Fcode%3DABCD2345EFGH6789");
    expect(peekPendingNext()).toBe("/join?code=ABCD2345EFGH6789");
  });

  it("redeems the invite in-browser once authenticated", async () => {
    setToken(futureJwt());
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ workspaceId: "ws-1", name: "Acme", role: "member" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    render(<Join code="ABCD2345EFGH6789" navigate={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Acme");
    });
  });

  it("redirects back to login when the stored access token is rejected with 401", async () => {
    setToken(futureJwt());
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 }),
    );
    const navigate = vi.fn();

    render(<Join code="ABCD2345EFGH6789" navigate={navigate} />);
    fireEvent.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => {
      expect(navigate).toHaveBeenCalledWith("/login?next=%2Fjoin%3Fcode%3DABCD2345EFGH6789");
    });
  });

  it("reports a missing code clearly", () => {
    render(<Join code="" navigate={vi.fn()} />);
    expect(screen.getByRole("alert").textContent).toContain("no invite code");
  });

  it("shows a visible error alert when copying the invite code fails", async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
      configurable: true,
    });
    try {
      render(<Join code="ABCD2345EFGH6789" navigate={vi.fn()} />);
      fireEvent.click(screen.getByRole("button", { name: "Copy code" }));
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain("Could not copy");
      });
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });
});
