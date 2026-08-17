# Mirror Agent-Session Filter Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Stop mirror discovery from listing Claude subagent transcripts and non-interactive Codex rollouts — the sessions `claude --resume` and `codex resume` never offer.

**Architecture:** Reject in the adapters' `locate()`, which already reads the first line and already returns `null`/`None` to refuse. Add an mtime-keyed rejection memo to `MirrorDiscovery` so a refused file is not re-parsed on every 15-second sweep. TypeScript and Rust change in lockstep, per the port's no-behavioral-drift rule.

**Tech Stack:** TypeScript (vitest) in `packages/`, Rust (tokio + `cargo test`) in `crates/`.

**Spec:** `docs/superpowers/specs/2026-08-17-mirror-agent-session-filter-design.md`. **Issue:** #192.

---

## File Structure

| file | responsibility after this change |
| --- | --- |
| `packages/adapter/src/claude-tail/locate.ts` | reject `isSidechain: true` |
| `packages/adapter/src/codex-tail/locate.ts` | reject subagent / `exec` / `mcp`; keep `originator: "cadre"` |
| `crates/cadre-adapter/src/claude_tail/mod.rs` | Rust twin of the Claude rule |
| `crates/cadre-adapter/src/codex_tail/mod.rs` | Rust twin of the Codex rule |
| `packages/daemon/src/mirror-discovery.ts` | rejection memo |
| `crates/cadre-daemon-support/src/mirror/mod.rs` | rejection memo |

Test files: `packages/adapter/src/{claude-tail,codex-tail}/locate.test.ts`, `packages/daemon/src/mirror-discovery.test.ts`, the two Rust `mod.rs` test modules, `crates/cadre-daemon-support/src/mirror/tests.rs`.

**Critical context:** every existing Codex fixture uses `originator: "codex-tui"` with **no** `source` field. Under the allowlist-negative rule they all still pass. That is the correct regression property *and* it means the existing suite cannot prove this fix works. Every test below must be observed failing first.

---

### Task 1: Claude `locate()` rejects sidechains (TypeScript)

**Files:**
- Modify: `packages/adapter/src/claude-tail/locate.ts:14-26`
- Test: `packages/adapter/src/claude-tail/locate.test.ts`

- [ ] **Step 1: Write the failing tests**

```ts
it("rejects a subagent transcript (isSidechain on the first line)", async () => {
  const p = join(dir, "agent-a1d1f8561a527f516.jsonl");
  await writeFile(p, JSON.stringify({
    parentUuid: null, isSidechain: true, agentId: "a1d1f8561a527f516",
    type: "user", cwd: "/home/me/proj", sessionId: "s1",
  }) + "\n");
  expect(await locateClaude(p)).toBeNull();
});

it("accepts a transcript whose first line is not a sidechain", async () => {
  const p = join(dir, "0a40d0db-f158-4980-bfd0-98fc8db314b3.jsonl");
  await writeFile(p, JSON.stringify({
    parentUuid: null, isSidechain: false, type: "user", cwd: "/home/me/proj",
  }) + "\n");
  expect(await locateClaude(p)).toEqual({
    vendor: "claude",
    sessionId: "0a40d0db-f158-4980-bfd0-98fc8db314b3",
    resumeId: "0a40d0db-f158-4980-bfd0-98fc8db314b3",
    cwd: "/home/me/proj",
  });
});
```

- [ ] **Step 2: Run to verify the first one fails**

Run: `pnpm --filter @cadre/adapter test -- locate`
Expected: the sidechain case FAILS (returns a `MirrorLocation` instead of `null`); the second passes already.

- [ ] **Step 3: Implement**

In `locate.ts`, parse the record once instead of only plucking `cwd`:

```ts
export async function locateClaude(path: string): Promise<MirrorLocation | null> {
  const sessionId = basename(path).replace(/\.jsonl$/, "");
  const first = await firstLine(path);
  if (!first) return null;
  let rec: { cwd?: unknown; isSidechain?: unknown };
  try {
    rec = JSON.parse(first) as { cwd?: unknown; isSidechain?: unknown };
  } catch {
    return null;
  }
  // Claude Code 2.1.x writes Task-tool subagent transcripts to
  // <session>/subagents/agent-*.jsonl, every record flagged isSidechain. They are not
  // resumable — `claude --resume` never offers them, and the id derived from the filename
  // stem ("agent-…") is not one it accepts — so they must not enter the roster.
  if (rec.isSidechain === true) return null;
  const cwd = rec.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "claude", sessionId, resumeId: sessionId, cwd };
}
```

