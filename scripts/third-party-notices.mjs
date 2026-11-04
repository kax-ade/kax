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
 *  - every plugin is a **package** (`packages/client/scripts/build-plugin-packages.mjs`): a service
 *    plugin's tarball is installed into the package's `service/node_modules`, and a frame's
 *    upstream client is inlined into the package's `frame/<contribution>.html`. `pack-sidecar.mjs`
 *    copies each package to `plugin-bundles/<manifest id>/`, and `plugin-bundles/` is one of
 *    `packages/client/src-tauri/tauri.conf.json`'s `bundle.resources`;
 *  - were that directory not bundled, a tarball a plugin depends on would still be a dependency of
 *    `@cadre/client` and compiled into the webview bundle.
 *
 * Which route applies is read from `tauri.conf.json` rather than asserted here, so the file cannot
 * describe a plugin as shipping somewhere it does not. The inventory key is "the tarball a plugin's
 * `package.json` depends on", which covers both routes; tarballs in `vendor/` that nothing depends
 * on are listed separately, since they are still redistributed by a public repository.
 *
 * Third-party *source* checked into `plugins/` (identified by the `LICENSE` file it carries) is
 * reproduced in a later section.
 *
 * # Rust crates admitted by a licence exception
 *
 * The Rust graphs are licence-checked by `cargo deny` against `crates/deny.toml`, whose `allow`
 * list is permissive-only. A crate that ships under anything else is let in by name through that
 * file's `[licenses] exceptions`, and those are the crates whose licence obliges us to do more than
 * the permissive ones do — MPL-2.0 (#740) requires telling the recipient where the source of each
 * covered crate is and giving them the licence. So this file lists **exactly the exception
 * crates**, read from `deny.toml` itself, at the version each `Cargo.lock` pins, with the
 * crates.io source archive for that exact version and the licence text from `licenses/`. Reading
 * both files, and nothing from the local cargo registry, keeps `--check` identical on every
 * machine. It fails rather than writes when an exception names a crate no lockfile contains (a
 * stale exception) or a licence with no text under `licenses/`.
 *
 * # Every other Rust crate: the permissive inventory
 *
 * The several hundred permissively licensed crates (MIT, BSD, Apache-2.0 and the rest) ask for
 * their notices to travel with binary copies too, so they get a section of their own. That one
 * comes from `cargo metadata --locked` for each workspace — which resolves the lockfile and reads
 * each crate's `Cargo.toml` without compiling anything — walked from the workspace members along
 * normal and build edges (dev-dependencies never ship), with **no** `--filter-platform`, so the set
 * is the union over every target and the same on every host. Per crate it records the name, the
 * version, the licence expression the crate declares, the licence it is listed under (the first
 * alternative of an `OR` in `crates/deny.toml`'s `allow` order; every term of an `AND`), and the
 * copyright lines from the licence files the crate itself ships, read from the unpacked crate
 * source `cargo metadata` points at. Those files are the published `.crate` contents, checksummed by
 * the lockfile, so they read the same everywhere. An Apache `NOTICE` file a crate carries is
 * reproduced in full, because Apache-2.0 §4(d) requires that. The licence texts are reproduced
 * **once per licence** from `licenses/`, not once per crate — the grouping the exception section
 * already uses. It fails on a crate with no `license` field, a licence term outside the `allow`
 * list, or a chosen licence with no text under `licenses/`, rather than writing an incomplete file.
 *
 * Because the file pins each exception crate's exact version, a lockfile bump of one of them
 * (Dependabot's included) turns `--check` red until someone runs this script and commits the
 * result. That is the intended coupling, not a flake: the notice has to name what actually ships.
 *
 * `--check` also fails unless `tauri.conf.json` bundles this file into the installer, since a
 * notice that stays in the repository does not reach anyone who installed the binary.
 *
 * # What it does not do
 *
 * It reads each tarball's `package.json` and `LICENSE` **without unpacking anything to disk** —
 * `tar -xzOf` streams the one member. It does not resolve the transitive dependency tree, even
 * though a service plugin's tree *is* shipped: that tree is platform-specific (native binaries per
 * target), so an inventory of it could not be byte-identical on every machine that runs `--check`.
 * The generated text says so rather than leaving a reader to assume the file is complete. Neither does it judge whether a licence *permits* redistribution — it
 * reports what each package says about itself, and the judgement stays with the person shipping.
 *
 * Run `node scripts/third-party-notices.mjs` and commit the result; `--check` fails instead of
 * writing, which is what CI runs.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { dirname, join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { absentPluginsNotice, bundledPluginsMode } from "./check-plugins-submodule.mjs";

const OUT = "THIRD_PARTY_NOTICES";

/** `bundle.resources` keys, e.g. `plugin-bundles/`. */
const RESOURCES = Object.keys(
  JSON.parse(readFileSync("packages/client/src-tauri/tauri.conf.json", "utf8")).bundle?.resources ?? {},
);

/** The package directory a plugin is copied to: its manifest id, e.g. `cadre.asset-studio`. */
function packageId(id) {
  const manifest = join("plugins", id, "manifest.json");
  return existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")).id : id;
}

function shippingRoute(id) {
  const pkg = packageId(id);
  return RESOURCES.includes("plugin-bundles/") || RESOURCES.includes(`plugin-bundles/${pkg}/`)
    ? `packaged into \`plugin-bundles/${pkg}/\`, a \`bundle.resources\` entry of the desktop installer`
    : "compiled into the desktop app's webview bundle (not a `bundle.resources` entry)";
}

/** Tarballs in a plugin's `vendor/` that its `package.json` does not depend on. */
function unreferencedTarballs(id, used) {
  return readdirSync(join("plugins", id, "vendor"))
    .filter((f) => f.endsWith(".tgz"))
    .map((f) => posix.join("plugins", id, "vendor", f))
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
  return entry ? posix.join("plugins", id, "vendor", entry[1].slice("file:vendor/".length)) : null;
}

/** Line endings are normalised everywhere: a Windows checkout would otherwise make `--check` fail. */
const lf = (text) => text.replace(/\r\n/g, "\n");

/** One tarball member, streamed rather than unpacked. `null` when the tarball has no such member. */
function member(tarball, path) {
  try {
    return lf(execFileSync("tar", ["-xzOf", tarball, path], {
      encoding: "utf8", maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "ignore"],
    }));
  } catch {
    return null;
  }
}

/** Non-code files in a tarball: images, models, fonts, audio. Their licence is often not the code's. */
const ASSET = /\.(hdr|exr|glb|gltf|bin|png|jpe?g|webp|gif|svg|ttf|otf|woff2?|wav|mp3|ogg)$/i;
function assets(tarball) {
  return lf(execFileSync("tar", ["-tzf", tarball], { encoding: "utf8", maxBuffer: 16 << 20 }))
    .split("\n").filter((f) => ASSET.test(f)).sort();
}

function describe(tarball, id) {
  const manifest = JSON.parse(member(tarball, "package/package.json") ?? "{}");
  const licenceMember = ["package/LICENSE", "package/LICENSE.md", "package/LICENSE.txt"]
    .find((m) => member(tarball, m) !== null);
  const licence = licenceMember ? member(tarball, licenceMember) : "";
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
    `- **Licence text:** ${licenceMember ? `bundled in the tarball at \`${licenceMember}\`` : "**not bundled in the tarball**"}`,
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
    "**Scope.** One entry per vendored tarball a plugin depends on, third-party source kept in",
    "`plugins/`, `packages/assistant-ui-base/` and the REUI desktop components, the Claude Agent SDK the Claude host inlines, every Rust crate admitted under a non-permissive licence, and every other Rust crate in either Cargo workspace (the last two sections).",
    "Transitive npm dependencies are **not enumerated here, but some of them do ship**: a",
    "plugin whose `Ships` line names `plugin-bundles/` is installed with its whole production",
    "dependency tree into that directory, native per-platform binaries included, and that tree is",
    "redistributed in the installer. Their licence files travel inside each package in",
    "`plugin-bundles/<id>/service/node_modules`, but they are not inventoried in this file, because the set",
    "differs per target platform and this file has to be identical on every machine that checks it.",
    "",
    "**What this file is not.** It records what each package says about its own licence. It is not a",
    "legal opinion, and `Declared licence` is not a judgement that redistribution is permitted — that",
    "call is the shipper's, per #738.",
    "",
    "**Assets.** `Non-code assets` lists the images, models, fonts and audio inside each tarball.",
    "This file does not establish their licence: a package's code licence does not necessarily cover",
    "assets it bundles, and confirming their origin is tracked in #738.",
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
    "it carries under `plugins/` or `packages/assistant-ui-base/`. The latter is compiled into the desktop webview.",
    "The REUI-derived desktop components carry their MIT notice in `licenses/reui.txt`.",
    "Provider SVGs in `packages/client/src/assets/providers/` come from Lobe Icons: https://github.com/lobehub/lobe-icons. Its MIT licence is reproduced below.",
    "",
    "",
    ...inTree.flatMap(({ path, text }) => [`### \`${path}\``, "", "```", text.trim(), "```", ""]),
  ].join("\n");
  return header + entries.map((e) => describe(e.tarball, e.id)).join("\n") + "\n" + inTreeText + "\n"
    + claudeHostSection() + "\n" + rustExceptionSection() + "\n" + rustPermissiveSection();
}

