# Protocol JSON Schema Artifact Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Emit a language-neutral, fenced JSON Schema artifact from `@cadre/protocol`'s zod schemas, plus a conformance-vector corpus that both TypeScript and Go execute, so a second-language implementation of the protocol becomes possible without hand-transcribing 120 message types.

**Architecture:** zod stays the authoring format (churn is 32 commits/30d and 97% additive — see spec §2.2). A build step emits **two** artifacts from one pass: a permissive one for runtime validation and a closed one for future struct generation, differing by a single emitter option. Four zod refinements that the emitter silently drops are hand-written as draft 2020-12 `if`/`then` and spliced in. Five automated fences prevent the artifact from lying: a refinement fence, a strip-semantics fence, a determinism check, a differential fuzz gate, and the conformance corpus.

**Tech Stack:** TypeScript, zod 3.25.76, `zod-to-json-schema@3.25.2`, `ajv@8.20.0` (`ajv/dist/2020`), vitest, Go 1.26.4 with `santhosh-tekuri/jsonschema/v6`.

**Spec:** `docs/superpowers/specs/2026-08-14-go-services-migration-architecture.md` §7.

**Scope cut (YAGNI):** This plan ships the schema and *validation* in both languages. Go **struct generation** and `ApplyDefaults` are deliberately deferred to spec 2b, when the Go service actually needs typed access — schema-driven validation over `map[string]any` needs no codegen, so pulling `~emersion/go-jsonschema` in now would add an unverified dependency for no present benefit.

---

## File Structure

| Path | Responsibility |
|---|---|
| `packages/protocol/schema/emit.ts` | Emitter: options, the two artifact variants, `$schema` rewrite. No I/O. |
| `packages/protocol/schema/hoist.ts` | Post-pass hoisting deep `$ref`s into named `$defs`. Pure function. |
| `packages/protocol/schema/refinements.json` | The 4 hand-written `if`/`then` rules, keyed by `$defs` name. |
| `packages/protocol/schema/fence.ts` | Scans zod source for `.refine`/`.superRefine`/`.preprocess`; pure, takes source strings. |
| `packages/protocol/schema/build.ts` | CLI entry: calls emit + hoist, writes both artifacts. The only file doing I/O. |
| `packages/protocol/schema/generated/protocol.schema.json` | Committed permissive artifact. |
| `packages/protocol/schema/generated/protocol.codegen.schema.json` | Committed closed artifact. |
| `packages/protocol/schema/vectors/*.json` | Conformance corpus, one file per schema group. |
| `packages/protocol/schema/*.test.ts` | Vitest: census, ajv compile, strip modes, refinements, fence, determinism, fuzz, vectors. |
| `packages/protocol/go/go.mod` | Minimal Go module — validation only. |
| `packages/protocol/go/conformance_test.go` | Go vector runner via santhosh-tekuri. |

Rationale: `schema/` is a sibling of `src/` because it is build tooling, not shipped protocol. `build.ts` isolates I/O so every other unit is a pure function that tests can drive without touching disk. The Go module lives under `packages/protocol/go/` because the corpus and its two runners change together.

---

### Task 1: Emitter scaffold and conversion census

**Files:**
- Modify: `packages/protocol/package.json`
- Create: `packages/protocol/schema/emit.ts`
- Test: `packages/protocol/schema/emit.test.ts`

- [ ] **Step 1: Add dependencies and the generate script**

In `packages/protocol/package.json`, add to `devDependencies`:

```json
    "ajv": "^8.20.0",
    "zod-to-json-schema": "^3.25.2"
```

and add to `scripts`:

```json
    "generate": "tsx schema/build.ts"
```

Run: `pnpm --filter @cadre/protocol install`
Expected: adds `zod-to-json-schema@3.25.2_zod@3.25.76` — note it binds to protocol's own zod 3.25.76, not the transitive zod 4.4.3 already in the store.

- [ ] **Step 2: Write the failing census test**

Create `packages/protocol/schema/emit.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

describe("schema emission", () => {
  it("finds every exported zod schema in the barrel", async () => {
    const schemas = await collectSchemas();
    expect(Object.keys(schemas).length).toBe(264);
  });

  it("converts all of them without throwing", async () => {
    const schemas = await collectSchemas();
    const { artifact, failures } = emit(schemas, { variant: "permissive" });
    expect(failures).toEqual([]);
    expect(Object.keys(artifact.$defs)).toHaveLength(264);
  });
});
```

- [ ] **Step 3: Run it to confirm it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/emit.test.ts`
Expected: FAIL — `Cannot find module './emit.js'`

- [ ] **Step 4: Implement the emitter**

Create `packages/protocol/schema/emit.ts`:

```ts
import { ZodSchema } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

export type Variant = "permissive" | "codegen";

export type Artifact = { $schema: string; $defs: Record<string, unknown> };

/** Every exported value from the barrel that is a zod schema, keyed by export name. */
export const collectSchemas = async (): Promise<Record<string, ZodSchema>> => {
  const barrel = (await import("../src/index.js")) as Record<string, unknown>;
  const out: Record<string, ZodSchema> = {};
  for (const [name, value] of Object.entries(barrel)) {
    if (value instanceof ZodSchema) out[name] = value;
  }
  return out;
};

export const emit = (
  schemas: Record<string, ZodSchema>,
  opts: { variant: Variant },
): { artifact: Artifact; failures: string[] } => {
  const failures: string[] = [];
  let root: Record<string, unknown>;
  try {
    root = zodToJsonSchema(schemas[Object.keys(schemas)[0]!]!, {
      // jsonSchema7, NOT jsonSchema2019-09: the 2019-09 target emits the draft-4
      // boolean form of exclusiveMinimum at 11 sites, which ajv 2020 refuses to load.
      // The $schema is rewritten below; the package has no tuples, no z.lazy, no
      // z.date and no `dependencies`, so draft-7 output is valid 2020-12 here.
      target: "jsonSchema7",
      definitions: schemas,
      definitionPath: "$defs",
      basePath: ["#"],
      $refStrategy: "root",
      // The single option separating the two artifacts. For `unknownKeys: "strip"`
      // (zod's default for every object schema here but two) the emitter otherwise writes
      // additionalProperties:false, which INVERTS zod's strip semantics and would
      // make a Go peer reject messages from a newer TypeScript peer. "strict" here
      // makes strip-mode objects permissive; genuine z.strictObject keeps its false.
      removeAdditionalStrategy: opts.variant === "permissive" ? "strict" : "passthrough",
    }) as Record<string, unknown>;
  } catch (error) {
    failures.push(String(error));
    root = {};
  }
  const $defs = (root["$defs"] ?? {}) as Record<string, unknown>;
  return {
    artifact: { $schema: "https://json-schema.org/draft/2020-12/schema", $defs },
    failures,
  };
};
```

- [ ] **Step 5: Run it to confirm it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/emit.test.ts`
Expected: PASS, 2 tests. If the count is not 264, print `Object.keys(schemas).length` and update the constant — the census is a measurement, and the protocol grows.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/package.json packages/protocol/schema/
git commit -m "build(protocol): emit JSON Schema from zod schemas"
```

---

### Task 2: Prove the artifact loads under a real 2020-12 validator

**Files:**
- Test: `packages/protocol/schema/compile.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/schema/compile.test.ts`:

```ts
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

