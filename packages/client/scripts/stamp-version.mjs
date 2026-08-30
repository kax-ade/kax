#!/usr/bin/env node
// Write one version into every file that declares the product version.
//
// # Why this exists rather than `tauri build --config '{"version":…}'`
//
// That override reaches exactly one consumer — the bundler — and the product version has **three**
// of them:
//
//   * `packages/client/src-tauri/tauri.conf.json` — the bundler, and (read off disk by
//     `vite.config.ts`'s `productVersion()`) the webview's `BUILD_VERSION`.
//   * `packages/client/src-tauri/Cargo.toml` — the desktop shell crate.
//   * `crates/Cargo.toml` — `[workspace.package]`, inherited by every crate, and therefore
//     `env!("CARGO_PKG_VERSION")`, which is what a daemon reports as `daemon.info.cadreVersion`.
//
// A nightly built with only the `--config` override shipped an app that called itself `0.1.5` while
// the webview and the daemon both still said `0.1.0`. `daemonVersionSkew` compares those two, found
// them equal, and rendered nothing — so the update banner never appeared and the daemon stayed
// stale forever. The whole point of splitting app and daemon updates is that a stale daemon gets
// noticed; this is what makes the three numbers agree so it can be.
//
// `paths.rs`'s `the_product_version_is_the_same_in_every_file_that_declares_it` pins the same three
// files, so it doubles as the test that this list is complete.
//
// # Shape
//
// Bare `MAJOR.MINOR.PATCH`, refused otherwise. Not cosmetic: the Windows MSI bundler rejects a
// pre-release suffix outright, so `0.1.0-nightly.7` cannot be built at all.
//
// Usage: node stamp-version.mjs --version 0.1.42 [--check]

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");

const TAURI_CONF = resolve(REPO, "packages/client/src-tauri/tauri.conf.json");
const CARGO_FILES = [
  resolve(REPO, "packages/client/src-tauri/Cargo.toml"),
  resolve(REPO, "crates/Cargo.toml"),
];

function arg(name) {
  const at = process.argv.indexOf(`--${name}`);
  return at === -1 ? undefined : process.argv[at + 1];
}

const version = arg("version");
if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) {
  throw new Error(`--version must be MAJOR.MINOR.PATCH, got ${JSON.stringify(version)}`);
}

/** The version currently declared, which is also what the Cargo edits key off. */
function currentVersion() {
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
  if (typeof conf.version !== "string") throw new Error("tauri.conf.json has no `version`");
  return conf.version;
}

const from = currentVersion();

/**
 * Replace the manifest's **own** version line and nothing else.
 *
 * Keyed on the exact string being replaced and anchored to the start of a line, because a
 * `version = "0.1.0"` also appears under `[dependencies]` entries: a blind replace would rewrite a
 * dependency requirement and produce a build failure nowhere near this file.
 */
function stampCargo(path) {
  const before = readFileSync(path, "utf8");
  const pattern = new RegExp(`^version = "${from.replace(/\./g, "\\.")}"$`, "m");
  if (!pattern.test(before)) {
    throw new Error(`${path} has no top-level \`version = "${from}"\` line to stamp`);
  }
  const after = before.replace(pattern, `version = "${version}"`);
  writeFileSync(path, after);
}

if (arg("check") !== undefined || process.argv.includes("--check")) {
  // Report only; used to prove the stamp landed.
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8")).version;
  const cargo = CARGO_FILES.map((p) => readFileSync(p, "utf8").match(/^version = "(.+)"$/m)?.[1]);
  console.log(`tauri.conf.json ${conf}`);
  for (const [i, v] of cargo.entries()) console.log(`${CARGO_FILES[i]} ${v}`);
  const all = [conf, ...cargo];
  if (new Set(all).size !== 1) throw new Error(`versions disagree: ${all.join(", ")}`);
  console.log(`all three agree on ${conf}`);
  process.exit(0);
}

if (from === version) {
  console.log(`already ${version}; nothing to stamp`);
  process.exit(0);
}

// One line, by targeted replacement rather than a JSON round-trip. `JSON.stringify` reformats the
// whole document — 27 changed lines for a three-character edit — which makes what this step did
// impossible to eyeball in a CI log, and would rewrite formatting nobody asked it to touch.
// Anchored to the top-level `"version"` key and to the exact string being replaced, then re-parsed
// to prove the result is still valid JSON before it is written.
const confText = readFileSync(TAURI_CONF, "utf8");
const versionLine = new RegExp(`^(\\s*"version"\\s*:\\s*)"${from.replace(/\./g, "\\.")}"`, "m");
if (!versionLine.test(confText)) {
  throw new Error(`tauri.conf.json has no top-level \`"version": "${from}"\` line to stamp`);
}
const stamped = confText.replace(versionLine, `$1"${version}"`);
JSON.parse(stamped); // throws rather than writing a file the bundler would choke on
writeFileSync(TAURI_CONF, stamped);

for (const path of CARGO_FILES) stampCargo(path);

console.log(`stamped ${from} -> ${version} in ${1 + CARGO_FILES.length} files`);
