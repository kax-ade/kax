import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

const suite = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../plugins/game-export/native/src/phone-runtime.test.mjs",
);
const hasPlugins = existsSync(suite);
if (!hasPlugins && process.env.CADRE_REQUIRE_PLUGINS === "1") {
  throw new Error(`Missing required plugin test suite: ${suite}`);
}

// Keep the deterministic exported-runtime contract in the ordinary client/CI
// suite, while its Node runner can also execute without client/global setup.
test.skipIf(!hasPlugins)("published phone runtime preserves its calibrated clock and native standdown contract", () => {
  execFileSync(process.execPath, ["--test", suite], { timeout: 10_000 });
});
