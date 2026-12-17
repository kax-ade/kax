import { redactDiagnostics } from "./bundle.js";

export const FEEDBACK_TEXT_LIMIT = 20_000;
export const FEEDBACK_IMAGE_LIMIT = 5 * 1024 * 1024;
export const FEEDBACK_PIXEL_LIMIT = 16_000_000;

export interface FeedbackPicture {
  dataUrl: string;
  width: number;
  height: number;
}

/** No context is read implicitly. Only the caller's selected text enters this report. */
export function feedbackText(title: string, description: string, diagnostics?: string, homeDir?: string): string {
  return redactDiagnostics([
    "KAX feedback", "", title.trim(), "", description.trim(),
    ...(diagnostics === undefined ? [] : ["", "--- Diagnostics ---", diagnostics]),
  ].join("\n"), homeDir);
}

export function feedbackJson(text: string, picture: FeedbackPicture | null): string {
  return JSON.stringify({ format: "kax-feedback/v1", text, screenshot: picture }, null, 2);
}
