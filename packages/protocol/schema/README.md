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
and differ in one thing: the `additionalProperties` `emit.ts` writes on a strip-mode object.

The permissive one has to exist because **zod *strips* unknown keys, and the closed form
*rejects* them.** There is no `.strict()` in the source, yet a strip-mode `z.object` emitted as
`additionalProperties: false` — what `zod-to-json-schema` wrote by default, and what zod 4's own
`toJSONSchema` writes for `io: "output"` — inverts the policy the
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
| `emit.ts` | `collectSchemas()` reads the barrel; `emit()` converts, splices `refinements.json` in, and marks each `openEnum` with `x-open-enum` |
| `refinements.json` | the 4 cross-field rules, hand-written as draft 2020-12 `if`/`then`/`else` |
| `hoist.ts` | `canonicalAliases()` + `hoistDeepRefs()` — makes the artifact order-independent |
| `build.ts` | `buildArtifact(variant)`, `serialise()`, and the pinned `VARIANTS` list |
| `generate.ts` | the only module that writes to disk |
| `testing.ts` | `compileArtifact()` / `validatorFor()` — the ajv 2020 harness the fences share |
| `fence.ts` | `findConstraintSites()` — textual scan of the zod sources for constraint sites |
| `vectors/*.json` | 90 conformance vectors over 20 schemas, executed by all three runners |
| `go/conformance_test.go` | the Go runner (`go test -count=1`; see its package comment for why) |
| `../../../crates/cadre-protocol` | the Rust runner, over generated types as well as the artifact |

**What the 669 `$defs` are, and which ones you dispatch on.** 669 are the barrel's exported
zod schemas, one `$def` per export name, and that is all of them. (Before the zod 4 migration
there were 12 more, synthetic `Shared_*` leaves hoisted out of `zod-to-json-schema`'s deep
`$ref`s. zod 4 inlines a reused leaf, so `hoistDeepRefs` finds nothing to hoist and they are
gone; they were never protocol types.) Nothing in the artifact says which `$defs` are wire entry points: the
top-level envelopes are `ClientCommand` (client → daemon), `DaemonEvent` (daemon → client),
`UplinkMessage` (daemon → relay), `RegistryEvent` (relay → subscribers), `RoomRequest`
(client → relay), and `RelayFrame` (peer → peer through the relay); every other object is
reached through them or is an HTTP request/response DTO. The 13 discriminated
unions emit as `anyOf` with **no `discriminator` and no `oneOf`**, so a consumer must dispatch
on the discriminant field itself (`type`, `kind` or `status`) rather than trying branches:
`anyOf` does not require uniqueness, so try-each is both slow on the 98-arm `ClientCommand`
and capable of selecting a wrong branch.

Two emitter choices worth knowing before you touch it. The emitter is zod 4's own
`z.toJSONSchema` over a registry of the exports, targeting draft 2020-12, and its output is
**normalised back to the shapes the old `zod-to-json-schema` artifact had** — `anyOf` rather
than `oneOf` for a discriminated union, no `propertyNames` on a string-keyed record, no
built-in regex beside `format: "email"`/`"date-time"`, `format: "uri"` on a `.url()`, and
`anyOf: [{"not": {}}, X]` for a `$def` that is `X.optional()` — because the Rust generator, the
Go runner and these fences were all built against those shapes. `convert()` in `emit.ts` lists
each rewrite and what it undoes. And the 4 zod `.refine`/`.superRefine` predicates are invisible
to any emitter, so they are spliced back in from `refinements.json`.

## What the corpus is for, and what its coverage number means

**The corpus decides verdicts for 20 of the 669 `$defs`, in 90 vectors.** Read that as a
statement about *mechanisms*, not about breadth, because breadth is not what it is for. A
conformance suite over 669 definitions would be a second copy of the schema, maintained by hand,
and the schema is already checked against itself by the fences below. What the artifact cannot do
is settle the cases where **two implementations that both satisfy it still answer differently** —
and those are finite, enumerable, and the only thing a vector buys.

So the selection rule is: *a vector exists for a divergence mechanism, and the `$def` chosen is
whichever carries that mechanism most plainly.* Nine mechanisms have vectors today, one file each
where the file name is the mechanism:

| File | Mechanism | Where the three could disagree |
|---|---|---|
| `refinements.json` | cross-field rules | they live in `.refine()` closures no emitter sees; spliced in as `if`/`then`/`else` |
| `session-state.json` | `z.preprocess` (gap 1) | one artifact rejects every legacy row, the other accepts it and derives nothing |
| `path-style.json` | `.catch()` (gap 7) | zod absorbs an unreadable enum, both artifacts refuse the message |
| `open-enum.json` | `x-open-enum` | an unknown member must be *preserved*, and the marker must not have become a constraint |
| `numbers.json` | integer width | JS doubles, Go's `json.Number`, Rust's `i64` narrow one JSON type three ways; the safe-integer `maximum` is where they now agree to stop |
| `nullability.json` | presence x nullness | `undefined`/`null`, a Go pointer, and serde's `Option` conflating absent with `null` |
| `base64.json` | `pattern` | three regex engines, and JSON Schema's `pattern` is unanchored by default |
| `unions.json` | discriminated dispatch | `anyOf` names no discriminant; serde's own union modes get it wrong in both directions |
| `duplicate-keys.json` | RFC 8259's unspecified duplicate | last-wins to two readers, `duplicate field` to the third |

A `$def` a vector reaches only through a `$ref` — `FsEntry` inside an `entries` array,
`AgentPtyTarget` behind a `PtyTarget` arm, `SessionId` behind every `sessionId` — is **not**
counted. An empty `entries: []` reaches `FsEntry` and proves nothing about it, so counting
reachability would inflate the number in the one direction that
matters. The 20 and the 585 are both computed in `vectors.test.ts` ("says how much of the artifact
it reaches") and pinned, along with which file each schema is exercised from, because this sentence
has been wrong twice: the denominator grows on its
own whenever a schema is exported, so a number in prose decays without anyone touching the corpus.

**Two vector-shaped things the corpus deliberately does not carry.** A case whose content is that
two engines *disagree* cannot be a vector, because a vector is one verdict every runner reproduces
— those live in `divergence.test.ts` (gaps 3 and 8). And a case JavaScript cannot represent cannot
be a vector either, because the corpus is authored as JSON and the TypeScript loader would erase it
on the way in: `{"seq": 1.0}` is indistinguishable from `{"seq": 1}` after `JSON.parse`, though
Rust's `i64` refuses the first and accepts the second. That one is unfenced in any language, and it
is the format's limit rather than an oversight.

### The two keys a vector may carry beyond `input`

Both were added for `duplicate-keys.json` and `numbers.json`, and both are load-time-checked in all
three runners so a corpus cannot load in one and not another.

- **`inputPairs`** — the input as an ordered key/value list, which each runner serialises into JSON
  text itself. It exists because a duplicate key cannot be *written* as `input`: every loader's
  own JSON parse collapses it first. `input` stays required beside it and holds the **last-wins**
  object; each runner asserts that parsing its own text yields exactly that, which is where
  last-wins is pinned per language. At least one key must repeat, or the vector is `input` in a
  costlier spelling.
- **`expect.rejectedBy`** — a consumer that must *refuse* an input `ok` says zod and the artifact
  accept, mapped to a substring its refusal has to contain. The vocabulary is closed and has one
  member, `rust-serde`: "deserialise into the type `generated.rs` declares", which is the corpus's
  only consumer that is not a JSON Schema validator and can therefore disagree about whether a
  document is admissible at all. `ok: true` is required alongside it — a rejection every reader
  agrees on is an ordinary `ok: false` vector — and the substring is what stops the assertion
  passing for the wrong reason, since "it errored" is equally satisfied by an unreadable input. The
  Rust runner additionally checks that the same payload's last-wins value *does* go through, so the
  duplication is established as the cause rather than assumed.

  Its one use is serde's derive being stricter than every validator here: `duplicate field
  \`seq\`` where RFC 8259 leaves the answer open. That is the *safe* direction — a Rust peer
  refuses rather than misreads — but it is a peer rejecting traffic a TypeScript peer accepts,
  which is gap 7's failure mode reached by a different route. There used to be a second, `expected
  i64` for a 2^63 the artifact called an `integer`; zod 4's safe-integer `maximum` made that an
  ordinary `ok: false` vector (gap 8).

## The fences

Fourteen test files, each guarding one class of silent loss.
`pnpm --filter @cadre/protocol test` runs all of them.

- **`emit.test.ts`** — census: 669 exported zod schemas found, 669 `$defs` emitted pre-hoist
  (the committed artifact has 669 too — see above), 0 conversion failures. Catches a schema that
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
- **`unions.test.ts`** — all 13 discriminated unions, *discovered from the barrel* rather
  than listed, emit `$ref`-only members. Catches an arm written as an anonymous object
  literal, which emits inline and gives a struct generator no name to use.
- **`generated.test.ts`** — both committed artifacts are byte-identical to a fresh build, and
  `VARIANTS` is pinned against a literal. Catches a stale artifact and a shrunken gate.
- **`vectors.test.ts`** — the 90-vector corpus executed against zod: verdict, asserted parsed
  output, asserted absent keys, pinned per-file counts, no duplicate labels, an empty corpus
  directory is an error, the coverage ratio below is computed rather than quoted, and the two
  divergences — the legacy migration of gap 1 and the `.catch()` fallback of gap 7 — are asserted
  rather than described. `absent` and `degraded` are
  separate assertions on purpose, because zod's two ways of saying "not here" are different
  objects: `.strip()` *deletes* the key, `.catch(undefined)` leaves it present and `undefined`.
  `absent` is the own-property claim, `degraded` the fallback's; the two agree only on the wire,
  where Rust's `None` produces the same bytes. It also owns the accepting half of
  `expect.rejectedBy` (see "What the corpus is for"): zod *and* the artifact must admit every
  input the corpus says another language refuses, or the divergence is not one.
- **`go/conformance_test.go`** — the portability claim: a validator in a language that has
  never seen the zod source compiles all 669 `$defs` and reproduces 84 of the 90 verdicts. 69
  come from the artifact alone; the other 15 are gap 1's, and run through a hand-port of the
  `stateFromLegacyClass` migration **before** validation, then through a strip and the
  artifact's `default`s, so their asserted `output`/`absent` are checked and not only their
  verdict. The remaining 6 are `.catch()`-dependent (gap 7) and are skipped, counted, and
  logged. The `.catch()`
  skip is keyed by *vector*, not by schema: three of the nine `path-style.json` cases — a known
  style, and an unknown `startedBy` in the same struct — are decided by the artifact alone and
  are executed here, because skipping a whole file because part of it diverges overstates what
  a validator cannot do. `ran > 0` and `skipped > 0` are floors, but they are not the fence:
  `wantRan` and `wantSkipped` pin the split **by label**, which is stronger than the per-file
  counts `vectors.test.ts` pins, because a compensating swap — one intended-executed vector
  becoming skipped while a skipped one starts executing — leaves every count unchanged and
  still names all four movements here.
- **`divergence.test.ts`** — the boundary cases gap 3 states as measured, executed: all 5
  `format` sites and the `datetime({offset: true})` grammar, plus two divergences zod 4 closed
  and that stay pinned as agreements — string length in code points, and gap 8's 2^53 rounding
  now refused by both engines. The first two assert the *pair* of verdicts (zod's and the
  artifact's), so the direction of a
  gap is pinned rather than only its existence. Catches a documented divergence that has
  silently closed, widened or inverted — the last of which would be a second counterexample to
  the one-directional invariant.
- **`open-enum.test.ts`** — the `x-open-enum` marker: present on every `openEnum` export in
  *both* artifacts, carrying the same members zod knows, on nothing else, and with the
  definition still validating as an open `{"type": "string"}` rather than a closed `enum`.
  Catches an open enum that silently closed, and a marker that drifted from its member list.
- **`portability.test.ts`** — the unportable-construct guard, plus the cross-language half of
  gap 7: the exported schemas that are `z.ZodCatch` (enumerated from the barrel at run time)
  and the `$defs` the generator emitted into `generated.rs`'s `OPEN_ENUM_DEFS` must be the same
  set. It is the only
  place the two can be compared, since the artifact carries no trace of `.catch()`.

## Known gaps, by design

This is the important section. Everything below is measured, and every item is a way to build
a second implementation that passes the artifact and is still wrong.

1. **`z.preprocess` (2 sites) is not expressible, and the codegen artifact actively
   contradicts it.** `stateFromLegacyClass` (`../src/events.ts:219`, used by `SessionSummary`
   at `events.ts:278` and `RegistrySession` at `relay.ts:127`) maps a pre-`state` peer's legacy
   `class` field onto `state` and drops `class`. It must run **before** validation. The two
   artifacts fail to express it in *opposite* directions, which is the trap: the codegen
   artifact **rejects** every legacy row (`additionalProperties: false`), while the permissive
   artifact **accepts** it and derives nothing —
   `{…, class: "human-started", status: "running"}` validates green, and an implementer who
   concludes no transform is needed then reports `dead` for a live human-started session.
   Covered by `vectors/session-state.json`, whose 15 vectors assert the derived `state` and
   the absent `class`; `vectors.test.ts` asserts the divergence itself, so if either artifact
   ever agrees with zod here the corpus's reason to exist is gone and the test says so. Both
   second-language runners port the migration and run all 15: Rust in
   `crates/cadre-protocol/src/legacy.rs`, Go in `go/conformance_test.go`
   (`migrateLegacyClass`, #1000). The Go runner checks each vector's `output.state` and
   `absent: ["class"]`, not just its verdict, because the verdict cannot tell the two orders
   apart — measured: with the migration deleted, all 15 still return the corpus verdict, and
   only the `output.state` assertions on the three running rows go red.

   **"Drops `class`" is two mechanisms, not one, and only one of them is the preprocess.**
   The pipeline is preprocess **then** zod's ordinary object strip. For 3 of the 15 vectors —
   the ones carrying an explicit `state` *and* a legacy `class` ("explicit state wins over any
   default" and its two siblings) — the transform bails out at its first line and drops
   nothing; `class` disappears because strip removes an unknown key, which it would have done
   with no transform in the file at all. An implementer who reads "the preprocess drops
   `class`" and builds only that gets the other 12 right and these 3 wrong in the direction
   that matters: keeping a stale `class` next to an authoritative `state`.

   **The order is preprocess → validate → apply defaults, and getting it wrong reproduces the
   bug the transform exists to prevent.** The preprocess bails out if `state` is already
   present (`events.ts:232`, `relay.ts:133`: `if (row.state !== undefined || row.class ===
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
   lexical rules.

   **`minLength`/`maxLength` used to count differently in the two engines, and no longer do.**
   zod 3 measured `String.prototype.length`, in UTF-16 code units, while JSON Schema measures
   Unicode code points, so a `TerminalId` (`z.string().min(1).max(128)`) of 100 astral
   characters — 200 units, 100 points — failed zod and passed the artifact. zod 4.6 counts code
   points, and `divergence.test.ts` now pins the agreement.

   **Every "measured" above is `divergence.test.ts`, not prose.** All 5 format sites, the four
   datetime grammar cases and the astral length case run on each suite, asserting the *pair* of
   verdicts, so a divergence that closes, widens or inverts fails a test instead of waiting for
   a reader to disbelieve this paragraph. They are not conformance vectors, and the corpus is
   still the wrong place for them: a vector carries one verdict every runner must reproduce,
   and the content of these cases is that the two engines disagree. What remains genuinely
   unfenced is the Go half — `santhosh-tekuri/jsonschema/v6` is assumed to behave like ajv here
   rather than measured, since the Go runner has no zod to compare against.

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

7. **`.catch()` (1 site) is not expressible, and the artifact describes the strict enum
   instead.** `PathStyleField` (`../src/paths.ts`) is `PathStyle.optional().catch(undefined)`,
   so a path style a newer daemon names degrades to "the peer did not say" rather than failing
   the whole message — the additive rule (DESIGN.md §8) in the direction that is easy to forget.
   Draft 2020-12 has no fallback keyword, so **both** artifacts emit the closed two-value enum
   and reject the very value zod absorbs. Measured: `PathStyle` emits as
   `{"type":"string","enum":["windows","posix"]}` and `PathStyleField` as
   `{"anyOf":[{"not":{}},{"$ref":"#/$defs/PathStyle"}]}` — byte-identical to what a bare
   `.optional()` emits, so **nothing in the artifact distinguishes an open enum from a closed
   one**. A peer generated from it alone therefore rejects an `uplink.hello` over an unreadable
   `pathStyle` and loses the capabilities, sessions and URL travelling with it (#108).

   Closed for Rust, open for Go. The Rust types port the fallback per field
   (`crates/cadre-protocol/src/serde_support.rs`, `optional_degrading`) from a hand-written list
   of the `$defs` a peer may extend (`codegen.rs`, `OPEN_ENUMS`) — hand-written *because* the
   artifact cannot say it, and kept honest by `portability.test.ts` comparing that list against
   the barrel's `z.ZodCatch` exports (read out of `generated.rs`, which the freshness gate ties
   to that list, rather than out of the generator's source, where a commented-out entry would
   still match a regex). `vectors/path-style.json` runs 9 inputs through zod and through the
   Rust types; the Go runner executes the 3 the artifact can decide and skips the 6 that
   diverge, because it has no generated types and a validator cannot express a fallback at all.
   Closing the Go half needs a struct generator in CI, a degrading unmarshaller, and — again —
   the openness list, which is the argument for marking open-vs-closed in the artifact rather
   than transcribing it per language.

   **That argument has since been acted on, for the *other* forward-compatibility mechanism.**
   `openEnum` (`../src/open-enum.ts`) is "preserve any unknown string" rather than "degrade an
   unreadable one", and it writes itself into both artifacts as **`x-open-enum`**, carrying the
   member list — so `crates/cadre-protocol/src/codegen.rs` derives an enum plus an
   `Unknown(String)` arm from the artifact instead of transcribing a side table, and there is
   nothing for a cross-language fence to compare because there is only one list. 38 `$defs` carry
   the marker today (`AgentQuestionKind`, `AutomationOrigin`, `AutomationSource`, `ConfigEditAction`, `ConfigEditTarget`, `EnvironmentIssueKind`, `FolderCaution`, `FolderRefusal`, `FsDenialReason`, `FsNativeAction`, `GoalStatus`,
   `InjectedSpanKind`, `LoopStatus`, `McpServerOrigin`, `McpServerStatus`, `ModeRefusalReason`,
   `ModelHarvestOutcome`, `ModelOrigin`, `PermissionMode`, `PermissionWithdrawalCause`, `PlanEntryPriority`, `PlanEntryStatus`,
   `PluginUnreadableReason`, `PromptEnhanceErrorCode`, `ProviderAuthMode`, `ProviderDriverKind`, `ProviderExecutableMethod`, `ProviderExecutableState`, `ProviderProbeState`, `SearchAuthor`, `SearchHas`,
   `SessionActivityState`, `SessionSpawnSource`, `SlashCommandRefusal`, `StopReason`, `SubagentStatus`, `ToolCallStatus`, `ToolKind`). `.catch()` is **not** retrofitted
   onto it: the two mechanisms differ in what survives, and `PathStyleField` genuinely wants the
   degrade. So gap 7 stands as written for `.catch()`, and does not apply to `x-open-enum`.

   The marker is an annotation, not a constraint — an open enum emits as
   `{"type": "string", "minLength": 1}` and validates that way in every runner, which is why a
   validator that has never heard of `x-open-enum` still reproduces zod's verdict. That is the
   one respect in which it is strictly better than the `.catch()` situation: there is no
   artifact-vs-zod divergence to skip. `vectors/open-enum.json` runs the claim in all three.

8. **A JSON integer above 2^53 used to mean two different numbers. It is now refused.** JSON
   has one number type and so does JavaScript: a double. `JSON.parse` rounds `9007199254740993` to
   `9007199254740992` before zod or ajv is asked, while Go's `json.Number` and Rust's `i64` keep the
   exact digits (`a_json_integer_above_2_pow_53_keeps_its_digits` in
   `crates/cadre-protocol/tests/generated_types.rs`). Under zod 3 the rounded value was a perfectly
   good integer, so a TypeScript peer and a Rust peer held different sequence numbers for the same
   bytes and both considered the message valid.

   zod 4's `.int()` is a *safe* integer, and the artifact says so: every `{"type": "integer"}`
   carries `maximum: 9007199254740991`, and `minimum: -9007199254740991` where nothing tighter is
   stated. Every value the rounding can land on is past that bound, so zod and every validator now
   refuse the message rather than one of them misreading it — `divergence.test.ts` ("refuses an
   integer above 2^53"). The bounds are annotations to the Rust generator, so no generated type
   changed. The sites where a large value was even conceivable are the eight `seq`/`lastSeq`/
   `fromSeq` stream positions (`PtyOutput`, `ShellOutput`, `PtySnapshot`, `ShellSnapshot`,
   `SessionEvent`, `SessionSummary`, `SessionAttach` and `BinaryFrameHeader`), none of which
   reaches 2^53 in practice. Timestamps are not among them: `createdAt`/`updatedAt` and the byte
   counters are `number`, so they are lossy above 2^53 in *every* language rather than only in one.

   `vectors/numbers.json` covers the edges that are exact in all three languages — 2^53 - 1
   accepted, 2^53 and 2^63 refused. The 2^63 vector used to be the corpus's second
   `expect.rejectedBy` (admissible to every validator, unrepresentable in an `i64`); it is an
   ordinary `ok: false` vector now.

Plus everything named at the top of this document: framing, the version handshake, and the
helper predicates. None of it is here, and the corpus does not cover it.

## The direction of the residual gap

The invariant the fences are built around is one-directional: **nothing zod accepts should be
rejected by the permissive artifact.** Gaps 2-5 are all the converse — the artifact accepting
what zod rejects or transforms — and are therefore harmless to that invariant.

**Gap 7 is not.** It is the one measured violation of the invariant *in the artifact*: zod
accepts an `uplink.hello` whose `pathStyle` it cannot read and the permissive artifact rejects
it, which is exactly the "a second implementation refuses legitimate traffic" failure the
invariant exists to prevent. It is not fixable in the artifact — draft 2020-12 has no fallback
keyword — so it is closed *outside* it, by the generated Rust types degrading the field the way
zod does, and it remains open for any peer that validates and stops there. Do not read the
paragraph below as saying the artifact is never stricter than zod; read it as saying there is
one place where it is, it is enumerated, and it is fenced in the two languages that have
generated types.

**zod 4 added a second, narrow one.** A record key spelled `__proto__` is skipped by zod 4
without its value being validated — a guard against prototype pollution — while the artifact's
`additionalProperties` still validates it, so `{"pending": {"__proto__": 0}}` parses in zod and
fails the artifact. No record on the wire is keyed by anything a peer could set to `__proto__`,
and `divergence.test.ts` ("drops a __proto__ record key") pins it rather than leaving it to be
found.

**And the invariant is about the artifact, which is narrower than "a peer".** A peer that
validates and *then* deserialises has a second gate, and it can be stricter than both zod and the
artifact: a duplicate key (`duplicate-keys.json`) is an input the artifact admits and the
generated Rust refuses, not expressible as a schema keyword and not reachable by making the
artifact stricter. It is the safe direction — refusing rather than misreading — but it is
still a peer rejecting traffic a TypeScript peer accepts, so the honest form of the invariant is
"the artifact is no stricter than zod", not "a generated peer is no stricter than zod". The corpus's
`expect.rejectedBy` exists to keep that second list explicit rather than discovered in production.

Be precise about how strongly the rest is established, because it is weaker than "proven". What
is actually measured is: the strip fence covers unknown-key semantics across all 669 schemas;
the differential fuzz covers 4 refinement targets over 20,000 inputs; the corpus decides verdicts
for 20 schemas over 9 divergence mechanisms; and `compile.test.ts` plus the Go and Rust runners
cover loadability of all 669
`$defs`. Nothing compares all 669 zod parsers against all 669 definitions over arbitrary input,
so the invariant is a well-fenced expectation rather than an exhaustive result — and gap 7 is
the reminder that "no counterexample found" was, in fact, a counterexample nobody had run.

The asymmetry is the *forward-compatible* direction, not a generally safe one. Being no
stricter than the protocol means a second implementation cannot refuse legitimate traffic from
a TypeScript peer, which is the failure that breaks a deployment outright. But accepting what
zod rejects has its own costs: an unenforced `date-time` reaches a Go time parser that fails
later and further from the cause, an unapplied default misclassifies a live session as dead, and
tolerated-but-not-stripped keys travel back out across a trust boundary a TypeScript peer would
have closed.

So the artifact is **not yet a substitute for zod**. What closes the remainder is the
conformance corpus, and it closes it only for the 20 schemas and 90 cases that exist — with 6
of those 90 not yet executed by any Go code, all of them the gap 7 `.catch()` vectors.
