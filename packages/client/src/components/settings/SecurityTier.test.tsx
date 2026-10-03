import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { changeLocale, t } from "../../i18n/index.js";
import { relayFailure, RelayUnreachable } from "../../relay/errors.js";
import { DEFAULT_LOCALE } from "../../i18n/locale.js";
import { SecurityTier } from "./SecurityTier.js";
import type { JoinedServer } from "../../store/context.js";

/**
 * The state machine around the tier switch. The crypto is covered under node in
 * `relay/recovery-tier.test.ts`; what this file owns is that nothing is sent before consent, that
 * no code is shown for a write that failed, and that the tier is never overstated.
 */
const server = {
  serverId: "s-1",
  relayUrl: "https://relay.test",
  userId: "u-1",
  publicKey: "pub",
  secretKey: "sec",
  displayName: "Ada",
  usk: "USK",
} as JoinedServer;

function setup(overrides: Partial<Parameters<typeof SecurityTier>[0]> = {}) {
  const secureImpl = vi.fn(async () => ({ status: "secure" as const, code: "QRST-7HJK-2WXY-4MNP" }));
  const normalImpl = vi.fn(async () => ({ status: "normal" as const }));
  render(<SecurityTier server={server} secure={false} secureImpl={secureImpl} normalImpl={normalImpl} {...overrides} />);
  return { secureImpl, normalImpl };
}

describe("SecurityTier", () => {
  /*
   * The caveat is read while the password still works. Warning *beside* the code would arrive after
   * the tier has already moved -- too late to decline, and competing for attention with a code the
   * user is trying to write down.
   */
  it("sends nothing until the consent step is confirmed", async () => {
    const { secureImpl } = setup();

    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));

    expect(screen.getByText(/you will be shown a recovery code once/i)).toBeDefined();
    expect(secureImpl).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));
    await waitFor(() => expect(secureImpl).toHaveBeenCalledTimes(1));
  });

  it("shows the code only after the write succeeds", async () => {
    setup();
    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));
    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));

    await waitFor(() => expect(screen.getByText("QRST-7HJK-2WXY-4MNP")).toBeDefined());
  });

  // A failed write leaves the account where it was, so displaying a code -- which the user would
  // write down and keep -- would be recording a passphrase for a wrap that does not exist.
  it("shows no code when the write fails", async () => {
    setup({
      secureImpl: vi.fn(async () => {
        throw new Error("relay refused");
      }),
    });

    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));
    await userEvent.click(screen.getByRole("button", { name: "Switch to secure" }));

    // Not a relay failure nor the network, so the message is kept as the diagnostic inside the
    // translated frame (#1104).
    await waitFor(() => expect(screen.getByText("Something went wrong: relay refused")).toBeDefined());
    expect(screen.queryByText(/^[A-Z2-9]{4}-/)).toBeNull();
  });

  // Normal tier needs the account password, which this component does not hold and must not guess.
  it("requires the password before adopting normal tier", async () => {
    const { normalImpl } = setup({ secure: true });

    await userEvent.click(screen.getByRole("button", { name: "Switch to normal" }));
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Switch to normal" }).disabled).toBe(true);

    await userEvent.type(screen.getByLabelText(/confirm your account password/i), "pw");
    await userEvent.click(screen.getByRole("button", { name: "Switch to normal" }));

    await waitFor(() => expect(normalImpl).toHaveBeenCalledTimes(1));
    // Read off the recorded call rather than the typed tuple: the stub is declared with no
    // parameters, so its `mock.calls` element type is `[]` and indexing it does not typecheck.
    const [firstCall] = normalImpl.mock.calls as unknown as Array<[{ password: string }]>;
    expect(firstCall?.[0]).toMatchObject({ password: "pw" });
  });

  /*
   * An unknown tier must not render as secure. "This relay did not tell me" and "this account's
   * password cannot reach its root" are different facts, and showing the stronger sentence for the
   * first advertises a property nobody asserted -- on the one screen a user consults to find out
   * what is true.
   */
  it("does not claim secure when the relay reported no tier", () => {
    setup({ secure: undefined });

    expect(screen.getByTestId("tier-summary").textContent).toMatch(/unknown/i);
    expect(screen.getByTestId("tier-summary").textContent).not.toMatch(/^Secure tier/);
  });

  // Each tier offers only the switch that would change something.
  it("offers only the switch that changes the tier", () => {
    setup({ secure: true });
    expect(screen.queryByRole("button", { name: "Switch to secure" })).toBeNull();
    expect(screen.getByRole("button", { name: "Switch to normal" })).toBeDefined();
  });
});

/** In Chinese (#998): a tier the user cannot read is a security claim they cannot check. */
describe("SecurityTier in zh-CN", () => {
  afterEach(async () => {
    await act(async () => {
      await changeLocale(DEFAULT_LOCALE);
    });
  });

  it("states the tier, the caveat and the controls in Chinese", async () => {
    await changeLocale("zh-CN");
    setup({ secure: false });
    expect(screen.getByTestId("tier-summary").textContent).toMatch(/^普通模式/);

    await userEvent.setup().click(screen.getByRole("button", { name: "切换到安全模式" }));
    expect(screen.getByText(/恢复码只会显示一次/)).toBeDefined();
    expect(screen.getByRole("button", { name: "取消" })).toBeDefined();
    expect(screen.queryByText(/Switch to/)).toBeNull();
  });

  /** #1104: the reason a switch failed is the one thing on this screen a reader most needs. */
  async function failSwitch(failure: unknown) {
    setup({
      secureImpl: vi.fn(async () => {
        throw failure;
      }),
    });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "切换到安全模式" }));
    await user.click(screen.getByRole("button", { name: "切换到安全模式" }));
  }

  it("says the relay could not be reached, in Chinese", async () => {
    await changeLocale("zh-CN");
    await failSwitch(new RelayUnreachable("Failed to fetch"));
    await waitFor(() => expect(screen.getByText("无法连接到中继。请检查网络连接后重试。")).toBeDefined());
    expect(screen.queryByText(/Failed to fetch/)).toBeNull();
  });

  it("names the refused write in Chinese", async () => {
    await changeLocale("zh-CN");
    // Built *after* the switch, as a real failure is: the label is translated when it is thrown.
    const refusal = await relayFailure(t("connection.relayErrors.operation.storeRootWrap"), new Response("", { status: 500 }));
    await failSwitch(refusal);
    await waitFor(() => expect(screen.getByText("保存根密钥封装 失败（500）: 中继当前不可用；请稍后再试")).toBeDefined());
  });
});
