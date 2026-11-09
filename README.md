# CADRE

**CADRE · Agents · Daemons · Remote Engineers** — a desktop app for running Claude Code and Codex
sessions across several machines, with several people watching and steering them live.

The workspace rail’s notification bell keeps unanswered requests and recent activity across restarts;
[the user guide](./docs/user-guide.md#being-told-when-a-session-needs-you) explains read state and app badges.

Think "Claude Desktop for distributed teams". Each machine runs a small background engine that
starts and supervises agent sessions in your folders. From one window you can see every session
on every machine you have access to, type into them, and answer their permission prompts. A
teammate you invite can do the same, with a role that decides whether they may type or only
watch. Session content travels encrypted, peer to peer where the network allows. The relay server
in the middle handles sign-in, discovery and connection set-up. By default it cannot read what
your agents say; a relay whose operator turns on relay-held keys can, for trusted workspaces
([deploy/README.md](./deploy/README.md#relay-held-keys-cadre_relay_grant_key)).

Switching provider in the chat composer opens a saved fork draft with the conversation's history.
The destination session starts when you send its first message. See [the user guide](./docs/user-guide.md).

Attach, paste or drop a video reference up to 32 MiB to preview it before sending. The agent
receives the saved file path and source details; video analysis requires its own tools
([video references](./docs/user-guide.md#video-references)).

The composer's lightbulb can [review a plan for one message](./docs/user-guide.md#reviewing-a-plan-before-starting).
Approve starts the work; Make changes generates a revision for fresh approval. This uses Claude
configured in the target machine's Prompt enhancement settings, including when the working chat uses Codex.

The session composer's gauge button offers supported agents **Compact now** and shows measured
provider plan limits. See [context and provider limits](docs/user-guide.md#reply-language-and-long-conversations)
for supported routes and stale or unavailable readings.

The engine asks its machine to stay awake during active agent turns, even after you close the
app. It releases the request while idle or waiting for your answer; see
[sleep prevention](./docs/user-guide.md#keeping-the-working-machine-awake) for limits and opt-out.

**Game Library** organizes games with covers, pins and search, creates original Godot/Web 2D/3D starters, and [reviews existing folders](./docs/user-guide.md#game-library-starters-and-existing-folders) before adoption. Rename and unlist retain game files and history.

The standalone CLI engine can keep [separate Claude and Codex login accounts](./docs/user-guide.md#separate-provider-login-accounts) when its process sandbox is not enabled.
The machine owner can select future-chat accounts and view measured quota in Machine settings > Providers. Existing chats keep their original account; switches are explicit.

**Game Build** prepares a reviewed chat draft from editable flows, genre focuses, enabled skills and preserved lessons. [Its library](./docs/user-guide.md#game-build-flows-skills-and-recipes) freezes each prepared prompt and retrieves craft recipes only for reported failures.

**Game Design** edits project-backed notes, names, art direction, values, leaderboard plans and reference images. Its **Game Assets** catalogue groups things/needs requirements, file descriptions, explicit Final declarations and static usage evidence; reviewed make requests stay unsent. [Open a game design](./docs/user-guide.md#game-design-in-project-files) to save files that people and agents share.

**Game Ideas** keeps a projectless conversation, brief and reference board together, then checks the design and prepares a new Godot or Web game chat. [Make it a game](./docs/user-guide.md#game-ideas-before-creating-a-project) creates the folder; **Send** starts the agent.

Rewind on an earlier user message stops and suspends a managed chat, then opens an editable,
unsent continuation with the original prompt, recoverable media and later inputs. Project files
stay as they are by default; macOS/Linux checkpoints can restore selected paths. See [rewinding a conversation](./docs/user-guide.md#rewinding-a-conversation).

Agents can also see and operate the machine they run on — screenshots, clicks, typing — through the
open-source [cua-driver](https://github.com/trycua/cua), downloaded from Machine settings ›
Computer use ([user guide](./docs/user-guide.md#letting-the-agent-use-your-screen)).

Completed local SDK replies can [run a single shell command](docs/user-guide.md#reading-what-the-agent-did)
with Run, Stop, folded output and a terminal view on macOS, Linux and explicitly unsandboxed
Windows hosts. Windows chooses installed Git Bash or system PowerShell; sandboxed Windows PTYs
remain unavailable.

> **This is an alpha.** It works, it is rough, and some things are missing. Read
> [known limitations](./docs/known-limitations.md) before you rely on it. In particular, **a
> session lives on the machine that runs it, and nowhere else**: if that machine's CADRE data is
> lost, so is the session's history.

## Download

**[Download the latest release](https://github.com/AlayaGear/gear-cadre-releases/releases/latest)**

| Platform | File | Needs |
| --- | --- | --- |
| Windows 10 (1809) or later, x64 | `Gear.Cadre_<version>_x64-setup.exe` | nothing else |
| macOS 13 Ventura or later, Apple silicon | `Gear.Cadre_<version>_aarch64.dmg` | Intel Macs are not built yet |
| Linux x86_64 (Ubuntu 22.04+, Debian 12+, current Fedora) | `Gear.Cadre_<version>_amd64.AppImage` | glibc 2.35+, WebKitGTK 2.38+ |

The builds are **not code-signed yet**, so Windows SmartScreen and macOS Gatekeeper will warn
you the first time. **[docs/install.md](./docs/install.md)** shows how to get past the warning on
each platform and how to check the SHA-256 checksum of what you downloaded. The app updates
itself after that.

## Quick start (about five minutes)

**Before you start:** install at least one agent CLI and sign in to it, the way you normally
would. CADRE drives the agent as you, and never signs in for you.

- Claude Code: <https://docs.claude.com/en/docs/claude-code/setup>, then `claude` on your PATH
- Codex CLI: <https://developers.openai.com/codex/cli/>, then `codex` on your PATH

Then:

1. **Install and open CADRE** ([install guide](./docs/install.md)).
2. **Set up this machine.** The full-app tutorial handles one task per page: **Appearance → Engine → Runtime →
   Agent → Import sessions**. It recognizes existing configuration. Check engine and runtime
   versions, choose your language and theme, connect your agent, and choose whether detected local session folders become projects
   automatically (**Auto register**, on for a new install) or only the ones you import. **Set up later** keeps applied changes;
   reopen the tutorial with the setup button in **Settings → This machine → General**.
   Set your local display name under **Settings → Account → Local workspace**.
   The interface supports English, Simplified Chinese and Japanese (日本語), with a System option
   that follows the device language. Agent reply language is a separate preference.
3. **Start a chat.** Press **New chat**. Pick the **Folder** and **Provider** (Claude or Codex),
   type what you want, and send. With the default **Ask for approval** approval mode, every tool call
   waits for you to allow it. No account and no CADRE server are involved yet. The only
   network traffic is the agent's own, to Anthropic or OpenAI, exactly as when you run it in a
   terminal.
4. **Sign in to a relay.** The desktop app is local-only out of the box: switch on
   **Settings → Experiments → Remote workspaces** first, which brings the server button and **+**
   to the workspace rail. Then open **Join a server** and choose **Sign in with the official relay**
   (or **Use a custom relay** for one you host). The official relay uses **Continue with AlayaLab
   account** to sign in through Clerk in your browser. Save the recovery code shown on your first
   device; a new device needs that code, an exported recovery key, or another device's approval.
   Self-hosted relays can keep local passwords or optionally enable Clerk.
   Then press **Add this machine** so your sessions are reachable
   through the relay.
5. **Invite a teammate.** Open the machine switcher at the top of the sidebar and choose
   **Invite people…** (or **Workspace settings…**, then **Invite**), choose a role and
   press **Create invite**. Send them the invite link. They install CADRE, paste the link into
   **Join a server** to reach your relay, and create an account there. Then they press **+** on the
   workspace rail, open the **Join** tab, paste the same link, and press **Join workspace**. Finally,
   in this machine's settings, go to **Permissions** and turn on **Share this machine**. The role grid there decides who may watch, and who may type
   and approve.

The [user guide](./docs/user-guide.md) explains each of these steps in more depth: sessions,
mirrored terminal sessions and take-over, sharing and roles, relay-only mode, and exactly what
the encryption does and does not cover.

Machine settings also let you choose the Node.js executable and restart Codex's managed
app-server daemon under **Machine settings → Agents → Codex** (the sidebar's **Machine settings**
row, for the machine picked in the switcher).

Windows sandbox controls are in **Settings → Daemon → Setup this machine → Daemon**:
**Enable sandbox** provisions it through UAC; **Uninstall sandbox** confirms removal of the
shared runtime setup, which also affects Gear Zero. Agents require setup again after removal.
Sandboxed Windows agents use SDK or ACP mode; the runtime does not support PTY terminal handles.

## Documentation

| | |
| --- | --- |
| [Install](./docs/install.md) | Per-platform install, unsigned-build warnings, checksums, updates; building from source; running your own relay |
| [User guide](./docs/user-guide.md) | How to use CADRE, and what the relay can and cannot see |
| [Known limitations](./docs/known-limitations.md) | What the alpha does not do, and what behaves surprisingly |
| [Troubleshooting](./docs/troubleshooting.md) | Symptoms and fixes |
| [State directory](./docs/state-directory.md) | What CADRE keeps on disk in `~/.cadre`, and how to protect it |
| [Uninstall](./docs/uninstall.md) | Removing the app, the background engine, its login entry and `~/.cadre` |
| [Self-hosting a relay](./deploy/README.md) | The Docker Compose stack for running your own relay |
| [DESIGN.md](./DESIGN.md) | The architecture, prior art and security model |
| [CONTRIBUTING.md](./CONTRIBUTING.md) | Building, testing and sending a change |

Found a bug? [Open an issue](https://github.com/AlayaGear/gear-cadre/issues). Include the version
from **Settings → About**. You can also prepare a redacted feedback report there,
choose its screenshot and diagnostics, and save it locally before sharing. Everyone taking part is expected to follow the
[Code of Conduct](./CODE_OF_CONDUCT.md).

## Security

Please **do not** open a public issue for a vulnerability. [SECURITY.md](./SECURITY.md) explains
how to report one privately, what to expect after you do (acknowledgement within 3 business days,
a fixed release within 90 days) and which versions receive fixes: the latest release and `main`.

Security-sensitive paths (crypto, authentication, tokens, recovery, the local daemon socket) have
code owners in [`.github/CODEOWNERS`](./.github/CODEOWNERS). Dependencies are kept current by
[Dependabot](./.github/dependabot.yml) and audited on every change by
[`cargo deny`, `govulncheck` and `pnpm audit`](./.github/workflows/audit.yml), with
[CodeQL](./.github/workflows/codeql.yml) code scanning once the repository is public.

## Privacy and terms (hosted relay)

The hosted relay at `cadre.tc-imba.com` is covered by an alpha
[privacy notice](./docs/legal/privacy-notice.md) and [beta terms](./docs/legal/beta-terms.md),
also served at [cadre.tc-imba.com/privacy](https://cadre.tc-imba.com/privacy) and
[cadre.tc-imba.com/terms](https://cadre.tc-imba.com/terms). Both are pre-release texts that have
not been reviewed by a lawyer. In short: session content is end-to-end encrypted and unreadable to
the relay (the hosted relay does not run relay-held keys), the app sends no telemetry or crash reports, you can download your data and delete your account yourself, and
you remain responsible for your own Claude Code / Codex accounts and their terms. A relay you run
yourself is not covered by either.

## How it fits together

```
  You and your teammates (desktop app, or the `cadre` CLI)
        │  sign-in · presence · discovery · connection set-up
   ┌────▼──────────────────────┐
   │ relay  (cadre-api +       │  holds no key to session content unless
   │         cadre-relay)      │  its operator turns on relay-held keys
   └────┬──────────────────────┘
        │  session data: end-to-end encrypted, peer-to-peer (WebRTC)
        │  where possible, forwarded by the relay as ciphertext where not
   ┌────▼──────────────────────────┐
   │ engine on each machine (cadred) │
   │   └ drives Claude Code / Codex  │
   └─────────────────────────────────┘
```

- **The engine** (`cadred`) runs on each machine you want to run agents on. It starts and
  supervises sessions, streams them to whoever is allowed to watch, and routes permission prompts
  to people. It keeps running after you close the window, so your agents carry on.
- **The relay** is two small Go services. They handle accounts, workspaces, the list of machines
  and sessions, presence, and brokering peer-to-peer connections. You can use the official one or
  [host your own](./deploy/README.md).
- **The desktop app** is a Tauri 2 + React client. It bundles the `cadre` binary, which is both the
  engine and a command-line client.

The full design, including the prior art it borrows from and the phased build history, is in
[DESIGN.md](./DESIGN.md). The repository layout and toolchains are in
[CONTRIBUTING.md](./CONTRIBUTING.md#repository-layout).

## License

[MIT](./LICENSE) © Liu Yihao. Third-party components and their licences are listed in
[THIRD_PARTY_NOTICES](./THIRD_PARTY_NOTICES).

## Trademark notice

Claude and Claude Code are trademarks of Anthropic, PBC. Codex is a trademark of OpenAI. CADRE is
an independent project and is not affiliated with, endorsed by, or sponsored by Anthropic or
OpenAI.

The optional **Game Preview** plugin plays an existing public HTML export inside
the local Mac desktop, with explicit revision reload, game state observations
and game-only snapshots. Spot comments, retained Before/After evidence and reviewed
unsent chat drafts also work from the local image and model viewers. Opt-in
cooperative games also expose temporary Live
controls for simulation pause, speed, seeded starts and typed tuning. See
[Game Preview](docs/user-guide.md#game-preview).
