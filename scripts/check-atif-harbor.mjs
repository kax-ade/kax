#!/usr/bin/env node
/**
 * Validates the ATIF trajectories this repository writes against **Harbor's own validator** — the
 * reference implementation of the format, not this repository's idea of it.
 *
 * # Why this exists
 *
 * `crates/cadre-adapter` writes the portable transcript as an ATIF trajectory, and
 * `packages/client/src/crypto/portable-transcript.ts` reads it back. Both are checked against each
 * other, which proves they agree and proves nothing about the format: two implementations that
 * share a misreading agree perfectly. Harbor's models are the only outside opinion, so they are run
 * here, on the golden documents the producer actually writes.
 *
 * # What it checks, and what it does not
 *
 * Each fixture is validated whole — schema version, required members, sequential `step_id`s,
 * tool-call references, timestamps. **Image paths are not checked**
 * (`--no-validate-images`): the goldens carry their blobs in `extra.cadre.assets`, as the sealed
 * archive does, and the `images/` files a consumer reads exist only in an *export*. That an image
 * part names a path the export writes is the property `atif-bundle.test.ts` asserts, in this same
 * repository, and it is the same property Harbor's image check would verify.
 *
 * # Running it
 *
 * `python` must have `harbor` installed: `pip install harbor` (measured with 0.24.0 on Python 3.12).
 * CI builds a venv for it in the job that calls this. Override the interpreter with
 * `CADRE_ATIF_PYTHON` when it is somewhere else.
 */
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const FIXTURES = join(ROOT, "crates/cadre-adapter/tests/fixtures/atif");
const python = process.env["CADRE_ATIF_PYTHON"] ?? "python";

/** Every golden the producer writes: `trajectory.json`, `media-trajectory.json`, `facts-…`. */
const fixtures = readdirSync(FIXTURES)
  .filter((name) => name.endsWith("trajectory.json"))
  .sort();
if (fixtures.length === 0) {
  console.error(`check-atif-harbor: no trajectories under ${FIXTURES}`);
  process.exit(1);
}

let failed = 0;
for (const name of fixtures) {
  const path = join(FIXTURES, name);
  let output;
  try {
    output = execFileSync(
      python,
      ["-m", "harbor.utils.trajectory_validator", "--no-validate-images", path],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (error) {
    failed += 1;
    const detail = [error.stdout, error.stderr].filter(Boolean).join("\n").trim();
    console.error(`${name}: Harbor rejected it\n${detail}`);
    continue;
  }
  console.log(`${name}: valid (${output.trim().split("\n").pop() ?? "ok"})`);
}

if (failed > 0) {
  console.error(
    `\ncheck-atif-harbor: ${failed} of ${fixtures.length} trajectories are not ATIF Harbor accepts.`,
  );
  process.exit(1);
}
console.log(`check-atif-harbor: ${fixtures.length} trajectories valid.`);
