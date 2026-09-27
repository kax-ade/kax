# Provider probe — Design Spec

**Date:** 2026-09-09
**Status:** Approved (design)
**Scope:** Prove that a configured vendor can actually complete a turn, and act on the answer in the
three places a person meets it: the open box, the chat's provider picker, and the Providers page.
**Components touched:** `protocol`, `cadred`, `desktop`.
**Predecessor:** this is §8 of [2026-09-06-open-box-setup-design.md](./2026-09-06-open-box-setup-design.md),
which named the command and deliberately deferred it.

---

## 1. What is missing

The open box's agent step reports **configured**, never *working*. `setupSteps.ts:18–26` says so in a
comment, and §D10 of the predecessor spec made it a decision. Nothing in CADRE spends a turn:

| what exists | what it answers | what it cannot answer |
|---|---|---|
| `cadre-adapter/src/availability.rs` | is the binary on PATH | whether it can authenticate |
| `cadre-adapter/src/version.rs` | what `--version` prints | anything about credentials |
| `cadred/src/discovery.rs` | one `GET /models` against the resolved endpoint | whether the **CLI** runs; its own header says *"Not a validation"* |
| `machine.providers.read`'s `reference` | the vendor's files name an account or an endpoint | whether the token behind it still works |

So a stale OAuth session, a revoked key and a dead proxy in `ANTHROPIC_BASE_URL` all read as ready
and fail at the first real turn — with the vendor's raw error, in a chat the user had just started.

## 2. The principle

> Nothing claims a vendor works until a turn has proved it, and the proof is spent where the user is
> about to rely on it rather than where they cannot see it.

Two corollaries that shape every decision below. **A probe must not be able to pass while a spawn
fails** — so it resolves its route through the same function a spawn does, and drives the same SDK.
And **absence of a verdict is not a verdict** — an unanswered probe never renders as a failure, and
never removes a capability the machine advertised.

## 3. Decisions

| # | Decision |
|---|----------|
| **D1** | **One turn, through the vendor's own SDK**, not a shell-out to `claude -p`. Claude via `cadre-claude-sdk`, Codex via `codex_app_server`, Gemini via `cadre-acp`. The prompt is `hi`. |
| **D2** | **The route is resolved by `ProvidersStore::session_env` itself**, not by a second reading of the same fields. A probe that resolved its own route could pass while spawns fail, which is the one thing this feature exists to prevent. |
| **D3** | **The verdict is cached against the inputs that decided it** — binary identity, route, credential reference, `base_url`, token-env presence. A cache hit spends nothing. A fresh install probes once, ever. |
| **D4** | **Failures cache too.** The fix *is* an input change (`claude auth login` rewrites `~/.claude.json`), so a fixed vendor invalidates its own stale failure. Without this, a broken vendor re-spends a turn on every visit to the empty editor. |
| **D5** | **The daemon never probes unasked.** A headless `cadre up` on a build box must not spend turns because it booted. A client asks; a cache hit answers free. |
| **D6** | **The open box never blocks on the probe.** `setupSteps()`'s `agentDone` stays at *configured*. A failed probe is a warning, not a gate: the reader can still add a folder and start a chat. |
| **D7** | **The warning is closable and it comes back.** Dismissal is component state, never persisted, so it reappears on every mount and every app start while no vendor is verified. A permanently dismissible warning about a machine that cannot run an agent is a warning that will be dismissed once and never seen again. |
| **D8** | **The gate is at the point of use**: an unverified vendor is not selectable in the new-chat provider picker. That is where the choice is actually made — a running session's vendor cannot change (`ComposerModelPicker.tsx:299` is disabled unconditionally), so the composer has no gate to add. |
| **D9** | **Unknown never disables** — but "unknown" means *no probe is coming*, not *no probe has landed yet*. See §6.2; this is the lock-out guard and it is load-bearing. |
| **D10** | **The Providers page keeps everything it has** — three auth modes, profiles, model discovery — and *gains* Test. This is not a replacement for configuration; it is the missing verification beside it. |
| **D11** | **Gemini is included.** CADRE reads no gemini configuration at all (`READS_A_REFERENCE`), so a probe is the only mechanism that can ever say whether it works. Excluding it would leave the one vendor with no other signal as the one vendor with no signal at all. |
| **D12** | **Remote machines get verdicts but are never auto-probed.** `machine.providers.read` already crosses a relay, so the command needs nothing new to reach another box — but spending a turn on somebody else's machine because a menu rendered is not ours to spend. Only the local machine auto-probes; a remote one is probed when a person presses Test. D9 makes that safe: an unprobed remote vendor stays selectable. |
| **D13** | **CADRE still writes no vendor file.** The cache lands under `~/.cadre`, per `cadre-providers-auth-design` and the invariant stated in `cadred/src/providers.rs:1–60`. |

