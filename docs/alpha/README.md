# The CADRE alpha tester programme

A public alpha is an experiment with outside people. This directory is the small amount of
process that turns their time into findings instead of lost goodwill. It implements #756,
part of the alpha-release EPIC #757; the gates below come from that EPIC's §8 exit criteria.

| page | for | what it holds |
|---|---|---|
| this page | the team | cohorts, the gate into each wave, the gate out of it, the weekly rhythm |
| [feedback.md](./feedback.md) | testers and the team | where to report, what a good report holds, the triage owner and the response time |
| [onboarding.md](./onboarding.md) | testers | what CADRE is, what to try, what not to rely on yet, how to send diagnostics |
| [known-issues.md](./known-issues.md) | testers | what we already know is broken or missing, so nobody spends an afternoon reporting it |
| [questions.md](./questions.md) | the team | the DESIGN.md §13 questions the alpha exists to answer, and a short survey per wave |
| [metrics.md](./metrics.md) | the team, and whoever writes the privacy policy | the only numbers we collect, all of them aggregate and relay-side |

## Status

Written before wave 0. Nothing here has run yet. **Boxes that need a person are left
unchecked on purpose.** They are not oversights.

- [ ] A named **triage owner** ([feedback.md § Triage owner](./feedback.md#triage-owner)).
- [ ] Wave 0 invitees chosen and invited.
- [ ] GitHub Discussions enabled, once the repository is public (a repository setting).
- [x] The known-issues page linked from the desktop app's About box. The hosted relay
      serves it at `/known-issues`, rendered from [known-issues.md](./known-issues.md).

## How sign-up and the waves fit together

The owner decided on #747 that the hosted relay's registration is **open**. There is no
invite code and no waitlist gate. ALTCHA proof-of-work, email verification (once the
relay has SMTP; until then it runs public without it, owner decision 2026-09-26), the
Redis-backed limiter, per-IP socket caps and the admin CLI guard it instead. Three things
follow from that:

1. **A wave is defined by whom we invite and support, not by what the relay admits.** From
   the moment the hosted relay's URL is known outside the team, anyone who has it can
   register. The waves decide who we tell, whose reports we answer inside the SLA, and who
   gets the survey.
2. **So the relay's guards gate the first outside user, not the first announcement.** Every
   abuse control that #747 keeps in scope has to be live before wave 0, because a wave 0
   tester can forward the link.
3. **The ToS and Privacy Policy gate wave 1, not wave 0.** #753 says so explicitly ("opening
   hosted sign-up to strangers (wave 1 of the tester programme)"). That leaves a real gap,
   and it is **not** bounded by who we invite. The published installers compile in the
   hosted relay's URL and offer it as the one-click "use the official relay" choice at first
   run (`CADRE_OFFICIAL_RELAY_URL`, `packages/client/src/platform/officialRelay.ts`). So
   anyone who downloads a public build can register during wave 0, with no terms in place.
   Wave 0 also has no fixed end: it lasts *at least* one week. **This is an owner
   decision.** Either accept the gap for wave 0, or move the ToS/PP box from the wave 1 gate
   into the wave 0 gate. The recommendation is the second, or at least a short interim
   privacy notice on the sign-up page before wave 0. Nothing else here changes either way.

"Waitlist" in wave 2 therefore means a **list of people to invite**: everyone who asked to
join during waves 0 and 1. It is not a relay feature.

## Cohorts

| wave | who | size | length | on |
|---|---|---|---|---|
| **0** | the team plus about five friendly outside developers who have agreed to talk to us | ~5 outside | at least one week | the hosted relay, the current release build (unsigned; #743 is deferred) |
| **1** | invitees: people who asked, chosen for platform and team-size spread (see [questions.md](./questions.md#who-to-invite)) | 25–50 | at least two weeks | the hosted relay, a build that meets §8 |
| **2** | the waitlist, then the public announcement | open | until the beta decision | the hosted relay, or self-hosted from `deploy/README.md` on a best-effort basis, with archives off and S3 unset to match the alpha's `distributed`-only scope (#752) |

Choose wave 0 and wave 1 testers so that **every published platform** (macOS arm64,
Windows x64, Linux x64) and **both vendors** (Claude, Codex) have at least one tester who
uses them daily. Also include **at least two pairs who work together**, because half of
what the alpha must answer is about more than one human in a session.

## Gates

Each wave starts only when every box in its **entry** gate holds. It ends only when every
box in its **exit** gate holds. A wave's exit gate is the next wave's entry gate, plus
anything listed under that next wave. Numbers in brackets are the issues that own the work.

### Into wave 0

- [ ] The loopback daemon fix is released as a patch build, and the hosted relay's
      `minClientVersion` is raised past the vulnerable builds [#746].
- [ ] Browser registration works with ALTCHA on [#745], and the hosted relay runs
      `CADRE_API_DEPLOYMENT=public` [#747]: email verification is on once SMTP is configured,
      and off (with a boot WARN) until then, per the owner's 2026-09-26 decision.
- [ ] #747's in-scope abuse controls are live on the hosted relay: the shared limiter, the
      `/relay/v1` per-IP socket cap, coturn quotas, and an admin CLI that can suspend or
      delete an account. Sign-up is open, so these guard the first stranger with the link.
- [ ] Scheduled, off-host backups of the production relay are running [#748]. Wave 0
      accounts are real accounts.
- [ ] The feedback channel, the onboarding note and the known-issues page exist [#756, this
      directory], and **a triage owner is named** ([feedback.md](./feedback.md#triage-owner)).
- [ ] Wave 0 testers have a way to file reports that does not expose the private
      repository's history before #738's scrub and history scan are done
      ([feedback.md](./feedback.md#before-the-repository-is-public-wave-0)).
- [ ] Tell invited testers which **private contact** to use for security reports while the
      repository is private. The [security policy](../../SECURITY.md) describes the GitHub
      reporting route for when the repository is public and the form is enabled [#740].
- [x] The **bug template** is updated for outside reporters [#750]. The component dropdown is
      dropped, the `git rev-parse` field is gone (the diagnostics bundle carries the build
      commit), and the template asks for the bundle, with the three-command fallback in
      [onboarding.md](./onboarding.md#sending-diagnostics) for command-line-only reporters.
- [ ] The **#752 scope decisions are implemented** in the wave 0 build. The pages in this
      directory describe that build: Delete hidden, turn-lock reachable from Settings, Gemini
      labelled experimental.
- [ ] `docs/install.md` has the unsigned-install override steps for Gatekeeper and SmartScreen,
      and the SHA-256 check [#741]. [onboarding.md](./onboarding.md) sends testers there.
- [ ] The **non-affiliation disclaimer** is in the README, the About box and the download
      page, and the **vendor-terms check** is done [#753]. #753 lists both as needed before
      the first public build.
- [ ] The team has walked the golden path by hand, on the release build, on at least one
      platform, against the production relay (the full three-platform run is a wave 1 gate).

### Out of wave 0, into wave 1

These are EPIC #757 §8. Wave 1 is where the alpha actually becomes public.

- [ ] Wave 0 has run for **at least one week**, and **no P0 bug from it is open**.
- [ ] Every P0 and P1 box in EPIC §3 is checked, or re-scoped there with a reason.
- [ ] **20 consecutive green `CI` runs on `main`**, with runner deaths counted separately.
- [ ] The **golden path** passes, automated [#754] and by hand, on a release build for all
      three platforms against the production relay: download, install (following the
      documented Gatekeeper/SmartScreen override), register with ALTCHA, verify the email,
      sign in on the desktop, enrol the machine, open a folder, spawn a Claude and a Codex
      session, invite a second user by link, have them see presence, send a message and
      approve a tool call, then restart the daemon and reattach.
- [ ] The `curl` in #746 gets `403` from a foreign `Origin`.
- [ ] A secret scan of the full history is clean or remediated [#738]. The repository is
      public, with branch protection on [#740].
- [ ] **ToS, Privacy Policy, the private reporting route and the non-affiliation disclaimer
      are live** [#753, #740]. The [security policy](../../SECURITY.md) describes reporting,
      and the privacy policy names every metric in [metrics.md](./metrics.md).
- [ ] Self-service account deletion works [#747]. The privacy policy promises it.
      [onboarding.md § Leaving](./onboarding.md#leaving-the-alpha) and
      [known-issues.md](./known-issues.md) are updated to say so.
- [ ] A restore drill on the production relay has been performed and recorded [#744, #748].
- [ ] The independent security review in EPIC §3E is done, and its findings are filed.
- [ ] The onboarding walk-through with a real outside person is done, and its friction
      points are fixed [#741].
- [ ] The alpha build's release notes name its known limitations [#741, #742].

### Out of wave 1, into wave 2

Proposed. The owner should confirm or amend these before wave 1 starts, and they are
repeated on #756 for that reason.

- [ ] Wave 1 has run for **at least two weeks**.
- [ ] **No open P0.** No P1 from alpha feedback has gone more than one week without an
      owner.
- [ ] The triage SLA ([feedback.md](./feedback.md#response-times)) was met for at least 90%
      of alpha reports during wave 1.
- [ ] At least half of wave 1 testers returned the wave 1 survey ([questions.md](./questions.md)).
- [ ] No data-loss or cross-account exposure incident is open. Any that happened has a
      written post-mortem.
- [ ] The relay is sized for the expected wave 2 load from the load harness's measurement,
      not from arithmetic [#160].
- [ ] Uptime checks, paging and a status page exist, and the incident runbook has been
      exercised once [#749].
- [ ] The admin CLI has been used once, in a drill, to suspend and then delete a test
      account.
- [ ] A complete uninstall path is documented and works on all three platforms [#750].

### Out of wave 2 (the end of the alpha)

Proposed, to be confirmed before wave 2 starts:

- [ ] Every question in [questions.md](./questions.md) has an answer backed by the evidence
      it names, or a recorded decision that it cannot be answered in the alpha, and why.
- [ ] The beta scope is written, and says which alpha limitations it lifts.

## Weekly rhythm during a wave

- **Weekly bug bash**, one hour. The triage owner walks every open `alpha-feedback` issue.
  Each one gets a priority label and an assignee, or is closed with a reason. The
  known-issues page is updated in the same hour.
- **Weekly numbers**: the relay-side aggregates in [metrics.md](./metrics.md), pasted as a
  comment on #756. Counts only.
- **At the end of each wave**: send that wave's survey. Summarise the answers against
  [questions.md](./questions.md) in a comment on #756. Then check the next gate above.

Every alpha report carries the `alpha-feedback` label. That label already exists. Alpha
reports that block the release are linked from the EPIC, #757.
