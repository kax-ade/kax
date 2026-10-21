/**
 * The `chat-image-row` scenario's files and transcript (#1381): an answer that shows three
 * screenshots one after another, the way an agent writes them, which now sit side by side in one
 * wrapping row and open into one lightbox.
 *
 * SVG, like the `chat-images` fixtures: the memory filesystem carries text, and an SVG is the one
 * format that reads as a real, sharp picture at any size the lightbox draws it.
 */

import type { SeedTranscriptEvent } from "./seed.js";
import { EDITOR_CWD } from "./seed.js";

function scene(title: string, sky: string, ground: string, accent: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360">
  <rect width="640" height="360" fill="${sky}"/>
  <rect y="250" width="640" height="110" fill="${ground}"/>
  <circle cx="520" cy="80" r="40" fill="#fde68a"/>
  <rect x="250" y="150" width="140" height="100" rx="8" fill="${accent}"/>
  <rect x="300" y="200" width="40" height="50" fill="#1f2937"/>
  <text x="24" y="44" font-family="sans-serif" font-size="28" font-weight="bold" fill="#111827">${title}</text>
</svg>`;
}

export const CHAT_IMAGE_ROW_PATHS = {
  front: `${EDITOR_CWD}/out/shots/front.svg`,
  side: `${EDITOR_CWD}/out/shots/side.svg`,
  back: `${EDITOR_CWD}/out/shots/back.svg`,
} as const;

/** The three screenshots, as the memory filesystem's text map takes them. */
export function chatImageRowFiles(): Record<string, string> {
  return {
    [CHAT_IMAGE_ROW_PATHS.front]: scene("Front", "#bfdbfe", "#86efac", "#f97316"),
    [CHAT_IMAGE_ROW_PATHS.side]: scene("Side", "#c7d2fe", "#4ade80", "#ef4444"),
    [CHAT_IMAGE_ROW_PATHS.back]: scene("Back", "#fbcfe8", "#22c55e", "#8b5cf6"),
  };
}

export function chatImageRowTranscript(): SeedTranscriptEvent[] {
  return [
    { kind: "status", data: { phase: "session started" } },
    {
      kind: "user_message",
      data: { userId: "gui-scenario", name: "You", text: "Capture the house from the front, the side and the back." },
    },
    {
      kind: "assistant_text",
      data: {
        text:
          "Here are the three angles:\n\n"
          + "![Front](out/shots/front.svg)\n\n"
          + "![Side](out/shots/side.svg)\n\n"
          + "![Back](out/shots/back.svg)\n\n"
          + "The side view shows the door most clearly.",
      },
    },
  ];
}
