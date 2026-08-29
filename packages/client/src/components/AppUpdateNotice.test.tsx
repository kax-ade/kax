/**
 * The app half of auto-update, and specifically the opt-in that makes it hands-off.
 *
 * The behaviour under test is the one the 2026-08-29 design could not have: applying an update
 * without being clicked. It happens at **launch** rather than on quit because Tauri's updater passes
 * `/R` to the NSIS installer in every mode and the template's `.onInstSuccess` relaunches the app on
 * that flag — so an on-quit install would reopen the window the user had just closed. See
 * `AppUpdateNotice`.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { AppUpdateStatus } from "../platform/appUpdate.js";
import { AppUpdateNotice } from "./AppUpdateNotice.js";

const AVAILABLE: AppUpdateStatus = { state: "available", version: "0.2.0" };

function setup(
  options: { status?: AppUpdateStatus; auto?: boolean; install?: () => Promise<void> } = {},
) {
  const store = createSessionStore();
  if (options.auto === true) store.getState().setAutoInstallUpdates(true);
  const check = vi.fn(async () => options.status ?? AVAILABLE);
  const install = vi.fn(options.install ?? (async () => {}));
  render(
    <AppProvider value={{ store, controller: {} as unknown as Controller }}>
      <AppUpdateNotice check={check} install={install} />
    </AppProvider>,
  );
  return { store, check, install };
}

describe("AppUpdateNotice", () => {
  /*
    The preference persists, which is the point of it — and which makes it leak between cases:
    `setAutoInstallUpdates` writes through `saveSettings`, and the next `createSessionStore()`
    reads it straight back. Without this, the opt-in case below runs against a store that has
    already opted in, finds no button to click, and fails for a reason that has nothing to do
    with the component.
  */
  beforeEach(() => {
    localStorage.clear();
  });

  /**
   * A build with no feed compiled in — every dev build, the web target, any fork's installer —
   * renders nothing. Not "up to date", which is a claim such a build is in no position to make.
   */
  it("renders nothing when the updater is switched off in this build", async () => {
    const { check, install } = setup({ status: { state: "disabled" } });

    await waitFor(() => expect(check).toHaveBeenCalled());
    expect(screen.queryByRole("status")).toBeNull();
    expect(install).not.toHaveBeenCalled();
  });

  /**
   * The default, and the whole meaning of "ask once": a machine whose owner has never opted in is
   * never surprised by an installer.
   */
  it("does not install on its own before anyone has opted in", async () => {
    const { install } = setup();

    await screen.findByText(/0\.2\.0/);
    expect(install).not.toHaveBeenCalled();
  });

  /**
   * The opted-in path, and the reason the setting exists. This is the assertion that fails if the
   * launch-time effect is dropped, leaving the feature as "a banner nobody clicks".
   */
  it("installs at launch once the preference is set", async () => {
    const { install } = setup({ auto: true });

    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  });

  /**
   * Taking the opt-in must do both halves — remember the answer *and* honour it now. Persisting
   * without installing would leave the user looking at a banner they had just accepted.
   */
  it("remembers the choice and installs when the opt-in is taken", async () => {
    const { store, install } = setup();
    await screen.findByText(/0\.2\.0/);

    fireEvent.click(screen.getByRole("button", { name: /always install at launch/i }));

    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
    expect(store.getState().autoInstallUpdates).toBe(true);
  });

  /**
   * A failed install leaves the app running — on Windows a *successful* one never returns — so the
   * rejection is the only observable outcome, and a button stuck on "Installing..." forever would
   * be the only sign of it.
   */
  it("reports a failed install instead of hanging on the busy state", async () => {
    setup({
      install: async () => {
        throw new Error("nope");
      },
    });
    await screen.findByText(/0\.2\.0/);

    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));

    await screen.findByText(/could not be installed/i);
    const button = screen.getByRole("button", { name: /install and restart/i });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
