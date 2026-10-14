import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  MODELS_ARTIFACT,
  PROVIDERS_ARTIFACT,
  PROVIDER_PLUGINS_DIR,
  VARIANTS,
  buildArtifact,
  serialise,
  serialiseModels,
  serialiseProviderPlugins,
  serialiseProviders,
} from "./build.js";
import { PluginManifest, validatePluginManifest } from "../src/plugins.js";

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

  /**
   * The built-in model floor, whose committed bytes are what the Rust mirror is compared against
   * (`crates/cadre-protocol/tests/builtin_models_fresh.rs`). Without this the chain has a hole in
   * the middle: an edit to `BUILTIN_MODELS` would leave a stale artifact, Rust would agree with the
   * stale artifact, and both languages would ship last week's table in perfect agreement.
   */
  it("keeps the built-in model artifact current", async () => {
    const path = new URL(`./generated/${MODELS_ARTIFACT}`, import.meta.url);
    const fresh = serialiseModels();
    expect(await readFile(path, "utf8")).toBe(fresh);
    expect(await readFile(path)).toEqual(Buffer.from(fresh, "utf8"));
  });

  /**
   * The built-in provider descriptors, whose committed bytes the Rust mirror is compared against
   * (`crates/cadre-protocol/tests/providers_fresh.rs`) — the same hole-in-the-middle argument as the
   * model floor above.
   */
  it("keeps the built-in provider artifact current", async () => {
    const path = new URL(`./generated/${PROVIDERS_ARTIFACT}`, import.meta.url);
    const fresh = serialiseProviders();
    expect(await readFile(path, "utf8")).toBe(fresh);
    expect(await readFile(path)).toEqual(Buffer.from(fresh, "utf8"));
  });

  /**
   * The built-in provider plugins' manifests, whose committed bytes the daemon embeds: a stale one
   * would ship a package that describes a provider differently from the table the daemon runs.
   * Each is also a valid manifest, by the schema and by `validatePluginManifest`.
   */
  it("keeps the built-in provider plugin manifests current and valid", async () => {
    for (const [file, fresh] of serialiseProviderPlugins()) {
      const path = new URL(`./generated/${PROVIDER_PLUGINS_DIR}/${file}`, import.meta.url);
      expect(await readFile(path, "utf8")).toBe(fresh);
      const manifest = PluginManifest.parse(JSON.parse(fresh));
      expect(validatePluginManifest(manifest)).toEqual([]);
    }
  });
});
