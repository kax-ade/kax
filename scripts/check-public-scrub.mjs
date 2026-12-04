#!/usr/bin/env node
/**
 * Fails if a tracked file names a network address or a Windows home directory that is not a
 * deliberate, documented fixture. This is the mechanism behind #738's first acceptance item — "the
 * `git grep` returns only deliberate, documented hits" — so that the repository stays in that state
 * after the one-off scrub rather than drifting back out of it.
 *
 * # What it checks
 *
 *  1. **Private IPv4** (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`). Allowed only inside
 *     {@link GENERIC_PRIVATE}, the handful of ranges fixtures and docs use *because* they are
 *     generic, or as a {@link RANGE_BOUNDS} entry. A home router's `192.168.1.x`, the `10.0.0.x`
 *     every WebRTC example uses. Any other private address is
 *     almost certainly somebody's real LAN or overlay, which is exactly what #738 removed.
 *  2. **Public IPv4.** Allowed only in the RFC 5737 documentation ranges (`192.0.2/24`,
 *     `198.51.100/24`, `203.0.113/24`), loopback, the RFC 2544 benchmarking block, multicast and
 *     reserved space, and {@link WELL_KNOWN_PUBLIC}. A real server's address fails.
 *  3. **Home directories** — Windows (`C:\Users\<name>`), git-bash (`/c/Users/<name>`) and POSIX
 *     (`/home/<name>`, `/Users/<name>`). The name must be a placeholder from
 *     {@link PLACEHOLDER_USERS}; a developer's real account name fails. The POSIX forms are here
 *     because #738's own grep looked only for Windows paths, which is how a developer's own `/home/<name>` survived
 *     two passes over the tree.
 *
 * Each exception is a *value* with a reason, not a file: a file allowlist would wave through the
 * next real address someone pastes into an already-listed file.
 *
 * # What it does not check
 *
 *  - **Hostnames.** There is no shape that separates a personal domain from a product one, and the
 *    only way to name the hostname #738 removed would be to commit it here. Review that by hand.
 *  - **IPv6**, and addresses spelled any way other than dotted quads.
 *  - **Binary files** (anything with a NUL byte in its first 8 KiB), including the vendored
 *    tarballs; `scripts/third-party-notices.mjs` inventories those.
 *  - **History.** This reads the tree as it is. Past commits are the secret scan's job (#738).
 *
 * Usage: `node scripts/check-public-scrub.mjs` from the repository root. Exit 1 on any finding.
 * GitHub Actions logs include finding locations and reasons with matched values withheld.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** Private ranges fixtures and docs use because they are generic. `[network, prefixLength, why]`. */
const GENERIC_PRIVATE = [
  ["10.0.0.0", 28, "the conventional example LAN, used by every WebRTC and proxy fixture"],
  ["192.168.1.0", 28, "a consumer router's default LAN"],
  ["192.168.127.0", 24, "a private address containing `127`, to prove loopback is matched by first octet"],
  ["10.127.0.0", 16, "the same loopback-lookalike case in the 10/8 block"],
  ["192.168.16.0", 24, "Docker-assigned compose bridge addresses in the rate-limit proxy measurement"],
  ["10.1.1.1", 32, "a default-gateway address, used as an arbitrary one-more key in a rate-limit eviction test"],
  ["172.17.0.1", 32, "Docker's default `docker0` bridge gateway, the same on every Docker host (deploy/README.md)"],
];

/**
 * Addresses that name the *edge of a block* rather than a host on it: the bounds of the
 * special-purpose ranges coturn's deny list spells as `first-last` (`denied-peer-ip=`, #789).
 * Listed value by value, not as whole blocks, so that a real host inside one of these ranges still
 * fails; and scoped to that one file like {@link RECORDED}, because an overlay network such as
 * 100.64/10 has no broadcast address, so outside a range spelling `100.127.255.255` can be a host.
 * `[path, address, why]`; each also passes in this file, which has to name it to list it.
 */
const SELF = "scripts/check-public-scrub.mjs";
const RANGE_BOUNDS = [
  ["deploy/coturn/turnserver.conf", "10.255.255.255", "the last address of 10/8 (RFC 1918)"],
  ["deploy/coturn/turnserver.conf", "100.127.255.255", "the last address of 100.64/10 (RFC 6598 shared address space)"],
  ["deploy/coturn/turnserver.conf", "172.31.255.255", "the last address of 172.16/12 (RFC 1918)"],
  ["deploy/coturn/turnserver.conf", "192.168.255.255", "the last address of 192.168/16 (RFC 1918)"],
  ["deploy/coturn/turnserver.conf", "192.0.0.0", "the first address of 192.0.0/24 (RFC 6890 IETF protocol assignments)"],
  ["deploy/coturn/turnserver.conf", "192.0.0.255", "the last address of 192.0.0/24 (RFC 6890 IETF protocol assignments)"],
];

