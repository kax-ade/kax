#!/usr/bin/env node
// Assemble the directory uploaded to EdgeOne Pages: the download page, the artifacts small enough
// to mirror there, and the two JSON files the page and the updater read.
//
// Usage:
//   node build-download-site.mjs --version 0.1.14 --dir artifacts --out site \
//     --template deploy/download-site \
//     --site-base https://host --github-base https://github.com/o/r/releases/download/v0.1.14
//
// # Why a mirror at all
//
// The releases live on GitHub, which is slow-to-unreachable from the network most of this
// project's users are on — the same throttling that makes `actions/checkout` fail on the Linux
// runner. EdgeOne puts the bytes on a CDN that answers there.
//
// # Why only *some* artifacts
//
// **EdgeOne Pages refuses any file over 25 MB.** That fits the Windows installer, the `.dmg` and
// the macOS updater tarball, and does not fit the 91 MB AppImage. Rather than fail the deploy —
// or, worse, silently publish a site missing a platform — every artifact is measured and the
// oversized ones keep their GitHub URL. The page labels those rows, and this script prints the
// split, so "why is Linux slower" has an answer that is written down.
//
// A hard cap check would turn a Windows installer that grows past 25 MB into a broken release. A
// per-file decision turns it into a slower download and a line in the log, which is the right
// failure for something whose only job is to be faster.

import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

function arg(name, required = true) {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (required && (value === undefined || value.startsWith("--"))) {
    throw new Error(`missing --${name}`);
  }
  return value;
}

const version = arg("version").replace(/^v/, "");
const dir = arg("dir");
const out = arg("out");
const template = arg("template");
const siteBase = arg("site-base").replace(/\/$/, "");
const githubBase = arg("github-base").replace(/\/$/, "");
/** The versioned manifest `update-manifest.mjs` already produced. Rewritten, never recomposed. */
const feedPath = arg("feed");

/** EdgeOne Pages' per-file ceiling. Not a tunable: it is the platform's, not ours. */
const MAX_MIRRORED_BYTES = 25 * 1024 * 1024;

/**
 * **Copy nothing; link everything to GitHub Releases.**
 *
 * The mirror exists because EdgeOne is a CDN and serving the installers from it is the whole point
 * there. GitHub Pages is not that: it is a static host for the *page*, the artifacts already have a
 * canonical home on the release the page describes, and copying them into the site would publish a
 * second copy of every installer — counted against Pages' own size budget, served without range
 * requests or resumable downloads, and stale the moment a release is re-uploaded.
 *
 * So the same generator serves both hosts, and the flag is the only difference: with it, `mirrored`
 * stays empty, every URL resolves to `--github-base`, and the site is just the page.
 */
const noMirror = process.argv.includes("--no-mirror");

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

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

for (const file of readdirSync(template)) {
  copyFileSync(join(template, file), join(out, file));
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
  if (size > MAX_MIRRORED_BYTES) {
    skipped.push(`${name} (${(size / 1048576).toFixed(1)} MB)`);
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
    : `${githubBase}/${encodeURIComponent(name)}`;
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
    url: isMirrored ? `./${encodeURIComponent(name)}` : `${githubBase}/${encodeURIComponent(name)}`,
    ...(isMirrored ? {} : { offsite: "GitHub" }),
  });
}

if (platforms.length === 0) {
  throw new Error(`no downloadable artifacts under ${dir}; there is nothing to publish`);
}

writeFileSync(
  join(out, "downloads.json"),
  `${JSON.stringify({ version, published: new Date().toISOString(), platforms }, null, 2)}\n`,
);

console.log(`download site: v${version}, ${platforms.length} platform(s) on the page`);
if (noMirror) {
  console.log("  --no-mirror: every artifact is linked to GitHub Releases, none copied into the site");
} else {
  console.log(`  mirrored to EdgeOne: ${[...mirrored].sort().join(", ") || "(none)"}`);
  if (skipped.length > 0) console.log(`  left on GitHub (over 25 MB): ${skipped.join("; ")}`);
}
if (absent.length > 0) console.log(`  NOT offered: ${absent.join("; ")}`);
