# Alpha metrics: aggregate, relay-side, and nothing else

CADRE is end-to-end encrypted, and the crash-reporting decision recorded in #769 (for
#750) rules out any remote crash reporter. So the alpha measures itself only with
**aggregate counts** derived from **data the hosted relay already holds or already sees**
in order to work. This page is the complete list. A number not on this list is not
collected. Part of the [alpha tester programme](./README.md).

## Rules

1. **Relay-side only.** Every metric below is computed on the server, from rows the relay
   already stores or traffic it already routes. **Nothing is collected from the client.**
   If a client-side metric is ever proposed, it has to meet all of these conditions:
   - it is **opt-in**, behind a first-run consent screen that names exactly what is sent;
   - it is **off by default**, and can be changed later in Settings;
   - it is added to this page and to the privacy policy **before** it ships.

   None is proposed for the alpha.
2. **Aggregate output only.** A query may read individual rows in order to count them. What
   it returns, and what we keep, is a count, a share or a distribution, never a row.
   **Never publish a count below 5** in a breakdown: write `<5`. Wave 0 is small enough
   that a finer breakdown could point at one person.
3. **No new personal data.** No metric adds a column, a log line or a table that holds a
   user id, an IP address or a timestamp per person. Every counter proposed below keeps one
   of two things. Either a running total, or a probabilistic distinct-count sketch (a
   HyperLogLog), which cannot be read back as a list of ids. A daily sketch expires 8 days
   after its day ends, which is long enough to merge seven of them into a weekly count.
4. **No content, ever.** Session content is ciphertext to the relay (`encryptedMeta` is
   opaque to it). No metric reads it, and none could.
5. **Named in the privacy policy.** These counts need no client consent, because they
   come from data the relay must hold anyway. They are still listed in the Privacy Policy
   that #753 is writing. [The text for #753](#for-the-privacy-policy-753) is at the end of
   this page.

## What the relay already knows

The schema is in `services/api/migrations/` (mostly `00003_public_baseline.sql`). It
stores, in plaintext:

- **the account** (`User`): email, display name, avatar, `createdAt`, `emailVerifiedAt`,
  the password hash, and the refresh tokens;
- **machines and devices** (`Machine`, `Device`): names, owner, `createdAt`;
- **workspaces and projects** (`Workspace.name`, `WorkspaceProject.name`), and each
  **checkout's local folder path** (`ProjectCheckout.path`). The path often contains the
  OS username;
- **the sharing graph**: `Share` (`machineId`, `userId`, `role`, `createdAt`),
  `WorkspaceMember`, and invites;
- **one routing row per session** (`Session`): `id`, `machineId`, `projectId`,
  `checkoutId`, `state`, `status` and `updatedAt`, plus the opaque `encryptedMeta`. A row
  is **deleted** when the session is removed (`RemoveSession`, in
  `services/api/internal/relay/registry_pgstore.go`).

It also holds live presence, in memory and in Redis. It sees connecting IP addresses. And
it routes signaling, TURN credentials and the socket.io frame "floor". Each TURN
credential's username embeds the principal's id (`services/api/internal/relay/ice.go`).
#169 §0 is the honest summary of all this: *the relay always knows a session exists, on
which machine, and when it changed.*

It does **not** know:

- **what is in a session;**
- **when a session was created**, because `Session` has no `createdAt`, nor whether a
  removed session ever existed;
- **when a machine was last active.** `Machine.lastSeenAt` is set when the machine is
  enrolled, and nothing in the Go relay updates it afterwards. Reading it today gives
  enrolment times, not activity;
- **how a connection finally travelled.** The client decides between direct WebRTC, TURN
  and the floor (`packages/transport/src/relay-client.ts`), and the relay only forwards
  the signaling for it.

## The metrics

### Available today: weekly SQL, counts only

An operator runs these once a week against the production database, and pastes the
numbers on #756.

| id | metric | from | notes |
|---|---|---|---|
| M1 | **Sign-ups per day**, and the share that verified their email | `User.createdAt`, `User.emailVerifiedAt IS NOT NULL` | the top of the funnel |
| M2 | **Activation funnel**: sign-ups; then accounts that own at least one machine; then accounts owning a machine that **currently** has at least one session row | `User`, `Machine.ownerUserId`, `Session.machineId` | This is the relay-side stand-in for #756's "install → first session". The last step is a **lower bound**: session rows are deleted on removal, so "ever ran a session" is not recoverable. An install that never signs up is invisible, by design. The only install signal is the public per-asset download counts on the releases page, and no client is involved in producing them |
| M3 | **Machines enrolled**, and the share of accounts with 2 or more machines | `Machine.createdAt`, `Machine.ownerUserId` | Q3 in [questions.md](./questions.md) |
| M4 | **Shared machines**: the share of machines with at least one `Share` row, and the distribution of roles | `Share.machineId`, `Share.role` | Q3, Q4 |

