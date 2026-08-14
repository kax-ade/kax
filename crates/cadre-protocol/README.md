# `cadre-protocol`

Rust types for the CADRE wire protocol, **generated from the committed JSON Schema artifact**,
plus a conformance runner that reproduces the TypeScript verdicts from that artifact alone.

zod is the source of truth (`packages/protocol/src/*.ts`). This crate never reads it. It reads
`packages/protocol/schema/generated/protocol.codegen.schema.json` and
`protocol.schema.json`, which is the whole point: it is the **second** independent witness that
the artifact is language-neutral, after `packages/protocol/go/conformance_test.go`. A single
foreign consumer can agree with an artifact by accident — the same misreading baked into the
emitter and the reader — and only a second, independently written one makes that unlikely.

```sh
cargo test -p cadre-protocol                        # 28 tests: conformance, freshness, types, unit
cargo clippy -p cadre-protocol --all-targets        # clean, including -W clippy::pedantic
cargo run  -p cadre-protocol --bin generate         # rewrites src/generated.rs
```

## Generated, not hand-written

`src/generated.rs` is 5231 lines and **checked in**, produced by `src/codegen.rs` (which is
hand-written) from the two artifacts. `tests/generated_fresh.rs` re-runs the generator and
byte-compares, so a stale file fails the suite exactly as a stale artifact fails
`schema/generated.test.ts` on the TypeScript side. Editing `generated.rs` by hand also fails
there; the fix belongs in the generator, where it applies to all 299 types instead of one.

299 types from 279 `$defs`: the extra 20 are synthetic names for schemas the artifact declares
inline — property-level enums (`ApprovalResolvedDataDecision`), nested objects
(`AuthVerifyResponsePrincipal`), and the two inline arms of `McpServerConfig`. The naming is
`<Parent><Property>`, derived from the artifact's own structure.

Hand-written by necessity, and only here:

| File | Why it cannot be generated |
|---|---|
| `src/codegen.rs` | the generator |
| `src/legacy.rs` | the `z.preprocess` transform; **no** JSON Schema construct expresses it |
| `src/serde_support.rs` | two serde helpers for the two spellings of nullable |
| `tests/*` | the runners |

**Not `typify`/`schemafy`.** Two artifact-specific reasons. The unknown-key policy needs *both*
artifacts (below) and those crates read one. And the 12 `anyOf` unions have no `discriminator`,
so an off-the-shelf mapping is `#[serde(untagged)]` — which is measurably wrong here: untagged
tries arms in order and unknown keys are ignored for 219 of the 222 object types, so a
`session.detach` frame deserialises cleanly as `SessionAttach`, whose only extra field is
optional. On the 48-arm `ClientCommand` that is a mis-dispatch waiting to happen. The generator
emits what `schema/README.md` tells consumers to do instead: read the discriminant once and match
it, with the literals taken from the artifact.

## The unknown-field rule

serde ignores unknown fields unless told otherwise; zod picks a policy per schema. The rule
applied here is derived from the *pair* of artifacts, which between them record all three of
zod's policies:

| permissive | codegen | zod | this crate |
|---|---|---|---|
| `false` | `false` | `z.strictObject` (2 types) | `#[serde(deny_unknown_fields)]` |
| `true` | `false` | `.strip()`, zod's default (219 types) | serde's default: ignore, and **drop** |
| `true` | `true` | `z.passthrough()` (1 type) | `#[serde(flatten)] extra: BTreeMap<…>` |

