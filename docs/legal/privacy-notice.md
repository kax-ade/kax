# CADRE privacy notice (alpha)

> **Alpha, pre-release text. Not reviewed by a lawyer.** This is a plain-language description of
> what the hosted CADRE relay stores while CADRE is in alpha. A full, lawyer-reviewed Privacy Policy
> will replace it before sign-up opens to the general public. Last updated: 5 November 2026.

This notice covers the **hosted relay** that the CADRE maintainers run at `cadre.tc-imba.com`: the
server that the CADRE desktop app, the `cadre` command-line tool and the web pages at that address
sign in to. If you use a relay that somebody else runs, that person decides what it keeps, and this
notice does not apply to it. CADRE running on your own machine, with no relay, sends us nothing
except the update check described below, under "Who else handles data".

Using CADRE also means using an agent vendor (Anthropic's Claude Code, OpenAI's Codex, and so on) on
your own account. What those vendors collect is covered by their own policies, not this one; see the
[beta terms](./beta-terms.md).

## What we cannot read

The content of your sessions is **end-to-end encrypted**. Prompts, agent replies, terminal output,
files, diffs, session titles and session archives are encrypted on your devices with keys the relay
does not have. The relay forwards and stores that ciphertext without being able to decrypt it.

The relay does see the **shape** of your activity, because it has to in order to route it: it always
knows that a session exists, on which machine, and when it last changed.

## What the relay stores

In plain text, in its database:

- **Your account:** Clerk issuer and immutable user id, verified email address when available,
  display name, avatar image (if you upload one), when the account was created and when its
  verified address was recorded, whether it is an administrator, and hashes of CADRE refresh
  tokens. The hosted relay uses AlayaLab/Clerk for new sign-ins and does not receive your Clerk
  password. Historical local accounts may retain a relay password hash (never the password).
- **Your devices and machines:** the name of each device and machine you enrol (the machine's
  hostname by default) and any name you give it instead, their public keys and device certificates,
  who owns them, and when they were enrolled, last seen or revoked.
- **Workspaces and projects:** workspace and project names, and for each project checkout the
  **local folder path** on your machine. A path often contains your operating-system user name
  (for example `/Users/<you>/code/project`).
- **Sharing:** who shares which machine with whom and in which role, workspace and project
  memberships, invites (who created and who used them), workspace enrolment keys (their name, role,
  creator, use count and expiry), and mention counters between people.
- **One routing row per session:** its id, the machine, project and checkout it belongs to, its
  state and status, and when it last changed, next to the encrypted session metadata. The row is
  deleted when the session is removed.
- **Encrypted key material:** your wrapped recovery and root keys, recovery shares, and the
  per-person copies of session keys that make sharing work. All of these are encrypted, and the
  relay cannot open them.
- **Session archives,** if archiving is turned on for your workspace: the encrypted archive files,
  plus their size and which session and machine they came from.