- [ ] **Step 4: Run to verify both pass**

Run: `pnpm --filter @cadre/adapter test -- locate`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/claude-tail/locate.ts packages/adapter/src/claude-tail/locate.test.ts
git commit -m "fix(adapter): refuse Claude subagent transcripts in the mirror locator"
```

---

### Task 2: Codex `locate()` rejects non-interactive rollouts (TypeScript)

**Files:**
- Modify: `packages/adapter/src/codex-tail/locate.ts:10-26`
- Test: `packages/adapter/src/codex-tail/locate.test.ts`

- [ ] **Step 1: Write the failing tests**

Use the existing file's helper shape; `ULID` is the UUID constant already defined there.

```ts
const meta = (payload: Record<string, unknown>) =>
  JSON.stringify({ timestamp: "t", type: "session_meta", payload: { id: ULID, cwd: "/home/me/proj", ...payload } }) + "\n";

it.each([
  ["a subagent thread", { originator: "codex-tui", thread_source: "subagent" }],
  ["a codex exec run", { originator: "codex_exec", source: "exec", thread_source: "user" }],
  ["an mcp-driven run", { originator: "codex_cli_rs", source: "mcp" }],
])("rejects %s", async (_label, payload) => {
  const p = join(dir, `rollout-2026-08-17T00-00-00-${ULID}.jsonl`);
  await writeFile(p, meta(payload));
  expect(await locateCodex(p)).toBeNull();
});

it.each([
  ["an interactive cli session", { originator: "codex-tui", source: "cli", thread_source: "user" }],
  ["an app-server session", { originator: "cadre", source: "vscode" }],
  ["a rollout predating these fields", { originator: "codex-tui" }],
])("accepts %s", async (_label, payload) => {
  const p = join(dir, `rollout-2026-08-17T00-00-00-${ULID}.jsonl`);
  await writeFile(p, meta(payload));
  expect(await locateCodex(p)).toEqual({ vendor: "codex", sessionId: ULID, resumeId: ULID, cwd: "/home/me/proj" });
});

it("keeps a CADRE-spawned session even when it is exec-shaped", async () => {
  const p = join(dir, `rollout-2026-08-17T00-00-00-${ULID}.jsonl`);
  await writeFile(p, meta({ originator: "cadre", source: "exec" }));
  expect(await locateCodex(p)).not.toBeNull();
});
```

- [ ] **Step 2: Run to verify the reject cases fail**

Run: `pnpm --filter @cadre/adapter test -- locate`
Expected: the three "rejects" cases FAIL (each returns a `MirrorLocation`); the four accept cases pass already.

- [ ] **Step 3: Implement**

```ts
/** CADRE's own spawned Codex sessions. `codex app-server` takes `originator` from the
 * `clientInfo.name` of the initialize request, and the app-server adapter sends "cadre"
 * (codex-app-server/adapter.ts:65), so this is already true of every session CADRE starts.
 * Stated explicitly so the property survives an adapter that moves to an exec-shaped
 * transport, where the rule below would otherwise hide it. */
const CADRE_ORIGINATOR = "cadre";

/** Invocation modes that are not a human at a prompt. `codex resume` hides these unless
 * asked with --include-non-interactive; `cli` (TUI) and `vscode` (app-server) are kept.
 * Deliberately a reject-list, not an accept-list: an unrecognised or absent `source` is
 * kept, so rollouts predating the field — and future modes — stay visible. */
const NON_INTERACTIVE_SOURCES = new Set(["exec", "mcp"]);

