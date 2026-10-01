# Welcome to the CADRE alpha

Thank you for testing. This note takes about five minutes to read. It covers what CADRE
is, what we would most like you to try, what not to rely on yet, and how to tell us when
something breaks.

## What CADRE is

CADRE is a control plane for AI coding agents. It runs **Claude Code** and **Codex** on your
own machines, and lets you and your teammates **watch and steer those sessions live**
from a desktop app. The same app can drive sessions across several of your machines.
Teammates you invite can see who is present, send messages, and approve the agent's tool
calls.

- The agent runs **on your machine**, under your own Claude or Codex account. CADRE does not
  provide model access. You are responsible for your own vendor accounts and their terms.
- Session **content** is **end-to-end encrypted** between your machine and the people you
  share it with. The relay we host cannot read it.
- The relay does see and store some things, **in plaintext**, in order to route:
  - your account (email, display name, avatar);
  - your machines' and devices' names;
  - your workspace and **project names**, and the **path of each folder you open** as a
    project, which often contains your OS username;
  - who shares what with whom;
  - that a session exists, on which machine, and when it changed;
  - who is online;
  - the IP address you connect from.

  Name projects accordingly. The Privacy Policy will list all of this. The counts we take
  from it are in [metrics.md](./metrics.md).
- Where the network allows, your app reaches your machine over a **peer-to-peer WebRTC**
  link. The app's transport chip then reads **P2P**. Otherwise traffic goes over the relay's
  socket, and the chip reads **Relay**. **Direct** usually means the app is talking to a
  daemon on the same machine. It is also what the chip shows before any mode has been
  reported. Sessions work in every case.

## Before you start

1. **Install the app** for your platform from the releases page, following
   [docs/install.md](../install.md). Alpha builds are **not code-signed** yet (#743 is
   deferred), so macOS Gatekeeper and Windows SmartScreen will warn you. The install guide
   shows the override steps and how to check the SHA-256 checksum. Linux needs glibc 2.35
   or newer.
2. **Have the agent CLI installed and signed in**: `claude`, `codex`, or both, working in a
   terminal on that machine. CADRE drives them and does not replace them.
3. **Create your account** on the hosted relay from the link in your invite. Sign-up asks your
   browser to solve a short proof-of-work puzzle. The hosted relay does not send email yet,
   so there is no verification email: your account works as soon as it is created.

## What to try: the golden path

This is the path the alpha is built around. Please try every step, and tell us where it was
hard, even if it worked.

1. Sign in on the desktop app. Your machine **enrols** and appears in the sidebar.
2. **Open a folder** you are happy to let an agent work in.
3. **Start a Claude session and a Codex session** in it. Give each a small real task.
4. **Invite a teammate** by link. Ask them to open the session from their own machine or
   browser.
5. They should see you in the **presence** list. Have them **send a message**, and **approve a
   tool call** when the agent asks for one.
6. **Restart the daemon** with `cadre daemon restart`. Then **reattach** to your sessions.
   Quitting the app is not enough: the daemon runs separately and keeps going when the app
   closes.

If you have time, please also try these:

- **Two people steering one session at the same time.** This is the question we most need
  answered. Messages from both of you go into one shared queue. Settings also has a
  **turn-lock** experiment, which gives one person control at a time. Try both and tell us
  which felt right.
- **A session you started yourself** in a terminal with `claude` or `codex`. CADRE shows it
  as a read-only **mirror**. You can **take it over** into a session CADRE manages. Tell us
  whether read-only was enough, or whether you wanted to type into it directly.
- **More than one machine**, or more than one teammate. Tell us how adding the second one felt.
- **Relay-only mode**, if you share with people you do not fully trust. It keeps your IP
  address from reaching them. It is a switch in the app.

## What not to rely on yet

- **A lost daemon is a lost session.** Session history lives only on the machine that ran it.
  There are no server-side archives in the alpha. If that machine's CADRE state is wiped,
  or the machine is lost, the session cannot be recovered from anywhere. Keep anything that
  matters in your repository, as you would without CADRE.
- **Approvals only reach CADRE if the agent asks.** CADRE starts Claude with the vendor's settings
  file switched off entirely, so a `"defaultMode": "bypassPermissions"` in `~/.claude/settings.json`
  does **not** silently ungate a CADRE session — the file is read only for the three credential
  variables the `settings-file` auth mode names. What can still take the gate away is a **managed
  policy** or a self-approving flag on the CLI, and CADRE reports that in the session when it
  detects it. It cannot detect everything: an `--allowedTools` entry self-approves the tools it
  names while the resolved mode still reads `default`, so read that report rather than assuming
  silence means nobody is being asked. DESIGN.md §10 has the detail.
- **Hidden or experimental in this build:** terminal (PTY) mode, switching a live session to
  another vendor, and dynamic loops are hidden. **Gemini** is experimental. Turn-lock is an
  experiment. Most studio plugins are off by default. **Third-party plugins can be installed** —
  from a file, a directory, a URL or the registry's catalog — and their declared permissions are
  shown at install but **not enforced**, so read [known limitations](../known-limitations.md#plugins)
  before adding one.
- **This is an alpha.** Expect rough edges and the occasional restart. Accounts and data on the
  hosted relay are backed up. The [known-issues page](./known-issues.md) lists what we
  already know about.

## Sending diagnostics

When something breaks, open a bug as described in [feedback.md](./feedback.md), and include
diagnostics.

- **In the app:** Settings → About → **Copy diagnostics**, or the **Copy diagnostics** button on
  an error screen. It shows you the whole bundle, and lets you edit it, before copying. Common
  token shapes and your home-directory paths are masked, but masking is not perfect — read it and
  remove anything you would rather we did not see. Then paste it into the bug template.
- **From the command line only**, or on a build older than that button, paste the output of
  these three commands:

  ```sh
  cadre --version
  cadre daemon status
  cadre daemon logs --lines 50
  ```

  Read the log lines before you paste them, and remove anything you would rather we did not
  see. Add the reading of the **transport chip** in the app's top bar (**Direct**, **P2P** or
  **Relay**) if the problem was about lag or a dropped connection.
  [docs/troubleshooting.md](../troubleshooting.md) explains what these commands tell you,
  and may fix the problem before you need to report it.

We do **not** run a remote crash reporter (decided in #769). No diagnostics or crash data
are sent from your machine unless you paste them.

## Leaving the alpha

Quit the app, then run `cadre uninstall`. It stops the background engine and removes its login
auto-start entry. `cadre uninstall --purge` also deletes `~/.cadre`, which holds your machine's
keys **and your relay sign-in**, for the app and the `cadre` CLI alike; it lists the keys it will
destroy and asks you to type `delete` first. Then remove the app as you would any other.
[docs/uninstall.md](../uninstall.md) has the per-platform steps, where the app's own webview
data lives, and what stays on the relay.

On the relay, your account, machines, devices and projects stay until the account is
deleted. Delete it yourself in the desktop app under **Settings › Account**, or in a browser
at `/account` on the relay [#747]. Deleted data can outlive the deletion in the relay's
backups for about a month, as the
[privacy notice](../legal/privacy-notice.md#how-long-we-keep-it) says [#753, #748].
