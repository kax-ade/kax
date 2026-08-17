# `spawn`/`attach`/`run` review, and what PR 4 left open

Two sources: an independent review of PR 3's three verb files, and the PR 4 author's own list of
things it ported faithfully but doubts. Recorded because a finding dropped without a reason is
indistinguishable from a bug nobody noticed.

## Review findings

**Fixed.** The usage block was missing after every parse refusal — see
`fix(cli): print the usage block after a parse refusal`.

**Left in place, with reasons:**

- **`--relay-only` is inert.** There is no WebRTC data path in the Rust yet (8 of 40
  `relay-client.test.ts` cases are unported), so every session already uses the relay floor. The
  flag therefore asks for what it already gets. It fails *safe* — a user requesting relay-only
  privacy receives it — and the divergence is that sessions *without* the flag do not get P2P. That
  is the known unported feature, not a defect in these verbs. It becomes live when the data path
  lands, and `--relay-only` must be re-checked then.
- **`resolve_cwd` turns a failure into `""`.** `std::env::current_dir()` failing (a deleted or
  inaccessible working directory) yields `unwrap_or_default()`, so `spawn` sends an empty cwd to the
  daemon and `run` enters the wrapper with one. TypeScript's `process.cwd()` throws and reports the
  actual `ENOENT`. A real divergence: the user sees a daemon or launch error instead of the cwd
  error. Not fixed here because `resolve_cwd` returns `String` and threading a `Result` through both
  callers is a change to PR 3's shape, not a fix to PR 4.
- **Windows exit statuses truncate.** `exit_code` masks with `& 0xff`, so a child exiting 300
  becomes 44; Node propagates 300. Unix has no such status, so this only shows on Windows.

## PR 4's inherited flaws — ported faithfully, do not "fix" while both CLIs ship

1. `bindingIdFor` is not injective: `sha256(relayUrl + "|" + machineId)` collides for
   `("http://a|b","c")` and `("http://a","b|c")`. The id is a **file name both CLIs read**, so
   escaping it in one would make them disagree about which file is which.
2. An absent `revokedAt` reads as *revoked* — `undefined !== null` is true.
3. An unparseable `expiresAt` reads as *live* — `NaN <= now` is false.
4. **`cadre login` never opens a browser.** The default `openBrowser` dynamically imports `open`,
   which is not a dependency of `packages/cli` at any level, so the import always rejects and the
   `catch` printing `open this URL: <url>` always runs. The port prints unconditionally. This is the
   shipped behaviour, not a fallback.
5. A malformed device-start response busy-polls: a missing `interval` gives `setTimeout(NaN)` → 0 ms
   in Node, and `f64::NAN as u64` → 0 in Rust. Identical, and identically bad.
6. `--role owner`'s refusal has no Oxford comma while `--permissions` does. Both copied as-is.

## PR 4 decisions that deserve a second opinion

- **`hostname()` has no TypeScript to copy** — Rust's std has no `os.hostname()`. The port tries
  `COMPUTERNAME`, `/proc/sys/kernel/hostname`, the `hostname` command, then `"localhost"`. Only the
  final fallback could differ from Node, and the value becomes the machine's display name on the
  relay.
- **`--json` key order differs.** `serde_json::Map` is a `BTreeMap`, so keys within each object come
  out alphabetically where `JSON.stringify` emits the relay's order. Enabling `preserve_order` would
  change `serde_json` for every crate in the workspace through feature unification. Object key order
  is not semantic in JSON, so no consumer should care — but it is the only observed output
  difference in the whole differential run, and it is worth knowing before someone diffs `--json`.
- **Nothing decodes into a generated protocol type.** `invite.ts` and `pair.ts` end every call in a
  bare `as T` cast with no zod, so decoding strictly would fail a whole listing on one unknown
  `WorkspaceRole` — the `pathStyle` defect (#112) again. The port reads `serde_json::Value` instead.
  Making this strict is a deliberate reversal, not a bug fix.
- **`cadre bindings` and `cadre logout` are not ported.** Outside PR 4's brief, and blocked on
  `read_bindings` declining to reproduce `readBindings`' legacy-`relay.json` migration: `logout
  --relay X` would be a no-op on a pre-multi-binding machine where the TypeScript removes the
  binding.
