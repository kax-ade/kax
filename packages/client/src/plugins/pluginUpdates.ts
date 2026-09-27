/**
 * Which installed packages the registry has a newer, runnable version of.
 *
 * Pure, and deliberately the first thing in this feature to exist: every mistake available here is a
 * quiet one. An update offered for a package the catalog does not own overwrites a build somebody
 * chose; an update offered for a version this daemon cannot run is a button whose only outcome is a
 * refusal; and `"1.0.9" > "1.0.10"` under string ordering is wrong in the direction that *withholds*
 * a fix. None of those show up on screen as errors, so they are settled here where they can be
 * enumerated rather than in a component where they can only be looked at.
 *
 * # Three rules, and why each is a rule
 *
 * 1. **Only a `registry` package is ever an update.** A `bundled` one is replaced by shipping a new
 *    app; a `url` or `path` one was put there by hand and is the person's own to keep in step. The
 *    catalog does not own either, so an id it happens to share with one is a coincidence — and
 *    acting on it would take away a build somebody deliberately sideloaded. An entry with no
 *    `installed` at all is a daemon that predates packages: provenance unknown is not `registry`.
 * 2. **`engines.cadre` must admit the daemon**, by the daemon's own rule
 *    (`crates/cadred/src/plugins/packages.rs::engine_admits`) rather than a second one invented
 *    here. Without it the Store offers an update the daemon then refuses, which reads as the update
 *    being broken rather than as it never having applied.
 * 3. **A prerelease is only an update to a prerelease.** Semver's own asymmetry: somebody running
 *    `1.1.0-beta.1` asked for the beta channel and wants `beta.2`; somebody running `1.0.0` did not,
 *    and must not be walked onto a beta by a badge that says "update available".
 *
 * # What it reads, and what it cannot
 *
 * A {@link PluginCatalogEntryMsg} carries only its `latest` release — that is what a catalog *page*
 * is — so "the newest version this daemon can run" is `latest` or nothing. A plugin whose latest
 * release excludes this daemon while an older one would admit it therefore reports no update, and
 * that is the honest answer from one request: finding the older one means a version document per
 * row, which is a request per plugin on every Store open to surface a case that is rare and is
 * already visible (the row shows the version and says it needs a newer CADRE).
 */

import type { MachinePluginStateMsg, PluginCatalogEntryMsg } from "@cadre/protocol";

/** One installed package with a newer version in the catalog. */
export interface PluginUpdate {
  pluginId: string;
  /** The version installed on the machine now. */
  from: string;
  /** The catalog's latest, which is the version a click would install. */
  to: string;
  /** The row it came from, so a caller can name the publisher without a second lookup. */
  entry: PluginCatalogEntryMsg;
}

interface Semver {
  major: number;
  minor: number;
  patch: number;
  /** The dot-separated identifiers after `-`, empty for a release. */
  pre: string[];
}

/**
 * Parse `MAJOR.MINOR.PATCH[-pre]`, or `undefined`.
 *
 * Build metadata (`+…`) is dropped rather than refused: semver says it takes no part in precedence,
 * and `PluginVersion` does not admit it anyway, so this only matters for a `daemonVersion` that
 * carried one.
 */
function parseSemver(raw: string): Semver | undefined {
  const [withoutBuild = ""] = raw.trim().split("+", 1);
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(withoutBuild);
  if (match === null) return undefined;
  const pre = match[4] === undefined || match[4] === "" ? [] : match[4].split(".");
  // An empty identifier (`1.0.0-a..b`) is not a semver prerelease; refusing here keeps the compare
  // total rather than letting an ill-formed value order arbitrarily.
  if (pre.some((identifier) => identifier === "")) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre };
}

const NUMERIC = /^(?:0|[1-9]\d*)$/;

/** Semver §11's prerelease precedence: numeric before alphanumeric, fewer identifiers first. */
function comparePre(left: string[], right: string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  // A release outranks any prerelease of the same triple.
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const numericA = NUMERIC.test(a);
    const numericB = NUMERIC.test(b);
    if (numericA && numericB) {
      if (a !== b) return Number(a) < Number(b) ? -1 : 1;
      continue;
    }
    if (numericA !== numericB) return numericA ? -1 : 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/**
 * Semver precedence: negative when `left` is older, positive when newer, `0` when equal.
 *
 * Anything unparseable sorts *below* anything parseable, and two unparseable values compare equal —
 * so a version this build cannot read can never be reported as newer than one it can. That is the
 * fail-closed direction: withholding an update is recoverable, offering a wrong one is not.
 */
export function compareVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (a === undefined || b === undefined) {
    if (a === b) return 0;
    return a === undefined ? -1 : 1;
  }
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePre(a.pre, b.pre);
}

