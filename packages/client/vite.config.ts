import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

// VS Code ships CSS that its own services install at runtime, so Vite must hand
// it over as a string rather than injecting it. Prescribed by the
// monaco-vscode-api README. The early return on an existing query keeps the
// plugin from re-resolving its own "?inline" output.
const vscodeCssAsString: Plugin = {
  name: "load-vscode-css-as-string",
  enforce: "pre",
  async resolveId(source, importer, options) {
    if (source.includes("?")) return undefined;
    const resolved = await this.resolve(source, importer, options);
    if (!resolved) return undefined;
    if (/node_modules[/\\](@codingame[/\\]monaco-vscode|vscode|monaco-editor).*\.css$/.test(resolved.id)) {
      return { ...resolved, id: resolved.id + "?inline" };
    }
    return undefined;
  },
};

export default defineConfig(({ mode }) => {
  const isWeb = mode === "web";

  return {
    plugins: [vscodeCssAsString, react()],
    clearScreen: false,
    // VS Code's workers are ES modules. This is global, but audited: the only
    // "?worker" imports in this package are the editor ones in monacoSetup.ts.
    worker: { format: "es" },
    // Published CommonJS-only, and used from inside a worker.
    optimizeDeps: { include: ["vscode-textmate", "vscode-oniguruma"] },
    // Emit an ASCII-only bundle: non-ASCII glyphs become \uXXXX escapes
    // instead of raw multibyte UTF-8.
    esbuild: { charset: "ascii" },
    define: { CADRE_TARGET: JSON.stringify(isWeb ? "web" : "tauri") },
    resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
    server: {
      port: 3000,
      strictPort: true,
      watch: { ignored: ["**/src-tauri/**"] },
    },
    build: {
      ...(isWeb ? { outDir: "dist/web", emptyOutDir: true } : {}),
      rollupOptions: {
        input: {
          index: resolve(__dirname, "index.html"),
          scenarios: resolve(__dirname, "scenarios.html"),
        },
      },
    },
    test: {
      environment: "jsdom",
      globals: true,
      include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
      exclude: ["e2e/**", "dist/**", "node_modules/**"],
      setupFiles: ["./vitest.setup.ts"],
      environmentMatchGlobs: [["**/e2e.test.ts", "node"]],
    },
  };
});
