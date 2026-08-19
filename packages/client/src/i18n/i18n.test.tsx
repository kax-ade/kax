import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { useTranslation } from "react-i18next";
import { changeLocale, i18next, t } from "./index.js";
import { startI18nBootstrap } from "./bootstrap.js";
import { en } from "./catalogs/en/index.js";
import { zhCN } from "./catalogs/zh-CN/index.js";
import {
  DEFAULT_LOCALE,
  LOCALES,
  resolveHostLocale,
  resolveLocale,
  isLocaleSetting,
  type LocaleSetting,
} from "./locale.js";

/**
 * These are not incidental unit tests -- they fence the two assumptions the whole design rests on
 * (docs/superpowers/specs/2026-08-19-i18n-design.md §2). If either stops holding, ~158 assertions
 * on literal English across 61 other test files start failing for a reason that has nothing to do
 * with whatever change caused it, so they are pinned here where the cause is obvious.
 */
describe("i18n singleton", () => {
  it("initialises synchronously on import, with English already resolvable", () => {
    // No await anywhere in this test on purpose. If i18next ever starts initialising
    // asynchronously -- a backend plugin, a lazily-loaded default -- this fails immediately
    // instead of turning 158 unrelated assertions red.
    expect(i18next.isInitialized).toBe(true);
    expect(t("settings.appearance.theme")).toBe("Theme");
  });

  it("resolves through the default instance with no provider mounted", () => {
    // The bare render is the point: 142 test files render components without any wrapper, and
    // react-i18next falling back to the default instance is what lets them keep doing so.
    function Bare() {
      const { t: translate } = useTranslation();
      return <span>{translate("settings.appearance.exportTheme")}</span>;
    }
    render(<Bare />);
    expect(screen.getByText("Export theme")).toBeDefined();
  });
});

describe("production wiring", () => {
  /*
   * These two read source text, which is unusual and deliberate. The bug they guard is invisible to
   * every other test in the repo: `vitest.setup.ts` imports the i18n module itself, so i18next is
   * always initialised under test *regardless of whether the app initialises it*. An earlier draft
   * of this change had exactly that hole -- 1,773 tests green, and a built app that rendered
   * `settings.appearance.theme` on screen, caught only by inspecting the bundle by hand.
   *
   * `useT` makes the initialisation structural (translating and initialising are one import), so
   * the first assertion guards the *locale setting* rather than initialisation: without the
   * bootstrap call the app is correct but permanently English, which no rendering test would flag.
   */
  /*
   * Anchored to the vitest root rather than to `import.meta.url`: under the full-suite run the
   * module URL is not a `file:` URL, so `readFileSync(new URL(...))` throws
   * ERR_INVALID_URL_SCHEME -- and it throws only in the full run, passing in isolation, which is
   * the most annoying possible way for a test to be wrong.
   */
  const source = (relative: string): string => readFileSync(join(process.cwd(), "src", relative), "utf8");

  it("starts the i18n bootstrap from the app entry", () => {
    expect(source("main.tsx")).toContain("startI18nBootstrap(store)");
  });

  it("starts it from the scenario registry too, so screenshots and e2e honour a locale", () => {
    expect(source("scenarios/registry.tsx")).toContain("startI18nBootstrap(store)");
  });
});

describe("catalogs", () => {
  it("gives every English leaf a Chinese counterpart", () => {
    // The `: Catalog` annotation in catalogs/zh-CN/index.ts makes this a *typecheck* failure, so
    // this test is the belt to that braces: it also catches a leaf that satisfies the type by
    // being an empty string, which the compiler cannot see.
    const leaves = (value: unknown, path: string[] = []): string[][] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]))
        : [path];

    const at = (root: unknown, path: string[]): unknown =>
      path.reduce<unknown>((node, key) => (node as Record<string, unknown>)?.[key], root);

    const missing = leaves(en).filter((path) => {
      const value = at(zhCN, path);
      return typeof value !== "string" || value.trim() === "";
    });
    expect(missing.map((p) => p.join("."))).toEqual([]);
  });

  it("has no Chinese key that English does not declare", () => {
    /*
     * The `zhCN: Catalog` annotation does NOT catch this, which is the whole reason the test
     * exists. Excess-property checking applies to an object *literal*, and the sections in that
     * barrel are imported variables, so TypeScript's structural assignability lets a section carry
     * extra nested keys. Verified by injecting one: `tsc -b` accepted it silently.
     *
     * An orphan translation is not cosmetic. It is a string that was deleted from the UI in English
     * and left behind in Chinese, so it reads as coverage that is not there.
     */
    const leaves = (value: unknown, path: string[] = []): string[] =>
      typeof value === "object" && value !== null
        ? Object.entries(value).flatMap(([k, v]) => leaves(v, [...path, k]))
        : [path.join(".")];

    const english = new Set(leaves(en));
    expect(leaves(zhCN).filter((key) => !english.has(key))).toEqual([]);
  });

  it("never drops an interpolation placeholder that English declares", () => {
    /*
     * Asserts containment, not equality, and the asymmetry is the point.
     *
     * A *dropped* placeholder is a real defect: i18next treats an absent one as "nothing to
     * substitute", so the value silently vanishes and the sentence renders with a hole in it.
     *
     * An *extra* placeholder in the translation is not. It arises legitimately from plurals:
     * byte-identical English forces `foo_one` to hardcode the numeral ("1 terminal panel closes"),
     * while the Chinese `_one` -- which `Intl.PluralRules("zh-CN")` never selects, and which exists
     * only to satisfy the exact-shape type -- is written with `{{count}}` like its `_other` twin.
     * An earlier version of this test demanded equality and failed on exactly that, which was the
     * test being stricter than the requirement rather than a bug in the catalog.
     */
    const placeholders = (s: string): string[] => [...new Set(s.match(/\{\{(\w+)\}\}/g) ?? [])].sort();
    const walk = (a: unknown, b: unknown, path: string[] = []): string[] => {
      if (typeof a === "string") {
        const want = placeholders(a);
        const got = typeof b === "string" ? placeholders(b) : [];
        const dropped = want.filter((p) => !got.includes(p));
        return dropped.length === 0 ? [] : [`${path.join(".")}: translation drops ${dropped.join(", ")}`];
      }
      if (typeof a !== "object" || a === null) return [];
      return Object.entries(a).flatMap(([k, v]) =>
        walk(v, (b as Record<string, unknown>)?.[k], [...path, k]));
    };
    expect(walk(en, zhCN)).toEqual([]);
  });
});