- **Operational records:** a log of account and permission changes (for example "this share was
  revoked", with the id of the person who did it), email-confirmation and device sign-in requests,
  and a suspension record, with the operator's reason, if an account is suspended.

Temporarily, and not in the database:

- **Who is online,** who is looking at which session, and which agent tools each connected machine
  can run. This lives in memory and in Redis and disappears within about 90 seconds of
  disconnecting.
- **Your IP address.** The relay and the TURN server see the IP address you connect from. It is used
  for rate limiting (kept about one minute) and can appear in server logs; see retention below.
- **Connection credentials.** To help your devices connect peer-to-peer, the relay issues short-lived
  TURN credentials (valid one hour). Their user name contains your account or device id, and the
  TURN server logs it together with your IP address.

## What we compute from it

To understand whether the service works, we compute aggregate counts from data the relay already
holds in order to operate. We count:

- sign-ups and verified accounts;
- enrolled, shared and active machines;
- sessions active per day, and how many had more than one person present;
- the approximate share of connections that used a peer-to-peer link, a TURN relay, or the relay's
  socket.

These counts contain no session content, which is end-to-end encrypted and unreadable to us. They
are never published or shared at a level that identifies an individual.

## No telemetry, no crash reporter

The desktop app and the `cadre` command-line tool send us **no usage data and no crash reports**.
There is no Sentry or other remote crash reporter. If you want to report a crash, the app can build a
diagnostics bundle on your machine for you to read and attach to a report yourself. If that ever
changes, it will be off by default and require your explicit opt-in, and this notice will say so
first.

## Who else handles data

The relay uses these third parties ("sub-processors"):

- **Clerk, through AlayaLab account sign-in,** which handles authentication and any identity
  verification in the browser. Clerk receives the identity and browser information used to sign
  in. CADRE receives the provider user id, verified email when available and display name. Clerk
  access tokens are used for the identity lookup and are not stored by CADRE. Clerk does not
  receive CADRE session content or its encryption keys.
- **A TURN server host,** which carries peer-to-peer traffic when a direct connection is not possible.
  That traffic is still end-to-end encrypted; the host sees IP addresses and the TURN user name.
- **Tencent EdgeOne,** a content-delivery network that serves the download page and the update feed
  at `cadre-release.tc-imba.com` (mainly for users in China). Installers themselves are downloaded
  from GitHub Releases. Both see the IP address and browser or app version of each request, and the
  desktop app checks that update feed.
- **GitHub,** which hosts the source code, the releases and the issue tracker. Anything you post
  there is covered by GitHub's own privacy terms.

**Still to be stated, before sign-up opens to the public:** the name of
the hosting provider and the country the servers are in. During the alpha the relay and the TURN
server run on hardware operated by the CADRE maintainers.

## How long we keep it

- **Your account data** is kept until you delete the account.
- **Session routing rows** are deleted when the session is removed.
- **Presence** disappears within about 90 seconds; **rate-limit counters** within about a minute.
- **Sign-in credentials stop working** after a set time: refresh tokens after 30 days,
  email-confirmation links after 24 hours, device sign-in codes after 10 minutes, and TURN
  credentials after one hour. The *records* of past sign-ins (expired or revoked refresh tokens,
  and approved device sign-in requests, each with its device and date) are not cleaned up on a
  schedule: they are kept until you delete your account.
- **Server logs** are rotated by size, not by date. For each request, the relay logs a hashed form
  of the account, device or machine id that made it, which kind of request it was, the result and
  the app's or browser's user agent: a pseudonymous activity trail. Its log lines are designed not to contain IP addresses, email addresses or
  tokens. The TURN server's logs, and the web server in front of the relay, can record IP
  addresses.
- **Backups:** the database and the archive store are backed up nightly, and the standard setup
  keeps the 14 most recent backups on the server and the 30 most recent in off-site object storage.
  A backup contains everything held when it was taken, so data you delete can survive in backups
  for about a month.

## Getting a copy of your data

You can download everything the relay's database holds about your account yourself, at any time:

- in the desktop app: **Settings › Account › Download my data**;
- in a browser: **Download my data** on the `/account` page of the relay.

You get one JSON file. It contains your profile (display name, email, whether it is confirmed, your
profile picture), your devices and sign-ins, your workspaces and projects and your role in each,
the machines you enrolled with their sessions' metadata, checkouts and role settings, the shares you
gave and received, the invites and machine-enrolment keys you created and the invites you redeemed,
your unread-mention counters, your session archives' metadata, your recovery material, any
suspension of your account, and the log of account and permission changes about you, your devices
and your machines, or made by you.

Some of it is end-to-end encrypted: session metadata, recovery wraps and shares, and the keys
sealed to you. The relay cannot read those values, so the file holds them exactly as stored, and
only keys on your devices (or your recovery code or password) can open them.

It deliberately leaves out:

- secrets: your password hash, and the hashes of your sign-in, email-confirmation and
  machine-enrolment tokens, device sign-in codes and invite codes. The file lists that these exist
  and when, not their values;
- address-reclaim links. They are recorded against an email address rather than an account, so a
  record may predate your account holding that address and cannot be attributed to you;
- other people's data. Other people appear only as opaque account ids where a row records your
  relationship with them, such as who you shared a machine with. Their names, email addresses,
  keys and memberships are not included;
- encrypted archive contents in storage. The file lists your archives and their parts; open an
  archive in the app to read it;
- internal bookkeeping that holds nothing about you (revocation counters, deletion bookkeeping,
  machine leases, spent sign-up puzzles), and server logs and backups.

The file itself lists what it leaves out and why. You can download it a few times an hour.

## Deleting your account

You can delete your account yourself, at any time:

- in the desktop app: **Settings › Account › Delete account**;
- in a browser: the **Delete your account** page at `/account` on the relay.

Deleting requires a recent Clerk sign-in in the relay's browser account page and cannot be undone.
The desktop's deletion controls offer **Open account in browser**. This deletes the CADRE account
and its Clerk binding; it does not delete your external AlayaLab/Clerk account.
It deletes your account, devices and
sign-ins, the machines you enrolled and their sessions, your archives, your recovery material, your
shares and memberships, any suspension record, and any workspace that only you use. Deletion is
refused, with nothing deleted, if it would orphan or destroy other people's data: when you are the
only owner of a workspace other people use, or the last member of one that still holds another
person's machine, archive or recovery material. Remove the other members and what they left there
first.

A few records are not deleted, and we want you to know which:

- the log of account and permission changes keeps the ids involved (not your email or name);
- encrypted archive files in storage. We could never read them, and deleting your account deletes
  the relay's copies of their keys, so the relay can no longer hand those keys to anyone. The keys
  can still exist outside that: on your own devices, and in backups until they rotate out. Nothing
  removes the files automatically, so they stay until an operator deletes them;
- server logs and backups, until they rotate out as described above.

If you cannot sign in to download your data or delete your account, or want something the export
above does not cover, send the maintainers a private report through
[GitHub private vulnerability reporting](https://github.com/DASHUIBOJI/gear-cadre/security/advisories/new)
with "Privacy request" in its title. This form requires access to the private GitHub
repository. Please do not put personal data in a public issue.

## Changes

This notice will change during the alpha. The version that applies is the one at `/privacy` on the
relay; its history is the history of `docs/legal/privacy-notice.md` in the repository.
