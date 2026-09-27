import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

/**
 * **macOS ships two bundles and they are not interchangeable.** The `.dmg` is the only thing a
 * human can install from; the `.app.tar.gz` is the only thing `tauri-plugin-updater` can swap in
 * place. `release.yml` uploaded just the tarball for its first six releases, which left macOS with
 * an upgrade path and no first install — a state that looks perfectly healthy from the publish log,
 * because `latest.json` was complete and correct the whole time.
 *
 * This is a hygiene rule over `update-manifest.mjs` and `build-download-site.mjs` in the spirit of
 * {@link ./e2e-parallelism.test.ts}, and for the same reason: what it protects costs nothing
 * locally, breaks nothing in CI, and is only discovered by a macOS user who has no way to get the
 * app.
 *
 * # Half of this suite lives in another repository now
 *
 * Four cases used to read `.github/workflows/release.yml` and assert things about it — that the
 * `.dmg` was still uploaded beside the tarball, that only the rolling alias was ever pruned, that
 * every manifest was published as `latest.json`. **That workflow moved to
 * `AlayaGear/gear-cadre-releases` on 2026-09-02**, to build on hosted runners that are free on
 * a public repository, so this suite can no longer read it.
 *
 * The guard was not dropped with the move: it runs there, as the `guard` job at the top of that
 * workflow, over the file it is about — and it gates the build legs, so a violation costs seconds
 * rather than a release. What stayed here is what still lives here: the scripts.
 *
 * So the remaining case below guards **the manifest side** of the same defect: adding a second
 * bundle directory moves the artifact's internal root up to `bundle/`, so the tarball sits at
 * `darwin-aarch64/macos/…` rather than at the artifact's top level and a `.dmg` lands beside it for
 * `findFiles` to trip over. A manifest pointing at a `.dmg` is not a broken download; it is an
 * update every client downloads, fails to verify, and silently declines.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const MANIFEST_SCRIPT = path.join(REPO_ROOT, "packages/client/scripts/update-manifest.mjs");
const SITE_SCRIPT = path.join(REPO_ROOT, "packages/client/scripts/build-download-site.mjs");
const SITE_TEMPLATE = path.join(REPO_ROOT, "deploy/download-site");

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("the release uploads what each platform actually installs from", () => {
  it("puts the .app.tar.gz in latest.json even with a .dmg sitting beside it", () => {
    // The layout upload-artifact produces *now*: two bundle directories, so the artifact's root is
    // `bundle/` and neither file is at the top level. Reproduced rather than described, because the
    // whole risk is that `findFiles` walks into the wrong one.
    const dir = mkdtempSync(path.join(tmpdir(), "cadre-release-manifest-"));
    scratch.push(dir);

    const leg = path.join(dir, "darwin-aarch64");
    mkdirSync(path.join(leg, "dmg"), { recursive: true });
    mkdirSync(path.join(leg, "macos"), { recursive: true });
    writeFileSync(path.join(leg, "dmg", "Gear.Cadre_0.1.9_aarch64.dmg"), "not a real dmg");
    writeFileSync(path.join(leg, "macos", "Gear.Cadre.app.tar.gz"), "not a real tarball");
    writeFileSync(path.join(leg, "macos", "Gear.Cadre.app.tar.gz.sig"), "dW50cnVzdGVkIGNvbW1lbnQ6\n");

    execFileSync(
      process.execPath,
      [MANIFEST_SCRIPT, "--version", "0.1.9", "--base-url", "https://example.invalid/latest", "--dir", dir],
      { stdio: "pipe" },
    );

    const manifest = JSON.parse(readFileSync(path.join(dir, "latest.json"), "utf8"));
    expect(manifest.version).toBe("0.1.9");
    expect(manifest.platforms["darwin-aarch64"].url).toBe(
      "https://example.invalid/latest/Gear.Cadre.app.tar.gz",
    );
    // Stated as its own expectation rather than left implicit in the URL above: this is the
    // assertion that fails if a future edit widens the installer pattern.
    expect(manifest.platforms["darwin-aarch64"].url).not.toMatch(/\.dmg$/);
  });

  it("offers the .AppImage itself as the Linux update, signed in place", () => {
    // Linux reuses one file for both roles, so the trap here is the reverse of the macOS one: the
    // `.sig` sits in the same directory and ends in a superset of the installer's name. A pattern
    // that is not anchored matches it and produces an entry pointing at a signature.
    const dir = mkdtempSync(path.join(tmpdir(), "cadre-release-manifest-linux-"));
    scratch.push(dir);

    const leg = path.join(dir, "linux-x86_64", "appimage");
    mkdirSync(leg, { recursive: true });
    writeFileSync(path.join(leg, "Gear.Cadre_0.1.9_amd64.AppImage"), "not a real AppImage");
    writeFileSync(path.join(leg, "Gear.Cadre_0.1.9_amd64.AppImage.sig"), "dW50cnVzdGVkIGNvbW1lbnQ6\n");

    execFileSync(
      process.execPath,
      [MANIFEST_SCRIPT, "--version", "0.1.9", "--base-url", "https://example.invalid/latest", "--dir", dir],
      { stdio: "pipe" },
    );

    const manifest = JSON.parse(readFileSync(path.join(dir, "latest.json"), "utf8"));
    expect(manifest.platforms["linux-x86_64"].url).toBe(
      "https://example.invalid/latest/Gear.Cadre_0.1.9_amd64.AppImage",
    );
    expect(manifest.platforms["linux-x86_64"].signature).toBe("dW50cnVzdGVkIGNvbW1lbnQ6");
  });
});

/**
 * **EdgeOne Pages refuses any file over 25 MB, and the AppImage is 91 MB.**
 *
 * So the mirror is a per-file decision rather than an all-or-nothing upload, and that decision has
 * to be right in two places at once: the page must send people to GitHub for the file it does not
 * hold, and the updater feed must do the same for the same file. A split that disagrees between
 * them is the worst outcome — the page works, and the updater silently offers a URL that 404s.
 *
 * The threshold is exercised with files either side of it rather than asserted from a constant, so
 * an off-by-one in the comparison shows up here instead of in a release.
 */
