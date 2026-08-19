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
 * - **Windows** — WebView2 is *evergreen*. On Windows 10 and 11 it updates itself through Edge
 *   independently of the OS, so the engine is never the binding constraint there. It stops being
 *   evergreen below that, which is the part that matters — see {@link WINDOWS_MINIMUM}.
 * - **Linux** — Tauri 2 links `webkit2gtk-4.1`, and the distro decides which WebKitGTK that is.
 *   It is a normal, security-tracked package, so an updated system is far ahead of its release-day
 *   version (Ubuntu 22.04 shipped WebKitGTK 2.36 and an updated 22.04 today carries 2.50).
 *
 * **On macOS they are the same thing.** The Tauri webview is WKWebView, which *is* the system
 * WebKit, and Safari on macOS is not independently installable — it arrives with the OS and with
 * OS updates. So the engine version is decided by the macOS version, and a bundle can only declare
 * a floor in terms of the latter.
 *
 * That makes the rule: **the macOS floor must be a release whose _shipped_ Safari already
 * satisfies {@link BUILD_TARGET}**, so the app works without the user separately updating
 * anything.
 *
 * - macOS 13 Ventura ships **Safari 16.1** (both released 2022-10-24), which satisfies a
 *   `safari16` target out of the box.
 * - macOS 12 Monterey ships **Safari 15.1**. Safari 16 *was* offered to Monterey and Big Sur as an
 *   update — so a given macOS 12 machine may well have WebKit 16 — but an un-updated one does not,
 *   and a declared floor cannot tell the two apart. The floor sits at 13 rather than 12 for that
 *   reason: it is a deliberately conservative line, not a tight one.
 *
 * The consequence, stated plainly because it is a product decision rather than a build detail:
 * **macOS 12 and earlier is cut off.** That is the point. Tauri's default `minimumSystemVersion`
 * is 10.13, so today a macOS 10.13 user can end up running a bundle whose webview cannot execute
 * it — a launch that succeeds into a blank window, which is a far worse failure than one that
 * refuses and names the version it needs.
 *
 * **What the declared floor actually does**, because it is easy to overstate: Tauri writes it to
 * `LSMinimumSystemVersion` in the app's `Info.plist` (and uses it as the Rust deployment target).
 * A `.dmg` is a disk image and does not itself gate — the `.app` can still be copied off it — but
 * macOS then refuses to *launch* it, with "requires macOS 13.0 or later". A named refusal instead
 * of a blank window is the whole win here.
 *
 * ## What is *not* verified here
 *
 * Nobody on this project has a macOS 13 machine. "This bundle runs on Ventura" is reasoned from
 * the WebKit version Ventura ships, not measured on one. The same holds for the Linux floor, and
 * for the browser row: esbuild targets constrain *syntax*, so they are a floor the build is held
 * to rather than evidence the app was executed in any of those browsers.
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
 * The oldest browser version of each engine family the web build is expected to run in.
 *
 * Safari 16 is the load-bearing entry — see the file comment. The other three are *not* its
 * contemporaries and are not claimed to be: Safari 16.1 is October 2022, while Chrome, Edge and
 * Firefox 110 are all February 2023, three or four releases later. Being newer on those engines
 * costs nothing, because all three update themselves on every platform, so there is no OS floor
 * they have to stay in step with — the one coupling that exists is Safari's, and only that one is
 * enforced (`supported.test.ts`). 110 is a round number a few months the far side of the macOS
 * floor, chosen so nothing here is the oldest thing the app must tolerate by accident.
 *
 * Strings rather than numbers because esbuild accepts minor versions (`safari16.4`), and a
 * baseline that could not express one would be a baseline that quietly rounded.
 */
export const BROWSER_BASELINE = {
  safari: "16",
  chrome: "110",
  edge: "110",
  firefox: "110",
} as const;

