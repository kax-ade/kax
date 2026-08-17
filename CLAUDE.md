# CADRE

A multi-agent, multi-machine, multi-human control plane for Claude Code / Codex. See [DESIGN.md](./DESIGN.md) for the full architecture. Phase 1a (the engine: `@cadre/protocol`, `@cadre/adapter`, `cadred`, `@cadre/transport`, `cadre` CLI), Phase 1b (the `@cadre/client` Tauri 2 + React desktop GUI), Phase 2 (read-only mirror of human-started Claude + Codex sessions, plus take-over into a writable session), Phase 0a (relay core), Phase 0b (E2E relay forwarding + relay-mode clients), Phase 0c (relay-wide presence — relay-authenticated `verified` viewers, user online/offline, Redis-backed multi-node), Phase 3R (machine sharing — multi-human over relay: relay-stamped sender identity, multi-grantee key grants, targeted replies, enforceable share roles), Phase 4 (P2P transport — WebRTC data channels established via relay signaling with ephemeral TURN credentials, channel-bound identity, automatic re-establish, relay-only IP-privacy mode, socket.io frame forwarding retained as the reliability floor), and Phase 5 (multi-machine fan-out — machine capability advertisement, a `MultiMachineTransport` pooling one relay client per machine so one client drives sessions across many machines, capability-filtered spawn targeting, and `cadre ps`/`cadre attach`; daemon↔daemon links deferred) are built and tested end-to-end; Phase 6 (hardening / SaaS prep) onward remains at the design stage.

## Languages: where each one belongs

**Rust on the machine side, Go on the server side, TypeScript in the front end**, with Zod as
the schema source of truth. The top-level directory names the language of what ships from it:
`services/` is Go, `crates/` is Rust, `packages/` is TypeScript. Two things inside
`packages/` are not TypeScript and are meant not to be — `packages/protocol/go` (the Go
conformance runner for the emitted schema artifacts) and `packages/client/src-tauri` (the
Rust Tauri shell) — but neither ships on its own. All three languages are settled now: the
TypeScript relay, CLI and daemon have each been deleted in turn, so what remains under
`packages/` is the front end, the schema, and the two libraries the webview still needs.

- **`services/api/`** — Go. Both server binaries. Settled; the TypeScript relay was deleted.
  It lived at `packages/api` until 2026-08-17, which is why older commits and specs say so.
- **`crates/`** — Rust. A seventeen-crate workspace: the daemon (`cadred`, `cadre-daemon`), the
  CLI (`cadre-cli`), the vendor drivers, and the shell/fs/vcs/archive/webrtc subsystems. This is
  what ships; the desktop app bundles the `cadre` binary as a sidecar. Tested with
  `cd crates && cargo test --workspace --locked --no-fail-fast`.
- **`packages/adapter/`** — TypeScript, and **permanent** for the same reason `transport` and
  `crypto` are. It is *only* what a browser executes to render an archived session, because
  `packages/client/src/crypto/archive-reader.ts` decrypts one **in the page** with the viewer's
  own key and has to render it — the archive is end-to-end encrypted, so no server can normalize
  it, and there is no Rust in a plain browser tab. That means two entry points, one per vendor:
  `normalizeClaudeTranscript` and `normalizeCodexRollout`. An archive is the vendor's transcript
  file copied verbatim, and a Claude transcript is a **DAG** — rewinds leave abandoned drafts
  beside the prompt that was really sent — so the Claude side is the thread reconstruction
  (`ClaudeThread`) and the transcript normalizer behind one entry point, deliberately: offering
  either half alone would only offer two ways to reproduce #197. `normalizeClaude` is still here
  but is the *Agent SDK* normalizer, not an archive one; nothing outside the package calls it.
  The vendor drivers that *launched* Claude and Codex are gone: ported to `crates/cadre-adapter`.
- **`packages/client/`, `packages/web/`** — TypeScript. The front end; stays.
- **`packages/protocol/`** — TypeScript, and **permanent**. Zod is the authoring format; the
  Go and Rust types are generated from the JSON Schema it emits. Never hand-edit
  `crates/cadre-protocol/src/generated.rs` — regenerate.
- **`packages/transport/`, `packages/crypto/`** — TypeScript, and **permanent** despite having
  Rust twins. The client also runs in a plain browser where no Rust exists in the page, so
  these are the client half of the wire. Deleting them "to finish the port" breaks browser mode.