export async function locateCodex(path: string): Promise<MirrorLocation | null> {
  const m = ULID_RE.exec(basename(path));
  if (!m) return null;
  const sessionId = m[1];
  const first = await firstLine(path);
  if (!first) return null;
  let rec: { type?: unknown; payload?: { cwd?: unknown; originator?: unknown; source?: unknown; thread_source?: unknown } };
  try {
    rec = JSON.parse(first);
  } catch {
    return null;
  }
  if (rec.type !== "session_meta") return null;
  const p = rec.payload;
  if (p?.originator !== CADRE_ORIGINATOR) {
    if (p?.thread_source === "subagent") return null;
    if (typeof p?.source === "string" && NON_INTERACTIVE_SOURCES.has(p.source)) return null;
  }
  const cwd = p?.cwd;
  if (typeof cwd !== "string" || cwd.length === 0) return null;
  return { vendor: "codex", sessionId, resumeId: sessionId, cwd };
}
```

- [ ] **Step 4: Run to verify all pass**

Run: `pnpm --filter @cadre/adapter test -- locate`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add packages/adapter/src/codex-tail/locate.ts packages/adapter/src/codex-tail/locate.test.ts
git commit -m "fix(adapter): refuse non-interactive Codex rollouts in the mirror locator"
```

---

### Task 3: Rust twins of both rules

**Files:**
- Modify: `crates/cadre-adapter/src/claude_tail/mod.rs:29-44`
- Modify: `crates/cadre-adapter/src/codex_tail/mod.rs:37-52`
- Test: the `mod tests` blocks in each (`claude_tail/mod.rs:250`, `codex_tail/mod.rs:152`)

- [ ] **Step 1: Write the failing tests**

In `claude_tail/mod.rs` tests:

```rust
#[tokio::test]
async fn a_subagent_transcript_is_not_located() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("agent-a1d1f8561a527f516.jsonl");
    tokio::fs::write(&path, "{\"isSidechain\":true,\"cwd\":\"/home/me/proj\"}\n").await.expect("write");
    assert!(locate_claude(&path).await.is_none());
}
```

In `codex_tail/mod.rs` tests:

```rust
async fn located(payload: &str) -> Option<MirrorLocation> {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("rollout-2026-08-17T00-00-00-019e8ba9-f08a-7ab3-a2d6-9db14d1326e0.jsonl");
    let line = format!(
        "{{\"type\":\"session_meta\",\"payload\":{{\"id\":\"019e8ba9-f08a-7ab3-a2d6-9db14d1326e0\",\"cwd\":\"/home/me/proj\",{payload}}}}}\n"
    );
    tokio::fs::write(&path, line).await.expect("write");
    locate_codex(&path).await
}

#[tokio::test]
async fn non_interactive_rollouts_are_not_located() {
    assert!(located("\"thread_source\":\"subagent\"").await.is_none());
    assert!(located("\"source\":\"exec\"").await.is_none());
    assert!(located("\"source\":\"mcp\"").await.is_none());
}

#[tokio::test]
async fn interactive_and_unknown_rollouts_are_located() {
    assert!(located("\"source\":\"cli\"").await.is_some());
    assert!(located("\"source\":\"vscode\"").await.is_some());
    assert!(located("\"originator\":\"codex-tui\"").await.is_some());
}

#[tokio::test]
async fn a_cadre_spawned_rollout_survives_the_exec_rule() {
    assert!(located("\"originator\":\"cadre\",\"source\":\"exec\"").await.is_some());
}
```

- [ ] **Step 2: Run to verify they fail**

Run: `cd crates && cargo test -p cadre-adapter locate`
Expected: FAIL on `a_subagent_transcript_is_not_located`, `non_interactive_rollouts_are_not_located`, and `a_cadre_spawned_rollout_survives_the_exec_rule` (the last only if the rule is written accept-list-first — it must pass once implemented).

- [ ] **Step 3: Implement**

`claude_tail/mod.rs` — replace the body of `locate_claude` after `first_line`:

```rust
    let record = serde_json::from_str::<serde_json::Value>(&first).ok()?;
    // Claude Code 2.1.x writes Task-tool subagent transcripts to
    // <session>/subagents/agent-*.jsonl, every record flagged. `claude --resume` never offers
    // them, and the id from the filename stem ("agent-…") is not one it accepts.
    if record.get("isSidechain") == Some(&serde_json::json!(true)) {
        return None;
    }
    let cwd = record.get("cwd")?.as_str().filter(|c| !c.is_empty())?.to_string();
```

