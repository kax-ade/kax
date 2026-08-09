export type { NormalizedEvent } from "./types.js";
export { normalizeClaude } from "./claude/normalize.js";
export { normalizeClaudeTranscriptLine } from "./claude-tail/normalize.js";
export { normalizeCodexRollout } from "./codex-tail/normalize.js";
export { MIRROR_AUTHOR } from "./mirror/transcript.js";
export type { TranscriptNormalizeOptions } from "./mirror/transcript.js";
export { extractClaudeHumanInput, extractCodexHumanInput } from "./mirror/human-input.js";
export type { HumanInput, InjectedSpan, InjectionKind } from "./mirror/human-input.js";
