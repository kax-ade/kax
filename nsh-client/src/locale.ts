import { elapsedParts } from "../../packages/client/src/components/transcript/elapsed";
import { localeSettings, signal } from "nsh";
import { LOCALE_LABELS, resolveLocale, type LocaleSetting } from "../../packages/client/src/i18n/locale";
import { common as commonEn } from "../../packages/client/src/i18n/catalogs/en/common";
import { common as commonJa } from "../../packages/client/src/i18n/catalogs/ja/common";
import { common as commonZh } from "../../packages/client/src/i18n/catalogs/zh-CN/common";
import { settings as en } from "../../packages/client/src/i18n/catalogs/en/settings";
import { settings as ja } from "../../packages/client/src/i18n/catalogs/ja/settings";
import { settings as zh } from "../../packages/client/src/i18n/catalogs/zh-CN/settings";
import { connection as connectionEn } from "../../packages/client/src/i18n/catalogs/en/connection";
import { connection as connectionJa } from "../../packages/client/src/i18n/catalogs/ja/connection";
import { connection as connectionZh } from "../../packages/client/src/i18n/catalogs/zh-CN/connection";
import { machine as machineEn } from "../../packages/client/src/i18n/catalogs/en/machine";
import { machine as machineJa } from "../../packages/client/src/i18n/catalogs/ja/machine";
import { machine as machineZh } from "../../packages/client/src/i18n/catalogs/zh-CN/machine";
import { session as sessionEn } from "../../packages/client/src/i18n/catalogs/en/session";
import { session as sessionJa } from "../../packages/client/src/i18n/catalogs/ja/session";
import { session as sessionZh } from "../../packages/client/src/i18n/catalogs/zh-CN/session";
import { project as projectEn } from "../../packages/client/src/i18n/catalogs/en/project";
import { project as projectJa } from "../../packages/client/src/i18n/catalogs/ja/project";
import { project as projectZh } from "../../packages/client/src/i18n/catalogs/zh-CN/project";
import { workspace as workspaceEn } from "../../packages/client/src/i18n/catalogs/en/workspace";
import { workspace as workspaceJa } from "../../packages/client/src/i18n/catalogs/ja/workspace";
import { workspace as workspaceZh } from "../../packages/client/src/i18n/catalogs/zh-CN/workspace";
import { spawn as spawnEn } from "../../packages/client/src/i18n/catalogs/en/spawn";
import { spawn as spawnJa } from "../../packages/client/src/i18n/catalogs/ja/spawn";
import { spawn as spawnZh } from "../../packages/client/src/i18n/catalogs/zh-CN/spawn";
import { signin as signinEn } from "../../packages/client/src/i18n/catalogs/en/signin";
import { signin as signinJa } from "../../packages/client/src/i18n/catalogs/ja/signin";
import { signin as signinZh } from "../../packages/client/src/i18n/catalogs/zh-CN/signin";
import { notifications as alertsEn } from "../../packages/client/src/i18n/catalogs/en/notifications";
import { notifications as alertsJa } from "../../packages/client/src/i18n/catalogs/ja/notifications";
import { notifications as alertsZh } from "../../packages/client/src/i18n/catalogs/zh-CN/notifications";

const alerts={en:alertsEn,ja:alertsJa,"zh-CN":alertsZh};
export function notificationPermissionLabels(locale:LocaleSetting) {
  return {
    en:{request:"Request permission",denied:"Notifications are blocked in system settings.",unavailable:"Desktop notifications are unavailable on this device."},
    ja:{request:"通知の許可を求める",denied:"システム設定で通知がブロックされています。",unavailable:"この端末ではデスクトップ通知を利用できません。"},
    "zh-CN":{request:"请求通知权限",denied:"系统设置已阻止通知。",unavailable:"此设备不支持桌面通知。"},
  }[resolveLocale(locale,localeSettings().languages)];
}
export function notificationCatalog(locale:LocaleSetting) {
  return alerts[resolveLocale(locale,localeSettings().languages)];
}

