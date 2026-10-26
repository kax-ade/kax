# Mirrored Claude sessions: how often an open one reads as not running or ended

Issue #571, Part 1. The question was whether a Claude Code session started in **Claude Desktop**
stays visibly live when CADRE mirrors it, or reads as `dead` and then `ended` while it is still
open. Until now the answer was inference from reading the code. This page records:

- a harness that measures it against ground truth the daemon does not use;
- what it measured on one machine;
- what that does **not** cover, starting with Claude Desktop itself;
- what to run on a machine that has Claude Desktop.

**Claude Desktop was not measured.** It is not installed on the machine these numbers came from
(macOS, no `~/Library/Application Support/Claude`, and no transcript stamped
`"entrypoint":"claude-desktop"`). What was measured is the path the app takes: Claude Desktop drives
its bundled CLI in the Agent SDK's streaming mode, and the harness drove the same CLI the same way
(`claude -p --input-format stream-json --output-format stream-json`), as long-lived processes that
sit idle between prompts the way an open app tab does.

## Headline

Four driven SDK-mode sessions over 20 minutes gave 469 samples in which the conversation's process
was known to be alive. In 468 of them the daemon listed the session; the other one is below. Sampling was every 10 s against a real `cadre up`. Raw data is in
[`mirror-liveness-2026-09-25.json`](./mirror-liveness-2026-09-25.json).

| | measured |
|---|---|
| Registers in the liveness registry | **Yes, every time.** Each SDK-mode process wrote `~/.claude/sessions/<pid>.json` with `"entrypoint":"sdk-cli"` and a `sessionId` equal to its transcript's id, already present at the first sample. So did `--resume` of an earlier session, keeping the same id and appending to the same transcript |
| Reads **`dead`** while open | **0.2%** (1 of 468). The one sample came 9 s after the process started, before the daemon's first liveness rescan (`DEFAULT_RESCAN`, 15 s) had seen its registry entry |
| Shows **ended** (grey dot) while open | **20.5%** (96 of 468), 19–22% per session. Every one of them was a stretch where the conversation had not been written for more than 5 minutes; the first was at 316 s of quiet |
| Daemon vs the stated model | agreed on **97.2%** (455 of 468). All 13 disagreements sat at a transition: 12 at the five-minute flip, at 301–312 s of quiet, where the daemon flipped a sample or two after the model, and 1 at start-up (the `dead` sample above). The model is an approximation of the daemon's timing, not a replica: the model counts quiet from the file's mtime, but the daemon counts from when it *noticed* the growth (`last_activity_ms`), and it checks on its rescan tick. So the daemon's lag is detection delay plus one tick, not a hard 15 s bound. In the 469th sample the daemon had not yet listed the session at all: its transcript was 0 s old. That sample is excluded from both percentages, since nothing was shown for it |