## 4. The command

`machine.providers.probe`, authored in `packages/protocol/src/commands.ts` and registered in the
`ClientCommand` union, dispatched in `crates/cadred/src/host.rs` beside `machine.providers.read` and
`machine.providers.discover`, then regenerated into `crates/cadre-protocol/src/generated.rs`.

```ts
MachineProvidersProbeCmd = {
  type: "machine.providers.probe",
  machineId: string,
  /** Absent means every vendor the machine says it can launch. */
  vendors?: Vendor[],
  /** Ignore a cached verdict and spend a turn. What the Test button sends. */
  force?: boolean,
}
```

The verdict hangs on the existing `MachineProvider`, so it rides the `machine.providers.read` the
client already makes and caches per machine — one source for all three surfaces, and a Test press
updates every open window through the read it already triggers.

```ts
ProviderProbe = {
  state: "unprobed" | "probing" | "pass" | "fail",
  /** Which of cli | settings-file | profile actually answered. */
  route: ProviderAuthMode,
  checkedAt?: string,
  /** The vendor's own words, bounded. Never composed by CADRE. */
  error?: string,
}
```

**There is no `key` field, and its absence is a security decision rather than a simplification.**
The daemon caches each verdict against a digest of what decided it, and an early draft put that
digest on the wire. It cannot go there, because of what the digest has to cover: a **rotated
credential must invalidate its own verdict**, and when a profile's key is replaced while its id,
name and endpoint stay put, the token is the *only* input that moved. `providerVersions` cannot
stand in — `paths::provider_config_version` excludes token values deliberately, because that token
is handed to every viewer of a shared machine and a digest over a secret sent to a non-owner is an
offline oracle against which a guess can be checked. So the probe's digest covers the credential and
stays on the daemon, where it sits beside the `providers.json` that holds the same token in
plaintext and is therefore no new fact about anything.

**`probing` carries the verdict it is re-testing.** The state alone would make a forced re-test of a
broken vendor look momentarily like one nobody had ever tested — the error would leave the warning
and the row would fall back to *configured* for the length of the turn. So a `probing` frame repeats
the last settled entry's `route`, `checkedAt` and `error`, and only `state` says a turn is running.

**`unprobed` is a wire member rather than an absent object, and that is the entire
backward-compatibility mechanism.** A daemon that supports probing always reports one of the four
states, so *absent* means exactly one thing: this daemon predates the field and no verdict is ever
coming. That is what lets §6.2 disable a control on `unprobed` — where a probe is being asked for
right now and settles in seconds — while leaving it enabled on an absent object. Inferring the state
from the presence of `error` would collapse those two into one and take the guard with it.

`ProviderProbeState` is an **open** enum, so a client meeting a member it does not know degrades to
"no usable verdict" rather than discarding the whole provider row.

## 5. What a probe does

### 5.1 The turn

Resolve the environment by calling `ProvidersStore::session_env` — the same call a spawn makes (D2).
Then one turn through the vendor's own protocol:

