# Validation record

The host bridge and installer tests pass: 138 Vitest cases (22 installer, 116 bridge), and the 33 focused 3D previewer tests including the private-metadata warning regression. The three targeted TypeScript mutations for authority revocation, stale installation polling and confirmation-boundary observation failed as expected; the restored suite is green. Client TypeScript and focused ESLint pass.

Native `cargo check -p cadred --lib`, `cargo clippy -p cadred --lib -- -D warnings`, and workspace rustfmt pass after fixing the new `StudioError` message conversions. The native unit-test target compiles all existing cadred tests and is blocked before execution by six unrelated generated-protocol initializers missing newer `skill`/`agent_skills` fields in `crates/cadred/src/plugins/mod.rs` and `crates/cadred/src/provider_gate.rs`; no installer test result is claimed from that blocked target. The ignored real DMG proof and full workspace floors remain pending.

Fresh independent inline Codex review covered the installer design, implementation, host custody boundary, synchronous admission/cancellation ordering, private state-parent aliases, corrupted installer metadata fallback, and the final regression. It returned no remaining concrete findings after the discovery fallback repair. The review inspected supplied source and ran no tests.

A later fallback review invocation was rejected during triage: its supplied artifact omitted the newly added installer files and presented unrelated baseline removals, while `git diff --numstat d2162a6d..HEAD` and the committed tree show the installer/router paths present. Its blocker claims therefore do not describe this commit; they were not applied. The valid final review is the focused packet above, which returned no findings.

The official release evidence remains the independently fetched Blender 5.2.1 Apple Silicon DMG: 346264899 bytes, SHA-256 `6409e21de80994db5f4c4a34486b6fd43cea21085b912f7491c53e923acb65a3`. The real mount/copy/probe/detach/publication proof is an explicitly ignored test and has not been rerun in this worktree.
