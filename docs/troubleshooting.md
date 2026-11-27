# Troubleshooting

The failures that actually happen, with the command that tells you which one you have.

> Every symptom and every command below was reproduced on the machine this page was
> written on (Windows 11, Node 26.2.0) unless marked **`[unverified]`**. Where the exact
> wording of a message is quoted, it is copied from a real run.
>
> `<angle brackets>` are placeholders — substitute before running.

## The three commands to run first

```sh
cadre --version                # which build you are on
cadre daemon status            # what the daemon is doing, and whether it agrees with you
cadre daemon logs --lines 50   # why, add --follow to watch
```

`cadre daemon status` answers most of this page on its own. A healthy one:

```
running  ws://127.0.0.1:7878  pid 91988  port 7878
  origin     started by the cli
  versions   cadred <version>  protocol <n>
  state dir  C:\Users\you\.cadre
  log        C:\Users\you\.cadre\logs\daemon.log
  vendors    claude, codex
  bindings   (none)
  autostart  disabled — `cadre daemon enable` starts the daemon at logon
```

(Captured on a scratch port and state dir so as not to disturb a real daemon; the port and
paths are shown at their defaults.)

`vendors` lists what this machine can **actually launch** — an adapter CADRE ships *and* an
executable it can resolve here. A vendor CADRE supports but cannot run is reported
separately, with the reason:

```
  vendors    claude
  missing    codex — Codex CLI was not found on PATH (looked for codex.exe). Install Codex
             (https://developers.openai.com/codex/cli/), or set CADRE_CODEX_PATH to the full
             path of the executable.
```

