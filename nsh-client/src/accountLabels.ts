import type { LocaleSetting } from "../../packages/client/src/i18n/locale";
import { sidebarCatalog } from "./locale";

const copy={
  en:{
    reset:"Reset recovery identity",resetting:"Resetting...",confirmReset:"Confirm recovery identity reset",resetDone:"Recovery identity reset.",
    resetWarning:"Resetting your recovery identity cannot recover lost encrypted archives. Existing encrypted archives will become permanently unreadable. All other devices will be revoked, and enrolled machines will need to be re-enrolled. Check backups and other devices first.",
    unavailable:"Could not check for an unsaved code. Reopen Account to try again.",
    noReport:"The server confirmed the new key but did not return the counts.",
    report:"Revoked {{devices}} other device(s), de-registered {{machines}} machine(s), and tombstoned {{archives}} archive(s) as encrypted with a key that no longer exists.",
    upload:"Upload a picture",replace:"Replace",remove:"Remove",
    signInPicture:"Sign in on this server to set a picture.",
    visible:"Shown to everyone who shares a session with you.",
    signIn:"Sign in",connect:"Connect",join:"Join server",none:"No enrolled accounts",
    refresh:"Refresh",code:"Recovery code: ",configured:"configured",different:"configured, with a different key",
    unset:"never set up",missing:"configured, but not on this device",
    exportKey:"Export recovery key",choose:"Choose where to save it",title:"The exported file IS your account.",
    warning:"Anyone who has it can sign in as you on a new device, approve new devices, and read your archived sessions. It never expires: generating a new recovery code does not revoke it. Save it in a password manager rather than leaving it in a downloads folder.",
    saved:"Saved. Keep it in a password manager, then delete the file itself.",
    browser:"Open {{url}} in your browser.",cleanup:"Could not finish signing out locally.",
  },
  "zh-CN":{
    reset:"重置恢复身份",resetting:"正在重置…",confirmReset:"确认重置恢复身份",resetDone:"恢复身份已重置。",
    resetWarning:"重置恢复身份无法找回已丢失的加密归档。现有加密归档将永久无法读取。所有其他设备的授权都将被撤销，已注册的机器需要重新注册。请先检查备份和其他设备。",
    unavailable:"无法检查是否有未保存的恢复码。请重新打开账户页面再试。",
    noReport:"服务器确认了新密钥，但未返回数量。",
    report:"已撤销其他 {{devices}} 台设备的授权，注销 {{machines}} 台机器，并将 {{archives}} 份归档标记为因加密密钥不再存在而无法读取。",
    upload:"上传头像",replace:"更换",remove:"移除",signInPicture:"请登录此服务器以设置头像。",
    visible:"与你共享会话的所有人都能看到此头像。",signIn:"登录",connect:"连接",join:"加入服务器",none:"尚未添加账户",
    refresh:"刷新",code:"恢复码：",configured:"已配置",different:"已配置，但使用了不同的密钥",
    unset:"从未设置",missing:"已配置，但不在此设备上",
    exportKey:"导出恢复密钥",choose:"选择保存位置",title:"导出的文件就是你的账户凭证。",
    warning:"持有此文件的人可以在新设备上以你的身份登录、批准新设备并阅读你的归档会话。该文件永不过期，生成新的恢复码也无法撤销它。请将它保存在密码管理器中，不要留在下载文件夹里。",
    saved:"已保存。请将密钥存入密码管理器，然后删除文件。",
    browser:"请在浏览器中打开 {{url}}。",cleanup:"未能在本机完成退出登录。",
  },
  ja:{
    reset:"復旧用の ID をリセット",resetting:"リセット中…",confirmReset:"復旧用の ID のリセットを確認",resetDone:"復旧用の ID をリセットしました。",
    resetWarning:"復旧用の ID をリセットしても、失った暗号化アーカイブは復元されません。既存の暗号化アーカイブは永久に読めなくなります。他のすべてのデバイスの承認が取り消され、登録済みのマシンは再登録が必要です。先にバックアップや他のデバイスを確認してください。",
    unavailable:"未保存の復旧コードを確認できませんでした。アカウント画面を開き直してください。",
    noReport:"新しい鍵はサーバーで確認されましたが、件数が返されませんでした。",
    report:"他のデバイス {{devices}} 台の承認とマシン {{machines}} 台の登録を取り消しました。アーカイブ {{archives}} 件は暗号鍵の消失により読み取り不能と記録されました。",
    upload:"画像をアップロード",replace:"変更",remove:"削除",signInPicture:"画像を設定するには、このサーバーにサインインしてください。",
    visible:"セッションを共有している全員に表示されます。",signIn:"サインイン",connect:"接続",join:"サーバーに参加",none:"登録済みのアカウントはありません",
    refresh:"更新",code:"復旧コード：",configured:"設定済み",different:"別の鍵で設定済み",
    unset:"未設定",missing:"設定済みですが、このデバイスにはありません",
    exportKey:"復旧鍵をエクスポート",choose:"保存先を選択",title:"エクスポートしたファイルはアカウントそのものです。",
    warning:"このファイルがあれば、誰でも新しいデバイスであなたとしてサインインし、端末を承認し、アーカイブされたセッションを読むことができます。有効期限はなく、復旧コードを再生成しても無効になりません。ダウンロードフォルダーに残さず、パスワードマネージャーに保存してください。",
    saved:"保存しました。パスワードマネージャーに保管してからファイルを削除してください。",
    browser:"ブラウザーで {{url}} を開いてください。",cleanup:"このデバイスでサインアウトを完了できませんでした。",
  },
};
export function accountLabels(locale:LocaleSetting){
  return copy[sidebarCatalog(locale).language as keyof typeof copy]??copy.en;
}
