# Phase 2 Plan 2 — Take-Over (resume a Claude mirror into a writable session)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a user turn a read-only human-started Claude mirror into a writable app-managed session by forking it via the Claude SDK's session resume — and fix the latent Plan 1 gap where cadred's own app-managed Claude sessions would be re-discovered and mirrored as duplicates.

**Architecture:** Take-over forks the mirrored conversation: the daemon spawns a new app-managed session with `args: { resume: <resumeId>, forkSession: true, sessionId: <newId> }`. No adapter change is needed — `ClaudeAdapter` already forwards `args` into the SDK `options`, and the SDK exposes `resume`/`forkSession`/`sessionId`. The same investigation showed cadred's app-managed Claude sessions persist transcripts into `~/.claude/projects`, so we make cadred pass its own `sessionId` to the SDK on every Claude spawn (transcript stem = a known id) and have discovery skip any transcript whose stem is **claimed** (`SessionManager.isClaimed`) — i.e. belongs to an app-managed session or a taken-over resume id. This one mechanism fixes the duplicate-mirror bug and serves as take-over dedup.

**Tech Stack:** TypeScript (ESM/NodeNext), Zod (protocol), Vitest, React (client). Claude only (Codex take-over is Plan 3).

**Spec:** `docs/superpowers/specs/2026-06-08-phase2-readonly-mirror-design.md` §5 (claimed-id dedup), §6 (fork take-over), §8 (client).

**Builds on:** Plan 1 (`docs/superpowers/plans/2026-06-08-phase2-mirror-foundation.md`), fully merged on `main`.

---

## Investigation facts (load-bearing)

- Claude Agent SDK `Options` (verified in `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`): `resume?: string` (session id to resume), `forkSession?: boolean` ("resumed sessions fork to a new session ID rather than continuing"), `sessionId?: string` ("cannot be used with resume unless forkSession is also set"), `persistSession?: boolean` (default true; writes `~/.claude/projects/<encoded-cwd>/<sessionId>.jsonl`).
- `ClaudeAdapter.start` (`packages/adapter/src/claude/adapter.ts:39-54`) spreads `...(opts.args ?? {})` into the SDK `options`, so `resume`/`forkSession`/`sessionId` pass straight through. **No adapter change required for Claude.**
- For a Claude mirror, `locateClaude` returns `resumeId === sessionId === <transcript filename stem>`; `MirrorDiscovery` adopts using that stem as the manager `sessionId`. So a Claude mirror's manager `sessionId` already equals its resume id.
- Codex resume (`thread/resume`) is NOT implemented — only `thread/start`. Take-over for Codex is out of scope here (Plan 3).

---

## File Structure

**Modify:**
- `packages/protocol/src/commands.ts` — add `SessionTakeover` command + to `ClientCommand` union.
- `packages/protocol/src/commands.test.ts` — parse test for the new command.
- `packages/daemon/src/manager.ts` — inject `sessionId` on Claude spawn; add `isClaimed()`, a `takenOver` set, a `mirrorResumeIds` map (set in `adopt`, cleared in `stop`); add the `session.takeover` handler; refactor spawn's body into a reusable `startManaged()`.
- `packages/daemon/src/manager.mirror.test.ts` — extend with isClaimed + takeover unit tests (or a new `manager.takeover.test.ts`).
- `packages/daemon/src/mirror-discovery.ts` — pass `resumeId` to `adopt`; skip transcripts whose stem `isClaimed`.
- `packages/daemon/src/mirror-discovery.test.ts` — test that a claimed-stem transcript is not mirrored.
- `packages/client/src/store/controller.ts` (and the controller interface/type it implements) — add `takeover(sessionId)`.
- `packages/client/src/App.tsx` — render a "Take over" button + warning for human-started running sessions; follow the created app-managed session.
- `packages/client/src/store/store.ts` — pending-takeover tracking + auto-select on the next app-managed `created` lifecycle.
- `packages/client/src/components/components.test.tsx` (and/or `store/store.test.ts`) — UI + store tests.

