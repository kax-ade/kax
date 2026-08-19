// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "vite";
import { describe, expect, it } from "vitest";
import {
  BUILD_TARGET,
  MACOS_MINIMUM_SYSTEM_VERSION,
  bundledSafari,
  compareVersions,
  parseVersion,
  safariTargetVersion,
} from "./supported.js";

/**
 * The declared macOS floor against the browser floor the build actually asks for.
 *
 * **The failure this exists for.** On macOS the webview *is* the system WebKit, and Safari is not
 * separately installable, so the OS version decides the engine version. Raise `build.target` to
 * `safari17` and leave `minimumSystemVersion` at 13.0 and nothing anywhere complains: the bundle
 * builds, a Ventura machine takes the app, and it refuses to launch or comes up blank on it.
 * Nothing in a build or a typecheck can notice, because both halves are individually valid.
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

/** The lowest macOS Tauri 2 supports at all, so a floor below the bundler's own is caught too. */
const TAURI_FLOOR = "10.15";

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
   * The one row of the table restated as a literal, which is the only thing standing between this
   * guard and self-certification.
   *
   * Every other assertion here reads the mapping from the module, so raising the Safari target
   * *and* editing the table to match keeps them all green while quietly moving the real floor
   * above what Ventura ships. That is the edit this catches: the fact "macOS 13 ships Safari 16.1"
   * is about the world, not about this codebase, and a guard whose every input is editable is a
   * guard against typos only. Duplicated on purpose -- if this ever has to change, the change is
   * Apple shipping a different Safari with Ventura, which has already happened and cannot again.
   */
  it("agrees with what Ventura actually shipped", () => {
    expect(bundledSafari("13.0")?.safari, "macOS 13 Ventura shipped Safari 16.1 (both 2022-10-24)").toBe("16.1");
    expect(bundledSafari("12.0")?.safari, "macOS 12 Monterey shipped Safari 15.1").toBe("15.1");
    // The 10.x family is fifteen releases, so a match on the major alone is a wrong answer rather
    // than a missing one. 10.16 is real -- it is what Big Sur reports for compatibility -- and it
    // ships Safari 14, so inheriting Catalina's 13 would be a silently loosened floor.
    expect(bundledSafari("10.16"), "10.16 is Big Sur's compatibility version, not Catalina").toBeUndefined();
    expect(bundledSafari("10.14"), "Mojave shipped Safari 12; the table has no row for it").toBeUndefined();
  });

  /**
   * The anti-vacuity guard, and the reason the comparison below cannot pass by doing nothing.
   *
   * Every input it needs can go missing quietly: a `build.target` naming no `safariNN` makes
   * `safariTargetVersion` undefined, and a `minimumSystemVersion` the table cannot answer for
   * makes `bundledSafari` undefined -- either of which would let a defensively written comparison
   * pass while comparing nothing. Both are asserted present here, so a floor moved to a macOS the
   * table does not know fails loudly instead of disabling the guard.
   */
  it("has every input the comparison needs", async () => {
    const target = await resolvedTarget();
    expect(target.length, "build.target resolved to nothing").toBeGreaterThan(0);
    expect(
      safariTargetVersion(target),
      `build.target ${JSON.stringify(target)} names no safari version, so the macOS floor constrains nothing`,
    ).toBeDefined();

    const floor = parseVersion(MACOS_MINIMUM_SYSTEM_VERSION);
    expect(floor, `MACOS_MINIMUM_SYSTEM_VERSION "${MACOS_MINIMUM_SYSTEM_VERSION}" is not a version`).toBeDefined();
    expect(
      bundledSafari(MACOS_MINIMUM_SYSTEM_VERSION),
      `MACOS_BUNDLED_SAFARI has no row for macOS ${MACOS_MINIMUM_SYSTEM_VERSION}; add the Safari version it ships`,
    ).toBeDefined();
    expect(
      compareVersions(floor as number[], parseVersion(TAURI_FLOOR) as number[]),
      `the macOS floor is below Tauri 2's own minimum of ${TAURI_FLOOR}`,
    ).toBeGreaterThanOrEqual(0);
  });

  /**
   * Both of vite's targets, not just `build.target`.
   *
   * `build.cssTarget` defaults to `build.target` but is a separate setting, and setting it alone
   * would raise the real browser floor while leaving the JS target — and, before this, every
   * assertion here — untouched. CSS is exactly where that bites, since it is the half where a
   * Safari version difference is a feature query rather than syntax esbuild can rewrite.
   */
  it.each(["target", "cssTarget"] as const)(
    "never lets build.%s ask for a Safari newer than the declared minimum macOS ships",
    async (which) => {
      const wanted = safariTargetVersion(await resolvedTarget(which));
      const row = bundledSafari(MACOS_MINIMUM_SYSTEM_VERSION);
      // Restated here rather than left to the case above, so a missing input fails with a sentence
      // instead of a TypeError from the dereference two lines down.
      expect(wanted, `build.${which} names no safari version`).toBeDefined();
      expect(row, `MACOS_BUNDLED_SAFARI has no row for macOS ${MACOS_MINIMUM_SYSTEM_VERSION}`).toBeDefined();
      const ships = row as NonNullable<typeof row>;
      const asked = wanted as number[];
      const shipped = parseVersion(ships.safari) as number[];

      expect(
        compareVersions(asked, shipped),
        `build.${which} asks for safari${asked.join(".")}, but macOS ${MACOS_MINIMUM_SYSTEM_VERSION} ` +
          `(${ships.name}) ships Safari ${ships.safari}. On macOS the webview is the system WebKit, so such a ` +
          "bundle reaches the declared floor and cannot run there. Either lower the browser target or raise " +
          "bundle.macOS.minimumSystemVersion (and MACOS_MINIMUM_SYSTEM_VERSION with it).",
      ).toBeLessThanOrEqual(0);
    },
  );

  it("is what vite resolves, not just what the module says", async () => {
    // The module is only the baseline if the build reads it. Resolving the real config is what
    // catches `build.target` being overwritten downstream of the import.
    expect(await resolvedTarget()).toEqual([...BUILD_TARGET]);
  });
});

/** `build.target` (or `build.cssTarget`) as the production build sees it, normalised to a list. */
async function resolvedTarget(which: "target" | "cssTarget" = "target"): Promise<string[]> {
  const config = await resolveConfig({ root: CLIENT_ROOT, logLevel: "silent" }, "build", "production");
  const declared = config.build[which];
  expect(declared, `build.${which} is false, which switches the transpile pass off entirely`).not.toBe(false);
  return Array.isArray(declared) ? declared : [declared as string];
}