The GUI's daemon-backed suites drive the **real `cadre` binary** out of process
(`packages/client/src/test-support/rust-daemon.ts`), so `pnpm test` and the Playwright e2e run
need `cargo` on PATH. They build it on demand and fail loudly without it rather than skipping.

One name trap left: `@cadre/api` (now `services/api`) is Go, not TypeScript.

## Working on the GUI (view + test it)

The desktop GUI (`@cadre/client`) renders in a Tauri webview you can't see directly. To
**view** it, run `pnpm --filter @cadre/client screenshots` and Read the PNGs in
`packages/client/screenshots/`; to **test** it, run `pnpm --filter @cadre/client test:e2e`
(headless Playwright). Scenarios live in `packages/client/src/scenarios/registry.tsx`. Full
guide: [docs/gui-dev-framework.md](./docs/gui-dev-framework.md). Use this whenever you change
the GUI — see a change render before claiming it works.

## First-time setup

This repo ships Claude Code plugins in `.claude/settings.json`. On first launch:

1. Open the project: `claude` (from the repo root).
2. Accept the **"trust this folder"** prompt — project settings only apply once trusted.
3. Approve the **plugin trust warning** when the `superpowers` and `andrej-karpathy-skills` plugins install (sourced from the `claude-plugins-official` and `karpathy-skills` marketplaces, auto-registered via `extraKnownMarketplaces`).
4. If the plugins/skills don't appear, run `/plugin` to reload, or restart `claude`.

## Implement with Claude, review with Codex

Division of labor for development work in this repo:

- **Claude does all the work**: design, specs, implementation plans, the code itself,
  task orchestration, and its own review passes — the superpowers workflow as usual.
  Do **not** hand implementation off to Codex or any other model.
- **Codex is a reviewer, never an implementer.** A second model critiquing finished work
  catches what the author cannot see. Reach it however suits the task — the `codex` MCP
  server (`mcp__codex__codex`, continue threads with `mcp__codex__codex-reply`) or the
  `codex` CLI directly. Pick per situation; neither is mandated. Either way:
  - `model: "gpt-5.6-sol"` (CLI: `-c model="gpt-5.6-sol"`),
  - read-only sandbox, no approval prompts, `cwd` = repo root (`~/.codex/config.toml`
    already sets sane defaults),
  - a concrete artifact to review (the diff, measured numbers, test output) and a demand
    for a **specific defect list** rather than a verdict.
- For reviewing a **diff** with no custom instructions, `codex review` is the least
  effort — it takes `--uncommitted`, `--base <branch>` or `--commit <sha>` and extracts
  the diff itself, which avoids the file-read failures below.
  **Those flags cannot be combined with a `PROMPT` argument**; the CLI exits with
  `error: the argument '--uncommitted' cannot be used with '[PROMPT]'`. So whenever the
  review needs steering — which is most of the time, since a bare review returns
  whatever Codex finds interesting rather than what you need — pipe the diff into
  `codex exec` instead and keep the file-read problem solved:

  ```sh
  { cat <<'PROMPT'
  <what the diff does, and the specific defect classes to hunt for>
  PROMPT
  git diff --cached; } | codex exec -c model="gpt-5.6-sol" --sandbox read-only -
  ```

  Use the MCP server or `codex exec` for reviews that aren't diff-shaped, such as
  critiquing a spec or a measurement.
- Three quirks of Codex on this machine:
  - **`codex` is not reliably on `PATH`.** The working binary is
    `C:\Users\ADMIN\AppData\Local\Programs\OpenAI\Codex\bin\codex.exe` (`codex-cli 0.147.0`).
    A WinGet shim of the same name exists and a subagent may find neither, so **invoke the
    absolute path** rather than concluding Codex is unavailable and skipping the review.
    The MCP server has also returned `401 INVALID_API_KEY`; the CLI is the dependable route.
  - Its sandbox frequently fails to read files (Windows error 1312), so **paste the
    relevant excerpts into the prompt** instead of relying on it to open them.
  - It will confidently assert things that are wrong. Push back with evidence; verify
    every claim against the source before acting on it. Never apply its advice unexamined.