/**
 * `build.target` for `vite build`, in the form esbuild takes.
 *
 * esbuild applies the **intersection** of the list: anything not supported by every entry is
 * downlevelled, or the build is refused outright when it is syntax esbuild cannot rewrite. So
 * keeping {@link ES_TARGET} here alongside the browser names is not redundant — it is the entry
 * `buildTarget.test.ts` compares against the tsconfig, and dropping it would leave that test with
 * no ES version to read and fail it outright.
 *
 * Note the limit of what any of this buys: esbuild rewrites **syntax**, not APIs. A target of
 * `safari16` does not polyfill a method Safari 16 lacks, and it does not prove that every
 * dependency in the graph works there.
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
 * The Safari version each macOS release *ships with*, which is the mapping the whole macOS floor
 * argument rests on.
 *
 * "Ships with", deliberately, rather than "can run": Safari 16 was offered to macOS 11 and 12 as
 * an update, so a table of what a machine *might* have would put the floor two releases lower and
 * be true only of machines that had taken the update.
 *
 * **Full versions on both sides, not majors.** Majors were the first shape of this and were wrong
 * twice over. `safari16.4` is a legal esbuild target, so a major-only comparison would let a
 * target four minors above Ventura's shipped 16.1 pass unnoticed; and macOS 10 is not one release
 * but sixteen, so a single `10` key claimed Catalina's Safari 13 for Mojave, which shipped 12.
 * Ordered oldest-first, and read through {@link bundledSafari} rather than indexed.
 */
export const MACOS_BUNDLED_SAFARI: readonly {
  readonly macOS: string;
  readonly safari: string;
  readonly name: string;
}[] = [
  { macOS: "10.15", safari: "13.0", name: "Catalina" }, // the oldest macOS Tauri 2 supports at all
  { macOS: "11", safari: "14.0", name: "Big Sur" },
  { macOS: "12", safari: "15.1", name: "Monterey" },
  { macOS: "13", safari: "16.1", name: "Ventura" },
  { macOS: "14", safari: "17.0", name: "Sonoma" },
  { macOS: "15", safari: "18.0", name: "Sequoia" },
  { macOS: "26", safari: "26.0", name: "Tahoe" }, // Apple moved to year-based versions here
];

/**
 * The Windows floor.
 *
 * Mostly not a webview constraint: WebView2 is evergreen, updating itself through Edge
 * independently of the OS, and is shipped preinstalled from Windows 10 1803 onward — though
 * "preinstalled" describes a rollout rather than a guarantee, so a clean LTSC or Server image can
 * still lack it and a bootstrapper remains the right way to install it.
 *
 * It stops being evergreen below Windows 10, and that is the part that matters here: Windows 7 and
 * 8.1 are frozen at WebView2 **109**, which is *below* the Chrome 110 in {@link BROWSER_BASELINE}.
 * So "WebView2 installs as far back as Windows 7" is true and irrelevant — such a machine would be
 * under the browser floor anyway.
 *
 * 1809 (build 17763) is where the line is drawn: the oldest build Microsoft still services, via
 * LTSC 2019 — the 1809 semi-annual channel itself is long out of support. Nothing in the bundle
 * enforces it; the MSI/NSIS installers do not gate on a Windows build number, so this floor is
 * documentation and CI, not a check the user meets.
 */
export const WINDOWS_MINIMUM = "Windows 10 1809 (build 17763)";

/**
 * The Linux floor, expressed as an engine version because the distro version is downstream of it.
 *
 * Two separate constraints land near the same place, and conflating them understates the floor by
 * six releases. Tauri 2 links `webkit2gtk-4.1`, which is the GTK3+libsoup3 API introduced in
 * WebKitGTK **2.32** — that is what rules out Debian 11 and Ubuntu 20.04, which carry only 4.0.
 * (2.40 introduced `webkitgtk-6.0`, the GTK4 API; a different API version, not this one.) What
 * sets **2.38** is the engine feature level: WebKitGTK 2.38.0 (2022-09-16) is the release
 * contemporaneous with Safari 16.0, so it is the WebKitGTK corresponding to the Safari floor above.
 *
 * The named distros mark where `webkit2gtk-4.1` first appears in each family, which is a statement
 * about the *API* and not about the engine version — and the two do not coincide. Ubuntu 22.04 and
 * Fedora 36 both shipped WebKitGTK **2.36**, below this floor; they satisfy it only once updated,
 * which on a maintained release they are (an updated 22.04 carries 2.50 today). So the floor is
 * "a fully updated Ubuntu 22.04", not "any 22.04 disc". Fedora 36 is named for the API boundary
 * alone: it went end-of-life in 2023 and gets no updates at all, so a current Fedora is what is
 * actually meant.
 */