describe("artifact compiles under ajv 2020 in strict mode", () => {
  it("accepts every $def", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true });
    // Register the whole artifact once so intra-artifact $refs resolve.
    expect(() => ajv.addSchema(artifact, "protocol")).not.toThrow();
    for (const name of Object.keys(artifact.$defs)) {
      expect(ajv.getSchema(`protocol#/$defs/${name}`), name).toBeTruthy();
    }
  });
});
```

- [ ] **Step 2: Run it**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/compile.test.ts`
Expected: PASS. This is the regression fence for the target choice — if someone switches `target` to `jsonSchema2019-09`, `addSchema` throws `schema is invalid: .../exclusiveMinimum must be number` naming 11 sites.

- [ ] **Step 3: Commit**

```bash
git add packages/protocol/schema/compile.test.ts
git commit -m "test(protocol): fence the JSON Schema target against ajv 2020"
```

---

### Task 3: Strip-semantics fence and the two artifacts

**Files:**
- Test: `packages/protocol/schema/strip.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/schema/strip.test.ts`:

```ts
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

// The only two z.strictObject schemas in the package (src/shell.ts:50, :56).
const GENUINELY_CLOSED = ["AgentPtyTarget", "ShellPtyTarget"];

describe("unknown-key semantics match zod", () => {
  it("leaves strip-mode schemas permissive in the validation artifact", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const closed = Object.entries(artifact.$defs)
      .filter(([, def]) => (def as { additionalProperties?: unknown }).additionalProperties === false)
      .map(([name]) => name);
    expect(closed.sort()).toEqual([...GENUINELY_CLOSED].sort());
  });

  it("accepts an unknown field exactly as zod does", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true });
    ajv.addSchema(artifact, "protocol");
    const validate = ajv.getSchema("protocol#/$defs/SessionSummary")!;
    // A newer peer sends a field this build does not know. zod strips it; the
    // artifact must not reject it, or Go peers break on every TS protocol addition.
    expect(validate({ sessionId: "s1", vendor: "claude", futureFieldFromNewerPeer: 42 })).toBe(true);
  });

  it("keeps the codegen artifact closed so struct generators have shapes to emit", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "codegen" });
    const def = artifact.$defs["SessionSummary"] as { additionalProperties?: unknown };
    expect(def.additionalProperties).toBe(false);
  });
});
```

- [ ] **Step 2: Run it**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/strip.test.ts`
Expected: PASS — the `removeAdditionalStrategy` option from Task 1 already implements this. If the second test fails, `SessionSummary` may require other fields; add whatever the zod schema requires and keep the unknown field.

- [ ] **Step 3: Commit**

```bash
git add packages/protocol/schema/strip.test.ts
git commit -m "test(protocol): fence unknown-key semantics against zod strip"
```

---

### Task 4: The four refinement rules

**Files:**
- Create: `packages/protocol/schema/refinements.json`
- Modify: `packages/protocol/schema/emit.ts`
- Test: `packages/protocol/schema/refinements.test.ts`

- [ ] **Step 1: Write the rules**

Create `packages/protocol/schema/refinements.json`. Each rule is spliced into its `$defs` entry. The `properties: { X: false }` form expresses "must be absent"; the no-op `properties: { X: true }` beside each `required` is needed because ajv `strict: true` otherwise rejects with `strictRequired` / `strictTypes`.

```json
{
  "BinaryFrameHeader": {
    "$comment": "src/binary.ts:74 - a shell.* frame may never carry sessionId",
    "if": { "required": ["type"], "properties": { "type": { "type": "string", "pattern": "^shell\\." } } },
    "then": { "properties": { "sessionId": false } }
  },
  "SessionOccupant": {
    "$comment": "src/events.ts:192 - (kind===\"process\") === (pid!==undefined)",
    "if": { "required": ["kind"], "properties": { "kind": { "const": "process" } } },
    "then": { "required": ["pid"], "properties": { "pid": true } },
    "else": { "properties": { "pid": false } }
  },
  "RelayFrame": {
    "$comment": "src/relay.ts:287 - scope===\"session\" requires sessionId",
    "if": { "required": ["scope"], "properties": { "scope": { "const": "session" } } },
    "then": { "required": ["sessionId"], "properties": { "sessionId": true } }
  },
  "WorkspaceArchiveSettingsRequest": {
    "$comment": "src/relay.ts:883 - recoveryMode===\"org-key\" requires non-blank orgRecoveryPublicKey",
    "if": { "required": ["recoveryMode"], "properties": { "recoveryMode": { "const": "org-key" } } },
    "then": {
      "required": ["orgRecoveryPublicKey"],
      "properties": { "orgRecoveryPublicKey": { "type": "string", "pattern": "\\S" } }
    }
  }
}
```

`pattern: "\\S"` unanchored is an exact match for `.trim().length > 0`: JSON Schema uses ECMA-262 regex, whose `\s` class is exactly what `String.prototype.trim` removes.

- [ ] **Step 2: Write the failing test**

Create `packages/protocol/schema/refinements.test.ts`:

```ts
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import * as protocol from "../src/index.js";

type Case = { schema: string; label: string; input: unknown; valid: boolean };