/**
 * The Claude Agent SDK, which `packages/client/scripts/bundle-claude-host.mjs` inlines into
 * `claude-host/host.mjs`, a `bundle.resources` entry of every installer since the owner approved
 * shipping it (#1366). The version is the exact pin in `packages/claude-host/package.json` (a range
 * there would make this file depend on what was installed), and the licence text is the SDK's own
 * `LICENSE.md` as `pnpm install --frozen-lockfile` placed it, which the lockfile pins.
 */
function claudeHostSection() {
  const sdk = "@anthropic-ai/claude-agent-sdk";
  const host = JSON.parse(readFileSync("packages/claude-host/package.json", "utf8"));
  const version = host.dependencies?.[sdk];
  if (!/^\d+\.\d+\.\d+$/.test(version ?? "")) {
    throw new Error(`packages/claude-host/package.json must pin ${sdk} to an exact version, not ${JSON.stringify(version)}`);
  }
  const dir = join("packages", "claude-host", "node_modules", ...sdk.split("/"));
  const installed = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
  if (installed !== version) {
    throw new Error(`${dir} is ${installed}, but packages/claude-host pins ${version}. Run \`pnpm install --frozen-lockfile\`.`);
  }
  const shipped = RESOURCES.includes("claude-host/");
  return [
    "## The Claude Agent SDK",
    "",
    `- **Package**: \`${sdk}\` ${version}`,
    `- **Ships**: ${shipped
      ? "inlined by esbuild into `claude-host/host.mjs`, a `bundle.resources` entry of the desktop installer"
      : "not in the installer (`claude-host/` is not a `bundle.resources` entry)"}`,
    "- **Declared licence**: its own `LICENSE.md`, reproduced below",
    "",
    "```",
    lf(readFileSync(join(dir, "LICENSE.md"), "utf8")).trim(),
    "```",
    "",
  ].join("\n");
}

