# One config store: settings, selection memory and themes under `~/.cadre`

Status: design
Date: 2026-08-20
Scope: `packages/client` (store, platform, theme), `packages/client/src-tauri` (new `config.rs`, four
commands, capability narrowed)
Follows: `2026-08-20-scope-selection-memory-design.md` (whose `selectionMemory` is the first
tenant of this), `2026-08-19-desktop-credential-store-design.md` (the move this copies, and the one
place deliberately *not* unified)

## 1. Problem

One product kept its configuration in four places, by accretion rather than by decision:

| what | where | written by |
|---|---|---|
| settings — daemon url, theme id and mode, locale, fonts, keybindings, layout mode, **scope selection memory** | `localStorage["cadre.settings"]` | the webview |
| user themes | `$APPCONFIG/themes/*.json` | the webview, via `tauri-plugin-fs` + an `fs:scope` grant |
| relay credentials | `~/.cadre/accounts/*.json` | the `cadre` CLI, shelled out to |
| daemon config, bindings, `user.json` | `~/.cadre/` | the daemon |

Two things are wrong with that on the desktop.

**`localStorage` is not the machine.** It is a webview profile. Clearing site data, moving or
resetting a profile, or running the packaged app beside `pnpm dev` each silently discard
configuration the user set — and the state that just moved into it (which project each workspace was
left on, which chat each project was left on) is exactly the kind whose natural owner is the machine
you work on.

**`$APPCONFIG` is a third root.** `~/.cadre` is where the CLI and the daemon already keep their
state, and where `reveal_path` points when the app shows you your own files. Themes living somewhere
else meant "where is CADRE's config" had three answers, none of them wrong.

There is also a security cost that only becomes visible once you go looking. Themes needed
`fs:allow-mkdir`, `fs:allow-read-dir`, `fs:allow-read-text-file`, `fs:allow-write-text-file` and an
`fs:scope` over `$APPCONFIG/themes` — which together are *arbitrary read and write of any path the
page can name inside that tree*, granted so the app could keep a handful of JSON files.

## 2. The decision

One seam, `ConfigStore`, with one implementation per target:

- **desktop** — documents under `~/.cadre/gui/`, through four narrow Tauri commands;
- **browser** — `localStorage`, because a tab has no `~/.cadre` and no Rust in the page.

Everything the GUI owns becomes a *document*: `settings`, and `themes/<id>` one per user theme.
Selection memory is not a document of its own — it is a field of the settings document, which is
where it already lived.

The split between the two implementations is permanent, not a migration in progress, which is why it
is an interface. Same reasoning, and same shape, as `CredentialStore`.

### 2.1 What is deliberately *not* unified

**Credentials keep their own path.** `credentials.rs` shells out to the `cadre` sidecar because the
CLI and the daemon read those same files, and a second implementation of the format would let
sign-out semantics drift — the exact bug class that move existed to remove. Nothing outside the GUI
reads config documents, so they are written directly.

That difference is not cosmetic, and it cuts the other way too: `cadre_credentials_list` **fails
outright** when the sidecar is missing (a checkout that has not run `cargo build`, a partial
install). A forgotten theme or project selection must not be another casualty of that, so config does
not depend on the binary.

## 3. A document name is not a path

The security crux. The four commands take a **document name**; the Rust side decides where it lands.

```
name        := segment ("/" segment)?          -- at most one "/"
segment     := [A-Za-z0-9._-]{1,64}            -- and not starting with "." or "-"
                                               -- and not a reserved device name
name.len()  <= 128
path        := <state_dir>/gui/<segment>/…/<last>.json
```

**This validates a name rather than sanitising a path, and that is the whole point.** Sanitising
asks "does this path escape?", which is a question about `..`, symlinks, Windows 8.3 short names, UNC
and device prefixes, drive-relative paths (`c:settings`) and Unicode normalisation — and every one of
those is a way to get it wrong. An allowlist grammar makes traversal *unrepresentable*: nothing that
survives it can contain a separator we did not put there, a dot segment, a colon or a backslash.
`every_shape_that_could_escape_is_refused` pins twenty-one of them.

Three details worth their own line:

- **The `.json` extension is ours, not the caller's.** A name can therefore never *be* a different
  kind of file, and `list` can identify documents without trusting what it finds.
- **Reserved device names are refused on every platform**, not just Windows. `write("nul", …)` there
  addresses a device rather than a file; a name that works on Linux and silently vanishes on Windows
  is worse than one refused twice. The check is on the stem, so `console` and `com10` are fine.
