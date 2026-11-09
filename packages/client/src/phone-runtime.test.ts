import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "vitest";

// Keep the deterministic exported-runtime contract in the ordinary client/CI
// suite, while its Node runner can also execute without client/global setup.
test("published phone runtime preserves its calibrated clock and native standdown contract", () => {
  // Resolve after converting import.meta.url so Vite cannot rewrite an asset URL.
  const suite = resolve(dirname(fileURLToPath(import.meta.url)), "../../../crates/cadred/src/game_export/phone-runtime.test.mjs");
  execFileSync(process.execPath, ["--test", suite], { timeout: 10_000 });
});
