# What `~/.cadre` holds, and how to protect it

Everything CADRE keeps on a machine lives in one directory: `~/.cadre`
(`%USERPROFILE%\.cadre` on Windows), or `$CADRE_CONFIG_DIR` if you set it. This page lists
what is in there, what the daemon does to protect it, and — just as important — what it
does **not** protect against.

## What is in it

Key names only. None of this is encrypted at rest: it is plain JSON, plain SQLite and
plain JSONL, readable by anything running as your user account.

| path | what it is | secret? |
|---|---|---|
| `accounts/<id>.json` | each signed-in account: identity keypair (`secretKey`), root key (`usk`), recovery keypair (`recoverySecretKey`), `refreshToken` | **yes, the most sensitive files here** |
| `accounts.bak-<timestamp>/` | copies of `accounts/`, if you or a script ever made one. CADRE does not create these | **yes: they hold a full `usk`** |
| `user.json` | the older single-identity file, kept for migration | **yes** (`secretKey`) |
| `bindings/<id>.json` | one per relay this machine is enrolled with: that machine binding's `secretKey` | **yes** |
| `providers.json` | provider API tokens you entered in the app | **yes** |
| `<plugin>.secrets.json` | a plugin's secret settings, such as an API key | **yes** |
| `daemon.lock` | the running daemon's pid, port and loopback token | **yes, while it runs** |
| `cadre.db` | SQLite: session bindings, conversation rows, session titles and metadata | private |
| `transcripts/` | copies of session transcripts, as plaintext JSONL | private |
| `state.json`, `worktrees/` | registered projects, and the sidecar git worktrees CADRE creates for them | your code |
| `config.json`, `plugins.json`, `<plugin>.json`, `gui/`, `logs/`, `fence.json` | settings, logs and bookkeeping | no |

The `recoverySecretKey` sits in the same file as the key it recovers. That is a known
weakness, tracked in [#616](https://github.com/AlayaGear/gear-cadre/issues/616) and
[#649](https://github.com/AlayaGear/gear-cadre/issues/649). Until it is decided, treat
`accounts/` as the one thing that must never leave the machine unencrypted.

## What the daemon does about it

On **every** start, not only the first, the daemon hardens the directory
([#755](https://github.com/AlayaGear/gear-cadre/issues/755)):

- **Unix (macOS, Linux):** the directory is `0700`, and every file and folder inside it
  has its group and other permission bits removed, so a `0644` file becomes `0600`. This
  includes files an older build created, and files restored from a backup. `worktrees/` is
  left alone, because those are your checkouts. Symbolic links are never followed.
- **Windows:** the directory gets an explicit access-control list that grants only your
  account and `SYSTEM`, with inheritance from `%USERPROFILE%` turned off, and everything
  inside that inherits its permissions gets the new ones. `icacls %USERPROFILE%\.cadre`
  should show exactly those two entries. Two differences from Unix:
  - `worktrees/` is included, because inheritance cannot skip a subtree. The first start
    after upgrading walks the whole tree once, which can take a while if the checkouts are
    large. Later starts see the list is already right and do nothing.
  - A file that carries its **own** explicit entries keeps them. That covers a file copied
    with its permissions (`robocopy /COPYALL`, `xcopy /O`) or one you locked down by hand.
    Check such files with `icacls`.
- **Leftover temp files** are deleted: `fence.json.<pid>.tmp` and
  `<name>.json.<pid>.<n>.tmp` when the process that wrote them is gone, and
  `<name>.<uuid>.tmp` once it is an hour old (those names carry no pid to ask about).

Both directories are covered, not just the state dir: with `--state-dir` the daemon's own
state moves but `accounts/`, `user.json`, `bindings/` and `fence.json` stay in
`~/.cadre`, so both are hardened. The walk skips `worktrees/` on Unix, never follows
symbolic links, and refuses outright if the directory is your home directory or a filesystem
root.

What it changed is written to `logs/daemon.log` — `cadre daemon logs` prints it — as lines
like `tightened /home/you/.cadre/cadre.db from 644 to 600`, `applied an owner-only
access-control list to …` or `removed a temp file left by an exited process: …`.
`cadre up` shows them on stderr as well, because it holds the terminal. A failure to harden
never stops the daemon from starting: it is logged as `state dir hardening: …` and the
daemon comes up anyway.

## What that does not protect against

- **Other people with an account on the machine** are what the permissions stop. This is the
  only adversary they address.
- **The agent can read everything in it.** Claude Code and Codex run as *your* user, and
  file permissions cannot distinguish them from you. The daemon refuses the directory over
  its own file API, and it leaves a `CLAUDE.md` in it asking agents to stay out, but an
  agent with a shell can simply `cat` these files. Running the agent as a separate OS
  account is [#617](https://github.com/AlayaGear/gear-cadre/issues/617), and until it
  lands, **assume any agent session on this machine can read your account keys.**
- **Anyone holding the disk.** Nothing here is encrypted at rest. A lost laptop, a stolen
  drive or an unencrypted backup gives the reader everything in the table above.
- **Administrators and root** can read everything, on every platform.

## How to protect it yourself

- **Turn on full-disk encryption**: FileVault on macOS, BitLocker (or Device Encryption) on
  Windows, LUKS on Linux. It is the only thing that covers a lost or stolen machine.
- **Treat backups of your home directory as containing your keys.** Time Machine, File
  History, OneDrive/Dropbox sync, VM snapshots: each of these carries a copy of
  `accounts/`. Encrypt them, or exclude `~/.cadre/accounts` and `~/.cadre/accounts.bak-*`
  if you would rather lose the keys than risk the copies.
- **Do not leave old `accounts.bak-*` folders lying around** unless you need them to
  recover an account. Each one is a full copy of your root key. For now they are also the
  main informal recovery route: #649 explains why CADRE does not delete them for you.
- **Do not run untrusted agents or tools under your own account** on a machine where you
  are signed in, until #617 lands.