describe("the EdgeOne mirror carries only what EdgeOne accepts", () => {
  const GITHUB_BASE = "https://github.com/o/r/releases/download/v0.1.9";
  const SITE_BASE = "https://cdn.example.invalid";

  /** Builds an artifact tree with one small and one deliberately oversized installer. */
  function buildSite(appImageBytes: number) {
    const dir = mkdtempSync(path.join(tmpdir(), "cadre-site-"));
    scratch.push(dir);

    const artifacts = path.join(dir, "artifacts");
    mkdirSync(path.join(artifacts, "windows-x86_64"), { recursive: true });
    mkdirSync(path.join(artifacts, "linux-x86_64"), { recursive: true });

    const exe = path.join(artifacts, "windows-x86_64", "Gear.Cadre_0.1.9_x64-setup.exe");
    const img = path.join(artifacts, "linux-x86_64", "Gear.Cadre_0.1.9_amd64.AppImage");
    writeFileSync(exe, Buffer.alloc(1024, 1));
    writeFileSync(img, Buffer.alloc(appImageBytes, 2));
    writeFileSync(`${exe}.sig`, "sig\n");
    writeFileSync(`${img}.sig`, "sig\n");

    // The versioned feed the script rewrites rather than recomposes.
    const feed = path.join(dir, "versioned.json");
    writeFileSync(
      feed,
      JSON.stringify({
        version: "0.1.9",
        platforms: {
          "windows-x86_64": { signature: "a", url: `${GITHUB_BASE}/Gear.Cadre_0.1.9_x64-setup.exe` },
          "linux-x86_64": { signature: "b", url: `${GITHUB_BASE}/Gear.Cadre_0.1.9_amd64.AppImage` },
        },
      }),
    );

    const out = path.join(dir, "site");
    execFileSync(
      process.execPath,
      [
        SITE_SCRIPT,
        "--version", "0.1.9",
        "--dir", artifacts,
        "--out", out,
        "--template", SITE_TEMPLATE,
        "--feed", feed,
        "--site-base", SITE_BASE,
        "--github-base", GITHUB_BASE,
      ],
      { stdio: "pipe" },
    );

    return {
      out,
      downloads: JSON.parse(readFileSync(path.join(out, "downloads.json"), "utf8")),
      feed: JSON.parse(readFileSync(path.join(out, "latest.json"), "utf8")),
      files: readdirSync(out),
    };
  }

  it("leaves an oversized artifact on GitHub, in both the page and the feed", () => {
    const { downloads, feed, files } = buildSite(26 * 1024 * 1024);

    expect(files).not.toContain("Gear.Cadre_0.1.9_amd64.AppImage");
    expect(files).toContain("Gear.Cadre_0.1.9_x64-setup.exe");

    const linux = downloads.platforms.find((p: { id: string }) => p.id === "linux-x86_64");
    expect(linux.url).toBe(`${GITHUB_BASE}/Gear.Cadre_0.1.9_amd64.AppImage`);
    expect(linux.offsite).toBe("GitHub");

    // The half that is easy to forget: the updater must be sent to the same place.
    expect(feed.platforms["linux-x86_64"].url).toBe(`${GITHUB_BASE}/Gear.Cadre_0.1.9_amd64.AppImage`);
    expect(feed.platforms["windows-x86_64"].url).toBe(`${SITE_BASE}/Gear.Cadre_0.1.9_x64-setup.exe`);
  });

  /**
   * **The 1.2 MB band between a decimal 25 MB and 25 MiB.**
   *
   * The ceiling was `25 * 1024 * 1024`, which reads as "25 MB" only if EdgeOne means mebibytes. A
   * file in that band therefore passed our check and could still be refused by theirs — and v0.2.8
   * landed exactly there: the Windows installer grew from 14.6 MB to 25,687,790 bytes when the
   * bundled service plugins arrived, which is 24.5 MiB.
   *
   * The size below is that measurement rather than a round number, so this case is a record of what
   * actually shipped and not a hypothetical. It fails against the old ceiling in the direction that
   * matters: the file would be copied into the site and the feed would point the updater at a URL
   * the CDN never accepted.
   */
  it("leaves a file in the mebibyte gap on GitHub, because 25 MB is decimal", () => {
    const { downloads, feed, files } = buildSite(25_687_790);

    expect(files).not.toContain("Gear.Cadre_0.1.9_amd64.AppImage");
    const linux = downloads.platforms.find((p: { id: string }) => p.id === "linux-x86_64");
    expect(linux.url).toBe(`${GITHUB_BASE}/Gear.Cadre_0.1.9_amd64.AppImage`);
    expect(linux.offsite).toBe("GitHub");
    expect(feed.platforms["linux-x86_64"].url).toBe(`${GITHUB_BASE}/Gear.Cadre_0.1.9_amd64.AppImage`);
  });

  /** And the boundary itself: `>=`, so a file of exactly the ceiling is not mirrored either. */
  it("treats the ceiling itself as too large", () => {
    const { files } = buildSite(25_000_000);
    expect(files).not.toContain("Gear.Cadre_0.1.9_amd64.AppImage");
  });

  it("mirrors an artifact that fits, and says so by omitting the offsite tag", () => {
    const { downloads, feed, files } = buildSite(1024);

    expect(files).toContain("Gear.Cadre_0.1.9_amd64.AppImage");

    const linux = downloads.platforms.find((p: { id: string }) => p.id === "linux-x86_64");
    expect(linux.url).toBe("./Gear.Cadre_0.1.9_amd64.AppImage");
    expect(linux.offsite).toBeUndefined();
    expect(feed.platforms["linux-x86_64"].url).toBe(`${SITE_BASE}/Gear.Cadre_0.1.9_amd64.AppImage`);
  });

  it("ships the page and its host config beside the artifacts", () => {
    // `edgeone.json` has to sit at the ROOT of the upload or EdgeOne ignores it, which is how the
    // cache headers on the installers go missing without anything failing.
    const { files } = buildSite(1024);
    expect(files).toContain("index.html");
    expect(files).toContain("edgeone.json");
  });
});

