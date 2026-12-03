# Known issues in the alpha

What we already know about, so you do not spend time reporting it. If something here hurts
you more than we expected, **do** say so: comment on the linked issue, or add a line to
your survey. How much a problem hurts is also a finding. Part of the
[alpha tester programme](./README.md).

**Kept current by the triage owner at each weekly bug bash.** Remove an entry in the same
change that ships its fix, and name the build that fixed it.

The long-lived list for every release is [docs/known-limitations.md](../known-limitations.md)
(#741). This page is the alpha's working copy: the same limitations, plus the rough edges of the
current build. Trim entries here that the general page already carries.

## By design for the alpha

The owner decided these on #752. They are not bugs. Implementing them is a wave 0 gate
([README.md](./README.md#into-wave-0)), so an alpha build matches this table. If yours does
not, for example Delete is still shown greyed out, you are on a pre-alpha build: update it.

| what | what it means for you | tracked in |
|---|---|---|
| **A lost daemon is a lost session.** The alpha runs `distributed` only: no server-side archives. | Session history exists only on the machine that ran it. | #169, #752 |
| **Hidden:** terminal (PTY) mode, vendor-switch rebind of a live session, dynamic loops, session **Delete** | You will not find them in this build. | #752 |
| **Experimental:** Gemini, and turn-lock (Settings). Shared-queue is the default. | They may change or go away. We want your opinion of turn-lock. | #752 |
| **Studio plugins off by default**; third-party plugins can be installed, and their permissions are declared but not enforced | The bundled studio plugins do not run unless you turn them on. A package can be added from a file, a directory, a URL or the registry, with no experiment switch. What a plugin declares is a disclosure, not a fence: see [known limitations](../known-limitations.md#plugins). | #752 (the park, reversed 2026-09-27), #651, #667, #120 |
| **No `cadre users` / `cadre share`** | Sharing and user management are done in the desktop app. | #752 |
| **Builds are not code-signed** | Gatekeeper and SmartScreen warn on install. Follow the override steps in `docs/install.md`, and check the SHA-256 checksum. | #743 (deferred) |

## Limits you should know about

| what | detail | tracked in |
|---|---|---|
| **Some metadata is plaintext on the relay** | Session content is end-to-end encrypted. Project names, the folder path of each opened project, and machine names are not, and neither are the other items listed in [onboarding.md](./onboarding.md#what-cadre-is). | #169 §0, #753 |
| **Approvals depend on the agent asking** | CADRE does not load your `~/.claude/settings.json`, so it cannot switch approvals off; an administrator's managed policy can, and CADRE then shows an error in the session. Codex asks only when a command exceeds its sandbox, which your Codex configuration sets, and nothing reports how permissive that is. | DESIGN.md §10, [known limitations](../known-limitations.md#approvals-depend-on-the-agent-asking) |
| **The agent runs as you** | The agent has your OS user's access to your machine, not only the folder you opened. | #617, #611; the local threat model due in DESIGN.md §10 (EPIC #757 §3E) |
| **The Claude Desktop mirror may show a live session as ended** | Mirrors of sessions started in Claude Desktop can go quiet or read as ended while the session is still running. | #571 |
| **A machine cannot be un-enrolled** | A machine enrolled by mistake stays in the roster as `offline`. | `docs/troubleshooting.md` |
| **On Windows, nothing restarts a crashed daemon** | Task Scheduler starts it at login, but not after a crash. On macOS launchd restarts it, and on Linux systemd does. | `docs/troubleshooting.md` |
| **Restricted networks may use the relay** | The hosted relay advertises TURN on `cadre.tc-imba.com:3478` and currently has no advertised TURN-over-TLS endpoint on TCP 443. Self-hosted relays can enable that endpoint. If the client falls back to the relay socket, the transport chip reads **Relay**. | #748, [TURN over TLS setup](../../deploy/README.md#turn-over-tls-on-443) |
| **The data path cannot be read from the CLI** | Only the desktop app's transport chip shows Direct, P2P or Relay. | `docs/troubleshooting.md` |
| **Uninstalling does not delete your account** | `cadre uninstall` removes the app, the daemon and (with `--purge`) your keys, but the relay's records of your machine and devices stay until you delete your account yourself: desktop **Settings › Account**, or `/account` on the relay. See [onboarding.md](./onboarding.md#leaving-the-alpha). | #747 |

## Found during the alpha

_None yet. The triage owner adds one row per confirmed, still-open `alpha-feedback` issue
that other testers are likely to hit._

| what | workaround | issue | since build | fixed in |
|---|---|---|---|---|
