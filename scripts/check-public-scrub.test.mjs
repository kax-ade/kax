// Tests for scripts/check-public-scrub.mjs. Run with `node --test scripts/`.
//
// Addresses and home directories are assembled from parts, so that this file does not itself
// contain what the check is looking for.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { classifyAddress, classifyUser, scan } from "./check-public-scrub.mjs";

const ip = (...octets) => octets.join(".");
const SELF = "scripts/check-public-scrub.mjs";
const TURN = "deploy/coturn/turnserver.conf";
const BOUNDS = [
  ip(10, 255, 255, 255), ip(100, 127, 255, 255), ip(172, 31, 255, 255),
  ip(192, 168, 255, 255), ip(192, 0, 0, 0), ip(192, 0, 0, 255),
];

test("the real tree passes", () => {
  // `pnpm test:scripts` runs from the root, but this file is also runnable from `scripts/`.
  const root = new URL("../", import.meta.url).pathname;
  execFileSync(process.execPath, ["scripts/check-public-scrub.mjs"], { cwd: root, stdio: "pipe" });
});

test("GitHub Actions reports finding locations without logging matched values", () => {
  const fixture = mkdtempSync(join(tmpdir(), "cadre-scrub-log-"));
  const script = fileURLToPath(new URL("./check-public-scrub.mjs", import.meta.url));
  const address = ip(10, 20, 30, 40);
  try {
    execFileSync("git", ["init", "-q"], { cwd: fixture });
    writeFileSync(join(fixture, "address.txt"), `endpoint=${address}\n`);
    execFileSync("git", ["add", "--", "address.txt"], { cwd: fixture });
    for (const githubActions of ["true", "false"]) {
      const result = spawnSync(process.execPath, [script], {
        cwd: fixture,
        encoding: "utf8",
        env: { ...process.env, GITHUB_ACTIONS: githubActions },
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 1);
      const output = result.stdout + result.stderr;
      assert.match(output, /address\.txt"?:1:/);
      assert.equal(output.includes(address), githubActions === "false");
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

test("coturn's deny-list bounds pass in the file that spells them (#789)", () => {
  for (const bound of BOUNDS) assert.equal(classifyAddress(bound, TURN), null, bound);
  const conf = `denied-peer-ip=172.16.0.0-${ip(172, 31, 255, 255)}\ndenied-peer-ip=${ip(192, 0, 0, 0)}-${ip(192, 0, 0, 255)}\n`;
  assert.deepEqual(scan(TURN, conf), []);
});

test("a bound is still a finding anywhere else, since 100.64/10 has no broadcast address", () => {
  for (const bound of BOUNDS) assert.notEqual(classifyAddress(bound, "docs/overlay.md"), null, bound);
});

test("a host inside a bounded block is still a finding, even in the coturn file", () => {
  for (const host of [
    ip(10, 255, 255, 254), ip(172, 31, 0, 5), ip(100, 127, 255, 254), ip(192, 0, 0, 10), ip(192, 0, 0, 170),
  ]) {
    assert.notEqual(classifyAddress(host, TURN), null, host);
  }
});

test("Docker's default bridge gateway passes, its neighbours do not", () => {
  assert.equal(classifyAddress(ip(172, 17, 0, 1), "deploy/README.md"), null);
  assert.notEqual(classifyAddress(ip(172, 17, 0, 2), "deploy/README.md"), null);
});

test("a bound passes in the checker's own list and nowhere else", () => {
  // The file that lists these has to name them; every other address in it is still a finding.
  assert.equal(classifyAddress(ip(100, 127, 255, 255), SELF), null);
  assert.notEqual(classifyAddress(ip(10, 20, 30, 40), SELF), null);
});

test("a real-looking POSIX home directory is a finding, a placeholder is not (#818)", () => {
  const home = (name) => `"/${"home"}/${name}/key.txt"`;
  assert.notEqual(classifyUser("dee", "x.rs"), null);
  assert.equal(classifyUser("you", "x.rs"), null);
  assert.equal(scan("x.rs", home("dee")).length, 1);
  assert.deepEqual(scan("x.rs", home("you")), []);
});

test("`alice` is a placeholder only in the #855 diagnostics fixtures", () => {
  const redaction = "packages/client/src/diagnostics/bundle.test.ts";
  for (const name of ["alice", "Alice"]) {
    assert.equal(classifyUser(name, redaction), null, name);
    assert.notEqual(classifyUser(name, "packages/client/src/other.test.ts"), null, name);
  }
});

test("synthetic home paths and browser versions are accepted in their fixture scopes", () => {
  assert.notEqual(classifyUser(null, "x.rs"), null);
  assert.equal(classifyUser("Ada", "x.rs"), null);
  assert.equal(classifyUser("private-person", "packages/client/e2e/feedback.spec.ts"), null);
  assert.notEqual(classifyUser("private-person", "docs/notes.md"), null);
  const chromeVersion = ip(130, 0, 0, 0);
  assert.equal(classifyAddress(chromeVersion, "packages/client/e2e/sandbox-uninstall.spec.ts"), null);
  assert.notEqual(classifyAddress(chromeVersion, "docs/notes.md"), null);
});

test("script entry points run through an aliased directory", () => {
  const fixture = mkdtempSync(join(tmpdir(), "cadre-check-alias-"));
  const scripts = dirname(fileURLToPath(import.meta.url));
  const alias = join(fixture, "scripts");
  try {
    symlinkSync(scripts, alias, process.platform === "win32" ? "junction" : "dir");
    const cases = [
      ["check-official-relay-url.mjs", [], 0, /official relay URL is set once/],
      ["check-plugins-submodule.mjs", [], 1, /CADRE_REQUIRE_PLUGINS/],
      ["mirror-liveness.mjs", ["summarize"], 0, /\[\]/],
      ["check-public-scrub.mjs", [], 0, /no undocumented addresses/],
    ];
    for (const [script, args, status, output] of cases) {
      const result = spawnSync(process.execPath, [join(alias, script), ...args], {
        cwd: dirname(scripts),
        env: { ...process.env, CADRE_REQUIRE_PLUGINS: "invalid" },
        encoding: "utf8",
      });
      assert.equal(result.error, undefined, script);
      assert.equal(result.status, status, result.stderr);
      assert.match(result.stdout + result.stderr, output, script);
    }
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});
