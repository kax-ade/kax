import { CODEX_CLI_MINIMUM, PROVIDERS, type Vendor } from "@cadre/protocol";
import { compareVersions } from "../../plugins/pluginUpdates.js";

// Claude: claudeCodeVersion in the pinned SDK 0.3.332's package.json.
// Codex: cadre-provider-codex/src/codex_app_server/contract.rs RECORDED_AGAINST.
// Antigravity (gemini): cadre-acp live ACP v1 reference.
export const RECOMMENDED_CLI_VERSIONS: Record<Vendor, string> = {
  claude: "2.1.332",
  codex: CODEX_CLI_MINIMUM,
  gemini: "1.5.22",
};

/** Where each vendor says to install it: the provider descriptor's `installUrl`. */
export const PROVIDER_INSTALL_URLS: Record<Vendor, string> = {
  claude: PROVIDERS.claude.installUrl,
  codex: PROVIDERS.codex.installUrl,
  gemini: PROVIDERS.gemini.installUrl,
};

export function recommendsCliUpdate(vendor: Vendor, version: string | undefined): boolean {
  const normalized = version?.trim().replace(/^v/, "");
  if (!normalized || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(normalized)) return false;
  return compareVersions(normalized, RECOMMENDED_CLI_VERSIONS[vendor]) < 0;
}
