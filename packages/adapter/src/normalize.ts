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
 * Everything reachable from here is pure: no `node:` import, no process spawn, no filesystem. The
 * code that *launched* Claude and Codex — the vendor drivers, PTY and shell handling, executable
 * resolution, availability probes — was ported to `crates/cadre-adapter` and deleted; the part the
 * last TypeScript consumer (`packages/daemon`) still needed moved into that package, under
 * `src/adapter/`, and dies with it.
 *
 * The rule for adding anything here: a browser has to execute it. `normalizeClaudeTranscriptLine`
 * is the near miss worth naming (#197) — an archive holds the vendor's transcript file verbatim,
 * so it is the *right* normalizer for what `archive-reader.ts` fetches, and `archive-reader.ts` calls
 * {@link normalizeClaude} instead. It is still not here, because correcting that needs the branch
 * and rewind reconstruction (`ClaudeThread`) as well, which is a change with its own tests rather
 * than a re-export. Both live in `packages/daemon/src/adapter/claude-tail/`.
 */
export type { NormalizedEvent } from "./types.js";

/** The Claude Agent SDK message stream. What `archive-reader.ts` calls for a Claude archive. */
export { normalizeClaude } from "./claude/normalize.js";

/** One line of a Codex rollout file. What `archive-reader.ts` calls for a Codex archive. */
export { normalizeCodexRollout } from "./codex-tail/normalize.js";

/**
 * The shared, pure pieces `normalizeCodexRollout` is built from.
 *
 * They are exported rather than kept private because the *Claude transcript* normalizer is built
 * from the same pieces and lives in `packages/daemon/src/adapter/`, where the rest of the
 * TypeScript adapter layer went. Nothing here costs the browser anything it was not already
 * loading: `mirror/transcript.ts` and `mirror/human-input.ts` are runtime dependencies of
 * `normalizeCodexRollout`, so they are in the bundle either way.
 */
export { humanTurn, reportUnknown, unclassifiedRecord } from "./mirror/transcript.js";
export type { TranscriptNormalizeOptions } from "./mirror/transcript.js";
export { extractClaudeHumanInput, extractCodexHumanInput } from "./mirror/human-input.js";
export type { HumanInput, InjectedSpan, InjectionKind } from "./mirror/human-input.js";