**Create:**
- `packages/daemon/src/takeover.e2e.test.ts` — daemon-level e2e.

---

## Conventions (read before starting)

- Same as Plan 1: Vitest colocated tests; `flush`/`waitFor` helpers as in `mirror-discovery.test.ts`/`mirror.e2e.test.ts`; explicit `.js` import extensions; commit per Conventional Commits with DESIGN.md scopes (`protocol`/`cadred`/`desktop`); no AI co-author trailer; commit to `main`.
- **Build ordering:** workspace deps resolve via built `dist/`. Before running daemon/cli/client tests after touching protocol/adapter/daemon, run `pnpm --filter @cadre/protocol build && pnpm --filter @cadre/adapter build && pnpm --filter cadred build`.
- Run per-package: `pnpm --filter <pkg> test`, `pnpm --filter <pkg> typecheck`.

---

## Milestone A — Protocol: `session.takeover`

### Task A1: Add the `SessionTakeover` command

**Files:**
- Modify: `packages/protocol/src/commands.ts`
- Test: `packages/protocol/src/commands.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `packages/protocol/src/commands.test.ts` (extend the existing import from `./commands.js` to include `ClientCommand`):

```ts
describe("SessionTakeover", () => {
  it("parses a session.takeover command", () => {
    const msg = { type: "session.takeover", sessionId: "s-1", userId: "u-1", clientMsgId: "c-1" };
    const parsed = ClientCommand.parse(msg);
    expect(parsed).toEqual(msg);
  });

  it("rejects a takeover missing userId", () => {
    const r = ClientCommand.safeParse({ type: "session.takeover", sessionId: "s-1", clientMsgId: "c-1" });
    expect(r.success).toBe(false);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter @cadre/protocol test commands`
Expected: FAIL — `session.takeover` is not a member of the union.

- [ ] **Step 3: Implement**

In `packages/protocol/src/commands.ts`, after `SessionAttach` add:

```ts
export const SessionTakeover = z.object({
  type: z.literal("session.takeover"),
  sessionId: SessionId,
  userId: UserId,
  clientMsgId: ClientMsgId,
});
export type SessionTakeoverMsg = z.infer<typeof SessionTakeover>;
```

Add `SessionTakeover` to the `ClientCommand` discriminated union:

```ts
export const ClientCommand = z.discriminatedUnion("type", [
  SessionSpawn,
  SessionInput,
  PermissionDecision,
  SessionList,
  SessionAttach,
  SessionTakeover,
]);
```

- [ ] **Step 4: Run test to verify it passes**

Run: `pnpm --filter @cadre/protocol test commands`
Expected: PASS.

- [ ] **Step 5: Typecheck**

Run: `pnpm --filter @cadre/protocol typecheck`
Expected: clean. (The daemon's `handle()` switch does not yet have a `session.takeover` case, but its switch has no `default: never` exhaustiveness assertion today, so daemon typecheck is unaffected. The case is added in Task B2.)

- [ ] **Step 6: Commit**

```bash
git add packages/protocol/src/commands.ts packages/protocol/src/commands.test.ts
git commit -m "feat(protocol): add session.takeover command

Client request to resume a human-started mirror into a writable
app-managed session. See Phase 2 spec §6."
```

---

## Milestone B — Daemon: claimed-id dedup + known sessionId + take-over

### Task B1: Inject cadred's `sessionId` on Claude spawn + `isClaimed`

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.mirror.test.ts`

This fixes the duplicate-mirror bug: cadred passes its own `sessionId` to the Claude SDK so the transcript stem is a known id, and exposes `isClaimed()` for discovery to skip.

- [ ] **Step 1: Write the failing test**

Add to `packages/daemon/src/manager.mirror.test.ts`. First add a helper adapter that records `start` args, then tests:

```ts
// Adapter that records the args it was started with (registered under a chosen id/vendor).
function recordingAdapter(id: string, vendor: "claude" | "codex" = "claude") {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id,
    vendor,
    capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const queue = new AsyncEventQueue<NormalizedEvent>();
      queue.close();
      return { events: queue, async send() {}, async respondPermission() {}, async stop() {} };
    },
  };
  return { adapter, starts };
}

describe("SessionManager claimed ids", () => {
  it("injects its own sessionId into args when spawning a claude session", async () => {
    const { adapter, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "gen-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(starts[0]).toMatchObject({ sessionId: "gen-1" });
  });

  it("isClaimed is true for an app-managed session id and false otherwise", async () => {
    const { adapter } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "app-1", now: () => "T" });
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    expect(mgr.isClaimed("app-1")).toBe(true);
    expect(mgr.isClaimed("nope")).toBe(false);
  });
});
```

(Ensure the test file imports `AgentAdapter`, `AgentSession`, `NormalizedEvent`, `AsyncEventQueue` from `@cadre/adapter` — the existing file already imports most; add any missing.)

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test mirror`
Expected: FAIL — `isClaimed` is not a function; `sessionId` not injected.

- [ ] **Step 3: Implement**

In `packages/daemon/src/manager.ts`:

(a) Add private fields (near the other `private readonly` maps):

```ts
  private readonly takenOver = new Set<string>();
  private readonly mirrorResumeIds = new Map<string, string>();
```

(b) Refactor `spawn` to inject `sessionId` for Claude and delegate to a reusable `startManaged`. Replace the current `spawn` + `startSession` with:

```ts
  private spawn(command: Extract<ClientCommandMsg, { type: "session.spawn" }>): void {
    const adapterId = typeof command.args.adapterId === "string" ? command.args.adapterId : undefined;
    const adapter = this.registry.resolve(command.vendor, adapterId);
    if (!adapter) {
      const resolvedId = adapterId ?? defaultIdHint(command.vendor);
      this.emitError(this.newId(), `no adapter for vendor ${command.vendor} (id ${resolvedId})`);
      return;
    }
    const sessionId = this.newId();
    // Pass our own id to the Claude SDK so the persisted transcript stem is a known id
    // (lets discovery skip cadred's own sessions via isClaimed). See spec §5.
    const args =
      command.vendor === "claude" ? { ...command.args, sessionId } : command.args;
    void this.startManaged(sessionId, adapter, {
      machineId: command.machineId,
      vendor: command.vendor,
      cwd: command.cwd,
      args,
    });
  }

  private async startManaged(
    sessionId: string,
    adapter: AgentAdapter,
    p: { machineId: string; vendor: Vendor; cwd: string; args?: Record<string, unknown> },
  ): Promise<void> {
    try {
      const agentSession = await adapter.start({ cwd: p.cwd, args: p.args });
      const summary: SessionSummary = {
        sessionId,
        machineId: p.machineId,
        vendor: p.vendor,
        cwd: p.cwd,
        status: "running",
        startedAt: this.now(),
        lastSeq: -1,
        class: "app-managed",
      };
      this.register(sessionId, summary, agentSession);
    } catch (err) {
      this.emitError(sessionId, err instanceof Error ? err.message : String(err));
    }
  }
```

(c) Add `isClaimed` (public):

```ts
  /** True if a transcript with this id should NOT be mirrored: it belongs to an
   * app-managed session, or its resume id was taken over. See spec §5. */
  isClaimed(id: string): boolean {
    const s = this.summaries.get(id);
    if (s && s.class === "app-managed") return true;
    return this.takenOver.has(id);
  }
```

(d) In `stop(sessionId)`, also drop any stored resume id (add after `this.summaries.delete(sessionId);`):

```ts
    this.mirrorResumeIds.delete(sessionId);
```

- [ ] **Step 4: Run tests**

Run: `pnpm --filter cadred test` (build deps first if needed)
Expected: new tests pass; existing manager/session tests still pass. If a pre-existing test asserts the EXACT `args` object passed to a claude `start`, update it to allow the injected `sessionId` (the injection is intended). Note any such change.

Run: `pnpm --filter cadred typecheck`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.mirror.test.ts
git commit -m "feat(cadred): claim app-managed session ids and pin claude session id

Pass cadred's own sessionId to the Claude SDK on spawn so the persisted
transcript stem is a known id, and add isClaimed() so discovery can skip
cadred's own sessions. Fixes duplicate mirroring of app-managed sessions.
See spec §5."
```

### Task B2: `session.takeover` handler + `adopt` resumeId

**Files:**
- Modify: `packages/daemon/src/manager.ts`
- Test: `packages/daemon/src/manager.mirror.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `packages/daemon/src/manager.mirror.test.ts`:

```ts
describe("SessionManager takeover", () => {
  it("forks a human-started mirror into a writable app-managed session", async () => {
    const { adapter: claude, starts } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(claude);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `gen-${++n}`, now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));

    // Adopt a claude mirror whose resume id is its own transcript stem.
    mgr.adopt({ sessionId: "human-9", machineId: "local", vendor: "claude", cwd: "/x", agent: readOnlyAgent(), resumeId: "human-9" });
    await flush();
    events.length = 0;

    mgr.handle({ type: "session.takeover", sessionId: "human-9", userId: "u", clientMsgId: "c" });
    await flush();

    // mirror ended, new app-managed created
    const changes = events
      .filter((e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> => e.type === "session.lifecycle")
      .map((e) => `${e.change}:${e.summary.class}`);
    expect(changes).toContain("ended:human-started");
    expect(changes).toContain("created:app-managed");

    // forked resume args were passed to the claude adapter
    expect(starts.at(-1)).toMatchObject({ resume: "human-9", forkSession: true, sessionId: "gen-1" });

    // resume id is now claimed (discovery won't re-mirror it)
    expect(mgr.isClaimed("human-9")).toBe(true);
  });

  it("rejects takeover on an app-managed session", async () => {
    const { adapter } = recordingAdapter("claude", "claude");
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const mgr = new SessionManager({ registry, newId: () => "a-1", now: () => "T" });
    const events: DaemonEventMsg[] = [];
    mgr.onEvent((e) => events.push(e));
    mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} });
    await flush();
    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "a-1", userId: "u", clientMsgId: "c" });
    await flush();
    const err = events.find(
      (e): e is Extract<DaemonEventMsg, { type: "session.event" }> =>
        e.type === "session.event" && e.event.kind === "error",
    );
    expect(err?.event.data).toMatchObject({ message: expect.stringContaining("not a read-only mirror") });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test mirror`
Expected: FAIL — takeover not handled; `adopt` has no `resumeId`.

- [ ] **Step 3: Implement**

In `packages/daemon/src/manager.ts`:

(a) Extend `adopt`'s params and store the resume id. Change the `adopt` signature to add `resumeId?: string` and, before `this.register(...)`, add:

```ts
    if (params.resumeId) this.mirrorResumeIds.set(params.sessionId, params.resumeId);
```

So the signature becomes:

```ts
  adopt(params: {
    sessionId: string;
    machineId: string;
    vendor: Vendor;
    cwd: string;
    agent: AgentSession;
    sessionClass?: SessionClass;
    resumeId?: string;
  }): void {
```

(b) Add a `session.takeover` case to `handle`:

```ts
      case "session.takeover":
        void this.takeover(command);
        return;
```

(c) Add the `takeover` method:

```ts
  /** Fork a human-started Claude mirror into a writable app-managed session via the
   * SDK's session resume. Claude only in Plan 2. See spec §6. */
  private async takeover(command: Extract<ClientCommandMsg, { type: "session.takeover" }>): Promise<void> {
    const summary = this.summaries.get(command.sessionId);
    if (!summary) {
      this.emitError(command.sessionId, `unknown session ${command.sessionId}`);
      return;
    }
    if (summary.class !== "human-started") {
      this.emitError(command.sessionId, "session is not a read-only mirror");
      return;
    }
    if (summary.vendor !== "claude") {
      this.emitError(command.sessionId, `take-over not supported for ${summary.vendor} yet`);
      return;
    }
    const adapter = this.registry.resolve("claude");
    if (!adapter) {
      this.emitError(command.sessionId, "no claude adapter available");
      return;
    }
    const resumeId = this.mirrorResumeIds.get(command.sessionId) ?? command.sessionId;
    const { machineId, cwd } = summary;
    this.takenOver.add(resumeId);
    // Stop/remove the mirror first (emits its ended lifecycle, frees its tailer).
    await this.stop(command.sessionId);
    // Fork the conversation into a new app-managed session under a fresh known id.
    const newId = this.newId();
    await this.startManaged(newId, adapter, {
      machineId,
      vendor: "claude",
      cwd,
      args: { resume: resumeId, forkSession: true, sessionId: newId },
    });
  }
```

- [ ] **Step 4: Run tests**

Run: `pnpm --filter cadred test mirror` then `pnpm --filter cadred test`
Expected: new takeover tests pass; all existing tests still pass.
Run: `pnpm --filter cadred typecheck`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/manager.ts packages/daemon/src/manager.mirror.test.ts
git commit -m "feat(cadred): implement session.takeover (fork claude mirror to writable)

Resolve a human-started Claude mirror's resume id, mark it claimed, stop
the mirror, and spawn a forked app-managed resume (resume + forkSession +
own sessionId). Codex take-over deferred to Plan 3. See spec §6."
```

---

## Milestone C — Discovery: skip claimed transcripts

### Task C1: Pass resumeId to adopt + skip claimed stems

**Files:**
- Modify: `packages/daemon/src/mirror-discovery.ts`
- Test: `packages/daemon/src/mirror-discovery.test.ts`

- [ ] **Step 1: Write the failing test**

Add to `packages/daemon/src/mirror-discovery.test.ts`:

```ts
it("does not mirror a transcript whose stem is a claimed app-managed id", async () => {
  const root = await tmpRoot();
  await writeTranscript(root, "owned-1", "/x");
  const { mgr, events } = makeManager();
  // Pretend an app-managed session already owns this id.
  const claudeRec = {
    id: "claude", vendor: "claude" as const, capabilities: { interactiveApprovals: true },
    async start() { const q = new (await import("@cadre/adapter")).AsyncEventQueue(); q.close(); return { events: q, async send() {}, async respondPermission() {}, async stop() {} }; },
  };
  // Simpler: register a recording-style claude adapter and spawn with newId -> "owned-1".
  // (Reuse the existing harness; the key assertion is no human-started lifecycle is emitted.)
  // ... build a manager whose newId returns "owned-1", spawn an app-managed claude session,
  // then run discovery.scanOnce() over the root and assert no human-started lifecycle.
});
```

NOTE TO IMPLEMENTER: the snippet above is illustrative. Write the test concretely using the file's existing helpers: construct the `SessionManager` with `newId: () => "owned-1"`, register a fake claude adapter (a never-emitting `AgentSession`), `mgr.handle({ type: "session.spawn", machineId: "m", vendor: "claude", cwd: "/x", args: {} })`, `await flush()` so the app-managed session id `owned-1` is registered. Then write a transcript whose stem is `owned-1`, run `disc.scanOnce()`, `await flush()`, and assert there is NO `session.lifecycle` with `summary.class === "human-started"` and `mgr.isClaimed("owned-1") === true`. Keep the existing 4 discovery tests intact.

- [ ] **Step 2: Run test to verify it fails**

Run: `pnpm --filter cadred test mirror-discovery`
Expected: FAIL — discovery currently adopts the transcript regardless of claim.

- [ ] **Step 3: Implement**

In `packages/daemon/src/mirror-discovery.ts`:

(a) Add a private set to remember paths already determined to be claimed (avoid re-`locate` every scan):

```ts
  private readonly claimedPaths = new Set<string>();
```

(b) In `scanOnce`, at the top of the per-path loop, skip known-claimed paths. Inside `for (const path of await this.findJsonl(root))`, add as the first statement:

```ts
        if (this.claimedPaths.has(path)) continue;
```

(c) For an already-tracked entry, do not revive a claimed one. In the `if (existing) { ... }` branch, before the growth check add:

```ts
          if (this.opts.manager.isClaimed(existing.sessionId)) continue;
```

(d) In `adopt(path, size, now)`, after `const loc = await locateClaude(path); if (!loc) return;` and the `if (this.tracked.has(path)) return;` guard, add the claim check and pass `resumeId`:

```ts
    if (this.opts.manager.isClaimed(loc.sessionId)) {
      this.claimedPaths.add(path);
      return;
    }
    this.tracked.set(path, { sessionId: loc.sessionId, path, lastSize: size, lastActivityMs: now, status: "running" });
    const agent = await this.tailAdapter.start({ cwd: loc.cwd, args: { transcriptPath: path, pollMs: this.pollMs } });
    this.opts.manager.adopt({
      sessionId: loc.sessionId,
      machineId: this.opts.machineId,
      vendor: loc.vendor,
      cwd: loc.cwd,
      agent,
      sessionClass: "human-started",
      resumeId: loc.resumeId,
    });
```

NOTE: `MirrorDiscoveryOptions.manager` is typed as `SessionManager`, which now has `isClaimed` (Task B1) — no type change needed.

- [ ] **Step 4: Run tests**

Run: `pnpm --filter cadred test mirror-discovery` then `pnpm --filter cadred test`
Expected: all pass (5 discovery tests + everything else).
Run: `pnpm --filter cadred typecheck`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/mirror-discovery.ts packages/daemon/src/mirror-discovery.test.ts
git commit -m "feat(cadred): skip claimed transcripts in discovery

Discovery no longer mirrors transcripts whose stem belongs to an
app-managed or taken-over session, and forwards resumeId to adopt. See spec §5."
```

---

## Milestone D — Client: take-over action

### Task D1: Controller `takeover` + take-over button + follow new session

**Files:**
- Modify: `packages/client/src/store/controller.ts` (+ its interface), `packages/client/src/App.tsx`, `packages/client/src/store/store.ts`
- Test: `packages/client/src/components/components.test.tsx`, `packages/client/src/store/store.test.ts`

This task is ADAPT-TO-EXISTING-CODE. READ first:
- `packages/client/src/store/controller.ts` — how `session.input` is built (userId, clientMsgId generation) and sent; mirror that for `takeover`.
- `packages/client/src/store/store.ts` — how `session.lifecycle` `created` is applied and how the active session is selected; where to add pending-takeover handling.
- `packages/client/src/App.tsx` — the read-only branch from Plan 1 (where `readOnly` is derived and `MessageInput` rendered).

- [ ] **Step 1: Write failing tests**

In `components.test.tsx`, add a test that for a human-started running active session, a "Take over" button is rendered and clicking it invokes the controller's `takeover` with the active session id. Match the existing harness (createSessionStore + AppProvider + a controller spy). Example shape (adapt to real APIs):

```ts
it("shows a take-over button for a human-started running session and calls controller.takeover", async () => {
  const calls: string[] = [];
  const controller = { ...noopController, takeover: (id: string) => { calls.push(id); } };
  // seed store with an active human-started running session "h-1"
  // render App with this controller
  // click the button matching /take over/i
  // expect(calls).toEqual(["h-1"]);
});
```

In `store.test.ts`, add a test that after `takeover` is initiated (pending), the next app-managed `session.lifecycle{created}` becomes the active session.

- [ ] **Step 2: Run tests to verify they fail**

Run: `pnpm --filter @cadre/client test`
Expected: FAIL — `takeover` not on controller; no button.

- [ ] **Step 3: Implement**

1. **Controller** (`controller.ts` + its interface type): add `takeover(sessionId: string): void` that sends `{ type: "session.takeover", sessionId, userId: <same userId used for input>, clientMsgId: <freshly generated, same scheme as input> }` over the transport. Follow the exact pattern `sendInput`/`send` uses for `userId` and `clientMsgId`.
2. **App.tsx**: in the human-started branch, when the session is running, render a **"Take over (resume as writable session)"** button plus a short warning ("Take over only if the terminal session is idle or closed."). On click, call `controller.takeover(activeSessionId)` and mark the store's pending-takeover. Keep the read-only note for the non-running case.
3. **Store** (`store.ts`): add a `pendingTakeover` flag (set when `takeover` starts). When a `session.lifecycle` with `change === "created"` and `summary.class === "app-managed"` arrives while `pendingTakeover` is set, select that session as active and clear the flag. Keep this minimal and consistent with how the store currently mutates active selection. Expose whatever setter the App/controller needs (match existing store action patterns).

- [ ] **Step 4: Run tests**

Run: `pnpm --filter @cadre/client test`
Expected: new + existing tests pass.
Run: `pnpm --filter @cadre/client typecheck`
Expected: clean.

- [ ] **Step 5: Commit**

```bash
git add packages/client/src
git commit -m "feat(desktop): take over a read-only mirror into a writable session

Add a take-over button (with an idle-terminal warning) for human-started
running sessions, a controller.takeover command, and auto-select of the
forked app-managed session when it is created. See spec §6, §8."
```

---

## Milestone E — End-to-end

### Task E1: Take-over e2e (daemon level)

**Files:**
- Create: `packages/daemon/src/takeover.e2e.test.ts`

Proves: transcript file → discovery adopts a Claude mirror → `session.takeover` → mirror `ended`, a forked app-managed session `created` with `{ resume, forkSession, sessionId }` args → re-scan does NOT re-mirror the original transcript (claimed).

- [ ] **Step 1: Write the test**

```ts
import { describe, it, expect, afterEach } from "vitest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentSession, NormalizedEvent } from "@cadre/adapter";
import { AsyncEventQueue } from "@cadre/adapter";
import type { DaemonEventMsg } from "@cadre/protocol";
import { AdapterRegistry } from "./registry.js";
import { SessionManager } from "./manager.js";
import { MirrorDiscovery } from "./mirror-discovery.js";

const dirs: string[] = [];
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });

async function waitFor<T>(p: () => T | undefined, timeoutMs = 1000, tickMs = 10): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = p();
    if (v !== undefined) return v;
    if (Date.now() >= deadline) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, tickMs));
  }
}

