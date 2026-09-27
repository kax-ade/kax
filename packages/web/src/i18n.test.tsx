import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * The Chinese catalog, end to end through a page.
 *
 * Its own file because the locale is read **once, when `i18n.ts` is first imported** (there is no
 * switcher on this surface), and vitest gives each file its own module graph. So the language is set
 * before anything imports the catalog, and every import below is dynamic.
 *
 * Key parity is not tested here: `zhCN` is annotated `typeof en`, so a missing key is a typecheck
 * failure. What only a render can show is that a refusal the relay sends in English reaches a
 * Chinese reader in Chinese -- #751's "an ALTCHA error does not reach the user as the relay's raw
 * English text".
 */

beforeAll(() => {
  Object.defineProperty(navigator, "languages", { configurable: true, get: () => ["zh-CN", "en"] });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("a Chinese reader", () => {
  it("sees the page and its refusals in Chinese, never the relay's English", async () => {
    const { Login } = await import("./pages/Login.js");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 })),
    );
    render(<Login navigate={vi.fn()} />);

    expect(document.documentElement.lang).toBe("zh-CN");
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("邮箱"), "person@example.test");
    await user.type(screen.getByLabelText("密码"), "correct horse battery");
    await user.click(screen.getByRole("button", { name: "登录" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("邮箱和密码与任何账户都不匹配。");
  });

  it("gets every proof-of-work refusal in Chinese", async () => {
    const i18next = (await import("i18next")).default;
    await import("./i18n.js");
    const { describeFailure } = await import("./api-errors.js");
    const { ApiError } = await import("./api.js");
    const t = i18next.t.bind(i18next);

    for (const code of ["altcha required", "altcha invalid", "altcha expired"]) {
      const sentence = describeFailure(t, new ApiError({ status: 400, code, retryAfterSeconds: null }), {
        generic: "register.failed",
      });
      // CJK and nothing of the sentinel: the relay's wording does not leak into a translation.
      expect(sentence, code).toMatch(/[一-鿿]/);
      expect(sentence, code).not.toContain("altcha");
    }
  });
});
