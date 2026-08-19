/**
 * The platforms this app is built to run on, stated once so the build cannot imply a different
 * answer by accident.
 *
 * Until #315 there was no baseline anywhere in the repo — no `minimumSystemVersion`, no
 * `browserslist`, nothing in the docs — and `build.target` was raised to `es2022` on the grounds
 * that "there is no support matrix to contradict". That was true and is exactly the problem: an
 * absent baseline is not permission, it is a decision nobody made. This file is the decision.
 *
 * ## Why the macOS floor is the interesting one
 *
 * The real constraint is never the operating system; it is the **WebKit/Chromium version behind
 * the webview**, because that is what has to execute the bundle. On two of the three desktops the
 * two are decoupled and the OS floor is close to free:
 *
 * - **Windows** — WebView2 is *evergreen*. It updates itself through Edge independently of the OS,
 *   and Microsoft ships it as far back as Windows 7. So the engine is never the binding constraint
 *   on Windows; the floor below is an OS-support decision, not a browser one.
 * - **Linux** — Tauri 2 links `webkit2gtk-4.1`, and the distro decides which WebKitGTK that is.
 *   It is a normal, security-tracked package, so an updated system is far ahead of its release-day
 *   version (Ubuntu 22.04 shipped WebKitGTK 2.36 and an updated 22.04 today carries 2.50).
 *
 * **On macOS they are the same thing.** The Tauri webview is WKWebView, which *is* the system
 * WebKit, and Safari on macOS is not independently installable — it arrives with the OS and with
 * OS updates. So the engine version is decided by the macOS version, and an installer can only
 * gate on the latter.
 *
 * That makes the rule: **the macOS floor must be a release whose _shipped_ Safari already
 * satisfies {@link BUILD_TARGET}**, so the app works without the user separately updating
 * anything.
 *
 * - macOS 13 Ventura ships **Safari 16.1** (both released 2022-10-24), which satisfies a
 *   `safari16` target out of the box.
 * - macOS 12 Monterey ships **Safari 15.1**. Safari 16 *was* offered to Monterey and Big Sur as an
 *   update — so a given macOS 12 machine may well have WebKit 16 — but an un-updated one does not,
 *   and the installer cannot tell the two apart. The floor sits at 13 rather than 12 for that
 *   reason: it is a deliberately conservative line, not a tight one.
 *
 * The consequence, stated plainly because it is a product decision rather than a build detail:
 * **macOS 12 and earlier can no longer install this app.** Refusing at the installer is the point.
 * Tauri's default `minimumSystemVersion` is 10.13, so today a macOS 10.13 user can install a
 * bundle whose webview cannot execute it — an install that succeeds and then shows a blank window,
 * which is a far worse failure than an install that declines and says why.
 *
 * ## What is *not* verified here
 *
 * Nobody on this project has a macOS 13 machine. "This bundle runs on Ventura" is reasoned from
 * the WebKit version Ventura ships, not measured on one. The same holds for the Linux floor.
 *
 * `supported.test.ts` holds the one invariant that can be checked mechanically: that
 * {@link BUILD_TARGET}'s Safari version never rises above what {@link MACOS_MINIMUM_SYSTEM_VERSION}
 * actually ships.
 */

/**
 * The ES level the bundle is transpiled to, kept equal to `tsconfig.base.json`'s `target`.
 *
 * Separate from the browser names below because the two constrain different things and one of
 * them has a second owner: `platform/buildTarget.test.ts` asserts this is never *below* the
 * TypeScript target, since a bundler floor under the compiler's is a band of syntax `tsc` blesses
 * and `vite build` then rejects. The browser names only ever narrow it further.
 */
export const ES_TARGET = "es2022";

/**
 * The oldest browser major of each engine family the web build is expected to run in.
 *
 * Safari 16 is the load-bearing entry — see the file comment; the rest are set to their
 * contemporaries (Chrome/Edge 110 and Firefox 110 are all February 2023) so that the desktop
 * floor and the browser floor describe the same era rather than drifting apart.
 */
export const BROWSER_BASELINE = {
  safari: 16,
  chrome: 110,
  edge: 110,
  firefox: 110,
} as const;

/**
 * `build.target` for `vite build`, in the form esbuild takes.
 *
 * esbuild applies the **intersection** of the list — anything not supported by every entry is
 * downlevelled — so keeping {@link ES_TARGET} here alongside the browser names is not redundant.
 * It is the entry `buildTarget.test.ts` compares against the tsconfig, and dropping it would leave
 * that test with no ES version to read and fail it outright.
 */