// A fake "claude" adapter used for the resume spawn; records its start args.
function recordingClaude() {
  const starts: Array<Record<string, unknown> | undefined> = [];
  const adapter: AgentAdapter = {
    id: "claude", vendor: "claude", capabilities: { interactiveApprovals: true },
    async start(opts) {
      starts.push(opts.args);
      const q = new AsyncEventQueue<NormalizedEvent>();
      q.close();
      const s: AgentSession = { events: q, async send() {}, async respondPermission() {}, async stop() {} };
      return s;
    },
  };
  return { adapter, starts };
}

describe("take-over e2e", () => {
  it("forks a discovered claude mirror and stops re-mirroring it", async () => {
    const root = await mkdtemp(join(tmpdir(), "cadre-takeover-"));
    dirs.push(root);
    const projDir = join(root, "proj");
    await mkdir(projDir, { recursive: true });
    const path = join(projDir, "sess-7.jsonl");
    await writeFile(path, JSON.stringify({ type: "user", cwd: "/home/me/proj", sessionId: "sess-7" }) + "\n");

    const events: DaemonEventMsg[] = [];
    const { adapter, starts } = recordingClaude();
    const registry = new AdapterRegistry();
    registry.register(adapter);
    let n = 0;
    const mgr = new SessionManager({ registry, newId: () => `app-${++n}`, now: () => "T" });
    mgr.onEvent((e) => events.push(e));
    const disc = new MirrorDiscovery({ manager: mgr, roots: [root], machineId: "local", pollMs: 10 });

    await disc.scanOnce();
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started",
      ),
    );

    events.length = 0;
    mgr.handle({ type: "session.takeover", sessionId: "sess-7", userId: "u", clientMsgId: "c" });
    await waitFor(() =>
      events.find(
        (e): e is Extract<DaemonEventMsg, { type: "session.lifecycle" }> =>
          e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "app-managed",
      ),
    );

    // mirror ended, forked resume args correct, resume id claimed
    expect(events.some((e) => e.type === "session.lifecycle" && e.change === "ended")).toBe(true);
    expect(starts.at(-1)).toMatchObject({ resume: "sess-7", forkSession: true, sessionId: "app-1" });
    expect(mgr.isClaimed("sess-7")).toBe(true);

    // a re-scan must NOT re-adopt the original transcript
    events.length = 0;
    await disc.scanOnce();
    await new Promise((r) => setTimeout(r, 30));
    expect(events.some((e) => e.type === "session.lifecycle" && e.change === "created" && e.summary.class === "human-started")).toBe(false);

    await disc.stop();
  });
});
```

- [ ] **Step 2: Build deps + run**

Run: `pnpm --filter @cadre/protocol build && pnpm --filter @cadre/adapter build` then `pnpm --filter cadred test takeover.e2e`
Expected: PASS. Run it twice to confirm stability.

- [ ] **Step 3: Full suite + typechecks**

Run: `pnpm --filter cadred test` and `pnpm --filter cadred typecheck`
Expected: all green/clean.

- [ ] **Step 4: Commit**

```bash
git add packages/daemon/src/takeover.e2e.test.ts
git commit -m "test(cadred): e2e for take-over of a discovered claude mirror