Derivation, not preference. `schema/emit.ts` flips exactly one emitter option between the two
files, so the permissive artifact reports `additionalProperties: false` only where zod is
genuinely strict, and the codegen artifact reports `true` only where zod genuinely passes
through. Measured against the source: the two closed types are `AgentPtyTarget` and
`ShellPtyTarget` (`shell.ts:50,56`, the package's only `z.strictObject`s) and the one open type is
`SpawnArgs` (`binding.ts:263`, the only `.passthrough()`). A generator reading one file would have
to guess, and guessing `deny_unknown_fields` everywhere re-inverts the forward compatibility the
permissive artifact exists to preserve — a Rust peer would reject every message from a newer
TypeScript peer.

The 226 sites where the two artifacts differ are *all* `additionalProperties: true -> false`;
`codegen::lockstep` asserts that on every run and refuses to generate if anything else diverges,
because reading structure from one file and policy from the other is only sound while they agree.

**serde's default is a closer match to zod than Go's is.** `schema/README.md` gap 4 records that
zod *removes* an unknown key while `additionalProperties: true` merely tolerates it, so a Go peer
round-tripping a `map[string]any` echoes it back out. Deserialising into one of these structs
drops it. `tests/conformance.rs` measures that on the one schema whose vectors assert absence, and
`tests/generated_types.rs` measures all three policies directly.

## The two `z.preprocess` sites: validated, not skipped

`stateFromLegacyClass` (`events.ts:209`) maps a pre-`state` peer's legacy `class` onto `state`.
No JSON Schema construct expresses it, so the Go runner **skips** the 15 corpus vectors whose
verdict depends on it, counts the skip and logs it. This crate hand-ports the transform
(`src/legacy.rs`) and runs all 35 vectors: migrate, then validate, then deserialise — the order
gap 1 spells out, and getting it wrong reproduces the bug the transform exists to prevent.

Two things that only a runner with the transform can measure, and both are asserted:

- **The derived `state` is correct**, not merely tolerated. The permissive artifact accepts every
  legacy row and derives nothing, so its green is compatible with having done nothing at all; the
  corpus's `expect.output.state` is checked against the value the generated `SessionSummary`
  parses to, defaults applied.
- **The row the closed artifact rejected now passes it.** The corpus holds 11 accepted rows
  carrying a legacy `class`; the codegen artifact refuses every one of them (`class` is an
  additional property) and accepts every one after the pipeline has run. For the 8 where the
  migration actually fires that is the transform's doing; for the 3 that carry an explicit
  `state` the transform declines and it is strip's — see finding 1.

`RegistrySession` (`relay.ts:69`) is the second site. It has no vectors yet, so its transform is
ported and unit-tested but not corpus-verified — and it is named in `TRANSFORM_DEPENDENT` so that
adding vectors cannot silently route them down the direct path.

## Findings

Things measured while building this that are worth someone else's attention.

1. **Gap 1's description of the transform is incomplete.** `schema/README.md` says the preprocess
   maps `class` onto `state` "and drops `class`". For three of the fifteen vectors it drops
   nothing: the transform bails out when `state` is already present, so a row carrying both an
   explicit `state` and a legacy `class` keeps `class` through validation, and it is zod's
   ordinary *strip* — after validation, at the object parse — that removes it. Those three
   vectors satisfy `absent: ["class"]` via strip, not via the migration. The pipeline that
   reconciles the two artifacts is therefore **preprocess then strip**, and
   `the_migration_is_what_reconciles_the_two_artifacts` asserts the two branches separately.
2. **A duplicated JSON key is a divergence nobody covers.** `JSON.parse` (so zod) takes the last
   value, and a JSON Schema validator sees whatever the parser produced — but serde's derived
   `Deserialize` rejects `{"x":1,"x":2}` with `duplicate field`. So a peer that duplicates a key
   is accepted by TypeScript and refused by Rust. It is in the safe direction (Rust refuses
   rather than misreads) and no vector covers it.
3. **Nullability needs more than `Option<T>`, in both directions.** serde treats a missing
   `Option` field as `None` and an explicit `null` as `None` too, so the obvious mapping loses
   information at both ends. Required-and-nullable (`AuthKeyInfo.revokedAt`,
   `DeviceInfo.revokedAt`, `Turn.holder`, `Turn.expiresAt`) would stop being required — a peer
   that omits `revokedAt` is not saying "not revoked". Optional-and-nullable
   (`EnrollMachineWithKeyResponse.membership`, `WorkspaceArchiveSettingsRequest.orgRecoveryPublicKey`,
   both `.nullable().optional()`) would collapse `null` into absent, and zod keeps those apart in
   its parse output — so a Rust peer would rewrite a peer's explicit `null` into an omitted key on
   the way back out. Handled with two `deserialize_with` helpers and `Option<Option<T>>`; the
   behaviour of every spelling is pinned in `src/serde_support.rs`.
   *Found by the Codex review pass, not by a test.*
4. **The types are looser than the schema about `null` for optional fields, deliberately.** A
   non-nullable optional field is `Option<T>`, and serde reads `"field": null` as `None` where
   both zod and the artifact reject a present-but-null value. This is the same class as
   `minLength` not being enforced by `String`: the artifact is the validator, and the documented
   order is validate-then-deserialise. It is worth knowing about for code that deserialises
   without validating first, which this crate's own runner never does.
5. **A non-string discriminant must not be read as an absent one.** `McpServerConfig`'s `stdio`
   arm does not require `type`, so it is the fallback for an untagged value; folding
   `"type": null` into the same "no tag" case dispatched a value *both* schema arms reject into a
   struct that accepted it. The generated dispatchers now distinguish absent from
   present-but-not-a-string. The corpus does not reach `McpServerConfig`, so no vector would ever
   have caught this. *Found by the Codex review pass.*
6. **`jsonschema::validator_map_for` silently omits subschemas that fail to compile**, which is
   exactly the failure `every_def_compiles` exists to catch. The test therefore asserts *presence*
   of all 279 `$defs` pointers by name rather than the absence of an error.
7. **No Go-style cache trap, verified rather than assumed.** Cargo has no test-result cache and
   both inputs are read at run time (not `include_str!`), so a corpus or artifact edit turns
   `cargo test` red with no rebuild and no `-count=1`. Confirmed by mutating each and watching it
   fail.
8. **The corpus reaches 5 of 279 `$defs`.** Everything this crate says about the other 274 is
   "they compile and they generate types", which is what `every_def_compiles` and the generator's
   keyword allowlist assert — and no more than that. The gaps in `schema/README.md` (`format` not
   asserted, `minLength` counted in code points rather than UTF-16 units, alias distinctions lost,
   doc comments absent) apply here unchanged; this crate closes gap 1 and half of gap 4, for one
   schema each, and nothing else.

## What is not here

The artifact describes JSON message *shapes*. Binary framing (`src/binary.ts`), the version
handshake (`src/version.ts`) and the ~30 exported helper predicates that decide roles, capability
matching and rebind tiers have no representation in it, so they have none here either. An
implementation built from this crate alone validates messages correctly and still cannot talk to a
TypeScript peer.

`jsonschema` is a **dev-dependency**: validation happens in the tests, and the shipped crate is
types plus one transform. Making it a real dependency would mean embedding the 135 KB artifact in
every binary, which is the wrong trade for a port whose stated purpose is footprint. Nothing about
the design prevents adding a `validate` feature later.
