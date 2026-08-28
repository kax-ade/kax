/**
 * Turn whatever a person picked off their disk into the one shape the relay stores.
 *
 * # Why the client resizes at all, when the server already has a cap
 *
 * `PUT /auth/avatar` refuses anything over 256 KB, and a phone photo is several megabytes - so
 * without this the common case is not "a slightly large upload", it is *every* upload from a camera
 * failing with a size error the person cannot act on. Downscaling first turns the server cap from
 * the thing users hit into the backstop it was meant to be: a 128x128 PNG is a few KB whatever went
 * in, so the only requests that reach the cap are ones that were never an image.
 *
 * It also normalises the format, which is what lets the server sniff for three types rather than
 * transcode: a HEIC or a 10-bit TIFF that the browser could decode arrives as a PNG like everything
 * else.
 *
 * # 128px, and square
 *
 * The largest an avatar is drawn here is 36 CSS px ({@link Avatar}'s profile-card size), so 128
 * covers a 3x display with room for a bigger surface later. The crop is centred and square because
 * every consumer is a circle - cropping here rather than in CSS means the bytes stored are the bytes
 * shown, and a wide photo is not silently letterboxed on one surface and stretched on another.
 */

/** The stored edge length, in device-independent pixels. See the module note. */
export const AVATAR_EDGE = 128;

/**
 * Whether this runtime can do the resize.
 *
 * jsdom has neither `createImageBitmap` nor `OffscreenCanvas`, and neither does an older WebView -
 * so this is asked rather than assumed, and {@link toAvatarPng} hands the original bytes back when
 * the answer is no. Uploading the untouched file is a worse experience (a large photo may be
 * refused) but it is not a broken one, where throwing here would make "pick a picture" fail
 * outright on a runtime that could still have stored a small PNG perfectly well.
 */
export function canDownscale(): boolean {
  return typeof createImageBitmap === "function" && typeof OffscreenCanvas === "function";
}

/**
 * A centre-cropped {@link AVATAR_EDGE}-square PNG, or the input unchanged if this runtime cannot.
 *
 * Rejects only if the bytes are not an image the browser can decode, which is the one failure worth
 * showing a person: it is the case where the file they chose was never going to work.
 */
export async function toAvatarPng(image: Blob): Promise<Blob> {
  if (!canDownscale()) return image;

  const bitmap = await createImageBitmap(image);
  try {
    // The square the crop takes from the source, centred - so a portrait keeps its middle rather
    // than its top, which is where a face is least likely to be.
    const edge = Math.min(bitmap.width, bitmap.height);
    const sx = (bitmap.width - edge) / 2;
    const sy = (bitmap.height - edge) / 2;

    const canvas = new OffscreenCanvas(AVATAR_EDGE, AVATAR_EDGE);
    const context = canvas.getContext("2d");
    if (context === null) return image;
    context.drawImage(bitmap, sx, sy, edge, edge, 0, 0, AVATAR_EDGE, AVATAR_EDGE);
    return await canvas.convertToBlob({ type: "image/png" });
  } finally {
    // Explicit, because an `ImageBitmap` holds decoded pixels - a few megabytes for a phone photo -
    // until it is closed or collected, and the collection is not prompt.
    bitmap.close();
  }
}
