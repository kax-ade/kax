#!/usr/bin/env node
// Assemble the directory uploaded to EdgeOne Pages: the download page, the artifacts small enough
// to mirror there, and the two JSON files the page and the updater read.
//
// Usage:
//   node build-download-site.mjs --version 0.1.14 --dir artifacts --out site \
//     --template deploy/download-site \
//     --site-base https://host --github-base https://github.com/o/r/releases/download/v0.1.14 \
//     --feed artifacts/latest.json --changelog CHANGELOG.md
//
// Use --artifact-base https://downloads.example/releases/v0.1.14 when all release bytes have
// already been published at a public HTTPS base. Both indexes link there and the site copies none.
//
// # Why a mirror at all
//
// The releases live on GitHub, which is slow-to-unreachable from the network most of this
// project's users are on — the same throttling that makes `actions/checkout` fail on the Linux
// runner. EdgeOne puts the bytes on a CDN that answers there.
//
// # Why only *some* artifacts
//
// **EdgeOne Pages refuses any file of 25 MB or more.** It used to fit everything but the AppImage;
// as of 0.2.8 it fits none of the installers, because bundling the service plugins and their
// `node_modules` took Windows from 14.6 MB to 25.7 MB, the `.dmg` from 18.9 MB to 33.5 MB and the
// AppImage from 95 MB to 117 MB. Rather than fail the deploy — or, worse, silently publish a site
// missing a platform — every artifact is measured and the oversized ones keep their GitHub URL. The
// page labels those rows, and this script prints the split, so "why is this slower" has an answer
// that is written down.
//
// That the mirror currently carries *nothing* is worth saying out loud rather than discovering from
// an empty upload: until the bundles shrink, EdgeOne serves the page and a separate origin serves
// the release bytes.
//
// A hard cap check would turn a Windows installer that grows past 25 MB into a broken release. A
// per-file decision turns it into a slower download and a line in the log, which is the right
// failure for something whose only job is to be faster.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { entryFor, parseChangelog, renderMarkdownSubset } from "./changelog.mjs";

function arg(name, required = true) {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : process.argv[at + 1];
  const unusable = value === undefined || value.startsWith("--");
  if (required && unusable) {
    throw new Error(`missing --${name}`);
  }
  // An optional flag that is present but has no value is a typo, not an absence: building without it
  // would silently publish a site with no notes, and the next flag would be read as its path.
  if (!required && at !== -1 && unusable) {
    throw new Error(`missing value for --${name}`);
  }
  return value;
}

function readArtifactBase(value) {
  const hasExplicitHost = /^https:\/\/[^/\\\s]/i.test(value);
  let url;
  try {
    url = new URL(value);
  } catch {
    // Use the same error below without echoing a potentially credential-bearing URL.
  }
  if (!hasExplicitHost || url?.protocol !== "https:" || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error("--artifact-base must be an absolute HTTPS URL without credentials, query, or fragment");
  }
  return url;
}

const version = arg("version").replace(/^v/, "");
const dir = arg("dir");
const out = arg("out");
const template = arg("template");
const siteBase = arg("site-base").replace(/\/$/, "");
const artifactBaseArg = arg("artifact-base", false);
const artifactBase = artifactBaseArg === undefined ? undefined : readArtifactBase(artifactBaseArg);
const githubBase = arg("github-base", artifactBase === undefined)?.replace(/\/$/, "");
const offsiteBase = artifactBase ? artifactBase.href.replace(/\/+$/, "") : githubBase;
const offsiteLabel = artifactBase?.host ?? "GitHub";
/** The versioned manifest `update-manifest.mjs` already produced. Rewritten, never recomposed. */
const feedPath = arg("feed");