// Native save, acknowledgement and reconnect steps extend the desktop catalog.
const signins={
  en:{...signinEn,close:"Close",saved:"Saved.",retry:"Retry connection",
    reconnect:"Account saved. Open Servers to retry the connection.",
    saveFailed:"Could not save the file. Choose a different location or copy the code.",
    ackFailed:"Unable to confirm the recovery code. Try again.",
    approvalFailed:"Could not check for approval.",recoverFailed:"Could not recover this device.",
    requestChanged:"This request changed. Review it again before deciding."},
  ja:{...signinJa,close:"閉じる",saved:"保存しました。",retry:"再接続",
    reconnect:"アカウントを保存しました。サーバーを開いて接続を再試行してください。",
    saveFailed:"ファイルを保存できませんでした。別の場所を選ぶか、コードをコピーしてください。",
    ackFailed:"リカバリーコードを確認できませんでした。もう一度お試しください。",
    approvalFailed:"承認の確認に失敗しました。",recoverFailed:"このデバイスを復旧できませんでした。",
    requestChanged:"リクエストが変更されました。もう一度内容を確認してください。"},
  "zh-CN":{...signinZh,close:"关闭",saved:"已保存。",retry:"重试连接",
    reconnect:"账户已保存。请打开服务器列表重试连接。",
    saveFailed:"无法保存文件。请选择其他位置或复制恢复码。",
    ackFailed:"无法确认恢复码。请重试。",
    approvalFailed:"无法检查批准状态。",recoverFailed:"无法恢复此设备。",
    requestChanged:"请求已更改。请重新核对后再决定。"},
};
export function signinCatalog(locale:LocaleSetting) {
  return signins[resolveLocale(locale,localeSettings().languages)];
}
export type SigninCatalog=ReturnType<typeof signinCatalog>;

// Keep literal server diagnostics verbatim, but resolve client messages at
// render time so an OS or app language change also updates visible feedback.
export function localizedMessage() {
  const message=signal<string | (()=>string)>("");
  return Object.assign(()=>{
    const current=message();
    return typeof current==="function"?current():current;
  },{set:message.set});
}

const spawns={en:spawnEn,ja:spawnJa,"zh-CN":spawnZh};
export function spawnCatalog(locale:LocaleSetting) {
  return spawns[resolveLocale(locale,localeSettings().languages)];
}

const common={en:commonEn,ja:commonJa,"zh-CN":commonZh};
export function commonCatalog(locale:LocaleSetting) {
  return common[resolveLocale(locale,localeSettings().languages)];
}

const sidebar={
  en:{language:"en",connection:connectionEn,project:projectEn,workspace:workspaceEn,session:sessionEn,palette:"Command palette",search:"Search chats",inboxSettings:"Notification settings",engineOffline:"Engine offline",connectEngine:"Connect engine",refresh:"Refresh",noWorkspace:"No workspace"},
  ja:{language:"ja",connection:connectionJa,project:projectJa,workspace:workspaceJa,session:sessionJa,palette:"コマンドパレット",search:"チャットを検索",inboxSettings:"通知設定",engineOffline:"エンジンはオフラインです",connectEngine:"エンジンに接続",refresh:"更新",noWorkspace:"ワークスペースなし"},
  "zh-CN":{language:"zh-CN",connection:connectionZh,project:projectZh,workspace:workspaceZh,session:sessionZh,palette:"命令面板",search:"搜索对话",inboxSettings:"通知设置",engineOffline:"引擎离线",connectEngine:"连接引擎",refresh:"刷新",noWorkspace:"暂无工作区"},
};
export function sidebarCatalog(locale:LocaleSetting) {
  return sidebar[resolveLocale(locale,localeSettings().languages)];
}

// NSH hosts without Intl.RelativeTimeFormat still need the full words used
// in sessionProvenanceText, including its calendar words and rounding.
const cardUnits = [
  [525600,"year","年","年","去年","明年","昨年","来年"],
  [43200,"month","个月","か月","上个月","下个月","先月","来月"],
  [10080,"week","周","週間","上周","下周","先週","来週"],
  [1440,"day","天","日","昨天","明天","昨日","明日"],
  [60,"hour","小时","時間"],
  [1,"minute","分钟","分"],
] as const;
export function cardRelativeTime(deltaMs:number,language:string) {
  const minutes=deltaMs/60000;
  const unit=cardUnits.find(([size])=>Math.abs(minutes)>=size);
  if (!unit) return language==="zh-CN"?"现在":language==="ja"?"今":"now";
  const [size,en,zh,ja,pastZh,nextZh,pastJa,nextJa]=unit;
  const count=Math.abs(Math.round(minutes/size));
  const future=minutes>0;
  const twoDays=en==="day" && count===2;
  if (language==="zh-CN") {
    if (count===1 && pastZh) return future?nextZh:pastZh;
    if (twoDays) return future?"后天":"前天";
    return count+zh+(future?"后":"前");
  }
  if (language==="ja") {
    if (count===1 && pastJa) return future?nextJa:pastJa;
    if (twoDays) return future?"明後日":"一昨日";
    return count+" "+ja+(future?"後":"前");
  }
  if (count===1 && en==="day") return future?"tomorrow":"yesterday";
  if (count===1 && en!=="minute" && en!=="hour") return (future?"next ":"last ")+en;
  const span=count+" "+en+(count===1?"":"s");
  return future?"in "+span:span+" ago";
}

