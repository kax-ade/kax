// The Claude host bundle's contract: one file that runs with nothing beside it, and an opt-in
// switch that only the exact value `1` turns on.
//
// The bundle case builds for real (about a second) into a temporary directory, never into
// `src-tauri/claude-host/`, so running it does not opt this checkout into shipping anything.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_HOST_RESOURCES, bundleClaudeHost, claudeHostOptedIn } from "./bundle-claude-host.mjs";

test("only CADRE_BUNDLE_CLAUDE_HOST=1 opts in", () => {
  assert.equal(claudeHostOptedIn({ CADRE_BUNDLE_CLAUDE_HOST: "1" }), true);
  for (const value of [undefined, "", "0", "true", "yes", " 1"]) {
    assert.equal(claudeHostOptedIn({ CADRE_BUNDLE_CLAUDE_HOST: value }), false, `value ${JSON.stringify(value)}`);
  }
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