/** The two Cargo workspaces, and what ships from each. */
const CARGO_LOCKS = [
  { lock: "crates/Cargo.lock", label: "`cadre`", ships: "the `cadre` daemon/CLI binary (also bundled as the desktop app's sidecar)" },
  { lock: "packages/client/src-tauri/Cargo.lock", label: "the desktop app", ships: "the desktop app binary (the Tauri shell)" },
];

/**
 * `[licenses] exceptions` in `crates/deny.toml`, as `{ crate, allow }`. `deny.toml` keeps one inline
 * table per line (its comment says so); anything in the block that is not that shape is an error
 * rather than a silently skipped entry.
 */
function licenceExceptions() {
  const toml = lf(readFileSync("crates/deny.toml", "utf8"));
  const block = toml.match(/^exceptions = \[\n([\s\S]*?)^\]/m);
  if (!block) {
    // Another spelling (`[[licenses.exceptions]]`, or the array on one line) would otherwise drop
    // every entry from this file without a word.
    if (/^\s*(\[\[licenses\.exceptions\]\]|exceptions\s*=)/m.test(toml)) {
      throw new Error("crates/deny.toml: licence exceptions are not in the one-inline-table-per-line shape this script parses");
    }
    return [];
  }
  return block[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((line) => {
    const m = line.match(/^\{ crate = "([^"@]+)", allow = \[((?:"[^"]+"(?:, )?)+)\] \},?$/);
    if (!m) throw new Error(`crates/deny.toml: unparsed licence exception line: ${line}`);
    return { crate: m[1], allow: [...m[2].matchAll(/"([^"]+)"/g)].map((x) => x[1]) };
  });
}