Discover -> takeover -> forked app-managed created with resume/forkSession
args, mirror ended, original transcript no longer re-mirrored. See spec §6."
```

---

## Self-Review

- **Spec coverage:** §6 take-over flow (B2 handler, fork args, Claude-only guard) ✓; §5 claimed-id dedup + known sessionId (B1) and discovery skip (C1) ✓; §8 client take-over button + follow (D1) ✓; protocol command (A1) ✓; e2e (E1) ✓. Codex take-over explicitly OUT (Plan 3) — B2 returns a clear error for non-claude.
- **Type consistency:** `isClaimed(id: string): boolean` defined B1, used in C1 and asserted in B2/E1; `adopt({…, resumeId?})` extended B2, called in C1 with `loc.resumeId`; `startManaged(sessionId, adapter, {machineId, vendor, cwd, args})` defined B1, reused by B2's takeover; `session.takeover` shape identical across A1 schema, B2 handler, D1 controller, E1 test.
- **Behavioral notes:** take-over `stop()` emits the mirror's `ended` lifecycle via `Session.onClose` before the summary is deleted (verified against `manager.stop` ordering in Plan 1). The forked session's transcript is auto-skipped because its id is app-managed (`isClaimed`); the original transcript is skipped because its resume id is in `takenOver`.
- **Placeholders:** the C1 and D1 tests are intentionally specified as "adapt to existing harness" because the exact store/controller APIs must be read first; the behavior and assertions are fully specified.

---

## Out of scope (tracked for later)

- **Codex take-over / `thread/resume`** — Plan 3, with the Codex mirror.
- **Attribution/audit of who took over** — `userId`/`clientMsgId` are carried on the command but not yet recorded; lands with the audit log (DESIGN.md §10, Phase 6).
- **Correlating the created session to the exact takeover request** — Plan 2 uses a simple pending-takeover flag (selects the next app-managed `created`); precise correlation can come if multiple concurrent take-overs become a real case.
- **Take-over failure correlation** — if the forked resume spawn fails after the mirror is stopped, the error currently surfaces on the new (unseen) session id and the mirror is already gone; needs a takeover-scoped error or spawn-before-stop ordering.
