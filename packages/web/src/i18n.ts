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
 clerk: {
  continue: "Continue with AlayaLab account",
  loading: "Checking sign-in...",
  unavailable: "Sign-in is unavailable right now. Try again in a moment.",
  failed: "Sign-in did not finish. Please try again.",
  conflict: "An existing relay account uses this email. Ask the relay operator to link your AlayaLab account.",
  retry: "Try again",
  confirmDeletion: "Confirm with AlayaLab account",
  confirming: "Opening account confirmation...",
  confirmationRequired: "Confirm with your AlayaLab account before deleting this account.",
  accountMismatch: "That AlayaLab account belongs to a different CADRE account. Confirm with the account you are deleting.",
 },
  app: {
    title: "cadre",
    tagline: "Sign in to approve devices or manage your relay account.",
    logIn: "Log in",
    register: "Register",
    deleteAccount: "Download your data or delete your account",
  },
  /* Failures, keyed the way `api-errors.ts` maps a relay response onto a sentence. */
  error: {
    // The three proof-of-work refusals. Sentinel strings are the wire contract; these are what a
    // person is told, and each says what to do rather than naming the mechanism.
    // All three end the same way because the page does the same thing for all three: it fetches a
    // fresh challenge on its own, so the only thing left for the user is to press the button again.
    altchaRequired: "This relay asks new accounts to complete a verification check. One is being prepared; try again in a moment.",
    altchaInvalid: "The verification check was not accepted. A new one is being prepared; try again in a moment.",
    altchaExpired: "The verification check expired. A new one is being prepared; try again in a moment.",
    // The relay's replicas disagree about whether a check is required (see Register.tsx). Nothing
    // the user does fixes it, so the sentence says to come back rather than to retry now.
    altchaUnavailable: "This relay cannot create accounts right now. Try again later.",
    unauthorized: "That email and password do not match an account.",
    emailTaken: "An account already exists for that email address. Log in instead.",
    emailNotVerified: "Check your email and confirm your address before logging in.",
    accountSuspended: "This account has been suspended by the relay's operator.",
    tooManyRequests: "Too many attempts. Wait a moment and try again.",
    tooManyRequestsWait: "Too many attempts. Try again in {{seconds}} seconds.",
    server: "This relay is having trouble right now. Try again in a moment.",
    offline: "Could not reach the relay. Check your connection and try again.",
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
    reclaim: "Someone else registered your email address?",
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
    confirmPassword: "Confirm password",
    passwordHint: "At least {{minimum}} characters.",
    passwordMismatch: "The two passwords do not match.",
    passwordTooShort: "Use at least {{minimum}} characters.",
    proofPending: "Preparing a verification check...",
    proofFailed: "The verification check could not be completed.",
    proofRetry: "Try again",
    createdLogIn: "Your account was created. Log in to continue.",
    invalid: "Check the email address and display name, then try again.",
    reclaim: "Is this your address, and you did not register it? Reclaim it.",
  },
  /* Taking an address back from an unconfirmed sign-up (#880). */
  reclaim: {
    title: "Reclaim your email address",
    checking: "Checking whether this server confirms email addresses…",
    unavailable: "This server does not send email, so addresses are not confirmed and there is nothing to reclaim. If someone else registered your address, contact the server's operator.",
    lede: "If someone registered an account with your email address and it was never confirmed, you can take the address back. We will email a link to the address; it works for one hour.",
    email: "Email",
    send: "Email me a link",
    sending: "Sending...",
    // True whatever the address holds: the relay answers the same way in every case.
    sent: "If an unconfirmed account uses this address, a link is on its way to it. It works for one hour. Do not follow any \"Verify your email\" link you did not ask for.",
    requestFailed: "The link could not be requested.",
    invalidEmail: "Check the email address, then try again.",
    backToLogin: "Back to login",
    confirmLede: "Choose your name and password. The unconfirmed account that was using your address is removed, and a new account with these details takes its place.",
    displayName: "Display name",
    password: "New password",
    confirmPassword: "Confirm password",
    submit: "Reclaim address",
    submitting: "Reclaiming...",
    confirmFailed: "The address could not be reclaimed.",
    invalidToken: "This link has already been used or has expired. Ask for a new one.",
    done: "The address is yours. Log in with your new password.",
    logIn: "Log in",
    requestNewLink: "Request a new link",
  },
  verify: {
    title: "Verify email",
    verifying: "Verifying...",
    missingToken: "Missing verification token.",
    verified: "Email verified. You can now log in.",
    failed: "verification failed",
    invalidToken: "This confirmation link has already been used or has expired. Log in if your address was confirmed.",
    logIn: "Log in",
    register: "Register",
  },
  device: {
    title: "Approve device",
    confirm: "Confirm this code matches the device requesting access.",
    approve: "Approve",
    approving: "Approving...",
    approved: "Device approved. You can return to the app.",
    failed: "approval failed",
    invalidCode: "That code is not valid any more. Start the sign-in again from your device for a new one.",
    missingCode: "This link has no device code. Start the sign-in again on the device you are signing in, and open the approval link it shows.",
  },
  join: {
    title: "Join workspace",
    missingCode: "This link has no invite code. Ask a workspace admin for a new invite link.",
    signInLede: "Sign in or create an account on this server to accept this workspace invite.",
    readyLede: "Join this workspace on your account, or open the invite directly in the CADRE desktop app.",
    appFallbackHint: "Already signed in on the CADRE desktop app? Open it there or copy the code and paste it under + → Join.",
    submit: "Join workspace",
    joining: "Joining...",
    joined: "Joined {{name}} as {{role}}. Open the CADRE app to start working.",
    openApp: "Open in CADRE app",
    copyCode: "Copy code",
    copied: "Copied",
    copyFailed: "Could not copy the invite code. Select and copy it above.",
    failed: "Could not join the workspace.",
    invalidCode: "This invite link is invalid, expired, revoked, or has reached its use limit.",
  },
  account: {
    title: "Your account",
    warning:
      "This deletes your account on this relay, and it cannot be undone. Your devices and sign-ins, the machines you enrolled and their sessions, your archives, and any workspace only you use are deleted. Other people lose access to your machines, and you are removed from workspaces you share.",
    password: "Your password",
    submit: "Delete account permanently",
    cancel: "Cancel",
    deleting: "Deleting...",
    deleted: "Your account was deleted.",
    failed: "The account could not be deleted.",
    passwordRequired: "Enter your password to delete the account.",
    passwordIncorrect: "That password is not right. Nothing was deleted.",
    administrator: "Administrator accounts cannot delete themselves here. Ask the relay's operator.",
    blocked: "Nothing was deleted. These workspaces would be orphaned or destroyed with your account:",
    blockedSoleOwner: "other people use it and you are its only owner",
    blockedInUse: "it still holds another person's machine or archive",
    blockedOther: "deleting your account would affect other people's data in it",
    blockedItem: "{{name}}: {{reason}}",
    blockedRemedy: "Remove the other members and what they left there, or ask the relay's operator.",
    home: "Back to the start",
    exportTitle: "Download my data",
    exportIntro:
      "A JSON file with everything this relay stores about your account: profile, devices, workspaces, machines, sessions, shares, invites and the audit log about them. End-to-end encrypted values are included as stored; password and token hashes are not.",
    exportSubmit: "Download my data",
    exporting: "Preparing...",
    exported: "Your data was handed to the browser to download.",
    exportFailed: "Your data could not be downloaded.",
    deleteTitle: "Delete account",
  },
  /* The privacy notice and beta terms (#753), and the alpha's known issues (#756). The documents
     themselves are English-only; see pages/Legal.tsx. */
  legal: {
    terms: "Beta terms",
    privacy: "Privacy notice",
    knownIssues: "Known issues",
    consent: "By creating an account you agree to the <terms>beta terms</terms> and confirm you have read the <privacy>privacy notice</privacy> (both open in a new tab).",
    footer: "<terms>Beta terms</terms> · <privacy>Privacy notice</privacy>",
    home: "Back to the start",
    loading: "Loading...",
    unavailable: "This page could not be loaded. Reload to try again.",
    reload: "Reload",
  },
};

