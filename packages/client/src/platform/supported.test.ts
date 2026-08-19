// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";
import {
  BUILD_TARGET,
  MACOS_BUNDLED_SAFARI,
  MACOS_MINIMUM_SYSTEM_VERSION,
  macOsMajor,
  safariTargetMajor,
} from "./supported.js";

/**
 * The declared macOS floor against the browser floor the build actually asks for.
 *
 * **The failure this exists for.** On macOS the webview *is* the system WebKit, and Safari is not
 * separately installable, so the OS version decides the engine version. Raise `build.target` to
 * `safari17` and leave `minimumSystemVersion` at 13.0 and nothing anywhere complains: the bundle
 * builds, the installer accepts a Ventura machine, and the app comes up blank on it. Nothing in a
 * build or a typecheck can notice, because both halves are individually valid.
 *
 * So the invariant is a comparison across the two files, in the shape this repo already uses for
 * exactly this class of drift -- `e2e/csp.spec.ts` pins the CSP to tauri.conf.json,
 * `platform/devGateway.test.ts` pins the dev proxy to the Caddyfile.
 *
 * **Direction matters.** Lowering the browser target is always safe and must stay legal; raising
 * it above what the floor ships is the defect. The assertion is therefore `<=`, not equality --
 * pinning them equal would fail the day somebody deliberately targets an older Safari than the
 * floor allows, which is not a bug.
 *
 * Node rather than jsdom: reads files, and resolves a vite config.
 */
const CLIENT_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TAURI_CONF = resolve(CLIENT_ROOT, "src-tauri", "tauri.conf.json");

interface TauriConf {
  bundle?: { macOS?: { minimumSystemVersion?: string } };
}

const tauriConf = (): TauriConf => JSON.parse(readFileSync(TAURI_CONF, "utf8")) as TauriConf;

/**
 * The lowest macOS Tauri 2 supports at all, so that a floor *below* the bundler's own is caught
 * as the nonsense it is rather than accepted because it happens to satisfy the Safari comparison.
 */
const TAURI_FLOOR_MAJOR = 10;

describe("the supported-platform baseline", () => {
  it("is the value tauri.conf.json actually bundles", () => {
    const declared = tauriConf().bundle?.macOS?.minimumSystemVersion;
    expect(
      declared,
      "tauri.conf.json has no bundle.macOS.minimumSystemVersion, so Tauri's 10.13 default stands " +
        "and a macOS 10.13 user can install a bundle whose webview cannot execute it",
    ).toBeDefined();
    expect(declared, "tauri.conf.json's macOS floor disagrees with src/platform/supported.ts").toBe(
      MACOS_MINIMUM_SYSTEM_VERSION,
    );
  });

  /**
   * The anti-vacuity guard, and the reason the check below cannot pass by doing nothing.
   *
   * Every input the comparison needs can go missing quietly: a `build.target` with no `safariNN`
   * entry makes `safariTargetMajor` return undefined, a `minimumSystemVersion` outside
   * MACOS_BUNDLED_SAFARI makes the lookup undefined, and either one would let a `<=` written
   * defensively pass while comparing nothing. All three are asserted present here, so adding a
   * macOS major the table does not know fails loudly instead of disabling the guard.
   */
  it("has every input the comparison needs", async () => {
    const target = await resolvedTarget();
    expect(target.length, "build.target resolved to nothing").toBeGreaterThan(0);
    expect(
      safariTargetMajor(target),
      `build.target ${JSON.stringify(target)} names no safari version, so the macOS floor constrains nothing`,
    ).toBeDefined();

    const major = macOsMajor(MACOS_MINIMUM_SYSTEM_VERSION);
    expect(major, `MACOS_MINIMUM_SYSTEM_VERSION "${MACOS_MINIMUM_SYSTEM_VERSION}" is not a version`).toBeDefined();
    expect(
      MACOS_BUNDLED_SAFARI[major as number],
      `no entry in MACOS_BUNDLED_SAFARI for macOS ${major}; add the Safari major that release ships`,
    ).toBeDefined();
    expect(major as number, "the macOS floor is below Tauri 2's own minimum of 10.15").toBeGreaterThanOrEqual(
      TAURI_FLOOR_MAJOR,
    );
  });

  it("never targets a Safari newer than the declared minimum macOS ships", async () => {
    const target = await resolvedTarget();
    const wanted = safariTargetMajor(target) as number;
    const major = macOsMajor(MACOS_MINIMUM_SYSTEM_VERSION) as number;
    const shipped = MACOS_BUNDLED_SAFARI[major] as number;

    expect(
      wanted,
      `build.target asks for safari${wanted}, but macOS ${MACOS_MINIMUM_SYSTEM_VERSION} ships Safari ${shipped}. ` +
        "On macOS the webview is the system WebKit, so such a bundle installs on the declared floor " +
        "and then shows a blank window. Either lower the browser target or raise " +
        "bundle.macOS.minimumSystemVersion (and MACOS_MINIMUM_SYSTEM_VERSION with it).",
    ).toBeLessThanOrEqual(shipped);
  });

  it("is what vite resolves, not just what the module says", async () => {
    // The module is only the baseline if the build reads it. Resolving the real config is what
    // catches `build.target` being overwritten downstream of the import.
    expect(await resolvedTarget()).toEqual([...BUILD_TARGET]);
  });
});

/** `build.target` as the production build sees it, normalised to a list. */
async function resolvedTarget(): Promise<string[]> {
  const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "build", "production");
  const declared = config.build.target;
  expect(declared, "build.target is false, which switches the transpile pass off entirely").not.toBe(false);
  return Array.isArray(declared) ? declared : [declared as string];
}
