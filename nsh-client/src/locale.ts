import { localeSettings } from "nsh";
import { LOCALE_LABELS, resolveLocale, type LocaleSetting } from "../../packages/client/src/i18n/locale";
import { settings as en } from "../../packages/client/src/i18n/catalogs/en/settings";
import { settings as ja } from "../../packages/client/src/i18n/catalogs/ja/settings";
import { settings as zh } from "../../packages/client/src/i18n/catalogs/zh-CN/settings";
import { machine as machineEn } from "../../packages/client/src/i18n/catalogs/en/machine";
import { machine as machineJa } from "../../packages/client/src/i18n/catalogs/ja/machine";
import { machine as machineZh } from "../../packages/client/src/i18n/catalogs/zh-CN/machine";
import { session as sessionEn } from "../../packages/client/src/i18n/catalogs/en/session";
import { session as sessionJa } from "../../packages/client/src/i18n/catalogs/ja/session";
import { session as sessionZh } from "../../packages/client/src/i18n/catalogs/zh-CN/session";

const sessions={en:sessionEn,ja:sessionJa,"zh-CN":sessionZh};
export function sessionCatalog(locale:LocaleSetting) {
  return sessions[resolveLocale(locale,localeSettings().languages)];
}

export function showFullInput(locale:LocaleSetting) {
  return {en:"Show full input",ja:"入力全体を表示","zh-CN":"显示完整输入"}[resolveLocale(locale,localeSettings().languages)];
}

const catalogs={en,ja,"zh-CN":zh};
const machines={en:machineEn,ja:machineJa,"zh-CN":machineZh};

export function machineCatalog(locale:LocaleSetting) {
  return machines[resolveLocale(locale,localeSettings().languages)];
}

export function experimentalVendor(locale:LocaleSetting,label:string) {
  return machineCatalog(locale).providers.experimentalVendor.replaceAll("{{vendor}}",label);
}

// Native wizard actions outside the shared settings catalog.
const actions={
  en:{newChat:"New chat",local:"Local daemon",reconnect:"Reconnect Local",failed:"Connection failed",
    unchecked:"The machine could not check this folder.",retryChecks:"Some folders could not be checked. Refresh the project list.",
    missing:"Configure authentication below, then test the connection."},
  ja:{newChat:"新しいチャット",local:"ローカルデーモン",reconnect:"ローカルに再接続",failed:"接続に失敗しました",
    unchecked:"このフォルダーを確認できませんでした。",retryChecks:"一部のフォルダーを確認できませんでした。プロジェクト一覧を更新してください。",
    missing:"下で認証を設定し、接続をテストしてください。"},
  "zh-CN":{newChat:"新建对话",local:"本地守护进程",reconnect:"重新连接本机",failed:"连接失败",
    unchecked:"本机无法检查此文件夹。",retryChecks:"部分文件夹无法检查。请刷新项目列表。",
    missing:"请在下方配置身份验证，然后测试连接。"},
};

export function setupActions(locale:LocaleSetting) {
  return actions[resolveLocale(locale,localeSettings().languages)];
}

export function fileActionTimeout(locale:LocaleSetting) {
  return {en:"File action timed out.",ja:"ファイル操作がタイムアウトしました。","zh-CN":"文件操作超时。"}[resolveLocale(locale,localeSettings().languages)];
}

export function settingsLabels(locale:LocaleSetting) {
  return catalogs[resolveLocale(locale,localeSettings().languages)];
}

export function languageLabel(choice:LocaleSetting,locale:LocaleSetting) {
  if (choice!=="system") return LOCALE_LABELS[choice];
  const host=resolveLocale("system",localeSettings().languages);
  return settingsLabels(locale).appearance.modeSystem+" ("+LOCALE_LABELS[host]+")";
}
