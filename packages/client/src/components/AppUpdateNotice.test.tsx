/**
 * The app half of auto-update, and specifically the opt-in that makes it hands-off.
 *
 * The behaviour under test is the one the 2026-08-29 design could not have: applying an update
 * without being clicked. It happens at **launch** rather than on quit because Tauri's updater passes
 * `/R` to the NSIS installer in every mode and the template's `.onInstSuccess` relaunches the app on
 * that flag — so an on-quit install would reopen the window the user had just closed. See
 * `AppUpdateNotice`.
 */

import { StrictMode } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import {
  APP_UPDATE_CHECK_INTERVAL_MS,
  type AppUpdateStatus,
  type InstallOutcome,
  type UpdateProgress,
} from "../platform/appUpdate.js";
import { PlatformProvider } from "../platform/context.js";
import { platform as webPlatform } from "../platform/index.js";
import type { Platform } from "../platform/types.js";
import { AppUpdateNotice } from "./AppUpdateNotice.js";

const AVAILABLE: AppUpdateStatus = { state: "available", version: "0.2.0" };
const RELEASE_PAGE = "https://github.com/AlayaGear/gear-cadre-releases/releases/tag/v0.2.0";

/** What a *successful* install looks like from the page: it never settles, because the app ends. */
const neverSettles = (): Promise<InstallOutcome> => new Promise<InstallOutcome>(() => {});

type Install = (onProgress: (progress: UpdateProgress) => void) => Promise<InstallOutcome>;

function setup(
  options: {
    status?: AppUpdateStatus;
    auto?: boolean;
    install?: Install;
    cancel?: () => Promise<boolean>;
    now?: () => number;
    openExternal?: (url: string) => Promise<void>;
  } = {},
) {
  const store = createSessionStore();
  if (options.auto === true) store.getState().setAutoInstallUpdates(true);
  const check = vi.fn(async () => options.status ?? AVAILABLE);
  const install = vi.fn(options.install ?? neverSettles);
  const cancel = vi.fn(options.cancel ?? (async () => false));
  const openExternal = vi.fn(options.openExternal ?? (async () => {}));
  const platform: Platform = { ...webPlatform, openExternal };
  render(
    <PlatformProvider value={platform}>
      <AppProvider value={{ store, controller: {} as unknown as Controller }}>
        <AppUpdateNotice
          check={check}
          install={install}
          cancel={cancel}
          {...(options.now === undefined ? {} : { now: options.now })}
        />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, check, install, cancel, openExternal };
}

/**
 * An install the test drives by hand: it hands back the progress callback and lets the test settle
 * the call as a cancel or a failure, the only two ways a real one returns.
 */
