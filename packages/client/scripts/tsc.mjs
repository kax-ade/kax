// `tsc`, for a checkout with or without `plugins/` (#740).
//
// With `plugins/` checked out this runs `tsc` with exactly the arguments it was given, against
// `tsconfig.json`: nothing about the typecheck changes. Without it, it writes
// `tsconfig.no-plugins.json` (gitignored) -- the same program with `#bundled-plugins/*` pointed at
// the `.none` stand-ins, and the plugin-dependent files and the e2e specs left out -- and checks
// that instead, saying what it left out and why.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { absentPluginsNotice, pluginsMode } from "./bundled-plugins.mjs";
import { pluginDependentPaths } from "./plugin-dependent-files.mjs";

const PACKAGE_DIR = resolve(fileURLToPath(import.meta.url), "../..");
const TSC = createRequire(import.meta.url).resolve("typescript/bin/tsc");
const NO_PLUGINS_CONFIG = "tsconfig.no-plugins.json";

let args = process.argv.slice(2);
let mode;
try {
  mode = pluginsMode();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
}
if (mode === "absent") {
  const left = pluginDependentPaths();
  writeFileSync(
    resolve(PACKAGE_DIR, NO_PLUGINS_CONFIG),
    JSON.stringify({
      extends: "./tsconfig.json",
      compilerOptions: {
        paths: { "@/*": ["src/*"], "#bundled-plugins/*": ["src/plugins/bundled/*.none"] },
        tsBuildInfoFile: "./node_modules/.cache/tsconfig.no-plugins.tsbuildinfo",
      },
      // No `e2e`: every Playwright spec drives the scenario harness (`src/scenarios/`), which is
      // built on the bundled plugins' fixtures and is not built without them, and the specs read
      // the window globals that harness declares. A checkout without plugins/ runs no e2e
      // (`playwright.config.ts` exits with a notice).
      include: ["src", "*.ts", "*.tsx"],
      exclude: left,
    }, null, 2) + "\n",
  );
  console.log(absentPluginsNotice(`${left.length} plugin-dependent files and the e2e specs are left out of the typecheck`));
  // `-b` takes the project as its argument; everything else takes `-p`.
  args = args.includes("-b") ? ["-b", NO_PLUGINS_CONFIG, ...args.filter((a) => a !== "-b")] : [...args, "-p", NO_PLUGINS_CONFIG];
}
const result = spawnSync(process.execPath, [TSC, ...args], { stdio: "inherit", cwd: PACKAGE_DIR });
process.exit(result.status ?? 1);
