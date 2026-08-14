# The protocol JSON Schema artifact

**zod is the source of truth.** `../src/*.ts` is where the wire protocol is *defined*; this
directory only emits a *description* of it for consumers that cannot run TypeScript. Nothing
in `generated/` is authored by hand; the only hand-written *content* here is
`refinements.json` (4 rules) and the conformance corpus (everything else is the emitter and
its fences). If this document and the zod source disagree, the zod source wins and this
document is a bug.

**The artifact is not the protocol.** It describes the shape of JSON messages and nothing
else. Binary framing (`../src/binary.ts`), the version handshake
(`../src/version.ts`), and the ~30 exported helper predicates that decide roles, capability
matching and rebind tiers (13 in `../src/binding.ts`, 4 in `../src/version.ts`, 4 in
`../src/shell.ts`, the rest in `envelope.ts` / `events.ts` / `paths.ts` / `pty.ts`) are all
protocol behaviour with no representation in the artifact and no coverage in the corpus. An
implementation built from this directory alone validates messages correctly and still cannot
talk to a TypeScript peer.

Design: [DESIGN.md §8](../../../DESIGN.md), and
[the Go services migration architecture §7](../../../docs/superpowers/specs/2026-08-14-go-services-migration-architecture.md)
for why the artifact exists and what it is for.

## Regenerating

```sh
pnpm --filter @cadre/protocol generate   # writes both files in generated/
pnpm --filter @cadre/protocol test       # vitest, then `go test -count=1 ./...`
```

Both artifacts are **committed**, and `generated.test.ts` byte-compares each against a fresh
build. So a zod change without a regenerate turns the suite red in CI and in review, rather
than merging an artifact that describes last week's protocol. (There is no `prepack` hook, so
the guarantee is "a stale artifact fails the gate", not "a stale artifact cannot be
published".) The files are pinned to LF in `.gitattributes` because the comparison is on
bytes.

The freshness test is also a *loader-agreement* check: `pnpm generate` runs under tsx and the
tests run under vitest, and the two enumerate the barrel in different orders. A fresh build
under one loader matching bytes committed by the other is what makes the determinism claim
below true of the file rather than only of an in-memory object.

`files` in `package.json` ships `schema/generated` alongside `dist`, so a consumer of the
published package gets both artifacts as files under `schema/generated/`. They are **not**
subpath exports — the `exports` map declares only the package root — so a consumer resolves
the package entry point and reads the file relative to the package directory, rather than
importing the path directly. The tarball carries `dist` and the two JSON files and nothing
else: this README, the corpus and the fences stay in the repository, so anyone working from
the published artifact alone gets none of the warnings below.

## Why two artifacts

| File | `additionalProperties` | For |
|---|---|---|
| `generated/protocol.schema.json` | `true` (except 2) | **validating traffic** — TS and Go at runtime |
| `generated/protocol.codegen.schema.json` | `false` | **struct generation only** |

They are produced in one pass from one reading of the barrel (`generate.ts` collects once),
and differ by exactly one emitter option: `removeAdditionalStrategy`.

The permissive one has to exist because **zod *strips* unknown keys while the emitter's
default is to *reject* them.** There is no `.strict()` in the source, yet `zod-to-json-schema`
writes `additionalProperties: false` for every plain `z.object` — which inverts the policy the
whole protocol rests on. Ship only the closed form and a Go peer rejects every message from a
newer TypeScript peer, i.e. additive forward compatibility is gone. `strip.test.ts` measures
both halves of that equivalence, and pins the only two schemas that legitimately stay closed:
`AgentPtyTarget` and `ShellPtyTarget`, the package's only `z.strictObject`s.

The codegen artifact stays closed for the opposite reason: `~emersion/go-jsonschema` only
generates structs for objects with `additionalProperties: false`. It is **not** for validating
anything. Validating real traffic against it rejects legitimate messages — see gap 1.

## The pipeline