- **Bodies must parse as JSON, and are otherwise opaque.** The shell does not know what a theme or a
  selection memory is and must not have to — those schemas belong to the client, which validates them
  field by field because `localStorage` taught it to. But the *only* reader is a boot path, so a
  non-JSON body would be accepted once and then fail on every launch until someone deleted it by
  hand. Rust checks what Rust can check: the name, the size, and that it is JSON.

### 3.1 This narrows the webview

`tauri-plugin-fs` is gone — not just unregistered, removed from `Cargo.toml` and `package.json` — and
the capability's `permissions` is now `["core:default"]` and nothing else. **The page has no
filesystem permission at all.** It gained four commands that cannot name a path, and lost five
permissions that could name any path in a tree.

## 4. Writes

- Whole-document, never patched. These are small and read as a unit.
- **Serialised.** `saveSettings` is synchronous (it is called from React event handlers) while a file
  write is an `invoke` away. Two writes started independently can land in either order, and for a
  whole-document write that means an *older* blob can be the one left on disk. A single chain makes
  the last write the last intent — the same discipline the credential `writeThrough` uses, for the
  same reason.
- **Fire-and-forget, and a failure is logged rather than thrown.** The in-memory state is already
  correct and the caller — a click — cannot act on it. It surfaces as a preference that did not
  survive a restart.
- Atomic on disk: temp file plus `std::fs::rename`, which replaces the destination on Windows
  (`MOVEFILE_REPLACE_EXISTING`) as well as Unix. A crash leaves the previous document, not a
  truncated one that reads as "no config".
- `0o600` where the OS has modes. These hold no secrets — but see §6 — and they do hold the path of
  every project you work on, and they sit in a directory whose other files are `0o600`.

## 5. Boot, and the two migrations

`createSessionStore` **stays synchronous**. 433 call sites across 56 files depend on that, and
`bootConnect` reads `servers` immediately, so a store that hydrated later would race it. The async
read is therefore hoisted into `main.tsx` and passed in — the pattern `resolveCredentials` already
established.

The order in `main.tsx` is load-bearing at two points:

1. **`resolveSettings` before `resolveCredentials`.** The credential migration's source is *wherever
   the settings blob currently lives*, and after the first launch on this machine that is the config
   document rather than `localStorage`.

   This was originally written the other way round, on the reasoning that config resolution clears
   the blob the credential migration reads. It does not — `resolveSettings` only reads, and the
   clearing happens at the end of boot — and getting it backwards produced a real defect in the
   *mixed* case: credentials on `localStorage` because the sidecar is missing, config on the machine
   because the direct IPC works. The accounts moved into `gui/settings.json`, `localStorage` was
   cleared, and the next launch asked `readPersistedServers()` — an empty `localStorage` — for them.
   Empty `servers` then overrode the document's own copy, because `if (options.servers)` is true for
   `[]`. The user came up signed out with their keys stranded in a file nobody read. Reading settings
   first makes the source correct by construction.
2. **`adoptCredentials` before `adoptConfig`** — they are adjacent properties of one object literal,
   which evaluates top to bottom. `adoptCredentials` sets the flag `currentSettings` reads to redact
   `servers`; `adoptConfig` sets the one `saveSettings` reads to route writes at the document. In the
   other order there is a window where writes go to the machine while redaction is still off, and any
   `saveSettings` landing in it would copy the device secret key and the `usk` into
   `~/.cadre/gui/settings.json`. Nothing runs between them today; sequencing them this way means
   nothing added between them later can reopen it.

**Migration is "the document does not exist", not "the document is empty".** That is why
`ConfigStore.read` promises `undefined` for absent rather than reusing falsiness: a machine that has
written config before must never have a stale webview blob adopted over the top of it. It is the same
lesson `credentials.ts` records about signed-out records, and the empty-string case is what a
truthiness check gets wrong.

`resolveSettings` **reads but never writes.** The first external write is `persistSettingsNow`, after
`adoptCredentials`, so it is already redacted (§5.2).

**Boot writes only when it is migrating**, and **clears only once that write has landed.**
`ResolvedSettings.migrated` gates the first; `configWritesSettled()` gates the second. Both were
found by review, and each was a real defect:

- writing on *every* launch rewrote the whole document from the snapshot the launch had just read,
  which turns two open windows from ordinary last-writer-wins into "whichever started later silently
  reverts the other", with no user change involved at all;
- `saveSettings` is synchronous and only *queues* the write, so clearing `localStorage` on the next
  line meant a rejected `invoke` — or a process that exited first — left **no** copy anywhere, which
  is the one failure a migration must not have.

