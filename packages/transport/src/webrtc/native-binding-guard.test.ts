import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = join(dirname(fileURLToPath(import.meta.url)), "..");

/** Module specifiers that load the `node-datachannel` native binding when evaluated: the package
 *  (or a subpath of it) and this package's two modules that import it, with or without an
 *  extension. Matched as a quoted specifier anywhere, so static, side-effect and dynamic imports
 *  and `vi.mock(...)` all count. Direct imports only: a shared helper that loads the binding for
 *  two test files would pass this check, and is what `pool: "forks"` is there to contain. */
const LOADS_BINDING =
  /["'](?:node-datachannel(?:\/[^"']*)?|(?:\.{1,2}\/)+(?:webrtc\/)?(?:node-peer|webrtc-node-entry)(?:\.[cm]?[jt]s)?)["']/;

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(entry.name) ? [path] : [];
  });
}

describe("node-datachannel is loaded by one test file (#766)", () => {
  // The binding keeps process-global state bound to the first isolate that loads it, so a second
  // test file loading it in another worker thread is how the transport suite segfaulted on CI; `pool: "forks"` contains that,
  // but keeping a single loader means the suite does not depend on the pool setting alone.
  it("only loopback.test.ts imports the native binding", () => {
    const loaders = testFiles(SRC)
      .filter((file) => LOADS_BINDING.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(loaders).toEqual(["webrtc/loopback.test.ts"]);
  });
});