`codex_tail/mod.rs` — after the `session_meta` type check:

```rust
    let payload = record.get("payload")?;
    // CADRE's own sessions are never hidden: `codex app-server` takes `originator` from the
    // initialize request's clientInfo.name, and the app-server adapter sends "cadre".
    if payload.get("originator").and_then(|v| v.as_str()) != Some("cadre") {
        // Not a human at a prompt. `codex resume` hides these without
        // --include-non-interactive. A reject-list, not an accept-list: an unrecognised or
        // absent `source` stays visible, so pre-field rollouts and future modes survive.
        if payload.get("thread_source").and_then(|v| v.as_str()) == Some("subagent") {
            return None;
        }
        if matches!(payload.get("source").and_then(|v| v.as_str()), Some("exec" | "mcp")) {
            return None;
        }
    }
    let cwd = payload.get("cwd")?.as_str().filter(|c| !c.is_empty())?.to_string();
```

- [ ] **Step 4: Run to verify they pass**

Run: `cd crates && cargo test -p cadre-adapter`
Expected: PASS, including the pre-existing locate tests.

- [ ] **Step 5: Commit**

```bash
git add crates/cadre-adapter/src/claude_tail/mod.rs crates/cadre-adapter/src/codex_tail/mod.rs
git commit -m "fix(adapter): port the mirror agent-session filter to Rust"
```

---

### Task 4: Rejection memo (TypeScript)

Without this, the files the new rules refuse are re-opened and re-parsed on every 15-second sweep, because `adopt()` records nothing when `locate()` returns null.

**Files:**
- Modify: `packages/daemon/src/mirror-discovery.ts` (field near :85, `scanOnce` :112, `visit` :155, `adopt` :267)
- Test: `packages/daemon/src/mirror-discovery.test.ts`

- [ ] **Step 1: Write the failing test**

The suite's fake source already counts nothing; wrap `locate` to count calls.

```ts
it("does not re-locate a rejected path until its mtime moves", async () => {
  const path = join(root, "rejected.jsonl");
  await writeFile(path, JSON.stringify({ isSidechain: true, cwd: "/home/me/proj" }) + "\n");
  let calls = 0;
  const source = { vendor: "claude" as const, roots: [root], adapter: fakeAdapter(),
    locate: async () => { calls += 1; return null; } };
  const d = new MirrorDiscovery({ ...baseOpts, sources: [source] });

  await d.scanOnce();
  await d.scanOnce();
  expect(calls).toBe(1);

  await utimes(path, new Date(), new Date(Date.now() + 1000));
  await d.scanOnce();
  expect(calls).toBe(2);
});
```

- [ ] **Step 2: Run to verify it fails**

Run: `pnpm --filter cadred test -- mirror-discovery`
Expected: FAIL — `expected 2 to be 1` after the second sweep.

- [ ] **Step 3: Implement**

Add the field beside `claimedPaths`:

```ts
  /** Paths locate() refused, keyed to the mtime it refused. Re-checked only when the file
   * changes; pruned by scanOnce for paths a full sweep no longer sees. Without it every
   * refused transcript is re-opened and re-parsed on each sweep — and on this machine the
   * refused files outnumber the adopted ones. */
  private readonly rejected = new Map<string, number>();
```

In `visit()`, after the `existing` branch returns and **before** the freshness check:

```ts
    const refusedAt = this.rejected.get(path);
    if (refusedAt !== undefined) {
      if (refusedAt === info.mtimeMs) return;
      this.rejected.delete(path);
    }
    if (now - info.mtimeMs > this.freshnessMs) return; // stale
    await this.adopt(source, path, info.size, info.mtimeMs, now);
```

In `adopt()`, record the refusal:

```ts
    const loc = await source.locate(path);
    if (!loc) {
      this.rejected.set(path, modifiedMs);
      return;
    }
```

In `scanOnce()`, prune to what the sweep saw. `scanPaths()` must **not** prune — it visits a subset by definition.

