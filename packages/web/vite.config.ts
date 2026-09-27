import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

/**
 * The official relay's URL, read from the one file that states it (`packages/client/distribution.env`,
 * see scripts/check-official-relay-url.mjs). The sign-in pages compare it with their own origin to
 * decide whether the hosted relay's beta terms and privacy notice apply to the account being made
 * here (src/hosted.ts): every gateway serves this same bundle, and a self-hosted one must not tell
 * its users they are agreeing to ours.
 *
 * Read from the file rather than the environment because the image build (deploy/web.Dockerfile)
 * copies the file and sets no variables. A missing file fails the build: a bundle that silently
 * decided "not hosted" would drop the links from the hosted relay's own register page.
 */
function officialRelayUrl(): string {
  const file = fileURLToPath(new URL("../client/distribution.env", import.meta.url));
  const line = /^CADRE_OFFICIAL_RELAY_URL=(.*)$/m.exec(readFileSync(file, "utf8"));
  if (!line) throw new Error(`${file} has no CADRE_OFFICIAL_RELAY_URL line`);
  return line[1]!.trim();
}

// `dist/`, not `../dist/web`. This package used to write into `packages/relay/dist/web` because
// the Node relay served the bundle itself through @fastify/static, so the output had to land
// inside the package that served it. Nothing serves static files any more -- neither Go binary
// does, deliberately -- so the bundle is a deployment artifact the gateway mounts, and it belongs
// beside its own source.
export default defineConfig({
  plugins: [react()],
  define: { CADRE_OFFICIAL_RELAY_URL: JSON.stringify(officialRelayUrl()) },
  build: { outDir: "dist", emptyOutDir: true },
});