/**
 * EdgeOne Pages' per-file ceiling. Not a tunable: it is the platform's, not ours.
 *
 * **Decimal megabytes, and `>=` rather than `>`.** It was `25 * 1024 * 1024` — 26,214,400 bytes —
 * which reads as "25 MB" only if the platform means mebibytes, and there is no reason to assume it
 * does. That left a 1.2 MB band in which a file passed our check and could still be refused by
 * theirs, and v0.2.8 landed in it: the Windows installer went from 14.6 MB to 25.7 MB when the
 * bundled service plugins arrived, which is 24.5 MiB — under the old ceiling, over a decimal 25 MB.
 *
 * The two directions are not symmetric, which is what settles the units. Too small costs one file a
 * slower download from GitHub; too large costs the whole deploy, and the deploy is the thing that
 * takes the download page and the mirror down with it. So the conservative reading is the correct
 * one until somebody measures the platform's real answer.
 */
const MAX_MIRRORED_BYTES = 25 * 1000 * 1000;

// GitHub Pages hosts the page only. A configured public artifact base also serves all the bytes.
const noMirror = artifactBase !== undefined || process.argv.includes("--no-mirror");

/**
 * `CHANGELOG.md`, when the caller has it. Optional so an older `release.yml` that never passes it
 * keeps building the page it always built; when given, the version being published **must** have an
 * entry, because a page announcing a release under the previous one's notes is worse than none.
 */
const changelogPath = arg("changelog", false);

/**
 * What a **human** downloads, which is not what the updater downloads.
 *
 * macOS is the case that makes this its own table rather than a reuse of `update-manifest.mjs`'s:
 * a person installs from the `.dmg`, while `tauri-plugin-updater` applies the `.app.tar.gz`. The
 * two files are both present and only one belongs on a download page.
 *
 * `requires` is the floor that actually stops the app starting, not a marketing minimum.
 * `bundle.macOS.minimumSystemVersion` is 13.0 and refuses to launch below it; the AppImage's glibc
 * floor is set by the `ubuntu:22.04` container the Linux leg builds in.
 */
const DOWNLOADS = [
  {
    leg: "windows-x86_64",
    os: "Windows",
    arch: "x86-64",
    requires: "Windows 10 1809+",
    match: /-setup\.exe$/,
  },
  {
    leg: "darwin-aarch64",
    os: "macOS",
    arch: "Apple silicon",
    requires: "macOS 13+",
    match: /\.dmg$/,
  },
  {
    leg: "linux-x86_64",
    os: "Linux",
    arch: "x86-64",
    requires: "glibc 2.35+",
    match: /\.AppImage$/,
  },
];

function findFiles(root) {
  const found = [];
  const walk = (at) => {
    for (const entry of readdirSync(at)) {
      const path = join(at, entry);
      if (statSync(path).isDirectory()) walk(path);
      else found.push(path);
    }
  };
  walk(root);
  return found;
}