/**
 * Every `[[package]]` of a crates.io crate in a `Cargo.lock`, as `{ name, version }`. Only
 * registry-sourced entries count, which is what makes the generated "Modified: no" true rather than
 * asserted: a `[patch]` to a path or a git fork has no crates.io `source`, drops out here, and then
 * fails the "no Cargo.lock contains it" check below.
 */
function lockedCrates(lock) {
  return lf(readFileSync(lock, "utf8")).split("\n[[package]]\n").slice(1).map((entry) => ({
    name: entry.match(/^name = "([^"]+)"/m)?.[1],
    version: entry.match(/^version = "([^"]+)"/m)?.[1],
    registry: /^source = "registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index"/m.test(entry),
  })).filter((p) => p.registry);
}

function rustExceptionSection() {
  const exceptions = licenceExceptions();
  const locks = CARGO_LOCKS.map((l) => ({ ...l, crates: lockedCrates(l.lock) }));
  const licences = [...new Set(exceptions.flatMap((e) => e.allow))].sort();
  for (const id of licences) {
    if (!existsSync(join("licenses", `${id}.txt`))) {
      throw new Error(`crates/deny.toml allows ${id} by exception, but licenses/${id}.txt does not exist`);
    }
  }
  const entries = exceptions.flatMap((e) => {
    const found = locks.flatMap((l) => l.crates.filter((c) => c.name === e.crate).map((c) => ({ ...c, ships: l.ships, lock: l.lock })));
    if (found.length === 0) {
      throw new Error(`crates/deny.toml has a licence exception for ${e.crate}, which no Cargo.lock contains; remove it`);
    }
    return found.map((c) => [
      `### ${c.name} ${c.version}`,
      "",
      `- **Licence:** ${e.allow.join(", ")} (admitted by name in \`crates/deny.toml\`)`,
      `- **Dependency of:** ${c.ships}, pinned in \`${c.lock}\``,
      `- **Modified:** not patched in this repository (no \`[patch]\`; the lockfile resolves it from crates.io)`,
      `- **Source (this exact version):** https://static.crates.io/crates/${c.name}/${c.name}-${c.version}.crate`,
      `- **Upstream:** https://crates.io/crates/${c.name}/${c.version}`,
      "",
    ].join("\n"));
  }).sort();
  return [
    "## Rust crates under a non-permissive licence",
    "",
    "Every Rust crate that ships in a CADRE binary is licence-checked by `cargo deny` against",
    "`crates/deny.toml`, which allows permissive licences only. The crates below are the exceptions,",
    "admitted by name. None is patched here, and each is compiled into the binary on its `Dependency of`",
    "line, except a build-time-only crate (a proc-macro such as `cssparser-macros`), which runs during",
    "the build and is not itself linked in. The complete source of each, at that exact version, is the",
    "crates.io archive on its `Source` line; the licence it is distributed under follows the list.",
    "",
    "Every other third-party crate is in the next section.",
    "",
    ...entries,
    ...licences.flatMap((id) => [
      `### ${id} licence text`,
      "",
      "```",
      lf(readFileSync(join("licenses", `${id}.txt`), "utf8")).trim(),
      "```",
      "",
    ]),
  ].join("\n");
}

/** `[licenses] allow` in `crates/deny.toml`, in order: the preference for an `OR`'s alternatives. */
function allowedLicences() {
  const toml = lf(readFileSync("crates/deny.toml", "utf8"));
  const block = toml.slice(toml.indexOf("\n[licenses]\n")).match(/^allow = \[\n([\s\S]*?)^\]/m);
  if (!block) throw new Error("crates/deny.toml: no [licenses] allow list in the one-entry-per-line shape this script parses");
  return block[1].split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")).map((l) => {
    const m = l.match(/^"([^"]+)",?$/);
    if (!m) throw new Error(`crates/deny.toml: unparsed allow line: ${l}`);
    return m[1];
  });
}

/**
 * The licence terms a crate is listed under, from its SPDX `license` expression. `/` is the old
 * spelling of `OR`. An `OR` takes the alternative whose worst term comes earliest in `allow`; an
 * `AND` needs every term. A term is an id or `id WITH exception`, kept whole.
 */
