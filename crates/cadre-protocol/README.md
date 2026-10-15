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
cargo test -p cadre-protocol                        # 85 tests: conformance, freshness, types, unit
cargo clippy -p cadre-protocol --all-targets        # clean, including -W clippy::pedantic
cargo run  -p cadre-protocol --bin generate         # rewrites src/generated.rs
```

## Generated, not hand-written

`src/generated.rs` is **checked in**, produced by `src/codegen.rs` (which is
hand-written) from the two artifacts. `tests/generated_fresh.rs` re-runs the generator and
byte-compares, so a stale file fails the suite exactly as a stale artifact fails
`schema/generated.test.ts` on the TypeScript side. Editing `generated.rs` by hand also fails
there; the fix belongs in the generator, where it applies to every generated type instead of one.

There are more types than `$defs`: the extra ones are synthetic names for schemas the artifact declares
inline — property-level enums (`ApprovalResolvedDataDecision`), nested objects
(`AuthVerifyResponsePrincipal`), and the two inline arms of `McpServerConfig`. The naming is
`<Parent><Property>`, derived from the artifact's own structure.

Hand-written by necessity, and only here:

| File | Why it cannot be generated |
|---|---|
| `src/codegen.rs` | the generator |
| `src/legacy.rs` | the `z.preprocess` transform; **no** JSON Schema construct expresses it |
| `src/binding.rs` | `binding.ts`'s arithmetic and tables — rebind tiers, the per-vendor mode table, the reserved vendor-flag namespace, endpoint redaction. A schema describes a message's shape and has nowhere to put "`-r<uuid>` is `--resume`". Its *schemas* are generated like everything else and are not redefined there |
| `src/serde_support.rs` | three serde helpers; `Option<T>` gets three of the four presence x nullness cells wrong |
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

`stateFromLegacyClass` (`events.ts:219`) maps a pre-`state` peer's legacy `class` onto `state`.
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

`RegistrySession` (`relay.ts:127`) is the second site. It has no vectors yet, so its transform is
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
3. **`Option<T>` is wrong for three of the four presence x nullness cells.** serde treats a
   missing `Option` field as `None` and an explicit `null` as `None` too, so the obvious mapping
   loses information at both ends, and each cell loses something different:

   | in `required` | `.nullable()` | sites | what `Option<T>` alone does | fix |
   |---|---|---|---|---|
   | yes | no | most | correct | `T` |
   | yes | yes | 9 | stops being required | `required_nullable` |
   | no | yes | 2 | collapses `null` into absent | `nullable_optional`, `Option<Option<T>>` |
   | no | no | 186 | accepts a `null` both zod and the artifact reject | `optional_non_null` |

   A peer that omits `revokedAt` is not saying "not revoked"; zod keeps an explicit `null` and an
   absent key apart in its parse output, so collapsing them rewrites a peer's message on the way
   back out. The behaviour of every spelling is pinned in `src/serde_support.rs` and measured on
   real generated types in `tests/generated_types.rs`.
   *Rows 2 and 3 found by the first Codex review pass, row 4 by the second.*
4. **"Validate first" does not contain a type that is looser than the schema.** Row 4 above was
   documented as a deliberate gap of the same class as `minLength` not being enforced by
   `String`. It is not that class. The type system here already rejects `{"model": 7}` for a
   string field, so `null` was the one *wrong type* that got through — an accident of `Option`'s
   serde semantics, not a decision to leave constraints to the validator. And the containment
   argument had no floor under it: `jsonschema` is a dev-dependency, so a consumer of this crate
   has no validator to run *from this crate* and will reach for `from_value` directly. Closed
   with `optional_non_null`, at a cost of one attribute on 186 fields.
   The two `z.unknown()` sites keep accepting `null`, because for a `{}` schema `null` is a value
   — which is the difference between "reject null" and "deserialise the declared type".
5. **A non-string discriminant must not be read as an absent one.** `McpServerConfig`'s `stdio`
   arm does not require `type`, so it is the fallback for an untagged value; folding
   `"type": null` into the same "no tag" case dispatched a value *both* schema arms reject into a
   struct that accepted it. The generated dispatchers now distinguish absent from
   present-but-not-a-string. The corpus does not reach `McpServerConfig`, so no vector would ever
   have caught this. *Found by the Codex review pass.*
6. **`jsonschema::validator_map_for` silently omits subschemas that fail to compile**, which is
   exactly the failure `every_def_compiles` exists to catch. The test therefore asserts *presence*
   of every `$defs` pointer by name rather than the absence of an error.
7. **No Go-style cache trap, verified rather than assumed.** Cargo has no test-result cache and
   both inputs are read at run time (not `include_str!`), so a corpus or artifact edit turns
   `cargo test` red with no rebuild and no `-count=1`. Confirmed by mutating each and watching it
   fail.
8. **The corpus reaches a short, enumerated list of `$defs`** — named in `WANT_DIRECT` and its
   sibling lists in `tests/conformance.rs`, and counted against the artifact's own total by
   `schema/vectors.test.ts`, which is the one place that ratio is fenced rather than asserted in
   prose. Everything this crate says about the rest is
   "they compile and they generate types", which is what `every_def_compiles` and the generator's
   keyword allowlist assert — and no more than that. The gaps in `schema/README.md` (`format` not
   asserted, `minLength` counted in code points rather than UTF-16 units, alias distinctions lost,
   doc comments absent) apply here unchanged; this crate closes gap 1 and half of gap 4, for one
   schema each, and nothing else.
   Corpus vectors cannot be invented here — they are the TypeScript's oracle — but the
   *representations* those types share can be asserted on one type each, which is what
   `tests/generated_types.rs` now does: dispatch, dispatch inside a `Vec`, the three unknown-key
   policies, and all four rows of finding 3's table.

   Two vectors — both on `PtyOutput`, and both named in `WANT_REJECTED` — carry an expectation the
   corpus could not previously state: **this crate is the only runner that can refuse an input the
   artifact admits**, so `expect.rejectedBy` names it (`rust-serde`) and gives a substring its
   refusal must contain. Both cases are `serde`'s
   derive being stricter than every validator — `duplicate field` where RFC 8259 leaves the answer
   open and `JSON.parse` takes last-wins, and 2^63 not fitting the `i64` an `integer` renders as.
   `check_rejected_by` in `tests/conformance.rs` also asserts the *reason*, and that the same
   payload's last-wins value goes through, because "the deserialiser errored" is otherwise
   satisfied by an unreadable document.
9. **A closed list of keyword *names* is not a closed list of constructs.** `enum` and `const` are
   both on the generator's allowlist, and both carried a value it had no rendering for.
   `{"type": "integer", "enum": [1, 2]}` emitted `i64` — the enum constraint dropped in silence,
   a type that accepts `3` — and *any* non-string `const` emitted `String`, so
   `{"const": 1}` produced a field that cannot hold the one value the artifact permits. Neither is
   reachable from the artifact today (measured: 0 non-string `enum`/`const` sites in either file,
   because every one is a `z.literal("…")` or a string `z.enum`), so this is a fence against a
   future `z.literal(1)` rather than a live bug — but it was a *silent* hole in the one mechanism
   the crate documentation calls closed. Both now stop the generator.
   *Found by the Codex review pass.*
10. **A union arm's variant name is not covered by the declaration-name collision check.**
    `Generator::insert` catches two arms whose *structs* would collide, which is every
    inline/inline pair. It cannot see the enum's variant list, and a `$ref` arm's variant is the
    target's own ident while an inline arm's is only the pascalised literal — so a union mixing
    `{"$ref": "#/$defs/SessionSpawn"}` with an inline arm tagged `session.spawn` emitted two
    variants called `SessionSpawn` with different payload types, no error, and a `generated.rs`
    that does not compile. The freshness gate cannot catch it either: the file it byte-compares
    against is the broken one. No union in the artifact mixes `$ref` and inline arms today, so
    again a fence rather than a live bug. Codex's report gave `["a-b", "ab"]` as the trigger,
    which does *not* collide — `pascal` splits on the hyphen and yields `AB` and `Ab` — and that
    pair is caught by `insert` regardless; the reachable route is the `$ref`/inline mix.

## What is not here

The artifact describes JSON message *shapes*. Binary framing (`src/binary.ts`), the version
handshake (`src/version.ts`) and the ~30 exported helper predicates that decide roles and
capability matching have no representation in it, so they have none here either. An
implementation built from this crate alone validates messages correctly and still cannot talk to a
TypeScript peer.

`binding.ts`'s share of those predicates is the **one exception**, and it is hand-ported for a
reason worth stating: `cadre-daemon`'s `session.spawn` could not refuse a `--session-id` smuggled
through `args.cliArgs` while the table that decides it existed only in TypeScript, and that is a
security fence rather than a convenience. `src/binding.rs` carries it, with the same
second-implementation exposure `src/legacy.rs` records — a flag added to `RESERVED_CLI_FLAGS` in
zod and not here is invisible to every test in this repo.

`jsonschema` is a **dev-dependency**: validation happens in the tests, and the shipped crate is
types plus one transform. Making it a real dependency would mean embedding the 135 KB artifact in
every binary, which is the wrong trade for a port whose stated purpose is footprint. Nothing about
the design prevents adding a `validate` feature later.