/**
 * Dotted quads that are not addresses at all, scoped to the one file that spells each, like
 * {@link RANGE_BOUNDS}: the same text in any other file (a deploy env, a doc) is still checked as
 * an address. `[path, text, why]`; each also passes in this file, which has to name it to list it.
 */
const NOT_ADDRESSES = [
  ["services/api/internal/registry/store_test.go", "1.0.0.0", "a four-component version string the registry's semver check must refuse"],
  ["crates/cadred/src/plugins/packages.rs", "1.0.0.0", "`^1.0.0.0`, a four-component agentProvider range the daemon's grammar must refuse"],
  ["packages/protocol/src/plugins.test.ts", "1.0.0.0", "`^1.0.0.0`, the same refused range, held in parity with the daemon's list"],
  ["packages/client/e2e/sandbox-uninstall.spec.ts", "130.0.0.0", "the Chrome version in a synthetic user agent"],
];

/** Public addresses fixtures use as stand-ins. `address -> why`. */
const WELL_KNOWN_PUBLIC = new Map([
  ["1.2.3.4", "placeholder client address"],
  ["5.6.7.8", "placeholder client address"],
  ["8.8.8.8", "a well-known public resolver, as 'some public address'"],
  ["93.184.216.34", "example.com's historical address"],
  ["2.1.234.1", "a malformed version string in a CLI-version parser test, not an address"],
]);

/** Placeholder account names for home directories, in every separator style and case. */
const PLACEHOLDER_USERS = new Set([
  "you", "<you>", "<name>", "me", "dev", "admin", "ann", "ada", "u", "a", "x", "...", "…",
  "runneradmin", "runner", "runner~1", "public", "default",
  "repo", "test", "someone", "player",
]);

/**
 * Path-scoped exceptions, for bytes that must not be edited. `[path prefix, value, why]`.
 */
const RECORDED = [
  [
    "packages/client/e2e/feedback.spec.ts",
    "private-person",
    "synthetic account name used to verify feedback path redaction",
  ],
  // `alice` is the conventional first party of a redaction fixture, and #855's diagnostics tests
  // use it in every separator style they check. Scoped to those two files rather than added to
  // {@link PLACEHOLDER_USERS}: unlike `you` or `ann`, `alice` is an ordinary account name, so as a
  // global placeholder it would wave through a real account of that name anywhere else -- which is the
  // gap the POSIX check exists to close.
  [
    "packages/client/src/diagnostics/bundle.test.ts",
    "alice",
    "the conventional first party of a redaction fixture, in the diagnostics redaction tests (#855)",
  ],
  [
    "packages/client/src/diagnostics/bundle.test.ts",
    "Alice",
    "the same fixture, in the cases that pin case-insensitivity (#855)",
  ],
  [
    "packages/client/src/components/ErrorBoundary.test.tsx",
    "alice",
    "the same fixture, in the error boundary's diagnostics test (#855)",
  ],
  // macOS's `Shared` folder under `/Users` is the counterpart of Windows' `Public`, owned by no account, and where the
  // Epic Games Launcher installs Unreal Engine. Scoped to the one file that probes it rather than
  // added to {@link PLACEHOLDER_USERS}, where it would also excuse a real account named `Shared`.
  [
    "plugins/unreal-shared/engine.mjs",
    "Shared",
    "`Shared/Epic Games/UE_5.x` under `/Users`, the Epic Games Launcher's install root on macOS (#1355)",
  ],
  // There was an `ADMIN` entry for `crates/cadre-claude-sdk/tests/fixtures/recorded/` here. #1182
  // deleted that crate and its recordings, and a prefix that matches no tracked file exempts
  // nothing while reading as if it still guarded something, so it was removed rather than kept.
];

const IPV4 = /(?<![\d.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d.]*\d)/g;
/**
 * Windows (`C:\Users\ann`), git-bash (`/c/Users/ann`) and POSIX (`/home/ann`, `/Users/ann`) home
 * directories. The git-bash form is here because it is what the shell scripts in `docs/` use, and
 * the POSIX form because #738's own grep looked only for Windows paths — which is how a developer's
 * own POSIX home directory survived two passes over the tree.
 */
