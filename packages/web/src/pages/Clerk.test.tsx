import { StrictMode } from "react";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../App.js";
import { ClerkReturn } from "./Clerk.js";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  history.replaceState(null, "", "/");
});

function policy(localLoginEnabled: boolean, clerkEnabled: boolean) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            emailVerificationRequired: false,
            localLoginEnabled,
            clerkEnabled,
          }),
        ),
    ),
  );
}

describe("Clerk login policy", () => {
  it.each(["/login", "/register", "/reclaim", "/verify"])(
    "offers only Clerk on %s in Clerk-only mode",
    async (path) => {
      policy(false, true);
      history.replaceState(
        null,
        "",
        path + "?next=%2Fdevice%3Fuser_code%3DABCD-1234",
      );
      render(<App />);
      const button = await screen.findByRole("link", {
        name: "Continue with AlayaLab account",
      });
      expect(button.getAttribute("href")).toBe(
        "/auth/clerk/start?next=%2Fdevice%3Fuser_code%3DABCD-1234",
      );
      expect(screen.queryByLabelText("Password")).toBeNull();
      expect(screen.queryByLabelText("Email")).toBeNull();
      expect(
        screen.queryByRole("button", { name: "Create account" }),
      ).toBeNull();
    },
  );
  it("retains both choices on an opted-in self-hosted relay", async () => {
    policy(true, true);
    history.replaceState(null, "", "/login");
    render(<App />);
    await screen.findByRole("link", { name: "Continue with AlayaLab account" });
    expect(screen.getByLabelText("Password")).toBeTruthy();
  });
  it("retains local-only login when Clerk is off", async () => {
    policy(true, false);
    history.replaceState(null, "", "/login");
    render(<App />);
    await screen.findByLabelText("Password");
    expect(
      screen.queryByRole("link", { name: "Continue with AlayaLab account" }),
    ).toBeNull();
  });
  it("fails closed when provider discovery is unavailable", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("unavailable", { status: 503 })),
    );
    history.replaceState(null, "", "/login");
    render(<App />);
    await screen.findByRole("alert");
    expect(screen.queryByLabelText("Password")).toBeNull();
  });
  it("finishes the browser handoff once under StrictMode and retains the device destination", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            token: "cadre-token",
            next: "/device?user_code=ABCD-1234",
          }),
        ),
    );
    vi.stubGlobal("fetch", fetch);
    const navigate = vi.fn();
    render(
      <StrictMode>
        <ClerkReturn navigate={navigate} />
      </StrictMode>,
    );
    await waitFor(() =>
      expect(navigate).toHaveBeenCalledWith("/device?user_code=ABCD-1234"),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem("cadre.relay.token")).toBe("cadre-token");
  });
});