/** Annotated `typeof en` for the same reason the client's zh barrel is: a missing key is a
 * typecheck failure rather than a silent English fallback. */
const zhCN: typeof en = {
 clerk: {
  continue: "使用 AlayaLab 账号继续",
  loading: "正在检查登录...",
  unavailable: "登录暂时不可用，请稍后重试。",
  failed: "登录未完成，请重试。",
  conflict: "已有中继账号使用此邮箱，请联系中继管理员绑定 AlayaLab 账号。",
  retry: "重试",
  confirmDeletion: "使用 AlayaLab 账号确认",
  confirming: "正在打开账号确认...",
  confirmationRequired: "删除此账号前，请使用你的 AlayaLab 账号确认。",
  accountMismatch: "该 AlayaLab 账号属于另一个 CADRE 账号，请使用要删除的账号确认。",
 },
  app: {
    // Not translated: the product name is a proper noun.
    title: "cadre",
    tagline: "登录以批准设备或管理你的中继账户。",
    logIn: "登录",
    register: "注册",
    deleteAccount: "下载你的数据或删除你的账户",
  },
  error: {
    altchaRequired: "此中继要求新账户完成验证校验。正在准备，请稍后重试。",
    altchaInvalid: "验证校验未被接受。正在准备新的校验，请稍后重试。",
    altchaExpired: "验证校验已过期。正在准备新的校验，请稍后重试。",
    altchaUnavailable: "此中继暂时无法创建账户，请稍后再试。",
    unauthorized: "邮箱和密码与任何账户都不匹配。",
    emailTaken: "该邮箱已注册过账户，请直接登录。",
    emailNotVerified: "请先查收邮件并确认你的邮箱地址，然后再登录。",
    accountSuspended: "此账户已被中继的运营者停用。",
    tooManyRequests: "尝试次数过多，请稍后重试。",
    tooManyRequestsWait: "尝试次数过多，请在 {{seconds}} 秒后重试。",
    server: "此中继暂时出现故障，请稍后重试。",
    offline: "无法连接到中继，请检查网络后重试。",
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
    reclaim: "有人用你的邮箱地址注册了账户？",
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
    confirmPassword: "确认密码",
    passwordHint: "至少 {{minimum}} 个字符。",
    passwordMismatch: "两次输入的密码不一致。",
    passwordTooShort: "请至少使用 {{minimum}} 个字符。",
    proofPending: "正在准备验证校验...",
    proofFailed: "无法完成验证校验。",
    proofRetry: "重试",
    createdLogIn: "账户已创建，请登录以继续。",
    invalid: "请检查邮箱地址和显示名称后重试。",
    reclaim: "这是你的邮箱，但你并未注册？点此收回。",
  },
  reclaim: {
    title: "收回你的邮箱地址",
    checking: "正在检查此服务器是否确认邮箱地址…",
    unavailable: "此服务器不发送邮件，邮箱地址不经确认，因此无法收回。如果有人用你的地址注册了账户，请联系服务器的运营者。",
    lede: "如果有人用你的邮箱地址注册了账户且从未确认，你可以收回该地址。我们会向该地址发送一个链接，链接一小时内有效。",
    email: "邮箱",
    send: "发送链接",
    sending: "正在发送...",
    sent: "如果有未确认的账户正在使用此地址，链接已发往该地址，一小时内有效。请不要点击任何你未申请的“Verify your email”链接。",
    requestFailed: "无法申请链接。",
    invalidEmail: "请检查邮箱地址后重试。",
    backToLogin: "返回登录",
    confirmLede: "请设置你的名称和密码。占用你邮箱地址的未确认账户将被移除，并由使用这些信息的新账户取代。",
    displayName: "显示名称",
    password: "新密码",
    confirmPassword: "确认密码",
    submit: "收回地址",
    submitting: "正在收回...",
    confirmFailed: "无法收回该地址。",
    invalidToken: "此链接已被使用或已过期，请重新申请。",
    done: "该地址已归你所有，请使用新密码登录。",
    logIn: "登录",
    requestNewLink: "重新申请链接",
  },
  verify: {
    title: "验证邮箱",
    verifying: "正在验证...",
    missingToken: "缺少验证令牌。",
    verified: "邮箱已验证，现在可以登录。",
    failed: "验证失败",
    invalidToken: "此确认链接已被使用或已过期。如果邮箱已确认，请直接登录。",
    logIn: "登录",
    register: "注册",
  },
  device: {
    title: "批准设备",
    confirm: "请确认此代码与请求访问的设备一致。",
    approve: "批准",
    approving: "正在批准...",
    approved: "设备已批准，可以返回应用。",
    failed: "批准失败",
    invalidCode: "该代码已失效。请在设备上重新发起登录以获取新代码。",
    missingCode: "此链接缺少设备代码。请在要登录的设备上重新发起登录，并打开它显示的批准链接。",
  },
  join: {
    title: "加入工作区",
    missingCode: "此链接缺少邀请码。请向工作区管理员获取新的邀请链接。",
    signInLede: "登录或在此服务器上创建账户以接受此工作区邀请。",
    readyLede: "使用当前账户加入此工作区，或直接在 CADRE 桌面应用中打开邀请。",
    appFallbackHint: "已在 CADRE 桌面应用中登录？可直接打开应用，或复制邀请码并粘贴到 + → 加入 中。",
    submit: "加入工作区",
    joining: "正在加入...",
    joined: "已以 {{role}} 身份加入 {{name}}。打开 CADRE 应用即可开始工作。",
    openApp: "在 CADRE 应用中打开",
    copyCode: "复制邀请码",
    copied: "已复制",
    copyFailed: "无法复制邀请码，请直接选中上方邀请码复制。",
    failed: "无法加入工作区。",
    invalidCode: "此邀请链接无效、已过期、已撤销或已达到使用次数上限。",
  },
  account: {
    title: "你的账户",
    warning:
      "这将删除你在此中继上的账户，且无法撤销。你的设备和登录、你注册的机器及其会话、你的归档，以及只有你使用的工作区都会被删除。其他人将无法再访问你的机器，你也会被移出与他人共享的工作区。",
    password: "你的密码",
    submit: "永久删除账户",
    cancel: "取消",
    deleting: "正在删除...",
    deleted: "你的账户已删除。",
    failed: "无法删除账户。",
    passwordRequired: "请输入密码以删除账户。",
    passwordIncorrect: "密码不正确，未删除任何内容。",
    administrator: "管理员账户不能在此自行删除，请联系中继的运营者。",
    blocked: "未删除任何内容。删除你的账户会使以下工作区失去管理者或被销毁：",
    blockedSoleOwner: "有其他人在使用，而你是唯一的所有者",
    blockedInUse: "其中仍有其他人的机器或归档",
    blockedOther: "删除你的账户会影响其中其他人的数据",
    blockedItem: "{{name}}：{{reason}}",
    blockedRemedy: "请先移除其他成员及其留下的内容，或联系中继的运营者。",
    home: "返回首页",
    exportTitle: "下载我的数据",
    exportIntro:
      "一个 JSON 文件，包含此中继保存的有关你账户的全部内容：个人资料、设备、工作区、机器、会话、共享、邀请以及相关的审计记录。端到端加密的值按存储原样包含；密码和令牌的哈希不包含在内。",
    exportSubmit: "下载我的数据",
    exporting: "正在准备...",
    exported: "你的数据已交给浏览器下载。",
    exportFailed: "无法下载你的数据。",
    deleteTitle: "删除账户",
  },
  legal: {
    terms: "测试版条款",
    privacy: "隐私声明",
    knownIssues: "已知问题",
    consent: "创建账户即表示你同意<terms>测试版条款</terms>，并确认已阅读<privacy>隐私声明</privacy>（两份文件仅有英文版，将在新标签页中打开）。",
    footer: "<terms>测试版条款</terms> · <privacy>隐私声明</privacy>",
    home: "返回首页",
    loading: "正在加载...",
    unavailable: "无法加载此页面，请刷新重试。",
    reload: "刷新",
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
