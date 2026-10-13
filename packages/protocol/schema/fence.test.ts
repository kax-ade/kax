import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import { findConstraintSites } from "./fence.js";
import refinements from "./refinements.json" with { type: "json" };

/**
 * Sites that no JSON Schema construct can express, so they are covered by the
 * conformance corpus instead. Adding a site here is a deliberate act.
 *
 * Keyed by schema as well as file and kind: keyed by `file:kind` alone, one exemption
 * would silently excuse every future `z.preprocess` anywhere in the same file.
 */
const UNPORTABLE = [
  "events.ts:z.preprocess:SessionSummary", // legacy `class` -> `state`
  "relay.ts:z.preprocess:RegistrySession", // same migration
  // A browser-only subpath, not emitted for Go/Rust. Sibling-ID uniqueness has no JSON Schema
  // keyword; its acceptance/rejection cases live in src/plugin-panel.test.ts.
  "plugin-panel.ts:.superRefine:PluginPanelDocument",
];

describe("constraint fence", () => {
  it("every refinement site is either modelled or explicitly unportable", async () => {
    const dir = new URL("../src/", import.meta.url);
    const files = (await readdir(dir)).filter(
      (f) => f.endsWith(".ts") && !f.endsWith(".test.ts"),
    );
    const sources = await Promise.all(
      files.map(async (f) => ({ file: f, text: await readFile(new URL(f, dir), "utf8") })),
    );
    const sites = findConstraintSites(sources);
    const modelled = new Set(Object.keys(refinements));
    // A schema already keyed in refinements.json is treated as modelled, so a *second*
    // constraint added to one of those four would not be caught here. The differential
    // fuzz and the conformance corpus are the backstop for that case.
    const unmodelled = sites.filter(
      (s) =>
        !modelled.has(s.schemaName) &&
        !UNPORTABLE.includes(`${s.file}:${s.kind}:${s.schemaName}`),
    );
    expect(unmodelled).toEqual([]);
  });

  it("the emitter reports no failures, so every refinements.json key names a real $def", async () => {
    const { failures } = emit(await collectSchemas(), { variant: "permissive" });
    expect(failures).toEqual([]);
  });
});