const CASES: Case[] = [
  { schema: "BinaryFrameHeader", label: "shell frame without sessionId", valid: true,
    input: { type: "shell.output", requestId: "r1" } },
  { schema: "BinaryFrameHeader", label: "shell frame WITH sessionId", valid: false,
    input: { type: "shell.output", requestId: "r1", sessionId: "s1" } },
  { schema: "BinaryFrameHeader", label: "non-shell frame WITH sessionId", valid: true,
    input: { type: "pty.output", requestId: "r1", sessionId: "s1" } },
  { schema: "BinaryFrameHeader", label: "type 'shellish.x' WITH sessionId", valid: true,
    input: { type: "shellish.x", requestId: "r1", sessionId: "s1" } },
  { schema: "BinaryFrameHeader", label: "type 'x.shell.y' WITH sessionId (anchored)", valid: true,
    input: { type: "x.shell.y", requestId: "r1", sessionId: "s1" } },
  { schema: "BinaryFrameHeader", label: "type 'Shell.data' WITH sessionId (case-sensitive)", valid: true,
    input: { type: "Shell.data", requestId: "r1", sessionId: "s1" } },
  { schema: "SessionOccupant", label: "process + pid", valid: true, input: { kind: "process", pid: 42 } },
  { schema: "SessionOccupant", label: "process without pid", valid: false, input: { kind: "process" } },
  { schema: "SessionOccupant", label: "unnamed with pid", valid: false, input: { kind: "unnamed", pid: 42 } },
  { schema: "SessionOccupant", label: "unnamed without pid", valid: true, input: { kind: "unnamed" } },
  { schema: "RelayFrame", label: "session scope + sessionId", valid: true,
    input: { type: "relay.frame", scope: "session", machineId: "m1", sessionId: "s1", nonce: "n", ciphertext: "c" } },
  { schema: "RelayFrame", label: "session scope without sessionId", valid: false,
    input: { type: "relay.frame", scope: "session", machineId: "m1", nonce: "n", ciphertext: "c" } },
  { schema: "RelayFrame", label: "machine scope without sessionId", valid: true,
    input: { type: "relay.frame", scope: "machine", machineId: "m1", nonce: "n", ciphertext: "c" } },
  { schema: "RelayFrame", label: "machine scope with sessionId (allowed)", valid: true,
    input: { type: "relay.frame", scope: "machine", machineId: "m1", sessionId: "s1", nonce: "n", ciphertext: "c" } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "org-key + key", valid: true,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "abc" } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "org-key + blank key", valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "   " } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "org-key + tab/newline key", valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: "\t\n " } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "org-key + null key", valid: false,
    input: { recoveryMode: "org-key", orgRecoveryPublicKey: null } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "org-key + absent key", valid: false,
    input: { recoveryMode: "org-key" } },
  // The rule must NOT fire for other modes: "   " satisfies minLength(1).
  { schema: "WorkspaceArchiveSettingsRequest", label: "guardians + blank key", valid: true,
    input: { recoveryMode: "guardians", orgRecoveryPublicKey: "   " } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "none + absent key", valid: true,
    input: { recoveryMode: "none" } },
  { schema: "WorkspaceArchiveSettingsRequest", label: "empty object", valid: true, input: {} },
];

describe("the four refinement rules", () => {
  it("agree with zod on all 22 cases", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true });
    ajv.addSchema(artifact, "protocol");
    const disagreements: string[] = [];
    for (const c of CASES) {
      const byAjv = ajv.getSchema(`protocol#/$defs/${c.schema}`)!(c.input) === true;
      const byZod = (protocol as Record<string, { safeParse(v: unknown): { success: boolean } }>)
        [c.schema]!.safeParse(c.input).success;
      if (byAjv !== c.valid || byZod !== c.valid) {
        disagreements.push(`${c.schema}/${c.label}: want ${c.valid} ajv ${byAjv} zod ${byZod}`);
      }
    }
    expect(disagreements).toEqual([]);
  });
});
```

- [ ] **Step 3: Run it and watch it fail for the right reason**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/refinements.test.ts`
Expected: FAIL, listing the 8 negative cases where `ajv true` but `zod false` — the emitter drops all four refinements, so ajv is currently permissive where zod is not. **If it passes at this point, something is wrong: the rules are not spliced yet.**

- [ ] **Step 4: Splice the rules in**

In `packages/protocol/schema/emit.ts`, add the import and apply after building `$defs`:

```ts
import refinements from "./refinements.json" with { type: "json" };
```

Then in `emit`, immediately before the `return`:

```ts
  // The emitter cannot see into a predicate closure, so all 4 zod refinements
  // vanish silently. Splice the hand-written equivalents back in. fence.test.ts
  // fails if a new refinement lands without an entry here.
  for (const [name, rule] of Object.entries(refinements as Record<string, object>)) {
    const def = $defs[name];
    if (def === undefined) {
      failures.push(`refinements.json names unknown $def: ${name}`);
      continue;
    }
    Object.assign(def as object, rule);
  }
```

- [ ] **Step 5: Run it to confirm it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/refinements.test.ts`
Expected: PASS — `disagreements` empty.

- [ ] **Step 6: Re-run the compile fence**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/compile.test.ts`
Expected: PASS. The spliced rules must survive ajv `strict: true`; if they do not, the `properties: { X: true }` no-ops are missing.

- [ ] **Step 7: Commit**

```bash
git add packages/protocol/schema/refinements.json packages/protocol/schema/emit.ts packages/protocol/schema/refinements.test.ts
git commit -m "feat(protocol): express the four zod refinements as JSON Schema"
```

---

### Task 5: Refinement fence — a new refinement cannot land unmodelled

**Files:**
- Create: `packages/protocol/schema/fence.ts`
- Test: `packages/protocol/schema/fence.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/schema/fence.test.ts`:

```ts
import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { findConstraintSites } from "./fence.js";
import refinements from "./refinements.json" with { type: "json" };

/**
 * Sites that no JSON Schema construct can express, so they are covered by the
 * conformance corpus instead. Adding a site here is a deliberate act.
 */
const UNPORTABLE = [
  "events.ts:z.preprocess",  // SessionSummary legacy `class` -> `state`
  "relay.ts:z.preprocess",   // RegistrySession, same migration
];

describe("constraint fence", () => {
  it("every refinement site is either modelled or explicitly unportable", async () => {
    const dir = new URL("../src/", import.meta.url);
    const files = (await readdir(dir)).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"));
    const sources = await Promise.all(
      files.map(async (f) => ({ file: f, text: await readFile(new URL(f, dir), "utf8") })),
    );
    const sites = findConstraintSites(sources);
    const modelled = new Set(Object.keys(refinements));
    const unmodelled = sites.filter(
      (s) => !modelled.has(s.schemaName) && !UNPORTABLE.includes(`${s.file}:${s.kind}`),
    );
    expect(unmodelled).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/fence.test.ts`