function chooseLicence(expression, allow) {
  const tokens = expression.replace(/\//g, " OR ").match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const cost = (term) => (allow.includes(term) ? allow.indexOf(term) : Infinity);
  const atom = () => {
    if (tokens[i] === "(") {
      i++;
      const inner = or();
      if (tokens[i++] !== ")") throw new Error(`unbalanced licence expression: ${expression}`);
      return inner;
    }
    let term = tokens[i++];
    if (!term || /^(AND|OR|WITH|\))$/.test(term)) throw new Error(`unparsed licence expression: ${expression}`);
    if (tokens[i] === "WITH") { term = `${term} WITH ${tokens[i + 1]}`; i += 2; }
    return { terms: [term], cost: cost(term) };
  };
  const and = () => {
    let left = atom();
    while (tokens[i] === "AND") {
      i++;
      const right = atom();
      left = { terms: [...new Set([...left.terms, ...right.terms])], cost: Math.max(left.cost, right.cost) };
    }
    return left;
  };
  const or = () => {
    let best = and();
    while (tokens[i] === "OR") {
      i++;
      const next = and();
      if (next.cost < best.cost) best = next;
    }
    return best;
  };
  const result = or();
  if (i !== tokens.length) throw new Error(`unparsed licence expression: ${expression}`);
  return result;
}

/** A licence term's texts under `licenses/`: `Apache-2.0 WITH LLVM-exception` is two files. */
const licenceFiles = (term) => term.split(" WITH ");

/** Lines in a licence template that are its placeholder, not anybody's copyright. */
const PLACEHOLDER = /\[yyyy\]|\[name of copyright owner\]|<year>|<copyright holders?>|\{yyyy\}|\{name of copyright owner\}|<owner>|<organization>/i;

/**
 * The licence-ish files anywhere in a crate's source — `LICENSE-MIT`, `COPYING`, `NOTICE`,
 * `src/unicode_tables/LICENSE-UNICODE` — as paths relative to its root, in code-point order (a
 * directory listing's order is the filesystem's, not the same everywhere). Only text names count
 * (no extension, `.txt`, `.md`), so `src/copying.rs` is code, not a licence, and `.github/` is CI.
 */
const LICENCE_NAME = /^(licen[cs]e|copying|copyright|notice|unlicense)[^.]*(\.(txt|md))?$/i;
function licenceFilesOf(dir, rel = "") {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const path = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) return path === ".github" ? [] : licenceFilesOf(dir, path);
    return e.isFile() && LICENCE_NAME.test(e.name) ? [path] : [];
  }).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * A copyright notice, as opposed to licence prose that mentions copyright ("copyright notice",
 * "COPYRIGHT HOLDERS BE LIABLE", "(c) You must retain"): `Copyright` or `©` followed by a year, a
 * `(c)`, or a capitalised name, or a bare `(c)` followed by a year.
 */
const NOTICE_LINE = /^(?:(?:copyright|©)\s*(?:\(c\)|©)?\s*(?:\d{4}|[A-Z])|\(c\)\s*\d{4})/i;
const NOT_A_NOTICE = /^(?:copyright|©)\s+(?:notice|licen[cs]e|holders?|owners?|and|statement|law|protection|claim)\b|^\(c\)\s+you\b/i;

/** The copyright lines a crate's own licence files carry, deduplicated, in file order. */
function copyrightLines(dir, files) {
  const lines = [];
  for (const name of files) {
    for (const raw of lf(readFileSync(join(dir, name), "utf8")).split("\n")) {
      // `// Copyright 2015 Brian Smith.` (untrusted) is a notice too: strip a comment leader first.
      const line = raw.trim().replace(/^(?:\/\/+|#+|\/?\*+|;+|--)\s*/, "").replace(/\s+/g, " ");
      if (NOTICE_LINE.test(line) && !NOT_A_NOTICE.test(line) && !PLACEHOLDER.test(line) && !lines.includes(line)) lines.push(line);
    }
  }
  return lines;
}

/**
 * Every registry crate reachable from a workspace's members along non-dev edges, from
 * `cargo metadata`, each with `linked`: whether it is reachable along **normal** edges alone without
 * passing through a proc-macro, i.e. compiled into the binary rather than only run during the build
 * (a build-dependency such as `cc`, a proc-macro and everything below either). `--locked` makes a
 * lockfile that no longer matches its manifests an error here, as it is in CI's cargo jobs, rather
 * than a silent re-resolve.
 */
function shippedCrates(lock) {
  const manifest = join(lock, "..", "Cargo.toml");
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked", "--manifest-path", manifest], {
    encoding: "utf8", maxBuffer: 1 << 30, stdio: ["ignore", "pipe", "inherit"],
  }));
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const procMacro = (id) => byId.get(id).targets.some((t) => t.kind.includes("proc-macro"));
  const reach = (follow) => {
    const seen = new Set();
    const stack = [...meta.workspace_members];
    while (stack.length) {
      const id = stack.pop();
      if (seen.has(id)) continue;
      seen.add(id);
      for (const dep of nodes.get(id)?.deps ?? []) {
        if (follow(dep)) stack.push(dep.pkg);
      }
    }
    return seen;
  };
  const all = reach((dep) => dep.dep_kinds.some((k) => k.kind !== "dev"));
  const linked = reach((dep) => dep.dep_kinds.some((k) => k.kind === null) && !procMacro(dep.pkg));
  return [...all].map((id) => ({ p: byId.get(id), linked: linked.has(id) }))
    .filter(({ p }) => p.source === "registry+https://github.com/rust-lang/crates.io-index");
}

