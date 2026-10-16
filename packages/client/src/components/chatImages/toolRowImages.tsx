/**
 * A tool call's own images, inside its open row: the screenshot an MCP tool returned, the PNG a
 * `Write` created, the picture a generation saved.
 *
 * Plugged into task 4's row through its `Body` slot (`transcript/toolRowSlots.tsx`) rather than by
 * editing the row. The same images also appear in the turn's summary strip; this is the view that
 * answers "which call made this?", and it costs nothing on a closed row, which renders no body.
 *
 * In an archive the row also lists what the result carried that is not drawn as an image — a file,
 * or a screenshot the archive did not keep — so the place it was says what was there and why it is
 * gone, rather than the image quietly vanishing from its row.
 */

import { useT } from "../../i18n/index.js";
import type { ToolCallView, ToolRowExtension } from "../transcript/toolRowSlots.js";
import { useGalleryImages } from "../transcript/TurnSummary.js";
import { imagesOfToolCall, isDrawnImage } from "../transcript/turnImages.js";
import { AttachedFiles } from "./AttachedFiles.js";
import { ImageStrip } from "./ChatImages.js";

function undrawn(call: ToolCallView) {
  return (call.attachments ?? []).filter((attachment) => !isDrawnImage(attachment));
}

function ToolRowImages({ call }: { call: ToolCallView }) {
  const t = useT();
  const images = useGalleryImages(imagesOfToolCall(call));
  const files = undrawn(call);
  if (images.length === 0 && files.length === 0) return null;
  return (
    <>
      {images.length > 0 ? <ImageStrip images={images} label={t("session.images.toolImages")} className="py-1" /> : null}
      {files.length > 0 ? <AttachedFiles attachments={files} className="py-1" /> : null}
    </>
  );
}

export const TOOL_ROW_IMAGES: ToolRowExtension = {
  id: "chat-images",
  matches: (call) => imagesOfToolCall(call).length > 0 || undrawn(call).length > 0,
  Body: ToolRowImages,
};
