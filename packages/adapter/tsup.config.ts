import { defineConfig } from "tsup";

export default defineConfig({
  // One entry, because one entry is all that is left: the pure normalizers the client's in-page
  // archive reader calls. `.` and `./normalize` both resolve to this output.
  entry: ["src/normalize.ts"],
  format: ["esm"],
  // `neutral`, not `node`: this bundle is loaded by a browser page (the client also runs outside
  // Tauri), and nothing reachable from the entry touches a `node:` builtin. Building it for node
  // would let one creep back in unnoticed.
  platform: "neutral",
  target: "es2022",
  shims: false,
  // Explicit rather than inferred: a workspace package that drifts into `devDependencies` would
  // otherwise be *inlined*, dragging its CommonJS transitive deps into the bundle and breaking it
  // with `Dynamic require of "events" is not supported`. See the bundled-daemon design §3.3.
  external: [/^@cadre\//],
  dts: true,
  clean: true,
  sourcemap: true,
});
