import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/normalize.ts"],
  format: ["esm"],
  // Explicit rather than inferred: a workspace package that drifts into `devDependencies` would
  // otherwise be *inlined*, dragging its CommonJS transitive deps into the bundle and breaking it
  // with `Dynamic require of "events" is not supported`. See the bundled-daemon design §3.3.
  platform: "node",
  target: "node22",
  shims: false,
  external: [/^@cadre\//, "cadred"],
  dts: true,
  clean: true,
  sourcemap: true,
});
