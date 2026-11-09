import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import type { JoinedServer } from "../../store/context.js";
import { DownloadMyData } from "./DownloadMyData.js";
import { exportAccount, type AccountExportOutcome } from "../../relay/accounts.js";

const joined: JoinedServer = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "tester",
};

const BYTES = new TextEncoder().encode('{"format":"cadre.account-export","version":1}');

function setup(
  outcome: AccountExportOutcome | Error,
  saved: { saved: boolean; confirmed: boolean } = { saved: true, confirmed: true },
  options: { signedIn?: boolean } = {},
) {
  // A flag rather than a `token` parameter: a default parameter also fills an explicit `undefined`.
  const token = options.signedIn === false ? undefined : "tok";
  const exportImpl = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  const saveImpl = vi.fn(async () => saved);
  render(<DownloadMyData server={joined} token={token} exportImpl={exportImpl} saveImpl={saveImpl} />);
  return { exportImpl, saveImpl };
}

const press = () => fireEvent.click(screen.getByRole("button", { name: "Download my data" }));

afterEach(async () => {
  cleanup();
  await act(async () => {
    await changeLocale(DEFAULT_LOCALE);
  });
});

describe("DownloadMyData", () => {
  it("offers nothing on a membership with no token here", () => {
    setup({ kind: "signed-out" }, undefined, { signedIn: false });
    expect(screen.queryByRole("button", { name: "Download my data" })).toBeNull();
  });

  it("fetches this membership's export and saves the relay's bytes under the relay's file name", async () => {
    const { exportImpl, saveImpl } = setup({ kind: "exported", filename: "cadre-account-export-2026-10-26.json", bytes: BYTES });
    expect(screen.getByText(/relay\.test stores about your account/)).toBeTruthy();
    press();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Your data was saved."));
    expect(exportImpl).toHaveBeenCalledWith("https://relay.test", "tok", undefined);
    expect(saveImpl).toHaveBeenCalledWith("cadre-account-export-2026-10-26.json", "application/json", BYTES);
  });

  it("says nothing was saved when the dialog is dismissed", async () => {
    setup({ kind: "exported", filename: "x.json", bytes: BYTES }, { saved: false, confirmed: false });
    press();
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Nothing was saved."));
  });

  it("does not claim a browser download was kept", async () => {
    setup({ kind: "exported", filename: "x.json", bytes: BYTES }, { saved: true, confirmed: false });
    press();
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toBe("Your data was handed to the browser to download."),
    );
  });

  it("says to sign in again when the token is no longer accepted, and saves nothing", async () => {
    const { saveImpl } = setup({ kind: "signed-out" });
    press();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toMatch(/Sign in again/));
    expect(saveImpl).not.toHaveBeenCalled();
  });

  it("shows a failed request rather than a silent nothing", async () => {
    const { saveImpl } = setup(new Error("relay exploded"));
    press();
    await waitFor(() => expect(screen.getByRole("alert").textContent).not.toBe(""));
    expect(saveImpl).not.toHaveBeenCalled();
  });

  it("speaks Chinese in zh-CN", async () => {
    await act(async () => {
      await changeLocale("zh-CN");
    });
    setup({ kind: "exported", filename: "x.json", bytes: BYTES });
    fireEvent.click(screen.getByRole("button", { name: "下载我的数据" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("你的数据已保存。"));
  });
});

describe("exportAccount (the request)", () => {
  it("sends the bearer to /auth/account/export and returns the bytes and file name", async () => {
    const fetchImpl = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(BYTES, {
        status: 200,
        headers: { "content-disposition": 'attachment; filename="cadre-account-export-2026-10-26.json"' },
      }),
    );
    const outcome = await exportAccount("https://relay.test/", "tok", fetchImpl as unknown as typeof fetch);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://relay.test/auth/account/export");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer tok");
    expect(outcome.kind).toBe("exported");
    if (outcome.kind !== "exported") return;
    expect(outcome.filename).toBe("cadre-account-export-2026-10-26.json");
    expect(new TextDecoder().decode(outcome.bytes)).toBe(new TextDecoder().decode(BYTES));
  });

  it("refuses a file name that is a path, falling back to a safe one", async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(BYTES, { status: 200, headers: { "content-disposition": 'attachment; filename="../../evil.json"' } }),
    );
    const outcome = await exportAccount("https://relay.test", "tok", fetchImpl as unknown as typeof fetch);
    expect(outcome.kind === "exported" && outcome.filename).toBe("cadre-account-export.json");
  });

  it("answers signed-out on 401 and throws on any other refusal", async () => {
    const unauthorized = vi.fn(async () => new Response('{"error":"unauthorized"}', { status: 401 }));
    expect(await exportAccount("https://relay.test", "tok", unauthorized as unknown as typeof fetch)).toEqual({
      kind: "signed-out",
    });
    const limited = vi.fn(async () => new Response("{}", { status: 429, headers: { "retry-after": "60" } }));
    await expect(exportAccount("https://relay.test", "tok", limited as unknown as typeof fetch)).rejects.toThrow();
  });
});