> **Superseded (#998 §4, 2026-10-26).** The behaviour measured below has changed: a mirror a live
> process holds now stays `running` however quiet it is, and growth decides only once nothing holds
> it (`MirrorDiscovery::check_idle`). The numbers are kept as the measurement that prompted the
> decision.

**The "ended" finding is not specific to Claude Desktop, and not a registration problem.** A
mirror's `status` is growth: `ended` once its transcript has not grown for five minutes
(`DEFAULT_IDLE`, `crates/cadre-daemon-support/src/mirror/mod.rs`), whatever the liveness registry
says. The sidebar dot is drawn from `status` alone (`packages/client/src/components/ChatList.tsx`),
so any conversation started outside CADRE that is left open and quiet for five minutes shows grey:

- a terminal Claude Code session;
- a Codex CLI or Codex Desktop session;
- a Claude Desktop session, registered or not.

It turns green again on its next write. The 20.5% is therefore a property of the usage pattern, not
of the client: it is the share of open time spent more than five minutes (plus up to one rescan)
into a quiet stretch. For a session that is open for time `T` with quiet gaps `g₁…gₙ`:

```
shown ended ≈ Σ max(0, gᵢ − 300 s) / T
```

The run's schedule had quiet gaps of 390 s and 480 s in 1,200 s, which predicts
(90 + 180 − ~16 s of detection and rescan lag) / 1,200 ≈ 21%, against 20.5% measured. The lag term
is what this run showed, not a derived bound.

## What the two fields mean, and why both are measured

A mirrored conversation carries two fields a person reads, and they come from different places:

- **`state`** (`occupied` or `dead`) is **liveness**. It is `occupied` only while
  `~/.claude/sessions/<pid>.json` names the transcript's id and that pid is alive and started after
  boot (`crates/cadre-daemon-support/src/liveness/claude.rs`). A client that never registers reads
  `dead` for its whole life. The session pane uses this: an `occupied` session shows who holds it
  and offers no Stop, and a `dead` one looks writable.
- **`status`** (`running` or `ended`) is **growth**, as above. Nothing in the daemon consults the
  liveness occupant before flipping it: `check_idle`, `mark_status` and `refresh_liveness` are
  independent.

The #571 hypothesis — the app's CLI does not register, so the mirror reads `dead` and then `ended`
— is about `state`. The proxy says the SDK-mode CLI **does** register. The larger, measurable
effect is on `status`, and it applies to every mirrored vendor.

## How to run it

```sh
# Passive: sample whatever is open on this machine, against the daemon you already run.
node scripts/mirror-liveness.mjs sample --duration 1800 --interval 10 --state-dir ~/.cadre --out s.jsonl

# Controlled: start N SDK-mode CLIs (the mode Claude Desktop drives its CLI in), prompt each on a
# schedule (seconds), keep them open and idle in between, and sample throughout.
node scripts/mirror-liveness.mjs drive --sessions 4 --schedule 0,45,90,480,540,1020 --stagger 15 \
  --duration 1200 --interval 10 --state-dir ~/.cadre --out d.jsonl

# Re-summarize any set of runs.
node scripts/mirror-liveness.mjs summarize s.jsonl d.jsonl
```

`--state-dir` is the daemon's state directory. The harness reads the token and port from its
`daemon.lock` and asks `session.list` over the loopback socket. Without `--state-dir` it still
reports what the two rules predict, but it cannot show the daemon agreeing. To leave a daemon you
use alone, run a second one on a scratch directory and port:
`cadre up --port 7979 --state-dir /tmp/mirror-liveness`. It only reads `~/.claude`.

`drive` spends real model calls: one short prompt per schedule entry per session, on `--model`
(default `haiku`).

### What one sample records

For every Claude transcript touched within `--horizon` (2 h), each sample records two kinds of
information.

**Ground truth the daemon does not use:**

- ***open*** — a process is known to hold the conversation. For `drive` this is known by
  construction, because the harness started the process and watches it. In `sample` it can only be
  a live registry entry, so a passive run cannot see an unregistered client that is sitting idle.
- ***active*** — the transcript grew within 60 s. This is independent of every registry, so it is
  the signal that *can* catch an unregistered client, though only while that client is busy.

A conversation the sampler saw registered earlier and no longer does is treated as exited, not as
in use, **as long as its transcript has not grown since**. Otherwise a process that just finished
leaves a fresh transcript that would count as "in use but reads dead" for a minute. Growth after the
entry vanished means something unregistered is writing, which is the case being measured, so it
counts.

When a daemon was asked (`--state-dir`) and did not list a session, or could not be reached, the
sample is recorded as `unobserved` and left out of every percentage, rather than letting the
model's prediction stand in for what the roster showed.

**What CADRE said and what the rules predict:**

- the daemon's `status` and `state` for that session id (a mirror's CADRE id is its transcript
  stem);
- what the two rules above predict from the same inputs;
- `staleDead` (in use, but the roster says nothing runs it), `showsEnded` (known open, and the dot
  is grey) and `modelMismatch`.