Expected: FAIL — `Cannot find module './fence.js'`

- [ ] **Step 3: Implement the scanner**

Create `packages/protocol/schema/fence.ts`:

```ts
export type ConstraintSite = { file: string; kind: string; schemaName: string; line: number };

const KINDS = [".refine(", ".superRefine(", "z.preprocess("];

/**
 * Find every cross-field constraint in the zod sources, attributing each to the
 * nearest preceding `export const <Name> =`. Deliberately textual: a type-aware
 * pass would be heavier and this only has to be conservative in one direction —
 * it must never MISS a site, and a spurious extra site is a cheap false alarm.
 */
export const findConstraintSites = (
  sources: { file: string; text: string }[],
): ConstraintSite[] => {
  const sites: ConstraintSite[] = [];
  for (const { file, text } of sources) {
    const lines = text.split(/\r?\n/);
    let current = "<unknown>";
    lines.forEach((line, index) => {
      const declaration = /^export const (\w+)\s*[:=]/.exec(line);
      if (declaration) current = declaration[1]!;
      for (const kind of KINDS) {
        if (line.includes(kind)) {
          sites.push({ file, kind: kind.replace("(", ""), schemaName: current, line: index + 1 });
        }
      }
    });
  }
  return sites;
};
```

- [ ] **Step 4: Run it to confirm it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/fence.test.ts`
Expected: PASS. The scanner should find 6 sites: 4 refinements (all in `refinements.json`) and 2 preprocess (both in `UNPORTABLE`).

- [ ] **Step 5: Verify the fence actually fences**

Temporarily add `.refine(() => true)` to any exported schema in `packages/protocol/src/vcs.ts`, then run the test.
Expected: FAIL, naming the schema. **Revert the edit** and confirm `git diff` is clean.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/schema/fence.ts packages/protocol/schema/fence.test.ts
git commit -m "test(protocol): fail when a zod refinement is not modelled in the schema"
```

---

### Task 6: Hoist deep `$ref`s and prove the artifact is deterministic

**Files:**
- Create: `packages/protocol/schema/hoist.ts`
- Test: `packages/protocol/schema/determinism.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/schema/determinism.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import { hoistDeepRefs } from "./hoist.js";

const build = (schemas: Record<string, never>) =>
  hoistDeepRefs(emit(schemas, { variant: "permissive" }).artifact);

describe("artifact stability", () => {
  it("has no $ref pointing into another definition's properties", async () => {
    const artifact = build((await collectSchemas()) as never);
    const deep = JSON.stringify(artifact).match(/"#\/\$defs\/[^"]*\/properties\/[^"]*"/g) ?? [];
    expect(deep).toEqual([]);
  });

  it("does not change when the export order changes", async () => {
    const schemas = await collectSchemas();
    const reversed = Object.fromEntries(Object.entries(schemas).reverse());
    const a = build(schemas as never);
    const b = build(reversed as never);
    expect(JSON.stringify(a.$defs["WriterLeaseFields"])).toBe(
      JSON.stringify(b.$defs["WriterLeaseFields"]),
    );
    expect(Object.keys(a.$defs).sort()).toEqual(Object.keys(b.$defs).sort());
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/determinism.test.ts`
Expected: FAIL — `Cannot find module './hoist.js'`

- [ ] **Step 3: Implement hoisting**

Create `packages/protocol/schema/hoist.ts`:

```ts
import type { Artifact } from "./emit.js";

/**
 * The emitter dedupes shared zod instances by pointing at wherever it first saw
 * them, producing refs like "#/$defs/ArchiveKeyWrapPostRequest/properties/fenceEpoch".
 * That anchor depends on iteration order, so adding one export churns unrelated
 * $defs — and no Go generator can name a type from such a pointer. Replace each
 * with a stable synthetic $def named after the property it describes.
 */
export const hoistDeepRefs = (artifact: Artifact): Artifact => {
  const clone = JSON.parse(JSON.stringify(artifact)) as Artifact;
  const hoisted = new Map<string, string>();

  const resolve = (pointer: string): unknown => {
    const parts = pointer.replace(/^#\/\$defs\//, "").split("/");
    let node: unknown = clone.$defs[parts.shift()!];
    for (const part of parts) node = (node as Record<string, unknown>)[part];
    return node;
  };

  const walk = (node: unknown): void => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    const ref = record["$ref"];
    if (typeof ref === "string" && ref.includes("/properties/")) {
      let name = hoisted.get(ref);
      if (name === undefined) {
        const leaf = ref.split("/").pop()!;
        name = `Shared_${leaf}`;
        let suffix = 2;
        while (clone.$defs[name] !== undefined && hoisted.get(ref) === undefined) {
          name = `Shared_${leaf}_${suffix++}`;
        }
        clone.$defs[name] = JSON.parse(JSON.stringify(resolve(ref)));
        hoisted.set(ref, name);
      }
      record["$ref"] = `#/$defs/${name}`;
    }
    for (const value of Object.values(record)) walk(value);
  };

  walk(clone.$defs);
  return clone;
};
```

- [ ] **Step 4: Run it to confirm it passes**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/determinism.test.ts`
Expected: PASS, both tests.

- [ ] **Step 5: Re-run the compile fence**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/compile.test.ts`
Expected: PASS — hoisting must not break `$ref` resolution. Note `compile.test.ts` does not hoist; that is fine, both forms must compile.

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/schema/hoist.ts packages/protocol/schema/determinism.test.ts
git commit -m "fix(protocol): hoist deep \$refs so the artifact is order-stable"
```

---

### Task 7: Differential fuzz gate

**Files:**
- Test: `packages/protocol/schema/fuzz.test.ts`

- [ ] **Step 1: Write the test**

Create `packages/protocol/schema/fuzz.test.ts`:

