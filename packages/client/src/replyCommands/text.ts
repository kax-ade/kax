export function runnableReplyCommand(code: string, language: string): boolean {
  return ["bash", "sh", "zsh", "shell"].includes(language.toLowerCase()) && code.trim().length > 0 && new TextEncoder().encode(code).length <= 8192 && !/[\r\n\0]/.test(code);
}

/** Inline output is text. OSC links and terminal escapes belong only to the emulator. */
export function plainCommandOutput(output: string): string {
  // eslint-disable-next-line no-control-regex -- OSC and CSI terminators are control bytes in terminal output.
  return output.replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}