const NAME = /([^\\/\s"'`)<>]*(?:<[^>]+>)?)/.source;
/** Windows paths are case-insensitive (`c:\users\ann` is the same directory), so this one is too. */
const WIN_HOME = new RegExp(/\b[A-Za-z]:(?:\\\\|\\|\/)+Users(?:\\\\|\\|\/)+/.source + NAME, "gi");
/**
 * git-bash (`/c/Users/ann`) and POSIX (`/home/ann`, `/Users/ann`), case-sensitive like the paths
 * themselves — which also keeps an HTTP route such as `/users/{id}` out of it.
 */
const POSIX_HOME = new RegExp(/(?<![\w.])\/(?:[a-z]\/Users|home|Users)\//.source + NAME, "g");

function toInt(octets) {
  return octets.reduce((acc, o) => acc * 256 + o, 0);
}

function inRange(addr, [network, prefix]) {
  const net = toInt(network.split(".").map(Number));
  const size = 2 ** (32 - prefix);
  return addr >= net && addr < net + size;
}

const PRIVATE = [["10.0.0.0", 8], ["172.16.0.0", 12], ["192.168.0.0", 16], ["100.64.0.0", 10]];
const EXEMPT_PUBLIC = [
  ["0.0.0.0", 8], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["192.0.2.0", 24], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["198.18.0.0", 15], ["224.0.0.0", 3],
];

/** Returns a reason string if the dotted quad is a finding, otherwise null. Exported for tests. */
export function classifyAddress(text, path = "") {
  const octets = text.split(".").map(Number);
  if (octets.some((o) => o > 255)) return null; // not an address (`127.0.0.999` in a parser test)
  const addr = toInt(octets);
  // A block's own base address names the block (`172.16.0.0/12`), not a host on it; so does a
  // bound of a deny-list range in the one file that spells them.
  if (PRIVATE.some(([network]) => network === text)) return null;
  if (RANGE_BOUNDS.some(([file, value]) => (file === path || path === SELF) && value === text)) return null;
  if (NOT_ADDRESSES.some(([file, value]) => (file === path || path === SELF) && value === text)) return null;
  if (PRIVATE.some((r) => inRange(addr, r))) {
    return GENERIC_PRIVATE.some((r) => inRange(addr, r)) ? null : "private address outside the generic fixture ranges";
  }
  if (EXEMPT_PUBLIC.some((r) => inRange(addr, r)) || WELL_KNOWN_PUBLIC.has(text)) return null;
  return "public address outside the documentation ranges";
}

/** Returns a reason string if the account name is a finding, otherwise null. Exported for tests. */
export function classifyUser(name, path) {
  if (typeof name !== "string") return "home directory this check could not parse";
  if (PLACEHOLDER_USERS.has(name.toLowerCase())) return null;
  if (RECORDED.some(([prefix, value]) => path.startsWith(prefix) && value === name)) return null;
  return "home directory that is not a placeholder";
}

export function scan(path, content) {
  const findings = [];
  content.split("\n").forEach((line, i) => {
    for (const m of line.matchAll(IPV4)) {
      const reason = classifyAddress(m[0], path);
      if (reason) findings.push({ path, line: i + 1, value: m[0], reason });
    }
    for (const m of [...line.matchAll(WIN_HOME), ...line.matchAll(POSIX_HOME)]) {
      const raw = m[1];
      // Trailing sentence punctuation is not part of a name (`/home/u.`), but `...` is a placeholder.
      const reason = classifyUser(raw, path) && classifyUser(raw?.replace(/[.:]+$/, ""), path);
      if (reason) findings.push({ path, line: i + 1, value: m[0], reason });
    }
  });
  return findings;
}

function main() {
  // `--recurse-submodules`: plugins/ is a submodule, and plain ls-files would stop at its gitlink.
  const files = execFileSync("git", ["ls-files", "-z", "--recurse-submodules"], { encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\0")
    .filter(Boolean);
  const findings = [];
  for (const path of files) {
    let buf;
    try { buf = readFileSync(path); } catch { continue; } // deleted in the working tree
    if (buf.subarray(0, 8192).includes(0)) continue;
    findings.push(...scan(path, buf.toString("utf8")));
  }
  if (findings.length === 0) {
    console.log(`check-public-scrub: ${files.length} tracked files, no undocumented addresses or home directories`);
    return;
  }
  for (const { path, line, value, reason } of findings) {
    if (process.env.GITHUB_ACTIONS === "true") {
      console.error(`${JSON.stringify(path)}:${line}: ${reason}`);
    } else {
      console.error(`${path}:${line}: ${value} -- ${reason}`);
    }
  }
  console.error(
    `\ncheck-public-scrub: ${findings.length} finding(s). Replace real values with documentation ranges`
      + " (192.0.2.0/24, example.com, C:\\Users\\<you>), or add a *value* exception with its reason"
      + " to scripts/check-public-scrub.mjs if it is a deliberate fixture.",
  );
  process.exit(1);
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
  main();
}
