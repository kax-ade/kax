# Phase 2 Plan 3 — Codex mirror + Codex take-over

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Mirror human-started **Codex** CLI sessions read-only (like Plan 1 did for Claude) and let a user take one over into a writable app-managed session (like Plan 2 did for Claude) — without cadred re-mirroring its own Codex sessions.

**Architecture:** A `codex-tail` adapter trio (`locateCodex`/`normalizeCodexRollout`/`CodexTailAdapter`) reuses `FileTailer` to tail `~/.codex/sessions/**/rollout-*.jsonl`. `MirrorDiscovery` generalizes from a single Claude `roots` to vendor **sources** (`{vendor, roots, locate, adapter}`); the daemon wires Claude + Codex sources. Because cadred can't pin the Codex session id, the `AgentSession` interface gains `vendorSessionId`; `CodexAppServerAdapter` exposes its `thread/start` id there, the manager records it in `claimedNativeIds`, and `isClaimed` consults it — so discovery skips cadred's own Codex rollouts (rollout **filename ULID == thread id**, verified). Codex take-over calls the app-server's `thread/resume` (which exists; continues the same thread — no fork).

**Tech Stack:** TypeScript (ESM/NodeNext), Zod, Vitest. No new deps.

**Spec:** `docs/superpowers/specs/2026-06-08-phase2-readonly-mirror-design.md` §5 (claimed-id), §6 (take-over), §7 (Codex).

**Builds on:** Plan 1 + Plan 2 (merged on `main`).

---

## Investigation facts (load-bearing — verified against codex-cli 0.133 + real ~/.codex)

- **Rollout path:** `~/.codex/sessions/YYYY/MM/DD/rollout-<ISO-ish-ts>-<ULID>.jsonl`.
- **Line 1** = `{"timestamp":..,"type":"session_meta","payload":{"id":"<ULID>","cwd":"..","originator":"codex-tui"|"cadre"|"codex_sdk_ts","source":"cli"|"exec"|"vscode",..}}`.
- **Other lines:** `{"type":"event_msg","payload":{"type":"agent_message"|"task_started"|"task_complete"|"user_message"|..,"message"?:..}}` and `{"type":"response_item","payload":{"type":"message","role":"user"|"assistant"|"developer","content":..}}` (+ tool/command records).
- **filename ULID == `session_meta.payload.id` == `thread/start` `thread.id`** (verified exact). This is the claimed-id key.
- **App-server resume:** `thread/resume` exists (codex 0.133 `app-server generate-json-schema`); primary param `threadId` (also accepts `cwd`, `approvalPolicy`, …). Our `CodexAppServerAdapter` currently only calls `thread/start`.
- **`CodexAppServerSession`** already captures `this.threadId` from `thread/start` (`adapter.ts:31,63`) but does not expose it.
- **`AgentSession`** (`packages/adapter/src/types.ts:14-23`) has no field for a vendor-native id.
- **`MirrorLocation.vendor`** is the literal `"claude"` (`claude-tail/locate.ts`) — must widen to the protocol `Vendor`.
- **`MirrorDiscovery`** hardcodes Claude (`new ClaudeTailAdapter()`, `locateClaude`, single `roots`).
- Existing `codex-app-server/normalize.ts` field mapping is the reference for the rollout normalizer.

---

## File Structure

**Create:**
- `packages/adapter/src/codex-tail/locate.ts` + `locate.test.ts`
- `packages/adapter/src/codex-tail/normalize.ts` + `normalize.test.ts`
- `packages/adapter/src/codex-tail/adapter.ts` + `adapter.test.ts`
- `packages/daemon/src/codex-mirror.e2e.test.ts`
- `packages/daemon/src/codex-takeover.e2e.test.ts`

**Modify:**
- `packages/adapter/src/claude-tail/locate.ts` — widen `MirrorLocation.vendor` to `Vendor`.
- `packages/adapter/src/types.ts` — add optional `vendorSessionId?: string` to `AgentSession`.
- `packages/adapter/src/codex-app-server/adapter.ts` — expose `vendorSessionId`; support `thread/resume` via `args.resumeThreadId`.
- `packages/adapter/src/index.ts` — export `CodexTailAdapter`, `locateCodex`, `normalizeCodexRollout`.
- `packages/daemon/src/manager.ts` — `claimedNativeIds` (claim from `vendorSessionId` in `startManaged`); `isClaimed` consults it; generalize `takeover` to Codex.
- `packages/daemon/src/manager.mirror.test.ts` — codex claim + codex takeover tests.
- `packages/daemon/src/mirror-discovery.ts` — replace `roots` with `sources: MirrorSource[]`.
- `packages/daemon/src/mirror-discovery.test.ts`, `mirror.e2e.test.ts`, `takeover.e2e.test.ts` — update to the `sources` API (Claude source helper).
- `packages/cli/src/host.ts` — add `codexSessionsRoot()`; wire a Codex source alongside Claude.
- `packages/cli/src/host.test.ts` — `codexSessionsRoot` test.