function rustPermissiveSection() {
  const allow = allowedLicences();
  const excepted = new Set(licenceExceptions().map((e) => e.crate));
  const crates = new Map();
  for (const { lock, label } of CARGO_LOCKS) {
    for (const { p, linked } of shippedCrates(lock)) {
      if (excepted.has(p.name)) continue;
      const key = `${p.name} ${p.version}`;
      if (!crates.has(key)) crates.set(key, { p, in: [] });
      crates.get(key).in.push(linked ? `in ${label}` : `build-time only for ${label}`);
    }
  }
  const groups = new Map();
  const notices = [];
  for (const [key, { p, in: binaries }] of [...crates].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (!p.license) throw new Error(`${key} declares no \`license\` expression; decide on it and add it to this script deliberately`);
    const chosen = chooseLicence(p.license, allow);
    if (chosen.cost === Infinity) {
      throw new Error(`${key}: no alternative of \`${p.license}\` is in crates/deny.toml's allow list`);
    }
    const dir = dirname(p.manifest_path);
    const files = licenceFilesOf(dir);
    const copyright = copyrightLines(dir, files);
    // Reproduced whole: an Apache `NOTICE` (§4(d) requires it), and any licence file below the
    // crate root, which covers a part of the crate (vendored tables or C sources) rather than the
    // crate, so the crate-level licence chosen above does not stand in for it.
    for (const name of files.filter((f) => f.includes("/") || /^notice/i.test(f))) {
      notices.push({ key, name, text: lf(readFileSync(join(dir, name), "utf8")).trim() });
    }
    const who = copyright.length > 0
      ? copyright.join("; ")
      : `(${files.length > 0 ? "no copyright line in its licence files" : "no licence file in the crate"}; authors: ${p.authors?.join(", ") || "none listed"})`;
    const group = chosen.terms.slice().sort().join(" AND ");
    if (!groups.has(group)) groups.set(group, []);
    const nested = files.filter((f) => f.includes("/"));
    const also = nested.length > 0 ? ` Also carries ${nested.map((f) => `\`${f}\``).join(", ")}, reproduced below.` : "";
    groups.get(group).push(`- **${p.name} ${p.version}** — \`${p.license}\`; ${binaries.join("; ")} — ${who}${also}`);
  }
  const used = [...new Set([...groups.keys()].flatMap((g) => g.split(" AND ")).flatMap(licenceFiles))].sort();
  for (const id of used) {
    if (!existsSync(join("licenses", `${id}.txt`))) {
      throw new Error(`a Rust crate is listed under ${id}, but licenses/${id}.txt does not exist`);
    }
  }
  return [
    "## Permissively licensed Rust crates",
    "",
    "Every other third-party crate used to build a CADRE binary, from `cargo metadata --locked` for both",
    "Cargo workspaces (`crates/` and `packages/client/src-tauri`), following normal and build",
    "dependencies but not dev-dependencies, across every target platform — so a crate used only on",
    "one platform is listed even though only that platform's binary contains it. `cadre` is the",
    "daemon/CLI binary (also the desktop app's sidecar); `the desktop app` is the Tauri shell. A crate",
    "marked `build-time only` (a build-dependency, a proc-macro, or something only they use) runs",
    "during the build and is not itself linked into that binary; it is listed anyway, since what it",
    "generates may be.",
    "",
    "Each crate is grouped under the licence it is distributed under here: where it offers a choice",
    "(`OR`), the first alternative in `crates/deny.toml`'s `allow` order; where it requires several",
    "(`AND`), all of them. The copyright notices are the lines the crate's own licence files carry; the",
    "licence texts follow the list, once per licence, and apply to every crate grouped under it with",
    "that crate's copyright notice in place of the template's.",
    "",
    ...[...groups].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([group, lines]) => [
      `### Under ${group} (${lines.length} ${lines.length === 1 ? "crate" : "crates"})`,
      "",
      ...lines,
      "",
    ]),
    "### NOTICE files and nested licence files of Rust crates",
    "",
    "Reproduced verbatim: every Apache-style `NOTICE` a crate carries, and every licence file below a",
    "crate's root, which covers part of that crate (vendored tables or sources) rather than the whole.",
    "Whether that part is compiled in depends on the crate's features; this file reproduces it rather",
    "than judging.",
    "",
    ...(notices.length === 0 ? ["None of the crates above carries one.", ""] : notices.flatMap((n) => [
      `#### ${n.key}: \`${n.name}\``,
      "",
      "```",
      n.text,
      "```",
      "",
    ])),
    ...used.flatMap((id) => [
      `### ${id} licence text`,
      "",
      "```",
      lf(readFileSync(join("licenses", `${id}.txt`), "utf8")).trim(),
      "```",
      "",
    ]),
  ].join("\n");
}