```ts
import Ajv2020 from "ajv/dist/2020";
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";
import * as protocol from "../src/index.js";

/** Seeded LCG so a failure is reproducible from the printed seed. */
const lcg = (seed: number) => () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;

const TARGETS = ["BinaryFrameHeader", "SessionOccupant", "RelayFrame", "WorkspaceArchiveSettingsRequest"];
const PER_TARGET = 5_000;

const FIELDS: Record<string, unknown[]> = {
  type: ["shell.output", "shell.data", "pty.output", "shellish.x", "x.shell.y", "Shell.data", undefined],
  requestId: ["r1", undefined],
  sessionId: ["s1", undefined],
  kind: ["process", "unnamed", undefined],
  pid: [42, undefined],
  scope: ["session", "machine", undefined],
  machineId: ["m1", undefined],
  nonce: ["n", undefined],
  ciphertext: ["c", undefined],
  recoveryMode: ["none", "guardians", "org-key", undefined],
  orgRecoveryPublicKey: ["abc", "   ", "\t\n ", null, undefined],
  archiveRetentionDays: [0, 30, undefined],
};

describe("differential fuzz: artifact vs zod", () => {
  it("agrees on 20000 structured inputs", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const ajv = new Ajv2020({ strict: true });
    ajv.addSchema(artifact, "protocol");
    const random = lcg(0xC0FFEE);
    const divergences: string[] = [];

    for (const name of TARGETS) {
      const validate = ajv.getSchema(`protocol#/$defs/${name}`)!;
      const schema = (protocol as Record<string, { safeParse(v: unknown): { success: boolean } }>)[name]!;
      for (let i = 0; i < PER_TARGET; i += 1) {
        const input: Record<string, unknown> = {};
        for (const [field, values] of Object.entries(FIELDS)) {
          const picked = values[Math.floor(random() * values.length)];
          if (picked !== undefined) input[field] = picked;
        }
        const byAjv = validate(input) === true;
        const byZod = schema.safeParse(input).success;
        if (byAjv !== byZod && divergences.length < 10) {
          divergences.push(`${name} ajv=${byAjv} zod=${byZod} ${JSON.stringify(input)}`);
        }
      }
    }
    expect(divergences).toEqual([]);
  }, 60_000);
});
```

- [ ] **Step 2: Run it**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/fuzz.test.ts`
Expected: PASS. Reference measurement: this configuration found **0 divergences** with the rules spliced, and **4,946 of 20,000** without them.

- [ ] **Step 3: Verify the fuzz has teeth**

Temporarily comment out the splice loop added in Task 4 Step 4, then re-run.
Expected: FAIL with divergences across all four schemas. **Restore the loop** and confirm `git diff packages/protocol/schema/emit.ts` is clean.

- [ ] **Step 4: Commit**

```bash
git add packages/protocol/schema/fuzz.test.ts
git commit -m "test(protocol): differential fuzz the artifact against zod"
```

---

### Task 8: Build entry point and committed artifacts

**Files:**
- Create: `packages/protocol/schema/build.ts`
- Create: `packages/protocol/schema/generated/.gitkeep`
- Test: `packages/protocol/schema/generated.test.ts`

- [ ] **Step 1: Write the build script**

Create `packages/protocol/schema/build.ts`:

```ts
import { mkdir, writeFile } from "node:fs/promises";
import { collectSchemas, emit, type Variant } from "./emit.js";
import { hoistDeepRefs } from "./hoist.js";

const OUT = new URL("./generated/", import.meta.url);

export const buildArtifact = async (variant: Variant) => {
  const { artifact, failures } = emit(await collectSchemas(), { variant });
  if (failures.length > 0) throw new Error(`emission failed:\n${failures.join("\n")}`);
  return hoistDeepRefs(artifact);
};

const main = async (): Promise<void> => {
  await mkdir(OUT, { recursive: true });
  for (const [variant, file] of [
    ["permissive", "protocol.schema.json"],
    ["codegen", "protocol.codegen.schema.json"],
  ] as const) {
    const artifact = await buildArtifact(variant);
    // Trailing newline and 2-space indent so the committed file diffs cleanly.
    await writeFile(new URL(file, OUT), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");
    console.log(`wrote ${file}: ${Object.keys(artifact.$defs).length} $defs`);
  }
};

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) await main();
```

- [ ] **Step 2: Generate the artifacts**

Run: `pnpm --filter @cadre/protocol generate`
Expected: two lines, each reporting `264 $defs` plus the hoisted `Shared_*` entries.

- [ ] **Step 2a: Confirm the two loaders agree (added during Task 6)**

`pnpm generate` runs under **tsx**; every test runs under **vitest**. Barrel export enumeration order differs between the two loaders, and that order decides which `$def` anchors a shared zod instance. If the artifacts disagree, this task commits a file the test suite never validated — the freshness test in Step 3 would then fail on a clean checkout for no visible reason.

Task 6's hoisting plus `$defs` sorting should make them agree. Verify it rather than assuming:

```bash
pnpm --filter @cadre/protocol generate
cp packages/protocol/schema/generated/protocol.schema.json /tmp/from-tsx.json
pnpm --filter @cadre/protocol exec vitest run schema/generated.test.ts
```

Expected: the freshness test passes, which is exactly the tsx-vs-vitest comparison (one wrote the file, the other rebuilds and compares). If it fails, the artifact is loader-dependent and that must be fixed before committing anything generated.

- [ ] **Step 3: Write the freshness test**

Create `packages/protocol/schema/generated.test.ts`:

```ts
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { buildArtifact } from "./build.js";

describe("committed artifacts are current", () => {
  it.each([
    ["permissive", "protocol.schema.json"],
    ["codegen", "protocol.codegen.schema.json"],
  ] as const)("%s matches a fresh build", async (variant, file) => {
    const onDisk = await readFile(new URL(`./generated/${file}`, import.meta.url), "utf8");
    const fresh = `${JSON.stringify(await buildArtifact(variant), null, 2)}\n`;
    expect(onDisk).toBe(fresh);
  });
});
```

- [ ] **Step 4: Run it**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/generated.test.ts`
Expected: PASS. This is what makes protocol drift visible in review — change a zod schema without regenerating and the test fails.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/schema/build.ts packages/protocol/schema/generated/ packages/protocol/schema/generated.test.ts
git commit -m "build(protocol): commit generated schema artifacts with a freshness gate"
```

---

### Task 9: Conformance vectors and the TypeScript runner

**Files:**
- Create: `packages/protocol/schema/vectors/session-state.json`
- Create: `packages/protocol/schema/vectors/refinements.json`
- Test: `packages/protocol/schema/vectors.test.ts`

- [ ] **Step 1: Write the corpus**

The corpus covers what no schema language can express. Create `packages/protocol/schema/vectors/session-state.json`:

