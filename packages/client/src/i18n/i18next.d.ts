import type { Catalog } from "./catalogs/en/index.js";

/**
 * Teach i18next the key space, so `t("settings.appearance.theme")` is checked at compile time and
 * a typo is a `pnpm typecheck` failure rather than a string that renders its own key in the UI.
 *
 * This is the half of the safety net that faces the *call sites*; catalogs/zh-CN/index.ts is the
 * half that faces the *translations*.
 */
declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: Catalog };
    /** i18next >= 23 already defaults this to false; pinning it keeps `t()` returning `string`
     * rather than `string | null`, which every call site here assumes. */
    returnNull: false;
  }
}
