/**
 * The language agents are asked to reply in (#1383).
 *
 * # Why it exists
 *
 * A long Claude conversation that had answered in Chinese for hours — with "always reply in
 * Chinese" in the project's `CLAUDE.md`, in context, never compacted — switched to English. A rule
 * read once at the start of a conversation is what drifted, so this one is restated on **every**
 * message: the client sends the language with each `session.input` (`replyLanguage`), and the
 * daemon appends a one-line reminder to the turn the agent receives. Both engines get it, because it
 * is message text rather than a vendor flag.
 *
 * # Why the scope is the app, not the machine or the project
 *
 * It is a preference of the **person reading**, like the UI language beside it. A machine setting
 * would force one language on everybody sharing that machine, and in a shared session each sender's
 * turn carries their own choice. A project that wants one language for every reader already has a
 * place to say so: its own `CLAUDE.md` / `AGENTS.md`.
 *
 * Off out of the box, so nothing is added to anybody's prompts until they ask for it.
 */

import { resolveLocale, type LocaleSetting } from "../i18n/locale.js";

/** The languages offered by name. Endonyms in the picker, English names in the prompt. */
export const REPLY_LANGUAGES = ["en", "zh-CN", "zh-TW", "ja", "ko", "es", "fr", "de", "pt", "ru"] as const;
export type ReplyLanguageCode = (typeof REPLY_LANGUAGES)[number];

/** `off` adds nothing; `app` follows the app's own language; anything else is that language. */
export type ReplyLanguageSetting = "off" | "app" | ReplyLanguageCode;

export const DEFAULT_REPLY_LANGUAGE: ReplyLanguageSetting = "off";

/** What the picker shows. Endonyms, for the reason `LOCALE_LABELS` gives: not translated strings. */
export const REPLY_LANGUAGE_LABELS: Readonly<Record<ReplyLanguageCode, string>> = {
  en: "English",
  "zh-CN": "简体中文",
  "zh-TW": "繁體中文",
  ja: "日本語",
  ko: "한국어",
  es: "Español",
  fr: "Français",
  de: "Deutsch",
  pt: "Português",
  ru: "Русский",
};

/**
 * What the model reads: the English name, with the endonym beside it where the script differs.
 * English because the reminder around it is English; the endonym because "Chinese" alone does not
 * say which script.
 */
const PROMPT_NAMES: Readonly<Record<ReplyLanguageCode, string>> = {
  en: "English",
  "zh-CN": "Simplified Chinese (简体中文)",
  "zh-TW": "Traditional Chinese (繁體中文)",
  ja: "Japanese (日本語)",
  ko: "Korean (한국어)",
  es: "Spanish (Español)",
  fr: "French (Français)",
  de: "German (Deutsch)",
  pt: "Portuguese (Português)",
  ru: "Russian (Русский)",
};

export function isReplyLanguageSetting(value: unknown): value is ReplyLanguageSetting {
  return value === "off" || value === "app" || (REPLY_LANGUAGES as readonly unknown[]).includes(value);
}

/**
 * The `replyLanguage` to send with a message, or `undefined` for none.
 *
 * `app` resolves through the same rule the UI language does, so "System" on a Chinese host asks for
 * Chinese replies without the reader having to name it twice.
 */
export function replyLanguageForMessage(
  setting: ReplyLanguageSetting,
  locale: LocaleSetting,
  hostTags: readonly string[],
): string | undefined {
  if (setting === "off") return undefined;
  const code: ReplyLanguageCode = setting === "app" ? resolveLocale(locale, hostTags) : setting;
  return PROMPT_NAMES[code];
}