**No client change** — the read-only UI and "Take over" button (Plan 1/2) are vendor-agnostic; `session.takeover` already routes by the session's vendor in the daemon.

---

## Conventions

Same as Plans 1–2: Vitest colocated; explicit `.js` imports; build deps before daemon/cli tests (`pnpm --filter @cadre/protocol build && pnpm --filter @cadre/adapter build && pnpm --filter cadred build`); Conventional Commits (scopes `adapter`/`cadred`/`cli`); no AI co-author trailer; commit to `main`. Other unrelated work interleaves on `main` — when reviewing, scope to your own commit SHAs and stage only the files you changed.

---

## Milestone A — Adapter interface widening

### Task A1: Widen `MirrorLocation.vendor` + add `AgentSession.vendorSessionId`

**Files:** Modify `packages/adapter/src/claude-tail/locate.ts`, `packages/adapter/src/types.ts`. Test: `packages/adapter/src/types.test.ts` (exists).

- [ ] **Step 1: failing test** — add to `packages/adapter/src/types.test.ts` a compile-level assertion that `AgentSession.vendorSessionId` is an optional string (a typed object literal with and without the field both satisfy `AgentSession`). Example:

```ts
import { expectTypeOf } from "vitest";
import type { AgentSession } from "./types.js";

it("AgentSession.vendorSessionId is optional", () => {
  const withId = {
    events: (async function* () {})(), async send() {}, async respondPermission() {}, async stop() {},
    vendorSessionId: "abc",
  } satisfies AgentSession;
  const without = {
    events: (async function* () {})(), async send() {}, async respondPermission() {}, async stop() {},
  } satisfies AgentSession;
  expectTypeOf(withId.vendorSessionId).toEqualTypeOf<string | undefined>();
  expect(without).toBeDefined();
});
```
(If the file doesn't already import `expectTypeOf`/`it`/`expect`, add them; check how the existing `types.test.ts` is structured and match it. If `expectTypeOf` isn't used in the repo, a plain `satisfies AgentSession` assignment that compiles is sufficient — the typecheck is the test.)

