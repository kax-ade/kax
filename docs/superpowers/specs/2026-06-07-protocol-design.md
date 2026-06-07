# @cadre/protocol — Design

> Status: Approved · Date: 2026-06-07 · Component: `protocol` (DESIGN.md §4, §8)

## Purpose

`@cadre/protocol` is the shared, vendor-agnostic message schema exchanged
between daemon and clients over the P2P data path (DESIGN.md §8). It is the
single contract every other package (`cadred`, `cadre-relay`, `cadre` CLI,
`@cadre/client`) builds against. This design covers the first cut: a minimal
vertical slice of the schema plus the tooling to author and evolve it.

## Constraints

- **Schema is not fixed.** It will change rapidly during development. The
  authoring approach must make rename/restructure cheap and keep types and
  validation from drifting apart.
- **Zero-trust boundary (DESIGN.md §10).** Payloads arrive decrypted but
  untrusted over the network. Inbound messages must be validated at the
  boundary before use.
- **TS-first monorepo (DESIGN.md §12).** Consumed as a workspace package via
  `workspace:*`.

## Approach: Zod schema-first

Each message is defined as a Zod schema; its TypeScript type is **inferred**
via `z.infer`. There is exactly one definition to edit per message, so a field
rename moves types and validation together.

- **Outbound** code constructs messages using the inferred types.
- **Inbound** code runs raw payloads through `safeParse` at the boundary and
  handles the typed failure, rather than throwing.

This was chosen over hand-written TS interfaces (no runtime checking — hostile
or malformed payloads slip through) and over types-plus-separate-validators
(two artifacts to keep in sync, costly under rapid churn).

## Scope: minimal vertical slice

Implement only the messages the Phase 1a CLI needs to spawn a session, stream
events, send input, and answer permission prompts. Defer `presence` and
`turn.acquire`/`turn.release` to a later slice.

Two top-level discriminated unions keyed on the `type` field:

### `ClientCommand` (client → daemon)

| `type` | Fields |
| --- | --- |
| `session.spawn` | `machineId`, `vendor` (`claude` \| `codex`), `cwd`, `args` |
| `session.input` | `sessionId`, `userId`, `text`, `clientMsgId` |
| `permission.decision` | `sessionId`, `requestId`, `userId`, `decision` (`allow` \| `deny`), `scope` (`once` \| `session`) |

### `DaemonEvent` (daemon → client)

| `type` | Fields |
| --- | --- |
| `session.event` | `sessionId`, `seq`, `ts`, `event: { kind, data }` |

`event.kind` ∈ `assistant_text` \| `tool_call` \| `tool_result` \|
`permission_request` \| `status` \| `error` \| `transcript_line`.

`event.data` is `z.unknown()` for now — deliberately loose so the normalized
vendor payloads (Claude SDK / Codex app-server) can firm up later without
blocking this slice.

- `seq` (per-session monotonic) enables ordered replay after reconnect.
- `clientMsgId` enables idempotent send / dedupe.

## Public API (`src/index.ts`)

For each message: the Zod schema (e.g. `SessionInput`) and its inferred type
(e.g. `SessionInputMsg`). Plus:

- `ClientCommand` / `DaemonEvent` — the two union schemas and inferred types.
- `decodeClientCommand(raw): SafeParseReturnType` and
  `decodeDaemonEvent(raw): SafeParseReturnType` — boundary validators that
  return Zod `safeParse` results (no throwing).
- `PROTOCOL_VERSION` — a string constant for the future handshake.

## Package layout

```
packages/protocol/
  src/
    primitives.ts     # shared scalars: id types, timestamp, vendor enum
    commands.ts       # client → daemon messages + ClientCommand union
    events.ts         # daemon → client messages + DaemonEvent union
    envelope.ts       # decodeClientCommand / decodeDaemonEvent helpers
    version.ts        # PROTOCOL_VERSION
    index.ts          # public exports
  tsconfig.json
  tsup.config.ts
  package.json
```

## Tooling

- **Build:** `tsup` — emits ESM + `.d.ts`. Fast rebuilds suit rapid schema
  churn.
- **Tests:** `vitest`.
- **Types:** a root `tsconfig.base.json` is added for shared compiler options;
  the package's `tsconfig.json` extends it.
- **Dependencies:** `zod` (runtime). Dev: `tsup`, `vitest`, `typescript`.
- **Scripts:** `build`, `test`, `typecheck` (so the root `pnpm -r` scripts pick
  it up).

## Testing approach

Vitest specs per message, doubling as executable documentation:

- A valid payload parses and yields the expected typed object.
- A missing or wrong-typed required field fails validation.
- The union discriminates a payload to the correct member by `type`.
- An unknown `type` value is rejected.

## Out of scope (this slice)

- `presence`, `turn.acquire`, `turn.release` messages.
- Concrete shapes for `session.event.data` per vendor (stays `unknown`).
- Encryption / transport framing — `@cadre/protocol` defines payloads only;
  the data path (DESIGN.md §5) wraps them.
- Protocol version negotiation logic (only the constant is defined now).
