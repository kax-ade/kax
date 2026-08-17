/**
 * **The browser half of transcript normalization**, and the whole of this package.
 *
 * `packages/client/src/crypto/archive-reader.ts` decrypts an archived session *in the page*, with
 * the viewer's own secret key, and has to turn the recovered vendor JSONL into renderable events.
 * The archive is end-to-end encrypted, so no server can normalize it for the client, and the client
 * runs in a plain browser (not only in Tauri) where no Rust exists in the page — so this cannot be
 * answered by `crates/cadre-adapter` either. Same reasoning as `@cadre/transport` and
 * `@cadre/crypto`; see CLAUDE.md, "Languages: where each one belongs".
 *
 * That reader is now the **only** consumer of this package, which makes the rule for what belongs
 * here exact rather than approximate: a browser has to execute it, and the archive reader has to
 * call it. Everything reachable from here is pure — no `node:` import, no process spawn, no
 * filesystem. The code that *launched* Claude and Codex — the vendor drivers, PTY and shell
 * handling, executable resolution, availability probes — was ported to `crates/cadre-adapter` and
 * deleted, and `packages/daemon`, which briefly held the rest, is gone too (#200, #202).
 *
 * The Claude *transcript* normalizer and the thread reconstruction it needs (`./claude-tail/`) are
 * here on exactly that rule, and were the near miss this package was named after (#197): an archive
 * holds the vendor's transcript file verbatim, so a transcript is what `archive-reader.ts` has to
 * render, and it was calling {@link normalizeClaude} — the Agent SDK normalizer for an entirely
 * different shape. They were lifted out of `packages/daemon` before it was deleted, together,
 * because neither is usable alone; see {@link normalizeClaudeTranscript}.
 */
export type { NormalizedEvent } from "./types.js";

/**
 * A whole Claude Code transcript file. What `archive-reader.ts` calls for a Claude archive.
 *
 * The only Claude entry point this package exposes, deliberately: the line- and record-level
 * normalizers and the `ClaudeThread` reconstruction are each wrong on their own, so exporting them
 * would only offer a caller two ways to reproduce #197. They stay module-private to
 * `./claude-tail/`, where their own tests reach them directly.
 */
export { normalizeClaudeTranscript } from "./claude-tail/transcript.js";

/** One line of a Codex rollout file. What `archive-reader.ts` calls for a Codex archive. */
export { normalizeCodexRollout } from "./codex-tail/normalize.js";

/**
 * The Claude Agent SDK message stream. **Not** what a Claude archive holds — see
 * {@link normalizeClaudeTranscript} for that — and not called by the client at all any more; it
 * survives as a fallback inside the transcript normalizer for a `result` record, which no observed
 * version of Claude Code writes to a transcript file.
 */
export { normalizeClaude } from "./claude/normalize.js";

/**
 * The shared, pure pieces both transcript normalizers are built from.
 *
 * They were exported for a consumer outside this package — first `packages/adapter`'s vendor
 * drivers, then `packages/daemon`, then, once the transcript normalizer had left TypeScript
 * altogether, as the kit a future in-page port would be assembled from. None of those readings
 * holds now: the transcript normalizer is back in this package and is the only caller. They stay
 * exported because narrowing a public surface is not a bugfix's business, not because anything
 * outside still needs them. Nothing here costs the browser anything it was not already loading —
 * `mirror/transcript.ts` and `mirror/human-input.ts` are runtime dependencies of both normalizers,
 * so they are in the bundle either way.
 */
export { humanTurn, reportUnknown, unclassifiedRecord } from "./mirror/transcript.js";
export type { TranscriptNormalizeOptions } from "./mirror/transcript.js";
export { extractClaudeHumanInput, extractCodexHumanInput } from "./mirror/human-input.js";
export type { HumanInput, InjectedSpan, InjectionKind } from "./mirror/human-input.js";
