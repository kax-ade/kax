import type { RewindInputMsg } from "@cadre/protocol";
import type { PendingAttachment } from "@cadre/assistant-ui-base";
import { createStagingAttachmentAdapter, type AttachmentStagingDeps } from "../transcript/attachmentAdapter.js";

/** Called only by an explicit Send. Preview/apply/persistence never write recovered media to disk. */
export async function stageRewindInput(input: RewindInputMsg, text: string, deps: AttachmentStagingDeps): Promise<string> {
  const adapter = createStagingAttachmentAdapter(deps);
  const paths: string[] = [];
  for (const [index, attachment] of input.attachments.entries()) {
    const bytes = Uint8Array.from(atob(attachment.base64), (character) => character.charCodeAt(0));
    const file = new File([bytes], attachment.name || `recovered-${index + 1}`, { type: attachment.mediaType });
    const pending: PendingAttachment = { id: crypto.randomUUID(), type: file.type.startsWith("image/") ? "image" : "file",
      file, name: file.name, contentType: file.type, status: { type: "requires-action", reason: "composer-send" } };
    const staged = await adapter.send(pending);
    paths.push(...staged.content.flatMap((part) => part.type === "text" ? [part.text] : []));
  }
  return [text, ...paths].filter((part) => part !== "").join("\n\n");
}
