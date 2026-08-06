import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/client-entry.ts", "src/webrtc-node-entry.ts"],
  format: ["esm"],
  // Explicit rather than inferred: a workspace package that drifts into `devDependencies` would
  // otherwise be *inlined*, dragging its CommonJS transitive deps into the bundle and breaking it
  // with `Dynamic require of "events" is not supported`. See the bundled-daemon design §3.3.
  //
  // `platform: "node"` is safe despite `client-entry.ts` being browser-facing: it only changes how
  // bare specifiers and builtins are resolved, and every dependency here is externalized anyway.
  platform: "node",
  target: "node22",
  shims: false,
  external: [/^@cadre\//, "ws", "socket.io-client", "node-datachannel"],
  dts: true,
  clean: true,
  sourcemap: true,
});
