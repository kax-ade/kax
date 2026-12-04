# The alpha golden path

The one end-to-end run that says "the alpha works" (EPIC #757 §8, issue #754). Do it on a
**release build**, on **each of the three platforms**, against the **production hosted relay**,
before any build is announced to testers. Record the result on the release's tracking issue.

It has two halves. The automated half runs in CI and is described first, so that you know what
the manual half does *not* need to re-check.

## What CI already proves

| check | where | when |
|---|---|---|
| The Rust workspace passes on macOS arm64 and Windows x64 | `ci.yml`, `crates-macos` and `crates-windows` | on pushes to `main` and PR updates, with the Windows runner enabled |
| The Rust workspace, Go tests, client unit tests, and browser tests pass on Linux x64 | `ci.yml` | on pushes to `main` and PR updates |
| The **published** installer installs, the app starts, and its bundled daemon answers `daemon.info` through the bundled CLI on all three platforms | [Packaged Smoke in the releases repository](https://github.com/DASHUIBOJI/gear-cadre-releases/actions/workflows/packaged-smoke.yml) | on manual dispatch with the release tag |
| **The sharing core of steps 8 and 11-14**, over a real Go relay. The owner spawns a session. A collaborator with a share attaches, and the daemon lists them as a viewer. Each human's presence names the other. The collaborator's message reaches the agent, and the owner sees it attributed to them. The collaborator approves the agent's permission request: exactly that decision reaches the agent, and the owner sees it resolved by them. Every attribution holds even though the collaborator's commands claim a forged user id. | `golden_path_two_humans_share_one_session_over_the_real_relay` in `crates/cadre-forwarder/tests/live_relay.rs` | in the Rust workspace jobs in `ci.yml` |

None of these touch a real account, the hosted relay or a real vendor session. The golden-path
test uses the real relay, forwarder and session manager, but a scripted vendor, and its identity
service is faked. It does not cover:

- registration, email verification, sign-in or enrolment;
- how an invite link turns into a share;
- B's machine and session lists;
- an agent answering a prompt, or a tool actually running;
- a daemon restart. The manual half covers those,
along with everything that needs a real account or vendor.

## Before you start

- Two people, **A** (the owner) and **B** (the invitee), each with their own email address,
  and ideally two machines. One machine with two OS user accounts also works.
- A has Claude Code and Codex installed and signed in, at or above the minimums in
  [vendor-versions.md](./vendor-versions.md).
- The release tag under test, e.g. `v0.2.16`, and its download page.
- A scratch folder with a small git repository in it, to open as a project.

## The checklist

Tick each box on the tracking issue, once per platform (macOS, Windows, Linux). A failure stops
the run: file an issue with the step number and the daemon log (`cadre daemon logs`, or
"Copy diagnostics" once #750 ships it).

1. [ ] **Download** the build for this platform from the public download page, not from a CI
   artefact.
2. [ ] **Install**, clicking through Gatekeeper (macOS) or SmartScreen (Windows) the way the
   install docs say to. The builds are unsigned until #743, so the override is part of the path a
   stranger takes. Note any wording in the OS prompt that the docs do not match.
3. [ ] **Register** as A in the browser, on the hosted relay's sign-up page, with ALTCHA on.
4. [ ] **Verify the email** from the link that arrives. Note how long it took.
5. [ ] **Sign in on the desktop app** as A.
6. [ ] **The machine enrols**: it appears in A's machine list as online, named after the host.
7. [ ] **Open a folder**: add the scratch repository as a project. The file tree and git status
   render.
8. [ ] **Spawn a Claude session** in that project. It answers a prompt, and its `vendor_version`
   line carries no warning. A warning here means the tester's `claude` is below the minimum:
   update it (see "Before you start") and redo the step. That is not a product failure.
9. [ ] **Spawn a Codex session** in the same project. It also answers a prompt.
10. [ ] **Invite B by link** from the workspace's invite section. Send the link out of band.
11. [ ] **B opens the link**, registers or signs in, and accepts. B's desktop app, or the web
    client, lists A's machine and sessions.
12. [ ] **Presence**: A sees B as a viewer of the Claude session, and B sees A.
13. [ ] **B sends a message** into the Claude session. A sees it, attributed to B.
14. [ ] **B approves a tool call**. Ask the session to do something that needs a permission,
    such as editing a file. The approval prompt reaches B, B approves it, and the tool runs.
15. [ ] **A restarts the daemon** (`cadre daemon restart`, or quit and reopen the app), then
    **reattaches** to the Claude session. The transcript is intact and a new prompt is answered.
16. [ ] **Nothing unexplained in the logs.** Read both machines' daemon logs
    (`cadre daemon logs`) for errors that did not show in the UI.

## Recording the result

On the release's tracking issue, per platform: the build (`cadre --version`), who ran it, the
date, and either "all 16 steps passed" or the number of the step that failed with a link to its
issue. A release is not announced to testers until every platform passes.