```json
{
  "note": "z.preprocess sites: legacy `class` maps to `state` via stateFromLegacyClass, and the key is deleted. Not expressible in JSON Schema; the raw artifact REJECTS these inputs, so schema validation must not be applied to them before the transform runs.",
  "vectors": [
    { "schema": "SessionSummary", "label": "legacy human-started + running -> occupied",
      "input": { "sessionId": "s1", "vendor": "claude", "class": "human-started", "status": "running" },
      "expect": { "ok": true, "output": { "state": "occupied" } } },
    { "schema": "SessionSummary", "label": "legacy app-managed + ended -> dead",
      "input": { "sessionId": "s2", "vendor": "claude", "class": "app-managed", "status": "ended" },
      "expect": { "ok": true, "output": { "state": "dead" } } },
    { "schema": "SessionSummary", "label": "no class and no state defaults to dead",
      "input": { "sessionId": "s3", "vendor": "claude" },
      "expect": { "ok": true, "output": { "state": "dead" } } },
    { "schema": "SessionSummary", "label": "explicit state wins over any default",
      "input": { "sessionId": "s4", "vendor": "claude", "state": "alive" },
      "expect": { "ok": true, "output": { "state": "alive" } } }
  ]
}
```

Create `packages/protocol/schema/vectors/refinements.json`:

```json
{
  "note": "The 4 cross-field constraints, in language-neutral form. A second-language implementation must reproduce these verdicts.",
  "vectors": [
    { "schema": "BinaryFrameHeader", "label": "shell frame may not carry sessionId",
      "input": { "type": "shell.output", "requestId": "r1", "sessionId": "s1" },
      "expect": { "ok": false } },
    { "schema": "BinaryFrameHeader", "label": "pty frame may carry sessionId",
      "input": { "type": "pty.output", "requestId": "r1", "sessionId": "s1" },
      "expect": { "ok": true } },
    { "schema": "SessionOccupant", "label": "process requires pid",
      "input": { "kind": "process" }, "expect": { "ok": false } },
    { "schema": "SessionOccupant", "label": "unnamed forbids pid",
      "input": { "kind": "unnamed", "pid": 42 }, "expect": { "ok": false } },
    { "schema": "RelayFrame", "label": "session scope requires sessionId",
      "input": { "type": "relay.frame", "scope": "session", "machineId": "m1", "nonce": "n", "ciphertext": "c" },
      "expect": { "ok": false } },
    { "schema": "WorkspaceArchiveSettingsRequest", "label": "org-key requires a non-blank key",
      "input": { "recoveryMode": "org-key", "orgRecoveryPublicKey": "   " },
      "expect": { "ok": false } },
    { "schema": "WorkspaceArchiveSettingsRequest", "label": "guardians ignores a blank key",
      "input": { "recoveryMode": "guardians", "orgRecoveryPublicKey": "   " },
      "expect": { "ok": true } }
  ]
}
```

- [ ] **Step 2: Write the runner**

Create `packages/protocol/schema/vectors.test.ts`:

```ts
import { readdir, readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import * as protocol from "../src/index.js";

type Vector = { schema: string; label: string; input: unknown; expect: { ok: boolean; output?: Record<string, unknown> } };

const load = async (): Promise<{ file: string; vector: Vector }[]> => {
  const dir = new URL("./vectors/", import.meta.url);
  const files = (await readdir(dir)).filter((f) => f.endsWith(".json"));
  const out: { file: string; vector: Vector }[] = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(new URL(file, dir), "utf8")) as { vectors: Vector[] };
    for (const vector of parsed.vectors) out.push({ file, vector });
  }
  return out;
};

describe("conformance vectors (TypeScript)", () => {
  it("zod reproduces every vector", async () => {
    const failures: string[] = [];
    for (const { file, vector } of await load()) {
      const schema = (protocol as Record<string, { safeParse(v: unknown): { success: boolean; data?: unknown } }>)[vector.schema];
      if (schema === undefined) { failures.push(`${file}: unknown schema ${vector.schema}`); continue; }
      const result = schema.safeParse(vector.input);
      if (result.success !== vector.expect.ok) {
        failures.push(`${file}/${vector.label}: ok want ${vector.expect.ok} got ${result.success}`);
        continue;
      }
      for (const [key, want] of Object.entries(vector.expect.output ?? {})) {
        const got = (result.data as Record<string, unknown>)[key];
        if (got !== want) failures.push(`${file}/${vector.label}: ${key} want ${want} got ${got}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
```

- [ ] **Step 3: Run it**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/vectors.test.ts`
Expected: PASS, 11 vectors. If a `state` expectation fails, read `stateFromLegacyClass` at `src/events.ts:209` and correct the vector — the source is authoritative, the vector is the transcription.

- [ ] **Step 4: Commit**

```bash
git add packages/protocol/schema/vectors/ packages/protocol/schema/vectors.test.ts
git commit -m "test(protocol): add language-neutral conformance vectors"
```

---

### Task 10: The Go runner — proving the artifact is actually portable

**Files:**
- Create: `packages/protocol/go/go.mod`
- Create: `packages/protocol/go/conformance_test.go`
- Modify: `packages/protocol/package.json`

- [ ] **Step 1: Initialise the module**

```bash
cd packages/protocol/go
go mod init github.com/tc-imba/cadre/packages/protocol/go
go get github.com/santhosh-tekuri/jsonschema/v6
```

Expected: `go.mod` and `go.sum` created. 2020-12 is this validator's default dialect and `if`/`then`/`else` is part of the applicator vocabulary it implements.

- [ ] **Step 2: Write the Go runner**

Create `packages/protocol/go/conformance_test.go`:

