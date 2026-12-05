import { afterEach, describe, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { en } from "./catalogs/en/index.js";
import { ja } from "./catalogs/ja/index.js";
import { changeLocale, i18next, t, type MessageKey } from "./index.js";
import { isLocaleSetting, LOCALE_LABELS, resolveHostLocale, resolveLocale } from "./locale.js";
import { startI18nBootstrap } from "./bootstrap.js";
import { AppearanceSettings } from "../components/settings/AppearanceSettings.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import { replyLanguageForMessage } from "../store/replyLanguage.js";
import type { Controller } from "../store/controller.js";

function leaves(value: unknown, prefix = ""): [string, string][] {
  if (typeof value === "string") return [[prefix, value]];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    leaves(child, prefix ? `${prefix}.${key}` : key));
}
const english = new Map(leaves(en));
const japanese = new Map(leaves(ja));
const placeholders = (value: string) => [...new Set(value.match(/\{\{\w+\}\}/g) ?? [])].sort();
const tags = (value: string) => [...value.matchAll(/<\/?[a-z][^>]*>/g)].map(([tag]) => tag).sort();

// Tests share i18next's singleton and persisted settings, so always restore both.
afterEach(async () => {
  await changeLocale("en");
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("Japanese catalog", () => {
  it("covers exactly every English leaf, without blank values", () => {
    expect([...japanese.keys()].sort()).toEqual([...english.keys()].sort());
    expect([...japanese].filter(([, value]) => !value.trim())).toEqual([]);
  });

  it("does not leave ordinary English interface text untranslated", () => {
    // Identities, units and syntax remain recognizable; prose must be translated. Placeholder-only
    // rows also remain identical because their content belongs to the caller, not the interface.
    const technical = new Set([
      "PID", "v", "1M", "Git", "Perforce", "CLI", "Claude", "OpenAI", "Gemini", "Antigravity", "P2P",
      "URL", "sha256", "Node.js", "KB", "MB", "Claude Code CLI", "Codex CLI", "Antigravity CLI", "Antigravity IDE",
      "https://…/v1", "https://example.com/plugin-1.0.0.tgz", "feat/my-change", "claude-fable-5, claude-sonnet-5",
      "<condition> | clear | pause | resume", "<interval> <prompt> | clear | pause | resume",
    ]);
    const untranslated = [...english].filter(([key, source]) => {
      const literal = source.replace(/\{\{\w+\}\}/g, "").replace(/^[\s·—→:]+|[\s·—→:]+$/g, "");
      return source === japanese.get(key) && /[a-z]/i.test(literal) && !technical.has(literal);
    });
    expect(untranslated.map(([key]) => key)).toEqual([]);
  });

  it("preserves every interpolation and rich-text element", () => {
    const defects: string[] = [];
    for (const [key, source] of english) {
      const target = japanese.get(key) ?? "";
      const missing = placeholders(source).filter((token) => !placeholders(target).includes(token));
      // A Japanese singular may use count where English hardcodes 1. No other invented variable
      // is safe: callers do not supply it and the reader would see an unresolved placeholder.
      const extra = placeholders(target).filter((token) =>
        !placeholders(source).includes(token) && !(key.endsWith("_one") && token === "{{count}}"));
      if (missing.length || extra.length) defects.push(`${key}: missing ${missing}; extra ${extra}`);
      if (JSON.stringify(tags(source)) !== JSON.stringify(tags(target))) defects.push(`${key}: rich-text tags differ`);
      // Paired tags are rich text; command grammar such as <condition> is literal text.
      if (source.includes("</")) {
        const document = new DOMParser().parseFromString(`<root>${target.replaceAll("&", "&amp;")}</root>`, "application/xml");
        if (document.querySelector("parsererror")) defects.push(`${key}: rich-text tags are not balanced`);
      }
    }
    expect(defects).toEqual([]);
  });

  it("loads Japanese and resolves every interpolated leaf at runtime", async () => {
    await changeLocale("ja");
    expect(i18next.hasResourceBundle("ja", "translation")).toBe(true);
    expect(document.documentElement.lang).toBe("ja");
    expect(t("settings.appearance.theme")).toBe("テーマ");
    for (const [key, value] of japanese) {
      const options = Object.fromEntries(placeholders(value).map((token) => [token.slice(2, -2), `値_${token.slice(2, -2)}`]));
      const rendered = t(key as MessageKey, { ...options, count: 2 });
      expect(rendered, key).not.toMatch(/\{\{\w+\}\}/);
      for (const token of placeholders(value)) {
        const name = token.slice(2, -2);
        expect(rendered, `${key}: ${name}`).toContain(name === "count" ? "2" : `値_${name}`);
      }
    }
  });

  it("uses Japanese count forms and keeps interpolated user text intact", async () => {
    await changeLocale("ja");
    expect(t("project.worktrees.dirty", { count: 1 })).toBe("未コミットのファイル1件");
    expect(t("project.worktrees.dirty", { count: 5 })).toBe("未コミットのファイル5件");
    expect(t("notifications.mentionTitle", { name: "O'Reilly & 桜", session: "ゲーム <v2>" }))
      .toBe("ゲーム <v2>でO'Reilly & 桜があなたにメンションしました");
    expect(t("settings.appearance.fontAria", { role: t("settings.appearance.fontDisplay") })).toBe("見出しフォント");
  });

  it("explains that remote native file actions cannot run from this window", async () => {
    await changeLocale("ja");
    expect(t("session.transcript.fileActionNotLocal", { machine: "Tokyo" }))
      .toBe("Tokyo はこのコンピューターではないため、ここからは開けません。そちらのマシンで操作してください。");
  });
});

describe("Japanese locale preference", () => {
  it("detects Japanese language tags in preference order and accepts only the canonical stored setting", () => {
    expect(resolveHostLocale(["ja"])).toBe("ja");
    expect(resolveHostLocale(["ja-JP"])).toBe("ja");
    expect(resolveHostLocale(["JA-jp"])).toBe("ja");
    expect(resolveHostLocale(["fr", "ja-JP", "en-US"])).toBe("ja");
    expect(resolveHostLocale(["en-US", "ja-JP"])).toBe("en");
    expect(resolveHostLocale(["zh-Hans", "ja-JP"])).toBe("zh-CN");
    expect(resolveLocale("ja", ["en-US"])).toBe("ja");
    expect(resolveLocale("system", ["ja-JP"])).toBe("ja");
    expect(isLocaleSetting("ja")).toBe(true);
    expect(isLocaleSetting("ja-JP")).toBe(false);
    expect(LOCALE_LABELS.ja).toBe("日本語");
  });

  it("selects Japanese, persists it across store recreation, and leaves reply language explicit", async () => {
    localStorage.clear();
    const store = createSessionStore();
    const user = userEvent.setup();
    const stop = startI18nBootstrap(store, { tags: ["en-US"] });
    const view = render(<AppProvider value={{ store, controller: {} as Controller }}><AppearanceSettings /></AppProvider>);
    try {
      await user.click(screen.getByLabelText("language"));
      await user.click(await screen.findByRole("option", { name: "日本語" }));
      await waitFor(() => expect(screen.getByText("エージェントの返信言語")).toBeDefined());
      expect(store.getState().locale).toBe("ja");
      expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").locale).toBe("ja");
      expect(createSessionStore().getState().locale).toBe("ja");
      expect(store.getState().replyLanguage).toBe("off");
      expect(replyLanguageForMessage("off", "ja", [])).toBeUndefined();
      expect(replyLanguageForMessage("app", "ja", [])).toBe("Japanese (日本語)");
      // A subsequent English choice must still work after loading a new lazy catalog.
      await user.click(screen.getByLabelText("言語"));
      await user.click(await screen.findByRole("option", { name: "English" }));
      await waitFor(() => expect(screen.getByLabelText("language").textContent).toBe("English"));
    } finally {
      view.unmount();
      stop();
    }
  });

  it("follows a Japanese host and updates when the system language changes", async () => {
    localStorage.clear();
    let tags = ["ja-JP"];
    const store = createSessionStore();
    const stop = startI18nBootstrap(store, { get tags() { return tags; } });
    try {
      await waitFor(() => expect(document.documentElement.lang).toBe("ja"));
      tags = ["zh-CN"];
      act(() => window.dispatchEvent(new Event("languagechange")));
      await waitFor(() => expect(document.documentElement.lang).toBe("zh-CN"));
      expect(t("settings.appearance.theme")).toBe("主题");
    } finally {
      stop();
    }
  });

  it("shows the resolved reply language from the full host preference list", async () => {
    let tags = ["fr-FR", "ja-JP"];
    vi.spyOn(navigator, "languages", "get").mockImplementation(() => tags);
    const store = createSessionStore();
    store.getState().setReplyLanguage("app");
    const stop = startI18nBootstrap(store);
    const view = render(<AppProvider value={{ store, controller: {} as Controller }}><AppearanceSettings /></AppProvider>);
    try {
      await waitFor(() => expect(screen.getByLabelText("エージェントの返信言語").textContent).toBe("アプリと同じ（日本語）"));
      expect(replyLanguageForMessage("app", "system", tags)).toBe("Japanese (日本語)");

      // The first preference stays the same: changes to later preferences must also repaint.
      tags = ["fr-FR", "en-US"];
      act(() => window.dispatchEvent(new Event("languagechange")));
      await waitFor(() => expect(screen.getByLabelText("agent reply language").textContent).toBe("Same as the app (English)"));
      expect(replyLanguageForMessage("app", "system", tags)).toBe("English");
    } finally {
      view.unmount();
      stop();
    }
  });
});
