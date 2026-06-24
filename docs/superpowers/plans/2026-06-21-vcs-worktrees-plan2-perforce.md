# VCS Worktrees — Plan 2: Perforce Provider

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development / executing-plans. **Per CLAUDE.md, dispatch coding to Codex (`mcp__codex__codex`, `gpt-5.5`); Claude two-stage-reviews each batch before marking it done.**

**Goal:** Add a `PerforceProvider` implementing the same `VcsProvider` interface from Plan 1, validating the universal abstraction against a centralized, server-backed VCS whose isolation unit is a client/stream workspace (not a cheap local worktree).

**Architecture:** A `P4Runner` seam (injectable, like Plan 1's `runGit`) wraps the `p4` CLI so command construction and output parsing are unit-tested offline with a fake runner. A worktree maps to a **task stream + a stream workspace** synced from the server. The provider is registered in the daemon's `VcsRegistry`; the Plan 1 conformance suite is reused but only executed against a live depot behind `CADRE_LIVE_P4=1`.

**Tech Stack:** TypeScript ESM, `cadred`, vitest, `p4` CLI via `node:child_process`.

**Key capability mapping (from the spec):**
- `kind: "perforce"`, `refKind: "stream"`, `config: { port, user, client, stream }`.
- capabilities: `{ isolation: "workspace", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: true }`.
- ref = stream path (e.g. `//depot/dev`); worktree = task stream + stream workspace under `worktreeRoot`.
- status from `p4 opened`/`p4 -ztag status`; divergence: outgoing = open/shelved, behind = needs `p4 sync`.
- merge = `p4 merge`/`integrate` + `p4 resolve -am` + `p4 submit`; discard = `p4 revert` + delete client.
- health: `p4 login -s` → `ok`/`unauthenticated`; `p4 info` failure → `unreachable`.

**Offline-testable approach:** every `p4` call goes through `P4Runner.run(args, opts): Promise<{stdout,stderr,code}>`. Unit tests inject a fake runner that returns canned `p4 -ztag` output and assert (a) the exact args constructed and (b) the parsed result. No live server needed for unit tests.

---

## Task 1: P4Runner seam + provider skeleton (kind/caps/config) + health

**Files:**
- Create: `packages/daemon/src/vcs/p4-run.ts` (`P4Runner` interface + `realP4Runner`)
- Create: `packages/daemon/src/vcs/perforce-provider.ts`
- Test: `packages/daemon/src/vcs/perforce-provider.test.ts`

- [ ] **Step 1: Write the failing test** — a fake runner whose `run(args)` matches on `args[0]`:

```ts
import { describe, it, expect } from "vitest";
import { PerforceProvider } from "./perforce-provider.js";
import type { P4Runner, P4RunResult } from "./p4-run.js";

function fakeRunner(handler: (args: string[]) => P4RunResult): P4Runner {
  return { run: async (args) => handler(args) };
}
const ok = (stdout = ""): P4RunResult => ({ stdout, stderr: "", code: 0 });
const fail = (stderr = "err", code = 1): P4RunResult => ({ stdout: "", stderr, code });

describe("PerforceProvider basics", () => {
  it("advertises perforce capabilities (workspace isolation, needsConnection)", () => {
    const p = new PerforceProvider({ runner: fakeRunner(() => ok()) });
    expect(p.kind).toBe("perforce");
    expect(p.refKind).toBe("stream");
    expect(p.capabilities.isolation).toBe("workspace");
    expect(p.capabilities.needsConnection).toBe(true);
    expect(p.capabilities.branches).toBe(true);
  });

  it("health: ok when logged in, unauthenticated when login expired, unreachable when info fails", async () => {
    const okP = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "login" ? ok("User x ticket expires...") : ok())) });
    expect(await okP.health("/ws")).toBe("ok");
    const expired = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "login" ? fail("Your session has expired", 1) : ok())) });
    expect(await expired.health("/ws")).toBe("unauthenticated");
    const down = new PerforceProvider({ runner: fakeRunner(() => fail("Connect to server failed", 1)) });
    expect(await down.health("/ws")).toBe("unreachable");
  });
});
```

- [ ] **Step 2: Run to verify it fails** — `pnpm --filter cadred test perforce-provider` → FAIL.

- [ ] **Step 3: Implement** `p4-run.ts` (`P4RunResult { stdout; stderr; code }`, `P4Runner { run(args, opts?) }`, `realP4Runner` using `execFile("p4", args, { cwd })` not throwing on non-zero, mapping non-numeric error codes to a non-zero sentinel like `1` — avoid Plan 1's `run.ts` ENOENT→0 pitfall) and `perforce-provider.ts` constructor `{ runner?: P4Runner; }` defaulting to `realP4Runner`. Implement `kind`/`refKind`/`capabilities` and `health` (run `p4 info` first → if non-zero `unreachable`; else `p4 login -s` → non-zero `unauthenticated`, else `ok`).

- [ ] **Step 4: Run to verify it passes** — PASS.

- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): add PerforceProvider skeleton + P4Runner seam + health"`

---

## Task 2: detectRoot, listWorktrees, status, fileStatuses (parsing)

**Files:**
- Modify: `packages/daemon/src/vcs/perforce-provider.ts`
- Test: extend `perforce-provider.test.ts`

Parsing rules (use `p4 -ztag` everywhere for stable key/value output):
- `detectRoot`: `p4 -ztag info` → if `clientRoot` is present and `path` is inside it, return `{ root: clientRoot, config: { port, user, client, stream } }` (read `serverAddress`,`userName`,`clientName`,`clientStream`); else `null` (also `null` on non-zero exit).
- `listWorktrees`: `p4 -ztag streams //…/*` is server-wide; for this phase list the **current** client's stream as the single worktree (`isPrimary: true`, `ref` = clientStream, `path` = clientRoot). (Multi-workspace enumeration is a later increment — note it.)
- `status`: `p4 -ztag opened -c default` (and shelved) → `changedFiles` = open file count; `state` = `dirty` if any open, else `clean`; `conflict` if any file is `unresolved` (`p4 -ztag resolve -n` returns entries). ahead = open+shelved count; behind = `p4 -ztag sync -n` line count (omit on failure).
- `fileStatuses`: `p4 -ztag opened` → map `action`: `edit→modified`, `add→added`, `delete→deleted`, `move/add→renamed`, `move/delete→deleted`; plus `p4 -ztag status` reconcile output for untracked (`reconcile` shows `action add` for local-only files → `untracked`). Map `depotFile`/`clientFile` to a relative path under clientRoot.

- [ ] **Step 1: Write the failing tests** — feed canned `p4 -ztag` blocks through the fake runner and assert parsing. Example:

```ts
it("detectRoot reads clientRoot + config from p4 info", async () => {
  const info = "... clientRoot /ws\n... serverAddress ssl:host:1666\n... userName alice\n... clientName ws1\n... clientStream //depot/dev\n";
  const p = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "info" ? ok(info) : ok())) });
  const d = await p.detectRoot("/ws/sub/dir");
  expect(d?.root).toBe("/ws");
  expect((d?.config as any).stream).toBe("//depot/dev");
});

it("status reports dirty with an open-file count", async () => {
  const opened = "... depotFile //depot/dev/a.txt\n... action edit\n... clientFile /ws/a.txt\n";
  const p = new PerforceProvider({ runner: fakeRunner((a) => {
    if (a[0] === "opened") return ok(opened);
    return ok("");
  }) });
  const s = await p.status("/ws");
  expect(s.state).toBe("dirty");
  expect(s.changedFiles).toBe(1);
});

it("fileStatuses maps p4 actions to normalized statuses", async () => {
  const opened = "... clientFile /ws/a.txt\n... action edit\n\n... clientFile /ws/b.txt\n... action add\n";
  const p = new PerforceProvider({ runner: fakeRunner((a) => (a[0] === "opened" ? ok(opened) : ok(""))), clientRoot: "/ws" });
  const files = await p.fileStatuses("/ws");
  expect(files.find(f => f.path.endsWith("a.txt"))?.status).toBe("modified");
  expect(files.find(f => f.path.endsWith("b.txt"))?.status).toBe("added");
});
```

(Write a `-ztag` block parser helper: split records on blank lines, each line `... key value`.)

- [ ] **Step 2: Run to verify it fails** — FAIL.
- [ ] **Step 3: Implement** the four methods + a `parseZtag(stdout): Record<string,string>[]` helper.
- [ ] **Step 4: Run to verify it passes** — PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): PerforceProvider detect/list/status/fileStatuses"`