The pure part — the classification and the summary — is tested in
`scripts/mirror-liveness.test.mjs` (`pnpm test:scripts`).

## Where the numbers were taken

- macOS (Darwin 27.0) on Apple silicon, shared with other agents' builds and sessions at the time.
- Claude Code CLI 2.1.280.
- `cadre` built from `25e56653`, run as `cadre up --port 7979` on a scratch state dir with default
  mirror tuning (idle 300 s, rescan 15 s).
- Two runs:
  - a **pilot**: 3 sessions, prompts at 0/60/480/540 s, 13 minutes. Driven sessions: 225 open
    samples, 0 read dead, 14.2% showed ended;
  - the **final** run in the headline table.

  The pilot predates the harness's handling of just-exited processes, so only its driven-session
  figures are used here.

Other conversations open on the machine were sampled passively in the same runs:

| group | in-use samples | read `dead` | shows ended | note |
|---|---|---|---|---|
| terminal Claude Code (`cli`) | 120 | 0% | 0% | continuously active, so never quiet for five minutes |
| other SDK-mode CLIs (`sdk-cli`) | 135 | 1.5% | 0% | short `claude -p` runs; the `dead` samples are the same first-rescan lag |
| subagent transcripts | 675 | **100%** | — | expected, and a finding of its own: see below |

## Found along the way

- **Subagent transcripts always read `dead`.** A Claude subagent writes its own transcript under
  `<session>/subagents/` but runs inside its parent's process, which registers only the parent's
  id. So a mirrored subagent is never `occupied`, even while it is writing. This is correct by the
  daemon's rule — no signal reads `dead` — but it is what a person sees.
- **Resume did not fork the id** in CLI 2.1.280, in a check done by hand during this work.
  `--resume <id>` in streaming mode kept the session id, registered it, and appended to the original
  transcript. That check is **not** in the published data: the harness never resumes, and the JSON
  holds no record of it. Treat it as an observation to repeat, not a measurement. If it holds, a
  conversation Claude Desktop reopens keeps its mirror's liveness.

## What is still missing

- **Claude Desktop itself.** The measurement above is of the CLI mode the app uses, not of the app.
  On a machine with Claude Desktop, start a session in its Claude Code tab and then run:
  1. `sample --state-dir ~/.cadre` for 20–30 minutes while you use the app normally, including
     leaving it idle for more than five minutes;
  2. the three checks in #571 Part 1.

  The `claude-desktop` row of the summary points at the answer, but does not settle it alone:
  - a `staleDeadPct` near zero means the app's sessions are seen as running when in use;
  - a large one is a *symptom*, not a diagnosis. Start-up lag gives a small non-zero figure even
    for a client that registers (0.2% above), and a process that exited without the sampler ever
    seeing it registered can look "in use" for a minute. Confirm with the records themselves: the
    `registered` field on the stale samples, and `~/.claude/sessions/*.json` while the app is open
    (check 2 in #571). Only if the app's CLI never registers does the fix belong in
    `crates/cadre-daemon-support/src/liveness/claude.rs`, from the app's own index as #571
    describes.

  The passive sampler's blind spot applies: an unregistered session that is idle is invisible to
  it. So watch the roster by eye during an idle stretch as well.
- **Windows.** Every number here is from macOS. The registry path and the process probe differ on
  Windows (`pidDomain`, `procStart`), and #571's original observation was on Windows.
- **The fix for "ended while open".** Out of scope for Part 1, and a product decision rather than a
  measurement. One option is for `check_idle` to leave a mirror `running` while it has a live
  occupant, so the dot follows liveness where liveness exists. The flip to `ended` would then happen
  only for a mirror nothing is known to hold. That would remove the 20.5% for every registered
  client (terminal Claude Code and SDK mode) and for Codex while its thread lock is held. It would
  not help an unregistered Claude Desktop, if the app turns out to be one.