```go
package conformance

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/santhosh-tekuri/jsonschema/v6"
)

type vector struct {
	Schema string          `json:"schema"`
	Label  string          `json:"label"`
	Input  json.RawMessage `json:"input"`
	Expect struct {
		OK bool `json:"ok"`
	} `json:"expect"`
}

// Vectors whose verdict depends on a pre-decode transform that JSON Schema
// cannot express (the two z.preprocess sites). Schema validation is not the
// right oracle for these; they are covered once stateFromLegacyClass is ported
// in spec 2b. Listing them explicitly keeps the omission visible.
var transformDependent = map[string]bool{"SessionSummary": true, "RegistrySession": true}

func loadSchema(t *testing.T) *jsonschema.Schema {
	t.Helper()
	path := filepath.Join("..", "schema", "generated", "protocol.schema.json")
	raw, err := os.Open(path)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	defer raw.Close()
	doc, err := jsonschema.UnmarshalJSON(raw)
	if err != nil {
		t.Fatalf("parse artifact: %v", err)
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource("protocol.json", doc); err != nil {
		t.Fatalf("add resource: %v", err)
	}
	schema, err := compiler.Compile("protocol.json")
	if err != nil {
		t.Fatalf("compile: %v", err)
	}
	return schema
}

func TestConformanceVectors(t *testing.T) {
	root := loadSchema(t)
	dir := filepath.Join("..", "schema", "vectors")
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("read vectors: %v", err)
	}
	ran := 0
	for _, entry := range entries {
		if !strings.HasSuffix(entry.Name(), ".json") {
			continue
		}
		bytes, err := os.ReadFile(filepath.Join(dir, entry.Name()))
		if err != nil {
			t.Fatalf("read %s: %v", entry.Name(), err)
		}
		var file struct{ Vectors []vector }
		if err := json.Unmarshal(bytes, &file); err != nil {
			t.Fatalf("parse %s: %v", entry.Name(), err)
		}
		for _, v := range file.Vectors {
			if transformDependent[v.Schema] {
				continue
			}
			def := root.DynamicRef // placeholder to keep the import honest; resolved below
			_ = def
			sub, err := root.Compiler().Compile("protocol.json#/$defs/" + v.Schema)
			if err != nil {
				t.Fatalf("%s/%s: compile $def: %v", entry.Name(), v.Label, err)
			}
			var input any
			if err := json.Unmarshal(v.Input, &input); err != nil {
				t.Fatalf("%s/%s: input: %v", entry.Name(), v.Label, err)
			}
			got := sub.Validate(input) == nil
			if got != v.Expect.OK {
				t.Errorf("%s/%s: want ok=%v got %v", entry.Name(), v.Label, v.Expect.OK, got)
			}
			ran++
		}
	}
	if ran == 0 {
		t.Fatal("no vectors ran")
	}
	t.Logf("%d vectors validated", ran)
}
```

- [ ] **Step 3: Run it and fix the API surface**

Run: `cd packages/protocol/go && go test ./...`
Expected: this **will not compile as written** — `root.Compiler()` and `root.DynamicRef` are placeholders. Replace them by compiling each `$def` from a fresh compiler:

```go
func compileDef(t *testing.T, name string) *jsonschema.Schema {
	t.Helper()
	path := filepath.Join("..", "schema", "generated", "protocol.schema.json")
	raw, err := os.Open(path)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	defer raw.Close()
	doc, err := jsonschema.UnmarshalJSON(raw)
	if err != nil {
		t.Fatalf("parse artifact: %v", err)
	}
	compiler := jsonschema.NewCompiler()
	if err := compiler.AddResource("protocol.json", doc); err != nil {
		t.Fatalf("add resource: %v", err)
	}
	schema, err := compiler.Compile("protocol.json#/$defs/" + name)
	if err != nil {
		t.Fatalf("compile %s: %v", name, err)
	}
	return schema
}
```

Then drop `loadSchema`, and in the loop use `sub := compileDef(t, v.Schema)`. Cache by name in a `map[string]*jsonschema.Schema` so the artifact is parsed once.

Run again: `go test ./...`
Expected: PASS, logging the vector count.

- [ ] **Step 4: Verify the Go runner has teeth**

Temporarily change one vector's `"ok": false` to `"ok": true` in `schema/vectors/refinements.json`, re-run `go test ./...`.
Expected: FAIL naming that vector. **Revert** and confirm `git diff` is clean. This proves the spliced `if`/`then` rules are being enforced by a *different* validator in a *different language* — the whole point of the artifact.

- [ ] **Step 5: Wire Go into the package test script**

In `packages/protocol/package.json`, change:

```json
    "test": "vitest run && go test ./go/...",
```

Note in the plan handoff that this makes Go 1.26.4 a prerequisite for `pnpm -r test`. Go is already required from spec 2 onward, and CI is the enforcement point.

- [ ] **Step 6: Run the whole package suite**

Run: `pnpm --filter @cadre/protocol test`
Expected: all vitest files pass, then the Go test passes.

- [ ] **Step 7: Commit**

```bash
git add packages/protocol/go/ packages/protocol/package.json
git commit -m "test(protocol): execute conformance vectors from Go"
```

---

### Task 11: Export the six inline union branches

**Files:**
- Modify: `packages/protocol/src/commands.ts`
- Modify: `packages/protocol/src/relay.ts`
- Test: `packages/protocol/schema/unions.test.ts`

- [ ] **Step 1: Write the failing test**

Create `packages/protocol/schema/unions.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { collectSchemas, emit } from "./emit.js";

// All 10 discriminated unions should have $ref-only members, so any Go generator
// sees named types rather than inline objects. SpawnTarget and
// ArchiveUnwrapMaterial were the two exceptions.
const UNIONS = [
  "SpawnTarget", "ClientCommand", "DaemonEvent", "PtyTarget", "SignalBody",
  "RegistryEvent", "RoomRequest", "DeviceAuthPollResponse", "ArchiveUnwrapMaterial", "UplinkMessage",
];

describe("discriminated unions", () => {
  it("have only $ref members", async () => {
    const { artifact } = emit(await collectSchemas(), { variant: "permissive" });
    const inline: string[] = [];
    for (const name of UNIONS) {
      const def = artifact.$defs[name] as { anyOf?: Record<string, unknown>[] } | undefined;
      expect(def, name).toBeTruthy();
      for (const member of def!.anyOf ?? []) {
        if (member["$ref"] === undefined) inline.push(name);
      }
    }
    expect([...new Set(inline)]).toEqual([]);
  });
});
```