export const LINUX_MINIMUM_WEBKITGTK = "2.38";

/** The distributions the Linux floor is expected to be met on, for documentation. */
export const LINUX_MINIMUM_DISTROS = ["Ubuntu 22.04", "Debian 12", "Fedora 36"] as const;

/**
 * A dotted version as comparable numbers, or `undefined` if it is not one — which the drift guard
 * treats as a failure rather than as a reason to skip.
 */
export function parseVersion(value: string): number[] | undefined {
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)*$/.test(trimmed)) return undefined;
  const parts = trimmed.split(".").map(Number);
  // A component past 2^53 aliases onto its neighbours and a long enough one becomes Infinity,
  // which makes `compareVersions` return NaN and quietly break its own `< 0 / 0 / > 0` contract.
  // Nothing legitimate gets near this; refusing is how it stays a contract.
  return parts.every(Number.isSafeInteger) ? parts : undefined;
}

/** `< 0`, `0`, `> 0`. Missing components count as zero, so `13` and `13.0` compare equal. */
export function compareVersions(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The Safari version a `build.target` list asks for, or `undefined` if it names none.
 *
 * Returns the **whole** version rather than the major, because esbuild accepts `safari16.4` and a
 * major-only read of that is 16 — which compares equal to Ventura's shipped 16.1 and would let a
 * target four minors above the floor through. Shared with `supported.test.ts` so the drift guard
 * parses the target exactly as this module builds it.
 */
export function safariTargetVersion(target: readonly string[]): number[] | undefined {
  for (const entry of target) {
    const match = /^safari(\d+(?:\.\d+)*)$/i.exec(entry.trim());
    if (match) return parseVersion(match[1] as string);
  }
  return undefined;
}

/**
 * The {@link MACOS_BUNDLED_SAFARI} row describing what a given macOS version ships, or `undefined`
 * when the table cannot answer for it.
 *
 * `undefined` covers three cases and all of them are meant to fail loudly rather than quietly
 * disable the guard:
 *
 * - a version *older* than every row, so `10.14` does not inherit Catalina's Safari 13 (Mojave
 *   shipped 12);
 * - a version no row names, so raising the floor to a macOS nobody has added a row for is an
 *   error rather than a comparison against whichever release happens to be newest written down;
 * - and, the subtle one, a version inside the `10.x` family that is not Catalina. `10.16` is not a
 *   fiction — it is the compatibility version Big Sur reports — and a match on the major alone
 *   would hand it Catalina's Safari 13 when Big Sur ships 14. So the rule is that **every
 *   component a row states must match**: `13` matches `13.0` and `13.6`, `10.15` matches only
 *   `10.15`.
 *
 * The best qualifying row is computed rather than taken as the last one seen, so the table's
 * documented oldest-first ordering is a convenience for the reader and not something a reordering
 * could silently break.
 */
export function bundledSafari(macOsVersion: string): (typeof MACOS_BUNDLED_SAFARI)[number] | undefined {
  const wanted = parseVersion(macOsVersion);
  if (!wanted) return undefined;
  let match: (typeof MACOS_BUNDLED_SAFARI)[number] | undefined;
  let matchVersion: number[] | undefined;
  for (const row of MACOS_BUNDLED_SAFARI) {
    const rowVersion = parseVersion(row.macOS);
    if (!rowVersion || compareVersions(rowVersion, wanted) > 0) continue;
    if (!matchVersion || compareVersions(rowVersion, matchVersion) > 0) {
      match = row;
      matchVersion = rowVersion;
    }
  }
  if (!match || !matchVersion) return undefined;
  return matchVersion.every((part, i) => part === wanted[i]) ? match : undefined;
}