| Module | Role |
|---|---|
| `emit.ts` | `collectSchemas()` reads the barrel; `emit()` converts and splices `refinements.json` in |
| `refinements.json` | the 4 cross-field rules, hand-written as draft 2020-12 `if`/`then`/`else` |
| `hoist.ts` | `canonicalAliases()` + `hoistDeepRefs()` — makes the artifact order-independent |
| `build.ts` | `buildArtifact(variant)`, `serialise()`, and the pinned `VARIANTS` list |
| `generate.ts` | the only module that writes to disk |
| `testing.ts` | `compileArtifact()` / `validatorFor()` — the ajv 2020 harness the fences share |
| `fence.ts` | `findConstraintSites()` — textual scan of the zod sources for constraint sites |
| `vectors/*.json` | 35 conformance vectors, executed by both runners |
| `go/conformance_test.go` | the Go runner (`go test -count=1`; see its package comment for why) |

**What the 279 `$defs` are, and which ones you dispatch on.** 270 are the barrel's exported
zod schemas, one `$def` per export name. The other 9 are synthetic: `Shared_*` (`Shared_cols`,
`Shared_nonce`, `Shared_fenceEpoch`, …) are shared property leaves hoisted out of whichever
`$def` the emitter happened to see first — they are not protocol types and no message is ever
validated against one. Nothing in the artifact says which `$defs` are wire entry points: the
top-level envelopes are `ClientCommand` (client → daemon), `DaemonEvent` (daemon → client),
`UplinkMessage` (daemon → relay), `RegistryEvent` (relay → subscribers), `RoomRequest`
(client → relay), and `RelayFrame` (peer → peer through the relay); every other object is
reached through them or is an HTTP request/response DTO. The 10 discriminated
unions emit as `anyOf` with **no `discriminator` and no `oneOf`**, so a consumer must dispatch
on the discriminant field itself (`type`, `kind` or `status`) rather than trying branches:
`anyOf` does not require uniqueness, so try-each is both slow on the 48-arm `ClientCommand`
and capable of selecting a wrong branch.

Two emitter choices worth knowing before you touch it: the target is `jsonSchema7` with
`$schema` rewritten to 2020-12 (the `jsonSchema2019-09` target emits the draft-4 boolean form
of `exclusiveMinimum` at 11 sites, which ajv 2020 refuses to load), and the 4 zod
`.refine`/`.superRefine` predicates are invisible to any emitter, so they are spliced back in
from `refinements.json`.

## The fences

Eleven test files, each guarding one class of silent loss.
`pnpm --filter @cadre/protocol test` runs all of them.

- **`emit.test.ts`** — census: 270 exported zod schemas found, 270 `$defs` emitted pre-hoist
  (the committed artifact has 279 — see above), 0 conversion failures. Catches a schema that
  stopped converting, or stopped being exported.
- **`compile.test.ts`** — the whole artifact loads under `ajv/dist/2020` with `strict: true`
  and every `$def` resolves individually. Catches an emitter-target regression and a broken
  intra-artifact `$ref` graph.
- **`strip.test.ts`** — unknown-key semantics: exactly two `$defs` stay closed in the
  permissive artifact, an unknown field is accepted by zod *and* by the artifact, and the
  codegen artifact stays closed. Catches a re-inversion of forward compatibility.
- **`refinements.test.ts`** — 22 cases across the 4 spliced rules, cross-checked three ways
  (expected vs ajv vs zod). Catches a rule that drifts from its predicate.
- **`fence.test.ts`** — constraint fence: every `.refine` / `.superRefine` / `z.preprocess`
  site in `../src` is either keyed in `refinements.json` or listed as explicitly unportable.
  Catches a *new* constraint landing with no schema equivalent and nobody noticing.
- **`determinism.test.ts`** — no `$ref` points into another `$def`'s properties, and the
  artifact serialises to identical bytes under reversed, sorted and rotated export order.
  Catches the deep-`$ref` anchoring that otherwise churns unrelated `$defs` when one export
  is added.
- **`fuzz.test.ts`** — 20,000 seeded structured inputs over 4 refinement targets, 0
  ajv-vs-zod divergences, checked against both the emitted and the hoisted shape, and each
  target must accept at least one input. Catches a rule that is subtly wrong, and — via the
  acceptance floor — a target that agrees vacuously because nothing ever validated.
- **`unions.test.ts`** — all 10 discriminated unions, *discovered from the barrel* rather
  than listed, emit `$ref`-only members. Catches an arm written as an anonymous object
  literal, which emits inline and gives a struct generator no name to use.
- **`generated.test.ts`** — both committed artifacts are byte-identical to a fresh build, and
  `VARIANTS` is pinned against a literal. Catches a stale artifact and a shrunken gate.
