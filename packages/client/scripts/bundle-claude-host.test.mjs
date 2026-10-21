// The Claude host bundle's contract: one file that runs with nothing beside it, shipped in every
// installer unless a local build opts out with exactly `0` (#1366).
//
// The bundle case builds for real (about a second) into a temporary directory, never into
// `src-tauri/claude-host/`, so running it does not write into the checkout's resource directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_HOST_RESOURCES,
  bundleClaudeHost,
  claudeHostBundled,
  claudeHostResourcesOverlay,
} from "./bundle-claude-host.mjs";

const TAURI_CONF = resolve(dirname(fileURLToPath(import.meta.url)), "..", "src-tauri", "tauri.conf.json");

test("the host ships unless CADRE_BUNDLE_CLAUDE_HOST is exactly 0", () => {
  // The release workflow lives in another repository and sets nothing: an unset variable is the
  // official build, and it must ship the host. That it did not is #1366.
  for (const value of [undefined, "", "1", "true", "yes", " 0"]) {
    assert.equal(claudeHostBundled({ CADRE_BUNDLE_CLAUDE_HOST: value }), true, `value ${JSON.stringify(value)}`);
  }
  assert.equal(claudeHostBundled({}), true);
  assert.equal(claudeHostBundled({ CADRE_BUNDLE_CLAUDE_HOST: "0" }), false);
});

test("tauri.conf.json declares the host's resource, so build.rs demands it on a release build", () => {
  const conf = JSON.parse(readFileSync(TAURI_CONF, "utf8"));
  for (const [source, target] of Object.entries(CLAUDE_HOST_RESOURCES)) {
    assert.equal(conf.bundle.resources[source], target, `bundle.resources must map ${source}`);
  }
});

test("a default build adds no overlay; an opt-out removes the declaration", () => {
  assert.equal(claudeHostResourcesOverlay({}), undefined);
  assert.equal(claudeHostResourcesOverlay({ CADRE_UPDATE_FEED_URL: "https://feed" }), undefined);
  assert.deepEqual(claudeHostResourcesOverlay({ CADRE_BUNDLE_CLAUDE_HOST: "0" }), { "claude-host/": null });
});

test("an official build may not opt out of the host", () => {
  assert.throws(
    () => claudeHostResourcesOverlay({ CADRE_BUNDLE_CLAUDE_HOST: "0", CADRE_UPDATE_FEED_URL: "https://feed" }),
    /official build/,
  );
});

test("the resource is its own directory, not a plugin-bundles entry", () => {
  assert.deepEqual(CLAUDE_HOST_RESOURCES, { "claude-host/": "claude-host/" });
});

test("the bundle inlines the SDK and runs alone", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "cadre-claude-host-test-"));
  try {
    const outfile = join(scratch, "host.mjs");
    // `bundleClaudeHost` itself runs the copy in an empty directory and throws unless it answers
    // `ready`; reaching the assertions below means that check passed.
    const size = await bundleClaudeHost(outfile);
    const source = readFileSync(outfile, "utf8");
    assert.ok(size > 500_000, `a ${size}-byte bundle cannot contain the Agent SDK`);
    assert.doesNotMatch(source, /from\s*"@anthropic-ai\/claude-agent-sdk"/, "the SDK was left as a bare import");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
