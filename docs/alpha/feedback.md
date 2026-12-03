# Alpha feedback: where testers talk to us

One channel for bugs and one for conversation. There is a named owner and a stated
response time. Part of the [alpha tester programme](./README.md).

## The channels

| what | where | when |
|---|---|---|
| **A bug**: something is broken, wrong, or lost | a **GitHub issue** using the **Bug** template (`.github/ISSUE_TEMPLATE/bug.yml`) | from wave 0 |
| **A question, an idea, "is this expected?", survey follow-ups** | **GitHub Discussions**, in a category named `Alpha` | once the repository is public (wave 1) |
| **A security problem** | While the repository is private, use the private contact named in your invitation. Once the repository is public and the GitHub form is enabled, follow the [security policy](../../SECURITY.md). **Never a public issue.** | from wave 0 |

Why GitHub rather than a Discord or Slack: the reports land next to the code and the
EPIC, they are searchable by the next tester, and nobody has to keep a second tool's
history in sync with the issue tracker. A chat room can be added later if testers ask for
one. It would not replace the issue.

### Before the repository is public (wave 0)

A private repository accepts issues only from people who have access. **Read access is
the whole repository and its entire history**, and that history is not yet cleared for
outsiders: #738's scrub and full-history secret scan gate the repository's publication
(EPIC #757 §6). So, in order of preference:

1. **The triage owner files on the tester's behalf.** Testers send the report, filled in
   against the Bug template's headings, by email or direct message. The triage owner opens
   the issue and quotes the tester's words, and links the tester to it once the repository
   is public. This is the default for wave 0.
2. **Add wave 0 testers as read collaborators.** Do this only after #738 is closed. It
   makes no sense earlier, because it is the same exposure as going public, just to fewer
   people.

Either way, it is an owner decision. Wave 0 has no Discussions, so questions go straight to
the triage owner too.

**The bug template** asks for the **diagnostics bundle** ("Copy diagnostics" in Settings →
About, or on an error screen), with the three-command output from
[onboarding.md](./onboarding.md#sending-diagnostics) as the fallback for command-line-only
reporters, for the full text of a `cadre` crash report when there is one, and for the transport
chip's reading on connection problems. It has no
component dropdown (an outside reporter cannot know our component names; the triage owner labels
the component) and no `git rev-parse` field (the bundle carries the build commit) [#750].

## What a good alpha report holds

1. What happened, and what you expected instead.
2. The steps, starting from something we can reproduce ("I opened a folder and spawned a
   Claude session…").
3. The diagnostics bundle, or the three-command fallback.
4. Whether anyone else was in the session. If the problem was about lag or a lost
   connection, add the reading of the transport chip. It says **P2P** when a WebRTC channel
   is open, and **Relay** when traffic goes over the relay's socket. It says **Direct** when
   the app is talking to a local daemon, and also before any mode has been reported.

Never paste session content you would not show us. The product is end-to-end encrypted,
so the only way we ever see a transcript is if you paste it. We do not need it to fix
most bugs.

## Triage owner

A single named person owns the alpha queue during each wave. It is a **role**: it can
rotate between waves, and it needs a named backup for absences.

- **Triage owner:** _to be named by the repository owner_
- **Backup:** _to be named by the repository owner_

The triage owner:

- reads every new `alpha-feedback` issue and Discussion thread inside the response times
  below;
- labels each issue `alpha-feedback`, plus a `priority:` label and a `comp:` label
  (testers cannot be expected to know our component names);
- de-duplicates against [known-issues.md](./known-issues.md), and links the tester to the
  known issue instead of closing them out silently;
- links anything that blocks the release from EPIC #757;
- runs the weekly bug bash and keeps [known-issues.md](./known-issues.md) current. Testers
  read it at `/known-issues` on the hosted relay, linked from the desktop app's About box,
  and that page is built into the relay's web image: an edit reaches them when the web image
  is next redeployed, not when it merges;
- posts the weekly numbers from [metrics.md](./metrics.md) on #756.

## Response times

Counted in **working days**, from when the report is filed to a first human reply. A
reply means a person has read it, labelled it, and told the tester what happens next. It
does not have to be a fix.

| priority | what it means for an alpha report | first reply | then |
|---|---|---|---|
| `priority:P0` | security; data loss; one user sees another's data; nobody on a platform can install, sign in or start a session | **same working day** | a fix or a mitigation (a known-issue entry, a relay-side switch) inside 2 working days; a patch release if the build is at fault |
| `priority:P1` | a golden-path step fails for this tester, with no workaround | **2 working days** | an owner and a target build inside a week |
| `priority:P2` | everything else: rough edges, wrong copy, a workaround exists | **2 working days** | considered at the weekly bug bash |

A security report that arrives as a public issue is handled as P0. The triage owner hides
or edits the detail, then moves the conversation to the private route.

The [wave 1 exit gate](./README.md#out-of-wave-1-into-wave-2) holds the team to meeting
these times for at least 90% of reports. So the numbers are a commitment. Make them
longer rather than miss them silently.