function controllableInstall() {
  let report: (progress: UpdateProgress) => void = () => {};
  let settle: { cancel: () => void; fail: (reason: string) => void } = { cancel: () => {}, fail: () => {} };
  const install: Install = (onProgress) => {
    report = onProgress;
    return new Promise<InstallOutcome>((resolve, reject) => {
      settle = { cancel: () => resolve({ state: "cancelled" }), fail: (reason) => reject(new Error(reason)) };
    });
  };
  return {
    install,
    report: (progress: UpdateProgress) => act(() => report(progress)),
    cancelled: () => act(async () => settle.cancel()),
    fail: (reason: string) => act(async () => settle.fail(reason)),
  };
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
  /*
    **A running app keeps checking**, which nothing here covered until now.

    Worth a case rather than trust in a `setInterval` call: the launch check and the periodic one
    look identical in the code and are not the same behaviour to a user. Someone who leaves the app
    open for a day learns about a release only through this timer, and a refactor that dropped the
    interval would leave every other case in this file green.

    Asserted against the exported constant rather than a copied number, so the value can be tuned in
    one place — but the *tick* is what is pinned: advancing one interval must produce one more check.
  */
  it("re-checks on a timer while the app stays open", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { check } = setup({ status: { state: "current" } });
      await waitFor(() => expect(check).toHaveBeenCalledTimes(1));

      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));

      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(3));
    } finally {
      vi.useRealTimers();
    }
  });

  /*
    **A timer tick surfaces the banner and must never install**, even with the opt-in taken.

    This is the safety property behind the launch-time rule: an install relaunches the app, and doing
    that an hour into someone's session interrupts work that a launch-time install never could.
    `AppUpdateNotice` enforces it by recording which check produced each status, which is exactly
    the kind of guard a later refactor drops without noticing, because every visible behaviour looks
    the same.

    It also caught a real one: the guard used to clear on the first *available* status rather than
    the first check, so a `current` result at launch left it armed for the tick that later found the
    release — the exact sequence below, which installed on the tick until it was fixed.
  */
  it("does not install on a timer tick, only at launch", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      // `current` at launch, so the first check arms nothing; the update appears only later.
      const check = vi.fn<[], Promise<AppUpdateStatus>>()
        .mockResolvedValueOnce({ state: "current" })
        .mockResolvedValue(AVAILABLE);
      const install = vi.fn(neverSettles);
      const store = createSessionStore();
      store.getState().setAutoInstallUpdates(true);
      render(
        <AppProvider value={{ store, controller: {} as unknown as Controller }}>
          <AppUpdateNotice check={check} install={install} />
        </AppProvider>,
      );

      await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));

      // The tick found an update, so the banner is owed - but the app is not restarted under anyone.
      expect(install).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  /*
    **A launch check that resolves after the first tick is not a launch result.** The window has
    closed: an hour has passed and someone is working. Pinned because the obvious implementation —
    count the calls and label the first one "launch" — gets this wrong by tagging the result at call
    time rather than when it lands.
  */
  it("does not install a launch result that lands after the first tick", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let resolveLaunch!: (status: AppUpdateStatus) => void;
      const launch = new Promise<AppUpdateStatus>((resolve) => {
        resolveLaunch = resolve;
      });
      const check = vi
        .fn<[], Promise<AppUpdateStatus>>()
        .mockReturnValueOnce(launch)
        .mockResolvedValue({ state: "current" });
      const install = vi.fn(neverSettles);
      const store = createSessionStore();
      store.getState().setAutoInstallUpdates(true);
      render(
        <AppProvider value={{ store, controller: {} as unknown as Controller }}>
          <AppUpdateNotice check={check} install={install} />
        </AppProvider>,
      );

      await waitFor(() => expect(check).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));

      resolveLaunch(AVAILABLE);
      await screen.findByText(/0\.2\.0/);
      expect(install).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  /*
    **StrictMode's rehearsal must not use up the launch.** `main.tsx` renders under
    `React.StrictMode`, which sets the effect up, tears it down and sets it up again while refs
    survive. The rehearsal's check is cancelled and never applied; the real one is still the launch
    check and must still install. A call counter in a ref fails this — the rehearsal is call one.
  */
  it("installs at launch even when StrictMode rehearses the mount", async () => {
    const store = createSessionStore();
    store.getState().setAutoInstallUpdates(true);
    const check = vi.fn(async () => AVAILABLE);
    const install = vi.fn(neverSettles);
    render(
      <StrictMode>
        <AppProvider value={{ store, controller: {} as unknown as Controller }}>
          <AppUpdateNotice check={check} install={install} />
        </AppProvider>
      </StrictMode>,
    );

    await waitFor(() => expect(install).toHaveBeenCalledTimes(1));
  });

  /*
    **Turning the preference on in settings is not a launch either.** The launch check found the
    update with the opt-in off, so the moment passed; flipping the switch later must not restart
    the app from a settings page. The banner's own "Always install at launch" button is different —
    it installs on the click, because the click is the request.
  */
  it("does not install when the preference is switched on after the launch check", async () => {
    const { store, install } = setup();
    await screen.findByText(/0\.2\.0/);

    store.getState().setAutoInstallUpdates(true);

    await waitFor(() => expect(store.getState().autoInstallUpdates).toBe(true));
    await screen.findByText(/0\.2\.0/);
    expect(install).not.toHaveBeenCalled();
  });

  /** #750: a broken feed used to read as "disabled" and render nothing, leaving people behind. */
  it("says quietly that the check failed, with the reason, and can be dismissed", async () => {
    const { install } = setup({ status: { state: "failed", reason: "latest.json returned 404" } });

    const notice = await screen.findByRole("status", { name: "update check failed" });
    expect(notice.textContent).toContain("latest.json returned 404");
    expect(notice.textContent).toContain("offline");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status", { name: "update check failed" })).toBeNull();
    expect(install).not.toHaveBeenCalled();
  });

  it("keeps an update it already found when a later check fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const check = vi.fn<[], Promise<AppUpdateStatus>>()
        .mockResolvedValueOnce(AVAILABLE)
        .mockResolvedValue({ state: "failed", reason: "offline" });
      render(
        <AppProvider value={{ store: createSessionStore(), controller: {} as unknown as Controller }}>
          <AppUpdateNotice check={check} install={vi.fn(neverSettles)} />
        </AppProvider>,
      );
      await screen.findByText(/0\.2\.0/);
      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      expect(screen.getByText(/0\.2\.0/)).toBeDefined();
      expect(screen.queryByRole("status", { name: "update check failed" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a dismissed failure dismissed when the next one is worded differently", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const check = vi.fn<[], Promise<AppUpdateStatus>>()
        .mockResolvedValueOnce({ state: "failed", reason: "dns error" })
        .mockResolvedValue({ state: "failed", reason: "operation timed out" });
      render(
        <AppProvider value={{ store: createSessionStore(), controller: {} as unknown as Controller }}>
          <AppUpdateNotice check={check} install={vi.fn(neverSettles)} />
        </AppProvider>,
      );
      await screen.findByRole("status", { name: "update check failed" });
      fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
      await vi.advanceTimersByTimeAsync(APP_UPDATE_CHECK_INTERVAL_MS);
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("status", { name: "update check failed" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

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
  it("reports a failed install, with the reason, instead of hanging on the busy state", async () => {
    setup({
      install: async () => {
        throw new Error("nope");
      },
    });
    await screen.findByText(/0\.2\.0/);

    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));

    await screen.findByText(/could not be installed: nope/i);
    const button = screen.getByRole("button", { name: /retry/i });
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });

  /*
    #1477. The download used to be one "Installing..." for up to fifteen minutes. These pin what is
    on screen while it runs, and that each way it can end leaves the banner usable.
  */
  it("shows the bar, the size, the speed and the time left while downloading", async () => {
    let clock = 0;
    const driven = controllableInstall();
    setup({ install: driven.install, now: () => clock });
    await screen.findByText(/0\.2\.0/);
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));

    // Before a second has passed there is no speed to show, and it says so rather than "0 B/s".
    driven.report({ phase: "downloading", downloaded: 0, total: 40_000_000 });
    expect(screen.getByText(/speed unknown/)).toBeTruthy();
    expect(screen.getByText(/time left unknown/)).toBeTruthy();

    for (let second = 1; second <= 10; second += 1) {
      clock = second * 1000;
      driven.report({ phase: "downloading", downloaded: second * 50_000, total: 40_000_000 });
    }
    const bar = screen.getByRole("progressbar", { name: "update download progress" });
    expect(bar.getAttribute("aria-valuenow")).toBe("1");
    expect(screen.getByText(/500 KB of 40 MB/)).toBeTruthy();
    expect(screen.getByText(/50 KB\/s/)).toBeTruthy();
    // 39.5 MB at 50 KB/s is 790 s: about 14 minutes, rounded up.
    expect(screen.getByText(/about 14 min left/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /install and restart/i })).toBeNull();
  });

  it("says unknown, and claims no percentage, when the server sends no size", async () => {
    let clock = 0;
    const driven = controllableInstall();
    setup({ install: driven.install, now: () => clock });
    await screen.findByText(/0\.2\.0/);
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));

    clock = 1000;
    driven.report({ phase: "downloading", downloaded: 2_000_000, total: null });
    clock = 2000;
    driven.report({ phase: "downloading", downloaded: 4_000_000, total: null });

    expect(screen.getByText(/4\.0 MB of unknown size/)).toBeTruthy();
    expect(screen.getByText(/2\.0 MB\/s/)).toBeTruthy();
    expect(screen.getByText(/time left unknown/)).toBeTruthy();
    expect(screen.getByRole("progressbar").hasAttribute("aria-valuenow")).toBe(false);
  });

  it("cancels the download through the host, and can start again afterwards", async () => {
    const driven = controllableInstall();
    const { cancel, install } = setup({ install: driven.install, cancel: async () => true });
    await screen.findByText(/0\.2\.0/);
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));
    driven.report({ phase: "downloading", downloaded: 10, total: 100 });

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(cancel).toHaveBeenCalledTimes(1);
    await driven.cancelled();

    expect(screen.getByText("Download cancelled.")).toBeTruthy();
    expect(screen.queryByRole("progressbar")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));
    expect(install).toHaveBeenCalledTimes(2);
  });

  it("offers Retry after a failed download, and Retry downloads again", async () => {
    const driven = controllableInstall();
    const { install } = setup({ install: driven.install });
    await screen.findByText(/0\.2\.0/);
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));
    driven.report({ phase: "downloading", downloaded: 10, total: 100 });

    await driven.fail("the update could not be downloaded: connection reset");

    expect(screen.getByText(/connection reset/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(install).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("progressbar")).toBeTruthy();
  });

  it("stops offering Cancel once the installer has the bytes", async () => {
    const driven = controllableInstall();
    setup({ install: driven.install });
    await screen.findByText(/0\.2\.0/);
    fireEvent.click(screen.getByRole("button", { name: /install and restart/i }));
    driven.report({ phase: "installing", downloaded: 100, total: 100 });

    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect((screen.getByRole("button", { name: /installing/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("opens this version's release page in the browser for a manual download", async () => {
    const { openExternal } = setup({ status: { ...AVAILABLE, releasePage: RELEASE_PAGE } as AppUpdateStatus });
    await screen.findByText(/0\.2\.0/);

    fireEvent.click(screen.getByRole("button", { name: "Download manually" }));

    expect(openExternal).toHaveBeenCalledWith(RELEASE_PAGE);
  });

  it("shows the address when the browser cannot be opened", async () => {
    setup({
      status: { ...AVAILABLE, releasePage: RELEASE_PAGE } as AppUpdateStatus,
      openExternal: async () => {
        throw new Error("no browser");
      },
    });
    await screen.findByText(/0\.2\.0/);

    fireEvent.click(screen.getByRole("button", { name: "Download manually" }));

    await screen.findByText(new RegExp(`installer is at ${RELEASE_PAGE.replace(/[.]/g, "\\.")}`));
  });

  it("offers no manual link when the feed names no release page", async () => {
    setup();
    await screen.findByText(/0\.2\.0/);
    expect(screen.queryByRole("button", { name: "Download manually" })).toBeNull();
  });
});