```ts
      const now = this.nowMs();
      const seen = new Set<string>();
      for (const source of this.opts.sources) {
        for (const root of source.roots) {
          for (const path of await this.findJsonl(root)) {
            seen.add(path);
            await this.visit(source, path, now);
          }
        }
      }
      // A full sweep is authoritative about what exists: drop memo entries for paths it did
      // not see, which covers both deletion and falling out of the freshness window.
      for (const path of this.rejected.keys()) if (!seen.has(path)) this.rejected.delete(path);
```

- [ ] **Step 4: Run to verify it passes**

Run: `pnpm --filter cadred test -- mirror-discovery`
Expected: PASS, all 23 pre-existing cases included.

- [ ] **Step 5: Commit**

```bash
git add packages/daemon/src/mirror-discovery.ts packages/daemon/src/mirror-discovery.test.ts
git commit -m "perf(cadred): memoise mirror locate() refusals by mtime"
```

---

### Task 5: Rejection memo (Rust)

**Files:**
- Modify: `crates/cadre-daemon-support/src/mirror/mod.rs` (state struct beside `claimed_paths`, `scan_once` :379, `visit` :463, `adopt` :550)
- Test: `crates/cadre-daemon-support/src/mirror/tests.rs`

- [ ] **Step 1: Write the failing test**

```rust
#[tokio::test]
async fn a_rejected_path_is_not_relocated_until_its_mtime_moves() {
    let harness = Harness::new().await;
    let path = harness.claude_root().join("rejected.jsonl");
    tokio::fs::write(&path, "{\"isSidechain\":true,\"cwd\":\"/home/me/proj\"}\n").await.expect("write");
    let calls = harness.locate_call_count();

    harness.discovery.scan_once().await;
    harness.discovery.scan_once().await;
    assert_eq!(calls.load(Ordering::SeqCst), 1);

    filetime::set_file_mtime(&path, filetime::FileTime::from_unix_time(2_000_000_000, 0)).expect("mtime");
    harness.discovery.scan_once().await;
    assert_eq!(calls.load(Ordering::SeqCst), 2);
}
```

Follow the counting-locate pattern the file's existing harness uses; if it has none, add an `AtomicUsize` to the fake locator beside the existing fakes.

- [ ] **Step 2: Run to verify it fails**

Run: `cd crates && cargo test -p cadre-daemon-support rejected`
Expected: FAIL — `assertion left == right failed: left: 2, right: 1`.

- [ ] **Step 3: Implement**

Add to the state struct beside `claimed_paths`:

```rust
    /// Paths `locate` refused, keyed to the mtime refused at. Mirrors the TypeScript's
    /// `rejected` map: re-checked only when the file changes, pruned by a full sweep.
    rejected: HashMap<PathBuf, i64>,
```

In `visit`, between the `existing` branch's `return` and the freshness check:

```rust
        {
            let mut state = self.state.lock().expect("mirror state");
            match state.rejected.get(path) {
                Some(&at) if at == info.modified_ms => return,
                Some(_) => {
                    state.rejected.remove(path);
                }
                None => {}
            }
        }
```

In `adopt`, at the refusal:

```rust
        let Some(loc) = source.locate.locate(path).await else {
            self.state.lock().expect("mirror state").rejected.insert(path.to_path_buf(), modified_ms);
            return;
        };
```

In `scan_once`, collect `seen` across all roots and prune after the loop:

```rust
        let mut seen = std::collections::HashSet::new();
        // … inside the per-root loop, after `walk::find_jsonl`:
        for path in paths {
            seen.insert(path.clone());
            self.visit(source, &path, now).await;
        }
        // … after every source/root:
        self.state.lock().expect("mirror state").rejected.retain(|path, _| seen.contains(path));
```

- [ ] **Step 4: Run to verify it passes**

Run: `cd crates && cargo test -p cadre-daemon-support`
Expected: PASS, all ~25 pre-existing mirror tests included.

- [ ] **Step 5: Commit**

```bash
git add crates/cadre-daemon-support/src/mirror/mod.rs crates/cadre-daemon-support/src/mirror/tests.rs
git commit -m "perf(cadred): port the mirror rejection memo to Rust"
```

---

### Task 6: End-to-end discovery tests

Proves the roster, not just the locator. This is the test that would have caught the bug.

**Files:**
- Test: `packages/daemon/src/mirror-discovery.test.ts`
- Test: `crates/cadre-daemon-support/src/mirror/tests.rs`

