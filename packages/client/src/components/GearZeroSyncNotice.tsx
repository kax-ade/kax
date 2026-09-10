import { useEffect, useState, useSyncExternalStore } from "react";
import { dismissSyncNotice, focusSyncEnvironment, focusSyncProject, getSyncNotices, subscribeSyncNotices } from "../plugins/gearZeroSyncTasks.js";
import { useSessionState, useStoreApi } from "../react/context.js";
import { openPlugin } from "./openPlugin.js";

export function GearZeroSyncNotice() {
  const all = useSyncExternalStore(subscribeSyncNotices, getSyncNotices);
  const contextId = useSessionState(s => s.active.contextId);
  const store = useStoreApi();
  const [error, setError] = useState("");
  const notice = all.find(n => n.identity.contextId === contextId);
  useEffect(() => setError(""), [notice?.key]);
  if (!notice) return null;
  return <div role="status" className="flex flex-wrap items-center gap-3 border-b border-border bg-card px-4 py-2 text-sm">
    <span className="min-w-0 flex-1 break-words">Gear Zero {notice.identity.pluginId === "gear-zero-help" ? "Help" : "Sync"} · {notice.title}：{notice.message}</span>
    <button className="rounded px-2 py-1 text-primary focus-visible:outline" onClick={() => {
      focusSyncProject(notice.identity, notice.project);
      focusSyncEnvironment(notice.identity, notice.server);
      void openPlugin({ store }, { pluginId: notice.identity.pluginId, contributionId: notice.identity.pluginId === "gear-zero-help" ? "gear-zero-help.delivery" : "gear-zero-sync.editor", title: notice.identity.pluginId === "gear-zero-help" ? "接单交付" : "代码同步" },
        notice.identity, { contextId: notice.identity.contextId }).then(result => {
          if (result === "opened") { dismissSyncNotice(notice.key); setError(""); }
          else setError("请切回该项目并打开对应插件查看结果。");
        }).catch(() => setError("暂时无法打开同步页，请稍后重试。"));
    }}>查看同步</button>
    <button aria-label="关闭同步提醒" className="rounded px-2 py-1 text-muted-foreground focus-visible:outline" onClick={() => { dismissSyncNotice(notice.key); setError(""); }}>关闭</button>
    {error && <span role="alert">{error}</span>}
  </div>;
}