// Parsed and checked **before** `out` is wiped, so a missing entry fails without leaving a
// half-written site behind.
let notesHtml;
let changelogPage;
if (changelogPath !== undefined) {
  const entries = parseChangelog(readFileSync(changelogPath, "utf8"));
  const current = entryFor(entries, version);
  if (!current) throw new Error(`${changelogPath} has no entry for ${version}`);
  notesHtml = renderMarkdownSubset(current.markdown);
  const body = entries
    .map((e) => `<article class="entry" id="v${e.version}">\n<h2><a href="#v${e.version}">${e.version}</a> <time datetime="${e.date}">${e.date}</time></h2>\n${renderMarkdownSubset(e.markdown)}\n</article>`)
    .join("\n");
  const page = readFileSync(join(template, "changelog.html"), "utf8");
  if (!page.includes("<!-- CHANGELOG -->")) throw new Error("changelog.html template has no <!-- CHANGELOG --> slot");
  // A replacer function, not a string: changelog text may contain `$&` or `$1`.
  changelogPage = page.replace("<!-- CHANGELOG -->", () => body);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

// `changelog.html` is a template with a slot, not a finished page: copying it as-is would publish a
// page with an empty changelog, so it is left out here and written below only once it is filled.
for (const file of readdirSync(template)) {
  if (file === "changelog.html") continue;
  copyFileSync(join(template, file), join(out, file));
}

if (changelogPage !== undefined) {
  writeFileSync(join(out, "changelog.html"), changelogPage);
}

// Every artifact, oversized ones included, so the decision below is made on measurements rather
// than on which platform we expected to be large.
const artifacts = findFiles(dir).filter((f) => basename(f) !== "latest.json");

/** basename -> true once mirrored, so the manifest rewrite and the page agree by construction. */
const mirrored = new Set();
const skipped = [];

for (const path of artifacts) {
  const name = basename(path);
  const { size } = statSync(path);
  // `noMirror` first: it is a decision about this *host*, where the ceiling is a fact about the
  // file. Reporting a 12 MB installer as "over 25 MB" because Pages does not mirror would be a
  // sentence that is simply untrue.
  if (noMirror) continue;
  if (size >= MAX_MIRRORED_BYTES) {
    // Reported in the same units the ceiling is expressed in, so a line saying "25.7 MB" against a
    // 25 MB ceiling reads as the reason it was skipped rather than as a rounding puzzle.
    skipped.push(`${name} (${(size / 1e6).toFixed(1)} MB)`);
    continue;
  }
  copyFileSync(path, join(out, name));
  mirrored.add(name);
}

// ---------------------------------------------------------------------------------------------
// latest.json — the updater feed.
//
// Derived by **rewriting** the versioned manifest rather than composing a second one. That
// manifest already resolved which artifact each platform updates from and read its signature; a
// second implementation of that would be a second thing to keep in step with the bundler, and the
// only difference here is where the bytes are served from.
// ---------------------------------------------------------------------------------------------
const feed = JSON.parse(readFileSync(feedPath, "utf8"));
if (feed.version !== version) {
  throw new Error(`feed says ${feed.version} but --version says ${version}`);
}

for (const [key, platform] of Object.entries(feed.platforms)) {
  const name = decodeURIComponent(platform.url.split("/").pop());
  platform.url = mirrored.has(name)
    ? `${siteBase}/${encodeURIComponent(name)}`
    : `${offsiteBase}/${encodeURIComponent(name)}`;
  feed.platforms[key] = platform;
}
writeFileSync(join(out, "latest.json"), `${JSON.stringify(feed, null, 2)}\n`);

// ---------------------------------------------------------------------------------------------
// downloads.json — what the page renders.
// ---------------------------------------------------------------------------------------------
const platforms = [];
const absent = [];

for (const entry of DOWNLOADS) {
  const path = artifacts.find((f) => f.includes(entry.leg) && entry.match.test(f));
  if (path === undefined) {
    // A leg that did not build. Recorded and skipped rather than fatal: a page offering two
    // platforms beats no page, and the omission is printed.
    absent.push(`${entry.leg} (nothing matching ${entry.match})`);
    continue;
  }
  const name = basename(path);
  const isMirrored = mirrored.has(name);
  platforms.push({
    id: entry.leg,
    os: entry.os,
    arch: entry.arch,
    requires: entry.requires,
    file: name,
    size: statSync(path).size,
    url: isMirrored ? `./${encodeURIComponent(name)}` : `${offsiteBase}/${encodeURIComponent(name)}`,
    ...(isMirrored ? {} : { offsite: offsiteLabel }),
  });
}

if (platforms.length === 0) {
  throw new Error(`no downloadable artifacts under ${dir}; there is nothing to publish`);
}

writeFileSync(
  join(out, "downloads.json"),
  `${JSON.stringify({ version, published: new Date().toISOString(), platforms, ...(notesHtml === undefined ? {} : { notesHtml }) }, null, 2)}\n`,
);

console.log(`download site: v${version}, ${platforms.length} platform(s) on the page`);
if (notesHtml !== undefined) console.log("  changelog: front-page notes and changelog.html written");
if (artifactBase) {
  console.log(`  linked all artifacts to ${offsiteLabel}; none copied into the site`);
} else if (noMirror) {
  console.log("  --no-mirror: every artifact is linked to GitHub Releases, none copied into the site");
} else {
  console.log(`  mirrored to EdgeOne: ${[...mirrored].sort().join(", ") || "(none)"}`);
  if (skipped.length > 0) console.log(`  left on GitHub (over 25 MB): ${skipped.join("; ")}`);
}
if (absent.length > 0) console.log(`  NOT offered: ${absent.join("; ")}`);
