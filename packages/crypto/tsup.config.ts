import { defineConfig } from "tsup";

export default defineConfig({
  // Two entries, so `@cadre/crypto/altcha` is its own file: the browser sign-in page
  // (packages/web) imports only the proof-of-work solver and must not pull tweetnacl and the
  // Argon2 wasm in behind it.
  entry: ["src/index.ts", "src/altcha.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