/**
 * One comparator of a range: an operator and a possibly-partial version.
 *
 * `*` is an **operator of its own** and not a spelling of `^`, which is the distinction an
 * independent review caught this file getting wrong. `semver::Op` has a `Wildcard` variant, and
 * `1.2.*` under it is the `1.2.x` line — where `^1.2` is everything under `2.0.0`. Folding the two
 * together made `1.2.*` admit a `1.9.0` daemon that the daemon's own `VersionReq` rejects, which is
 * the direction that offers a *Get* the daemon then refuses.
 */
interface Comparator {
  op: "=" | ">" | ">=" | "<" | "<=" | "^" | "~" | "*";
  major: number;
  /** Absent for a partial version (`^1`), or for a wildcard in that position (`1.*`). */
  minor?: number;
  patch?: number;
  pre: string[];
}

const COMPARATOR = /^(=|>=|<=|>|<|\^|~)?\s*(\d+|[xX*])(?:\.(\d+|[xX*])(?:\.(\d+|[xX*]))?)?(?:-([0-9A-Za-z.-]+))?$/;

/** Whether a written position is a wildcard rather than a number. */
function isWildcard(raw: string | undefined): boolean {
  return raw === "*" || raw === "x" || raw === "X";
}

/** A number, or `undefined` for a wildcard (`*`, `x`, `X`) or an absent position. */
function part(raw: string | undefined): number | undefined {
  return raw === undefined || isWildcard(raw) ? undefined : Number(raw);
}

/**
 * Parse the range grammar the **daemon** applies — `semver::VersionReq`, comma-separated
 * comparators, all of which must hold — or `undefined` for one this build cannot read.
 *
 * Deliberately not the node `semver` grammar, which is a superset (`||`, hyphen ranges, spaces as
 * AND). Accepting more than the daemon does would mean offering a *Get* for a package whose manifest
 * the daemon refuses to load, which is the failure this whole function exists to prevent; accepting
 * less costs at most a hidden update on a range nobody in this repo writes.
 */
function parseRange(raw: string): Comparator[] | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (trimmed === "*") return [];
  const out: Comparator[] = [];
  for (const piece of trimmed.split(",")) {
    const match = COMPARATOR.exec(piece.trim());
    if (match === null) return undefined;
    const major = part(match[2]);
    // A bare `*` is the whole-range wildcard handled above; `*.1.0` is not a range at all.
    if (major === undefined) return undefined;
    const pre = match[5] === undefined || match[5] === "" ? [] : match[5].split(".");
    if (pre.some((identifier) => identifier === "")) return undefined;
    const minor = part(match[3]);
    const patch = minor === undefined ? undefined : part(match[4]);
    /*
      A wildcard *position* makes this a wildcard comparator, and only when no operator was written:
      the Rust crate refuses `>=1.2.*` outright ("wildcard not allowed with operator"), so admitting
      it here would accept a range whose package the daemon cannot load. Refused rather than
      reinterpreted, for `parseRange`'s stated reason.
    */
    const wildcarded = isWildcard(match[3]) || isWildcard(match[4]);
    const written = match[1] as Comparator["op"] | undefined;
    if (wildcarded && written !== undefined) return undefined;
    out.push({ op: wildcarded ? "*" : written ?? "^", major, minor, patch, pre });
  }
  return out;
}

/** The comparator's version with absent positions filled with zero — its lower bound. */
function floorOf(comparator: Comparator): Semver {
  return {
    major: comparator.major,
    minor: comparator.minor ?? 0,
    patch: comparator.patch ?? 0,
    pre: comparator.pre,
  };
}

function compareSemver(a: Semver, b: Semver): number {
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  return comparePre(a.pre, b.pre);
}

/** The exclusive upper bound a caret, tilde, `=` or partial comparator implies, when it implies one. */
function ceilingOf(comparator: Comparator): Semver | undefined {
  const { op, major, minor, patch } = comparator;
  const bump = (m: number, n: number, p: number): Semver => ({ major: m, minor: n, patch: p, pre: ["0"] });
  if (op === "^") {
    if (major !== 0) return bump(major + 1, 0, 0);
    if (minor === undefined) return bump(1, 0, 0);
    if (minor !== 0) return bump(0, minor + 1, 0);
    if (patch === undefined) return bump(0, 1, 0);
    return bump(0, 0, patch + 1);
  }
  if (op === "~") {
    if (minor === undefined) return bump(major + 1, 0, 0);
    return bump(major, minor + 1, 0);
  }
  if (op === "=" || op === "*") {
    // `=1` and `1.*` are the same interval, and so are `=1.2` and `1.2.*`: the written positions
    // pin a line, and the first absent one is what the line is free in. `=1.2.3` pins everything
    // and so has no ceiling; `1.2.3.*` cannot be written.
    if (minor === undefined) return bump(major + 1, 0, 0);
    if (patch === undefined) return bump(major, minor + 1, 0);
    return undefined;
  }
  return undefined;
}