- [ ] **Step 2: Run it to confirm it fails**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/unions.test.ts`
Expected: FAIL — `["SpawnTarget", "ArchiveUnwrapMaterial"]`, because their 3 branches each are declared inline rather than as exported consts.

- [ ] **Step 3: Extract the branches**

In `packages/protocol/src/commands.ts`, find the `z.discriminatedUnion` at `SpawnTarget` (around line 27) and lift each of its 3 inline object literals into an exported const above it, e.g.:

```ts
export const SpawnTargetMachine = z.object({ /* the existing inline branch, verbatim */ });
```

then reference them in the union: `z.discriminatedUnion("type", [SpawnTargetMachine, /* ... */])`.

Do the same for `ArchiveUnwrapMaterial` in `packages/protocol/src/relay.ts` (around line 815). Name each branch after its discriminant value. **Do not change any field, and do not change the discriminant** — this is a pure refactor; the emitted union must accept exactly what it accepted before.

- [ ] **Step 4: Confirm nothing changed semantically**

Run: `pnpm --filter @cadre/protocol exec vitest run`
Expected: every pre-existing protocol test still passes — this is the guard that the extraction was mechanical.

- [ ] **Step 5: Run the union test**

Run: `pnpm --filter @cadre/protocol exec vitest run schema/unions.test.ts`
Expected: PASS.

- [ ] **Step 6: Regenerate and commit**

```bash
pnpm --filter @cadre/protocol generate
git add packages/protocol/src/commands.ts packages/protocol/src/relay.ts packages/protocol/schema/
git commit -m "refactor(protocol): export union branches so every arm is a named \$def"
```

---

### Task 12: Document the artifact and its fences

**Files:**
- Create: `packages/protocol/schema/README.md`
- Modify: `packages/protocol/package.json`

- [ ] **Step 1: Write the README**

Create `packages/protocol/schema/README.md`:

```markdown
# Protocol JSON Schema artifact

zod in `../src` is the source of truth. This directory emits a language-neutral
description of it so non-TypeScript implementations do not hand-transcribe 120
message types. See `docs/superpowers/specs/2026-08-14-go-services-migration-architecture.md` §7.

## Regenerating

    pnpm --filter @cadre/protocol generate

Both artifacts are committed. `generated.test.ts` fails if they are stale, so a
zod change without a regenerate is caught in review.

## Two artifacts, one pass

| File | `additionalProperties` | Purpose |
|---|---|---|
| `generated/protocol.schema.json` | permissive | Runtime validation, TS and Go |
| `generated/protocol.codegen.schema.json` | `false` | Future struct generation only |

They differ by one emitter option. The permissive variant exists because zod
*strips* unknown keys while the emitter defaults to *rejecting* them — shipping
only the closed form would make a Go peer reject every message from a newer
TypeScript peer, breaking the additive-compatibility policy in `../src/binary.ts`.

## Why the emitter alone is not enough

`zod-to-json-schema` cannot see into a predicate closure, so it silently drops
constraints. Five fences keep the artifact honest:

| Fence | Catches |
|---|---|
| `fence.test.ts` | a new `.refine`/`.superRefine`/`.preprocess` with no schema rule |
| `strip.test.ts` | re-inverted unknown-key semantics |
| `determinism.test.ts` | order-dependent `$ref` anchoring that churns the artifact |
| `fuzz.test.ts` | any artifact/zod disagreement over 20k structured inputs |
| `vectors.test.ts` + `../go` | semantics no schema language expresses, in both languages |

## Known gaps, by design

- **`z.preprocess` (2 sites)** is not expressible and is *contradicted* by the raw
  artifact, which rejects the legacy `class` field the transform consumes. Any
  implementation must run `stateFromLegacyClass` (`../src/events.ts:209`) before
  validating. Covered by `vectors/session-state.json`.
- **`.default()` (20 sites)** emits as an annotation; no validator applies it.
  A consumer must apply defaults explicitly — notably `state: "dead"`.
- **`format` assertion is off by default** in draft 2020-12 for both ajv and
  santhosh-tekuri, so `date-time` is not enforced unless the vocabulary is enabled.
- **Doc comments do not travel.** `.describe()` is unused, so the JSDoc that
  constitutes the real specification stays in TypeScript. Read the source.
```

- [ ] **Step 2: Include the artifacts in the published package**

In `packages/protocol/package.json`, change `files`:

```json
  "files": ["dist", "schema/generated"],
```

- [ ] **Step 3: Verify the full package gate**

Run: `pnpm --filter @cadre/protocol test && pnpm --filter @cadre/protocol typecheck && pnpm --filter @cadre/protocol build`
Expected: all three pass.

- [ ] **Step 4: Verify the repo-wide gate**

Run: `pnpm -r typecheck`
Expected: PASS. Task 11 touched `src/`, so any consumer that imported an affected symbol would surface here.

- [ ] **Step 5: Commit**

```bash
git add packages/protocol/schema/README.md packages/protocol/package.json
git commit -m "docs(protocol): document the schema artifact and its fences"
```

---

## Self-Review

**Spec coverage (§7):**

| Spec requirement | Task |
|---|---|
| §7.1 pipeline, two artifacts one pass | 1, 3, 8 |
| §7.2 refinements as `if`/`then` | 4 |
| §7.3.1 fence test | 5 |
| §7.3.2 defaults | **Deferred to 2b** — recorded in Task 12's README and the plan's scope cut, since `ApplyDefaults` needs generated structs |
| §7.3.3 conformance vectors, both languages | 9, 10 |
| §7.3.4 strip-semantics fence | 3 |
| §7.3.5 determinism check | 6 |
| §7.3.6 differential fuzz gate | 7 |
| §7.5 finding 1 — no 2020-12 target | 1 (option), 2 (fence) |
| §7.5 finding 2 — `additionalProperties` inversion | 1, 3 |
| §7.5 finding 3 — deep `$ref` hoisting | 6 |
| §7.5 finding 4 — `preprocess` inverts | 9 (vectors), 12 (documented) |
| §7.6 santhosh-tekuri validator | 10 |
| §7.6 export 6 inline union branches | 11 |
| §7.6 `~emersion/go-jsonschema` unverified | **Out of scope** by the plan's scope cut — no struct generation in spec 1, so the unverified dependency is not taken on |

**Type consistency:** `collectSchemas()`, `emit(schemas, {variant})` returning `{artifact, failures}`, `Artifact = {$schema, $defs}`, `hoistDeepRefs(artifact)`, `buildArtifact(variant)`, `findConstraintSites(sources)` returning `ConstraintSite[]` — used identically in every task that references them. Vector shape `{schema, label, input, expect:{ok, output?}}` is identical in the TS and Go runners.

**Known rough edge, deliberately left in:** Task 10 Step 3 tells the implementer the first Go draft will not compile and shows the replacement. The santhosh-tekuri v6 API could not be verified from this machine (network egress blocked during measurement), so the step is written as a compile-then-fix loop rather than as code asserted to work. That is honest about what is known; every other code block in this plan is either measured or read from source.
