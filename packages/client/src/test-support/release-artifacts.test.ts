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
 * This is a hygiene rule over `release.yml` and `update-manifest.mjs` in the spirit of
 * {@link ./e2e-parallelism.test.ts}, and for the same reason: what it protects is one glob in a
 * workflow whose absence costs nothing locally, breaks nothing in CI, and is only discovered by a
 * macOS user who has no way to get the app.
 *
 * The two halves guard the two ways this goes wrong:
 *
 *  - **the `.dmg` stops being uploaded** — the original bug, and the one a refactor of the path list
 *    reintroduces silently;
 *  - **the manifest starts naming the `.dmg`** — the new failure the fix makes possible. Adding a
 *    second bundle directory moves the artifact's internal root up to `bundle/`, so the tarball is
 *    now at `darwin-aarch64/macos/…` rather than at the artifact's top level, and a `.dmg` sits
 *    beside it for `findFiles` to trip over. A manifest pointing at a `.dmg` is not a broken
 *    download; it is an update every client downloads, fails to verify, and silently declines.
 */
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, "../../../..");
const RELEASE_WORKFLOW = path.join(REPO_ROOT, ".github/workflows/release.yml");
const MANIFEST_SCRIPT = path.join(REPO_ROOT, "packages/client/scripts/update-manifest.mjs");
const SITE_SCRIPT = path.join(REPO_ROOT, "packages/client/scripts/build-download-site.mjs");
const SITE_TEMPLATE = path.join(REPO_ROOT, "deploy/download-site");

const scratch: string[] = [];
afterAll(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

describe("the release uploads what each platform actually installs from", () => {
  it("uploads the macOS .dmg alongside the updater's .app.tar.gz", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8");

    // Anchored on the bundle directory rather than on the whole line, so reformatting the path list
    // cannot fail this while leaving the glob in place.
    expect(workflow).toMatch(/bundle\/dmg\/\*\.dmg/);
    expect(workflow).toMatch(/bundle\/macos\/\*\.app\.tar\.gz/);
    expect(workflow).toMatch(/bundle\/nsis\/\*-setup\.exe/);
  });

  it("uploads the .AppImage and the signature that makes it updatable", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8");

    // Anchored per line, because `*.AppImage` is a prefix of `*.AppImage.sig`: an unanchored pair
    // of assertions would both pass on the `.sig` glob alone, and the bundle a human downloads
    // would be the one missing.
    expect(workflow).toMatch(/bundle\/appimage\/\*\.AppImage$/m);
    expect(workflow).toMatch(/bundle\/appimage\/\*\.AppImage\.sig$/m);
  });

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

  it("keeps every version and prunes only the alias", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8");

    // Both releases are written. `v$version` is the archive; `$RELEASE_TAG` is the alias whose URL
    // is compiled into shipped clients.
    expect(workflow).toMatch(/publish_to "v\$version"/);
    expect(workflow).toMatch(/publish_to "\$RELEASE_TAG"/);

    // **The archive must never be pruned** — keeping its assets is the entire point of having it.
    // Asserted as "no delete-asset names anything but the alias" rather than by counting, so a
    // second prune loop added later cannot slip past.
    const deletions = workflow.match(/gh release delete-asset \S+/g) ?? [];
    expect(deletions.length).toBeGreaterThan(0);
    for (const deletion of deletions) {
      expect(deletion).toMatch(/delete-asset "\$RELEASE_TAG"/);
    }

    // Each manifest describes its own release. If the archive carried the alias's base URL, every
    // archived manifest would silently start describing whatever shipped last.
    expect(workflow).toMatch(/--base-url "\$base\/v\$VERSION"/);
    expect(workflow).toMatch(/--base-url "\$base\/\$\{RELEASE_TAG\}"/);
  });

  it("uploads both manifests under the basename latest.json", () => {
    const workflow = readFileSync(RELEASE_WORKFLOW, "utf8");

    // **`gh release upload` names the asset after the file's basename.** v0.1.14 shipped an
    // archive whose manifest was called `latest.versioned.json`, so `/download/v0.1.14/latest.json`
    // 404'd — a release that looked completely healthy and whose feed could not be fetched at the
    // one path anything would look for it at.
    //
    // Asserted as "every path handed to publish_to ends in /latest.json", which is the property
    // that actually matters, rather than by naming the directory the fix happened to use.
    const handed = [...workflow.matchAll(/publish_to "[^"]+" "[^"]+" (\S+)/g)].map((m) => m[1]);
    expect(handed.length).toBe(2);
    for (const manifest of handed) {
      expect(manifest).toMatch(/\/latest\.json$/);
    }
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
