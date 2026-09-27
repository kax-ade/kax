import { translator } from "../../../../plugins/gear-zero-shared/i18n.js";
import { useTranslation } from "react-i18next";
import { useEffect, useState, useSyncExternalStore } from "react";
import { dismissSyncNotice, clearSyncFocus, focusSyncEnvironment, focusSyncProject, getSyncNotices, subscribeSyncNotices, type SyncNotice } from "../plugins/gearZeroSyncTasks.js";
import { useSessionState, useStoreApi } from "../react/context.js";
import { openPlugin } from "./openPlugin.js";
import { Button } from "./ui/button.js";

export function GearZeroSyncNotice() {
  const all = useSyncExternalStore(subscribeSyncNotices, getSyncNotices);
  const contextId = useSessionState(s => s.active.contextId);
  useEffect(() => {
    const expiry = Math.min(...all.map(n => n.expiresAt ?? Infinity));
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => {
      for (const notice of getSyncNotices()) if (notice.expiresAt && notice.expiresAt <= Date.now()) dismissSyncNotice(notice.key);
    }, Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [all]);
  const visible = all.filter(n => n.identity.contextId === contextId && (!n.expiresAt || n.expiresAt > Date.now()));
  const toast = visible.filter(n => n.expiresAt).at(-1);
  const banner = visible.find(n => !n.expiresAt);
  return <>{banner && <SyncNoticeView key={banner.key} notice={banner} />}{toast && <SyncNoticeView key={toast.key} notice={toast} />}</>;
}

function SyncNoticeView({ notice }: { notice: SyncNotice }) {
  const { i18n } = useTranslation();
  const t = translator(i18n.language);
  const store = useStoreApi();
  const [error, setError] = useState("");
  useEffect(() => setError(""), [notice?.key]);
  return <div role="status" data-testid={notice.expiresAt ? "gear-zero-sync-toast" : "gear-zero-sync-notice"} className={`flex flex-wrap items-center gap-3 border-border bg-card px-4 py-3 text-sm ${notice.expiresAt ? "surface-pop fixed bottom-4 right-4 z-[45] w-[28rem] max-w-[calc(100vw-2rem)] rounded-lg shadow-lg" : "border-b"}`}>
    <span className="min-w-0 flex-1 break-words">Gear Zero {notice.identity.pluginId === "cadre.gear-zero-help" ? "Assistant" : "Sync"} · {t("{0}：{1}", notice.title, t(notice.message, ...(notice.messageValues ?? [])))}</span>
    <Button type="button" size="xs" variant="outline" onClick={() => {
      focusSyncEnvironment(notice.identity, notice.server);
      const request = focusSyncProject(notice.identity, notice.project, notice.flow, notice.operation);
      void openPlugin({ store }, { pluginId: notice.identity.pluginId, contributionId: notice.identity.pluginId === "cadre.gear-zero-help" ? "cadre.gear-zero-help.delivery" : "cadre.gear-zero-sync.editor", title: notice.identity.pluginId === "cadre.gear-zero-help" ? "Gear Zero Assistant · Delivery" : "Gear Zero Sync" },
        notice.identity, { contextId: notice.identity.contextId }).then(result => {
          if (result === "opened") { dismissSyncNotice(notice.key); setError(""); }
          else { clearSyncFocus(notice.identity, request); setError(t("请切回该项目并打开对应插件查看结果。")); }
        }).catch(() => { clearSyncFocus(notice.identity, request); setError(t("暂时无法打开同步页，请稍后重试。")); });
    }}>{t(notice.expiresAt ? "查看结果" : "查看同步")}</Button>
    <Button type="button" size="xs" variant="ghost" aria-label={t("关闭同步提醒")} className="text-muted-foreground" onClick={() => { dismissSyncNotice(notice.key); setError(""); }}>{t("关闭")}</Button>
    {error && <span role="alert" className="basis-full text-xs text-destructive">{error}</span>}
  </div>;
}