### Needs a scheduled job or a relay counter, fed only by what the relay already sees

None of these exists yet. They are counts, not new data: each one increments on an event
the relay already handles, or samples state it already holds. The counters belong with
the `/metrics` endpoint that #749 adds. Each one depends on something different:

- **M5** needs its daily job;
- **M6–M8** need #749;
- **M9** needs the coturn exporter.

A wave reports the ones whose prerequisite is in place, plus M1–M4.

| id | metric | counted from | notes |
|---|---|---|---|
| M5 | **Sessions active per day**: session rows whose `updatedAt` falls within the day | `Session.updatedAt`, read by a **daily** job that keeps only the count | `updatedAt` is overwritten on each change and rows are deleted on removal. A weekly query would miss days, and even the daily job misses a session created and removed between two runs. So this is a lower bound |
| M6 | **Active machines per day and per week** | machine-presence connect events | a per-day distinct-count sketch (Rule 3), shared across relay replicas through Redis |
| M7 | **Sessions with more than one person present**, sampled every 5 minutes. The metric is the day's maximum and the daily share of samples with at least one such session | the relay's live per-session presence, which already holds the viewers | a **sampled gauge**: each sample counts sessions whose live presence has two or more distinct users right now, and keeps only that number. No set of sessions or people is kept across samples. Answers "how often does multi-human happen at all" for Q1 and Q4 |
| M8 | **Floor vs P2P**: the share of user↔machine connections whose session frames kept arriving on the socket.io floor after signaling, against those whose floor traffic fell below a small threshold once signaling completed, because a data channel took over | counts of `signal` and `frame` events the relay already routes (`services/api/internal/relay/server.go`) | a **proxy**, and it must be labelled as one. It cannot tell direct WebRTC from TURN. The threshold cannot be zero: while a channel is open, oversized frames still take the floor, and so does a send that races the channel closing (`packages/transport/src/relay-client.ts`) |
| M9 | **TURN share**: TURN allocations, against the number of connections that completed signaling | coturn's Prometheus exporter | **Requires enabling** the exporter in `deploy/coturn/turnserver.conf`, which configures none today, with **per-username labels left off**. Usernames carry principal ids, so labelled series would break Rule 3. Do not derive this from coturn's logs, which carry the same usernames. **Relay-only mode** (DESIGN.md §13) forces TURN by design, so M9 overstates how often TURN was *needed*. The relay cannot tell a relay-only connection apart, so report M9 with that caveat rather than trying to exclude them |

Read together, M8 and M9 approximate the split between direct WebRTC, TURN and the floor.
The exact figure exists only in the client, and it is **not** collected.

### Deliberately not measured

- **Crash-free sessions.** #756 listed this only in case #750 added opt-in crash
  reporting, and the decision recorded in #769 is not to. What we have instead is the
  count of `alpha-feedback` issues that report a crash, tallied at the bug bash.
- **Which concurrency mode a session used** (shared-queue or turn-lock), which vendor it
  ran, how long it lasted, and what it did. That information is client-side or inside the
  encrypted content. Q1 and Q2 are answered by surveys and conversations instead
  ([questions.md](./questions.md)).
- **Anything per person over time**: no activity timelines, and no cohort tracking by
  user id.

## For the privacy policy (#753)

The Privacy Policy #753 is drafting has to list what the relay stores. **Use the full
inventory in [What the relay already knows](#what-the-relay-already-knows).** #753's
current summary omits several items: project and workspace names, each checkout's
local folder path, device names, the sharing graph, IP addresses, and the TURN
credentials that carry a principal id. The policy also has to state how long deleted
data survives in off-host backups [#748].

The metrics above collect no further data. The policy needs one more paragraph saying what
we compute from the data it already lists. Proposed text:

> **Aggregate usage counts.** To understand whether the service works, we compute
> aggregate counts from data the relay already holds in order to operate. We count:
>
> - sign-ups and verified accounts;
> - enrolled, shared and active machines;
> - sessions active per day, and how many had more than one person present;
> - the approximate share of connections that used a peer-to-peer link, a TURN relay, or
>   the relay's socket.
>
> These counts contain no session content, which is end-to-end encrypted and unreadable to
> us. They are never published or shared at a level that identifies an individual. The
> desktop app and the `cadre` command-line tool send us no usage data or crash reports. If
> that ever changes, it will be off by default and require your explicit opt-in.

Keep this page and that paragraph in step: a change to either one is a change to both.
