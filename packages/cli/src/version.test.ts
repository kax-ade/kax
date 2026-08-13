import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CADRE_VERSION } from "./version.js";

/**
 * CADRE ships **one** version number, declared in three files because three different tools read it
 * and none of them can read the others:
 *
 * - `CADRE_VERSION` — what the engine reports over `daemon.info`, what `cadre --version` and
 *   `cadre daemon status` print, and what `pack-engine.mjs` writes into `dist-engine/version.json`.
 * - `tauri.conf.json` `version` — what the bundler stamps on the installer and what
 *   `@tauri-apps/api`'s `getVersion()` returns to Settings → About.
 * - `src-tauri/Cargo.toml` `version` — the crate's own version, and the value Tauri falls back to if
 *   the config ever loses its `version` key.
 *
 * A drift here is not cosmetic: the About box and the daemon line would name different builds, and a
 * bug report quoting one of them would point at the wrong code. Hence a test rather than a comment.
 */

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const SRC_TAURI = join(REPO_ROOT, "packages", "client", "src-tauri");

function tauriConfVersion(): string {
  const conf = JSON.parse(readFileSync(join(SRC_TAURI, "tauri.conf.json"), "utf8")) as { version?: string };
  if (conf.version === undefined) throw new Error("tauri.conf.json has no `version` key");
  return conf.version;
}

/**
 * The `[package]` version, not a dependency's.
 *
 * Bounded at the next table heading rather than "everything after `[package]`": otherwise a
 * *deleted* package version would be silently satisfied by a `version = "…"` in some later table,
 * and the drift test would go green on a manifest that declares no version at all.
 */
function desktopCrateVersion(): string {
  const manifest = readFileSync(join(SRC_TAURI, "Cargo.toml"), "utf8");
  const start = manifest.indexOf("[package]");
  if (start === -1) throw new Error("no [package] table in src-tauri/Cargo.toml");
  const rest = manifest.slice(start + "[package]".length);
  const end = /^\s*\[/m.exec(rest)?.index ?? rest.length;
  const match = /^\s*version\s*=\s*"([^"]+)"/m.exec(rest.slice(0, end));
  if (match?.[1] === undefined) throw new Error("no [package] version in src-tauri/Cargo.toml");
  return match[1];
}

describe("the product version", () => {
  it("is the same number in all three places that declare it", () => {
    expect({ tauriConf: tauriConfVersion(), desktopCrate: desktopCrateVersion() })
      .toEqual({ tauriConf: CADRE_VERSION, desktopCrate: CADRE_VERSION });
  });

  it("is not the placeholder every file started at", () => {
    expect(CADRE_VERSION).not.toBe("0.0.0");
  });

  /**
   * The shape `tauri build` can actually package on Windows, checked here because the alternative
   * is finding out from a failed release build.
   *
   * `tauri-bundler`'s `convert_version` rejects any pre-release identifier that is not a bare
   * number (upstream asserts `convert_version("1.1.2-alpha.4").is_err()`), so `-preview.N` fails the
   * Windows build outright; a numeric `-1` is accepted but becomes `0.1.0.1` in the installer while
   * the About box still says `0.1.0-1`, which is two numbers for one build. Preview iterations bump
   * the patch instead. `validate_wix_version` then caps the fields, which is where the bounds below
   * come from — 255/255/65535 for major/minor/patch.
   */
  it("has a shape the Windows MSI bundler will accept", () => {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(CADRE_VERSION);
    // No pre-release, no build metadata, and no leading zeros (`01.2.3` is not semver at all).
    expect(match).not.toBeNull();
    expect(CADRE_VERSION).not.toMatch(/(^|\.)0\d/);
    const [major, minor, patch] = (match as RegExpExecArray).slice(1).map(Number);
    expect({ majorOver255: (major as number) > 255, minorOver255: (minor as number) > 255, patchOver65535: (patch as number) > 65535 })
      .toEqual({ majorOver255: false, minorOver255: false, patchOver65535: false });
  });
});
