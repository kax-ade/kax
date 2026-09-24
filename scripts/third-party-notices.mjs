#!/usr/bin/env node
/**
 * Writes `THIRD_PARTY_NOTICES` from what actually ships. This is #738's third acceptance item —
 * "exists and is generated or checked, not hand-maintained" — and the generator half of it.
 *
 * # What it inventories, and why exactly this set
 *
 * Three plugins under `plugins/` depend on a third-party tarball checked into
 * `plugins/<id>/vendor/*.tgz`, and each reaches users inside the desktop installer by one of two
 * routes, both of which are redistribution:
 *
 *  - a **service plugin**'s tarball is copied and installed into `plugin-bundles/<id>/` by
 *    `packages/client/scripts/pack-sidecar.mjs`, and that directory is one of
 *    `packages/client/src-tauri/tauri.conf.json`'s `bundle.resources`;
 *  - any other plugin's tarball is a dependency of `@cadre/client` and is compiled into the webview
 *    bundle.
 *
 * Which route applies is read from `tauri.conf.json` rather than asserted here, so the file cannot
 * describe a plugin as shipping somewhere it does not. The inventory key is "the tarball a plugin's
 * `package.json` depends on", which covers both routes; tarballs in `vendor/` that nothing depends
 * on are listed separately, since they are still redistributed by a public repository.
 *
 * Third-party *source* checked into `plugins/` (identified by the `LICENSE` file it carries) is
 * reproduced in a final section.
 *
 * # What it does not do
 *
 * It reads each tarball's `package.json` and `LICENSE` **without unpacking anything to disk** —
 * `tar -xzOf` streams the one member. It does not resolve the transitive dependency tree: the
 * `dependencies:` line it prints is the direct set, and the licence of, say, `three` or `sharp` is
 * pnpm's lockfile's business rather than this file's. That is stated in the output rather than left
 * for a reader to assume. Neither does it judge whether a licence *permits* redistribution — it
 * reports what each package says about itself, and the judgement stays with the person shipping.
 *
 * Run `node scripts/third-party-notices.mjs` and commit the result; `--check` fails instead of
 * writing, which is what CI runs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";

const OUT = "THIRD_PARTY_NOTICES";

/** `bundle.resources` keys, e.g. `plugin-bundles/asset-studio/`. */
const RESOURCES = Object.keys(
  JSON.parse(readFileSync("packages/client/src-tauri/tauri.conf.json", "utf8")).bundle?.resources ?? {},
);

function shippingRoute(id) {
  return RESOURCES.includes(`plugin-bundles/${id}/`)
    ? `installed into \`plugin-bundles/${id}/\`, a \`bundle.resources\` entry of the desktop installer`
    : "compiled into the desktop app's webview bundle (not a `bundle.resources` entry)";
}

/** Tarballs in a plugin's `vendor/` that its `package.json` does not depend on. */
function unreferencedTarballs(id, used) {
  return readdirSync(join("plugins", id, "vendor"))
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => join("plugins", id, "vendor", f))
    .filter((f) => f !== used)
    .sort();
}

/** Every plugin directory that has a `vendor/` tarball, in a stable order. */
function pluginIds() {
  return readdirSync("plugins", { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join("plugins", e.name, "package.json")))
    .map((e) => e.name)
    .filter((id) => existsSync(join("plugins", id, "vendor")))
    .sort();
}

/** The vendored tarball a plugin's `package.json` depends on through `file:vendor/…`. */
function vendoredTarball(id) {
  const manifest = JSON.parse(readFileSync(join("plugins", id, "package.json"), "utf8"));
  const entry = Object.entries(manifest.dependencies ?? {})
    .find(([, spec]) => String(spec).startsWith("file:vendor/"));
  return entry ? join("plugins", id, "vendor", entry[1].slice("file:vendor/".length)) : null;
}

/** One tarball member, streamed rather than unpacked. */
function member(tarball, path) {
  try {
    return execFileSync("tar", ["-xzOf", tarball, path], { encoding: "utf8", maxBuffer: 16 << 20 });
  } catch {
    return null;
  }
}

/** Non-code files in a tarball: images, models, fonts, audio. Their licence is often not the code's. */
const ASSET = /\.(hdr|exr|glb|gltf|bin|png|jpe?g|webp|gif|svg|ttf|otf|woff2?|wav|mp3|ogg)$/i;
function assets(tarball) {
  return execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 16 << 20 })
    .split("\n").filter((f) => ASSET.test(f)).sort();
}