/**
 * The download page's legal footer (#753): the non-affiliation disclaimer, and links to the hosted
 * relay's privacy notice and beta terms.
 *
 * The page is static HTML with no build-time templating of the relay's name, so the links are
 * literals. This is what keeps them on the relay the app actually ships with: a domain switch in
 * `distribution.env` that forgets the page fails here instead of pointing new users at the old
 * relay's terms.
 *
 * What it cannot see: the releases repository's `release.yml` still builds installers with its own
 * literal relay URL (distribution.env's header says so), so a switch made only there would pass.
 */
describe("the download page's legal footer", () => {
  const page = readFileSync(path.join(SITE_TEMPLATE, "index.html"), "utf8");
  const relay = /^CADRE_OFFICIAL_RELAY_URL=(.*)$/m
    .exec(readFileSync(path.join(REPO_ROOT, "packages/client/distribution.env"), "utf8"))?.[1]
    ?.trim();

  it("links the official relay's privacy notice and beta terms", () => {
    expect(relay, "distribution.env names no official relay").toBeTruthy();
    const origin = new URL(relay!).origin;
    expect(page).toContain(`href="${origin}/privacy"`);
    expect(page).toContain(`href="${origin}/terms"`);
  });

  it("carries the non-affiliation disclaimer", () => {
    const text = page.replace(/\s+/g, " ");
    expect(text).toContain(
      "Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or OpenAI.",
    );
  });
});
