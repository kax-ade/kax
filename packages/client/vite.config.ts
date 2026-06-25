import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { fileURLToPath, URL } from "node:url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig(({ mode }) => {
  const isWeb = mode === "web";

  return {
    plugins: [react()],
    clearScreen: false,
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
