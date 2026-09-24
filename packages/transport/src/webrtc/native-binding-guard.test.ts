import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..");

/** Imports that load the `node-datachannel` native binding when evaluated. */
const LOADS_BINDING = /from\s+["'](?:node-datachannel|(?:\.{1,2}\/)+(?:webrtc\/)?node-peer\.js|(?:\.{1,2}\/)+webrtc-node-entry\.js)["']/;

function testFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return testFiles(path);
    return entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("node-datachannel is loaded by one test file (#766)", () => {
  // The binding keeps process-global state bound to the first isolate that loads it. Two test
  // files loading it is how the transport suite segfaulted on CI; `pool: "forks"` contains that,
  // but keeping a single loader means the suite does not depend on the pool setting alone.
  it("only loopback.test.ts imports the native binding", () => {
    const loaders = testFiles(SRC)
      .filter((file) => LOADS_BINDING.test(readFileSync(file, "utf8")))
      .map((file) => relative(SRC, file).replaceAll("\\", "/"));
    expect(loaders).toEqual(["webrtc/loopback.test.ts"]);
  });
});