function describe(tarball, id) {
  const manifest = JSON.parse(member(tarball, "package/package.json") ?? "{}");
  const licence = member(tarball, "package/LICENSE") ?? member(tarball, "package/LICENSE.md") ?? "";
  const copyright = licence.split("\n").find((l) => /^copyright/i.test(l.trim())) ?? "no copyright line in the bundled LICENSE";
  const deps = Object.keys(manifest.dependencies ?? {}).sort().join(", ") || "none";
  const repo = manifest.repository?.url ?? manifest.repository ?? "no repository field";
  return [
    `### ${manifest.name ?? id} ${manifest.version ?? ""}`.trim(),
    "",
    `- **Plugin:** \`plugins/${id}\``,
    `- **Ships:** ${shippingRoute(id)}`,
    `- **Vendored tarball:** \`${tarball}\``,
    `- **Declared licence:** ${manifest.license ?? "**none declared**"}`,
    `- **Copyright:** ${copyright.trim()}`,
    `- **Upstream:** ${repo}`,
    `- **Direct dependencies:** ${deps}`,
    `- **Licence text:** bundled in the tarball at \`package/LICENSE\``,
    `- **Non-code assets:** ${assets(tarball).map((a) => `\`${a}\``).join(", ") || "none"}`,
    `- **Other tarballs in \`vendor/\`, not depended on:** ${unreferencedTarballs(id, tarball).map((t) => `\`${t}\``).join(", ") || "none"}`,
    "",
    "```",
    licence.trim() || `(no LICENSE member in ${tarball})`,
    "```",
    "",
  ].join("\n");
}

function render() {
  const ids = pluginIds();
  const entries = ids.map((id) => ({ id, tarball: vendoredTarball(id) })).filter((e) => e.tarball);
  const header = [
    "# Third-party notices",
    "",
    "<!-- Generated by scripts/third-party-notices.mjs. Do not edit by hand. -->",
    "",
    "Third-party software distributed with CADRE, and the licence each package declares. Generated",
    "from the vendored tarballs themselves rather than maintained by hand, so a version bump or a new",
    "vendored package shows up here as a diff.",
    "",
    "**Scope.** One entry per vendored tarball a plugin depends on. Transitive dependencies are not",
    "enumerated: the `Direct dependencies` line lists what each package itself declares, and resolving",
    "that tree is `pnpm-lock.yaml`'s job. Some of those transitive packages carry their own licences",
    "(`sharp` is Apache-2.0, `three` is MIT), which this file does not restate.",
    "",
    "**What this file is not.** It records what each package says about its own licence. It is not a",
    "legal opinion, and `Declared licence` is not a judgement that redistribution is permitted — that",
    "call is the shipper's, per #738.",
    "",
    "**Assets.** `Non-code assets` lists the images, models, fonts and audio inside each tarball.",
    "None of the packages states a separate licence for them, so each is covered only by its",
    "package's licence as far as the package itself says; #738 tracks confirming their origin.",
    "",
    "## Vendored packages",
    "",
    "",
  ].join("\n");
  const inTree = inTreeLicences();
  const inTreeText = [
    "## Upstream sources kept in this tree",
    "",
    "Third-party code checked in as source rather than as a tarball, identified by the `LICENSE` file",
    "it carries under `plugins/`.",
    "",
    ...inTree.flatMap(({ path, text }) => [`### \`${path}\``, "", "```", text.trim(), "```", ""]),
  ].join("\n");
  return header + entries.map((e) => describe(e.tarball, e.id)).join("\n") + "\n" + inTreeText;
}

/** `LICENSE` files tracked under `plugins/` (vendored tarballs excluded; they are handled above). */
function inTreeLicences() {
  return execFileSync("git", ["ls-files", "plugins"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => /\/(LICEN[CS]E|COPYING)(\.md|\.txt)?$/i.test(f) && !f.includes("/vendor/"))
    .sort()
    .map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

const text = render();
if (process.argv.includes("--check")) {
  let current = "";
  try { current = readFileSync(OUT, "utf8"); } catch { /* missing counts as stale */ }
  if (current !== text) {
    console.error(`${OUT} is stale. Run 'node scripts/third-party-notices.mjs' and commit the result.`);
    process.exit(1);
  }
  console.log(`${OUT}: up to date`);
} else {
  writeFileSync(OUT, text);
  console.log(`${OUT}: written (${text.split("\n").length} lines)`);
}
