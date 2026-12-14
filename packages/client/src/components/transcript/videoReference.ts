/** Browser MIME types are often absent for files dragged from a desktop. */
export function isVideoReference(file: Pick<File, "name" | "type">): boolean {
  return file.type.startsWith("video/") || /\.(mp4|webm|mov|m4v|avi|mkv|ogv)$/i.test(file.name);
}

/** Keep the user's original name as data, including quotes and line breaks, on one line. */
export function videoReferencePrompt(file: Pick<File, "name" | "size">, path: string): string {
  return [
    `Video reference: ${JSON.stringify(file.name)} (${file.size} bytes; source: user-supplied file).`,
    path,
    "This is a file reference only; no native video input or extracted frames were sent. Video analysis requires tools available to the agent.",
  ].join("\n");
}
