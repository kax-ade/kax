# What the alpha has to answer

DESIGN.md §13 lists the open questions and risks the team cannot settle alone. This page
names the ones the alpha exists to answer. For each one it says what evidence would answer
it, and how we collect that evidence without reading anyone's sessions. Part of the
[alpha tester programme](./README.md).

**The evidence comes from three places, and nothing else:**

- **Surveys.** They are short, sent at the end of each wave, and answering is optional.
- **Conversations.** Wave 0 and a handful of wave 1 testers get a 30-minute call. We only
  watch a tester's screen if they offer, and never record it without asking.
- **Relay-side aggregate counts**, as defined in [metrics.md](./metrics.md). No count
  identifies a person or reads content.

Reports filed as issues are a fourth input, for the triage owner to tally by question. Tag
the relevant question in a comment (for example `Q1`), not with a new label.

## The questions

### Q1. Shared-queue or turn-lock? (§13 "Concurrency model UX")

When two people steer one session, do their messages belong in one **shared queue** (the
alpha default) or behind a **turn-lock** (one person drives at a time; the experiment in
Settings)? §13 says this "needs user testing with real pairs".

- **Evidence that answers it:** real pairs who tried both, saying which one they kept and why.
  Also what went wrong in the one they dropped: collisions, confusion, waiting.
- **How we collect it:**
  - recruit at least two pairs in wave 0 and at least five in wave 1
    ([who to invite](#who-to-invite));
  - on the wave 0 calls, ask each pair to do one task in each mode;
  - survey questions S3 and S4;
  - a count from [metrics.md](./metrics.md): the share of sessions with more than one
    person present. This tells us how often the question even arises. It says nothing
    about which mode people prefer.
- **Answered when:** most pairs who tried both prefer one mode, for reasons we can act on.
  Or we learn that the choice depends on the task, and we can describe how.

### Q2. Is a read-only mirror plus take-over enough? (§13 "Human-started injection demand")

A session started in a terminal is shown **read-only**. Taking it over moves it into a
session CADRE manages. Is that enough? Or do people need to **type into** a session they
started themselves, live, without taking it over?

- **Evidence:** how often testers mirror a terminal session, how often they then take it over,
  and whether they wanted to type into it when they did not take it over.
- **How we collect it:**
  - survey questions S5 and S6;
  - the calls: "show us the last time you watched a terminal session in CADRE";
  - issues and Discussion posts asking for live injection, tallied by the triage owner.
- **Answered when:** we can say either "take-over covers it", or "injection is needed for
  v1, for these workflows".

### Q3. Is key management bearable across machines and people? (§13 "Key management UX")

Pairing many machines with many people must not become painful.

- **Evidence:** where adding a second machine or a second person stalled, and for how long.
  Also how many testers got that far at all.
- **How we collect it:**
  - survey question S7, which asks about the second machine and the second person;
  - from [metrics.md](./metrics.md), two counts: the share of accounts with two or more
    machines, and the share of machines shared with at least one other person. Both are
    counts from tables the relay already holds;
  - issues that mention enrolment, invites, keys or "access denied", tallied by the triage
    owner.
- **Answered when:** we have a ranked list of the pairing steps that stalled people, with a
  count for each.

### Q4. Is the edge over Orca real, and valued? (§13 "Differentiation vs. Orca")

CADRE's claimed edge is **live multi-human** collaboration plus **P2P**. Is that gap real,
and do people value it?

- **Evidence:** whether testers who know Orca, or similar tools, can name something CADRE did
  that the other could not. Whether they would keep using CADRE after the alpha. Whether
  anyone noticed or cared that sessions ran P2P.
- **How we collect it:**
  - survey questions S1, S2 and S8;
  - from [metrics.md](./metrics.md): the share of sessions with more than one person; the
    share of machine connections that ran P2P rather than the relay floor; and week-on-week
    active machines, which shows whether people come back;
  - the calls: "what would you use instead?"
- **Answered when:** we can state the edge in the testers' own words, or conclude that we
  cannot, and say so on #757.

### Observed, not asked

These are §13 risks the alpha informs without any survey question:

- **Codex app-server protocol stability.** Count alpha issues by vendor. Read them beside
  the weekly vendor-drift run [#754].
- **Relay-as-SPOF.** Collect uptime and incident history from the status page and paging
  [#749]. This is the input for the HA plan that §13 wants before SaaS.

## The surveys

One short survey at the end of each wave. The same eight questions each time, so that the
waves can be compared. Questions are optional. The answers are the tester's own words
plus a 1–5 scale. The form is anonymous unless the tester chooses to leave a name.

| # | question | for |
|---|---|---|
| S1 | How likely are you to keep using CADRE after the alpha? (1–5) Why? | Q4 |
| S2 | What did CADRE let you do that your usual setup does not? | Q4 |
| S3 | Did you steer a session together with someone else at the same time? If so: shared-queue, turn-lock, or both? | Q1 |
| S4 | If you tried both, which would you keep, and what went wrong in the other? | Q1 |
| S5 | Did you watch a session you had started yourself in a terminal? Did you take it over? | Q2 |
| S6 | When you watched without taking over, did you want to type into it? What for? | Q2 |
| S7 | Adding your second machine, or your first teammate: where did you get stuck, if anywhere? (1–5 for ease) | Q3 |
| S8 | Have you used Orca or a similar tool? What does it do better, and what does CADRE do better? | Q4 |

Add at most two questions per wave about something specific to that wave, for example a
feature that changed during it. Keep the survey under five minutes.

## Who to invite

Q1 and Q3 cannot be answered by solo developers alone. So when choosing wave 0 and
wave 1:

- **Pairs and small teams first**: at least two pairs in wave 0 and at least five in wave 1.
- **At least one daily user per platform and vendor**: macOS, Windows and Linux; Claude and
  Codex.
- **Some people with more than one machine**, and some who have used Orca or a similar tool.
