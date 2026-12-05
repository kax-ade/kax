// @vitest-environment node
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { RECOMMENDED_CLI_VERSIONS, recommendsCliUpdate } from "./providerRecommendations.js";

it("keeps the Claude recommendation aligned with the pinned SDK's CLI", () => {
  const hostManifestUrl = new URL("../../../../claude-host/package.json", import.meta.url);
  const manifest = JSON.parse(readFileSync(hostManifestUrl, "utf8"));
  const require = createRequire(hostManifestUrl);
  const sdk = JSON.parse(readFileSync(join(dirname(require.resolve("@anthropic-ai/claude-agent-sdk")), "package.json"), "utf8"));
  expect(sdk.version).toBe(manifest.dependencies["@anthropic-ai/claude-agent-sdk"]);
  expect(RECOMMENDED_CLI_VERSIONS.claude).toBe(sdk.claudeCodeVersion);
});

const CODEX_CONTRACT_URL = new URL("../../../../../plugins/codex/native/src/codex_app_server/contract.rs", import.meta.url);

it.skipIf(!existsSync(CODEX_CONTRACT_URL) && process.env.CADRE_REQUIRE_PLUGINS !== "1")(
  "keeps the Codex recommendation aligned with the recorded app-server contract",
  () => {
    const source = readFileSync(CODEX_CONTRACT_URL, "utf8");
    expect(source).toContain(`pub const RECORDED_AGAINST: &str = "codex-cli ${RECOMMENDED_CLI_VERSIONS.codex}"`);
  },
);

it("recommends updates only for a known version below the floor", () => {
  expect(recommendsCliUpdate("claude", "2.1.287")).toBe(true);
  expect(recommendsCliUpdate("claude", "2.1.304")).toBe(true);
  expect(recommendsCliUpdate("claude", "2.1.331")).toBe(true);
  expect(recommendsCliUpdate("claude", "2.1.332")).toBe(false);
  expect(recommendsCliUpdate("codex", "v0.147.0")).toBe(true);
  expect(recommendsCliUpdate("codex", "0.173.0-beta.1")).toBe(true);
  expect(recommendsCliUpdate("codex", "0.173.0+build")).toBe(false);
  expect(recommendsCliUpdate("gemini", "0.55.0")).toBe(true);
  expect(recommendsCliUpdate("gemini", undefined)).toBe(false);
  expect(recommendsCliUpdate("claude", "unknown")).toBe(false);
});