---

## Task 3: addWorktree, removeWorktree, merge, defaultRef, currentRef

**Files:**
- Modify: `packages/daemon/src/vcs/perforce-provider.ts`
- Test: extend `perforce-provider.test.ts`

Command sequences (assert the args via the fake runner):
- `addWorktree({ projectPath, ref, base, dest, config })`: create a **task stream** off the base (`p4 stream -t task -P <base> <ref>` where `ref` is the new stream path), create a stream **client** rooted at `dest` (`p4 client -S <ref> -o` → set Root=dest → `p4 client -i`), then `p4 -c <client> sync`. Return `{ ref, path: dest, isPrimary: false }`.
- `removeWorktree({ worktreePath, ref, deleteRef, config })`: `p4 -c <client> revert //...` then `p4 client -d <client>`; if `deleteRef`, `p4 stream -d <ref>`. (Client name derived from the workspace; store a deterministic client name like `cadre-<slug(ref)>`.)
- `merge({ ref, into, config })`: in the `into` stream's client: `p4 merge -S <ref> -P <into>` (or `p4 integrate`), `p4 resolve -am`; if unresolved remain (`p4 -ztag resolve -n` non-empty) → `{ ok:false, conflict:true }` and `p4 revert //...`; else `p4 submit -d "merge <ref>"` → `{ ok:true }`.
- `defaultRef`: from config.stream or `p4 -ztag info` clientStream.
- `currentRef`: same as defaultRef for the client.

