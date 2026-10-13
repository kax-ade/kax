import { defineConfig } from "tsup";

export default defineConfig({
  // `plugin-anchors` is also a zod-free subpath, so a sandboxed plugin frame can import the scope
  // chain without the schema barrel. See `src/plugin-anchors.ts`.
  entry: ["src/index.ts", "src/plugin-anchors.ts", "src/plugin-panel.ts"],
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
});
