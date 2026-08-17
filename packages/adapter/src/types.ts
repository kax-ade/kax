import type { EventKind } from "@cadre/protocol";

/**
 * One entry of a normalized session log: a protocol event kind plus its payload.
 *
 * The only type this package still owns. The adapter interfaces that used to sit beside it
 * (`AgentAdapter`, `AgentSession`, `SpawnOptions`, `PtyChannel`, `ApprovalDecider`) described
 * *driving* a vendor process, which is Rust's job now — they moved to `packages/daemon`, the
 * last TypeScript consumer, and die with it. See DESIGN.md §4.2.
 */
export type NormalizedEvent = { kind: EventKind; data: unknown };
