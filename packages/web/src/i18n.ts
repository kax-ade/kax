import i18next from "i18next";
import { initReactI18next, useTranslation } from "react-i18next";
import type { TFunction } from "i18next";

/**
 * i18n for the sign-in pages, deliberately much smaller than the desktop client's.
 *
 * Three differences from `@cadre/client`, each because this is a browser page a user lands on once:
 *
 * - **No locale setting and no selector.** There is no settings UI here and nothing to persist to;
 *   a visitor arrives from a device-approval link, does one thing and leaves. The host language is
 *   the only signal available, so it is the only one consulted.
 * - **Both catalogs are bundled**, not lazy-loaded. The pair is well under a kilobyte, so a
 *   dynamic import would trade a round trip for nothing, and a login form that renders English for
 *   a frame before switching would look broken.
 * - **Its own catalog.** Importing the client's would ship ~400 desktop strings to a login page.
 */
const en = {
  app: {
    title: "cadre",
    tagline: "Sign in to approve devices or manage your relay account.",
    logIn: "Log in",
    register: "Register",
  },
  login: {
    title: "Log in",
    lede: "Use your relay account to continue.",
    email: "Email",
    password: "Password",
    submit: "Log in",
    submitting: "Logging in...",
    createAccount: "Create account",
    failed: "login failed",
  },
  register: {
    title: "Register",
    lede: "Create an account for this relay.",
    email: "Email",
    displayName: "Display name",
    password: "Password",
    submit: "Create account",
    submitting: "Creating...",
    backToLogin: "Back to login",
    checkEmail: "Check your email to verify your account.",
    failed: "registration failed",
  },
  verify: {
    title: "Verify email",
    verifying: "Verifying...",
    missingToken: "Missing verification token.",
    verified: "Email verified. You can now log in.",
    failed: "verification failed",
    logIn: "Log in",
  },
  device: {
    title: "Approve device",
    confirm: "Confirm this code matches the device requesting access.",
    approve: "Approve",
    approving: "Approving...",
    approved: "Device approved. You can return to the app.",
    failed: "approval failed",
    missingCode: "Missing device code.",
  },
};

/** Annotated `typeof en` for the same reason the client's zh barrel is: a missing key is a
 * typecheck failure rather than a silent English fallback. */
const zhCN: typeof en = {
  app: {
    // Not translated: the product name is a proper noun.
    title: "cadre",
    tagline: "登录以批准设备或管理你的中继账户。",
    logIn: "登录",
    register: "注册",
  },
  login: {
    title: "登录",
    lede: "使用你的中继账户继续。",
    email: "邮箱",
    password: "密码",
    submit: "登录",
    submitting: "正在登录...",
    createAccount: "创建账户",
    failed: "登录失败",
  },
  register: {
    title: "注册",
    lede: "为此中继创建一个账户。",
    email: "邮箱",
    displayName: "显示名称",
    password: "密码",
    submit: "创建账户",
    submitting: "正在创建...",
    backToLogin: "返回登录",
    checkEmail: "请查收邮件以验证你的账户。",
    failed: "注册失败",
  },
  verify: {
    title: "验证邮箱",
    verifying: "正在验证...",
    missingToken: "缺少验证令牌。",
    verified: "邮箱已验证，现在可以登录。",
    failed: "验证失败",
    logIn: "登录",
  },
  device: {
    title: "批准设备",
    confirm: "请确认此代码与请求访问的设备一致。",
    approve: "批准",
    approving: "正在批准...",
    approved: "设备已批准，可以返回应用。",
    failed: "批准失败",
    missingCode: "缺少设备代码。",
  },
};

declare module "i18next" {
  interface CustomTypeOptions {
    defaultNS: "translation";
    resources: { translation: typeof en };
    returnNull: false;
  }
}

/** Simplified Chinese for any `zh` tag, English otherwise. Matches on the primary subtag so
 * `zh-Hans-CN` and `zh-TW` both resolve rather than falling through to English. */
function hostLocale(): "en" | "zh-CN" {
  if (typeof navigator === "undefined") return "en";
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language].filter(Boolean);
  return tags.some((tag) => tag?.split("-")[0]?.toLowerCase() === "zh") ? "zh-CN" : "en";
}

if (!i18next.isInitialized) {
  const lng = hostLocale();
  // Synchronous: both catalogs are inline, so there is no promise to await and no frame of keys.
  void i18next.use(initReactI18next).init({
    lng,
    fallbackLng: "en",
    defaultNS: "translation",
    resources: { en: { translation: en }, "zh-CN": { translation: zhCN } },
    // React escapes interpolated values already.
    interpolation: { escapeValue: false },
    react: { useSuspense: false },
  });
  if (typeof document !== "undefined") document.documentElement.lang = lng;
}

/** Import this rather than `useTranslation` from react-i18next: using a translation and
 * initialising i18next then become the same import, so the initialisation cannot be forgotten. */
export function useT(): TFunction {
  return useTranslation().t;
}
