# Runtime boards review and validation

This is a partial G31 draft stacked on G13; public arcade publication/remix controls are separate. OAuth is excluded. No real account or public-content requests were made.

## Independent review

After implementer self-review, Claude was attempted with inline artifacts and no tools, but produced no result within 60 seconds. A fresh Codex session reviewed the full design, implementation, tests and relevant diffs inline; it ran no commands or tests. Both findings were confirmed against source:

- P2: game identity and both declaration paths were checked before staging, but only the selected file was checked after fsync. A pre-commit callback now repeats both identity and two-path checks immediately before replacement. The new test changes the game ID and root declaration at that boundary and verifies refusal.
- P3: opening another folder while the runtime tab was active disposed its view without loading the new one. Reload now recreates that panel; a regression covers navigation and dirty-draft confirmation.

Neither finding was rejected. A fresh follow-up Codex session reviewed the fixes, their regressions and generated-package test: **No confirmed defects.** These reviews cover only the supplied artifacts.

## Verification

- 55 Game Design Node tests pass, including real filesystem and framed child-service IPC tests.
- 13 packaging tests pass, including building the actual standalone Game Design service package and issuing a framed `boards.read` from outside the source tree.
- Nine deliberate behavior mutations each produced assertion failures: invalid bounds, ignored write authority, missing two-file baseline, ignored game identity, reset draft baseline, enabled invalid save, skipped pre-commit recheck, missing folder runtime reload, missing packaged imports. All source was restored and 55 plugin tests passed again; the packaging positive run also passed.
- Actual Game Design production plugin package builds successfully. The browser host uses its generated frame and the real plugin bridge with an explicitly named scenario daemon/disk substitute.
- Seven Chrome Playwright cases pass: four existing Game Design and three runtime-board cases, including dark/light localized names, local score bounds, explicit save without changing design data, conflict draft retention and invalid-save disabling.
- Client TypeScript, repository ESLint, documentation links and both diffs' whitespace checks pass.
- Dark/light desktop and narrow screenshots were visually inspected; selected captures are beside this file.

## Limits

No native daemon or full workspace suite was run for this partial: the shared native build slot was reserved for sibling branches, and a CLI from another native tree was deliberately not used. Browser tests substitute daemon/disk; standalone Node tests exercise actual service/filesystem behavior. Portable malicious directory-swap races remain outside the inherited filesystem guarantee. Runtime preview neither runs a game nor submits/ranks scores; it cannot prove the playable web build serves the declaration or calls its leaderboard shim.