- [ ] **Step 1: Write the failing tests**

```ts
it("lists the real transcript and not the subagent beside it", async () => {
  await mkdir(join(root, "proj", "sess-1", "subagents"), { recursive: true });
  await writeFile(join(root, "proj", "sess-1.jsonl"),
    JSON.stringify({ isSidechain: false, cwd: "/home/me/proj" }) + "\n");
  await writeFile(join(root, "proj", "sess-1", "subagents", "agent-a1d1f856.jsonl"),
    JSON.stringify({ isSidechain: true, agentId: "a1d1f856", cwd: "/home/me/proj" }) + "\n");

  await discovery.scanOnce();

  expect(manager.registered.map((r) => r.sessionId)).toEqual(["sess-1"]);
});

it("lists the interactive rollout and not the exec one", async () => {
  const meta = (id: string, extra: Record<string, unknown>) =>
    JSON.stringify({ type: "session_meta", payload: { id, cwd: "/home/me/proj", ...extra } }) + "\n";
  await writeFile(join(codexRoot, `rollout-2026-08-17T00-00-00-${UUID_A}.jsonl`), meta(UUID_A, { source: "cli" }));
  await writeFile(join(codexRoot, `rollout-2026-08-17T00-00-01-${UUID_B}.jsonl`), meta(UUID_B, { source: "exec" }));

  await discovery.scanOnce();

  expect(manager.registered.map((r) => r.sessionId)).toEqual([UUID_A]);
});
```

Use the file's existing fake manager and its real `locateClaude`/`locateCodex` — not a stub locator, or the test proves nothing. Mirror both in `tests.rs`.

- [ ] **Step 2: Run to verify they fail**

Run: `pnpm --filter cadred test -- mirror-discovery` and `cd crates && cargo test -p cadre-daemon-support`
Expected: FAIL — two sessions registered where one is expected.

- [ ] **Step 3: No implementation**

Tasks 1-3 already supply the behaviour. If these pass without further change, that is the intended outcome; if they fail, the locator wiring in the discovery harness is stubbed and must use the real locator.

- [ ] **Step 4: Commit**

```bash
git add packages/daemon/src/mirror-discovery.test.ts crates/cadre-daemon-support/src/mirror/tests.rs
git commit -m "test(cadred): pin the roster against agent-generated transcripts"
```

---

### Task 7: Full verification

- [ ] **Step 1: TypeScript suite and typecheck**

Run: `pnpm -r build && pnpm -r typecheck && pnpm -r test`
Expected: PASS. Build before typecheck — the client resolves `@cadre/protocol` from `dist`.

- [ ] **Step 2: Rust workspace**

Run: `cd crates && cargo test --workspace --locked --no-fail-fast`
Expected: PASS.

- [ ] **Step 3: Mutation check**

Revert each new rule one at a time (`isSidechain`, `thread_source`, `source`) and confirm the matching tests go red. A test that stays green under a reverted rule is not testing the rule.

- [ ] **Step 4: Open the PR**

Reference issue #192 and the spec. Fill in the repository PR template, including the Cargo gate.

---

## Self-Review

**Spec coverage.** §3.1 Claude rule → Tasks 1, 3. §3.1 Codex rule incl. the `originator: "cadre"` keep-list → Tasks 2, 3. §4 memo, with the exact `visit`/`adopt`/`scanOnce` placement → Tasks 4, 5. §5 test list → Tasks 1, 2, 3, 4, 5, 6. §6 file table → all six files appear. §3.2 non-goals need no task by definition. §3.3 known limitation is documented, not coded.

**Placeholders.** None: every code step carries the code, every run step the command and expected result. Task 6 Step 3 deliberately has no implementation and says why.

**Type consistency.** `MirrorLocation` is unchanged in shape across all four locators. `rejected` is `Map<string, number>` in TypeScript and `HashMap<PathBuf, i64>` in Rust, matching each side's existing mtime types (`info.mtimeMs: number`, `info.modified_ms: i64`). `NON_INTERACTIVE_SOURCES` and `CADRE_ORIGINATOR` are used only in Task 2, and the Rust twin in Task 3 inlines the same two values.