// Some desktop engines expose Intl but ship only en-US locale data.
export function messageTimestamp(date:Date,language:string,full:boolean) {
  try {
    if (typeof Intl!=="undefined" && Intl.DateTimeFormat?.supportedLocalesOf?.(language).length) {
      return new Intl.DateTimeFormat(language,full?{dateStyle:"medium",timeStyle:"short"}:{hour:"numeric",minute:"2-digit"}).format(date);
    }
  } catch { /* A partial Intl implementation may reject dateStyle / timeStyle. */ }
  const pad=(n:number)=>String(n).padStart(2,"0");
  const time=(language==="ja"?date.getHours():pad(date.getHours()))+":"+pad(date.getMinutes());
  if (!full) return time;
  const year=date.getFullYear(),month=date.getMonth()+1,day=date.getDate();
  if (language==="zh-CN") return year+"年"+month+"月"+day+"日 "+time;
  if (language==="ja") return year+"/"+pad(month)+"/"+pad(day)+" "+time;
  return year+"-"+pad(month)+"-"+pad(day)+" "+time;
}

// History dot previews always include the month/day on older rounds. The
// transcript instead labels yesterday and the last week by name.
export function formatTurnTimestamp(iso:string|undefined,setting:LocaleSetting,preview=false,nowMs=Date.now()) {
  if (!iso) return "";
  const date=new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const language=resolveLocale(setting,localeSettings().languages);
  const time=messageTimestamp(date,language,false);
  const midnight=(d:Date)=>new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime();
  const back=Math.round((midnight(new Date(nowMs))-midnight(date))/86400000);
  if (!back) return time;
  if (!preview && back===1) return sessionCatalog(setting).transcript.timeYesterday+" "+time;
  const weekday=!preview && back>1 && back<7;
  try {
    if (typeof Intl!=="undefined" && Intl.DateTimeFormat?.supportedLocalesOf?.(language).length) {
      if (preview) return new Intl.DateTimeFormat(language,{month:"short",day:"numeric",hour:"numeric",minute:"2-digit"}).format(date);
      return new Intl.DateTimeFormat(language,weekday?{weekday:"long"}:{month:"short",day:"numeric"}).format(date)+" "+time;
    }
  } catch { /* Some hosts expose only basic date formatting. */ }
  const index=date.getDay();
  if (weekday) {
    const name=language==="zh-CN"?"星期"+"日一二三四五六"[index]:language==="ja"?"日月火水木金土"[index]+"曜日":
      ["Sunday","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"][index];
    return name+" "+time;
  }
  const month=date.getMonth()+1;
  const day=date.getDate();
  if(language==="zh-CN" || language==="ja")return month+"月"+day+"日 "+time;
  return "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[month-1]+" "+day+(preview?", ":" ")+time;
}

// Same thresholds as session-list.relativeTime. Short dates use the
// machine's regional preferences, elapsed labels use the UI language.
export function activityLabel(at:number,labels:ReturnType<typeof sidebarCatalog>["session"]["sessionList"]){
  if(!(at>0))return "";
  const minutes=Math.floor((Date.now()-at)/60000);
  if(minutes<1)return labels.justNow;
  if(minutes<60)return labels.minutesAgo.replace("{{count}}",String(minutes));
  if(minutes<1440)return labels.hoursAgo.replace("{{count}}",String(Math.floor(minutes/60)));
  if(minutes<10080)return labels.daysAgo.replace("{{count}}",String(Math.floor(minutes/1440)));
  return new Date(at).toLocaleDateString(undefined,{month:"short",day:"numeric"});
}

// Commands the native session header adds to the desktop menu.
const headerCommands={
  en:{preview:"Open reference pane",diff:"Open Git diff",terminal:"Open terminal",stop:"Stop agent",restore:"Restore chat",archive:"Archive chat"},
  ja:{preview:"参照ペインを開く",diff:"Git 差分を開く",terminal:"ターミナルを開く",stop:"エージェントを停止",restore:"チャットを復元",archive:"チャットをアーカイブ"},
  "zh-CN":{preview:"打开参考窗格",diff:"打开 Git 差异",terminal:"打开终端",stop:"停止智能体",restore:"恢复对话",archive:"归档对话"},
};
export function sessionCommands(locale:LocaleSetting){
  return headerCommands[resolveLocale(locale,localeSettings().languages)];
}

export function sessionCatalog(locale:LocaleSetting) {
  return sidebarCatalog(locale).session;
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

export function copyRequested(locale:LocaleSetting) {
  return ({en:"Copy requested",ja:"コピーを要求しました","zh-CN":"已请求复制"})[resolveLocale(locale,localeSettings().languages)];
}

export function elapsedLabel(ms:number,session:ReturnType<typeof sessionCatalog>) {
  const p=elapsedParts(ms);
  const format=p.unit==="hours"?session.round.durationHours:
    p.unit==="minutes"?session.round.durationMinutes:session.round.durationSeconds;
  return format.replace("{{count}}",String(p.seconds)).replace("{{seconds}}",String(p.seconds))
    .replace("{{minutes}}",String(p.minutes)).replace("{{hours}}",String(p.hours));
}
