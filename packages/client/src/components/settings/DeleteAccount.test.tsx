import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { changeLocale } from "../../i18n/index.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { AppProvider } from "../../react/context.js";
import { createSessionStore } from "../../store/store.js";
import type { Controller } from "../../store/controller.js";
import type { JoinedServer } from "../../store/context.js";
import { DeleteAccount } from "./DeleteAccount.js";
import { deleteAccount, type DeleteAccountOutcome } from "../../relay/accounts.js";

const joined: JoinedServer = {
  serverId: "https://relay.test#u-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pk",
  secretKey: "sk",
  displayName: "tester",
};

function setup(
  outcome: DeleteAccountOutcome | Error | Promise<DeleteAccountOutcome>,
  options: { signedIn?: boolean; disconnectFails?: boolean } = {},
) {
  const token = options.signedIn === false ? undefined : "tok";
  const store = createSessionStore();
  store.getState().addServer(joined);
  const controller = {
    disconnectContext: vi.fn(async () => {
      if (options.disconnectFails) throw new Error("socket already closed");
    }),
    forgetRelayCache: vi.fn(async () => {}),
  } as unknown as Controller;
  const deleteImpl = vi.fn(async () => {
    if (outcome instanceof Error) throw outcome;
    return outcome;
  });
  const onDeleted = vi.fn();
  render(
    <AppProvider value={{ store, controller }}>
      <DeleteAccount server={joined} token={token} deleteImpl={deleteImpl} onDeleted={onDeleted} />
    </AppProvider>,
  );
  return { store, controller, deleteImpl, onDeleted };
}