- **`vectors.test.ts`** — the 35-vector corpus executed against zod: verdict, asserted parsed
  output, asserted absent keys, pinned per-file counts, no duplicate labels, an empty corpus
  directory is an error, and the legacy-migration divergence of gap 1 is asserted rather than
  described.
- **`go/conformance_test.go`** — the portability claim: a validator in a language that has
  never seen the zod source compiles all 279 `$defs` and reproduces 20 of the 35 verdicts from
  the artifact alone. The other 15 are transform-dependent (gap 1) and are skipped, counted,
  and logged. The floors are only `ran > 0` and `skipped > 0`: they catch a runner that has
  stopped validating anything and a skip list that has gone stale, but **not** a drift from
  20/15 to 1/34 — the Go side's count is not pinned the way `vectors.test.ts` pins the
  corpus's.

## Known gaps, by design

This is the important section. Everything below is measured, and every item is a way to build
a second implementation that passes the artifact and is still wrong.

1. **`z.preprocess` (2 sites) is not expressible, and the codegen artifact actively
   contradicts it.** `stateFromLegacyClass` (`../src/events.ts:209`, used by `SessionSummary`
   at `events.ts:233` and `RegistrySession` at `relay.ts:69`) maps a pre-`state` peer's legacy
   `class` field onto `state` and drops `class`. It must run **before** validation. The two
   artifacts fail to express it in *opposite* directions, which is the trap: the codegen
   artifact **rejects** every legacy row (`additionalProperties: false`), while the permissive
   artifact **accepts** it and derives nothing —
   `{…, class: "human-started", status: "running"}` validates green, and an implementer who
   concludes no transform is needed then reports `dead` for a live human-started session.
   Covered by `vectors/session-state.json`, whose 15 vectors assert the derived `state` and
   the dropped `class`; `vectors.test.ts` asserts the divergence itself, so if either artifact
   ever agrees with zod here the corpus's reason to exist is gone and the test says so. Note
   that these are exactly the 15 vectors the Go runner **skips**, so today no Go code checks
   this — the vectors describe the obligation, they do not yet verify a Go implementation of it.

   **The order is preprocess → validate → apply defaults, and getting it wrong reproduces the
   bug the transform exists to prevent.** The preprocess bails out if `state` is already
   present (`events.ts:209`, `relay.ts:69`: `if (row.state !== undefined || row.class ===
   undefined) return value`). So a consumer that applies the `state: "dead"` default *first*
   makes the field present, the migration declines to run, and a live human-started session is
   reported `dead` — with every validator still green.

2. **`.default()` (20 sites) is annotation-only.** The values *are* in the artifact as
   `default`, but `default` asserts nothing and no validator applies it — ajv here does not,
   and neither does the Go validator. A consumer must apply defaults explicitly (this is what
   a generated `ApplyDefaults` is for). `SessionSummary.state` → `"dead"` is the one with real
   consequences, and it is a deliberate reversal: a peer that reports no state must not be
   assumed alive, so a Go peer that skips defaults sees `""` and treats an unknown session as
   neither. `vectors/session-state.json` covers `state` and `name`; the other 18 are visible
   in the artifact but unfenced.

