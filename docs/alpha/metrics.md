# Alpha metrics: aggregate, relay-side, and nothing else

CADRE is end-to-end encrypted, and #750 decided against any remote crash reporter. So
the alpha measures itself only with **aggregate counts** derived from **data the hosted
relay already holds or already sees** in order to work. This page is the complete list. A
number not on this list is not collected. Part of the
[alpha tester programme](./README.md).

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
   user id, an IP address or a timestamp per person. The counters proposed below count
   events and store only the running total.
4. **No content, ever.** Session content is ciphertext to the relay (`encryptedMeta` is
   opaque to it). No metric reads it, and none could.
5. **Named in the privacy policy.** These counts need no client consent, because they
   come from data the relay must hold anyway. They are still listed in the Privacy Policy
   that #753 is writing. [The text for #753](#for-the-privacy-policy-753) is at the end of
   this page.

## What the relay already knows

It stores the account (`User`: `createdAt`, `emailVerifiedAt`), each machine (`Machine`:
`ownerUserId`, `createdAt`) and device, each share (`Share`: `machineId`, `role`,
`createdAt`), and one routing row per session (`Session`: `id`, `machineId`, `state`,
`status`, `updatedAt`, plus the opaque `encryptedMeta`). All of these are in
`services/api/migrations/00003_public_baseline.sql`. It also holds live presence, in memory
and Redis, and it routes signaling, TURN credentials and the socket.io frame "floor".
#169 §0 is the honest statement of all this: *the relay always knows a session exists,
on which machine, and when it changed.*

It does **not** know:

- **what is in a session;**
- **when a session was created**, because `Session` has no `createdAt`;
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
| M2 | **Activation funnel**: sign-ups, then accounts that own at least one machine, then accounts with a machine that has at least one session row | `User`, `Machine.ownerUserId`, `Session.machineId` | the relay-side stand-in for #756's "install → first session". An install that never signs up is invisible, by design. For the top of the funnel, the releases page's public per-asset download counts are the only install signal, and no client is involved in producing them |
| M3 | **Machines enrolled**, and the share of accounts with 2 or more machines | `Machine.createdAt`, `Machine.ownerUserId` | Q3 in [questions.md](./questions.md) |
| M4 | **Shared machines**: the share of machines with at least one `Share` row, and the distribution of roles | `Share.machineId`, `Share.role` | Q3, Q4 |
| M5 | **Sessions active per day**: session rows whose `updatedAt` falls within the day | `Session.updatedAt` | `updatedAt` is overwritten on each change, so this must be counted **daily** by a scheduled job that keeps only the count. A weekly query would miss days |

### Needs a small counter in the relay, fed only by what it already sees

These are counters, not new data. Each one increments on an event the relay already
handles, and exposes only the running total. They belong with the `/metrics` endpoint
that #749 adds, and until then they do not exist. **None of this is built yet.** If #749
does not land in time for a wave, that wave reports M1–M5 only.

| id | metric | counted from | notes |
|---|---|---|---|
| M6 | **Active machines per day and per week** | the relay's machine-presence connect events | kept as a per-day distinct-count sketch, not a list of ids. `Machine.lastSeenAt` exists but the Go relay does not write it today, so it cannot be used as-is |
| M7 | **Sessions with more than one person present** in a day, as a share of M5 | the relay's live per-session presence | answers "how often does multi-human happen at all" for Q1 and Q4 |
| M8 | **Floor vs P2P**: the share of user↔machine connections that carried session frames over the socket.io floor after signaling, against those whose floor traffic stopped once signaling completed (i.e. a data channel took over) | counts of `signal` and `frame` events the relay already routes (`services/api/internal/relay/server.go`) | a **proxy**, and it must be labelled as one. It cannot tell direct WebRTC from TURN. Some frames still take the floor while a channel is open: oversized frames, and a send that races the channel closing (`packages/transport/src/relay-client.ts`). So "stopped" has to mean "fell below a small threshold", not "reached zero" |
| M9 | **TURN share**: TURN allocations, against the number of connections that completed signaling | coturn's own allocation counters, and the TURN credentials the relay mints (`services/api/internal/relay/ice.go`) | read beside M8, this approximates direct vs TURN vs floor. The exact figure exists only in the client, and is **not** collected |

### Deliberately not measured

- **Crash-free sessions.** #756 listed it only in case #750 added opt-in crash
  reporting, and #750 decided against a remote crash reporter. What we have instead is the
  count of `alpha-feedback` issues that report a crash, tallied at the bug bash.
- **Which concurrency mode a session used** (shared-queue or turn-lock), which vendor it ran,
  how long it lasted, and what it did. That information is client-side or inside the
  encrypted content. Q1 and Q2 are answered by surveys and conversations instead
  ([questions.md](./questions.md)).
- **Anything per person over time**: no activity timelines, no cohort tracking by user id.

## For the privacy policy (#753)

The Privacy Policy #753 is drafting already has to say what the relay stores: the account
email, display name, avatar, machine names, the routing columns for each session, and
presence. The metrics above add nothing to that list. What the policy needs is one more
paragraph saying what we compute from it. Proposed text:

> **Aggregate usage counts.** To understand whether the service works, we compute
> aggregate counts from data the relay already holds in order to operate: the number of
> sign-ups and verified accounts; enrolled, shared and active machines; sessions active per
> day, and how many had more than one person present; and the share of connections that
> used a direct peer-to-peer link, a TURN relay, or the relay's socket. These counts contain
> no session content, which is end-to-end encrypted and unreadable to us. They are never
> published or shared at a level that identifies an individual. The desktop app and the
> `cadre` command-line tool send us no usage data or crash reports. If that ever changes,
> it will be off by default and require your explicit opt-in.

Keep this page and that paragraph in step: a change to either one is a change to both.
