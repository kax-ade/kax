// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Verify } from "./Verify.js";

describe("Verify page", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it("renders missing token as an error alert with recovery CTAs", () => {
    const navigate = vi.fn();
    render(<Verify token="" navigate={navigate} />);

    const alert = screen.getByRole("alert");
    expect(alert.className).toBe("error");
    expect(alert.textContent).toContain("Missing verification token");

    fireEvent.click(screen.getByRole("button", { name: "Register" }));
    expect(navigate).toHaveBeenCalledWith("/register");
  });

  it("applies semantic classes across verifying, verified, and failed outcomes", async () => {
    let resolveFetch!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      () => new Promise<Response>((resolve) => { resolveFetch = resolve; }),
    );
    const navigate = vi.fn();
    render(<Verify token="tok-ok" navigate={navigate} />);

    const verifying = screen.getByRole("status");
    expect(verifying.className).toBe("hint");
    expect(screen.queryByRole("button", { name: "Log in" })).toBeNull();

    resolveFetch(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await waitFor(() => {
      expect(screen.getByRole("status").className).toBe("success");
    });
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Register" })).toBeNull();
  });

  it("shows an error alert and Register fallback when verification fails", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "invalid_token" }), { status: 400 }),
    );
    const navigate = vi.fn();
    render(<Verify token="tok-bad" navigate={navigate} />);

    await waitFor(() => {
      expect(screen.getByRole("alert").className).toBe("error");
    });
    expect(screen.getByRole("button", { name: "Log in" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Register" })).toBeTruthy();
  });
});