/**
 * `LICENSE` files tracked under `plugins/` (vendored tarballs excluded; they are handled above).
 *
 * `--recurse-submodules` because `plugins/` is a submodule: without it `ls-files` stops at the
 * gitlink, and every in-tree licence silently drops out of the notices.
 */
function inTreeLicences() {
  const pluginLicences = execFileSync("git", ["ls-files", "--recurse-submodules", "plugins"], { encoding: "utf8" })
    .split("\n")
    .filter((f) => /\/(LICEN[CS]E|COPYING)(\.md|\.txt)?$/i.test(f) && !f.includes("/vendor/"));
  return [...pluginLicences, "packages/assistant-ui-base/LICENSE", "licenses/reui.txt", "licenses/geologica.txt", "licenses/lobe-icons.txt"]
    .sort()
    .map((path) => ({ path, text: lf(readFileSync(path, "utf8")) }));
}

/** The installer resource that carries this file to people who install the binary. */
const BUNDLED_AS = "../../../THIRD_PARTY_NOTICES";

// An unfetched submodule has no vendored tarballs and no licences to read, and rendering anyway
// would "regenerate" a notices file with every plugin's entry missing. So without plugins/ (#740):
// `--check` is skipped with a notice -- the committed file describes the plugins, and there is
// nothing here to compare it against -- and a write is refused. Where plugins/ is required
// (`CADRE_REQUIRE_PLUGINS=1`, as in every CI workflow that fetches it, or an official build)
// `bundledPluginsMode` throws, so CI still checks the file or fails.
function main() {
  let pluginsMode;
  try {
    pluginsMode = bundledPluginsMode(".");
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  }
  if (pluginsMode === "absent") {
    if (process.argv.includes("--check")) {
      console.log(absentPluginsNotice(`${OUT} is not checked: it lists the bundled plugins' notices`));
      process.exit(0);
    }
    console.error(absentPluginsNotice(`${OUT} cannot be regenerated: it would drop every plugin's entry`));
    process.exit(1);
  }

  const text = render();
  if (!RESOURCES.includes(BUNDLED_AS)) {
    console.error(`packages/client/src-tauri/tauri.conf.json: bundle.resources must include "${BUNDLED_AS}", or ${OUT} never reaches an installed app.`);
    process.exit(1);
  }
  if (process.argv.includes("--check")) {
    let current = "";
    try { current = lf(readFileSync(OUT, "utf8")); } catch { /* missing counts as stale */ }
    if (current !== text) {
      console.error(`${OUT} is stale. Run 'node scripts/third-party-notices.mjs' and commit the result.`);
      process.exit(1);
    }
    console.log(`${OUT}: up to date`);
  } else {
    writeFileSync(OUT, text);
    console.log(`${OUT}: written (${text.split("\n").length} lines)`);
  }
}

export { assets, unreferencedTarballs, vendoredTarball };

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main();
