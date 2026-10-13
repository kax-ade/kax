import type { Vendor } from "@cadre/protocol";
import { compareVersions } from "../../plugins/pluginUpdates.js";

// Claude: claudeCodeVersion in the pinned SDK 0.3.287's package.json.
// Codex: cadre-adapter/src/codex_app_server/contract.rs RECORDED_AGAINST.
// Gemini: cadre-acp/src/interop.rs's live ACP v1 reference.
export const RECOMMENDED_CLI_VERSIONS: Record<Vendor, string> = {
  claude: "2.1.287",
  codex: "0.160.0",
  gemini: "0.55.1",
};

export const PROVIDER_INSTALL_URLS: Record<Vendor, string> = {
  claude: "https://docs.claude.com/en/docs/claude-code/setup",
  codex: "https://github.com/openai/codex",
  gemini: "https://github.com/google-gemini/gemini-cli",
};

export function recommendsCliUpdate(vendor: Vendor, version: string | undefined): boolean {
  const normalized = version?.trim().replace(/^v/, "");
  if (!normalized || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized)) return false;
  return compareVersions(normalized, RECOMMENDED_CLI_VERSIONS[vendor]) < 0;
}