- [ ] **Step 1: Write failing tests** asserting the command sequence for add (stream create + client create + sync), the conflict path of merge (resolve -n returns rows → revert, conflict true), and the clean merge path (submit → ok). Use the fake runner to record `args` and branch on `args[0]`/flags.
- [ ] **Step 2: Run to verify it fails** — FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run to verify it passes** — PASS.
- [ ] **Step 5: Commit** — `git commit -am "feat(cadred): PerforceProvider worktree create/remove/merge"`

---

## Task 4: Register, conformance (live-gated), export, full gates

**Files:**
- Create: `packages/daemon/src/vcs/perforce-provider.conformance.test.ts`
- Modify: `packages/daemon/src/index.ts` (export `PerforceProvider`)
- Test: extend `index.test.ts`

- [ ] **Step 1: Conformance (live-gated)** — `perforce-provider.conformance.test.ts`:

```ts
import { describe, it } from "vitest";
import { runProviderConformance } from "./conformance.js";
import { PerforceProvider } from "./perforce-provider.js";

const LIVE = process.env.CADRE_LIVE_P4 === "1";
(LIVE ? describe : describe.skip)("perforce live conformance", () => {
  runProviderConformance(
    () => new PerforceProvider(),
    async () => {
      // Build a fixture against the depot named by P4PORT/P4USER/P4CLIENT env.
      // projectPath = the client root; cleanup reverts + deletes any task streams/clients created.
      throw new Error("provide a live p4 fixture via env when CADRE_LIVE_P4=1");
    },
  );
});
```

(When `CADRE_LIVE_P4` is unset, the whole suite is skipped — CI stays offline-green.)

- [ ] **Step 2: Export + assert** — add `export { PerforceProvider } from "./vcs/perforce-provider.js";` to `index.ts`; extend `index.test.ts` to assert `typeof daemon.PerforceProvider === "function"`.
- [ ] **Step 3: Full gates** — from repo root: `pnpm -r build`, `pnpm -r test`, `pnpm -r typecheck` → all pass (perforce live conformance skipped).
- [ ] **Step 4: Commit** — `git commit -am "feat(cadred): register PerforceProvider + live-gated conformance"`

---

## Self-review checklist

- **Spec coverage:** PerforceProvider with workspace isolation, stream refKind, server health, status/fileStatus mapping, task-stream worktree lifecycle, merge via integrate+resolve+submit — all present; reuses the Plan 1 conformance suite (live-gated).
- **Placeholder scan:** the live fixture intentionally throws until a depot is provided (documented), guarded by `describe.skip` so offline gates stay green — this is a gate, not a placeholder in shipping code.
- **Type consistency:** `PerforceProvider` implements the same `VcsProvider` signatures used by `WorktreeManager`/`ProjectManager`; `config` shape `{ port, user, client, stream }` matches `VcsDescriptor.config` usage.

## Done when

`pnpm -r build && pnpm -r test && pnpm -r typecheck` pass with PerforceProvider registered and unit-tested offline (live conformance skipped without `CADRE_LIVE_P4`). Next: **Plan 3 — spawn integration + session naming**.

## Out of scope (later)

- Multi-workspace enumeration per project (this phase lists the current client's stream as the single worktree).
- Perforce shelving-as-first-class, per-changelist review, stream-spec editing (provider extensions later).
- A real CI p4 fixture (depends on a disposable p4d in the test infra).