(One line per vendor; wrapped here for the page.) See
[the agent CLI section](#the-agent-cli-is-missing).

---

## The daemon will not start

Every start failure is classified, and each one prints a `hint:` line and a distinct
exit code. Run it in the foreground — `cadre up` — to see the failure directly rather
than through a detached child.

### Something else holds the port

```
$ cadre up --port 7996
error: listen EADDRINUSE: address already in use 127.0.0.1:7996
hint: Change the daemon port (`cadre up --port <n>`) or stop whatever holds it.
```

Exit code 4. `cadre daemon status` names the offender, which is the more useful command
of the two:

```
$ cadre daemon status --port 7996
error: port 7996 is in use by pid 75976 (node), which is not a CADRE daemon
```

**Fix:** stop that pid, or move CADRE with `--port`. If the holder *is* a CADRE daemon,
`status` reports it as `running` instead and there is nothing to fix — you already have
one. Kill only the pid named; never bulk-kill `node`.

### The desktop app cannot find the `cadre` binary

```
error: This installation of CADRE shipped no `cadre` binary, so there is nothing for the
       app to run.
hint: Reinstall CADRE. The binary is packaged beside the app executable; an install
      missing it cannot be repaired from here.
```

**Fix in an install:** reinstall. **Fix in a checkout** — where the wording is different
and names the build instead — `cargo build -p cadre-cli --manifest-path crates/Cargo.toml`.

The app spawns that binary and nothing else: the Node engine it used to fall back to was
deleted with `packages/cli`, so this failure is now fatal rather than a slower path. It
should not be reachable from an installer at all (`src-tauri/build.rs` fails a release
build whose sidecar is missing or is a zero-byte placeholder); reaching it means packaging
itself went wrong.

The predecessor of this error, `CADRE's engine files are missing (expected
<path>/dist/bin.js)`, is gone along with the engine. `engine-missing` survives as an error
*kind* in the CLI, but it now classifies a `cadre` that cannot locate or re-exec its own
image rather than a missing script.

### A config file is corrupt

A damaged `~/.cadre/bindings/*.json` or `~/.cadre/user.json` **stops the daemon** rather
than being ignored. Both reproduced:

```
error: bindings/7d701e0c975e.json is invalid: relayUrl: Required
hint: Fix or remove the offending file, then start the daemon again.

error: user.json is invalid: publicKey: Required; secretKey: Required; displayName: Required
hint: Fix or remove the offending file, then start the daemon again.
```

This is deliberate — silently skipping a broken binding used to make the relay stop
working with no visible cause. **Fix:** repair the named file, or delete it and re-enrol.
Which enrolment depends on which file: a binding comes back with
`cadre login <relay-url> --key <auth-key>`, `user.json` with the device flow,
`cadre login <relay-url>`.

### A plugin says Node is too old or not found

Sessions do not use Node: the daemon launches the `claude` and `codex` executables directly.
Node 22 or newer is needed only by plugins that run a background service. The daemon finds it
from, in order, the path set under **Machine settings → Node runtime**, then `node` on
`PATH` and the usual Homebrew, `/usr/local/bin`, Volta and nvm locations, then a Node the app
downloaded for you from that same page. **Fix:** install Node 22+, or use the download on that
page. `CADRE_NODE` no longer does anything.

### It says `starting` and never becomes `running`

```
starting  ws://127.0.0.1:7878  pid <n>
it has not answered yet; re-run `cadre daemon status`, or `cadre daemon logs` to see why
```

**`[unverified]`** — wording quoted from `formatDaemonStatus`; this state was not
provoked here. A detached daemon that dies during boot leaves the reason in the log rather
than on your terminal. **Fix:** `cadre daemon logs --lines 50` and read what follows the
last `=== start ===` banner. That banner, and the shutdown line after it, were confirmed
to appear in the log and to stream under `--follow`.

### It died and nothing brought it back

Expected. A daemon started with `cadre daemon start` is **not supervised** — if it dies it
stays dead. `cadre daemon enable` registers a per-user OS-login entry (no admin rights
needed), and its output tells you exactly how much that promises on your platform:

```
$ cadre daemon enable
login auto-start enabled (scheduled task CADRE\cadre-daemon)
  restarts   Task Scheduler starts it at logon and retries a failed start, but nothing
             restarts it if it dies later — weaker than launchd or systemd
```

macOS (launchd KeepAlive) and Linux (systemd `Restart=on-failure` with lingering) *do*
restart a crashed daemon. Windows does not. `cadre daemon disable` removes the entry —
verified here on Windows, including that the scheduled task is really gone afterwards.
**`[unverified]`** for the macOS and Linux mechanisms, which are quoted from the same copy
table the command prints.

---

## The relay is unreachable

### At enrolment

`cadre login <relay-url> --key <key>` fails before the relay has answered at all: the error
names a DNS, connection or TLS failure rather than an HTTP status. **Fix:** check the URL, and
that you can reach the relay at all:

```sh
curl -sS -o /dev/null -w '%{http_code}\n' "$RELAY_URL/machines"
```

- **`401`** — the relay is up and is refusing you for lack of a token. This is the healthy
  answer, and the one measured here.
- **`000`, a hang, or a TLS error** — a network problem: DNS, firewall, proxy, or the
  wrong host.
- **`404` or an HTML page** — something answered, but it is not a CADRE relay at that path.
  Usually a wrong base URL, or a reverse proxy routing elsewhere.
- **`5xx`** — the relay is up and broken; ask its operator for the logs.

Enrolment failures that *did* reach the relay quote its status code instead:

```
error: enroll failed (400): invalid auth key
```

— the key is expired, revoked, or out of uses. Ask for a fresh one.

### After enrolment: the machine never appears

This is the quiet one. **A daemon whose relay is down starts normally and looks healthy.**
`cadre daemon status` still lists the binding, because a binding is a stored intention,
not a live connection:

```
  bindings   cmsromrv60005qz6t38qu4qvz@http://127.0.0.1:8799
```

The failure is only in the log:

```
$ cadre daemon logs --lines 20
2026-08-13T15:40:14.703Z ERROR cadred relay forwarder 7d701e0c975e failed: fetch failed
```

**Fix:** bring the relay back, then `cadre daemon restart`. If the relay moved, drop the stale
binding — `cadre bindings` prints its id in the first column, and that id is the filename under
`bindings/` in the CADRE config directory (`~/.cadre`, or `$CADRE_CONFIG_DIR`) — then `cadre login`
against the new one and restart the daemon. (`cadre logout` signs an *account* out and deliberately
keeps the binding, so it is not the command for this; see
[install](./install.md#12-joining-a-relay-from-the-cli).)

### `cannot refresh its owner and share list`

`cadre daemon status` prints, for a binding whose uplink is connected but cannot re-read who
owns this machine and who it is shared with:

```
  warning    <machine-id> cannot refresh its owner and share list: relay GET /machines/:id/owner failed: 401
```

The machine stays online and keeps sealing to the people it last read, so **a share revoked
while this is showing keeps its access until it clears**. The engine already retries on every
poll (about once a minute) with a fresh credential, so a line that persists is not an expired
token. A `401` usually means the relay no longer recognises this machine's enrolment, or the
owner account has no signed-in device left; a transport error means the relay is unreachable.
The daemon log has one `warn` line when it starts failing, one every ten minutes while it
persists, and one when it recovers. **Fix:** sign the owner in again on any device, or re-enrol
the machine; `cadre daemon restart` rules out a stale uplink.

### A machine was enrolled by mistake, and now it is in the roster forever

CADRE has no supported un-enrol operation. No CLI verb, no relay route, and nothing the desktop
app can reach removes a machine row once an auth key has minted one, so it stays in the roster as
an `offline` line — for its owner and for the other members of its workspace, who reach it through
the machine layer's workspace fall-through rather than through an explicit share (so withdrawing a
share does not hide it either):

```
$ cadre ps
win-desktop     cmsxn6jue0007o41aetza1vay  online   caps=claude,codex
liu-nas         cmsxn7zmq0008tdpjib8i8f2o  online   caps=claude
revoke-probe-1  cmsy7gbxp000aca80yopyhgz2  offline
```

The relay serves nine `/machines` paths and none of them deletes one; `DELETE
/machines/{id}/shares/{userId}` withdraws a *share*, which is a different thing. Deleting the
workspace is not a way round it either — `DELETE /workspaces/{id}` **refuses** while the workspace
still has machines, and the schema would only orphan them if it did not (`Machine.workspaceId` is
`ON DELETE SET NULL`). Easy to hit: a typo in `--name`, a test enrolment, a box that has been
decommissioned.

**What you can do**, and it is worth doing:

```sh
cadre invite list                    # the keys in this workspace, by id
cadre invite revoke <keyId>          # nothing more can be enrolled with that key
```

— and on the machine itself, delete its `bindings/<bindingId>.json` under the CADRE config
directory (`~/.cadre`, or `$CADRE_CONFIG_DIR`) and restart the daemon, so it stops dialling the
relay. `cadre bindings` prints the id.

`invite list` shows keys, not which machine each one enrolled, so the first line is "revoke the key
you handed out" rather than a lookup. And revoking it does **not** un-enrol what it already
enrolled: enrolment exchanges the key for a binding with its own keypair, and the daemon
authenticates with that from then on — which is exactly why the machine keeps working, and why
deleting the binding is the part that stops it.

**What that does not do** is remove the row. The entry stays, listed `offline`, with no
capabilities — `cadre ps` suppresses those for an offline machine deliberately, because a
last-known list would read as current. It costs a line in the roster and up to one extra
session-list request per dead machine when `cadre attach` resolves a session id: the lookup tries
online machines first and stops at the first that owns it, so only a lookup that finds nothing
walks them all.

Whether a machine *should* be removable is a design question rather than a missing switch: who
may do it, and what becomes of its sessions, key grants and archives.

There is no cleanup today, only isolation: `cadre workspaces create` and re-enrolling the machines
you want gives you a workspace whose roster is what you meant, while the old one keeps its stale
rows and cannot be deleted while they exist.

### The sign-in page 404s

`cadre login <relay-url>` opens `<relay>/device`. Two ways that page is missing, both
observed:

- **The deployment has no `web` container.** The browser pages are their own service
  (`deploy/web.Dockerfile`); neither Go binary serves static files, so without it every
  other path works and `GET /` and `GET /device` return 404. Confirm with
  `docker compose ps web`. The dev overlay puts it behind the `proxy` profile, so a dev
  stack brought up without `--profile proxy` is deliberately in this state.
  **Fix (operator):** `docker compose up -d web`, or bring the dev stack up with
  `--profile proxy`.
- **`WEB_BASE_URL` is unset on `cadre-api`,** so the device URL is built as
  `http://localhost:<port>/device` and your browser opens *your own* machine.
  **Fix (operator):** set `WEB_BASE_URL` to the relay's public URL.

### `not logged in`

```
$ cadre ps
error: not logged in - run `cadre login <relay-url>` first
```

Every cross-machine command needs `~/.cadre/user.json`, which only the device flow writes.
**Fix:** run `cadre login <relay-url>` with no code and approve the code in the browser it
opens.

If you were given an invite code, it is no longer worth anything: `cadre login <relay-url>
<code>` is retired along with the `/enroll/user` route, and `cadre pair` with it. Both
verbs still answer, with the command to run instead. What a *machine* enrols with is a
workspace auth key: `cadre login <relay-url> --key <auth-key>`.

### "This account was revoked on this device"

The desktop app says this, naming the account and the relay, when the relay no longer accepts this
device's key: the device was removed from the account somewhere else, for example from another of
your devices. The relay is reachable; it is refusing this device on purpose, so the app stops
retrying rather than showing the relay as disconnected.

**Fix:** sign in to that account again on this device (the rail's **+**, then **Join a server**).
A sign-in enrols a fresh device key, so it may ask you to approve this device from another one,
or for your recovery code, before encrypted content opens again.

"This account is suspended" is the other refusal of this kind: the relay's operator suspended the
account, and only they can restore it.

---

## WebRTC is blocked, and everything is on the relay floor

This is a slowdown, not an outage. CADRE prefers **direct WebRTC → TURN WebRTC →
the relay's WebSocket**, and the floor is a supported mode: sessions keep working,
frames just take the long way.

**Diagnostic:** the transport chip in the desktop app's top bar, beside the daemon URL. It
reads **Direct** (a local daemon over loopback), **P2P** (a WebRTC data channel is open),
or **Relay** (the socket floor). There is **no CLI equivalent** — no `cadre` command
reports the data path, so this is the one question you cannot answer from a terminal.

If it says `Relay` when you expect `P2P`:

1. **Check you did not ask for it.** The chip adds `relay-only` when the privacy mode is
   on — **Relay-only (hide IP from peers)** under Machine settings → Daemon, or
   `--relay-only` on `cadre spawn`/`cadre attach`. That is a setting, not a fault.
2. **There is no WebRTC library to install.** The daemon's WebRTC stack is compiled into the
   `cadre` binary (`crates/cadre-webrtc`), and the app uses the platform web view's own
   `RTCPeerConnection`, so neither side can be missing a binding.
3. **Check the relay issues TURN credentials.** `GET /ice-servers` on the relay must
   return STUN and TURN entries; a relay with no `TURN_SECRET` configured cannot help two
   peers behind symmetric NATs, and both fall back. **`[unverified]`** — needs a relay with
   TURN configured, which was not available here.
4. **Check the network.** UDP/3478 and the coturn relay range must be open. TURN over
   TCP/TLS:443 ships commented out in `deploy/coturn/turnserver.conf` and is documented as
   configured-but-untested (DESIGN.md §11).

Nothing here is urgent unless throughput matters: the floor carries the same encrypted
frames, and the relay cannot read them either way.

---

## The agent CLI is missing

**Start with `cadre daemon status`: it now says so.** A vendor whose CLI cannot be resolved
here is listed under `missing`, with the same sentence the spawn would have failed with —
so this page is a second opinion rather than the first place you find out. The same probe
feeds `capabilities` on the wire, so a machine reached over the relay stops offering a
vendor it cannot run.

Two things worth knowing about the answer. A vendor's absence is re-checked on every
status call, so installing the CLI takes effect without restarting the daemon; and the
`codex` answer is now the **whole** answer — it is the one `codex-app-server` gets, and
that is the only codex driver there is. The `codex-sdk` adapter that could reach a binary
vendored inside an npm package was retired, so `--adapter codex-sdk` no longer routes
around a `codex` CADRE cannot resolve; it is refused with `no adapter for vendor codex
(id codex-sdk)`.

The failure itself surfaces when you spawn:

```
$ cadre spawn --vendor codex --permissions deny
✖ CADRE_CODEX_PATH points at C:/nope/codex.exe, which is not an executable file.
  Correct it, or unset CADRE_CODEX_PATH to search PATH instead.
```

With nothing configured and nothing on PATH, the message names the install page instead
(quoted from `crates/cadre-adapter/src/*/executable.rs`; only the override failure above was
reproduced here):

- `Codex CLI was not found on PATH (looked for codex.exe). Install Codex
  (https://developers.openai.com/codex/cli/), or set CADRE_CODEX_PATH to the full path of
  the executable.`
- `Claude Code was not found on PATH (looked for claude.exe), and <sdk package> has no
  bundled binary here. Install Claude Code
  (https://docs.claude.com/en/docs/claude-code/setup), or set CADRE_CLAUDE_PATH to the
  full path of the executable.`

Both vendors need a real executable: `claude` for Claude sessions, `codex` for Codex sessions.
CADRE looks at `CADRE_CLAUDE_PATH` / `CADRE_CODEX_PATH` first, which must be an absolute path,
and then at `PATH`. It does not bundle either CLI.

**Windows shims are a distinct failure, in one mode only.** If the only thing on `PATH` is a
`.cmd`/`.bat` wrapper, a **terminal (PTY)** session refuses it, because Windows spawns one through
`cmd.exe` and CVE-2024-24576 makes that unsafe. The message comes from the resolver and says so,
naming the shim, and suggests installing the native build or pointing `CADRE_CLAUDE_PATH` /
`CADRE_CODEX_PATH` at the executable the shim invokes. A chat session does not hit this: it escapes
the command line correctly and runs the shim.

**Fix:** install the vendor CLI, or point `CADRE_CLAUDE_PATH` / `CADRE_CODEX_PATH` at an
absolute path to a real executable. **Set it for the daemon's environment, not your
shell's** — the adapter runs inside the daemon, so a variable exported after the daemon
started has no effect. Restart the daemon after changing it.

A related boot-time warning, printed once, is not about a missing CLI:

```
[cadre] terminal (pty) mode is unavailable on this installation: <reason>
```

That is the terminal layer failing to start. Chat sessions still work; `cadre run` and
PTY-mode sessions do not. Terminal sessions are outside the alpha's supported scope anyway:
see [known limitations](./known-limitations.md#not-in-the-alpha).

---

## A client cannot talk to the local daemon

The daemon's loopback socket admits a connection only if it passes two checks (#746, DESIGN.md §10):

- **The `Origin` of the upgrade.** Native clients (the `cadre` CLI, the desktop app's Rust side)
  send none and are admitted; the desktop webview sends its platform's Tauri origin
  (`tauri://localhost` on macOS/Linux, `http(s)://tauri.localhost` on Windows) and is admitted. A web page is
  refused with `403`, and the daemon log says so:

  ```
  [cadre] refused a websocket upgrade from origin "https://example.com"
  ```

  A **debug** build also admits `http://localhost:<port>` / `http://127.0.0.1:<port>`, which is what
  `pnpm dev` and the Playwright suites serve the app from. A release build does not.
- **The capability token in `client.hello`.** The daemon writes a fresh one into `daemon.lock` in the
  CADRE config directory (`~/.cadre`, or `$CADRE_CONFIG_DIR`) on every start and, by default,
  answers nothing but `daemon.info` until a connection presents it. A connection without it is closed
  after two seconds with no reason given: guessing tokens teaches a caller nothing.

The clients CADRE ships all pass both: `cadre` reads the token from the lock for the daemon it is
pointed at, and the desktop app is handed it by its own shell. So a refusal usually means one of:

- **A `--url` / Settings → Connection daemon URL that is not exactly `ws://127.0.0.1:<port>`.** The
  token is only sent to `ws://127.0.0.1` on the port `daemon.lock` records — the one address the
  daemon binds. Another host or port gets no token and is refused, and so do `ws://localhost` and
  `ws://[::1]`, deliberately: the daemon does not listen on IPv6, so that port could belong to
  someone else. Spell it `127.0.0.1`.
- **Two state directories.** A client reading one `daemon.lock` while the daemon was started with
  another (`--state-dir`, `CADRE_CONFIG_DIR`) has the wrong token. `cadre daemon status` names the
  state directory it looked in.
- **The app served into an ordinary browser tab** (`pnpm dev` opened in Chrome). The tab has no shell
  to hand it the token. Use the desktop app (`pnpm dev:gui`), or run a **debug** daemon
  (`pnpm dev:daemon`) with the token off for that session, below. A release daemon — the one an
  installed app runs — refuses the tab's `http://localhost:<port>` origin whatever the token setting,
  so it additionally needs that exact origin in `CADRE_ALLOWED_ORIGINS`.
- **`pnpm dev:gui` pointed at an installed app's daemon.** In `tauri dev` the webview is loaded from
  the vite server, so its origin is `http://localhost:3000`, not a Tauri one — which a debug daemon
  admits and a release daemon refuses. Stop the installed daemon and let the dev app start its own
  (it runs `crates/target/debug/cadre`), or use a separate `CADRE_CONFIG_DIR`.
- **The relay-served web app.** It does not talk to a local daemon at all, by design: it reaches this
  machine through the relay, like any other machine in the workspace.

**Escape hatches, both explicit and both logged:**

```sh
CADRE_REQUIRE_TOKEN=0 cadre up             # no token required — see the warning below
CADRE_ALLOWED_ORIGINS=https://my.example cadre up   # admit an extra, exact origin
```

`CADRE_REQUIRE_TOKEN=0` prints and logs, on every start:

```
CADRE_REQUIRE_TOKEN=0: the loopback token is NOT required, so any local user on this machine can connect to this daemon and drive it as its owner. Unset CADRE_REQUIRE_TOKEN to turn it back on.
```

That is the trade, stated plainly: on a machine with other user accounts, turning it off lets them
drive your agents. Anything other than `0` or `false` — unset, `1`, a typo — keeps the token on.
`CADRE_ALLOWED_ORIGINS` takes exact origins, comma-separated; there is no wildcard, and `*` matches
nothing. An origin you add there can drive the daemon from a web page, subject to the token.

## Both relay lists fail in desktop development

If the machine and workspace lists both report `Failed to fetch` but CLI commands still reach
the relay, check the desktop dev URL. The relay allows `http://localhost:3000` for the Tauri dev
webview. An arbitrary Vite port is a different origin, and the webview cannot read relay responses
from it. Free port 3000 and run `pnpm dev:gui` without a dev URL or port override. This
does not change the relay's allowlist or affect packaged apps.

## A stale build makes the app behave like old code

The trap that costs the most time, because nothing reports an error — the app simply acts
like the code you replaced.

**Why it happens:** the desktop client resolves `@cadre/protocol` (and `cadred`,
`@cadre/transport`) through their package `exports`, which point at **`dist`**:

```json
"exports": { ".": { "types": "./dist/index.d.ts", "import": "./dist/index.js" } }
```

Meanwhile `pnpm dev:daemon` runs the daemon from **`src`** via `tsx` with a tsconfig that
maps those same packages to their source. So after a `git pull` or a branch switch, the
daemon can be running new code while the app is running the last build — and vice versa.
Tests are affected the same way, which is worse: a verification pass can go green against
code you did not write.

**Symptoms:** a field you just added is missing from an event; a fix works from the CLI but
not in the app; a client test passes that has no business passing; the app rejects a
message the daemon just sent.

**Diagnostics:**

```sh
cadre --version        # the CLI/engine build
cadre daemon status    # the running daemon's own versions line
```

`status` prints `versions   cadred <v>  protocol <v>` from the daemon itself, and `cadre
--version` prints the build you are running. There is no `node <v>` on either: the daemon launches
the `claude` and `codex` executables directly. `status` also adds one extra line when the running daemon's protocol
version differs from the build that asked — `warning` if the two are still compatible, `refusing`
if they are not:

```
  warning    this daemon speaks protocol <a>; this build expects <b> — restart it to match
```

**`[unverified]`** — the skew wording is quoted from `formatDaemonStatus`; producing a real
mismatch needs two builds and was not done here. The `versions` line itself is verified,
and is the thing to compare against `cadre --version`.

**Fix, and the habit worth forming:**

```sh
pnpm -r build          # after every pull, branch switch, or protocol change
cadre daemon restart   # a running daemon keeps the code it started with
```

Restarting matters as much as rebuilding: rebuilding `dist` under a live daemon changes
nothing until it re-executes.

---

## The test suite

Run it serialised:

```sh
pnpm -r --workspace-concurrency=1 test
```

**Unbounded, it can crash Node's module loader** — pnpm starts every package's suite at
once and each spawns a Vitest worker per core. The crash lands in Node's ESM/CJS
translation path, not in a test, so the run dies *after* printing a green summary
(`FATAL ERROR: v8::ToLocalChecked Empty MaybeLocal`, or an access violation reported as
exit `3221225477`). Making the flag the default is
[#26](https://github.com/AlayaGear/gear-cadre/pull/26).

Two more things that look like regressions and are not:

- **`src/vcs/git-provider.conformance.test.ts` fails with `EBADF: bad file descriptor,
  close`** and passes when re-run on its own. Observed here; a Windows filesystem flake.
- **`services/api` and `DATABASE_URL`.** With it *unset*, the database-backed Go tests
  **skip** and the suite is green — that is fine. With it set to the wrong password, those
  same tests **fail**, which looks like a regression and is not. Point it at a
  **disposable** database, never the live `cadre` one, and pass `-p 1`: parallel packages
  exhaust Windows' ephemeral ports and fail with a misleading `connectex` error. The
  dev compose stack's Postgres (`deploy/docker-compose.dev.yml`; the base file publishes no
  port) is on `127.0.0.1:15433`; the password lives in `deploy/.env`.

And **build before you trust a test** — see the stale-build section above.

---

## The server itself

For an operator with shell access to the host. Reference: `deploy/README.md`.

```sh
docker compose logs -f cadre-api cadre-relay
```

**Every request is logged, and every error names its request id.** Both services write JSON
lines, one per request, and stamp every response with an `X-Request-Id`. The desktop app
shows that id at the end of a relay error (`... Request id: 3f2a9c…`), so a user can quote
it and you can find the matching line:

```sh
docker compose logs --since 24h cadre-api cadre-relay | grep '"request_id":"3f2a9c…"'
```

For a WebSocket, the same id joins the socket's `connection opened`, `authenticated`,
`room request` and `connection closed` lines. [`docs/runbooks/incident.md`](runbooks/incident.md)
covers reading them, and [`deploy/monitoring/README.md`](../deploy/monitoring/README.md) the
metrics and dashboard.

Each service also writes one startup line carrying its whole resolved configuration
— every switch, every default it took, and every degraded mode it is in — plus warnings
for the degraded modes worth noticing (`the archive sweep is disabled…`,
`org and share decisions are not reaching the relay…`). Read the startup line first; it
answers most "is this deployment configured the way I think" questions on its own.

`GET /health` on each service is the other diagnostic, and the two differ: `cadre-api`
reports `postgres` and `orgbus`, `cadre-relay` adds `redis`, `outbox`, `visibility`,
`archivegc` and `shares`. Caddy routes `/health` to neither — reach them at
`cadre-api:8788/health` and `cadre-relay:8790/health` from the compose network.
`GET /ready` is the version to monitor: the same body, but `503` while Postgres or Redis is
down. Caddy does route that one, as `/ready/api` and `/ready/relay`.

---

## Still stuck

Open an issue with:

- `cadre --version` output,
- `cadre daemon status` output,
- the last 50 lines of `cadre daemon logs`,
- the **request id** from the error message, if the app showed one (`Request id: …`),
- and the startup line from `docker compose logs cadre-api cadre-relay` if a server
  request was involved.