export const BUILD_TARGET: readonly string[] = [
  ES_TARGET,
  `safari${BROWSER_BASELINE.safari}`,
  `chrome${BROWSER_BASELINE.chrome}`,
  `edge${BROWSER_BASELINE.edge}`,
  `firefox${BROWSER_BASELINE.firefox}`,
];

/**
 * `bundle.macOS.minimumSystemVersion`, which `src-tauri/tauri.conf.json` must carry verbatim.
 *
 * Tauri's own floor is macOS 10.15 Catalina, so 13.0 is a legal value and well above it. The
 * config cannot import this file — it is JSON read by a Rust bundler — so the copy there is
 * unavoidable and `supported.test.ts` is what stops the two drifting, the same arrangement
 * `e2e/csp.spec.ts` uses for the CSP and `platform/devGateway.test.ts` for the dev proxy.
 */
export const MACOS_MINIMUM_SYSTEM_VERSION = "13.0";

/**
 * The Safari major each macOS major *ships with*, which is the mapping the whole macOS floor
 * argument rests on.
 *
 * "Ships with", deliberately, rather than "can run": Safari 16 was offered to macOS 11 and 12 as
 * an update, so a table of what a machine *might* have would put the floor two releases lower and
 * be true only of machines that had taken the update. Keyed by major because a minimum system
 * version is written `13.0` but a machine reports `13.6`, and every point release of a given major
 * carries at least that major's Safari.
 */
export const MACOS_BUNDLED_SAFARI: Readonly<Record<number, number>> = {
  10: 13, // 10.15 Catalina, the oldest macOS Tauri 2 supports at all
  11: 14, // Big Sur
  12: 15, // Monterey — Safari 15.1
  13: 16, // Ventura — Safari 16.1
  14: 17, // Sonoma
  15: 18, // Sequoia
  26: 26, // Tahoe, after Apple moved to year-based versions
};

/**
 * The Windows floor.
 *
 * Not a webview constraint: WebView2 is evergreen and installs down to Windows 7, and it is
 * *preinstalled* from Windows 10 1803 onward. 1809 (build 17763) is chosen because it is the
 * oldest build Microsoft still services — the LTSC 2019 baseline — so it is an OS-support line one
 * step above where WebView2 stops being a question. There is nothing to pin it to in the bundle:
 * the MSI/NSIS installers do not gate on a Windows build number, so this floor is documentation
 * and CI, not an installer check.
 */
export const WINDOWS_MINIMUM = "Windows 10 1809 (build 17763)";

/**
 * The Linux floor, expressed as an engine version because the distro version is downstream of it.
 *
 * Two separate constraints land near the same place. Tauri 2 links `webkit2gtk-4.1`, which is the
 * GTK3+libsoup3 API introduced in WebKitGTK **2.32** — that is what rules out Debian 11 and
 * Ubuntu 20.04, which carry only 4.0. What sets **2.38** is the engine feature level: WebKitGTK
 * 2.38.0 (2022-09-16) is the release contemporaneous with Safari 16.0, so it is the WebKitGTK that
 * corresponds to the Safari floor above. The 4.1 requirement alone would *not* get you there, and
 * conflating the two would understate the floor by six releases.
 *
 * The named distros are the first of each family carrying `webkit2gtk-4.1`; on any of them an
 * updated system is well past 2.38, since WebKitGTK is security-tracked.
 */
export const LINUX_MINIMUM_WEBKITGTK = "2.38";

/** The distributions the Linux floor is expected to be met on, for documentation. */
export const LINUX_MINIMUM_DISTROS = ["Ubuntu 22.04", "Debian 12", "Fedora 36"] as const;

/**
 * The Safari major named in a `build.target` list, or `undefined` if it names none.
 *
 * Shared with `supported.test.ts` so the drift guard parses the target exactly as this module
 * builds it.
 */
export function safariTargetMajor(target: readonly string[]): number | undefined {
  for (const entry of target) {
    const match = /^safari(\d+)/i.exec(entry.trim());
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * The major out of a `minimumSystemVersion` string (`"13.0"` → `13`), or `undefined` if it is not
 * a version at all — which the drift guard treats as a failure rather than a reason to skip.
 */
export function macOsMajor(version: string): number | undefined {
  const match = /^(\d+)(?:\.\d+)*$/.exec(version.trim());
  return match ? Number(match[1]) : undefined;
}
