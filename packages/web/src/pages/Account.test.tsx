import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deleteAccount, getToken, setToken, tokenExpired } from "../api.js";
import { App } from "../App.js";
import { Account } from "./Account.js";

/**
 * `/account`: self-service account deletion (#747). What is pinned is what reaches the relay (the
 * password, to `DELETE /auth/account`, with the bearer) and which sentence each refusal becomes --
 * the route's wire values are not things to show a person.
 */

/** A JWT-shaped token whose `exp` is `seconds` from now. Unsigned: the page never verifies one. */
function jwt(seconds: number): string {
  const encode = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  return `${encode({ alg: "EdDSA" })}.${encode({ exp: Math.floor(Date.now() / 1000) + seconds })}.sig`;
}
const LIVE = jwt(300);

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function stubFetch(response: () => Response) {
  const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

async function submit(password: string) {
  await userEvent.type(screen.getByLabelText("Your password"), password);
  await userEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the account page", () => {
  // Irreversible, so it looks it - and it offers a way out, which the form used to lack.
  it("draws deletion as destructive and offers a cancel that deletes nothing", async () => {
    setToken(LIVE);
    const fetchMock = stubFetch(() => json({}));
    const navigate = vi.fn();
    render(<Account navigate={navigate} />);

    expect(screen.getByRole("button", { name: "Delete account permanently" }).className).toContain("destructive");
    // Deletion needs the password; the field says so, as the login and register fields do.
    expect((screen.getByLabelText("Your password") as HTMLInputElement).required).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(navigate).toHaveBeenCalledWith("/");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a visitor with no token to log in, and back here afterwards", async () => {
    const navigate = vi.fn();
    render(<Account navigate={navigate} />);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login?next=%2Faccount"));
  });

  it("deletes the account with the password, then forgets the token", async () => {
    setToken(LIVE);
    const fetchMock = stubFetch(() => json({ userId: "u-1" }));
    render(<Account navigate={vi.fn()} />);
    expect(screen.getByText(/cannot be undone/)).toBeTruthy();

    await submit("hunter2-Long-enough");
    expect(await screen.findByText("Your account was deleted.")).toBeTruthy();
    const [input, init] = fetchMock.mock.calls[0]!;
    expect(String(input)).toBe("/auth/account");
    expect(init?.method).toBe("DELETE");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${LIVE}`);
    expect(init?.redirect).toBe("error");
    expect(JSON.parse(String(init?.body))).toEqual({ password: "hunter2-Long-enough" });
    expect(getToken()).toBeNull();
  });

  it("keeps the token and says so when the password is wrong", async () => {
    setToken(LIVE);
    stubFetch(() => json({ error: "password incorrect" }, 403));
    render(<Account navigate={vi.fn()} />);
    await submit("wrong-one");
    expect(await screen.findByText("That password is not right. Nothing was deleted.")).toBeTruthy();
    expect(getToken()).toBe(LIVE);
  });

  it("names the workspaces that block the deletion", async () => {
    setToken(LIVE);
    stubFetch(() =>
      json({ error: "workspace in use", workspaces: [{ id: "w1", name: "Team", reason: "sole owner" }] }, 409),
    );
    render(<Account navigate={vi.fn()} />);
    await submit("hunter2-Long-enough");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Team: other people use it and you are its only owner");
    expect(getToken()).toBe(LIVE);
  });

  it("sends an expired session back through login rather than stranding it", async () => {
    setToken(LIVE);
    stubFetch(() => json({ error: "unauthorized" }, 401));
    const navigate = vi.fn();
    render(<Account navigate={navigate} />);
    await submit("hunter2-Long-enough");
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login?next=%2Faccount"));
    expect(getToken()).toBeNull();
  });
});

describe("an expired sign-in", () => {
  it("goes to log in before the password is asked for, not after", async () => {
    setToken(jwt(-60));
    const fetchMock = stubFetch(() => json({}));
    const navigate = vi.fn();
    render(<Account navigate={navigate} />);
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login?next=%2Faccount"));
    expect(getToken()).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads the token's own expiry, and treats an unreadable one as expired", () => {
    expect(tokenExpired(jwt(60))).toBe(false);
    expect(tokenExpired(jwt(-1))).toBe(true);
    expect(tokenExpired("not-a-jwt")).toBe(true);
  });
});

describe("the refusals the route names", () => {
  it.each([
    [403, { error: "password required" }, { kind: "password-required" }],
    [403, { error: "password incorrect" }, { kind: "password-incorrect" }],
    [409, { error: "administrator accounts are deleted by an operator" }, { kind: "administrator" }],
    [409, { error: "workspace in use", workspaces: [{ id: "w", name: "W", reason: "in use" }, { name: "no id" }] },
      { kind: "workspace-in-use", workspaces: [{ id: "w", name: "W", reason: "in use" }] }],
  ])("map %i %j to a named outcome", async (status, body, want) => {
    stubFetch(() => json(body, status));
    await expect(deleteAccount("pw")).resolves.toEqual(want);
  });

  it("throws what the route does not name", async () => {
    stubFetch(() => json({ error: "internal error" }, 500));
    await expect(deleteAccount("pw")).rejects.toThrow();
  });
});

describe("the welcome page", () => {
  it("always offers account deletion, signed in or not", () => {
    render(<App />);
    expect(screen.getByRole("link", { name: "Download your data or delete your account" })).toBeTruthy();
  });
});

/**
 * Reads the saved blob whichever realm made it. `response.blob()` comes from Node's own fetch, and
 * which `Blob` it builds depends on the Node version: on 22 (CI) it is Node's, which has `.text()`
 * but which jsdom's FileReader refuses as "not of type 'Blob'"; on 26 it is jsdom's, which has no
 * `.text()` and is only readable through FileReader.
 */
function readBlob(blob: Blob): Promise<string> {
  if (typeof blob.text === "function") return blob.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsText(blob);
  });
}

describe("downloading my data (#992)", () => {
  it("fetches the export with the bearer and saves it under the relay's file name", async () => {
    setToken(LIVE);
    const fetchMock = stubFetch(
      () =>
        new Response(JSON.stringify({ format: "cadre.account-export", version: 1 }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-disposition": 'attachment; filename="cadre-account-export-2026-10-26.json"',
          },
        }),
    );
    const saveImpl = vi.fn();
    render(<Account navigate={vi.fn()} saveImpl={saveImpl} />);
    await userEvent.click(screen.getByRole("button", { name: "Download my data" }));

    await waitFor(() => expect(saveImpl).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("/auth/account/export");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${LIVE}`);
    expect(init?.method ?? "GET").toBe("GET");
    const [filename, blob] = saveImpl.mock.calls[0] as [string, Blob];
    expect(filename).toBe("cadre-account-export-2026-10-26.json");
    expect(JSON.parse(await readBlob(blob))).toEqual({ format: "cadre.account-export", version: 1 });
    expect(screen.getByText("Your data was handed to the browser to download.").getAttribute("role")).toBe("status");
    // A download deletes nothing and keeps the session.
    expect(getToken()).toBe(LIVE);
  });

  it("sends an expired session through login and back", async () => {
    setToken(LIVE);
    stubFetch(() => json({ error: "unauthorized" }, 401));
    const navigate = vi.fn();
    const saveImpl = vi.fn();
    render(<Account navigate={navigate} saveImpl={saveImpl} />);
    await userEvent.click(screen.getByRole("button", { name: "Download my data" }));
    await waitFor(() => expect(navigate).toHaveBeenCalledWith("/login?next=%2Faccount"));
    expect(saveImpl).not.toHaveBeenCalled();
    expect(getToken()).toBeNull();
  });

  it("says so when the relay refuses, without saving anything", async () => {
    setToken(LIVE);
    stubFetch(
      () =>
        new Response(JSON.stringify({ statusCode: 429, error: "Too Many Requests" }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "1800" },
        }),
    );
    const saveImpl = vi.fn();
    render(<Account navigate={vi.fn()} saveImpl={saveImpl} />);
    await userEvent.click(screen.getByRole("button", { name: "Download my data" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toBe("");
    expect(alert.textContent).not.toContain("Too Many Requests");
    expect(saveImpl).not.toHaveBeenCalled();
  });
});