function matches(comparator: Comparator, version: Semver): boolean {
  const floor = floorOf(comparator);
  const order = compareSemver(version, floor);
  const ceiling = ceilingOf(comparator);
  switch (comparator.op) {
    case "=":
    case "*":
      // A partial `=1.2`, and `1.2.*`, are the whole `1.2.x` line -- which is why they have a
      // ceiling, and why a fully written `=1.2.3` (no ceiling) is an equality instead.
      return ceiling === undefined ? order === 0 : order >= 0 && compareSemver(version, ceiling) < 0;
    case ">":
      // `>1.2` is `>=1.3.0`, as both the Rust crate and node's `semver` read it: the comparator
      // names a line, and "after that line" is where it starts.
      if (comparator.minor === undefined) return version.major > comparator.major;
      if (comparator.patch === undefined) {
        return version.major > comparator.major
          || (version.major === comparator.major && version.minor > comparator.minor);
      }
      return order > 0;
    case ">=":
      return order >= 0;
    case "<":
      return order < 0;
    case "<=":
      return order <= 0;
    default:
      return order >= 0 && (ceiling === undefined || compareSemver(version, ceiling) < 0);
  }
}

/**
 * Does `engines.cadre` admit this daemon?
 *
 * The **release** version is matched, `pre` cleared, which is the daemon's own rule and not a
 * relaxation invented here (`packages.rs::engine_admits`): a range is a compatibility floor, and
 * under semver's rule a prerelease satisfies a range only when the range names the same prerelease
 * — so a tagged `0.3.0-beta.1` build would satisfy nothing at all, `*` included, and every plugin
 * would vanish from it the moment the tag went on.
 *
 * The two unreadable cases go opposite ways, deliberately.
 *
 * A **range** this build cannot parse admits nothing, which matches what the daemon does with it —
 * it refuses to load the package and says so — so failing closed withholds an offer that would have
 * failed anyway.
 *
 * A **daemon version** that is absent or unreadable admits everything, because it is not a statement
 * about any package. Three things arrive that way: `undefined`, which is the honest answer for a
 * machine across a relay (nothing on the wire carries a daemon's version, so the client cannot
 * know); `"dev"`, from a bundle that bypassed Vite; and anything a hand-edited value could be.
 * Failing closed on any of them would empty the catalog of *Get* buttons and blame the packages for
 * it — hiding a release the daemon could have run, which is the worse of the two errors. The daemon
 * applies the real rule at install, so the cost of guessing wrong in this direction is its refusal
 * with its own reason attached. Raised by an independent review.
 */
export function enginesAdmit(range: string, daemonVersion: string | undefined): boolean {
  const parsedRange = parseRange(range);
  if (parsedRange === undefined) return false;
  const daemon = daemonVersion === undefined ? undefined : parseSemver(daemonVersion);
  if (daemon === undefined) return true;
  const release: Semver = { major: daemon.major, minor: daemon.minor, patch: daemon.patch, pre: [] };
  return parsedRange.every((comparator) => matches(comparator, release));
}

/**
 * Which installed packages have a newer, runnable version in `catalog`.
 *
 * In **catalog order** rather than roster order, so a list and its badge count agree with what a
 * reader would see scanning the catalog; nothing here depends on the order, but an unspecified one
 * would make the tests depend on a Map iteration nobody chose.
 */
export function updatesFor(
  installed: readonly MachinePluginStateMsg[],
  catalog: readonly PluginCatalogEntryMsg[],
  /** `undefined` where the client cannot know it — see {@link enginesAdmit}. */
  daemonVersion: string | undefined,
): PluginUpdate[] {
  const byId = new Map<string, MachinePluginStateMsg>();
  for (const plugin of installed) {
    // Rule 1, at the point of indexing: a package the catalog does not own is not a candidate, so
    // nothing downstream has to remember to ask again.
    if (plugin.installed?.source !== "registry") continue;
    byId.set(plugin.manifest.id, plugin);
  }

  const updates: PluginUpdate[] = [];
  for (const entry of catalog) {
    const plugin = byId.get(entry.id);
    if (plugin === undefined) continue;
    // The **package's** version, which is what the registry pinned; the manifest's agrees with it
    // for anything the daemon installed.
    const from = plugin.installed?.version ?? plugin.manifest.version;
    const to = entry.latest.version;
    if (compareVersions(to, from) <= 0) continue;
    if (isPrerelease(to) && !isPrerelease(from)) continue;
    if (!enginesAdmit(entry.latest.engines.cadre, daemonVersion)) continue;
    updates.push({ pluginId: entry.id, from, to, entry });
  }
  return updates;
}

function isPrerelease(version: string): boolean {
  return (parseSemver(version)?.pre.length ?? 0) > 0;
}
