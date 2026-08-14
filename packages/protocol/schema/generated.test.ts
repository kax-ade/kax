import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { VARIANTS, buildArtifact, serialise } from "./build.js";

/**
 * This suite is also the *loader-agreement* check. `pnpm generate` runs under tsx and
 * vitest runs under its own loader; barrel enumeration order differs between them (tsx
 * enumerates alphabetically, vitest in source order), and that order used to decide which
 * `$def` anchored a shared zod instance. Task 6 made the artifact order-independent, but
 * that was a hypothesis about a committed file until a second loader rebuilt one and
 * compared bytes. It does so here.
 */
describe("committed artifacts are current", () => {
  // Pinned against a literal, not read off VARIANTS: every case below is generated from
  // that list, so deleting an entry would stop checking an artifact while the suite still
  // reported green, and emptying it would register no cases at all.
  it("covers exactly the two committed artifacts", () => {
    expect(VARIANTS.map(([variant, file]) => `${variant}:${file}`)).toEqual([
      "permissive:protocol.schema.json",
      "codegen:protocol.codegen.schema.json",
    ]);
  });

  it.each(VARIANTS)("%s matches a fresh build", async (variant, file) => {
    const path = new URL(`./generated/${file}`, import.meta.url);
    const fresh = serialise(await buildArtifact(variant));
    // Text first, purely so a failure prints a readable diff; the byte comparison after it
    // is the assertion that matches what the file actually promises. Both are needed: a
    // line-ending drift shows up as bytes with a diff that renders identical on screen.
    expect(await readFile(path, "utf8")).toBe(fresh);
    expect(await readFile(path)).toEqual(Buffer.from(fresh, "utf8"));
  });
});