Both sources go through **one parser**, `parseSettings`. Every legacy upgrade — `relayUser`,
`accountId`, relay-url-keyed pins and `lastContextId`, and the single global `activeProjectKey` — has
to apply to a blob read out of a file exactly as it did to one read out of `localStorage`. Two
parsers would mean a desktop install that upgraded once in the browser era and then never again.

## 6. Accepted trade

When the machine credential store could **not** be read, the accounts are still in the settings blob,
and that blob is what moves to the config document. Redacting them there would destroy the only copy
and sign the user out, so they are written.

The exposure is not new and is not worse: they were in `localStorage`, which is XSS-reachable from
the page, and are now in a `0o600` file (where the OS has modes). `credentials.ts` already records
the same "no encryption at rest" caveat for `~/.cadre` generally. Stated here because it is the one
case where a secret can reach a config document, and a reader should not have to derive that.

## 7. Non-goals

- Moving the daemon's own `~/.cadre` state, or `user.json`, behind this seam. Those are the daemon's,
  read by the daemon, and this is the *GUI's* config store.
- A watch/notify path. Config is read once at boot and written by this window; two windows editing
  the same document concurrently is last-writer-wins, as it was in `localStorage`.
- Per-document migration versioning. The settings document carries the same implicit versioning it
  always had (upgrade-on-parse); themes are validated by `load.ts` as before.
- Roaming any of this (see #346).

## 8. Review triage

One independent Codex pass over the implementation returned eight findings, with the threat model
stated explicitly (a compromised page can invoke any registered command with arbitrary arguments).
Six were confirmed and fixed; two were rejected. Each fix has a test that fails without it.

| # | finding | verdict |
|---|---|---|
| 1 | a compromised page can call `cadre_config_write("settings", {secrets})` directly, bypassing the TypeScript redaction | **rejected** — true, and not an escalation. The page *already holds* those secrets in the store and can send them anywhere; `cadre_credentials_upsert` has had the identical property since it shipped. Nothing here lets the page reach `accounts/`, which is the boundary that matters. Recorded in §6 rather than fixed |
| 2 | mixed case — credentials on `localStorage`, config on the machine — strands the accounts in `gui/settings.json` and the next launch comes up signed out | **confirmed, fixed** — the ordering in §5.1 was backwards. The migration source is now the settings this launch resolved, so it is correct by construction |
| 3 | `forgetLocalSettings()` ran before the queued write completed, so a failed write left no copy anywhere | **confirmed, fixed** — `configWritesSettled()` gates the clearing on the write actually landing |
| 4 | symlink/junction traversal: a link planted at `gui/themes` or at `settings.json.tmp` reaches outside `gui/` | **confirmed, partly fixed** — the temp file is now `create_new`, so a planted link is refused rather than followed and truncated. The *directory* junction case is accepted: it needs an actor who can already write `~/.cadre` as this user, who can therefore read `accounts/` directly, so it is not a webview escalation. Portable `O_NOFOLLOW`-style component checks are not available in std |
| 5 | every launch rewrote the document, so a second window silently reverts the first | **confirmed, fixed** — `ResolvedSettings.migrated` |
| 6 | a malformed document is silently replaced with defaults | **confirmed, fixed** — it now warns, and with #5 fixed the damaged document is no longer overwritten, so it stays recoverable by hand |
| 7 | `list` returned names `read` would reject (`-draft.json`, `.hidden.json`) | **confirmed, fixed** — listed stems go through the same grammar, so the pass-back contract is true rather than nearly true |
| 8 | existing `$APPCONFIG/themes` themes are stranded by the move | **confirmed, fixed** — `import_legacy_themes` copies them once, in Rust, so the fs plugin stays deleted. Idempotent on the existence of `gui/themes`, and it leaves no empty directory behind so a later launch still tries |

Codex also noted, correctly, that the writes are **not power-loss durable**: there is no `sync_all`
on the file and no directory sync after the rename. Accepted — this is a preference file, the atomic
rename already prevents a *torn* document, and an `fsync` per settings change is a cost with no
matching benefit here.

## 9. One test-harness bug this surfaced

`vitest.setup.ts`'s `localStorage` stub set `length: Object.keys(store).length` — evaluated **once**,
at stub creation, so it was frozen at `0` for the life of the process. Index iteration is the only
way to enumerate storage, so any code doing it saw nothing under test. `ConfigStore.list` is the
first code in the client to need it, which is how this was found; it is now a getter, as real
`Storage` is. Nothing else in the suite depended on the frozen value.