- Codex review is a supplement to Claude's own review loops, not a replacement. If Codex
  is unreachable by either route, note it and proceed with Claude review only.

### Review loop

Run this before committing anything non-trivial — a spec, a plan, or a diff:

1. **Claude reviews first.** Finish the work, then run Claude's own passes
   (spec self-review, or the superpowers spec-compliance + code-quality reviews). Don't
   send Codex something you haven't read yourself; you'll get feedback on defects you
   would have caught anyway.
2. **Then one independent Codex pass.** A diff piped into `codex exec` (or bare
   `codex review --uncommitted` when you need no steering); the MCP server or `codex exec`
   with the relevant excerpts pasted in for a spec, plan, or measurement. Ask for a
   specific defect list, ranked, with a file/section
   anchor per item.
3. **Triage every finding against the source.** For each: confirmed, rejected with a
   reason, or needs a user decision. Codex states wrong things with total confidence, so
   an unverified finding is a hypothesis, not a defect — check it before changing code.
4. **Never apply a finding unexamined**, and never silently drop one. Say which findings
   were rejected and why; a discarded-without-explanation finding is indistinguishable
   from a missed bug.
5. **Fix, then re-verify.** Re-run the relevant tests/typecheck and confirm output before
   claiming anything is resolved. Evidence before assertions.

Reviewing your own work is not a substitute for step 2, and step 2 is not a substitute for
steps 3-4. The value is in the disagreement, not the approval.

## Shipping speed (current phase)

Development speed is the priority right now, so the bar to merge is deliberately low. Both of
these **override** the review loop above and any superpowers skill that says otherwise:

- **Merge as soon as the PR is conflict-free — do not wait for CI.** Open it, confirm
  `mergeable=MERGEABLE`, merge. The checks keep running against `main` afterwards. If GitHub
  refuses the merge for a pending *required* check, that is branch protection rather than this
  rule; say so instead of waiting silently.
- **Run only the tests that cover the change before opening a PR** — the touched package's unit
  tests, not the repo-wide suite and not the full e2e run. CI runs the rest.

Two things this does *not* relax, because they are what makes a narrow local run worth anything:

- New or changed behaviour still needs a test that **fails without the change**. Break the code,
  watch it go red, put it back. A small suite you never falsified proves nothing.
- **Watch the run you merged.** A red `main` blocks everyone, so if your merge breaks it, fix
  forward or revert straight away rather than leaving it for whoever notices next.

And one piece of housekeeping that merging quickly makes easy to skip:

- **Delete the worktree once its PR is merged.** `git worktree list` shows what is still around;
  `git worktree remove <path>` then `git worktree prune` clears it. Leaving it costs more than
  disk: a merged worktree pins a dead branch, keeps a whole `node_modules`/`target` tree, and
  reads to the next session exactly like work still in progress.

  **A merged branch does not mean an empty worktree, and `--force` is not the answer to being
  told so.** `remove` refuses while anything is uncommitted; that refusal is the check working.
  Read what it found first — both worktrees that prompted this rule sat on merged branches and
  still held live edits, one of them three modified files under `crates/`. Reach for `--force`
  for build output you can regenerate, never to get past a diff you have not looked at.

## Commit conventions

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```
<type>(<optional scope>): <short summary>

<optional body explaining the why>
```

- **type**: one of `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `style`.
- **scope**: the component the change touches, using the names from [DESIGN.md §4 Components](./DESIGN.md): `cadred`, `adapter`, `relay`, `desktop`, `cli`, `protocol`. Use the matching DESIGN.md section name for changes elsewhere (e.g. `transport`, `security`). The scope names the **component, not the language or the directory**: work in `crates/` takes the same scope as the TypeScript it replaces (`feat(cadred): port the shell subsystem`, `fix(protocol): degrade an unknown enum in the generated Rust`). Say in the body which side you touched when the diff does not make it obvious.
- **summary**: imperative mood, lower case, no trailing period, ≤ 72 chars.
- **body**: optional; wrap at 72 chars and explain the *why*, not the *what*. Reference the relevant DESIGN.md section (e.g. `See DESIGN.md §6`) when a commit implements or changes a documented decision.

Do **not** add Claude (or any other AI tool) as a co-author. Never append `Co-Authored-By: Claude` or any `🤖 Generated with` trailer to commit messages.