- [ ] **Step 2:** `pnpm --filter @cadre/adapter test types` and `typecheck` — confirm FAIL (field doesn't exist).

- [ ] **Step 3: implement**
  - In `packages/adapter/src/types.ts`, add to the `AgentSession` interface:
    ```ts
      /** The vendor's own session/thread id, if the adapter can surface one (e.g. Codex
       * thread id). Used by the daemon to claim app-managed ids for discovery dedup. */
      readonly vendorSessionId?: string;
    ```
  - In `packages/adapter/src/claude-tail/locate.ts`, change `MirrorLocation`:
    ```ts
    import type { Vendor } from "@cadre/protocol";
    export interface MirrorLocation {
      vendor: Vendor;
      sessionId: string;
      resumeId: string;
      cwd: string;
    }
    ```
    `locateClaude` still returns `vendor: "claude"` — assignable to `Vendor`.

- [ ] **Step 4:** `pnpm --filter @cadre/adapter test` + `typecheck` — green/clean.

- [ ] **Step 5: commit**
```
feat(adapter): widen MirrorLocation vendor and add AgentSession.vendorSessionId

Prepares for Codex mirroring: MirrorLocation.vendor becomes the Vendor
union; AgentSession can surface a vendor-native session id for dedup.
```

---

## Milestone B — codex-tail trio

### Task B1: `locateCodex`

**Files:** Create `packages/adapter/src/codex-tail/locate.ts` + `locate.test.ts`.

`locateCodex(path)` returns `{ vendor: "codex", sessionId, resumeId, cwd }` where `sessionId === resumeId ===` the ULID, and `cwd` from the `session_meta` line. The ULID is the trailing `<8-4-4-4-12>` UUID in the filename `rollout-<ts>-<ULID>.jsonl`; cross-check / fall back to `session_meta.payload.id`.

- [ ] **Step 1: failing test** `packages/adapter/src/codex-tail/locate.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { locateCodex } from "./locate.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function tmp(name: string, content: string): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "cadre-cxloc-")); dirs.push(d);
  const p = join(d, name); await writeFile(p, content); return p;
}

const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";

describe("locateCodex", () => {
  it("extracts the ULID from the filename and cwd from session_meta", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`,
      JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", originator: "codex-tui" } }) + "\n");
    expect(await locateCodex(p)).toEqual({ vendor: "codex", sessionId: ULID, resumeId: ULID, cwd: "/home/me/proj" });
  });

  it("returns null when the first line is not session_meta / has no cwd", async () => {
    const p = await tmp(`rollout-2026-06-07T22-56-07-${ULID}.jsonl`, JSON.stringify({ type: "event_msg", payload: {} }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });

  it("returns null for a non-rollout filename", async () => {
    const p = await tmp("history.jsonl", JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/x" } }) + "\n");
    expect(await locateCodex(p)).toBeNull();
  });
});
```

- [ ] **Step 2:** test → FAIL (no module).

- [ ] **Step 3: implement** `packages/adapter/src/codex-tail/locate.ts`. Reuse the bounded first-line read pattern from `claude-tail/locate.ts` (`open` + read up to 64KiB + first `\n`). Parse the first line; require `type === "session_meta"` with a string `payload.cwd`. Extract the ULID via a regex on the basename: `/rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i`; if no match, return null. Prefer the filename ULID for `sessionId`/`resumeId` (it must equal `payload.id`; if you want, assert/fall back to `payload.id`). Return `{ vendor: "codex", sessionId: ulid, resumeId: ulid, cwd }`.

- [ ] **Step 4:** test + typecheck green.

- [ ] **Step 5: commit** `feat(adapter): locate codex rollout metadata (ULID + cwd)`

### Task B2: `normalizeCodexRollout`

**Files:** Create `packages/adapter/src/codex-tail/normalize.ts` + `normalize.test.ts`.

**FIRST inspect a real rollout** to confirm exact content shapes: read one file under `C:\Users\<you>\.codex\sessions\` (any recent `rollout-*.jsonl`) and note the precise shape of `response_item.payload` (message `content` — array of `{type,text}` vs string) and `event_msg.payload` for `agent_message`. Base the mapping + fixtures on the REAL records (redact any secrets).

Map one parsed rollout line → `NormalizedEvent[]` (mirror `codex-app-server/normalize.ts` intent):
- `session_meta` → `[]` (metadata; locate handles it).
- `event_msg`: `agent_message` → `assistant_text {text: payload.message}`; `task_started`/`task_complete`/`turn`-lifecycle → `status {phase: payload.type}`; an error type → `error {message}`.
- `response_item`: `message` role `assistant` → `assistant_text {text}` (extract text from the real content shape); tool/command records (`function_call`, `command_execution`, or whatever the real records are called) → `tool_call`/`tool_result` with `toolCallId`/`name`/`output` as available.
- Anything unrecognized (incl. `message` role user/developer) → `transcript_line {raw, parsed}`. JSON parse failure → `transcript_line {raw}`.

- [ ] **Step 1: failing test** `normalize.test.ts` with cases built from the REAL records you inspected: an `agent_message` event_msg → `assistant_text`; an assistant `response_item.message` → `assistant_text`; a `task_started` → `status`; an unrecognized line → `transcript_line`. Assert exact `NormalizedEvent` shapes.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** `normalizeCodexRollout(line: string): NormalizedEvent[]` — `JSON.parse` in try/catch (→ `transcript_line {raw}` on failure), then switch on `parsed.type` and `parsed.payload.type`. Defensive text extraction (string or `{type,text}[]` → joined). Unknown → `transcript_line {raw, parsed}`.
- [ ] **Step 4:** green.
- [ ] **Step 5: commit** `feat(adapter): normalize codex rollout records to NormalizedEvent`

### Task B3: `CodexTailAdapter` + exports

**Files:** Create `packages/adapter/src/codex-tail/adapter.ts` + `adapter.test.ts`; modify `packages/adapter/src/index.ts`.

Mirror `ClaudeTailAdapter` exactly, swapping the normalizer:

```ts
import { AsyncEventQueue } from "../internal/queue.js";
import { normalizeCodexRollout } from "./normalize.js";
import { FileTailer } from "../mirror/tail.js";
import { ReadOnlySessionError } from "../claude-tail/adapter.js";
import type { AgentAdapter, AgentSession, NormalizedEvent, SpawnOptions } from "../types.js";

export class CodexTailAdapter implements AgentAdapter {
  readonly id = "codex-tail";
  readonly vendor = "codex" as const;
  readonly capabilities = { interactiveApprovals: false };

  async start(opts: SpawnOptions): Promise<AgentSession> {
    const transcriptPath = opts.args?.transcriptPath;
    if (typeof transcriptPath !== "string" || transcriptPath.length === 0) {
      throw new Error("codex-tail requires a string args.transcriptPath");
    }
    const pollMs = typeof opts.args?.pollMs === "number" ? opts.args.pollMs : undefined;
    const tailer = new FileTailer(transcriptPath, pollMs !== undefined ? { pollMs } : {});
    const events = new AsyncEventQueue<NormalizedEvent>();
    void this.pump(tailer, events);
    tailer.start();
    return {
      events,
      async send() { throw new ReadOnlySessionError(); },
      async respondPermission() { throw new ReadOnlySessionError(); },
      async stop() { tailer.stop(); events.close(); },
    };
  }

  private async pump(tailer: FileTailer, events: AsyncEventQueue<NormalizedEvent>): Promise<void> {
    try {
      for await (const line of tailer.lines) {
        for (const ev of normalizeCodexRollout(line)) events.push(ev);
      }
    } finally {
      events.close();
    }
  }
}
```
Re-export `ReadOnlySessionError` from `claude-tail/adapter.ts` (it's already exported from the package index). Confirm the import path compiles; if cross-importing from `claude-tail` is awkward, move `ReadOnlySessionError` to a shared `mirror/` module and re-export from both (note it in your report if you do).

- [ ] **Step 1: failing test** `adapter.test.ts` mirroring `claude-tail/adapter.test.ts`: normalizes a recognized rollout line (agent_message → assistant_text); falls back to transcript_line for an unknown line; `send`/`respondPermission` reject with `ReadOnlySessionError`; `capabilities.interactiveApprovals === false`. Use temp files + a `take(events, n)` helper.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** the adapter; add to `packages/adapter/src/index.ts`:
```ts
export { CodexTailAdapter } from "./codex-tail/adapter.js";
export { locateCodex } from "./codex-tail/locate.js";
export { normalizeCodexRollout } from "./codex-tail/normalize.js";
```
- [ ] **Step 4:** `pnpm --filter @cadre/adapter test` (full) + `typecheck` — all green.
- [ ] **Step 5: commit** `feat(adapter): add read-only CodexTailAdapter for human-started codex sessions`

---

## Milestone C — CodexAppServerAdapter: surface id + resume

### Task C1: `vendorSessionId` + `thread/resume`

**Files:** Modify `packages/adapter/src/codex-app-server/adapter.ts`. Test: `packages/adapter/src/codex-app-server/adapter.test.ts` (exists — read it for the fake-transport harness).

- [ ] **Step 1: failing tests** — using the existing test's fake `connect`/transport (read `adapter.test.ts` + `client.test.ts` to see how requests are stubbed), add:
  - `vendorSessionId` returns the `thread/start` thread id after `start()`.
  - When `args.resumeThreadId` is provided, the adapter issues `thread/resume` with `{ threadId: <that id> }` (NOT `thread/start`), and `vendorSessionId` is that thread id.
  Assert by capturing the JSON-RPC method+params the fake client received.
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** in `adapter.ts`:
  - Add to `CodexAppServerSession` a getter: `get vendorSessionId(): string | undefined { return this.threadId; }`.
  - In `init`, branch on resume:
    ```ts
    const resumeThreadId = typeof opts.args?.resumeThreadId === "string" ? opts.args.resumeThreadId : undefined;
    if (resumeThreadId) {
      const result = (await this.client.request("thread/resume", {
        threadId: resumeThreadId, cwd: opts.cwd, approvalPolicy: "on-request",
      })) as { thread?: { id?: string } } | undefined;
      this.threadId = result?.thread?.id ?? resumeThreadId;
    } else {
      const result = (await this.client.request("thread/start", {
        cwd: opts.cwd, approvalPolicy: "on-request",
      })) as { thread?: { id?: string } } | undefined;
      this.threadId = result?.thread?.id;
    }
    ```
- [ ] **Step 4:** `pnpm --filter @cadre/adapter test codex-app-server` + full + typecheck — green. The opt-in `CADRE_LIVE_ADAPTER` live test must remain unaffected (it doesn't pass `resumeThreadId`).
- [ ] **Step 5: commit** `feat(adapter): codex app-server resume via thread/resume + expose vendorSessionId`

---

## Milestone D — Daemon: claimed native ids + Codex take-over

### Task D1: `claimedNativeIds` + generalize `takeover`

**Files:** Modify `packages/daemon/src/manager.ts`. Test: `packages/daemon/src/manager.mirror.test.ts`.

- [ ] **Step 1: failing tests** — using the existing `recordingAdapter(id, vendor)` helper (extend it to optionally set a `vendorSessionId` on the returned session), add:
  - **claim by vendorSessionId:** spawn an app-managed codex session whose adapter session reports `vendorSessionId: "ULID-1"`; assert `mgr.isClaimed("ULID-1") === true` (even though the manager sessionId differs).
  - **codex take-over:** adopt a human-started **codex** mirror (`vendor:"codex"`, `resumeId:"ULID-9"`); `session.takeover`; assert `ended:human-started` + `created:app-managed` lifecycles, the codex adapter received start args `{ resumeThreadId: "ULID-9" }` (NO forkSession/resume/sessionId), and `isClaimed("ULID-9") === true`.
  - Keep the Claude take-over test passing (claude still gets `{ resume, forkSession:true, sessionId:newId }`).
  Extend `recordingAdapter` e.g.:
  ```ts
  function recordingAdapter(id, vendor = "claude", vendorSessionId) {
    const starts = [];
    const adapter = { id, vendor, capabilities: { interactiveApprovals: true },
      async start(opts) { starts.push(opts.args);
        const q = new AsyncEventQueue(); q.close();
        return { events: q, async send(){}, async respondPermission(){}, async stop(){}, vendorSessionId }; } };
    return { adapter, starts };
  }
  ```
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** in `manager.ts`:
  - Add `private readonly claimedNativeIds = new Set<string>();`.
  - In `startManaged`, after `const agentSession = await adapter.start(...)` and before/after building the summary, claim a surfaced native id:
    ```ts
    if (agentSession.vendorSessionId) this.claimedNativeIds.add(agentSession.vendorSessionId);
    ```
  - Extend `isClaimed`:
    ```ts
    isClaimed(id: string): boolean {
      const s = this.summaries.get(id);
      if (s && s.class === "app-managed") return true;
      if (this.claimedNativeIds.has(id)) return true;
      return this.takenOver.has(id);
    }
    ```
  - Generalize `takeover` to both vendors (remove the `vendor !== "claude"` rejection):
    ```ts
    private async takeover(command: Extract<ClientCommandMsg, { type: "session.takeover" }>): Promise<void> {
      const summary = this.summaries.get(command.sessionId);
      if (!summary) { this.emitError(command.sessionId, `unknown session ${command.sessionId}`); return; }
      if (summary.class !== "human-started") { this.emitError(command.sessionId, "session is not a read-only mirror"); return; }
      const resumeId = this.mirrorResumeIds.get(command.sessionId) ?? command.sessionId;
      if (this.takenOver.has(resumeId)) return; // already taken over (e.g. double-click)
      const adapter = this.registry.resolve(summary.vendor);
      if (!adapter) { this.emitError(command.sessionId, `no ${summary.vendor} adapter available`); return; }
      const newId = this.newId();
      const args: Record<string, unknown> =
        summary.vendor === "claude"
          ? { resume: resumeId, forkSession: true, sessionId: newId }
          : { resumeThreadId: resumeId };
      this.takenOver.add(resumeId);
      await this.stop(command.sessionId);
      await this.startManaged(newId, adapter, {
        machineId: summary.machineId, vendor: summary.vendor, cwd: summary.cwd, args,
      });
    }
    ```
- [ ] **Step 4:** `pnpm --filter cadred test` (all, incl. existing claude takeover + claimed tests) + typecheck — green.
- [ ] **Step 5: commit** `feat(cadred): claim vendor-native ids and support codex take-over`

---

## Milestone E — Discovery: vendor sources

### Task E1: Generalize `MirrorDiscovery` to `sources`

**Files:** Modify `packages/daemon/src/mirror-discovery.ts`; update `mirror-discovery.test.ts`, `mirror.e2e.test.ts`, `takeover.e2e.test.ts`.

- [ ] **Step 1: update tests first (they define the new API).** Add a `MirrorSource` shape to the options and replace `roots: [root]` with `sources: [claudeSource([root])]` in every existing discovery/e2e test, via a local helper:
```ts
import { ClaudeTailAdapter, locateClaude } from "@cadre/adapter";
const claudeSource = (roots: string[]) => ({ vendor: "claude" as const, roots, locate: locateClaude, adapter: new ClaudeTailAdapter() });
```
Then add ONE new test: a Codex rollout under a codex root is mirrored as `human-started vendor:"codex"`:
```ts
import { CodexTailAdapter, locateCodex } from "@cadre/adapter";
it("mirrors a human-started codex rollout via a codex source", async () => {
  const root = await tmpRoot();
  const day = join(root, "2026", "06", "08"); await mkdir(day, { recursive: true });
  const ULID = "019ea295-811a-7ec2-9e24-84a4b0ea5698";
  await writeFile(join(day, `rollout-2026-06-08T10-00-00-${ULID}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", originator: "codex-tui" } }) + "\n");
  const { mgr, events } = makeManager();
  const disc = new MirrorDiscovery({ manager: mgr, machineId: "local", pollMs: 5,
    sources: [{ vendor: "codex", roots: [root], locate: locateCodex, adapter: new CodexTailAdapter() }] });
  await disc.scanOnce(); await flush();
  const created = events.find((e): e is Extract<DaemonEventMsg,{type:"session.lifecycle"}> => e.type==="session.lifecycle" && e.change==="created");
  expect(created?.summary).toMatchObject({ sessionId: ULID, class: "human-started", vendor: "codex", cwd: "/home/me/proj" });
  await disc.stop();
});
```

- [ ] **Step 2:** run discovery tests → FAIL (API mismatch: `sources` not accepted; old `roots` gone).

- [ ] **Step 3: implement** the refactor in `mirror-discovery.ts`:
  - Add and export:
    ```ts
    import type { MirrorLocation } from "@cadre/adapter";
    import type { AgentAdapter } from "@cadre/adapter";
    export interface MirrorSource {
      vendor: import("@cadre/protocol").Vendor;
      roots: string[];
      locate: (path: string) => Promise<MirrorLocation | null>;
      adapter: AgentAdapter;
    }
    ```
  - `MirrorDiscoveryOptions`: replace `roots: string[]` with `sources: MirrorSource[]`. Remove the internal `private readonly tailAdapter = new ClaudeTailAdapter();` and the top-level `import { ClaudeTailAdapter, locateClaude }`.
  - `scanOnce`: iterate `for (const source of this.opts.sources) for (const root of source.roots) for (const path of await this.findJsonl(root)) { ... await this.adopt(source, path, info.size, now); }`. The claimed-path fast skip and the existing-tracked branch are unchanged (they don't need the source).
  - `adopt(source, path, size, now)`: `const loc = await source.locate(path)` and `const agent = await source.adapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs } })`. Everything else (tracked, isClaimed, manager.adopt with `vendor: loc.vendor`, `resumeId: loc.resumeId`) unchanged.
  - `start()`: watch `this.opts.sources.flatMap(s => s.roots)` instead of `this.opts.roots`.
  - Export `MirrorSource` from `packages/daemon/src/index.ts`.

- [ ] **Step 4:** `pnpm --filter cadred test` — all green (updated existing tests + the new codex source test). `typecheck` clean.

- [ ] **Step 5: commit** `refactor(cadred): discover mirrors from per-vendor sources`

---

## Milestone F — Wiring

### Task F1: Wire the Codex source into the daemon

**Files:** Modify `packages/cli/src/host.ts`; test `packages/cli/src/host.test.ts`.

- [ ] **Step 1: failing test** — add:
```ts
import { codexSessionsRoot } from "./host.js";
it("codexSessionsRoot points at ~/.codex/sessions", () => {
  expect(codexSessionsRoot()).toBe(join(homedir(), ".codex", "sessions"));
});
```
- [ ] **Step 2:** FAIL.
- [ ] **Step 3: implement** in `host.ts`:
  - Import `ClaudeTailAdapter, locateClaude, CodexTailAdapter, locateCodex` from `@cadre/adapter`.
  - Add `export function codexSessionsRoot(): string { return join(homedir(), ".codex", "sessions"); }`.
  - In `createSessionHostHandle`, replace the `roots: [claudeProjectsRoot()]` discovery construction with `sources`:
    ```ts
    const discovery = new MirrorDiscovery({
      manager,
      machineId: options.machineId ?? "local",
      sources: [
        { vendor: "claude", roots: [claudeProjectsRoot()], locate: locateClaude, adapter: new ClaudeTailAdapter() },
        { vendor: "codex", roots: [codexSessionsRoot()], locate: locateCodex, adapter: new CodexTailAdapter() },
      ],
    });
    ```
- [ ] **Step 4:** `pnpm --filter cadre test` + `typecheck` — green (existing cli tests inject a host, so no scanning; the new unit test passes).
- [ ] **Step 5: commit** `feat(cli): mirror human-started codex sessions in cadre up`

---

## Milestone G — End-to-end

### Task G1: Codex mirror + take-over e2e

**Files:** Create `packages/daemon/src/codex-mirror.e2e.test.ts` and `packages/daemon/src/codex-takeover.e2e.test.ts`.

Model them on `mirror.e2e.test.ts` / `takeover.e2e.test.ts` (with the `sources` API and a `waitFor` helper):

- **codex-mirror.e2e:** write a codex rollout fixture (session_meta + an `agent_message` event_msg) under a temp codex root; `MirrorDiscovery` with a codex source (`locateCodex` + `CodexTailAdapter`); `scanOnce`; assert `created human-started vendor:"codex"`; `session.attach` replays an `assistant_text`; `session.input` rejected ("read-only").
- **codex-takeover.e2e:** same discovery; register a fake `"codex-app-server"` recording adapter in the registry (so `registry.resolve("codex")` → it; default codex id is `codex-app-server`); `session.takeover` on the codex mirror; assert `ended` (human-started) + `created` (app-managed), the recording adapter got `{ resumeThreadId: <ULID> }`, `isClaimed(ULID)` true, and a re-scan does not re-mirror the rollout. If the fake adapter session also reports `vendorSessionId: <ULID>`, assert the dedup holds via that too.

Use `waitFor` (copy the helper). Build deps first.

- [ ] **Step 1:** write both tests.
- [ ] **Step 2:** `pnpm --filter cadred test codex` — both pass; run twice for stability.
- [ ] **Step 3:** full `pnpm -r build && pnpm -r test` + typechecks across protocol/adapter/cadred/cli — all green.
- [ ] **Step 4: commit** `test(cadred): e2e for codex mirror and codex take-over`

---

## Self-Review

- **Spec coverage:** §7 Codex format/locate/normalize/adapter (B1–B3), vendor-agnostic discovery (E1), wiring (F1); §5 claimed-id via `vendorSessionId`/`claimedNativeIds` (A1, C1, D1); §6 Codex take-over via `thread/resume`, continue-same-thread (C1, D1). e2e (G1).
- **Type consistency:** `MirrorLocation.vendor: Vendor` (A1) consumed by `locateCodex` (B1) and `manager.adopt`'s `vendor:` (E1); `AgentSession.vendorSessionId` (A1) set by `CodexAppServerSession` getter (C1) and read in `startManaged` (D1); `MirrorSource.{vendor,roots,locate,adapter}` (E1) constructed in host.ts (F1) and tests; `takeover` args `{resumeThreadId}` (D1) consumed by `CodexAppServerSession.init` (C1).
- **No client change needed:** the take-over button sends `session.takeover{sessionId}`; the daemon routes by the mirror's stored vendor. Confirmed vendor-agnostic.
- **Placeholders:** B2's exact content-shape mapping is intentionally "inspect a real rollout first" — the record TYPES are known; only the message `content` sub-shape needs confirming against a live file, and the fallback (`transcript_line`) guarantees visibility regardless.

## Out of scope (tracked)

- **Codex take-over race:** Codex resume continues the *same* thread (no fork), so cadred and an still-open human TUI would share a thread — same idle-terminal convention as §6, but without Claude's file-level fork isolation. Documented; not enforced.
- Rich rendering of user-role messages (shown as `transcript_line`) — consistent with the Claude mirror today.
- Codex `originator: "cadre"` is available as a secondary dedup signal but unused (claimed-id is the chosen mechanism).
