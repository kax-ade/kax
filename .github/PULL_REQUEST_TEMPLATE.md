<!--
  Title must follow Conventional Commits, e.g.  fix(relay): stamp sender on every frame
  Scopes: protocol cadred adapter transport crypto relay cli desktop security docs infra
-->

## What and why

<!-- The why, not a restatement of the diff. Reference DESIGN.md §N if this
     implements or changes a documented decision. -->

Closes #

## Verification

<!-- Paste the command and its actual output. Evidence before assertions —
     "tests pass" without output is not verification. -->

```
$
```

- [ ] The tests covering this change pass locally (see CLAUDE.md "Shipping speed" — the
      repo-wide suite is CI's job, not yours). Name what you ran.
- [ ] Rust changes: the matching `cargo` job passes locally. `pnpm` never invokes `cargo`, so
      the line above does not cover them. Run from the repo root, in any shell:
      `cargo test --manifest-path crates/Cargo.toml --workspace --locked --no-fail-fast`
      for the daemon port, and
      `cargo test --manifest-path packages/client/src-tauri/Cargo.toml --locked`
      for the Tauri shell
- [ ] New or changed behaviour is covered by a test that **fails without this change**
- [ ] GUI changes: screenshot attached (`pnpm --filter @cadre/client screenshots`)

## Review

- [ ] Self-reviewed the diff
- [ ] Independent review completed and findings triaged
- [ ] For agent review, the PR description records the provider, model, route, and any fallback

## Notes for the reviewer

<!-- Anything deliberately out of scope, known gaps, or decisions you want
     challenged. Deferred work belongs in DESIGN.md §11 tracked follow-ups. -->