3. **`format` is not asserted — the largest remaining artifact/zod gap.** Draft 2020-12 makes
   `format` an annotation by default, and neither ajv (see the `FORMATS` allowlist in
   `testing.ts` and why it is an allowlist rather than `ajv-formats`) nor
   `santhosh-tekuri/jsonschema/v6` asserts it unless opted in. Measured:
   `startedAt: "hello"` **passes** the artifact and **fails** zod. All 5 sites are affected:
   `Timestamp` (`date-time`) — which is every timestamp on the wire —
   `ArchiveChunkEntry.getUrl` and `ChunkRegisterResponse.putUrl` (`uri`), and
   `LoginRequest.email` / `RegisterRequest.email` (`email`). The rest of zod's string and
   number constraints *do* travel and *are* enforced (133 `minLength`, 36 `minimum`, 11
   `exclusiveMinimum`, 7 `maxLength`, 4 `pattern`, 3 `minItems`), and a future `.url()` or
   `.datetime()` joins this gap silently. Turning assertion on in one runner only would make
   the two runners disagree by construction, which is why neither does it today.

   **And turning it on is not a fix, because `format` is looser than the zod it came from.**
   `Timestamp` is `z.string().datetime({ offset: true })`, which is a specific grammar, not
   "any RFC 3339-ish string". Measured against zod: `"2026-01-01T00:00:00Z"` and
   `"2026-01-01T00:00:00+01:00"` are accepted by both; `"2026-01-01 00:00:00Z"` (space
   separator) and `"2026-01-01T00:00:00"` (no offset) are **rejected by zod** and accepted by
   the artifact. A `date-time` checker fixes the first class of divergence and says nothing
   about the second, and the same applies to `email` and `uri` versus zod's `.email()`/`.url()`
   lexical rules. There are no boundary vectors for any of this yet.

   **`minLength`/`maxLength` count differently in the two engines.** JavaScript — so zod —
   measures `String.prototype.length`, in UTF-16 code units; JSON Schema measures Unicode code
   points. Measured: a `TerminalId` (`z.string().min(1).max(128)`) of 100 astral characters is
   200 code units and 100 code points, so **zod rejects it and the artifact accepts it**. This
   affects every string bound where astral input is possible — the 7 `maxLength` sites most
   sharply — and no fence covers it.

4. **Strip is unstateable.** The permissive artifact says `additionalProperties: true`, which
   is the closest JSON Schema gets to zod's behaviour — but zod *removes* unknown keys, and
   "tolerate" is not "remove". A Go peer that round-trips a message will echo back fields a
   TypeScript peer would have dropped. No schema keyword expresses this; only the corpus's
   `absent` assertions do, and they cover one schema.

5. **Alias distinctions disappear from every reference.** `canonicalAliases` groups exports
   that are the *same zod instance* — today `RedeemableRole` = `AuthKeyRole` and
   `RecoveryWrapPostRequest` = `RecoveryWrapEntry` — and rewrites every `$ref` to cite the
   lexicographically smallest name in the group, so the artifact is stable under export
   reordering. Both names still appear in `$defs` with identical bodies, but no `$ref`
   anywhere cites `RedeemableRole` or `RecoveryWrapPostRequest`. A generator therefore emits
   two structurally identical types and cannot tell they are one type; the names in the
   artifact's reference graph are not always the names the TypeScript source uses at that
   site. Harmless for validation, mildly confusing for codegen.

6. **Doc comments do not travel.** `.describe()` is used 0 times, so the artifact carries 0
   `description` keywords. The JSDoc in `../src/*.ts` is not decoration — it is where the
   *why* of nearly every optional field, default and refusal is recorded, and a good deal of
   it is load-bearing protocol semantics (which party may send what, what a default's absence
   means, why a field is optional). None of it is in the artifact. **Read the source.**

Plus everything named at the top of this document: framing, the version handshake, and the
helper predicates. None of it is here, and the corpus does not cover it.

## The direction of the residual gap

The invariant the fences are built around is one-directional: **nothing zod accepts should be
rejected by the permissive artifact.** Gaps 2-5 are all the converse — the artifact accepting
what zod rejects or transforms — and no measurement in this repository has found a case in the
first direction.

Be precise about how strongly that is established, because it is weaker than "proven". What is
actually measured is: the strip fence covers unknown-key semantics across all 270 schemas; the
differential fuzz covers 4 refinement targets over 20,000 inputs; the corpus covers 5 schemas;
and `compile.test.ts` plus the Go runner cover loadability of all 279 `$defs`. Nothing compares
all 270 zod parsers against all 279 definitions over arbitrary input, so the invariant is a
well-fenced expectation rather than an exhaustive result.

The asymmetry is the *forward-compatible* direction, not a generally safe one. Being no
stricter than the protocol means a second implementation cannot refuse legitimate traffic from
a TypeScript peer, which is the failure that breaks a deployment outright. But accepting what
zod rejects has its own costs: an unenforced `date-time` reaches a Go time parser that fails
later and further from the cause, an unapplied default misclassifies a live session as dead, and
tolerated-but-not-stripped keys travel back out across a trust boundary a TypeScript peer would
have closed.

So the artifact is **not yet a substitute for zod**. What closes the remainder is the
conformance corpus, and it closes it only for the 5 schemas and 35 cases that exist — with 15
of those 35 not yet executed by any Go code.