- **claude** — a `cadre-claude-sdk` session, prompt `hi`, await the first assistant message, close.
- **codex** — `codex_app_server` `initialize`, one turn, close.
- **gemini** — `cadre-acp` `initialize` / `session/new` / `session/prompt`, which is already driven
  against a real `gemini --acp` in that crate's tests.

Fenced on four sides, because a probe is not a session:

1. **Permissions denied outright.** A probe must not be able to read or write a file. `hi` needs no
   tool, so a tool call is itself a failure of the probe's assumptions rather than something to allow.
2. **A scratch cwd** — a temp directory, never one of the machine's registered folders. A vendor that
   scans its cwd on startup then sees nothing of the user's.
3. **A hard timeout** (`PROBE_TIMEOUT`, 30s). A hung CLI is a `fail` with a timeout message, not a
   command that never answers. The deadline wraps the *turn* rather than the session's whole
   lifetime, and that is a correctness requirement rather than a style: `tokio::time::timeout` around
   the whole thing **drops** the future, so the `stop()` after it never runs and every probe against
   a wedged `claude` leaks one running CLI with nobody holding a handle to it. The session is started
   first, and every later failure — the timeout and a failed `send` alike — funnels through one
   `stop`.
4. **No session identity.** It emits no `session.*` event, takes no session id, appears in no chat
   list, and writes no archive. The only thing it produces is a verdict.

Pass is *a non-error assistant reply arrived*. Fail carries the vendor's own error text verbatim —
composing our own sentence here would throw away the one thing that tells a person what to fix —
**bounded**, because it is the one field whose content comes from a process CADRE does not control
and it is re-read on every `machine.providers.read`.

### 5.2 The cache

Keyed on a digest of everything that could change the answer:

- the resolved binary's path plus size and mtime — the identity trick `version.rs:329` already uses,
  so a vendor self-update invalidates its verdict;
- the route (`cli` | `settings-file` | `profile`), and the stored configuration's version token, so
  a profile renamed or re-selected invalidates without this list enumerating every field;
- the credential reference the daemon reads for that vendor (`~/.claude.json`'s account, Codex's
  selected provider) — so `claude auth login` invalidates a stale failure;
- the **environment `session_env` would inject, values included**, which is what makes a token
  rotation invalidate the verdict it revoked. See §4 on why that digest cannot leave the daemon;
- the **machine's default model** for the vendor, because the probe passes `model: None` on purpose
  and lets `BridgedAdapter::start` substitute it — so the turn ran on that model;
- the **ambient values of the vendor's own auth variables** in the daemon's environment, for the
  `cli` route: CADRE injects nothing there but a session inherits them, so a daemon restarted under
  a different `ANTHROPIC_BASE_URL` must not reuse a verdict from the old one.

Stored under `~/.cadre` beside `providers.json` (D13). A read whose recomputed key matches answers
instantly; any mismatch drops the entry and the next asked probe spends a turn. `probing` is never
persisted — a daemon that died mid-probe must not come back holding a verdict it never reached.

**The read-insert-write is serialised and the file is replaced atomically.** Two vendors can be
filed concurrently — two windows each sending a probe, or the local socket and a relay binding each
answering one — and an unlocked read-modify-write loses whichever landed first, so a reader who had
just tested Claude would watch it revert because somebody tested Codex. The in-flight set does not
cover that: it deduplicates *one vendor*. And a direct write is not atomic, so a reader arriving
mid-write would parse truncated JSON, which reads as *no verdicts at all* and silently re-bills every
vendor.

### 5.3 Who asks

The client asks with `force: false` from three places: the local home page on mount, the draft
provider menu on first render for a machine, and the Providers page on mount. All three asking costs
at most one probe per vendor, because the first fills the cache. `force: true` comes only from Test.

**The picker's own ask has to re-arm, and that is the sharpest edge in the whole design.** It is what
turns `unprobed` from a lock-out into a state that clears in seconds, so a latch that never cleared
would recreate — by the one path nobody watches — exactly the failure §6.2's table exists to prevent.
Two rules together, because either alone is wrong:

- **the same outstanding set is not asked about twice**, which terminates: a vendor the machine
  cannot launch is never probed and stays `unprobed` for ever, so "ask while anything is unprobed"
  alone loops on every answer;
- **a snapshot with nothing outstanding clears the latch**, which re-arms: a vendor that goes
  verified and then `unprobed` again — a credential rotated, a CLI upgraded — produces the *identical*
  outstanding set as the first ask, so comparing sets alone would never ask again and the picker
  would refuse that vendor for the life of the window.

A rejected request also clears it: a rejection is not an answer.

Cost on a fresh install, worst case: three tiny turns, once. Then nothing until a binary or a
credential changes.

## 6. The three surfaces

### 6.1 The open box

`agentStatus()` goes four-valued: `missing` → `no-credential` → `configured` → `verified`.
`configured` is what today calls `ready`, renamed so the copy cannot lie: the word *working* is
reserved for `verified`, and `setupSteps.ts`'s comment about that distinction is deleted because the
code now carries it.

`agentDone` still tests `configured` (D6), so no step blocks and the hub appears exactly when it does
today.

A warning panel appears on the page whenever **no vendor is verified and at least one has been
probed and failed**, or when no vendor is configured at all. It names each failing vendor with its own
error text, and carries two controls: `Configure` (into `openMachineSettings("providers")`) and
`Retry` (a `force` probe). Closable; the dismissal is `useState` and is not persisted (D7).

### 6.2 The new-chat provider picker

`vendorAvailability` (`SpawnModeChoice.tsx:207`) gains a probe term, and `DraftControls.tsx:271–275`
already routes its `disabled` through it, so both the menu and every other reader of that predicate
learn the same answer at once. The menu grows a `Configure…` footer item whenever the vendor it is
showing has a failed probe.

**The gate, stated as a table, because D8 and D9 pull in opposite directions and the difference
between them is the whole safety argument:**

| probe field | meaning | selectable? |
|---|---|---|
| `state: "pass"` | a turn succeeded | **yes** |
| `state: "fail"` | a turn failed | **no**, with the error on `title` and a Configure item |
| `state: "probing"` | a turn is in flight | **no**, labelled *Testing…* — resolves in seconds |
| `state: "unprobed"` | nobody has asked yet; §5.3 is asking | **no**, labelled *Testing…* |
| unknown member | a newer daemon's state this client cannot read | **yes** — no usable verdict |
| **absent** | this daemon predates probing; no verdict is ever coming | **yes** — the lock-out guard |

The last two rows are D9 and they are not a nicety. Without them, every client built after this
change would disable every vendor on every daemon built before it, and the machine would be
un-chattable with no control anywhere able to fix it. It is the same asymmetry
`vendorAvailability:215` already applies to an empty `capabilities` — *"legitimately empty on a
healthy machine until `daemon.info.result` lands"*. And support is read off the field the daemon
actually sent, never guessed from a timeout: a slow probe and an old daemon are indistinguishable by
waiting, which is precisely why `unprobed` is on the wire.

Remote machines take this row too until somebody presses Test (D12).

### 6.3 The Providers page

`ProvidersSection.tsx` is unchanged in every existing respect and gains a **Test** button per vendor
and per profile. Pressing it sends `force: true` and renders the verdict beside the row: the route
that answered, pass or fail, the vendor's error, and when it was checked. Both Configure links in
§6.1 and §6.2 land here, so the page has to be able to answer the question that sent the reader to it.

## 7. Testing

Every item must fail before the change:

1. `agentStatus()` over the four states, table-driven, including the `verified` arm and the
   unchanged `agentDone`.
2. `vendorAvailability` over the five rows of §6.2's table — in particular *unsupported daemon stays
   selectable*, which is the regression that would brick every older daemon.
3. Cache invalidation, both directions: identical inputs spend **no** second turn; touching the
   credential file re-probes.