function confirmWith(password: string) {
  fireEvent.click(screen.getByRole("button", { name: "Delete account..." }));
  fireEvent.change(screen.getByLabelText("Your account password"), { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
}

describe("DeleteAccount", () => {
  it("offers nothing on a membership with no token here", () => {
    setup({ kind: "deleted" }, { signedIn: false });
    expect(screen.queryByRole("button", { name: "Delete account..." })).toBeNull();
  });

  it("says what is deleted and sends nothing until the password is given and confirmed", () => {
    const { deleteImpl } = setup({ kind: "deleted" });
    fireEvent.click(screen.getByRole("button", { name: "Delete account..." }));
    expect(screen.getByText(/cannot be undone/)).toBeTruthy();
    expect(screen.getByText(/relay\.test/)).toBeTruthy();
    const confirm = screen.getByRole("button", { name: "Delete account permanently" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(deleteImpl).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Delete account..." })).toBeTruthy();
  });

  it("signs the membership out once the relay has deleted the account, and says so", async () => {
    const { store, controller, deleteImpl, onDeleted } = setup({ kind: "deleted" });
    confirmWith("hunter2-Long-enough");
    await waitFor(() => expect(store.getState().servers).toHaveLength(0));
    expect(deleteImpl).toHaveBeenCalledWith("https://relay.test", "tok", "hunter2-Long-enough", undefined);
    expect(onDeleted).toHaveBeenCalledWith(joined);
    expect(controller.disconnectContext).toHaveBeenCalledWith(joined.serverId);
    expect(controller.forgetRelayCache).toHaveBeenCalledWith(joined.serverId);
  });

  it("still removes the membership when the local clean-up fails: the account is gone either way", async () => {
    const { store, onDeleted } = setup({ kind: "deleted" }, { disconnectFails: true });
    confirmWith("hunter2-Long-enough");
    await waitFor(() => expect(store.getState().servers).toHaveLength(0));
    expect(onDeleted).toHaveBeenCalled();
    expect(screen.queryByText(/socket already closed/)).toBeNull();
  });

  it("keeps the membership, says so, and clears the field when the password is wrong", async () => {
    const { store } = setup({ kind: "password-incorrect" });
    confirmWith("nope-nope-nope");
    expect((await screen.findByRole("alert")).textContent).toBe("That password is not right. Nothing was deleted.");
    expect(store.getState().servers).toHaveLength(1);
    expect((screen.getByLabelText("Your account password") as HTMLInputElement).value).toBe("");
  });

  it("asks for a password the relay says was missing", async () => {
    setup({ kind: "password-required" });
    confirmWith("x");
    await screen.findByText("Enter your account password to delete the account.");
  });

  it("says to sign in again when the membership's token is no longer accepted", async () => {
    setup({ kind: "signed-out" });
    confirmWith("hunter2-Long-enough");
    await screen.findByText(/sign-in on this server has expired/);
  });

  it("sends one request however many times the button is pressed while it is in flight", async () => {
    let resolve!: (outcome: DeleteAccountOutcome) => void;
    const { deleteImpl } = setup(new Promise<DeleteAccountOutcome>((r) => (resolve = r)));
    fireEvent.click(screen.getByRole("button", { name: "Delete account..." }));
    fireEvent.change(screen.getByLabelText("Your account password"), { target: { value: "pw-pw-pw-pw" } });
    const button = screen.getByRole("button", { name: "Delete account permanently" });
    fireEvent.click(button);
    fireEvent.click(button);
    fireEvent.submit(button.closest("form")!);
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    expect(deleteImpl).toHaveBeenCalledTimes(1);
    resolve({ kind: "password-incorrect" });
    await screen.findByRole("alert");
  });

  it("describes a reason it does not know without claiming which one it is", async () => {
    setup({ kind: "workspace-in-use", workspaces: [{ id: "w9", name: "Future", reason: "something new" }] });
    confirmWith("hunter2-Long-enough");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Future: deleting your account would affect other people's data in it");
    expect(alert.textContent).not.toContain("only owner");
  });

  it("names the workspaces that block the deletion and why", async () => {
    const { store } = setup({
      kind: "workspace-in-use",
      workspaces: [
        { id: "w1", name: "Team", reason: "sole owner" },
        { id: "w2", name: "Old", reason: "in use" },
      ],
    });
    confirmWith("hunter2-Long-enough");
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Nothing was deleted");
    expect(alert.textContent).toContain("Team: other people use it and you are its only owner");
    expect(alert.textContent).toContain("Old: it still holds another person's machine or archive");
    expect(store.getState().servers).toHaveLength(1);
  });

  it("points an administrator at the operator", async () => {
    setup({ kind: "administrator" });
    confirmWith("hunter2-Long-enough");
    await screen.findByText(/Ask the relay's operator/);
  });

  it("shows a failed request rather than a silent nothing", async () => {
    const { store } = setup(new Error("relay unreachable"));
    confirmWith("hunter2-Long-enough");
    // The thrown message is kept as the diagnostic inside the translated frame (#1104).
    await screen.findByText(/relay unreachable/);
    expect(store.getState().servers).toHaveLength(1);
  });
});

/** In Chinese (#998): the one irreversible action in settings must be readable before it is taken. */
describe("DeleteAccount in zh-CN", () => {
  afterEach(async () => {
    await act(async () => {
      await changeLocale(DEFAULT_LOCALE);
    });
  });

  it("warns, confirms and explains a refusal in Chinese", async () => {
    await changeLocale("zh-CN");
    setup({ kind: "workspace-in-use", workspaces: [{ id: "w1", name: "Team", reason: "sole owner" }] });
    fireEvent.click(screen.getByRole("button", { name: "删除账户..." }));
    expect(screen.getByText(/这将删除你在 relay\.test 上的账户/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("你的账户密码"), { target: { value: "hunter2-Long-enough" } });
    fireEvent.click(screen.getByRole("button", { name: "永久删除账户" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("没有删除任何内容");
    expect(alert.textContent).toContain("Team：其他人在使用它，而你是它唯一的所有者");
  });

  /*
   * #1104: the two failure shapes the form can meet. A network failure is the browser's own English
   * ("Failed to fetch") and is replaced; a relay failure keeps the relay's words (its `detail` is
   * server data) but everything this client composes around them is in the reader's language.
   */
  it("names the failed operation in Chinese when the relay refuses", async () => {
    await changeLocale("zh-CN");
    // The real request helper, so the label under test is the one `deleteAccount` actually throws.
    const fetchImpl = vi.fn(async () => new Response("", { status: 500 }));
    const refusal = await deleteAccount("https://relay.test", "tok", "pw", fetchImpl as unknown as typeof fetch).catch(
      (err: unknown) => err as Error,
    );
    setup(refusal as Error);
    fireEvent.click(screen.getByRole("button", { name: "删除账户..." }));
    fireEvent.change(screen.getByLabelText("你的账户密码"), { target: { value: "hunter2-Long-enough" } });
    fireEvent.click(screen.getByRole("button", { name: "永久删除账户" }));

    expect((await screen.findByRole("alert")).textContent).toBe("删除账户 失败（500）: 中继当前不可用；请稍后再试");
  });

  it("calls a network failure from the real request unreachable, in Chinese", async () => {
    await changeLocale("zh-CN");
    const offline = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    const failure = await deleteAccount("https://relay.test", "tok", "pw", offline as unknown as typeof fetch).catch(
      (err: unknown) => err as Error,
    );
    setup(failure as Error);
    fireEvent.click(screen.getByRole("button", { name: "删除账户..." }));
    fireEvent.change(screen.getByLabelText("你的账户密码"), { target: { value: "hunter2-Long-enough" } });
    fireEvent.click(screen.getByRole("button", { name: "永久删除账户" }));

    expect((await screen.findByRole("alert")).textContent).toBe("无法连接到中继。请检查网络连接后重试。");
  });
});

describe("deleteAccount (the request)", () => {
  function respond(status: number, body: unknown) {
    return vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  }

  it("sends the password to DELETE /auth/account with the bearer, refusing redirects", async () => {
    const fetchImpl = respond(200, { userId: "u-1" });
    await expect(deleteAccount("https://relay.test/", "tok", "pw", fetchImpl as unknown as typeof fetch)).resolves.toEqual({
      kind: "deleted",
    });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://relay.test/auth/account");
    expect(init.method).toBe("DELETE");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    expect(init.body).toBe(JSON.stringify({ password: "pw" }));
    expect(init.redirect).toBe("error");
  });

  it.each([
    [401, { error: "unauthorized" }, { kind: "signed-out" }],
    [403, { error: "password required" }, { kind: "password-required" }],
    [403, { error: "password incorrect" }, { kind: "password-incorrect" }],
    [409, { error: "administrator accounts are deleted by an operator" }, { kind: "administrator" }],
    [409, { error: "workspace in use", workspaces: [{ id: "w", name: "W", reason: "in use" }] },
      { kind: "workspace-in-use", workspaces: [{ id: "w", name: "W", reason: "in use" }] }],
  ])("maps %i %j to a named outcome", async (status, body, want) => {
    await expect(deleteAccount("https://relay.test", "tok", "pw", respond(status, body) as unknown as typeof fetch)).resolves.toEqual(want);
  });

  it("throws anything the route does not name", async () => {
    await expect(deleteAccount("https://relay.test", "tok", "pw", respond(500, { error: "internal error" }) as unknown as typeof fetch)).rejects.toThrow();
  });
});
