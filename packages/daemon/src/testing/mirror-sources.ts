import { ClaudeTailAdapter, CodexTailAdapter, locateClaude, locateCodex } from "../adapter/index.js";
import type { MirrorSource } from "../mirror-discovery.js";

export const claudeSource = (roots: string[]): MirrorSource => ({
  vendor: "claude", roots, locate: locateClaude, adapter: new ClaudeTailAdapter(),
});
export const codexSource = (roots: string[]): MirrorSource => ({
  vendor: "codex", roots, locate: locateCodex, adapter: new CodexTailAdapter(),
});