4. A `fail` carries the vendor's error verbatim rather than a CADRE sentence.
5. The probe and a spawn resolve through the same `session_env` — falsifiable by changing one and
   watching the other diverge.
6. The probe emits no `session.*` event and creates no chat-list row.
7. A timeout produces `fail`, not a command that never answers.
8. e2e: a failing vendor shows the warning; closing it hides it; a reload brings it back; the menu
   item is disabled and its Configure link opens Providers.
9. Screenshots of the warning panel and of the Providers Test states (untested, pass, fail).

## 8. What the independent review changed

Reviewed by Codex (`gpt-5.6-sol`, diff piped in — its sandbox cannot reach the filesystem on this
machine). Twelve findings; ten confirmed and applied, one accepted in part, one rejected.

| # | Finding | Verdict |
|---|---|---|
| 1 | Concurrent probes overwrite each other's cached verdicts | **Confirmed** — the read-insert-write is under a process lock now (§5.2) |
| 2 | A second asker for an in-flight vendor gets `probing`, not the first's verdict | **Confirmed as a comment defect** — the behaviour is right (it must not block a relay connection for 30s), the comment claiming otherwise was wrong and is corrected |
| 3 | The picker's latch never re-arms | **Confirmed, and the worst of the twelve** — it recreated the lock-out the gate exists to prevent. Two rules now, §5.3 |
| 4 | The timeout drops the future, so `stop()` never runs and a wedged CLI leaks | **Confirmed** — the deadline moved inside, §5.1 fence 3 |
| 5 | The key omits the machine default model, which the turn actually runs on | **Confirmed** — added, §5.2 |
| 6 | A rotated token does not invalidate its own verdict | **Confirmed** — the key covers the credential and `ProviderProbe.key` left the wire so it can, §4 |
| 7 | Ambient vendor env is missing from the key | **Confirmed** — the vendor's own auth variables are in it, §5.2 |
| 8 | Raw vendor error text is a secret-to-cache path | **Accepted in part** — bounded rather than redacted. The same text is already on the wire and rendered, so redacting only the cache would be inconsistent; redaction belongs at the source if anywhere, and mangling the error would throw away the one thing that says what to fix |
| 9 | `reference.entries` reach the key without secret filtering | **Rejected** — `ProviderReference`'s schema contract is *"never a secret: an account name, a provider name and a base URL"*, and the daemon is what fills it. This is the review's characteristic false positive: true of the diff in isolation, already false of the tree |
| 10 | `session_env` now reads the config twice | **Confirmed** — my regression. One parse, one decision, via `route_of` |
| 11 | `probing` cannot show the verdict it is re-testing, though the doc says so | **Confirmed** — the frame repeats the last settled entry, §4 |
| 12 | The cache write is not atomic | **Confirmed** — temp file plus rename, §5.2 |

Two things worth recording about the *verification* of those fixes, because both were caught by
falsifying tests rather than by reading:

- the first version of the latch test **passed against the very defect it was written for**, twice
  over: once because the case never walked the whole history (verified → unprobed), and once because
  its fixture returned one shared snapshot object, so React never re-ran the effect. Each of the four
  latch rules is now broken in turn and a *named* case goes red for it.
- the fix for finding 6 was itself wrong at first: `provider_config_version` looked like the right
  input and excludes token values on purpose, so the rotation test stayed green-then-red until the
  digest moved off the wire.

## 9. What this deliberately does not do

- **No automatic route selection.** The predecessor spec noted that a probe makes choosing among
  `cli`, `settings-file` and `profile` *possible*. It stays manual here: picking a route on the
  user's behalf changes which credential their work runs under, which is a decision worth its own
  spec.
- **No supervision.** A verdict is not re-checked on a schedule. Inputs changing is the trigger.
- **No probe of a model.** The turn proves the route authenticates, not that a particular model id
  is servable — that is what `discovery.rs` and `ModelIdLine` already address.
