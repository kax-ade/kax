#!/usr/bin/env node
// Compose the `latest.json` the Tauri updater reads, from artifacts the release matrix produced.
//
// Deliberately a **static manifest** rather than Tauri's GitHub endpoint. This repository is
// private, so an unauthenticated release URL 404s; a plain JSON file can be served from anywhere,
// which keeps the option of moving off GitHub later without touching a client that has shipped.
// See docs/superpowers/specs/2026-08-29-client-auto-update-design.md section 7.
//
// Usage:
//   node update-manifest.mjs --version 0.2.0 --base-url https://host/path --dir ./artifacts
//
// `--dir` holds one subdirectory per matrix leg, each containing the installer and its `.sig`.
// Every listed platform must be complete: the updater validates the whole `platforms` map before it
// so much as reads `version`, so one half-populated entry breaks updates on every other platform.
// That is why a missing signature is fatal here rather than a warning.

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function arg(name, required = true) {
  const at = process.argv.indexOf(`--${name}`);
  const value = at === -1 ? undefined : process.argv[at + 1];
  if (required && (value === undefined || value.startsWith("--"))) {
    throw new Error(`missing --${name}`);
  }
  return value;
}

const version = arg("version").replace(/^v/, "");
const baseUrl = arg("base-url").replace(/\/$/, "");
const dir = arg("dir");
const notes = arg("notes", false) ?? "";

/**
 * Which `platforms` key each artifact answers to.
 *
 * The updater matches on `OS-ARCH` built from the running client, so these strings are a contract
 * with the plugin, not a naming choice. macOS is built per-architecture rather than as a universal
 * binary on purpose: a universal `.app` would also need a universal `cadre` sidecar, which Tauri
 * does not build for you, and that is a separate piece of work from shipping an updater.
 *
 * **Each `installer` pattern names the one artifact the updater can apply, which on Windows and
 * Linux is the same file a human downloads and on macOS is not.** Under `createUpdaterArtifacts:
 * true` the updater reuses the shipped bundle wherever that bundle is a single file — hence
 * `-setup.exe` and `.AppImage` here, each signed in place. A `.app` is a directory, so macOS gets a
 * second artifact, and the `.dmg` a human installs from is *not* it.
 *
 * That makes the macOS pattern the fragile one. A macOS leg now ships a `.dmg` too, and `findFiles`
 * walks into `dmg/` *before* `macos/`, so widening `\.app\.tar\.gz$` to accept it would not add a
 * download — it would replace the manifest entry with one no client can verify. Today that surfaces
 * as the missing-signature throw below, which is luck rather than a guard: the DMG is not an updater
 * artifact and so is never signed. `release-artifacts.test.ts` pins it deliberately.
 */
const TARGETS = [
  { leg: "windows-x86_64", key: "windows-x86_64", installer: /-setup\.exe$/ },
  { leg: "darwin-aarch64", key: "darwin-aarch64", installer: /\.app\.tar\.gz$/ },
  { leg: "darwin-x86_64", key: "darwin-x86_64", installer: /\.app\.tar\.gz$/ },
  { leg: "linux-x86_64", key: "linux-x86_64", installer: /\.AppImage$/ },
];

function findFiles(root) {
  const out = [];
  const walk = (at) => {
    for (const entry of readdirSync(at)) {
      const path = join(at, entry);
      if (statSync(path).isDirectory()) walk(path);
      else out.push(path);
    }
  };
  walk(root);
  return out;
}

const platforms = {};
const missing = [];

for (const target of TARGETS) {
  const legDir = join(dir, target.leg);
  let files;
  try {
    files = findFiles(legDir);
  } catch {
    // A leg that did not run at all. Skipped rather than fatal so a Windows-only release is
    // publishable before macOS signing is sorted out — but recorded, because a silently absent
    // platform reads exactly like a platform that has no update.
    missing.push(`${target.leg} (no artifacts directory)`);
    continue;
  }

  const installer = files.find((f) => target.installer.test(f));
  if (installer === undefined) {
    missing.push(`${target.leg} (no installer matching ${target.installer})`);
    continue;
  }

  const sigPath = `${installer}.sig`;
  let signature;
  try {
    signature = readFileSync(sigPath, "utf8").trim();
  } catch {
    // Fatal, unlike an absent leg. An installer with no signature means `createUpdaterArtifacts`
    // or the signing key did not take, and publishing it would ship an entry every client rejects.
    throw new Error(
      `${installer} has no ${sigPath}. The bundler did not sign it — check `
      + "bundle.createUpdaterArtifacts and TAURI_SIGNING_PRIVATE_KEY.",
    );
  }

  const name = installer.split(/[\\/]/).pop();
  platforms[target.key] = { signature, url: `${baseUrl}/${encodeURIComponent(name)}` };
}

if (Object.keys(platforms).length === 0) {
  throw new Error(`no platform artifacts were found under ${dir}; there is nothing to publish`);
}

const manifest = {
  version,
  notes,
  // RFC 3339, which is what the plugin parses. Stamped at publish rather than at build so two
  // matrix legs finishing minutes apart do not disagree about when the release happened.
  pub_date: new Date().toISOString(),
  platforms,
};

writeFileSync(join(dir, "latest.json"), `${JSON.stringify(manifest, null, 2)}\n`);

// Printed, not swallowed: a release that quietly covers fewer platforms than the last one is the
// failure this whole file exists to make visible.
console.log(`latest.json: v${version} for ${Object.keys(platforms).join(", ")}`);
if (missing.length > 0) console.log(`NOT published for: ${missing.join("; ")}`);
