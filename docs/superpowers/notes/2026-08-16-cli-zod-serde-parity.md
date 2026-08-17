# `zod` → `serde` parity inventory for the `cadre` CLI port

**Status:** research note, 2026-08-16. Companion to
[`docs/superpowers/specs/2026-08-16-rust-cli-port-design.md`](../specs/2026-08-16-rust-cli-port-design.md)
("Every externally supplied schema needs an explicit parity inventory, per verb, in the PR that
ports it").

Everything below was read from source and, where the behaviour was not obvious from reading, measured
against the built `@cadre/protocol` (`packages/protocol/dist/index.js`) or against `zod@3.25.76`
directly with the schema expression copied verbatim. Measured results are marked **measured**.

**Counting rule, so the numbers mean something:** a "schema" here is a named `z.*` export (or a named
`const` schema inside `packages/cli`) that the CLI parses, validates or constructs. Shared
primitives (`SessionId`, `UserId`, …) are counted once, in §0, not per use site.

By that rule **52 schemas** are reachable from `packages/cli/src/**` — **10** defined in
`packages/cli` itself, **42** imported from `@cadre/protocol` (directly, or transitively through
`@cadre/transport`'s frame decode). **29 of the 52 carry at least one behaviour `serde` will not
reproduce from a plain `#[derive(Deserialize)]`.** Separately, **11 relay HTTP response shapes are
cast rather than validated** — see §3, which is where a Rust port is most likely to be *stricter*
than the original and break a working relay.

---

## 0. Six global rules, before any individual schema

These apply to *every* schema in this document. Getting one of them wrong once is worse than getting
a field wrong, because it applies everywhere.

1. **Unknown keys are stripped, never rejected.** Every object here is a bare `z.object`; no
   `.strict()` appears anywhere in `packages/cli` or `packages/protocol`. **Measured:**
   `MachineInfo.parse({...valid, somethingNew: 1})` succeeds and drops the key. In Rust: never
   `#[serde(deny_unknown_fields)]`. This is load-bearing — the additive-compatibility policy
   (`binding.ts:51`, "an older client … drops the field it does not know (zod strips unknown keys)")
   is built on it.

2. **`.optional()` rejects an explicit `null`; `.default()` does not fire on an explicit `null`.**
   This is where serde is *more lenient* than zod, and it is easy to miss because it looks like
   tolerance rather than divergence. **Measured:** `MachineInfo` with `adapters: null` → **FAIL**
   (`adapters:invalid_type`); with `capabilities: null` → **FAIL**, even though `capabilities` is
   `.default([])`. In Rust, `Option<T>` + `#[serde(default)]` accepts `null` as `None`. To match, an
   optional field must be modelled so that `null` is a hard error — e.g. `Option<T>` *without*
   `default` where absence is separately allowed, or a custom deserializer. Decide per schema whether
   the divergence matters; it is listed below where it does.

3. **`.nullable()` is a different thing from `.optional()`** and the two are not interchangeable.
   `AuthKeyInfo.revokedAt` (`relay.ts:559`) is `Timestamp.nullable()` — required, may be `null`,
   may **not** be absent. In Rust that is `Option<String>` *without* `#[serde(default)]`.

4. **A failed frame decode is a silent drop, not an error.**
   `decodeDaemonEvent` (`protocol/src/envelope.ts:7`) is a `safeParse`;
   `decodeDaemonFrame` (`transport/src/frame.ts:15-20`) turns a failure into `null`, and
   `TransportClient` (`transport/src/client.ts:242`) then ignores it. Nothing is logged, nothing is
   surfaced. `version.ts:50-52` states this deliberately: "zod failures are *silent drops* at the
   frame boundary … the user then sees a hung request, not a version problem." A Rust port must
   reproduce the *drop*, not propagate a deserialization error to the caller or close the socket.

5. **`Timestamp` is `z.string().datetime({ offset: true })`** (`primitives.ts:22`) — a *validated*
   string, not a parsed instant, and the value is passed through verbatim. **Measured** accepted:
   `2026-01-01T00:00:00Z`, `…00.123Z`, `…00.123456789Z`, `…00+02:00`, `…00-05:30`, `…00+0200`.
   **Measured** rejected: `2026-01-01T00:00:00` (no offset), `2026-01-01 00:00:00Z` (space). In Rust
   this is a `String` plus a validator, **not** `chrono::DateTime` — a `DateTime` round-trip would
   normalise the offset and change what `cadre daemon status` prints and what `describeAuthKeyState`
   compares.

6. **`z.string().min(1)` is everywhere and means "non-empty", which `String` does not.**
   `SessionId`, `UserId`, `MachineId`, `RequestId`, `ClientMsgId`, `DisplayName`, `ProjectId`,
   `WorktreeId` (`primitives.ts:6-28`) are all `z.string().min(1)`. A `String` field in Rust accepts
   `""`. Measured consequence: `SessionSummary` with `model: ""` → **FAIL**, but with `name: ""` →
   **OK** (`name` is a plain `z.string().default("")`). The distinction is per field and is recorded
   below.

---

## 1. By verb

### `cadre up` / `cadre daemon start|stop|restart|status|logs` (PR 1)

| schema | file:line | wire? | serde-hostile? |
|---|---|---|---|
| `LockRecordSchema` | `cli/src/daemon-control/lock.ts:30` | local file, cross-process | yes |
| `DaemonErrorFileSchema` | `cli/src/daemon-control/error-file.ts:13` | local file, cross-process | **yes — surprising** |
| `RuntimeRecordSchema` | `cli/src/daemon-control/engine.ts:39` | local file | yes |
| `DaemonInfoResult` | `protocol/src/events.ts:539` | **wire** (daemon → CLI) | **yes — surprising** |
| `DaemonBindingInfo` | `protocol/src/events.ts:531` | **wire** | no |
| `VendorUnavailable` | `protocol/src/binding.ts:82` | **wire** | no |
| `MirrorConfigSchema` / `CadreConfigSchema` | `cli/src/host.ts:121,129` | local file | yes |
| `DaemonInfoCmd` / `DaemonShutdownCmd` / `ClientHello` | `protocol/src/commands.ts:261,269,167` | **wire** (CLI → daemon) | no (send side) |

**`LockRecordSchema`** (`lock.ts:30-39`). `schema: z.literal(1)`, `pid: int().positive()`,
`port: int().nonnegative()`, `nonce/startedAt/token: string().min(1)`,
`startedBy: z.enum(["app","cli","foreground","login"])`.
Read by `readLockRecord` (`lock.ts:83-95`), which wraps the parse in `try/catch` and returns `null`
on **any** failure — absent file, bad JSON, wrong `schema`, unknown `startedBy`. Required Rust
behaviour: a single fallible read returning `Option<LockRecord>`; every failure mode collapses to
`None`. Note what `None` *causes*: `acquireDaemonLock` (`lock.ts:170-172`) treats an unparseable lock
as `stale` and **reaps it**, so a decode that is stricter than the original silently steals another
daemon's lock. Specific traps, all **measured**:
- `schema: 2` → FAIL (`invalid_literal`), so a future lock format is reaped, by design. Rust must
  reject a non-`1` schema, not `#[serde(other)]` it.
- `startedBy: "app-v2"` → FAIL. Closed enum, no `.catch()`.
- `pid: 1.5` and `pid: "100"` → FAIL. `z.number().int()` rejects both non-integers and numeric
  strings; there is no `z.coerce` anywhere in this codebase.
- `port: 0` → **OK** (`nonnegative`, and 0 is the documented "not yet bound" value, `lock.ts:33`).
- `startedAt: "not-a-date"` → **OK**. It is `z.string().min(1)`, *not* `Timestamp`. It is later fed
  to `Date.parse` in `classifyLockHolder` (`lock.ts:133-134`), which yields `NaN`, and
  `!Number.isFinite(age)` then returns `"live"` — i.e. **an unparseable `startedAt` makes the holder
  permanently live and the state dir permanently unstartable**. Rust must reproduce that branch, not
  reject the record at parse time.
- Unknown keys → OK.

**`DaemonErrorFileSchema`** (`error-file.ts:13-20`). **The most likely place to write a stricter
Rust port by accident.** `kind` is declared `z.string().min(1)` — *not* the `DaemonErrorKind` enum —
and the parse result is then cast: `return DaemonErrorFileSchema.parse(...) as DaemonErrorFile`
(`error-file.ts:75`), where `DaemonErrorFile.kind: DaemonErrorKind` (`error-file.ts:25`). The
TypeScript type is a lie the compiler cannot catch, and a Rust `enum DaemonErrorKind` here would be
strictly stricter than the original. **Measured:** `kind: "brand-new-kind"` → **OK**.
Follow the value through: `diagnoseDeadChild` (`control.ts:330-332`) builds
`new DaemonStartError(report.kind, …)`, whose `exitCode` getter is `EXIT_CODE_FOR_KIND[this.kind]`
(`errors.ts:83-85`) → `undefined` for an unknown kind → `reportDaemonFailure`'s
`failure.exitCode ?? EXIT_CODE_FOR_KIND[...] ?? 1` (`cli.ts:942-944`) → **exit 1**. Required Rust
behaviour: `kind` is a `String`; an unrecognised kind parses, propagates, and exits 1 with its own
name in the `--json` payload. Also:
- `logTail: z.array(z.string())` is **required, not defaulted**. **Measured:** omitting it → FAIL →
  `readDaemonErrorFile` returns `null` → the caller falls through to the log-tail path
  (`control.ts:334-346`) and reports `crash-on-start` instead. Do not add `#[serde(default)]`.
- `exitCode: z.number().int()` is unbounded and **measured** accepts negatives.

**`RuntimeRecordSchema`** (`engine.ts:39-44`). `schema: z.literal(1)` + three `min(1)` strings.
`readRuntimeRecord` (`engine.ts:47-54`) catches everything and returns `null`, with the comment
"Absent, unparseable, or a schema from a future version: all 'no recorded runtime'". **Measured:**
`schema: 2` → FAIL → `null`. Rust: one fallible read → `Option`, and a future schema version must be
discarded rather than errored. Discarding is *safe* here — resolution just continues down the
candidate list.

**`DaemonInfoResult`** (`events.ts:539-599`). The whole of `cadre daemon status` is rendered from
this one message (`formatDaemonStatus`, `cli.ts:1023-1066`). It is on the wire in both directions of
skew, and it has one genuinely dangerous field:
- **`startedBy: z.enum(["app","cli","foreground","login"])` (`events.ts:562`) has no `.catch()` and
  no `.optional()`.** **Measured:** `startedBy: "kubernetes"` → the **entire message fails to
  parse**. `requestDaemonInfo` (`probe.ts:63-67`) only ever resolves on a `daemon.info.result` that
  decoded, so the frame is silently dropped, the probe times out, and `probeDaemon`
  (`probe.ts:166-177`) classifies a perfectly healthy daemon as
  `state: "failed", kind: "port-in-use", "port 7878 is in use by another process, which is not a
  CADRE daemon"`. This is the `pathStyle` bug's shape exactly, one field over. **The Rust port must
  reproduce the refusal** (parity), but this is worth raising as a protocol defect in its own right.
- `pathStyle: PathStyleField` (`events.ts:597`) — see §2, `.catch(undefined)`. **Measured:**
  `pathStyle: 42` → the message parses and `pathStyle` is absent.
- `capabilities: z.array(Vendor)` (`events.ts:570`) is **required and not defaulted** here, unlike
  `MachineInfo.capabilities`. **Measured:** omitting it → FAIL. Two fields with the same name and
  different absence rules on two messages; do not share one Rust struct field definition.
- `unavailable` (`events.ts:577`) and `adapters` (`events.ts:584`) are `.optional()`; absent means
  "not advertised", never "none" (`binding.ts:47-54`). A Rust `Vec<_>` with `#[serde(default)]`
  would erase that distinction — `formatDaemonStatus` uses `info.unavailable ?? []`, so for that one
  call site it happens not to matter, but the `adapters` distinction is documented as semantic.
- Ten `z.string().min(1)` fields (`url`, `stateDir`, `logFile`, `nonce`, `cadreVersion`,
  `protocolVersion`, `nodeVersion`, …): empty string is a parse failure.
- `pid`/`port` are `int().nonnegative()` — `0` is legal, negatives and floats are not.

**`MirrorConfigSchema` / `CadreConfigSchema`** (`host.ts:121-130`, read at `host.ts:138-151`).
Six optional numeric bounds under `{ mirror: … }`. Every failure — missing file, bad JSON, bad field
— falls back to `{}` (all defaults) and, for the invalid-but-present case only, prints
`[cadre] config.json is invalid -- ignoring it and using mirror defaults` to stderr. **Measured**
edge cases: `{mirror: null}` → FAIL (→ defaults + the warning); `{mirror:{whatever:1}, other:2}` →
OK, both unknown keys dropped; `freshnessHours: 0.5` → OK (`positive()`, not `int()`);
`freshnessHours: 0` → FAIL; `maxLiveMirrors: 2.5` → FAIL (`int()`). Rust: `f64` for
`freshnessHours`, `u32`-with-nonzero-check for the other four, and a single catch-all that maps any
failure to defaults-plus-one-stderr-line.

### `cadre ps`, `cadre attach` (PR 2 / PR 3) — relay REST + relay socket

| schema | file:line | wire? | serde-hostile? |
|---|---|---|---|
| `MachineInfoList` = `z.array(MachineInfo)` | `cli/src/fanout.ts:11` | **wire** (relay REST) | yes |
| `RegistrySessionList` = `z.array(RegistrySession)` | `cli/src/fanout.ts:12` | **wire** (relay REST) | **yes — surprising** |
| `MachineInfo` | `protocol/src/relay.ts:56` | **wire** | **yes — the `.catch()` case** |
| `RegistrySession` | `protocol/src/relay.ts:77` | **wire** | **yes — `z.preprocess`** |
| `SessionSummary` | `protocol/src/events.ts:234` | **wire** | **yes — `z.preprocess` + `.refine`** |
| `SessionListResult` | `protocol/src/events.ts:312` | **wire** | no |
| `SessionOccupant` | `protocol/src/events.ts:176` | **wire** | **yes — `.refine`** |
| `AuthChallengeResponse` / `AuthVerifyResponse` | `protocol/src/relay.ts:15,21` | **wire, unvalidated** | see §3 |

**`MachineInfo`** — this is where the `pathStyle` bug lived, and it is still the highest-value entry.
`pathStyle: PathStyleField` = `PathStyle.optional().catch(undefined)` (`paths.ts:59`). **Measured**
against the built package, one row at a time:

| input `pathStyle` | result |
|---|---|
| absent | parses, field absent |
| `"windows"` / `"posix"` | parses, field set |
| `"plan9"` | **parses, field absent** |
| `123`, `null`, `{}`, `[]`, `true` | **parses, field absent** |

Required Rust behaviour, stated so it cannot be misread: *deserialize the field into a
`serde_json::Value` (or `IgnoredAny`) and try to interpret it; absent, `null`, a wrong type, a wrong
enum member and a nested object must **all** produce `None`, and the enclosing `MachineInfo` must
still deserialize successfully.* Anything that returns `Err` from this field drops a whole machine's
registry row from `cadre ps` and makes `cadre attach` unable to find its session. The remaining
fields:
- `capabilities: z.array(Vendor).default([])` — **measured:** absent → `[]`; `null` → **FAIL**;
  `["claude","gemini"]` → **FAIL** (`invalid_enum_value` on the unrecognised member — `Vendor` has
  no `.catch()`, so one unknown vendor kills the row **and, via `z.array`, the whole `/machines`
  response**).
- `adapters: MachineCapabilitiesField` = `z.array(MachineCapability).optional()`
  (`binding.ts:67`) — **measured:** absent → OK; `null` → FAIL; `[]` → OK and *distinct from
  absent* (`binding.ts:53`: "Present-and-empty is a real statement"); `[{vendor:"claude"}]` → FAIL
  (missing `mode`). So the Rust type is `Option<Vec<MachineCapability>>` and it must not be
  `#[serde(default)]`-flattened.
- `name: z.string()` — empty string legal. `online: z.boolean()` — no coercion.
- `lastSeenAt: Timestamp` — see global rule 5.

**List-level failure is total, and it is user-visible.** `fetchMachines` (`fanout.ts:27`) uses
`.parse`, not `.safeParse`, so one bad row aborts the whole command. **Measured**, the thrown
`ZodError.message` is a multi-line JSON dump of the issue array, and `cli.ts:1210` prints it raw as
`error: <that dump>` before exiting 1. If the Rust port produces a one-line error there it is an
improvement, but it is a behaviour change — call it out in the PR rather than letting a test
discover it.

**`RegistrySession`** (`relay.ts:77-118`) — **`z.preprocess`, which has no serde equivalent at all.**
Before the object schema runs, a function rewrites the input: if `state` is absent and a legacy
`class` key is present, `class` is deleted and `state` is synthesised via `stateFromLegacyClass`
(`events.ts:210-217`). Required Rust behaviour: deserialize into an intermediate
`Map<String, Value>` (or a struct with both `state` and `class`), apply the mapping, *then* build the
final value. Do not try to express it with `#[serde(alias)]` — the mapping is not a rename, it is a
function of two fields. **Measured:**

| input | resulting `state` |
|---|---|
| neither `state` nor `class` | `"dead"` (the `.default("dead")`, `relay.ts:113`) |
| `class:"human-started"`, `status:"running"` | `"occupied"` |
| `class:"human-started"`, `status:"ended"` | `"dead"` |
| `class:"app-managed"`, `status:"running"` | `"alive"` |
| **`class:"whatever"`** (unrecognised), `status:"running"` | **`"alive"`** |
| `class` *and* `state` both present | `state` wins, `class` ignored |
| `state:"zombie"` | **FAIL** — the row is dropped |
| input is not an object (e.g. a string) | FAIL |

The fifth row is the surprising one: `stateFromLegacyClass(undefined, "running")` falls through to
`return running ? "alive" : "dead"` (`events.ts:216`), so an **unrecognised** `class` is treated as
`app-managed`, not as absent. A Rust port that pattern-matches `"human-started" | "app-managed" | _ =>
default_dead` would silently mark other people's sessions dead-and-writable. Also note the asymmetry
in the last two rows: an unknown *legacy* class degrades, an unknown *new* `state` refuses.

**`SessionSummary`** (`events.ts:234-309`) — the same `z.preprocess` legacy-class mapping
(`withDerivedState`, `events.ts:220-232`), plus:
- `name: z.string().default("")` — **measured:** absent → `""`; **`null` → FAIL**. Classic
  `#[serde(default)]` trap: serde would accept `null` here.
- `state: SessionState.default("dead")` — **measured:** `null` → FAIL, `"zombie"` → FAIL. Unlike
  `pathStyle`, this enum has **no** `.catch()`, so a future state value drops the session from
  `cadre ps` entirely.
- `lastSeq: z.number().int()` — signed; `-1` is the documented "no events yet" (`events.ts:254`).
  `i64`, not `u64`.
- `mode: SessionMode.optional()`, `model`/`endpoint: z.string().min(1).optional()` — **measured:**
  `model: ""` → FAIL, `mode: "telepathy"` → FAIL.
- `tracked: z.boolean().optional()` — the doc comment (`events.ts:287-290`) requires readers to test
  `tracked == Some(true)` and **never** `!tracked`. A Rust `#[serde(default)] tracked: bool` erases
  the third state and is wrong.
- `occupant: SessionOccupant.optional()` — see next.

**`SessionOccupant`** (`events.ts:176-200`) — `.refine()` with a **custom message**, and it is a
cross-field invariant serde cannot express:
`(o.kind === "process") === (o.pid !== undefined)`, message
`"a `process` occupant must carry a pid, and an `unnamed` one must not"`. **Measured:**
`{kind:"process", pid:7}` OK; `{kind:"unnamed"}` OK; `{kind:"process"}` **FAIL**;
`{kind:"unnamed", pid:7}` **FAIL**; `{kind:"process", pid:0}` FAIL (`pid` is `int().positive()`).
Rust: model it as an enum with the pid inside the `Process` variant *and* a post-deserialize
validation, because the failure must reject the enclosing `SessionSummary` (and therefore the whole
`session.list.result` frame, which is then silently dropped) — not merely clear the field.
`cli.ts:694` reads `session.occupant?.pid` for the `[occupied by pid N]` badge.

### `cadre spawn`, `cadre run`, `cadre attach` — the session socket (PR 3)

| schema | file:line | wire? | serde-hostile? |
|---|---|---|---|
| `DaemonEvent` (discriminated union, 34 branches) | `protocol/src/events.ts:644` | **wire** | **yes** |
| `SessionEvent` + `EventKind` | `protocol/src/events.ts:62,17` | **wire** | **yes — surprising** |
| `SessionLifecycle` | `protocol/src/events.ts:318` | **wire** | no |
| `Turn` + `Viewer` | `protocol/src/events.ts:459,336` | **wire** | yes (`.nullable()`) |
| `PtySnapshot` / `PtyOutput` | `protocol/src/pty.ts:272,291` | **wire** | yes |
| `BinaryEnvelope` / `BinaryFrameHeader` | `protocol/src/binary.ts:92,74` | **wire** | **yes — `.superRefine`** |
| `ClientCommand` (union, 48 branches) | `protocol/src/commands.ts:272` | **wire** (send) | send side |
| `SessionSpawn` + `SpawnArgs` | `protocol/src/commands.ts:41`, `binding.ts:244` | **wire** (send) | **yes — `.passthrough()`** |
| `PtyInput` | `protocol/src/pty.ts:123` | **wire** (send) | yes (`.regex`, `.max`) |
| `reservedCliFlag` | `protocol/src/binding.ts:420` | local, but shared table | not a schema — port literally |

**`DaemonEvent`** is a `z.discriminatedUnion("type", …)`. **Measured:** an unknown `type` and a
missing `type` both fail with `invalid_union_discriminator`, and the frame is silently dropped
(global rule 4). Practical consequence for the port: **the Rust CLI may implement only the branches
it actually consumes** — `daemon.info.result`, `session.list.result`, `session.lifecycle`,
`session.event`, `turn`, `pty.snapshot`, `pty.output`, `binary.frame` — plus a catch-all that
discards everything else. The other 26 branches (`fs.*`, `shell.*`, `project.*`, `worktree.*`,
`presence`, `request.cancelled`, `daemon.protocol.mismatch`) are no-ops in every CLI handler
(`session-client.ts:73-124`, `run.ts:232-313`, `probe.ts:64-66`), so accepting them where TS accepts
them and ignoring them where TS drops them is observationally identical. **The one thing the
catch-all must not do is fail loudly or count as an error.**

**`SessionEvent.event.kind` is a closed enum with no `.catch()`** (`events.ts:17-43`), and this is
the second-most-dangerous divergence in the document. **Measured:**
`{type:"session.event", …, event:{kind:"brand_new", data:{}}}` → **the whole frame is rejected and
dropped**. Meanwhile `format.ts:23-24` has a `default: return \`· ${kind}\`` arm which is
*unreachable for unknown kinds* — it exists only for the known-but-uncased kinds (`user_message`,
`approval_resolved`, `binding_changed`). If a Rust port types `kind` as `String` (the obvious choice,
since it is only used for matching), a future daemon's new event kind would start printing
`· some_new_kind` on a terminal where the TypeScript CLI printed nothing. Model `EventKind` as a
closed enum and let an unknown value fail the frame.

Other `SessionEvent` details:
- `seq: z.number().int().min(-1)` (`events.ts:69`) — **measured:** `-1` OK (the `OUT_OF_BAND_SEQ`
  sentinel, `events.ts:60`), `-2` FAIL, `1.5` FAIL. `i64` with a `>= -1` check.
- `event.data: z.unknown()` (`events.ts:73`) — **measured:** the key may be absent entirely, and
  `data: null` is accepted and preserved. Rust: `Option<serde_json::Value>`, and every read of it
  must go through the same tolerant coercions the CLI uses. Those coercions are JavaScript
  `String(x)` semantics on arbitrary JSON (`format.ts:8-22`, `session-client.ts:83-119`,
  `run.ts:268-289`): `String(d.text ?? "")` renders a number as its decimal form, an object as
  `[object Object]`, an array as its comma-joined elements, `true` as `"true"`. `d.phase ===
  "spawned"` and `d.userId === userId` are strict equality against a `Value`, so a numeric `phase`
  never matches. `typeof d.exitCode === "number" ? d.exitCode : 0` (`run.ts:284`) means a *string*
  exit code becomes 0. Port these as explicit `Value` matches, not as a typed struct — a typed
  `SessionErrorData`-shaped struct would reject payloads adapters already emit (`events.ts:95-98`
  says so outright).
- `requestId: RequestId.optional()` — the correlation the wrapper's whole safety argument rests on
  (`run.ts:249-255, 299-303`). Absent, present-and-mine, present-and-someone-else's are three
  distinct branches; `Option<String>` with no default.

**`Turn`** (`events.ts:459-476`): `holder: Viewer.nullable()` and `expiresAt: Timestamp.nullable()`
— required-but-nullable, so `Option<Viewer>` **without** `#[serde(default)]`. `takenFrom:
Viewer.optional()` is the other kind. `Viewer.name` is `DisplayName` = `min(1)`.
`session-client.ts:78` and `run.ts:240-245` both branch on `holder` being null.

**`PtySnapshot` / `PtyOutput`** (`pty.ts:272-298`): `dataB64: z.string()` with **no** base64 regex on
the receive side (unlike `PtyInput`), so an invalid-base64 payload parses and
`Buffer.from(x,"base64")` silently discards the bad bytes (`run.ts:200`). A Rust port using a strict
base64 decoder that errors would diverge; use a lenient/forgiving decode.
`PtySnapshot.truncated: z.boolean().default(false)`; `cols`/`rows` are `int().positive()`;
`PtyOutput.seq` is `nonnegative` but `PtySnapshot.seq` is plain `int()` — different bounds on the
same-named field of two sibling messages.

**`PtyInput`** (send side, `pty.ts:123-127`): `dataB64: z.string().max(MAX_PTY_INPUT_B64).regex(BASE64)`.
The CLI chunks at 32 KiB raw to stay under it (`run.ts:158`, and the comment explains that
over-limit input is refused *silently* from the user's point of view). Keep the chunk size.

**`BinaryFrameHeader`** (`binary.ts:74-81`) — **`.superRefine`** with a custom message: a `type`
starting with `shell.` may not carry a `sessionId`. `type` is deliberately a free `z.string().min(1)`,
not an enum (`binary.ts:12-15`), and `run.ts:316` compares it against `PTY_OUTPUT_BINARY_TYPE`
(`"pty.output"`) and ignores everything else. Rust: `String` + a post-deserialize check that rejects
the `shell.` + `sessionId` combination.

**`SpawnArgs`** (`binding.ts:244-268`) — **`.passthrough()`**, the only one in the codebase.
Nine declared optional keys (`adapterId`, `model`, `env: z.record(z.string())`,
`mcpServers: z.record(McpServerConfig)`, `endpoint`, `mode`, `cols`, `rows`) **and every unknown key
is preserved rather than stripped**. The CLI sends `cliArgs` through it (`run.ts:381`), which is
*not* a declared key — it survives only because of `.passthrough()`. Rust: a struct with the typed
fields plus `#[serde(flatten)] extra: serde_json::Map<String, Value>`, and the flattened map must be
re-serialized on the way out. `cols`/`rows` are `TerminalAxis` = `int().positive().max(1000)`
(`binding.ts:233`) — a terminal wider than 1000 columns is refused by the daemon, so the CLI must
clamp or accept the refusal, whichever it does today (it sends `terminal.cols` unclamped,
`run.ts:379`).
`McpServerConfig` (`binding.ts:211-222`) is a **`z.union`** (not discriminated) of a stdio shape and
a network shape — first-match-wins, and the stdio arm's `type` is `z.literal("stdio").optional()`.
An untagged Rust enum matches this, but note that `z.union` reports *all* branch errors on failure
while `serde`'s `untagged` reports one generic one.

**`reservedCliFlag`** (`binding.ts:420-438`) is not a schema but is the sharpest hand-written parser
in the surface, and `cadre run` depends on it (`cli.ts:536`). Three token shapes, a per-vendor
value-attaching-shorts table (`claude: "dnrw"`), a cluster scan that stops at the first
value-attaching short, and `--` matched by the long-flag branch. Port it character for character and
port its tests; do not re-derive it. Same for `RESERVED_CLI_FLAGS` (`binding.ts:351-372`) — the
comment at `cli.ts:530-535` warns that a second copy of this list is exactly how it drifts, and
names `--from-pr` as a flag the old hand-written copy had already missed.

### `cadre login`, `cadre bindings`, `cadre logout` (PR 1/PR 4)

| schema | file:line | wire? | serde-hostile? |
|---|---|---|---|
| `RelayConfigSchema` | `cli/src/pair.ts:9` | local file | yes |
| `BindingSchema` (`.extend`) | `cli/src/pair.ts:18` | local file | **yes — surprising** |
| `UserConfigSchema` | `cli/src/pair.ts:27` | local file | yes |
| `POST /enroll/machine` response | `cli/src/pair.ts:199` | **wire, UNVALIDATED** | see §3 |
| `POST /auth/device/start` response | `cli/src/pair.ts:244` | **wire, UNVALIDATED** | see §3 |
| `POST /auth/device/poll` response | `cli/src/pair.ts:249` | **wire, UNVALIDATED** | see §3 |

These three config schemas are the **only** ones in the CLI where a parse failure is *fatal and
loud* rather than degrading. `readConfigFile` (`pair.ts:66-84`): a missing file → `null`; a present
but invalid file → `throw new DaemonStartError("config-unreadable", \`${label} is invalid:
${describeConfigError(err)}\`)`. The comment (`pair.ts:78-82`) records why: returning `null` made a
damaged binding indistinguishable from no binding and the relay silently stopped working.

`describeConfigError` (`pair.ts:53-64`) is a **custom error-message format** and must be ported
verbatim: the first **three** issues only, each rendered `<path joined by ".">: <zod message>`, or
`(root)` when the path is empty, joined by `"; "`. **Measured** outputs:

```
{relayUrl:"http://x"}                       -> machineId: Required; publicKey: Required; secretKey: Required
{relayUrl:"", machineId:1, publicKey:null}  -> relayUrl: String must contain at least 1 character(s); machineId: Expected string, received number; publicKey: Expected string, received null
"nope"                                      -> (root): Expected object, received string
```

Those right-hand strings are zod 3's built-in messages. Reproducing them exactly in Rust means
hand-writing the three phrasings (`Required`, `Expected <t>, received <t>`,
`String must contain at least 1 character(s)`) — the existing tests only assert substrings
(`pair.test.ts:252-257` checks `config-unreadable`, `"relay.json"`, `"Fix or remove"`,
`/user\.json is invalid/`), so exact parity is a judgement call the PR should state explicitly
rather than leave implicit.

**`BindingSchema`'s override is the surprising bit.** It is
`RelayConfigSchema.extend({ bindingId: z.string().min(1), workspaceId: z.string() })`
(`pair.ts:18-21`). `.extend` **replaces** `workspaceId`, so the field goes from
`z.string().optional()` on `RelayConfigSchema` to **required** on `BindingSchema` — but with **no
`.min(1)`**, so `""` is legal and is in fact what the legacy-migration path writes
(`pair.ts:136`, `workspaceId: legacy.workspaceId ?? ""`). **Measured:** a binding file with
`workspaceId` absent → **FAIL** → `cadre bindings` and `cadre up` **refuse to start** with
`config-unreadable`; with `workspaceId: ""` → OK; with `workspaceId: null` → FAIL. In Rust these are
two different structs, not one struct reused, and `Binding.workspace_id` is a required `String` that
may be empty.

`readBindings` (`pair.ts:113-138`) additionally: lists `bindings/*.json` sorted by filename, derives
`bindingId` from the filename (not from the file contents), `flatMap`s away `null` results (which
only happen for a *missing* file — an invalid one throws and aborts the whole listing), and sorts
the result by `bindingId` with `localeCompare`. Legacy `relay.json` is consulted **only** when the
bindings directory yielded zero `.json` files.

### `cadre invite`, `cadre workspaces` (PR 4)

**No zod at all on the response path.** Every relay reply is an unchecked `as T` cast through
`relayJson<T>` (`invite.ts:46-69`). See §3 — this verb is where the "Rust will be stricter" risk is
concentrated, because the protocol package *does* define `WorkspaceInfo` (`relay.ts:463`),
`AuthKeyInfo` (`relay.ts:551`) and `AuthKeyCreateResponse` (`relay.ts:595`), and reaching for them in
Rust would be the natural thing to do and would change behaviour.

Local validation that *is* present, and is not zod:
- `parseTtlSeconds` (`invite.ts:34-44`): `/^(\d+)([smhd]?)$/` on the **trimmed** input, unit table
  `{s:1,m:60,h:3600,d:86400}`, bare number means seconds, `<= 0` refused, `> AUTH_KEY_MAX_TTL_SECONDS`
  (2 592 000) refused with its own message. Note `Number(match[1])` on an arbitrarily long digit
  string silently loses precision past 2^53; a Rust `u64::from_str` would error instead. Low stakes
  (the bound refuses it either way) but it is a divergence in the error *message*.
- `--uses` (`cli.ts:342-356`): **digits only**, `/^\d+$/`, deliberately not `Number()` — the comment
  names `0x10` and `1e21` as the reason. Then bounds `1 ..= 2_147_483_647` with two distinct
  messages. Port the regex, not a numeric parse.
- `--role` allowlist `["admin","member","viewer"]` with a special-cased message for `owner`
  (`cli.ts:62`, `cli.ts:331-339`).
- `describeAuthKeyState` (`invite.ts:174-179`) reads `info.revokedAt !== null` **first**. Against an
  unvalidated cast, an *absent* `revokedAt` is `undefined`, and `undefined !== null` is `true`, so a
  relay that omitted the field would report every key as `"revoked"`. In Rust with
  `Option<String>` + default this becomes `None`, which would read as "not revoked" — opposite
  answer. Decide deliberately; the relay always sends the field today
  (`AuthKeyInfo.revokedAt` is `Timestamp.nullable()`, i.e. required).

### `cadre users`, `cadre share`

`cli.ts:1293`: `(await res.json()) as { userId: string; displayName: string; online: boolean }[]` —
unvalidated. `cadre share` sends a body and reads only `res.ok`. No schemas.

### `cadre daemon enable|disable` (PR 5)

**No zod.** `autostart.ts` reads back its own registrations by **regex over XML, plist and INI**:
`/<Command>([\s\S]*?)<\/Command>/` and `/<Arguments>…/` and `/<Settings>…/` for schtasks
(`autostart.ts:394-400`), `/<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/` for launchd
(`autostart.ts:458`), `/^ExecStart=(.*)$/m` for systemd (`autostart.ts:530`), plus two hand-written
tokenizers, `parseWindowsArgs` (`autostart.ts:284`) and `parseSystemdExec` (`autostart.ts:314`).
None of this is schema work, but all of it is parsing that must be ported literally with its tests
— a real XML/plist library would accept and reject different inputs than these regexes do.

---

## 2. `PathStyleField` — the one that already shipped as a bug

`packages/protocol/src/paths.ts:59`:

```ts
export const PathStyleField = PathStyle.optional().catch(undefined);
```

The comment (`paths.ts:53-58`) states the rule: "an enum is a closed set on the wire, so a value
added later — by a newer peer talking to this one — would otherwise fail the *whole* message's parse
and take a machine's whole row with it."

`.catch()` swallows **every** failure of the wrapped schema, not just an unknown enum member —
measured in §1 under `MachineInfo`. It appears on three messages: `MachineInfo.pathStyle`
(`relay.ts:70`), `UplinkHello.pathStyle` (`relay.ts:222`, daemon → relay, not a CLI path) and
`DaemonInfoResult.pathStyle` (`events.ts:597`).

**`.catch()` appears nowhere else in `packages/protocol/src` or `packages/cli/src`.** Every other
enum on the wire — `Vendor`, `SessionState`, `SessionStatus`, `SessionMode`, `WorkspaceRole`,
`EventKind`, `RegistrySessionStatus`, `DaemonInfoResult.startedBy`, `LockRecord.startedBy` — is
closed and refuses. That asymmetry is itself the finding: the codebase has exactly one
forward-compatible enum field and a dozen that will fail a whole message when a newer peer adds a
value. The port must preserve the asymmetry (parity) and the PR should say so out loud, because the
next `pathStyle`-shaped incident will be `startedBy` or `EventKind`.

---

## 3. Schemas that exist but are **not** enforced — where Rust will be stricter by default

This is the mirror image of the `pathStyle` hazard and, for this port, the larger risk surface: nine
relay HTTP responses that TypeScript accepts blindly and that a `serde_json::from_str::<T>()` would
reject. Every one is a **wire contract**.

| endpoint | read at | cast to | protocol schema that exists but is not used |
|---|---|---|---|
| `POST /auth/challenge` | `transport/src/relay-client.ts:77` | `{challengeId, nonce}` | `AuthChallengeResponse` (`relay.ts:15`) |
| `POST /auth/verify` | `transport/src/relay-client.ts:83` | `{token}` | `AuthVerifyResponse` (`relay.ts:21`) |
| `POST /enroll/machine` | `cli/src/pair.ts:199-203` | `{machineId, workspaceId?, membership?}` | `EnrollMachineWithKeyResponse` (`relay.ts:621`) |
| `POST /auth/device/start` | `cli/src/pair.ts:244-246` | `{deviceCode,userCode,verificationUrl,interval,expiresAt}` | `DeviceAuthStartResponse` (`relay.ts:638`) |
| `POST /auth/device/poll` | `cli/src/pair.ts:249,260` | 4-way status union | `DeviceAuthPollResponse` (`relay.ts:660`) |
| `GET /workspaces` | `cli/src/invite.ts:72` | `WorkspaceInfo[]` | `WorkspaceInfo` (`relay.ts:463`) |
| `POST /workspaces` | `cli/src/invite.ts:76` | `WorkspaceInfo` | same |
| `POST /workspaces/:id/auth-keys` | `cli/src/invite.ts:141` | `{authKey, info}` | `AuthKeyCreateResponse` (`relay.ts:595`) |
| `GET /workspaces/:id/auth-keys` | `cli/src/invite.ts:158` | `AuthKeyInfo[]` | `AuthKeyInfo` (`relay.ts:551`) |
| `GET /users` | `cli/src/cli.ts:1293` | `{userId,displayName,online}[]` | none |
| error bodies (5 sites) | `pair.ts:196,241,257`, `invite.ts:65` | `{error?: string}` after `.catch(() => ({}))` | none |

Concrete divergences a naive `#[derive(Deserialize)]` would introduce:

- **`/auth/device/start` → `interval`.** TS reads `start.interval * 1000` (`pair.ts:275`). If the
  field is absent that is `NaN`, `setTimeout(NaN)` fires immediately, and the poll loop spins
  `pollLimit` (200) times before giving up with `"device login timed out"`. A required Rust `u32`
  errors on the *start* call instead. Both fail; the message and the timing differ.
- **`/auth/device/poll` → `status`.** TS compares against four literals and falls through to
  `throw new Error(\`device login ${poll.status}\`)` for anything else (`pair.ts:273`), so an
  unrecognised status produces `device login <whatever>`. A Rust tagged enum fails deserialization
  first, with a serde message.
- **`/auth/device/poll` → `userId`.** TS checks `if (!poll.userId) throw new Error("device login
  succeeded without userId")` (`pair.ts:263`) — an explicit, deliberate guard that only exists
  because nothing validated the response. Keep the guard even if the Rust struct makes it
  unreachable; deleting it deletes the error message.
- **`/enroll/machine` → `workspaceId` and `membership`.** `body.workspaceId ?? ""` and
  `body.membership ?? null` (`pair.ts:205,216`). Absent and `null` must both mean the same thing,
  and the resulting `""` is then written into `Binding.workspaceId`, which — per §1 — is exactly the
  required-but-may-be-empty field.
- **`AuthKeyInfo.revokedAt`.** Covered above; TS reads an absent field as *revoked*.
- **`WorkspaceInfo.role`.** `selectWorkspace` (`invite.ts:106`) filters on
  `MANAGING_ROLES.has(w.role)` — an unrecognised role string simply fails the set test and the
  workspace becomes non-manageable. A Rust `WorkspaceRole` enum would refuse the whole
  `/workspaces` response instead, breaking `cadre invite` and `cadre workspaces` outright.

**Recommendation for the porting PRs (PR 2 and PR 4):** decide explicitly, per endpoint, whether to
(a) reproduce the permissiveness with `serde_json::Value` plus the same field-by-field coercions, or
(b) tighten to the protocol schema and accept that some relay responses the TS CLI tolerated will
now be refused. Option (b) is defensible for most of these, but it is a **behaviour change on a wire
contract** and must be stated in the PR rather than arrived at by picking the obvious Rust type.

---

## 4. Plain schemas — nothing serde will get wrong

One line each, so the implementer can stop looking.

- `SessionListResult` (`events.ts:312`) — `type` literal + `z.array(SessionSummary)`; all the risk is
  in the element type.
- `SessionLifecycle` (`events.ts:318-333`) — literal + `SessionId` + `z.enum(["created","ended","error"])`
  + `SessionSummary` + optional `requestId`. Same note as above.
- `DaemonBindingInfo` (`events.ts:531-536`) — four strings, three `min(1)`, `workspaceId` optional.
- `VendorUnavailable` (`binding.ts:82-86`) — `Vendor` + `reason: z.string().min(1)`.
- `MachineCapability` (`binding.ts:56-59`) — `Vendor` + `SessionMode`, both closed enums, both refuse
  unknown members.
- `Viewer` (`events.ts:336-339`) — `UserId` + `DisplayName`, both `min(1)`.
- `PtyAttach` / `PtyDetach` (`pty.ts:31,95`) — literal + `SessionId` (+ optional `binary` boolean).
- `ClientHello`, `SessionAttach`, `SessionInput`, `PermissionDecision`, `TurnAcquire`,
  `TurnRelease`, `DaemonInfoCmd`, `DaemonShutdownCmd` (`commands.ts:167,139,115,124,220,226,261,269`)
  — send-side only; serde's serializer produces the right JSON as long as `#[serde(rename)]` matches
  the literal `type` string and `Option::None` is skipped (`#[serde(skip_serializing_if)]`), which
  matters because the CLI builds these with conditional spreads (`session-client.ts:135-139`,
  `run.ts:377-384`) rather than sending explicit `null`s.
- `SessionSpawn.args` has `.default({})` (`commands.ts:52`) and `SessionAttach.fromSeq` has
  `.default(0)` (`commands.ts:142`) — the CLI always sends both explicitly, so the defaults are
  daemon-side concerns only.
- `parseCliArgs` and friends (`cli.ts:213-644`) are `node:util.parseArgs`, not zod — pure local
  argument parsing, no wire exposure. Two behaviours worth preserving because they are deliberate
  and clap does not do them by default: `multiple: true` on the enrollment flags so a repeated flag
  is an **error** rather than last-one-wins (`onlyOnce`, `cli.ts:265-270`, with its exact message),
  and `allowPositionals: false` on the verbs that take none. The `--` split for `cadre run`
  (`cli.ts:495-497`) happens **before** the parser sees the argv and must stay that way.

---

## 5. What I could not determine

- **Whether `LockRecordSchema` and `DaemonErrorFileSchema` are already implemented in
  `crates/cadred`.** `crates/` is being actively edited by another agent, so I did not read it. The
  spec says `cadred` "already carries `lock.rs`", so the lock record may already have a Rust
  implementation — **it should be checked against the measured table in §1 before being reused**,
  particularly the `startedAt`-is-not-a-`Timestamp` behaviour and the future-`schema`-is-reaped rule.
- **Whether the relay actually can emit any of the values that would trip the closed enums** —
  `startedBy`, `EventKind`, `Vendor`, `SessionState`. I read the schemas, not the relay's emitters,
  so "a newer peer could send this" is an argument from the protocol's stated additive policy
  (`binding.ts:44-54`, `paths.ts:53-58`) rather than an observed event.
- **Exact zod error-message parity for `describeConfigError`.** I measured the three strings zod 3
  produces for the realistic cases (§1), but zod's message set is larger than three and the existing
  tests only assert substrings. Whether the port should reproduce zod's wording at all is a decision
  for the PR, not something the source settles.
- **`packages/cli/src/daemon.ts` and `host.ts`** are listed in the spec as already ported into
  `crates/cadred`. I inventoried `host.ts`'s `MirrorConfigSchema` anyway because `cadre up` still
  reaches it through `createSessionHostHandle`, and `pair.ts`'s schemas because `daemon.ts` calls
  `readBindings`. If `cadred` already owns those, the parity check moves from "port this" to "verify
  the existing Rust matches the measured table".