describe("bootstrap", () => {
  /*
   * Every case here was written from a defect an independent review found, and each one fails
   * without the generation counter or the `languagechange` listener in bootstrap.ts.
   */
  const storeFor = (locale: LocaleSetting) => {
    let state = { locale };
    const listeners = new Set<() => void>();
    return {
      getState: () => state as unknown as never,
      subscribe: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
      set(next: LocaleSetting) { state = { locale: next }; listeners.forEach((fn) => fn()); },
    };
  };

  it("lets the last request win when two switches overlap", async () => {
    // zh-CN needs a dynamic import; en does not. So en settles first and the older Chinese load
    // lands afterwards -- which, unguarded, applies itself and leaves the UI in Chinese while the
    // setting says English, with the memo blocking any correction.
    const store = storeFor("zh-CN");
    const stop = startI18nBootstrap(store as never, { tags: ["en"] });
    store.set("en");
    // Long enough for the Chinese import to resolve and try to apply itself.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(i18next.language).toBe("en");
    expect(t("settings.appearance.theme")).toBe("Theme");
    stop();
  });

  it("does not apply a catalog that lands after teardown", async () => {
    const store = storeFor("zh-CN");
    const stop = startI18nBootstrap(store as never, { tags: ["en"] });
    stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(i18next.language).toBe("en");
  });

  it("re-resolves a `system` locale when the host language changes", async () => {
    // Without a `languagechange` listener this only happened if some unrelated store update
    // happened to fire, which in an idle app may be never.
    let tags: readonly string[] = ["en"];
    const store = storeFor("system");
    const stop = startI18nBootstrap(store as never, { get tags() { return tags; } } as never);
    expect(i18next.language).toBe("en");

    tags = ["zh-CN"];
    window.dispatchEvent(new Event("languagechange"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(i18next.language).toBe("zh-CN");

    stop();
    await changeLocale(DEFAULT_LOCALE);
  });
});

describe("locale resolution", () => {
  it("matches a host tag on its primary subtag", () => {
    expect(resolveHostLocale(["zh-Hans-CN"])).toBe("zh-CN");
    expect(resolveHostLocale(["zh"])).toBe("zh-CN");
    expect(resolveHostLocale(["en-GB"])).toBe("en");
  });

  it("prefers the most-preferred supported tag, skipping ones with no catalog", () => {
    expect(resolveHostLocale(["fr-FR", "zh-CN", "en"])).toBe("zh-CN");
  });

  it("falls back to English for a language with no catalog, and for no tags at all", () => {
    expect(resolveHostLocale(["fr-FR"])).toBe(DEFAULT_LOCALE);
    expect(resolveHostLocale([])).toBe(DEFAULT_LOCALE);
  });

  it("sends Traditional Chinese to the Simplified catalog rather than to English", () => {
    // Documented in locale.ts: a Traditional reader is better served by Simplified than by a
    // language they may not read. Pinned so that adding a zh-TW catalog has to revisit it.
    expect(resolveHostLocale(["zh-TW"])).toBe("zh-CN");
  });

  it("honours an explicit setting and ignores the host, but follows the host for `system`", () => {
    expect(resolveLocale("en", ["zh-CN"])).toBe("en");
    expect(resolveLocale("zh-CN", ["en"])).toBe("zh-CN");
    expect(resolveLocale("system", ["zh-CN"])).toBe("zh-CN");
  });

  it("rejects a stored value that is not a locale setting", () => {
    expect(isLocaleSetting("system")).toBe(true);
    expect(isLocaleSetting("zh-CN")).toBe(true);
    expect(isLocaleSetting("klingon")).toBe(false);
    expect(isLocaleSetting(undefined)).toBe(false);
    expect(isLocaleSetting(7)).toBe(false);
  });
});

describe("changeLocale", () => {
  it("loads the Chinese catalog on demand and switches rendered text", async () => {
    expect(t("settings.appearance.theme")).toBe("Theme");
    await changeLocale("zh-CN");
    expect(t("settings.appearance.theme")).toBe("主题");
    expect(document.documentElement.lang).toBe("zh-CN");
    await changeLocale(DEFAULT_LOCALE);
    expect(t("settings.appearance.theme")).toBe("Theme");
  });

  it("interpolates into a Chinese template without leaving the placeholder behind", async () => {
    await changeLocale("zh-CN");
    expect(t("settings.appearance.fontAria", { role: "标题" })).toBe("标题字体");
    await changeLocale(DEFAULT_LOCALE);
    expect(t("settings.appearance.fontAria", { role: "display" })).toBe("display font");
  });

  it("has a loader for every declared locale", async () => {
    // LOCALES is what the settings UI offers. A locale offered with no loader would throw on
    // selection, which the user would experience as the dropdown doing nothing.
    for (const locale of LOCALES) await changeLocale(locale);
    await changeLocale(DEFAULT_LOCALE);
  });
});
