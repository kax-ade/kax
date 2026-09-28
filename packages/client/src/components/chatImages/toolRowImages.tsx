/**
 * A tool call's own images, inside its open row: the screenshot an MCP tool returned, the PNG a
 * `Write` created, the picture a generation saved.
 *
 * Plugged into task 4's row through its `Body` slot (`transcript/toolRowSlots.tsx`) rather than by
 * editing the row. The same images also appear in the turn's summary strip; this is the view that
 * answers "which call made this?", and it costs nothing on a closed row, which renders no body.
 */

import { useT } from "../../i18n/index.js";
import type { ToolCallView, ToolRowExtension } from "../transcript/toolRowSlots.js";
import { useGalleryImages } from "../transcript/TurnSummary.js";
import { imagesOfToolCall } from "../transcript/turnImages.js";
import { ImageStrip } from "./ChatImages.js";

function ToolRowImages({ call }: { call: ToolCallView }) {
  const t = useT();
  const images = useGalleryImages(imagesOfToolCall(call));
  if (images.length === 0) return null;
  return <ImageStrip images={images} label={t("session.images.toolImages")} className="py-1" />;
}

export const TOOL_ROW_IMAGES: ToolRowExtension = {
  id: "chat-images",
  matches: (call) => imagesOfToolCall(call).length > 0,
  Body: ToolRowImages,
};
